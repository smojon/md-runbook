/**
 * The client side of the relay's pairing mode (apps/relay, protocol v1 with capability
 * `pair.v1`): reach an ops host that only dials out. The ops host's connector keeps a control
 * connection to the relay; a client asks for the host by name, and the relay splices the two
 * WebSockets once the connector's data socket for this session is there. Until then the relay
 * holds the client's upgrade, so every refusal (503 no connector, 504 timeout, 401/403 token,
 * 429 limits) is a plain HTTP answer before any SSH byte: the next relay can be tried safely.
 * Once the WebSocket is open, SSH bytes may flow, and nothing is retried.
 *
 *   GET {relay}/v1/server-info   protocol 1, capabilities include "pair.v1"
 *   WS  {relay}/v1/connect?name=NAME   subprotocols "mdrb-relay.v1" and "token.<token>"
 *
 * The relay sees only ciphertext: SSH runs end to end, and the host key is checked as always.
 *
 * `@md-runbook/ssh/relay`: no SSH library here (the CLI's ProxyCommand bundles only this and ws);
 * connectRelay in node.ts wraps it for RemoteSession, as connectTcp does a TCP socket.
 */
import { Duplex } from 'node:stream';
import { ClientRequest, IncomingMessage, get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { WebSocket } from 'ws';

export const RELAY_PROTOCOL = 1;
export const RELAY_SUBPROTOCOL = 'mdrb-relay.v1';
export const PAIR_CAPABILITY = 'pair.v1';
/** A host's name at the relay (the relay checks the same). */
export const RELAY_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The largest frame sent: the relay takes up to 257 KiB, smaller frames interleave better. */
export const RELAY_CHUNK = 64 << 10;
/** Bytes queued towards the relay above which no more are taken (the relay's HIGH_WATER). */
export const RELAY_HIGH_WATER = 1 << 20;
/** The largest frame taken from the relay: its MAX_FRAME (one SSH packet and 1 KiB). */
export const RELAY_MAX_FRAME = (256 << 10) + 1024;

export interface RelayEndpoint {
  /** `wss://relay.example.net` (or `https://`); `ws://` only to localhost and 127.0.0.1. */
  url: string;
  token: string;
}

export interface RelayConnectOptions {
  /** Tried in order: the next one on a network error, a timeout or any refusal. */
  relays: readonly RelayEndpoint[];
  /** The ops host's name at the relay. */
  name: string;
  /** Per relay, for the server-info check and the WebSocket together (default 20 s). */
  timeoutMs?: number;
}

/** Every relay failed: one entry per relay, in the order tried. */
export class RelayConnectError extends Error {
  constructor(readonly failures: readonly { url: string; message: string }[]) {
    super(failures.length === 1 ? `${failures[0]!.url}: ${failures[0]!.message}` : `no relay could connect: ${failures.map((f) => `${f.url}: ${f.message}`).join('; ')}`);
    this.name = 'RelayConnectError';
  }
}

/**
 * Why this can't be a relay address, or undefined: wss:// or https:// (ws:// and http:// only to
 * localhost and 127.0.0.1), a host, no user name, query or fragment. As the app's relayUrlProblem.
 */
export function relayUrlProblem(url: string): string | undefined {
  const s = url.trim();
  if (s === '' || /[\s\\]/.test(s) || /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(s)) return 'not a relay address';
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return 'not a relay address';
  }
  if (!u.hostname || u.username || u.password || u.search || u.hash || s.includes('#') || s.includes('?')) return 'not a relay address (no user, query or fragment)';
  if (u.protocol === 'wss:' || u.protocol === 'https:') return undefined;
  if ((u.protocol === 'ws:' || u.protocol === 'http:') && /^(localhost|127\.0\.0\.1)$/.test(u.hostname)) return undefined;
  return u.protocol === 'ws:' || u.protocol === 'http:' ? 'needs wss:// (ws:// only to localhost or 127.0.0.1)' : 'needs wss://';
}

