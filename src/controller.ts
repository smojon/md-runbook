/** NotebookController: runs code cells through the core executor and streams their output. */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { isCallLanguage, parseCall } from '@md-runbook/core/call';
import {
  ExecuteResult,
  HISTORY_KEY,
  LineBuffer,
  isRunHistory,
  SUPPORTED_LANGUAGE_IDS,
  colorizeAnsi,
  exitLabel,
  formatDurationAttr,
  formatLocalIso,
  isSuccess,
  stderrMarker,
  shellKindForLanguage,
} from '@md-runbook/core';
import { CheckOutcome, evaluateChecks, hasChecks } from '@md-runbook/core/checks';
import { parseCellOptions } from '@md-runbook/core/cellOptions';
import { checkKubeContext, resolveKubeContext, wantedKubeContext } from '@md-runbook/core/kubeContext';
import { SessionPool } from '@md-runbook/core/node/session';
import { LineStep, echoCommand, formatLineRange, formatLineRanges } from '@md-runbook/core/steps';
import { FrontMatter, parseFrontMatter } from '@md-runbook/core/secrets';
import { proposalOf } from '@md-runbook/core/proposal';
import { RunbookPart } from '@md-runbook/core/parts';
import { ShellSettings, isCodeMeta, taskItems } from '@md-runbook/core';
import { SECTION } from './config';
import { ExecutionConfig, colorConfig, executionConfig, redactionConfig } from './config';
import { META_KEY, OutputMetadata, cloudOutput, earlierRuns, earlierRunsOutput, statusLine, statusOutput } from './outputs';
import { appendGroups } from './pinnedStatus';
import { RunningStatus, runningStatusFor } from './runningStatus';
import { blockEstimate } from './estimates';
import { CellPlan, ExecuteIO, PrepareContext, PromptCancelled, RunPipeline, RunRecord } from './pipeline';
import { copyOrigin } from './copyOrigins';
import { knownSecrets } from './knownSecrets';
import { NOTEBOOK_TYPE } from './serializer';
import { CellTranscript, startCellTranscript } from './transcript';
import { setTaskBox } from './taskLists';
import { notebookTitles } from './progress';
import { pauseBefore, stepStarting } from './stepMarks';
import { askOnCell } from './waiting';
import { markQueued, unmarkQueued } from './runQueue';
import { RemotePlan, hostLabel, remoteLabel } from './hostList';
import { LINE_RE } from '@md-runbook/core/lines';

const FLUSH_MS = 100;
/** `kubectl config current-context` only reads the kubeconfig. */
const KUBE_CONTEXT_TIMEOUT_MS = 15_000;

type Chunk = { stream: 'stdout' | 'stderr'; text: string };

/** Merge consecutive chunks of the same stream. */
function mergeChunks(chunks: readonly Chunk[]): Chunk[] {
  const merged: Chunk[] = [];
  for (const c of chunks) {
    const last = merged[merged.length - 1];
    if (last && last.stream === c.stream) last.text += c.text;
    else merged.push({ ...c });
  }
  return merged;
}

/** What a chunk shows: log levels coloured, stderr in red (output.colorLevels, output.stderrInRed). */
function itemOf(c: Chunk, colors: { levels: boolean; stderrRed: boolean }): vscode.NotebookCellOutputItem {
  const text = colorizeAnsi(c.text, { levels: colors.levels, stderr: colors.stderrRed && c.stream === 'stderr' });
  return c.stream === 'stdout' ? vscode.NotebookCellOutputItem.stdout(text) : vscode.NotebookCellOutputItem.stderr(text);
}

