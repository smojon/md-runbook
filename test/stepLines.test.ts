/**
 * The step lines (core/stepLines.ts): first the cases of the sister project's
 * tests/test_block_leads.py, so both find the same, then when a runbook is checked, the lint
 * markers and the command line's ratchet.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { lintRunbook } from '@md-runbook/core/lint';
import { StepOptions, checkStepLines } from '@md-runbook/core/stepLines';
import { checkLines } from '@md-runbook/core/cellOptions';
import { lint } from '../src/cli/main';
import { fileOptions, proseConfig } from '../src/cli/prose';

delete process.env.GITHUB_STEP_SUMMARY;

const block = (code = 'kubectl get pods', fence = 'bash estimate=5s'): string => `\`\`\`${fence}\n${code}\n\`\`\`\n`;
const always: StepOptions = { always: true };
const messages = (text: string, options: StepOptions = always): string[] => checkStepLines(text, options).map((f) => f.message);
const NO_LEAD = 'No ↓ line above this block: say what it does (↓ **List the pods.**)';
const NO_SEE = 'Text after a block: start it with ↑ **You see:**';

describe('step lines: the sister project’s cases', () => {
  it('passes a block with its line and its output', () => {
    assert.deepEqual(messages(`Why.\n\n↓ **List the pods.**\n\n${block()}\n↑ **You see:** the pods.\n\nThen more.\n`), []);
  });

  it('reads Windows line endings', () => {
    assert.deepEqual(messages(`↓ **List the pods.**\n\n${block()}`.replace(/\n/g, '\r\n')), []);
  });

  for (const above of ['', "Only the cluster's own exist:\n\n", '# A heading\n\n', '- a list:\n\n', '![a picture](x.svg)\n\n']) {
    it(`finds a block without its line: ${JSON.stringify(above)}`, () => {
      assert.deepEqual(messages(above + block()), [NO_LEAD]);
    });
  }

  it('wants the line right above the block', () => {
    assert.deepEqual(messages(`↓ **List the pods.**\n\nThey run in \`nevis\`.\n\n${block()}`), [NO_LEAD]);
  });

  it('wants two lines for two blocks, the second on its fence line', () => {
    const found = checkStepLines(`↓ **List the pods.**\n\n${block()}\n${block('kubectl get nodes')}`, always);
    assert.deepEqual(
      found.map((f) => [f.line, f.message]),
      [[6, NO_LEAD]],
    );
  });

  it('takes a pair of os= blocks as one step', () => {
    const pair = block('dir', 'pwsh os=windows') + '\n' + block('ls', 'bash os=macos,linux');
    assert.deepEqual(messages(`↓ **List the files.**\n\n${pair}`), []);
  });

  it('wants a line for a runbook call, none for a yaml block', () => {
    assert.deepEqual(messages(block('# Runs lab.md', 'runbook src=lab.md teardown')), [NO_LEAD]);
    assert.deepEqual(messages(block('a: 1', 'yaml')), []);
  });

  it('takes a block inside an example as no block', () => {
    assert.deepEqual(messages(`\`\`\`\`markdown\n${block()}\`\`\`\`\n`), []);
  });

  it('wants a verb first', () => {
    assert.deepEqual(messages(`↓ **Only the cluster's own namespaces exist.**\n\n${block()}`), ['Start the ↓ line with a verb ("Only" is not in the list)']);
  });

  it('wants 20 words at most, a code span counting as one', () => {
    const words = Array(19).fill('word').join(' ');
    assert.deepEqual(messages(`↓ **Show ${words}.**\n\n${block()}`), []);
    assert.deepEqual(messages(`↓ **Show ${words} more.**\n\n${block()}`), ['21 words in the ↓ line, at most 20']);
    assert.deepEqual(messages(`↓ **Show \`${words} ${words}\` now.**\n\n${block()}`), []);
    assert.deepEqual(messages(`↓ **Show ${words.slice(5)} [a long link text](x.md).**\n\n${block()}`), []);
  });

  for (const code of [
    'kubectl -n nevis delete pod a',
    'kubectl --context x apply -f a.yaml',
    'helm --kube-context x install a b',
    'git -c http.proxy= push http://x main',
    'uv run ka4 down --purge -y',
    'curl -X DELETE http://x',
    'terraform -chdir=a apply -auto-approve',
  ]) {
    it(`doesn't let a block that changes something say Show: ${code}`, () => {
      assert.deepEqual(messages(`↓ **Show it.**\n\n${block(code)}`), ['The ↓ line says "Show", but the block changes something']);
      assert.deepEqual(messages(`↓ **Replace it.**\n\n${block(code)}`), []);
    });
  }

  for (const code of [
    'kubectl get pods',
    'kubectl apply --dry-run=server -f a.yaml',
    'kubectl auth can-i delete pods',
    'kubectl -n argocd annotate applications --all argocd.argoproj.io/refresh=normal --overwrite',
    'git clone -q http://x',
  ]) {
    it(`lets a block that changes nothing say Show: ${code}`, () => {
      assert.deepEqual(messages(`↓ **Show it.**\n\n${block(code)}`), []);
    });
  }

  it('wants text after a block to say whose it is', () => {
    const found = checkStepLines(`↓ **List the pods.**\n\n${block()}\nNevisAuth comes next.\n`, always);
    assert.deepEqual(
      found.map((f) => [f.line, f.message]),
      [[6, NO_SEE]],
    );
  });

  for (const after of ['## 2. Next', '- [ ] Open it.', '> 🔑 **Key point** · x', '<!-- a comment -->', '*⏱ About 5 s*', '↓ **List the nodes.**\n\n' + block('kubectl get nodes')]) {
    it(`lets this follow a block: ${JSON.stringify(after.split('\n')[0])}`, () => {
      assert.deepEqual(messages(`↓ **List the pods.**\n\n${block()}\n${after}\n`), []);
    });
  }

  it('takes the output shown below a block as its own', () => {
    assert.deepEqual(messages(`↓ **List the pods.**\n\n${block()}\n${block('a  Running', 'text')}`), []);
  });

  it("doesn't read the output md-runbook wrote as text of the runbook", () => {
    const output = '<!-- md-runbook:output start exit=0 -->\n```text\na\n```\n<!-- md-runbook:output end -->\n';
    const text = (o: string): string => `↓ **List the pods.**\n\n${block()}${o}\nNevisAuth comes next.\n`;
    assert.deepEqual(messages(text(output)), [NO_SEE]);
    assert.deepEqual(messages(text('')), [NO_SEE]);
  });
});

describe('step lines: when and how', () => {
  it('checks a runbook once it has a ↓ line, or always', () => {
    assert.deepEqual(messages(block(), {}), []);
    assert.deepEqual(messages(`↓ **List the pods.**\n\n${block()}\n${block()}`, {}), [NO_LEAD]);
    // A ↓ line in an example is no step line of this file.
    assert.deepEqual(messages(`\`\`\`\`markdown\n↓ **List the pods.**\n\n${block()}\`\`\`\`\n\n${block()}`, {}), []);
  });

  it('wants one bold text', () => {
    assert.deepEqual(messages(`↓ List the pods.\n\n${block()}`), ['The ↓ line is one bold text: ↓ **List the pods.**']);
  });

  it('takes the lists and the limit of the repository', () => {
    assert.deepEqual(messages(`↓ **Inspect the pods.**\n\n${block()}`, { always: true, verbs: ['inspect'] }), []);
    assert.deepEqual(messages(`↓ **List the pods.**\n\n${block()}`, { always: true, verbs: ['inspect'] }), []);
    assert.deepEqual(messages(`↓ **List the pods now.**\n\n${block()}`, { always: true, words: 3 }), ['4 words in the ↓ line, at most 3']);
  });

  it('marks the block, or the line, in the editor', () => {
    const text = `---\ntitle: T\n---\n↓ **Only pods.**\n\n${block()}\n${block()}\nAfter.\n`;
    const found = lintRunbook(text).filter((p) => p.code === 'prose-step');
    assert.deepEqual(
      found.map((p) => [p.line, p.severity, p.cell?.index]),
      [
        [3, 'info', 0],
        [9, 'info', 2],
        [13, 'info', 3],
      ],
    );
    assert.equal(lintRunbook('---\nprose: strict\n---\n' + text.slice(text.indexOf('↓'))).filter((p) => p.code === 'prose-step')[0]?.severity, 'warning');
    assert.deepEqual(
      lintRunbook('---\nprose: off\n---\n' + text.slice(text.indexOf('↓'))).filter((p) => p.code === 'prose-step'),
      [],
    );
  });
});

describe('step lines: the command line', () => {
  const inDir = (files: Record<string, string>, f: (dir: string) => void): void => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdrb-steps-'));
    const cwd = process.cwd();
    try {
      for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), text);
      }
      process.chdir(dir);
      f(dir);
    } finally {
      process.chdir(cwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it('reads "steps" in .md-runbook-prose.json', () => {
    inDir({ '.md-runbook-prose.json': '{"steps": {"files": ["runbooks/**"], "words": 12, "verbs": ["inspect"]}}' }, () => {
      const c = proseConfig([]);
      assert.deepEqual(c.options.steps, { words: 12, verbs: ['inspect'] });
      assert.deepEqual(fileOptions(c, 'runbooks/a.runbook.md').steps, { words: 12, verbs: ['inspect'], always: true });
      assert.deepEqual(fileOptions(c, 'README.md').steps, { words: 12, verbs: ['inspect'] });
    });
    inDir({ '.md-runbook-prose.json': '{"steps": false}' }, () => assert.equal(fileOptions(proseConfig([]), 'a.md').steps, false));
    inDir({ '.md-runbook-prose.json': '{"steps": true}' }, () => assert.deepEqual(fileOptions(proseConfig([]), 'a.md').steps, { always: true }));
    inDir({ '.md-runbook-prose.json': '{"steps": {"file": []}}' }, () => assert.throws(() => proseConfig([]), /unknown "steps" key "file"/));
    inDir({ '.md-runbook-prose.json': '{"steps": {"words": 0}}' }, () => assert.throws(() => proseConfig([]), /"steps.words" must be a positive whole number/));
  });

  it('holds a runbook to its record, under "steps"', () => {
    const files = { '.md-runbook-prose.json': '{"steps": {"files": ["runbooks/**"]}}', 'runbooks/a.runbook.md': block(), 'docs/b.md': block() };
    inDir(files, () => {
      const out: string[] = [];
      const say = (l: string): void => void out.push(l);
      assert.equal(lint(['--prose-baseline', 'base.json', 'runbooks/a.runbook.md', 'docs/b.md'], say), 2); // no record yet
      assert.equal(lint(['--prose-baseline', 'base.json', '--update-baseline', 'runbooks/a.runbook.md', 'docs/b.md'], say), 0);
      assert.match(fs.readFileSync('base.json', 'utf8'), /"runbooks\/a\.runbook\.md": \{[^}]*"steps": 1/);
      assert.doesNotMatch(fs.readFileSync('base.json', 'utf8'), /docs\/b\.md/);
      fs.writeFileSync('runbooks/a.runbook.md', block() + '\n' + block());
      out.length = 0;
      assert.equal(lint(['--prose-baseline', 'base.json', 'runbooks/a.runbook.md'], say), 1);
      assert.ok(out.some((l) => l.includes('2 ↓ or ↑ lines missing or wrong (was 1)')), out.join('\n'));
      assert.ok(out.some((l) => l.startsWith('runbooks/a.runbook.md:1: No ↓ line')), out.join('\n'));
    });
  });
});

describe('what a block checks, shown next to it (checkLines)', () => {
  it('says each check, patterns as written', () => {
    assert.deepEqual(checkLines('bash expect=/"outcome":"signed_in"/ expect-not="pod error" expect-exit=3'), [
      'Expects /"outcome":"signed_in"/',
      'Must not show "pod error"',
      'Exit 3 counts as success',
    ]);
    assert.deepEqual(checkLines('bash expect=/running/im'), ['Expects /running/im']);
    assert.deepEqual(checkLines('bash capture=POD timeout=5s'), []);
    assert.deepEqual(checkLines('bash'), []);
  });
});