/** A connector's token (the relay's RELAY_CONNECTORS_FILE) starts with this; no client token does. */
export const CONNECTOR_TOKEN_PREFIX = 'mdrbc-';

/** The relay refuses shorter tokens of any kind (apps/relay). */
export const RELAY_TOKEN_MIN_LENGTH = 24;

/**
 * Why this can't be a client token, or undefined: empty, a connector's token (`mdrbc-`: the relay
 * would refuse it and count a failed check), a character a subprotocol can't carry (RFC 7230
 * token characters), or shorter than the relay takes.
 */
export function relayTokenProblem(token: string): string | undefined {
  if (token === '') return 'the token is empty';
  if (token.startsWith(CONNECTOR_TOKEN_PREFIX)) return `this is a connector's token (${CONNECTOR_TOKEN_PREFIX}…), not a client token: use the token the relay's operator gave you for clients`;
  const bad = [...token].find((ch) => !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/.test(ch));
  if (bad === undefined) return token.length < RELAY_TOKEN_MIN_LENGTH ? `the token is shorter than ${RELAY_TOKEN_MIN_LENGTH} characters: the relay refuses it` : undefined;
  // Described, never shown: it is part of a secret.
  const kind =
    bad === ' ' || bad === '\t'
      ? 'a space'
      : /[\x00-\x1f\x7f]/.test(bad)
        ? 'a control character'
        : bad.codePointAt(0)! > 0x7f
          ? 'a non-ASCII character'
          : 'punctuation that is not allowed (such as / = , ; : " or brackets)';
  return `the token holds ${kind}, which a WebSocket subprotocol can't carry`;
}

/**
 * The WebSocket and HTTP bases of a relay address relayUrlProblem took, built from the parsed
 * scheme, host and path (so WSS://, HTTPS:// and ws:/localhost work), without trailing slashes.
 */
export function relayBases(url: string): { ws: string; http: string } {
  const u = new URL(url.trim());
  const secure = u.protocol === 'wss:' || u.protocol === 'https:';
  const rest = `//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  return { ws: `${secure ? 'wss' : 'ws'}:${rest}`, http: `${secure ? 'https' : 'http'}:${rest}` };
}

/**
 * Why a relay's 503 came, from its x-md-runbook-reason header: one fixed word, mapped here, so
 * nothing the relay sends is printed as such. An older relay sends none.
 */
function unavailable(name: string, reason: string | undefined): string {
  const words: Record<string, string> = {
    busy: `ops host ${name} is busy (its connector is at its session limit)`,
    sshd: `ops host ${name}: its connector can't reach sshd`,
    'connector-gone': `ops host ${name}: its connector went away`,
    refused: `ops host ${name}: its connector refused the session`,
    stopping: 'the relay is stopping (a restart or an update): try again shortly',
  };
  return (reason !== undefined && Object.hasOwn(words, reason) ? words[reason] : undefined) ?? `ops host ${name} not connected to this relay`;
}

/** A refusal of /v1/connect in plain words (docs/design/relay-pairing.md, status codes). */
function refusal(status: number, name: string, retryAfter: string | undefined, reason?: string): string {
  const words: Record<number, string> = {
    400: 'the relay could not use the request',
    401: 'token refused',
    403: `token not allowed for ${name} (or the origin is not allowed)`,
    404: 'this relay has no pairing mode',
    429: `too many connections or failed tokens at the relay${retryAfter ? `, retry after ${retryAfter} s` : ''}`,
    503: unavailable(name, reason),
    504: `ops host ${name} didn't answer`,
  };
  return `HTTP ${status}${words[status] ? ` (${words[status]})` : ''}`;
}

/** Server-info answers are a few dozen bytes: more is not a relay. */
const MAX_INFO_BYTES = 16 << 10;

/**
 * GET server-info: the status and body, or a network error. node:http, not fetch: fetch refuses
 * the "bad ports" of the Fetch standard (9, 6000, 10080…), which a relay may well listen on.
 */