/** Resolves true after `ms`, or false as soon as `signal` aborts. */
function wait(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

export function workingDirectory(uri: vscode.Uri): string {
  // A Run All as Copy copy made in another folder runs in the original runbook's folder.
  const origin = copyOrigin(uri);
  if (origin !== undefined) return origin;
  if (uri.scheme === 'file') return path.dirname(uri.fsPath);
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
}

/** The runbook's front matter (its first cell, when that is Markdown). */
export function frontMatterOf(nb: vscode.NotebookDocument): FrontMatter | undefined {
  const first = nb.cellCount > 0 ? nb.cellAt(0) : undefined;
  return first?.kind === vscode.NotebookCellKind.Markup ? parseFrontMatter(first.document.getText()) : undefined;
}

/**
 * `by=` and `on=` for a run (core/incident.ts): who ran it and on which machine, when the
 * runbook keeps evidence (`incident:`, `evidence: true`) or mdRunbook.output.recordRunner is on.
 */
export function runnerAttrsOf(nb: vscode.NotebookDocument, remote?: RemotePlan): Record<string, string> {
  if (!frontMatterOf(nb)?.evidence && !vscode.workspace.getConfiguration(SECTION).get<boolean>('output.recordRunner', false)) return {};
  let user: string;
  try {
    user = os.userInfo().username;
  } catch {
    user = process.env.USER ?? process.env.USERNAME ?? 'unknown';
  }
  // On a host: the account it ran as there (each host's, for a group), as the app writes it.
  return { by: user, on: remote ? remote.hosts.map(hostLabel).join(',') : `${user}@${os.hostname()}` };
}

/**
 * The front matter's `cwd:` / `timeout:` for a cell, or none: they are runbook options, so
 * `mdRunbook.cellOptions.enabled` turns them off too, and cells written by an assistant never get
 * them (approval shows a cell's own options, not the front matter's).
 */
function runbookDefaults(nb: vscode.NotebookDocument, cell?: vscode.NotebookCell): FrontMatter | undefined {
  if (!vscode.workspace.getConfiguration(SECTION).get<boolean>('cellOptions.enabled', true)) return undefined;
  if (cell) {
    const meta: unknown = cell.metadata?.[META_KEY];
    if (isCodeMeta(meta) && proposalOf(meta.info).by !== undefined) return undefined;
  }
  return frontMatterOf(nb);
}

/**
 * The shell settings for a runbook's cells: the user's, with the runbook's `shell:` (which
 * installed shell, by name). Like `mode:`, it is the whole runbook's, proposals included.
 */
export function runbookShellSettings(nb: vscode.NotebookDocument, settings: ShellSettings): ShellSettings {
  const shell = frontMatterOf(nb)?.shell;
  return shell ? { ...settings, runbook: shell } : settings;
}

/** Where the runbook's cells run: its `cwd:` (relative to the .md file's folder), else that folder. */
export function runbookCwd(nb: vscode.NotebookDocument, cell?: vscode.NotebookCell): string {
  const base = workingDirectory(nb.uri);
  const cwd = runbookDefaults(nb, cell)?.cwd;
  return cwd ? path.resolve(base, cwd) : base;
}

export const CONTROLLER_ID = 'md-runbook-shell';

/** How a run of several cells treats setup and teardown (core/parts.ts). */
export interface SequenceOptions {
  /** Run by a setup call: the ready check guards every other cell (what is called is the setup). */
  readyFirst?: boolean;
  /** Run the teardown cells without offering them (a runbook called runs whole). */
  teardown?: 'run';
}

/** A cell's part: setup, teardown, the ready check, or the runbook's own steps. */
export function cellPart(cell: vscode.NotebookCell): RunbookPart {
  if (cell.kind !== vscode.NotebookCellKind.Code) return 'body';
  const meta: unknown = cell.metadata?.[META_KEY];
  return (isCodeMeta(meta) ? parseCellOptions(meta.info).part : undefined) ?? 'body';
}

/**
 * Run All follows the run: the cell about to run is scrolled into view, as long as the one before
 * it is still in view (the reader didn't scroll away to read something else). The first cell is
 * shown when it is out of view. Off with mdRunbook.execution.followRun.
 */
function followRun(notebook: vscode.NotebookDocument, previous: vscode.NotebookCell | undefined, next: vscode.NotebookCell): void {
  if (!vscode.workspace.getConfiguration(SECTION).get<boolean>('execution.followRun', true)) return;
  for (const editor of vscode.window.visibleNotebookEditors) {
    if (editor.notebook !== notebook) continue;
    const inView = (i: number): boolean => editor.visibleRanges.some((r) => i >= r.start && i < r.end);
    if (previous && !inView(previous.index)) continue;
    editor.revealRange(new vscode.NotebookRange(next.index, next.index + 1), vscode.NotebookEditorRevealType.InCenterIfOutsideViewport);
  }
}

/** How a teardown cell is named in the offer: its name=, its 👇 line, a call's section=, or its first line. */
function teardownLabel(cell: vscode.NotebookCell): string {
  const meta: unknown = cell.metadata?.[META_KEY];
  const info = isCodeMeta(meta) ? meta.info : '';
  const name = parseCellOptions(info).name;
  if (name) return name;
  const lead = notebookTitles(cell.notebook)[cell.index]?.lead;
  if (lead) return lead;
  if (isCallLanguage(cell.document.languageId)) {
    const call = parseCall(info, cell.document.getText());
    return call.sections[0] ?? call.src ?? 'the runbook call';
  }
  return cell.document.getText().split(LINE_RE).find((l) => l.trim() !== '')?.trim().slice(0, 60) ?? `cell ${cell.index + 1}`;
}

/** The answer to a step done by hand that Run All reached: tick it, go on without, or stop there. */
export type ManualAnswer = 'done' | 'skip' | 'stop';

/**
 * Ask about an unticked checklist item Run All reached, on the cell itself (no dialog: the window
 * is what the step needs): Done, Skip or Stop as buttons on its status line and its Steps row.
 * Ticking the box in the notebook counts as Done.
 */
async function askManual(cell: vscode.NotebookCell, item: string, offset?: number): Promise<ManualAnswer> {
  // The buttons go on the code block that waits after it (a Markdown cell shows no status line
  // unless it's edited), else on the block before it.
  const cells = cell.notebook.getCells();
  const code = (c: vscode.NotebookCell): boolean => c.kind === vscode.NotebookCellKind.Code;
  const shownOn = cells.slice(cell.index + 1).find(code) ?? cells.slice(0, cell.index).reverse().find(code);
  const answer = await askOnCell(
    cell,
    `Done by hand? ${item}`,
    [
      { id: 'done', label: 'Done', icon: 'check', tooltip: 'Ticks it and goes on' },
      { id: 'skip', label: 'Skip', icon: 'debug-step-over', tooltip: 'Goes on without ticking it' },
      { id: 'stop', label: 'Stop', icon: 'debug-stop', tooltip: 'Stops the run here (Resume Run asks again)' },
    ],
    (settle) =>
      offset === undefined
        ? undefined
        : vscode.workspace.onDidChangeNotebookDocument((e) => {
            if (e.notebook !== cell.notebook || !e.cellChanges.some((c) => c.cell === cell)) return;
            if (taskItems(cell.document.getText()).some((t) => t.offset === offset && t.checked)) settle('done');
          }),
    undefined,
    shownOn,
  );
  return answer === 'done' ? 'done' : answer === 'skip' ? 'skip' : 'stop';
}

/** The text of a checklist item's line, without its `- [ ]`. */
function taskText(cell: vscode.NotebookCell, line: number): string {
  const text = cell.document.lineAt(line).text.replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]\][ \t]*/, '');
  return text.trim() || 'a checklist item';
}

/** Ask whether to run the teardown now, on its first cell (Run All waits for the answer). */
async function askTeardown(_notebook: vscode.NotebookDocument, labels: readonly string[], cells: readonly vscode.NotebookCell[] = []): Promise<boolean> {
  const at = cells[0];
  if (!at) return false;
  const answer = await askOnCell(at, `Take it down now? ${labels.join(', ')}`, [
    { id: 'take', label: 'Take Down', icon: 'trash', tooltip: 'Runs the teardown now' },
    { id: 'leave', label: 'Leave It Up', icon: 'debug-step-over', tooltip: 'Keeps it for the next runbook. Resume Run offers this again.' },
  ]);
  return answer === 'take';
}

