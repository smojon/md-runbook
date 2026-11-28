/** Remote hosts in VS Code, the parts without vscode (src/hostList.ts). */
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { RELAY_NAME, relayBases, relayTokenProblem, relayUrlProblem } from '@md-runbook/ssh/relay';
import {
  HostEntry,
  MAX_RELAYS,
  RELAY_HOST_NAME,
  cellTarget,
  dialerOf,
  findHost,
  groupFooter,
  groupHeader,
  groupMembers,
  groupResult,
  hostDescription,
  hostGroups,
  hostLabel,
  hostProblems,
  hostRoute,
  hostSetting,
  osAllows,
  parseSshConfig,
  pinKeyOf,
  practiceChoice,
  readHosts,
  readRelays,
  relayKey,
  relayTokenInputProblem,
  remoteEnv,
  remoteLabel,
} from '../src/hostList';

const web1: HostEntry = { name: 'web-1', hostname: 'web1.example.net', port: 22, user: 'ops', group: 'eu' };
const web2: HostEntry = { name: 'Web-2', hostname: '10.0.0.2', port: 2222, user: 'ops', group: 'eu' };
const lab: HostEntry = { name: 'lab', hostname: 'lab.local', port: 22, user: 'me' };
const hosts = [web1, web2, lab];

describe('hosts: the list', () => {
  it('reads the setting, leaving out hosts that cannot be used and saying why', () => {
    const { hosts: got, problems } = readHosts([
      { name: ' web-1 ', hostname: 'web1.example.net', user: 'ops', group: 'eu' },
      { name: 'b', hostname: '-oProxyCommand=evil', user: 'ops' },
      { name: 'c', hostname: 'two words', user: 'ops' },
      { name: 'd', hostname: 'h', user: '-l root' },
      { name: 'e', hostname: 'h', user: 'ops', port: 70000 },
      { name: 'WEB-1', hostname: 'h', user: 'ops' },
      'not a host',
      { name: 'f', hostname: 'h', port: 2200, user: 'u', group: '' },
    ]);
    assert.deepEqual(got, [
      { name: 'web-1', hostname: 'web1.example.net', port: 22, user: 'ops', group: 'eu' },
      { name: 'f', hostname: 'h', port: 2200, user: 'u' },
    ]);
    assert.equal(problems.length, 6);
    assert.match(problems[0]!, /host 2 \(b\): hostname: one word, not starting with -/);
    assert.match(problems[1]!, /hostname: one word/);
    assert.match(problems[2]!, /user: one word, not starting with -/);
    assert.match(problems[3]!, /port: 1 to 65535/);
    assert.match(problems[4]!, /name: WEB-1 is taken/);
    assert.match(problems[5]!, /host 7: expected/);
    assert.deepEqual(readHosts(undefined), { hosts: [], problems: [] });
    assert.deepEqual(readHosts('x').problems, ['mdRunbook.hosts: expected a list']);
  });

  it('checks one host as typed', () => {
    assert.deepEqual(hostProblems({ name: 'a', hostname: 'h', user: 'u' }), []);
    assert.deepEqual(hostProblems({ name: '', hostname: '', user: '' }), ['name: missing', 'hostname: missing', 'user: missing']);
    assert.deepEqual(hostProblems({ name: 'a', hostname: 'h', user: 'u', port: 1.5 }), ['port: 1 to 65535']);
    assert.deepEqual(hostProblems({ name: 'a\nb', hostname: 'h t', user: 'u' }), ['name: at most 64 characters, on one line', 'hostname: one word, not starting with -']);
  });

  it('stores hosts without the defaults; labels and pins by address', () => {
    assert.deepEqual(hostSetting(web1), { name: 'web-1', hostname: 'web1.example.net', user: 'ops', group: 'eu' });
    assert.deepEqual(hostSetting(web2), { name: 'Web-2', hostname: '10.0.0.2', port: 2222, user: 'ops', group: 'eu' });
    assert.equal(hostLabel(web1), 'ops@web1.example.net');
    assert.equal(hostLabel(web2), 'ops@10.0.0.2:2222');
    assert.equal(pinKeyOf({ hostname: 'Web1.Example.NET', port: 22 }), 'web1.example.net:22');
  });

  it('finds hosts by name whatever the case; groups in order', () => {
    assert.equal(findHost(hosts, 'WEB-2'), web2);
    assert.equal(findHost(hosts, ' lab '), lab);
    assert.equal(findHost(hosts, 'nope'), undefined);
    assert.equal(findHost(hosts, undefined), undefined);
    assert.deepEqual(hostGroups([...hosts, { ...lab, name: 'x', group: 'apac' }]), ['apac', 'eu']);
    assert.deepEqual(groupMembers(hosts, 'eu'), [web1, web2]);
    assert.deepEqual(groupMembers(hosts, 'EU'), []);
  });
});

