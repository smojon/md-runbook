import { callFromAttrs, isCallLanguage, isDynamicSrc, parseCall } from '@md-runbook/core/call';
import { activeCall, callCells, callReader, finishCall, prefetchCalls, recordCallCopy, startCall, useCalledTexts } from '../runbooks/calls';
import * as Clipboard from 'expo-clipboard';
import { Link, Stack, router } from 'expo-router';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { askAutorun, autorunDone as forgetAutorun } from '../runbooks/autorun';
import { LinkContext, forgetLinkContext, linkContext, setRunbookBusy } from '../runbooks/linkContext';
import { Alert, FlatList, Linking, Platform, Pressable, ScrollView, Text, TextInput, View, useWindowDimensions } from 'react-native';
import {
  MILESTONES,
  Milestone,
  formatNote,
  lastRanCell,
  withBlockAfterCell,
  withBlockAfterFrontMatter,
  withBlockAtEnd,
  withFrontMatterValues,
} from '@md-runbook/core/incident';
import { qrMatrix } from '@md-runbook/core/qr';
import {
  recordDigest,
  recordSigners,
  recordStatement,
  recordStatus,
  withRecordCosigner,
  withRecordSignature,
} from '@md-runbook/core/record';
import { Points } from '../ui/Points';
import { QrView } from '../ui/QrView';
import { Toggle } from '../ui/Toggle';
import {
  DEFAULT_WRITE_OPTIONS,
  ParsedCell,
  checkNextItem,
  clearCellOutputs,
  clearOutputBlocks,
  formatDurationAttr,
  formatLocalIso,
  isCodeMeta,
  loadedOutputEntry,
  nextHistory,
  parse,
  setCellOutput,
  shellKindForLanguage,
  taskItems,
} from '@md-runbook/core';
import { isManualMark, stepState } from '@md-runbook/core/progress';
import type { Captured } from '@md-runbook/core/checks';
import { DEFAULT_POLICY, PolicyResult, approvalScope, evaluatePolicy } from '@md-runbook/core/policy';
import { proposalOf } from '@md-runbook/core/proposal';
import { fillShown, findRefs, parseFrontMatter } from '@md-runbook/core/secrets';
import { cellRefs, parseCellOptions } from '@md-runbook/core/cellOptions';
import { parseInterval } from '@md-runbook/core/checks';
import { SignedStatus, readSignature, signedStatus, signerNames } from '@md-runbook/core/signing';
import {
  copyRefusal,
  derivedRefFor,
  highestVersion,
  keysForLibrary,
  libraryRefOf,
  libraryState,
  loadLibraryMemory,
  useLibrary,
  useLibraryCopyState,
  useOwnKeysState,
} from '../runbooks/library';
import { qrLink, runbookAddress } from '../runbooks/address';
import { useRuntimeConfig } from '../settings/runtimeConfig';
import { SignatureState, coverage, loadTrustedSigners, shownName, unsignedRunnable } from '../signing/trust';
import { factsLabel, sigLabel } from './LibrarySection';
import { CHEAT_SHEET_URL } from '../helpLinks';
import { lastRunContext, runContextText } from '../runbooks/runContext';
import { textProgress } from '@md-runbook/core/textProgress';
import { runProgressLine, spokenSteps, stepFailed } from '@md-runbook/core/runStatus';
import { headingsOf } from '@md-runbook/core/title';
import type { Progress, RunbookEstimate } from '@md-runbook/core';
import {
  callEstimate,
  formatEstimate,
  finishTime,
  remaining,
  runbookEstimate,
  stepLabel,
  textEstimateSteps,
  textPartStates,
} from '@md-runbook/core/estimate';
import { TeardownCard } from '../cells/TeardownCard';
import { ManualCard } from '../cells/ManualCard';
import {
  ManualItem,
  PreflightPart,
  StepNeed,
  StepsRow,
  cellGroups,
  cellTitles,
  lastCodeCell,
  preflightParts,
  stepsRows,
  uncheckedBefore,
  withItemSet,
  withItemTicked,
} from '../runbooks/steps';
import { StepsHeadAction, StepsHeader, StepsView } from '../ui/StepsView';
import type { StepAnswer, StepsAnswers } from '../ui/StepsList';
import { ViewSwitch } from '../ui/ViewSwitch';
import { loadViewModes, setViewMode, useViewMode } from '../runbooks/viewMode';

import { BarSegment, TimeBar, useNow } from '../ui/TimeBar';
import { COVERED, ProgressRail, RAIL_WIDTH, RailChapter, RailState, RailTick } from '../ui/ProgressRail';
import { LineStep } from '@md-runbook/core/steps';
import { hostKeyId, signSshsig } from '@md-runbook/ssh';
import { Reviewed, approvalOf, approveCell, rejectCell } from '../approvals/store';
import { AssistantSheet } from '../assistant/AssistantSheet';
import { useAssistant } from '../assistant/useAssistant';
import { ApproveCard } from '../cells/ApproveCard';
import { ConfirmCard } from '../cells/ConfirmCard';
import { PauseCard } from '../cells/PauseCard';
import { LaunchError, launchModel, startValues } from '../runbooks/launch';
import { LaunchSheet, LaunchTyped } from '../ui/LaunchSheet';
import { MarksByCell, NO_MARKS, StepMarks, cellIdentities, remapByCell, toggleMark } from '../runbooks/stepMarks';
import { CellRef, cellRef, cellRefIn, resolveCell, resolveIn, runRules, sameRules } from '../runbooks/cellRef';
import { DiffSheet } from '../cells/DiffSheet';
import { DiffLine, lineDiff } from '../cells/lineDiff';
import { CodeCell, ProblemRow } from '../cells/CodeCell';
import { LintProblem, RunbookProblems, addCallComment, fixCellOption, runbookProblems } from '../runbooks/lint';
import { Codicon } from '../ui/Codicon';
import { SaveBar } from '../cells/SaveBar';
import { Host, getHost, hostLabel, pinHostKey, useHosts } from '../hosts/store';
import { t } from '../i18n';
import { countTaskBoxes } from '../markdown/MarkdownView';
import { NotedMarkdown } from '../cells/NotedMarkdown';
import { withNoteText, withoutNote } from '../runbooks/notes';
import {
  LastInput,
  ParamSpec,
  ago,
  checkParam,
  lastInputs,
  paramValues as storedParamValues,
  rememberInput,
  runbookParams,
  setParamValue,
  useParamValues,
} from '../runbooks/params';
import { canDownload } from '../runbooks/files';
import { saveRunbook } from '../runbooks/save';
import { exportRecordJson, exportReport, requestCosign, shareRunbook } from '../share/export';
import { addRunbook, getRunbook, Runbook, runbookNamed, updateRunbookText, useRunbooks, withoutFrontMatter } from '../runbooks/store';
import { historySize, notifyRuns, outputSettings, signerName } from '../settings/store';
import { LiveOutput, NO_LIVE_OUTPUT, liveWindow } from '../settings/safety';
import { SignCard, SignRequest, cosignRefusedText } from '../signing/SignCard';
import {
  CosignCheck,
  SignInput,
  SignTrust,
  cosignCheck,
  cosignRunbook,
  cosignTrusted,
  planSigning,
  publishedRef,
  samePlan,
  signRunbook,
  withSignedBlock,
} from '../signing/sign';
import { appKey } from '../ssh/appKey';
import { fingerprint } from '../ssh/fingerprint';
import { LineMode, isStepping, lineLabel, planLines } from '../ssh/lineRuns';
import { confirmationOf, runnability } from '../ssh/cells';
import { disconnect, isConnected } from '../ssh/connections';
import { NeededValue, runCell } from '../ssh/runCell';
import { withValues } from '../runbooks/copyLine';
import { forgetStepHistory, learnedFor, loadStepHistory, recordStepRun, useStepHistory } from '../runbooks/history';
import { loadSecretNames, storeSecret, useSecretNames } from '../secrets/store';
import { transportReady } from '../ssh/transport';
import { mono, themedStyles, usePalette } from '../theme';
import { ActionGroup, ActionsSheet, AppAction } from '../ui/ActionsSheet';
import { RunsSheet } from '../ui/RunsSheet';
import { LibraryPublishSheet, PublishRequest } from '../ui/LibraryPublishSheet';
import { runLogKey } from '../runbooks/runLog';
import { NotifyOfferCard } from '../notifications/OfferCard';
import { useOpenRequest } from '../notifications/open';
import { declineNotifications, notificationsSupported, notifyStepStarted, shouldOffer, turnOnNotifications } from '../notifications/runs';
import { EndedNote, RunPhase, useRunNotifications } from '../notifications/useRunNotifications';
import { reportRequiredText } from '@md-runbook/core/runReport';
import { ReportConsentCard, ReportRequiredCard } from '../reports/ReportCards';
import { agreeRequired, reportGate } from '../reports/send';
import { useReportWhenOver, useRunReports } from '../reports/useRunReports';

/** Runbooks whose teardown was declined (Leave it up): Run all doesn't offer it again until the app restarts. */
const teardownDeclined = new Set<string>();

/** A teardown step (core/parts.ts). */
function isTeardown(cell: ParsedCell | undefined): boolean {
  return !!cell && isCodeMeta(cell.meta) && parseCellOptions(cell.meta.info).part === 'teardown';
}

/** How a teardown step is named in the offer: its name=, its ↓ line, a call's section=, or its first line. */
function teardownLabel(cell: ParsedCell | undefined, lead?: string): string {
  if (!cell || !isCodeMeta(cell.meta)) return '?';
  const name = parseCellOptions(cell.meta.info).name;
  if (name) return name;
  if (lead) return lead;
  if (isCallLanguage(cell.languageId)) {
    const call = parseCall(cell.meta.info, cell.value);
    return call.sections[0] ?? call.src ?? '?';
  }
  return (
    cell.value
      .split(/\r?\n/)
      .find((l) => l.trim() !== '')
      ?.trim()
      .slice(0, 60) ?? '?'
  );
}

/** Output kept on screen while a cell runs; the output block written afterwards has its own limit. */
const LIVE_CHARS = 20_000;

/**
 * What to run: the whole cell, or some of its commands (`mode` and the line it was asked on). The
 * cell by what it is (runbooks/cellRef.ts), never by its place: found again right before it runs.
 */
interface RunRequest {
  cell: CellRef;
  mode?: LineMode;
  line?: number;
  /**
   * Asked and answered Run (a risky cell, `confirm`): what the card showed (confirmShown). It runs
   * without asking again while it reads the same; a value changed since (by a link) asks again.
   */
  confirmed?: string;
}

/** What a confirmation was answered for: the accounts it runs as and the code with its values filled in. */
function confirmShown(runsAs: string, filled: string): string {
  return `${runsAs}\n${filled}`;
}

interface Running extends RunRequest {
  /** On screen: liveOutput.text. */
  live: string;
  liveOutput: LiveOutput;
  abort: AbortController;
  step?: { start: number; end: number };
  /** Step through: waiting before this command until Run next, Continue or Stop. */
  paused?: Paused;
  /** retry=: the attempt running (or, with `waitMs`, failed and waiting for the next one). */
  attempt?: { n: number; of: number; waitMs?: number };
  /** When it started (Date.now()): the bars against the estimates (estimate=). */
  startedAt: number;
}

interface Paused {
  step: { start: number; end: number };
  next(): void;
  /** Run the rest without pausing. */
  cont(): void;
  stop(): void;
}

interface Trust {
  request: RunRequest;
  /** The host that showed the key (the cell's host= one, or the selected one). */
  hostId: string;
  hostKey: string;
  fingerprint: string;
  changed: boolean;
}

/** A runbook drawn like VS Code's notebook: Markdown cells rendered, code cells that run over SSH. */
/** `yyyyMMdd-HHmmss`, local time: the extension's name for a run copy. */
export function copyStamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Share: the run report (HTML, PDF) and the runbook itself, through the share sheet or a download. */
function shareActions(runbook: Runbook, failed: (why: string) => void): AppAction[] {
  const safely = (f: () => Promise<void>) => () => void f().catch((e: unknown) => failed(e instanceof Error ? e.message : String(e)));
  const item = (id: 'exportReportHtml' | 'exportReportPdf' | 'exportRecordJson' | 'shareRunbook', run: () => void): AppAction => ({
    id,
    title: t.actions[id][0],
    hint: t.actions[id][1],
    group: 'share',
    run,
  });
  return [
    item(
      'exportReportHtml',
      safely(() => exportReport(runbook, 'html')),
    ),
    item(
      'exportReportPdf',
      safely(() => exportReport(runbook, 'pdf')),
    ),
    item(
      'exportRecordJson',
      safely(() => exportRecordJson(runbook)),
    ),
    item(
      'shareRunbook',
      safely(() => shareRunbook(runbook)),
    ),
  ];
}

