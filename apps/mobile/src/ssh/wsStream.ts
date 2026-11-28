/**
 * iOS and Android: the SSH library's Stream over React Native's WebSocket, for hosts reached
 * through a relay's pairing mode (docs/design/relay-pairing.md, "Phones"). The library's own
 * WebSocketStream is for browsers (it takes a close without wasClean for an error, and counts on
 * a browser's close events); here, from what React Native does (Libraries/WebSocket/WebSocket.js,
 * and the device spike):
 *
 * - a close with 1000, 1001 or 1005 (none) ends the stream; any other code (1006: cut) is an error;
 * - writes go out as binary frames of at most 64 KiB. No bufferedAmount (React Native doesn't
 *   keep it): the SSH channel's window bounds what is in flight (a channel waits for the peer's
 *   window adjust before sending more);
 * - a text frame from the relay is an error;
 * - a failed upgrade is a bare error event, then a close with 1006 whose reason is the platform's
 *   message: the HTTP status is in it (handshakeStatus), the headers are not.
 *
 * openRelayStream: relayConnect.ts's connectThroughRelays (address, name and token checks,
 * server-info pair.v1, relays in order, nothing retried once open) with React Native's WebSocket
 * as the opener (rnRelayOpener). No message ever holds a token.
 */
import { BaseStream } from '@microsoft/dev-tunnels-ssh';
import { Buffer } from 'buffer';
import { RELAY_SUBPROTOCOL } from '@md-runbook/ssh/relayRules';
import { t } from '../i18n';
import {
  RELAY_CONNECT_TIMEOUT_MS,
  RelayConnectOptions,
  RelaySocketOpener,
  connectThroughRelays,
  handshakeStatus,
  refusalMessage,
} from './relayConnect';

export { RELAY_CONNECT_TIMEOUT_MS };

/** The largest frame sent: the relay takes up to 257 KiB, smaller frames interleave better. */
const RELAY_CHUNK = 64 << 10;

