/**
 * A code cell drawn like a VS Code notebook cell: the cell's ▶ (or Stop while it runs) and its
 * last result in the left gutter, the source with syntax colours, a tap on a line opens that
 * command's actions (Run line, Run lines 1-N, Run lines N-end, Check), checked commands get a
 * mark beside them, a status line (checked-lines run, language and options) and the output.
 */
import {
  ParsedCell,
  formatEstimate,
  formatLearned,
  isCodeMeta,
  outputSummary,
  outputVerdict,
  overEstimate,
  parseLineSet,
  shellKindForLanguage,
} from '@md-runbook/core';
import type { CellJoin } from '@md-runbook/core';
import { checkLines, parseCellOptions, rewriteInfoTokens } from '@md-runbook/core/cellOptions';
import { CALL_LABEL_KEYS, callLabel, isCallLanguage } from '@md-runbook/core/call';
import { parseInterval } from '@md-runbook/core/checks';
import { cellRunStatus } from '@md-runbook/core/runStatus';
import { OutputText } from './OutputText';
import { CloudView } from './CloudView';
import { cloudView } from '@md-runbook/core/cloudViews';
import { setLineHintSeen, useOutputSettings } from '../settings/store';
import type { RemotePlatform } from '@md-runbook/ssh';
import { LineStep, stepAtLine } from '@md-runbook/core/steps';
import { ReactNode, memo, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Token, highlightBash } from '../highlight/bash';
import { t } from '../i18n';
import { formatWait, runnability } from '../ssh/cells';
import { LineMode, cellSteps, lineLabel } from '../ssh/lineRuns';
import { Palette, mono, themedStyles, usePalette } from '../theme';
import { Codicon, CodiconName } from '../ui/Codicon';
import type { LintProblem } from '../runbooks/lint';
import { hasRefs } from '../runbooks/copyLine';
import type { StepMarks } from '../runbooks/stepMarks';
import { TimeBar, useNow } from '../ui/TimeBar';

/** The options the checks line shows (checkLines). */
const CHECK_KEYS: ReadonlySet<string> = new Set(['expect', 'expect-not', 'expect-exit']);

export interface CellRun {
  live: string;
  /** Lines (0-based) of the command running now, in a line run. */
  step?: { start: number; end: number };
  /** Step through, waiting before this command. */
  paused?: { step: { start: number; end: number }; next(): void; cont(): void };
  /** retry=: the attempt running, or (with `waitMs`) the one that failed while the next waits. */
  attempt?: { n: number; of: number; waitMs?: number };
  /** When the run started (Date.now()), for the bar against the cell's estimate=. */
  startedAt?: number;
}

export interface CodeCellProps {
  cell: ParsedCell;
  /** The sides drawn as one with the cell there (core cellJoins). */
  join?: CellJoin;
  index: number;
  /** The runbook it is in, as approvals know it (core approvalScope): approvals made on this device count. */
  runbookId?: string;
  /** What the selected host runs, once known (Windows servers run PowerShell and cmd cells). */
  platform?: RemotePlatform;
  /** Commands (their first line) with a breakpoint: a run of the cell pauses before them. */
  breakpoints?: ReadonlySet<number>;
  onToggleBreakpoint?(step: LineStep): void;
  /** The assistant explains one command (shown when there is an assistant). */
  onExplainLine?(step: LineStep): void;
  /** Copy Line with Values: the command on the clipboard, its values filled in (secrets stay references). */
  onCopyLine?(step: LineStep): void;
  /** Pause Before This Step / Notify Me When It Starts, set for this session. */
  marks?: StepMarks;
  /** A tap on a mark takes it off. */
  onClearMark?(which: keyof StepMarks): void;
  /** Shown under the cell (the approval card of a proposal). */
  below?: ReactNode;
  /** A host is chosen: runs are possible. */
  canRun: boolean;
  /** A runbook call's estimate: what it runs (seconds), or null when that is known only when it runs. */
  callEstimate?: number | null;
  /** No estimate=: the usual time of its runs that passed (seconds), shown as `est. ~1m`. */
  learnedEstimate?: number;
  running: CellRun | undefined;
  /** Another cell is running. */
  busy: boolean;
  /** Texts of the checked commands. */
  checked: ReadonlySet<string>;
  onRun(mode?: LineMode, line?: number): void;
  onStop(): void;
  onToggleCheck(step: LineStep): void;
  /** Uncheck All Lines: shown next to Run checked lines. */
  onUncheckAll?(): void;
  /** The cell's own actions (⋯ on its status line, or a long press). */
  onActions?(): void;
  /** What lint found in the cell (as the extension's problem markers), each under the cell. */
  problems?: readonly LintProblem[];
  /** Rename a misspelled option to lint's suggestion (the "did you mean" fix). */
  onFix?(from: string, to: string): void;
  /** A runbook call with an empty body: add the comment that names what it runs (lint's fix). */
  onAddComment?(): void;
}

