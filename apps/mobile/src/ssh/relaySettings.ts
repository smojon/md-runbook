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
 * Saved as `relays.v1` (`[{url}]`). The first token keeps the key of the single relay before
 * 0.38 (`relay.token`), whose address (`relay.url`) is read while there is no list yet, and is
 * still written for an older version of the web app.
 */
import { RelayTokenIssue, relayTokenIssue } from '@md-runbook/ssh/relayRules';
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
/** The first relay's token keeps the key of before 0.38; secure-store keys allow `.` and digits. */
const tokenKey = (i: number): string => (i === 0 ? 'relay.token' : `relay.token.${i + 1}`);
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
 * (public/index.html), so the app would take the address and then fail to connect.
 */
export function relayUrlProblem(url: string): 'invalid' | 'insecure' | 'loopback6' | undefined {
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
  if ((u.protocol === 'ws:' || u.protocol === 'http:') && /^(localhost|127\.0\.0\.1)$/.test(u.hostname)) return undefined;
  if ((u.protocol === 'ws:' || u.protocol === 'http:') && u.hostname === '[::1]') return 'loopback6';
  return u.protocol === 'ws:' || u.protocol === 'http:' ? 'insecure' : 'invalid';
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

/** The relays' addresses as saved (before 0.38: the single relay's, when one was set up). */
async function savedAddresses(): Promise<string[]> {
  const list = await getJson(LIST_KEY, isList);
  if (list) return list.slice(0, MAX_RELAYS).map((e) => e.url);
  const [url, token] = await Promise.all([getJson(URL_KEY, isString), getSecret(tokenKey(0))]);
  return url || token ? [url ?? ''] : [];
}

/** The relays as the settings hold them, in order, with their tokens ('' when none). */
export async function getRelayList(): Promise<RelayEntry[]> {
  const urls = await savedAddresses();
  return Promise.all(urls.map(async (url, i) => ({ url, token: (await getSecret(tokenKey(i))) ?? '' })));
}

/**
 * Save the relays, in order (at most two). An entry with no token is left out, as is one with no
 * address after the first (only the first may be this server's relay). An address that is this
 * server's relay is kept as none, so the user's own address is never replaced by it.
 */
export async function setRelayList(entries: readonly RelayEntry[]): Promise<void> {
  const own = entries.some((e) => e.url.trim() !== '') ? await sameOriginRelay() : undefined;
  const kept: RelayEntry[] = [];
  for (const e of entries) {
    if (e.token === '' || kept.length === MAX_RELAYS) continue;
    const url = e.url.trim();
    const stored = own !== undefined && url.replace(/\/+$/, '') === own ? '' : url;
    if (stored === '' && kept.length > 0) continue;
    kept.push({ url: stored, token: e.token });
  }
  await Promise.all([
    setJson(
      LIST_KEY,
      kept.map((e) => ({ url: e.url })),
    ),
    // An older web app reads the first relay's address here.
    setJson(URL_KEY, kept[0]?.url ?? ''),
    ...Array.from({ length: MAX_RELAYS }, (_, i) => {
      const e = kept[i];
      return e ? setSecret(tokenKey(i), e.token) : deleteSecret(tokenKey(i));
    }),
  ]);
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

/** The first relay's token as saved ('' when none). */
export async function getRelayToken(): Promise<string> {
  return (await getSecret(tokenKey(0))) ?? '';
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
  await setRelayList(s ? [{ url: s.url, token: s.token }] : []);
}

/** Set the first relay's address only (a hosts list that names its relay): its token stays. */
export async function setRelayUrl(url: string): Promise<void> {
  const [first, ...rest] = await getRelayList();
  if (first && first.token !== '') await setRelayList([{ url, token: first.token }, ...rest]);
  // No token yet: the address waits for one (Hosts & settings → Relays shows it).
  else await Promise.all([setJson(LIST_KEY, [{ url: url.trim() }, ...rest.map((e) => ({ url: e.url }))]), setJson(URL_KEY, url.trim())]);
}

/** Tests: ask the page's origin again. */
export function resetSameOriginRelay(): void {
  detected = undefined;
}
