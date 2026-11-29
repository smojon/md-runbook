import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { AddressInfo, Server, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { ClientEntry, ConnectorEntry, RelayConfig, loadConfig } from '../src/config';
import { CONNECTOR_SUBPROTOCOL, LogEvent, Relay, SUBPROTOCOL, createRelay, tokenName } from '../src/relay';

const V1 = 'a-v1-token-for-the-reload-tests';
const V1_B = 'a-second-v1-token-for-the-reload-tests';
const CLIENT = 'a-client-token-for-the-reload-tests';
const CLIENT_B = 'another-client-token-for-the-reload-tests';
const CONN = 'mdrbc-a-connector-token-for-prod-0123456789ab';
const CONN_EDGE = 'mdrbc-a-connector-token-for-edge-0123456789ab';
const SECRETS = [V1, V1_B, CLIENT, CLIENT_B, CONN, CONN_EDGE];

type Msg = Record<string, unknown>;
const portOf = (s: { address(): unknown }): number => (s.address() as AddressInfo).port;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(what: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!what()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await sleep(10);
  }
}

/** Every log line of this file: none may hold a token. */
const allLogs: LogEvent[] = [];

const CONNECTORS: ConnectorEntry[] = [
  { name: 'prod', token: CONN, sources: [] },
  { name: 'edge', token: CONN_EDGE, sources: [] },
];
const CLIENTS: ClientEntry[] = [{ token: CLIENT, names: ['prod', 'edge'] }];

function baseConfig(over: Partial<RelayConfig> = {}): RelayConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    tokens: [V1],
    targets: [],
    origins: [],
    maxConnections: 20,
    maxPerClient: 20,
    maxFailures: 100,
    failWindowMs: 60_000,
    trustProxy: true,
    connectTimeoutMs: 2000,
    pingIntervalMs: 30_000,
    maxSessionMs: 60_000,
    connectors: CONNECTORS,
    clients: CLIENTS,
    v1Names: ['*'],
    relayId: 'r-test',
    ...over,
  };
}

async function startRelay(config: RelayConfig, logs: LogEvent[] = []): Promise<{ relay: Relay; url: string }> {
  const relay = createRelay(config, '9.9.9', (e) => {
    logs.push(e);
    allLogs.push(e);
  });
  await new Promise<void>((r) => relay.server.listen(0, '127.0.0.1', () => r()));
  return { relay, url: `ws://127.0.0.1:${portOf(relay.server)}` };
}

/** Opens a WebSocket; resolves with it, or with the HTTP status of the refusal. */
function dial(url: string, path: string, protocols: string[], from?: string, setup: (ws: WebSocket) => void = () => undefined): Promise<WebSocket | number> {
  const ws = new WebSocket(`${url}${path}`, protocols, from ? { headers: { 'x-forwarded-for': from } } : {});
  ws.binaryType = 'nodebuffer';
  ws.on('error', () => undefined);
  setup(ws);
  return new Promise((resolve) => {
    ws.on('open', () => resolve(ws));
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.on('error', () => resolve(-1));
  });
}

/** A client socket and the close code it gets (undefined while open). */
interface Opened {
  ws: WebSocket;
  code(): number | undefined;
}
async function openClient(url: string, name: string | undefined, token: string, from = '198.51.100.1', target?: string): Promise<Opened> {
  let code: number | undefined;
  const path = name === undefined ? `/v1/ssh?target=${target ?? ''}` : `/v1/connect?name=${name}`;
  const ws = await dial(url, path, [SUBPROTOCOL, `token.${token}`], from, (w) => w.on('close', (c) => (code = c)));
  assert.ok(ws instanceof WebSocket, `refused: ${String(ws)}`);
  return { ws, code: () => code };
}
const client = (url: string, name: string, token: string, from = '198.51.100.1'): Promise<WebSocket | number> =>
  dial(url, `/v1/connect?name=${name}`, [SUBPROTOCOL, `token.${token}`], from);

/** Sends and waits for the echo. */
async function echoes(ws: WebSocket, text: string): Promise<void> {
  const got = new Promise<string>((r) => ws.once('message', (d: Buffer) => r(d.toString())));
  ws.send(Buffer.from(text));
  assert.match(await got, new RegExp(`${text}$`));
}