/** A run of some lines of one cell: Run Line or Selection, Run Lines One by One, Step Through. */
export interface LineRun {
  /** The lines the steps come from: what preparers (confirmation, secrets) see as the source. */
  source: string;
  /** Commands run one after another in one shell, stopping at the first that fails. */
  steps: readonly LineStep[];
  /** The steps are every command of the cell: running all of them is a full run (no `lines=`). */
  coversCell: boolean;
  /** Called before each step; resolves false to stop there (Step Through, breakpoints). */
  beforeStep?(index: number, token: vscode.CancellationToken): Promise<boolean>;
  /** Step `index` starts, or (undefined) the run is over. */
  onStep?(index: number | undefined): void;
  /**
   * The cell's text when the run was asked for. The run refuses to start if the cell changed
   * while it waited in the queue: approval and checks look at the cell as it is when it runs.
   */
  cellText: string;
}

/** `lines=` for a line run that did not run every command of the cell, else undefined. */
function linesAttr(run: LineRun, ran: readonly number[]): string | undefined {
  if (run.coversCell && ran.length === run.steps.length) return undefined;
  const picked = ran.length > 0 ? ran.map((i) => run.steps[i]!) : run.steps;
  return picked.length > 0 ? formatLineRanges(picked) : undefined;
}

export class RunbookController implements vscode.Disposable {
  private readonly controller: vscode.NotebookController;
  private executionOrder = 0;
  /** Per-notebook queue so cells of one runbook never run concurrently. */
  private readonly queues = new Map<string, Promise<void>>();
  /** Notebooks whose queued runs are cancelled (a runbook call stopped), and their running cell's abort. */
  private readonly cancelled = new Set<string>();
  private readonly running = new Map<string, AbortController>();
  /** Notebooks this controller is the kernel of. */
  private readonly selected = new Set<string>();
  /** Notebooks whose teardown was declined (Leave It Up): Run All doesn't offer it again this session. */
  private readonly teardownDeclined = new Set<string>();
  /** Asks whether to run the teardown (replaced in tests). */
  askTeardown: (notebook: vscode.NotebookDocument, labels: readonly string[], cells?: readonly vscode.NotebookCell[]) => Promise<boolean> = askTeardown;
  /** Tests replace it: the answer to a step done by hand that Run All reached. */
  askManual: (cell: vscode.NotebookCell, item: string, offset?: number) => Promise<ManualAnswer> = askManual;

  constructor(readonly pipeline: RunPipeline = new RunPipeline()) {
    this.controller = vscode.notebooks.createNotebookController(CONTROLLER_ID, NOTEBOOK_TYPE, 'md-runbook shell');
    this.controller.description = 'sh/bash, pwsh/powershell, cmd';
    this.controller.supportedLanguages = [...SUPPORTED_LANGUAGE_IDS];
    this.controller.supportsExecutionOrder = true;
    this.controller.executeHandler = (cells, notebook) => this.enqueue(cells, notebook);
    this.controller.onDidChangeSelectedNotebooks(({ notebook, selected }) => {
      if (selected) this.selected.add(notebook.uri.toString());
      else this.selected.delete(notebook.uri.toString());
    });
  }

  /** Run cells of a notebook, queued as ▶ would; resolves when they have run (a runbook call runs its copy). */
  async run(cells: vscode.NotebookCell[], notebook: vscode.NotebookDocument, options?: SequenceOptions): Promise<void> {
    // Just opened, the notebook may not have this kernel yet: executions can only be made once it has.
    const key = notebook.uri.toString();
    for (let waited = 0; !this.selected.has(key) && waited < 10_000; waited += 50) await new Promise((r) => setTimeout(r, 50));
    return this.enqueue(cells, notebook, undefined, options);
  }

  /** Stop the running cell of a notebook and pass over its queued ones (a runbook call cancelled). */
  cancel(uri: vscode.Uri): void {
    const key = uri.toString();
    if (!this.queues.has(key)) return;
    this.cancelled.add(key);
    this.running.get(key)?.abort();
  }

  /** Run some lines of a cell, queued after the runbook's other runs like a normal run. */
  runLines(cell: vscode.NotebookCell, run: LineRun): Promise<void> {
    return this.enqueue([cell], cell.notebook, run);
  }

  dispose(): void {
    this.controller.dispose();
  }

  /**
   * Record an outcome without running the cell (e.g. a step marked done by hand). `attrs` are
   * the marker attributes persisted on save; `text` becomes the output text.
   */
  async recordManual(cell: vscode.NotebookCell, attrs: Record<string, string>, text: string, success?: boolean): Promise<void> {
    // The run history kept from an earlier run belongs to the output being replaced here; leaving
    // it would write a stale changed=/history on save.
    if (cell.metadata?.[HISTORY_KEY] !== undefined) {
      const metadata: Record<string, unknown> = { ...cell.metadata };
      delete metadata[HISTORY_KEY];
      const edit = new vscode.WorkspaceEdit();
      edit.set(cell.notebook.uri, [vscode.NotebookEdit.updateCellMetadata(cell.index, metadata)]);
      await vscode.workspace.applyEdit(edit);
    }
    const exec = this.controller.createNotebookCellExecution(cell);
    exec.start(Date.now());
    let ok: boolean | undefined = false;
    try {
      const meta: OutputMetadata = { run: { attrs } };
      await exec.clearOutput();
      await exec.appendOutput([
        new vscode.NotebookCellOutput([vscode.NotebookCellOutputItem.stdout(text)], { [META_KEY]: meta }),
        statusOutput(statusLine(attrs.exit, undefined), attrs),
      ]);
      ok = success;
    } finally {
      exec.end(ok, Date.now());
    }
  }

  /** Clear the outputs of cells that are not queued or running. */
  async clearOutputs(cells: readonly vscode.NotebookCell[]): Promise<void> {
    for (const cell of cells) {
      let exec: vscode.NotebookCellExecution;
      try {
        exec = this.controller.createNotebookCellExecution(cell);
      } catch {
        continue; // Already queued or running.
      }
      exec.start();
      await exec.clearOutput();
      exec.end(undefined);
    }
  }

