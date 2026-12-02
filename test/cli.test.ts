/** The command-line runner: argument parsing, reports, and a real run with bash (skipped without it). */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { ShellSettings } from '@md-runbook/core';
import { nodeShellEnv, resolveShell } from '@md-runbook/core/node';
import { parseArgs } from '../src/cli/main';
import { browserCandidates, findBrowser } from '../src/cli/pdf';
import { StepResult, junitReport, markdownSummary, runRunbook } from '../src/cli/run';

const settings: ShellSettings = { bashPath: process.env.MD_RUNBOOK_BASH };
const hasBash = resolveShell('bash', settings, nodeShellEnv()).ok;

describe('cli: arguments', () => {
  it('parses run options', () => {
    const p = parseArgs(['run', 'x.md', '--check', '--param', 'HOST=a=b', '--input', 'N=1', '--yes', '--keep-going', '--session', '--timeout', '30', '--pdf', 'r.pdf', '--junit', 'j.xml']);
    assert.ok(typeof p === 'object');
    assert.equal(p.options.file, 'x.md');
    assert.equal(p.options.write, false);
    assert.deepEqual(p.options.params, { HOST: 'a=b' });
    assert.deepEqual(p.options.inputs, { N: '1' });
    assert.equal(p.options.yes, true);
    assert.equal(p.options.keepGoing, true);
    assert.equal(p.options.session, true);
    assert.equal(p.options.timeoutSeconds, 30);
    assert.equal(p.pdf, 'r.pdf');
    assert.equal(p.options.junit, 'j.xml');
    const j = parseArgs(['run', 'x.md', '--json', 'r.json']);
    assert.ok(typeof j === 'object' && j.options.json === 'r.json');
  });

  it('parses the signed run policy, only with --allowed-signers', () => {
    const p = parseArgs(['run', 'x.md', '--allowed-signers', 'a', '--signers', '2', '--name', 'ops/x', '--revoked', 'r', '--floors', 'f', '--scope', 'web', '--scope', 'db,eu']);
    assert.ok(typeof p === 'object');
    assert.deepEqual(p.options.signedPolicy, { signers: 2, name: 'ops/x', revoked: 'r', floors: 'f', scopes: ['web', 'db', 'eu'] });
    assert.throws(() => parseArgs(['run', 'x.md', '--name', 'ops/x']), /add --allowed-signers FILE/);
    assert.throws(() => parseArgs(['run', 'x.md', '--allowed-signers', 'a', '--signers', '0']), /--signers expects a number/);
  });

  it('help, version and usage errors', () => {
    assert.equal(parseArgs([]), 'help');
    assert.equal(parseArgs(['--help']), 'help');
    assert.equal(parseArgs(['--version']), 'version');
    assert.throws(() => parseArgs(['go', 'x.md']), /unknown command/);
    assert.throws(() => parseArgs(['run']), /missing the runbook/);
    assert.throws(() => parseArgs(['run', 'x.md', '--param', 'NOEQUALS']), /NAME=VALUE/);
    assert.throws(() => parseArgs(['run', 'x.md', '--nope']), /unknown option/);
  });
});

describe('cli: argument safety', () => {
  it('-h, --help and --version only count as the first argument', () => {
    assert.throws(() => parseArgs(['run', 'x.md', '--param', '-h']), /NAME=VALUE/);
    assert.throws(() => parseArgs(['run', '--help']), /unknown option/);
    assert.throws(() => parseArgs(['run', 'x.md', '-h']), /unknown option/);
  });
});

