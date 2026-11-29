/**
 * The md-runbook relay: lets the web app reach SSH servers. Browsers can't open TCP connections,
 * so the page opens a WebSocket here and the relay copies bytes to and from one allowed SSH
 * server. SSH runs in the browser: the relay sees only encrypted SSH traffic, plus who connects
 * to which host and when (that is what it logs, never the data).
 *
 * Protocol v1:
 *   GET /v1/server-info   {"name":"md-runbook-relay","protocol":1,"version":…,"capabilities":["ssh"]}
 *   GET /healthz          200 "ok"
 *   WS  /v1/ssh?target=host:port   subprotocols "mdrb-relay.v1" and "token.<token>"
 * The token travels as a subprotocol so it never lands in URLs or access logs.
 *
 * Pairing mode (docs/design/relay-pairing.md), with connectors configured; capability "pair.v1":
 *   WS  /v1/connector?name=NAME        a connector's control socket ("mdrb-connector.v1")
 *   WS  /v1/connector/accept?id=ID     its data socket for one session ("mdrb-connector.v1")
 *   WS  /v1/connect?name=NAME          a client ("mdrb-relay.v1"), spliced with that data socket
 *
 * Not an open proxy: allowlisted targets only, a token, an origin list, caps on connections
 * (overall and per client), and clients that fail the token check too often are refused for a while.
 * A session ends after a maximum lifetime. Logs name the token a session used by a short hash.
 *
 * Tokens reload without a restart (`reload`, on SIGHUP in main.ts): connections whose token no
 * longer allows them close, the rest stay. Limits and targets stay as at start.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { IncomingMessage, Server, createServer } from 'node:http';
import { BlockList, LookupFunction, connect, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { NAME, RelayConfig, SourceRange } from './config';
import { Splice, WsLabels, closeSoon, splice, stallLimit, tcpEnd, wsEnd } from './splice';

export const PROTOCOL = 1;
export const SUBPROTOCOL = 'mdrb-relay.v1';
export const CONNECTOR_SUBPROTOCOL = 'mdrb-connector.v1';
/**
 * The largest frame a browser may send. The web app's SSH library sends one SSH packet per
 * frame: its length (4 bytes), the packet, and its MAC. OpenSSH refuses a packet over 256 KiB
 * (PACKET_MAX_SIZE in its packet.c), so a larger frame is never good SSH. 1 KiB to spare.
 */
export const MAX_FRAME = (256 << 10) + 1024;
/** The largest message on a connector's control socket: small JSON only. */
export const MAX_CONTROL_FRAME = 4096;
/**
 * The header a 503 to a client carries: why, as one fixed word, never data of the relay's own.
 * no-connector, connector-gone, busy (the connector is at its session limit), sshd (it can't
 * reach sshd), refused (another reason), stopping (the relay is shutting down).
 */
export const REASON_HEADER = 'x-md-runbook-reason';
export type RefusalReason = 'no-connector' | 'connector-gone' | 'busy' | 'sshd' | 'refused' | 'stopping';
/** How long a client waits for the connector's data socket. */
export const ACCEPT_TIMEOUT_MS = 10_000;
/**
 * A connector silent on a session for this share of the accept timeout gets a ping, with as long
 * again to answer. Silent then, it is dropped and its sessions go to the next connector, which
 * still has the rest of the timeout (4 s of 10).
 */
const PROBE_SHARE = 0.3;
/**
 * A locked address may still register a connector with a valid token (M2), but only up to this
 * many times RELAY_MAX_FAILURES failures in the window: beyond, a brute force, even the right
 * token gets 429. Failures at a locked address keep counting, up to this ceiling.
 */
const CONNECTOR_FAILURE_FACTOR = 10;
/** Client addresses whose failed token checks are remembered at most (the oldest go first). */
const MAX_FAILURE_CLIENTS = 10_000;
/** How long a refused client may take to read the refusal before its socket is closed anyway. */
const REFUSAL_LINGER_MS = 5000;
/** Bytes a waiting client may send before its upgrade (a WebSocket client sends none). */
const MAX_EARLY_BYTES = 64 << 10;
/** Ended session ids remembered, to answer a late connector 410 rather than 404. */
const MAX_ENDED = 10_000;
const ENDED_MS = 60_000;
const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  410: 'Gone',
  429: 'Too Many Requests',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

export interface RelayInfo {
  name: 'md-runbook-relay';
  protocol: number;
  version: string;
  capabilities: string[];
}

export type LogEvent = Record<string, string | number | boolean | undefined> & { event: string };
type LogFields = Record<string, string | number | boolean | undefined>;

export interface Relay {
  server: Server;
  /** Sessions open now (both modes). */
  open(): number;
  /** Clients waiting for their connector now. */
  waiting(): number;
  /** Connectors' control sockets open now. */
  connectors(): number;
  /** Bytes queued towards peers in all open sessions. */
  buffered(): number;
  /** Bytes read from peers in all open sessions. */
  moved(): number;
  /** Client addresses (or IPv6 /64s) with failed token checks remembered now. */
  failureClients(): number;
  /**
   * Takes the tokens of `load()`'s config (tokens, clients, connectors, v1Names), all or none,
   * and closes the connections they no longer allow. A throw or an invalid set keeps the old
   * tokens and logs `reload-failed`. Returns the config taken, or undefined.
   */
  reload(load: () => RelayConfig): RelayConfig | undefined;
  /** Stop accepting, close every connection. */
  close(): Promise<void>;
}

const digest = (s: string): Buffer => createHash('sha256').update(s).digest();
/** The browser's end of a session, in the log. */
const CLIENT_LABELS: WsLabels = { closed: 'client closed', error: 'client error', text: 'text frame', pong: 'no pong', slow: 'slow reader' };
/** The connector's data socket, in the log. */
const CONNECTOR_LABELS: WsLabels = {
  closed: 'connector closed',
  error: 'connector error',
  text: 'connector text frame',
  pong: 'connector no pong',
  slow: 'connector slow reader',
};
function destroySocket(this: Duplex): void {
  this.destroy();
}

/**
 * What a token is called in the log: `token-` and the first 8 hex digits of its SHA-256, as the
 * library server names a token without a label. Says which token a session used, not the token.
 */
export function tokenName(token: string): string {
  return `token-${digest(token).toString('hex').slice(0, 8)}`;
}

