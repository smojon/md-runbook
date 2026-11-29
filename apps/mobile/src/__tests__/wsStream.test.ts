/**
 * The phones' relay stream (ssh/wsStream.ts) against a fake of React Native's WebSocket that
 * behaves as Libraries/WebSocket/WebSocket.js does (0.88): binary frames as ArrayBuffers, a failed
 * upgrade as a bare error event then a close with 1006 and the platform's message as its reason,
 * no bufferedAmount. relayConnect.ts's own tests cover the relay order and the address checks;
 * the device flow e2e/maestro/relay.yaml runs this for real.
 */
import { Buffer } from 'buffer';
import { Platform } from 'react-native';
import { t } from '../i18n';
import { RelayConnectError } from '../ssh/relayConnect';
import { RnWebSocket, RnWebSocketConstructor, openRelayStream, scrub } from '../ssh/wsStream';

const mockRelaySocket: { current: { noRedirects: jest.Mock } | null } = { current: null };
jest.mock('../../modules/relay-socket', () => ({
  get RelaySocket() {
    return mockRelaySocket.current;
  },
}));

const TOKEN = 'b04d6752122db1e60570b22f6eb68c93f9fb013f4466962c';
const OTHER = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';
const INFO = JSON.stringify({ name: 'md-runbook-relay', protocol: 1, capabilities: ['ssh', 'pair.v1'] });

class FakeWs implements RnWebSocket {
  static made: FakeWs[] = [];
  /** What the next socket does once made: open, fail with a message, or nothing (hang). */
  static plan: ((ws: FakeWs) => void)[] = [];
  binaryType = '';
  readyState = 0;
  protocol: string | null = null;
  onopen: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message?: unknown }) => void) | null = null;
  onclose: ((e: { code?: unknown; reason?: unknown }) => void) | null = null;
  sent: Buffer[] = [];
  closedWith: number[] = [];
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeWs.made.push(this);
    const next = FakeWs.plan.shift();
    if (next) queueMicrotask(() => next(this));
  }
  open(protocol = 'mdrb-relay.v1', early?: Buffer): void {
    this.readyState = 1;
    this.protocol = protocol;
    this.onopen?.({});
    if (early) this.receive(early);
  }
  receive(b: Buffer | string): void {
    this.onmessage?.({ data: typeof b === 'string' ? b : b.buffer.slice(b.byteOffset, b.byteOffset + b.length) });
  }
  /** As websocketFailed: a bare error, then close 1006 with the message as the reason. */
  failWith(message: string): void {
    this.readyState = 3;
    this.onerror?.({});
    this.onclose?.({ code: 1006, reason: message });
  }
  closeFromPeer(code: number, reason = ''): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  send(data: ArrayBuffer | ArrayBufferView | string): void {
    if (this.readyState === 0) throw new Error('INVALID_STATE_ERR');
    if (typeof data === 'string') throw new Error('text sent');
    const v = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    this.sent.push(Buffer.from(v));
  }
  close(code?: number): void {
    this.closedWith.push(code ?? 1000);
    if (this.readyState === 1) this.readyState = 2;
  }
}

const relayFetch = (answers: Record<string, { status: number; body: string } | Error> = {}) =>
  jest.fn(async (url: string) => {
    const a = answers[url] ?? { status: 200, body: INFO };
    if (a instanceof Error) throw a;
    return { ok: a.status === 200, status: a.status, json: async () => JSON.parse(a.body) as unknown } as unknown as Response;
  });

const Ws = FakeWs as unknown as RnWebSocketConstructor;
const relay = (url = 'wss://r1.example.net', token = TOKEN) => ({ url, token });
const open = (o: { relays: { url: string; token: string }[]; name: string; timeoutMs?: number }, f = relayFetch()) =>
  openRelayStream({ ...o, fetchFn: f as unknown as typeof fetch }, Ws);

beforeEach(() => {
  FakeWs.made = [];
  FakeWs.plan = [];
});