interface Fake {
  ws: WebSocket;
  code(): number | undefined;
  /** Session ids received (manual mode). */
  ids: string[];
}
/**
 * A fake connector. `echo`: takes each session and echoes its bytes. `manual`: only collects the
 * session ids.
 */
async function connector(url: string, name: string, token: string, mode: 'echo' | 'manual' = 'echo'): Promise<Fake> {
  const ids: string[] = [];
  let code: number | undefined;
  const ws = await dial(url, `/v1/connector?name=${name}`, [CONNECTOR_SUBPROTOCOL, `token.${token}`], '192.0.2.10', (w) => {
    w.on('close', (c) => (code = c));
    w.on('message', (d: Buffer) => {
      const m = JSON.parse(d.toString()) as Msg;
      if (m.t !== 'session') return;
      ids.push(String(m.id));
      if (mode === 'echo')
        void dial(url, `/v1/connector/accept?id=${String(m.id)}`, [CONNECTOR_SUBPROTOCOL, `token.${token}`], '192.0.2.10', (data) =>
          data.on('message', (b: Buffer) => data.send(b)),
        );
    });
  });
  assert.ok(ws instanceof WebSocket, `connector refused: ${String(ws)}`);
  return { ws, code: () => code, ids };
}
const acceptData = (url: string, id: string, token: string): Promise<WebSocket | number> =>
  dial(url, `/v1/connector/accept?id=${id}`, [CONNECTOR_SUBPROTOCOL, `token.${token}`], '192.0.2.10');

/** A TCP server that echoes. */
function echoServer(): Promise<Server> {
  const s = createServer((sock) => {
    sock.on('error', () => undefined);
    sock.pipe(sock);
  });
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r(s)));
}

const lastOf = (logs: LogEvent[], event: string): LogEvent | undefined => logs.filter((l) => l.event === event).at(-1);

