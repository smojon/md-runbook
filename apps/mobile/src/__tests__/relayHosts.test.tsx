/**
 * Hosts behind a relay (an ops host that only dials out, the relay's pairing mode, 0.38): the
 * host model, the relays' settings and their migration, sharing and pairing (older apps
 * included), the shared connect logic, the web transport's choice, and the screens.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { hostsJson, hostsLink, importHosts, readHosts, sharedHosts } from '../hosts/share';
import { addHost, getHost, getHosts, loadHosts, pinHostKey, resetHosts, setHostPlatform, updateHost, validateHost } from '../hosts/store';
import { t } from '../i18n';
import { decodePairing, encodePairing } from '../pairing/payload';
import { clearPendingPairing, setPendingPairing } from '../pairing/pending';
import { HostForm } from '../screens/HostForm';
import { HostList } from '../screens/HostList';
import { PairDeviceCard, PairScreen } from '../screens/Pairing';
import {
  RelayConnectError,
  connectThroughRelays,
  connectUrl,
  handshakeStatus,
  refusalMessage,
  relayBases,
  relayHostProblem,
  relayInfoProblem,
} from '../ssh/relayConnect';
import {
  getRelayEndpoints,
  getRelayList,
  getRelaySettings,
  relayTokenProblem,
  resetSameOriginRelay,
  setRelayList,
  setRelaySettings,
  setRelayUrl,
} from '../ssh/relaySettings';
// Two files: the linter resolves ../ssh/transport as the web build does (transport.web.ts), Jest's ios project doesn't.
// eslint-disable-next-line import/no-duplicates
import { transportReady as phoneTransportReady } from '../ssh/transport';
// eslint-disable-next-line import/no-duplicates
import { openTransport as webOpenTransport, transportReady as webTransportReady } from '../ssh/transport.web';

jest.mock('expo-router', () => ({
  Link: ({ children }: { children: unknown }) => children,
  Stack: { Screen: () => null },
  router: { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: jest.fn(() => false) },
  useLocalSearchParams: () => ({}),
}));
jest.mock('../ssh/appKey', () => ({
  appPublicKeyLine: async () => 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAI md-runbook-app',
  appKeyInfo: async () => ({ storage: 'secure-store' }),
  appKey: async () => undefined,
}));

const TOKEN = 'b04d6752122db1e60570b22f6eb68c93f9fb013f4466962cc33ea0c125920c43';
const TOKEN2 = 'c'.repeat(40);
const KEY = 'ecdsa-sha2-nistp256 AAAAkey=';
const ops = { name: 'ops-prod', hostname: 'ops-prod', port: 2222, username: 'ops', via: 'relay' as const, relayName: 'prod-eu' };
const web1 = { name: 'web-1', hostname: 'web1.example.net', port: 22, username: 'deploy' };
const PAIR_INFO = { name: 'md-runbook-relay', protocol: 1, version: '1.1.0', capabilities: ['ssh', 'pair.v1'] };
const V1_INFO = { name: 'md-runbook-relay', protocol: 1, version: '1.0.0', capabilities: ['ssh'] };

/** A fetch that answers server-info per relay (anything else: a network error). */
function infoServer(answers: Record<string, object | number>, seen: string[] = []): typeof fetch {
  return (async (url: string) => {
    seen.push(url);
    const a = answers[url];
    if (a === undefined) throw new TypeError('Failed to fetch');
    if (typeof a === 'number') return { ok: false, status: a, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => a };
  }) as unknown as typeof fetch;
}

beforeEach(async () => {
  await AsyncStorage.clear();
  for (const k of ['relay.token', 'relay.token.2']) await SecureStore.deleteItemAsync(k);
  resetHosts();
  resetSameOriginRelay();
  clearPendingPairing();
});
afterEach(() => {
  jest.restoreAllMocks();
  delete (globalThis as { location?: unknown }).location;
});

