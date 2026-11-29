/**
 * The relays: up to two, tried in order, each address with its token (tokens in secure storage:
 * the Keychain or Keystore on the phones, the browser's storage on the web; storage/secure).
 *
 * - The web app reaches hosts with a port through the first relay (`/v1/ssh`): a browser can't
 *   open TCP connections.
 * - Hosts that go through a relay (an ops host that only dials out, `via: 'relay'`) are reached
 *   through either, on every platform (`/v1/connect`, ssh/relayConnect.ts).
 *
 * On the web, a first relay with no address is "this server's relay": the page's own origin,
 * when it answers /v1/server-info as one (a container behind a proxy that sends /v1/ to the relay,
 * or a tunnel). The token is always the user's to give (typed, or from pairing).
 *
 * Saved as `relays.v1` (`[{url}]`), each token under its address's key (tokenKeyFor), as VS Code
 * keeps them. The single relay of before 0.38 (`relay.url`, `relay.token`) is migrated once, and
 * still written for an older version of the web app (a rollback).
 */
import { RelayTokenIssue, relayTokenIssue } from '@md-runbook/ssh/relayRules';
import { Platform } from 'react-native';
import { isE2eBuild } from '../e2e/build';
import { pageOrigin } from '../settings/runtimeConfig';
import { getJson, setJson } from '../storage/kv';
import { deleteSecret, getSecret, setSecret } from '../storage/secure';

/** A relay as it is used: its address (resolved for this server's relay) and token. */
export interface RelaySettings {
  /** `wss://relay.example.net` (the path is added). */
  url: string;
  token: string;
  /** The address is this server's relay (none was set): the page's origin answered as a relay. */
  sameOrigin?: boolean;
}

/** A relay as the settings hold it: `url` '' is this server's relay (web, first relay only). */
export interface RelayEntry {
  url: string;
  /** '' when none is saved. */
  token: string;
}

export const MAX_RELAYS = 2;
const LIST_KEY = 'relays.v1';
const URL_KEY = 'relay.url';
const isString = (v: unknown): v is string => typeof v === 'string';
const isList = (v: unknown): v is { url: string }[] =>
  Array.isArray(v) && v.every((e) => typeof e === 'object' && e !== null && typeof (e as { url?: unknown }).url === 'string');

/**
 * The first character of a token that a browser can't send: the token travels as a WebSocket
 * subprotocol (`token.<token>`), which allows only RFC 7230 token characters, so `new WebSocket`
 * throws on base64's `/` and `=`. undefined when every character is fine (hex always is).
 */
export function badTokenCharacter(token: string): string | undefined {
  return [...token].find((ch) => !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/.test(ch));
}

/**
 * Why this can't be a relay's client token, or undefined (packages/ssh relayRules, as the CLI and
 * VS Code check): empty, a connector's (`mdrbc-`), a character a WebSocket can't send, or shorter
 * than the 24 characters the relay takes. Never the character itself: it is part of a secret.
 */
export function relayTokenProblem(token: string): RelayTokenIssue | undefined {
  return relayTokenIssue(token);
}

/**
 * Why this can't be a relay address, or undefined: wss:// or https:// (ws:// and http:// only for
 * this machine), a host, no user name, query or fragment. ws://[::1] is refused (`loopback6`):
 * the web app's content security policy allows ws:// to localhost and 127.0.0.1 only
 * (public/index.html), so the app would take the address and then fail to connect. On the
 * phones, ws:// and http:// are refused even for this machine (`phone-cleartext`): Android's
 * release builds block cleartext connections; one rule for both phones. Except in a CI device
 * build (isE2eBuild: never a release), for 127.0.0.1 only: the runner's test relay.
 */
