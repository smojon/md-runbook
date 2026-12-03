import { strict as assert } from 'assert';
import { describe, it } from 'node:test';

import { renderReport } from '@md-runbook/core/report';
import { shortLabel, stepHistoryKey, stepLabel, stepTitles } from '@md-runbook/core/estimate';
import { cellJoins, leadOf, leadText, stepLeads } from '@md-runbook/core/lead';
import { parse } from '@md-runbook/core';

const leads = (text: string) =>
  stepLeads(parse(text).cells.map((c) => ({ kind: c.kind, text: c.value, os: c.meta.kind === 'code' && /os=(\w+)/.test(c.meta.info) ? [/os=(\w+)/.exec(c.meta.info)![1] as 'linux'] : undefined })));

describe('the ↓ line above a block', () => {
  it('as plain text: no ↓, no bold, no final period, code and links as their text', () => {
    assert.equal(leadText("↓ **List the cluster's namespaces.**"), "List the cluster's namespaces");
    assert.equal(leadText('↓ **Restart `argocd-server` with [Helm](https://helm.sh/docs).**'), 'Restart argocd-server with Helm');
    assert.equal(leadText('↓ **Set `a_b_c` and `**x**`.**'), 'Set a_b_c and **x**');
    assert.equal(leadText('↓ **Delete *every* pod of my_app_name**.'), 'Delete every pod of my_app_name');
    assert.equal(leadText('↓ **Wait...**'), 'Wait...');
    for (const no of ['↓', '↓ Not bold.', '↓ **Part** of it.', '↓**No space.**', '↓\uFE0E **Selector.**', '\u{1F447} **Hand.**', '↓ ****', '↓ *****', '↓ **A** and **B**']) assert.equal(leadText(no), undefined, no);
    assert.equal(leadText('Text ↓'), undefined);
  });

  it('cut at 120 characters, with invisible and reordering characters made visible', () => {
    assert.equal(leadText(`↓ **${'a'.repeat(200)}**`), `${'a'.repeat(120)}…`);
    assert.equal(leadText('↓ **a\u202Eb**'), 'a\\u{202e}b');
  });

  it('only the last paragraph, on its own, right above the fence', () => {
    assert.equal(leadOf('Text.\n\n↓ **One\nover two lines.**\n\n'), 'One over two lines');
    assert.equal(leadOf('↓ **One.**\n\nText between.'), undefined);
    assert.equal(leadOf('Text\n↓ **One.**'), undefined);
    assert.equal(leadOf('# Title\n↓ **One.**'), 'One');
    assert.equal(leadOf('```text\n↓ **One.**\n```'), undefined);
    assert.equal(leadOf('    ↓ **One.**'), undefined);
    assert.equal(leadOf('<!--\n\n↓ **One.**\n-->'), undefined);
  });

  it('adjacent os= blocks share it; output and history between do not matter', () => {
    const f = (info: string) => '```bash' + info + '\necho\n```\n\n';
    assert.deepEqual(leads('↓ **A.**\n\n' + f(' os=linux') + f(' os=macos') + f('')), [undefined, 'A', 'A', undefined]);
    assert.deepEqual(leads('---\ntitle: x\n---\n\n↓ **A.**\n\n' + f('')), [undefined, 'A']);
    assert.deepEqual(leads(f('') + '↓ **B.**\r\n\r\n' + f('')), [undefined, undefined, 'B']);
  });

  it('names the step after name= and before the heading; never its identity', () => {
    const cells = [
      { kind: 'markup' as const, text: '## Restart\n\n↓ **Restart the API.**' },
      { kind: 'code' as const, text: 'systemctl restart api', info: 'bash' },
    ];
    const t = stepTitles(cells)[1]!;
    assert.deepEqual(t, { lead: 'Restart the API', heading: 'Restart' });
    assert.equal(stepLabel('bash', 'x', 'bash', t), 'Restart the API');
    assert.equal(stepLabel('bash name=Go', 'x', 'bash', t), 'Go');
    assert.equal(stepLabel('runbook src=a.md section=S', '', 'runbook', t), 'Restart the API');
    assert.equal(stepHistoryKey('bash', 'x'), stepHistoryKey('bash', 'x'));
    const long = 'Reset Rancher Desktop, everything in it is deleted';
    assert.equal(shortLabel(long, { lead: long }).length, 40);
    assert.equal(shortLabel(long, {}), long, 'a name= is never cut');
  });

  it('drawn as one with: the block below a ↓ line, its os= alternatives, the ↑ line after it', () => {
    const md = (text: string) => ({ kind: 'markup' as const, text });
    const code = (os?: 'linux' | 'macos') => ({ kind: 'code' as const, text: 'x', ...(os ? { os: [os] } : {}) });
    const sides = (cells: Parameters<typeof cellJoins>[0]) => cellJoins(cells).map((j) => (j.above ? 'a' : '') + (j.below ? 'b' : ''));
    assert.deepEqual(sides([md('Text\n\n↓ **A.**'), code(), md('↑ **You see:** x\n\n↓ **B.**'), code(), md('End')]), ['b', 'ab', 'ab', 'a', '']);
    assert.deepEqual(sides([md('↓ **A.**'), code('linux'), code('macos'), md('↑ **You see:** x')]), ['b', 'ab', 'ab', 'a']);
    assert.deepEqual(sides([md('↓ plain'), code(), md('↑ plain'), code('linux'), code('macos')]), ['', '', '', '', '']);
  });

  it('the report lists it instead of the first command', () => {
    const html = renderReport('# R\n\n↓ **List `a` <b>.**\n\n```bash\necho hello\n```\n', { generatedAt: new Date() });
    assert.match(html, /<td>List a &lt;b&gt;<\/td>/);
  });

  it('takes time linear in the text', () => {
    for (const s of ['[', '*', '`', '**a', '_a', '](', ' ', '↓ ']) {
      const start = Date.now();
      leadOf('↓ **' + s.repeat(200_000) + '**');
      leadOf('↓ '.repeat(200_000));
      leadOf('↓ **' + s.repeat(Math.floor(1900 / s.length)) + '**');
      assert.ok(Date.now() - start < 1500, `${JSON.stringify(s)} took ${Date.now() - start} ms`);
    }
  });
});