describe('a host behind a relay', () => {
  it('needs its name at the relay; hostname and port stay (they name the pin)', () => {
    expect(validateHost(ops, t.hostErrors)).toEqual([]);
    for (const relayName of ['', 'Prod', '-prod', 'prod_eu', 'a'.repeat(64), 'prod eu'])
      expect(validateHost({ ...ops, relayName }, t.hostErrors)).toEqual([t.hostErrors.relayNameInvalid]);
    expect(validateHost({ ...ops, relayName: ' prod-eu ' }, t.hostErrors)).toEqual([]);
    const h = addHost({ ...ops, relayName: ' prod-eu ' });
    expect(h).toMatchObject({ via: 'relay', relayName: 'prod-eu', hostname: 'ops-prod', port: 2222 });
    // A direct host has neither field.
    expect(Object.keys(addHost({ ...web1, relayName: 'ignored' }))).not.toContain('relayName');
  });

  it('switching the route keeps the trusted key and the platform; another hostname or port drops them', () => {
    const h = addHost(web1);
    pinHostKey(h.id, KEY);
    setHostPlatform(h.id, 'posix');
    updateHost(h.id, { ...web1, via: 'relay', relayName: 'web-1' });
    expect(getHost(h.id)).toMatchObject({ via: 'relay', relayName: 'web-1', hostKey: KEY, platform: 'posix' });
    updateHost(h.id, web1);
    expect(getHost(h.id)).toMatchObject({ hostKey: KEY });
    expect(getHost(h.id)?.via).toBeUndefined();
    updateHost(h.id, { ...web1, via: 'relay', relayName: 'web-1', port: 2222 });
    expect(getHost(h.id)?.hostKey).toBeUndefined();
  });

  it('loads saved relay hosts; a saved host with another route, or without its name, is not taken', async () => {
    const saved = [{ id: 'a', ...ops }];
    await AsyncStorage.setItem('hosts.v1', JSON.stringify(saved));
    await loadHosts();
    expect(getHost('a')).toMatchObject({ via: 'relay', relayName: 'prod-eu' });
    for (const bad of [
      { ...saved[0], via: 'tailscale' },
      { ...saved[0], relayName: undefined },
      { ...saved[0], via: undefined },
    ]) {
      resetHosts();
      await AsyncStorage.setItem('hosts.v1', JSON.stringify([bad]));
      await loadHosts();
      expect(getHost('a')).toBeUndefined();
    }
  });
});

describe('the relays’ settings', () => {
  it('migrate the single relay of before 0.38: its address and token become the first relay', async () => {
    await AsyncStorage.setItem('relay.url', JSON.stringify('wss://relay.example.net'));
    await SecureStore.setItemAsync('relay.token', TOKEN);
    expect(await getRelayList()).toEqual([{ url: 'wss://relay.example.net', token: TOKEN }]);
    expect(await getRelaySettings()).toEqual({ url: 'wss://relay.example.net', token: TOKEN });
    // Saved as a list; the address still where an older web app reads it.
    await setRelayList([...(await getRelayList()), { url: 'wss://relay2.example.net', token: TOKEN2 }]);
    expect(JSON.parse((await AsyncStorage.getItem('relays.v1'))!)).toEqual([
      { url: 'wss://relay.example.net' },
      { url: 'wss://relay2.example.net' },
    ]);
    expect(JSON.parse((await AsyncStorage.getItem('relay.url'))!)).toBe('wss://relay.example.net');
  });

  it('keep at most two, tokens in secure storage only (never with the addresses)', async () => {
    await setRelayList([
      { url: 'wss://r1.example.net', token: TOKEN },
      { url: 'wss://r2.example.net', token: TOKEN2 },
      { url: 'wss://r3.example.net', token: TOKEN },
    ]);
    expect(await getRelayEndpoints()).toEqual([
      { url: 'wss://r1.example.net', token: TOKEN },
      { url: 'wss://r2.example.net', token: TOKEN2 },
    ]);
    expect(await SecureStore.getItemAsync('relay.token.2')).toBe(TOKEN2);
    const plain = JSON.stringify(await Promise.all((await AsyncStorage.getAllKeys()).map((k) => AsyncStorage.getItem(k))));
    expect(plain).not.toContain(TOKEN);
    expect(plain).not.toContain(TOKEN2);
    // Removing the first moves the second up, token and all.
    await setRelayList([{ url: 'wss://r2.example.net', token: TOKEN2 }]);
    expect(await getRelayList()).toEqual([{ url: 'wss://r2.example.net', token: TOKEN2 }]);
    expect(await SecureStore.getItemAsync('relay.token.2')).toBeNull();
    await setRelaySettings(undefined);
    expect(await getRelayList()).toEqual([]);
  });

  it('a hosts list’s relay address replaces the first address only: its token stays', async () => {
    await setRelayList([{ url: 'wss://old.example.net', token: TOKEN }]);
    await setRelayUrl('wss://new.example.net');
    expect(await getRelayList()).toEqual([{ url: 'wss://new.example.net', token: TOKEN }]);
  });

  it('tokens as the CLI and VS Code check them: no connector token, 24 characters at least', () => {
    expect(relayTokenProblem(TOKEN)).toBeUndefined();
    expect(relayTokenProblem('mdrbc-' + 'a'.repeat(40))).toBe('connector');
    expect(relayTokenProblem('a'.repeat(23))).toBe('short');
    expect(relayTokenProblem('')).toBe('empty');
    expect(relayTokenProblem('a'.repeat(30) + '/=')).toBe('punctuation');
    expect(relayTokenProblem('a'.repeat(30) + ' b')).toBe('space');
    // The words never show the token, nor its character.
    for (const words of Object.values(t.relayTokenIssue)) expect(words).not.toMatch(/“.”/);
  });
});

