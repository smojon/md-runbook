/**
 * A derived runbook's base in a team library (src/baseSource.ts): read only when a signer you
 * trust signed it; refused with the reason otherwise. The command line with a real key.
 */
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { baseOf, deriveFrom, recordedBaseVersion } from '@md-runbook/core/derive';
import { sshSign } from '@md-runbook/core/node';
import { buildManifest, formatManifest, withSignature } from '@md-runbook/core/signing';
import { TrustedSigner, addressPath, baseAddressProblem, checkBaseText, readBaseAddress, recordedFloor } from '../src/baseSource';
import { baseCommand, deriveCommand } from '../src/cli/base';
import { CANT_CHECK, ReadFetch } from '../src/libraryRead';

const URL_ = 'https://runbooks.example.net/runbooks/ops/upgrade.md';
const TEXT = '# Upgrade\n\n```bash name="Deploy"\nhelm upgrade web ./chart\n```\n\n```bash name="Verify"\nkubectl rollout status deploy/web\n```\n';

const manifestOf = (text: string, name: string, version: number, expires?: string): string => {
  const built = buildManifest(text, { name, version, scopes: [], patterns: {}, ...(expires ? { expires } : {}) });
  assert.ok(!('errors' in built));
  return formatManifest(built.manifest);
};
const signed = (text: string, name: string, version = 1, expires?: string): string =>
  withSignature(text, { signer: 'ops@example.net', signed: '2026-12-08', manifest: manifestOf(text, name, version, expires), signature: 'U1NIU0lH' });

/** A fake server: address → body or status; `redirect` answers from another address. */
function server(files: Record<string, string | number>, redirect: Record<string, string> = {}): ReadFetch {
  return async (url) => {
    const body = files[url];
    const status = typeof body === 'number' ? body : body === undefined ? 404 : 200;
    return { status, ok: status >= 200 && status < 300, url: redirect[url] ?? url, headers: { get: () => null }, text: async () => (typeof body === 'string' ? body : 'not found') };
  };
}

const ops: TrustedSigner = async () => 'ops@example.net';
const nobody: TrustedSigner = async () => undefined;

describe('a base in a team library', () => {
  it('an address: https, no user, no query, a Markdown file', () => {
    assert.equal(baseAddressProblem(URL_), undefined);
    assert.equal(baseAddressProblem('http://localhost:8080/runbooks/a.md'), undefined);
    assert.match(baseAddressProblem('http://runbooks.example.net/a.md')!, /only https/);
    assert.match(baseAddressProblem('https://me:pw@runbooks.example.net/a.md')!, /user name/);
    assert.match(baseAddressProblem('https://runbooks.example.net/a.md?x=1')!, /not an address/);
    assert.match(baseAddressProblem('https://runbooks.example.net/runbooks/')!, /Markdown/);
    assert.equal(addressPath('https://runbooks.example.net/runbooks/ops/my%20upgrade.md'), 'runbooks/ops/my upgrade.md');
  });

  it('read when a trusted signer signed it', async () => {
    const r = await readBaseAddress(URL_, undefined, ops, server({ [URL_]: signed(TEXT, 'ops/upgrade', 3) }));
    assert.ok(r.ok);
    assert.deepEqual([r.name, r.version, r.signer], ['ops/upgrade', 3, 'ops@example.net']);
  });

  it('refused: not signed, not trusted, changed, expired, another name, no ssh-keygen', async () => {
    const why = async (text: string, trusted: TrustedSigner = ops, url = URL_): Promise<string> => {
      const r = await readBaseAddress(url, undefined, trusted, server({ [url]: text }));
      assert.ok(!r.ok && r.kind === 'refused');
      return r.why;
    };
    const doc = signed(TEXT, 'ops/upgrade', 3);
    assert.equal(await why(TEXT), 'not signed');
    assert.equal(await why(doc, nobody), 'signed by ops@example.net: not a signer you trust');
    assert.equal(await why(doc.replace('deploy/web', 'deploy/other')), 'changed since signing');
    assert.match(await why(signed(TEXT, 'ops/upgrade', 3, '2020-01-01')), /expired 2020-01-01/);
    assert.equal(await why(signed(TEXT, 'ops/restart', 3)), 'signed as ops/restart, not this file');
    assert.match(await why(doc, async () => CANT_CHECK), /ssh-keygen not found/);
  });

  it('refused: a lower version than the one the runbook was last updated from', async () => {
    const mine = deriveFrom(signed(TEXT, 'ops/upgrade', 3), URL_);
    assert.equal(baseOf(mine), URL_);
    assert.equal(recordedBaseVersion(mine), 'ops/upgrade version 3');
    assert.equal(recordedFloor(mine, 'ops/upgrade'), 3);
    assert.equal(recordedFloor(mine, 'ops/other'), undefined);
    const older = await readBaseAddress(URL_, mine, ops, server({ [URL_]: signed(TEXT, 'ops/upgrade', 2) }));
    assert.ok(!older.ok);
    assert.equal(older.why, 'its version 2 is older than version 3, which this runbook was last updated from');
    assert.ok((await readBaseAddress(URL_, mine, ops, server({ [URL_]: signed(TEXT, 'ops/upgrade', 3) }))).ok);
    assert.ok((await readBaseAddress(URL_, mine, ops, server({ [URL_]: signed(TEXT, 'ops/upgrade', 4) }))).ok);
  });

  it('no text: not there, a web page, another server', async () => {
    const none = async (fetchFn: ReadFetch): Promise<string> => {
      const r = await readBaseAddress(URL_, undefined, ops, fetchFn);
      assert.ok(!r.ok && r.kind === 'unreachable');
      return r.why;
    };
    assert.equal(await none(server({})), 'not there (HTTP 404)');
    assert.equal(await none(server({ [URL_]: 503 })), 'HTTP 503');
    assert.equal(await none(server({ [URL_]: '<!doctype html><html></html>' })), 'a web page, not a runbook');
    assert.match(await none(server({ [URL_]: signed(TEXT, 'ops/upgrade') }, { [URL_]: 'https://evil.example.org/x.md' })), /another server \(evil\.example\.org\)/);
  });

  it('a file of your own: the same check, without the name', async () => {
    assert.ok((await checkBaseText(undefined, signed(TEXT, 'anything', 1), undefined, ops)).ok);
    assert.ok(!(await checkBaseText(undefined, TEXT, undefined, ops)).ok);
  });
});

