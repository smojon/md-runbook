/**
 * CI only (builds made with MD_RUNBOOK_E2E=1, see app.config.js): what React Native's WebSocket
 * does against the relay, measured on the emulator and the simulator by the device flow
 * e2e/maestro/relay.yaml with e2e/relay-test-server.mjs on the runner (docs/design/relay-pairing.md,
 * "Phones"). It also sets up a host reached through the relay, which the flow then runs a cell on.
 */
import { Buffer } from 'buffer';
import { Platform } from 'react-native';
import { RnWebSocket, RnWebSocketConstructor, RnWebSocketStream, openRelayStream } from '../ssh/wsStream';
import { setRelayList } from '../ssh/relaySettings';
import { setJson } from '../storage/kv';

const BASE = 'http://127.0.0.1:8078';

interface Params {
  relay: string;
  token: string;
  name: string;
  probeName: string;
  user: string;
  probe: string;
  downBytes: number;
  upBytes: number;
}

/** n bytes of xorshift32 from seed, as e2e/relay-test-server.mjs makes them. */
export function pattern(seed: number, n: number): Buffer {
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

const WS = (): RnWebSocketConstructor => globalThis.WebSocket as unknown as RnWebSocketConstructor;
const describe = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What a bare React Native WebSocket reports, event by event, until it closes (or 15 s). */
function rawProbe(url: string, protocols: string[]): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const started = Date.now();
    const events: Record<string, unknown>[] = [];
    let ws: RnWebSocket;
    try {
      ws = new (WS())(url, protocols);
    } catch (e) {
      return resolve({ url, threw: describe(e) });
    }
    ws.binaryType = 'arraybuffer';
    const done = (): void => resolve({ url, ms: Date.now() - started, protocol: ws.protocol ?? null, events });
    const timer = setTimeout(() => {
      events.push({ type: 'timeout' });
      done();
    }, 15_000);
    ws.onopen = () => events.push({ type: 'open', protocol: ws.protocol ?? null, at: Date.now() - started });
    ws.onmessage = (e) => {
      const d = e.data;
      if (typeof d === 'string') events.push({ type: 'message', text: d });
      else if (d instanceof ArrayBuffer) {
        const b = Buffer.from(new Uint8Array(d));
        events.push({
          type: 'message',
          arrayBuffer: b.length,
          text: b.length < 2048 ? b.toString('utf8') : undefined,
          hex: b.length <= 8 ? b.toString('hex') : undefined,
        });
        // /headers: done once read.
        if (url.includes('/headers')) ws.close(1000);
      } else events.push({ type: 'message', other: Object.prototype.toString.call(d) });
    };
    ws.onerror = (e) => events.push({ type: 'error', keys: Object.keys(e ?? {}), message: (e as { message?: unknown }).message ?? null });
    ws.onclose = (e) => {
      clearTimeout(timer);
      const ev = e as { code?: unknown; reason?: unknown; wasClean?: unknown };
      events.push({
        type: 'close',
        code: ev.code ?? null,
        reason: ev.reason ?? null,
        wasClean: 'wasClean' in (e as object) ? ev.wasClean : 'absent',
        at: Date.now() - started,
      });
      done();
    };
  });
}

/** The stream (wsStream.ts) over an open socket: read until it ends or fails. */
function streamProbe(url: string): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const ws = new (WS())(url, ['mdrb-relay.v1']);
    ws.binaryType = 'arraybuffer';
    ws.onerror = () => undefined;
    ws.onclose = (e) => resolve({ url, beforeOpen: true, code: (e as { code?: unknown }).code ?? null });
    ws.onopen = async () => {
      const stream = new RnWebSocketStream(ws);
      let bytes = 0;
      try {
        for (;;) {
          const b = await stream.read(1 << 16);
          if (b === null) return resolve({ url, bytes, result: 'end' });
          bytes += b.length;
        }
      } catch (e) {
        resolve({ url, bytes, result: 'error', message: describe(e) });
      }
    };
  });
}