export function RunbookView({ id, autorun = false }: { id: string | undefined; autorun?: boolean }) {
  const styles = useStyles();
  const palette = usePalette();
  const runbook = useRunbooks().find((r) => r.id === id);
  const cells = useMemo(() => (runbook ? parse(runbook.text).cells : []), [runbook]);
  // Each cell's identity (runbooks/cellRef.ts): what every deferred action holds instead of a place.
  const cellIds = useMemo(() => cellIdentities(cells), [cells]);
  const rulesNow = useMemo(() => (runbook ? runRules(runbook.text) : ''), [runbook]);
  /** The ref of cell `index` as shown now (a tap on it). */
  const refAt = (index: number): CellRef | undefined => cellRefIn(cellIds, index, rulesNow);
  /** Where a deferred action's cell is shown now (its card goes under it), or undefined. */
  const where = (ref: CellRef | undefined): number | undefined => (ref ? resolveIn(cellIds, ref) : undefined);
  /** The runbook's text as the store has it now (a handler may run before the next render). */
  const latestText = (): string => (runbook ? (getRunbook(runbook.id)?.text ?? runbook.text) : '');
  const progress = useMemo(() => (runbook ? textProgress(runbook.text) : undefined), [runbook]);
  const signed = useMemo(() => (runbook ? signedStatus(runbook.text) : undefined), [runbook]);
  /** Blocks that can run outside the signature (PowerShell, cmd: manifest v1 signs bash and runbook calls only). */
  const outsideSignature = useMemo(() => (runbook && signed ? unsignedRunnable(runbook.text, signed) : 0), [runbook, signed]);
  /** A team library copy: its signature checked as the list checks it (the banner says the same). */
  const libraryCopyState = useLibraryCopyState(runbook);
  /** Any other runbook: its signature against the keys added by you (Hosts & settings → Trusted signers), when there are any. */
  const ownKeysState = useOwnKeysState(runbook);
  /**
   * A library copy that must not run: its library opens verified runbooks only, and this copy
   * isn't one (copyRefusal). Asked wherever a cell is asked whether it can run.
   */
  const libraryRefused = copyRefusal(runbook, libraryCopyState);
  /** Whether it can be co-signed now (Co-sign Runbook), or why not. */
  const cosign = useMemo(() => (runbook ? cosignCheck(runbook.text) : undefined), [runbook]);
  /** Why it can't be co-signed, in words (undefined when it can). */
  const cosignWhy = (c: CosignCheck | undefined, signer: string | undefined): string | undefined =>
    !c || !('why' in c)
      ? undefined
      : c.why === 'changed'
        ? t.changedSinceSigned(signer ?? '?')
        : c.why === 'rules'
          ? t.cosignRules(c.errors.join('; '))
          : c.why === 'untrusted'
            ? cosignRefusedText(c.refused)
            : t.notSignedYet;
  const params = useMemo(() => (runbook ? runbookParams(runbook.text) : []), [runbook]);
  /** What `md-runbook lint` finds, as the extension's problem markers: on the cells, and counted at the top. */
  // Runbook calls: lint and estimates read the runbooks they name, once the app has them.
  const calledVersion = useCalledTexts();
  useEffect(() => {
    if (runbook) prefetchCalls(runbook);
  }, [runbook]);
  const reader = useMemo(() => (runbook ? callReader(runbook, calledVersion) : undefined), [runbook, calledVersion]);
  const problems = useMemo(
    () => (runbook ? runbookProblems(runbook.text, reader ? { readRunbook: (src) => reader(src, undefined)?.text ?? null } : {}) : NO_LINT),
    [runbook, reader],
  );
  const [problemsOpen, setProblemsOpen] = useState(false);
  /** Go to Next Problem: where it went last (-1: the runbook's own problems, in the card at the top). */
  const lastProblem = useRef<number | undefined>(undefined);
  const paramValues = useParamValues(runbook?.id ?? '');
  const hosts = useHosts();
  /** What the link that just opened this runbook asked for (its host, Co-sign), and how far to trust it. */
  const [fromLink] = useState(() => (id ? linkContext(id) : undefined));
  useEffect(
    () => () => {
      if (id) forgetLinkContext(id);
    },
    [id],
  );
  const [hostId, setHostId] = useState<string | undefined>(fromLink?.hostId);
  const host = hosts.find((h) => h.id === hostId) ?? hosts[0];
  /**
   * Practice (drills, training): the host every cell runs on, whatever host= says; from the front
   * matter's practice: (a host of that name) or ⋯ More → Practice on a Host.
   */
  const [practiceId, setPracticeId] = useState<string | undefined>();
  const practiceName = runbook ? parseFrontMatter(runbook.text)?.practice : undefined;
  const practiceHost =
    hosts.find((h) => h.id === practiceId) ??
    (practiceName ? hosts.find((h) => h.name.toLowerCase() === practiceName.toLowerCase()) : undefined);
  const [practiceCard, setPracticeCard] = useState(false);
  /**
   * A practice host from the front matter (not picked by you) is asked once, as host= is: a
   * runbook from a link could name your production server. Not asked when the whole runbook is
   * verified-signed (a version 1 signature doesn't cover the front matter).
   */
  const sigChecked = libraryCopyState?.state ?? ownKeysState;
  const wholeVerified = sigChecked?.kind === 'verified' && sigChecked.coverage === 'whole';
  const practiceAsks = practiceHost !== undefined && practiceHost.id !== practiceId && !wholeVerified;
  const practiceAllowed = useRef(new Set<string>());
  /** Run on a Group: the cell whose group is being picked, and the group run's results so far. */
  const hostGroups = [...new Set(hosts.flatMap((h) => (h.group ? [h.group] : [])))].sort((a, b) => a.localeCompare(b));
  const [groupPick, setGroupPick] = useState<CellRef | undefined>();
  const [groupRun, setGroupRun] = useState<{ group: string; results: { host: string; ok: boolean | undefined }[] } | undefined>();
  const [running, setRunning] = useState<Running | undefined>();
  /** Where the running cell is shown now. */
  const runningAt = where(running?.cell);
  // By the blocks' estimates (estimate=): done over the total and the time left, the running cell
  // counting what is left of its own estimate.
  // Each runbook call's estimate on its cell: what it runs, or null when src= has placeholders.
  const callEstimates = useMemo(() => {
    const m = new Map<number, number | null>();
    if (!runbook || !reader) return m;
    parse(runbook.text).cells.forEach((c, i) => {
      if (c.kind !== 'code' || !isCodeMeta(c.meta) || !isCallLanguage(c.languageId)) return;
      const e = callEstimate(c.meta.info, c.value, reader);
      const src = parseCall(c.meta.info, c.value).src;
      if (e !== undefined) m.set(i, e);
      else if (src !== undefined && isDynamicSrc(src)) m.set(i, null);
    });
    return m;
  }, [runbook, reader]);
  // A block without estimate=: the usual time of its runs that passed on this device (runbooks/history.ts).
  const stepHistory = useStepHistory(runbook?.id);
  useEffect(() => void loadStepHistory(), []);
  const learnedEstimates = useMemo(() => {
    const m = new Map<number, number>();
    cells.forEach((c, i) => {
      if (c.kind !== 'code' || !isCodeMeta(c.meta) || isCallLanguage(c.languageId)) return;
      if (parseCellOptions(c.meta.info).estimateSeconds !== undefined) return;
      const e = learnedFor(stepHistory, c.meta.info, c.value);
      if (e !== undefined) m.set(i, e);
    });
    return m;
  }, [cells, stepHistory]);
  const estimateSteps = useMemo(
    () =>
      runbook
        ? textEstimateSteps(
            runbook.text,
            undefined,
            'linux',
            reader ? (info, source) => callEstimate(info, source, reader) : undefined,
            (info, source) => learnedFor(stepHistory, info, source),
          )
        : [],
    [runbook, reader, stepHistory],
  );
  /**
   * A narrow screen shows the runbook or its Steps (every step by name), as the switch at the top
   * was left for this runbook; a wide one shows the Steps as a side panel beside the runbook.
   */
  const viewMode = useViewMode(runbook?.id);
  useEffect(() => void loadViewModes(), []);
  const { width: windowWidth } = useWindowDimensions();
  const wide = windowWidth >= WIDE;
  const stepsShown = !wide && viewMode === 'steps';
  // The clock moves the bars against estimates, and the running step's time in the list.
  const now = useNow(running !== undefined && (estimateSteps.some((s) => s.estimateSeconds !== undefined) || stepsShown || wide));
  /**
   * Run all / Continue: the cells left, the host, proposals passed over, and the runbook call it
   * stops before. Cells by what they are (cellRef.ts): each is found again before it runs, and Run
   * all stops at one that changed or went, or when the front matter changed (`rules`).
   */
  const queue = useRef<
    | {
        cells: CellRef[];
        on: Host | undefined;
        proposed: number;
        call?: CellRef;
        /** runRules of the text Run all started on. */
        rules: string;
        /** A setup call's copy: the ready check guards every other cell. */
        readyFirst?: boolean;
        /** The ready check's answer, once it ran. */
        readyUp?: boolean;
        /** The teardown offer's answer; a called runbook runs whole (`run`). */
        takeDown?: boolean | 'run';
        /** Continue with only the teardown left: offer it even after Leave it up. */
        askAgain?: boolean;
        /** Wait at unticked checklist items (steps done by hand); off with `manual-steps: continue`. */
        manual: boolean;
        /** Checklist items answered Skip in this run (`cell id:item`). */
        skipped: Set<string>;
        /** The last cell Run all took from `cells` (ran, skipped as already up, or left with the teardown). */
        last?: CellRef;
        /** A run of several cells: Pause Before This Step pauses it (as VS Code's, not a single cell's run). */
        several: boolean;
        /** Steps marked to pause that were answered Continue in this run (their ids). */
        passed: Set<string>;
      }
    | undefined
  >(undefined);
  /** The cells Run all still has to run (queue.current.cells, as state: the estimate reads it). */
  const [queuedCells, setQueuedCells] = useState<readonly number[]>([]);
  const partStates = useMemo(() => (runbook ? textPartStates(runbook.text) : undefined), [runbook]);
  const estimate = runbookEstimate(
    estimateSteps.map((s) =>
      running && s.cell === runningAt
        ? { ...s, state: 'running' as const, elapsedSeconds: Math.max(0, (now - running.startedAt) / 1000) }
        : // Still to run in this Run all: its output is the previous run's, so it isn't done yet.
          s.cell !== undefined && queuedCells.includes(s.cell)
          ? { ...s, state: 'pending' as const }
          : s,
    ),
    partStates,
  );
  // What the text around blocks without a name= calls them (a ↓ line, a heading).
  const titles = useMemo(() => cellTitles(cells), [cells]);
  // ↓ line, block and ↑ line drawn close together.
  const joins = useMemo(() => cellGroups(cells), [cells]);
  // The block running now, named for the run bar and the slim bar pinned on top while it runs.
  const runningStep = useMemo((): RunningStep | undefined => {
    const c = runningAt !== undefined ? cells[runningAt] : undefined;
    if (runningAt === undefined || !c) return undefined;
    const label =
      stepLabel(isCodeMeta(c.meta) ? c.meta.info : '', c.value, c.languageId, titles[runningAt]) || t.cellNumber(runningAt + 1);
    const step = progress?.stepOfCell[runningAt];
    return { index: runningAt, label, ...(step !== undefined ? { step } : {}) };
  }, [runningAt, cells, progress, titles]);
  // The rail on the left: a tick per step where it is in the runbook, filled down to the run.
  const railTicks = useMemo((): RailTick[] => {
    if (!progress) return [];
    return cells.flatMap((c, i) => {
      const step = progress.stepOfCell[i];
      if (step === undefined || c.kind !== 'code') return [];
      const a = c.output?.attrs;
      const s = stepState(a?.exit, a?.lines !== undefined, a?.check);
      const state: RailState =
        runningAt === i ? 'running' : s === 'done' || s === 'skipped' ? 'done' : s === 'failed' ? 'failed' : 'pending';
      const label = stepLabel(isCodeMeta(c.meta) ? c.meta.info : '', c.value, c.languageId, titles[i]);
      return [{ index: i, step, state, ...(label ? { label } : {}) }];
    });
  }, [cells, progress, runningAt, titles]);
  const railChapters = useMemo(
    (): RailChapter[] =>
      cells.flatMap((c, i) =>
        c.kind === 'code'
          ? []
          : headingsOf(i === 0 ? withoutFrontMatter(c.value) : c.value)
              .filter((h) => h.level <= 2)
              .slice(0, 1)
              .map((h) => ({ index: i, title: h.text })),
      ),
    [cells],
  );
  const [visibleCells, setVisibleCells] = useState<{ first: number; last: number } | undefined>();
  const [onViewable] = useState(() => ({ viewableItems }: { viewableItems: readonly { index?: number | null }[] }) => {
    const shown = viewableItems.map((v) => v.index).filter((i): i is number => typeof i === 'number');
    if (shown.length > 0) setVisibleCells({ first: Math.min(...shown), last: Math.max(...shown) });
  });
  // Scrolled past the run bar: the slim bar on top keeps the run in view.
  const [barBottom, setBarBottom] = useState(0);
  const [pastBar, setPastBar] = useState(false);
  const [trust, setTrust] = useState<Trust | undefined>();
  // A cell whose host= names a host other than the selected one waits for a yes, once per host
  // while the runbook is open (a shared runbook could otherwise pick your production server).
  // The front matter's practice: asks the same way (practice: true), once per host.
  const [otherHost, setOtherHost] = useState<
    { request: RunRequest; target: Host; selected: Host | undefined; practice?: boolean } | undefined
  >();
  const hostsAllowed = useRef(new Set<string>());
  /**
   * A risky cell (or one with `confirm`) waits for Run under it, as VS Code asks before it runs;
   * `go` runs it then. Nothing is sent before.
   */
  const [confirming, setConfirming] = useState<
    { cell: CellRef; match: string; runsAs?: string; attempts?: number; shown: string; go(): void } | undefined
  >();
  // The review card of a proposal (the extension's built-in command policy). `scope`: what the
  // approval is bound to when the card opened; checked again if `shell:` changed meanwhile.
  // `cell` and `reviewed`: the proposal the card shows, by identity and as read. Approve and Reject
  // act on that cell with that code only (approvals/store.ts refuses any other).
  const [approving, setApproving] = useState<
    { cell: CellRef; reviewed: Reviewed; result: PolicyResult; all: boolean; scope: string } | undefined
  >();
  /** Secrets to store and inputs to type before a cell can run. */
  const [asking, setAsking] = useState<{ request: RunRequest; hostId: string; needs: NeededValue[] } | undefined>();
  /** ${input:NAME} values for as long as this runbook is open (as in the extension's session). */
  const [typedInputs, setTypedInputs] = useState<Readonly<Record<string, TypedInput>>>({});
  // The runs read the latest values (a run started right after typing them sees them).
  const inputs = useRef(typedInputs);
  const updateInputs = (next: Readonly<Record<string, TypedInput>>): void => {
    inputs.current = next;
    setTypedInputs(next);
  };
  /** Values cells captured (capture=) this session, for later cells' . */
  const captures = useRef<Record<string, Captured>>({});
  /** A cell is running (a ref: Run all starts the next one before React re-renders). */
  const busy = useRef(false);
  /** A step done by hand Run all waits at, with its card under its Markdown cell. */
  const [manualAsk, setManualAsk] = useState<(Omit<ManualItem, 'cellIndex'> & { cell: CellRef }) | undefined>();
  /** Pause Before This Step / Notify Me When It Starts, per cell (a ref too: Run all reads the newest). */
  const [stepMarks, setStepMarksState] = useState<MarksByCell>(NO_MARKS);
  const marksRef = useRef(stepMarks);
  const setStepMarks = (next: MarksByCell): void => {
    marksRef.current = next;
    setStepMarksState(next);
  };
  /** Run all paused before a step marked to pause: its card under that cell (Continue / Stop). */
  const [pauseAsk, setPauseAsk] = useState<CellRef | undefined>();
  // The teardown offer (core/parts.ts), under the first teardown step.
  const [teardownOffer, setTeardownOffer] = useState<{ cell: CellRef; labels: string[] } | undefined>();
  const [queued, setQueued] = useState(false);
  /** Run all went on in a runbook call's copy: that run says how it ends, not this one. */
  const handedToCall = useRef(false);
  /** The first Run all offers notifications (once: Notify me or Not now). */
  const [notifyOffer, setNotifyOffer] = useState(false);
  /** A signed runbook that runs only when its run is reported: its notice, and the run it holds back. */
  const [reportAsk, setReportAsk] = useState<{ text: string; go(): void } | undefined>();
  // Running, or a card waiting for an answer: a link opens a new copy rather than fill its values in here.
  const inUse =
    running !== undefined ||
    queued ||
    groupRun !== undefined ||
    [confirming, asking, otherHost, approving, manualAsk, pauseAsk, teardownOffer, trust, reportAsk].some((c) => c !== undefined);
  const busyId = runbook?.id;
  useEffect(() => {
    if (!busyId) return;
    setRunbookBusy(busyId, inUse);
    return () => setRunbookBusy(busyId, false);
  }, [busyId, inUse]);
  const clearQueue = (): void => {
    queue.current = undefined;
    setQueued(false);
    setQueuedCells([]);
  };
  /** Run reports (report-runs:): the runs' summaries, and the question asked at the end of one. */
  const reports = useRunReports(
    runbook,
    () => handedToCall.current,
    // A pager alert's link sets p.ALERT and the like, whether or not a cell uses them.
    () => {
      const values: Record<string, string> = {};
      for (const p of runbook ? (parseFrontMatter(runbook.text)?.params ?? []) : [])
        if (p.default !== undefined) values[p.name] = p.default;
      return { ...values, ...paramValues };
    },
  );
  // A notice is a problem (red) unless it is the text sayOk last gave (green: something went well).
  const [okNotice, setOkNotice] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(() => (fromLink?.cosign ? cosignWhy(cosign, signed?.block.signer) : undefined));
  const sayOk = (text: string): void => {
    setOkNotice(text);
    setNotice(text);
  };
  const noticeOk = notice !== undefined && notice === okNotice;
  /** Show QR Code: the card at the top with this runbook's code. */
  const [showQr, setShowQr] = useState(false);
  /** Start Incident / Add Note: their card at the top. */
  const [incidentCard, setIncidentCard] = useState<'start' | 'note' | 'record' | undefined>();
  // Who a gate said signed this runbook's manifest (the file's own signer name is only a claim).
  const [gateChecked, setGateChecked] = useState<{ manifest: string; host: string; principal: string } | undefined>();
  const verified = signed && gateChecked?.manifest === signed.block.manifest ? gateChecked : undefined;
  const [transportIssue, setTransportIssue] = useState<string | undefined>();
  /** Checked commands per cell index (their texts), for this screen's life, as in the extension's session. */
  const [checks, setChecks] = useState<ReadonlyMap<number, ReadonlySet<string>>>(new Map());
  /** Breakpoints per cell index (the first line of each command), for this screen's life as in the extension's session. */
  const [breakpoints, setBreakpoints] = useState<ReadonlyMap<number, ReadonlySet<number>>>(new Map());
  // Marks, breakpoints and checked lines follow their cells when the text changes (a proposal, a
  // note, an edit): never onto another step. A changed cell loses its marks. Run all's queue and
  // the cards waiting for an answer hold their cells by identity (cellRef.ts) and act only on
  // them: one whose cell changed or went is put away here, and Run all stops; the notice says
  // so. A layout effect: done before any run's callback reads them.
  const idsBefore = useRef(cellIds);
  useLayoutEffect(() => {
    const before = idsBefore.current;
    if (before === cellIds) return;
    idsBefore.current = cellIds;
    let dropped = 0;
    if (marksRef.current.size > 0) {
      const marks = remapByCell(marksRef.current, before, cellIds);
      dropped += marks.dropped;
      setStepMarks(marks.map);
    }
    if (breakpoints.size > 0) {
      const breaks = remapByCell(breakpoints, before, cellIds);
      dropped += breaks.dropped;
      setBreakpoints(breaks.map);
    }
    if (checks.size > 0) setChecks(remapByCell(checks, before, cellIds).map);
    const gone = (ref: CellRef | undefined): boolean => ref !== undefined && resolveIn(cellIds, ref) === undefined;
    // The front matter changed (practice:, kube-context:, shell:, mode: …): nothing asked or
    // queued under the old one goes on under the new one.
    const ruled = (ref: CellRef | undefined): boolean => ref !== undefined && ref.rules !== rulesNow;
    const q = queue.current;
    let stopped = false;
    const rulesChanged = (q !== undefined && q.rules !== rulesNow) || [confirming?.cell, otherHost?.request.cell].some(ruled);
    if (q) {
      stopped = rulesChanged || q.cells.some(gone) || gone(q.call);
      // Stopped: the cell running now finishes, nothing after it starts.
      if (stopped) {
        q.cells = [];
        delete q.call;
      }
      setQueuedCells(q.cells.map((r) => resolveIn(cellIds, r)!));
    }
    // A card whose cell changed or went: put away (its answer would act on nothing, or on another cell).
    // A run's cards also go when the rules changed; a review card (no run) only with its cell.
    const cards: [CellRef | undefined, () => void, boolean][] = [
      [pauseAsk, () => setPauseAsk(undefined), true],
      [confirming?.cell, () => setConfirming(undefined), true],
      [otherHost?.request.cell, () => setOtherHost(undefined), true],
      [trust?.request.cell, () => setTrust(undefined), true],
      [asking?.request.cell, () => setAsking(undefined), true],
      [teardownOffer?.cell, () => setTeardownOffer(undefined), true],
      [manualAsk?.cell, () => setManualAsk(undefined), true],
      [groupPick, () => setGroupPick(undefined), true],
      [approving?.cell, () => setApproving(undefined), false],
    ];
    let asked = false;
    for (const [ref, putAway, runs] of cards)
      if (gone(ref) || (runs && ruled(ref))) {
        putAway();
        asked = true;
      }
    if (stopped || asked) {
      // Run all's own questions go with it.
      setPauseAsk(undefined);
      setTeardownOffer(undefined);
      setManualAsk(undefined);
      if (q && !running) clearQueue();
      else if (q) q.cells = [];
      setNotice(rulesChanged ? t.rulesChangedStopped : stopped ? t.runChangedStopped : t.askedCellChanged);
    } else if (dropped > 0) setNotice(t.marksDropped);
    // Only a text change moves them; the marks, breakpoints and checks read are the newest then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cellIds]);
  /**
   * session: one shell per host for the whole runbook (cd and variables carry over); isolated:
   * each cell in a fresh shell. The front matter's `mode:` decides, as in the extension; without
   * one the app keeps the session (a new connection per cell costs time on a phone).
   */
  const [sessionMode, setSessionMode] = useState<'session' | 'isolated'>(
    () => (runbook && parseFrontMatter(runbook.text)?.mode) || 'session',
  );
  /** The runbook's `shell:`, and what approvals made here are bound to (its id, and zsh when it says so). */
  const shells = runbook ? parseFrontMatter(runbook.text)?.shell : undefined;
  const approvalId = runbook ? approvalScope(runbook.id, shells) : '';
  // The host runs go to (a host behind a relay needs a relay with a token, on the phones too).
  const readyHost = practiceHost ?? host;
  useEffect(() => {
    let live = true;
    void transportReady(readyHost).then((why) => live && setTransportIssue(why));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readyHost?.id, readyHost?.via]);

  // Task boxes: box k on screen is the k-th task item of the file. If the renderer and the file
  // scan ever disagree on the count, the boxes stay read-only rather than tick the wrong line.
  const tasks = useMemo(() => {
    const first: number[] = [];
    let n = 0;
    for (const c of cells) {
      first.push(n);
      if (c.kind === 'markup') n += countTaskBoxes(c.value);
    }
    return { first, aligned: runbook !== undefined && n === taskItems(runbook.text).length };
  }, [cells, runbook]);
  const toggleTask = useCallback(
    (k: number): void => {
      const current = getRunbook(id);
      if (!current) return;
      const item = taskItems(current.text)[k];
      if (!item) return;
      updateRunbookText(current.id, current.text.slice(0, item.offset) + (item.checked ? ' ' : 'x') + current.text.slice(item.offset + 1));
    },
    [id],
  );

  /**
   * Run reports (report-runs:): whether a run may start now. `wait`: the notice of a runbook that
   * requires reporting is up, and Run there does `go`; `stop`: it can't run (no key to sign with).
   */
  const reportAllows = async (go: () => void): Promise<'go' | 'wait' | 'stop'> => {
    if (!runbook) return 'stop';
    const gate = await reportGate(runbook.id, getRunbook(runbook.id)?.text ?? runbook.text);
    if (gate.kind === 'go') return 'go';
    if (gate.kind === 'refuse') {
      clearQueue();
      setNotice(t.reportNeedsKey);
      return 'stop';
    }
    const { plan } = gate;
    setReportAsk({
      text: reportRequiredText(plan),
      go: () => {
        agreeRequired(runbook.id, plan);
        go();
      },
    });
    return 'wait';
  };
  /** A refused library copy runs nothing: the queue stops, and the notice says why. */
  const refusedHere = (): boolean => {
    if (!libraryRefused) return false;
    clearQueue();
    setNotice(t.copyNotRunnable(libraryRefused));
    return true;
  };
  /**
   * What a confirmation's risky patterns see, as in VS Code and the command line: `source` with
   * the values known now filled in (`kubectl ${param:VERB}` with VERB=delete asks). Secrets, and
   * values not known yet, stay placeholders. The values as a run reads them: from the store.
   */
  const shownForConfirm = (source: string, cellIndex: number, values?: Readonly<Record<string, string>>): string => {
    const text = (runbook && getRunbook(runbook.id)?.text) ?? runbook?.text ?? '';
    const paramValues = values ?? (runbook ? storedParamValues(runbook.id) : {});
    // A signed cell doesn't take the front matter's defaults (runCell).
    const signedCell = signedStatus(text)?.cells.has(cellIndex) ?? false;
    const defaults = new Map((parseFrontMatter(text)?.params ?? []).map((p) => [p.name, p.default]));
    return fillShown(source, (ref) => {
      if (ref.kind === 'param') {
        const typed = paramValues[ref.name];
        const value = typed !== undefined && typed !== '' ? typed : signedCell ? undefined : defaults.get(ref.name);
        return value === undefined ? undefined : { value, secret: false };
      }
      if (ref.kind === 'input') {
        const typed = inputs.current[ref.name];
        return typed ? { value: typed.value, secret: typed.masked || ref.secret } : undefined;
      }
      const c = ref.kind === 'out' ? captures.current[ref.name] : undefined;
      return c ? { value: c.value, secret: c.secret } : undefined;
    });
  };
  const run = async (request: RunRequest, on: Host | undefined): Promise<void> => {
    if (!runbook || busy.current || refusedHere()) return;
    busy.current = true;
    let waiting: boolean | void = false;
    try {
      const gate = await reportAllows(() => void runRef.current(request, on));
      // Waiting on the notice, or not run: Run all doesn't go on (Run there runs this cell, and the queue from it).
      if (gate === 'go') reports.begin();
      waiting = gate === 'go' ? await runOne(request, on) : true;
    } finally {
      busy.current = false;
    }
    // Run all / Continue: on to the next cell, after this render has caught up; not while a card
    // waits for an answer (its answer runs this cell again, and the queue goes on from there).
    if (queue.current && !waiting) setTimeout(() => runNext(), 0);
  };
  /** Runs a cell; true when it waits for an answer on a card (another host, trust, missing values). */
  const runOne = async (request: RunRequest, on: Host | undefined): Promise<boolean | void> => {
    if (!runbook) return;
    const { mode, line } = request;
    // The cell asked for, found again in the text as it is now: a card's answer, a host's key or
    // Run all's next step never runs another cell that took its place.
    const latest = getRunbook(runbook.id)?.text ?? runbook.text;
    const cellIndex = resolveCell(latest, request.cell);
    if (cellIndex === undefined) {
      clearQueue();
      setNotice(t.askedCellChanged);
      return;
    }
    // Asked (or queued) under another front matter: not run under this one.
    if (!sameRules(latest, request.cell)) {
      clearQueue();
      setNotice(t.rulesChangedStopped);
      return;
    }
    const cell = parse(latest).cells[cellIndex];
    // Breakpoints and checked lines are kept by where the cell is shown.
    const shownAt = resolveIn(idsBefore.current, request.cell);
    if (cell && cell.kind === 'code' && isCallLanguage(cell.languageId)) {
      await runCallAt(cellIndex);
      return;
    }
    // Practice: every cell on the practice host, whatever host= says (a drill can't reach production).
    // A practice host the app doesn't have stops the run rather than falling back to the selected one.
    if (practiceName && !practiceHost) {
      clearQueue();
      setNotice(t.practiceMissing(practiceName));
      return;
    }
    if (practiceHost) {
      if (practiceAsks && !practiceAllowed.current.has(practiceHost.id)) {
        setOtherHost({ request, target: practiceHost, selected: on, practice: true });
        return true;
      }
      on = practiceHost;
    }
    // host=NAME: that host, whichever is selected (as the store has it now: a key may just have been pinned).
    const named = !practiceHost && cell && isCodeMeta(cell.meta) ? parseCellOptions(cell.meta.info).host : undefined;
    const match = named === undefined ? on : hosts.find((h) => h.name.toLowerCase() === named.toLowerCase());
    const target = match && (getHost(match.id) ?? match);
    if (named !== undefined && !target) {
      clearQueue();
      setNotice(t.noHostNamed(named));
      return;
    }
    if (!target) return clearQueue();
    if (named !== undefined && target.id !== on?.id && !hostsAllowed.current.has(target.id)) {
      setOtherHost({ request, target, selected: on });
      return true;
    }
    // A whole cell with breakpoints runs command by command, pausing before each breakpoint.
    const breaks = !mode && cell && shownAt !== undefined ? breakpoints.get(shownAt) : undefined;
    const atBreaks = breaks !== undefined && breaks.size > 0;
    const shell = cell && cell.kind === 'code' ? shellKindForLanguage(cell.languageId) : undefined;
    const checked = shownAt !== undefined ? checks.get(shownAt) : undefined;
    const lines = cell && (mode || atBreaks) ? planLines(cell.value, mode ?? 'step', line ?? 0, checked, shell ?? 'bash') : undefined;
    if (mode && !lines) return;
    // A risky command, or the cell's `confirm`: ask before it runs (and before Run all goes on).
    if (cell && isCodeMeta(cell.meta)) {
      const source = lines ? lines.steps.map((s) => s.text).join('\n') : cell.value;
      const filled = shownForConfirm(source, cellIndex);
      const runsAs = `${target.username}@${target.name}`;
      const shown = confirmShown(runsAs, filled);
      // Confirmed: it runs while it reads as the card showed it. A value changed since asks again.
      const match = request.confirmed === shown ? undefined : confirmationOf(filled, cell.meta.info, outputSettings().allowNoConfirm);
      if (match !== undefined) {
        // Line runs and runs at breakpoints run once (no retry=), as in the extension.
        const retry = lines ? undefined : parseCellOptions(cell.meta.info).retry;
        setConfirming({
          cell: request.cell,
          match,
          runsAs,
          ...(retry ? { attempts: retry.attempts } : {}),
          shown,
          // The newest render's run (its runbook text and values), as Run all calls it.
          go: () => void runRef.current({ ...request, confirmed: shown }, on),
        });
        list.current?.scrollToIndex({ index: cellIndex, viewPosition: 0.2 });
        return true;
      }
    }
    const abort = new AbortController();
    setNotice(undefined);
    setTrust(undefined);
    setRunning({ ...request, live: '', liveOutput: NO_LIVE_OUTPUT, abort, startedAt: new Date().getTime() });
    const update = (f: (r: Running) => Running): void => setRunning((r) => (r && r.abort === abort ? f(r) : r));
    // Step through: the first command runs at once, then the run waits before each of the others.
    // At breakpoints: the run waits before each command with one; Run next then waits before the
    // command after it too, Continue goes on to the next breakpoint.
    let auto = false;
    let stepOn = false;
    const pauses = (i: number): boolean => (atBreaks ? stepOn || breaks.has(lines!.steps[i]!.start) : i > 0 && !auto);
    const beforeStep =
      (isStepping(mode) || atBreaks) && lines
        ? (i: number): Promise<boolean> =>
            !pauses(i)
              ? Promise.resolve(true)
              : new Promise<boolean>((resolve) => {
                  const go = (yes: boolean): void => {
                    update((r) => ({ ...r, paused: undefined }));
                    resolve(yes);
                  };
                  abort.signal.addEventListener('abort', () => go(false), { once: true });
                  update((r) => ({
                    ...r,
                    paused: {
                      step: lines.steps[i]!,
                      next: () => {
                        stepOn = true;
                        go(true);
                      },
                      cont: () => {
                        auto = true;
                        stepOn = false;
                        go(true);
                      },
                      stop: () => go(false),
                    },
                  }));
                })
        : undefined;
    // Session off: this cell gets a shell of its own.
    if (sessionMode === 'isolated') await disconnect(target.id, runbook.id);
    const outcome = await runCell({
      host: target,
      text: latest,
      cellIndex,
      signal: abort.signal,
      lines,
      beforeStep,
      // From the store, not this render: the launch form's Start runs right after setting them.
      params: storedParamValues(runbook.id),
      runbookId: runbook.id,
      captures: captures.current,
      inputs: Object.fromEntries(Object.entries(inputs.current).map(([k, v]) => [k, v.value])),
      latestText: () => getRunbook(runbook.id)?.text ?? runbook.text,
      onStart: () => stepStarting(request.cell),
      onStep: (i) => update((r) => ({ ...r, step: i === undefined || !lines ? undefined : lines.steps[i] })),
      // Redacted as it arrives, before it is cut to its window (settings/safety.ts liveWindow).
      onOutput: (text) =>
        update((r) => {
          const liveOutput = liveWindow(r.liveOutput, text, LIVE_CHARS);
          return { ...r, live: liveOutput.text, liveOutput };
        }),
      // retry=: a new attempt starts with empty output (only the last one is kept, as in the extension).
      onAttempt: (n, of, waitMs) =>
        update((r) => ({
          ...r,
          ...(waitMs === undefined ? { live: '', liveOutput: NO_LIVE_OUTPUT } : {}),
          attempt: { n, of, ...(waitMs !== undefined ? { waitMs } : {}) },
        })),
    });
    setRunning(undefined);
    if (outcome.kind === 'done') {
      updateRunbookText(runbook.id, outcome.text);
      // A call's copy: as this app wrote it, so the call may continue it (runbooks/calls.ts).
      if (activeCall(runbook.id)) recordCallCopy(runbook.id, outcome.text);
      if (outcome.result.signedBy && signed)
        setGateChecked({ manifest: signed.block.manifest, host: target.name, principal: outcome.result.signedBy });
      for (const c of outcome.captured) captures.current = { ...captures.current, [c.name]: c };
      if (outcome.result.newShell) setNotice(t.newShell);
      // Run all stops at the first failure, unless the cell says continue-on-error (or Hosts &
      // settings → Stop Run all at a failed step is off, as VS Code's stopOnFailure). Checks decide
      // over the exit code (expect-exit=, and the ready check, which always passes).
      const passed = outcome.attrs.check === 'ok' || (outcome.attrs.exit === '0' && outcome.attrs.check !== 'failed');
      // How long it took, for its learned estimate: a whole run that passed (not a line run, not the ready check).
      const took = outcome.attrs.duration !== undefined ? parseInterval(outcome.attrs.duration) : undefined;
      if (
        passed &&
        !lines &&
        took !== undefined &&
        outcome.attrs.ready === undefined &&
        cell &&
        isCodeMeta(cell.meta) &&
        !isCallLanguage(cell.languageId)
      )
        void recordStepRun(runbook.id, cell.meta.info, cell.value, took / 1000);
      if (queue.current && outcome.attrs.ready !== undefined) queue.current.readyUp = outcome.attrs.ready === 'up';
      const goOn = !outputSettings().stopOnFailure || (cell && isCodeMeta(cell.meta) && parseCellOptions(cell.meta.info).continueOnError);
      if (queue.current && (outcome.result.cancelled || (!passed && !goOn))) {
        clearQueue();
        if (!outcome.result.cancelled) setNotice(t.runStopped);
      }
    } else if (outcome.kind === 'trust') {
      setTrust({
        request,
        hostId: target.id,
        hostKey: outcome.hostKey,
        fingerprint: await fingerprint(outcome.hostKey),
        changed: outcome.changed,
      });
      return true;
    } else if (outcome.kind === 'needs') {
      setAsking({ request, hostId: target.id, needs: outcome.needs });
      list.current?.scrollToIndex({ index: cellIndex, viewPosition: 0.2 });
      return true;
    } else {
      clearQueue();
      setNotice(outcome.message);
    }
  };
  /**
   * Run on a Group: the cell on each host of the group in turn, then one output block with a
   * section per host (hosts=, group=, failed=; exit is the first failure's). Hosts whose key isn't
   * trusted yet are skipped with a note: a trust question per host would stop the round halfway.
   */
  const runOnGroup = async (ref: CellRef, group: string, confirmed?: string): Promise<void> => {
    setGroupPick(undefined);
    if (!runbook || busy.current || refusedHere()) return;
    // In practice every cell runs on the practice host only; one the app doesn't have runs nothing.
    if (practiceHost) return setNotice(t.groupNotInPractice);
    if (practiceName) return setNotice(t.practiceMissing(practiceName));
    const members = hosts.filter((h) => h.group === group);
    if (members.length === 0) return;
    if ((await reportAllows(() => void runOnGroup(ref, group, confirmed))) !== 'go') return;
    /** The cell asked for, in the text as it is now (before each host, and for the output), or undefined. */
    const found = (): { text: string; at: number } | undefined => {
      const text = getRunbook(runbook.id)?.text ?? runbook.text;
      const at = resolveCell(text, ref);
      return at === undefined ? undefined : { text, at };
    };
    const first = found();
    if (!first) return setNotice(t.askedCellChanged);
    if (!sameRules(first.text, ref)) return setNotice(t.rulesChangedStopped);
    // A risky cell asks once, before the round, naming every account it runs as. The round runs
    // with the values read now, those the card showed.
    const values = storedParamValues(runbook.id);
    const cell = parse(first.text).cells[first.at];
    const runsAs = members.map((h) => `${h.username}@${h.name}`).join(', ');
    const filled = cell && isCodeMeta(cell.meta) ? shownForConfirm(cell.value, first.at, values) : '';
    const shown = confirmShown(runsAs, filled);
    const match =
      confirmed !== shown && cell && isCodeMeta(cell.meta)
        ? confirmationOf(filled, cell.meta.info, outputSettings().allowNoConfirm)
        : undefined;
    if (match !== undefined && cell && isCodeMeta(cell.meta)) {
      const retry = parseCellOptions(cell.meta.info).retry;
      setConfirming({
        cell: ref,
        match,
        runsAs,
        ...(retry ? { attempts: retry.attempts } : {}),
        shown,
        go: () => void runOnGroup(ref, group, shown),
      });
      return;
    }
    busy.current = true;
    const started = new Date();
    const parts: { host: Host; exit: string; check?: string; text: string }[] = [];
    // A group run doesn't go through the run phase: it is reported when it ends.
    const reportGroup = (): void => reports.ended(started.getTime());
    const show = (): void =>
      setGroupRun({ group, results: members.map((h) => ({ host: h.name, ok: okOf(parts.find((p) => p.host.id === h.id)) })) });
    const okOf = (p: (typeof parts)[number] | undefined): boolean | undefined => (p ? p.exit === '0' && p.check !== 'failed' : undefined);
    show();
    try {
      for (const h of members) {
        if (!h.hostKey) {
          parts.push({ host: h, exit: 'skipped', text: t.groupNotTrusted(h.name) + '\n' });
          show();
          continue;
        }
        // Each host runs the cell confirmed, found again: never the one that took its place.
        const now = found();
        if (!now) {
          setNotice(t.askedCellChanged);
          break;
        }
        // Nor under another front matter than the one the round was asked under.
        if (!sameRules(now.text, ref)) {
          setNotice(t.rulesChangedStopped);
          break;
        }
        const outcome = await runCell({
          host: h,
          text: now.text,
          cellIndex: now.at,
          params: values,
          runbookId: runbook.id,
          captures: captures.current,
          inputs: Object.fromEntries(Object.entries(inputs.current).map(([k, v]) => [k, v.value])),
        });
        if (outcome.kind === 'done') {
          const out = parse(outcome.text).cells[outcome.cellIndex]?.output;
          parts.push({
            host: h,
            exit: outcome.attrs.exit ?? '?',
            ...(outcome.attrs.check ? { check: outcome.attrs.check } : {}),
            text: out?.text ?? '',
          });
        } else if (outcome.kind === 'trust') parts.push({ host: h, exit: 'skipped', text: t.groupNotTrusted(h.name) + '\n' });
        else if (outcome.kind === 'needs') {
          // Values to type first: the round stops here, before any other host.
          setNotice(t.groupNeedsValues);
          break;
        } else parts.push({ host: h, exit: 'error', text: outcome.message + '\n' });
        show();
      }
    } finally {
      busy.current = false;
    }
    if (parts.length === 0) return;
    const ended = new Date();
    const failed = parts.filter((p) => !okOf(p));
    const body = parts
      .map(
        (p) =>
          `── ${p.host.name} (${hostLabel(p.host)}) · ${p.check === 'failed' ? 'check failed' : p.exit === '0' ? 'exit 0' : p.exit} ──\n${p.text.replace(/\n?$/, '\n')}`,
      )
      .join('');
    const attrs: Record<string, string> = {
      exit: failed[0]?.exit === 'skipped' ? 'error' : (failed[0]?.exit ?? '0'),
      ran: formatLocalIso(started),
      ended: formatLocalIso(ended),
      duration: formatDurationAttr(ended.getTime() - started.getTime()),
      group,
      hosts: parts.map((p) => p.host.name).join(','),
      ...(failed.length ? { failed: failed.map((p) => p.host.name).join(',') } : {}),
      ...(parts.some((p) => p.check) ? { check: parts.some((p) => p.check === 'failed') ? 'failed' : 'ok' } : {}),
    };
    if (failed[0]?.exit === '0') attrs.exit = '1';
    // The round's output goes to the cell it ran, wherever it is now; nowhere if it changed or went.
    const end = found();
    if (!end) {
      setNotice(t.cellChanged);
      reportGroup();
      return;
    }
    const meta = parse(end.text).cells[end.at]?.meta;
    const previous = isCodeMeta(meta) ? loadedOutputEntry(meta) : undefined;
    const next = setCellOutput(
      end.text,
      end.at,
      {
        kind: 'new',
        text: body,
        attrs,
        ...(previous ? { previous } : {}),
        history: nextHistory(previous, isCodeMeta(meta) ? (meta.history?.entries ?? []) : [], historySize()),
      },
      DEFAULT_WRITE_OPTIONS,
    );
    if (next !== undefined) updateRunbookText(runbook.id, next);
    reportGroup();
  };
  /** Start the next cell of Run all / Continue (with the newest render's state). */
  const runNext = (): void => {
    const q = queue.current;
    if (!q || !runbook) return;
    const latest = getRunbook(runbook.id)?.text ?? runbook.text;
    const parsedCells = parse(latest).cells;
    const ids = cellIdentities(parsedCells);
    // Every step still to run, found again in the text as it is now: one that changed or went
    // stops Run all before it (never a step that took its place).
    const at = (r: CellRef): number => resolveIn(ids, r) ?? -1;
    if (q.cells.some((r) => at(r) < 0) || (q.call !== undefined && at(q.call) < 0)) {
      clearQueue();
      setNotice(t.runChangedStopped);
      return;
    }
    // Paused, then the front matter changed (an editor's save): the run doesn't go on under it.
    if (!sameRules(latest, q)) {
      clearQueue();
      setNotice(t.rulesChangedStopped);
      return;
    }
    const partAt = (r: CellRef): string | undefined => {
      const c = parsedCells[at(r)];
      return c && isCodeMeta(c.meta) ? parseCellOptions(c.meta.info).part : undefined;
    };
    const upcoming = q.cells[0] ?? q.call;
    // A step done by hand (an unticked `- [ ]`) between the block before and the next one waits
    // for Done, Skip or Stop; at the end, the ones after the runbook's last block (as VS Code).
    if (q.manual) {
      const lastAt = q.last !== undefined ? resolveIn(ids, q.last) : undefined;
      const upTo =
        upcoming !== undefined
          ? at(upcoming)
          : lastAt !== undefined && lastAt === lastCodeCell(parsedCells)
            ? parsedCells.length
            : undefined;
      // Skipped items by cell identity, as uncheckedBefore counts them (by place in this text).
      const skipped = new Set(
        [...q.skipped].flatMap((k) => {
          const cut = k.lastIndexOf(':');
          const i = ids.indexOf(k.slice(0, cut));
          return i < 0 ? [] : [`${i}:${k.slice(cut + 1)}`];
        }),
      );
      const item = upTo !== undefined ? uncheckedBefore(parsedCells, upTo, skipped) : undefined;
      const ref = item ? cellRefIn(ids, item.cellIndex, q.rules) : undefined;
      if (item && ref) {
        setManualAsk({ cell: ref, item: item.item, text: item.text });
        setTimeout(() => list.current?.scrollToIndex({ index: item.cellIndex, viewPosition: 0.2 }), 100);
        return;
      }
    }
    // Pause Before This Step: Continue or Stop, asked on the cell (as VS Code, after the steps by hand).
    // Marks are kept by where the cell is shown.
    const shownAt = upcoming !== undefined ? resolveIn(idsBefore.current, upcoming) : undefined;
    if (
      upcoming !== undefined &&
      q.several &&
      !q.passed.has(upcoming.id) &&
      shownAt !== undefined &&
      marksRef.current.get(shownAt)?.pause
    ) {
      setPauseAsk(upcoming);
      setTimeout(() => list.current?.scrollToIndex({ index: shownAt, viewPosition: 0.2 }), 100);
      return;
    }
    // The teardown is offered, not run unasked: you may go straight on to the next runbook.
    if (upcoming !== undefined && partAt(upcoming) === 'teardown' && q.takeDown === undefined) {
      if (!teardownDeclined.has(runbook.id) || q.askAgain) {
        const labels = [...q.cells, ...(q.call !== undefined ? [q.call] : [])]
          .filter((r) => partAt(r) === 'teardown')
          .map((r) => teardownLabel(parsedCells[at(r)], cellTitles(parsedCells)[at(r)]?.lead));
        setTeardownOffer({ cell: upcoming, labels: [...new Set(labels)] });
        // Once the card is there: the step and its card in view.
        setTimeout(() => list.current?.scrollToIndex({ index: at(upcoming), viewPosition: 0 }), 100);
        return;
      }
      q.takeDown = false;
    }
    if (q.takeDown === false) {
      // Leave it up: the teardown steps stay as they are (passed over, as far as the run goes).
      const left = q.cells.filter((r) => partAt(r) === 'teardown');
      const lastAt = q.last !== undefined ? at(q.last) : -1;
      const furthest = left.reduce<CellRef | undefined>((m, r) => (at(r) > (m ? at(m) : lastAt) ? r : m), undefined);
      if (furthest) q.last = furthest;
      q.cells = q.cells.filter((r) => partAt(r) !== 'teardown');
      if (q.call !== undefined && partAt(q.call) === 'teardown') delete q.call;
    }
    // The ready check said up: the setup steps it guards are skipped.
    const guarded = (r: CellRef): boolean => q.readyUp === true && (q.readyFirst ? partAt(r) !== 'ready' : partAt(r) === 'setup');
    if (q.cells[0] !== undefined && guarded(q.cells[0])) {
      q.last = q.cells.shift()!;
      skipAlreadyUp(q.last);
      return runNext();
    }
    if (q.cells.length === 0 && q.call !== undefined && guarded(q.call)) {
      skipAlreadyUp(q.call);
      delete q.call;
    }
    const next = q.cells.shift();
    setQueuedCells(q.cells.map(at));
    if (next === undefined) {
      clearQueue();
      // A runbook call: Run all goes on in its copy (the steps after the call wait for Continue here).
      if (q.call !== undefined) {
        handedToCall.current = true;
        void runCallAt(at(q.call));
      } else if (q.proposed > 0) setNotice(t.proposedNotRun(q.proposed));
      return;
    }
    q.last = next;
    void runRef.current({ cell: next }, q.on);
  };
  /** The answer at a step marked to pause: run it and go on, or stop there. */
  const answerPause = (go: boolean): void => {
    const at = pauseAsk;
    setPauseAsk(undefined);
    const q = queue.current;
    if (at === undefined || !q) return;
    if (!go) {
      clearQueue();
      setNotice(t.pauseStopped);
      return;
    }
    q.passed.add(at.id);
    runNext();
  };
  /** A step starts: its Notify Me When It Starts mark says so, once (the mark then goes). */
  const stepStarting = (ref: CellRef): void => {
    const shownAt = resolveIn(idsBefore.current, ref);
    if (!runbook || shownAt === undefined || !marksRef.current.get(shownAt)?.notify) return;
    setStepMarks(toggleMark(marksRef.current, shownAt, 'notify', false));
    const latest = getRunbook(runbook.id)?.text ?? runbook.text;
    const cellIndex = resolveCell(latest, ref);
    if (cellIndex === undefined) return;
    const p = textProgress(latest);
    const step = p.stepOfCell[cellIndex];
    const c = parse(latest).cells[cellIndex];
    const label =
      (c && c.kind === 'code' && stepLabel(isCodeMeta(c.meta) ? c.meta.info : '', c.value, c.languageId, titles[cellIndex])) ||
      t.cellNumber(cellIndex + 1);
    const body = t.stepStarted(step, p.total, cellIndex + 1, label);
    // On screen the notice says it; away, a notification (when they are on).
    sayOk(body);
    void notifyStepStarted({ runbookId: runbook.id, cellIndex }, runbook.title, body);
  };
  /** Pause Before This Step / Notify Me When It Starts, on or off for cell `index`. */
  const toggleStepMark = (index: number, which: keyof StepMarks): void => {
    const on = !marksRef.current.get(index)?.[which];
    setStepMarks(toggleMark(marksRef.current, index, which, on));
    if (which === 'notify' && on && notificationsSupported() && notifyRuns() !== true) sayOk(t.notifyOffHint);
  };
  /** The answer at a step done by hand: tick it and go on, go on without ticking it, or stop there. */
  const answerManual = (answer: 'done' | 'skip' | 'stop'): void => {
    const ask = manualAsk;
    setManualAsk(undefined);
    const q = queue.current;
    if (!runbook || !ask || !q) return;
    if (answer === 'stop') {
      clearQueue();
      setNotice(t.manualStopped);
      return;
    }
    // Not asked again in this run, whatever the box says now.
    q.skipped.add(`${ask.cell.id}:${ask.item}`);
    if (answer === 'done') {
      // The item of the checklist it asked about, wherever that is now.
      const latest = getRunbook(runbook.id)?.text ?? runbook.text;
      const at = resolveCell(latest, ask.cell);
      if (at === undefined) {
        clearQueue();
        setNotice(t.askedCellChanged);
        return;
      }
      write(withItemTicked(latest, parse(latest).cells, at, ask.item));
    }
    runNext();
  };
  /**
   * Run a runbook call: its copy is made (or a failed run's continued), given the parameters, and
   * opened to run; its result comes back to this cell when that run ends (runbooks/calls.ts).
   */
  const runCallAt = async (cellIndex: number, fresh = false): Promise<void> => {
    if (!runbook || refusedHere()) return;
    const fm = parseFrontMatter(runbook.text);
    const values: Record<string, string> = {};
    for (const p of fm?.params ?? []) if (p.default !== undefined) values[p.name] = p.default;
    Object.assign(values, paramValues, inputs.current);
    for (const [name, c] of Object.entries(captures.current)) values[name] = c.value;
    const r = await startCall(getRunbook(runbook.id) ?? runbook, cellIndex, values, { fresh });
    if (r.kind === 'error') {
      setNotice(r.message);
      list.current?.scrollToIndex({ index: cellIndex, viewPosition: 0.2 });
      return;
    }
    if (r.kind === 'canceled') return;
    router.push({ pathname: '/runbook/[id]', params: { id: r.copyId, autorun: '1' } });
  };
  /** A setup step the ready check said is up already: recorded as skipped (`ready=up`). */
  const skipAlreadyUp = (ref: CellRef): void => {
    if (!runbook) return;
    const latest = getRunbook(runbook.id)?.text ?? runbook.text;
    const cellIndex = resolveCell(latest, ref);
    if (cellIndex === undefined) return;
    const next = setCellOutput(
      latest,
      cellIndex,
      { kind: 'new', text: `[md-runbook] ${t.setupAlreadyUp}\n`, attrs: { exit: 'skipped', ready: 'up', ran: formatLocalIso(new Date()) } },
      DEFAULT_WRITE_OPTIONS,
    );
    if (next !== undefined) updateRunbookText(runbook.id, next);
  };
  /** The teardown offer's answer: take down now, or leave it (and don't ask again for this runbook). */
  const answerTeardown = (take: boolean): void => {
    setTeardownOffer(undefined);
    if (!runbook || !queue.current) return;
    if (!take) teardownDeclined.add(runbook.id);
    queue.current.takeDown = take;
    runNext();
  };
  /**
   * Run all (from the top) or Continue (the failed or pending cells from the first such one on);
   * `only`: just these cells (their places in the runbook's text as it is now: latestText).
   */
  const runSequence = (from: 'start' | 'resume', only?: readonly number[], opts: { readyFirst?: boolean } = {}): void => {
    if (!runbook || busy.current || !host || refusedHere()) return;
    const text = latestText();
    const parsed = parse(text).cells;
    const ids = cellIdentities(parsed);
    const rules = runRules(text);
    const candidates = only
      ? [...only]
      : from === 'start'
        ? parsed.map((c, i) => (c.kind === 'code' ? i : -1)).filter((i) => i >= 0)
        : textProgress(text).resume;
    const verdicts = candidates.flatMap((i) => (parsed[i] ? [{ i, can: runnability(parsed[i], approvalId, host.platform) }] : []));
    // A runbook call is a step the app doesn't run: stop before it, never run the steps after it
    // as if it had (they usually need what it does).
    const call = verdicts.find((v) => !v.can.ok && v.can.why === 'call')?.i;
    const callRef = call !== undefined ? cellRefIn(ids, call, rules) : undefined;
    const queuedAt = verdicts.filter((v) => v.can.ok && (call === undefined || v.i < call)).map((v) => v.i);
    queue.current = {
      cells: queuedAt.flatMap((i) => cellRefIn(ids, i, rules) ?? []),
      on: host,
      proposed: verdicts.filter((v) => !v.can.ok && v.can.why === 'proposed' && (call === undefined || v.i < call)).length,
      ...(callRef ? { call: callRef } : {}),
      rules,
      ...(opts.readyFirst ? { readyFirst: true } : {}),
      manual: parseFrontMatter(text)?.manualSteps !== 'continue',
      skipped: new Set<string>(),
      several: verdicts.filter((v) => v.can.ok || v.i === call).length > 1,
      passed: new Set<string>(),
      // Continue with only the teardown left is a request for it: offer it again.
      ...(from === 'resume' && candidates.length > 0 && candidates.every((i) => isTeardown(parsed[i])) ? { askAgain: true } : {}),
      // What a call runs, runs whole: its teardown isn't offered.
      ...(activeCall(runbook.id) ? { takeDown: 'run' as const } : {}),
    };
    setQueued(true);
    setQueuedCells(queuedAt);
    setNotice(undefined);
    handedToCall.current = false;
    reports.begin(true);
    void shouldOffer().then((yes) => yes && setNotifyOffer(true));
    runNext();
  };
  /**
   * The launch form before Run all (runbooks/launch.ts, as VS Code's): open, with the last values
   * typed for the inputs (loaded when it opens) and why Start didn't start.
   */
  const [launch, setLaunch] = useState<{ last: Record<string, string>; error?: LaunchError } | undefined>();
  /** The code cells Run all runs: the runnable ones, up to and with a runbook call (runSequence's). */
  const runAllCells = (text: string): number[] => {
    if (!host) return [];
    const out: number[] = [];
    for (const [i, c] of parse(text).cells.entries()) {
      if (c.kind !== 'code') continue;
      const can = runnability(c, approvalId, host.platform);
      if (!can.ok && can.why === 'call') {
        out.push(i);
        break;
      }
      if (can.ok) out.push(i);
    }
    return out;
  };
  const buildLaunch = (last: Readonly<Record<string, string>>) => {
    if (!runbook) return undefined;
    const text = getRunbook(runbook.id)?.text ?? runbook.text;
    return launchModel({
      text,
      cells: runAllCells(text),
      rows: stepRows,
      params: paramValues,
      inputs: typedInputs,
      lastInputs: last,
      secretNames,
      confirmation: (source, info) => confirmationOf(source, info, outputSettings().allowNoConfirm),
      estimateSteps,
      recordContext: outputSettings().recordContext,
    });
  };
  /**
   * Run all: the launch form first when it has something on it (the setting on; always with
   * `force`, Run All…), else the run. Not in a runbook call's copy: the call gave its values.
   */
  const runAll = (force = false): void => {
    if (!runbook || !host || busy.current || queued) return;
    // A refused library copy runs nothing: runSequence says why.
    if (libraryRefused) return runSequence('start');
    if (force || (outputSettings().launchForm && !activeCall(runbook.id) && buildLaunch({})?.needed)) {
      setLaunch({ last: {} });
      const id = runbook.id;
      void lastInputs(id).then((l) => {
        const last = Object.fromEntries(Object.entries(l).map(([k, v]) => [k, v.value]));
        setLaunch((now) => (now ? { ...now, last } : now));
      });
      return;
    }
    runSequence('start');
  };
  /** The form's Start: its values kept (parameters for the runbook, inputs for the session), then Run all. */
  const startLaunch = (typed: LaunchTyped): void => {
    if (!runbook || !launch) return;
    const m = buildLaunch(launch.last);
    if (!m) return;
    const v = startValues(m, typed);
    if ('error' in v) return setLaunch({ ...launch, error: v.error });
    for (const [name, value] of Object.entries(v.params)) {
      const spec = m.params.find((x) => x.name === name);
      // The default as it was is left a default (the Parameters card keeps showing it as one).
      if (paramValues[name] === undefined && (value === '' || value === spec?.default)) continue;
      if (paramValues[name] !== value) setParamValue(runbook.id, name, value);
    }
    let next = inputs.current;
    for (const [name, value] of Object.entries(v.inputs)) {
      const secret = m.inputs.find((x) => x.name === name)?.secret ?? false;
      next = { ...next, [name]: { value, masked: secret } };
      if (!secret) rememberInput(runbook.id, name, value);
    }
    if (next !== inputs.current) updateInputs(next);
    setLaunch(undefined);
    // The run reads the parameters from their store and the inputs from their ref: these ones.
    runSequence('start');
  };
  const [showActions, setShowActions] = useState(false);
  /** Show Runs…: the sheet with this runbook's earlier runs. */
  const [showRuns, setShowRuns] = useState(false);
  /** Publish to Library… / Remove from Library…: their sheet. */
  const [publishing, setPublishing] = useState<PublishRequest | undefined>();
  // Set Inputs: the inputs card lists every input the runbook uses, set or not.
  const [showInputs, setShowInputs] = useState(false);
  const usedInputs = useMemo((): [string, boolean][] => {
    const used = new Map<string, boolean>();
    for (const c of runbook ? parse(runbook.text).cells : []) {
      if (c.kind !== 'code' || !isCodeMeta(c.meta)) continue;
      try {
        for (const r of cellRefs(c.value, c.meta.info)) if (r.kind === 'input') used.set(r.name, (used.get(r.name) ?? false) || r.secret);
      } catch {
        // a name used as two kinds: the run reports it
      }
    }
    return [...used];
  }, [runbook]);
  const assistant = useAssistant(runbook, setNotice);
  const list = useRef<FlatList<ParsedCell>>(null);
  // Ctrl/⌘+K opens the actions with a keyboard (the browser, an iPad with a keyboard).
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShowActions(true);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  /** An action's title, hint and group; its `run` goes next to it in an object literal (a handler, never called during render). */
  const meta = (id: keyof typeof t.actions, group: ActionGroup, disabled?: string): Omit<AppAction, 'run'> => ({
    id,
    title: t.actions[id][0],
    hint: t.actions[id][1],
    group,
    ...(disabled ? { disabled } : {}),
  });
  // Approving proposals: the extension's built-in command policy, one card per cell (`approving`, above).
  const pendingProposals = (text: string): number[] =>
    parse(text)
      .cells.map((c, i) =>
        c.kind === 'code' &&
        isCodeMeta(c.meta) &&
        /^(proposed|unverified)$/.test(
          approvalOf(c.meta.info, c.value, runbook ? approvalScope(runbook.id, parseFrontMatter(text)?.shell) : ''),
        )
          ? i
          : -1,
      )
      .filter((i) => i >= 0);
  const openApprove = (index: number, all: boolean, text = runbook?.text ?? ''): void => {
    const cell = parse(text).cells[index];
    const ref = cellRef(text, index);
    if (!cell || cell.kind !== 'code' || !isCodeMeta(cell.meta) || !ref) return setApproving(undefined);
    // The cell's own shell's rules; zsh (the runbook's `shell: zsh`) never passes unread.
    const shells = parseFrontMatter(text)?.shell;
    const kind = shellKindForLanguage(cell.languageId) ?? 'bash';
    setApproving({
      cell: ref,
      reviewed: { value: cell.value, info: cell.meta.info },
      result: evaluatePolicy(cell.value, DEFAULT_POLICY, kind === 'bash' && shells?.unix === 'zsh' ? 'zsh' : kind),
      all,
      scope: runbook ? approvalScope(runbook.id, shells) : '',
    });
    list.current?.scrollToIndex({ index, viewPosition: 0.2 });
  };
  const decide = (approve: boolean): void => {
    if (!runbook || !approving) return;
    // The proposal reviewed, where it is in the text now; it changed or went: nothing is decided.
    const text = latestText();
    const at = resolveCell(text, approving.cell);
    if (at === undefined) {
      setApproving(undefined);
      return setNotice(t.cellNotActed);
    }
    // The runbook's `shell:` changed while the card was open: check the cell again under it.
    if (approve && approving.scope !== approvalId) return openApprove(at, approving.all, text);
    const next = approve
      ? approveCell(approvalId, text, at, 'app', formatLocalIso(new Date()), approving.reviewed)
      : rejectCell(text, at, approving.reviewed);
    if (next === undefined) {
      setApproving(undefined);
      return setNotice(t.cellNotActed);
    }
    updateRunbookText(runbook.id, next);
    // Approve All: on to the next proposal, in the text as it is now.
    const more = approving.all ? pendingProposals(next)[0] : undefined;
    if (more === undefined) setApproving(undefined);
    else openApprove(more, true, next);
  };
  /** Run All as Copy: the runbook without outputs under a dated name, opened and run at once. */
  /**
   * Start Incident: a dated copy that keeps evidence (incident: and severity: in its front matter),
   * with a first note, detected; it opens without running.
   */
  const startIncident = (id: string, severity: string | undefined, drill: boolean): void => {
    if (!runbook) return;
    setIncidentCard(undefined);
    // A copy the library refuses makes no copy that would run (the copy keeps its library's rules).
    if (libraryRefused) return setNotice(t.copyNotRunnable(libraryRefused));
    const base = (runbook.fileName ?? `${runbook.title}.md`).replace(/(\.\d{8}-\d{6})?\.md$/i, '');
    const now = new Date();
    const text = withBlockAfterFrontMatter(
      withFrontMatterValues(clearOutputBlocks(runbook.text), {
        incident: id,
        ...(severity ? { severity } : {}),
        ...(drill ? { drill: 'true' } : {}),
      }),
      formatNote({
        at: now,
        ...(signerName() ? { by: signerName() } : {}),
        milestone: 'detected',
        text: t.incidentStarted(id, runbook.title),
      }),
    );
    const copy = addRunbook(`${base}.${copyStamp(now)}.md`, text, undefined, undefined, derivedRefFor(runbook, true));
    router.push({ pathname: '/runbook/[id]', params: { id: copy.id } });
  };
  /** Add Note: a timestamped note (or milestone) after the step it is about, for the record. */
  const addNote = (milestone: Milestone | undefined, note: string): void => {
    if (!runbook) return;
    setIncidentCard(undefined);
    const latest = getRunbook(runbook.id)?.text ?? runbook.text;
    const block = formatNote({
      at: new Date(),
      ...(signerName() ? { by: signerName() } : {}),
      ...(milestone ? { milestone } : {}),
      text: note,
    });
    // Next to the step it is about, as in VS Code: the one running, else the one that ran last.
    const here = (running ? resolveCell(latest, running.cell) : undefined) ?? lastRanCell(latest);
    updateRunbookText(runbook.id, here === undefined ? withBlockAtEnd(latest, block) : withBlockAfterCell(latest, here, block));
    sayOk(t.noteAdded);
  };
  /** A note's ⋯: Edit Note (new words) or Delete Note (undefined), in the text as it is now. */
  const changeNote = (cellIndex: number, marker: string, words: string | undefined): void => {
    if (!runbook) return;
    const latest = getRunbook(runbook.id)?.text ?? runbook.text;
    const next = words === undefined ? withoutNote(latest, cellIndex, marker) : withNoteText(latest, cellIndex, marker, words);
    if (next === undefined) return setNotice(t.noteGone);
    updateRunbookText(runbook.id, next);
    sayOk(words === undefined ? t.noteDeleted : t.noteSaved);
  };
  const runAsCopy = (): void => {
    if (!runbook) return;
    if (libraryRefused) return setNotice(t.copyNotRunnable(libraryRefused));
    const base = (runbook.fileName ?? `${runbook.title}.md`).replace(/(\.\d{8}-\d{6})?\.md$/i, '');
    const copy = addRunbook(
      `${base}.${copyStamp(new Date())}.md`,
      clearOutputBlocks(runbook.text),
      undefined,
      undefined,
      derivedRefFor(runbook, false),
    );
    askAutorun(copy.id);
    router.push({ pathname: '/runbook/[id]', params: { id: copy.id, autorun: '1' } });
  };
  const actions: AppAction[] = runbook
    ? [
        queued || running
          ? { ...meta('stop', 'run'), run: () => stopSequence() }
          : { ...meta('runAll', 'run', host ? undefined : t.noRunNow), run: () => runAll() },
        // As VS Code's Run All…: the launch form, whatever the setting says.
        { ...meta('runAllForm', 'run', !host ? t.noRunNow : queued || running ? t.busy : undefined), run: () => runAll(true) },
        {
          ...meta('resumeRun', 'run', !host ? t.noRunNow : progress?.resume.length ? undefined : t.nothingToResume),
          run: () => runSequence('resume'),
        },
        {
          ...meta('nextStep', 'steps'),
          run: () => {
            const at = progress?.firstFailed?.cell ?? progress?.firstPending?.cell;
            if (at !== undefined) list.current?.scrollToIndex({ index: at, viewPosition: 0.2 });
          },
        },
        { ...meta('showSteps', 'steps', progress?.total ? undefined : t.noStepsYet), run: () => openSteps() },
        { ...meta('showRuns', 'run'), run: () => setShowRuns(true) },
        { ...meta('editAsText', 'edit'), run: () => router.push({ pathname: '/edit/[id]', params: { id: runbook.id, from: 'runbook' } }) },
        { ...meta('nextProblem', 'steps', problems.all.length > 0 ? undefined : t.noProblems), run: () => goToNextProblem() },
        {
          ...meta('restartSession', 'run', hosts.some((h) => isConnected(h.id, runbook.id)) ? undefined : t.noSessionOpen),
          run: () => {
            for (const h of hosts) void disconnect(h.id, runbook.id);
          },
        },
        sessionMode === 'session'
          ? { ...meta('sessionOff', 'run'), run: () => setSessionMode('isolated') }
          : { ...meta('sessionOn', 'run'), run: () => setSessionMode('session') },
        {
          ...meta('runAllAsCopy', 'run', libraryRefused ? t.copyNotRunnable(libraryRefused) : host ? undefined : t.noRunNow),
          run: () => runAsCopy(),
        },
        practiceHost && practiceId
          ? { ...meta('stopPractice', 'run'), run: () => setPracticeId(undefined) }
          : {
              ...meta('practiceOnHost', 'run', hosts.length === 0 ? t.noRunNow : practiceHost ? t.practiceFromFrontMatter : undefined),
              run: () => {
                setPracticeCard(true);
                list.current?.scrollToOffset({ offset: 0 });
              },
            },
        {
          ...meta('startIncident', 'run', libraryRefused ? t.copyNotRunnable(libraryRefused) : undefined),
          run: () => {
            setIncidentCard('start');
            list.current?.scrollToOffset({ offset: 0 });
          },
        },
        {
          ...meta('addNote', 'run'),
          run: () => {
            setIncidentCard('note');
            list.current?.scrollToOffset({ offset: 0 });
          },
        },
        {
          ...meta('clearAllOutputs', 'run'),
          run: () =>
            confirmThen(t.clearAllConfirm, t.clearAllConfirmButton, () => updateRunbookText(runbook.id, clearOutputBlocks(runbook.text))),
        },
        {
          ...meta('checkNextItem', 'steps', checkNextItem(runbook.text) === undefined ? t.noTaskLeft : undefined),
          run: () => write(checkNextItem(runbook.text)),
        },
        { ...meta('hosts', 'help'), run: () => router.push('/hosts') },
        { ...meta('suggestNextSteps', 'assistant'), run: () => assistant.ask('suggest') },
        { ...meta('summarizeIncident', 'assistant'), run: () => assistant.ask('summarize') },
        { ...meta('copyForAi', 'assistant'), run: () => assistant.copyForAi() },
        { ...meta('pasteAiProposal', 'assistant'), run: () => assistant.paste() },
        { ...meta('checkForLeaks', 'assistant'), run: () => assistant.checkLeaks() },
        assistant.hasKey
          ? { ...meta('clearAnthropicKey', 'assistant'), run: () => assistant.clearKey() }
          : { ...meta('setAnthropicKey', 'assistant'), run: () => assistant.setKey() },
        {
          ...meta('nextProposal', 'assistant', pendingProposals(runbook.text).length > 0 ? undefined : t.noProposals),
          run: () => {
            const at = pendingProposals(runbook.text)[0];
            if (at !== undefined) list.current?.scrollToIndex({ index: at, viewPosition: 0.2 });
          },
        },
        {
          ...meta('approveAllProposals', 'assistant', pendingProposals(runbook.text).length > 0 ? undefined : t.noProposals),
          run: () => {
            const text = latestText();
            const at = pendingProposals(text)[0];
            if (at !== undefined) openApprove(at, true, text);
          },
        },
        ...(params.length > 0 ? [{ ...meta('setParameters', 'values'), run: () => list.current?.scrollToOffset({ offset: 0 }) }] : []),
        {
          ...meta('setInputs', 'values', usedInputs.length > 0 ? undefined : t.noInputsUsed),
          run: () => {
            setShowInputs(true);
            list.current?.scrollToOffset({ offset: 0 });
          },
        },
        {
          ...meta('resetInputs', 'values', Object.keys(typedInputs).length > 0 ? undefined : t.noInputsYet),
          run: () => {
            updateInputs({});
            captures.current = {};
          },
        },
        // As VS Code's Forget Learned Times: this runbook's, or every runbook's.
        {
          ...meta('forgetLearnedTimes', 'values', stepHistory && Object.keys(stepHistory).length > 0 ? undefined : t.noLearnedTimes),
          run: () => confirmThen(t.forgetTimesConfirm(runbook.title), t.forgetTimesButton, () => void forgetStepHistory(runbook.id)),
        },
        {
          ...meta('forgetAllLearnedTimes', 'values'),
          run: () => confirmThen(t.forgetAllTimesConfirm, t.forgetTimesButton, () => void forgetStepHistory()),
        },
        { ...meta('secrets', 'values'), run: () => router.push('/hosts') },
        runbook.origin
          ? { ...meta('save', 'share'), run: () => void saveFromMenu() }
          : { ...meta('download', 'share', canDownload ? undefined : t.saveUnavailable), run: () => void saveFromMenu() },
        ...shareActions(runbook, (why) => setNotice(t.shareFailed(why))),
        {
          ...meta('showQrCode', 'share'),
          run: () => {
            setShowQr(true);
            list.current?.scrollToOffset({ offset: 0 });
          },
        },
        { ...meta('signRunbook', 'share'), run: () => void openSign('sign') },
        {
          ...meta('signRecord', 'share'),
          run: () => {
            setIncidentCard('record');
            list.current?.scrollToOffset({ offset: 0 });
          },
        },
        {
          ...meta('cosignRunbook', 'share', cosignWhy(cosign, signed?.block.signer)),
          run: () => void openSign('cosign'),
        },
        {
          // Same conditions as Co-sign Runbook: a signed runbook, unchanged since.
          ...meta('requestCosign', 'share', cosignWhy(cosign, signed?.block.signer)),
          run: () =>
            void requestCosign(runbook).catch((e: unknown) => setNotice(t.shareFailed(e instanceof Error ? e.message : String(e)))),
        },
        { ...meta('publishToLibrary', 'share'), run: () => setPublishing({ mode: 'publish', runbook }) },
        { ...meta('removeFromLibrary', 'share'), run: () => setPublishing({ mode: 'remove', runbook }) },
        { ...meta('cheatSheet', 'help'), run: () => void Linking.openURL(CHEAT_SHEET_URL) },
        { ...meta('sample', 'help'), run: () => router.push({ pathname: '/runbook/[id]', params: { id: 'sample' } }) },
      ]
    : [];
  // Sign Runbook / Co-sign Runbook: a card at the top; this app's key signs (inside the phone's secure hardware).
  // A "please co-sign" link opens on the card (its notice says why when it can't be co-signed).
  const [signing, setSigning] = useState<{ request: SignRequest; busy: boolean; errors: string[] } | undefined>();
  /**
   * What an old signature block is checked with (signing/sign.ts trustBlock): this app's key, the
   * keys trusted for this runbook (its library's and those added by you), and for a library copy
   * its path and the versions seen from the library.
   */
  const signTrust = async (): Promise<SignTrust> => {
    await Promise.all([loadTrustedSigners(), loadLibraryMemory()]);
    let ownKey: Uint8Array | undefined;
    try {
      const blob = await (await appKey()).getPublicKeyBytes();
      ownKey = blob ? new Uint8Array(blob) : undefined;
    } catch {
      // No key here (a web page without one): only trusted signers count.
    }
    const ref = libraryRefOf(runbook);
    const trust: SignTrust = { ...(ownKey ? { ownKey } : {}), keys: keysForLibrary(ref?.base) };
    if (!ref) return trust;
    // The library's own copy at this path, when it is read and its signature checks out: the reference.
    const lib = libraryState().library;
    const entry = lib?.base === ref.base ? lib.entries.find((e) => e.path === ref.path) : undefined;
    const published = entry?.text !== undefined ? await publishedRef(entry.text, trust) : undefined;
    return {
      ...trust,
      library: { path: ref.path, seen: (name: string) => highestVersion(ref.base, ref.path, name), ...(published ? { published } : {}) },
    };
  };
  const openSign = async (kind: 'sign' | 'cosign', asNew = false): Promise<void> => {
    if (!runbook) return;
    const text = latestText();
    try {
      const trust = await signTrust();
      if (kind === 'sign')
        setSigning({ request: { kind, plan: await planSigning(text, runbook.fileName, trust, asNew) }, busy: false, errors: [] });
      else {
        const c = await cosignTrusted(text, trust);
        if ('why' in c) return setNotice(cosignWhy(c, readSignature(text)?.signer));
        setSigning({ request: { kind, block: c.block, manifest: c.manifest, signatures: c.signatures }, busy: false, errors: [] });
      }
    } catch (e) {
      return setNotice(t.signFailed(e instanceof Error ? e.message : String(e)));
    }
    list.current?.scrollToOffset({ offset: 0 });
  };
  useEffect(() => {
    if (fromLink?.cosign && cosign && !('why' in cosign)) void openSign('cosign');
    // Once, when a "please co-sign" link opened the runbook.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const doSign = async (input: SignInput | undefined, signer: string): Promise<void> => {
    if (!runbook || !signing) return;
    const { request } = signing;
    setSigning({ request, busy: true, errors: [] });
    try {
      // Checked again as the runbook is now: its old signature, the keys trusted.
      const trust = await signTrust();
      const text = getRunbook(runbook.id)?.text ?? runbook.text;
      // The runbook changed since the card opened (signed again elsewhere, a new value to pattern):
      // show the card for it as it is now rather than sign what wasn't asked.
      if (request.kind === 'sign') {
        const fresh = await planSigning(text, runbook.fileName, trust, request.plan.asNew === true);
        if (!samePlan(fresh, request.plan))
          return setSigning({ request: { kind: 'sign', plan: fresh }, busy: false, errors: [t.signPlanChanged] });
      }
      const key = await appKey();
      const r =
        request.kind === 'sign' && input
          ? await signRunbook(text, request.plan, input, signer, key)
          : await cosignRunbook(text, signer, key, trust, request.kind === 'cosign' ? request.block.manifest : undefined);
      if (!r.ok) {
        const why = (e: string): string =>
          e === 'unsigned'
            ? t.notSignedYet
            : e === 'changed' || e === 'rules'
              ? (cosignWhy(cosignCheck(text), readSignature(text)?.signer) ?? t.changedSinceSigned(readSignature(text)?.signer ?? '?'))
              : e === 'other'
                ? t.cosignOther
                : e === 'untrusted' && r.refused
                  ? cosignRefusedText(r.refused)
                  : e;
        return setSigning({ request, busy: false, errors: r.errors.map(why) });
      }
      // Into the text as it is now: a run may have written its output while the key signed.
      const latest = getRunbook(runbook.id)?.text ?? text;
      const next = latest === text ? r.text : withSignedBlock(latest, r.block);
      if (next === undefined) return setSigning({ request, busy: false, errors: [t.signTextChanged] });
      updateRunbookText(runbook.id, next);
      setSigning(undefined);
      const signers = signerNames(r.block).join(', ');
      setNotice(
        request.kind === 'sign'
          ? t.signedNotice(r.manifest.name, r.manifest.version, signers, r.manifest.cells.length)
          : t.cosignedNotice(r.manifest.name, r.manifest.version, signers),
      );
    } catch (e) {
      setSigning({ request, busy: false, errors: [t.signFailed(e instanceof Error ? e.message : String(e))] });
    }
  };
  /**
   * Sign Run Record (core/record.ts), after its card: this app's key vouches for the record as it
   * is (an incident, a drill); a signed, unchanged record gets a co-signature instead.
   */
  const signRecord = async (): Promise<void> => {
    if (!runbook) return;
    setIncidentCard(undefined);
    const name = signerName();
    if (!name) return setNotice(t.recordNeedsName);
    const text = getRunbook(runbook.id)?.text ?? runbook.text;
    const status = recordStatus(text);
    try {
      const sha256 = recordDigest(text);
      const signature = await signSshsig(await appKey(), recordStatement(sha256));
      const signed = formatLocalIso(new Date());
      const block =
        status?.unchanged === true
          ? withRecordCosigner(status.block, { signer: name, signed, signature })
          : { signer: name, signed, sha256, signature };
      // A run that wrote its output meanwhile would not be covered: sign again then.
      if ((getRunbook(runbook.id)?.text ?? text) !== text) return setNotice(t.recordChangedWhileSigning);
      updateRunbookText(runbook.id, withRecordSignature(text, block));
      sayOk(t.recordSigned(recordSigners(block).join(', ')));
    } catch (e) {
      setNotice(t.signFailed(e instanceof Error ? e.message : String(e)));
    }
  };
  // A code cell's own actions (its ⋯, or a long press), as in a cell's ⋯ menu in VS Code.
  const [diff, setDiff] = useState<{ title: string; lines: DiffLine[] } | undefined>();
  /** The open cell sheet: its actions, built when its ⋯ was tapped (a handler, not during render). */
  const [cellSheet, setCellSheet] = useState<AppAction[] | undefined>();
  const write = (next: string | undefined): void => {
    if (runbook && next !== undefined) updateRunbookText(runbook.id, next);
  };
  /** The "did you mean" fix: rename a misspelled option of cell `index` to lint's suggestion. */
  const fixOption = (index: number, from: string, to: string): void => {
    if (runbook) write(fixCellOption(getRunbook(runbook.id)?.text ?? runbook.text, index, from, to));
  };
  /** A runbook call with an empty body: the comment naming what it runs, as its body (lint's fix). */
  const addComment = (index: number): void => {
    if (runbook) write(addCallComment(getRunbook(runbook.id)?.text ?? runbook.text, index));
  };
  /** Each cell with problems in turn (the runbook's own problems first, in the card at the top), then around again. */
  const goToNextProblem = (): void => {
    const stops = [...(problems.runbook.length > 0 ? [-1] : []), ...[...problems.byCell.keys()].sort((a, b) => a - b)];
    const last = lastProblem.current;
    const next = stops.find((s) => last === undefined || s > last) ?? stops[0];
    if (next === undefined) return;
    lastProblem.current = next;
    if (next === -1) {
      setProblemsOpen(true);
      list.current?.scrollToOffset({ offset: 0 });
    } else {
      list.current?.scrollToIndex({ index: next, viewPosition: 0.2 });
    }
  };
  const mark = (index: number, exit: 'done' | 'skipped', text: string): void => {
    if (!runbook) return;
    // As the extension marks it: a manual output with who marked it (`by=`), counted by progress.
    write(
      setCellOutput(
        text,
        index,
        { kind: 'new', text: t.markedBy(exit), attrs: { exit, ran: formatLocalIso(new Date()), by: 'app' } },
        DEFAULT_WRITE_OPTIONS,
      ),
    );
  };
  /** Run Until Here: the steps still to do (Resume's) up to cell `index`. */
  const untilHere = (index: number, text: string): number[] => textProgress(text).resume.filter((i) => i <= index);
  /** A step whose last run failed (Suggest a Fix is for it). */
  const failedHere = (cell: (typeof cells)[number]): boolean => {
    const a = cell.output?.attrs;
    return a !== undefined && stepState(a.exit, a.lines !== undefined, a.check) === 'failed';
  };
  const cellActions = (index: number): AppAction[] => {
    const cell = cells[index];
    if (!runbook || !cell || cell.kind !== 'code') return [];
    const can = runnability(cell, approvalId, host?.platform);
    const isCall = !can.ok && can.why === 'call';
    const why = !host
      ? t.noRunNow
      : libraryRefused
        ? t.copyNotRunnable(libraryRefused)
        : can.ok || isCall
          ? undefined
          : t.notRunnable[can.why](can.detail);
    const proposal = isCodeMeta(cell.meta) ? approvalOf(cell.meta.info, cell.value, approvalId) : 'none';
    // A runbook call: run it in a new copy, or open the copy its last run made.
    const lastCopy = isCall ? callFromAttrs(cell.output?.attrs)?.copy : undefined;
    const copyOf = lastCopy ? runbookNamed(lastCopy) : undefined;
    // The sheet stays open while the runbook changes (a proposal, a note, another device): each
    // action finds its cell again when tapped and does nothing (saying so) if it changed or went.
    const ref = refAt(index);
    if (!ref) return [];
    const found = (at: number | undefined): number | undefined => {
      if (at === undefined) setNotice(t.cellNotActed);
      return at;
    };
    /** On the cell in the text as it is now. */
    const act = (f: (i: number, text: string) => void) => (): void => {
      const text = latestText();
      const i = found(resolveCell(text, ref));
      if (i !== undefined) f(i, text);
    };
    /** On the cell where it is shown now (marks and checked lines are kept by that). */
    const actShown = (f: (i: number) => void) => (): void => {
      const i = found(resolveIn(idsBefore.current, ref));
      if (i !== undefined) f(i);
    };
    return [
      ...(isCall
        ? [
            { ...meta('runCallFresh', 'run', why), run: act((i) => void runCallAt(i, true)) },
            {
              ...meta('openCallCopy', 'run', copyOf ? undefined : t.noCallCopy),
              run: () => copyOf && router.push({ pathname: '/runbook/[id]', params: { id: copyOf.id } }),
            },
          ]
        : []),
      ...(proposal === 'proposed' || proposal === 'unverified'
        ? [
            { ...meta('approveProposal', 'review'), run: act((i, text) => openApprove(i, false, text)) },
            // As the review card's Reject, and VS Code's Reject Proposed Cell: the cell leaves the runbook.
            {
              ...meta('rejectProposal', 'review'),
              // The proposal this sheet showed, unchanged (rejectCell refuses anything else: never a step of yours).
              run: act((i, text) => {
                const next = isCodeMeta(cell.meta) ? rejectCell(text, i, { value: cell.value, info: cell.meta.info }) : undefined;
                if (next === undefined) setNotice(t.cellNotActed);
                else write(next);
              }),
            },
          ]
        : []),
      { ...meta('runCell', 'run', why), run: () => void run({ cell: ref }, host) },
      {
        ...meta('runFromHere', 'run', host ? undefined : t.noRunNow),
        run: act((i, text) =>
          runSequence(
            'start',
            parse(text)
              .cells.map((c, k) => (c.kind === 'code' && k >= i ? k : -1))
              .filter((k) => k >= 0),
          ),
        ),
      },
      {
        // As VS Code's: from the first step still to do (or failed) up to this one.
        ...meta('runUntilHere', 'run', !host ? t.noRunNow : untilHere(index, runbook.text).length > 0 ? undefined : t.nothingUntilHere),
        run: act((i, text) => runSequence('start', untilHere(i, text))),
      },
      // As VS Code's: marks for this session, off again with the same item.
      stepMarks.get(index)?.pause
        ? { ...meta('removePause', 'run'), run: actShown((i) => toggleStepMark(i, 'pause')) }
        : { ...meta('pauseBefore', 'run'), run: actShown((i) => toggleStepMark(i, 'pause')) },
      stepMarks.get(index)?.notify
        ? { ...meta('cancelNotify', 'run'), run: actShown((i) => toggleStepMark(i, 'notify')) }
        : { ...meta('notifyOnStart', 'run'), run: actShown((i) => toggleStepMark(i, 'notify')) },
      { ...meta('stepThrough', 'run', why), run: () => void run({ cell: ref, mode: 'step', line: 0 }, host) },
      {
        ...meta('uncheckAllLines', 'run', (checks.get(index)?.size ?? 0) > 0 ? undefined : t.noCheckedLines),
        run: actShown((i) => uncheckAll(i)),
      },
      {
        ...meta(
          'runOnGroup',
          'run',
          practiceHost
            ? t.groupNotInPractice
            : practiceName
              ? t.practiceMissing(practiceName)
              : hostGroups.length === 0
                ? t.noHostGroups
                : can.ok
                  ? undefined
                  : t.notRunnable[can.why](can.detail),
        ),
        run: () => {
          setGroupPick(ref);
          list.current?.scrollToOffset({ offset: 0 });
        },
      },
      {
        ...meta('explainOutput', 'assistant', cell.output ? undefined : t.noOutputToExplain),
        run: act((i) => void assistant.ask('explain', i)),
      },
      {
        ...meta('suggestFix', 'assistant', failedHere(cell) ? undefined : t.notFailed),
        run: act((i) => void assistant.ask('fix', i)),
      },
      { ...meta('suggestNextSteps', 'assistant'), run: act((i) => void assistant.ask('suggest', i)) },
      { ...meta('copyCellForAi', 'assistant'), run: act((i) => void assistant.copyForAi(i)) },
      { ...meta('pasteAiProposal', 'assistant'), run: act((i) => void assistant.paste(i)) },
      { ...meta('markDone', 'steps'), run: act((i, text) => mark(i, 'done', text)) },
      { ...meta('markSkipped', 'steps'), run: act((i, text) => mark(i, 'skipped', text)) },
      {
        ...meta('unmarkStep', 'steps', isManualMark(cell.output?.attrs) ? undefined : t.notManualMark),
        run: act((i, text) => write(clearCellOutputs(text, (k) => k === i))),
      },
      {
        ...meta(
          'compareWithPrevious',
          'run',
          cell.output && isCodeMeta(cell.meta) && cell.meta.history?.entries[0] ? undefined : t.noEarlierRun,
        ),
        run: () => {
          const before = isCodeMeta(cell.meta) ? cell.meta.history?.entries[0] : undefined;
          if (!before || !cell.output) return;
          const when = (a: Record<string, string>): string => a.ran ?? a.ended ?? '?';
          setDiff({
            title: t.diffTitle(`cell ${index + 1}`, when(before.attrs), when(cell.output.attrs)),
            lines: lineDiff(before.text, cell.output.text),
          });
        },
      },
      { ...meta('clearAbove', 'run'), run: act((i, text) => write(clearCellOutputs(text, (k) => k < i))) },
      { ...meta('clearBelow', 'run'), run: act((i, text) => write(clearCellOutputs(text, (k) => k >= i))) },
    ];
  };
  const saveFromMenu = async (): Promise<void> => {
    if (!runbook) return;
    const r = await saveRunbook(runbook.id);
    if (r.kind === 'saved' || r.kind === 'unchanged') sayOk(t.saved);
    else setNotice(r.kind === 'conflict' ? t.conflictTitle : r.kind === 'error' ? r.message : undefined);
  };
  /** The confirmation's answers (its card under the cell, and the waiting step's row). */
  const confirmRun = (): void => {
    if (!confirming) return;
    const go = confirming.go;
    setConfirming(undefined);
    go();
  };
  const confirmCancel = (): void => {
    if (!confirming) return;
    // As in VS Code: a cell that wasn't confirmed doesn't run, and Run all stops there.
    clearQueue();
    setConfirming(undefined);
    setNotice(t.confirmDeclined((where(confirming.cell) ?? -1) + 1));
  };
  const stopSequence = (): void => {
    clearQueue();
    setReportAsk(undefined);
    setConfirming(undefined);
    setTeardownOffer(undefined);
    setManualAsk(undefined);
    setPauseAsk(undefined);
    if (running?.paused) running.paused.stop();
    else running?.abort.abort();
  };
  // A call's copy: when its run ends (done, failed or stopped), the result goes to the caller's cell;
  // done, back to the caller, where Continue goes on after the call.
  const callRun = useRef<'starting' | 'running' | 'ended' | undefined>(undefined);
  /** Run All as Copy, or a runbook call, opened this copy: run it (a call: its cells only). */
  const startAutorun = (): void => {
    if (!runbook) return;
    const call = activeCall(runbook.id);
    if (!call) return runSequence('start');
    const cells = callCells(latestText(), call);
    // Why the failed run's copy wasn't continued, first (the call's output says it too).
    setNotice([call.note, t.callRunning(call.runbook, runbook.fileName ?? runbook.title)].filter(Boolean).join(' '));
    callRun.current = cells.length > 0 ? 'starting' : 'ended';
    if (cells.length > 0) runSequence('start', cells, { readyFirst: call.setup === true });
  };
  /** A call's copy whose run ended: its result to the caller; back there when it is done. */
  const endCallRun = (id: string): void => {
    const done = finishCall(id);
    if (done?.gone) setNotice(t.callCellGone(getRunbook(done.parentId)?.title ?? ''));
    else if (done?.ok) router.back();
    else if (done) setNotice(t.callNotDone(getRunbook(done.parentId)?.title ?? ''));
  };
  // Run All as Copy opened this copy: run it once, as soon as a host is there.
  const autorunDone = useRef(false);
  useEffect(() => {
    if (!autorun || autorunDone.current || !runbook || !host) return;
    autorunDone.current = true;
    forgetAutorun(runbook.id);
    startAutorun();
  });
  useEffect(() => {
    if (!callRun.current || !runbook) return;
    if (queued || running) {
      callRun.current = 'running';
      return;
    }
    if (callRun.current === 'starting') return; // the run hasn't begun yet
    callRun.current = undefined;
    endCallRun(runbook.id);
  });
  const runRef = useRef(run);
  // Run all calls the newest render's run (its runbook text and values), not the first one's.
  useEffect(() => {
    runRef.current = run;
  });
  const provide = async (values: Record<string, string>): Promise<void> => {
    if (!asking) return;
    const { request, hostId, needs } = asking;
    let next = inputs.current;
    for (const n of needs) {
      const v = values[n.name] ?? '';
      if (n.kind === 'secret') await storeSecret(n.name, v);
      else {
        next = { ...next, [n.name]: { value: v, masked: n.masked } };
        // Filled in next time (never a masked value).
        if (!n.masked) rememberInput(runbook!.id, n.name, v);
      }
    }
    updateInputs(next);
    setAsking(undefined);
    void run(request, getHost(hostId));
  };
  const acceptTrust = (): void => {
    if (!trust) return;
    pinHostKey(trust.hostId, hostKeyId(trust.hostKey));
    const { request, hostId } = trust;
    setTrust(undefined);
    // The pinned key is on the host as the store has it now, not on the hosts of this render.
    void run(request, getHost(hostId));
  };
  const trustHost = trust ? hosts.find((h) => h.id === trust.hostId) : undefined;
  const allowOtherHost = (): void => {
    if (!otherHost) return;
    (otherHost.practice ? practiceAllowed : hostsAllowed).current.add(otherHost.target.id);
    const { request, selected } = otherHost;
    setOtherHost(undefined);
    void run(request, selected);
  };
  /** The host a cell runs on: its host= one, else the selected one. */
  const hostOfCell = (index: number): Host | undefined => {
    const c = cells[index];
    const named = c && isCodeMeta(c.meta) ? parseCellOptions(c.meta.info).host : undefined;
    return named === undefined ? host : hosts.find((h) => h.name.toLowerCase() === named.toLowerCase());
  };
  const toggleBreakpoint = (cellIndex: number, step: LineStep): void =>
    setBreakpoints((m) => {
      const next = new Set(m.get(cellIndex));
      if (next.has(step.start)) next.delete(step.start);
      else next.add(step.start);
      return new Map(m).set(cellIndex, next);
    });
  const toggleCheck = (cellIndex: number, step: LineStep): void =>
    setChecks((m) => {
      const next = new Set(m.get(cellIndex));
      if (next.has(step.text)) next.delete(step.text);
      else next.add(step.text);
      return new Map(m).set(cellIndex, next);
    });
  /** Copy Line with Values, as VS Code's: the values a run would use now; secrets stay references. */
  const copyLine = (shownIndex: number, step: LineStep): void => {
    if (!runbook) return;
    const text = getRunbook(runbook.id)?.text ?? runbook.text;
    // The cell tapped, where it is in that text.
    const ref = refAt(shownIndex);
    const cellIndex = ref ? resolveCell(text, ref) : undefined;
    if (cellIndex === undefined) return setNotice(t.cellNotActed);
    // A signed cell doesn't take the front matter's defaults (runCell): nor does its copy.
    const defaults: Record<string, string> = {};
    if (!signedStatus(text)?.cells.has(cellIndex))
      for (const p of parseFrontMatter(text)?.params ?? []) if (p.default !== undefined) defaults[p.name] = p.default;
    // Each value quoted for the cell's shell: pasted, it is one piece of text, as in a run.
    const cell = parse(text).cells[cellIndex];
    const shell = (cell && shellKindForLanguage(cell.languageId)) ?? 'bash';
    const r = withValues(step.text, { params: paramValues, defaults, inputs: inputs.current, captures: captures.current }, shell);
    void Clipboard.setStringAsync(r.text).then(
      () => sayOk(t.copiedLine(lineLabel(step), r.left)),
      (e: unknown) => setNotice(e instanceof Error ? e.message : String(e)),
    );
  };
  /** Uncheck All Lines, as VS Code's: the cell's checked commands, all at once. */
  const uncheckAll = (cellIndex: number): void =>
    setChecks((m) => {
      if (!m.has(cellIndex)) return m;
      const next = new Map(m);
      next.delete(cellIndex);
      return next;
    });

  // Where the run waits for an answer: a card under that cell (a value, a confirmation, the
  // teardown offer, a step done by hand). The run bar, the pinned bar and the steps say so.
  const waitingRef = manualAsk?.cell ?? asking?.request.cell ?? confirming?.cell ?? teardownOffer?.cell ?? pauseAsk;
  const waitingCell = where(waitingRef);
  const waiting = waitingRef !== undefined;
  // Each card under the cell it asks about, wherever that cell is now.
  const manualAt = where(manualAsk?.cell);
  const askingAt = where(asking?.request.cell);
  const confirmingAt = where(confirming?.cell);
  const teardownAt = where(teardownOffer?.cell);
  const pauseAt = where(pauseAsk);
  const waitingItem = manualAsk?.item;
  // Preflight: what each step still to do will ask of you, known now (nothing asked, nothing run).
  const secretNames = useSecretNames();
  useEffect(() => void loadSecretNames(), []);
  /** What running a code cell will ask of you (a plain function: the steps memo below calls it). */
  const needsOf = (_index: number, cell: (typeof cells)[number]): StepNeed[] => {
    if (cell.kind !== 'code' || !isCodeMeta(cell.meta)) return [];
    const needs: StepNeed[] = [];
    if (/^(proposed|unverified)$/.test(approvalOf(cell.meta.info, cell.value, approvalId))) needs.push({ kind: 'approval' });
    if (confirmationOf(cell.value, cell.meta.info, outputSettings().allowNoConfirm) !== undefined) needs.push({ kind: 'confirm' });
    let refs: ReturnType<typeof findRefs> = [];
    try {
      refs = findRefs(cell.value);
    } catch {
      // A name used as two kinds: the run says so.
    }
    for (const r of refs) {
      if (r.kind === 'secret' && !secretNames.includes(r.name)) needs.push({ kind: 'secret', name: r.name });
      if (r.kind === 'input' && typedInputs[r.name] === undefined) needs.push({ kind: 'input', name: r.name });
    }
    return needs;
  };
  // The question asked at a cell, the host's key and another host's (cards at the top) included:
  // the step's row in the Steps view waits there.
  const askedAt = waitingCell ?? where(trust?.request.cell) ?? where(otherHost?.request.cell);
  // The steps by name (a phone's Steps, the wide screen's panel), as VS Code's Runbook Steps view.
  const stepRows = useMemo(
    (): StepsRow[] =>
      progress
        ? stepsRows({
            cells,
            progress,
            ...(running && runningAt !== undefined ? { running: { cellIndex: runningAt, startedAt: running.startedAt } } : {}),
            ...(askedAt !== undefined
              ? { waiting: { cellIndex: askedAt, ...(waitingItem !== undefined ? { item: waitingItem } : {}) } }
              : {}),
            callEstimates,
            learnedEstimates,
            needsOf,
            now,
          })
        : [],
    // needsOf reads approvalId, secretNames and typedInputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cells, progress, running, runningAt, askedAt, waitingItem, callEstimates, learnedEstimates, approvalId, secretNames, typedInputs, now],
  );
  // The marks a reader put on a step (Pause Before This Step, Notify Me When It Starts), on its row.
  const markedRows: StepsRow[] =
    stepMarks.size === 0
      ? stepRows
      : stepRows.map((r) => {
          const m = r.kind === 'step' && r.item === undefined ? stepMarks.get(r.index) : undefined;
          return m ? { ...r, ...(m.pause ? { paused: true } : {}), ...(m.notify ? { notify: true } : {}) } : r;
        });
  const hasSteps = stepRows.some((r) => r.kind === 'step');
  // The launch form's content while it is open (the secrets just set, the last inputs loaded).
  const launchShown = launch ? buildLaunch(launch.last) : undefined;
  const launchHost = practiceHost ?? host;
  /** A phone shows its Steps tab (the runbook's list stays mounted under it, where it was). */
  const showSteps = stepsShown && hasSteps;
  /**
   * Show the runbook at a cell (or, `top`, at the cards above the cells); from a phone's Steps,
   * the Runbook tab too (the list stays laid out under Steps, so it scrolls there at once).
   */
  const showInRunbook = (at: number | 'top'): void => {
    if (at === 'top') list.current?.scrollToOffset({ offset: 0 });
    else list.current?.scrollToIndex({ index: at, viewPosition: 0.2 });
    if (showSteps && runbook) setViewMode(runbook.id, 'runbook');
  };
  const goToCell = (index: number): void => showInRunbook(index);
  /** Show Steps (the run bar's headline, a tap on the rail, ⋯ More): a phone's Steps tab; a wide screen has them beside it. */
  const openSteps = (): void => {
    if (runbook && !wide) setViewMode(runbook.id, 'steps');
  };
  const failedCell = !queued && !running && askedAt === undefined ? progress?.firstFailed?.cell : undefined;
  const choice = progress ? runChoice(progress) : undefined;
  // The header's buttons, as object literals with their handlers (never called during render).
  const headActions: StepsHeadAction[] =
    failedCell !== undefined && host
      ? [
          // As VS Code's Steps view: the failed step again, or it and the steps still to do.
          {
            id: 'retry',
            label: t.stepsRetry,
            hint: t.stepsRetryHint,
            kind: 'primary',
            onPress: () => {
              const ref = refAt(failedCell);
              if (ref) void run({ cell: ref }, host);
            },
          },
          ...(progress?.resume.length
            ? [
                {
                  id: 'resume' as const,
                  label: t.stepsResume,
                  hint: t.stepsResumeHint,
                  kind: 'secondary' as const,
                  onPress: () => runSequence('resume'),
                },
              ]
            : []),
          // As VS Code's failure triage: the assistant's fix, as a proposal after the step.
          {
            id: 'fix',
            label: t.stepsFix,
            hint: t.stepsFixHint,
            kind: 'secondary',
            onPress: () => assistant.ask('fix', failedCell),
          },
        ]
      : wide
        ? []
        : queued || running || waiting
          ? // A phone's Steps has no run bar above it: Run all and Stop are here.
            [{ id: 'stop', label: t.stopRun, kind: 'stop', onPress: () => stopSequence() }]
          : choice && host
            ? [
                {
                  id: 'run',
                  label: choice.label,
                  kind: 'primary',
                  onPress: () => (choice.from === 'start' ? runAll() : runSequence(choice.from)),
                },
              ]
            : [];
  // While the run waits, the header's second line says what for, not the share and the time (at
  // the teardown offered, "100% · nothing left": right, the teardown isn't a step, but unclear).
  const stepName = (i: number): string => {
    const c = cells[i];
    return (c && stepLabel(isCodeMeta(c.meta) ? c.meta.info : '', c.value, c.languageId, titles[i])) || t.cellNumber(i + 1);
  };
  const waitingLine =
    manualAsk !== undefined
      ? t.notifyWaitsManual(manualAsk.text)
      : asking !== undefined
        ? t.stepsWaitsValues(asking.needs.map((n) => n.name).join(', '))
        : confirming !== undefined
          ? t.stepsWaitsConfirm(stepName(confirmingAt ?? -1))
          : teardownOffer !== undefined
            ? t.notifyWaitsTeardown(teardownOffer.labels.join(', '))
            : pauseAsk !== undefined
              ? t.pausedBeforeStep(stepName(pauseAt ?? -1))
              : undefined;
  // Where the last run was, as recorded in the output markers (Record where each step ran, or VS Code's).
  const lastContext = useMemo(() => (runbook ? lastRunContext(runbook.text) : undefined), [runbook]);
  const stepsHeader: StepsHeader = {
    headline: waiting ? t.stepsWaiting : progress ? runHeadline(progress, runningStep) : '',
    ...(waiting ? { tone: 'waiting' as const } : failedCell !== undefined ? { tone: 'failed' as const } : {}),
    ...(estimate.fraction !== undefined && progress ? { fraction: estimate.fraction } : {}),
    ...(waitingLine !== undefined
      ? { line: waitingLine }
      : estimate.fraction !== undefined && progress
        ? { line: estimateLines(estimate, progress.pending, queued || running !== undefined).main }
        : {}),
    actions: headActions,
    ...(notice && !wide ? { notice } : {}),
    ...(lastContext ? { context: runContextText(lastContext) } : {}),
    onShowRuns: () => setShowRuns(true),
  };
  // Before a run only: once it runs, the run bar and the cards say what it waits for.
  const preflight = !queued && !running && askedAt === undefined ? preflightParts(stepRows) : [];
  if (preflight.length) stepsHeader.preflight = preflight;
  /** A count of the preflight line: the first step that needs it, or where values and secrets are set. */
  const onPreflight = (p: PreflightPart): void => {
    if (p.index !== undefined) return showInRunbook(p.index);
    if (p.kind === 'secret') return router.push('/hosts');
    if (p.kind === 'input') {
      setShowInputs(true);
      showInRunbook('top');
    }
  };
  /** A checklist item's tick box; at the item Run all waits at, ticking it is Done (as in VS Code). */
  const tickItem = (index: number, item: number, checked: boolean): void => {
    if (!runbook) return;
    if (checked && manualAsk && manualAt === index && manualAsk.item === item) return answerManual('done');
    const latest = getRunbook(runbook.id)?.text ?? runbook.text;
    write(withItemSet(latest, parse(latest).cells, index, item, checked));
  };

  // While the app is away: a notification when the run ends or waits (the question it waits on,
  // the host-key and other-host ones included), and "paused" when the phone stops the app mid-run.
  const waitingWhat =
    manualAsk !== undefined
      ? t.notifyWaitsManual(manualAsk.text)
      : asking !== undefined
        ? t.notifyWaitsNeeds(asking.needs.map((n) => n.name).join(', '))
        : confirming !== undefined
          ? confirming.match.trim() === ''
            ? t.confirmTitle((confirmingAt ?? -1) + 1)
            : t.confirmRiskyTitle((confirmingAt ?? -1) + 1, confirming.match.trim())
          : teardownOffer !== undefined
            ? t.notifyWaitsTeardown(teardownOffer.labels.join(', '))
            : pauseAsk !== undefined
              ? t.pausedBeforeStep(stepName(pauseAt ?? -1))
              : trust !== undefined
                ? (trust.changed ? t.trustChangedTitle : t.trustTitle)(trustHost?.name ?? '')
                : otherHost !== undefined
                  ? (otherHost.practice ? t.practiceAskTitle : t.otherHostTitle)(otherHost.target.name)
                  : undefined;
  // The waiting step's row has the question's answers, the same as its card (VS Code's Done / Skip
  // / Stop on the row); a question to type into (values, a host's key) has Answer, which goes there.
  // (Object literals with their handlers, never called during render.)
  const stepButtons: StepAnswer[] = manualAsk
    ? [
        { id: 'done', label: t.manualDone, onPress: () => answerManual('done') },
        { id: 'skip', label: t.manualSkip, onPress: () => answerManual('skip') },
        { id: 'stop', label: t.manualStop, kind: 'stop', onPress: () => answerManual('stop') },
      ]
    : teardownOffer
      ? [
          { id: 'take', label: t.teardownTake, onPress: () => answerTeardown(true) },
          { id: 'leave', label: t.teardownNotNow, onPress: () => answerTeardown(false) },
        ]
      : confirming
        ? [
            { id: 'run', label: t.confirmRun, onPress: () => confirmRun() },
            { id: 'cancel', label: t.trustDecline, onPress: () => confirmCancel() },
          ]
        : pauseAsk !== undefined
          ? [
              { id: 'continue', label: t.pauseContinue, hint: t.pauseContinueHint, onPress: () => answerPause(true) },
              { id: 'stop', label: t.pauseStop, hint: t.pauseStopHint, kind: 'stop', onPress: () => answerPause(false) },
            ]
          : [
              {
                id: 'answer',
                label: t.stepsAnswer,
                hint: t.stepsAnswerHint,
                onPress: () => showInRunbook(askingAt ?? 'top'),
              },
            ];
  const stepAnswers: StepsAnswers | undefined =
    waitingWhat !== undefined && askedAt !== undefined
      ? { question: waitingWhat + (confirming?.runsAs ? ` ${t.confirmRunsAs(confirming.runsAs)}` : ''), buttons: stepButtons }
      : undefined;
  const runPhase: RunPhase =
    waitingWhat !== undefined && askedAt !== undefined
      ? { kind: 'waiting', cellIndex: askedAt, what: waitingWhat }
      : queued || running
        ? { kind: 'running', ...(runningAt !== undefined ? { cellIndex: runningAt } : {}) }
        : { kind: 'idle' };
  const endedNote = (): EndedNote => {
    if (handedToCall.current || !progress) return undefined;
    const failed = progress.firstFailed;
    const c = failed ? cells[failed.cell] : undefined;
    const label = failed && c && isCodeMeta(c.meta) ? stepLabel(c.meta.info, c.value, c.languageId, titles[failed.cell]) : '';
    // A notification is read out as often as it is looked at: `Step 2 of 3 failed`.
    const headline = spokenSteps(runHeadline(progress));
    const body = failed && label ? t.notifyFailedStep(headline, label) : headline;
    return { body: notice ? `${body}\n${notice}` : body, ...(failed ? { cellIndex: failed.cell } : {}) };
  };
  useRunNotifications(runbook, runPhase, endedNote);
  // And its report (report-runs:), when it is over: sent, or asked about once per address.
  useReportWhenOver(reports, runPhase.kind, runbook?.text);
  // A tap on such a notification: this runbook, at its step.
  useOpenRequest(runbook?.id, (cellIndex) =>
    setTimeout(() => {
      if (cellIndex === undefined) list.current?.scrollToOffset({ offset: 0 });
      else list.current?.scrollToIndex({ index: cellIndex, viewPosition: 0.2 });
    }, 100),
  );
  const panel = wide && hasSteps;
  /** The runbook's list under a phone's Steps tab: out of a screen reader's reach. */
  const underSteps = showSteps ? COVERED : {};
  const railShown = !wide && railTicks.length > 1 && progress !== undefined;
  // The runbook at a readable width on a wide screen (a tablet, a browser), not stretched across it.
  const side = Math.max(12, (windowWidth - (panel ? PANEL_WIDTH : 0) - MAX_CONTENT) / 2);

  // Scroll views as the screen's root with automatic insets (see RunbookList).
  if (!runbook) {
    return (
      <ScrollView style={styles.screen} contentContainerStyle={styles.content} contentInsetAdjustmentBehavior="automatic">
        <Text testID="runbook-not-found" style={styles.text}>
          {t.notFound}
        </Text>
      </ScrollView>
    );
  }
  // The Steps view: a phone's Steps tab, or the panel beside the runbook on a wide screen.
  const stepsView = {
    header: stepsHeader,
    rows: markedRows,
    ...(visibleCells ? { visible: visibleCells } : {}),
    answers: stepAnswers,
    onGo: (index: number) => goToCell(index),
    onActions: (index: number) => setCellSheet(cellActions(index)),
    onTick: (index: number, item: number, checked: boolean) => tickItem(index, item, checked),
    onPreflight: (p: PreflightPart) => onPreflight(p),
  };
  return (
    <View style={styles.screen}>
      <Stack.Screen options={{ title: runbook.title }} />
      {/* Fixed under the title, not in the list: the other view stays one tap away while the runbook scrolls. */}
      {!wide && hasSteps ? (
        <ViewSwitch
          value={showSteps ? 'steps' : 'runbook'}
          waiting={runPhase.kind === 'waiting'}
          onChange={(mode) => setViewMode(runbook.id, mode)}
        />
      ) : null}
      <View style={styles.withRail}>
        {panel ? (
          <View testID="steps-panel" style={styles.panel}>
            <Text accessibilityRole="header" style={styles.panelTitle}>
              {t.stepsTitle}
            </Text>
            <StepsView testID="steps-panel-view" {...stepsView} />
          </View>
        ) : railShown && progress ? (
          <ProgressRail
            cells={cells.length}
            ticks={railTicks}
            chapters={railChapters}
            {...(visibleCells ? { visible: visibleCells } : {})}
            label={spokenSteps(runHeadline(progress, runningStep))}
            onGo={goToCell}
            onOpen={openSteps}
            covered={showSteps}
          />
        ) : null}
        <FlatList
          ref={list}
          {...underSteps}
          onViewableItemsChanged={onViewable}
          viewabilityConfig={VIEWABILITY}
          onScroll={(e) => setPastBar(barBottom > 0 && e.nativeEvent.contentOffset.y > barBottom)}
          scrollEventThrottle={100}
          onScrollToIndexFailed={(info) => list.current?.scrollToOffset({ offset: info.averageItemLength * info.index })}
          style={styles.screen}
          contentContainerStyle={[styles.content, railShown ? styles.contentRail : { paddingHorizontal: side }]}
          contentInsetAdjustmentBehavior="automatic"
          data={cells}
          keyExtractor={(_, i) => String(i)}
          ListHeaderComponent={
            <View>
              <RunBar
                progress={progress}
                estimate={estimate}
                canRun={host !== undefined}
                running={queued}
                {...(runningStep ? { runningCell: runningStep } : {})}
                waiting={waiting}
                onAnswer={() => {
                  if (waitingCell !== undefined) list.current?.scrollToIndex({ index: waitingCell, viewPosition: 0.2 });
                }}
                {...(hasSteps && !panel ? { onSteps: openSteps } : {})}
                onRun={(from) => (from === 'start' ? runAll() : runSequence(from))}
                onStop={stopSequence}
                onMore={() => setShowActions(true)}
                onLayout={setBarBottom}
              />
              {notifyOffer ? (
                <NotifyOfferCard
                  onYes={() => {
                    setNotifyOffer(false);
                    void turnOnNotifications();
                  }}
                  onNo={() => {
                    setNotifyOffer(false);
                    declineNotifications();
                  }}
                />
              ) : null}
              {reportAsk ? (
                <ReportRequiredCard
                  text={reportAsk.text}
                  onRun={() => {
                    const { go } = reportAsk;
                    setReportAsk(undefined);
                    go();
                  }}
                  onDecline={() => {
                    setReportAsk(undefined);
                    clearQueue();
                    setNotice(t.reportDeclined);
                  }}
                />
              ) : null}
              {reports.ask ? (
                <ReportConsentCard
                  text={reports.ask.text}
                  onAllow={() => reports.answer('allow')}
                  onNotNow={() => reports.answer('not-now')}
                  onNever={() => reports.answer('never')}
                />
              ) : null}
              <SaveBar runbook={runbook} />
              {fromLink ? <LinkNotes context={fromLink} /> : null}
              {signed ? (
                <SignedBanner
                  status={signed}
                  verified={verified}
                  outside={outsideSignature}
                  library={libraryCopyState}
                  own={ownKeysState}
                  refused={libraryRefused}
                />
              ) : libraryRefused ? (
                <View testID="library-refused" style={styles.signed}>
                  <Text style={styles.warning}>{t.copyNotRunnable(libraryRefused)}</Text>
                </View>
              ) : null}
              {problems.all.length > 0 ? (
                <ProblemsCard
                  problems={problems}
                  open={problemsOpen}
                  onToggle={() => setProblemsOpen(!problemsOpen)}
                  onGo={(index) => list.current?.scrollToIndex({ index, viewPosition: 0.2 })}
                  onFix={fixOption}
                />
              ) : null}
              {showQr ? <QrCard runbook={runbook} host={host?.name} params={paramValues} onClose={() => setShowQr(false)} /> : null}
              {incidentCard === 'start' ? <StartIncidentCard onStart={startIncident} onCancel={() => setIncidentCard(undefined)} /> : null}
              {incidentCard === 'note' ? <NoteCard onAdd={addNote} onCancel={() => setIncidentCard(undefined)} /> : null}
              {incidentCard === 'record' ? (
                <RecordCard text={runbook.text} onSign={() => void signRecord()} onCancel={() => setIncidentCard(undefined)} />
              ) : null}
              {signing ? (
                <SignCard
                  key={signing.request.kind === 'sign' && signing.request.plan.asNew ? 'sign-new' : signing.request.kind}
                  request={signing.request}
                  busy={signing.busy}
                  errors={signing.errors}
                  onSign={(input, signer) => void doSign(input, signer)}
                  onAsNew={() => void openSign('sign', true)}
                  onCancel={() => setSigning(undefined)}
                />
              ) : null}
              {params.length > 0 ? (
                <ParamsCard specs={params} values={paramValues} onChange={(name, value) => setParamValue(runbook.id, name, value)} />
              ) : null}
              {practiceHost ? (
                <View testID="practice-banner" style={[styles.linkNotes, { borderLeftColor: palette.warning }]}>
                  <Text style={styles.signedBody}>{t.practiceOn(practiceHost.name)}</Text>
                  {practiceAsks ? (
                    <Text testID="practice-from-runbook" style={styles.warning}>
                      {t.practiceAsksFirst}
                    </Text>
                  ) : null}
                </View>
              ) : practiceName ? (
                <Text testID="practice-missing" style={styles.warning}>
                  {t.practiceMissing(practiceName)}
                </Text>
              ) : null}
              {groupPick !== undefined ? (
                <View testID="group-card" style={styles.qrCard}>
                  <Text style={styles.signedTitle}>{t.groupPickTitle}</Text>
                  <Text style={styles.signedBody}>{t.groupPickHelp}</Text>
                  <View style={styles.cardChips}>
                    {hostGroups.map((g) => (
                      <Pressable
                        key={g}
                        testID={`group-${g}`}
                        accessibilityRole="button"
                        onPress={() => void runOnGroup(groupPick, g)}
                        style={styles.chip}
                      >
                        <Text style={styles.chipText}>{t.groupChip(g, hosts.filter((h) => h.group === g).length)}</Text>
                      </Pressable>
                    ))}
                  </View>
                  <View style={styles.cardButtons}>
                    <Pressable
                      testID="group-cancel"
                      accessibilityRole="button"
                      onPress={() => setGroupPick(undefined)}
                      style={styles.qrClose}
                    >
                      <Text style={styles.link}>{t.cancel}</Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}
              {groupRun ? (
                <View testID="group-results" style={styles.qrCard}>
                  <Text style={styles.signedTitle}>{t.groupResultsTitle(groupRun.group)}</Text>
                  {groupRun.results.map((r) => (
                    <Text key={r.host} testID={`group-result-${r.host}`} style={r.ok === false ? styles.warning : styles.signedBody}>
                      {`${r.ok === undefined ? '…' : r.ok ? '✓' : '✗'} ${r.host}`}
                    </Text>
                  ))}
                  <View style={styles.cardButtons}>
                    <Pressable
                      testID="group-results-close"
                      accessibilityRole="button"
                      onPress={() => setGroupRun(undefined)}
                      style={styles.qrClose}
                    >
                      <Text style={styles.link}>{t.close}</Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}
              {practiceCard ? (
                <View testID="practice-card" style={styles.qrCard}>
                  <Text style={styles.signedTitle}>{t.practiceTitle}</Text>
                  <Text style={styles.signedBody}>{t.practiceHelp}</Text>
                  <View style={styles.cardChips}>
                    {hosts.map((h) => (
                      <Pressable
                        key={h.id}
                        testID={`practice-host-${h.id}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: h.id === practiceHost?.id }}
                        onPress={() => {
                          setPracticeId(h.id);
                          setPracticeCard(false);
                        }}
                        style={[styles.chip, h.id === practiceHost?.id && styles.chipOn]}
                      >
                        <Text style={[styles.chipText, h.id === practiceHost?.id && styles.chipTextOn]}>{h.name}</Text>
                      </Pressable>
                    ))}
                  </View>
                  <View style={styles.cardButtons}>
                    <Pressable
                      testID="practice-close"
                      accessibilityRole="button"
                      onPress={() => setPracticeCard(false)}
                      style={styles.qrClose}
                    >
                      <Text style={styles.link}>{t.close}</Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}
              <HostPicker hosts={hosts} selected={host} onSelect={setHostId} />
              {/* A setup step (the web's relay), not an error: a note with the way to it. */}
              {transportIssue ? (
                <Text testID="transport-issue" style={styles.setupNote}>
                  {transportIssue}{' '}
                  <Link href={{ pathname: '/hosts', params: {} }}>
                    <Text style={styles.inlineLink}>{t.setUpRelay}</Text>
                  </Link>
                </Text>
              ) : null}
              {notice ? (
                <Text testID="run-notice" role={noticeOk ? 'status' : 'alert'} style={noticeOk ? styles.noticeOk : styles.warning}>
                  {notice}
                </Text>
              ) : null}
              {Object.keys(typedInputs).length > 0 || showInputs ? (
                <InputsCard
                  inputs={typedInputs}
                  unset={
                    showInputs
                      ? usedInputs.filter(([name]) => typedInputs[name] === undefined).map(([name, masked]) => ({ name, masked }))
                      : []
                  }
                  onChange={(name, value, masked) =>
                    updateInputs({ ...inputs.current, [name]: { ...(inputs.current[name] ?? { masked: masked ?? false }), value } })
                  }
                  onClear={(name) => updateInputs(Object.fromEntries(Object.entries(inputs.current).filter(([k]) => k !== name)))}
                  onClearAll={() => updateInputs({})}
                />
              ) : null}
              {otherHost ? (
                <View testID="other-host" style={styles.trust}>
                  {otherHost.practice ? (
                    <>
                      <Text style={styles.trustTitle}>{t.practiceAskTitle(otherHost.target.name)}</Text>
                      <Points testID="practice-ask" items={t.practiceAskPoints(otherHost.target.name)} textStyle={styles.trustBody} />
                    </>
                  ) : (
                    <>
                      <Text style={styles.trustTitle}>{t.otherHostTitle(otherHost.target.name)}</Text>
                      <Text style={styles.trustBody}>{t.otherHostBody(otherHost.target.name, otherHost.selected?.name)}</Text>
                    </>
                  )}
                  <View style={styles.actions}>
                    <Pressable testID="other-host-accept" accessibilityRole="button" onPress={allowOtherHost} style={styles.button}>
                      <Text style={styles.buttonText}>{t.otherHostAccept(otherHost.target.name)}</Text>
                    </Pressable>
                    <Pressable
                      testID="other-host-decline"
                      accessibilityRole="button"
                      onPress={() => {
                        clearQueue();
                        setOtherHost(undefined);
                      }}
                      style={styles.secondary}
                    >
                      <Text style={styles.secondaryText}>{t.trustDecline}</Text>
                    </Pressable>
                  </View>
                </View>
              ) : null}
              {trust && trustHost ? (
                <TrustCard
                  host={trustHost}
                  trust={trust}
                  onAccept={acceptTrust}
                  onDecline={() => {
                    clearQueue();
                    setTrust(undefined);
                  }}
                />
              ) : null}
            </View>
          }
          renderItem={({ item, index }) =>
            item.kind === 'markup' ? (
              <View style={[styles.markup, joins[index]?.above && styles.joinAbove, joins[index]?.below && styles.joinBelow]}>
                <NotedMarkdown
                  testID={`cell-${index}`}
                  markdown={index === 0 ? withoutFrontMatter(item.value) : item.value}
                  firstTask={tasks.first[index]}
                  onToggleTask={tasks.aligned ? toggleTask : undefined}
                  join={joins[index]}
                  onChangeNote={(marker, words) => changeNote(index, marker, words)}
                />
                {problems.notes.has(index) ? <ProseNotes index={index} notes={problems.notes.get(index)!} /> : null}
                {manualAsk && manualAt === index ? (
                  // Under the checklist Run all waits at, as the other cards under their cell.
                  <ManualCard
                    text={manualAsk.text}
                    onDone={() => answerManual('done')}
                    onSkip={() => answerManual('skip')}
                    onStop={() => answerManual('stop')}
                  />
                ) : null}
              </View>
            ) : (
              <CodeCell
                cell={item}
                join={joins[index]}
                index={index}
                canRun={host !== undefined}
                {...(callEstimates.has(index) ? { callEstimate: callEstimates.get(index)! } : {})}
                {...(learnedEstimates.has(index) ? { learnedEstimate: learnedEstimates.get(index)! } : {})}
                running={running && runningAt === index ? running : undefined}
                busy={running !== undefined && runningAt !== index}
                checked={checks.get(index) ?? EMPTY}
                onRun={(mode, line) => {
                  const ref = refAt(index);
                  if (ref) void run({ cell: ref, mode, line }, host);
                }}
                onStop={stopSequence}
                onToggleCheck={(step) => toggleCheck(index, step)}
                onUncheckAll={() => uncheckAll(index)}
                breakpoints={breakpoints.get(index) ?? NO_BREAKS}
                onToggleBreakpoint={(step) => toggleBreakpoint(index, step)}
                onExplainLine={(step) => assistant.ask('explainLine', index, lineLabel(step))}
                onCopyLine={(step) => copyLine(index, step)}
                {...(stepMarks.has(index) ? { marks: stepMarks.get(index)! } : {})}
                onClearMark={(which) => toggleStepMark(index, which)}
                onActions={() => setCellSheet(cellActions(index))}
                {...(problems.underCell.has(index) ? { problems: problems.underCell.get(index)! } : {})}
                onFix={(from, to) => fixOption(index, from, to)}
                onAddComment={() => addComment(index)}
                runbookId={approvalId}
                platform={host?.platform}
                below={
                  teardownOffer && teardownAt === index ? (
                    <TeardownCard
                      labels={teardownOffer.labels}
                      onTake={() => answerTeardown(true)}
                      onNotNow={() => answerTeardown(false)}
                    />
                  ) : asking && askingAt === index ? (
                    // Under the cell that needs the values, where the reader looks, not at the top.
                    <NeedsCard
                      runbookId={runbook.id}
                      needs={asking.needs}
                      onRun={(v) => void provide(v)}
                      onCancel={() => {
                        clearQueue();
                        setNotice(t.needsCancelled(asking.needs.map((n) => n.name).join(', ')));
                        setAsking(undefined);
                      }}
                    />
                  ) : confirming && confirmingAt === index ? (
                    <ConfirmCard
                      cell={index + 1}
                      match={confirming.match}
                      runsAs={confirming.runsAs}
                      attempts={confirming.attempts}
                      onRun={confirmRun}
                      onCancel={confirmCancel}
                    />
                  ) : pauseAsk && pauseAt === index ? (
                    <PauseCard label={stepName(index)} onContinue={() => answerPause(true)} onStop={() => answerPause(false)} />
                  ) : approving && where(approving.cell) === index ? (
                    // What is shown is what is decided: the code and options as reviewed.
                    <ApproveCard
                      code={approving.reviewed.value}
                      info={approving.reviewed.info}
                      by={proposalOf(approving.reviewed.info).by ?? 'someone'}
                      reason={proposalOf(approving.reviewed.info).reason}
                      result={approving.result}
                      typed={DEFAULT_POLICY.requireTypedConfirmation}
                      runsAs={((h) => (h ? `${h.username}@${h.name}` : undefined))(hostOfCell(index))}
                      onApprove={() => decide(true)}
                      onReject={() => decide(false)}
                      onCancel={() => setApproving(undefined)}
                    />
                  ) : undefined
                }
              />
            )
          }
        />
        {/* In the runbook's column: under the Runbook | Steps switch, not over it. */}
        {pastBar && progress && (queued || waiting) && !showSteps ? (
          <PinnedRunBar
            progress={progress}
            estimate={estimate}
            {...(runningStep ? { runningCell: runningStep } : {})}
            waiting={waiting}
            left={panel ? PANEL_WIDTH : railShown ? RAIL_WIDTH : 0}
            onShow={() => {
              const at = waitingCell ?? runningStep?.index;
              if (at !== undefined) list.current?.scrollToIndex({ index: at, viewPosition: 0.2 });
            }}
            onStop={stopSequence}
          />
        ) : null}
        {/*
            A phone's Steps tab, over the runbook's column: the runbook stays mounted and laid out
            under it (hidden from screen readers), so it keeps its place, its cards and its run,
            and a row can scroll it to a step.
          */}
        {showSteps ? (
          <View style={styles.stepsTab}>
            <StepsView testID="steps-view" {...stepsView} />
          </View>
        ) : null}
      </View>
      {/* The sheets at the screen's root: they open from the Steps tab too, while the runbook is hidden. */}
      <ActionsSheet actions={actions} visible={showActions} onClose={() => setShowActions(false)} />
      <RunsSheet runsKey={runLogKey(runbook)} title={runbook.title} visible={showRuns} onClose={() => setShowRuns(false)} />
      <LibraryPublishSheet request={publishing} onClose={() => setPublishing(undefined)} onSign={() => openSign('sign')} onDone={sayOk} />
      {launch && launchShown ? (
        <LaunchSheet
          model={launchShown}
          title={runbook.title}
          {...(launchHost ? { runsOn: `${launchHost.username}@${launchHost.name}` } : {})}
          {...(launch.error ? { error: launch.error } : {})}
          onStart={startLaunch}
          onBack={() => setLaunch(undefined)}
          onGo={(index) => {
            setLaunch(undefined);
            showInRunbook(index);
          }}
          onSetSecret={(name, value) =>
            void storeSecret(name, value).catch((e: unknown) => setNotice(e instanceof Error ? e.message : String(e)))
          }
        />
      ) : null}
      <AssistantSheet {...assistant.sheet} />
      <DiffSheet diff={diff} onClose={() => setDiff(undefined)} />
      <ActionsSheet actions={cellSheet ?? []} visible={cellSheet !== undefined} onClose={() => setCellSheet(undefined)} />
    </View>
  );
}

/** The run bar's main button when nothing runs: Run all, Resume after a stop, Run again when all is done. */
function runChoice(progress: Progress): { label: string; from: 'start' | 'resume'; resume: boolean } {
  const complete = progress.done + progress.skipped;
  const fresh = complete === 0 && progress.failed === 0;
  // An offered teardown left: Resume offers it again (the headline already says Done).
  const finished = progress.pending === 0 && progress.failed === 0 && progress.offered === 0;
  const resume = !fresh && !finished && progress.resume.length > 0;
  return { label: finished ? t.runAgain : resume ? t.continueRunbook : t.runAll, from: resume ? 'resume' : 'start', resume };
}

/** From this window width (a tablet, a browser), the steps are a side panel instead of the rail. */
const WIDE = 900;
const PANEL_WIDTH = 300;
/** The runbook's widest column: lines of text a reader can follow, code with room. */
const MAX_CONTENT = 860;

/**
 * The run, pinned on top while the run bar is scrolled away: one line (`Step 3/6 · Push image ·
 * 1m 40s left`, as VS Code's status bar and the CLI say it, or that the run waits for you); a tap
 * shows the cell, Stop stops.
 */
function PinnedRunBar({
  progress,
  estimate,
  runningCell,
  waiting,
  left: offset = 0,
  onShow,
  onStop,
}: {
  progress: Progress;
  estimate: RunbookEstimate;
  runningCell?: RunningStep;
  waiting: boolean;
  /** Where it starts: past the side panel of a wide screen, or past the rail. */
  left?: number;
  onShow(): void;
  onStop(): void;
}) {
  const styles = useStyles();
  // The same words as VS Code's status bar and the CLI (core runProgressLine).
  const left = runProgressLine({ total: progress.total, estimate, open: progress.pending }).text;
  const line = waiting
    ? t.pinnedWaiting
    : runningCell?.step !== undefined
      ? runProgressLine({ step: runningCell.step, total: progress.total, label: runningCell.label, estimate, open: progress.pending }).text
      : [runHeadline(progress, runningCell), left].filter(Boolean).join(' · ');
  return (
    <View testID="pinned-run-bar" style={[styles.pinned, { left: offset }]}>
      <Pressable
        testID="pinned-run-show"
        accessibilityRole="button"
        accessibilityHint={t.pinnedShowHint}
        onPress={onShow}
        style={styles.grow}
      >
        <Text style={[styles.pinnedText, waiting && styles.pinnedWaiting]} numberOfLines={1} accessibilityLabel={spokenSteps(line)}>
          {line}
        </Text>
      </Pressable>
      <Pressable testID="pinned-run-stop" accessibilityRole="button" onPress={onStop} style={styles.pinnedStop}>
        <Text style={styles.pinnedStopText}>{t.stopRun}</Text>
      </Pressable>
    </View>
  );
}

const EMPTY: ReadonlySet<string> = new Set();
/** A cell counts as on screen once half of it shows (the rail's pale box). */
const VIEWABILITY = { itemVisiblePercentThreshold: 50 };
const NO_BREAKS: ReadonlySet<number> = new Set();
const NO_LINT: RunbookProblems = { all: [], byCell: new Map(), runbook: [], notes: new Map(), hints: new Map(), underCell: new Map() };

/**
 * Prose notes under a Markdown cell (lint's info: a long sentence, a padding word): one muted line,
 * opened to list them. Not problems: no colour, not counted at the top.
 */
function ProseNotes({ index, notes }: { index: number; notes: readonly LintProblem[] }) {
  const styles = useStyles();
  const colors = usePalette();
  const [open, setOpen] = useState(false);
  return (
    <View testID={`prose-notes-${index}`}>
      <Pressable
        testID={`prose-notes-${index}-toggle`}
        accessibilityRole="button"
        accessibilityHint={t.proseNotesHint}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={styles.proseNotesHeader}
      >
        <Codicon name="lightbulb" size={12} color={colors.muted} />
        <Text style={styles.proseNotesText}>{t.proseNotes(notes.length)}</Text>
      </Pressable>
      {open
        ? notes.map((p, i) => (
            <Text key={i} testID={`prose-notes-${index}-${i}`} style={styles.proseNotesText}>
              {p.cell?.sourceLine !== undefined ? `${t.problemLine(p.cell.sourceLine + 1)} · ` : ''}
              {p.message}
            </Text>
          ))
        : null}
    </View>
  );
}

/**
 * What lint found, at the top of the runbook: one line with the count (folded, so a runbook with
 * a known warning doesn't push its content down), opened to list every problem: each cell's goes
 * to the cell, and a misspelled option has its fix right there.
 */
function ProblemsCard({
  problems,
  open,
  onToggle,
  onGo,
  onFix,
}: {
  problems: RunbookProblems;
  open: boolean;
  onToggle(): void;
  onGo(index: number): void;
  onFix(index: number, from: string, to: string): void;
}) {
  const styles = useStyles();
  const colors = usePalette();
  const errors = problems.all.filter((p) => p.severity === 'error').length;
  return (
    <View testID="problems-card" style={[styles.linkNotes, { borderLeftColor: errors > 0 ? colors.error : colors.warning }]}>
      <Pressable
        testID="problems-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={onToggle}
        style={styles.problemsHeader}
      >
        <Codicon name={errors > 0 ? 'error' : 'warning'} size={14} color={errors > 0 ? colors.error : colors.warning} />
        <Text testID="problems-summary" style={styles.signedTitle}>
          {t.problemsSummary(errors, problems.all.length - errors)}
        </Text>
        <Text style={styles.inlineLink}>{open ? t.problemsHide : t.problemsShow}</Text>
      </Pressable>
      {open ? (
        <View style={styles.problemsList}>
          {problems.all.map((p, i) => {
            const index = p.cell?.index;
            const where =
              index === undefined
                ? t.problemLine(p.line + 1)
                : p.cell?.sourceLine === undefined
                  ? t.problemCell(index + 1)
                  : `${t.problemCell(index + 1)}, ${t.problemLine(p.cell.sourceLine + 1).toLowerCase()}`;
            return (
              <ProblemRow
                key={i}
                id={`problems-${i}`}
                problem={p}
                where={where}
                {...(index !== undefined
                  ? { onPress: () => onGo(index), onFix: (from: string, to: string) => onFix(index, from, to) }
                  : {})}
              />
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

/** The block running now, for the run bar: its step number (none for the ready check or teardown) and name. */
interface RunningStep {
  index: number;
  step?: number;
  label: string;
}

/**
 * The run bar's first line, in the same words as VS Code's status bar and the CLI (core
 * runStatus): `Step 3/6 · Push image` while it runs, `Step 4/6 failed`, `Done · 6 of 6 · teardown
 * offered`, else `2 of 6 steps done`. A screen reader hears `Step 3 of 6` (spokenSteps).
 */
function runHeadline(p: Progress, running?: RunningStep): string {
  const complete = p.done + p.skipped;
  if (running)
    return running.step !== undefined
      ? runProgressLine({ step: running.step, total: p.total, label: running.label, open: p.pending }).text
      : running.label;
  if (p.firstFailed) return stepFailed(p.firstFailed.step, p.total);
  if (p.pending === 0 && p.total > 0) return t.progressAllDone(complete, p.total, p.offered > 0);
  return t.progressDone(complete, p.total);
}

/**
 * The one obvious action, for anyone opening the runbook: Run all, then Continue after a stop,
 * Run again when everything is done; with how far the runbook is. Everything else stays one tap
 * away (cells, lines, the menu).
 */
function RunBar({
  progress,
  estimate,
  canRun,
  running,
  runningCell,
  waiting = false,
  onAnswer,
  onSteps,
  onRun,
  onStop,
  onMore,
  onLayout,
}: {
  progress: Progress | undefined;
  /** The run waits for the reader (values, a confirmation, the teardown offer): Answer goes there. */
  waiting?: boolean;
  onAnswer?(): void;
  /** The headline shows every step by name (a phone's Steps tab), with a › to say so. */
  onSteps?(): void;
  /** By the blocks' estimates; shown when one has an estimate. */
  estimate?: RunbookEstimate;
  canRun: boolean;
  running: boolean;
  /** The block running now: its step number (none for the ready check or teardown) and name. */
  runningCell?: RunningStep;
  onRun(from: 'start' | 'resume'): void;
  onStop(): void;
  onMore(): void;
  onLayout?(bottom: number): void;
}) {
  const styles = useStyles();
  const colors = usePalette();
  const more = (
    <Pressable testID="more-actions" accessibilityRole="button" onPress={onMore} style={styles.more}>
      <Text style={styles.secondaryText}>{t.moreActions}</Text>
    </Pressable>
  );
  // Where the run is; a tap on it lists every step by name.
  const headline = (text: string, waitingStyle: boolean) => {
    const words = (
      <Text
        testID="run-progress"
        style={[styles.runProgress, waitingStyle && styles.runWaiting, styles.shrink]}
        numberOfLines={2}
        accessibilityLabel={spokenSteps(text)}
      >
        {text}
      </Text>
    );
    if (!onSteps) return words;
    return (
      <Pressable
        testID="run-steps"
        accessibilityRole="button"
        accessibilityHint={t.stepsShowHint}
        onPress={onSteps}
        hitSlop={6}
        style={({ pressed }) => [styles.headline, pressed && styles.pressedText]}
      >
        {words}
        <Codicon name="chevron-right" size={14} color={colors.muted} />
      </Pressable>
    );
  };
  if (!progress || progress.total === 0) return <View style={styles.runBar}>{more}</View>;
  const choice = runChoice(progress);
  const resume = choice.resume;
  const label = running ? t.stopRun : choice.label;
  if (waiting) {
    // Not "100%" and a red Stop while the run waits for an answer far below: say so, and go there.
    return (
      <View testID="run-bar" style={styles.runBar} onLayout={(e) => onLayout?.(e.nativeEvent.layout.y + e.nativeEvent.layout.height)}>
        <Pressable
          testID="run-primary"
          accessibilityRole="button"
          onPress={() => onAnswer?.()}
          style={[styles.runPrimary, styles.runAnswer]}
        >
          <Text style={styles.runPrimaryText}>{t.runAnswer}</Text>
        </Pressable>
        <View style={styles.grow}>
          {headline(t.pinnedWaiting, true)}
          <Pressable testID="run-stop" accessibilityRole="button" onPress={onStop}>
            <Text style={styles.secondaryText}>{t.stopRun}</Text>
          </Pressable>
        </View>
        {more}
      </View>
    );
  }
  return (
    <View testID="run-bar" style={styles.runBar} onLayout={(e) => onLayout?.(e.nativeEvent.layout.y + e.nativeEvent.layout.height)}>
      <Pressable
        testID="run-primary"
        accessibilityRole="button"
        disabled={!canRun && !running}
        onPress={() => (running ? onStop() : onRun(resume ? 'resume' : 'start'))}
        style={[styles.runPrimary, running && styles.runStop, !canRun && !running && styles.disabled]}
      >
        <Text style={styles.runPrimaryText}>{label}</Text>
      </Pressable>
      <View style={styles.grow}>
        {headline(runHeadline(progress, runningCell), false)}
        {estimate?.fraction !== undefined ? (
          <View testID="run-estimate" style={styles.estimateRow}>
            <TimeBar fraction={estimate.fraction} segments={barSegments(estimate)} />
            <EstimateLine estimate={estimate} open={progress.pending} running={running} />
          </View>
        ) : null}
        {resume && !running ? (
          <Pressable testID="run-from-start" accessibilityRole="button" onPress={() => onRun('start')}>
            <Text style={styles.secondaryText}>{t.runFromStart}</Text>
          </Pressable>
        ) : null}
      </View>
      {more}
    </View>
  );
}

/** Ask before something that can't be undone: the platform's own dialog (the browser's confirm on the web). */
function confirmThen(message: string, ok: string, then: () => void): void {
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined' && window.confirm(message)) then();
    return;
  }
  Alert.alert(message, undefined, [
    { text: t.trustDecline, style: 'cancel' },
    { text: ok, style: 'destructive', onPress: then },
  ]);
}

/** An `${input:NAME}` value typed while this runbook is open. */
interface TypedInput {
  value: string;
  masked: boolean;
}

/** The inputs typed so far: seen (masked ones as dots), changed, cleared (then asked again). */
/**
 * The run bar in three parts (core/parts.ts): the setup (outlined while the ready check may skip
 * it; gone when already up), the runbook's own steps, and the teardown (dashed until chosen).
 * Undefined for a runbook without setup or teardown steps.
 */
function barSegments(e: RunbookEstimate): BarSegment[] | undefined {
  const p = e.parts;
  if (!p) return undefined;
  const of = (x: { doneSeconds: number; totalSeconds: number }): number => (x.totalSeconds > 0 ? x.doneSeconds / x.totalSeconds : 0);
  const segments: BarSegment[] = [];
  if (p.setup.totalSeconds > 0 && p.states.setup !== 'up') {
    segments.push({
      weight: p.setup.totalSeconds,
      fraction: of(p.setup),
      kind: p.states.setup === 'unchecked' ? 'maybe' : 'solid',
      testID: 'bar-setup',
    });
  }
  segments.push({ weight: p.body.totalSeconds, fraction: of(p.body), kind: 'solid', testID: 'bar-body' });
  if (p.teardown.totalSeconds > 0) {
    segments.push({
      weight: p.teardown.totalSeconds,
      fraction: of(p.teardown),
      kind: p.states.teardown === 'chosen' ? 'solid' : 'offered',
      testID: 'bar-teardown',
    });
  }
  return segments;
}

/**
 * The lines under the run bar, in words: `41% · 4 min left · ≈ 14:32`, then the setup and
 * teardown and what has no estimate (`setup ✓ · teardown 2m, offered · 1 without an estimate`).
 */
function estimateLines(e: RunbookEstimate, open: number, running: boolean, now = Date.now()): { main: string; more?: string } {
  // Never "100%" or "nothing left" while a step is open (a step done by hand has no time); "at
  // least" while steps without an estimate are to do; the end time only while it runs (core).
  const r = remaining(e, open);
  // A share by the estimates only when every step left has one.
  const main = [...(e.unestimatedLeft > 0 ? [] : [t.barPercent(r.percent ?? 0)]), r.left];
  const ends = finishTime(e, running, now);
  if (ends) main.push(t.barFinish(ends));
  const more: string[] = [];
  const p = e.parts;
  if (p && p.setup.blocks > 0) {
    if (p.states.setup === 'up') more.push(t.estimateSetupUp);
    else if (p.states.setup === 'unchecked' && p.setup.totalSeconds > 0)
      more.push(t.estimateSetupMaybe(formatEstimate(p.setup.totalSeconds)));
    else if (p.setup.leftSeconds === 0 && p.setup.doneSeconds > 0) more.push(t.barSetupDone);
  }
  if (p && p.teardown.blocks > 0 && p.states.teardown === 'offered' && p.teardown.totalSeconds > 0)
    more.push(t.estimateTeardownOffered(formatEstimate(p.teardown.totalSeconds)));
  if (e.unestimatedLeft > 0) more.push(t.withoutEstimate(e.unestimatedLeft));
  return { main: main.join(' · '), ...(more.length ? { more: more.join(' · ') } : {}) };
}

function EstimateLine({ estimate, open, running }: { estimate: RunbookEstimate; open: number; running: boolean }) {
  const styles = useStyles();
  const lines = estimateLines(estimate, open, running);
  return (
    <View testID="run-estimate-text" accessible accessibilityLabel={[lines.main, lines.more].filter(Boolean).join(' · ')}>
      <Text testID="estimate-main" style={styles.estimatePieceText}>
        {lines.main}
      </Text>
      {lines.more ? (
        <Text testID="estimate-more" style={styles.estimateMore}>
          {lines.more}
        </Text>
      ) : null}
    </View>
  );
}

function InputsCard({
  inputs,
  unset = [],
  onChange,
  onClear,
  onClearAll,
}: {
  inputs: Readonly<Record<string, TypedInput>>;
  /** Inputs the runbook uses that have no value yet (Set Inputs). */
  unset?: readonly { name: string; masked: boolean }[];
  onChange(name: string, value: string, masked?: boolean): void;
  onClear(name: string): void;
  onClearAll(): void;
}) {
  const styles = useStyles();
  const [editing, setEditing] = useState<{ name: string; value: string } | undefined>();
  return (
    <View testID="inputs" style={styles.params}>
      <Text style={styles.paramsTitle}>{t.inputsTitle}</Text>
      {Object.entries(inputs).map(([name, input]) => (
        <View key={name} style={styles.param}>
          <View style={styles.inputRow}>
            <Text style={styles.paramName}>{`${name} = ${input.masked ? '••••••' : input.value}`}</Text>
            <View style={styles.actions}>
              <Pressable
                testID={`input-change-${name}`}
                accessibilityRole="button"
                onPress={() => setEditing({ name, value: input.masked ? '' : input.value })}
              >
                <Text style={styles.secondaryText}>{t.changeSecret}</Text>
              </Pressable>
              <Pressable testID={`input-clear-${name}`} accessibilityRole="button" onPress={() => onClear(name)}>
                <Text style={styles.secondaryText}>{t.clearInput}</Text>
              </Pressable>
            </View>
          </View>
          {editing?.name === name ? (
            <View style={styles.inputRow}>
              <TextInput
                testID={`input-value-${name}`}
                accessibilityLabel={name}
                style={[styles.paramInput, styles.grow]}
                value={editing.value}
                onChangeText={(value) => setEditing({ name, value })}
                secureTextEntry={input.masked}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <Pressable
                testID={`input-save-${name}`}
                accessibilityRole="button"
                onPress={() => {
                  onChange(name, editing.value);
                  setEditing(undefined);
                }}
                style={styles.button}
              >
                <Text style={styles.buttonText}>{t.save}</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ))}
      {unset.map(({ name, masked }) => (
        <View key={name} style={styles.param}>
          <View style={styles.inputRow}>
            <Text style={styles.paramName}>{`${name} = ${t.notSet}`}</Text>
            {editing?.name !== name ? (
              <Pressable testID={`input-set-${name}`} accessibilityRole="button" onPress={() => setEditing({ name, value: '' })}>
                <Text style={styles.secondaryText}>{t.setInput}</Text>
              </Pressable>
            ) : null}
          </View>
          {editing?.name === name ? (
            <View style={styles.inputRow}>
              <TextInput
                testID={`input-value-${name}`}
                accessibilityLabel={name}
                style={[styles.paramInput, styles.grow]}
                value={editing.value}
                onChangeText={(value) => setEditing({ name, value })}
                secureTextEntry={masked}
                autoCapitalize="none"
                autoCorrect={false}
                autoFocus
              />
              <Pressable
                testID={`input-save-${name}`}
                accessibilityRole="button"
                onPress={() => {
                  onChange(name, editing.value, masked);
                  setEditing(undefined);
                }}
                style={styles.button}
              >
                <Text style={styles.buttonText}>{t.save}</Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ))}
      <Pressable testID="inputs-clear-all" accessibilityRole="button" onPress={onClearAll}>
        <Text style={styles.secondaryText}>{t.clearInputs}</Text>
      </Pressable>
    </View>
  );
}

/** Ask for the secrets and inputs a cell needs: secrets are stored for every runbook, inputs kept while this one is open. */
function NeedsCard({
  runbookId,
  needs,
  onRun,
  onCancel,
}: {
  runbookId: string;
  needs: readonly NeededValue[];
  onRun(values: Record<string, string>): void;
  onCancel(): void;
}) {
  const styles = useStyles();
  const colors = usePalette();
  const [values, setValues] = useState<Record<string, string>>({});
  // The value last typed for each (not masked) input of this runbook: filled in, Run keeps it.
  const [last, setLast] = useState<Record<string, LastInput>>({});
  useEffect(() => {
    let live = true;
    void lastInputs(runbookId).then((l) => {
      if (!live) return;
      const shown = Object.fromEntries(needs.filter((n) => n.kind === 'input' && !n.masked && l[n.name]).map((n) => [n.name, l[n.name]!]));
      setLast(shown);
      setValues((v) => ({ ...Object.fromEntries(Object.entries(shown).map(([k, x]) => [k, x.value])), ...v }));
    });
    return () => {
      live = false;
    };
  }, [runbookId, needs]);
  const complete = needs.every((n) => (values[n.name] ?? '') !== '');
  return (
    <View testID="needs" style={styles.trust}>
      <Text style={styles.trustTitle}>{t.needsTitle}</Text>
      {needs.map((n, i) => (
        <View key={n.name} style={styles.param}>
          <Text style={styles.paramName}>{n.kind === 'secret' ? t.needSecret(n.name) : n.name}</Text>
          <TextInput
            testID={`need-${n.name}`}
            autoFocus={i === 0}
            accessibilityLabel={n.name}
            style={styles.paramInput}
            value={values[n.name] ?? ''}
            onChangeText={(v) => setValues((m) => ({ ...m, [n.name]: v }))}
            secureTextEntry={n.masked}
            placeholderTextColor={colors.placeholder}
            autoCapitalize="none"
            autoCorrect={false}
          />
          <Text testID={`need-${n.name}-hint`} style={styles.paramHint}>
            {n.kind === 'secret' ? t.needSecretHint : last[n.name] ? t.needLastUsed(ago(last[n.name]!.at)) : t.needInputHint}
          </Text>
        </View>
      ))}
      <View style={styles.actions}>
        <Pressable
          testID="needs-run"
          accessibilityRole="button"
          disabled={!complete}
          onPress={() => onRun(values)}
          style={[styles.button, !complete && styles.disabled]}
        >
          <Text style={styles.buttonText}>{t.needsRun}</Text>
        </Pressable>
        <Pressable testID="needs-cancel" accessibilityRole="button" onPress={onCancel} style={styles.secondary}>
          <Text style={styles.secondaryText}>{t.trustDecline}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** The runbook's `${param:NAME}` values: typed here, the default as placeholder, checked against a signed pattern. */
function ParamsCard({
  specs,
  values,
  onChange,
}: {
  specs: readonly ParamSpec[];
  values: Record<string, string>;
  onChange(name: string, value: string): void;
}) {
  const styles = useStyles();
  const colors = usePalette();
  return (
    <View testID="params" style={styles.params}>
      <Text style={styles.paramsTitle}>{t.paramsTitle}</Text>
      {specs.map((s) => {
        const value = values[s.name] ?? '';
        const bad = value === '' ? undefined : checkParam(s, value);
        return (
          <View key={s.name} style={styles.param}>
            <Text style={styles.paramName}>{s.name}</Text>
            <TextInput
              testID={`param-${s.name}`}
              accessibilityLabel={s.name}
              style={styles.paramInput}
              value={value}
              onChangeText={(v) => onChange(s.name, v)}
              placeholder={s.default}
              placeholderTextColor={colors.placeholder}
              autoCapitalize="none"
              autoCorrect={false}
            />
            {s.pattern !== undefined ? (
              <Text testID={`param-${s.name}-hint`} style={bad ? styles.warning : styles.paramHint}>
                {bad === 'newline' ? t.paramNewline(s.name) : t.paramPattern(s.pattern)}
              </Text>
            ) : bad === 'newline' ? (
              <Text style={styles.warning}>{t.paramNewline(s.name)}</Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

/**
 * A runbook just opened from a link: how far its text can be trusted, and what of the link was
 * not used (a host the app doesn't have, parameters the runbook doesn't take).
 */
/**
 * Show QR Code: a code another phone scans with Scan a code (or its camera, for the web app's
 * https links), optionally with the selected host and the parameter values typed here. A runbook
 * that came from an address (a team library copy, a url= link) is linked to there, pinned with its
 * sha256 (runbooks/address.ts): small for any size. Others travel in the code (rb=, without their
 * outputs), up to what a code holds. The card says which.
 */
function QrCard({
  runbook,
  host,
  params,
  onClose,
}: {
  runbook: Runbook;
  host: string | undefined;
  params: Readonly<Record<string, string>>;
  onClose(): void;
}) {
  const styles = useStyles();
  const { width } = useWindowDimensions();
  const [withValues, setWithValues] = useState(false);
  const library = useLibrary();
  // Where public links point may arrive after the card opened (/config.json).
  useRuntimeConfig();
  const address = runbookAddress(runbook, library);
  const linkable = address !== undefined && 'url' in address ? address : undefined;
  const [toAddress, setToAddress] = useState(true);
  const useAddress = linkable !== undefined && toAddress;
  // Made on each render of the card (it renders rarely): the public address and the library may
  // change while it is open.
  const values = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== ''));
  const matrix = qrMatrix(
    qrLink(runbook, useAddress ? linkable : undefined, {
      ...(withValues && host ? { host } : {}),
      params: withValues ? values : {},
    }),
  );
  return (
    <View testID="qr-card" style={styles.qrCard}>
      <Text style={styles.signedTitle}>{t.qrTitle}</Text>
      {linkable ? (
        <View style={styles.qrSwitch}>
          <Text style={[styles.signedBody, styles.qrSwitchText]}>{t.qrLinkMode}</Text>
          <Toggle testID="qr-link-mode" accessibilityLabel={t.qrLinkMode} value={toAddress} onValueChange={setToAddress} />
        </View>
      ) : null}
      <Text testID="qr-mode" style={styles.signedBody}>
        {useAddress ? t.qrModeLink(linkable.url) : t.qrModeText}
      </Text>
      {address !== undefined && 'problem' in address ? (
        <Text testID="qr-no-link" style={styles.signedBody}>
          {t.qrNoLink[address.problem]}
        </Text>
      ) : null}
      {matrix ? (
        <>
          <View style={styles.qrBox}>
            <QrView testID="qr-code" matrix={matrix} size={Math.min(width - 64, 320)} />
          </View>
          <Points items={useAddress ? t.qrHelpLinkPoints : t.qrHelpPoints} textStyle={styles.signedBody} />
          <View style={styles.qrSwitch}>
            <Text style={[styles.signedBody, styles.qrSwitchText]}>{t.qrWithHostParams}</Text>
            <Toggle testID="qr-with-values" accessibilityLabel={t.qrWithHostParams} value={withValues} onValueChange={setWithValues} />
          </View>
        </>
      ) : (
        <Text testID="qr-too-large" style={styles.warning}>
          {t.qrTooLarge}
        </Text>
      )}
      <Pressable testID="qr-close" accessibilityRole="button" onPress={onClose} style={styles.qrClose}>
        <Text style={styles.link}>{t.close}</Text>
      </Pressable>
    </View>
  );
}

const SEVERITIES = ['SEV1', 'SEV2', 'SEV3', 'SEV4'] as const;
const pad2 = (n: number): string => String(n).padStart(2, '0');

/** Start Incident: the incident's ID (a dated one to start from) and its severity. */
function StartIncidentCard({
  onStart,
  onCancel,
}: {
  onStart(id: string, severity: string | undefined, drill: boolean): void;
  onCancel(): void;
}) {
  const styles = useStyles();
  const colors = usePalette();
  const [id, setId] = useState(() => {
    const d = new Date();
    return `INC-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  });
  const [severity, setSeverity] = useState<string | undefined>();
  const [drill, setDrill] = useState(false);
  /** A drill: a DRILL- ID while the ID is still the one offered, and no severity. */
  const toggleDrill = (): void => {
    setDrill(!drill);
    setId((v) => (drill ? v.replace(/^DRILL-/, 'INC-') : v.replace(/^INC-/, 'DRILL-')));
    setSeverity(undefined);
  };
  return (
    <View testID="incident-card" style={styles.qrCard}>
      <Text style={styles.signedTitle}>{t.startIncidentTitle}</Text>
      <Points items={t.startIncidentPoints} textStyle={styles.signedBody} />
      <TextInput
        testID="incident-id"
        accessibilityLabel={t.incidentId}
        value={id}
        onChangeText={setId}
        autoCapitalize="characters"
        autoCorrect={false}
        style={[styles.paramInput, styles.cardInput]}
        placeholderTextColor={colors.placeholder}
      />
      <View style={styles.cardChips}>
        <Pressable
          testID="incident-drill"
          accessibilityRole="button"
          accessibilityState={{ selected: drill }}
          onPress={toggleDrill}
          style={[styles.chip, drill && styles.chipOn]}
        >
          <Text style={[styles.chipText, drill && styles.chipTextOn]}>{t.drillChip}</Text>
        </Pressable>
        {!drill &&
          SEVERITIES.map((s) => (
            <Pressable
              key={s}
              testID={`severity-${s}`}
              accessibilityRole="button"
              accessibilityState={{ selected: severity === s }}
              onPress={() => setSeverity(severity === s ? undefined : s)}
              style={[styles.chip, severity === s && styles.chipOn]}
            >
              <Text style={[styles.chipText, severity === s && styles.chipTextOn]}>{s}</Text>
            </Pressable>
          ))}
      </View>
      <View style={styles.cardButtons}>
        <Pressable testID="incident-cancel" accessibilityRole="button" onPress={onCancel} style={styles.qrClose}>
          <Text style={styles.link}>{t.cancel}</Text>
        </Pressable>
        <Pressable
          testID="incident-start"
          accessibilityRole="button"
          disabled={id.trim() === ''}
          onPress={() => onStart(id.trim(), severity, drill)}
          style={[styles.cardPrimary, id.trim() === '' && styles.disabled]}
        >
          <Text style={styles.cardPrimaryText}>{t.startIncidentGo}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Add Note: a note or a milestone (detected, mitigated, resolved) for the record. */
function NoteCard({ onAdd, onCancel }: { onAdd(milestone: Milestone | undefined, text: string): void; onCancel(): void }) {
  const styles = useStyles();
  const colors = usePalette();
  const [milestone, setMilestone] = useState<Milestone | undefined>();
  const [text, setText] = useState('');
  return (
    <View testID="note-card" style={styles.qrCard}>
      <Text style={styles.signedTitle}>{t.addNoteTitle}</Text>
      <View style={styles.cardChips}>
        {MILESTONES.map((m) => (
          <Pressable
            key={m}
            testID={`milestone-${m}`}
            accessibilityRole="button"
            accessibilityState={{ selected: milestone === m }}
            onPress={() => setMilestone(milestone === m ? undefined : m)}
            style={[styles.chip, milestone === m && styles.chipOn]}
          >
            <Text style={[styles.chipText, milestone === m && styles.chipTextOn]}>{t.milestone[m]}</Text>
          </Pressable>
        ))}
      </View>
      <TextInput
        testID="note-text"
        accessibilityLabel={t.addNoteTitle}
        value={text}
        onChangeText={setText}
        placeholder={t.notePlaceholder}
        placeholderTextColor={colors.placeholder}
        multiline
        style={[styles.paramInput, styles.cardInput, styles.noteInput]}
      />
      <View style={styles.cardButtons}>
        <Pressable testID="note-cancel" accessibilityRole="button" onPress={onCancel} style={styles.qrClose}>
          <Text style={styles.link}>{t.cancel}</Text>
        </Pressable>
        <Pressable
          testID="note-add"
          accessibilityRole="button"
          disabled={text.trim() === ''}
          onPress={() => onAdd(milestone, text.trim())}
          style={[styles.cardPrimary, text.trim() === '' && styles.disabled]}
        >
          <Text style={styles.cardPrimaryText}>{t.addNoteGo}</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Sign Run Record: what a signature says, and who signed so far, before this app's key signs. */
function RecordCard({ text, onSign, onCancel }: { text: string; onSign(): void; onCancel(): void }) {
  const styles = useStyles();
  const status = recordStatus(text);
  const cosign = status?.unchanged === true;
  return (
    <View testID="record-card" style={styles.qrCard}>
      <Text style={styles.signedTitle}>{cosign ? t.cosignRecordTitle : t.signRecordTitle}</Text>
      <Text testID="record-status" style={styles.signedBody}>
        {!status
          ? t.recordUnsigned
          : cosign
            ? t.recordCosign(recordSigners(status.block).join(', '))
            : t.recordChanged(recordSigners(status.block).join(', '))}
      </Text>
      <View style={styles.cardButtons}>
        <Pressable testID="record-cancel" accessibilityRole="button" onPress={onCancel} style={styles.qrClose}>
          <Text style={styles.link}>{t.cancel}</Text>
        </Pressable>
        <Pressable testID="record-sign" accessibilityRole="button" onPress={onSign} style={styles.cardPrimary}>
          <Text style={styles.cardPrimaryText}>{cosign ? t.cosignGo : t.signGo}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function LinkNotes({ context }: { context: LinkContext }) {
  const styles = useStyles();
  const colors = usePalette();
  const ok = context.trust !== 'unverified';
  return (
    <View testID="link-notes" style={[styles.linkNotes, { borderLeftColor: ok ? colors.ok : colors.warning }]}>
      <Text testID={`link-trust-${context.trust}`} style={styles.signedBody}>
        {context.trust === 'signed' ? t.linkOpenedSigned : context.trust === 'pinned' ? t.linkOpenedPinned : t.linkOpenedUnverified}
      </Text>
      {context.missingHost ? (
        <Text testID="link-missing-host" style={styles.signedBody}>
          {t.linkMissingHost(context.missingHost)}
        </Text>
      ) : null}
      {context.ignoredParams.length > 0 ? (
        <Text testID="link-ignored-params" style={styles.signedBody}>
          {t.linkIgnoredParams(context.ignoredParams)}
        </Text>
      ) : null}
      {context.refusedParams ? (
        <Text testID="link-refused-params" style={styles.warning}>
          {t.linkRefusedParams(context.refusedParams)}
        </Text>
      ) : null}
      {context.freshCopy ? (
        <Text testID="link-fresh-copy" style={styles.signedBody}>
          {t.linkFreshCopy}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * A signed runbook: who signed which version, and the blocks changed since (a gate refuses those)
 * or never signed (PowerShell, cmd). A library copy says what the team runbooks list says, checked
 * the same way (useLibraryCopyState): who verified, the whole runbook or which steps (coverage()),
 * under which name and version. Another runbook says so too when keys added by you check it.
 */
function SignedBanner({
  status,
  verified,
  outside,
  library,
  own,
  refused,
}: {
  status: SignedStatus;
  verified: { host: string; principal: string } | undefined;
  /** Runnable blocks the signature doesn't cover (unsignedRunnable). */
  outside: number;
  library: ReturnType<typeof useLibraryCopyState>;
  /** Not a library copy: the state against the keys added by you (useOwnKeysState). */
  own: SignatureState | undefined;
  /** Why this library copy doesn't run (copyRefusal). */
  refused: string | undefined;
}) {
  const styles = useStyles();
  const m = status.manifest;
  const facts = library ? factsLabel(library.facts, library.state) : undefined;
  // What the signature covers, as the library's states and run reports count it.
  const covers = coverage(status);
  const checked = library?.state ?? (own && own.kind !== 'unknown' ? own : undefined);
  return (
    <View testID="signed-banner" style={styles.signed}>
      <Text style={styles.signedTitle}>{t.signedTitle(m.name, m.version)}</Text>
      {verified ? (
        <Text testID="signed-verified" style={styles.signedBody}>
          {t.signedVerified(verified.host, verified.principal)}
        </Text>
      ) : null}
      {library ? (
        <>
          <Text testID="signed-library-state" style={library.state.kind === 'verified' ? styles.signedBody : styles.warning}>
            {sigLabel(library.state)}
          </Text>
          {facts && (library.facts?.otherName || library.facts?.olderThan !== undefined || library.facts?.expired) ? (
            <Text testID="signed-library-facts" style={styles.warning}>
              {facts}
            </Text>
          ) : null}
          {refused ? (
            <Text testID="signed-library-refused" style={styles.warning}>
              {t.copyNotRunnable(refused)}
            </Text>
          ) : null}
        </>
      ) : checked ? (
        <Text testID="signed-own-state" style={checked.kind === 'verified' ? styles.signedBody : styles.warning}>
          {sigLabel(checked)}
        </Text>
      ) : verified ? null : (
        <Text testID="signed-claim" style={styles.signedBody}>
          {t.signedClaim(signerNames(status.block).map(shownName))}
        </Text>
      )}
      {checked?.kind === 'verified' ? (
        <Text testID="signed-coverage" style={styles.signedBody}>
          {checked.coverage === 'whole' ? t.sigCoversWhole : t.sigCoversSteps}
        </Text>
      ) : null}
      <Text style={styles.signedBody}>{m.expires ? t.signedUntil(m.expires) + ' ' + t.signedBody : t.signedBody}</Text>
      {covers === 'changed' ? (
        <Text testID="signed-text-changed" style={styles.warning}>
          {t.signedTextChanged}
        </Text>
      ) : null}
      {outside > 0 ? (
        <Text testID="signed-outside" style={styles.warning}>
          {t.signedOutside(outside)}
        </Text>
      ) : null}
      {status.changed.length > 0 ? (
        <Text testID="signed-changed" style={styles.warning}>
          {t.signedChanged(status.changed.length)}
        </Text>
      ) : null}
      {status.missing.length > 0 ? (
        <Text testID="signed-missing" style={styles.warning}>
          {t.signedMissing(status.missing, status.manifest.cells.length)}
        </Text>
      ) : null}
      {status.moved.length > 0 ? (
        <Text testID="signed-moved" style={styles.warning}>
          {t.signedMoved(status.moved.length)}
        </Text>
      ) : null}
    </View>
  );
}

function HostPicker({ hosts, selected, onSelect }: { hosts: readonly Host[]; selected: Host | undefined; onSelect(id: string): void }) {
  const styles = useStyles();
  if (hosts.length === 0) {
    return (
      <Link href={{ pathname: '/hosts', params: {} }} asChild>
        <Pressable testID="add-host-link" accessibilityRole="link" style={styles.picker}>
          <Text style={styles.link}>{t.addHostToRun}</Text>
        </Pressable>
      </Link>
    );
  }
  return (
    <View style={styles.picker}>
      <Text style={styles.pickerLabel}>{t.runOn}</Text>
      {hosts.map((h) => {
        const on = h.id === selected?.id;
        return (
          <Pressable
            key={h.id}
            testID={`host-chip-${h.id}`}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            aria-selected={on}
            onPress={() => onSelect(h.id)}
            style={[styles.chip, on && styles.chipOn]}
          >
            <Text style={[styles.chipText, on && styles.chipTextOn]}>{h.name}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function TrustCard({ host, trust, onAccept, onDecline }: { host: Host; trust: Trust; onAccept(): void; onDecline(): void }) {
  const styles = useStyles();
  return (
    <View testID="trust-host" style={styles.trust}>
      <Text style={styles.trustTitle}>{trust.changed ? t.trustChangedTitle(host.name) : t.trustTitle(host.name)}</Text>
      <Text style={styles.trustBody}>{trust.changed ? t.trustChangedBody : t.trustBody}</Text>
      <Text testID="trust-fingerprint" style={styles.fingerprint} selectable>
        {trust.fingerprint}
      </Text>
      <View style={styles.actions}>
        <Pressable testID="trust-accept" accessibilityRole="button" onPress={onAccept} style={styles.button}>
          <Text style={styles.buttonText}>{t.trustAccept}</Text>
        </Pressable>
        <Pressable testID="trust-decline" accessibilityRole="button" onPress={onDecline} style={styles.secondary}>
          <Text style={styles.secondaryText}>{t.trustDecline}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const useStyles = themedStyles((c) => ({
  screen: { flex: 1, backgroundColor: c.background },
  content: { padding: 12, paddingBottom: 48 },
  text: { color: c.text },
  picker: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, paddingVertical: 8 },
  pickerLabel: { fontSize: 13, color: c.muted },
  chip: { paddingVertical: 5, paddingHorizontal: 12, borderRadius: 14, borderWidth: 1, borderColor: c.border },
  chipOn: { backgroundColor: c.accent, borderColor: c.accent },
  chipText: { fontSize: 14, color: c.text },
  chipTextOn: { color: c.onAccent },
  link: { fontSize: 15, color: c.link },
  warning: { fontSize: 13, color: c.error, marginVertical: 6 },
  noticeOk: { fontSize: 13, color: c.ok, marginVertical: 6 },
  setupNote: { fontSize: 13, color: c.muted, marginVertical: 6 },
  inlineLink: { color: c.link },
  disabled: { opacity: 0.5 },
  runBar: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  runPrimary: {
    paddingVertical: 12,
    paddingHorizontal: 22,
    borderRadius: 24,
    backgroundColor: c.accent,
    minWidth: 130,
    alignItems: 'center',
  },
  runStop: { backgroundColor: c.error },
  more: { paddingVertical: 8, paddingHorizontal: 6 },
  runPrimaryText: { fontSize: 17, fontWeight: '600', color: c.onAccent },
  runProgress: { fontSize: 14, color: c.text },
  inputRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 4 },
  grow: { flex: 1 },
  estimateRow: { gap: 4, marginTop: 4 },
  estimatePieceText: { fontSize: 14, color: c.muted },
  estimateMore: { fontSize: 12, color: c.muted },
  pinned: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: c.background,
    borderBottomWidth: 1,
    borderBottomColor: c.border,
  },
  pinnedText: { fontSize: 14, color: c.text },
  runAnswer: { backgroundColor: c.warning },
  runWaiting: { color: c.warningText, fontWeight: '600' },
  withRail: { flex: 1, flexDirection: 'row' },
  // Over the runbook's column, which stays laid out under it.
  stepsTab: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 10,
    backgroundColor: c.background,
    zIndex: 3,
  },
  // Beside the rail's column (its 44 px touch strip): no padding of the list's own on the left.
  contentRail: { paddingLeft: 0 },
  panel: {
    width: PANEL_WIDTH,
    borderRightWidth: 1,
    borderRightColor: c.border,
    paddingHorizontal: 10,
    paddingTop: 12,
    backgroundColor: c.background,
  },
  panelTitle: { fontSize: 13, fontWeight: '600', color: c.muted, textTransform: 'uppercase', marginLeft: 2 },
  headline: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', maxWidth: '100%' },
  shrink: { flexShrink: 1 },
  pressedText: { opacity: 0.6 },
  pinnedWaiting: { color: c.warningText, fontWeight: '600' },
  pinnedStop: { paddingVertical: 6, paddingHorizontal: 12, borderRadius: 16, backgroundColor: c.error },
  pinnedStopText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  params: { marginVertical: 6 },
  paramsTitle: { fontSize: 13, color: c.muted, marginBottom: 4 },
  param: { marginBottom: 8 },
  paramName: { fontFamily: mono, fontSize: 13, color: c.text, marginBottom: 2 },
  paramInput: {
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: 6,
    paddingVertical: 6,
    paddingHorizontal: 8,
    fontSize: 15,
    color: c.text,
  },
  paramHint: { fontSize: 12, color: c.muted, marginTop: 2 },
  signed: { borderLeftWidth: 3, borderLeftColor: c.accent, paddingLeft: 10, paddingVertical: 4, marginVertical: 6 },
  linkNotes: { borderLeftWidth: 3, paddingLeft: 10, paddingVertical: 4, marginVertical: 6 },
  problemsHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 32 },
  problemsList: { gap: 8, paddingTop: 4, paddingBottom: 4 },
  proseNotesHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 28, alignSelf: 'flex-start' },
  proseNotesText: { fontSize: 12, color: c.muted },
  qrCard: { borderWidth: 1, borderColor: c.border, borderRadius: 12, padding: 14, marginVertical: 8, backgroundColor: c.surface },
  qrBox: { alignItems: 'center', marginVertical: 10 },
  qrSwitch: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 8 },
  qrSwitchText: { flex: 1 },
  qrClose: { alignSelf: 'flex-end', paddingVertical: 6, paddingHorizontal: 4, marginTop: 4 },
  cardInput: { marginTop: 10 },
  noteInput: { minHeight: 72, textAlignVertical: 'top' },
  cardChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  cardButtons: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: 12, marginTop: 10 },
  cardPrimary: { minHeight: 40, justifyContent: 'center', paddingHorizontal: 16, borderRadius: 10, backgroundColor: c.accent },
  cardPrimaryText: { fontSize: 15, fontWeight: '600', color: c.onAccent },
  signedTitle: { fontSize: 14, color: c.text },
  signedBody: { fontSize: 12, color: c.muted, lineHeight: 17, marginTop: 2 },
  trust: { borderWidth: 1, borderColor: c.border, borderRadius: 8, padding: 12, marginVertical: 8 },
  trustTitle: { fontSize: 16, color: c.text, marginBottom: 6 },
  trustBody: { fontSize: 13, color: c.muted, lineHeight: 18 },
  fingerprint: { fontFamily: mono, fontSize: 13, color: c.text, marginVertical: 10 },
  actions: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  button: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 6, backgroundColor: c.accent },
  buttonText: { fontSize: 15, color: c.onAccent },
  secondary: { paddingVertical: 8, paddingHorizontal: 6 },
  secondaryText: { fontSize: 15, color: c.link },
  // Markdown cells line up with the code of code cells (past the run gutter).
  markup: { marginVertical: 6, paddingLeft: 34 + 8 },
  joinAbove: { marginTop: 0 },
  joinBelow: { marginBottom: 0 },
}));
