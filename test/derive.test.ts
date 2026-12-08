/**
 * A runbook derived from a base (core/derive.ts): the copy keeps the link, a comparison says what
 * each side changed, and an update pulls the base's changes without losing the project's.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { baseOf, baseParts, baseStatus, deriveFrom, formatBaseChanges, isBehindBase, recordedBaseVersion, recordedParts, updateFromBase } from '@md-runbook/core/derive';
import { buildManifest, formatManifest, readSignature, withSignature } from '@md-runbook/core/signing';
import { BASE_BEHIND, BASE_MISSING, lintRunbook } from '@md-runbook/core/lint';
import { v1FrontMatterProblems } from '@md-runbook/core/frontMatterRun';
import { baseCommand, deriveCommand } from '../src/cli/base';

const BASE = `---
title: Upgrade
params:
  - ENV: dev
  - REGION: eu-west-1
---

# Upgrade the service

Check where you are first.

\`\`\`bash name="Check the cluster"
kubectl get nodes
\`\`\`

<!-- md-runbook:output start exit=0 -->
\`\`\`text
node-1 Ready
\`\`\`
<!-- md-runbook:output end -->

Then deploy.

\`\`\`bash name="Deploy" confirm
helm upgrade web ./chart
\`\`\`

- [ ] Tell the team

\`\`\`bash name="Verify"
kubectl rollout status deploy/web
\`\`\`
`;

const derived = (): string => deriveFrom(BASE, '../standards/upgrade.runbook.md');

describe('deriveFrom: a copy that keeps the link', () => {
  it('names the base, records its parts, and drops the outputs', () => {
    const d = derived();
    assert.equal(baseOf(d), '../standards/upgrade.runbook.md');
    assert.equal(recordedParts(d)?.length, baseParts(BASE).length);
    assert.ok(!d.includes('node-1 Ready'));
    assert.ok(d.includes('helm upgrade web ./chart'));
    assert.ok(d.includes('title: Upgrade'));
  });

  it('is up to date with its base, and stays so when the base only ran', () => {
    const s = baseStatus(derived(), BASE.replace('node-1 Ready', 'node-1 NotReady'));
    assert.deepEqual([s.mine, s.base, s.conflicts, s.unrecorded], [[], [], [], false]);
    assert.equal(isBehindBase(s), false);
  });

  it('a base without front matter gets one', () => {
    const d = deriveFrom('# T\n\n```bash\nls\n```\n', 'base.md');
    assert.ok(d.startsWith('---\nbase: base.md\n---\n'));
    assert.deepEqual(baseStatus(d, '# T\n\n```bash\nls\n```\n').base, []);
  });

  it('a call of the base still names the base\'s runbook from the new folder', () => {
    const base = '# T\n\n```runbook name="Restore" src="parts/restore.runbook.md" section="Part B"\n# Runs the runbook parts/restore.runbook.md\n```\n\n```runbook src=/abs/x.md\n```\n';
    const d = deriveFrom(base, '../standards/upgrade.runbook.md');
    assert.ok(d.includes('```runbook name="Restore" src="../standards/parts/restore.runbook.md" section="Part B"'));
    assert.ok(d.includes('```runbook src=/abs/x.md'));
    // The moved path is no change of the project's, and the base is not behind.
    const s = baseStatus(d, base);
    assert.deepEqual([s.mine, s.base, s.conflicts], [[], [], []]);
    // Next to the base, nothing moves.
    assert.ok(deriveFrom(base, 'upgrade.runbook.md').includes('src="parts/restore.runbook.md"'));
    assert.ok(deriveFrom(base, '../upgrade.runbook.md').includes('src="../parts/restore.runbook.md"'));
  });

  it('keeps CRLF line ends', () => {
    const d = deriveFrom(BASE.replace(/\n/g, '\r\n'), 'b.md');
    assert.ok(!/[^\r]\n/.test(d));
  });
});

describe('baseStatus: what each side changed', () => {
  it('an adapted step, an added step and a changed default are the project\'s', () => {
    const d = derived()
      .replace('helm upgrade web ./chart', 'helm upgrade web ./chart -f values-acme.yaml')
      .replace('- [ ] Tell the team', '- [ ] Tell the team\n\n```bash name="Warm the cache"\ncurl -s https://acme.example/warm\n```')
      .replace('REGION: eu-west-1', 'REGION: eu-central-2');
    const s = baseStatus(d, BASE);
    assert.deepEqual(s.base, []);
    assert.deepEqual(s.conflicts, []);
    assert.deepEqual(
      s.mine.map((c) => `${c.kind} ${c.what} ${c.label}`).sort(),
      ['front changed - REGION: eu-central-2', 'step added Warm the cache', 'step changed Deploy'],
    );
    assert.equal(formatBaseChanges(s.mine), '1 step changed, 1 added, 1 front matter change');
  });

  it('ticking a manual step and running a step are no changes', () => {
    const d = derived()
      .replace('- [ ] Tell the team', '- [x] Tell the team')
      .replace('kubectl get nodes\n```\n', 'kubectl get nodes\n```\n\n<!-- md-runbook:output start exit=0 -->\n```text\nok\n```\n<!-- md-runbook:output end -->\n');
    assert.deepEqual(baseStatus(d, BASE).mine, []);
  });

  it('a change of the base is the base\'s, and the file is behind', () => {
    const s = baseStatus(derived(), BASE.replace('kubectl rollout status deploy/web', 'kubectl rollout status deploy/web --timeout=5m'));
    assert.deepEqual(s.mine, []);
    assert.deepEqual(s.base, [{ kind: 'step', what: 'changed', label: 'Verify' }]);
    assert.equal(isBehindBase(s), true);
  });

  it('a file with base: but no record: every difference is the project\'s', () => {
    const s = baseStatus('---\nbase: b.md\n---\n\n# Mine\n\n```bash name="Deploy" confirm\nhelm upgrade web ./chart\n```\n', BASE);
    assert.equal(s.unrecorded, true);
    assert.deepEqual(s.base, []);
    assert.ok(s.mine.length > 0);
  });
});

describe('updateFromBase: pull the base, keep the project', () => {
  const adapted = (): string =>
    derived()
      .replace('helm upgrade web ./chart', 'helm upgrade web ./chart -f values-acme.yaml')
      .replace('REGION: eu-west-1', 'REGION: eu-central-2');

  it('pulls a changed step, a new step and a new parameter; keeps the adaptations', () => {
    const base2 = BASE.replace('kubectl rollout status deploy/web', 'kubectl rollout status deploy/web --timeout=5m')
      .replace('Then deploy.', 'Back up first.\n\n```bash name="Back up"\n./backup.sh\n```\n\nThen deploy.')
      .replace('  - REGION: eu-west-1', '  - REGION: eu-west-1\n  - TENANT');
    const r = updateFromBase(adapted(), base2);
    assert.deepEqual(r.status.conflicts, []);
    const t = r.text!;
    assert.ok(t.includes('--timeout=5m'));
    assert.ok(t.includes('./backup.sh'));
    assert.ok(t.includes('  - TENANT'));
    assert.ok(t.includes('-f values-acme.yaml'));
    assert.ok(t.includes('REGION: eu-central-2'));
    assert.ok(!t.includes('REGION: eu-west-1'));
    assert.ok(t.indexOf('./backup.sh') < t.indexOf('helm upgrade'));
    assert.equal(baseOf(t), '../standards/upgrade.runbook.md');
    // Afterwards: nothing to pull, the adaptations are still the project's.
    const again = baseStatus(t, base2);
    assert.deepEqual(again.base, []);
    assert.deepEqual(again.mine.map((c) => c.label).sort(), ['- REGION: eu-central-2', 'Deploy']);
    assert.equal(updateFromBase(t, base2).text, t);
  });

  it('keeps the outputs of the steps it keeps', () => {
    const ran = adapted().replace('kubectl get nodes\n```\n', 'kubectl get nodes\n```\n\n<!-- md-runbook:output start exit=0 -->\n```text\nmine\n```\n<!-- md-runbook:output end -->\n');
    const r = updateFromBase(ran, BASE.replace('deploy/web', 'deploy/web2'));
    assert.ok(r.text!.includes('mine'));
    assert.ok(r.text!.includes('deploy/web2'));
  });

  it('a step changed on both sides is a conflict: nothing is written until a side is named', () => {
    const base2 = BASE.replace('helm upgrade web ./chart', 'helm upgrade web ./chart --atomic');
    const r = updateFromBase(adapted(), base2);
    assert.equal(r.text, undefined);
    assert.deepEqual(r.status.conflicts, [{ mine: ['Deploy'], base: ['Deploy'] }]);
    const mine = updateFromBase(adapted(), base2, 'mine').text!;
    assert.ok(mine.includes('-f values-acme.yaml') && !mine.includes('--atomic'));
    assert.deepEqual(baseStatus(mine, base2).conflicts, []);
    assert.equal(isBehindBase(baseStatus(mine, base2)), false);
    const theirs = updateFromBase(adapted(), base2, 'base').text!;
    assert.ok(theirs.includes('--atomic') && !theirs.includes('-f values-acme.yaml'));
  });

  it('two steps in a row, one changed on each side, are no conflict', () => {
    const base = '# Upgrade\n\n```bash name="Deploy"\nhelm upgrade web ./chart\n```\n\n```bash name="Verify"\nkubectl rollout status deploy/web\n```\n';
    const mine = deriveFrom(base, 'base.md').replace('./chart', './chart -f acme.yaml');
    const r = updateFromBase(mine, base.replace('deploy/web', 'deploy/web2'));
    assert.deepEqual(r.status.conflicts, []);
    assert.deepEqual(r.status.mine, [{ kind: 'step', what: 'changed', label: 'Deploy' }]);
    assert.deepEqual(r.status.base, [{ kind: 'step', what: 'changed', label: 'Verify' }]);
    assert.ok(r.text!.includes('-f acme.yaml') && r.text!.includes('deploy/web2'));
    // Both changed in the base, one of them here too: only that one is a conflict.
    const both = updateFromBase(mine, base.replace('deploy/web', 'deploy/web2').replace('./chart', './chart --atomic'));
    assert.deepEqual(both.status.conflicts, [{ mine: ['Deploy'], base: ['Deploy'] }]);
    assert.deepEqual(both.status.base, [{ kind: 'step', what: 'changed', label: 'Verify' }]);
  });

  it('a step the project removed stays removed', () => {
    const d = derived().replace(/```bash name="Verify"[\s\S]*?```\n/, '');
    const r = updateFromBase(d, BASE.replace('kubectl get nodes', 'kubectl get nodes -o wide'));
    assert.ok(r.text!.includes('-o wide'));
    assert.ok(!r.text!.includes('rollout status'));
  });

  it('writes the record for a file that had none', () => {
    const r = updateFromBase('---\nbase: b.md\n---\n\n# Mine\n', BASE);
    assert.equal(recordedParts(r.text!)?.length, baseParts(BASE).length);
    assert.equal(baseStatus(r.text!, BASE).unrecorded, false);
  });
});

describe('a signed base: its name and version are recorded', () => {
  const PLAIN = '# Restart\n\n```bash name="Restart"\nsystemctl restart web\n```\n';
  const signed = (text: string, version: number): string => {
    const m = buildManifest(text, { name: 'ops/restart', version, scopes: [], patterns: {} });
    assert.ok('manifest' in m, JSON.stringify(m));
    return withSignature(text, { signer: 'ops@example.net', signed: '2026-12-07', manifest: formatManifest(m.manifest), signature: 'U1NIU0lHAAAAAQ' + 'A'.repeat(150) });
  };

  it('derive records it, drops the signature, and the comparison says when it moved', () => {
    const d = deriveFrom(signed(PLAIN, 3), 'restart.runbook.md');
    assert.equal(recordedBaseVersion(d), 'ops/restart version 3');
    assert.equal(readSignature(d), undefined);
    assert.deepEqual(baseStatus(d, signed(PLAIN, 3)).version, { recorded: 'ops/restart version 3', now: 'ops/restart version 3' });

    const next = signed(PLAIN.replace('restart web', 'restart web.service'), 4);
    const s = baseStatus(d, next);
    assert.deepEqual(s.version, { recorded: 'ops/restart version 3', now: 'ops/restart version 4' });
    assert.equal(isBehindBase(s), true);
    const u = updateFromBase(d, next).text!;
    assert.equal(recordedBaseVersion(u), 'ops/restart version 4');
    assert.ok(u.includes('restart web.service'));
    assert.deepEqual(baseStatus(u, next).mine, [], 'base-version: is no change of the project');
  });

  it('a version signed again with the same parts renews the record only', () => {
    const d = deriveFrom(signed(PLAIN, 3), 'restart.runbook.md');
    const r = updateFromBase(d, signed(PLAIN, 4));
    assert.deepEqual([r.status.base, r.status.mine], [[], []]);
    assert.equal(recordedBaseVersion(r.text!), 'ops/restart version 4');
  });

  it('an unsigned base records no version', () => {
    assert.equal(recordedBaseVersion(deriveFrom(PLAIN, 'restart.runbook.md')), undefined);
    assert.equal(baseStatus(deriveFrom(PLAIN, 'restart.runbook.md'), PLAIN).version, undefined);
  });
});

describe('lint and signing', () => {
  it('notes a base that changed, warns about one that is not there', () => {
    const d = derived();
    const behind = lintRunbook(d, { readRunbook: () => BASE.replace('deploy/web', 'deploy/web2') }).filter((p) => p.code === BASE_BEHIND);
    assert.equal(behind.length, 1);
    assert.equal(behind[0]!.severity, 'info');
    assert.match(behind[0]!.message, /1 step changed/);
    assert.equal(lintRunbook(d, { readRunbook: () => BASE }).filter((p) => p.code === BASE_BEHIND).length, 0);
    assert.equal(lintRunbook(d, { readRunbook: () => undefined }).filter((p) => p.code === BASE_MISSING)[0]?.severity, 'warning');
    assert.equal(lintRunbook(d, { readRunbook: () => null }).filter((p) => p.code?.startsWith('base-')).length, 0);
  });

  it('base: changes nothing about a run, so a version 1 signature still stands', () => {
    assert.deepEqual(v1FrontMatterProblems('---\nbase: ../b.md\nbase-version: ops/restart version 3\n---\n'), []);
  });
});

describe('md-runbook derive / base', () => {
  it('derives, reports and updates', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdrb-derive-'));
    try {
      fs.mkdirSync(path.join(dir, 'standards'));
      const base = path.join(dir, 'standards', 'upgrade.runbook.md');
      const mine = path.join(dir, 'acme', 'upgrade.runbook.md');
      fs.writeFileSync(base, BASE);
      const lines: string[] = [];
      const out = (l: string): void => void lines.push(l);
      assert.equal(await deriveCommand([base, mine], out), 0);
      assert.equal(baseOf(fs.readFileSync(mine, 'utf8')), '../standards/upgrade.runbook.md');
      assert.equal(await deriveCommand([base, mine], out), 1, 'the file exists');
      assert.equal(await baseCommand([mine], out), 0);

      fs.writeFileSync(mine, fs.readFileSync(mine, 'utf8').replace('helm upgrade web ./chart', 'helm upgrade web ./chart -f acme.yaml'));
      fs.writeFileSync(base, BASE.replace('deploy/web', 'deploy/web2'));
      lines.length = 0;
      assert.equal(await baseCommand([mine], out), 1, 'behind its base');
      assert.ok(lines.includes('  yours: 1 step changed'));
      assert.ok(lines.includes('    ~ Deploy'));
      assert.ok(lines.includes('  base:  1 step changed'));
      assert.ok(lines.includes('    ~ Verify'));

      assert.equal(await baseCommand([mine, '--update'], out), 0);
      const t = fs.readFileSync(mine, 'utf8');
      assert.ok(t.includes('deploy/web2') && t.includes('-f acme.yaml'));
      assert.equal(await baseCommand([mine], out), 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
