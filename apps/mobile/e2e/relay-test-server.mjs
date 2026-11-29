// The device flow relay.yaml's other end (docs/design/relay-pairing.md, "Phones"), on the CI
// runner next to the relay (apps/relay, pairing mode, e2e/start-relay-test.sh starts both):
//
// - a connector of our own, in Node: control sockets for two names at the relay. Sessions for
//   `ci-phone` are spliced to the runner's sshd (127.0.0.1:2222). Sessions for `ci-probe` speak
//   the probe protocol below, to measure what React Native's WebSocket carries.
// - an HTTP server on 127.0.0.1:8078 for the app's e2e screen (src/app/e2e-relay.tsx):
//     GET  /params            what the screen needs (the relay, its client token, the names)
//     POST /report            the screen's findings (printed, and saved to <out>/relay-probe.json)
//     WS   /headers           sends back the upgrade's headers (the token's value cut out)
//     WS   /close?code=N      sends 3 bytes, then closes with N
//     WS   /text              sends a text frame
//     GET  /refuse?status=N   (an upgrade) refuses it with N and x-md-runbook-reason: busy
//     GET  /v1/server-info    a relay with pairing, so the app's own path (openRelayStream) runs here
//     WS   /v1/connect        a 302 to http://127.0.0.1:8079 (threat model L2; OkHttp follows only
//                             http(s) locations): the app must not follow it
//     GET  /redirect-hits     what reached 8079: the requests, the token's length only (none, to pass)
// - a server on 127.0.0.1:8079, the redirect's target: it logs every request and answers 404.
//
// Probe protocol (ci-probe): the connector sends DOWN_BYTES of xorshift32 bytes (seed 1) in
// 32 KiB frames; the app checks them, then sends UP_BYTES (seed 2); the connector checks them and
// answers one byte, 1 (all equal) or 0, and closes with 1000.
//
//   node e2e/relay-test-server.mjs   (env: RELAY_URL, CONNECTOR_TOKEN_PHONE, CONNECTOR_TOKEN_PROBE,
//                                     CLIENT_TOKEN, SSH_USER, OUT_DIR)
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(join(fileURLToPath(import.meta.url), '../../../relay/package.json'));
const { WebSocket, WebSocketServer } = require('ws');

const env = process.env;
const RELAY = env.RELAY_URL ?? 'ws://127.0.0.1:8022';
const PORT = 8078;
export const DOWN_BYTES = 4 << 20;
export const UP_BYTES = 2 << 20;
const log = (...a) => console.log(new Date().toISOString(), ...a);

/** n bytes of xorshift32 from seed. The app's e2e probe makes the same (src/e2e/relayProbe.ts). */
function pattern(seed, n) {
  const out = Buffer.alloc(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i += 4) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
    if (i + 1 < n) out[i + 1] = (x >>> 8) & 0xff;
    if (i + 2 < n) out[i + 2] = (x >>> 16) & 0xff;
    if (i + 3 < n) out[i + 3] = (x >>> 24) & 0xff;
  }
  return out;
}
const DOWN = pattern(1, DOWN_BYTES);
const UP = pattern(2, UP_BYTES);

// ---- the connector ----
function controlLoop(name, token, onSession) {
  const open = () => {
    const ws = new WebSocket(`${RELAY}/v1/connector?name=${name}`, ['mdrb-connector.v1', `token.${token}`]);
    ws.on('open', () => log(`connector ${name}: control open`));
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let m;
      try {
        m = JSON.parse(String(data));
      } catch {
        return;
      }
      if (m.t === 'hello') log(`connector ${name}: registered at ${m.relay}`);
      if (m.t === 'session' && typeof m.id === 'string') onSession(m.id, token, ws);
    });
    ws.on('unexpected-response', (_req, res) => log(`connector ${name}: control refused ${res.statusCode}`));
    ws.on('error', (e) => log(`connector ${name}: ${e.message}`));
    ws.on('close', () => setTimeout(open, 1000));
  };
  open();
}