export function relayUrlProblem(url: string): 'invalid' | 'insecure' | 'loopback6' | 'phone-cleartext' | undefined {
  const s = url.trim();
  if (s === '' || /[\s\\]/.test(s) || /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(s)) return 'invalid';
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return 'invalid';
  }
  if (!u.hostname || u.username || u.password || u.search || u.hash || s.includes('#') || s.includes('?')) return 'invalid';
  if (u.protocol === 'wss:' || u.protocol === 'https:') return undefined;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
  const e2eRelay = u.hostname === '127.0.0.1' && isE2eBuild();
  if ((u.protocol === 'ws:' || u.protocol === 'http:') && local && Platform.OS !== 'web' && !e2eRelay) return 'phone-cleartext';
  if ((u.protocol === 'ws:' || u.protocol === 'http:') && /^(localhost|127\.0\.0\.1)$/.test(u.hostname)) return undefined;
  if ((u.protocol === 'ws:' || u.protocol === 'http:') && u.hostname === '[::1]') return 'loopback6';
  return u.protocol === 'ws:' || u.protocol === 'http:' ? 'insecure' : 'invalid';
}

/**
 * The WebSocket and HTTP bases of a relay address relayUrlProblem took (wss:// or https://, either
 * works), from the parsed scheme, host and path, without trailing slashes.
 */