describe('hosts: ~/.ssh/config', () => {
  it('offers literal Host entries with their address, port and user', () => {
    const got = parseSshConfig(
      [
        '# mine',
        'User fallback',
        'Host bastion jump',
        '  HostName bastion.example.net',
        '  Port 2200',
        '  User ops',
        'Host *.internal !secret',
        '  User nobody',
        'Host web-?',
        'Host db',
        '  HostName=10.1.2.3',
        '  IdentityFile ~/.ssh/db_key',
        'Match host x',
        '  HostName elsewhere',
        'Host alias-only',
        'Host weird',
        '  HostName %h.example.net',
        'Host bad',
        '  HostName -oProxyCommand=x',
        'Host "quoted"',
        '  HostName q.example.net # note',
      ].join('\n'),
    );
    assert.deepEqual(got, [
      { alias: 'bastion', hostname: 'bastion.example.net', port: 2200, user: 'ops' },
      { alias: 'jump', hostname: 'bastion.example.net', port: 2200, user: 'ops' },
      { alias: 'db', hostname: '10.1.2.3', port: 22, user: 'fallback' },
      { alias: 'alias-only', hostname: 'alias-only', port: 22, user: 'fallback' },
      { alias: 'weird', hostname: 'weird.example.net', port: 22, user: 'fallback' },
      { alias: 'quoted', hostname: 'q.example.net', port: 22, user: 'fallback' },
    ]);
    assert.deepEqual(parseSshConfig(''), []);
  });
});

describe('hosts: where a cell runs', () => {
  it('host= picks a listed host; practice wins over host=', () => {
    assert.deepEqual(cellTarget(hosts, undefined, undefined), { kind: 'local' });
    assert.deepEqual(cellTarget(hosts, 'web-1', undefined), { kind: 'host', host: web1, by: 'host=' });
    assert.deepEqual(cellTarget(hosts, 'prod', undefined), { kind: 'missing', name: 'prod', by: 'host=' });
    assert.deepEqual(cellTarget(hosts, 'web-1', 'LAB'), { kind: 'host', host: lab, by: 'practice' });
    assert.deepEqual(cellTarget(hosts, undefined, 'lab'), { kind: 'host', host: lab, by: 'practice' });
    assert.deepEqual(cellTarget(hosts, 'web-1', 'gone'), { kind: 'missing', name: 'gone', by: 'practice' });
  });

  it("practice: the front matter's host asks first unless the runbook is signed by someone you trust", () => {
    assert.deepEqual(practiceChoice(hosts, undefined, undefined, false, false), { kind: 'none' });
    assert.deepEqual(practiceChoice(hosts, 'lab', undefined, false, false), { kind: 'host', host: lab, from: 'picked', ask: false });
    assert.deepEqual(practiceChoice(hosts, undefined, 'lab', false, false), { kind: 'host', host: lab, from: 'front matter', ask: true });
    assert.deepEqual(practiceChoice(hosts, undefined, 'lab', true, false), { kind: 'host', host: lab, from: 'front matter', ask: false });
    assert.deepEqual(practiceChoice(hosts, undefined, 'lab', false, true), { kind: 'host', host: lab, from: 'front matter', ask: false });
    // Picked wins over the front matter; a name not in the list stops the run.
    assert.deepEqual(practiceChoice(hosts, 'web-1', 'lab', false, false), { kind: 'host', host: web1, from: 'picked', ask: false });
    assert.deepEqual(practiceChoice(hosts, undefined, 'training-1', true, true), { kind: 'missing', name: 'training-1' });
  });

  it("os= is judged against the host's platform", () => {
    assert.equal(osAllows(undefined, 'posix'), true);
    assert.equal(osAllows(['linux'], 'posix'), true);
    assert.equal(osAllows(['macos'], 'posix'), true);
    assert.equal(osAllows(['windows'], 'posix'), false);
    assert.equal(osAllows(['windows'], 'windows'), true);
    assert.equal(osAllows(['linux', 'macos'], 'windows'), false);
  });

  it("a remote cell gets its own env= and its placeholders' values, nothing else", () => {
    assert.deepEqual(remoteEnv({ A: '1' }, { TOKEN: 's' }, ['A', 'TOKEN', 'MISSING']), { A: '1', TOKEN: 's' });
    // A placeholder's value wins over env= of the same name, as on this machine.
    assert.deepEqual(remoteEnv({ TOKEN: 'cell' }, { TOKEN: 'asked' }, ['TOKEN']), { TOKEN: 'asked' });
  });

  it('an injected secret or a .env value under an env= name never reaches the host', () => {
    // plan.env after secrets.inject / .env: API_TOKEN overwritten with the stored secret. Only the
    // cell's env= as written goes, whatever the plan's env holds.
    const cellEnv = { API_TOKEN: 'placeholder', REGION: 'eu' };
    assert.deepEqual(remoteEnv(cellEnv, {}, ['API_TOKEN', 'REGION']), { API_TOKEN: 'placeholder', REGION: 'eu' });
    // Cell options off: the names are still read, but no env= value is sent.
    assert.deepEqual(remoteEnv({}, {}, ['API_TOKEN', 'REGION']), {});
    // Names such as __proto__ or toString are not looked up through the prototype.
    assert.deepEqual(remoteEnv({}, {}, ['toString', '__proto__']), {});
  });
});