  private enqueue(cells: vscode.NotebookCell[], notebook: vscode.NotebookDocument, lineRun?: LineRun, options?: SequenceOptions): Promise<void> {
    // Create executions up front so queued cells show as pending.
    const executions: vscode.NotebookCellExecution[] = [];
    for (const cell of cells) {
      if (cell.kind !== vscode.NotebookCellKind.Code) continue;
      try {
        executions.push(this.controller.createNotebookCellExecution(cell));
      } catch {
        // Already queued or running.
      }
    }
    // Still to do in this run, whatever their previous outputs say (the time left counts them).
    if (executions.length > 1) markQueued(executions.map((e) => e.cell));
    const key = notebook.uri.toString();
    const next = (this.queues.get(key) ?? Promise.resolve())
      .then(() => this.runSequence(executions, notebook, lineRun, options))
      .catch((e: unknown) => {
        void vscode.window.showErrorMessage(`md-runbook: ${e instanceof Error ? e.message : String(e)}`);
      });
    this.queues.set(key, next);
    void next.then(() => {
      if (this.queues.get(key) === next) this.queues.delete(key);
    });
    return next;
  }

  private async runSequence(executions: vscode.NotebookCellExecution[], notebook: vscode.NotebookDocument, lineRun?: LineRun, options: SequenceOptions = {}): Promise<void> {
    const cfg = executionConfig();
    let stopped: vscode.NotebookCell | undefined;
    // Setup and teardown (core/parts.ts): the ready check's answer, and whether to take down.
    let readyUp: boolean | undefined;
    let takeDown: boolean | undefined;
    const several = executions.length > 1;
    // Steps done by hand (unticked `- [ ]` items) pause Run All, unless the front matter says
    // manual-steps: continue (core/secrets.ts). Not for one cell or a line run.
    const first = notebook.cellCount > 0 ? notebook.cellAt(0) : undefined;
    const manualMode = first?.kind === vscode.NotebookCellKind.Markup ? parseFrontMatter(first.document.getText())?.manualSteps : undefined;
    const manual = several && !lineRun && manualMode !== 'continue';
    let stoppedByHand = false;
    /** The cell the run showed last (followRun). */
    let lastShown: vscode.NotebookCell | undefined;
    const runs: RunRecord[] = [];
    const cells = executions.map((e) => e.cell);
    /** Index of the last execution started (runCell ends its own, even when it throws). */
    let handled = -1;
    const excluded: string[] = [];
    const exclusion = (cell: vscode.NotebookCell): string | undefined => {
      for (const f of this.pipeline.excluders) {
        const why = f(cell);
        if (why !== undefined) return why;
      }
      return undefined;
    };
    try {
      for (const o of this.pipeline.observers) {
        const will = await o.onWillRunSequence?.(notebook, cells);
        if (will === false || (typeof will === 'object' && will !== null)) {
          // Cancelled before anything ran (e.g. Escape on a value asked up front, or the launch
          // form opened instead): the cells keep their outputs.
          vscode.window.setStatusBarMessage(typeof will === 'object' ? will.cancel : 'md-runbook: run cancelled, nothing ran', 8000);
          return;
        }
      }
      for (let next = 0; next < executions.length; next++) {
        const exec = executions[next]!;
        // The one before has had its turn: its own output counts again.
        if (next > 0) unmarkQueued([executions[next - 1]!.cell]);
        handled = next;
        const why = stopped ? undefined : exclusion(exec.cell);
        if (why !== undefined) {
          // Not run and not recorded: the cell keeps whatever output it had.
          excluded.push(why);
          exec.start();
          exec.end(undefined);
          continue;
        }
        if (stopped || exec.token.isCancellationRequested || this.cancelled.has(notebook.uri.toString())) {
          // Skipped: leave the cell's previous output untouched.
          exec.start();
          exec.end(undefined);
          continue;
        }
        // Run All waits at an unticked checklist item between the block before and this one.
        if (manual && !(await this.manualStepsBefore(notebook, exec.cell.index))) {
          stopped = exec.cell;
          stoppedByHand = true;
          exec.start();
          exec.end(undefined);
          continue;
        }
        // Pause Before This Step (stepMarks.ts): Continue or Stop, asked on the cell.
        if (executions.length > 1 && !(await pauseBefore(exec.cell))) {
          stopped = exec.cell;
          stoppedByHand = true;
          exec.start();
          exec.end(undefined);
          continue;
        }
        const part = several && !lineRun ? cellPart(exec.cell) : 'body';
        if (part === 'teardown' && options.teardown !== 'run') {
          // Offered, not run unasked: the reader may go straight on to the next runbook.
          // A run of the teardown cells only (Resume Run with only them left) asks for them: offered again.
          const onlyTeardown = executions.every((e) => cellPart(e.cell) === 'teardown');
          takeDown ??= await this.chooseTeardown(notebook, executions.slice(next).map((e) => e.cell).filter((c) => cellPart(c) === 'teardown'), onlyTeardown);
          if (!takeDown) {
            exec.start();
            exec.end(undefined);
            continue;
          }
        }
        const guarded = readyUp === true && (options.readyFirst ? part !== 'ready' : part === 'setup');
        // A cell with breakpoints runs line by line and pauses at them.
        if (several) followRun(notebook, lastShown, exec.cell);
        lastShown = exec.cell;
        const run = await this.runCell(exec, notebook, cfg, lineRun ?? this.pipeline.lineRunFor?.(exec.cell), guarded);
        runs.push(run);
        if (part === 'ready' && run.ready !== undefined) readyUp = run.ready;
        const failedHard = !run.success && !run.plan.continueOnError && cfg.stopOnFailure;
        if ((failedHard || run.plan.stopSequence) && executions.length > 1) stopped = exec.cell;
      }
      // And at the ones after the runbook's last block, once the run got there.
      const lastCode = notebook.getCells().filter((c) => c.kind === vscode.NotebookCellKind.Code).pop();
      if (manual && !stopped && lastCode && executions.some((e) => e.cell === lastCode)) await this.manualStepsBefore(notebook, notebook.cellCount);
    } finally {
      unmarkQueued(cells);
      this.cancelled.delete(notebook.uri.toString());
      // Something threw: don't leave the remaining cells pending forever. (runCell ends its own.)
      for (let i = handled + 1; i < executions.length; i++) {
        try {
          executions[i]!.start();
          executions[i]!.end(undefined);
        } catch {
          // Already ended.
        }
      }
    }
    if (executions.length === 1 && excluded[0] !== undefined) {
      void vscode.window.showInformationMessage(`md-runbook: not run: ${excluded[0]}.`);
    } else if (excluded.length > 0 && !stopped) {
      vscode.window.setStatusBarMessage(`md-runbook: ${excluded.length} cell${excluded.length === 1 ? '' : 's'} for another OS not run`, 8000);
    }
    if (stoppedByHand) {
      vscode.window.setStatusBarMessage('md-runbook: stopped at a step done by hand (Resume Run asks again)', 8000);
    }
    // A failed or declined step: the progress item says which step (one number, not a cell's).
    for (const o of this.pipeline.observers) await o.onDidRunSequence?.(notebook, runs);
  }