const accept = (id, token) =>
  new WebSocket(`${RELAY}/v1/connector/accept?id=${encodeURIComponent(id)}`, ['mdrb-connector.v1', `token.${token}`]);

// ci-phone: splice to sshd (dialled first, as the real connector does).
controlLoop('ci-phone', env.CONNECTOR_TOKEN_PHONE, (id, token, control) => {
  const tcp = connect(2222, '127.0.0.1');
  tcp.once('error', (e) => {
    log(`ci-phone ${id.slice(0, 8)}: sshd ${e.message}`);
    control.send(JSON.stringify({ t: 'refuse', id, why: 'sshd' }));
  });
  tcp.once('connect', () => {
    const ws = accept(id, token);
    tcp.pause();
    ws.on('open', () => {
      log(`ci-phone ${id.slice(0, 8)}: spliced`);
      tcp.resume();
    });
    tcp.on('data', (b) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(b, { binary: true });
      if (ws.bufferedAmount > 1 << 20) {
        tcp.pause();
        const wait = setInterval(() => {
          if (ws.bufferedAmount < 256 << 10 || ws.readyState !== WebSocket.OPEN) {
            clearInterval(wait);
            tcp.resume();
          }
        }, 10);
      }
    });
    ws.on('message', (b, isBinary) => (isBinary ? tcp.write(b) : ws.close(1003)));
    tcp.on('close', () => ws.readyState === WebSocket.OPEN && ws.close(1000));
    tcp.on('error', () => undefined);
    ws.on('close', (code) => {
      log(`ci-phone ${id.slice(0, 8)}: closed ${code}`);
      tcp.end();
    });
    ws.on('error', (e) => log(`ci-phone ${id.slice(0, 8)}: ${e.message}`));
  });
});

// ci-probe: the probe protocol.
controlLoop('ci-probe', env.CONNECTOR_TOKEN_PROBE, (id, token) => {
  const ws = accept(id, token);
  const short = id.slice(0, 8);
  let got = 0;
  let equal = true;
  let started = 0;
  ws.on('open', async () => {
    started = Date.now();
    log(`ci-probe ${short}: sending ${DOWN_BYTES} bytes`);
    for (let at = 0; at < DOWN_BYTES && ws.readyState === WebSocket.OPEN; at += 32 << 10) {
      ws.send(DOWN.subarray(at, Math.min(DOWN_BYTES, at + (32 << 10))), { binary: true });
      while (ws.bufferedAmount > 1 << 20 && ws.readyState === WebSocket.OPEN) await new Promise((r) => setTimeout(r, 5));
    }
    log(`ci-probe ${short}: sent in ${Date.now() - started} ms (queued at the relay or on the way)`);
  });
  ws.on('message', (b, isBinary) => {
    if (!isBinary) return void ws.close(1003);
    if (got + b.length > UP_BYTES || !b.equals(UP.subarray(got, got + b.length))) equal = false;
    got += b.length;
    if (got >= UP_BYTES || !equal) {
      log(`ci-probe ${short}: received ${got} bytes, ${equal ? 'all equal' : 'NOT equal'}, ${Date.now() - started} ms after open`);
      ws.send(Buffer.from([equal ? 1 : 0]), { binary: true }, () => ws.close(1000));
    }
  });
  ws.on('close', (code) => log(`ci-probe ${short}: closed ${code}`));
  ws.on('error', (e) => log(`ci-probe ${short}: ${e.message}`));
});

// ---- the e2e screen's server ----
const seen = [];
/** The headers of an upgrade, the token's value cut out (its length kept). */
function headersOf(req) {
  const h = { ...req.headers };
  if (typeof h['sec-websocket-protocol'] === 'string')
    h['sec-websocket-protocol'] = h['sec-websocket-protocol']
      .split(',')
      .map((p) => p.trim())
      .map((p) => (p.startsWith('token.') ? `token.<${p.length - 6} characters>` : p))
      .join(', ');
  delete h['sec-websocket-key'];
  return h;
}

