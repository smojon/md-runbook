/**
 * Copies bytes between two ends of a session: a WebSocket and a TCP socket (v1, `/v1/ssh`), or
 * two WebSockets (pairing mode). Each end says when it has room again, so a slow reader on one
 * side pauses reading on the other: memory stays bounded both ways.
 */
import type { Socket } from 'node:net';
import { WebSocket } from 'ws';

/** Bytes queued towards a WebSocket peer above which reading from the other side pauses. */
export const HIGH_WATER = 1 << 20;
/** How long a closing WebSocket may wait for the peer's answer before its socket is cut. */
export const CLOSE_GRACE_MS = 1000;

/**
 * Close with a code, and cut the socket if the peer hasn't answered within CLOSE_GRACE_MS (ws
 * itself would wait 30 s for a peer that may be gone).
 */
export function closeSoon(ws: WebSocket, code: number, reason?: string): void {
  ws.close(code, reason);
  setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref();
}

/**
 * How an end is closed.
 * - `graceful`: after what is still queued (WebSocket: 1000; its close timeout cuts a peer that
 *   never reads).
 * - `error`: WebSocket 1011, also after the queue.
 * - `cut`: at once, no close handshake (a peer that missed a ping won't answer one).
 * - `lifetime`, `shutdown`: 1000 or 1001, cut after CLOSE_GRACE_MS whatever is still queued.
 * - `revoked`: 1008 (policy violation), the same way: a reload removed the session's token.
 * A TCP socket is destroyed in every case.
 */
export type Ending = 'graceful' | 'error' | 'cut' | 'lifetime' | 'shutdown' | 'revoked';
/** How the relay itself ends a session. */
export type Stop = 'lifetime' | 'shutdown' | 'revoked';

export interface EndEvents {
  data(b: Buffer): void;
  /** The peer closed normally. */
  closed(why: string): void;
  /** Something went wrong; `cut`: end this side at once (a missed pong). */
  failed(why: string, cut?: boolean): void;
}

export interface End {
  /** Sends; false when over the high-water mark, and `room` is then called once there is room. */
  write(b: Buffer, room: () => void): boolean;
  pause(): void;
  resume(): void;
  start(on: EndEvents): void;
  end(how: Ending): void;
  /** Bytes queued towards this end's peer. */
  buffered(): number;
}

/** Close codes that end a session normally: 1000 normal, 1001 going away, 1005 no code. */
const NORMAL_CLOSE = new Set([1000, 1001, 1005]);

/** What a WebSocket end calls its events in the log. */
export interface WsLabels {
  closed: string;
  error: string;
  text: string;
  pong: string;
  /** It took nothing for two ping intervals while HIGH_WATER waited for it. */
  slow: string;
}

/**
 * How long a peer may show no sign of life while data waits for it: two ping intervals, at
 * least 30 s. Its pongs and the relay's progress lag behind what is queued for it (up to
 * HIGH_WATER and the kernel's buffers, several MiB). Windows completes sends in bursts: a reader at
 * 320 KiB/s on loopback showed none for 3 s (review probe, 2026-11-28).
 */
export const stallLimit = (pingIntervalMs: number): number => Math.max(2 * pingIntervalMs, 30_000);

/**
 * A WebSocket end. Binary frames are the data; a text frame ends the session.
 *
 * It pings its peer every `pingIntervalMs`. Signs of life: a pong, or progress (a frame left
 * while more waited behind it, so the kernel had room, so the peer read).
 * - A missed pong cuts the peer (dead laptops, lost networks), unless data went to it since its
 *   last pong: the ping may wait behind that data. It then gets `stallMs` from its last sign.
 * - A queue at HIGH_WATER with no room for `stallMs` ends the session, pongs or not: a peer may
 *   send pongs unasked (RFC 6455 section 5.5.3) and never read.
 * - While the splice has paused it, its pongs wait unread: no pong judgement then.
 */