  /**
   * The unticked checklist items (steps done by hand) between the code cell before `upTo` and
   * `upTo`, asked one by one: Done ticks it, Skip goes on, Stop ends the run (false).
   */
  private async manualStepsBefore(notebook: vscode.NotebookDocument, upTo: number): Promise<boolean> {
    const cells = notebook.getCells();
    let from = upTo - 1;
    while (from >= 0 && cells[from]!.kind !== vscode.NotebookCellKind.Code) from--;
    for (const cell of cells.slice(from + 1, upTo)) {
      if (cell.kind !== vscode.NotebookCellKind.Markup) continue;
      for (const item of taskItems(cell.document.getText())) {
        if (item.checked) continue;
        const answer = await this.askManual(cell, taskText(cell, item.line), item.offset);
        if (answer === 'stop') return false;
        if (answer === 'done' && !taskItems(cell.document.getText()).some((t) => t.offset === item.offset && t.checked)) await setTaskBox(cell, item.offset, true);
      }
    }
    return true;
  }

  /** Whether to run the teardown cells now: asked once per runbook until Leave It Up. */
  private async chooseTeardown(notebook: vscode.NotebookDocument, cells: readonly vscode.NotebookCell[], askAgain = false): Promise<boolean> {
    const key = notebook.uri.toString();
    if (this.teardownDeclined.has(key) && !askAgain) return false;
    const take = await this.askTeardown(notebook, [...new Set(cells.map(teardownLabel))], cells);
    if (!take) this.teardownDeclined.add(key);
    return take;
  }