export const CodeCell = memo(function CodeCell(p: CodeCellProps) {
  const { cell, index, running } = p;
  const styles = useStyles();
  const c = usePalette();
  const can = runnability(cell, p.runbookId, p.platform);
  const isBash = cell.kind === 'code' && shellKindForLanguage(cell.languageId) === 'bash';
  // AWS / Google Cloud JSON in the saved output (without its stderr lines): a list with console links.
  const { cloudViews: showCloud, lineHintSeen } = useOutputSettings();
  const saved = cell.output;
  const cloud = useMemo(() => {
    if (!showCloud || !saved) return undefined;
    const errLines = parseLineSet(saved.attrs.stderr);
    return cloudView(
      saved.text
        .split('\n')
        .filter((_, i) => !errLines.has(i))
        .join('\n'),
    );
  }, [showCloud, saved]);
  const lines = useMemo(
    () => (isBash ? highlightBash(cell.value) : cell.value.split('\n').map((l): Token[] => [{ text: l, kind: 'plain' }])),
    [cell.value, isBash],
  );
  const shell = can.ok ? can.shell : undefined;
  // The React Compiler memoizes this (a manual useMemo over the union-typed verdict confuses it).
  const steps = shell === undefined ? [] : cellSteps(cell.value, shell);
  const [selected, setSelected] = useState<LineStep | undefined>();
  // The selection is a command of the current text (an edit may have moved it).
  const sel = selected && steps.find((s) => s.start === selected.start && s.text === selected.text);
  const checkedSteps = steps.filter((s) => p.checked.has(s.text));
  // A runbook call (```runbook) runs too: ▷ opens its copy and runs it there (runbooks/calls.ts).
  const isCall = !can.ok && can.why === 'call';
  const runnable = (can.ok || isCall) && p.canRun;
  // The same verdict as the ✓/✗ of the output's summary line (a check decides over the exit code).
  const verdict = running || cell.output?.attrs.exit === undefined ? undefined : outputVerdict(cell.output.attrs);
  const last: { icon: CodiconName; color: string; label: string } | undefined =
    verdict === 'ok'
      ? { icon: 'check', color: c.ok, label: t.ranOk }
      : verdict === 'failed'
        ? { icon: 'error', color: c.error, label: t.ranFailed }
        : undefined;
  // estimate=: how long the cell takes; while it runs, a bar against it (full at it, then "over").
  const declared = p.callEstimate ?? (isCodeMeta(cell.meta) ? parseCellOptions(cell.meta.info).estimateSeconds : undefined);
  const estimate = declared ?? p.learnedEstimate;
  /** A learned estimate reads `~1m`: it is not in the file. */
  const fmtEst = declared === undefined && p.learnedEstimate !== undefined ? formatLearned : formatEstimate;
  // A runbook call: what it runs (name → src · section), first on its status line, as in VS Code.
  const what = isCodeMeta(cell.meta) && isCallLanguage(cell.languageId) ? callLabel(cell.meta.info, cell.value) : undefined;
  // The fence options as written, but estimate= once: the chip beside them shows it. A call's
  // name=, src= and section= once too: its label shows them.
  // What the block checks: a line of its own under the options (they leave it out), as in VS Code.
  const checks = isCodeMeta(cell.meta) ? checkLines(cell.meta.info) : [];
  const shownElsewhere = (key: string): boolean =>
    (key === 'estimate' && estimate !== undefined) ||
    (what !== undefined && CALL_LABEL_KEYS.has(key)) ||
    (checks.length > 0 && CHECK_KEYS.has(key));
  const info = isCodeMeta(cell.meta)
    ? estimate !== undefined || what !== undefined || checks.length > 0
      ? rewriteInfoTokens(cell.meta.info, (tok) => (shownElsewhere(tok.key.toLowerCase()) ? '' : undefined))
      : cell.meta.info
    : cell.languageId;
  // After a run noticeably over the estimate: by how much (core's overEstimate), beside the output.
  const tookSeconds = cell.output?.attrs.duration !== undefined ? parseInterval(cell.output.attrs.duration) : undefined;
  const overBy = declared !== undefined && tookSeconds !== undefined ? overEstimate(tookSeconds / 1000, declared) : undefined;
  // While it runs: `running · 12s of about 30s · attempt 2/5`, as in VS Code (core cellRunStatus),
  // with a bar against the estimate; a counter without one.
  const now = useNow(running?.startedAt !== undefined);
  const elapsed = running?.startedAt !== undefined ? Math.max(0, (now - running.startedAt) / 1000) : undefined;
  const status =
    elapsed !== undefined
      ? cellRunStatus({
          elapsedSeconds: elapsed,
          ...(estimate !== undefined ? { estimateSeconds: estimate } : {}),
          ...(running?.attempt ? { attempt: running.attempt.n, attempts: running.attempt.of } : {}),
        })
      : undefined;
  const problems = p.problems ?? NO_PROBLEMS;
  // The worst problem on each source line, for a mark beside it.
  const problemLines = new Map<number, LintProblem['severity']>();
  for (const pr of problems) {
    const n = pr.cell?.sourceLine;
    if (n !== undefined && problemLines.get(n) !== 'error') problemLines.set(n, pr.severity);
  }

  const tapLine = (line: number): void => {
    if (!can.ok) return;
    // Found: the hint under the cells' commands has done its job.
    if (!lineHintSeen) setLineHintSeen();
    const step = stepAtLine(steps, line);
    setSelected(step && sel?.start !== step.start ? step : undefined);
  };
  const act = (mode: LineMode, line: number): void => {
    setSelected(undefined);
    p.onRun(mode, line);
  };

  return (
    <Pressable
      testID={`cell-${index}`}
      style={[styles.cell, p.join?.above && styles.joinAbove, p.join?.below && styles.joinBelow]}
      onLongPress={p.onActions}
      delayLongPress={400}
      accessible={false}
    >
      {p.join?.above || p.join?.below ? <View style={styles.joinBar} /> : null}
      <View style={styles.row}>
        <View style={styles.gutter}>
          {running ? (
            <>
              <Pressable
                testID={`cell-${index}-stop`}
                accessibilityRole="button"
                aria-label={t.stopCell}
                accessibilityLabel={t.stopCell}
                hitSlop={8}
                onPress={p.onStop}
                style={styles.gutterButton}
              >
                <Codicon name="debug-stop" size={18} color={c.error} />
              </Pressable>
              <ActivityIndicator size="small" color={c.muted} style={styles.spinner} />
            </>
          ) : runnable ? (
            <Pressable
              testID={`cell-${index}-run`}
              accessibilityRole="button"
              aria-label={t.runCell}
              accessibilityLabel={t.runCell}
              accessibilityState={{ disabled: p.busy }}
              disabled={p.busy}
              hitSlop={8}
              onPress={() => p.onRun()}
              style={[styles.gutterButton, p.busy && styles.disabled]}
            >
              <Codicon name="play" size={18} color={c.text} />
            </Pressable>
          ) : null}
          {last ? (
            <View testID={`cell-${index}-status`} accessibilityLabel={last.label} style={styles.lastStatus}>
              <Codicon name={last.icon} size={14} color={last.color} />
            </View>
          ) : null}
        </View>
        <View style={styles.editor}>
          {lines.map((tokens, n) => {
            const inSel = sel !== undefined && n >= sel.start && n <= sel.end;
            const paused = running?.paused?.step;
            const inRun = paused
              ? n >= paused.start && n <= paused.end
              : running?.step !== undefined && n >= running.step.start && n <= running.step.end;
            const step = stepAtLine(steps, n);
            const isChecked = step !== undefined && step.start === n && p.checked.has(step.text);
            const isBreak = step !== undefined && step.start === n && (p.breakpoints?.has(n) ?? false);
            const problemHere = problemLines.get(n);
            return (
              <View key={n}>
                <Pressable
                  testID={`cell-${index}-line-${n}`}
                  accessibilityRole="button"
                  accessibilityHint={t.lineTapA11yHint}
                  onPress={() => tapLine(n)}
                  disabled={!can.ok || running !== undefined}
                  style={[styles.line, inSel && styles.lineSelected, inRun && (paused ? styles.linePaused : styles.lineRunning)]}
                >
                  <View style={styles.mark}>
                    {isBreak ? (
                      <View testID={`cell-${index}-line-${n}-dot`}>
                        <Codicon name="circle-filled" size={10} color={c.error} />
                      </View>
                    ) : isChecked ? (
                      <Codicon name="pass-filled" size={12} color={c.accent} />
                    ) : problemHere ? (
                      <View testID={`cell-${index}-line-${n}-problem`}>
                        <Codicon name={SEVERITY_ICON[problemHere]} size={12} color={severityColor(problemHere, c)} />
                      </View>
                    ) : null}
                  </View>
                  <Text style={styles.source}>{tokenText(tokens, c)}</Text>
                </Pressable>
                {sel && n === sel.end && !running ? (
                  <LineActions
                    index={index}
                    step={sel}
                    steps={steps}
                    canRun={runnable && !p.busy}
                    checked={p.checked.has(sel.text)}
                    onAct={act}
                    onToggleCheck={() => p.onToggleCheck(sel)}
                    breakpoint={p.breakpoints?.has(sel.start) ?? false}
                    {...(p.onToggleBreakpoint ? { onToggleBreakpoint: () => p.onToggleBreakpoint!(sel) } : {})}
                    {...(p.onExplainLine ? { onExplain: () => p.onExplainLine!(sel) } : {})}
                    {...(p.onCopyLine ? { onCopy: () => p.onCopyLine!(sel) } : {})}
                    onClose={() => setSelected(undefined)}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      </View>
      {/* Until the first tap on a line: that a line has actions of its own (they are not in sight). */}
      {!lineHintSeen && can.ok && runnable && !running && steps.length > 1 ? (
        <Text testID={`cell-${index}-line-hint`} style={styles.lineHint}>
          {t.lineTapHint}
        </Text>
      ) : null}
      <View style={styles.statusLine}>
        <View style={styles.statusLeft}>
          {what ? (
            <View testID={`cell-${index}-call`} accessible accessibilityLabel={what.tooltip.replace(/\n/g, '. ')} style={styles.callLabel}>
              <Codicon name="references" size={12} color={c.muted} />
              <Text testID={`cell-${index}-call-text`} style={styles.statusText} numberOfLines={1}>
                {what.text}
              </Text>
            </View>
          ) : null}
          {can.ok && runnable && !running ? (
            <View style={styles.statusButtons}>
              {steps.length > 1 ? (
                <Pressable
                  testID={`cell-${index}-step`}
                  accessibilityRole="button"
                  disabled={p.busy}
                  onPress={() => p.onRun('step', 0)}
                  style={[styles.statusButton, p.busy && styles.disabled]}
                >
                  <Codicon name="debug-step-over" size={12} color={c.link} />
                  <Text style={styles.statusLink}>{t.stepThrough}</Text>
                </Pressable>
              ) : null}
              {checkedSteps.length > 0 ? (
                <Pressable
                  testID={`cell-${index}-run-checked`}
                  accessibilityRole="button"
                  disabled={p.busy}
                  onPress={() => p.onRun('checked', 0)}
                  style={[styles.statusButton, p.busy && styles.disabled]}
                >
                  <Codicon name="play" size={12} color={c.link} />
                  <Text style={styles.statusLink}>{t.runChecked(checkedSteps.length)}</Text>
                </Pressable>
              ) : null}
              {checkedSteps.length > 0 && p.onUncheckAll ? (
                <Pressable
                  testID={`cell-${index}-uncheck-all`}
                  accessibilityRole="button"
                  accessibilityLabel={t.uncheckAll}
                  accessibilityHint={t.uncheckAllHint}
                  onPress={p.onUncheckAll}
                  style={styles.statusButton}
                >
                  <Codicon name="circle-large-outline" size={12} color={c.link} />
                  <Text style={styles.statusLink}>{t.uncheckAll}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
        {/* The marks a reader put on the step (VS Code's status items): a tap takes one off. */}
        {p.marks?.pause ? (
          <Pressable
            testID={`cell-${index}-pauses`}
            accessibilityRole="button"
            accessibilityLabel={t.pausesHere}
            accessibilityHint={t.pausesHereHint}
            onPress={() => p.onClearMark?.('pause')}
            hitSlop={6}
            style={styles.estimate}
          >
            <Codicon name="debug-pause" size={12} color={c.warningText} />
            <Text style={styles.statusLink}>{t.pausesHere}</Text>
          </Pressable>
        ) : null}
        {p.marks?.notify ? (
          <Pressable
            testID={`cell-${index}-notifies`}
            accessibilityRole="button"
            accessibilityLabel={t.notifiesHere}
            accessibilityHint={t.notifiesHereHint}
            onPress={() => p.onClearMark?.('notify')}
            hitSlop={6}
            style={styles.estimate}
          >
            <Codicon name="bell" size={12} color={c.link} />
            <Text style={styles.statusLink}>{t.notifiesHere}</Text>
          </Pressable>
        ) : null}
        {estimate !== undefined || p.callEstimate === null ? (
          <View testID={`cell-${index}-estimate`} style={styles.estimate}>
            <Codicon name="watch" size={12} color={c.muted} />
            <Text style={styles.statusText}>{estimate !== undefined ? t.estimate(fmtEst(estimate)) : t.estimateUnknownUntilRun}</Text>
          </View>
        ) : null}
        <Text style={styles.statusText} numberOfLines={1}>
          {info}
        </Text>
        {p.onActions ? (
          <Pressable
            testID={`cell-${index}-actions`}
            accessibilityRole="button"
            accessibilityLabel={t.cellActions}
            onPress={p.onActions}
            hitSlop={8}
          >
            <Codicon name="ellipsis" size={14} color={c.link} />
          </Pressable>
        ) : null}
      </View>
      {checks.length > 0 ? (
        <View accessible accessibilityLabel={checks.join('. ')} style={styles.checks}>
          <Codicon name="pass" size={12} color={c.muted} />
          <Text testID={`cell-${index}-checks`} style={styles.statusText}>
            {checks.join(' · ')}
          </Text>
        </View>
      ) : null}
      {/* Why it doesn't run here: a line of its own (beside the options it was squeezed to a sliver). */}
      {!can.ok ? (
        <Text testID={`cell-${index}-why`} style={[styles.why, (can.why === 'proposed' || can.why === 'unverified') && styles.whyProposed]}>
          {t.notRunnable[can.why](can.detail)}
        </Text>
      ) : null}
      {problems.length > 0 ? (
        <View testID={`cell-${index}-problems`} style={styles.problems}>
          {problems.map((pr, i) => (
            <ProblemRow
              key={i}
              id={`cell-${index}-problem-${i}`}
              problem={pr}
              {...(p.onFix ? { onFix: p.onFix } : {})}
              {...(p.onAddComment ? { onAddComment: p.onAddComment } : {})}
            />
          ))}
        </View>
      ) : null}
      {running ? (
        <View testID={`cell-${index}-live`} style={styles.output}>
          {running.paused ? (
            <View testID={`cell-${index}-paused`} style={styles.stepBar}>
              <Codicon name="debug-pause" size={14} color={c.warning} />
              <Text style={styles.outputHeader}>{t.pausedBefore(lineLabel(running.paused.step))}</Text>
              <Pressable
                testID={`cell-${index}-step-next`}
                accessibilityRole="button"
                onPress={running.paused.next}
                style={styles.statusButton}
              >
                <Codicon name="debug-step-over" size={14} color={c.link} />
                <Text style={styles.statusLink}>{t.runNext}</Text>
              </Pressable>
              <Pressable
                testID={`cell-${index}-step-continue`}
                accessibilityRole="button"
                onPress={running.paused.cont}
                style={styles.statusButton}
              >
                <Codicon name="debug-continue" size={14} color={c.link} />
                <Text style={styles.statusLink}>{t.continueRun}</Text>
              </Pressable>
            </View>
          ) : (
            <Text testID={`cell-${index}-running`} style={styles.outputHeader}>
              {running.step ? (
                t.runningLine(lineLabel(running.step))
              ) : running.attempt?.waitMs !== undefined ? (
                t.retryWaiting(running.attempt.n, running.attempt.of, formatWait(running.attempt.waitMs))
              ) : status ? (
                <Text testID={`cell-${index}-timing-text`} style={status.over ? styles.overText : undefined}>
                  {status.line}
                </Text>
              ) : (
                t.running
              )}
            </Text>
          )}
          {status?.fraction !== undefined && !running.step && running.attempt?.waitMs === undefined ? (
            <View testID={`cell-${index}-timing`} style={styles.timing}>
              <TimeBar fraction={status.fraction} over={status.over} />
            </View>
          ) : null}
          {/* Redacted on screen too, as in VS Code (mdRunbook.redaction.applyToLiveOutput): as it arrives (safety.ts liveWindow). */}
          {running.live !== '' ? <OutputText style={styles.outputText} text={running.live} /> : null}
        </View>
      ) : cell.output ? (
        <View testID={`cell-${index}-output`} style={styles.output}>
          <Text style={styles.outputHeader}>
            {t.output}
            {' · '}
            {outputSummary(cell.output.attrs)}
            {/* Against an estimate= in the file only: a learned one comes from this very run. */}
            {declared !== undefined && tookSeconds !== undefined ? (
              <Text testID={`cell-${index}-took`} style={overBy !== undefined ? styles.overText : undefined}>
                {' · '}
                {overBy !== undefined ? t.tookOver(formatEstimate(declared), formatEstimate(overBy)) : t.estimate(formatEstimate(declared))}
              </Text>
            ) : null}
          </Text>
          {cell.output.text !== '' ? (
            <OutputText style={styles.outputText} text={cell.output.text} stderr={cell.output.attrs.stderr} />
          ) : null}
          {cloud ? <CloudView testID={`cell-${index}-cloud`} view={cloud} /> : null}
        </View>
      ) : null}
      {p.below}
    </Pressable>
  );
});

const NO_PROBLEMS: readonly LintProblem[] = [];

/** A problem's mark: error and warning in their colour; info (a prose note, never on a code cell today) muted. */
const SEVERITY_ICON = { error: 'error', warning: 'warning', info: 'lightbulb' } as const;
const severityColor = (severity: LintProblem['severity'], c: Palette): string =>
  severity === 'error' ? c.error : severity === 'warning' ? c.warning : c.muted;

/**
 * One lint problem: its icon, where it is (a line of the cell, or the cell's options) and the
 * message, with the "did you mean" fix as a button when there is one. Also the runbook's
 * problems card uses it.
 */
export function ProblemRow({
  id,
  problem,
  where,
  onFix,
  onAddComment,
  onPress,
}: {
  id: string;
  problem: LintProblem;
  /** Overrides the "Line N" label (the runbook's problems card names the cell). */
  where?: string;
  onFix?(from: string, to: string): void;
  /** An empty runbook call: add the comment `problem.addComment` as its body. */
  onAddComment?(): void;
  /** Tapping the message (the problems card: go to the cell). */
  onPress?(): void;
}) {
  const styles = useStyles();
  const c = usePalette();
  const label = where ?? (problem.cell?.sourceLine !== undefined ? t.problemLine(problem.cell.sourceLine + 1) : undefined);
  const message = (
    <Text style={styles.problemText}>
      {label ? <Text style={styles.problemWhere}>{`${label} · `}</Text> : null}
      {problem.message}
    </Text>
  );
  return (
    <View testID={id} style={styles.problem}>
      <View
        accessibilityLabel={
          problem.severity === 'error' ? t.problemError : problem.severity === 'warning' ? t.problemWarning : t.problemInfo
        }
        style={styles.problemIcon}
      >
        <Codicon name={SEVERITY_ICON[problem.severity]} size={13} color={severityColor(problem.severity, c)} />
      </View>
      <View style={styles.problemBody}>
        {onPress ? (
          <Pressable testID={`${id}-go`} accessibilityRole="link" onPress={onPress}>
            {message}
          </Pressable>
        ) : (
          message
        )}
        {problem.fix && onFix ? (
          <Pressable
            testID={`${id}-fix`}
            accessibilityRole="button"
            onPress={() => onFix(problem.fix!.option, problem.fix!.to)}
            style={styles.statusButton}
          >
            <Codicon name="lightbulb" size={12} color={c.link} />
            <Text style={styles.statusLink}>{t.fixOption(problem.fix.option, problem.fix.to)}</Text>
          </Pressable>
        ) : null}
        {problem.addComment !== undefined && onAddComment ? (
          <Pressable testID={`${id}-add-comment`} accessibilityRole="button" onPress={onAddComment} style={styles.statusButton}>
            <Codicon name="lightbulb" size={12} color={c.link} />
            <Text style={styles.statusLink}>{t.addCallComment}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

function LineActions(p: {
  index: number;
  step: LineStep;
  steps: readonly LineStep[];
  canRun: boolean;
  checked: boolean;
  onAct(mode: LineMode, line: number): void;
  onToggleCheck(): void;
  breakpoint: boolean;
  onToggleBreakpoint?(): void;
  onExplain?(): void;
  onCopy?(): void;
  onClose(): void;
}) {
  const styles = useStyles();
  const c = usePalette();
  const first = p.steps[0]!;
  const last = p.steps[p.steps.length - 1]!;
  const id = `cell-${p.index}-line-${p.step.start}`;
  const action = (key: string, icon: CodiconName, label: string, onPress: () => void, enabled = p.canRun) => (
    <Pressable
      key={key}
      testID={`${id}-${key}`}
      accessibilityRole="button"
      accessibilityState={{ disabled: !enabled }}
      disabled={!enabled}
      onPress={onPress}
      style={[styles.action, !enabled && styles.disabled]}
    >
      <Codicon name={icon} size={14} color={c.link} />
      <Text style={styles.actionText}>{label}</Text>
    </Pressable>
  );
  return (
    <View testID={`${id}-actions`} style={styles.actions}>
      {action('run', 'play', t.runLine(lineLabel(p.step)), () => p.onAct('at', p.step.start))}
      {p.step !== first && p.step.start !== first.start
        ? action('run-to', 'run-above', t.runLinesTo(lineLabel({ start: first.start, end: p.step.end })), () => p.onAct('to', p.step.start))
        : null}
      {p.step.start !== last.start
        ? action('run-from', 'run-below', t.runLinesFrom(lineLabel({ start: p.step.start, end: last.end })), () =>
            p.onAct('from', p.step.start),
          )
        : null}
      {p.step.start !== last.start ? action('step-from', 'debug-step-over', t.stepFromHere, () => p.onAct('stepFrom', p.step.start)) : null}
      {action('check', p.checked ? 'pass-filled' : 'circle-large-outline', p.checked ? t.uncheckLine : t.checkLine, p.onToggleCheck, true)}
      {p.onToggleBreakpoint
        ? action('breakpoint', 'circle-filled', p.breakpoint ? t.removeBreakpoint : t.addBreakpoint, p.onToggleBreakpoint, true)
        : null}
      {/* As VS Code's hover: Copy with values when the command has ${…} references, else Copy. */}
      {p.onCopy ? action('copy', 'copy', hasRefs(p.step.text) ? t.copyWithValues : t.copyLine, p.onCopy, true) : null}
      {p.onExplain ? action('explain', 'sparkle', t.explainLine, p.onExplain, true) : null}
      <Pressable
        testID={`${id}-close`}
        accessibilityRole="button"
        aria-label={t.closeActions}
        accessibilityLabel={t.closeActions}
        onPress={p.onClose}
        style={styles.action}
      >
        <Codicon name="close" size={14} color={c.muted} />
      </Pressable>
    </View>
  );
}

function tokenText(tokens: readonly Token[], c: Palette) {
  // An empty line still needs its height.
  if (tokens.length === 0) return ' ';
  return tokens.map((tok, i) =>
    tok.kind === 'plain' ? (
      tok.text
    ) : (
      <Text key={i} style={{ color: c.syntax[tok.kind] }}>
        {tok.text}
      </Text>
    ),
  );
}

const useStyles = themedStyles((c) => ({
  cell: { marginVertical: 8 },
  // As one with the ↓ line above or the ↑ line below it: no gap there, and their bar goes on
  // beside the block (MarkdownView's `joined`, at the gutter's right edge).
  joinAbove: { marginTop: 0, paddingTop: 4 },
  joinBelow: { marginBottom: 0, paddingBottom: 4 },
  joinBar: { position: 'absolute', left: 34 - 3, top: 0, bottom: 0, width: 3, backgroundColor: c.quoteBorder, pointerEvents: 'none' },
  row: { flexDirection: 'row' },
  gutter: { width: 34, alignItems: 'center', paddingTop: 6, gap: 6 },
  gutterButton: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center', borderRadius: 14 },
  spinner: { transform: [{ scale: 0.8 }] },
  lastStatus: { alignItems: 'center' },
  disabled: { opacity: 0.4 },
  editor: {
    flex: 1,
    backgroundColor: c.codeBackground,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 4,
    paddingVertical: 8,
    overflow: 'hidden',
  },
  line: { flexDirection: 'row', paddingRight: 8, minHeight: 20 },
  lineSelected: { backgroundColor: c.lineHighlight },
  lineRunning: { backgroundColor: c.dark ? '#4b4b18' : '#ffff6680' },
  linePaused: { backgroundColor: c.dark ? '#264f78' : '#cce5ff' },
  statusButtons: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  stepBar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  mark: { width: 18, alignItems: 'center', justifyContent: 'center' },
  source: { flex: 1, fontFamily: mono, fontSize: 13, lineHeight: 20, color: c.syntax.operator },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
    marginVertical: 2,
    backgroundColor: c.background,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: c.border,
  },
  action: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 6, paddingHorizontal: 8, borderRadius: 4 },
  actionText: { fontSize: 13, color: c.link },
  statusLine: { flexDirection: 'row', alignItems: 'center', marginLeft: 34, paddingHorizontal: 4, paddingTop: 4, minHeight: 24, gap: 8 },
  statusLeft: { flex: 1 },
  callLabel: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  statusText: { fontSize: 12, color: c.muted, flexShrink: 1 },
  lineHint: { fontSize: 12, color: c.muted, marginLeft: 38, paddingHorizontal: 4, paddingTop: 2 },
  checks: { flexDirection: 'row', alignItems: 'center', gap: 4, marginLeft: 38, paddingHorizontal: 4, paddingTop: 2 },
  why: { fontSize: 12, lineHeight: 17, color: c.muted, marginLeft: 38, paddingHorizontal: 4, paddingTop: 2 },
  whyProposed: { color: c.warningText },
  problems: { marginLeft: 38, paddingHorizontal: 4, paddingTop: 4, gap: 6 },
  problem: { flexDirection: 'row', gap: 6, alignItems: 'flex-start' },
  problemIcon: { paddingTop: 2 },
  problemBody: { flex: 1, gap: 4, alignItems: 'flex-start' },
  problemText: { fontSize: 12, lineHeight: 17, color: c.text },
  problemWhere: { color: c.muted },
  statusButton: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  statusLink: { fontSize: 12, color: c.link },
  output: { marginLeft: 34, marginTop: 4, paddingHorizontal: 8, paddingVertical: 6, gap: 4 },
  outputHeader: { fontSize: 12, color: c.muted },
  estimate: { flexDirection: 'row', alignItems: 'center', gap: 3, flexShrink: 0 },
  timing: { flexDirection: 'row', alignItems: 'center', marginTop: 6, marginBottom: 4 },
  overText: { color: c.warningText },
  outputText: { fontFamily: mono, fontSize: 13, lineHeight: 19, color: c.text },
}));
