/**
 * Derived runbooks in VS Code: New Runbook from This Base…, Compare with Base, Update from Base,
 * with a base that is a file and a base in a team library (read only when a trusted signer
 * signed it).
 */
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { baseOf, recordedBaseVersion } from '@md-runbook/core/derive';
import { sshSign } from '@md-runbook/core/node';
import { buildManifest, formatManifest, withSignature } from '@md-runbook/core/signing';
import { Test, closeAll, setConfig, step, waitFor, work } from './suite';

export const tests: Test[] = [];
const test = (name: string, fn: () => Promise<void>): void => void tests.push({ name, fn });

type Row = { node: { kind: 'entry'; entry: { path: string }; libraryPath: string }; verdict?: { kind: string } };
type Read = { rows: Row[] } | undefined;

const BASE = '# Upgrade\n\n```bash name="Deploy"\nhelm upgrade web ./chart\n```\n\n```bash name="Verify"\nkubectl rollout status deploy/web\n```\n';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A folder of its own for one test. */
function folder(name: string): string {
  const dir = path.join(work, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** New Runbook from This Base… on `arg`, saved as `target` (the test's answer to the save dialog). */
async function deriveTo(arg: unknown, target: string): Promise<void> {
  await vscode.commands.executeCommand('mdRunbook._test.deriveTo', target);
  await step('derive', vscode.commands.executeCommand('mdRunbook.deriveRunbook', arg));
}

test('derive: a new runbook from a base file, compared and updated', async () => {
  const dir = folder('derive-local');
  fs.mkdirSync(path.join(dir, 'standards'));
  fs.mkdirSync(path.join(dir, 'acme'));
  const base = path.join(dir, 'standards', 'upgrade.runbook.md');
  const mine = path.join(dir, 'acme', 'upgrade.runbook.md');
  fs.writeFileSync(base, BASE);
  try {
    await deriveTo(vscode.Uri.file(base), mine);
    await waitFor('the derived runbook', () => vscode.window.visibleNotebookEditors.find((e) => e.notebook.uri.fsPath === vscode.Uri.file(mine).fsPath), 15_000);
    assert.equal(baseOf(fs.readFileSync(mine, 'utf8')), '../standards/upgrade.runbook.md');
    await closeAll();

    // The project adapts one step; the base changes the other.
    fs.writeFileSync(mine, fs.readFileSync(mine, 'utf8').replace('./chart', './chart -f acme.yaml'));
    fs.writeFileSync(base, BASE.replace('deploy/web', 'deploy/web2'));

    // Compare with Base opens the base beside the runbook. Its notification stays open: not awaited.
    void vscode.commands.executeCommand('mdRunbook.compareWithBase', vscode.Uri.file(mine));
    const diff = await waitFor('the diff with the base', () => {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      return input instanceof vscode.TabInputTextDiff ? input : undefined;
    });
    assert.equal(diff.original.fsPath, vscode.Uri.file(base).fsPath);
    assert.equal(diff.modified.fsPath, vscode.Uri.file(mine).fsPath);
    await closeAll();

    await step('update', vscode.commands.executeCommand('mdRunbook.updateFromBase', vscode.Uri.file(mine)));
    const text = fs.readFileSync(mine, 'utf8');
    assert.ok(text.includes('deploy/web2'), "the base's change is pulled");
    assert.ok(text.includes('-f acme.yaml'), "the project's change is kept");
  } finally {
    await closeAll();
  }
});

test('derive: a base in a team library is used only when a trusted signer signed it', async () => {
  const dir = folder('derive-library');
  const key = path.join(dir, 'ops');
  const other = path.join(dir, 'eve');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'ops@example.net', '-f', key]);
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'eve@example.net', '-f', other]);
  const signers = path.join(dir, 'allowed_signers');
  fs.writeFileSync(signers, `ops@example.net namespaces="md-runbook" ${fs.readFileSync(key + '.pub', 'utf8').trim().split(' ').slice(0, 2).join(' ')}\n`);
  const signed = async (text: string, name: string, version: number, by = key): Promise<string> => {
    const built = buildManifest(text, { name, version, scopes: [], patterns: {} });
    if ('errors' in built) throw new Error(built.errors.join('; '));
    const manifest = formatManifest(built.manifest);
    return withSignature(text, { signer: 'ops@example.net', signed: '2026-12-08', manifest, signature: await sshSign(manifest, by, { interactive: false }) });
  };

  const files: Record<string, string> = {
    'index.json': JSON.stringify({ runbooks: ['upgrade.md', 'draft.md'] }),
    'upgrade.md': await signed(BASE, 'upgrade', 1),
    'draft.md': BASE,
  };
  let asked = 0;
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent((req.url ?? '/').replace(/^\/runbooks\//, ''));
    if (p === 'upgrade.md') asked++;
    const body = files[p];
    if (body === undefined) return void res.writeHead(404).end('not found');
    res.writeHead(200, { 'content-type': p.endsWith('.json') ? 'application/json' : 'text/markdown' }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const library = `http://127.0.0.1:${(server.address() as AddressInfo).port}/runbooks/`;
  const mine = path.join(dir, 'upgrade.runbook.md');
  const draft = path.join(dir, 'draft.runbook.md');
  /** Run a command whose refusal is a dialog (not awaited), and wait until it has read the base. */
  const refusedAfterRead = async (command: string): Promise<void> => {
    const before = asked;
    void vscode.commands.executeCommand(command, vscode.Uri.file(mine));
    await waitFor('the base to be read', () => asked > before, 15_000);
    await sleep(3000);
  };
  try {
    await setConfig('signing.allowedSigners', signers);
    await setConfig('library.url', library);
    await vscode.commands.executeCommand('mdRunbook.library.refresh');
    const read = await vscode.commands.executeCommand<Read>('mdRunbook._test.library');
    const row = (p: string): Row => read!.rows.find((r) => r.node.entry.path === p)!;
    assert.equal(row('upgrade.md').verdict?.kind, 'verified');
    assert.equal(row('draft.md').verdict?.kind, 'unsigned');

    // A runbook that is not verified is no base: nothing is written.
    await vscode.commands.executeCommand('mdRunbook._test.deriveTo', draft);
    void vscode.commands.executeCommand('mdRunbook.deriveRunbook', row('draft.md').node);
    await sleep(2000);
    assert.equal(fs.existsSync(draft), false, 'an unsigned runbook is not used as a base');

    await deriveTo(row('upgrade.md').node, mine);
    await waitFor('the derived runbook', () => (fs.existsSync(mine) ? true : undefined), 15_000);
    assert.equal(baseOf(fs.readFileSync(mine, 'utf8')), library + 'upgrade.md');
    assert.equal(recordedBaseVersion(fs.readFileSync(mine, 'utf8')), 'upgrade version 1');
    await closeAll();
    fs.writeFileSync(mine, fs.readFileSync(mine, 'utf8').replace('./chart', './chart -f acme.yaml'));

    // A new version signed by a key that is not trusted: refused, nothing written.
    const next = BASE.replace('deploy/web', 'deploy/web2');
    files['upgrade.md'] = await signed(next, 'upgrade', 2, other);
    const adapted = fs.readFileSync(mine, 'utf8');
    await refusedAfterRead('mdRunbook.updateFromBase');
    assert.equal(fs.readFileSync(mine, 'utf8'), adapted, 'a base by another key changes nothing');

    // The same version by the trusted key: pulled, and the project's change is kept.
    files['upgrade.md'] = await signed(next, 'upgrade', 2);
    await step('update', vscode.commands.executeCommand('mdRunbook.updateFromBase', vscode.Uri.file(mine)));
    const text = fs.readFileSync(mine, 'utf8');
    assert.ok(text.includes('deploy/web2') && text.includes('-f acme.yaml'));
    assert.equal(recordedBaseVersion(text), 'upgrade version 2');

    // The library serves version 1 again: a downgrade is refused.
    files['upgrade.md'] = await signed(BASE, 'upgrade', 1);
    await refusedAfterRead('mdRunbook.updateFromBase');
    assert.equal(fs.readFileSync(mine, 'utf8'), text, 'an older version changes nothing');

    // Compare with Base shows the verified copy of the library's base.
    files['upgrade.md'] = await signed(next, 'upgrade', 2);
    void vscode.commands.executeCommand('mdRunbook.compareWithBase', vscode.Uri.file(mine));
    const diff = await waitFor('the diff with the base', () => {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      return input instanceof vscode.TabInputTextDiff ? input : undefined;
    });
    assert.match(diff.original.fsPath.replace(/\\/g, '/'), /\/bases\/[0-9a-f]{16}\/upgrade\.md$/);
    assert.equal(diff.modified.fsPath, vscode.Uri.file(mine).fsPath);
  } finally {
    await setConfig('library.url', undefined);
    await setConfig('signing.allowedSigners', undefined);
    await closeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