describe('md-runbook derive / base with a base in a library (ssh-keygen)', () => {
  let dir: string;
  let key: string;
  let signers: string;
  const lines: string[] = [];
  const out = (l: string): void => void lines.push(l);
  const signedBy = async (text: string, version: number, k = key): Promise<string> => {
    const manifest = manifestOf(text, 'ops/upgrade', version);
    return withSignature(text, { signer: 'ops@example.net', signed: '2026-12-08', manifest, signature: await sshSign(manifest, k, { interactive: false }) });
  };

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdrb-base-'));
    key = path.join(dir, 'ops');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'ops@example.net', '-f', key]);
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'eve@example.net', '-f', path.join(dir, 'eve')]);
    signers = path.join(dir, 'allowed_signers');
    fs.writeFileSync(signers, `ops@example.net namespaces="md-runbook" ${fs.readFileSync(key + '.pub', 'utf8').trim().split(' ').slice(0, 2).join(' ')}\n`);
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('derives, compares and updates; refuses another key and an older version', async () => {
    const mine = path.join(dir, 'acme', 'upgrade.runbook.md');
    const v3 = await signedBy(TEXT, 3);
    assert.equal(await deriveCommand([URL_, mine], out, server({ [URL_]: v3 })), 2, 'an address needs --allowed-signers');
    assert.equal(await deriveCommand([URL_, mine, '--allowed-signers', signers], out, server({ [URL_]: v3 })), 0);
    assert.match(lines.join('\n'), /derived from https:\/\/runbooks\.example\.net\/runbooks\/ops\/upgrade\.md \(ops\/upgrade version 3, signed by ops@example\.net\)/);
    assert.equal(baseOf(fs.readFileSync(mine, 'utf8')), URL_);

    fs.writeFileSync(mine, fs.readFileSync(mine, 'utf8').replace('helm upgrade web ./chart', 'helm upgrade web ./chart -f acme.yaml'));
    assert.equal(await baseCommand([mine], out), 1, 'an address needs --allowed-signers');
    assert.equal(await baseCommand([mine, '--allowed-signers', signers], out, server({ [URL_]: v3 })), 0);

    const next = TEXT.replace('deploy/web', 'deploy/web2');
    const v4 = await signedBy(next, 4);
    lines.length = 0;
    assert.equal(await baseCommand([mine, '--allowed-signers', signers], out, server({ [URL_]: v4 })), 1, 'behind its base');
    assert.ok(lines.includes('  signed base: ops/upgrade version 3, now ops/upgrade version 4'));
    assert.ok(lines.includes('  base signed by ops@example.net: verified'));
    assert.ok(lines.includes('    ~ Verify'));

    // Signed by a key that is not trusted: nothing is compared, nothing is written.
    const before = fs.readFileSync(mine, 'utf8');
    lines.length = 0;
    assert.equal(await baseCommand([mine, '--update', '--allowed-signers', signers], out, server({ [URL_]: await signedBy(next, 5, path.join(dir, 'eve')) })), 1);
    assert.match(lines.join('\n'), /is refused: signed by ops@example\.net: not a signer you trust/);
    assert.equal(fs.readFileSync(mine, 'utf8'), before);

    assert.equal(await baseCommand([mine, '--update', '--allowed-signers', signers], out, server({ [URL_]: v4 })), 0);
    const t = fs.readFileSync(mine, 'utf8');
    assert.ok(t.includes('deploy/web2') && t.includes('-f acme.yaml'));
    assert.equal(recordedBaseVersion(t), 'ops/upgrade version 4');

    // The library serves version 3 again: a downgrade is refused.
    lines.length = 0;
    assert.equal(await baseCommand([mine, '--allowed-signers', signers], out, server({ [URL_]: v3 })), 1);
    assert.match(lines.join('\n'), /its version 3 is older than version 4/);

    // No answer from the library: exit code 2.
    assert.equal(await baseCommand([mine, '--allowed-signers', signers], out, server({ [URL_]: 503 })), 2);
  });
});