function getInfo(url: string, signal: AbortSignal): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const get = url.startsWith('https:') ? httpsGet : httpGet;
    const req = get(url, { signal, headers: { accept: 'application/json' } }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (b: Buffer) => {
        size += b.length;
        if (size > MAX_INFO_BYTES) return void req.destroy(new Error('server-info answer too long'));
        chunks.push(b);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

/** The relay's server-info: undefined when it speaks protocol 1 with pairing, else why not. */
async function checkServerInfo(http: string, signal: AbortSignal): Promise<string | undefined> {
  let r: { status: number; body: string };
  try {
    r = await getInfo(`${http}/v1/server-info`, signal);
  } catch (e) {
    return `server-info unreachable (${causeOf(e)})`;
  }
  if (r.status !== 200) return `server-info: HTTP ${r.status} (not an md-runbook relay?)`;
  let info: { name?: unknown; protocol?: unknown; capabilities?: unknown } | null;
  try {
    info = JSON.parse(r.body) as typeof info;
  } catch {
    return 'server-info is not JSON (not an md-runbook relay?)';
  }
  const protocol = info?.protocol;
  if (info?.name !== 'md-runbook-relay' || typeof protocol !== 'number') return 'not an md-runbook relay';
  if (protocol < RELAY_PROTOCOL) return `relay protocol ${protocol} is too old (needs ${RELAY_PROTOCOL})`;
  if (protocol > RELAY_PROTOCOL) return `relay protocol ${protocol} is too new for this version (speaks ${RELAY_PROTOCOL})`;
  const caps = info.capabilities;
  if (!Array.isArray(caps) || !caps.includes(PAIR_CAPABILITY)) return `this relay has no pairing mode (no ${PAIR_CAPABILITY} in its server-info)`;
  return undefined;
}

/** A network error's code (ECONNREFUSED…) or message. */
function causeOf(e: unknown): string {
  const err = e as NodeJS.ErrnoException | undefined;
  return err?.code ?? (err instanceof Error ? err.message : String(e));
}

/** One relay: the server-info check, then the WebSocket. Resolves once it is open. */
function tryRelay(relay: RelayEndpoint, name: string, timeoutMs: number): Promise<WebSocket> {
  const problem = relayUrlProblem(relay.url) ?? relayTokenProblem(relay.token);
  if (problem) return Promise.reject(new Error(problem));
  const { ws: wsBase, http } = relayBases(relay.url);
  const started = Date.now();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const timedOut = (): Error => new Error(`timed out after ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} s` : `${timeoutMs} ms`}`);
  return (async () => {
    try {
      const info = await checkServerInfo(http, abort.signal);
      if (abort.signal.aborted) throw timedOut();
      if (info) throw new Error(info);
      return await new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}/v1/connect?name=${encodeURIComponent(name)}`, [RELAY_SUBPROTOCOL, `token.${relay.token}`], {
          perMessageDeflate: false,
          followRedirects: false,
          maxPayload: RELAY_MAX_FRAME,
          handshakeTimeout: Math.max(1, timeoutMs - (Date.now() - started)),
        });
        let settled = false;
        const fail = (e: Error): void => {
          if (settled) return;
          settled = true;
          abort.signal.removeEventListener('abort', onAbort);
          ws.terminate();
          reject(e);
        };
        const onAbort = (): void => fail(timedOut());
        abort.signal.addEventListener('abort', onAbort);
        // A refusal: the relay answered with a plain HTTP status instead of the upgrade.
        ws.on('unexpected-response', (req: ClientRequest, res: IncomingMessage) => {
          const status = res.statusCode ?? 0;
          res.resume();
          req.destroy();
          const retry = res.headers['retry-after'];
          const reason = res.headers['x-md-runbook-reason'];
          fail(new Error(refusal(status, name, typeof retry === 'string' && /^\d{1,6}$/.test(retry) ? retry : undefined, typeof reason === 'string' ? reason : undefined)));
        });
        ws.on('error', (e: NodeJS.ErrnoException) => fail(new Error(/handshake has timed out/i.test(e.message) ? timedOut().message : (e.code ?? e.message))));
        ws.once('open', () => {
          // Never the value: a relay that picks the offered `token.<t>` would print the token.
          if (ws.protocol !== RELAY_SUBPROTOCOL) return fail(new Error(`the relay chose another subprotocol than ${RELAY_SUBPROTOCOL}`));
          if (settled) return;
          // The host's first bytes (the SSH banner) may have come with the upgrade answer, and
          // ws would emit them before the caller's listeners are on: held until it resumes.
          ws.pause();
          settled = true;
          abort.signal.removeEventListener('abort', onAbort);
          ws.removeAllListeners('error');
          resolve(ws);
        });
      });
    } finally {
      clearTimeout(timer);
    }
  })();
}

