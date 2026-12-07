/**
 * `md-runbook run <file.md>`: run a runbook outside VS Code and write its outputs into the file.
 * Exit code 0 when every step passed (or was skipped), 1 when a step failed or could not run,
 * 2 for a usage error, 3 when the run passed but the run report its signed runbook requires
 * could not be sent (report.ts).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { estimateRunbook, formatEstimate, renderReport, withoutEstimate } from '@md-runbook/core';
import { LintProblem, formatProblem, lintRunbook } from '@md-runbook/core/lint';
import { callEstimateSeconds, matchRunbooks, runbookReader } from '@md-runbook/core/node';
import { buildTimeline } from '@md-runbook/core/incident';
import { CliOptions, junitReport, markdownSummary, runRunbook } from './run';
import { PinnedBar, canPinBar } from './progressBar';
import { RunUsageError } from './select';
import { notifyConfig, notifyText, runLink, sendNotification } from './notify';
import { findBrowser, htmlToPdf } from './pdf';
import { signCommand, verifyCommand } from './sign';
import { qrCommand } from './qr';
import { auditCommand } from './audit';
import { ProseConfig, fileOptions, globToRegExp, proseConfig, proseRatchet, proseShow, relativeName } from './prose';
import { allowedAddresses, prepareReport, sendCliReport, verifyRunCommand } from './report';
import { publishCommand, unpublishCommand } from './publish';
import { relayConnectCommand } from './relayConnect';
import { baseCommand, deriveCommand } from './base';
import { parseFrontMatter } from '@md-runbook/core/secrets';

declare const MD_RUNBOOK_VERSION: string | undefined;

const USAGE = `Usage: md-runbook run <file.md> [options]
       md-runbook lint <file.md>... [--strict] [--prose-only] [--exclude GLOB]
       md-runbook lint --prose-baseline FILE [--update-baseline] [file.md...]
       md-runbook lint --prose-show GLOB [GLOB…]
       md-runbook estimate <file.md>...                (how long each section takes, by estimate=)
       md-runbook derive <base.md> <new.md>            (a runbook of your own that keeps the link to its base)
       md-runbook base <file.md>... [--update]         (what the base changed since; see md-runbook base --help)
       md-runbook sign <file.md> --key KEY [options]   (see md-runbook sign --help)
       md-runbook verify <file.md> [--allowed-signers FILE]
       md-runbook verify-run <envelope.json> --allowed-runners FILE   (a signed run report)
       md-runbook publish <file.md> --library URL [--path PATH]   (a signed runbook, to a team library)
       md-runbook unpublish <PATH> --library URL      (remove one from a team library)
       md-runbook qr <file.md> [options]               (see md-runbook qr --help)
       md-runbook link <file.md> [options]             (the qr options; prints the link)
       md-runbook audit <gate log>... [options]        (see md-runbook audit --help)
       md-runbook relay-connect --relay URL --name NAME --token-file FILE
                                                       (an ssh ProxyCommand through the relay; see --help)

Runs the bash, pwsh/powershell and cmd blocks of a Markdown runbook in order and writes their
output into the file, as the VS Code extension does. Stops at the first failed step. A runbook
block runs another runbook as one step: as a copy, with the parameters it passes.

Options:
  --check              Run, but don't write the outputs into the file
  --out FILE           Write the runbook with its outputs to FILE instead
  --report FILE.html   Also write the HTML report
  --pdf FILE.pdf       Also write the report as PDF (needs Chrome, Edge or Chromium)
  --browser PATH       Browser for --pdf (default: CHROME_PATH, else one found on this machine)
  --junit FILE.xml     Also write a JUnit report (one test case per step)
  --json FILE.json     Also write the step results as JSON (status, exit, message, output) and
                       the run record (every run, attempt and note in time order)
  --transcript FILE    Also append each step to FILE as it runs: the command, every output line
                       ("| " stdout, "! " stderr), exit code and time (redacted; tail -f it)
  --param NAME=VALUE   Value for \${param:NAME} (repeatable; default: the front matter's)
  --input NAME=VALUE   Value for \${input:NAME} (repeatable; default: environment variable NAME)
  --yes                Run blocks that ask for confirmation in VS Code (risky commands, confirm);
                       without it, a run that has such blocks stops before the first step
  --from N, --to N     Run only steps N to M (the numbers of the "▶ Step N" lines); the others
                       are skipped and keep their outputs
  --section TEXT       Run only the steps under headings that start with TEXT, e.g. "3." or
                       "Rollback" (repeatable; with --from/--to, both must hold)
  --keep-going         Carry on after a failed step
  --teardown           Also run the teardown steps (teardown option) after a run that passed;
                       without it they are listed, not run (you may go on to the next runbook)
  --teardown=always    Run the teardown steps after a failure too (CI that must clean up)
  --setup              With --from/--to/--section: also run the setup steps (setup option), and
                       the ready check first, so a resumed run brings back what is down
  --setup-always       Run the setup steps even when the ready check (ready option) says up
  --no-setup           Run neither the setup steps nor the ready check
  --copy-folder DIR    Where runbook calls (\`\`\`runbook blocks) write the copies of the runbooks
                       they run, relative to each one (default: next to it)
  --allowed-signers FILE
                       Run only as signed: the runbook's signature is good by a key in FILE,
                       nothing changed since signing, parameters, inputs and captured values
                       match their patterns, and the runbooks its calls run are signed and in
                       its repository; else nothing runs (exit 2)
  With --allowed-signers, also as gate.conf would (each for the runbooks its calls run too):
  --signers N          At least N distinct trusted signers (co-signatures)
  --name NAME          The runbook must be signed as NAME (only the runbook named here)
  --revoked FILE       Refuse a manifest whose sha256 is in FILE (one per line)
  --floors FILE        Refuse versions below NAME LOWEST lines in FILE
  --scope SCOPE        Run only runbooks signed for SCOPE (repeatable; * alone = any, also none)
  --fresh-copy         A runbook call that failed before starts a new copy, instead of
                       continuing the one it ran (keeping the steps done there)
  --session            Run all blocks of a shell in one process (like session mode)
  --isolated           One process per block, even with "mode: session" in the front matter
  --timeout SECONDS    Default timeout per block (the front matter and timeout= win)
  --bash PATH          bash to use (e.g. Git Bash on Windows)
  --pwsh PATH          PowerShell to use
  --notify URL         Post a summary to a chat webhook (Slack, Teams Workflows, Discord, Google
                       Chat); better: the environment variable MD_RUNBOOK_NOTIFY_URL
  --notify-on WHEN     failure (default) or always; or MD_RUNBOOK_NOTIFY_ON
  --report-to-allowed ADDRESS
                       Send the run summary to the runbook's report-runs: address when it is
                       ADDRESS (a host, or an address prefix; repeatable, comma-separated; or
                       MD_RUNBOOK_REPORT_ALLOWED). Without it nothing is sent, and a signed
                       runbook that requires its report doesn't run (exit 2). Only names, step
                       results and times are sent: never outputs, values or secrets
  --key KEY            Sign the run summary with this SSH key (namespace md-runbook-run); needed
                       for a signed runbook with report-runs-signed: true
  --quiet              Only print the summary
  --no-progress-bar    In a terminal, print the progress after each step instead of pinning
                       it on the bottom line (pipes and files get neither; TERM=dumb and a
                       CI job's terminal get the lines after each step)
  -h, --help           Show this help
  --version            Show the version

lint checks runbooks without running them (invalid or unknown cell options, \${out:NAME}
without an earlier capture=NAME, undeclared \${param:NAME}, ignored front matter values) and
exits with 1 when it finds an error (with --strict: also a warning). Prose that could be
shorter is listed as info and never fails (prose: strict in the front matter makes it warnings).
  --prose-only         Only the prose checks: for any Markdown file (README.md, docs)
  --prose-baseline FILE
                       Prose only, as a ratchet over the files git tracks (*.md), or the files
                       given: exit 1 when a file reads harder than FILE records, or a file not
                       in FILE has a finding. Run it from the repository root
  --update-baseline    With --prose-baseline: record the numbers in FILE, never raising one
  --prose-show GLOB    Every prose finding of the tracked .md files matching GLOB ('docs/*'); more GLOBs may follow
  --exclude GLOB       Leave these files out (repeatable); also "exclude" in .md-runbook-prose.json

A run report that can't be sent is tried 3 times, then a warning; the exit code is 3 only when
the runbook required it (signed as a whole by a signer of --allowed-signers) and the run passed.

estimate adds up the blocks' estimate= options (e.g. estimate=2m30s): one line per # and ##
section with its time and the blocks without an estimate, then the runbook's total. A run
prints a step's estimate on its "▶ Step N" line, warns when the step took more than twice it,
and in a terminal pins on the bottom line how far the run is and about how long is left
(Step 3/7 · 54% · 1 min left [######......]). With setup or teardown steps, a "Parts:" line
says how long each part takes.

\${secret:NAME} values come from the environment variable NAME and are redacted from output.
On GitHub Actions, a summary table is added to the job summary.
`;

class UsageError extends Error {}

/** A file by its path relative to the folder of `file`, or undefined. */
function readNear(file: string, rel: string): string | undefined {
  try {
    return fs.readFileSync(path.resolve(path.dirname(path.resolve(file)), rel), 'utf8');
  } catch {
    return undefined;
  }
}