describe('relay token reload', () => {
  after(() => {
    const text = JSON.stringify(allLogs);
    for (const s of SECRETS) assert.ok(!text.includes(s), 'a token in the log');
  });

  it('adds, removes and changes tokens; closes exactly what they no longer allow', async () => {
    const logs: LogEvent[] = [];
    const { relay, url } = await startRelay(baseConfig(), logs);
    try {
      const prod = await connector(url, 'prod', CONN);
      const edge = await connector(url, 'edge', CONN_EDGE);
      const a = await openClient(url, 'prod', CLIENT);
      const b = await openClient(url, 'edge', CLIENT);
      const c = await openClient(url, 'prod', V1);
      const d = await openClient(url, 'edge', V1);
      for (const x of [a, b, c, d]) await echoes(x.ws, 'before');
      assert.equal(relay.open(), 4);

      // CLIENT loses edge, V1 loses prod, CLIENT_B is new.
      const next = relay.reload(() => baseConfig({ clients: [{ token: CLIENT, names: ['prod'] }, { token: CLIENT_B, names: ['*'] }], v1Names: ['edge'] }));
      assert.ok(next);
      await until(() => b.code() !== undefined && c.code() !== undefined);
      assert.equal(b.code(), 1008);
      assert.equal(c.code(), 1008);
      await echoes(a.ws, 'after');
      await echoes(d.ws, 'after');
      assert.equal(a.code(), undefined);
      assert.equal(d.code(), undefined);
      assert.equal(relay.open(), 2);
      assert.deepEqual(lastOf(logs, 'reload'), { event: 'reload', tokens: 5, added: 1, removed: 0, changed: 2, closed: 2 });
      const revoked = logs.filter((l) => l.event === 'close' && l.why === 'token revoked').map((l) => `${String(l.token)} ${String(l.name)}`);
      assert.deepEqual(revoked.sort(), [`${tokenName(CLIENT)} edge`, `${tokenName(V1)} prod`].sort());
      // The new rules apply to new connections.
      assert.equal(await client(url, 'edge', CLIENT), 403);
      assert.equal(await client(url, 'prod', V1), 403);
      const e = await openClient(url, 'prod', CLIENT_B);
      await echoes(e.ws, 'new');

      // V1 and the edge connector's token go: its control socket, and V1's session, close.
      relay.reload(() => baseConfig({ tokens: [], connectors: [CONNECTORS[0]!], clients: [{ token: CLIENT, names: ['prod'] }, { token: CLIENT_B, names: ['*'] }], v1Names: [] }));
      await until(() => edge.code() !== undefined && d.code() !== undefined);
      assert.equal(edge.code(), 1008);
      assert.equal(d.code(), 1008);
      assert.deepEqual(lastOf(logs, 'reload'), { event: 'reload', tokens: 3, added: 0, removed: 2, changed: 0, closed: 2 });
      assert.equal(lastOf(logs, 'connector-down')?.why, 'token revoked');
      assert.equal(relay.connectors(), 1);
      assert.equal(prod.code(), undefined);
      await echoes(a.ws, 'still');
      await echoes(e.ws, 'still');
      assert.equal(await client(url, 'prod', V1), 401);
      assert.equal(await dial(url, '/v1/connector?name=edge', [CONNECTOR_SUBPROTOCOL, `token.${CONN_EDGE}`]), 401);

      // The same again: nothing changes, nothing closes.
      relay.reload(() => baseConfig({ tokens: [], connectors: [CONNECTORS[0]!], clients: [{ token: CLIENT, names: ['prod'] }, { token: CLIENT_B, names: ['*'] }], v1Names: [] }));
      assert.deepEqual(lastOf(logs, 'reload'), { event: 'reload', tokens: 3, added: 0, removed: 0, changed: 0, closed: 0 });
      assert.equal(relay.open(), 2);
    } finally {
      await relay.close();
    }
  });

  it('closes a connector whose name or range no longer matches, and its open sessions', async () => {
    const logs: LogEvent[] = [];
    const { relay, url } = await startRelay(baseConfig(), logs);
    try {
      const prod = await connector(url, 'prod', CONN);
      const a = await openClient(url, 'prod', CLIENT);
      await echoes(a.ws, 'x');
      // Its token now registers from 203.0.113.0/24 only; the connector came from 192.0.2.10.
      relay.reload(() => baseConfig({ connectors: [{ name: 'prod', token: CONN, sources: [{ address: '203.0.113.0', prefix: 24, family: 'ipv4' }] }, CONNECTORS[1]!] }));
      await until(() => prod.code() !== undefined && a.code() !== undefined);
      assert.equal(prod.code(), 1008);
      assert.equal(a.code(), 1008, 'the data socket used the same token');
      assert.deepEqual(lastOf(logs, 'reload'), { event: 'reload', tokens: 4, added: 0, removed: 0, changed: 1, closed: 2 });
      // Back to any address; then the token's name moves to edge. The edge connector stays: its
      // token is unchanged.
      relay.reload(() => baseConfig());
      const again = await connector(url, 'prod', CONN);
      const edge = await connector(url, 'edge', CONN_EDGE);
      relay.reload(() => baseConfig({ connectors: [{ name: 'edge', token: CONN, sources: [] }, CONNECTORS[1]!] }));
      await until(() => again.code() !== undefined);
      assert.equal(again.code(), 1008);
      assert.equal(relay.connectors(), 1);
      assert.equal(edge.code(), undefined);
      // The token now registers edge, not prod.
      assert.equal(await dial(url, '/v1/connector?name=prod', [CONNECTOR_SUBPROTOCOL, `token.${CONN}`]), 403);
      const moved = await connector(url, 'edge', CONN);
      assert.equal(relay.connectors(), 2);
      moved.ws.close();
    } finally {
      await relay.close();
    }
  });

  it('closes a v1 session whose token went, and keeps the other', async () => {
    const echo = await echoServer();
    const target = `127.0.0.1:${portOf(echo)}`;
    const logs: LogEvent[] = [];
    const { relay, url } = await startRelay(baseConfig({ tokens: [V1, V1_B], targets: [target], connectors: [], clients: [], v1Names: [] }), logs);
    try {
      const a = await openClient(url, undefined, V1, '198.51.100.1', target);
      const b = await openClient(url, undefined, V1_B, '198.51.100.2', target);
      await echoes(a.ws, 'one');
      await echoes(b.ws, 'two');
      relay.reload(() => baseConfig({ tokens: [V1], targets: [target], connectors: [], clients: [], v1Names: [] }));
      await until(() => b.code() !== undefined);
      assert.equal(b.code(), 1008);
      await echoes(a.ws, 'still');
      assert.equal(relay.open(), 1);
      assert.deepEqual(lastOf(logs, 'reload'), { event: 'reload', tokens: 1, added: 0, removed: 1, changed: 0, closed: 1 });
      // Pairing mode can't come by reload: refused whole, the session stays.
      assert.equal(relay.reload(() => baseConfig({ tokens: [], targets: [target], clients: [{ token: V1, names: ['*'] }] })), undefined);
      assert.match(String(lastOf(logs, 'reload-failed')?.why), /pairing mode/);
      await echoes(a.ws, 'kept');
    } finally {
      await relay.close();
      echo.close();
    }
  });

  it('an invalid reload keeps every old token and connection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-reload-'));
    const file = (name: string, text: string): string => {
      const p = join(dir, name);
      writeFileSync(p, text);
      return p;
    };
    const env = {
      RELAY_CONNECTORS_FILE: file('connectors', `prod ${CONN}\nedge ${CONN_EDGE}\n`),
      RELAY_CLIENTS_FILE: file('clients', `${CLIENT} prod,edge\n`),
      RELAY_TOKEN_FILE: file('tokens', `${V1}\n`),
      RELAY_V1_NAMES: '*',
    };
    const logs: LogEvent[] = [];
    const { relay, url } = await startRelay({ ...loadConfig(env), port: 0, trustProxy: true }, logs);
    try {
      const prod = await connector(url, 'prod', CONN);
      const a = await openClient(url, 'prod', CLIENT);
      const c = await openClient(url, 'prod', V1);
      const bad: [string, () => void][] = [
        // A good change and a broken line: none of it is taken.
        ['a line it cannot read', () => file('clients', `${CLIENT_B} *\n${CLIENT}\n`)],
        ['a token in two files', () => file('clients', `${V1} prod\n`)],
        ['a broken rule', () => file('tokens', `too-short\n`)],
        ['a token in two places', () => file('connectors', `prod ${CONN}\nedge ${CONN}\n`)],
        ['a missing file', () => rmSync(env.RELAY_TOKEN_FILE)],
      ];
      for (const [what, breakIt] of bad) {
        breakIt();
        assert.equal(
          relay.reload(() => loadConfig(env, { reload: true })),
          undefined,
          what,
        );
        const failed = lastOf(logs, 'reload-failed')!;
        assert.equal(failed.tokens, 4, what);
        assert.equal(failed.kept, 'the old tokens stay valid', what);
        assert.ok(typeof failed.why === 'string' && failed.why.length > 0, what);
        for (const s of SECRETS) assert.ok(!String(failed.why).includes(s), `${what}: a token in the log`);
        // Put back what this case broke.
        file('clients', `${CLIENT} prod,edge\n`);
        file('connectors', `prod ${CONN}\nedge ${CONN_EDGE}\n`);
        file('tokens', `${V1}\n`);
      }
      assert.equal(logs.filter((l) => l.event === 'reload').length, 0);
      assert.equal(logs.filter((l) => l.event === 'reload-failed').length, bad.length);
      assert.equal(await client(url, 'prod', CLIENT_B), 401, 'the new token of the broken file is not taken');
      for (const x of [a, c]) await echoes(x.ws, 'kept');
      assert.equal(prod.code(), undefined);
      // Fixed, it loads.
      file('clients', `${CLIENT} prod\n${CLIENT_B} *\n`);
      assert.ok(relay.reload(() => loadConfig(env, { reload: true })));
      assert.deepEqual(lastOf(logs, 'reload'), { event: 'reload', tokens: 5, added: 1, removed: 0, changed: 1, closed: 0 });
      await echoes((await openClient(url, 'prod', CLIENT_B)).ws, 'new');
    } finally {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a client held during a reload is checked again: refused if its token went, paired if not', async () => {
    const logs: LogEvent[] = [];
    const { relay, url } = await startRelay(baseConfig({ clients: [...CLIENTS, { token: CLIENT_B, names: ['prod'] }] }), logs);
    try {
      const prod = await connector(url, 'prod', CONN, 'manual');
      const goes = client(url, 'prod', CLIENT, '198.51.100.1');
      const stays = client(url, 'prod', CLIENT_B, '198.51.100.2');
      await until(() => prod.ids.length === 2);
      assert.equal(relay.waiting(), 2);
      // Two reloads in a row, at once: the second sees the first's result.
      relay.reload(() => baseConfig({ clients: [{ token: CLIENT_B, names: ['prod'] }] }));
      relay.reload(() => baseConfig({ clients: [{ token: CLIENT_B, names: ['prod'] }] }));
      assert.equal(await goes, 401);
      assert.equal(relay.waiting(), 1);
      const reloads = logs.filter((l) => l.event === 'reload');
      assert.deepEqual(
        reloads.map((l) => [l.removed, l.closed]),
        [
          [1, 1],
          [0, 0],
        ],
      );
      assert.equal(lastOf(logs, 'refused')?.why, 'token revoked');
      // The connector's data socket for the refused one: 410 (the client is gone), for the other: paired.
      assert.equal(await acceptData(url, prod.ids[0]!, CONN), 410);
      const data = await acceptData(url, prod.ids[1]!, CONN);
      assert.ok(data instanceof WebSocket);
      data.on('message', (b: Buffer) => data.send(b));
      const c = await stays;
      assert.ok(c instanceof WebSocket);
      await echoes(c, 'paired');
      assert.equal(relay.open(), 1);
      // A data socket whose connector token goes mid-wait: the held client gets 503.
      const third = client(url, 'prod', CLIENT_B, '198.51.100.3');
      await until(() => prod.ids.length === 3);
      relay.reload(() => baseConfig({ connectors: [CONNECTORS[1]!], clients: [{ token: CLIENT_B, names: ['prod'] }] }));
      assert.equal(await third, 503);
      assert.equal(await acceptData(url, prod.ids[2]!, CONN), 401);
    } finally {
      await relay.close();
    }
  });

  it('ignores a reload once the relay is stopping', async () => {
    const logs: LogEvent[] = [];
    const { relay } = await startRelay(baseConfig(), logs);
    await relay.close();
    assert.equal(relay.reload(() => baseConfig()), undefined);
    assert.match(String(lastOf(logs, 'reload-failed')?.why), /stopping/);
  });

  it('a held client whose token stays but loses the name gets 403', async () => {
    const logs: LogEvent[] = [];
    const { relay, url } = await startRelay(baseConfig(), logs);
    try {
      const prod = await connector(url, 'prod', CONN, 'manual');
      const held = client(url, 'prod', CLIENT);
      await until(() => prod.ids.length === 1);
      relay.reload(() => baseConfig({ clients: [{ token: CLIENT, names: ['edge'] }] }));
      assert.equal(await held, 403);
      assert.equal(lastOf(logs, 'refused')?.why, 'name prod revoked');
    } finally {
      await relay.close();
    }
  });

  it('a token that changes kind closes what it opened as the old kind', async () => {
    const { relay, url } = await startRelay(baseConfig());
    try {
      // Connector to client: the control socket closes.
      const prod = await connector(url, 'prod', CONN);
      const a = await openClient(url, 'prod', CLIENT);
      relay.reload(() => baseConfig({ connectors: [CONNECTORS[1]!], clients: [...CLIENTS, { token: CONN, names: ['prod'] }] }));
      await until(() => prod.code() !== undefined && a.code() !== undefined);
      assert.equal(prod.code(), 1008);
      assert.equal(a.code(), 1008, 'its data socket too');
      // Client to connector: the client session closes, the token now registers.
      const edge = await connector(url, 'edge', CONN_EDGE);
      const b = await openClient(url, 'edge', CLIENT);
      await echoes(b.ws, 'x');
      relay.reload(() => baseConfig({ connectors: [...CONNECTORS, { name: 'prod', token: CLIENT, sources: [] }], clients: [] }));
      await until(() => b.code() !== undefined);
      assert.equal(b.code(), 1008);
      assert.equal(edge.code(), undefined);
      assert.equal(await client(url, 'edge', CLIENT), 401);
      (await connector(url, 'prod', CLIENT)).ws.close();
    } finally {
      await relay.close();
    }
  });
});