export function wsEnd(ws: WebSocket, labels: WsLabels, pingIntervalMs: number, stallMs = stallLimit(pingIntervalMs)): End {
  let waiting = false;
  let ping: NodeJS.Timeout | undefined;
  // Paused by the splice for backpressure: the relay doesn't read it, so can't see its pongs.
  let held = false;
  let alive = true;
  // Since when the queue towards it has stayed at HIGH_WATER or more (0: below).
  let stalled = 0;
  let lastSign = Date.now();
  let lastWrite = 0;
  // Pings carry their number; a pong echoes it (RFC 6455 section 5.5.3). `confirmed`: when the
  // newest answered ping was sent. What was written before it has arrived; what came after may
  // still be ahead of the next ping.
  let confirmed = lastSign;
  let seq = 0;
  const sent = new Map<number, number>();
  return {
    write(b, room) {
      lastWrite = Date.now();
      ws.send(b, () => {
        // With nothing left behind it, a frame may only have gone into the kernel's buffer: that
        // says nothing of the peer.
        if (ws.bufferedAmount > 0) {
          alive = true;
          lastSign = Date.now();
        }
        if (waiting && ws.bufferedAmount < HIGH_WATER) {
          waiting = false;
          stalled = 0;
          room();
        }
      });
      if (ws.bufferedAmount < HIGH_WATER) return true;
      if (!waiting) stalled = Date.now();
      waiting = true;
      return false;
    },
    pause: () => {
      held = true;
      ws.pause();
    },
    resume: () => {
      // A full ping interval from here: its pongs waited unread while it was paused.
      held = false;
      alive = true;
      ws.resume();
    },
    start(on) {
      ws.on('message', (data: Buffer, isBinary: boolean) => (isBinary ? on.data(data) : on.failed(labels.text)));
      // 1000, 1001 and 1005 (no code) are normal ends; anything else, 1006 above all (the socket
      // went without a close frame, RFC 6455 section 7.4.1), is not: the other side gets 1011.
      ws.on('close', (code: number) => (NORMAL_CLOSE.has(code) ? on.closed(labels.closed) : on.failed(`${labels.closed} ${code}`)));
      ws.on('error', () => on.failed(labels.error));
      ws.on('pong', (data: Buffer) => {
        alive = true;
        lastSign = Date.now();
        const at = data.length === 4 ? sent.get(data.readUInt32BE(0)) : undefined;
        if (at === undefined) return;
        confirmed = Math.max(confirmed, at);
        for (const [n, t] of sent) if (t <= at) sent.delete(n);
      });
      ping = setInterval(() => {
        const now = Date.now();
        if (waiting && now - stalled > stallMs) return on.failed(labels.slow, true);
        if (held) return;
        if (!alive) {
          const behindData = lastWrite >= confirmed;
          if (!behindData || now - lastSign > stallMs) return on.failed(labels.pong, true);
        }
        alive = false;
        seq = (seq + 1) >>> 0;
        sent.set(seq, now);
        // Unanswered ones are kept a while only (a dead peer answers none).
        for (const n of sent.keys()) if (sent.size > 64) sent.delete(n);
        const id = Buffer.alloc(4);
        id.writeUInt32BE(seq);
        ws.ping(id);
      }, pingIntervalMs);
      ping.unref();
    },
    end(how) {
      clearInterval(ping);
      if (how === 'cut') ws.terminate();
      else if (how === 'lifetime') closeSoon(ws, 1000, 'session lifetime');
      else if (how === 'shutdown') closeSoon(ws, 1001);
      else if (how === 'revoked') closeSoon(ws, 1008, 'token revoked');
      else if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(how === 'graceful' ? 1000 : 1011);
    },
    buffered: () => ws.bufferedAmount,
  };
}

/** A TCP end, being connected: `connect` with a timeout, cleared once connected. */
export function tcpEnd(tcp: Socket): End {
  return {
    write(b, room) {
      if (tcp.write(b)) return true;
      tcp.once('drain', room);
      return false;
    },
    pause: () => tcp.pause(),
    resume: () => tcp.resume(),
    start(on) {
      tcp.on('connect', () => tcp.setTimeout(0));
      tcp.on('timeout', () => on.failed('connect timeout'));
      tcp.on('error', (e: NodeJS.ErrnoException) => on.failed(`target error ${e.code ?? e.message}`));
      tcp.on('close', () => on.closed('target closed'));
      tcp.on('data', (b: Buffer) => on.data(b));
    },
    end: () => tcp.destroy(),
    buffered: () => tcp.writableLength,
  };
}

export interface Splice {
  /** Ends the session: its lifetime is up, the relay stops, or a reload removed its token. */
  stop(how: Stop): void;
  /** Bytes queued towards both peers. */
  buffered(): number;
  /** Bytes read from both peers so far. */
  moved(): number;
}

/**
 * Copies `a` (the client) to `b` and back until either side ends, or `maxSessionMs` passes.
 * `onEnd` gets why, and the bytes each way: `up` from `a`, `down` from `b`.
 *
 * When one side closes normally, the other is closed gracefully: the close frame goes after what
 * is still queued (up to HIGH_WATER and a chunk, the server's last output). On an error the
 * other side gets 1011. A missed pong cuts that side at once.
 */
export function splice(a: End, b: End, opts: { maxSessionMs: number; onEnd(why: string, up: number, down: number): void }): Splice {
  let up = 0;
  let down = 0;
  let over = false;
  const done = (why: string, cause: End | undefined, kind: 'closed' | 'failed' | 'cut' | Stop): void => {
    if (over) return;
    over = true;
    clearTimeout(lifetime);
    if (kind === 'lifetime' || kind === 'shutdown' || kind === 'revoked' || cause === undefined) {
      const how = kind === 'shutdown' || kind === 'revoked' ? kind : 'lifetime';
      a.end(how);
      b.end(how);
    } else {
      const other = cause === a ? b : a;
      cause.end(kind === 'cut' ? 'cut' : kind === 'closed' ? 'graceful' : 'error');
      other.end(kind === 'closed' ? 'graceful' : 'error');
    }
    opts.onEnd(why, up, down);
  };
  // However busy, a session ends after maxSessionMs: a leaked token's session can't last for ever.
  const lifetime = setTimeout(() => done('session lifetime', undefined, 'lifetime'), opts.maxSessionMs);
  lifetime.unref();

  const flow =
    (from: End, to: End, count: (n: number) => void) =>
    (chunk: Buffer): void => {
      if (over) return;
      count(chunk.length);
      if (!to.write(chunk, () => from.resume())) from.pause();
    };
  const events = (self: End, data: (b: Buffer) => void): EndEvents => ({
    data,
    closed: (why) => done(why, self, 'closed'),
    failed: (why, cut) => done(why, self, cut ? 'cut' : 'failed'),
  });
  b.start(events(b, flow(b, a, (n) => (down += n))));
  a.start(events(a, flow(a, b, (n) => (up += n))));

  return {
    stop: (how) => done({ lifetime: 'session lifetime', shutdown: 'relay stopping', revoked: 'token revoked' }[how], undefined, how),
    buffered: () => a.buffered() + b.buffered(),
    moved: () => up + down,
  };
}