/** Write a file, creating its folder first (e.g. a fresh CI temp folder). */
function writeFile(file: string, data: string): void {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, data, 'utf8');
}

export interface ParsedArgs {
  options: Omit<CliOptions, 'env' | 'signal'>;
  /** --report-to-allowed values, as given. */
  reportAllowed: string[];
  /** --key: signs the run summary. */
  key?: string;
  pdf?: string;
  browser?: string;
  notify?: string;
  notifyOn?: string;
  quiet: boolean;
  /** --no-progress-bar: the progress after each step, not pinned on the bottom line. */
  noProgressBar?: boolean;
}

export function parseArgs(argv: readonly string[]): ParsedArgs | 'help' | 'version' {
  const args = [...argv];
  // Only as the first argument: a value such as a parameter `-h` must not turn a run into help.
  if (args.length === 0 || args[0] === '-h' || args[0] === '--help') return 'help';
  if (args[0] === '--version') return 'version';
  if (args[0] !== 'run') throw new UsageError(`unknown command "${args[0]}" (expected run, lint, estimate, sign, verify, verify-run, publish, unpublish, qr, link, audit or relay-connect)`);
  args.shift();
  const o: ParsedArgs['options'] = { file: '', write: true, params: {}, inputs: {}, yes: false, keepGoing: false, shell: {} };
  let pdf: string | undefined;
  let browser: string | undefined;
  let notify: string | undefined;
  let notifyOn: string | undefined;
  let quiet = false;
  let noProgressBar = false;
  const reportAllowed: string[] = [];
  let key: string | undefined;
  const value = (flag: string): string => {
    const v = args.shift();
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    return v;
  };
  const pair = (flag: string, into: Record<string, string>): void => {
    const v = value(flag);
    const eq = v.indexOf('=');
    if (eq <= 0) throw new UsageError(`${flag} expects NAME=VALUE, got "${v}"`);
    into[v.slice(0, eq)] = v.slice(eq + 1);
  };
  while (args.length > 0) {
    const a = args.shift()!;
    switch (a) {
      case '--check': o.write = false; break;
      case '--out': o.out = value(a); break;
      case '--report': o.report = value(a); break;
      case '--pdf': pdf = value(a); break;
      case '--browser': browser = value(a); break;
      case '--notify': notify = value(a); break;
      case '--notify-on': notifyOn = value(a); break;
      case '--junit': o.junit = value(a); break;
      case '--json': o.json = value(a); break;
      case '--transcript': o.transcript = value(a); break;
      case '--param': pair(a, o.params); break;
      case '--input': pair(a, o.inputs); break;
      case '--yes': o.yes = true; break;
      case '--keep-going': o.keepGoing = true; break;
      case '--teardown': o.teardown = 'success'; break;
      case '--teardown=always': o.teardown = 'always'; break;
      case '--setup': o.addSetup = true; break;
      case '--setup-always':
      case '--no-setup': {
        const mode = a === '--no-setup' ? 'never' : 'always';
        if (o.setup && o.setup !== mode) throw new UsageError('--setup-always and --no-setup exclude each other');
        o.setup = mode;
        break;
      }
      case '--from':
      case '--to': {
        const v = value(a);
        if (!/^[1-9]\d*$/.test(v)) throw new UsageError(`${a} expects a step number (1, 2, …), got "${v}"`);
        o[a === '--from' ? 'from' : 'to'] = Number(v);
        break;
      }
      case '--section': {
        const v = value(a);
        if (v.trim() === '') throw new UsageError('--section needs the start of a heading');
        (o.sections ??= []).push(v);
        break;
      }
      case '--session': o.session = true; break;
      case '--isolated': o.session = false; break;
      case '--timeout': {
        const s = Number(value(a));
        if (!Number.isFinite(s) || s < 0) throw new UsageError('--timeout expects seconds (0 = none)');
        o.timeoutSeconds = s;
        break;
      }
      case '--bash': o.shell.bashPath = value(a); break;
      case '--pwsh': o.shell.pwshPath = value(a); break;
      case '--quiet': quiet = true; break;
      case '--no-progress-bar': noProgressBar = true; break;
      case '--copy-folder': o.copyFolder = value(a); break;
      case '--fresh-copy': o.freshCopy = true; break;
      case '--allowed-signers': o.allowedSigners = value(a); break;
      // What a gate's gate.conf would require too (signedRun.ts SignedPolicy).
      case '--signers': {
        const v = value(a);
        if (!/^[1-9][0-9]{0,2}$/.test(v)) throw new UsageError(`--signers expects a number of signers (1, 2, …), got "${v}"`);
        (o.signedPolicy ??= {}).signers = Number(v);
        break;
      }
      case '--name': (o.signedPolicy ??= {}).name = value(a); break;
      case '--revoked': (o.signedPolicy ??= {}).revoked = value(a); break;
      case '--floors': (o.signedPolicy ??= {}).floors = value(a); break;
      case '--scope': ((o.signedPolicy ??= {}).scopes ??= []).push(...value(a).split(/[ \t,]+/).filter(Boolean)); break;
      case '--report-to-allowed': reportAllowed.push(value(a)); break;
      case '--key': key = value(a); break;
      default:
        if (a.startsWith('-')) throw new UsageError(`unknown option ${a}`);
        if (o.file) throw new UsageError(`only one runbook per run (got "${o.file}" and "${a}")`);
        o.file = a;
    }
  }
  if (!o.file) throw new UsageError('missing the runbook file');
  if (o.signedPolicy && !o.allowedSigners) throw new UsageError('--signers, --name, --revoked, --floors and --scope check a signed run: add --allowed-signers FILE');
  if (o.from !== undefined && o.to !== undefined && o.from > o.to) throw new UsageError(`--from ${o.from} is after --to ${o.to}`);
  return { options: o, reportAllowed, ...(key ? { key } : {}), ...(pdf ? { pdf } : {}), ...(browser ? { browser } : {}), ...(notify ? { notify } : {}), ...(notifyOn ? { notifyOn } : {}), quiet, ...(noProgressBar ? { noProgressBar } : {}) };
}