describe('reload: an emptied file revokes its last token', () => {
  let dir: string;
  let echo: Server;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'relay-empty-'));
    echo = await echoServer();
  });
  after(() => {
    rmSync(dir, { recursive: true, force: true });
    echo.close();
  });
  const file = (name: string, text: string): string => {
    const p = join(dir, name);
    writeFileSync(p, text);
    return p;
  };
  const start = async (env: NodeJS.ProcessEnv, logs: LogEvent[]): Promise<{ relay: Relay; url: string }> =>
    startRelay({ ...loadConfig(env), port: 0, trustProxy: true }, logs);
  const reload = (relay: Relay, env: NodeJS.ProcessEnv): RelayConfig | undefined => relay.reload(() => loadConfig(env, { reload: true }));

  it('the last connector line', async () => {
    const env = { RELAY_CONNECTORS_FILE: file('c1', `prod ${CONN}\n`), RELAY_CLIENTS_FILE: file('k1', `${CLIENT} prod\n`) };
    const logs: LogEvent[] = [];
    const { relay, url } = await start(env, logs);
    try {
      const prod = await connector(url, 'prod', CONN);
      const a = await openClient(url, 'prod', CLIENT);
      file('c1', `# none left\n`);
      // At start this is refused (fails closed); a reload takes it.
      assert.throws(() => loadConfig(env), /names no connector/);
      assert.ok(reload(relay, env));
      await until(() => prod.code() !== undefined && a.code() !== undefined);
      assert.deepEqual([prod.code(), a.code()], [1008, 1008]);
      const r = lastOf(logs, 'reload')!;
      assert.equal(r.closed, 2);
      assert.match(String(r.warning), /no connector tokens left/);
      assert.equal(await dial(url, '/v1/connector?name=prod', [CONNECTOR_SUBPROTOCOL, `token.${CONN}`]), 401);
      assert.equal(await client(url, 'prod', CLIENT), 503, 'still pairing mode: no connector');
    } finally {
      await relay.close();
    }
  });

  it('the last client line', async () => {
    const env = { RELAY_CONNECTORS_FILE: file('c2', `prod ${CONN}\n`), RELAY_CLIENTS_FILE: file('k2', `${CLIENT} prod\n`) };
    const logs: LogEvent[] = [];
    const { relay, url } = await start(env, logs);
    try {
      const prod = await connector(url, 'prod', CONN);
      const a = await openClient(url, 'prod', CLIENT);
      file('k2', '');
      assert.throws(() => loadConfig(env), /never runs without a token|needs a client/);
      assert.ok(reload(relay, env));
      await until(() => a.code() !== undefined);
      assert.equal(a.code(), 1008);
      assert.equal(prod.code(), undefined, 'the connector stays');
      assert.match(String(lastOf(logs, 'reload')!.warning), /no client tokens left/);
      assert.equal(await client(url, 'prod', CLIENT), 401);
    } finally {
      await relay.close();
    }
  });

  it("the last token of RELAY_TOKEN_FILE, without pairing mode", async () => {
    const target = `127.0.0.1:${portOf(echo)}`;
    const env = { RELAY_TOKEN_FILE: file('t3', `${V1}\n`), RELAY_TARGETS: target };
    const logs: LogEvent[] = [];
    const { relay, url } = await start(env, logs);
    try {
      const a = await openClient(url, undefined, V1, '198.51.100.1', target);
      await echoes(a.ws, 'x');
      file('t3', '\n');
      assert.throws(() => loadConfig(env), /never runs without a token/);
      assert.ok(reload(relay, env));
      await until(() => a.code() !== undefined);
      assert.equal(a.code(), 1008);
      const r = lastOf(logs, 'reload')!;
      assert.equal(r.tokens, 0);
      assert.match(String(r.warning), /no client tokens left/);
      assert.doesNotMatch(String(r.warning), /connector/);
      assert.equal(await dial(url, `/v1/ssh?target=${target}`, [SUBPROTOCOL, `token.${V1}`], '198.51.100.2'), 401);
      // A token added back works again.
      file('t3', `${V1_B}\n`);
      assert.ok(reload(relay, env));
      await echoes((await openClient(url, undefined, V1_B, '198.51.100.3', target)).ws, 'back');
      // Deleting the file is not emptying it: refused, the token stays.
      rmSync(env.RELAY_TOKEN_FILE);
      assert.equal(reload(relay, env), undefined);
      await echoes((await openClient(url, undefined, V1_B, '198.51.100.4', target)).ws, 'kept');
    } finally {
      await relay.close();
    }
  });
});

