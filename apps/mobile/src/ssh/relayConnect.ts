/**
 * Reaching a host behind a relay (an ops host that only dials out: the relay's pairing mode,
 * docs/design/relay-pairing.md), on every platform. The platform opens the WebSocket (the web:
 * transport.web.ts; the phones: wsStream.ts); this file has what they share:
 *
 * - the relay's addresses (`/v1/server-info`, `/v1/connect?name=`), parsed as the CLI parses them;
 * - the server-info check: protocol 1 with the capability `pair.v1`;
 * - the relays in order: the next one on a bad address or token, a network error, a timeout or
 *   any refusal. The relay holds the WebSocket's upgrade until the host's connector is there, so
 *   every refusal comes before any SSH byte. Once a socket is open, nothing is retried;
 * - refusals in plain words, from the HTTP status and the 503's reason word (one fixed word,
 *   mapped here: nothing a relay sends is shown as such).
 *
 * Tokens travel as the subprotocol `token.<token>`, never in a URL, and are never shown. The
 * relay sees only ciphertext: SSH runs end to end, and the host key is checked as always (it is
 * pinned under the host's hostname and port).
 */
import { PAIR_CAPABILITY, RELAY_NAME, RELAY_PROTOCOL, RELAY_SUBPROTOCOL, relayReason } from '@md-runbook/ssh/relayRules';
import { t } from '../i18n';
import { RelaySettings, getRelayEndpoints, getRelayList, relayTokenProblem, relayUrlProblem } from './relaySettings';

export { RELAY_PROTOCOL, RELAY_SUBPROTOCOL };

/** Per relay, for the server-info check and the WebSocket together. */
export const RELAY_CONNECT_TIMEOUT_MS = 20_000;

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

/** The WebSocket address of a host behind the relay: its name in the query, never a token. */
export function connectUrl(relayUrl: string, name: string): string {
  return `${relayBases(relayUrl).ws}/v1/connect?name=${encodeURIComponent(name)}`;
}

/** The subprotocols a client offers: the protocol, then the token (the relay picks the first). */
export function relayProtocols(token: string): string[] {
  return [RELAY_SUBPROTOCOL, `token.${token}`];
}

export type RelayInfoProblem = 'unreachable' | 'not-relay' | 'old' | 'new' | 'no-pairing';

/**
 * What the relay's /v1/server-info says against what this app needs: undefined when it speaks
 * protocol 1 (and has pairing mode, with `pair`). A 404 is a relay older than server-info.
 */