describe('sharing and pairing carry the route', () => {
  it('a hosts list carries via and relayName and reads them back', () => {
    const h = addHost(ops);
    pinHostKey(h.id, KEY);
    const read = readHosts(hostsLink(getHosts(), true));
    expect(read).toEqual({ hosts: [{ ...ops, hostKey: KEY }] });
    resetHosts();
    importHosts((read as { hosts: never[] }).hosts, true);
    expect(getHosts()[0]).toMatchObject({ via: 'relay', relayName: 'prod-eu', hostKey: KEY });
  });

  it('older apps: the same format, every field they need still there; a newer route is refused, not taken as an address', () => {
    const file = JSON.parse(
      hostsJson(
        [
          { id: 'x', ...ops },
          { id: 'y', ...web1 },
        ],
        false,
      ),
    ) as { format: string; hosts: object[] };
    expect(file.format).toBe('md-runbook hosts v1');
    for (const e of file.hosts)
      expect(e).toEqual(
        expect.objectContaining({
          name: expect.any(String),
          hostname: expect.any(String),
          port: expect.any(Number),
          username: expect.any(String),
        }),
      );
    // A direct host is shared as before: no new fields.
    expect(file.hosts[1]).toEqual(web1);
    const newer = JSON.stringify({ format: 'md-runbook hosts v1', hosts: [{ ...ops, via: 'tailscale' }] });
    expect(readHosts(newer)).toEqual({ error: expect.stringMatching(/ops-prod in this list/) });
    const noName = JSON.stringify({ format: 'md-runbook hosts v1', hosts: [{ ...ops, relayName: 'Bad Name' }] });
    expect(readHosts(noName)).toEqual({ error: expect.stringMatching(/ops-prod in this list/) });
  });

  it('a pairing keeps relay and token for older apps and adds every relay', () => {
    const relays = [
      { url: 'wss://r1.example.net', token: TOKEN },
      { url: 'wss://r2.example.net', token: TOKEN2 },
    ];
    const hosts = sharedHosts([{ id: 'x', ...ops, hostKey: KEY }], true);
    const payload = encodePairing({ relay: relays[0]!.url, token: TOKEN, relays, hosts });
    expect(decodePairing(payload)).toEqual({
      pairing: { relay: 'wss://r1.example.net', token: TOKEN, relays, hosts: [{ ...ops, hostKey: KEY }] },
    });
    // A single relay goes as before (no list).
    expect(decodePairing(encodePairing({ relay: relays[0]!.url, token: TOKEN, relays: [relays[0]!] }))).toEqual({
      pairing: { relay: 'wss://r1.example.net', token: TOKEN },
    });
    for (const bad of [
      [relays[1], relays[0]],
      [...relays, relays[0]],
      [relays[0], { url: 'ws://r2.example.net', token: TOKEN2 }],
      [relays[0], { url: 'wss://r2.example.net', token: 'mdrbc-' + 'a'.repeat(40) }],
      [],
    ])
      expect(decodePairing(encodePairing({ relay: relays[0]!.url, token: TOKEN, relays: bad as never }))).toMatchObject(
        bad.length < 2 ? expect.anything() : { problem: 'damaged' },
      );
    expect(decodePairing(encodePairing({ relay: relays[0]!.url, token: 'mdrbc-' + 'a'.repeat(40) }))).toEqual({ problem: 'damaged' });
    expect(decodePairing(encodePairing({ relay: relays[0]!.url, token: 'short-token' }))).toEqual({ problem: 'damaged' });
  });

  it('Pair a device: every relay, and the hosts with their keys by default when one goes through a relay', async () => {
    await setRelayList([
      { url: 'wss://r1.example.net', token: TOKEN },
      { url: 'wss://r2.example.net', token: TOKEN2 },
    ]);
    const h = addHost(ops);
    pinHostKey(h.id, KEY);
    jest.replaceProperty(Platform, 'OS', 'web');
    (globalThis as { location?: unknown }).location = { origin: 'https://app.example.net' };
    const Clipboard = jest.requireMock<{ setStringAsync: jest.Mock }>('expo-clipboard');
    await render(<PairDeviceCard onClose={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId('pair-code')).toBeTruthy());
    expect(screen.getByTestId('pair-with-hosts').props.accessibilityState).toMatchObject({ checked: true });
    await act(async () => {
      await fireEvent.press(screen.getByTestId('pair-copy-link'));
    });
    const read = decodePairing(Clipboard.setStringAsync.mock.calls.at(-1)![0] as string);
    expect(read).toMatchObject({
      pairing: {
        relay: 'wss://r1.example.net',
        relays: [{ url: 'wss://r1.example.net' }, { url: 'wss://r2.example.net' }],
        hosts: [{ name: 'ops-prod', via: 'relay', relayName: 'prod-eu', hostKey: KEY }],
      },
    });
  });

  it('the receiving device: both relays saved; a relay host’s key trusted by default', async () => {
    const relays = [
      { url: 'wss://r1.example.net', token: TOKEN },
      { url: 'wss://r2.example.net', token: TOKEN2 },
    ];
    setPendingPairing(encodePairing({ relay: relays[0]!.url, token: TOKEN, relays, hosts: [{ ...ops, hostKey: KEY }] }), 'code');
    await render(<PairScreen />);
    expect(screen.getByText(/r1\.example\.net and wss:\/\/r2\.example\.net/)).toBeTruthy();
    expect(screen.getByTestId('pair-trust-keys').props.accessibilityState).toMatchObject({ checked: true });
    await act(async () => {
      await fireEvent.press(screen.getByTestId('pair-go'));
    });
    await waitFor(() => expect(screen.getByTestId('pair-done')).toBeTruthy());
    expect(await getRelayEndpoints()).toEqual(relays);
    expect(getHosts()[0]).toMatchObject({ via: 'relay', relayName: 'prod-eu', hostKey: KEY });
  });

  it('the receiving device: direct hosts’ keys still wait to be ticked', async () => {
    setPendingPairing(encodePairing({ relay: 'wss://r1.example.net', token: TOKEN, hosts: [{ ...web1, hostKey: KEY }] }), 'code');
    await render(<PairScreen />);
    expect(screen.getByTestId('pair-trust-keys').props.accessibilityState).toMatchObject({ checked: false });
  });
});

