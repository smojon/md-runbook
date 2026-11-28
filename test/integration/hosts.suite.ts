/**
 * Remote hosts (src/remoteHosts.ts) against the OpenSSH server CI starts for the SSH tests
 * (scripts/ci/start-sshd.sh): host= cells, Practice on a Host and Run on a Group in a real VS
 * Code. Skipped without MD_RUNBOOK_SSH_TEST=host:port:user, MD_RUNBOOK_SSH_HOST_PUB and
 * MD_RUNBOOK_SSH_AUTHORIZED_KEYS (Linux and macOS CI set them for this step).
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';
import * as vscode from 'vscode';
import { WebSocketServer } from 'ws';
import { Test, closeAll, openRunbook, outputText, read, runCells, selectKernel, setConfig, step, waitForRun, writeFile } from './suite';

export const tests: Test[] = [];
const spec = process.env.MD_RUNBOOK_SSH_TEST;
const test = (name: string, fn: () => Promise<void>): void => void (spec && tests.push({ name, fn }));
const [host = '', port = '0', user = ''] = (spec ?? '').split(':');

const hook = (op: string, a?: unknown, b?: unknown): Thenable<unknown> => vscode.commands.executeCommand('mdRunbook._hostsTest', op, a, b);

/** Two names for the CI server (group ci), and one whose key isn't pinned (its address differs). */
async function setUp(): Promise<void> {
  const key = (await hook('publicKey')) as string;
  const keys = process.env.MD_RUNBOOK_SSH_AUTHORIZED_KEYS!;
  if (!fs.readFileSync(keys, 'utf8').includes(key)) fs.appendFileSync(keys, key + '\n');
  await hook('pin', `${host}:${port}`, fs.readFileSync(process.env.MD_RUNBOOK_SSH_HOST_PUB!, 'utf8'));
  await setConfig('hosts', [
    { name: 'ci', hostname: host, port: Number(port), user, group: 'ci' },
    { name: 'ci-b', hostname: host, port: Number(port), user, group: 'ci' },
    { name: 'ci-untrusted', hostname: 'localhost', port: Number(port), user, group: 'ci' },
  ]);
}

test('hosts: a host= cell runs on its host; the shell carries over; an unknown host is passed over', async () => {
  await setUp();
  try {
    const uri = writeFile(
      'hosts-run.md',
      '```bash host=ci\necho "remote $((2 + 3)) ${SSH_CONNECTION:+over-ssh}"\ncd /tmp\n```\n\n```bash host=ci\npwd\n```\n\n```bash host=nowhere\necho never\n```\n',
    );
    const editor = await openRunbook(uri);
    await hook('allow', editor.notebook.uri.toString(), 'ci');
    await selectKernel(editor);
    await runCells(editor, 0, 3);
    const [a, b, c] = editor.notebook.getCells();
    assert.equal(await waitForRun(a!, 60_000), true, outputText(a!));
    assert.match(outputText(a!), /remote 5 over-ssh/);
    assert.match(outputText(a!), /on ci/);
    assert.equal(await waitForRun(b!, 60_000), true, outputText(b!));
    assert.match(outputText(b!), /^(\/private)?\/tmp$/m);
    // Not one of the hosts: not run (cells run in order, so it has had its turn).
    assert.doesNotMatch(outputText(c!), /never/);
    assert.ok(await step('save', editor.notebook.save()));
    assert.match(read(uri), /remote 5/);
  } finally {
    await closeAll();
  }
});

test('hosts: an injected secret under a cell env= name stays on this machine', async () => {
  await setUp();
  await vscode.commands.executeCommand('mdRunbook._test.setSecret', 'MDRB_REMOTE_TOKEN', 'stored-secret-r3');
  await setConfig('secrets.inject', ['MDRB_REMOTE_TOKEN']);
  try {
    // Output redaction hides any `token=…` (and the injected value, a known secret), so the remote
    // prints the value's length and first part: 10 / "as" is the cell's own value, 16 / "stored"
    // would be the injected secret.
    const uri = writeFile('hosts-env.md', '```bash host=ci env.MDRB_REMOTE_TOKEN=as-written\necho "len ${#MDRB_REMOTE_TOKEN} head ${MDRB_REMOTE_TOKEN%%-*}"\n```\n');
    const editor = await openRunbook(uri);
    await hook('allow', editor.notebook.uri.toString(), 'ci');
    await selectKernel(editor);
    await runCells(editor, 0, 1);
    const cell = editor.notebook.cellAt(0);
    assert.equal(await waitForRun(cell, 60_000), true, outputText(cell));
    assert.match(outputText(cell), /len 10 head as\b/);
    assert.doesNotMatch(outputText(cell), /len 16|head stored|stored-secret-r3/);
  } finally {
    await setConfig('secrets.inject', undefined);
    await vscode.commands.executeCommand('mdRunbook._test.deleteSecret', 'MDRB_REMOTE_TOKEN');
    await closeAll();
  }
});

