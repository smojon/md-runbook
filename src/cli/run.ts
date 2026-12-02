/**
 * Run a runbook outside VS Code (CI, scheduled checks, servers): the same parser, shells, cell
 * options, checks, redaction and output format as the extension, with no prompts. What needs a
 * person in VS Code fails clearly here instead: a missing `${input:}`, a risky command without
 * `--yes`, a proposed or assistant-written cell. What is known before the first step (a bad
 * --from/--to/--section, a capture left out, cells that need --yes) is a RunUsageError.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_PATTERNS,
  ExecuteResult,
  LineBuffer,
  WriteOptions,
  createRedactor,
  exitLabel,
  formatEstimate,
  formatLeft,
  formatRunbookEstimate,
  isOverEstimate,
  runbookEstimate,
  runProgressLine,
  unnumberedStep,
  terminalBarWidth,
  formatDurationAttr,
  formatLocalIso,
  isCodeMeta,
  isSuccess,
  loadedOutputEntry,
  nextHistory,
  locateCodeCells,
  outputSummary,
  parse,
  setCellOutput,
  shellKindForLanguage,
} from '@md-runbook/core';
import { callEstimateSeconds, callTarget, executeCell, fileSha256, relativeToCaller, samePath, writeCallCopy } from '@md-runbook/core/node';
import { callAttrs, callChainProblem, callFromAttrs, callOutputText, callRefs, checkCall, fillRefs, formatCallSteps, isCallLanguage, isDynamicSrc, parseCall, recordValues, srcValueProblem } from '@md-runbook/core/call';
import { ProgressCell, checklist, computeProgress, stepState } from '@md-runbook/core/progress';
import { KubeContextMode } from '@md-runbook/core/kubeContext';
import type { ShellSettings } from '@md-runbook/core';
import { cellRefs, parseCellOptions } from '@md-runbook/core/cellOptions';
import { checkKubeContext, kubeContextParam, resolveKubeContext, wantedKubeContext } from '@md-runbook/core/kubeContext';
import { KubeconfigPins, runbookEnv, withRunbookEnv } from '@md-runbook/core/node/runbookEnv';
import { CheckOutcome, evaluateChecks, hasChecks, resolveChecks } from '@md-runbook/core/checks';
import { DEFAULT_CONFIRM_PATTERNS, compileConfirmPatterns, confirmationFor } from '@md-runbook/core/confirm';
import { currentOs, osGroups, osLabel, stepNumbers } from '@md-runbook/core/os';
import { proposalOf } from '@md-runbook/core/proposal';
import { REDACTED } from '@md-runbook/core/redact';
import { VarRef, choiceProblem, fillShown, findRefs, parseFrontMatter, rewriteRefs } from '@md-runbook/core/secrets';
import { inSections, sectionHeadings } from '@md-runbook/core/sections';
import { historySizeFor, runnerAttrs } from '@md-runbook/core/incident';
import { SessionPool } from '@md-runbook/core/node/session';
import { recordCallCopy, resumableCopy } from '@md-runbook/core/node/callCopyRecord';
import { TranscriptFile } from '@md-runbook/core/node/transcript';
import { TranscriptEntry, transcriptNote } from '@md-runbook/core/transcript';
import { ManualStep, PlannedBlock, RunUsageError, formatSteps, headingsOf, missingCaptures, selectManual, selectSteps, selectionLabel } from './select';
import { taskItems } from '@md-runbook/core';
import { RunbookPart, partOf, runbookParts } from '@md-runbook/core/parts';
import { runbookTitle } from '@md-runbook/core/title';
import { SignedPolicy, checkSignedRun, insideRoot, repositoryRoot, signedValueProblem } from './signedRun';
import { signedStatus } from '@md-runbook/core/signing';
import { stepLeads } from '@md-runbook/core/lead';
import { LINE_RE } from '@md-runbook/core/lines';

export interface CliOptions {
  file: string;
  /** Write the outputs into the runbook (or `out`); false for --check. */
  write: boolean;
  out?: string;
  report?: string;
  junit?: string;
  /** Also write the step results as JSON (for scripts). */
  json?: string;
  /** Also append every step to this transcript as it runs (core/transcript.ts). */
  transcript?: string;
  /** Values for `${param:NAME}` (else the front matter default). */
  params: Record<string, string>;
  /** Values for `${input:NAME}` (else the environment variable NAME). */
  inputs: Record<string, string>;
  /** Run cells that would ask for a confirmation in VS Code (risky commands, `confirm`). */
  yes: boolean;
  /** Carry on after a failed step. */
  keepGoing: boolean;
  /** Only steps from..to (the numbers of the `▶ Step N` lines), inclusive. */
  from?: number;
  to?: number;
  /** Only the steps under headings starting with one of these (with from/to: both must hold). */
  sections?: string[];
  /** undefined: the front matter's `mode:`, else isolated. */
  session?: boolean;
  /** Default timeout; the front matter and cell options win. */
  timeoutSeconds?: number;
  shell: ShellSettings;
  /** Where `${secret:NAME}` and `${input:NAME}` values come from (process.env). */
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** More values to redact everywhere (e.g. the notification URL). */
  extraSecrets?: string[];
  /** After each step, the run's progress by the blocks' estimates (a terminal, not a CI log). */
  progress?: boolean;
  /** The run's progress pinned on the terminal's bottom line instead (progressBar.ts). */
  pinned?: { show(read: () => { text: string; fraction: number }): void };
  /** Where runbook calls write the copies of the runbooks they run (relative to each one; default: next to it). */
  copyFolder?: string;
  /** A failed call run again starts a fresh copy, instead of continuing the one it ran. */
  freshCopy?: boolean;
  /** For a runbook run by a call: the files calling it, the first the one run (cycles, depth). */
  callers?: string[];
  /** For a runbook run by a call: "5." before its step numbers. */
  stepPrefix?: string;
  /**
   * Run only as signed (signedRun.ts): the runbook's signature must be good by a key in this
   * allowed signers file, and the runbooks its calls run too.
   */
  allowedSigners?: string;
  /** For a signed run: what a gate's gate.conf would require too (--signers, --name, --revoked, --floors, --scope). */
  signedPolicy?: SignedPolicy;
  /** For a signed run: the repository the runbooks it calls must be in (default: the runbook's). */
  signedRoot?: string;
  /** Pass over blocks whose output says they are done or skipped (a call continuing its copy). */
  skipDone?: boolean;
  /** The file's text as already checked (a call copy that is continued): used, not read again. */
  text?: string;
  /** For a runbook run by a call that names no kube-context: the caller's (resolved) and its mode. */
  inheritKubeContext?: { context: string; mode?: KubeContextMode };
  /** Setup steps (core/parts.ts): `auto` (the default: skipped when the ready check passes), `always` or `never`. */
  setup?: 'auto' | 'always' | 'never';
  /** --setup: a selection (--from, --to, --section) also runs the setup steps and the ready check. */
  addSetup?: boolean;
  /** Teardown steps: `no` (the default: not run, only listed), `success` (after a run that passed) or `always`. */
  teardown?: 'no' | 'success' | 'always';
  /** Run by a setup call: the ready check guards every selected step (what is called is the setup). */
  readyFirst?: boolean;
}

export type StepStatus = 'passed' | 'failed' | 'skipped' | 'not run';

export interface StepResult {
  step: number;
  /** 1-based line of the opening fence. */
  line: number;
  language: string;
  /** The block's `name=`, else its first line: stays the same when a 👇 line is reworded. */
  title: string;
  /** The block's `name=`, else its 👇 line; absent without either. For people to read. */
  label?: string;
  status: StepStatus;
  exit: string;
  durationMs: number;
  /** estimate= in seconds (absent when the block has none). */
  estimateSeconds?: number;
  /** Why it failed or was not run. */
  message?: string;
  output: string;
  /** A runbook call: the runbook run (relative to this file), its copy, and its steps. */
  call?: { runbook: string; copy: string; sha256: string; steps: StepResult[]; manual: ManualStep[] };
  /** In a runbook with setup or teardown steps: the step's part (`ready`: the ready check). */
  part?: RunbookPart;
}

