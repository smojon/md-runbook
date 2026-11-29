/**
 * Pairing (pairing/payload.ts), both sides:
 *
 * - PairDeviceCard, Hosts & settings → Relays → Pair a device (the laptop): a QR code with the
 *   relays' addresses and tokens, and the hosts with their host keys when ticked (by default when
 *   a host goes through a relay: its key spares the other device an unchecked first connection,
 *   where a relay in the wrong hands could pose as the host). It says the code
 *   holds a secret and hides itself after a minute (Show again). Copy pairing link copies the
 *   same as a link with the payload in its fragment.
 * - PairScreen, /pair (the phone's app or browser): a scanned code, or a pairing link opened. It
 *   asks first; then saves the relays, adds the hosts (their keys trusted only when ticked, as
 *   Import hosts does; the keys of hosts behind a relay are ticked by default for a scanned code,
 *   never for a link) and shows this device's public key for the servers' authorized_keys. Each
 *   host key's fingerprint is shown, and a warning when a host joins one of your groups.
 */
import { qrMatrix } from '@md-runbook/core/qr';
import * as Clipboard from 'expo-clipboard';
import * as ScreenCapture from 'expo-screen-capture';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { AppState, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { SharedHost, groupJoins, importHosts, sharedHosts } from '../hosts/share';
import { useHosts, useHostsLoaded } from '../hosts/store';
import { t } from '../i18n';
import { decodePairing, encodePairing, pairingLink } from '../pairing/payload';
import { capturePairingFragment, clearPendingPairing, pairingFragmentInRoute, pendingPairing } from '../pairing/pending';
import { hintsFrom, rememberSignerHints } from '../pairing/signerHints';
import { publicBaseOf, toPublicRelayUrl } from '../settings/publicAddress';
import { usePublicUrlSetting } from '../settings/store';
import { useRuntimeConfig } from '../settings/runtimeConfig';
import { loadTrustedSigners, useTrustedSigners } from '../signing/trust';
import { InsecurePageError, appPublicKeyLine } from '../ssh/appKey';
import { fingerprint } from '../ssh/fingerprint';
import { RelaySettings, getRelayEndpoints, relayKeyOf, setRelayList } from '../ssh/relaySettings';
import type { WebKeyBlocker } from '../ssh/webKey';
import { mono, themedStyles } from '../theme';
import { InsecurePageNotice } from '../ui/InsecurePageNotice';
import { Points } from '../ui/Points';
import { QrView } from '../ui/QrView';
import { Toggle } from '../ui/Toggle';

/** How long the pairing code stays on screen. */
export const PAIR_SHOW_MS = 60_000;
/** expo-screen-capture's key for the pairing code (other screens may block capture too). */
const PAIR_CAPTURE_KEY = 'pairing-code';
/** Past this many modules a side, a code shown on a screen is hard for a phone to read. */
export const PAIR_LARGE_MODULES = 89;

const isLocal = (url: string): boolean => {
  try {
    return /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(url).hostname);
  } catch {
    return false;
  }
};