/**
 * What the per-client limits count against. An IPv6 address that embeds an IPv4 address counts
 * as that IPv4 address: IPv4-mapped (::ffff:0:0/96), IPv4-translated (SIIT, ::ffff:0:0:0/96),
 * IPv4-compatible (::/96, not :: or ::1) and NAT64's well-known prefix (64:ff9b::/96). Any other
 * IPv6 address counts by its /64: one host or one network usually holds a whole /64, so a client
 * can't pass the limits by changing its address in it.
 */
export function clientKey(address: string): string {
  const a = address.replace(/^\[(.*)\]$/, '$1');
  if (isIP(a.replace(/%.*$/, '')) !== 6) return a;
  const b = ipv6Bytes(a);
  if (!b) return a;
  const zero = (from: number, to: number): boolean => b.slice(from, to).every((x) => x === 0);
  const v4 = b.slice(12).join('.');
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return v4; // ::ffff:a.b.c.d
  if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && zero(10, 12)) return v4; // ::ffff:0:a.b.c.d
  if (zero(0, 12) && v4 !== '0.0.0.0' && v4 !== '0.0.0.1') return v4; // ::a.b.c.d
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return v4; // 64:ff9b::a.b.c.d
  return `${[0, 2, 4, 6].map((i) => ((b[i]! << 8) | b[i + 1]!).toString(16)).join(':')}::/64`;
}

/**
 * What a token opens. v1 (RELAY_TOKEN…): /v1/ssh, and /v1/connect for every name. client
 * (RELAY_CLIENTS_FILE): /v1/connect for its names. connector (RELAY_CONNECTORS_FILE):
 * /v1/connector and /v1/connector/accept for its one name, from its source ranges.
 */
interface TokenEntry {
  digest: Buffer;
  /** The digest in hex: the token's key in the caps and across reloads. */
  key: string;
  /** Its name in the log (tokenName). */
  name: string;
  kind: 'v1' | 'client' | 'connector';
  /** The names a client may reach; `*`: all. */
  names: readonly string[];
  /** The name a connector registers. */
  connector?: string;
  /** A connector's source ranges; undefined: any. */
  sources?: BlockList;
  /** What it allows, as text: a reload keeps an entry whose key and rules stay the same. */
  rules: string;
}

/** The token entries of a config. Throws on a token in two places (loadConfig refuses it too). */
function tokenEntries(config: RelayConfig): TokenEntry[] {
  const entry = (token: string, e: Pick<TokenEntry, 'kind' | 'names' | 'connector'>, ranges: readonly SourceRange[] = []): TokenEntry => {
    let sources: BlockList | undefined;
    if (ranges.length > 0) {
      sources = new BlockList();
      for (const r of ranges) sources.addSubnet(r.address, r.prefix, r.family);
    }
    const d = digest(token);
    const rules = JSON.stringify([e.kind, e.names, e.connector ?? '', ranges.map((r) => `${r.address}/${r.prefix}`)]);
    return { digest: d, key: d.toString('hex'), name: tokenName(token), ...e, sources, rules };
  };
  const entries: TokenEntry[] = [
    // In pairing mode a v1 (web app) token reaches only the names of RELAY_V1_NAMES: none unless
    // listed (threat-model review of option B, L3).
    ...config.tokens.map((t) => entry(t, { kind: 'v1', names: config.v1Names ?? [] })),
    ...(config.clients ?? []).map((c) => entry(c.token, { kind: 'client', names: c.names })),
    ...(config.connectors ?? []).map((c) => entry(c.token, { kind: 'connector', names: [], connector: c.name }, c.sources)),
  ];
  // loadConfig refuses this already; a config built elsewhere must not get round it.
  const kindOf = new Map<string, string>();
  for (const e of entries) {
    if (kindOf.has(e.key) && (e.kind !== 'v1' || kindOf.get(e.key) !== 'v1')) throw new Error('A relay token appears twice: give each its own');
    kindOf.set(e.key, e.kind);
  }
  return entries;
}

/** A connector's control socket. */
interface Connector {
  ws: WebSocket;
  name: string;
  entry: TokenEntry;
  address: string;
  /** Sessions sent to it that wait for its data socket. */
  waiting: Set<Pending>;
  /** Closes it at relay shutdown. */
  shutdown(): void;
  /** Closes it with 1008: a reload removed its token. */
  revoke(): void;
  /** Pings it now; no pong within PROBE_SHARE of the accept timeout drops it. */
  probe(): void;
}

/** A client whose upgrade the relay holds until the connector's data socket arrives. */
interface Pending {
  id: string;
  name: string;
  client: string;
  key: string;
  token: string;
  /** The client's token. */
  entry: TokenEntry;
  req: IncomingMessage;
  socket: Duplex;
  head: Buffer;
  early: Buffer[];
  connector: Connector;
  created: number;
  timer?: NodeJS.Timeout;
  probe?: NodeJS.Timeout;
  /** Takes the relay's listeners off the held socket. */
  detach(): void;
}

/** An open session, as a reload checks it. */
interface Live {
  /** The client's token. */
  entry: TokenEntry;
  /** Pairing mode: the name, the connector's token and its address. */
  name?: string;
  connector?: TokenEntry;
  address?: string;
}

/** RFC 7230 token characters, as in a subprotocol name. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * The subprotocols offered, or undefined when ws would refuse the header: RFC 6455 section 4.1
 * (item 10) asks for a list of tokens, each unique. As ws/lib/subprotocol.js: no empty element,
 * no duplicate. Checked before any work, so ws never refuses an upgrade the relay accepted.
 */
export function parseProtocols(header: string | undefined): string[] | undefined {
  if (header === undefined) return [];
  const all = header.split(',').map((x) => x.replace(/^[ \t]+|[ \t]+$/g, ''));
  if (all.some((x) => !TOKEN.test(x)) || new Set(all).size !== all.length) return undefined;
  return all;
}

/** ws's own checks of a handshake, made before the relay holds an upgrade (ws's keyRegex). */
function handshakeOk(req: IncomingMessage): boolean {
  return (
    req.method === 'GET' &&
    String(req.headers.upgrade ?? '').toLowerCase() === 'websocket' &&
    /^[+/0-9A-Za-z]{22}==$/.test(String(req.headers['sec-websocket-key'] ?? '')) &&
    ['8', '13'].includes(String(req.headers['sec-websocket-version'] ?? ''))
  );
}

/**
 * Upgrades now, or undefined. ws calls back synchronously (no verifyClient), or not at all: it
 * destroys a socket that already ended, and answers a bad handshake itself.
 */