export function relayBases(url: string): { ws: string; http: string } {
  const u = new URL(url.trim());
  const secure = u.protocol === 'wss:' || u.protocol === 'https:';
  const rest = `//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  return { ws: `${secure ? 'wss' : 'ws'}:${rest}`, http: `${secure ? 'https' : 'http'}:${rest}` };
}

let detected: Promise<string | undefined> | undefined;

/**
 * The relay on the page's own origin, as `wss://host` (`ws://` for an http page), when the origin
 * answers /v1/server-info as md-runbook-relay; undefined otherwise, and on the phones. Asked once
 * per page load. `fetcher`: tests.
 */
export function sameOriginRelay(fetcher?: typeof fetch): Promise<string | undefined> {
  return (detected ??= (async () => {
    const origin = pageOrigin();
    if (!origin) return undefined;
    try {
      const r = await (fetcher ?? fetch)(`${origin}/v1/server-info`, { cache: 'no-store' });
      if (!r.ok) return undefined;
      const info = (await r.json()) as { name?: unknown; protocol?: unknown } | null;
      // The app's own page (a single-page host answers every path with it) is not JSON: no relay.
      if (info?.name !== 'md-runbook-relay' || typeof info.protocol !== 'number') return undefined;
      return origin.replace(/^http(s?):\/\//, 'ws$1://');
    } catch {
      return undefined;
    }
  })());
}

/**
 * The relay address's key (as VS Code keys its relay tokens: hostList.ts relayKey): the parsed
 * scheme as ws or wss, host and path without trailing slashes, lower-cased. '' is this server's
 * relay. An address that doesn't parse keys as typed, trimmed and lower-cased.
 */
export function relayKeyOf(url: string): string {
  if (url.trim() === '') return '';
  try {
    return relayBases(url).ws.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

/**
 * The secure-storage key of a relay's token. By address, never by place: a changed address has no
 * token until one is entered, so a token never goes to another relay. Secure-store keys allow
 * letters, digits, `.`, `-` and `_` only: anything else is written `_xx` (its code in hex).
 */
export function tokenKeyFor(url: string): string {
  const key = relayKeyOf(url);
  if (key === '') return 'relay.token.this-server';
  return `relay.token.${[...key].map((ch) => (/[A-Za-z0-9.-]/.test(ch) ? ch : `_${ch.codePointAt(0)!.toString(16).padStart(2, '0')}`)).join('')}`;
}

/** Tokens by place (before 0.38 one, `relay.token`; an unreleased 0.38 build also `relay.token.2`). */
const SLOT_KEYS = ['relay.token', 'relay.token.2'] as const;
const MIGRATED_KEY = 'relays.tokensByAddress';
const isTrue = (v: unknown): v is true => v === true;

/** Every relay token's secure-storage key starts so (by address, this server's, by place). */
export const isRelayTokenKey = (key: string): boolean => key === 'relay.token' || key.startsWith('relay.token.');

/**
 * The secure-storage keys relay tokens may sit under, from what kv holds (no migration): each
 * saved address's, this server's, and the old places (storage/freshInstall lists them).
 */
export async function savedRelayTokenKeys(): Promise<string[]> {
  const [list, url] = await Promise.all([getJson(LIST_KEY, isList), getJson(URL_KEY, isString)]);
  const urls = [...(list ?? []).map((e) => e.url), ...(url !== undefined ? [url] : [])];
  return [...new Set([...urls.map(tokenKeyFor), tokenKeyFor(''), ...SLOT_KEYS])];
}

/**
 * Once: the tokens kept by place move to their addresses. Before 0.38 the web app had one relay
 * (`relay.url`, '' for this server's relay, and `relay.token`). On a phone a token without an
 * address (a Keychain entry that outlived a reinstall) is no relay: left alone.
 */
async function migrate(): Promise<void> {
  if (await getJson(MIGRATED_KEY, isTrue)) return;
  const list = await getJson(LIST_KEY, isList);
  let urls: string[];
  if (list) urls = list.slice(0, MAX_RELAYS).map((e) => e.url);
  else {
    const [url, token] = await Promise.all([getJson(URL_KEY, isString), getSecret(SLOT_KEYS[0])]);
    urls = url || token ? [url ?? ''] : [];
  }
  urls = urls.filter((u, i) => u !== '' || (i === 0 && Platform.OS === 'web'));
  for (const [i, url] of urls.entries()) {
    const slot = SLOT_KEYS[i];
    const token = slot ? await getSecret(slot) : null;
    if (token && !(await getSecret(tokenKeyFor(url)))) await setSecret(tokenKeyFor(url), token);
  }
  await setJson(
    LIST_KEY,
    urls.map((url) => ({ url })),
  );
  await deleteSecret(SLOT_KEYS[1]);
  await setJson(MIGRATED_KEY, true);
}

async function savedAddresses(): Promise<string[]> {
  await migrate();
  return ((await getJson(LIST_KEY, isList)) ?? []).slice(0, MAX_RELAYS).map((e) => e.url);
}

/** The relays as the settings hold them, in order, each with its address's token ('' when none). */
export async function getRelayList(): Promise<RelayEntry[]> {
  const urls = await savedAddresses();
  return Promise.all(urls.map(async (url) => ({ url, token: (await getSecret(tokenKeyFor(url))) ?? '' })));
}

/** Why an entry of setRelayList was left out (Relays says so). */
export type RelayDropped = 'this-server-twice' | 'no-address' | 'twice' | 'too-many';

/**
 * Save the relays, in order (at most two); returns why entries were left out.
 *
 * - An entry with neither address nor token is none. On the web, the first may have no address:
 *   this server's relay (an empty token removes it). An address that is this server's relay is
 *   kept as none, so the user's own address is never replaced by it.
 * - An address may wait for its token (a hosts list named it): kept, with no token.
 * - Tokens are written first, by address, then the list; those of addresses no longer listed go.
 */
export async function setRelayList(entries: readonly RelayEntry[]): Promise<RelayDropped[]> {
  const before = await savedAddresses();
  const own = entries.some((e) => e.url.trim() !== '') ? await sameOriginRelay() : undefined;
  const kept: RelayEntry[] = [];
  const dropped: RelayDropped[] = [];
  for (const e of entries) {
    const url = e.url.trim();
    const stored = own !== undefined && url.replace(/\/+$/, '') === own ? '' : url;
    if (stored === '' && e.token === '') continue;
    if (stored === '' && (Platform.OS !== 'web' || kept.length > 0)) {
      dropped.push(Platform.OS !== 'web' ? 'no-address' : 'this-server-twice');
      continue;
    }
    if (kept.some((k) => relayKeyOf(k.url) === relayKeyOf(stored))) {
      dropped.push('twice');
      continue;
    }
    if (kept.length === MAX_RELAYS) {
      dropped.push('too-many');
      continue;
    }
    kept.push({ url: stored, token: e.token });
  }
  for (const e of kept) await (e.token ? setSecret(tokenKeyFor(e.url), e.token) : deleteSecret(tokenKeyFor(e.url)));
  const keptKeys = new Set(kept.map((e) => tokenKeyFor(e.url)));
  for (const url of before) if (!keptKeys.has(tokenKeyFor(url))) await deleteSecret(tokenKeyFor(url));
  await setJson(
    LIST_KEY,
    kept.map((e) => ({ url: e.url })),
  );
  // An older web app (a rollback) reads the first relay here, address and token together.
  const first = kept[0];
  await setJson(URL_KEY, first?.url ?? '');
  await (first?.token ? setSecret(SLOT_KEYS[0], first.token) : deleteSecret(SLOT_KEYS[0]));
  return dropped;
}

/**
 * The relays that can be used, in order: each with a token, this server's relay resolved (and
 * left out where there is none: the phones, or a page whose origin is no relay).
 */
export async function getRelayEndpoints(): Promise<RelaySettings[]> {
  const out: RelaySettings[] = [];
  for (const e of await getRelayList()) {
    if (e.token === '') continue;
    if (e.url !== '') out.push({ url: e.url, token: e.token });
    else {
      const own = await sameOriginRelay();
      if (own) out.push({ url: own, token: e.token, sameOrigin: true });
    }
  }
  return out;
}

/** The first relay's address as set by the user ('' when none: then this server's relay, if any). */
export async function getRelayUrlSetting(): Promise<string> {
  return (await getRelayList())[0]?.url ?? '';
}

/** The first relay that can be used: the web app's relay for hosts with a port (`/v1/ssh`). */
export async function getRelaySettings(): Promise<RelaySettings | undefined> {
  return (await getRelayEndpoints())[0];
}

/**
 * Set up one relay, replacing the list (a pairing from an older device). An empty address keeps
 * "this server's relay"; an empty token (or undefined) removes the relays.
 */
export async function setRelaySettings(s: Pick<RelaySettings, 'url' | 'token'> | undefined): Promise<void> {
  await setRelayList(s && s.token !== '' ? [{ url: s.url, token: s.token }] : []);
}

/** What adding a hosts list's relay does: nothing (yours already), a new place, or the second's. */
export type RelayUrlPlan = { kind: 'have' } | { kind: 'add'; place: number } | { kind: 'replace'; replaced: string };

/** The plan for `url` against the relays as they are (Import hosts says it before you choose). */
export function relayUrlPlan(list: readonly RelayEntry[], url: string): RelayUrlPlan {
  if (list.some((r) => relayKeyOf(r.url) === relayKeyOf(url))) return { kind: 'have' };
  if (list.length < MAX_RELAYS) return { kind: 'add', place: list.length + 1 };
  return { kind: 'replace', replaced: list[MAX_RELAYS - 1]!.url };
}

/**
 * Add a hosts list's relay address: after yours while there is room, else in place of your
 * second (whose token goes with it: Import hosts says so first). Your first relay and its token
 * always stay. The address comes with only the token saved for it, if any: none until you enter
 * one (Relays shows it waiting).
 */
export async function addRelayUrl(url: string): Promise<RelayUrlPlan> {
  const list = await getRelayList();
  const plan = relayUrlPlan(list, url);
  if (plan.kind === 'have') return plan;
  const entry = { url: url.trim(), token: (await getSecret(tokenKeyFor(url))) ?? '' };
  await setRelayList(plan.kind === 'add' ? [...list, entry] : [...list.slice(0, MAX_RELAYS - 1), entry]);
  return plan;
}

/** Tests: ask the page's origin again. */
export function resetSameOriginRelay(): void {
  detected = undefined;
}