export async function relayInfoProblem(
  url: string,
  options: { pair?: boolean; fetchFn?: typeof fetch; signal?: AbortSignal } = {},
): Promise<RelayInfoProblem | undefined> {
  let info: { name?: unknown; protocol?: unknown; capabilities?: unknown } | null;
  try {
    const r = await (options.fetchFn ?? fetch)(`${relayBases(url).http}/v1/server-info`, {
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!r.ok) return r.status === 404 ? 'old' : 'unreachable';
    info = (await r.json()) as typeof info;
  } catch {
    return 'unreachable';
  }
  const protocol = info?.protocol;
  if (typeof protocol !== 'number') return 'unreachable';
  if (protocol < RELAY_PROTOCOL) return 'old';
  if (protocol > RELAY_PROTOCOL) return 'new';
  if (!options.pair) return undefined;
  if (info?.name !== 'md-runbook-relay') return 'not-relay';
  const caps = info.capabilities;
  return Array.isArray(caps) && caps.includes(PAIR_CAPABILITY) ? undefined : 'no-pairing';
}

/**
 * A refusal of /v1/connect in plain words, as the CLI and VS Code say it (`HTTP 503 (ops host …
 * not connected to this relay)`). `reason`: the 503's x-md-runbook-reason header, `retryAfter`:
 * a 429's Retry-After, both as the relay sent them (only a fixed word or a number is used).
 */
export function refusalMessage(status: number, name: string, extra: { reason?: string | null; retryAfter?: string | null } = {}): string {
  const r = t.relayRefusal;
  const retry = extra.retryAfter?.trim();
  const words: Record<number, () => string> = {
    400: () => r[400],
    401: () => r[401],
    403: () => r[403](name),
    404: () => r[404],
    429: () => r[429](retry && /^\d{1,6}$/.test(retry) ? retry : undefined),
    503: () => t.relayUnavailable[relayReason(extra.reason) ?? 'no-connector'](name),
    504: () => r[504](name),
  };
  // A number key: nothing from Object.prototype answers.
  const said = Number.isInteger(status) ? words[status]?.() : undefined;
  return `HTTP ${status}${said ? ` (${said})` : ''}`;
}

/**
 * The HTTP status in a failed WebSocket handshake's error message, where the platform says it:
 * React Native on Android (OkHttp: "Expected HTTP 101 response but was '503 …'") and on iOS
 * ("Received bad response code from server: 503."). Undefined when it doesn't (a browser never does).
 */
export function handshakeStatus(message: string | undefined): number | undefined {
  const m = /(?:HTTP 101 response but was '|bad response code from server:?\s*)([1-5]\d\d)\b/i.exec(message ?? '');
  return m ? Number(m[1]) : undefined;
}

/** Every relay failed: one line per relay, in the order tried. */
export class RelayConnectError extends Error {
  constructor(readonly failures: readonly { relay: string; message: string }[]) {
    super(t.relayFailures(failures.map((f) => t.relayFailure(f.relay, f.message))));
    this.name = 'RelayConnectError';
  }
}

/**
 * Opens one relay's WebSocket to `url` with `protocols`: resolves once it is open (and the relay
 * chose RELAY_SUBPROTOCOL), rejects with a message for the user (refusalMessage when the platform
 * tells the status, relayTimedOut after `timeoutMs`). Never retried once resolved.
 */
export type RelaySocketOpener<T> = (url: string, protocols: string[], timeoutMs: number) => Promise<T>;

export interface RelayConnectOptions {
  /** Tried in order (getRelayEndpoints()). */
  relays: readonly Pick<RelaySettings, 'url' | 'token'>[];
  /** The host's name at the relays. */
  name: string;
  /** Per relay (default RELAY_CONNECT_TIMEOUT_MS). */
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

/**
 * Open the WebSocket to the host `name` through the first relay that takes it: each relay's
 * address and token are checked, then its server-info, then `open` is called. Rejects with a
 * RelayConnectError naming each relay's reason when none does.
 */
export async function connectThroughRelays<T>(o: RelayConnectOptions, open: RelaySocketOpener<T>): Promise<{ socket: T; url: string }> {
  const timeoutMs = o.timeoutMs ?? RELAY_CONNECT_TIMEOUT_MS;
  if (o.relays.length === 0) throw new Error(t.relayHostNoRelay);
  const failures: { relay: string; message: string }[] = [];
  for (const [i, relay] of o.relays.entries()) {
    const urlProblem = relayUrlProblem(relay.url);
    // An address that isn't one is named by its place: what was typed may be anything.
    const label = urlProblem ? t.relayNumber(i + 1) : relay.url.trim();
    if (urlProblem) {
      failures.push({ relay: label, message: t.relayUrlProblem[urlProblem] });
      continue;
    }
    if (!RELAY_NAME.test(o.name)) {
      failures.push({ relay: label, message: t.relayNoName });
      continue;
    }
    const tokenProblem = relayTokenProblem(relay.token);
    if (tokenProblem) {
      failures.push({ relay: label, message: t.relayTokenIssue[tokenProblem] });
      continue;
    }
    const started = Date.now();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const info = await relayInfoProblem(relay.url, { pair: true, fetchFn: o.fetchFn, signal: abort.signal });
      if (abort.signal.aborted) throw new Error(t.relayTimedOut(Math.round(timeoutMs / 1000)));
      if (info) throw new Error(t.relayInfo[info]);
      clearTimeout(timer);
      const socket = await open(
        connectUrl(relay.url, o.name),
        relayProtocols(relay.token),
        Math.max(1, timeoutMs - (Date.now() - started)),
      );
      return { socket, url: relay.url.trim() };
    } catch (e) {
      failures.push({ relay: label, message: e instanceof Error ? e.message : String(e) });
    } finally {
      clearTimeout(timer);
    }
  }
  throw new RelayConnectError(failures);
}

/**
 * Why a host behind a relay can't be run on as things are set up, or undefined: no relay, no
 * token, or (web) this server's relay without a relay there. What transportReady(host) says.
 */
export async function relayHostProblem(): Promise<string | undefined> {
  const list = await getRelayList();
  if (list.length === 0) return t.relayHostNoRelay;
  if (list.every((e) => e.token === '')) return t.relayHostNoToken;
  return (await getRelayEndpoints()).length === 0 ? t.relayHostNoRelay : undefined;
}