/**
 * Open the WebSocket to the host `name` through the first relay that takes it. Rejects with a
 * RelayConnectError naming every relay's reason when none does. Never retries once open.
 * The socket comes paused (ws.pause()): call ws.resume() once its 'message' listener is on.
 */
export async function openRelaySocket(options: RelayConnectOptions): Promise<{ ws: WebSocket; url: string }> {
  const { relays, name } = options;
  const timeoutMs = options.timeoutMs ?? 20_000;
  if (relays.length === 0) throw new RelayConnectError([{ url: '-', message: 'no relay given' }]);
  if (!RELAY_NAME.test(name)) throw new RelayConnectError(relays.map((r) => ({ url: r.url, message: `"${name}" is not a host name at a relay (a-z, 0-9 and -, up to 63)` })));
  const failures: { url: string; message: string }[] = [];
  for (const relay of relays) {
    try {
      return { ws: await tryRelay(relay, name, timeoutMs), url: relay.url };
    } catch (e) {
      failures.push({ url: relay.url, message: e instanceof Error ? e.message : String(e) });
    }
  }
  throw new RelayConnectError(failures);
}

/**
 * An open relay WebSocket as a byte stream: binary frames in, writes out in frames of at most
 * RELAY_CHUNK. A write completes once its bytes are with the operating system, so at most one
 * write (and the stream's own buffer) waits towards the relay; a reader that stops reading
 * pauses the WebSocket (and so the relay, by TCP flow control). A text frame, and a close with
 * a code other than 1000, 1001 or 1005, are errors. Ending the stream closes with 1000.
 */
export function relayDuplex(ws: WebSocket): Duplex {
  let paused = false;
  const stream = new Duplex({
    allowHalfOpen: false,
    read() {
      if (paused) {
        paused = false;
        ws.resume();
      }
    },
    write(chunk: Buffer, _encoding, callback) {
      if (ws.readyState !== WebSocket.OPEN) return callback(new Error('the relay connection is closed'));
      let last: Buffer = chunk;
      for (let at = 0; at < chunk.length; at += RELAY_CHUNK) {
        last = chunk.subarray(at, at + RELAY_CHUNK);
        if (at + RELAY_CHUNK < chunk.length) ws.send(last, { binary: true });
      }
      // Done once handed to the operating system, as a TCP socket's write: ws keeps a reference
      // to the caller's buffer until then, and the caller may reuse it once the write is done.
      ws.send(last, { binary: true }, (e) => callback(e ?? undefined));
    },
    final(callback) {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000);
      callback();
    },
    destroy(err, callback) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        if (err) ws.terminate();
        else ws.close(1000);
      }
      callback(err);
    },
  });
  ws.on('message', (data: Buffer, isBinary: boolean) => {
    if (stream.destroyed) return;
    if (!isBinary) {
      ws.close(1003);
      stream.destroy(new Error('the relay sent a text frame'));
      return;
    }
    if (!stream.push(data) && !paused) {
      paused = true;
      ws.pause();
    }
  });
  // A normal close ends the stream; any other (1006 cut, 1011 error…) is an error.
  ws.on('close', (code: number) => {
    if (code === 1000 || code === 1001 || code === 1005) stream.push(null);
    else stream.destroy(new Error(`the relay closed the connection (${code})`));
  });
  ws.on('error', (e) => stream.destroy(e));
  // openRelaySocket hands the socket over paused.
  ws.resume();
  return stream;
}