describe('openRelayStream (phones)', () => {
  it('checks server-info, then opens /v1/connect with the subprotocols, and carries bytes both ways', async () => {
    const f = relayFetch();
    FakeWs.plan.push((ws) => ws.open('mdrb-relay.v1', Buffer.from('SSH-2.0-OpenSSH_9.9\r\n')));
    const stream = await open({ relays: [relay()], name: 'prod-eu' }, f);
    expect(f).toHaveBeenCalledWith('https://r1.example.net/v1/server-info', expect.objectContaining({ cache: 'no-store' }));
    const ws = FakeWs.made[0]!;
    expect(ws.url).toBe('wss://r1.example.net/v1/connect?name=prod-eu');
    expect(ws.protocols).toEqual(['mdrb-relay.v1', `token.${TOKEN}`]);
    expect(ws.binaryType).toBe('arraybuffer');
    // The banner that came with the open is not lost.
    expect((await stream.read(100))?.toString()).toBe('SSH-2.0-OpenSSH_9.9\r\n');
    const all = Buffer.alloc(256);
    for (let i = 0; i < 256; i++) all[i] = i;
    ws.receive(all);
    expect(Buffer.from((await stream.read(1000))!).equals(all)).toBe(true);
    // Frames of at most 64 KiB, the bytes unchanged.
    const big = Buffer.alloc(150 << 10);
    for (let i = 0; i < big.length; i++) big[i] = (i * 7) & 0xff;
    await stream.write(big);
    expect(ws.sent.map((b) => b.length)).toEqual([64 << 10, 64 << 10, 22 << 10]);
    expect(Buffer.concat(ws.sent).equals(big)).toBe(true);
  });

  it.each([1000, 1001, 1005])('a close with %i ends the stream', async (code) => {
    FakeWs.plan.push((ws) => ws.open());
    const stream = await open({ relays: [relay()], name: 'prod-eu' });
    FakeWs.made[0]!.closeFromPeer(code);
    expect(await stream.read(10)).toBeNull();
  });

  it('any other close is an error: 1006 says the platform reason, others their code', async () => {
    FakeWs.plan.push(
      (ws) => ws.open(),
      (ws) => ws.open(),
    );
    const cut = await open({ relays: [relay()], name: 'prod-eu' });
    FakeWs.made[0]!.failWith('Software caused connection abort');
    await expect(cut.read(10)).rejects.toThrow('the relay closed the connection (cut: Software caused connection abort)');
    const other = await open({ relays: [relay()], name: 'prod-eu' });
    FakeWs.made[1]!.closeFromPeer(4000, 'x');
    await expect(other.read(10)).rejects.toThrow('the relay closed the connection (4000)');
    await expect(other.write(Buffer.from('late'))).rejects.toThrow('the relay connection is closed');
  });

  it('a text frame is an error, and closes the socket with 1003', async () => {
    FakeWs.plan.push((ws) => ws.open());
    const stream = await open({ relays: [relay()], name: 'prod-eu' });
    FakeWs.made[0]!.receive('hello');
    await expect(stream.read(10)).rejects.toThrow('the relay sent a text frame');
    expect(FakeWs.made[0]!.closedWith).toEqual([1003]);
  });

  it('closing or disposing the stream closes the socket with 1000', async () => {
    FakeWs.plan.push(
      (ws) => ws.open(),
      (ws) => ws.open(),
    );
    await (await open({ relays: [relay()], name: 'prod-eu' })).close();
    expect(FakeWs.made[0]!.closedWith).toEqual([1000]);
    (await open({ relays: [relay()], name: 'prod-eu' })).dispose();
    expect(FakeWs.made[1]!.closedWith).toEqual([1000]);
  });

  it('gives up after the timeout, and closes a socket that opens later', async () => {
    jest.useFakeTimers();
    try {
      const p = open({ relays: [relay()], name: 'prod-eu', timeoutMs: 20_000 });
      const failed = expect(p).rejects.toThrow(t.relayFailure('wss://r1.example.net', t.relayTimedOut(20)));
      await jest.advanceTimersByTimeAsync(20_000);
      await failed;
      const ws = FakeWs.made[0]!;
      expect(ws.closedWith).toEqual([1000]);
      ws.open();
      expect(ws.closedWith).toEqual([1000, 1000]);
    } finally {
      jest.useRealTimers();
    }
  });

  // The platforms' messages as the device spike saw them (docs/design/relay-pairing.md, "Phones").
  it('maps refused upgrades to words from the status in the message, the next relay after each', async () => {
    FakeWs.plan.push(
      (ws) => ws.failWith("Expected HTTP 101 response but was '401 Refused'"),
      (ws) => ws.failWith('Received bad response code from server: 503.'),
    );
    const err = await open({ relays: [relay(), relay('wss://r2.example.net', OTHER)], name: 'prod-eu' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RelayConnectError);
    expect((err as RelayConnectError).failures).toEqual([
      { relay: 'wss://r1.example.net', message: `HTTP 401 (${t.relayRefusal[401]})` },
      { relay: 'wss://r2.example.net', message: `HTTP 503 (${t.relayUnavailablePhone('prod-eu')})` },
    ]);
    expect(FakeWs.made).toHaveLength(2);
  });

  it('a refusal at the first relay, then the second opens', async () => {
    FakeWs.plan.push(
      (ws) => ws.failWith('Received bad response code from server: 429.'),
      (ws) => ws.open(),
    );
    const stream = await open({ relays: [relay(), relay('wss://r2.example.net')], name: 'prod-eu' });
    expect(FakeWs.made.map((w) => w.url)).toEqual([
      'wss://r1.example.net/v1/connect?name=prod-eu',
      'wss://r2.example.net/v1/connect?name=prod-eu',
    ]);
    await stream.close();
  });

  it('never retries once open: a stream that is cut errors, no second socket is made', async () => {
    FakeWs.plan.push((ws) => ws.open());
    const stream = await open({ relays: [relay(), relay('wss://r2.example.net')], name: 'prod-eu' });
    FakeWs.made[0]!.failWith('reset');
    await expect(stream.read(1)).rejects.toThrow(/cut/);
    expect(FakeWs.made).toHaveLength(1);
  });

  it('never shows a token, even when the platform echoes it', async () => {
    FakeWs.plan.push((ws) => ws.failWith(`Server specified Sec-WebSocket-Protocol token.${TOKEN} that wasn't requested`));
    const err = (await open({ relays: [relay()], name: 'prod-eu' }).catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).toContain(t.relayClosed);
    expect(err.message).toContain('token.…');
  });

  it('a network failure says the platform message', async () => {
    const why = 'CLEARTEXT communication to localhost not permitted by network security policy';
    FakeWs.plan.push((ws) => ws.failWith(why));
    const err = (await open({ relays: [relay()], name: 'prod-eu' }).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe(t.relayFailure('wss://r1.example.net', `${t.relayClosed} (${why})`));
  });

  it('a relay that picked another subprotocol is refused without saying which', async () => {
    FakeWs.plan.push((ws) => ws.open(`token.${TOKEN}`));
    const err = (await open({ relays: [relay()], name: 'prod-eu' }).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe(t.relayFailure('wss://r1.example.net', t.relayWrongProtocol));
    expect(FakeWs.made[0]!.closedWith).toEqual([1000]);
  });

  it('no socket when server-info says no pairing mode', async () => {
    const noPairing = JSON.stringify({ name: 'md-runbook-relay', protocol: 1, capabilities: ['ssh'] });
    const f = relayFetch({ 'https://r1.example.net/v1/server-info': { status: 200, body: noPairing } });
    await expect(open({ relays: [relay()], name: 'prod-eu' }, f)).rejects.toThrow(t.relayInfo['no-pairing']);
    expect(FakeWs.made).toHaveLength(0);
  });
});

describe('between the open and the stream (review of r38-phone-4)', () => {
  it('an empty frame that comes with the open is not the end of the stream', async () => {
    FakeWs.plan.push((ws) => {
      ws.open('mdrb-relay.v1', Buffer.alloc(0));
      ws.receive(Buffer.from('SSH-2.0-x\r\n'));
    });
    const stream = await open({ relays: [relay()], name: 'prod-eu' });
    expect((await stream.read(100))?.toString()).toBe('SSH-2.0-x\r\n');
  });

  it('a text frame that comes with the open fails the stream', async () => {
    FakeWs.plan.push((ws) => {
      ws.open();
      ws.receive('hello');
    });
    const stream = await open({ relays: [relay()], name: 'prod-eu' });
    await expect(stream.read(10)).rejects.toThrow('the relay sent a text frame');
    expect(FakeWs.made[0]!.closedWith).toEqual([1003]);
  });

  it('a close that comes with the open is replayed: a normal one after the bytes, another as an error', async () => {
    FakeWs.plan.push(
      (ws) => {
        ws.open('mdrb-relay.v1', Buffer.from('bye'));
        ws.closeFromPeer(1000);
      },
      (ws) => {
        ws.open();
        ws.closeFromPeer(4000);
      },
    );
    const normal = await open({ relays: [relay()], name: 'prod-eu' });
    expect((await normal.read(10))?.toString()).toBe('bye');
    expect(await normal.read(10)).toBeNull();
    const other = await open({ relays: [relay()], name: 'prod-eu' });
    await expect(other.read(10)).rejects.toThrow('the relay closed the connection (4000)');
  });

  it('a frame over the relay’s 257 KiB fails the stream and closes with 1009', async () => {
    FakeWs.plan.push((ws) => ws.open());
    const stream = await open({ relays: [relay()], name: 'prod-eu' });
    FakeWs.made[0]!.receive(Buffer.alloc((256 << 10) + 1024));
    expect((await stream.read(1 << 20))?.length).toBe((256 << 10) + 1024);
    FakeWs.made[0]!.receive(Buffer.alloc((256 << 10) + 1025));
    await expect(stream.read(10)).rejects.toThrow('the relay sent a frame over 257 KiB');
    expect(FakeWs.made[0]!.closedWith).toEqual([1009]);
  });

  it('a cut’s reason never shows a token', async () => {
    FakeWs.plan.push((ws) => ws.open());
    const stream = await open({ relays: [relay()], name: 'prod-eu' });
    FakeWs.made[0]!.failWith(`reset by token.${TOKEN}`);
    const err = (await stream.read(1).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('the relay closed the connection (cut: reset by token.…)');
  });
});

describe('Android: no relay socket unless redirects are off (threat model L2)', () => {
  afterEach(() => {
    mockRelaySocket.current = null;
    jest.restoreAllMocks();
  });

  it('refuses without the native guard, before any request', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    const f = relayFetch();
    await expect(open({ relays: [relay()], name: 'prod-eu' }, f)).rejects.toThrow(t.relayRedirectGuard);
    expect(FakeWs.made).toHaveLength(0);
  });

  it('turns redirects off before each socket, then connects', async () => {
    jest.replaceProperty(Platform, 'OS', 'android');
    mockRelaySocket.current = { noRedirects: jest.fn(() => true) };
    FakeWs.plan.push((ws) => ws.open());
    const stream = await open({ relays: [relay()], name: 'prod-eu' });
    expect(mockRelaySocket.current.noRedirects).toHaveBeenCalledTimes(1);
    await stream.close();
  });

  it('iOS needs no guard: SocketRocket never follows a redirect', async () => {
    FakeWs.plan.push((ws) => ws.open());
    await (await open({ relays: [relay()], name: 'prod-eu' })).close();
    expect(FakeWs.made).toHaveLength(1);
  });
});

describe('scrub', () => {
  it('cuts tokens out and keeps messages short', () => {
    expect(scrub(`x ${TOKEN} y`, TOKEN)).toBe('x … y');
    expect(scrub('proto token.abcdef, mdrb', '')).toBe('proto token.…, mdrb');
    expect(scrub('the token is shorter', 'short')).toBe('the token is shorter');
    expect(scrub('a'.repeat(300), '')).toHaveLength(201);
  });
});