  private async runCell(exec: vscode.NotebookCellExecution, notebook: vscode.NotebookDocument, cfg: ExecutionConfig, lineRun?: LineRun, alreadyUp = false): Promise<RunRecord> {
    const cell = exec.cell;
    const fmTimeout = runbookDefaults(notebook, cell)?.timeoutSeconds;
    const fmTimeoutMs = fmTimeout !== undefined ? fmTimeout * 1000 : undefined;
    const plan: CellPlan = {
      source: lineRun?.source ?? cell.document.getText(),
      language: cell.document.languageId,
      cwd: runbookCwd(notebook, cell),
      env: { ...cfg.env },
      timeoutMs: fmTimeoutMs ?? cfg.timeoutMs,
      shell: runbookShellSettings(notebook, cfg.shell),
      attrs: {},
      secrets: [],
      continueOnError: false,
      ...(lineRun ? { steps: lineRun.steps.map((s) => s.text) } : {}),
    };

    // Ask first (values, confirmations), while the cell still shows as queued: a prompt opens at
    // the top of the window, and a spinner and timer running meanwhile read as a slow cell.
    const previousOutputs = [...cell.outputs];
    const ctx: PrepareContext = { cell, notebook, token: exec.token, previousOutputs };
    let prepareError: string | undefined;
    if (lineRun && cell.document.getText() !== lineRun.cellText) {
      prepareError = 'md-runbook: the cell changed after this line run was started; run it again';
    }
    try {
      if (prepareError !== undefined) throw new Error(prepareError);
      if (alreadyUp) {
        // A setup step, and the ready check said up: nothing to ask, nothing to run.
        plan.skip = 'already up (the ready check passed)';
        plan.attrs.ready = 'up';
      } else for (const p of this.pipeline.preparers) await p.prepare(plan, ctx);
    } catch (e) {
      if (e instanceof PromptCancelled) {
        // Escape on a prompt: not run, still to do (Resume Run asks again), and the run stops.
        plan.skip = e.message;
        plan.skipExit = 'unanswered';
        plan.stopSequence = true;
      } else prepareError = e instanceof Error ? e.message : String(e);
    }

    const started = new Date();
    exec.executionOrder = ++this.executionOrder;
    exec.start(started.getTime());
    // Notify Me When It Starts (stepMarks.ts), once.
    stepStarting(cell, (title, body) => void vscode.commands.executeCommand('mdRunbook._notifyNow', title, body));
    /** Line runs: indexes of the steps that ran. */
    const ranSteps: number[] = [];
    let ended = false;
    let timer: NodeJS.Timeout | undefined;
    let runningStatus: RunningStatus | undefined;
    let cancelSub: vscode.Disposable | undefined;
    /** This cell's abort, while it runs (cancel(), for a runbook call that is stopped). */
    let runningAbort: AbortController | undefined;
    // The transcript (output.transcript): what is shown, also appended to a file as it arrives.
    let cellTranscript: CellTranscript | undefined;
    const cleanup = async (): Promise<void> => {
      const fns = plan.cleanup ?? [];
      plan.cleanup = [];
      for (const fn of fns) {
        try {
          await fn();
        } catch {
          // Best effort (e.g. a temp file already gone).
        }
      }
    };
    try {
      const ran = formatLocalIso(started);
      const runMeta = (exit: string): Record<string, unknown> => {
        const m: OutputMetadata = { run: { attrs: { exit, ran } } };
        return { [META_KEY]: m };
      };

      let unflushed: Chunk[] = [];
      // One output per stretch of one stream: VS Code shows a single item of each output (its
      // items are alternative forms of one thing), so stderr items next to stdout ones were never shown.
      let live = new vscode.NotebookCellOutput([], runMeta('running'));
      let liveStream: Chunk['stream'] | undefined;
      const colors = colorConfig();
      // Everything shown, as plain text with its stream: what a save writes (the display has colours).
      let shown: Chunk[] = [];
      // Clear first so the live output is a new output, not an in-place replacement of the old one
      // (in-place replacements keep the old metadata on the extension host side).
      await exec.clearOutput();
      await exec.appendOutput([live]);
      // The running status pinned under the output (runningStatus.ts): a whole-cell run that runs.
      const attemptsPlanned = lineRun ? 1 : (plan.retry?.attempts ?? 1);
      runningStatus = !lineRun && prepareError === undefined && plan.skip === undefined ? runningStatusFor(exec, started.getTime(), blockEstimate(cell)?.seconds, attemptsPlanned) : undefined;
      await runningStatus?.start();
      /** New outputs go above the running status. */
      const appendLive = (outputs: vscode.NotebookCellOutput[]): Thenable<void> => (runningStatus ? runningStatus.append(outputs) : exec.appendOutput(outputs));

      let flushing = Promise.resolve();
      const flush = (): Promise<void> => {
        if (unflushed.length === 0) return flushing;
        const groups = mergeChunks(unflushed);
        unflushed = [];
        flushing = flushing
          .then(async () => {
            for (const g of groups) {
              shown.push(g);
              cellTranscript?.out(g.stream, g.text);
            }
            // A new output per switch of stream, all appended at once (pinnedStatus.ts appendGroups).
            ({ output: live, stream: liveStream } = await appendGroups(
              groups,
              { output: live, stream: liveStream },
              {
                item: (g) => itemOf(g, colors),
                output: (items) => new vscode.NotebookCellOutput(items, runMeta('running')),
                appendItems: (items, output) => exec.appendOutputItems(items, output),
                appendOutputs: appendLive,
              },
            ));
          })
          .then(
            () => undefined,
            () => undefined,
          );
        return flushing;
      };
      timer = setInterval(() => void flush(), FLUSH_MS);

      // What the current attempt printed (a retry starts them again).
      let attemptText = '';
      let stdoutText = '';
      let attemptChunks: Chunk[] = [];
      const sink = (stream: Chunk['stream']) => (text: string) => {
        if (text === '') return;
        attemptText += text;
        if (stream === 'stdout') stdoutText += text;
        attemptChunks.push({ stream, text });
        unflushed.push({ stream, text });
      };
      /** Replace the cell's output with a new live output holding `chunks`. */
      const restartOutput = async (chunks: readonly Chunk[]): Promise<void> => {
        await flush();
        const groups = mergeChunks(chunks);
        shown = [...groups];
        const outputs =
          groups.length > 0
            ? groups.map((g) => new vscode.NotebookCellOutput([itemOf(g, colors)], runMeta('running')))
            : [new vscode.NotebookCellOutput([], runMeta('running'))];
        live = outputs[outputs.length - 1]!;
        liveStream = groups[groups.length - 1]?.stream;
        await exec.clearOutput();
        await appendLive(outputs);
      };

      const failed = (error: string): ExecuteResult => ({ exitCode: null, signal: null, timedOut: false, cancelled: false, error, durationMs: 0 });
      knownSecrets.add(plan.secrets);
      const holdTranscript = !lineRun && (plan.checks?.captures ?? []).some((c) => c.secret);
      cellTranscript = startCellTranscript(cell, lineRun ? undefined : plan.source, holdTranscript);

      const redaction = redactionConfig();
      const liveRedact =
        redaction.enabled && redaction.applyToLiveOutput
          ? (t: string) => knownSecrets.redact(redaction.redactor.redact(t))
          : plan.secrets.length > 0
            ? (t: string) => knownSecrets.redact(t) // injected secrets never show, even live
            : undefined;
      // Messages of our own (errors, skip reasons) may quote a value too: always redact them.
      const message = (t: string): string => (liveRedact ? liveRedact(t) : knownSecrets.redact(t));
      const out = new LineBuffer(sink('stdout'), liveRedact);
      const err = new LineBuffer(sink('stderr'), liveRedact);
      // Without live redaction there's nothing to protect, so don't hold back partial lines.
      const write = (b: LineBuffer) => (t: string) => {
        b.write(t);
        if (!liveRedact) b.flush();
      };

      const abort = new AbortController();
      cancelSub = exec.token.onCancellationRequested(() => abort.abort());
      this.running.set(notebook.uri.toString(), (runningAbort = abort));
      const isCall = isCallLanguage(plan.language) && this.pipeline.callExecutor !== undefined;

      // Checks, captures and retries apply to whole-cell runs, not to line runs.
      const checks = lineRun ? undefined : plan.checks;
      const attempts = lineRun ? 1 : (plan.retry?.attempts ?? 1);
      let attempt = 0;
      let outcome: CheckOutcome | undefined;
      const judge = (r: ExecuteResult): CheckOutcome | undefined =>
        hasChecks(checks) && r.exitCode !== null && r.error === undefined && !r.timedOut && !r.cancelled
          ? evaluateChecks(checks, r.exitCode, attemptText, stdoutText)
          : undefined;
      /** Run until it passes or the attempts are used up; only the last attempt's output is kept. */
      const runAttempts = async (io: ExecuteIO): Promise<ExecuteResult> => {
        const executor = isCall ? this.pipeline.callExecutor! : this.pipeline.executorFor(notebook);
        for (;;) {
          attempt++;
          runningStatus?.setAttempt(attempt);
          const r = await executor.execute(plan, io, ctx);
          out.flush();
          err.flush();
          outcome = judge(r);
          const passed = outcome ? outcome.ok : isSuccess(r);
          if (passed || attempt >= attempts || r.cancelled || abort.signal.aborted) return r;
          const why = outcome?.failures[0] ?? (r.timedOut ? 'timed out' : (r.error ?? `exit code ${exitLabel(r)}`));
          const every = plan.retry?.everyMs ?? 0;
          unflushed.push({ stream: 'stderr', text: message(`[md-runbook] attempt ${attempt}/${attempts} failed (${why}); trying again in ${formatDuration(every)}\n`) });
          await flush();
          if (!(await wait(every, abort.signal))) return { ...r, exitCode: null, cancelled: true };
          attemptText = '';
          stdoutText = '';
          attemptChunks = [];
          outcome = undefined;
          cellTranscript?.attempt(attempt + 1, attempts);
          await restartOutput([]);
        }
      };

      let result: ExecuteResult;
      const skipped = prepareError === undefined && plan.skip !== undefined;
      if (prepareError !== undefined) {
        result = failed(prepareError);
      } else if (plan.skip !== undefined) {
        unflushed.push({ stream: 'stdout', text: message(`[md-runbook] skipped: ${plan.skip}\n`) });
        result = { exitCode: null, signal: null, timedOut: false, cancelled: false, durationMs: 0 };
      } else {
        try {
          // A line of md-runbook's own while the cell waits (a host's pod starting): not output.
          const onNotice = (t: string): void => {
            unflushed.push({ stream: 'stderr', text: message(`[md-runbook] ${t}\n`) });
            void flush();
          };
          const io: ExecuteIO = { signal: abort.signal, onStdout: write(out), onStderr: write(err), onNotice };
          // kube-context: the cluster is checked where the cell would run, before it runs.
          // (A runbook call runs no shell: the cells of the runbook it runs check their cluster.)
          // On a host, this machine's folder doesn't matter (the cell's cwd= is a folder there).
          const here = plan.remote !== undefined || fs.existsSync(plan.cwd);
          const wrongCluster = !isCall && here ? await this.kubeContextRefusal(plan, ctx, abort.signal, onNotice) : undefined;
          if (!here) result = failed(`Working directory not found: ${plan.cwd}`);
          else if (wrongCluster !== undefined) result = failed(wrongCluster);
          else if (lineRun) {
            result = await this.runSteps(lineRun, plan, io, ctx, ranSteps, async () => {
              out.flush();
              err.flush();
              await flush();
            });
          } else result = await runAttempts(io);
        } catch (e) {
          result = failed(e instanceof Error ? e.message : String(e));
        }
      }

      cancelSub.dispose();
      clearInterval(timer);
      await runningStatus?.end();
      await cleanup();
      out.flush();
      err.flush();

      if (result.error !== undefined) unflushed.push({ stream: 'stderr', text: message(result.error + '\n') });
      if (result.timedOut) unflushed.push({ stream: 'stderr', text: `[md-runbook] timed out after ${formatDuration(plan.timeoutMs)}; process tree killed\n` });
      for (const f of outcome && !outcome.ok ? outcome.failures : []) unflushed.push({ stream: 'stderr', text: message(`[md-runbook] check failed: ${f}\n`) });
      await flush();
      // A value captured as a secret was shown before it was known: redraw the output without it.
      // Also when another capture failed: a secret that matched is redacted anyway.
      const capturedSecrets = outcome?.secretValues ?? [];
      if (capturedSecrets.length > 0) {
        knownSecrets.add(capturedSecrets);
        attemptText = knownSecrets.redact(attemptText);
        await restartOutput(attemptChunks.map((c) => ({ ...c, text: knownSecrets.redact(c.text) })));
      }

      // A preparer can record why it didn't run (declined, proposed) instead of a plain skip.
      const exit = skipped ? (plan.skipExit ?? 'skipped') : exitLabel(result);
      const endedAt = new Date();
      const elapsed = endedAt.getTime() - started.getTime();
      const shellLabel = result.shell?.label;
      // The history preparer (history.ts) stored the earlier runs in the metadata before the run.
      const stored: unknown = cell.metadata?.[HISTORY_KEY];
      const history = isRunHistory(stored) ? stored.history : [];
      const earlier = earlierRuns(history.length);
      const lines = lineRun && linesAttr(lineRun, ranSteps);
      // The ready check answers up or down; either way it passed (check=ok), and Run All goes on.
      const isReady = !lineRun && !skipped && prepareError === undefined && cellPart(cell) === 'ready';
      const answer = isReady && !result.cancelled ? (outcome ? outcome.ok : isSuccess(result)) : undefined;
      const check = isReady ? 'ok' : outcome ? (outcome.ok ? 'ok' : 'failed') : undefined;
      const tries = attempts > 1 && attempt > 0 ? attempt : undefined;
      const status = [
        statusLine(exit, undefined, formatDuration(elapsed)),
        answer !== undefined ? (answer ? 'ready: already up' : 'ready: not up') : check && `check ${check === 'ok' ? 'passed' : 'failed'}`,
        tries && `attempt ${tries}/${attempts}`,
        lines && `lines ${lines}`,
        plan.remote ? `on ${remoteLabel(plan.remote)}` : shellLabel,
        earlier,
      ]
        .filter(Boolean)
        .join(' · ');
      const attrs = {
        exit,
        ran,
        ended: formatLocalIso(endedAt),
        duration: formatDurationAttr(elapsed),
        ...(check ? { check } : {}),
        ...(answer !== undefined ? { ready: answer ? 'up' : 'down' } : {}),
        ...(tries ? { attempts: String(tries) } : {}),
        ...(lines ? { lines } : {}),
        ...plan.attrs,
        ...runnerAttrsOf(notebook, plan.remote),
      };
      cellTranscript?.end({ exit, durationMs: elapsed, ...(check ? { check } : {}), ...(tries ? { attempt: tries, attempts } : {}), ...(lines ? { lines } : {}) });
      const earlierOutput = earlierRunsOutput(history);
      // The text to save: what was shown, without colours, its stderr lines marked (stderr=).
      // A chunk that continues a stderr line isn't marked again (a mark inside a secret hid it from redaction).
      const markErr = stderrMarker();
      const saved = shown.map((c) => (c.stream === 'stderr' ? markErr(c.text) : c.text)).join('');
      // AWS / Google Cloud JSON: a table of the resources with console links, under the output.
      const cloud = cloudOutput(shown.filter((c) => c.stream === 'stdout').map((c) => c.text).join(''));
      if (cloud) await exec.appendOutput([cloud]);
      await exec.appendOutput(earlierOutput ? [statusOutput(status, attrs, saved), earlierOutput] : [statusOutput(status, attrs, saved)]);

      // A cell that was not run counts as success so Run All carries on (a declined confirmation
      // stops it through stopSequence).
      const success = skipped || (isReady ? !result.cancelled : outcome ? outcome.ok : isSuccess(result));
      ended = true;
      exec.end(skipped ? undefined : success, Date.now());
      const run: RunRecord = {
        cell,
        notebook,
        plan,
        result,
        success,
        attrs,
        output: attemptText,
        ...(outcome?.ok ? { captured: outcome.captured } : {}),
        ...(answer !== undefined ? { ready: answer } : {}),
      };
      for (const o of this.pipeline.observers) await o.onDidRunCell?.(run);
      return run;
    } finally {
      if (timer) clearInterval(timer);
      void runningStatus?.end();
      cancelSub?.dispose();
      if (runningAbort && this.running.get(notebook.uri.toString()) === runningAbort) this.running.delete(notebook.uri.toString());
      await cleanup();
      // Something threw: the entry still ends (a no-op when it already has).
      cellTranscript?.end({ exit: 'error', durationMs: Date.now() - started.getTime() });
      if (!ended) {
        try {
          exec.end(false, Date.now());
        } catch {
          // Already ended.
        }
      }
    }
  }