export function PairDeviceCard({ onClose }: { onClose(): void }) {
  const styles = useStyles();
  const { width } = useWindowDimensions();
  const hosts = useHosts();
  useRuntimeConfig();
  // The public address (setting or container) names the libraries in the code: re-render when it changes.
  usePublicUrlSetting();
  /** The relays that can be used, in order; null while they are read. */
  const [relays, setRelays] = useState<RelaySettings[] | null>(null);
  useEffect(() => {
    let live = true;
    void getRelayEndpoints().then((s) => live && setRelays(s));
    return () => {
      live = false;
    };
  }, []);
  const relay = relays === null ? null : relays[0];
  const relayHosts = hosts.some((h) => h.via === 'relay');
  const [withHosts, setWithHosts] = useState(relayHosts);
  // What this device trusts per library, for the other one to compare with (never to trust).
  const trusted = useTrustedSigners();
  useEffect(() => {
    void loadTrustedSigners();
  }, []);
  const [withSigners, setWithSigners] = useState(true);
  const [hidden, setHidden] = useState(false);
  /** Bumped by Show again: the minute starts over. */
  const [shown, setShown] = useState(0);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (hidden) return;
    const timer = setTimeout(() => setHidden(true), PAIR_SHOW_MS);
    return () => clearTimeout(timer);
  }, [hidden, shown]);
  // While the code shows (it holds the token): no screenshot or recording of it on the phones
  // (Android's FLAG_SECURE, which also blanks the app switcher's preview), and on iOS a blur over
  // the app switcher's snapshot. Best effort: a failure leaves the hiding below.
  const showing = !hidden && !!relay;
  useEffect(() => {
    if (Platform.OS === 'web' || !showing) return;
    const quietly = (f: () => Promise<void>): void =>
      void (async () => {
        try {
          await f();
        } catch {
          // not available here
        }
      })();
    quietly(() => ScreenCapture.preventScreenCaptureAsync(PAIR_CAPTURE_KEY));
    if (Platform.OS === 'ios') quietly(() => ScreenCapture.enableAppSwitcherProtectionAsync(1));
    return () => {
      quietly(() => ScreenCapture.allowScreenCaptureAsync(PAIR_CAPTURE_KEY));
      if (Platform.OS === 'ios') quietly(() => ScreenCapture.disableAppSwitcherProtectionAsync());
    };
  }, [showing]);
  // The code holds the token: hidden as soon as the app isn't in front (the app switcher's
  // snapshot, another app on top), until Show again.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') setHidden(true);
    });
    return () => sub.remove();
  }, []);
  const pub = publicBaseOf();
  // Each library at the public address as it is now (a change of address while the card is open counts).
  const publicAddress = pub?.base;
  const signerHints = useMemo(() => hintsFrom(trusted), [trusted, publicAddress]); // eslint-disable-line react-hooks/exhaustive-deps
  const payload = useMemo(
    () =>
      relay && relays
        ? encodePairing({
            relay: toPublicRelayUrl(relay.url),
            token: relay.token,
            ...(relays.length > 1 ? { relays: relays.map((r) => ({ url: toPublicRelayUrl(r.url), token: r.token })) } : {}),
            ...(withHosts ? { hosts: sharedHosts(hosts, true) } : {}),
            ...(withSigners && signerHints.length > 0 ? { signers: signerHints } : {}),
          })
        : undefined,
    [relay, relays, withHosts, hosts, withSigners, signerHints],
  );
  const matrix = useMemo(() => (payload && !hidden ? qrMatrix(payload) : undefined), [payload, hidden]);
  const copyLink = async (): Promise<void> => {
    if (!payload || !pub) return;
    await Clipboard.setStringAsync(pairingLink(pub.base, payload));
    setCopied(true);
  };
  return (
    <View testID="pair-device" style={styles.card}>
      <Text style={styles.title}>{t.pairDevice}</Text>
      <Points items={t.pairDevicePoints} textStyle={styles.help} />
      {relay === undefined ? (
        <Text testID="pair-needs-relay" style={styles.error}>
          {t.pairNeedsRelay}
        </Text>
      ) : null}
      {relay ? (
        <>
          <Points
            testID="pair-warning"
            role="alert"
            items={t.pairSecretPoints}
            textStyle={styles.warningPoint}
            style={styles.warningPoints}
          />
          {pub ? (
            <Text style={styles.help}>
              {pub.source === 'page' && isLocal(pub.base) ? t.pairUnreachable(pub.base) : t.pairFor(pub.base)}
            </Text>
          ) : null}
          {hosts.length > 0 ? (
            <View style={styles.switchRow}>
              <View style={styles.grow}>
                <Text style={styles.label}>{t.pairWithHosts}</Text>
                {relayHosts ? <Text style={styles.help}>{t.pairWithHostsRelay}</Text> : null}
              </View>
              <Toggle testID="pair-with-hosts" accessibilityLabel={t.pairWithHosts} value={withHosts} onValueChange={setWithHosts} />
            </View>
          ) : null}
          {signerHints.length > 0 ? (
            <View style={styles.switchRow}>
              <View style={styles.grow}>
                <Text style={styles.label}>{t.pairWithSigners(signerHints.length)}</Text>
                <Text style={styles.help}>{t.pairWithSignersHelp}</Text>
              </View>
              <Toggle
                testID="pair-with-signers"
                accessibilityLabel={t.pairWithSigners(signerHints.length)}
                value={withSigners}
                onValueChange={setWithSigners}
              />
            </View>
          ) : null}
          {hidden ? (
            <View testID="pair-hidden">
              <Text style={styles.help}>{t.pairHidden}</Text>
              <Pressable
                testID="pair-show-again"
                accessibilityRole="button"
                onPress={() => {
                  setHidden(false);
                  setShown(shown + 1);
                }}
                style={styles.button}
              >
                <Text style={styles.buttonText}>{t.pairShowAgain}</Text>
              </Pressable>
            </View>
          ) : matrix ? (
            <View style={styles.qrBox}>
              <QrView testID="pair-code" matrix={matrix} size={Math.min(width - 64, 360)} />
              {matrix.size > PAIR_LARGE_MODULES ? (
                <Text testID="pair-large" style={styles.help}>
                  {t.pairLarge(matrix.size)}
                </Text>
              ) : null}
            </View>
          ) : (
            <Text testID="pair-too-large" style={styles.error}>
              {t.pairTooLarge}
            </Text>
          )}
          <View style={styles.row}>
            {hidden ? null : (
              <Pressable testID="pair-hide" accessibilityRole="button" onPress={() => setHidden(true)} style={styles.button}>
                <Text style={styles.buttonText}>{t.pairHide}</Text>
              </Pressable>
            )}
            <Pressable
              testID="pair-copy-link"
              accessibilityRole="button"
              disabled={!pub}
              onPress={() => void copyLink()}
              style={[styles.button, !pub && styles.disabled]}
            >
              <Text style={styles.buttonText}>{t.pairCopyLink}</Text>
            </Pressable>
          </View>
          {copied ? (
            <Points
              testID="pair-link-copied"
              role="alert"
              items={t.pairLinkCopiedPoints}
              textStyle={styles.warningPoint}
              style={styles.warningPoints}
            />
          ) : null}
        </>
      ) : null}
      <Pressable testID="pair-close" accessibilityRole="button" onPress={onClose} style={styles.close}>
        <Text style={styles.link}>{t.close}</Text>
      </Pressable>
    </View>
  );
}