describe('connecting through the relays', () => {
  it('addresses: parsed as the CLI parses them; the name in the query, never the token', () => {
    expect(relayBases('WSS://Relay.example.net/base/')).toEqual({
      ws: 'wss://relay.example.net/base',
      http: 'https://relay.example.net/base',
    });
    expect(relayBases('http://localhost:8080')).toEqual({ ws: 'ws://localhost:8080', http: 'http://localhost:8080' });
    expect(connectUrl('https://relay.example.net/', 'prod-eu')).toBe('wss://relay.example.net/v1/connect?name=prod-eu');
  });

  it('server-info: protocol 1 and pair.v1, else why not', async () => {
    const at = (a: object | number) => infoServer({ 'https://r.example/v1/server-info': a });
    expect(await relayInfoProblem('wss://r.example', { pair: true, fetchFn: at(PAIR_INFO) })).toBeUndefined();
    expect(await relayInfoProblem('wss://r.example', { pair: true, fetchFn: at(V1_INFO) })).toBe('no-pairing');
    expect(await relayInfoProblem('wss://r.example', { fetchFn: at(V1_INFO) })).toBeUndefined();
    expect(await relayInfoProblem('wss://r.example', { pair: true, fetchFn: at({ ...PAIR_INFO, protocol: 2 }) })).toBe('new');
    expect(await relayInfoProblem('wss://r.example', { pair: true, fetchFn: at({ ...PAIR_INFO, name: 'x' }) })).toBe('not-relay');
    expect(await relayInfoProblem('wss://r.example', { pair: true, fetchFn: at(404) })).toBe('old');
    expect(await relayInfoProblem('wss://r.example', { pair: true, fetchFn: infoServer({}) })).toBe('unreachable');
  });

  it('refusals in plain words, from the status and the reason word only', () => {
    expect(refusalMessage(401, 'prod-eu')).toBe('HTTP 401 (token refused: set it again)');
    expect(refusalMessage(403, 'prod-eu')).toMatch(/^HTTP 403 \(token not allowed for prod-eu/);
    expect(refusalMessage(503, 'prod-eu')).toBe('HTTP 503 (ops host prod-eu not connected to this relay)');
    expect(refusalMessage(503, 'prod-eu', { reason: 'busy' })).toMatch(/prod-eu is busy/);
    expect(refusalMessage(503, 'prod-eu', { reason: 'stopping' })).toMatch(/relay is stopping/);
    // Anything else a relay sends is not shown.
    expect(refusalMessage(503, 'prod-eu', { reason: '<script>' })).toBe('HTTP 503 (ops host prod-eu not connected to this relay)');
    expect(refusalMessage(429, 'prod-eu', { retryAfter: '30' })).toMatch(/retry after 30 s/);
    expect(refusalMessage(429, 'prod-eu', { retryAfter: 'soon<b>' })).not.toMatch(/soon/);
    expect(refusalMessage(504, 'prod-eu')).toBe('HTTP 504 (ops host prod-eu didn’t answer)');
    expect(refusalMessage(418, 'prod-eu')).toBe('HTTP 418');
    expect(handshakeStatus("Expected HTTP 101 response but was '503 Service Unavailable'")).toBe(503);
    expect(handshakeStatus('Received bad response code from server: 401.')).toBe(401);
    expect(handshakeStatus('The operation couldn’t be completed. Connection refused')).toBeUndefined();
  });

  it('tries the relays in order, the next on any failure before SSH; once one is open, nothing more', async () => {
    const seen: string[] = [];
    const fetchFn = infoServer(
      {
        'https://r1.example/v1/server-info': V1_INFO,
        'https://r2.example/v1/server-info': PAIR_INFO,
        'https://r3.example/v1/server-info': PAIR_INFO,
      },
      seen,
    );
    const open = jest.fn(async (url: string, protocols: string[]) => ({ url, protocols }));
    const r = await connectThroughRelays(
      {
        relays: [
          { url: 'wss://r1.example', token: TOKEN },
          { url: 'wss://r2.example', token: TOKEN2 },
          { url: 'wss://r3.example', token: TOKEN },
        ],
        name: 'prod-eu',
        fetchFn,
      },
      open,
    );
    expect(r).toEqual({
      url: 'wss://r2.example',
      socket: { url: 'wss://r2.example/v1/connect?name=prod-eu', protocols: ['mdrb-relay.v1', `token.${TOKEN2}`] },
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['https://r1.example/v1/server-info', 'https://r2.example/v1/server-info']);
  });

  it('when all fail, each relay’s reason; a bad address by its place, never a token', async () => {
    const fetchFn = infoServer({ 'https://r2.example/v1/server-info': PAIR_INFO });
    const failed = connectThroughRelays(
      {
        relays: [
          { url: `ws://evil.example/${TOKEN}`, token: TOKEN },
          { url: 'wss://r2.example', token: TOKEN2 },
        ],
        name: 'prod-eu',
        fetchFn,
      },
      async () => {
        throw new Error(refusalMessage(503, 'prod-eu', { reason: 'no-connector' }));
      },
    );
    await expect(failed).rejects.toBeInstanceOf(RelayConnectError);
    const message = await failed.catch((e: Error) => e.message);
    expect(message).toBe(
      'No relay could connect. Relay 1: The relay’s address must be wss:// (ws:// only on this machine). · Relay wss://r2.example: HTTP 503 (ops host prod-eu not connected to this relay)',
    );
    expect(message).not.toContain(TOKEN);
    expect(message).not.toContain(TOKEN2);
    await expect(
      connectThroughRelays(
        { relays: [{ url: 'wss://r2.example', token: 'mdrbc-' + 'x'.repeat(40) }], name: 'prod-eu', fetchFn },
        jest.fn(),
      ),
    ).rejects.toThrow(/connector’s token/);
    await expect(
      connectThroughRelays({ relays: [{ url: 'wss://r2.example', token: TOKEN }], name: 'Prod EU', fetchFn }, jest.fn()),
    ).rejects.toThrow(/name at the relay/);
  });
});

/** A browser WebSocket: opens with the relay's subprotocol, or is refused (error, then close 1006). */
class FakeSocket {
  static made: FakeSocket[] = [];
  static refuse = false;
  binaryType = 'blob';
  protocol = '';
  readyState = 0;
  onopen: ((e?: unknown) => void) | null = null;
  onerror: ((e?: unknown) => void) | null = null;
  onclose: ((e?: unknown) => void) | null = null;
  onmessage: ((e?: unknown) => void) | null = null;
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeSocket.made.push(this);
    setTimeout(() => {
      if (FakeSocket.refuse) {
        this.readyState = 3;
        this.onerror?.({});
        this.onclose?.({ code: 1006 });
      } else {
        this.protocol = protocols[0]!;
        this.readyState = 1;
        this.onopen?.({});
      }
    }, 1);
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

describe('the web transport', () => {
  const g = globalThis as { WebSocket?: unknown; fetch?: unknown };
  let saved: { WebSocket?: unknown; fetch?: unknown };
  beforeEach(() => {
    saved = { WebSocket: g.WebSocket, fetch: g.fetch };
    FakeSocket.made = [];
    FakeSocket.refuse = false;
    g.WebSocket = FakeSocket;
    g.fetch = infoServer({ 'https://r1.example/v1/server-info': PAIR_INFO, 'https://r2.example/v1/server-info': PAIR_INFO });
  });
  afterEach(() => {
    g.WebSocket = saved.WebSocket;
    g.fetch = saved.fetch;
  });

  it('a host behind a relay: /v1/connect by its name; any other: /v1/ssh to its address', async () => {
    await setRelayList([{ url: 'wss://r1.example', token: TOKEN }]);
    await webOpenTransport({ id: 'a', ...ops });
    expect(FakeSocket.made.map((s) => [s.url, s.protocols])).toEqual([
      ['wss://r1.example/v1/connect?name=prod-eu', ['mdrb-relay.v1', `token.${TOKEN}`]],
    ]);
    await webOpenTransport({ id: 'b', ...web1 });
    expect(FakeSocket.made[1]!.url).toBe('wss://r1.example/v1/ssh?target=web1.example.net%3A22');
  });

  it('a refused WebSocket says what it may be, then the next relay is tried', async () => {
    await setRelayList([
      { url: 'wss://r1.example', token: TOKEN },
      { url: 'wss://r2.example', token: TOKEN2 },
    ]);
    FakeSocket.refuse = true;
    const failed = await webOpenTransport({ id: 'a', ...ops }).catch((e: Error) => e.message);
    expect(FakeSocket.made.map((s) => s.url)).toEqual([
      'wss://r1.example/v1/connect?name=prod-eu',
      'wss://r2.example/v1/connect?name=prod-eu',
    ]);
    expect(failed).toMatch(/Relay wss:\/\/r1\.example: refused prod-eu .*token refused.* · Relay wss:\/\/r2\.example/);
  });

  it('transportReady names what a relay host lacks, on the web and the phones', async () => {
    const host = { id: 'a', ...ops };
    expect(await webTransportReady(host)).toBe(t.relayHostNoRelay);
    expect(await phoneTransportReady(host)).toBe(t.relayHostNoRelay);
    expect(await phoneTransportReady({ id: 'b', ...web1 })).toBeUndefined();
    await setRelayUrl('wss://r1.example');
    expect(await relayHostProblem()).toBe(t.relayHostNoToken);
    await setRelayList([{ url: 'wss://r1.example', token: TOKEN }]);
    expect(await phoneTransportReady(host)).toBeUndefined();
    expect(await webTransportReady(host)).toBeUndefined();
  });
});

describe('the screens', () => {
  it('the host editor: Through a relay asks for the name there, and says when no relay is set up', async () => {
    await render(<HostForm id={undefined} />);
    for (const [id, v] of [
      ['host-name', 'ops-prod'],
      ['host-hostname', 'ops-prod'],
      ['host-port', '2222'],
      ['host-username', 'ops'],
    ] as const)
      await fireEvent.changeText(screen.getByTestId(id), v);
    expect(screen.queryByTestId('host-relay-name')).toBeNull();
    await act(async () => {
      await fireEvent(screen.getByTestId('host-via-relay'), 'valueChange', true);
    });
    await waitFor(() => expect(screen.getByTestId('host-relay-none')).toBeTruthy());
    await act(async () => {
      await fireEvent.press(screen.getByTestId('host-save'));
    });
    expect(screen.getByTestId('host-errors')).toHaveTextContent(t.hostErrors.relayNameInvalid);
    await fireEvent.changeText(screen.getByTestId('host-relay-name'), 'prod-eu');
    await act(async () => {
      await fireEvent.press(screen.getByTestId('host-save'));
    });
    expect(getHosts()).toEqual([expect.objectContaining(ops)]);
  });

  it('Relays on a phone: two relays, a connector token refused without showing it', async () => {
    jest.replaceProperty(Platform, 'OS', 'ios');
    await render(<HostList />);
    await waitFor(() => expect(screen.getByTestId('relay-settings')).toBeTruthy());
    await fireEvent.changeText(screen.getByTestId('relay-url'), 'wss://r1.example.net');
    await fireEvent.changeText(screen.getByTestId('relay-token'), TOKEN);
    await act(async () => {
      await fireEvent.press(screen.getByTestId('relay-add-second'));
    });
    await fireEvent.changeText(screen.getByTestId('relay-url-2'), 'wss://r2.example.net');
    const connector = 'mdrbc-' + 'z'.repeat(40);
    await fireEvent.changeText(screen.getByTestId('relay-token-2'), connector);
    await act(async () => {
      await fireEvent.press(screen.getByTestId('relay-save'));
    });
    expect(screen.getByTestId('relay-token-problem-2')).toHaveTextContent(t.relayTokenIssue.connector);
    expect(screen.queryByText(new RegExp(connector))).toBeNull();
    expect(await getRelayList()).toEqual([]);
    await fireEvent.changeText(screen.getByTestId('relay-token-2'), TOKEN2);
    await act(async () => {
      await fireEvent.press(screen.getByTestId('relay-save'));
    });
    await waitFor(() => expect(screen.getByText(t.relaySaved)).toBeTruthy());
    expect(await getRelayList()).toEqual([
      { url: 'wss://r1.example.net', token: TOKEN },
      { url: 'wss://r2.example.net', token: TOKEN2 },
    ]);
    // A bad address: what is wrong, never what was typed.
    await fireEvent.changeText(screen.getByTestId('relay-url-2'), 'ws://secret-host.example.net');
    expect(screen.getByTestId('relay-url-problem-2')).toHaveTextContent(t.relayUrlProblem.insecure);
    expect(screen.queryAllByText(/secret-host/)).toEqual([]);
  });
});