async function readExactly(
  stream: RnWebSocketStream | Awaited<ReturnType<typeof openRelayStream>>,
  n: number,
  expect: Buffer,
): Promise<{ bytes: number; equal: boolean }> {
  let got = 0;
  let equal = true;
  while (got < n) {
    const b = await stream.read(n - got);
    if (b === null) break;
    if (!Buffer.from(b).equals(expect.slice(got, got + b.length))) equal = false;
    got += b.length;
  }
  return { bytes: got, equal };
}

/** Download, then upload, through the relay to the probe name. */
async function throughput(p: Params): Promise<Record<string, unknown>> {
  const down = pattern(1, p.downBytes);
  const up = pattern(2, p.upBytes);
  const t0 = Date.now();
  // A dead relay first: the next one is tried.
  const stream = await openRelayStream({
    relays: [
      { url: 'ws://127.0.0.1:9', token: p.token },
      { url: p.relay, token: p.token },
    ],
    name: p.probeName,
    timeoutMs: 20_000,
  });
  const opened = Date.now();
  let d: { bytes: number; equal: boolean };
  let ack: Buffer | null;
  let upMs: number;
  let downMs: number;
  let end: Buffer | null | string;
  try {
    d = await readExactly(stream, p.downBytes, down);
    downMs = Date.now() - opened;
    const t1 = Date.now();
    for (let at = 0; at < p.upBytes; at += 32 << 10) await stream.write(up.slice(at, Math.min(p.upBytes, at + (32 << 10))));
    ack = await stream.read(1);
    upMs = Date.now() - t1;
    end = await stream.read(1).catch((e: unknown) => describe(e));
  } finally {
    await stream.close().catch(() => undefined);
  }
  const mbps = (bytes: number, ms: number): number => Math.round((bytes / (1 << 20) / Math.max(ms, 1)) * 1000 * 100) / 100;
  return {
    connectMs: opened - t0,
    down: { ...d, ms: downMs, mibPerS: mbps(d.bytes, downMs) },
    up: { bytes: p.upBytes, ms: upMs, mibPerS: mbps(p.upBytes, upMs), ack: ack ? Buffer.from(ack).toString('hex') : null },
    after: end === null ? 'end' : end,
  };
}

/** A refusal through openRelayStream: its message, and whether a token shows in it. */
async function refusal(relays: { url: string; token: string }[], name: string, tokens: string[]): Promise<Record<string, unknown>> {
  try {
    const s = await openRelayStream({ relays, name, timeoutMs: 20_000 });
    await s.close().catch(() => undefined);
    return { opened: true };
  } catch (e) {
    const message = describe(e);
    return { message, tokenShown: tokens.some((t) => message.includes(t)) };
  }
}

export interface ProbeResult {
  /** The checks the flow asserts: bytes intact both ways, refusals in words, no token shown. */
  ok: boolean;
  summary: string;
  report: Record<string, unknown>;
}