describe('hosts: a group run', () => {
  it('a section per host; exit and attributes as in the app', () => {
    assert.equal(groupHeader(web2), '── Web-2 (ops@10.0.0.2:2222) ──\n');
    assert.equal(groupFooter({ host: web1, exit: '0', text: '' }), '── web-1: exit 0 ──\n');
    assert.equal(groupFooter({ host: web1, exit: '3', text: '' }), '── web-1: exit 3 ──\n');
    assert.equal(groupFooter({ host: web1, exit: '0', check: 'failed', text: '' }), '── web-1: check failed ──\n');
    assert.equal(groupFooter({ host: web1, exit: 'skipped', text: '' }), '── web-1: skipped ──\n');
    assert.equal(groupFooter({ host: web1, exit: 'timeout', text: '' }), '── web-1: timeout ──\n');

    assert.deepEqual(groupResult('eu', [{ host: web1, exit: '0', text: '' }, { host: web2, exit: '0', check: 'ok', text: '' }]), {
      exitCode: 0,
      attrs: { group: 'eu', hosts: 'web-1,Web-2' },
    });
    assert.deepEqual(groupResult('eu', [{ host: web1, exit: '0', check: 'failed', text: '' }, { host: web2, exit: '4', text: '' }]), {
      exitCode: 1,
      attrs: { group: 'eu', hosts: 'web-1,Web-2', failed: 'web-1,Web-2' },
    });
    assert.equal(groupResult('eu', [{ host: web1, exit: '0', text: '' }, { host: web2, exit: '4', text: '' }]).exitCode, 4);
    assert.equal(groupResult('eu', [{ host: web1, exit: 'skipped', text: '' }]).exitCode, 1);
    assert.equal(remoteLabel({ hosts: [web1, web2], group: 'eu' }), 'group eu');
    assert.equal(remoteLabel({ hosts: [lab] }), 'lab');
  });
});