/** This device's public key, to add to the servers' authorized_keys: Copy, and as a QR code. */
export function DeviceKeyCard() {
  const styles = useStyles();
  const { width } = useWindowDimensions();
  const [line, setLine] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [insecure, setInsecure] = useState<WebKeyBlocker | undefined>();
  const [copied, setCopied] = useState(false);
  const [qr, setQr] = useState(false);
  useEffect(() => {
    let live = true;
    appPublicKeyLine().then(
      (l) => live && setLine(l),
      (e: unknown) => {
        if (!live) return;
        setInsecure(e instanceof InsecurePageError ? e.reason : undefined);
        setError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      live = false;
    };
  }, []);
  const matrix = qr && line ? qrMatrix(line) : undefined;
  return (
    <View testID="device-key" style={styles.card}>
      <Text style={styles.title}>{t.pairKeyTitle}</Text>
      <Text style={styles.label}>{t.pairKeyLabel}</Text>
      {insecure ? (
        <InsecurePageNotice reason={insecure} testID="device-key-insecure" textStyle={styles.error} />
      ) : error ? (
        <Text style={styles.error}>{t.appKeyFailed(error)}</Text>
      ) : (
        <Text testID="device-public-key" style={styles.key} selectable>
          {line ?? t.appKeyLoading}
        </Text>
      )}
      <Text style={styles.help}>{t.pairKeyHelp}</Text>
      <View style={styles.row}>
        <Pressable
          testID="device-key-copy"
          accessibilityRole="button"
          disabled={!line}
          onPress={() => {
            if (!line) return;
            void Clipboard.setStringAsync(line).then(() => setCopied(true));
          }}
          style={[styles.button, !line && styles.disabled]}
        >
          <Text style={styles.buttonText}>{copied ? t.copied : t.copy}</Text>
        </Pressable>
        <Pressable
          testID="device-key-qr"
          accessibilityRole="button"
          aria-expanded={qr}
          disabled={!line}
          onPress={() => setQr(!qr)}
          style={[styles.button, !line && styles.disabled]}
        >
          <Text style={styles.buttonText}>{t.pairKeyQr}</Text>
        </Pressable>
      </View>
      {matrix ? (
        <View style={styles.qrBox}>
          <QrView testID="device-key-code" matrix={matrix} size={Math.min(width - 64, 300)} />
        </View>
      ) : null}
    </View>
  );
}

/** /pair: the pairing a link or a scanned code brought, set up once the user says so. */
export function PairScreen() {
  const styles = useStyles();
  const existing = useHosts();
  // A link opened straight at /pair#…: read here too, should the app not have read it at load.
  const [pending] = useState(() => {
    capturePairingFragment();
    return pendingPairing();
  });
  // The token must leave the route as well as the address bar (pairingFragmentInRoute; seen on a
  // lab with 0.24.1): replace the route with one that has no fragment.
  const fragment = useLocalSearchParams<{ '#'?: string }>()['#'];
  useEffect(() => {
    if (Platform.OS === 'web' && pairingFragmentInRoute(fragment, globalThis.window?.location?.hash)) router.replace('/pair');
  }, [fragment]);
  const read = useMemo(() => (pending ? decodePairing(pending.payload) : undefined), [pending]);
  const pairing = read && 'pairing' in read ? read.pairing : undefined;
  /** The relays set up here, to say what the pairing replaces; null while read. */
  const [saved, setSaved] = useState<RelaySettings[] | null>(null);
  const current = saved?.map((r) => r.url) ?? null;
  useEffect(() => {
    let live = true;
    void getRelayEndpoints().then((s) => live && setSaved(s));
    return () => {
      live = false;
    };
  }, []);
  const incomingRelays = pairing ? (pairing.relays ?? [{ url: pairing.relay, token: pairing.token }]) : [];
  const incoming = incomingRelays.map((r) => relayKeyOf(r.url));
  const replaces = current !== null && current.length > 0 && current.map(relayKeyOf).join('\n') !== incoming.join('\n');
  // The same addresses with another token: a change too (a token the other device's relay gave).
  const tokenChanges =
    !replaces && saved !== null
      ? saved.filter((r, i) => incomingRelays[i] !== undefined && incomingRelays[i].token !== r.token).map((r) => r.url)
      : [];
  const have = new Set(existing.map((h) => h.name.toLowerCase()));
  const hosts = pairing?.hosts ?? [];
  const fresh = hosts.filter((h) => !have.has(h.name.toLowerCase()));
  const joins = groupJoins(existing, hosts);
  const [addHosts, setAddHosts] = useState(true);
  // Behind a relay, a first connection can't check the key: a new host's key from a code your
  // other device shows is ticked by default, each host on its own. Not from a link (anyone can
  // send one), not for a host that joins one of your groups, not when the relays change: those
  // need your tick. The other hosts' keys stay opt-in, as in Import hosts. Entries, not names:
  // each is the very object importHosts adds.
  const fromCode = pending?.source === 'code';
  // Before your hosts are read, no group of yours is known: nothing is ticked yet.
  const hostsLoaded = useHostsLoaded();
  const isFresh = (h: SharedHost): boolean => !have.has(h.name.toLowerCase());
  const relayKeyed = hosts.flatMap((h, i) => (isFresh(h) && h.via === 'relay' && h.hostKey ? [i] : []));
  const otherKeyed = hosts.filter((h) => isFresh(h) && h.via !== 'relay' && h.hostKey);
  /** Why entry i's key is not ticked by default (undefined: it is; null: still reading). */
  const notTicked = (i: number): string | undefined | null => {
    const h = hosts[i]!;
    if (!fromCode) return t.pairKeyNotTicked.link;
    if (!hostsLoaded) return null;
    if (joins.has(h.name)) return t.pairKeyNotTicked.joins(joins.get(h.name)!);
    if (current === null) return null;
    if (replaces) return t.pairKeyNotTicked.relays;
    return tokenChanges.length > 0 ? t.pairKeyNotTicked.token : undefined;
  };
  /** The user's own ticks, by entry; the rest follow the default. */
  const [ticked, setTicked] = useState<Record<number, boolean>>({});
  const trustsKey = (i: number): boolean => ticked[i] ?? notTicked(i) === undefined;
  const [trustKeys, setTrustKeys] = useState(false);
  /** Each entry's host key fingerprint (SHA256), to compare with the other device. */
  const [prints, setPrints] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void Promise.all(hosts.map(async (h) => (h.hostKey ? await fingerprint(h.hostKey) : ''))).then((all) => live && setPrints(all));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairing]);
  const [answer, setAnswer] = useState<{ kind: 'done'; added: number; skipped: number } | { kind: 'declined' } | undefined>();

  const apply = async (): Promise<void> => {
    if (!pairing) return;
    await setRelayList(pairing.relays ?? [{ url: pairing.relay, token: pairing.token }]);
    // Kept to compare with, never trusted (pairing/signerHints.ts).
    if (pairing.signers && pairing.signers.length > 0) rememberSignerHints(pairing.signers);
    const trusted = new Set<SharedHost>([...relayKeyed.filter(trustsKey).map((i) => hosts[i]!), ...(trustKeys ? otherKeyed : [])]);
    const imported = addHosts && hosts.length > 0 ? importHosts(hosts, trusted) : { added: [], skipped: [] };
    clearPendingPairing();
    setAnswer({ kind: 'done', added: imported.added.length, skipped: imported.skipped.length });
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content} contentInsetAdjustmentBehavior="automatic">
      {!pending ? (
        <Text testID="pair-none" style={styles.help}>
          {t.pairNone}
        </Text>
      ) : read && !pairing ? (
        <Text testID="pair-problem" role="alert" style={styles.error}>
          {'error' in read ? read.error : 'problem' in read ? t.pairProblem[read.problem] : ''}
        </Text>
      ) : pairing && !answer ? (
        <View testID="pair-ask" style={styles.card}>
          <Text style={styles.title}>{pending.source === 'link' ? t.pairAskLink : t.pairAskCode}</Text>
          <Text style={styles.help}>
            {pairing.relays && pairing.relays.length > 1 ? t.pairBodyRelays(pairing.relays.map((r) => r.url)) : t.pairBody(pairing.relay)}
          </Text>
          {replaces ? (
            <Text testID="pair-replaces" style={styles.warning}>
              {current?.length === 1 ? t.pairReplaces(current[0]!) : t.pairReplacesList(current ?? [])}
            </Text>
          ) : null}
          {tokenChanges.length > 0 ? (
            <Text testID="pair-replaces-token" style={styles.warning}>
              {t.pairReplacesToken(tokenChanges)}
            </Text>
          ) : null}
          {pairing.signers && pairing.signers.length > 0 ? (
            <Text testID="pair-signers" style={styles.help}>
              {t.pairSigners(pairing.signers.length)}
            </Text>
          ) : null}
          {hosts.length > 0 ? (
            <>
              <View testID="pair-hosts" style={styles.list}>
                {hosts.map((h, i) => (
                  <View key={i}>
                    <Text style={have.has(h.name.toLowerCase()) ? styles.help : styles.item}>
                      {`${h.group ? `${h.group} · ` : ''}${h.name}: ${h.username}@${h.hostname}${h.port === 22 ? '' : `:${h.port}`}`}
                      {h.via === 'relay' ? ` · ${t.hostViaRelayMeta(h.relayName ?? '')}` : ''}
                      {have.has(h.name.toLowerCase()) ? ` (${t.hostsAlreadyHave})` : ''}
                      {joins.has(h.name) ? (
                        <Text testID={`pair-joins-${h.name}`} style={styles.warning}>
                          {` (${t.hostsJoinsGroup(joins.get(h.name)!)})`}
                        </Text>
                      ) : null}
                    </Text>
                    {prints[i] ? (
                      <Text testID={`pair-fp-${h.name}`} style={styles.fp} selectable>
                        {prints[i]}
                      </Text>
                    ) : null}
                  </View>
                ))}
              </View>
              {joins.size > 0 ? (
                <Points
                  testID="pair-joining"
                  role="alert"
                  items={t.hostsJoiningPoints}
                  textStyle={styles.warningPoint}
                  style={styles.warningPoints}
                />
              ) : null}
              {fresh.length > 0 ? (
                <View style={styles.switchRow}>
                  <Text style={[styles.label, styles.grow]}>{t.pairAddHosts(fresh.length)}</Text>
                  <Toggle
                    testID="pair-add-hosts"
                    accessibilityLabel={t.pairAddHosts(fresh.length)}
                    value={addHosts}
                    onValueChange={setAddHosts}
                  />
                </View>
              ) : null}
              {addHosts && relayKeyed.length > 0 ? (
                <View testID="pair-trust-relay-keys">
                  <Text style={styles.label}>{t.pairTrustRelayKeys}</Text>
                  <Points items={t.pairTrustRelayKeysPoints(fromCode)} textStyle={styles.help} />
                  {relayKeyed.map((i) => {
                    const h = hosts[i]!;
                    const why = notTicked(i);
                    return (
                      <View key={i} style={styles.switchRow}>
                        <View style={styles.grow}>
                          <Text style={styles.item}>{h.name}</Text>
                          {why ? (
                            <Text testID={`pair-not-ticked-${h.name}`} style={styles.warning}>
                              {why}
                            </Text>
                          ) : null}
                        </View>
                        <Toggle
                          testID={`pair-trust-key-${h.name}`}
                          accessibilityLabel={`${t.pairTrustRelayKeys}: ${h.name}`}
                          value={trustsKey(i)}
                          onValueChange={(on) => setTicked({ ...ticked, [i]: on })}
                        />
                      </View>
                    );
                  })}
                </View>
              ) : null}
              {addHosts && otherKeyed.length > 0 ? (
                <View style={styles.switchRow}>
                  <View style={styles.grow}>
                    <Text style={styles.label}>{relayKeyed.length > 0 ? t.pairTrustOtherKeys : t.hostsTrustKeys}</Text>
                    <Points items={t.hostsTrustKeysPoints} textStyle={styles.help} />
                  </View>
                  <Toggle
                    testID="pair-trust-keys"
                    accessibilityLabel={relayKeyed.length > 0 ? t.pairTrustOtherKeys : t.hostsTrustKeys}
                    value={trustKeys}
                    onValueChange={setTrustKeys}
                  />
                </View>
              ) : null}
            </>
          ) : null}
          <View style={styles.row}>
            <Pressable testID="pair-go" accessibilityRole="button" onPress={() => void apply()} style={styles.button}>
              <Text style={styles.buttonText}>{t.pairGo}</Text>
            </Pressable>
            <Pressable
              testID="pair-not-now"
              accessibilityRole="button"
              onPress={() => {
                clearPendingPairing();
                setAnswer({ kind: 'declined' });
              }}
              style={styles.button}
            >
              <Text style={styles.buttonText}>{t.pairNotNow}</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
      {answer?.kind === 'declined' ? (
        <Text testID="pair-declined" style={styles.help}>
          {t.pairDeclined}
        </Text>
      ) : null}
      {answer?.kind === 'done' ? (
        <>
          <Text testID="pair-done" role="alert" style={styles.ok}>
            {t.pairDone}
            {answer.added + answer.skipped > 0 ? ` ${t.hostsImported(answer.added, answer.skipped)}` : ''}
          </Text>
          <DeviceKeyCard />
        </>
      ) : null}
      {answer || !pairing ? (
        <Pressable testID="pair-back" accessibilityRole="button" onPress={() => router.replace('/hosts')} style={styles.button}>
          <Text style={styles.buttonText}>{t.backToHosts}</Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}

const useStyles = themedStyles((c) => ({
  screen: { flex: 1, backgroundColor: c.background },
  content: { padding: 16, gap: 12 },
  card: {
    marginTop: 12,
    padding: 14,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.border,
    backgroundColor: c.surface,
    gap: 4,
  },
  title: { fontSize: 16, fontWeight: '600', color: c.text, marginBottom: 4 },
  help: { fontSize: 13, color: c.muted, lineHeight: 18, marginTop: 4 },
  label: { fontSize: 14, color: c.text, marginTop: 8 },
  item: { fontSize: 14, color: c.text },
  list: { marginTop: 8, gap: 4 },
  warning: { fontSize: 13, color: c.warning, lineHeight: 18, marginTop: 8 },
  warningPoints: { marginTop: 8 },
  warningPoint: { fontSize: 13, color: c.warning, lineHeight: 18 },
  error: { fontSize: 13, color: c.error, marginTop: 8 },
  fp: { fontFamily: mono, fontSize: 12, color: c.muted },
  ok: { fontSize: 14, color: c.ok },
  key: {
    fontFamily: mono,
    fontSize: 12,
    color: c.text,
    backgroundColor: c.background,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.border,
    borderRadius: 8,
    padding: 10,
    marginTop: 8,
  },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 4 },
  grow: { flex: 1 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  qrBox: { alignItems: 'center', marginTop: 12, gap: 6 },
  button: {
    alignSelf: 'flex-start',
    minHeight: 40,
    justifyContent: 'center',
    paddingHorizontal: 16,
    borderRadius: 10,
    backgroundColor: c.accent,
    marginTop: 4,
  },
  buttonText: { fontSize: 15, fontWeight: '600', color: c.onAccent },
  disabled: { opacity: 0.5 },
  close: { alignSelf: 'flex-end', paddingVertical: 6, paddingHorizontal: 4, marginTop: 4 },
  link: { fontSize: 15, color: c.link },
}));