export async function runRelayProbe(): Promise<ProbeResult> {
  const report: Record<string, unknown> = { platform: Platform.OS, version: Platform.Version };
  const failed: string[] = [];
  let p: Params;
  try {
    p = (await (await fetch(`${BASE}/params`, { cache: 'no-store' })).json()) as Params;
  } catch (e) {
    return { ok: false, summary: `params: ${describe(e)}`, report };
  }
  const subprotocols = ['mdrb-relay.v1', `token.${p.token}`];
  const step = async (key: string, f: () => Promise<unknown>): Promise<unknown> => {
    try {
      report[key] = await f();
    } catch (e) {
      report[key] = { threw: describe(e) };
    }
    return report[key];
  };
  await step('serverInfo', async () => {
    const r = await fetch(`${p.relay.replace(/^ws/, 'http')}/v1/server-info`, { cache: 'no-store' });
    return { status: r.status, body: await r.text() };
  });
  // Hermes' URL (relayConnect.ts parses relay addresses with it).
  await step('url', async () =>
    ['wss://relay.example.net', 'wss://Relay.Example.NET:8443/base/', 'https://relay.example.net', 'ws://127.0.0.1:8022'].map((s) => {
      try {
        const u = new URL(s);
        return {
          s,
          protocol: u.protocol,
          hostname: u.hostname,
          host: u.host,
          port: u.port,
          pathname: u.pathname,
          search: u.search,
          username: u.username,
        };
      } catch (e) {
        return { s, threw: describe(e) };
      }
    }),
  );
  await step('headers', () => rawProbe(`${p.probe}/headers`, subprotocols));
  for (const code of [1000, 1001, 1011, 4000])
    await step(`rawClose${code}`, () => rawProbe(`${p.probe}/close?code=${code}`, ['mdrb-relay.v1']));
  await step('rawText', () => rawProbe(`${p.probe}/text`, ['mdrb-relay.v1']));
  for (const status of [401, 503]) await step(`rawRefuse${status}`, () => rawProbe(`${p.probe}/refuse?status=${status}`, subprotocols));
  // Android: cleartext allowed for 127.0.0.1 only in this build (app.config.js), not localhost.
  await step('rawLocalhost', () => rawProbe(`${p.probe.replace('127.0.0.1', 'localhost')}/headers`, ['mdrb-relay.v1']));
  for (const code of [1000, 1001, 4000]) await step(`streamClose${code}`, () => streamProbe(`${p.probe}/close?code=${code}`));
  await step('streamText', () => streamProbe(`${p.probe}/text`));

  const t = (await step('throughput', () => throughput(p))) as
    | { down?: { equal?: boolean; bytes?: number }; up?: { ack?: string } }
    | undefined;
  if (!(t?.down?.equal && t.down.bytes === p.downBytes)) failed.push('download');
  if (t?.up?.ack !== '01') failed.push('upload');
  const wrong = 'w'.repeat(48);
  const r401 = (await step('refuseToken', () => refusal([{ url: p.relay, token: wrong }], p.name, [wrong, p.token]))) as {
    message?: string;
    tokenShown?: boolean;
  };
  if (!/HTTP 401 \(token refused/.test(r401?.message ?? '') || r401.tokenShown) failed.push('401');
  const r503 = (await step('refuseName', () => refusal([{ url: p.relay, token: p.token }], 'ci-none', [p.token]))) as {
    message?: string;
    tokenShown?: boolean;
  };
  if (!/HTTP 503 \(ops host ci-none/.test(r503?.message ?? '') || r503.tokenShown) failed.push('503');

  // Threat model L2: a relay (here the test server on 8078) that answers /v1/connect with a 302 to
  // another port. The app must refuse, and the target must see no request (so no token).
  const redirect = (await step('redirect', async () => {
    const r = await refusal([{ url: p.probe, token: p.token }], 'ci-redirect', [p.token]);
    const hits = (await (await fetch(`${BASE}/redirect-hits`, { cache: 'no-store' })).json()) as unknown[];
    return { ...r, targetRequests: hits.length };
  })) as { opened?: boolean; message?: string; tokenShown?: boolean; targetRequests?: number };
  if (redirect?.opened || redirect?.tokenShown || redirect?.targetRequests !== 0 || !redirect?.message) failed.push('redirect');

  // The host the flow runs a cell on, through the relay (hosts/store.ts reads it at the next start).
  await step('seed', async () => {
    // A dead relay first: the run goes through the second.
    await setRelayList([
      { url: 'ws://127.0.0.1:9', token: p.token },
      { url: p.relay, token: p.token },
    ]);
    await setJson('hosts.v1', [
      {
        id: 'e2e-relay',
        name: 'ci-relay',
        hostname: 'ci-phone.relay.invalid',
        port: 22,
        username: p.user,
        via: 'relay',
        relayName: p.name,
      },
    ]);
    return 'saved';
  });
  if (report.seed !== 'saved') failed.push('seed');

  try {
    await fetch(`${BASE}/report?platform=${Platform.OS}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report),
    });
  } catch (e) {
    report.reportPost = describe(e);
  }
  const ok = failed.length === 0;
  return { ok, summary: ok ? 'relay probe: PASS' : `relay probe: FAIL ${failed.join(', ')}`, report };
}