describe('hosts: through a relay', () => {
  const ops: HostEntry = { name: 'ops-prod', hostname: 'ops-prod.internal', port: 2222, user: 'ops', relay: 'prod-eu' };
  const r1 = { url: 'wss://relay1.example.net' };
  const r2 = { url: 'wss://relay2.example.net/' };
  const TOKEN = 'mdrb-client-token-0123456789abcdef';

  it("a host's relay name: as the relay's, kept and stored; a bad one says why", () => {
    assert.equal(RELAY_HOST_NAME.source, RELAY_NAME.source);
    const { hosts: got, problems } = readHosts([
      { name: 'ops-prod', hostname: 'ops-prod.internal', port: 2222, user: 'ops', relay: ' prod-eu ' },
      { name: 'b', hostname: 'h', user: 'u', relay: 'Prod' },
      { name: 'c', hostname: 'h', user: 'u', relay: '-x' },
      { name: 'd', hostname: 'h', user: 'u', relay: 'a'.repeat(64) },
      { name: 'e', hostname: 'h', user: 'u', relay: 7 },
      // Empty is refused, never read as "TCP to hostname:port".
      { name: 'f', hostname: 'h', user: 'u', relay: '' },
      { name: 'g', hostname: 'h', user: 'u', relay: '  ' },
      { name: 'h', hostname: 'h', user: 'u' },
    ]);
    assert.deepEqual(got, [ops, { name: 'h', hostname: 'h', port: 22, user: 'u' }]);
    assert.equal(problems.length, 6);
    for (const p of problems.slice(0, 4)) assert.match(p, /relay: the host's name at the relay: a-z, 0-9 and -, up to 63, no capitals/);
    assert.match(problems[4]!, /host 6 \(f\): relay: empty \(leave it out for a host reached at hostname:port\)/);
    assert.match(problems[5]!, /host 7 \(g\): relay: empty/);
    assert.deepEqual(hostProblems({ name: 'a', hostname: 'h', user: 'u', relay: 'a'.repeat(63) }), []);
    assert.deepEqual(hostSetting(ops), { name: 'ops-prod', hostname: 'ops-prod.internal', port: 2222, user: 'ops', relay: 'prod-eu' });
    assert.equal(hostDescription(ops), 'ops@ops-prod.internal:2222 · relay prod-eu');
    assert.equal(hostDescription(web1), 'ops@web1.example.net · eu');
    // The pin stays the host's address: going through a relay, or leaving it, keeps it.
    const direct: HostEntry = { ...ops };
    delete direct.relay;
    assert.equal(pinKeyOf(ops), pinKeyOf(direct));
  });

  it('relays: wss:// only (ws:// to this machine), at most two, each once', () => {
    assert.deepEqual(readRelays(undefined, relayUrlProblem), { relays: [], problems: [] });
    assert.deepEqual(readRelays('wss://x', relayUrlProblem).problems, ['mdRunbook.relays: expected a list']);
    const { relays, problems } = readRelays(
      [
        r1,
        { url: 'ws://relay.example.net' },
        'wss://x',
        { url: 'https://user:hunter2-pw@relay.example.net' },
        { url: 'wss://relay.example.net/?token=secret-in-the-query' },
        { url: 'WSS://RELAY1.example.net:443/' },
        r2,
        { url: 'ws://127.0.0.1:8022' },
      ],
      relayUrlProblem,
    );
    assert.deepEqual(relays, [r1, r2]);
    assert.equal(relays.length, MAX_RELAYS);
    // A refused address is never shown: it may hold a password or a token.
    assert.deepEqual(problems, [
      'relay 2: needs wss:// (ws:// only to localhost or 127.0.0.1)',
      'relay 3: expected { "url": "wss://…" }',
      'relay 4: not a relay address',
      'relay 5: not a relay address (no user, query or fragment)',
      'relay 6 (WSS://RELAY1.example.net:443/): listed twice',
      'relay 8 (ws://127.0.0.1:8022): at most 2 relays, the others are left out',
    ]);
    assert.doesNotMatch(problems.join('\n'), /hunter2|secret-in-the-query/);
    // Nor in the route's error, which reaches the cell's output and a notification.
    const route = hostRoute(ops, [], new Map(), readRelays([{ url: 'wss://u:hunter2-pw@relay.example.net' }], relayUrlProblem).problems);
    assert.ok(route.kind === 'error' && !route.error.includes('hunter2'), JSON.stringify(route));
    assert.deepEqual(readRelays([{ url: 'ws://localhost:8022' }], relayUrlProblem).relays, [{ url: 'ws://localhost:8022' }]);
  });

  it("a relay's key: one per address however it is written, as the client dials it", () => {
    assert.equal(relayKey('WSS://Relay1.Example.NET:443/'), 'wss://relay1.example.net');
    assert.equal(relayKey('https://relay1.example.net'), 'wss://relay1.example.net');
    assert.equal(relayKey(' ws://127.0.0.1:8022/r/ '), 'ws://127.0.0.1:8022/r');
    for (const u of ['wss://relay1.example.net/', 'https://r.example.net:8443/a/', 'ws://localhost:9']) assert.equal(relayKey(u), relayBases(u).ws);
  });

  it('a typed token: client tokens only, of token characters, at least 24 long; never shown', () => {
    assert.equal(relayTokenInputProblem(TOKEN, relayTokenProblem), undefined);
    assert.equal(relayTokenInputProblem(` ${TOKEN} `, relayTokenProblem), undefined);
    assert.match(relayTokenInputProblem('', relayTokenProblem)!, /empty/);
    // relayTokenProblem's own minimum, as the CLI checks it.
    assert.match(relayTokenInputProblem('short-token', relayTokenProblem)!, /shorter than 24 characters/);
    assert.equal(relayTokenInputProblem('a'.repeat(24), relayTokenProblem), undefined);
    assert.match(relayTokenInputProblem('mdrbc-connector-token-0123456789', relayTokenProblem)!, /connector's token/);
    const bad = relayTokenInputProblem('abc/def=ghi,0123456789abcdefgh', relayTokenProblem)!;
    assert.match(bad, /punctuation/);
    assert.doesNotMatch(bad, /abc|ghi/);
    assert.match(relayTokenInputProblem('abc def 0123456789abcdefghijk', relayTokenProblem)!, /a space/);
  });

  it('the route: TCP without relay; through every relay, in order, with its token; else why not', () => {
    const tokens = new Map([
      [relayKey(r1.url), TOKEN],
      [relayKey(r2.url), `${TOKEN}-2`],
    ]);
    assert.deepEqual(hostRoute(web2, [r1], tokens), { kind: 'tcp', hostname: '10.0.0.2', port: 2222 });
    assert.deepEqual(hostRoute(ops, [r1, r2], tokens), {
      kind: 'relay',
      name: 'prod-eu',
      relays: [
        { url: r1.url, token: TOKEN },
        { url: r2.url, token: `${TOKEN}-2` },
      ],
    });
    assert.deepEqual(hostRoute(ops, [], tokens, ['relay 1 (ws://x): needs wss://']), {
      kind: 'error',
      error: 'ops-prod goes through a relay, but no relay is set (relay 1 (ws://x): needs wss://): add one to mdRunbook.relays.',
      fix: 'settings',
    });
    // A relay without its token: named, with the fix; never TCP to hostname:port instead.
    assert.deepEqual(hostRoute(ops, [r1, r2], new Map([[relayKey(r1.url), TOKEN]])), {
      kind: 'error',
      error: 'No token for the relay wss://relay2.example.net/: md-runbook: Set Relay Token…',
      fix: { setToken: r2.url },
    });
  });

  it('the transport: connectTcp for a TCP route, connectRelay with the relays and name for a relay one, at each connect', async () => {
    const calls: string[] = [];
    const connect = {
      tcp: async (h: string, p: number): Promise<string> => (calls.push(`tcp ${h}:${p}`), 'tcp'),
      relay: async (o: { relays: { url: string; token: string }[]; name: string }): Promise<string> => (
        calls.push(`relay ${o.name} ${o.relays.map((r) => `${r.url}#${r.token.length}`).join(',')}`), 'relay'
      ),
    };
    const tcp = dialerOf({ kind: 'tcp', hostname: 'h', port: 22 }, connect);
    const relay = dialerOf({ kind: 'relay', name: 'prod-eu', relays: [{ url: r1.url, token: TOKEN }, { url: r2.url, token: TOKEN }] }, connect);
    assert.deepEqual(calls, [], 'nothing dials before the session connects');
    assert.equal(await tcp(), 'tcp');
    assert.equal(await relay(), 'relay');
    assert.equal(await relay(), 'relay');
    const via = `relay prod-eu ${r1.url}#34,${r2.url}#34`;
    assert.deepEqual(calls, ['tcp h:22', via, via]);
  });
});