  /**
   * The wrong-cluster guard (core/kubeContext.ts): with the cell's `kube-context=` or the
   * runbook's `kube-context:`, `kubectl config current-context` runs as the cell would (its session
   * shell, its environment and folder); why the cell must not run, or undefined. A pinned cell
   * (kube-context-mode: pin) is checked for the context existing and being current instead.
   */
  private kubeContextRefusal(plan: CellPlan, ctx: PrepareContext, signal: AbortSignal, onNotice: (text: string) => void): Promise<string | undefined> {
    const meta: unknown = ctx.cell.metadata?.[META_KEY];
    const written = wantedKubeContext(parseCellOptions(isCodeMeta(meta) ? meta.info : ''), frontMatterOf(ctx.notebook));
    // A ${param:NAME} was filled in by secrets.ts; one that wasn't refuses the cell.
    let want: string | undefined;
    try {
      want = plan.kubeContext ?? resolveKubeContext(written, () => undefined);
    } catch (e) {
      return Promise.resolve(e instanceof Error ? e.message : String(e));
    }
    return checkKubeContext(want, async (command) => {
      let stdout = '';
      let stderr = '';
      const r = await this.pipeline.executorFor(ctx.notebook).execute(
        { ...plan, source: command, steps: undefined, timeoutMs: KUBE_CONTEXT_TIMEOUT_MS, probe: 'kube-context' },
        { signal, onStdout: (t) => (stdout += t), onStderr: (t) => (stderr += t), onNotice },
        ctx,
      );
      return { exitCode: r.exitCode, stdout, stderr: r.error ?? (r.timedOut ? 'timed out' : stderr) };
    }, plan.kubeContextPinned);
  }