test('hosts: Practice on a Host sends every cell there, whatever host= says', async () => {
  await setUp();
  try {
    const uri = writeFile('hosts-practice.md', '```bash\necho "practice ${SSH_CONNECTION:+over-ssh}"\n```\n\n```bash host=nowhere\necho "also there ${SSH_CONNECTION:+over-ssh}"\n```\n');
    const editor = await openRunbook(uri);
    await selectKernel(editor);
    await vscode.commands.executeCommand('mdRunbook.practiceOnHost', 'ci');
    try {
      await runCells(editor, 0, 2);
      const [a, b] = editor.notebook.getCells();
      assert.equal(await waitForRun(a!, 60_000), true, outputText(a!));
      assert.match(outputText(a!), /practice over-ssh/);
      assert.equal(await waitForRun(b!, 60_000), true, outputText(b!));
      assert.match(outputText(b!), /also there over-ssh/);
    } finally {
      await vscode.commands.executeCommand('mdRunbook.practiceOnHost', '');
    }
  } finally {
    await closeAll();
  }
});

test('hosts: Run on a Group runs the cell on each host; an untrusted one is skipped', async () => {
  await setUp();
  try {
    const uri = writeFile('hosts-group.md', '```bash expect="group-ok"\necho group-ok\n```\n');
    const editor = await openRunbook(uri);
    await selectKernel(editor);
    const cell = editor.notebook.cellAt(0);
    await vscode.commands.executeCommand('mdRunbook.runOnGroup', cell, 'ci');
    // A skipped host fails the round.
    assert.equal(await waitForRun(cell, 90_000), false, outputText(cell));
    const out = outputText(cell);
    assert.match(out, /── ci \(/);
    assert.match(out, /── ci: exit 0 ──/);
    assert.match(out, /── ci-b: exit 0 ──/);
    assert.match(out, /── ci-untrusted: skipped ──/);
    assert.ok(await step('save', editor.notebook.save()));
    const saved = read(uri);
    assert.match(saved, /group=ci/);
    assert.match(saved, /hosts=ci,ci-b,ci-untrusted/);
    assert.match(saved, /failed=ci-untrusted/);
    assert.match(saved, /check=ok/);
  } finally {
    await setConfig('hosts', undefined);
    await closeAll();
  }
});

/**
 * A relay in pairing mode, as far as a client sees it (apps/relay): server-info with pair.v1, and
 * /v1/connect?name= that refuses an unknown token (401) or name (503), else splices the WebSocket
 * to the CI server, standing in for the connector.
 */
async function startRelay(token: string, name: string): Promise<{ url: string; seen: string[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, handleProtocols: (p) => (p.has('mdrb-relay.v1') ? 'mdrb-relay.v1' : false) });
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/server-info') res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: 'md-runbook-relay', protocol: 1, capabilities: ['ssh', 'pair.v1'] }));
    else res.writeHead(404).end();
  });
  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => undefined);
    const url = new URL(req.url ?? '/', 'http://relay');
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim());
    const asked = url.searchParams.get('name') ?? '';
    seen.push(asked);
    const refuse = (status: string): void => void socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    if (url.pathname !== '/v1/connect') return refuse('404 Not Found');
    if (!offered.includes(`token.${token}`)) return refuse('401 Unauthorized');
    if (asked !== name) return refuse('503 Service Unavailable');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const tcp = net.connect(Number(port), host);
      tcp.on('data', (b) => ws.send(b));
      tcp.on('close', () => ws.close(1000));
      tcp.on('error', () => ws.close(1011));
      ws.on('message', (data: Buffer) => tcp.write(data));
      ws.on('close', () => tcp.destroy());
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `ws://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    seen,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

test('hosts: a host with relay goes through the relay; no token, or a name the relay lacks, says so', async () => {
  await setUp();
  const token = 'mdrb-ci-client-token-0123456789abcdef';
  const relay = await startRelay(token, 'ci-ops');
  // The CI server's address and pin: going through the relay keeps the trusted key.
  const viaRelay = { name: 'ci-relay', hostname: host, port: Number(port), user, relay: 'ci-ops' };
  await setConfig('relays', [{ url: relay.url }]);
  await setConfig('hosts', [viaRelay]);
  try {
    const cell = (n: number): string => `\`\`\`bash host=ci-relay\necho "relay-${n} \${SSH_CONNECTION:+over-ssh}"\n\`\`\`\n`;
    const uri = writeFile('hosts-relay.md', [1, 2, 3].map(cell).join('\n'));
    const editor = await openRunbook(uri);
    await hook('allow', editor.notebook.uri.toString(), 'ci-relay');
    await selectKernel(editor);
    const [a, b, c] = editor.notebook.getCells();
    // No token yet: said, and nothing dialled.
    await runCells(editor, 0, 1);
    assert.equal(await waitForRun(a!, 60_000), false, outputText(a!));
    assert.match(outputText(a!), /No token for the relay ws:\/\/127\.0\.0\.1:\d+: md-runbook: Set Relay Token/);
    assert.deepEqual(relay.seen, []);
    await hook('relayToken', relay.url, token);
    await runCells(editor, 1, 2);
    assert.equal(await waitForRun(b!, 60_000), true, outputText(b!));
    assert.match(outputText(b!), /relay-2 over-ssh/);
    assert.deepEqual(relay.seen, ['ci-ops']);
    // A name no connector has: the relay's 503, named.
    await setConfig('hosts', [{ ...viaRelay, relay: 'nobody-here' }]);
    await runCells(editor, 2, 3);
    assert.equal(await waitForRun(c!, 60_000), false, outputText(c!));
    assert.match(outputText(c!), /HTTP 503 \(ops host nobody-here not connected to this relay\)/);
  } finally {
    await hook('relayToken', relay.url);
    await setConfig('relays', undefined);
    await setConfig('hosts', undefined);
    await relay.close();
    await closeAll();
  }
});