function upgradeNow(wss: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer): WebSocket | undefined {
  let got: WebSocket | undefined;
  wss.handleUpgrade(req, socket, head, (ws) => {
    // At once, before anything else: a bad frame from the peer is an 'error' event, and one with
    // no listener ends the process (review of pairing mode). ws closes the socket itself.
    ws.on('error', () => undefined);
    got = ws;
  });
  return got;
}

/** Answers an upgrade with an HTTP status, and closes the socket once that is out. */
function refuseSocket(socket: Duplex, status: number, headers: Record<string, string> = {}): void {
  const extra = Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('');
  // Closed once the answer is out, as ws does: a client that keeps its side open can't hold
  // the socket. One that never reads is cut off after a while.
  socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\nconnection: close\r\ncontent-length: 0\r\n${extra}\r\n`, () => socket.destroy());
  const linger = setTimeout(() => socket.destroy(), REFUSAL_LINGER_MS).unref();
  socket.once('close', () => clearTimeout(linger));
}

export function createRelay(config: RelayConfig, version: string, log: (e: LogEvent) => void = defaultLog): Relay {
  const pairing = config.pairing ?? (config.connectors ?? []).length > 0;
  const maxPerName = config.maxPerName ?? 32;
  const maxConnectorsPerName = config.maxConnectorsPerName ?? 2;
  const acceptTimeoutMs = config.acceptTimeoutMs ?? ACCEPT_TIMEOUT_MS;
  const stallMs = config.stallMs ?? stallLimit(config.pingIntervalMs);
  const pingSeconds = Math.max(1, Math.round(config.pingIntervalMs / 1000));

  const maxPerToken = config.maxPerToken ?? config.maxConnections;
  // Replaced whole by a reload, never changed in place: a check reads one set of tokens.
  let entries: readonly TokenEntry[] = tokenEntries(config);
  /** The entry of the token that matches, or undefined. */
  const tokenOk = (given: string): TokenEntry | undefined => {
    const d = digest(given);
    // Compare with every token, always, so timing says nothing about which one matched.
    let match: TokenEntry | undefined;
    for (const e of entries) if (timingSafeEqual(d, e.digest)) match = e;
    return match;
  };
  /** Whether a token entry lets a client in at `/v1/connect?name=` (a name) or `/v1/ssh` (none). */
  const clientAllowed = (e: TokenEntry, name: string | undefined): boolean =>
    name === undefined ? e.kind === 'v1' : (e.kind === 'v1' || e.kind === 'client') && (e.names.includes('*') || e.names.includes(name));
  /** 'listed': the host is named in the targets; 'any': only `*:port` allows it (public addresses only). */
  const targetOk = (target: string): 'listed' | 'any' | undefined => {
    const at = target.lastIndexOf(':');
    if (at <= 0) return undefined;
    const host = target.slice(0, at).toLowerCase();
    const port = target.slice(at + 1);
    const rules = config.targets.map((t) => [t.slice(0, t.lastIndexOf(':')).toLowerCase(), t.slice(t.lastIndexOf(':') + 1)] as const);
    if (rules.some(([th, tp]) => tp === port && th === host)) return 'listed';
    return rules.some(([th, tp]) => tp === port && th === '*') ? 'any' : undefined;
  };
  /** Whether a connector token may be used from this address. */
  const sourceOk = (entry: TokenEntry, address: string): boolean => {
    if (!entry.sources) return true;
    const a = address.replace(/^\[(.*)\]$/, '$1').replace(/%.*$/, '');
    const family = isIP(a);
    // An IPv4 range also matches the IPv4-mapped IPv6 form (::ffff:a.b.c.d), as for INTERNAL.
    return family !== 0 && entry.sources.check(a, family === 4 ? 'ipv4' : 'ipv6');
  };

  // Failed token checks per client key, at most maxFailureClients keys and maxFailures times each
  // (a client at the limit is refused before its token is checked). Expired entries are swept
  // every window. When the map is full, expired entries go first; still full (many addresses
  // at once), the oldest key goes. One map for every endpoint.
  const failures = new Map<string, number[]>();
  const maxFailureClients = config.maxFailureClients ?? MAX_FAILURE_CLIENTS;
  const sweepExpired = (now: number): void => {
    for (const key of [...failures.keys()]) failedRecently(key, now);
  };
  // Keys that reached the connector ceiling in their current window: logged once per window.
  const atCeiling = new Set<string>();
  const ceiling = config.maxFailures * CONNECTOR_FAILURE_FACTOR;
  const recordFailure = (key: string, now: number, at: { client: string; name?: string }): void => {
    if (!failures.has(key) && failures.size >= maxFailureClients) {
      sweepExpired(now);
      for (const oldest of failures.keys()) {
        if (failures.size < maxFailureClients) break;
        failures.delete(oldest);
        atCeiling.delete(oldest);
      }
    }
    // At most the connector ceiling per address: the list stays bounded under a brute force.
    failures.set(key, [...(failures.get(key) ?? []), now].slice(-ceiling));
    // Even a valid connector token is refused from here on: the real connector may be among them
    // (anyone behind the cluster's egress address can do this on purpose). Loud, once a window.
    if (!atCeiling.has(key) && failedRecently(key, now) >= ceiling) {
      atCeiling.add(key);
      log({ event: 'connector-ceiling', client: at.client, name: at.name, failures: ceiling, window_s: Math.round(config.failWindowMs / 1000) });
    }
  };
  const failedRecently = (key: string, now: number): number => {
    const list = (failures.get(key) ?? []).filter((t) => now - t < config.failWindowMs);
    if (list.length > 0) failures.set(key, list);
    else failures.delete(key);
    if (list.length < ceiling) atCeiling.delete(key);
    return list.length;
  };
  // Node's timers take at most 2^31-1 ms; a window of 0 (no lockout) still sweeps once a second.
  const sweep = setInterval(() => sweepExpired(Date.now()), Math.min(Math.max(config.failWindowMs, 1000), 2 ** 31 - 1));
  sweep.unref();

  // Client sessions: open ones (both modes) and, in pairing mode, held upgrades. The caps count both.
  // Each session with what a reload checks: the client's token and name (none on /v1/ssh), and
  // in pairing mode the connector's token and address.
  const sessions = new Map<Splice, Live>();
  const pending = new Map<string, Pending>();
  const perClient = new Map<string, number>();
  const perName = new Map<string, number>();
  // Client sessions per token key (TokenEntry.key), from every address: RELAY_MAX_PER_TOKEN.
  const perToken = new Map<string, number>();
  const inUse = (): number => sessions.size + pending.size;
  const add = (map: Map<string, number>, key: string, by: number): void => {
    const n = (map.get(key) ?? 0) + by;
    if (n > 0) map.set(key, n);
    else map.delete(key);
  };
  // Live control sockets per name, oldest first (new sessions go to the oldest).
  const connectors = new Map<string, Connector[]>();
  // Connectors a reload is closing: none of them takes a session handed over.
  const revoking = new WeakSet<Connector>();
  // Session ids that ended unpaired, by the token that may still ask for them (answered 410).
  const ended = new Map<string, { entry: TokenEntry; at: number }>();
  const remember = (id: string, entry: TokenEntry): void => {
    const now = Date.now();
    for (const [old, e] of ended) {
      if (ended.size < MAX_ENDED && now - e.at < ENDED_MS) break;
      ended.delete(old);
    }
    ended.set(id, { entry, at: now });
  };
  const short = (id: string): string => id.slice(0, 8);
  /** The client's address as the connector gets it: an IP address, or `?`. */
  const claim = (address: string): string => (isIP(address.replace(/^\[(.*)\]$/, '$1').replace(/%.*$/, '')) ? address : '?');

  const clientOf = (req: IncomingMessage): string => {
    if (config.trustProxy) {
      const fwd = String(req.headers['x-forwarded-for'] ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (fwd.length > 0) return fwd[fwd.length - 1]!;
    }
    return req.socket.remoteAddress ?? '?';
  };

  const info: RelayInfo = { name: 'md-runbook-relay', protocol: PROTOCOL, version, capabilities: pairing ? ['ssh', 'pair.v1'] : ['ssh'] };
  const corsOrigin = (origin: string | undefined): string | undefined =>
    config.origins.length === 0 ? '*' : origin && config.origins.includes(origin) ? origin : undefined;
  /**
   * The pairing endpoints' Origin rule: none (not a browser), the relay's own, or a listed one.
   * The relay's own is `https://` and the Host, and `http://` too for a local Host.
   */
  const pairOriginOk = (req: IncomingMessage): boolean => {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    if (config.origins.includes(origin)) return true;
    try {
      const own = new URL(`https://${req.headers.host ?? ''}`);
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(own.hostname);
      const given = new URL(origin);
      return given.host === own.host && (given.protocol === 'https:' || (local && given.protocol === 'http:'));
    } catch {
      return false;
    }
  };

  // A request's URL, or undefined when it can't be read: `new URL` throws on such as `//[` or
  // `http://%/`, and a throw in a server handler would end the relay (review of the 2026-11-27 fixes).
  const urlOf = (raw: string | undefined): URL | undefined => {
    try {
      return new URL(raw ?? '/', 'http://relay');
    } catch {
      return undefined;
    }
  };

  const server = createServer((req, res) => {
    const path = urlOf(req.url)?.pathname;
    const headers: Record<string, string> = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    const allow = corsOrigin(req.headers.origin);
    if (allow) headers['access-control-allow-origin'] = allow;
    if (path === undefined) {
      res.writeHead(400, headers).end();
    } else if (req.method === 'GET' && path === '/v1/server-info') {
      res.writeHead(200, { ...headers, 'content-type': 'application/json' }).end(JSON.stringify(info));
    } else if (req.method === 'GET' && path === '/healthz') {
      res.writeHead(200, { ...headers, 'content-type': 'text/plain' }).end('ok');
    } else res.writeHead(404, headers).end();
  });

  const options = { noServer: true, perMessageDeflate: false, autoPong: true } as const;
  // Browsers and clients, both modes.
  const wss = new WebSocketServer({ ...options, maxPayload: MAX_FRAME, handleProtocols: (p) => (p.has(SUBPROTOCOL) ? SUBPROTOCOL : false) });
  // Connectors: control sockets take small JSON only, data sockets SSH packets.
  const connectorProtocol = (p: Set<string>): string | false => (p.has(CONNECTOR_SUBPROTOCOL) ? CONNECTOR_SUBPROTOCOL : false);
  const controlWss = new WebSocketServer({ ...options, maxPayload: MAX_CONTROL_FRAME, handleProtocols: connectorProtocol });
  const dataWss = new WebSocketServer({ ...options, maxPayload: MAX_FRAME, handleProtocols: connectorProtocol });

  const endpoints: Record<string, 'ssh' | 'connect' | 'control' | 'accept'> = pairing
    ? { '/v1/ssh': 'ssh', '/v1/connect': 'connect', '/v1/connector': 'control', '/v1/connector/accept': 'accept' }
    : { '/v1/ssh': 'ssh' };

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Node removes its own 'error' listener on upgrade: without this one, a client that resets the
    // connection while being refused crashes the relay (threat-model review, 2026-11-27). As in the
    // ws README's "Client authentication" example.
    socket.on('error', destroySocket);
    const client = clientOf(req);
    const key = clientKey(client);
    const now = Date.now();
    const refuse = (status: number, why: string, more: LogFields = {}, headers?: Record<string, string>): void => {
      log({ event: 'refused', client, why, status, ...more });
      refuseSocket(socket, status, headers);
    };
    const url = urlOf(req.url);
    if (!url) return refuse(400, 'url');
    const endpoint = Object.hasOwn(endpoints, url.pathname) ? endpoints[url.pathname] : undefined;
    if (!endpoint) return refuse(404, 'path');
    const failed = failedRecently(key, now);
    /** The name asked for, when it is one (never anything else from the request in the log). */
    const nameOf = (u: URL): string | undefined => {
      const n = u.searchParams.get('name') ?? '';
      return NAME.test(n) ? n : undefined;
    };
    const locked = failed >= config.maxFailures;
    const connectorSide = endpoint === 'control' || endpoint === 'accept';
    if (locked && !connectorSide) return refuse(429, 'too many failed tokens');
    // Past the connector ceiling: no token is even compared (review of the M2 fix).
    if (failed >= config.maxFailures * CONNECTOR_FAILURE_FACTOR) return refuse(429, 'too many failed tokens');
    const origin = req.headers.origin;
    // /v1/ssh keeps its rule (any origin while RELAY_ORIGINS is empty); pairing's are stricter.
    if (endpoint === 'ssh' ? config.origins.length > 0 && !(origin && config.origins.includes(origin)) : !pairOriginOk(req))
      return refuse(403, `origin ${origin ?? '-'}`);
    const offered = parseProtocols(req.headers['sec-websocket-protocol']);
    if (!offered) return refuse(400, 'protocol header');
    const wanted = endpoint === 'ssh' || endpoint === 'connect' ? SUBPROTOCOL : CONNECTOR_SUBPROTOCOL;
    if (!offered.includes(wanted)) return refuse(400, 'protocol version');
    const given = offered.find((p) => p.startsWith('token.'))?.slice('token.'.length) ?? '';
    const entry = tokenOk(given);
    // A cluster's connectors share its egress address with everything else there: a neighbour's
    // failed tokens must not lock the ops host out (threat-model review of option B, M2). Only a
    // valid connector token, from its own ranges, passes the lockout; anything else gets the 429.
    if (locked && !(entry?.kind === 'connector' && sourceOk(entry, client))) {
      // Still a failed check: guesses from a locked address count towards the ceiling.
      recordFailure(key, now, { client, name: nameOf(url) });
      return refuse(429, 'too many failed tokens');
    }
    if (entry === undefined) {
      recordFailure(key, now, { client, name: nameOf(url) });
      return refuse(401, 'token');
    }
    const kinds = endpoint === 'ssh' ? ['v1'] : endpoint === 'connect' ? ['v1', 'client'] : ['connector'];
    if (!kinds.includes(entry.kind)) {
      // A connector token where clients go, or the other way: a token in the wrong place counts as wrong.
      recordFailure(key, now, { client, name: nameOf(url) });
      return refuse(401, `${entry.kind} token`, { token: entry.name });
    }
    const token = entry.name;
    if (endpoint === 'connect') return connectClient(req, socket, head, url, entry, client, key, refuse);
    if (endpoint === 'control' || endpoint === 'accept') {
      if (!sourceOk(entry, client)) return refuse(403, 'connector source', { token });
      if (!handshakeOk(req)) return refuse(400, 'handshake', { token });
      return endpoint === 'control' ? registerConnector(req, socket, head, url, entry, client, refuse) : acceptData(req, socket, head, url, entry, client, refuse);
    }

    const target = url.searchParams.get('target') ?? '';
    const allowed = targetOk(target);
    if (!allowed) return refuse(403, `target ${target}`, { token });
    const literal = target.slice(0, target.lastIndexOf(':')).replace(/^\[(.*)\]$/, '$1');
    if (allowed === 'any' && isIP(literal) && isInternal(literal)) return refuse(403, `target ${target} (internal address)`, { token });
    if (inUse() >= config.maxConnections) return refuse(429, 'relay full', { token });
    if ((perClient.get(key) ?? 0) >= config.maxPerClient) return refuse(429, 'client limit', { token });
    if ((perToken.get(entry.key) ?? 0) >= maxPerToken) return refuse(429, 'token limit', { token });
    // ws puts its own 'error' listener on the socket from here on.
    socket.removeListener('error', destroySocket);
    const ws = upgradeNow(wss, req, socket, head);
    if (ws) pipe(ws, client, key, entry, target, allowed === 'any');
  });

  function pipe(ws: WebSocket, client: string, key: string, entry: TokenEntry, target: string, publicOnly: boolean): void {
    const token = entry.name;
    const at = target.lastIndexOf(':');
    const host = target.slice(0, at).replace(/^\[(.*)\]$/, '$1');
    const started = Date.now();
    // Allowed only by `*:port`: a name that resolves to the relay's own or a private network is refused.
    const lookup: LookupFunction = (hostname, options, callback) =>
      dnsLookup(hostname, options, (err, address, family) => {
        const all = Array.isArray(address) ? address.map((a) => a.address) : [address];
        if (!err && all.some((a) => isInternal(a))) return callback(Object.assign(new Error('internal address'), { code: 'EINTERNAL' }), address, family);
        callback(err, address, family);
      });
    const tcp = connect({ host, port: Number(target.slice(at + 1)), timeout: config.connectTimeoutMs, ...(publicOnly ? { lookup } : {}) });
    add(perClient, key, 1);
    add(perToken, entry.key, 1);
    const session = splice(wsEnd(ws, CLIENT_LABELS, config.pingIntervalMs, stallMs), tcpEnd(tcp), {
      maxSessionMs: config.maxSessionMs,
      onEnd: (why, up, down) => {
        sessions.delete(session);
        add(perClient, key, -1);
        add(perToken, entry.key, -1);
        log({ event: 'close', client, token, target, why, up, down, ms: Date.now() - started, open: sessions.size });
      },
    });
    sessions.set(session, { entry });
    log({ event: 'open', client, token, target, open: sessions.size });
  }

  type Refuse = (status: number, why: string, more?: LogFields, headers?: Record<string, string>) => void;

  /** /v1/connect: holds the client's upgrade and asks the name's oldest connector for a data socket. */
  function connectClient(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL, entry: TokenEntry, client: string, key: string, refuse: Refuse): void {
    const token = entry.name;
    const name = url.searchParams.get('name') ?? '';
    const shown = name.slice(0, 64);
    if (!entry.names.includes('*') && !entry.names.includes(name)) return refuse(403, `name ${shown}`, { token });
    if (!NAME.test(name)) return refuse(400, 'name', { token });
    if (!handshakeOk(req)) return refuse(400, 'handshake', { token });
    if (inUse() >= config.maxConnections) return refuse(429, 'relay full', { token, name });
    if ((perClient.get(key) ?? 0) >= config.maxPerClient) return refuse(429, 'client limit', { token, name });
    if ((perName.get(name) ?? 0) >= maxPerName) return refuse(429, 'name limit', { token, name });
    if ((perToken.get(entry.key) ?? 0) >= maxPerToken) return refuse(429, 'token limit', { token, name });
    const connector = connectors.get(name)?.find((c) => c.ws.readyState === WebSocket.OPEN);
    if (!connector) return refuse(503, 'no connector', { token, name }, { [REASON_HEADER]: 'no-connector' });

    const id = randomBytes(16).toString('base64url');
    let early = 0;
    const onData = (b: Buffer): void => {
      early += b.length;
      p.early.push(b);
      if (early > MAX_EARLY_BYTES) socket.destroy();
    };
    const onGone = (): void => left(p);
    const p: Pending = {
      id,
      name,
      client,
      key,
      token,
      entry,
      req,
      socket,
      head,
      early: [],
      connector,
      created: Date.now(),
      detach: () => {
        socket.off('data', onData);
        socket.off('end', onGone);
        socket.off('close', onGone);
      },
    };
    // Read while held, so a client that leaves is seen at once ('end', 'close').
    socket.on('data', onData);
    socket.on('end', onGone);
    socket.on('close', onGone);
    socket.resume();
    pending.set(id, p);
    connector.waiting.add(p);
    add(perClient, key, 1);
    add(perName, name, 1);
    add(perToken, entry.key, 1);
    p.timer = setTimeout(() => fail(p, 504, 'accept timeout'), acceptTimeoutMs);
    p.timer.unref();
    p.probe = setTimeout(() => pending.has(p.id) && p.connector.probe(), acceptTimeoutMs * PROBE_SHARE);
    p.probe.unref();
    connector.ws.send(JSON.stringify({ t: 'session', id, client: claim(client) }));
  }

  /**
   * A session of a connector that went (closed, or no pong to a probe) goes to the next live
   * connector of the name, while the client still waits. False: none, or no time left. A connector
   * that answers keeps its sessions until the accept timeout: a stolen token's second connector
   * gets nothing while the oldest is alive (review of the handover).
   */
  const handOver = (p: Pending, gone: Connector): boolean => {
    if (!pending.has(p.id) || Date.now() - p.created >= acceptTimeoutMs) return false;
    const next = connectors.get(p.name)?.find((c) => c !== gone && c.ws.readyState === WebSocket.OPEN && !revoking.has(c));
    if (!next) return false;
    const silent = p.connector;
    silent.waiting.delete(p);
    p.connector = next;
    next.waiting.add(p);
    log({ event: 'handover', mode: 'pair', client: p.client, token: p.token, name: p.name, session: short(p.id), from: silent.address, to: next.address });
    next.ws.send(JSON.stringify({ t: 'session', id: p.id, client: claim(p.client) }));
    return true;
  };

  /** Takes a held client off the waiting list; `release`: its place in the caps goes too. */
  const unhold = (p: Pending, release: boolean): void => {
    clearTimeout(p.timer);
    clearTimeout(p.probe);
    pending.delete(p.id);
    p.connector.waiting.delete(p);
    p.detach();
    if (release) {
      add(perClient, p.key, -1);
      add(perName, p.name, -1);
      add(perToken, p.entry.key, -1);
      remember(p.id, p.connector.entry);
    }
  };
  /** A held client gets an HTTP refusal (503, 504). */
  const fail = (p: Pending, status: number, why: string, reason?: RefusalReason): void => {
    if (!pending.has(p.id)) return;
    unhold(p, true);
    log({ event: 'refused', mode: 'pair', client: p.client, why, status, token: p.token, name: p.name, session: short(p.id) });
    refuseSocket(p.socket, status, reason ? { [REASON_HEADER]: reason } : {});
  };
  /** A held client went before its connector answered. */
  const left = (p: Pending): void => {
    if (!pending.has(p.id)) return;
    unhold(p, true);
    p.socket.destroy();
    log({ event: 'left', mode: 'pair', client: p.client, token: p.token, name: p.name, session: short(p.id), ms: Date.now() - p.created });
  };

  /** /v1/connector: a connector's control socket. */
  function registerConnector(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL, entry: TokenEntry, address: string, refuse: Refuse): void {
    const token = entry.name;
    const name = url.searchParams.get('name') ?? '';
    if (name !== entry.connector) return refuse(403, `name ${name.slice(0, 64)}`, { token });
    const list = connectors.get(name) ?? [];
    // Per name, not per address: a cluster's connectors may share one. A stale socket goes after
    // a missed pong, so try again after two pings.
    if (list.length >= maxConnectorsPerName) {
      // A stolen token's connectors may hold every slot while the real one is refused: alert on it
      // (threat-model review of option B, M1).
      log({ event: 'connector-refused-limit', name, token, connector: address, others: list.map((x) => x.address).join(',') });
      return refuse(429, 'connector limit', { token, name }, { 'retry-after': String(2 * pingSeconds) });
    }
    socket.removeListener('error', destroySocket);
    const ws = upgradeNow(controlWss, req, socket, head);
    if (!ws) return;

    const since = Date.now();
    let down = false;
    let alive = true;
    let lastPong = since;
    let probing = false;
    const c: Connector = {
      ws,
      name,
      entry,
      address,
      waiting: new Set(),
      shutdown: () => gone('relay stopping', () => closeSoon(ws, 1001)),
      revoke: () => gone('token revoked', () => closeSoon(ws, 1008, 'token revoked')),
      probe: () => {
        if (probing || down) return;
        probing = true;
        const sent = Date.now();
        ws.ping();
        setTimeout(() => {
          probing = false;
          if (lastPong < sent) gone('no pong', () => ws.terminate());
        }, acceptTimeoutMs * PROBE_SHARE).unref();
      },
    };
    const gone = (why: string, end: () => void): void => {
      if (down) return;
      down = true;
      clearInterval(ping);
      end();
      const now = connectors.get(name) ?? [];
      const rest = now.filter((x) => x !== c);
      if (rest.length > 0) connectors.set(name, rest);
      else connectors.delete(name);
      for (const p of [...c.waiting]) if (!handOver(p, c)) fail(p, 503, 'connector gone', 'connector-gone');
      log({ event: 'connector-down', name, token, connector: address, why, ms: Date.now() - since, connectors: rest.length });
    };
    if (list.length > 0) log({ event: 'connector-duplicate', name, token, connector: address, other: list.map((x) => x.address).join(',') });
    connectors.set(name, [...list, c]);
    log({ event: 'connector-up', name, token, connector: address, connectors: list.length + 1 });

    // 1008 (policy violation, RFC 6455 section 7.4.1): not what the protocol allows.
    const violation = (why: string): void => gone(why, () => closeSoon(ws, 1008, why));
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) return violation('binary frame');
      let msg: unknown;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return violation('bad message');
      }
      if (typeof msg !== 'object' || msg === null || Array.isArray(msg) || typeof (msg as { t?: unknown }).t !== 'string') return violation('bad message');
      const m = msg as { t: string; id?: unknown; why?: unknown };
      // Unknown types are ignored: new messages need no new protocol version.
      if (m.t !== 'refuse') return;
      const p = pending.get(String(m.id));
      // Only the connector the session went to may refuse it.
      const why = m.why === 'busy' || m.why === 'sshd' ? m.why : 'other';
      if (p && p.connector === c) fail(p, 503, `connector refused ${why}`, why === 'other' ? 'refused' : why);
    });
    ws.on('close', () => gone('closed', () => undefined));
    ws.on('error', (e: Error & { code?: string }) => gone(`error ${e.code ?? e.message}`, () => undefined));
    ws.on('pong', () => {
      alive = true;
      lastPong = Date.now();
    });
    const ping = setInterval(() => {
      if (!alive) return gone('no pong', () => ws.terminate());
      alive = false;
      ws.ping();
    }, config.pingIntervalMs);
    ping.unref();
    ws.send(JSON.stringify({ t: 'hello', relay: config.relayId ?? 'relay', ping: pingSeconds }));
  }

  /** /v1/connector/accept: a connector's data socket for one held client. */
  function acceptData(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL, entry: TokenEntry, address: string, refuse: Refuse): void {
    const token = entry.name;
    const id = url.searchParams.get('id') ?? '';
    const p = pending.get(id);
    // Bound to the token of the control socket the session went to: another token, even of the
    // same name, gets 404 and the id stays usable.
    // By key: a reload may replace an entry by one of the same token.
    if (!p || p.connector.entry.key !== entry.key) {
      if (!p && ended.get(id)?.entry.key === entry.key) return refuse(410, 'client left', { token, session: short(id) });
      return refuse(404, 'session', { token });
    }
    unhold(p, false);
    const release = (): void => {
      add(perClient, p.key, -1);
      add(perName, p.name, -1);
      add(perToken, p.entry.key, -1);
    };
    const client = p.socket;
    if (client.destroyed || !client.readable || !client.writable) {
      release();
      client.destroy();
      log({ event: 'left', mode: 'pair', client: p.client, token: p.token, name: p.name, session: short(p.id), ms: Date.now() - p.created });
      return refuse(410, 'client left', { token, session: short(id) });
    }
    // The data socket first, the client last: a failure leaves the client plain HTTP to read.
    socket.removeListener('error', destroySocket);
    const dws = upgradeNow(dataWss, req, socket, head);
    if (!dws) {
      // ws answered the connector itself, or its socket had ended.
      release();
      log({ event: 'refused', mode: 'pair', client: p.client, why: 'data socket', status: 503, token: p.token, name: p.name, session: short(p.id) });
      return refuseSocket(client, 503, { [REASON_HEADER]: 'connector-gone' });
    }
    client.removeListener('error', destroySocket);
    const cws = upgradeNow(wss, p.req, client, Buffer.concat([p.head, ...p.early]));
    if (!cws) {
      release();
      closeSoon(dws, 1011);
      log({ event: 'left', mode: 'pair', client: p.client, token: p.token, name: p.name, session: short(p.id), ms: Date.now() - p.created });
      return;
    }
    pair(cws, dws, p, entry, address);
  }

  function pair(cws: WebSocket, dws: WebSocket, p: Pending, connectorEntry: TokenEntry, connector: string): void {
    const started = Date.now();
    const at = { client: p.client, token: p.token, name: p.name, session: short(p.id), connector };
    const session = splice(wsEnd(cws, CLIENT_LABELS, config.pingIntervalMs, stallMs), wsEnd(dws, CONNECTOR_LABELS, config.pingIntervalMs, stallMs), {
      maxSessionMs: config.maxSessionMs,
      onEnd: (why, up, down) => {
        sessions.delete(session);
        add(perClient, p.key, -1);
        add(perName, p.name, -1);
        add(perToken, p.entry.key, -1);
        log({ event: 'close', mode: 'pair', ...at, why, up, down, ms: Date.now() - started, open: sessions.size });
      },
    });
    sessions.set(session, { entry: p.entry, name: p.name, connector: connectorEntry, address: connector });
    log({ event: 'open', mode: 'pair', ...at, wait: started - p.created, open: sessions.size });
  }

  let stopped = false;
  /**
   * Swaps in the tokens of `load()` and closes what they no longer allow. All of it runs at once,
   * between two events: a handshake is checked against the old tokens or the new, never a mix.
   * A held client was checked against the old ones, so it is checked again here.
   */
  function reload(load: () => RelayConfig): RelayConfig | undefined {
    let next: RelayConfig;
    let fresh: TokenEntry[];
    try {
      if (stopped) throw new Error('the relay is stopping');
      next = load();
      // The endpoints are set at start. loadConfig can't flip this (the file variables stay), a
      // config built elsewhere could.
      if ((next.pairing ?? (next.connectors ?? []).length > 0) !== pairing) throw new Error('a reload cannot turn pairing mode on or off: restart the relay');
      fresh = tokenEntries(next);
    } catch (e) {
      // loadConfig's messages never hold a token (config.ts, shown).
      const why = e instanceof Error ? e.message : String(e);
      log({ event: 'reload-failed', why, kept: 'the old tokens stay valid', tokens: new Set(entries.map((x) => x.key)).size });
      return undefined;
    }
    // An unchanged token keeps its entry; a changed one gets a new entry, under the same key.
    const before = new Map(entries.map((e) => [e.key, e]));
    const kept = fresh.map((e) => {
      const old = before.get(e.key);
      return old !== undefined && old.rules === e.rules ? old : e;
    });
    const now = new Map(kept.map((e) => [e.key, e]));
    const added = [...now.keys()].filter((k) => !before.has(k)).length;
    const removed = [...before.keys()].filter((k) => !now.has(k)).length;
    const changed = [...now.values()].filter((e) => before.has(e.key) && before.get(e.key) !== e).length;
    entries = kept;

    // What each connection would need now; a connection still allowed takes the new entry.
    const asClient = (e: TokenEntry, name: string | undefined): TokenEntry | undefined => {
      const n = now.get(e.key);
      return n !== undefined && clientAllowed(n, name) ? n : undefined;
    };
    const asConnector = (e: TokenEntry, name: string, address: string): TokenEntry | undefined => {
      const n = now.get(e.key);
      return n !== undefined && n.kind === 'connector' && n.connector === name && sourceOk(n, address) ? n : undefined;
    };
    let closed = 0;
    // Each close on its own: one that throws must not leave the rest open (review).
    const close = (token: string, end: () => void): void => {
      try {
        end();
        closed++;
      } catch (e) {
        log({ event: 'reload-error', token, why: e instanceof Error ? e.message : String(e) });
      }
    };
    // Held clients first: they must not be handed to another connector below.
    for (const p of [...pending.values()]) {
      const n = asClient(p.entry, p.name);
      if (n) p.entry = n;
      else {
        // The token is still a client's, but not for this name: 403, as at the handshake.
        const still = now.get(p.entry.key);
        const named = still !== undefined && (still.kind === 'v1' || still.kind === 'client');
        close(p.token, () => (named ? fail(p, 403, `name ${p.name} revoked`) : fail(p, 401, 'token revoked')));
      }
    }
    for (const [session, live] of [...sessions]) {
      const n = asClient(live.entry, live.name);
      const c = live.connector && asConnector(live.connector, live.name ?? '', live.address ?? '');
      if (n && (live.connector === undefined || c)) {
        live.entry = n;
        if (c) live.connector = c;
      } else close(live.entry.name, () => session.stop('revoked'));
    }
    // All marked first: a waiting session goes only to a connector that stays.
    const doomed: Connector[] = [];
    for (const list of connectors.values())
      for (const c of list) {
        const n = asConnector(c.entry, c.name, c.address);
        if (n) c.entry = n;
        else {
          doomed.push(c);
          revoking.add(c);
        }
      }
    for (const c of doomed) close(c.entry.name, () => c.revoke());
    // An emptied file is a revocation, never refused: nothing of that kind gets in until tokens
    // come back. Said loudly (review).
    const kinds = new Set([...now.values()].map((e) => e.kind));
    const none = [
      ...(kinds.has('v1') || kinds.has('client') ? [] : ['no client tokens left: no client can connect']),
      ...(pairing && !kinds.has('connector') ? ['no connector tokens left: no connector can register'] : []),
    ];
    log({ event: 'reload', tokens: now.size, added, removed, changed, closed, ...(none.length > 0 ? { warning: none.join('; ') } : {}) });
    return next;
  }

  return {
    server,
    open: () => sessions.size,
    waiting: () => pending.size,
    connectors: () => [...connectors.values()].reduce((n, l) => n + l.length, 0),
    buffered: () => [...sessions.keys()].reduce((n, s) => n + s.buffered(), 0),
    moved: () => [...sessions.keys()].reduce((n, s) => n + s.moved(), 0),
    failureClients: () => failures.size,
    reload,
    close: () =>
      new Promise<void>((resolve) => {
        stopped = true;
        clearInterval(sweep);
        for (const session of [...sessions.keys()]) session.stop('shutdown');
        for (const p of [...pending.values()]) fail(p, 503, 'relay stopping', 'stopping');
        for (const list of [...connectors.values()]) for (const c of list) c.shutdown();
        wss.close();
        controlWss.close();
        dataWss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// Parsed, not compared as text: `0:0:0:0:0:0:0:1`, `::ffff:7f00:1` and NAT64 `64:ff9b::a00:1` are
// loopback or private too (security review, 2026-11-16). An IPv4 rule also matches its IPv4-mapped
// IPv6 address (::ffff:a.b.c.d).
const INTERNAL = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const)
  INTERNAL.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['::ffff:0:0:0', 96], // IPv4-translated
  // NAT64 (64:ff9b::/32): judged by the IPv4 address in its two known forms (nat64Ipv4).
  ['100::', 64], // discard
  ['2001::', 32], // Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['3fff::', 20], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated, still routed on some networks)
  ['ff00::', 8], // multicast
] as const)
  INTERNAL.addSubnet(net, bits, 'ipv6');