describe('cli: reports', () => {
  const steps: StepResult[] = [
    { step: 1, line: 3, language: 'bash', title: 'echo <a>', status: 'passed', exit: '0', durationMs: 1200, output: 'a\n' },
    { step: 2, line: 7, language: 'bash', title: 'false | x', status: 'failed', exit: '1', durationMs: 10, message: 'exit 1', output: 'bad & worse\n' },
    { step: 3, line: 9, language: 'pwsh', title: 'Get-Date', status: 'skipped', exit: 'skipped', durationMs: 0, output: '' },
  ];

  it('JUnit XML escapes text and marks failures and skips', () => {
    const x = junitReport('r.md', steps);
    assert.match(x, /<testsuite name="r.md" tests="3" failures="1" skipped="1"/);
    assert.match(x, /name="Step 1: echo &lt;a&gt;" time="1.200"><\/testcase>/);
    assert.match(x, /<failure message="exit 1">bad &amp; worse\n<\/failure>/);
    assert.match(x, /<skipped message="skipped"\/>/);
  });

  it('Markdown summary escapes pipes', () => {
    const md = markdownSummary('r.md', steps);
    assert.match(md, /^### r.md: 1\/3 steps passed/);
    assert.match(md, /`false \\| x`/);
  });

  it('a 👇 line is the label people read; the JUnit name keeps the title', () => {
    const s: StepResult = { ...steps[0]!, label: 'Say a | b' };
    assert.ok(markdownSummary('r.md', [s]).includes('| Say a \\| b |'));
    assert.match(junitReport('r.md', [s]), /name="Step 1: echo &lt;a&gt;"/);
  });
});

describe('cli: PDF browser lookup', () => {
  it('lists the usual locations per platform and prefers an explicit path', () => {
    const win = browserCandidates({ platform: 'win32', env: { ProgramFiles: 'C:\\PF' }, exists: () => false, which: () => undefined });
    assert.ok(win.includes('C:\\PF\\Microsoft\\Edge\\Application\\msedge.exe'));
    const linux = browserCandidates({ platform: 'linux', env: {}, exists: () => true, which: (c) => (c === 'chromium' ? '/usr/bin/chromium' : undefined) });
    assert.deepEqual(linux, ['/usr/bin/chromium']);
    assert.equal(findBrowser('/my/chrome', { platform: 'linux', env: {}, exists: () => false, which: () => undefined }), '/my/chrome');
    assert.equal(findBrowser(undefined, { platform: 'darwin', env: {}, exists: () => false, which: () => undefined }), undefined);
  });
});

describe('cli: running a runbook', { skip: !hasBash && 'bash not installed' }, () => {
  const run = async (md: string, extra: Partial<Parameters<typeof runRunbook>[0]> = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdrb-cli-'));
    const file = path.join(dir, 'r.md');
    fs.writeFileSync(file, md);
    const lines: string[] = [];
    try {
      const r = await runRunbook(
        { file, write: true, params: {}, inputs: {}, yes: false, keepGoing: false, shell: settings, env: { ...process.env, CLI_TOKEN: 'tok-cli-12345' }, ...extra },
        { out: (t) => lines.push(t), log: (l) => lines.push(l + '\n') },
      );
      return { ...r, printed: lines.join('') };
    } finally {
      // A session's shell (mode: session) may still be in the folder for a moment on Windows.
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  };

  it('runs blocks, writes output blocks, resolves placeholders and redacts secrets', async () => {
    const r = await run(
      '---\nparams:\n- WHO: world\n---\n\n```bash capture=GREETING\necho "hello ${param:WHO}"\n```\n\n```bash expect="hello world"\necho "${out:GREETING} ${secret:CLI_TOKEN}"\n```\n',
    );
    assert.equal(r.ok, true, r.printed);
    assert.deepEqual(r.steps.map((s) => s.status), ['passed', 'passed']);
    assert.match(r.text, /<!-- md-runbook:output start exit=0 /);
    assert.match(r.text, /hello world \[REDACTED\]/);
    assert.doesNotMatch(r.text + r.printed, /tok-cli-12345/);
  });

  it('a 👇 line adds `label` and is printed; `title` stays the first command', async () => {
    const r = await run('👇 **Say hello.**\n\n```bash\necho hi\n```\n\n```bash\necho plain\n```\n');
    assert.deepEqual(r.steps.map((s) => [s.title, s.label]), [['echo hi', 'Say hello'], ['echo plain', undefined]]);
    assert.match(r.printed, /▶ Step 1 [^\n]* · Say hello\n/);
    await assert.rejects(run('👇 **List the files.**\n\n```bash\nrm -rf ./nothing-here-x\n```\n'), /List the files \(rm -rf \.\/nothing-here-x\): risky command/);
  });

  it('expect= and expect-not= compare with ${out:NAME} and ${param:NAME} values (issue #21)', async () => {
    const r = await run(
      '---\nparams:\n  - WORD: hello\n---\n\n# Probe\n\n## 1. capture\n\n```bash capture=GREETING\necho hello\n```\n\n' +
        '## 2. expect with out\n\n```bash expect="${out:GREETING}"\necho hello\n```\n\n' +
        '## 3. expect with param\n\n```bash expect="${param:WORD}" expect-not=/^${param:WORD}x$/m\necho hello\n```\n\n' +
        '## 4. a different value\n\n```bash expect="${param:WORD}"\necho bye\n```\n',
      { keepGoing: true },
    );
    assert.deepEqual(r.steps.map((s) => s.status), ['passed', 'passed', 'passed', 'failed'], r.printed);
    assert.match(r.printed, /check failed: the output does not contain "hello"/);
    assert.doesNotMatch(r.printed, /\$\{(out|param):/);
  });

  it('kube-context: ${param:NAME} takes the parameter, records it, and refuses a value that is no context name (issue #22)', async () => {
    const md = '---\nparams:\n  - CTX\nkube-context: ${param:CTX}\n---\n\n```bash\necho hi\n```\n';
    const missing = await run(md);
    assert.equal(missing.steps[0]?.status, 'not run');
    assert.match(missing.printed, /\$\{param:CTX\}: pass --param CTX=… \(it has no default\)/);
    const bad = await run(md, { params: { CTX: 'lab; touch pwned' } });
    assert.match(bad.printed, /kube-context \$\{param:CTX\} is "lab; touch pwned", which is not a Kubernetes context name: nothing ran/);
    // Whether kubectl is here or not, the step is for lab: the header and the record say so.
    const lab = await run(md, { params: { CTX: 'lab' } });
    assert.match(lab.printed, /▶ Step 1 · r\.md:7 · bash · Kubernetes context lab\n/);
    assert.match(lab.text, /<!-- md-runbook:output start [^>]*kube-context=lab/);
  });

  it('appends every step to the transcript as it runs, redacted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdrb-cli-tx-'));
    const transcript = path.join(dir, 'r.transcript.log');
    try {
      const r = await run(
        '# Run\n\n## 1. Hello\n\n```bash name="Say hello"\necho "hi ${secret:CLI_TOKEN}"\necho oops >&2\n```\n\n```bash retry=2 every=0s expect="never"\necho try\n```\n',
        { transcript, keepGoing: true },
      );
      assert.equal(r.ok, false);
      const t = fs.readFileSync(transcript, 'utf8');
      assert.match(t, /^===== \S+ · r\.md:5 · Step 1 · 1\. Hello · Say hello\n\$ echo "hi /m);
      assert.match(t, /^\| hi \[REDACTED\]\n! oops\n===== exit=0 · /m);
      assert.match(t, /^! \[md-runbook\] attempt 1\/2 failed \(the output does not contain "never"\)/m);
      assert.match(t, /^----- attempt 2\/2 · /m);
      assert.match(t, /^===== exit=0 · \S+ · check failed · attempt 2\/2\n\n$/m);
      assert.doesNotMatch(t, /tok-cli-12345/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts environment secrets from every step, holds back secret captures, survives bad placeholders', async () => {
    const md = [
      '```bash', 'echo "early $CLI_TOKEN"', '```', '',
      '```bash', 'echo ${secret:CLI_TOKEN}', '```', '',
      '```bash capture-secret=TOK', 'echo tok-held-98765', '```', '',
      '```bash', 'echo ${input:X} ${param:X}', '```', '',
    ].join('\n');
    const r = await run(
      md,
      { keepGoing: true, extraSecrets: ['https://hooks.example/SECRET-URL'] },
    );
    assert.doesNotMatch(r.text + r.printed, /tok-cli-12345/, 'the env secret is redacted in the step before its reference');
    assert.doesNotMatch(r.printed, /tok-held-98765/, 'a secret capture is not printed before it is known');
    assert.equal(r.steps[3]!.status, 'not run');
    assert.match(r.steps[3]!.message ?? '', /both input and param/);
    assert.equal(r.redact('x https://hooks.example/SECRET-URL'), 'x [REDACTED]');
  });

  it('never runs a host= block on this machine: skipped, its output untouched', async () => {
    const r = await run('```bash host=web-1\ntouch should-not-exist\necho remote\n```\n\n```bash\necho local\n```\n');
    assert.equal(r.ok, true, r.printed);
    assert.deepEqual(r.steps.map((s) => s.status), ['skipped', 'passed']);
    assert.match(r.steps[0]!.message ?? '', /runs on the host web-1/);
    assert.match(r.printed, /runs on the host web-1 \(md-runbook app\), skipped here/);
    assert.doesNotMatch(r.text, /remote\n<!-- md-runbook:output end/);
    assert.equal((r.text.match(/md-runbook:output start/g) ?? []).length, 1);
  });

  it('runs a kube-context= block only while kubectl says that context, checked in the session shell', async () => {
    // kubectl as a function of the session: an earlier cell switching the context is caught.
    const md = [
      '---', 'mode: session', '---', '',
      '```bash', 'kubectl() { echo "$CTX"; }; CTX=prod-eu', '```', '',
      '```bash kube-context=prod-eu', 'echo on-prod', '```', '',
      '```bash', 'CTX=staging-eu', '```', '',
      '```bash kube-context=prod-eu', 'echo never-on-staging', '```', '',
    ].join('\n');
    const r = await run(md);
    assert.deepEqual(r.steps.map((s) => s.status), ['passed', 'passed', 'passed', 'failed'], r.printed);
    assert.match(r.printed, /on-prod/);
    assert.doesNotMatch(r.printed, /never-on-staging\n/);
    assert.match(r.text, /Kubernetes context prod-eu, and kubectl's current context is staging-eu: nothing ran/);
  });

  it('stops at a failure; risky commands need --yes; missing inputs fail clearly', async () => {
    const failed = await run('```bash\nexit 4\n```\n\n```bash\necho never\n```\n');
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.steps.map((s) => s.status), ['failed', 'not run']);
    // Refused before the first step (cliSelect.test.ts); with --keep-going, declined where it is.
    await assert.rejects(run('```bash\nrm -rf ./nothing-here-x\n```\n'), /needs --yes here; nothing ran/);
    const risky = await run('```bash\nrm -rf ./nothing-here-x\n```\n', { keepGoing: true });
    assert.equal(risky.steps[0]!.status, 'not run');
    assert.match(risky.text, /exit=declined/);
    assert.equal((await run('```bash\nrm -rf ./nothing-here-x\n```\n', { yes: true })).ok, true);
    const input = await run('```bash\necho ${input:NOPE_INPUT}\n```\n');
    assert.match(input.steps[0]!.message ?? '', /--input NOPE_INPUT=/);
    const proposed = await run('```bash proposed by=claude\necho hi\n```\n');
    assert.equal(proposed.steps[0]!.status, 'not run');
  });

  it('takes only one of a parameter\'s choices; risky words in its value need --yes', async () => {
    const md = ['---', 'params:', '  - VERB: get # what to do. One of: get, describe', '---', '', '```bash', 'echo kubectl ${param:VERB} pods', '```', ''].join('\n');
    assert.equal((await run(md, { params: { VERB: 'describe' } })).ok, true);
    await assert.rejects(run(md, { params: { VERB: 'delete' } }), /\$\{param:VERB\} is "delete", not one of its choices: get, describe\nnothing ran/);
    // A default that isn't a choice either.
    const bad = await run(md.replace('VERB: get', 'VERB: remove'));
    assert.equal(bad.steps[0]!.status, 'not run');
    assert.match(bad.steps[0]!.message ?? '', /not one of its choices/);
    // Matched with the values filled in: `kubectl ${param:VERB}` with VERB=delete asks.
    const free = ['---', 'params:', '  - VERB: get', '---', '', '```bash', 'echo kubectl ${param:VERB} pods/x', '```', ''].join('\n');
    assert.equal((await run(free)).ok, true);
    await assert.rejects(run(free, { params: { VERB: 'delete' } }), /needs --yes here; nothing ran:[\s\S]*risky command “delete”/);
    const declined = await run(free, { params: { VERB: 'delete' }, keepGoing: true });
    assert.match(declined.text, /exit=declined/);
    assert.equal((await run(free, { params: { VERB: 'delete' }, yes: true })).ok, true);
  });
});