const isProse = (p: LintProblem): boolean => p.code?.startsWith('prose-') === true;

/**
 * `md-runbook lint`: print the problems of each file; 1 if any is an error (or, strict, a warning).
 * Prose findings are info: listed, counted apart, never failing (a runbook's `prose: strict` makes
 * them warnings). --prose-only: only the prose findings (for any Markdown file, not only
 * runbooks). --prose-baseline FILE: the prose ratchet; --prose-show GLOB: every prose finding
 * (cli/prose.ts).
 */
export function lint(argv: readonly string[], out: (line: string) => void = (l) => void process.stdout.write(l + '\n')): number {
  const files: string[] = [];
  const excludeFlags: string[] = [];
  let baseline: string | undefined;
  let show: string | undefined;
  let problem: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string | undefined => {
      const v = argv[++i];
      if (v === undefined) problem ??= `${a} needs a value`;
      return v;
    };
    if (a === '--prose-baseline') baseline = value();
    else if (a === '--prose-show') show = value();
    else if (a === '--exclude') {
      const v = value();
      if (v !== undefined) excludeFlags.push(v);
    } else if (['--strict', '--prose-only', '--update-baseline'].includes(a)) continue;
    else if (a.startsWith('-')) problem ??= `unknown option ${a}`;
    else files.push(a);
  }
  const update = argv.includes('--update-baseline');
  if (update && baseline === undefined) problem ??= '--update-baseline needs --prose-baseline FILE';
  if (!problem && files.length === 0 && baseline === undefined && show === undefined) problem = 'missing the runbook file(s)';
  if (problem) {
    process.stderr.write(`md-runbook: ${problem}\n\n${USAGE}`);
    return 2;
  }
  let config: ProseConfig;
  try {
    config = proseConfig(excludeFlags);
  } catch (e) {
    out(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  // --prose-show 'docs/*' README.md: the further arguments are patterns too.
  if (show !== undefined) return proseShow([show, ...files], config, out);
  if (baseline !== undefined) {
    const summary = process.env.GITHUB_STEP_SUMMARY;
    return proseRatchet({ baseline, update, files, config, out, ...(summary ? { summary } : {}) });
  }
  const strict = argv.includes('--strict');
  const proseOnly = argv.includes('--prose-only');
  // On GitHub Actions, also annotations: they show on the file in pull requests.
  const annotate = process.env.GITHUB_ACTIONS === 'true';
  const skip = config.exclude.map(globToRegExp);
  const checked = files.filter((f) => !skip.some((r) => r.test(f.split(path.sep).join('/'))));
  let failed = false;
  let count = 0;
  let notes = 0;
  /** Info that isn't prose (an empty call body): never failing either. */
  let hints = 0;
  for (const file of checked) {
    if (!fs.existsSync(file)) {
      out(`${file}: error: no such file`);
      failed = true;
      continue;
    }
    for (const p of lintRunbook(fs.readFileSync(file, 'utf8'), { readRunbook: runbookReader(file), matchRunbooks: (glob) => matchRunbooks(file, glob), prose: fileOptions(config, relativeName(file)) })) {
      if (proseOnly && !isProse(p)) continue;
      out(formatProblem(file, p));
      if (annotate) out(`::${p.severity === 'info' ? 'notice' : p.severity} file=${file},line=${p.line + 1}::${p.message.replace(/\r?\n/g, ' ')}`);
      if (p.severity === 'info') {
        if (isProse(p)) notes++;
        else hints++;
        continue;
      }
      count++;
      if (p.severity === 'error' || strict) failed = true;
    }
  }
  const prose = notes > 0 ? `, ${notes} prose note${notes === 1 ? '' : 's'}` : '';
  const other = hints > 0 ? `, ${hints} note${hints === 1 ? '' : 's'}` : '';
  out(`${failed ? '✗' : '✓'} ${checked.length} file${checked.length === 1 ? '' : 's'} checked, ${count} problem${count === 1 ? '' : 's'}${other}${prose}`);
  return failed ? 1 : 0;
}

/**
 * `md-runbook estimate`: the sum of the blocks' estimate= per `#`/`##` section and in all, with
 * the blocks that have none; 1 for a missing file.
 */
export function estimate(argv: readonly string[], out: (line: string) => void = (l) => void process.stdout.write(l + '\n')): number {
  const unknown = argv.find((f) => f.startsWith('-'));
  if (unknown || argv.length === 0) {
    process.stderr.write(`md-runbook: ${unknown ? `unknown option ${unknown}` : 'missing the runbook file(s)'}\n\n${USAGE}`);
    return 2;
  }
  let failed = false;
  argv.forEach((file, n) => {
    if (n > 0) out('');
    if (!fs.existsSync(file)) {
      out(`${file}: error: no such file`);
      failed = true;
      return;
    }
    const s = estimateRunbook(fs.readFileSync(file, 'utf8'), undefined, (info, source) => callEstimateSeconds(file, info, source));
    const time = (seconds: number, blocks: number, without: number): string =>
      blocks === 0 ? '–' : `${without === blocks ? '?' : formatEstimate(seconds)}${without > 0 ? ` (${withoutEstimate(without)})` : ''}`;
    const rows = s.sections.map((x) => [x.level === 0 ? '(before the first heading)' : `${'#'.repeat(x.level)} ${x.heading}`, time(x.seconds, x.blocks, x.unestimated)] as const);
    const width = Math.min(60, Math.max(0, ...rows.map(([h]) => h.length)));
    out(file);
    for (const [h, t] of rows) out(`  ${h.length > width ? h.slice(0, width - 1) + '…' : h.padEnd(width)}  ${t}`);
    out(`  Total: ${time(s.totalSeconds, s.blocks, s.unestimated)} for ${s.blocks} block${s.blocks === 1 ? '' : 's'}`);
    const { setup, teardown } = s.parts;
    if (setup.blocks > 0 || teardown.blocks > 0) {
      const body = { seconds: s.totalSeconds - setup.seconds - teardown.seconds, blocks: s.blocks - setup.blocks - teardown.blocks, unestimated: s.unestimated - setup.unestimated - teardown.unestimated };
      out(
        `  Parts: ${[
          ...(setup.blocks > 0 ? [`setup ${time(setup.seconds, setup.blocks, setup.unestimated)}${s.guarded ? ' (skipped when already up)' : ''}`] : []),
          `runbook ${time(body.seconds, body.blocks, body.unestimated)}`,
          ...(teardown.blocks > 0 ? [`teardown ${time(teardown.seconds, teardown.blocks, teardown.unestimated)} (offered)`] : []),
        ].join(' · ')}`,
      );
    }
  });
  return failed ? 1 : 0;
}

export async function main(argv: readonly string[]): Promise<number> {
  if (argv[0] === 'lint') return lint(argv.slice(1));
  if (argv[0] === 'estimate') return estimate(argv.slice(1));
  if (argv[0] === 'derive') return deriveCommand(argv.slice(1));
  if (argv[0] === 'base') return baseCommand(argv.slice(1));
  if (argv[0] === 'sign') return signCommand(argv.slice(1));
  if (argv[0] === 'verify') return verifyCommand(argv.slice(1));
  if (argv[0] === 'verify-run') return verifyRunCommand(argv.slice(1));
  if (argv[0] === 'publish') return publishCommand(argv.slice(1));
  if (argv[0] === 'unpublish') return unpublishCommand(argv.slice(1));
  if (argv[0] === 'qr') return qrCommand(argv.slice(1));
  if (argv[0] === 'link') return qrCommand(argv.slice(1), undefined, true);
  if (argv[0] === 'audit') return auditCommand(argv.slice(1));
  if (argv[0] === 'relay-connect') return relayConnectCommand(argv.slice(1));
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    process.stderr.write(`md-runbook: ${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (parsed === 'help') return void process.stdout.write(USAGE), 0;
  if (parsed === 'version') return void process.stdout.write(`${typeof MD_RUNBOOK_VERSION === 'string' ? MD_RUNBOOK_VERSION : 'dev'}\n`), 0;

  const { options, quiet } = parsed;
  if (!fs.existsSync(options.file)) {
    process.stderr.write(`md-runbook: no such file: ${options.file}\n`);
    return 2;
  }
  // Checked before the run, so a typo doesn't surface only after a long runbook.
  const notify = notifyConfig(parsed.notify ?? process.env.MD_RUNBOOK_NOTIFY_URL, parsed.notifyOn ?? process.env.MD_RUNBOOK_NOTIFY_ON);
  if (typeof notify === 'string') {
    process.stderr.write(`md-runbook: ${notify}\n`);
    return 2;
  }
  // The cells don't need the webhook: keep it out of their environment, and redact it.
  delete process.env.MD_RUNBOOK_NOTIFY_URL;
  const send = async (text: string): Promise<void> => {
    if (!notify) return;
    try {
      await sendNotification(notify.url, text);
    } catch (e) {
      // A failed notification doesn't change the result of the run.
      process.stderr.write(`md-runbook: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  };
  // The run report (report-runs: in the front matter): checked before anything runs.
  const original = fs.readFileSync(options.file, 'utf8');
  const reportOptions = { allowed: allowedAddresses(parsed.reportAllowed, process.env), ...(parsed.key ? { key: parsed.key } : {}), ...(options.allowedSigners ? { allowedSigners: options.allowedSigners } : {}) };
  const report = await prepareReport(original, reportOptions, (l) => void (quiet || process.stdout.write(l + '\n')));
  if (typeof report === 'string') {
    process.stderr.write(`md-runbook: not run: ${report}\n`);
    return 2;
  }
  const startedAt = Date.now();
  const abort = new AbortController();
  // In a terminal, the progress pinned on the bottom line (like apt); a CI log keeps plain lines.
  const terminal = process.stdout.isTTY === true && !quiet;
  const pinned = terminal && !parsed.noProgressBar && canPinBar(process.stdout, process.env) ? new PinnedBar(process.stdout) : undefined;
  // The bar stops with the first Ctrl+C, also before the first step: its own SIGINT listener,
  // added later, would otherwise catch the second Ctrl+C, which then no longer ends the process.
  const onSignal = (): void => {
    pinned?.stop();
    abort.abort();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let summary: Awaited<ReturnType<typeof runRunbook>>;
  try {
    summary = await runRunbook(
      { ...options, env: process.env, signal: abort.signal, progress: terminal && !pinned, ...(pinned ? { pinned } : {}), ...(notify ? { extraSecrets: [notify.url] } : {}) },
      {
        // The step's output: the pinned line is drawn between its escape sequences only.
        out: (t) => {
          if (quiet) return;
          process.stdout.write(t);
          pinned?.output(t);
        },
        log: (l) => void (quiet || process.stdout.write(l + '\n')),
      },
    );
  } catch (e) {
    pinned?.stop();
    if (e instanceof RunUsageError) {
      // Found before the first step: nothing ran, like any other usage error.
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.stderr.write(`md-runbook: ${e.message}\n`);
      return 2;
    }
    // A run that breaks still raises the alarm.
    await send(`✗ ${path.basename(options.file)}: the run stopped with an error${runLink(process.env) ? `\n${runLink(process.env)}` : ''}`);
    throw e;
  }
  pinned?.stop();
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);

  const file = path.basename(options.file);
  const target = options.out ?? options.file;
  if (options.write) writeFile(target, summary.text);
  const html = (): string =>
    renderReport(summary.text, { generatedAt: new Date(), fallbackTitle: file, redact: summary.redact, readCall: (copy) => readNear(options.file, copy) });
  if (options.report) writeFile(options.report, html());
  if (options.junit) writeFile(options.junit, junitReport(file, summary.steps, summary.manual));
  // record: the run timeline and its summary (core/incident.ts), for audit tools and postmortems.
  if (options.json) {
    const setup = summary.setup ? { setup: summary.setup } : {};
    writeFile(options.json, JSON.stringify({ file, ok: summary.ok, ...setup, steps: summary.steps, manual: summary.manual, record: buildTimeline(summary.text) }, null, 2) + '\n');
  }
  const ghSummary = process.env.GITHUB_STEP_SUMMARY;
  if (ghSummary) fs.appendFileSync(ghSummary, markdownSummary(file, summary.steps, summary.manual) + '\n');
  let pdfFailed = false;
  if (parsed.pdf) {
    const browser = findBrowser(parsed.browser ?? process.env.CHROME_PATH);
    if (!browser) {
      process.stderr.write('md-runbook: --pdf needs Chrome, Edge or Chromium; none was found (use --browser PATH or CHROME_PATH)\n');
      pdfFailed = true;
    } else {
      try {
        fs.mkdirSync(path.dirname(path.resolve(parsed.pdf)), { recursive: true });
        await htmlToPdf(html(), parsed.pdf, browser);
      } catch (e) {
        process.stderr.write(`md-runbook: PDF export failed: ${e instanceof Error ? e.message : String(e)}\n`);
        pdfFailed = true;
      }
    }
  }

  if (notify && (notify.on === 'always' || !summary.ok)) await send(notifyText(file, summary, runLink(process.env)));
  // The run summary: names, step results and times, never outputs or values (the parameters only for ALERT…).
  const defaults = Object.fromEntries((parseFrontMatter(original)?.params ?? []).flatMap((p) => (p.default !== undefined ? [[p.name, p.default]] : [])));
  const reported = report
    ? await sendCliReport(
        report,
        { file: options.file, text: original, started: startedAt, ended: Date.now(), steps: summary.steps, manual: summary.manual, params: { ...defaults, ...options.params } },
        reportOptions,
        process.env,
        (l) => void process.stderr.write(`md-runbook: ${l}\n`),
      )
    : true;

  const count = (s: string): number => summary.steps.filter((x) => x.status === s).length;
  const parts = [`${count('passed')} passed`, `${count('failed')} failed`];
  if (count('skipped')) parts.push(`${count('skipped')} skipped`);
  if (count('not run')) parts.push(`${count('not run')} not run`);
  // How long the steps that ran took, against their estimates (when they have any).
  const ran = summary.steps.filter((s) => s.status === 'passed' || s.status === 'failed');
  const estimated = ran.reduce((t, s) => t + (s.estimateSeconds ?? 0), 0);
  const unestimated = ran.filter((s) => s.estimateSeconds === undefined).length;
  const took =
    estimated > 0
      ? ` · took ${formatEstimate(ran.reduce((t, s) => t + s.durationMs, 0) / 1000)}, estimated ${formatEstimate(estimated)}` +
        (unestimated > 0 ? ` (${unestimated} step${unestimated === 1 ? '' : 's'} without an estimate)` : '')
      : '';
  process.stdout.write(
    `\n${summary.ok ? '✓' : '✗'} ${file}: ${summary.steps.length} step${summary.steps.length === 1 ? '' : 's'}, ${parts.join(', ')}${took}` +
      `${options.write ? ` · outputs written to ${target}` : ''}\n`,
  );
  if (!(summary.ok && !pdfFailed)) return 1;
  // Required, and not sent: the run passed, but a server can't know it did.
  return !reported && report?.plan.required ? 3 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e: unknown) => {
      process.stderr.write(`md-runbook: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
