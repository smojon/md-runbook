/**
 * The client side of the relay's pairing mode: connectRelay (@md-runbook/ssh/node) and
 * `md-runbook relay-connect` (src/cli/relayConnect.ts), against relays in this process that
 * play apps/relay's pairing endpoints: GET /v1/server-info, and WS /v1/connect?name= that
 * refuses with a plain HTTP status, holds the upgrade, or opens and splices to an echo or to an
 * SSH server (the library's own server side, playing a shell).
 */
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { IncomingMessage, Server, createServer } from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { after, before, describe, it } from 'node:test';
import type { Duplex } from 'node:stream';
import { KeyPair, NodeStream, SshAlgorithms, SshAuthenticatingEventArgs, SshServerSession, SshSessionConfiguration } from '@microsoft/dev-tunnels-ssh';
import { WebSocket, WebSocketServer } from 'ws';
import { RemoteShell, generateKey } from '@md-runbook/ssh';
import { RELAY_CHUNK, RelayConnectError, connectRelay, openRelaySocket, relayBases, relayDuplex, relayUrlProblem } from '@md-runbook/ssh/node';
import { RELAY_CONNECT_USAGE, RelayConnectIo, relayConnectCommand } from '../src/cli/relayConnect';
import { playShell } from './fakeShell';

const TOKEN = 'mdrb-client-token-0123456789abcdef';
const INFO = { name: 'md-runbook-relay', protocol: 1, version: 'test', capabilities: ['ssh', 'pair.v1'] };

/** What a fake relay does with a /v1/connect upgrade. */
type Mode =
  | { kind: 'refuse'; status: number; headers?: string }
  | { kind: 'hold' }
  /** Echo every binary frame back. */
  | { kind: 'echo' }
  /** Splice to a TCP port (an SSH server). */
  | { kind: 'tcp'; port: number }
  /** Hand the open server-side socket to the test. */
  | { kind: 'ws'; take: (ws: WebSocket) => void };

interface Seen {
  name: string | null;
  token: string | undefined;
  protocols: string[];
  origin: string | undefined;
}