describe('per-token cap', () => {
  let echo: Server;
  let target: string;
  before(async () => {
    echo = await echoServer();
    target = `127.0.0.1:${portOf(echo)}`;
  });
  after(() => echo.close());

  it('caps one token across addresses, waiting clients included, and frees the place', async () => {
    const logs: LogEvent[] = [];
    const { relay, url } = await startRelay(baseConfig({ maxPerToken: 2, targets: [target] }), logs);
    try {
      const prod = await connector(url, 'prod', CONN);
      const a = await openClient(url, undefined, V1, '198.51.100.1', target);
      const b = await openClient(url, 'prod', V1, '198.51.100.2');
      // A third, from a third address, on either endpoint: refused.
      assert.equal(await client(url, 'prod', V1, '198.51.100.3'), 429);
      assert.equal(await dial(url, `/v1/ssh?target=${target}`, [SUBPROTOCOL, `token.${V1}`], '198.51.100.3'), 429);
      const refused = logs.filter((l) => l.why === 'token limit');
      assert.equal(refused.length, 2);
      assert.equal(refused[0]!.token, tokenName(V1));
      // Another token still gets in.
      const other = await openClient(url, 'prod', CLIENT, '198.51.100.3');
      await echoes(other.ws, 'other');
      // Freed: the place is back.
      a.ws.close();
      await until(() => relay.open() === 2);
      const c = await openClient(url, 'prod', V1, '198.51.100.4');
      await echoes(c.ws, 'freed');
      // A held client counts too.
      b.ws.close();
      c.ws.close();
      await until(() => relay.open() === 1);
      prod.ws.close();
      await until(() => relay.connectors() === 0);
      const manual = await connector(url, 'prod', CONN, 'manual');
      const h1 = client(url, 'prod', V1, '198.51.100.5');
      const h2 = client(url, 'prod', V1, '198.51.100.6');
      await until(() => manual.ids.length === 2);
      assert.equal(await client(url, 'prod', V1, '198.51.100.7'), 429);
      // The connector refuses both: their places are free again.
      for (const id of manual.ids) manual.ws.send(JSON.stringify({ t: 'refuse', id, why: 'busy' }));
      assert.deepEqual([await h1, await h2], [503, 503]);
      void client(url, 'prod', V1, '198.51.100.8');
      void client(url, 'prod', V1, '198.51.100.9');
      await until(() => manual.ids.length === 4);
    } finally {
      await relay.close();
    }
  });

  it('a /v1/ssh session whose target fails frees its place', async () => {
    const { relay, url } = await startRelay(baseConfig({ maxPerToken: 1, targets: [target, '127.0.0.1:1'], connectors: [], clients: [], v1Names: [] }));
    try {
      const dead = await openClient(url, undefined, V1, '198.51.100.1', '127.0.0.1:1');
      // Windows retries a refused connection for about 2 s.
      await until(() => dead.code() !== undefined, 10_000);
      await until(() => relay.open() === 0);
      await echoes((await openClient(url, undefined, V1, '198.51.100.2', target)).ws, 'next');
    } finally {
      await relay.close();
    }
  });

  it('a place taken by a held client is freed when it is refused', async () => {
    const { relay, url } = await startRelay(baseConfig({ maxPerToken: 1, acceptTimeoutMs: 200 }));
    try {
      const prod = await connector(url, 'prod', CONN, 'manual');
      assert.equal(await client(url, 'prod', CLIENT), 504);
      assert.equal(prod.ids.length, 1);
      const again = client(url, 'prod', CLIENT);
      await until(() => prod.ids.length === 2);
      const data = await acceptData(url, prod.ids[1]!, CONN);
      assert.ok(data instanceof WebSocket);
      assert.ok((await again) instanceof WebSocket);
    } finally {
      await relay.close();
    }
  });

  it('RELAY_MAX_PER_TOKEN defaults to RELAY_MAX_CONNECTIONS', () => {
    const env = { RELAY_TOKEN: V1, RELAY_TARGETS: 'web1.example.net:22' };
    assert.equal(loadConfig(env).maxPerToken, 50);
    assert.equal(loadConfig({ ...env, RELAY_MAX_CONNECTIONS: '80' }).maxPerToken, 80);
    assert.equal(loadConfig({ ...env, RELAY_MAX_PER_TOKEN: '10' }).maxPerToken, 10);
    for (const v of ['0', '2.5', 'x']) assert.throws(() => loadConfig({ ...env, RELAY_MAX_PER_TOKEN: v }), /RELAY_MAX_PER_TOKEN/);
  });
});