const wss = new WebSocketServer({ noServer: true, handleProtocols: (set) => (set.has('mdrb-relay.v1') ? 'mdrb-relay.v1' : false) });
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (req.method === 'GET' && url.pathname === '/params') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return void res.end(
      JSON.stringify({
        relay: RELAY,
        token: env.CLIENT_TOKEN,
        name: 'ci-phone',
        probeName: 'ci-probe',
        user: env.SSH_USER,
        probe: `ws://127.0.0.1:${PORT}`,
        downBytes: DOWN_BYTES,
        upBytes: UP_BYTES,
      }),
    );
  }
  if (req.method === 'GET' && url.pathname === '/v1/server-info') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return void res.end(JSON.stringify({ name: 'md-runbook-relay', protocol: 1, version: 'test', capabilities: ['ssh', 'pair.v1'] }));
  }
  if (req.method === 'GET' && url.pathname === '/redirect-hits') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return void res.end(JSON.stringify(redirectHits));
  }
  if (req.method === 'POST' && url.pathname === '/report') {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (body = body.length > 1 << 20 ? body : body + c));
    req.on('end', () => {
      log(`report:\n${body}`);
      const file = join(env.OUT_DIR ?? '.', `relay-probe-${url.searchParams.get('platform') ?? 'app'}.json`);
      try {
        writeFileSync(file, JSON.stringify({ report: JSON.parse(body), upgrades: seen }, null, 2));
      } catch (e) {
        log(`report not saved: ${e.message}`);
      }
      res.writeHead(200).end('ok');
    });
    return;
  }
  res.writeHead(404).end();
});
server.on('upgrade', (req, socket, head) => {
  // A client that goes first (a refusal it read, a probe's close) is no error here.
  socket.on('error', () => undefined);
  const url = new URL(req.url ?? '/', 'http://x');
  const headers = headersOf(req);
  seen.push({ path: url.pathname + url.search, headers });
  log(`upgrade ${url.pathname}${url.search} ${JSON.stringify(headers)}`);
  if (url.pathname === '/v1/connect') {
    socket.end(
      `HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:${REDIRECT_PORT}/v1/connect${url.search}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`,
    );
    return;
  }
  if (url.pathname === '/refuse') {
    const status = Number(url.searchParams.get('status') ?? 401);
    socket.end(
      `HTTP/1.1 ${status} Refused\r\nx-md-runbook-reason: busy\r\ncontent-type: text/plain\r\ncontent-length: 7\r\nconnection: close\r\n\r\nrefused`,
    );
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.on('error', () => undefined);
    if (url.pathname === '/headers') ws.send(Buffer.from(JSON.stringify(headers)), { binary: true });
    else if (url.pathname === '/close') {
      ws.send(Buffer.from([1, 2, 3]), { binary: true });
      ws.close(Number(url.searchParams.get('code') ?? 1000));
    } else if (url.pathname === '/text') {
      ws.send('hello');
      setTimeout(() => ws.close(1000), 2000).unref();
    } else ws.close(1008);
    // /headers: the app closes.
    setTimeout(() => ws.terminate(), 30_000).unref();
  });
});
server.listen(PORT, '127.0.0.1', () => log(`e2e relay test server on 127.0.0.1:${PORT}, relay ${RELAY}`));

// The redirect's target: a client that followed the 302 would come here, with the token.
const REDIRECT_PORT = 8079;
const redirectHits = [];
const target = createServer((req, res) => {
  redirectHits.push({ method: req.method, path: req.url, headers: headersOf(req) });
  log(`REDIRECT TARGET reached: ${req.method} ${req.url} ${JSON.stringify(headersOf(req))}`);
  res.writeHead(404).end();
});
target.on('upgrade', (req, socket) => {
  redirectHits.push({ method: req.method, path: req.url, headers: headersOf(req) });
  log(`REDIRECT TARGET reached (upgrade): ${req.url} ${JSON.stringify(headersOf(req))}`);
  socket.on('error', () => undefined);
  socket.end('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
});
target.listen(REDIRECT_PORT, '127.0.0.1', () => log(`redirect target on 127.0.0.1:${REDIRECT_PORT}`));