class FakeRelay {
  server!: Server;
  port = 0;
  info: unknown = INFO;
  infoStatus = 200;
  mode: Mode = { kind: 'echo' };
  /** Upgrades asked for, in order. */
  seen: Seen[] = [];
  /** Close codes the relay got from clients. */
  closes: number[] = [];
  /** Sizes of the frames the relay got. */
  frames: number[] = [];
  held: Duplex[] = [];
  /** A hostile relay: picks the offered `token.<t>` as its subprotocol. */
  pickToken = false;
  private wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: (p) => (this.pickToken ? ([...p].find((x) => x.startsWith('token.')) ?? false) : p.has('mdrb-relay.v1') ? 'mdrb-relay.v1' : false),
  });

  get url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      if (req.url === '/v1/server-info') {
        res.writeHead(this.infoStatus, { 'content-type': 'application/json' }).end(JSON.stringify(this.info));
      } else res.writeHead(404).end();
    });
    this.server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on('error', () => undefined);
      const url = new URL(req.url ?? '/', 'http://relay');
      const protocols = String(req.headers['sec-websocket-protocol'] ?? '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      this.seen.push({ name: url.searchParams.get('name'), token: protocols.find((p) => p.startsWith('token.'))?.slice(6), protocols, origin: req.headers.origin });
      if (url.pathname !== '/v1/connect') return void socket.end('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n');
      const mode = this.mode;
      if (mode.kind === 'refuse') return void socket.end(`HTTP/1.1 ${mode.status} Refused\r\n${mode.headers ?? ''}connection: close\r\ncontent-length: 0\r\n\r\n`);
      if (mode.kind === 'hold') return void this.held.push(socket);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('close', (code) => this.closes.push(code));
        ws.on('message', (data: Buffer) => this.frames.push(data.length));
        if (mode.kind === 'echo') ws.on('message', (data: Buffer) => ws.send(data));
        else if (mode.kind === 'ws') mode.take(ws);
        else {
          const tcp = net.connect(mode.port, '127.0.0.1');
          tcp.on('data', (b) => ws.send(b));
          tcp.on('close', () => ws.close(1000));
          tcp.on('error', () => ws.close(1011));
          ws.on('message', (data: Buffer) => tcp.write(data));
          ws.on('close', () => tcp.destroy());
        }
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as net.AddressInfo).port;
    return this;
  }

  /**
   * Wait until the relay has seen the close of every connection earlier tests opened: a close
   * that comes late (later on Linux and macOS than on Windows: CI, 2026-11-28) must not land in
   * the next test's counts. Not cut here: a cut is an error on the client's side.
   */
  async settle(): Promise<void> {
    await until("the relay's side of earlier connections closed", () => this.wss.clients.size === 0);
  }

  async stop(): Promise<void> {
    for (const s of this.held) s.destroy();
    for (const c of this.wss.clients) c.terminate();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

/** A port nothing listens on. */
async function deadPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const until = async (what: string, ok: () => boolean, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** In-process io for relayConnectCommand: stdin to write to, stdout and stderr collected. */
function testIo(more: Partial<RelayConnectIo> = {}): RelayConnectIo & { stdinPipe: PassThrough; out: () => Buffer; err: () => string } {
  const stdin = new PassThrough();
  const outChunks: Buffer[] = [];
  let err = '';
  const stdout = new Writable({
    write(chunk: Buffer, _e, cb) {
      outChunks.push(chunk);
      cb();
    },
  });
  const stderr = new Writable({
    write(chunk: Buffer, _e, cb) {
      err += chunk.toString();
      cb();
    },
  });
  return { stdin, stdinPipe: stdin, stdout, stderr, env: {}, platform: 'linux', out: () => Buffer.concat(outChunks), err: () => err, ...more };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdrb-relay-connect-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
function tokenFile(name: string, text: string, mode = 0o600): string {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, text);
  fs.chmodSync(f, mode);
  return f;
}

describe('connectRelay', () => {
  const relays: FakeRelay[] = [];
  let ssh: net.Server;
  let hostKey: KeyPair;
  let key: KeyPair;
  let dead = 0;
  before(async () => {
    for (let i = 0; i < 3; i++) relays.push(await new FakeRelay().start());
    dead = await deadPort();
    hostKey = await SshAlgorithms.publicKey.ecdsaSha2Nistp256!.generateKeyPair();
    key = await generateKey();
    ssh = net.createServer((socket) => {
      const session = new SshServerSession(new SshSessionConfiguration());
      session.credentials = { publicKeys: [hostKey] };
      session.onAuthenticating((e: SshAuthenticatingEventArgs) => (e.authenticationPromise = Promise.resolve({})));
      session.onChannelOpening((e) => {
        e.channel.onRequest((r) => {
          if (r.requestType !== 'exec') return;
          r.isAuthorized = true;
          playShell(e.channel);
        });
      });
      socket.on('error', () => undefined);
      void session.connect(new NodeStream(socket)).catch(() => undefined);
    });
    await new Promise<void>((r) => ssh.listen(0, '127.0.0.1', r));
  });
  after(async () => {
    await Promise.all(relays.map((r) => r.stop()));
    ssh.close();
  });
  const reset = async (): Promise<void> => {
    await Promise.all(relays.map((r) => r.settle()));
    for (const r of relays) {
      r.seen = [];
      r.closes = [];
      r.frames = [];
      r.info = INFO;
      r.infoStatus = 200;
      r.mode = { kind: 'echo' };
    }
  };

  it('SSH runs through the first relay that takes it: a dead one and a 503 are passed over', async () => {
    await reset();
    const [r503, good] = relays as [FakeRelay, FakeRelay];
    r503.mode = { kind: 'refuse', status: 503 };
    good.mode = { kind: 'tcp', port: (ssh.address() as net.AddressInfo).port };
    const stream = await connectRelay({
      relays: [
        { url: `ws://127.0.0.1:${dead}`, token: TOKEN },
        { url: r503.url, token: 'token-for-the-503-relay-xxxx' },
        { url: `${good.url}/`, token: TOKEN },
      ],
      name: 'prod-eu',
    });
    const shell = await RemoteShell.connect(stream, { username: 'ops', key, verifyHostKey: () => true, keepAliveSeconds: 0 });
    try {
      let out = '';
      const r = await shell.run('echo through-the-relay', { onStdout: (t) => (out += t) });
      assert.deepEqual([r.exitCode, out], [0, 'through-the-relay\n']);
    } finally {
      await shell.close();
    }
    assert.deepEqual(r503.seen.map((s) => [s.name, s.token]), [['prod-eu', 'token-for-the-503-relay-xxxx']]);
    assert.deepEqual(good.seen.map((s) => [s.name, s.token, s.protocols[0], s.origin]), [['prod-eu', TOKEN, 'mdrb-relay.v1', undefined]]);
  });

  it('every relay failing: one reason per relay, in order', async () => {
    await reset();
    const [a, b, c] = relays as [FakeRelay, FakeRelay, FakeRelay];
    a.mode = { kind: 'refuse', status: 504 };
    b.info = { ...INFO, capabilities: ['ssh'] };
    c.mode = { kind: 'refuse', status: 401 };
    const e = await connectRelay({ relays: [a, b, c, { url: `ws://127.0.0.1:${dead}` }].map((r) => ({ url: r.url, token: TOKEN })), name: 'prod-eu' }).then(
      () => assert.fail('connected'),
      (e: unknown) => e,
    );
    assert.ok(e instanceof RelayConnectError);
    assert.deepEqual(
      e.failures.map((f) => f.message),
      ["HTTP 504 (ops host prod-eu didn't answer)", 'this relay has no pairing mode (no pair.v1 in its server-info)', 'HTTP 401 (token refused)', 'server-info unreachable (ECONNREFUSED)'],
    );
    assert.equal(b.seen.length, 0, 'no WebSocket to a relay without pairing');
    assert.ok(!e.message.includes(TOKEN), 'no token in the message');
  });

  it("every refusal of the relay's spec in plain words, and the next relay tried after each", async () => {
    await reset();
    const [r, good] = relays as [FakeRelay, FakeRelay];
    const words: [number, string, string?][] = [
      [400, 'HTTP 400 (the relay could not use the request)'],
      [401, 'HTTP 401 (token refused)'],
      [403, 'HTTP 403 (token not allowed for prod-eu (or the origin is not allowed))'],
      [404, 'HTTP 404 (this relay has no pairing mode)'],
      [429, 'HTTP 429 (too many connections or failed tokens at the relay)'],
      [429, 'HTTP 429 (too many connections or failed tokens at the relay, retry after 60 s)', 'retry-after: 60\r\n'],
      [503, 'HTTP 503 (ops host prod-eu not connected to this relay)'],
      // The relay's reason, one fixed word (threat-model review of option B, L2).
      [503, 'HTTP 503 (ops host prod-eu not connected to this relay)', 'x-md-runbook-reason: no-connector\r\n'],
      [503, 'HTTP 503 (ops host prod-eu is busy (its connector is at its session limit))', 'x-md-runbook-reason: busy\r\n'],
      [503, "HTTP 503 (ops host prod-eu: its connector can't reach sshd)", 'x-md-runbook-reason: sshd\r\n'],
      [503, 'HTTP 503 (ops host prod-eu: its connector went away)', 'x-md-runbook-reason: connector-gone\r\n'],
      [503, 'HTTP 503 (ops host prod-eu: its connector refused the session)', 'x-md-runbook-reason: refused\r\n'],
      [503, 'HTTP 503 (the relay is stopping (a restart or an update): try again shortly)', 'x-md-runbook-reason: stopping\r\n'],
      // Anything else is not printed: the default words.
      [503, 'HTTP 503 (ops host prod-eu not connected to this relay)', 'x-md-runbook-reason: <script>constructor\r\n'],
      [503, 'HTTP 503 (ops host prod-eu not connected to this relay)', 'x-md-runbook-reason: constructor\r\n'],
      [504, "HTTP 504 (ops host prod-eu didn't answer)"],
      [410, 'HTTP 410'],
    ];
    for (const [status, message, headers] of words) {
      r.mode = { kind: 'refuse', status, ...(headers ? { headers } : {}) };
      good.mode = { kind: 'refuse', status: 503 };
      const e = await openRelaySocket({ relays: [r, good].map((x) => ({ url: x.url, token: TOKEN })), name: 'prod-eu' }).catch((e: RelayConnectError) => e);
      assert.ok(e instanceof RelayConnectError);
      assert.deepEqual(e.failures.map((f) => f.message), [message, 'HTTP 503 (ops host prod-eu not connected to this relay)'], String(status));
    }
  });

  it("a connector's token (mdrbc-) is refused here, before any connection", async () => {
    await reset();
    const r = relays[0]!;
    const e = await openRelaySocket({ relays: [{ url: r.url, token: 'mdrbc-0123456789abcdef0123456789' }], name: 'x' }).catch((e: RelayConnectError) => e);
    assert.match((e as RelayConnectError).failures[0]!.message, /a connector's token \(mdrbc-…\), not a client token/);
    assert.equal(r.seen.length, 0);
  });

  it('server-info: protocol too new or too old, not a relay, an HTTP error', async () => {
    await reset();
    const r = relays[0]!;
    const one = async (): Promise<string> =>
      openRelaySocket({ relays: [{ url: r.url, token: TOKEN }], name: 'x' }).then(
        () => 'connected',
        (e: RelayConnectError) => e.failures[0]!.message,
      );
    r.info = { ...INFO, protocol: 2 };
    assert.match(await one(), /protocol 2 is too new/);
    r.info = { ...INFO, protocol: 0 };
    assert.match(await one(), /protocol 0 is too old/);
    r.info = { hello: 1 };
    assert.equal(await one(), 'not an md-runbook relay');
    r.info = INFO;
    r.infoStatus = 404;
    assert.match(await one(), /server-info: HTTP 404/);
    assert.equal(r.seen.length, 0);
  });

  it('addresses, tokens and names are checked before any connection', async () => {
    await reset();
    const fail = async (url: string, token: string, name = 'prod-eu'): Promise<string> =>
      openRelaySocket({ relays: [{ url, token }], name }).then(
        () => 'connected',
        (e: RelayConnectError) => e.failures[0]!.message,
      );
    assert.match(await fail('ws://relay.example.net', TOKEN), /needs wss:\/\//);
    assert.match(await fail('http://10.0.0.1', TOKEN), /needs wss:\/\//);
    assert.match(await fail('ftp://relay.example.net', TOKEN), /needs wss:\/\//);
    assert.match(await fail('wss://relay.example.net/?x=1', TOKEN), /no user, query or fragment/);
    assert.match(await fail('wss://user@relay.example.net', TOKEN), /not a relay address/);
    // The bad character is described, never shown (it is part of a secret).
    const tokenWords: [string, RegExp][] = [
      ['secret/part=', /holds punctuation that is not allowed/],
      ['secret part', /holds a space/],
      ['secret\x01part', /holds a control character/],
      ['secretépart', /holds a non-ASCII character/],
    ];
    for (const [token, words] of tokenWords) {
      const m = await fail(relays[0]!.url, token);
      assert.match(m, words);
      assert.ok(!m.includes('secret') && !/["/=é\x01]/.test(m.replace(/such as .*\)/, '')), m);
    }
    assert.match(await fail(relays[0]!.url, ''), /empty/);
    assert.match(await fail(relays[0]!.url, TOKEN, 'Prod'), /not a host name/);
    assert.match(await fail(relays[0]!.url, TOKEN, '-x'), /not a host name/);
    assert.equal(relays[0]!.seen.length, 0);
  });

  it('a relay that holds the upgrade times out, and the next one is tried', async () => {
    await reset();
    const [hold, good] = relays as [FakeRelay, FakeRelay];
    hold.mode = { kind: 'hold' };
    const started = Date.now();
    const { ws, url } = await openRelaySocket({ relays: [hold, good].map((r) => ({ url: r.url, token: TOKEN })), name: 'x', timeoutMs: 300 });
    assert.equal(url, good.url);
    assert.ok(Date.now() - started < 5000);
    ws.terminate();
    const e = await openRelaySocket({ relays: [{ url: hold.url, token: TOKEN }], name: 'x', timeoutMs: 300 }).catch((e: RelayConnectError) => e);
    assert.equal((e as RelayConnectError).failures[0]!.message, 'timed out after 300 ms');
  });

  it('never retried once open: a relay that closes at once ends the stream, the next is not asked', async () => {
    await reset();
    const [first, second] = relays as [FakeRelay, FakeRelay];
    first.mode = { kind: 'ws', take: (ws) => ws.close(1000) };
    const stream = await connectRelay({ relays: [first, second].map((r) => ({ url: r.url, token: TOKEN })), name: 'x' });
    // NodeStream.read() resolves null at the end of the stream.
    assert.equal(await stream.read(1024), null);
    assert.equal(second.seen.length, 0);
  });

  it('a close with another code than 1000/1001/1005 is an error, not a clean end', async () => {
    await reset();
    const r = relays[0]!;
    for (const code of [1011, 1008, 4001]) {
      r.mode = { kind: 'ws', take: (ws) => ws.close(code) };
      const stream = await connectRelay({ relays: [{ url: r.url, token: TOKEN }], name: 'x' });
      await assert.rejects(stream.read(1024), new RegExp(`the relay closed the connection \\(${code}\\)`));
    }
    // A cut (1006): the relay's socket destroyed without a close frame.
    r.mode = { kind: 'ws', take: (ws) => ws.terminate() };
    const cut = await connectRelay({ relays: [{ url: r.url, token: TOKEN }], name: 'x' });
    await assert.rejects(cut.read(1024), /the relay closed the connection \(1006\)/);
    r.mode = { kind: 'ws', take: (ws) => ws.close(1001) };
    assert.equal(await (await connectRelay({ relays: [{ url: r.url, token: TOKEN }], name: 'x' })).read(1024), null);
  });

  it("a relay that picks the offered token as subprotocol is refused, and the token isn't shown", async () => {
    await reset();
    const [bad, good] = relays as [FakeRelay, FakeRelay];
    bad.pickToken = true;
    try {
      const e = await openRelaySocket({ relays: [{ url: bad.url, token: TOKEN }], name: 'x' }).catch((e: RelayConnectError) => e);
      assert.ok(e instanceof RelayConnectError);
      assert.equal(e.failures[0]!.message, 'the relay chose another subprotocol than mdrb-relay.v1');
      assert.ok(!e.message.includes(TOKEN));
      // And the next relay is tried.
      const { ws, url } = await openRelaySocket({ relays: [bad, good].map((x) => ({ url: x.url, token: TOKEN })), name: 'x' });
      assert.equal(url, good.url);
      ws.terminate();
      // relay-connect's stderr either.
      const io = testIo({ env: { MDRB_RELAY_TOKEN: TOKEN } });
      assert.equal(await relayConnectCommand(['--relay', bad.url, '--name', 'x'], io), 255);
      assert.match(io.err(), /chose another subprotocol/);
      assert.ok(!io.err().includes(TOKEN));
      await until('the closes at the relays', () => bad.closes.length === 3 && good.closes.length === 1);
    } finally {
      bad.pickToken = false;
    }
  });

  it('relay addresses in any case, with a path, or ws:/ with one slash, reach the same endpoints', async () => {
    await reset();
    const r = relays[0]!;
    const port = r.port;
    assert.deepEqual(relayBases('WSS://Relay.Example.NET/'), { ws: 'wss://relay.example.net', http: 'https://relay.example.net' });
    assert.deepEqual(relayBases('HTTPS://relay.example.net:8443/mdrb//'), { ws: 'wss://relay.example.net:8443/mdrb', http: 'https://relay.example.net:8443/mdrb' });
    assert.deepEqual(relayBases('http://localhost:8022'), { ws: 'ws://localhost:8022', http: 'http://localhost:8022' });
    for (const url of [`WS://127.0.0.1:${port}`, `ws:/127.0.0.1:${port}`, `HTTP://LOCALHOST:${port}/`]) {
      assert.equal(relayUrlProblem(url), undefined, url);
      const { ws } = await openRelaySocket({ relays: [{ url, token: TOKEN }], name: 'x' });
      ws.terminate();
    }
    assert.equal(r.seen.length, 3);
    // The relay's side of those closes, before the next test counts closes.
    await until('the closes at the relay', () => r.closes.length === 3);
  });

  it('a 1 MiB write goes in frames of at most 64 KiB and comes back whole; end closes with 1000', async () => {
    await reset();
    const r = relays[0]!;
    // This connection's own frames and close: the relay's shared lists may still get the closes
    // of earlier tests' connections (a terminated one comes as 1006), later on some systems.
    const frames: number[] = [];
    let closed: { code: number; bytes: number } | undefined;
    r.mode = {
      kind: 'ws',
      take: (server) => {
        let bytes = 0;
        server.on('message', (b: Buffer) => {
          frames.push(b.length);
          bytes += b.length;
          server.send(b);
        });
        server.on('close', (code) => (closed = { code, bytes }));
      },
    };
    const { ws } = await openRelaySocket({ relays: [{ url: r.url, token: TOKEN }], name: 'x' });
    const d = relayDuplex(ws);
    const data = Buffer.alloc(1 << 20);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff;
    const back: Buffer[] = [];
    d.on('data', (b: Buffer) => back.push(b));
    d.write(data);
    await until('the echo', () => back.reduce((n, b) => n + b.length, 0) >= data.length);
    assert.ok(Buffer.concat(back).equals(data));
    assert.ok(Math.max(...frames) <= RELAY_CHUNK, `largest frame ${Math.max(...frames)}`);
    assert.equal(frames.length, 16);
    d.end();
    await until('the close', () => closed !== undefined);
    assert.deepEqual(closed, { code: 1000, bytes: data.length });
  });

  it('end() right after a write: every byte reaches the relay before the close with 1000', async () => {
    await reset();
    const r = relays[0]!;
    let closed: { code: number; bytes: number } | undefined;
    r.mode = {
      kind: 'ws',
      take: (server) => {
        let bytes = 0;
        server.on('message', (b: Buffer) => (bytes += b.length));
        server.on('close', (code) => (closed = { code, bytes }));
      },
    };
    const { ws } = await openRelaySocket({ relays: [{ url: r.url, token: TOKEN }], name: 'x' });
    const d = relayDuplex(ws);
    d.resume();
    const total = 8 << 20;
    for (let n = 0; n < total; n += 1 << 20) d.write(Buffer.alloc(1 << 20, 3));
    d.end();
    await until('the close', () => closed !== undefined, 30_000);
    assert.deepEqual(closed, { code: 1000, bytes: total });
  });

  it('backpressure both ways: writes wait for a relay that stopped reading; a reader that stops pauses the relay', async () => {
    await reset();
    const r = relays[0]!;
    let server: WebSocket | undefined;
    r.mode = { kind: 'ws', take: (ws) => ((server = ws), ws.pause()) };
    const { ws } = await openRelaySocket({ relays: [{ url: r.url, token: TOKEN }], name: 'x' });
    const d = relayDuplex(ws);
    await until('open', () => server !== undefined);
    const total = 64 << 20;
    let done = 0;
    for (let n = 0; n < total; n += 1 << 20) d.write(Buffer.alloc(1 << 20, 1), () => (done += 1 << 20));
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(done < total / 2, `${done} of ${total} written to a relay that reads nothing`);
    let got = 0;
    server!.on('message', (b: Buffer) => (got += b.length));
    server!.resume();
    await until('every write', () => done === total && got === total, 60_000);

    // Now the other way: nobody reads the stream.
    const block = 64 << 10;
    let sent = 0;
    const pump = (): void => {
      while (sent < total && server!.bufferedAmount < 1 << 20) server!.send(Buffer.alloc(block, 2), () => undefined), (sent += block);
      if (sent < total) setTimeout(pump, 1);
    };
    pump();
    await new Promise((res) => setTimeout(res, 500));
    assert.ok(sent < total / 2, `the relay sent ${sent} of ${total} to a stream nobody reads`);
    let read = 0;
    d.on('data', (b: Buffer) => (read += b.length));
    await until('everything read', () => read === total, 60_000);
    d.end();
  });

  it('a text frame from the relay is an error', async () => {
    await reset();
    const r = relays[0]!;
    r.mode = { kind: 'ws', take: (ws) => ws.send('hello') };
    const { ws } = await openRelaySocket({ relays: [{ url: r.url, token: TOKEN }], name: 'x' });
    const d = relayDuplex(ws);
    const e = await new Promise<Error>((resolve) => d.on('error', resolve));
    assert.match(e.message, /text frame/);
  });
});

describe('md-runbook relay-connect', () => {
  const relays: FakeRelay[] = [];
  let dead = 0;
  before(async () => {
    for (let i = 0; i < 2; i++) relays.push(await new FakeRelay().start());
    dead = await deadPort();
  });
  after(() => Promise.all(relays.map((r) => r.stop())));
  const reset = async (): Promise<void> => {
    await Promise.all(relays.map((r) => r.settle()));
    for (const r of relays) {
      r.seen = [];
      r.closes = [];
      r.frames = [];
      r.info = INFO;
      r.mode = { kind: 'echo' };
    }
  };

  it('usage errors exit 2, before any connection; there is no --token', async () => {
    await reset();
    const r = relays[0]!.url;
    const cases: [string[], RegExp, NodeJS.ProcessEnv?][] = [
      [['--name', 'x', '--token-file', 'f'], /missing --relay/],
      [['--relay', r, '--token-file', 'f'], /missing --name/],
      [['--relay', r, '--name', 'x', '--token', TOKEN], /there is no --token/],
      [['--relay', r, '--name', 'x', `--token=${TOKEN}`], /there is no --token/],
      [['--relay', 'ws://relay.example.net', '--name', 'x'], /needs wss:\/\//, { MDRB_RELAY_TOKEN: TOKEN }],
      [['--relay', r, '--name', 'Prod_EU'], /not a host name/, { MDRB_RELAY_TOKEN: TOKEN }],
      [['--relay', r, '--name', 'x'], /no token: give --token-file FILE or set MDRB_RELAY_TOKEN/],
      [['--relay', r, '--name', 'x'], /MDRB_RELAY_TOKEN: .*can't carry/, { MDRB_RELAY_TOKEN: 'a b' }],
      [['--relay', r, '--name', 'x'], /MDRB_RELAY_TOKEN: the token is shorter than 24 characters/, { MDRB_RELAY_TOKEN: 'short-token-0123' }],
      [['--relay', r, '--relay', r, '--relay', r, '--name', 'x', '--token-file', 'a', '--token-file', 'b'], /2 --token-file for 3 --relay/],
      [['--relay', r, '--name', 'x', '--token-file', path.join(tmp, 'missing')], /can't read --token-file .*ENOENT/],
      [['--relay', r, '--name', 'x', '--token-file', tokenFile('empty', '\n')], /--token-file .*empty/],
      [['--relay', r, '--name', 'x', '--token-file', tokenFile('connector', 'mdrbc-0123456789abcdef0123456789\n')], /a connector's token/],
      [['--relay', r, '--name', 'x', 'extra'], /unexpected argument "extra"/],
      [['--relay', r, '--name', 'x', '--verbose'], /unknown option --verbose/],
      [['--relay'], /--relay needs a value/],
    ];
    for (const [argv, why, env] of cases) {
      const io = testIo({ env: env ?? {} });
      assert.equal(await relayConnectCommand(argv, io), 2, argv.join(' '));
      assert.match(io.err(), why, argv.join(' '));
      assert.ok(io.err().includes('Usage: md-runbook relay-connect'));
    }
    assert.equal(relays[0]!.seen.length, 0);
    const help = testIo();
    assert.equal(await relayConnectCommand(['--help'], help), 0);
    assert.equal(help.out().toString(), RELAY_CONNECT_USAGE);
  });

  it('stdin is read only once the relay is open; stdin end closes with 1000 and exits 0', async () => {
    await reset();
    const [r] = relays as [FakeRelay];
    let open: (() => void) | undefined;
    r.mode = {
      kind: 'ws',
      take: (ws) => {
        ws.on('message', (d: Buffer) => ws.send(Buffer.concat([Buffer.from('echo:'), d])));
        open?.();
      },
    };
    const io = testIo({ env: { MDRB_RELAY_TOKEN: TOKEN } });
    // ssh writes its banner before the relay is open: it must wait, not be lost or sent elsewhere.
    io.stdinPipe.write('SSH-2.0-OpenSSH_9.9\r\n');
    const opened = new Promise<void>((resolve) => (open = resolve));
    const code = relayConnectCommand(['--relay', `ws://127.0.0.1:${dead}`, '--relay', r.url, '--name', 'prod-eu'], io);
    assert.equal(io.stdinPipe.listenerCount('data'), 0, 'not read before open');
    await opened;
    await until('the echo', () => io.out().toString() === 'echo:SSH-2.0-OpenSSH_9.9\r\n');
    io.stdinPipe.end();
    assert.equal(await code, 0);
    await until('the close at the relay', () => r.closes.length > 0);
    assert.deepEqual(r.closes, [1000]);
    assert.equal(r.seen[0]!.token, TOKEN);
  });

  it('the relay closing the connection: exit 0 for 1000/1001/no code, 255 for any other close or a cut', async () => {
    await reset();
    const [r] = relays as [FakeRelay];
    for (const close of [(ws: WebSocket) => ws.close(1000), (ws: WebSocket) => ws.close(1001), (ws: WebSocket) => ws.close()]) {
      r.mode = { kind: 'ws', take: (ws) => ws.send(Buffer.from('bye'), () => close(ws)) };
      const io = testIo({ env: { MDRB_RELAY_TOKEN: TOKEN } });
      assert.equal(await relayConnectCommand(['--relay', r.url, '--name', 'x'], io), 0);
      assert.equal(io.out().toString(), 'bye');
      assert.equal(io.err(), '');
    }
    for (const [close, code] of [
      [(ws: WebSocket) => ws.close(1011), 1011],
      [(ws: WebSocket) => ws.close(4001), 4001],
      [(ws: WebSocket) => ws.terminate(), 1006],
    ] as const) {
      r.mode = { kind: 'ws', take: close };
      const io = testIo({ env: { MDRB_RELAY_TOKEN: TOKEN } });
      assert.equal(await relayConnectCommand(['--relay', r.url, '--name', 'x'], io), 255, String(code));
      assert.equal(io.err(), `md-runbook relay-connect: the relay closed the connection (${code})\n`);
    }
  });

  it('a text frame: exit 255, and nothing after it reaches stdout', async () => {
    await reset();
    const [r] = relays as [FakeRelay];
    r.mode = {
      kind: 'ws',
      take: (ws) => {
        ws.send(Buffer.from('before'));
        ws.send('text');
        ws.send(Buffer.from('after'));
      },
    };
    const io = testIo({ env: { MDRB_RELAY_TOKEN: TOKEN } });
    assert.equal(await relayConnectCommand(['--relay', r.url, '--name', 'x'], io), 255);
    assert.equal(io.out().toString(), 'before');
    assert.match(io.err(), /the relay sent a text frame/);
  });

  it('every relay failing: exit 255, one line per relay', async () => {
    await reset();
    const [a, b] = relays as [FakeRelay, FakeRelay];
    a.mode = { kind: 'refuse', status: 503 };
    b.mode = { kind: 'refuse', status: 410 };
    const io = testIo({ env: { MDRB_RELAY_TOKEN: TOKEN } });
    io.stdinPipe.write('x');
    assert.equal(await relayConnectCommand(['--relay', a.url, '--relay', b.url, '--relay', `ws://127.0.0.1:${dead}`, '--name', 'x'], io), 255);
    assert.deepEqual(io.err().trimEnd().split('\n'), [
      `md-runbook relay-connect: ${a.url}: HTTP 503 (ops host x not connected to this relay)`,
      `md-runbook relay-connect: ${b.url}: HTTP 410`,
      `md-runbook relay-connect: ws://127.0.0.1:${dead}: server-info unreachable (ECONNREFUSED)`,
    ]);
    assert.equal(io.stdinPipe.listenerCount('data'), 0, 'stdin never read');
  });

  it('token files: one for all relays or one per relay, trimmed; a warning when others can read one (POSIX)', async () => {
    await reset();
    const [a, b] = relays as [FakeRelay, FakeRelay];
    a.mode = { kind: 'refuse', status: 503 };
    b.mode = { kind: 'ws', take: (ws) => ws.close(1000) };
    const fa = tokenFile('a', 'token-of-relay-a-0123456789\n');
    const fb = tokenFile('b', '  token-of-relay-b-0123456789  \r\n');
    const io = testIo();
    assert.equal(await relayConnectCommand(['--relay', a.url, '--relay', b.url, '--name', 'x', '--token-file', fa, '--token-file', fb], io), 0);
    assert.deepEqual([a.seen[0]!.token, b.seen[0]!.token], ['token-of-relay-a-0123456789', 'token-of-relay-b-0123456789']);
    if (process.platform !== 'win32') assert.equal(io.err(), '', 'no warning for 0600');
    await reset();
    b.mode = { kind: 'ws', take: (ws) => ws.close(1000) };
    const io2 = testIo({ env: { MDRB_RELAY_TOKEN: 'the-file-wins-over-the-env-x' } });
    assert.equal(await relayConnectCommand(['--relay', b.url, '--name', 'x', '--token-file', fa], io2), 0);
    assert.equal(b.seen[0]!.token, 'token-of-relay-a-0123456789');
    // Group- or world-readable (Windows reports 0666 for any writable file: tested as POSIX).
    const open = tokenFile('open', 'token-of-relay-a-0123456789', 0o644);
    await reset();
    b.mode = { kind: 'ws', take: (ws) => ws.close(1000) };
    const io3 = testIo();
    assert.equal(await relayConnectCommand(['--relay', b.url, '--name', 'x', '--token-file', open], io3), 0);
    assert.match(io3.err(), /warning: .*open can be read by other users \(chmod 600 /);
    const io4 = testIo({ platform: 'win32' });
    assert.equal(await relayConnectCommand(['--relay', b.url, '--name', 'x', '--token-file', open], io4), 0);
    assert.equal(io4.err(), '', 'no mode bits on Windows');
  });

  it('backpressure: stdin waits while much is queued towards a relay that stopped reading', async () => {
    await reset();
    const [r] = relays as [FakeRelay];
    let server: WebSocket | undefined;
    r.mode = { kind: 'ws', take: (ws) => ((server = ws), ws.pause()) };
    const io = testIo({ env: { MDRB_RELAY_TOKEN: TOKEN } });
    const code = relayConnectCommand(['--relay', r.url, '--name', 'x'], io);
    await until('open', () => server !== undefined);
    const total = 64 << 20;
    const block = Buffer.alloc(1 << 20, 7);
    for (let n = 0; n < total; n += block.length) io.stdinPipe.write(block);
    // The relay reads nothing: the socket buffers and 1 MiB queued fill up, then stdin pauses
    // with most of the data still in it.
    await until('stdin paused', () => io.stdinPipe.isPaused());
    await new Promise((res) => setTimeout(res, 300));
    const left = io.stdinPipe.readableLength + io.stdinPipe.writableLength;
    assert.ok(left > total / 2, `${left} bytes left in stdin`);
    let got = 0;
    let largest = 0;
    server!.on('message', (d: Buffer) => ((got += d.length), (largest = Math.max(largest, d.length))));
    server!.resume();
    await until('all of stdin', () => got === total, 60_000);
    assert.ok(largest <= RELAY_CHUNK);
    io.stdinPipe.end();
    assert.equal(await code, 0);
  });

  it('backpressure: the relay is paused while stdout is full; nothing lost', async () => {
    await reset();
    const [r] = relays as [FakeRelay];
    const total = 32 << 20;
    let sent = 0;
    r.mode = {
      kind: 'ws',
      take: (ws) => {
        const pump = (): void => {
          while (sent < total && ws.bufferedAmount < 1 << 20) {
            // A new buffer each time: ws holds on to it until it is sent.
            const block = Buffer.alloc(64 << 10);
            block.writeUInt32BE(sent, 0);
            ws.send(block);
            sent += block.length;
          }
          if (sent < total) setTimeout(pump, 1);
          else ws.close(1000);
        };
        pump();
      },
    };
    // A stdout that finishes no write until released.
    let released = false;
    let pending: (() => void) | undefined;
    let received = 0;
    let maxQueued = 0;
    const hash = createHash('sha256');
    const stdout = new Writable({
      highWaterMark: 64 << 10,
      write(chunk: Buffer, _e, cb) {
        received += chunk.length;
        hash.update(chunk);
        if (released) cb();
        else pending = cb;
      },
    });
    const io = testIo({ env: { MDRB_RELAY_TOKEN: TOKEN }, stdout });
    const code = relayConnectCommand(['--relay', r.url, '--name', 'x'], io);
    const check = setInterval(() => (maxQueued = Math.max(maxQueued, stdout.writableLength)), 1);
    await until('stdout full', () => pending !== undefined);
    await new Promise((res) => setTimeout(res, 500));
    const stalledAt = sent;
    assert.ok(stalledAt < total / 2, `the relay sent ${stalledAt} of ${total} with stdout stalled`);
    released = true;
    pending!();
    assert.equal(await code, 0);
    clearInterval(check);
    assert.equal(received, total);
    const expected = createHash('sha256');
    const block = Buffer.alloc(64 << 10);
    for (let n = 0; n < total; n += block.length) block.writeUInt32BE(n, 0), expected.update(block);
    assert.equal(hash.digest('hex'), expected.digest('hex'));
    assert.ok(maxQueued <= 4 << 20, `stdout queued at most ${maxQueued}`);
  });
});

describe('md-runbook relay-connect: the bundled cli.js, alone in a folder', () => {
  const bundle = path.join(__dirname, '..', 'dist', 'cli.js');
  let cli = '';
  let relay: FakeRelay;
  before(async () => {
    // Without node_modules next to it: ws must be in the bundle (the npm package and the vsix
    // ship no dependencies).
    const dir = fs.mkdtempSync(path.join(tmp, 'bundle-'));
    cli = path.join(dir, 'cli.js');
    fs.copyFileSync(bundle, cli);
    relay = await new FakeRelay().start();
  });
  after(() => relay.stop());
  const run = (args: string[], stdin: string, env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; out: string; err: string; argv: string[] }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [cli, ...args], { cwd: path.dirname(cli), env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...env }, stdio: 'pipe' });
      let out = '';
      let err = '';
      child.stdout.on('data', (b: Buffer) => (out += b.toString()));
      child.stderr.on('data', (b: Buffer) => (err += b.toString()));
      child.stdin.end(stdin);
      child.on('close', (code) => resolve({ code, out, err, argv: child.spawnargs }));
    });

  it('as ssh starts it: stdin to the relay and back, exit 0 at the end; the token is not on its command line', async () => {
    relay.mode = { kind: 'echo' };
    relay.seen = [];
    const f = tokenFile('spawned', `${TOKEN}\n`);
    const r = await run(['relay-connect', '--relay', relay.url, '--name', 'ci-ops', '--token-file', f], 'SSH-2.0-test\r\n');
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, 'SSH-2.0-test\r\n');
    assert.equal(relay.seen[0]!.token, TOKEN);
    assert.ok(!r.argv.some((a) => a.includes(TOKEN)), 'no token in argv');
    assert.deepEqual(relay.closes.slice(-1), [1000]);
  });

  it('exit 255 when no relay connects; 2 for --token', async () => {
    relay.mode = { kind: 'refuse', status: 503 };
    const r = await run(['relay-connect', '--relay', relay.url, '--name', 'ci-ops'], 'x', { MDRB_RELAY_TOKEN: TOKEN });
    assert.equal(r.code, 255);
    assert.match(r.err, /HTTP 503/);
    const u = await run(['relay-connect', '--relay', relay.url, '--name', 'ci-ops', '--token', TOKEN], '');
    assert.equal(u.code, 2);
    assert.match(u.err, /there is no --token/);
  });
});