  /**
   * Runs the steps of a line run one after another, each shown as `$ command` before its output.
   * Outside session mode they share a shell kept for this run only. Stops at the first step
   * that fails, or when `beforeStep` says so.
   */
  private async runSteps(
    run: LineRun,
    plan: CellPlan,
    io: ExecuteIO,
    ctx: PrepareContext,
    ranSteps: number[],
    /** Shows everything printed so far in the cell. */
    showOutput: () => Promise<void>,
  ): Promise<ExecuteResult> {
    const executor = this.pipeline.executorFor(ctx.notebook);
    const kind = shellKindForLanguage(plan.language) ?? 'bash';
    const steps = plan.steps ?? [];
    const lineShell = new SessionPool(undefined, undefined, '');
    const ends: (() => void)[] = [];
    const stepCtx: PrepareContext = { ...ctx, lineRun: { shell: lineShell, onEnd: (fn) => ends.push(fn) } };
    let result: ExecuteResult = { exitCode: 0, signal: null, timedOut: false, cancelled: false, durationMs: 0 };
    try {
      for (let i = 0; i < steps.length; i++) {
        if (run.beforeStep) {
          // The output of the line that just ran must be on screen while the run waits.
          if (i > 0) await showOutput();
          if (!(await run.beforeStep(i, ctx.token))) break;
        }
        if (io.signal.aborted) {
          result = { ...result, exitCode: null, cancelled: true };
          break;
        }
        run.onStep?.(i);
        io.onStdout(echoCommand(kind, run.steps[i]!.text));
        const r = await executor.execute({ ...plan, source: steps[i]! }, io, stepCtx);
        ranSteps.push(i);
        result = { ...r, durationMs: result.durationMs + r.durationMs };
        if (!isSuccess(r)) {
          const step = run.steps[i]!;
          if (i < steps.length - 1 && !r.cancelled && !r.timedOut) {
            io.onStderr(`[md-runbook] line ${formatLineRange(step.start, step.end)} failed; the lines after it were not run\n`);
          }
          break;
        }
      }
    } finally {
      run.onStep?.(undefined);
      lineShell.dispose();
      for (const fn of ends) {
        try {
          fn();
        } catch {
          // Best effort (e.g. a terminal already closed).
        }
      }
    }
    return result;
  }
}