export interface RunSummary {
  steps: StepResult[];
  /** The manual steps (task-list items) of the part run, ticked or not (their text redacted). */
  manual: ManualStep[];
  /**
   * In a runbook with setup or teardown steps: whether the ready checks said up (undefined: none
   * ran), and how long the setup steps that ran took.
   */
  setup?: { ready?: boolean; seconds: number };
  /** The runbook with the new outputs. */
  text: string;
  ok: boolean;
  /** The run's redaction (patterns and every secret seen), for the reports. */
  redact: (text: string) => string;
}

export interface CliIO {
  /** Live output of the cells (already redacted). */
  out(text: string): void;
  /** Progress lines (▶ step, ✓ exit 0, …). */
  log(line: string): void;
}

const MIN_SECRET = 4;
const sleep = (ms: number, signal?: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const t = setTimeout(() => resolve(true), ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve(false)), { once: true });
  });

export async function runRunbook(o: CliOptions, io: CliIO): Promise<RunSummary> {
  const original = o.text ?? fs.readFileSync(o.file, 'utf8');
  // A signed run: refused before anything runs unless all of it is as signed (the text that runs).
  const signedRoot = o.allowedSigners ? (o.signedRoot ?? repositoryRoot(o.file)) : undefined;
  if (o.allowedSigners && signedRoot) {
    // --name is the runbook's named on the command line, not the ones its calls run.
    const policy = o.signedPolicy && o.callers ? { ...o.signedPolicy, name: undefined } : o.signedPolicy;
    const check = await checkSignedRun(o.file, o.params, o.allowedSigners, signedRoot, { text: original, ...(policy ? { policy } : {}) });
    if (check.problems.length > 0) throw new RunUsageError(`not run as signed (--allowed-signers ${o.allowedSigners}); nothing ran:\n${check.problems.map((p) => `  ${p}`).join('\n')}`);
    io.log(`✓ signed${check.signer ? ` by ${check.signer}` : ''}, unchanged, parameters as signed`);
  }
  // A signed run: every value a signed block gets is checked against its signed pattern, as the
  // gate checks them: inputs and captured values too, not only parameters (review, 2026-11-28).
  const signedPatterns = signedRoot ? (signedStatus(original)?.manifest.patterns ?? {}) : undefined;
  const signedProblem = (ref: VarRef, value: string): string | undefined =>
    signedPatterns && ref.kind !== 'secret' ? signedValueProblem(signedPatterns, ref, value) : undefined;
  const fileName = path.basename(o.file);
  const mdDir = path.dirname(path.resolve(o.file));
  const parsedFm = parseFrontMatter(original);
  // Run by a call that names a cluster, a runbook that names none runs against the caller's.
  const inherit = o.inheritKubeContext;
  const fm =
    inherit && !parsedFm?.kubeContext
      ? { params: [], ...parsedFm, kubeContext: inherit.context, ...(inherit.mode && !parsedFm?.kubeContextMode ? { kubeContextMode: inherit.mode } : {}) }
      : parsedFm;
  // A parameter with choices ("One of: a, b") takes only one of them: --param, a call, a link.
  const offChoice = Object.entries(o.params).flatMap(([k, v]) => choiceProblem(fm?.params.find((p) => p.name === k), v) ?? []);
  if (offChoice.length > 0) throw new RunUsageError(`${offChoice.join('\n')}\nnothing ran`);
  const baseCwd = fm?.cwd ? path.resolve(mdDir, fm.cwd) : mdDir;
  const session = o.session ?? fm?.mode === 'session';
  const pins = new KubeconfigPins();

  // Redaction: the default patterns, plus every secret value seen (exact match).
  const known = new Set<string>();
  const patterns = createRedactor(DEFAULT_PATTERNS);
  const redact = (s: string): string => {
    let out = patterns.redact(s);
    for (const v of [...known].sort((a, b) => b.length - a.length)) out = out.split(v).join(REDACTED);
    return out;
  };
  const addSecret = (v: string): void => void (v.length >= MIN_SECRET && known.add(v));
  const writeOpts: WriteOptions = { persistOutputs: true, maxOutputLines: 2000, stripAnsi: true, redact };
  const { regexes } = compileConfirmPatterns(DEFAULT_CONFIRM_PATTERNS);
  /** A value given on the command line (a parameter, its default, an input); never a secret's. */
  const givenValue = (ref: VarRef): { value: string; secret: boolean } | undefined => {
    const value = ref.kind === 'param' ? (o.params[ref.name] ?? fm?.params.find((p) => p.name === ref.name)?.default) : ref.kind === 'input' ? (o.inputs[ref.name] ?? o.env[ref.name]) : undefined;
    return value === undefined ? undefined : { value, secret: ref.secret };
  };
  /** What the block asks before it runs: risky words in it as written, or with its values filled in. */
  const confirmationOf = (source: string, confirm: boolean, value: (ref: VarRef) => { value: string; secret: boolean } | undefined): string | undefined => {
    const filled = confirmationFor(fillShown(source, value), 'patterns', regexes, confirm ? true : undefined);
    return filled === undefined || filled === '' ? (confirmationFor(source, 'patterns', regexes, confirm ? true : undefined) ?? filled) : filled;
  };
  const captures = new Map<string, { value: string; secret: boolean }>();

  let text = original;
  const doc = parse(original);
  const locs = locateCodeCells(doc);
  for (const v of o.extraSecrets ?? []) addSecret(v);
  // Every secret the runbook uses is known before the first step: a step that prints the
  // environment (env, set -x) before the step that references it must not show it either.
  for (const loc of locs) {
    const call = isCallLanguage(loc.language);
    if (!shellKindForLanguage(loc.language) && !call) continue;
    let refs: ReturnType<typeof findRefs> = [];
    try {
      refs = call ? callRefs(parseCall(loc.info, loc.source)) : findRefs(loc.source);
    } catch {
      continue; // reported when the step runs
    }
    for (const ref of refs) {
      if (!ref.secret) continue;
      const v = ref.kind === 'secret' ? o.env[ref.name] : ref.kind === 'input' ? (o.inputs[ref.name] ?? o.env[ref.name]) : undefined;
      if (v !== undefined) addSecret(v);
    }
  }

  const osCells = doc.cells.map((c) => (c.kind === 'code' ? { kind: 'code' as const, os: parseCellOptions(c.meta.kind === 'code' ? c.meta.info : '').os } : { kind: 'markup' as const }));
  const slots = osGroups(osCells);
  const activeGroups = new Set(slots.filter((s) => s?.active).map((s) => s!.group));
  // The numbers of Export Report and the run record; --from/--to mean these.
  const numberOf = stepNumbers(osCells);
  const numbers = locs.map((loc) => numberOf[loc.cellIndex]!);
  /** The steps' 👇 lines, per cell. */
  const leads = stepLeads(doc.cells.map((c, i) => ({ kind: c.kind, text: c.value, os: osCells[i]!.os })));
  /** What a person reads for block `i`: its `name=`, else its 👇 line. */
  const nameOf = (i: number): string | undefined => parseCellOptions(locs[i]!.info).name ?? leads[locs[i]!.cellIndex];

  // Checked before the first step: what is known now must not stop a long run halfway.
  const selection = { ...(o.from !== undefined ? { from: o.from } : {}), ...(o.to !== undefined ? { to: o.to } : {}), ...(o.sections?.length ? { sections: o.sections } : {}) };
  // Manual steps (task-list items): nothing runs them, but the run lists those not ticked.
  const lines = original.split(LINE_RE);
  const manualAll: (ManualStep & { after: number })[] = taskItems(original).map((t) => {
    let after = -1;
    locs.forEach((l, k) => void (l.line < t.line && (after = k)));
    return { line: t.line, step: after >= 0 ? numbers[after]! : 0, after, text: (lines[t.line] ?? '').replace(/^.*?\[[ xX]\][ \t]*/, '').trim(), ticked: t.checked };
  });
  const selected = selectSteps(original, locs, numbers, selection, manualAll);
  // Setup and teardown (core/parts.ts): the ready check guards the setup steps.
  const rp = runbookParts(locs);
  const readyIdx = rp.ready;
  const partAt = (i: number): RunbookPart => rp.parts[i] ?? 'body';
  const setupMode = o.setup ?? 'auto';
  const teardownMode = o.teardown ?? 'no';
  const guarded = (i: number): boolean =>
    readyIdx !== undefined && i !== readyIdx && setupMode === 'auto' && (o.readyFirst ? true : partAt(i) === 'setup');
  if (selected) {
    // --setup: a resumed run brings the setup back (when the ready check says it is down).
    if (o.addSetup) locs.forEach((_l, i) => void ((partAt(i) === 'setup' || i === readyIdx) && selected.add(numbers[i]!)));
    // A setup call's section= leaves the ready check out: it runs anyway.
    if (o.readyFirst && readyIdx !== undefined) selected.add(numbers[readyIdx]!);
  }
  const manual = selectManual(original, numbers, selection, manualAll) as (ManualStep & { after: number })[];
  const manualShown = new Set<number>();
  /** Log the unticked manual steps after block `k` (-1: before the first). */
  const listManual = (k: number): void => {
    for (const m of manual) {
      if (m.after !== k || m.ticked || manualShown.has(m.line)) continue;
      manualShown.add(m.line);
      io.log(`☐ manual, not ticked · ${fileName}:${m.line + 1} · ${redact(m.text)}`);
    }
  };
  const blocks: PlannedBlock[] = locs.map((loc, i) => {
    const opts = parseCellOptions(loc.info);
    const slot = slots[loc.cellIndex];
    const proposal = proposalOf(loc.info);
    let uses: string[] = [];
    try {
      uses = (isCallLanguage(loc.language) ? callRefs(parseCall(loc.info, loc.source)) : cellRefs(loc.source, loc.info, fm)).filter((r) => r.kind === 'out').map((r) => r.name);
    } catch {
      // reported when the step runs
    }
    const isSelected = !selected || selected.has(numbers[i]!);
    return {
      n: numbers[i]!,
      loc,
      selected: isSelected,
      runs:
        isSelected &&
        (!slot || slot.active) &&
        !opts.host &&
        !opts.skip &&
        opts.errors.length === 0 &&
        proposal.state !== 'proposed' &&
        proposal.by === undefined &&
        !(partAt(i) === 'teardown' && teardownMode === 'no') &&
        !(partAt(i) === 'setup' && setupMode === 'never') &&
        !(i === readyIdx && setupMode !== 'auto'),
      uses,
      captures: (opts.checks?.captures ?? []).map((c) => c.name),
    };
  });
  if (signedPatterns) {
    // Inputs are known before the first step: one that doesn't match stops the run before it starts.
    const bad = new Set<string>();
    for (const b of blocks) {
      if (!b.runs) continue;
      let refs: VarRef[] = [];
      try {
        refs = isCallLanguage(b.loc.language) ? callRefs(parseCall(b.loc.info, b.loc.source)) : shellKindForLanguage(b.loc.language) ? findRefs(b.loc.source) : [];
      } catch {
        continue; // reported when the step runs
      }
      for (const ref of refs) {
        const v = ref.kind === 'input' ? givenValue(ref) : undefined;
        const why = v ? signedProblem(ref, v.value) : undefined;
        if (why) bad.add(`  Step ${b.n} · ${fileName}:${b.loc.line + 1}: ${redact(why)}`);
      }
    }
    if (bad.size > 0) throw new RunUsageError(`not run as signed (--allowed-signers ${o.allowedSigners}); nothing ran:\n${[...bad].join('\n')}`);
  }
  const uncaptured = missingCaptures(blocks, fileName);
  if (uncaptured.length > 0) {
    throw new RunUsageError(`${uncaptured.join('\n')}\nselect the step that captures it too (a run starts without captured values); nothing ran`);
  }
  if (!o.yes && !o.keepGoing) {
    // The same decision as each step's own below, which stays: with --keep-going a declined
    // step doesn't stop the run, so it is reported where it is, like any other failure.
    const declined = blocks.flatMap((b) => {
      if (!b.runs) return [];
      const opts = parseCellOptions(b.loc.info);
      // With the values given (no capture is known yet): `kubectl ${param:VERB}` with VERB=delete asks.
      const match = isCallLanguage(b.loc.language) ? confirmationFor('', 'patterns', regexes, opts.confirm === true ? true : undefined) : confirmationOf(b.loc.source, opts.confirm === true, givenValue);
      if (match === undefined) return [];
      const firstLine = b.loc.source.split(LINE_RE).find((l) => l.trim() !== '')?.trim() ?? '';
      const lead = leads[b.loc.cellIndex];
      return [`  Step ${b.n} · ${fileName}:${b.loc.line + 1} · ${redact(opts.name ?? (lead !== undefined ? `${lead} (${firstLine})` : firstLine))}: ${match === '' ? 'confirm option' : `risky command “${match.trim()}”`}`];
    });
    if (declined.length > 0) {
      const one = declined.length === 1;
      throw new RunUsageError(
        `${one ? 'a step asks' : `${declined.length} steps ask`} for confirmation in VS Code and ${one ? 'needs' : 'need'} --yes here; nothing ran:\n` +
          `${declined.join('\n')}\npass --yes to run ${one ? 'it' : 'them'}`,
      );
    }
  }
  if (selected) {
    io.log(
      selected.size === 0
        ? `No block selected (${selectionLabel(selection)}): manual steps only`
        : `Step${selected.size === 1 ? '' : 's'} ${formatSteps([...selected])} of ${Math.max(0, ...numbers)} (${selectionLabel(selection)})`,
    );
  }
  const notSelected = `not selected (${selectionLabel(selection)})`;

  const pool = session ? new SessionPool() : undefined;
  const transcriptFile = o.transcript ? new TranscriptFile(path.resolve(o.transcript), (e) => io.log(`! the transcript ${o.transcript} can't be written, so it stops: ${e.message}`)) : undefined;
  const pre = o.stepPrefix ?? '';
  const headings = headingsOf(original);
  const sectionAt = (line: number): string | undefined => [...headings].reverse().find((h) => h.line < line)?.text;
  const note = (n: number, title: string, text: string): void => {
    transcriptFile?.append(transcriptNote(new Date(), fileName, `Step ${pre}${n} · ${title}: ${text}`, redact));
    transcriptFile?.flush();
  };
  /** A placeholder's value: from the command line, the environment or an earlier capture, never from prompts. */
  const lookup = (ref: VarRef): { value: string; secret: boolean } | { missing: string } => {
    let value: string | undefined;
    let secret = ref.secret;
    if (ref.kind === 'secret') value = o.env[ref.name];
    else if (ref.kind === 'input') value = o.inputs[ref.name] ?? o.env[ref.name];
    else if (ref.kind === 'param') value = o.params[ref.name] ?? fm?.params.find((p) => p.name === ref.name)?.default;
    else {
      const c = captures.get(ref.name);
      value = c?.value;
      secret = c?.secret ?? false;
    }
    // The default too: one of the choices, or the step doesn't run.
    const off = ref.kind === 'param' && value !== undefined ? choiceProblem(fm?.params.find((p) => p.name === ref.name), value) : undefined;
    if (off) return { missing: off };
    if (value !== undefined) return { value, secret };
    return {
      missing:
        ref.kind === 'secret'
          ? `\${secret:${ref.name}}: set the environment variable ${ref.name}`
          : ref.kind === 'input'
            ? `\${input:${ref.name}}: pass --input ${ref.name}=… or set the environment variable ${ref.name}`
            : ref.kind === 'param'
              ? o.callers
                ? `\${param:${ref.name}}: the runbook call doesn't pass ${ref.name} (${ref.name}=… in its block), and it has no default`
                : `\${param:${ref.name}}: pass --param ${ref.name}=… (it has no default)`
              : `\${out:${ref.name}} has no value yet; run the cell with capture=${ref.name} first`,
    };
  };
  const counted = new Set<number>();
  const steps: StepResult[] = [];
  let stopped = false;
  // The run's progress by estimates: the blocks this run will run, and the ones it has run.
  // A teardown not chosen is listed too: the progress says it is offered.
  const planned = blocks.flatMap((b, i) => (b.runs || (partAt(i) === 'teardown' && b.selected) ? [i] : []));
  // A runbook call's estimate is what it runs (callEstimateSeconds).
  const estimates = locs.map((loc) => (isCallLanguage(loc.language) ? callEstimateSeconds(o.file, loc.info, loc.source) : parseCellOptions(loc.info).estimateSeconds));
  const finished = new Set<number>();
  // The ready check's answer: undefined until it ran.
  let readyUp: boolean | undefined;
  const readyAnswers: boolean[] = [];
  let setupMs = 0;
  const partOfStep = (i: number): { part?: 'setup' | 'teardown' } => {
    const p = partAt(i);
    return p === 'setup' || p === 'teardown' ? { part: p } : {};
  };
  /** By the estimates; the block running (`running`) counts its time so far. */
  const estimateNow = (running?: { i: number; since: number }) =>
    runbookEstimate(
      planned
        .filter((i) => i !== readyIdx)
        .map((i) => ({
          estimateSeconds: estimates[i],
          ...(finished.has(i) ? { state: 'done' as const } : running?.i === i ? { state: 'running' as const, elapsedSeconds: (Date.now() - running.since) / 1000 } : { state: 'pending' as const }),
          ...partOfStep(i),
        })),
      {
        setup: readyIdx === undefined || setupMode !== 'auto' ? 'run' : readyUp === undefined ? 'unchecked' : readyUp ? 'up' : 'run',
        teardown: teardownMode === 'no' ? 'offered' : 'chosen',
      },
    );
  const progressLine = (): string | undefined => {
    const e = estimateNow();
    // The bar as wide as the terminal leaves room for (ASCII: any console shows it); 20 in a log.
    const text = formatRunbookEstimate(e, 0);
    if (text === undefined) return undefined;
    return formatRunbookEstimate(e, terminalBarWidth(process.stdout.isTTY ? process.stdout.columns : undefined, text.length));
  };
  /** Blocks the pinned line was shown for: run in this run (VS Code would have their outputs). */
  const pinnedBefore = new Set<number>();
  /**
   * Where block `i` is, numbered as VS Code and the app number it (core computeProgress):
   * checklist items count; the ready check and a teardown step not run yet don't, and say so.
   * The `▶ Step N` lines keep their numbers: --from and --to, the report and the run record use them.
   */
  const pinnedWhere = (i: number): { step?: number; where?: string; total: number } => {
    const locAt = new Map(locs.map((l, k) => [l.cellIndex, k]));
    const p = computeProgress(
      doc.cells.map((c, ci): ProgressCell => {
        if (c.kind !== 'code') return { kind: 'markup', tasks: checklist(c.value) };
        const k = locAt.get(ci);
        const opts = parseCellOptions(c.meta.kind === 'code' ? c.meta.info : '');
        // The block running has no output yet; one run before it has one; the others, the file's.
        const attrs: Record<string, string> | undefined = k === undefined ? undefined : k === i ? undefined : pinnedBefore.has(k) ? { exit: '0' } : locs[k]!.outputAttrs;
        const slot = slots[ci];
        return {
          kind: 'code',
          exit: attrs?.exit,
          partial: attrs?.lines !== undefined,
          check: attrs?.check,
          ...(slot ? { os: slot } : {}),
          // host= blocks never run here.
          ...(opts.host ? { elsewhere: true } : {}),
          ...(opts.part ? { part: opts.part } : {}),
        };
      }),
    );
    const cell = locs[i]!.cellIndex;
    const step = p.stepOfCell[cell];
    return { ...(step !== undefined ? { step } : { where: unnumberedStep(partOf(locs[i]!.info), cell + 1) }), total: p.total };
  };
  /** The pinned line while block `i` runs: `Step 3/7 · 54% · 1 min left` (core runProgressLine). */
  const pinnedRead = (i: number, since: number): (() => { text: string; fraction: number }) => {
    const at = pinnedWhere(i);
    pinnedBefore.add(i);
    return () => {
      const counted = planned.filter((k) => k !== readyIdx);
      const done = counted.filter((k) => finished.has(k)).length;
      const e = estimateNow({ i, since });
      return runProgressLine({ ...at, estimate: e, open: counted.length - done, percent: true, stepsDone: counted.length ? done / counted.length : 0 });
    };
  };
  // The ready check runs before the steps it guards, wherever it is in the file.
  const order = [...locs.keys()];
  if (readyIdx !== undefined && blocks.some((b, i) => i < readyIdx && b.runs && guarded(i))) {
    order.splice(order.indexOf(readyIdx), 1);
    order.unshift(readyIdx);
  }
  const label = (opts: { name?: string }): string => redact(o.readyFirst ? (runbookTitle(original) ?? fileName) : (opts.name ?? runbookTitle(original) ?? fileName));

  try {
    for (const i of order) {
      const loc = locs[i]!;
      listManual(i - 1);
      const slot = slots[loc.cellIndex];
      if (slot && counted.has(slot.group)) {
        // Another alternative of a step already counted.
        if (!slot.active) continue;
      } else if (slot) counted.add(slot.group);
      const n = numbers[i]!;
      const opts = parseCellOptions(loc.info);
      const part = partAt(i);
      const isReady = i === readyIdx;
      const firstLine = loc.source.split(LINE_RE).find((l) => l.trim() !== '')?.trim() ?? '';
      const result = (status: StepStatus, exit: string, extra: Partial<StepResult> = {}): StepResult => ({
        step: n,
        line: loc.line + 1,
        language: loc.language,
        title: redact(opts.name ?? firstLine),
        ...(nameOf(i) !== undefined ? { label: redact(nameOf(i)!) } : {}),
        status,
        exit,
        durationMs: 0,
        ...(opts.estimateSeconds !== undefined ? { estimateSeconds: opts.estimateSeconds } : {}),
        output: '',
        ...(rp.any ? { part } : {}),
        ...extra,
      });
      const tag = part === 'body' ? '' : part === 'ready' ? ' [ready check]' : ` [${part}]`;
      const where = `Step ${pre}${n}${tag} · ${fileName}:${loc.line + 1} · ${loc.language}`;

      if (slot && !slot.active) {
        // For another OS: not run, output untouched. A group with none for this OS is skipped.
        if (!activeGroups.has(slot.group)) {
          io.log(`– ${where}: for ${osLabel(opts.os ?? [])}, skipped on ${osLabel([currentOs()])}`);
          steps.push(result('skipped', 'skipped', { message: `for ${osLabel(opts.os ?? [])}` }));
        }
        continue;
      }
      if (o.skipDone && blocks[i]!.selected) {
        const a = loc.outputAttrs;
        const state = stepState(a?.exit, a?.lines !== undefined, a?.check);
        if (state === 'done' || state === 'skipped') {
          io.log(`– ${where}: done in an earlier run, kept`);
          steps.push(result('skipped', 'skipped', { message: 'done in an earlier run' }));
          finished.add(i);
          continue;
        }
      }
      if (!blocks[i]!.selected) {
        // Left out by --from/--to/--section: not run, output untouched (a resumed run keeps the earlier ones).
        steps.push(result('skipped', 'skipped', { message: notSelected }));
        continue;
      }
      if (opts.host) {
        // Runs on a remote host from the md-runbook app; the CLI runs cells on this machine.
        io.log(`– ${where}: runs on the host ${opts.host} (md-runbook app), skipped here`);
        steps.push(result('skipped', 'skipped', { message: `runs on the host ${opts.host}` }));
        continue;
      }
      if (isReady && setupMode !== 'auto') {
        const flag = setupMode === 'never' ? '--no-setup' : '--setup-always';
        io.log(`– ${where}: not run (${flag})`);
        steps.push(result('skipped', 'skipped', { message: `not run (${flag})` }));
        continue;
      }
      if (part === 'setup' && setupMode === 'never') {
        io.log(`– ${where}: setup, not run (--no-setup)`);
        steps.push(result('skipped', 'skipped', { message: 'setup, not run (--no-setup)' }));
        continue;
      }
      if (part === 'teardown' && teardownMode === 'no') {
        // Offered, not run: the reader may go straight on to the next runbook. Output untouched.
        io.log(`– ${where}: teardown, not run (--teardown runs it)`);
        steps.push(result('skipped', 'skipped', { message: 'teardown, not chosen (--teardown runs it)' }));
        continue;
      }
      if (stopped && !(part === 'teardown' && teardownMode === 'always')) {
        steps.push(result('not run', 'not run', { message: 'an earlier step failed' }));
        continue;
      }
      if (guarded(i) && readyUp === true) {
        io.log(`– ${where}: already up (the ready check passed), skipped`);
        text =
          setCellOutput(text, loc.cellIndex, { kind: 'new', text: '[md-runbook] skipped: already up (the ready check passed)\n', attrs: { exit: 'skipped', ready: 'up', ran: formatLocalIso(new Date()) } }, writeOpts) ??
          text;
        steps.push(result('skipped', 'skipped', { message: 'already up' }));
        finished.add(i);
        continue;
      }

      const notRun = (message: string, exit = 'not run'): void => {
        io.log(`✗ ${where}: not run: ${message}`);
        note(n, redact(opts.name ?? firstLine), `not run: ${message}`);
        steps.push(result('not run', exit, { message }));
        if (!o.keepGoing) stopped = true;
      };
      if (opts.errors.length > 0) {
        notRun(`invalid cell option ${opts.errors.join('; ')}`, 'error');
        continue;
      }
      const proposal = proposalOf(loc.info);
      if (proposal.state === 'proposed') {
        notRun('proposed by an assistant and not approved; approve it in VS Code first');
        continue;
      }
      if (proposal.by !== undefined) {
        notRun('written by an assistant; such cells only run in VS Code (approval, read-only credentials)');
        continue;
      }
      const kind = shellKindForLanguage(loc.language);
      const isCall = isCallLanguage(loc.language);
      if (!kind && !isCall) continue; // not a shell block
      if (opts.skip) {
        io.log(`– ${where}: skipped (skip option)`);
        text = setCellOutput(text, loc.cellIndex, { kind: 'new', text: '[md-runbook] skipped: skip option\n', attrs: { exit: 'skipped', ran: formatLocalIso(new Date()) } }, writeOpts) ?? text;
        steps.push(result('skipped', 'skipped'));
        continue;
      }
      // `no-confirm` can't switch the safety net off here either.
      const match = isCall
        ? confirmationFor('', 'patterns', regexes, opts.confirm === true ? true : undefined)
        : confirmationOf(loc.source, opts.confirm === true, (ref) => {
            const v = lookup(ref);
            return 'missing' in v ? undefined : v;
          });
      if (match !== undefined && !o.yes) {
        const why = match === '' ? 'this block asks for confirmation (confirm option)' : `risky command “${redact(match.trim())}”`;
        text =
          setCellOutput(text, loc.cellIndex, { kind: 'new', text: `[md-runbook] not confirmed: ${why}; pass --yes to run it\n`, attrs: { exit: 'declined', ran: formatLocalIso(new Date()) } }, writeOpts) ??
          text;
        notRun(`${why}; pass --yes to run it`, 'declined');
        continue;
      }

      if (isCall) {
        // A runbook call: the runbook it names runs as a copy, as one step of this one (core/call.ts).
        const call = parseCall(loc.info, loc.source);
        if (call.problems.length > 0 || call.src === undefined) {
          notRun(call.problems.map((p) => p.message).join('; '), 'error');
          continue;
        }
        let refs: VarRef[];
        try {
          refs = callRefs(call);
        } catch (e) {
          notRun(e instanceof Error ? e.message : String(e), 'error');
          continue;
        }
        const values = new Map<string, { value: string; secret: boolean }>();
        let missing: string | undefined;
        for (const ref of refs) {
          const v = lookup(ref);
          if ('missing' in v) {
            missing = v.missing;
            break;
          }
          const unsigned = signedProblem(ref, v.value);
          if (unsigned) {
            missing = redact(unsigned);
            break;
          }
          values.set(ref.name, v);
          if (v.secret) addSecret(v.value);
        }
        if (missing) {
          notRun(missing, 'error');
          continue;
        }
        const fill = (t: string): string => {
          const r = fillRefs(t, (_kind, name) => values.get(name)?.value);
          return 'text' in r ? r.text : t;
        };
        // A value from a link, an alert or --param names part of a file name, never another path.
        const leaves = isDynamicSrc(call.src) ? srcValueProblem(call.src, fill(call.src)) : undefined;
        if (leaves) {
          notRun(redact(leaves), 'error');
          continue;
        }
        const target = callTarget(o.file, fill(call.src));
        const shown = relativeToCaller(o.file, target);
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          notRun(`src="${redact(call.src)}": no such runbook: ${redact(shown)}`, 'error');
          continue;
        }
        if (signedRoot && !insideRoot(signedRoot, target)) {
          notRun(`${redact(shown)} is outside the repository (${signedRoot}): a signed runbook calls runbooks in its own repository`, 'error');
          continue;
        }
        const callers = o.callers ?? [path.resolve(o.file)];
        const chain = callChainProblem(
          callers.map((p) => path.relative(process.cwd(), p) || p),
          path.relative(process.cwd(), target) || target,
          (a, b) => samePath(a, b),
        );
        if (chain) {
          notRun(chain, 'error');
          continue;
        }
        const childText = fs.readFileSync(target, 'utf8');
        const check = checkCall(call, childText);
        const refusal = [
          ...check.unknown.map((a) => `${shown} has no parameter ${a.name}`),
          ...check.notPassed.map((p) => `${shown} needs \${param:${p}}: pass it in the call (${p}=…), it has no default`),
          ...check.sections,
        ];
        if (refusal.length > 0) {
          notRun(refusal.join('; '), 'error');
          continue;
        }
        const params: Record<string, string> = {};
        for (const a of call.args) params[a.name] = fill(a.value);
        // The cluster: a runbook called runs against the caller's, or names the same one.
        const childFm = parseFrontMatter(childText);
        let inheritKube: CliOptions['inheritKubeContext'];
        try {
          const paramOf = (name: string): string | undefined => o.params[name] ?? fm?.params.find((p) => p.name === name)?.default;
          const mine = resolveKubeContext(wantedKubeContext(opts, fm), paramOf);
          const theirs = resolveKubeContext(childFm?.kubeContext, (name) => params[name] ?? childFm?.params.find((p) => p.name === name)?.default);
          if (mine !== undefined && theirs !== undefined && mine !== theirs) {
            notRun(`${shown} runs against the Kubernetes context ${theirs}, this runbook against ${mine}: nothing ran`, 'error');
            continue;
          }
          if (mine !== undefined && theirs === undefined) inheritKube = { context: mine, ...(fm?.kubeContextMode ? { mode: fm.kubeContextMode } : {}) };
        } catch (e) {
          notRun(e instanceof Error ? e.message : String(e), 'error');
          continue;
        }
        // Run again after a failure: the same copy goes on, keeping the steps done there (and
        // the manual steps ticked in it since).
        let copy: string | undefined;
        /** A continued copy's text, as checked: the run uses it, not the file read again. */
        let copyText: string | undefined;
        let resumed = false;
        const prev = callFromAttrs(loc.outputAttrs);
        if (prev && !o.freshCopy && prev.exit !== undefined && prev.exit !== '0' && prev.exit !== 'skipped') {
          const old = path.resolve(path.dirname(path.resolve(o.file)), prev.copy);
          if (fs.existsSync(old) && samePath(callTarget(o.file, prev.runbook), target)) {
            // The output block is never signed: the copy it names must be one of this runbook, with
            // the front matter a copy gets now, and the outputs a run here wrote (not planted ones).
            const checked = resumableCopy(old, target, { folder: o.copyFolder, signed: signedRoot !== undefined }, recordValues(original));
            if ('text' in checked) {
              copy = old;
              copyText = checked.text;
              resumed = true;
            } else io.log(`  not continuing ${redact(relativeToCaller(o.file, old))}: ${redact(checked.problem)}; a fresh copy runs`);
          }
        }
        copy ??= writeCallCopy(target, original, o.copyFolder);
        const copyShown = relativeToCaller(o.file, copy);
        const title = redact(opts.name ?? firstLine);
        const part = call.sections.length ? ` (section${call.sections.length === 1 ? '' : 's'} ${call.sections.map((t) => JSON.stringify(t)).join(', ')})` : '';
        io.log(`▶ ${where}${nameOf(i) ? ` · ${redact(nameOf(i)!)}` : ''} · ${redact(shown)}${part} · ${resumed ? `continuing ${copyShown} (steps done there are kept)` : `copy ${copyShown}`}`);
        note(n, title, `runs ${redact(shown)}${part} as ${copyShown}`);
        const started = new Date();
        if (o.pinned) o.pinned.show(pinnedRead(i, started.getTime()));
        const ctl = new AbortController();
        const onAbort = (): void => ctl.abort();
        o.signal?.addEventListener('abort', onAbort, { once: true });
        let timedOut = false;
        const timer = opts.timeoutSeconds ? setTimeout(() => ((timedOut = true), ctl.abort()), opts.timeoutSeconds * 1000) : undefined;
        let child: RunSummary | undefined;
        let failure: string | undefined;
        try {
          child = await runRunbook(
            {
              ...o,
              file: copy,
              text: copyText,
              params,
              from: undefined,
              to: undefined,
              skipDone: resumed,
              sections: call.sections.length ? call.sections : undefined,
              session: undefined,
              signal: ctl.signal,
              progress: false,
              // The caller's pinned line goes on counting this step.
              pinned: undefined,
              extraSecrets: [...known],
              callers: [...callers, target],
              stepPrefix: `${pre}${n}.`,
              inheritKubeContext: inheritKube,
              ...(signedRoot ? { signedRoot } : {}),
              // What a call runs is one step: its own setup is guarded as usual, its teardown runs.
              setup: 'auto',
              addSetup: false,
              teardown: teardownMode === 'always' ? 'always' : 'success',
              readyFirst: partAt(i) === 'setup',
            },
            { out: io.out, log: (l) => io.log(`  ${l}`) },
          );
          fs.writeFileSync(copy, child.text, 'utf8');
          // What this run wrote: only a copy as kept here is continued by a run again.
          recordCallCopy(copy, child.text);
          for (const s of child.steps) if (s.status === 'failed' || s.status === 'not run') failure ??= `step ${pre}${n}.${s.step} ${s.status === 'failed' ? 'failed' : 'not run'}: ${s.message ?? s.exit}`;
          const unticked = child.manual.filter((m) => !m.ticked).length;
          if (!child.ok && failure === undefined && unticked > 0) {
            failure = `${unticked} manual step${unticked === 1 ? '' : 's'} not ticked in ${copyShown}, which keeps evidence: tick ${unticked === 1 ? 'it' : 'them'} there and run the call again`;
          }
        } catch (e) {
          failure = e instanceof Error ? e.message : String(e);
        } finally {
          clearTimeout(timer);
          o.signal?.removeEventListener('abort', onAbort);
        }
        if (timedOut) failure = `timed out after ${opts.timeoutSeconds}s; the runbook called was stopped`;
        const ended = new Date();
        const count = (st: StepStatus): number => child?.steps.filter((s) => s.status === st).length ?? 0;
        const r = {
          runbook: shown,
          copy: copyShown,
          sha256: fileSha256(copy),
          done: count('passed'),
          skipped: count('skipped'),
          failed: count('failed'),
          notRun: count('not run'),
          manual: child?.manual.filter((m) => !m.ticked).length ?? 0,
        };
        const ok = child?.ok === true && !timedOut;
        // A setup call whose runbook's ready check passed: already up, nothing else ran.
        const up = ok && partAt(i) === 'setup' && child?.setup?.ready === true;
        if (partAt(i) === 'setup' && child?.setup?.ready !== undefined) readyAnswers.push(child.setup.ready);
        if (partAt(i) === 'setup' && !up) setupMs += Date.now() - started.getTime();
        const outText =
          callOutputText(r, call.sections) + (up ? `[md-runbook] already up: the ready check of ${shown} passed, so its setup was skipped\n` : '') + (failure ? `[md-runbook] ${failure}\n` : '');
        const attrs: Record<string, string> = {
          exit: up ? 'skipped' : ok ? '0' : '1',
          ...(up ? { ready: 'up' } : {}),
          ran: formatLocalIso(started),
          ended: formatLocalIso(ended),
          duration: formatDurationAttr(ended.getTime() - started.getTime()),
          ...(opts.name !== undefined ? { name: opts.name } : {}),
          ...callAttrs(r),
          ...runnerAttrs(text, { by: runner(), on: `${runner()}@${os.hostname()}` }),
        };
        const meta = parse(text).cells[loc.cellIndex]?.meta;
        const previous = isCodeMeta(meta) ? loadedOutputEntry(meta) : undefined;
        const history = previous ? nextHistory(previous, isCodeMeta(meta) ? (meta.history?.entries ?? []) : [], historySizeFor(text, 0)) : [];
        text = setCellOutput(text, loc.cellIndex, { kind: 'new', text: redact(outText), attrs, ...(previous && history.length ? { previous, history } : {}) }, writeOpts) ?? text;
        note(n, title, `${ok ? 'done' : 'failed'}: ${formatCallSteps(r)}${failure ? ` (${redact(failure)})` : ''}`);
        io.log(`${ok ? '✓' : '✗'} Step ${pre}${n} · ${redact(shown)}: ${formatCallSteps(r)}${failure ? ` · ${redact(failure)}` : ''}`);
        finished.add(i);
        steps.push(
          result(up ? 'skipped' : ok ? 'passed' : 'failed', attrs.exit!, {
            durationMs: ended.getTime() - started.getTime(),
            output: redact(outText),
            call: { runbook: shown, copy: copyShown, sha256: r.sha256, steps: child?.steps ?? [], manual: child?.manual ?? [] },
            ...(up ? { message: 'already up' } : ok ? {} : { message: redact(failure ?? 'the runbook called failed') }),
          }),
        );
        if (!ok && !opts.continueOnError && !o.keepGoing) stopped = true;
        if (o.signal?.aborted) stopped = true;
        continue;
      }
      if (!kind) continue;

      // Placeholders: values come from the command line and the environment, never from prompts.
      let env: Record<string, string> = { ...opts.env };
      let missing: string | undefined;
      const secretNames = new Set<string>();
      let refs: ReturnType<typeof findRefs>;
      let codeRefs: number;
      try {
        // The checks' references too (expect="${out:NAME}"), filled in below; only the code's go into the script.
        codeRefs = findRefs(loc.source).length;
        refs = cellRefs(loc.source, loc.info, fm);
      } catch (e) {
        notRun(e instanceof Error ? e.message : String(e), 'error');
        continue;
      }
      // Only the code's values (and a kube-context= parameter) go into the process environment; a
      // value only a check uses (expect="${input:NAME}") stays here. Before, every value went in:
      // in a signed run, one no pattern checked (review, 2026-11-28). The code's values go to the
      // gate in a signed run, so they are checked against their patterns.
      const wantedContext = wantedKubeContext(opts, fm);
      const contextName = kubeContextParam(wantedContext);
      const codeNames = new Set(findRefs(loc.source).map((r) => `${r.kind}:${r.name}`));
      if (contextName !== undefined) codeNames.add(`param:${contextName}`);
      /** Every value the block uses, the checks' too. */
      const values: Record<string, string> = {};
      for (const ref of refs) {
        const v = lookup(ref);
        if ('missing' in v) {
          missing = v.missing;
          break;
        }
        const inCode = codeNames.has(`${ref.kind}:${ref.name}`);
        const unsigned = inCode ? signedProblem(ref, v.value) : undefined;
        if (unsigned) {
          missing = redact(unsigned);
          break;
        }
        values[ref.name] = v.value;
        if (inCode) env[ref.name] = v.value;
        if (v.secret) {
          addSecret(v.value);
          secretNames.add(ref.name);
        }
      }
      if (missing) {
        notRun(missing, 'error');
        continue;
      }
      let checks = opts.checks;
      // kube-context: ${param:NAME}: the parameter's value, recorded with the run (it isn't in the file).
      let kubeContext: string | undefined;
      try {
        if (checks) checks = resolveChecks(checks, values, (n) => secretNames.has(n));
        kubeContext = resolveKubeContext(wantedContext, (n) => values[n]);
      } catch (e) {
        notRun(e instanceof Error ? e.message : String(e), 'error');
        continue;
      }
      const contextFromParam = kubeContextParam(wantedContext) !== undefined ? kubeContext : undefined;
      // kube-context-mode: pin and git-bash-path-conversion: off add to the cell's environment; the
      // front matter's env: goes under the cell's own variables.
      const added = runbookEnv({ language: loc.language, frontMatter: fm, kubeContext, env: { ...process.env, ...fm?.env, ...env }, pins });
      env = withRunbookEnv(env, added);
      const source = codeRefs > 0 ? rewriteRefs(loc.source, kind) : loc.source;
      // A value captured as a secret is only known once the cell has finished: hold back the
      // output of such a cell and print it redacted afterwards (a CI log can't be redrawn).
      const holdOutput = (opts.checks?.captures ?? []).some((c) => c.secret);
      let held = '';
      const cwd = opts.cwd !== undefined ? path.resolve(mdDir, opts.cwd) : baseCwd;
      const timeoutS = opts.timeoutSeconds ?? fm?.timeoutSeconds ?? o.timeoutSeconds ?? 0;
      const attempts = opts.retry?.attempts ?? 1;

      const est = opts.estimateSeconds !== undefined ? ` · est. ${formatEstimate(opts.estimateSeconds)}` : '';
      io.log(`▶ ${where}${est}${nameOf(i) ? ` · ${redact(nameOf(i)!)}` : ''}${contextFromParam ? ` · Kubernetes context ${contextFromParam}` : ''}`);
      const started = new Date();
      if (o.pinned) o.pinned.show(pinnedRead(i, started.getTime()));
      // Held like the live output when the step captures a secret: redacted once it is known.
      const entry = transcriptFile ? new TranscriptEntry((t) => transcriptFile.append(t), redact, holdOutput) : undefined;
      entry?.start({ at: started, runbook: fileName, step: n, line: loc.line + 1, section: sectionAt(loc.line), title: opts.name ?? firstLine, command: source });
      let attemptText = '';
      let stdout = '';
      let r: ExecuteResult;
      let outcome: CheckOutcome | undefined;
      let attempt = 0;
      // kube-context: the cluster is checked where the cell runs (its session shell), before it runs.
      const wrongCluster = fs.existsSync(cwd)
        ? await checkKubeContext(kubeContext, async (command) => {
            let out = '';
            let err = '';
            const probe = {
              language: loc.language,
              source: command,
              cwd,
              settings: fm?.shell ? { ...o.shell, runbook: fm.shell } : o.shell,
              timeoutMs: 15_000,
              env,
              signal: o.signal,
              onStdout: (t: string) => (out += t),
              onStderr: (t: string) => (err += t),
            };
            const p = pool ? await pool.execute({ ...probe, baseCwd }) : await executeCell(probe);
            return { exitCode: p.exitCode, stdout: out, stderr: p.error ?? (p.timedOut ? 'timed out' : err) };
          }, added.pinned)
        : undefined;
      if (wrongCluster !== undefined) {
        attempt = 1;
        r = { exitCode: null, signal: null, timedOut: false, cancelled: false, error: wrongCluster, durationMs: 0 };
      } else for (;;) {
        attempt++;
        if (attempt > 1) entry?.attempt(attempt, attempts, new Date());
        attemptText = '';
        stdout = '';
        held = '';
        const live = new LineBuffer((t) => (holdOutput ? (held += t) : io.out(t)), redact);
        const sink = (isOut: boolean) => (t: string) => {
          attemptText += t;
          if (isOut) stdout += t;
          live.write(t);
          entry?.out(isOut ? 'stdout' : 'stderr', t);
        };
        const exec = {
          language: loc.language,
          source,
          cwd,
          settings: fm?.shell ? { ...o.shell, runbook: fm.shell } : o.shell,
          timeoutMs: timeoutS * 1000,
          env,
          signal: o.signal,
          onStdout: sink(true),
          onStderr: sink(false),
        };
        if (!fs.existsSync(cwd)) {
          r = { exitCode: null, signal: null, timedOut: false, cancelled: false, error: `Working directory not found: ${cwd}`, durationMs: 0 };
        } else {
          try {
            r = pool ? await pool.execute({ ...exec, baseCwd }) : await executeCell(exec);
          } catch (e) {
            r = { exitCode: null, signal: null, timedOut: false, cancelled: false, error: e instanceof Error ? e.message : String(e), durationMs: 0 };
          }
        }
        live.flush();
        outcome =
          hasChecks(checks) && r.exitCode !== null && r.error === undefined && !r.timedOut && !r.cancelled
            ? evaluateChecks(checks, r.exitCode, attemptText, stdout)
            : undefined;
        const passed = outcome ? outcome.ok : isSuccess(r);
        if (passed || attempt >= attempts || r.cancelled || o.signal?.aborted) break;
        const why = outcome?.failures[0] ?? (r.timedOut ? 'timed out' : (r.error ?? `exit code ${exitLabel(r)}`));
        const every = opts.retry?.everyMs ?? 0;
        io.log(`  attempt ${attempt}/${attempts} failed (${redact(why)}); trying again in ${every / 1000}s`);
        entry?.out('stderr', `[md-runbook] attempt ${attempt}/${attempts} failed (${why}); trying again in ${every / 1000}s\n`);
        if (!(await sleep(every, o.signal))) break;
      }
      // Secrets that matched are known now (even if another capture failed): print what was held back.
      for (const v of outcome?.secretValues ?? []) addSecret(v);
      if (holdOutput) io.out(redact(held));
      const add = (line: string): void => {
        attemptText += line;
        io.out(redact(line));
        entry?.out('stderr', line);
      };
      if (r.error !== undefined) add(r.error + '\n');
      if (r.timedOut) add(`[md-runbook] timed out after ${timeoutS}s; process tree killed\n`);
      for (const f of outcome && !outcome.ok ? outcome.failures : []) add(`[md-runbook] check failed: ${f}\n`);
      if (outcome?.ok) for (const c of outcome.captured) captures.set(c.name, { value: c.value, secret: c.secret });

      const ended = new Date();
      const exit = exitLabel(r);
      // The ready check answers up or down; either way it passed (check=ok), and the run goes on.
      const answer = isReady ? (outcome ? outcome.ok : isSuccess(r)) && !r.cancelled : undefined;
      const check = isReady ? 'ok' : outcome ? (outcome.ok ? 'ok' : 'failed') : undefined;
      const attrs: Record<string, string> = {
        exit,
        ran: formatLocalIso(started),
        ended: formatLocalIso(ended),
        duration: formatDurationAttr(ended.getTime() - started.getTime()),
        ...(check ? { check } : {}),
        ...(answer !== undefined ? { ready: answer ? 'up' : 'down' } : {}),
        ...(attempts > 1 ? { attempts: String(attempt) } : {}),
        ...(opts.name !== undefined ? { name: opts.name } : {}),
        ...(contextFromParam ? { 'kube-context': contextFromParam } : {}),
        // Who and where, when the runbook keeps evidence (incident:, evidence: true).
        ...runnerAttrs(text, { by: runner(), on: `${runner()}@${os.hostname()}` }),
      };
      // Earlier runs are kept only while the runbook keeps evidence (every attempt, as the clients do).
      const meta = parse(text).cells[loc.cellIndex]?.meta;
      const previous = isCodeMeta(meta) ? loadedOutputEntry(meta) : undefined;
      const history = previous ? nextHistory(previous, isCodeMeta(meta) ? (meta.history?.entries ?? []) : [], historySizeFor(text, 0)) : [];
      text =
        setCellOutput(text, loc.cellIndex, { kind: 'new', text: attemptText, attrs, ...(previous && history.length ? { previous, history } : {}) }, writeOpts) ??
        text;
      const ok = isReady ? !r.cancelled : outcome ? outcome.ok : isSuccess(r);
      if (answer !== undefined) {
        readyUp = answer;
        readyAnswers.push(answer);
        const guardedLeft = blocks.flatMap((b, k) => (b.runs && guarded(k) && estimates[k] !== undefined ? [estimates[k]!] : []));
        const setupTime = guardedLeft.length ? ` - ${formatLeft(guardedLeft.reduce((a, b) => a + b, 0))} to set it up` : '';
        io.log(answer ? `Setup: ${label(opts)} is already up - setup skipped` : `Setup: ${label(opts)} is not up${setupTime}`);
        note(n, redact(opts.name ?? firstLine), answer ? 'ready check: up, setup skipped' : 'ready check: not up, the setup runs');
      }
      if (part === 'setup') setupMs += ended.getTime() - started.getTime();
      entry?.end({ exit, durationMs: ended.getTime() - started.getTime(), ...(check ? { check } : {}), ...(attempts > 1 ? { attempt, attempts } : {}) });
      transcriptFile?.flush();
      // Without ran/ended: "5m ago" means nothing in a terminal.
      const { ran: _ran, ended: _ended, ...shown } = attrs;
      io.log(`${outputSummary(shown)}${r.shell ? ` · ${r.shell.label}` : ''}`);
      const tookS = (ended.getTime() - started.getTime()) / 1000;
      // A warning, not a failure: the estimate may be old, or the machine slow today.
      if (opts.estimateSeconds !== undefined && isOverEstimate(tookS, opts.estimateSeconds)) {
        io.log(`! Step ${pre}${n} took ${formatEstimate(tookS)}, more than twice its estimate of ${formatEstimate(opts.estimateSeconds)}`);
      }
      finished.add(i);
      const line = o.progress ? progressLine() : undefined;
      if (line) io.log(`  ${line}`);
      steps.push(result(ok ? 'passed' : 'failed', exit, { durationMs: ended.getTime() - started.getTime(), output: redact(attemptText), ...(ok ? {} : { message: outcome?.failures[0] ?? `exit ${exit}` }) }));
      if (!ok && !opts.continueOnError && !o.keepGoing) stopped = true;
      if (o.signal?.aborted) stopped = true;
    }
  } finally {
    transcriptFile?.flush();
    pool?.dispose();
    pins.dispose();
  }

  listManual(locs.length - 1);
  // A runbook that keeps evidence must not pass over a check nobody did.
  const unticked = manual.filter((m) => !m.ticked);
  const evidence = parsedFm?.evidence === true;
  if (unticked.length > 0) {
    const n = unticked.length;
    io.log(
      evidence
        ? `✗ ${n} manual step${n === 1 ? '' : 's'} not ticked, and this runbook keeps evidence: tick ${n === 1 ? 'it' : 'them'} (- [x]) once done, and run again`
        : `☐ ${n} manual step${n === 1 ? '' : 's'} not ticked`,
    );
  }
  const ok = steps.every((s) => s.status === 'passed' || s.status === 'skipped') && !(evidence && unticked.length > 0);
  // The ready check ran first: back in file order for the reports.
  if (order[0] !== 0) steps.sort((a, b) => a.step - b.step);
  if (rp.any && teardownMode === 'no' && blocks.some((b, i) => partAt(i) === 'teardown' && b.selected)) {
    io.log('☐ teardown not run: run again with --teardown (or --from with its step) when you stop for the day');
  }
  const setup = rp.any ? { setup: { ...(readyAnswers.length ? { ready: readyAnswers.every(Boolean) } : {}), seconds: Math.round(setupMs / 100) / 10 } } : {};
  return { steps, manual: manual.map(({ after: _after, ...m }) => ({ ...m, text: redact(m.text) })), text, ok, redact, ...setup };
}

