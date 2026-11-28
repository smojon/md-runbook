import { strict as assert } from 'node:assert';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { EndEvents, wsEnd } from '../src/splice';

const labels = { closed: 'peer closed', error: 'peer error', text: 'text frame', pong: 'no pong', slow: 'slow reader' };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A server-side WebSocket and its peer, which answers pings or not. */
async function pair(autoPong: boolean): Promise<{ server: WebSocket; peer: WebSocket; stop(): void }> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const server = new Promise<WebSocket>((r) => wss.once('connection', (ws) => r(ws)));
  const peer = new WebSocket(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, { autoPong });
  peer.on('error', () => undefined);
  const s = await server;
  s.on('error', () => undefined);
  await new Promise<void>((r) => (peer.readyState === WebSocket.OPEN ? r() : peer.once('open', () => r())));
  return {
    server: s,
    peer,
    stop: () => {
      peer.terminate();
      wss.close();
    },
  };
}

function watch(): { events: string[]; on: EndEvents } {
  const events: string[] = [];
  return {
    events,
    on: {
      data: () => undefined,
      closed: (why) => events.push(`closed ${why}`),
      failed: (why) => events.push(`failed ${why}`),
    },
  };
}

describe('splice: WebSocket end', () => {
  it('cuts a peer that misses a pong', async () => {
    const { server, stop } = await pair(false);
    const w = watch();
    const end = wsEnd(server, labels, 50);
    end.start(w.on);
    try {
      await sleep(250);
      assert.equal(w.events[0], 'failed no pong');
    } finally {
      end.end('cut');
      stop();
    }
  });

  it("doesn't judge a peer paused for backpressure: its pongs wait unread (review)", async () => {
    const { server, stop } = await pair(true);
    const w = watch();
    const end = wsEnd(server, labels, 50);
    end.start(w.on);
    try {
      end.pause();
      await sleep(300);
      assert.deepEqual(w.events, [], 'six intervals paused');
      end.resume();
      await sleep(300);
      assert.deepEqual(w.events, [], 'and after');
    } finally {
      end.end('cut');
      stop();
    }
  });

  it('gives a peer that data went to since its last pong the stall limit, then cuts it', async () => {
    const { server, stop } = await pair(false);
    const w = watch();
    const end = wsEnd(server, labels, 50, 400);
    end.start(w.on);
    try {
      end.write(Buffer.from('x'), () => undefined);
      await sleep(250);
      assert.deepEqual(w.events, [], 'its ping may wait behind that data');
      await sleep(400);
      assert.equal(w.events[0], 'failed no pong');
    } finally {
      end.end('cut');
      stop();
    }
  });
});