/** The part of React Native's WebSocket (Libraries/WebSocket/WebSocket.js) used here. */
export interface RnWebSocket {
  binaryType: string;
  readonly readyState: number;
  /** The subprotocol the server chose (set on open). */
  readonly protocol?: string | null;
  onopen: ((e: unknown) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  /** React Native: a bare Event (the reason comes with the close that follows). */
  onerror: ((e: { message?: unknown }) => void) | null;
  /**
   * After a failure (React Native's websocketFailed): code 1006 and the platform's message as the
   * reason (a refused upgrade's status is in it, never its headers).
   */
  onclose: ((e: { code?: unknown; reason?: unknown }) => void) | null;
  send(data: ArrayBuffer | ArrayBufferView | string): void;
  close(code?: number, reason?: string): void;
}

export type RnWebSocketConstructor = new (url: string, protocols: string[]) => RnWebSocket;

const OPEN = 1;
const NORMAL_CLOSE = new Set([1000, 1001, 1005]);

/** At most 200 characters of a platform's message, with the token (if ever echoed) cut out. */
export function scrub(message: string, token: string): string {
  let s = message;
  // Real tokens have 24 characters or more; a short one would cut words ("short" in "shorter").
  if (token.length >= 8) s = s.split(token).join('…');
  s = s.replace(/token\.[^\s,'"]+/g, 'token.…');
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
}

/** An open relay WebSocket as the SSH library's Stream. */
export class RnWebSocketStream extends BaseStream {
  private ended = false;
  private lastError: string | undefined;

  /** Takes over an open socket (its handlers). Bytes it got before are passed as `early`. */
  constructor(
    private readonly ws: RnWebSocket,
    early: readonly Buffer[] = [],
  ) {
    super();
    for (const b of early) this.onData(b);
    ws.onmessage = (e) => this.message(e.data);
    ws.onerror = (e) => {
      this.lastError = typeof e.message === 'string' ? e.message : undefined;
    };
    ws.onclose = (e) => this.closed_(typeof e.code === 'number' ? e.code : 1005, typeof e.reason === 'string' ? e.reason : '');
  }

  private message(data: unknown): void {
    if (this.ended) return;
    const bytes = binary(data);
    if (!bytes) {
      // A text frame ends the session at the relay too (docs/design/relay-pairing.md, splice).
      this.fail(new Error('the relay sent a text frame'));
      try {
        this.ws.close(1003);
      } catch {
        // Already closing.
      }
      return;
    }
    if (bytes.length > 0) this.onData(bytes);
  }

  private closed_(code: number, reason: string): void {
    if (this.ended) return;
    if (NORMAL_CLOSE.has(code)) {
      this.ended = true;
      this.onEnd();
      this.fireOnClose();
      return;
    }
    const detail = this.lastError ?? reason;
    const why = code === 1006 ? `cut${detail ? `: ${detail}` : ''}` : String(code);
    this.fail(new Error(`the relay closed the connection (${why.length > 200 ? `${why.slice(0, 200)}…` : why})`));
  }

  private fail(error: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.onError(error);
    this.fireOnClose(error);
  }

  async write(data: Buffer): Promise<void> {
    if (this.ended || this.ws.readyState !== OPEN) throw new Error('the relay connection is closed');
    for (let at = 0; at < data.length; at += RELAY_CHUNK) {
      const n = Math.min(RELAY_CHUNK, data.length - at);
      // A view: React Native base64-encodes it at once, so the caller may reuse its buffer after.
      this.ws.send(new Uint8Array(data.buffer, data.byteOffset + at, n));
    }
  }

  async close(error?: Error): Promise<void> {
    const wasEnded = this.ended;
    this.ended = true;
    try {
      if (this.ws.readyState <= OPEN) this.ws.close(1000);
    } catch {
      // Closing twice.
    }
    if (!wasEnded) {
      this.onError(error ?? new Error('the relay connection is closed'));
      this.fireOnClose(error);
    }
  }

  /** As the library's WebSocketStream: disposing closes the socket. */
  dispose(): void {
    if (!this.isDisposed) {
      this.ended = true;
      try {
        if (this.ws.readyState <= OPEN) this.ws.close(1000);
      } catch {
        // Closed already.
      }
    }
    super.dispose();
  }
}

/** A message's bytes (ArrayBuffer, or a view), or undefined for text. */
function binary(data: unknown): Buffer | undefined {
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) return Buffer.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  return undefined;
}

/** What a socket got between its open and the stream taking it over (the SSH banner may). */
const early = new WeakMap<RnWebSocket, Buffer[]>();

const tokenOf = (protocols: readonly string[]): string => protocols.find((p) => p.startsWith('token.'))?.slice('token.'.length) ?? '';

/**
 * connectThroughRelays' opener for React Native: resolves with the open socket once the relay
 * chose RELAY_SUBPROTOCOL; rejects with refusalMessage when the platform tells the status, the
 * platform's message otherwise (scrubbed), relayTimedOut after `timeoutMs`. A socket that opens
 * after the timeout is closed at once (Android can't close one that is still connecting).
 */
export function rnRelayOpener(name: string, WebSocketImpl?: RnWebSocketConstructor): RelaySocketOpener<RnWebSocket> {
  return (url, protocols, timeoutMs) =>
    new Promise<RnWebSocket>((resolve, reject) => {
      const token = tokenOf(protocols);
      const Impl = WebSocketImpl ?? (globalThis.WebSocket as unknown as RnWebSocketConstructor);
      let ws: RnWebSocket;
      try {
        ws = new Impl(url, protocols);
      } catch (e) {
        reject(new Error(scrub(e instanceof Error ? e.message : String(e), token)));
        return;
      }
      ws.binaryType = 'arraybuffer';
      const got: Buffer[] = [];
      let settled = false;
      const fail = (message: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.onmessage = ws.onerror = ws.onclose = null;
        const close = (): void => {
          try {
            ws.close(1000);
          } catch {
            // Closed already.
          }
        };
        ws.onopen = close;
        close();
        reject(new Error(message));
      };
      const timer = setTimeout(() => fail(t.relayTimedOut(Math.max(1, Math.round(timeoutMs / 1000)))), timeoutMs);
      ws.onmessage = (e) => {
        const b = binary(e.data);
        if (b) got.push(b);
      };
      ws.onerror = () => undefined;
      ws.onclose = (e) => {
        const reason = typeof e.reason === 'string' ? e.reason : '';
        const status = handshakeStatus(reason);
        if (status !== undefined) return fail(refusalMessage(status, name));
        fail(reason ? `${t.relayClosed} (${scrub(reason, token)})` : t.relayClosed);
      };
      ws.onopen = () => {
        if (settled) return;
        // Never the value: a relay that picked the offered `token.<t>` would show the token.
        if (ws.protocol !== RELAY_SUBPROTOCOL) return fail(t.relayWrongProtocol);
        settled = true;
        clearTimeout(timer);
        early.set(ws, got);
        resolve(ws);
      };
    });
}

/**
 * A stream to the host `name` through the first relay that takes it (getRelayEndpoints() order).
 * Rejects with relayConnect.ts's RelayConnectError, one line per relay. `WebSocketImpl`: tests.
 */
export async function openRelayStream(options: RelayConnectOptions, WebSocketImpl?: RnWebSocketConstructor): Promise<BaseStream> {
  const { socket } = await connectThroughRelays(options, rnRelayOpener(options.name, WebSocketImpl));
  return new RnWebSocketStream(socket, early.get(socket) ?? []);
}