// No SSH server needed: nothing connects. Outside the test runner, a host or group named by a
// command's argument (a keybinding, another extension) is asked first; askArguments answers as
// someone would.
tests.push({
  name: "hosts: Practice on a Host and Run on a Group ask before taking a command's argument",
  fn: async () => {
    await setConfig('hosts', [{ name: 'far', hostname: '192.0.2.1', port: 22, user: 'ops', group: 'fleet' }]);
    try {
      const uri = writeFile('hosts-args.md', '```bash\necho "args-ran"\n```\n');
      const editor = await openRunbook(uri);
      await selectKernel(editor);
      await hook('askArguments', false);
      await vscode.commands.executeCommand('mdRunbook.practiceOnHost', 'far');
      assert.deepEqual(await hook('asked'), ['Practice this runbook on far?']);
      assert.equal(await hook('practice'), undefined, 'declined: no practice');
      const cell = editor.notebook.cellAt(0);
      await vscode.commands.executeCommand('mdRunbook.runOnGroup', cell, 'fleet');
      assert.deepEqual(await hook('asked'), ['Practice this runbook on far?', 'Run this cell on each host of fleet?']);
      // VS Code gives a never-run cell a summary with every field undefined, not no summary.
      const summary = cell.executionSummary;
      assert.deepEqual(
        { executionOrder: summary?.executionOrder, success: summary?.success, timing: summary?.timing },
        { executionOrder: undefined, success: undefined, timing: undefined },
        'declined: not run',
      );
      assert.equal(cell.outputs.length, 0, 'declined: no output');
      assert.doesNotMatch(outputText(cell), /args-ran/);
      // Agreed: practice is on; '' stops it without a question.
      await hook('askArguments', true);
      await vscode.commands.executeCommand('mdRunbook.practiceOnHost', 'far');
      assert.equal(await hook('practice'), 'far');
      await vscode.commands.executeCommand('mdRunbook.practiceOnHost', '');
      assert.deepEqual(await hook('asked'), ['Practice this runbook on far?']);
      assert.equal(await hook('practice'), undefined);
    } finally {
      await hook('askArguments', undefined);
      await vscode.commands.executeCommand('mdRunbook.practiceOnHost', '');
      await setConfig('hosts', undefined);
      await closeAll();
    }
  },
});