// Windows has no SIGHUP to send (process.kill throws ENOSYS there); the listener itself is
// registered at every start, which the pairing tests' start on Windows covers.
describe('SIGHUP', { skip: process.platform === 'win32' && 'no SIGHUP on Windows' }, () => {
  it('reloads the token files, and keeps them on a broken one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-sighup-'));
    const file = (name: string, text: string): string => {
      const p = join(dir, name);
      writeFileSync(p, text);
      return p;
    };
    // A free port, to reach the relay (its log names the port asked for).
    const probe = await new Promise<Server>((r) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => r(s));
    });
    const port = portOf(probe);
    await new Promise((r) => probe.close(r));
    const env = {
      ...process.env,
      RELAY_PORT: String(port),
      RELAY_CONNECTORS_FILE: file('connectors', `prod ${CONN} 192.0.2.0/24\n`),
      RELAY_CLIENTS_FILE: file('clients', `${CLIENT} prod\n`),
    };
    const child = spawn(process.execPath, [join(__dirname, '..', 'src', 'main.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    const events = (): Msg[] =>
      out
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Msg);
    try {
      await until(() => out.includes('"listening"'), 10_000);
      file('clients', `${CLIENT} prod\n${CLIENT_B} *\n`);
      file('connectors', `prod ${CONN} 192.0.2.0/24\nedge ${CONN_EDGE}\n`);
      child.kill('SIGHUP');
      await until(() => events().some((e) => e.event === 'reload'), 10_000);
      assert.deepEqual(
        events()
          .filter((e) => e.event === 'reload')
          .map(({ t: _t, ...e }) => e),
        [{ event: 'reload', tokens: 4, added: 2, removed: 0, changed: 0, closed: 0 }],
      );
      // The warning about a line without ranges, at reload too.
      assert.ok(events().some((e) => e.event === 'warning' && e.name === 'edge'));
      // The new token works.
      const edge = await connector(`ws://127.0.0.1:${port}`, 'edge', CONN_EDGE);
      file('clients', `${CLIENT}\n`);
      child.kill('SIGHUP');
      await until(() => events().some((e) => e.event === 'reload-failed'), 10_000);
      const failed = events().find((e) => e.event === 'reload-failed')!;
      assert.match(String(failed.why), /RELAY_CLIENTS_FILE line 1/);
      assert.equal(failed.kept, 'the old tokens stay valid');
      assert.equal(child.exitCode, null, 'still running');
      assert.equal(edge.code(), undefined);
      // Its line removed: the connector really closes.
      file('clients', `${CLIENT} prod\n`);
      file('connectors', `prod ${CONN} 192.0.2.0/24\n`);
      child.kill('SIGHUP');
      await until(() => edge.code() !== undefined, 10_000);
      assert.equal(edge.code(), 1008);
      const last = events()
        .filter((e) => e.event === 'reload')
        .at(-1)!;
      assert.deepEqual([last.removed, last.closed], [2, 1]);
    } finally {
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
    for (const s of SECRETS) assert.ok(!out.includes(s), 'a token in the log');
  });
});
