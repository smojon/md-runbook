/**
 * Import hosts (hosts/share.ts): from a hosts link or QR code (`h`), or pasted text (a hosts.json
 * file or a link). Shows what would be added; hosts with a name the app already has are left
 * alone. The sender's host keys are trusted only when the user says so; so is the relay address a
 * web app's list may name (never its token).
 */
import { router } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { readHosts, importHosts } from '../hosts/share';
import { useHosts } from '../hosts/store';
import { RelayUrlPlan, addRelayUrl, getRelayList, relayUrlPlan } from '../ssh/relaySettings';
import { t } from '../i18n';
import { themedStyles, usePalette } from '../theme';
import { Points } from '../ui/Points';
import { Toggle } from '../ui/Toggle';

export function HostsImport({ packed }: { packed: string | undefined }) {
  const styles = useStyles();
  const colors = usePalette();
  const existing = useHosts();
  const [text, setText] = useState(packed ?? '');
  const [trustKeys, setTrustKeys] = useState(false);
  /** The web: the list names its relay (an address only); used when the user says so. */
  const [useRelay, setUseRelay] = useState(false);
  const [done, setDone] = useState<{ added: string[]; skipped: string[] } | undefined>();
  const read = useMemo(() => (text.trim() ? readHosts(text) : undefined), [text]);
  const hosts = read && 'hosts' in read ? read.hosts : [];
  const have = new Set(existing.map((h) => h.name.toLowerCase()));
  const fresh = hosts.filter((h) => !have.has(h.name.toLowerCase()));
  // A new host in a group you have (prod): Run on a Group then runs on it too, its key trusted if ticked.
  const groups = new Map(existing.flatMap((h) => (h.group ? [[h.group.toLowerCase(), h.group] as const] : [])));
  const joins = (h: (typeof hosts)[number]): string | undefined =>
    !have.has(h.name.toLowerCase()) && h.group ? groups.get(h.group.toLowerCase()) : undefined;
  const joining = fresh.some((h) => joins(h) !== undefined);
  const withKeys = fresh.some((h) => h.hostKey);
  const relay = Platform.OS === 'web' && read && 'hosts' in read ? read.relay : undefined;
  /** What using the list's relay would do to yours: said before you choose. */
  const [plan, setPlan] = useState<RelayUrlPlan | undefined>();
  useEffect(() => {
    let live = true;
    if (relay) void getRelayList().then((list) => live && setPlan(relayUrlPlan(list, relay)));
    return () => {
      live = false;
    };
  }, [relay]);
  const go = (): void => {
    if (relay && useRelay && plan && plan.kind !== 'have') void addRelayUrl(relay);
    setDone(importHosts(hosts, trustKeys));
  };

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
    >
      <Points items={t.hostsImportPoints} textStyle={styles.help} />
      {packed === undefined ? (
        <TextInput
          testID="hosts-import-text"
          accessibilityLabel={t.hostsImportTitle}
          value={text}
          onChangeText={setText}
          placeholder={t.hostsImportPlaceholder}
          placeholderTextColor={colors.placeholder}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          style={styles.input}
        />
      ) : null}
      {read && 'error' in read ? (
        <Text testID="hosts-import-error" role="alert" style={styles.error}>
          {read.error}
        </Text>
      ) : null}
      {hosts.length > 0 && !done ? (
        <View testID="hosts-import-list" style={styles.card}>
          {hosts.map((h) => {
            const group = joins(h);
            return (
              <Text key={h.name} style={have.has(h.name.toLowerCase()) ? styles.skip : styles.item}>
                {`${h.group ? `${h.group} · ` : ''}${h.name}: ${h.username}@${h.hostname}${h.port === 22 ? '' : `:${h.port}`}`}
                {h.via === 'relay' ? ` · ${t.hostViaRelayMeta(h.relayName ?? '')}` : ''}
                {have.has(h.name.toLowerCase()) ? ` (${t.hostsAlreadyHave})` : ''}
                {group !== undefined ? (
                  <Text testID={`hosts-import-joins-${h.name}`} style={styles.warn}>
                    {` (${t.hostsJoinsGroup(group)})`}
                  </Text>
                ) : null}
              </Text>
            );
          })}
        </View>
      ) : null}
      {joining && !done ? <Points testID="hosts-import-joining" items={t.hostsJoiningPoints} textStyle={styles.warn} role="alert" /> : null}
      {withKeys && !done ? (
        <View style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.label}>{t.hostsTrustKeys}</Text>
            <Points items={t.hostsTrustKeysPoints} textStyle={styles.help} />
          </View>
          <Toggle testID="hosts-trust-keys" accessibilityLabel={t.hostsTrustKeys} value={trustKeys} onValueChange={setTrustKeys} />
        </View>
      ) : null}
      {relay && !done && plan?.kind === 'have' ? (
        <Text testID="hosts-relay-have" style={styles.help}>
          {t.hostsRelayHave(relay)}
        </Text>
      ) : null}
      {relay && !done && plan && plan.kind !== 'have' ? (
        <View style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.label}>{t.hostsUseRelay(relay)}</Text>
            <Text testID="hosts-relay-plan" style={plan.kind === 'replace' ? styles.warn : styles.help}>
              {plan.kind === 'add' ? t.hostsRelayAdds(plan.place) : t.hostsRelayReplaces(plan.replaced)}
            </Text>
            <Text style={styles.help}>{t.hostsUseRelayHelp}</Text>
          </View>
          <Toggle testID="hosts-use-relay" accessibilityLabel={t.hostsUseRelay(relay)} value={useRelay} onValueChange={setUseRelay} />
        </View>
      ) : null}
      {done ? (
        <Text testID="hosts-import-done" style={styles.help}>
          {t.hostsImported(done.added.length, done.skipped.length)}
        </Text>
      ) : (
        <Pressable
          testID="hosts-import-go"
          accessibilityRole="button"
          disabled={fresh.length === 0}
          onPress={go}
          style={[styles.button, fresh.length === 0 && styles.disabled]}
        >
          <Text style={styles.buttonText}>{t.hostsImportGo(fresh.length)}</Text>
        </Pressable>
      )}
      {done ? (
        <Pressable testID="hosts-import-back" accessibilityRole="button" onPress={() => router.back()} style={styles.button}>
          <Text style={styles.buttonText}>{t.backToHosts}</Text>
        </Pressable>
      ) : null}
    </ScrollView>
  );
}

const useStyles = themedStyles((c) => ({
  screen: { flex: 1, backgroundColor: c.background },
  content: { padding: 16, gap: 12 },
  help: { fontSize: 13, color: c.muted, lineHeight: 18 },
  label: { fontSize: 15, color: c.text },
  input: {
    minHeight: 96,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 10,
    padding: 10,
    fontSize: 13,
    color: c.text,
    backgroundColor: c.surface,
    textAlignVertical: 'top',
  },
  error: { fontSize: 13, color: c.error },
  card: { borderWidth: 1, borderColor: c.border, borderRadius: 12, padding: 12, gap: 6, backgroundColor: c.surface },
  item: { fontSize: 14, color: c.text },
  skip: { fontSize: 14, color: c.muted },
  warn: { fontSize: 14, color: c.warning },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  rowText: { flex: 1 },
  button: {
    alignSelf: 'flex-start',
    minHeight: 40,
    justifyContent: 'center',
    paddingHorizontal: 16,
    borderRadius: 10,
    backgroundColor: c.accent,
  },
  buttonText: { fontSize: 15, fontWeight: '600', color: c.onAccent },
  disabled: { opacity: 0.5 },
}));