/** The 16 bytes of an IPv6 address (`::`, a trailing dotted IPv4 and a `%zone` allowed), or undefined. */
function ipv6Bytes(address: string): number[] | undefined {
  let a = address.replace(/%.*$/, '');
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (v4) {
    const [x, y, z, w] = v4.slice(1).map(Number) as [number, number, number, number];
    a = `${a.slice(0, v4.index)}${((x << 8) | y).toString(16)}:${((z << 8) | w).toString(16)}`;
  }
  const halves = a.split('::');
  if (halves.length > 2) return undefined;
  const words = (s: string): string[] => (s === '' ? [] : s.split(':'));
  const head = words(halves[0]!);
  const tail = halves.length === 2 ? words(halves[1]!) : [];
  const all = halves.length === 2 ? [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail] : head;
  if (all.length !== 8 || all.some((w) => !/^[0-9a-f]{1,4}$/i.test(w))) return undefined;
  return all.flatMap((w) => [parseInt(w, 16) >> 8, parseInt(w, 16) & 0xff]);
}

/**
 * The IPv4 address a NAT64 address stands for, or `'unknown'` when it can't be told: in the
 * well-known prefix 64:ff9b::/96 it is the last 32 bits (RFC 6052). In the local-use 64:ff9b:1::/48
 * only the /96 form (64:ff9b:1::a.b.c.d) is read; another layout of the /48 could put the address
 * elsewhere, so it is refused. So is the rest of 64:ff9b::/32 (64:ff9b::ffff:a00:1,
 * 64:ff9b:a00:1::): a translator may map it too. Undefined: not in 64:ff9b::/32.
 */