const xml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');

/** The steps with the steps of their runbook calls after each call, numbered 5.1, 5.2, … (`5.1` as the step). */
export function flattenSteps(steps: readonly StepResult[], prefix = ''): (StepResult & { number: string; file?: string })[] {
  return steps.flatMap((s) => [
    { ...s, number: `${prefix}${s.step}` },
    ...(s.call ? flattenSteps(s.call.steps, `${prefix}${s.step}.`).map((c) => ({ ...c, file: c.file ?? s.call!.copy })) : []),
  ]);
}

/** The manual steps of a run and of its calls (with the file they are in), unticked first in order. */
export function allManual(file: string, top: readonly StepResult[], manual: readonly ManualStep[]): (ManualStep & { file: string })[] {
  return [...manual.map((m) => ({ ...m, file })), ...top.flatMap((s) => (s.call ? allManual(s.call.copy, s.call.steps, s.call.manual) : []))];
}

/** JUnit XML, which most CI systems show as a test report. */
export function junitReport(file: string, top: readonly StepResult[], manual: readonly ManualStep[] = []): string {
  // A runbook call's steps are test cases too, after the call, with the copy as their class.
  const steps = flattenSteps(top);
  // Manual steps: passed when ticked, skipped otherwise (nothing ran them).
  const manualCases = allManual(file, top, manual).map((m) => {
    const head = `    <testcase classname="${xml(m.file)}" name="${xml(`Manual (line ${m.line + 1}): ${m.text}`)}" time="0.000">`;
    return m.ticked ? `${head}</testcase>` : `${head}<skipped message="manual step, not ticked"/></testcase>`;
  });
  const failures = steps.filter((s) => s.status === 'failed' || s.status === 'not run').length;
  const skipped = steps.filter((s) => s.status === 'skipped').length + manualCases.filter((c) => c.includes('<skipped')).length;
  const time = (ms: number): string => (ms / 1000).toFixed(3);
  const total = top.reduce((t, s) => t + s.durationMs, 0);
  const cases = steps.map((s) => {
    const name = xml(`Step ${s.number}: ${s.title}`);
    // The estimate as a property of the test case (as pytest's record_property writes them).
    const props = s.estimateSeconds !== undefined ? `<properties><property name="estimate" value="${s.estimateSeconds}"/></properties>` : '';
    const head = `    <testcase classname="${xml(s.file ?? file)}" name="${name}" time="${time(s.durationMs)}">${props}`;
    if (s.status === 'passed') return `${head}</testcase>`;
    if (s.status === 'skipped') return `${head}<skipped message="${xml(s.message ?? 'skipped')}"/></testcase>`;
    return `${head}\n      <failure message="${xml(s.message ?? s.exit)}">${xml(s.output)}</failure>\n    </testcase>`;
  });
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<testsuites>\n  <testsuite name="${xml(file)}" tests="${steps.length + manualCases.length}" failures="${failures}" skipped="${skipped}" time="${time(total)}">\n` +
    [...cases, ...manualCases].join('\n') +
    '\n  </testsuite>\n</testsuites>\n'
  );
}

/** A Markdown table of the steps, e.g. for GitHub's job summary ($GITHUB_STEP_SUMMARY). */
export function markdownSummary(file: string, top: readonly StepResult[], manual: readonly ManualStep[] = []): string {
  const steps = flattenSteps(top);
  const icon: Record<StepStatus, string> = { passed: '✅', failed: '❌', skipped: '⏭️', 'not run': '⛔' };
  const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const rows = steps.map((s) => `| ${s.number} | ${icon[s.status]} ${s.status} | ${s.label !== undefined ? cell(s.label).slice(0, 120) : `\`${cell(s.title).slice(0, 80)}\``} | ${cell(s.exit)} | ${(s.durationMs / 1000).toFixed(1)}s${s.estimateSeconds !== undefined ? ` (est. ${formatEstimate(s.estimateSeconds)})` : ''} | ${cell(s.message ?? '')} |`);
  const passed = steps.filter((s) => s.status === 'passed').length;
  const manualAll = allManual(file, top, manual);
  const manualRows = manualAll.map((m) => `| – | ${m.ticked ? '☑ ticked' : '☐ not ticked'} | ${cell(m.text).slice(0, 80)} | manual | – | ${cell(m.file)}:${m.line + 1} |`);
  const unticked = manualAll.filter((m) => !m.ticked).length;
  return (
    `### ${cell(file)}: ${passed}/${steps.length} steps passed${unticked ? `, ${unticked} manual step${unticked === 1 ? '' : 's'} not ticked` : ''}\n\n` +
    `| Step | Result | Command | Exit | Time | Note |\n|---|---|---|---|---|---|\n${[...rows, ...manualRows].join('\n')}\n`
  );
}

/** In a run copy, the number of the first step not done (in `sections`, when given); undefined when all are. */
export function firstStepNotDone(text: string, sections: readonly string[] = []): number | undefined {
  const doc = parse(text);
  const osCells = doc.cells.map((c) => (c.kind === 'code' ? { kind: 'code' as const, os: parseCellOptions(c.meta.kind === 'code' ? c.meta.info : '').os } : { kind: 'markup' as const }));
  const slots = osGroups(osCells);
  const numberOf = stepNumbers(osCells);
  const inPart = sections.length ? inSections(sectionHeadings(text), sections) : () => true;
  for (const loc of locateCodeCells(doc)) {
    const slot = slots[loc.cellIndex];
    if ((slot && !slot.active) || !inPart(loc.line) || parseCellOptions(loc.info).skip) continue;
    const a = loc.outputAttrs;
    const state = stepState(a?.exit, a?.lines !== undefined, a?.check);
    if (state !== 'done' && state !== 'skipped') return numberOf[loc.cellIndex];
  }
  return undefined;
}

/** The OS user running the command line, for by= and on=. */
function runner(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? 'unknown';
  }
}