function nat64Ipv4(address: string): string | 'unknown' | undefined {
  const b = ipv6Bytes(address);
  if (!b) return undefined;
  const v4 = (): string => b.slice(12).join('.');
  const zero = (from: number, to: number): boolean => b.slice(from, to).every((x) => x === 0);
  if (b[0] !== 0x00 || b[1] !== 0x64 || b[2] !== 0xff || b[3] !== 0x9b) return undefined;
  if (zero(4, 12)) return v4(); // 64:ff9b::/96
  if (b[4] === 0x00 && b[5] === 0x01 && zero(6, 12)) return v4(); // 64:ff9b:1::/96
  return 'unknown';
}

/**
 * Loopback, private, link-local, multicast, reserved, and IPv6 forms that embed an IPv4 address.
 * A NAT64 address counts as the IPv4 address it embeds: a DNS64-only relay reaches public IPv4
 * hosts through 64:ff9b::/96, never internal ones.
 */
export function isInternal(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return INTERNAL.check(address, 'ipv4');
  if (family !== 6) return false;
  const nat64 = nat64Ipv4(address);
  if (nat64 !== undefined) return nat64 === 'unknown' || INTERNAL.check(nat64, 'ipv4');
  return INTERNAL.check(address, 'ipv6');
}

function defaultLog(e: LogEvent): void {
  console.log(JSON.stringify({ t: new Date().toISOString(), ...e }));
}
