/**
 * `estimate=`: how long a block takes, as measured on a real run (`estimate=2m30s`). It never
 * changes how a block runs; it tells the reader how long a block, a section and the runbook take,
 * and drives the progress bars of a running block and of the runbook.
 */

import { MAX_CALL_DEPTH, isCallLanguage, isDynamicSrc, parseCall } from './call';
import { stepLeads } from './lead';
import { locateCodeCells } from './locate';
import { inSections, sectionHeadings } from './sections';
import { parseCellOptions } from './cellOptions';
import { isCodeMeta } from './model';
import { OsName, osGroups } from './os';
import { parse } from './parser';
import { stepState } from './progress';
import { headingsOf, withoutFrontMatter } from './title';
import { LINE_RE } from './lines';

/** `2m30s`, `45s`, `1h5m`, `0.5s`: the shortest form parseInterval reads back. */
export function formatEstimate(seconds: number): string {
  const s = Math.max(0, seconds);
  if (s < 1) return `${Math.round(s * 1000) / 1000}s`;
  const whole = Math.round(s);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const sec = whole % 60;
  return [h ? `${h}h` : '', m ? `${m}m` : '', sec || (!h && !m) ? `${sec}s` : ''].join('');
}

/** "about 6 min", "about 1 h 10 min", "under a minute": a rough time left. */
export function formatLeft(seconds: number): string {
  const min = Math.round(Math.max(0, seconds) / 60);
  if (min < 1) return 'under a minute';
  if (min < 60) return `about ${min} min`;
  const h = Math.floor(min / 60);
  return `about ${h} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

/**
 * Time left for a status line: `45s`, `1m 40s` under two minutes (it moves while you watch), then
 * `4 min`, `1 h 10 min`.
 */
export function formatTimeLeft(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 120) return s === 60 ? '1m' : `1m ${s - 60}s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return `${h} h${min % 60 ? ` ${min % 60} min` : ''}`;
}

/**
 * The share done by the estimates, and what is left, for a runbook with `open` steps still to do
 * (pending, by any measure: a step done by hand or one without an estimate has no time). Never
 * "100%" or "nothing left" while a step is open: `99%` and `1 step left` instead.
 */
export function remaining(e: { fraction?: number; leftSeconds: number; unestimatedLeft?: number }, open: number): { percent?: number; left: string } {
  const pct = e.fraction === undefined ? undefined : Math.floor(e.fraction * 100);
  const percent = pct === undefined ? undefined : open > 0 ? Math.min(99, pct) : pct;
  // Steps without any estimate still to do take time nobody knows: the time left is a floor.
  const floor = (e.unestimatedLeft ?? 0) > 0 ? 'at least ' : '';
  const left = e.leftSeconds > 0 ? `${floor}${formatTimeLeft(e.leftSeconds)} left` : open > 0 ? `${open} step${open === 1 ? '' : 's'} left` : 'nothing left';
  return { ...(percent !== undefined ? { percent } : {}), left };
}

/**
 * When the run ends at the estimates' pace (`14:32`), only while it runs and every step still to
 * do has an estimate: before a run nobody has started the clock, after a failure it has stopped,
 * and an unestimated step makes any end time a guess.
 */
export function finishTime(e: { leftSeconds: number; unestimatedLeft?: number }, running: boolean, now: number = Date.now()): string | undefined {
  return running && e.leftSeconds > 0 && !((e.unestimatedLeft ?? 0) > 0) ? formatFinish(e.leftSeconds, now) : undefined;
}

const cut = (s: string): string => (s.length > 40 ? `${s.slice(0, 39)}…` : s);

/**
 * What to call a step: its `name=`, the ↓ line right above it, a call's first section or src=,
 * else the heading it sits under when it's the only block there, else the block's first line
 * (both cut at 40 characters). `title` comes from stepTitles.
 */
export function stepLabel(info: string, source: string, language: string, title?: StepTitle): string {
  const name = parseCellOptions(info).name;
  if (name) return name;
  if (title?.lead) return title.lead;
  if (isCallLanguage(language)) {
    const call = parseCall(info, source);
    const what = call.sections[0] ?? call.src;
    if (what) return what;
  }
  if (title?.heading) return cut(title.heading);
  return cut(source.split(LINE_RE).find((l) => l.trim() !== '')?.trim() ?? '');
}

/** What the text around a block calls it, for a block without `name=`. */
export interface StepTitle {
  /** Its ↓ line (lead.ts). */
  lead?: string;
  /** The heading it alone sits under (stepHeadings). */
  heading?: string;
}

/** A step's label for a line with little room (the status bar): cut at 40 characters when a ↓ line gave it. */
export function shortLabel(label: string, title?: StepTitle): string {
  return label === title?.lead ? cut(label) : label;
}

/** For each cell, what the text around it calls it: its ↓ line and its heading. */
export function stepTitles(cells: readonly { kind: 'markup' | 'code'; text: string; info?: string }[]): StepTitle[] {
  const headings = stepHeadings(cells);
  const leads = stepLeads(cells.map((c) => ({ kind: c.kind, text: c.text, os: c.info ? parseCellOptions(c.info).os : undefined })));
  return cells.map((_c, i) => ({
    ...(leads[i] !== undefined ? { lead: leads[i] } : {}),
    ...(headings[i] !== undefined ? { heading: headings[i] } : {}),
  }));
}

/**
 * For each cell, the heading that can name it as a step: the nearest `##` (or deeper) heading
 * above a code cell when that cell is the only code cell under it (`## Restart the API` over one
 * block). Several blocks under one heading get none (their first lines tell them apart), nor do
 * markup cells, blocks above every heading, and blocks right under a `#` heading (the runbook's
 * title: naming a step after it says nothing new). Inline code ticks and emphasis are dropped.
 */
export function stepHeadings(cells: readonly { kind: 'markup' | 'code'; text: string }[]): (string | undefined)[] {
  const out: (string | undefined)[] = cells.map(() => undefined);
  let heading: string | undefined;
  let under: number[] = [];
  const close = (): void => {
    if (heading !== undefined && under.length === 1) out[under[0]!] = heading;
  };
  cells.forEach((c, i) => {
    if (c.kind === 'markup') {
      const hs = headingsOf(i === 0 ? withoutFrontMatter(c.text) : c.text);
      const last = hs[hs.length - 1];
      if (!last) return;
      close();
      heading = last.level === 1 ? undefined : last.text.replace(/`|\*\*|__/g, '').trim() || undefined;
      under = [];
    } else if (heading !== undefined) under.push(i);
  });
  close();
  return out;
}

/** When a run ends if the estimates hold: `14:32` (local time, 24 h). */
export function formatFinish(leftSeconds: number, now: number = Date.now()): string {
  const d = new Date(now + Math.max(0, leftSeconds) * 1000);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Seconds a finished run took over its estimate, worth showing next to it: more than a quarter
 * over and at least 10 s (a 5 s block taking 7 s is noise). Undefined otherwise.
 */
export function overEstimate(actualSeconds: number, estimateSeconds: number): number | undefined {
  const over = actualSeconds - estimateSeconds;
  return over >= 10 && actualSeconds > estimateSeconds * 1.25 ? over : undefined;
}

/**
 * The estimate a run suggests: what it took, rounded up to a round figure (`5.1s` → `6s`,
 * `47s` → `50s`, `3m10s` → `3m15s`), as `estimate=` would be written. Whole seconds under 10 s:
 * 5 s steps there would nearly double a short block (5.1 s → 10 s).
 */
export function suggestedEstimate(actualSeconds: number): number {
  const s = Math.max(1, actualSeconds);
  const step = s < 10 ? 1 : s < 60 ? 5 : s < 600 ? 15 : s < 3600 ? 60 : 300;
  return Math.ceil(s / step) * step;
}

/** How many past runs of a step its learned estimate reads. */
export const HISTORY_RUNS = 5;

/**
 * A step's learned estimate, for a block without estimate=: the median of its last runs that
 * passed (`durations`, oldest first, in seconds), rounded up as suggestedEstimate rounds.
 * Undefined before its first run.
 */
export function learnedEstimate(durations: readonly number[]): number | undefined {
  const last = durations.slice(-HISTORY_RUNS).filter((d) => Number.isFinite(d) && d >= 0);
  if (last.length === 0) return undefined;
  const sorted = [...last].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return suggestedEstimate(median);
}

/** `durations` with a run that took `seconds` added, the last HISTORY_RUNS kept. */
export function withDuration(durations: readonly number[] | undefined, seconds: number): number[] {
  return [...(durations ?? []), Math.round(seconds * 10) / 10].slice(-HISTORY_RUNS);
}

/**
 * What a step's history is kept under, in its runbook: `name:Push image` for a named block, else
 * its text (whitespace at line ends and blank lines ignored) as a short hash: editing a command
 * starts its history again, as its time may change with it.
 */
export function stepHistoryKey(info: string, source: string): string {
  const name = parseCellOptions(info).name;
  if (name) return `name:${name}`;
  const text = source
    .split(LINE_RE)
    .map((l) => l.trimEnd())
    .filter((l) => l !== '')
    .join('\n');
  // FNV-1a, 32 bits: short, stable across platforms, no crypto needed (not a secret, not a check).
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `text:${h.toString(16).padStart(8, '0')}`;
}

/** A learned estimate as shown: `~1m15s` (the `~` tells it from an estimate= in the file). */
export function formatLearned(seconds: number): string {
  return `~${formatEstimate(seconds)}`;
}

/**
 * The run took much longer than its estimate: more than twice it and more than a minute over
 * (a 5 s block taking 12 s is no news; a 2 min block taking 6 is).
 */
export function isOverEstimate(actualSeconds: number, estimateSeconds: number): boolean {
  return actualSeconds > 2 * estimateSeconds && actualSeconds - estimateSeconds > 60;
}

export interface BlockProgress {
  /** Elapsed over the estimate, 0 to 1 (full at the estimate and after it). */
  fraction: number;
  /** Seconds past the estimate, 0 while within it. */
  overSeconds: number;
}

/** A running block against its estimate: the bar is full at the estimate and stays full after it. */
export function blockProgress(elapsedSeconds: number, estimateSeconds: number): BlockProgress {
  const elapsed = Math.max(0, elapsedSeconds);
  if (estimateSeconds <= 0) return { fraction: 1, overSeconds: elapsed };
  return { fraction: Math.min(1, elapsed / estimateSeconds), overSeconds: Math.max(0, elapsed - estimateSeconds) };
}

/** `[####......]` for 0.4 (width 10); clamped to 0..1. Plain ASCII: any terminal shows it. */
export function progressBar(fraction: number, width = 10): string {
  const f = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0));
  const full = Math.round(f * width);
  return `[${'#'.repeat(full)}${'.'.repeat(width - full)}]`;
}

/**
 * `█████░░░░░` for 0.5 (width 10): a thick bar for UI text (a VS Code status line), not terminals.
 * Whole blocks only: the partial ones (▌) render unevenly in UI fonts, and box-drawing lines
 * (━ ─) looked alike filled and empty.
 */
export function blockBar(fraction: number, width = 20): string {
  const f = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0));
  const full = Math.round(f * width);
  return '█'.repeat(full) + '░'.repeat(width - full);
}

/** The bar's width for a terminal `columns` wide with `text` beside it: 10 to 30 (20 without a terminal). */
export function terminalBarWidth(columns: number | undefined, text: number): number {
  if (!columns) return 20;
  return Math.max(10, Math.min(30, columns - text - 4));
}

/**
 * A running block's state in one line: `[####......] 1m10s of 2m30s`, or past its estimate
 * `[##########] +1m20s over 2m30s`. `bar` draws the bar (progressBar, or blockBar for UI text).
 */
export function formatBlockProgress(elapsedSeconds: number, estimateSeconds: number, width = 10, bar: (fraction: number, width: number) => string = progressBar): string {
  const p = blockProgress(elapsedSeconds, estimateSeconds);
  const drawn = bar(p.fraction, width);
  return p.overSeconds > 0
    ? `${drawn} +${formatEstimate(p.overSeconds)} over ${formatEstimate(estimateSeconds)}`
    : `${drawn} ${formatEstimate(elapsedSeconds)} of ${formatEstimate(estimateSeconds)}`;
}

export type EstimateState = 'done' | 'running' | 'pending';

export interface EstimateStep {
  /** undefined: the block has no estimate. */
  estimateSeconds?: number;
  /** done: finished (passed or skipped); pending: still to run (a failed block runs again). */
  state: EstimateState;
  /** For the running block: how long it has run. */
  elapsedSeconds?: number;
  /** The block's cell index, where known (textEstimateSteps). */
  cell?: number;
  /** setup or teardown (parts.ts); undefined: the runbook's own steps. */
  part?: 'setup' | 'teardown';
}

/** Totals of one part of a runbook (setup, its own steps, teardown). */
export interface PartEstimate {
  totalSeconds: number;
  doneSeconds: number;
  leftSeconds: number;
  blocks: number;
  unestimated: number;
}

/**
 * How the setup and teardown count: the setup `unchecked` (the ready check hasn't run: it may be
 * skipped), `up` (skipped: it counts 0) or `run` (the default); the teardown `offered` (the
 * default: not chosen yet, so it never counts in the time left) or `chosen`.
 */
export interface PartStates {
  setup?: 'unchecked' | 'up' | 'run';
  teardown?: 'offered' | 'chosen';
}

export interface RunbookEstimate {
  /** Sum of all estimates. */
  totalSeconds: number;
  /** Sum of the estimates of the finished blocks. */
  doneSeconds: number;
  /** Sum of the estimates still to run; the running block counts what is left of its own (never below 0). */
  leftSeconds: number;
  /** The share of the total no longer left (the running block's time so far counts), 0 to 1; undefined when no block has an estimate. */
  fraction?: number;
  blocks: number;
  /** Blocks without an estimate (not guessed). */
  unestimated: number;
  /** Of those, the ones not finished yet. */
  unestimatedLeft: number;
  /**
   * Each part on its own, when the runbook has setup or teardown steps. The totals above count
   * the setup unless it is unchecked or up, and the teardown only once chosen.
   */
  parts?: { setup: PartEstimate; body: PartEstimate; teardown: PartEstimate; states: Required<PartStates> };
}

function addStep(r: { totalSeconds: number; doneSeconds: number; leftSeconds: number; unestimated: number }, s: EstimateStep): boolean {
  if (s.estimateSeconds === undefined) {
    r.unestimated++;
    return s.state !== 'done';
  }
  r.totalSeconds += s.estimateSeconds;
  if (s.state === 'done') r.doneSeconds += s.estimateSeconds;
  else if (s.state === 'running') r.leftSeconds += Math.max(0, s.estimateSeconds - (s.elapsedSeconds ?? 0));
  else r.leftSeconds += s.estimateSeconds;
  return false;
}

/**
 * Done so far over the total, by estimates, and the time left. A runbook without setup or
 * teardown steps counts every step; one with them counts as `states` says (PartStates).
 */
export function runbookEstimate(steps: readonly EstimateStep[], states: PartStates = {}): RunbookEstimate {
  const st: Required<PartStates> = { setup: states.setup ?? 'run', teardown: states.teardown ?? 'offered' };
  const hasParts = steps.some((s) => s.part !== undefined);
  const counts = (s: EstimateStep): boolean =>
    s.part === undefined || (s.part === 'setup' ? st.setup === 'run' : st.teardown === 'chosen');
  const r: RunbookEstimate = { totalSeconds: 0, doneSeconds: 0, leftSeconds: 0, blocks: 0, unestimated: 0, unestimatedLeft: 0 };
  const part = (): PartEstimate => ({ totalSeconds: 0, doneSeconds: 0, leftSeconds: 0, blocks: 0, unestimated: 0 });
  const parts = { setup: part(), body: part(), teardown: part() };
  for (const s of steps) {
    const p = parts[s.part ?? 'body'];
    p.blocks++;
    addStep(p, s);
    if (hasParts && !counts(s)) continue;
    r.blocks++;
    if (addStep(r, s)) r.unestimatedLeft++;
  }
  // What is no longer left: the running block's time so far counts (up to its estimate), so the
  // share moves during a long block instead of only when one ends.
  if (r.totalSeconds > 0) r.fraction = (r.totalSeconds - r.leftSeconds) / r.totalSeconds;
  if (hasParts) r.parts = { ...parts, states: st };
  return r;
}

/**
 * The setup and teardown in a few words, after the runbook's progress: `setup ✓ already up`,
 * `+19m if the setup runs`, `setup up to 19m`, `teardown 2m, offered`. Undefined without parts.
 */
export function formatParts(e: RunbookEstimate): string | undefined {
  const p = e.parts;
  if (!p) return undefined;
  const out: string[] = [];
  const t = (x: PartEstimate): string => (x.unestimated === x.blocks ? '' : ` ${formatEstimate(x.totalSeconds)}`);
  if (p.setup.blocks > 0) {
    if (p.states.setup === 'up') out.push('setup ✓ already up');
    else if (p.states.setup === 'unchecked') out.push(p.setup.unestimated === p.setup.blocks ? 'setup unless already up' : `+${formatEstimate(p.setup.totalSeconds)} if the setup runs`);
    else if (p.setup.leftSeconds === 0 && p.setup.doneSeconds > 0) out.push('setup ✓');
  }
  if (p.teardown.blocks > 0) out.push(p.states.teardown === 'chosen' ? `teardown${t(p.teardown)}` : `teardown${t(p.teardown)}, offered`);
  return out.length ? out.join(' · ') : undefined;
}

/**
 * The runbook's progress in one line: `[####......] 40% · about 6 min left · 2 blocks without an
 * estimate`; undefined when no block has an estimate.
 */
export function formatRunbookEstimate(e: RunbookEstimate, width = 10): string | undefined {
  if (e.fraction === undefined) return undefined;
  const parts = [`${progressBar(e.fraction, width)} ${Math.floor(e.fraction * 100)}%`, e.leftSeconds > 0 ? `${formatTimeLeft(e.leftSeconds)} left` : 'nothing left'];
  if (e.unestimatedLeft > 0) parts.push(withoutEstimate(e.unestimatedLeft));
  const more = formatParts(e);
  if (more) parts.push(more);
  return parts.join(' · ');
}

/** "1 block without an estimate", "3 blocks without an estimate". */
export function withoutEstimate(n: number): string {
  return `${n} block${n === 1 ? '' : 's'} without an estimate`;
}

export interface SectionEstimate {
  /** The `#` or `##` heading; undefined for the blocks before the first heading. */
  heading?: string;
  /** 1 or 2; 0 before the first heading. */
  level: number;
  /** Index of the Markdown cell holding the heading (-1 before the first heading). */
  cell: number;
  /** Sum of the estimates of the blocks up to the next `#`/`##` heading (`###` and below stay in it). */
  seconds: number;
  blocks: number;
  unestimated: number;
}

export interface EstimateSummary {
  sections: SectionEstimate[];
  totalSeconds: number;
  blocks: number;
  unestimated: number;
  /** Per cell: the block's estimate in seconds (undefined: none, or not a block that counts). */
  perCell: (number | undefined)[];
  /** Per cell: the block counts (a code cell, not `skip`, not the ready check, one per `os=` group). */
  counts: boolean[];
  /** The setup and teardown steps' sums (parts.ts), included in the sections and the total. */
  parts: { setup: SectionSums; teardown: SectionSums };
  /** The setup may be skipped: the runbook has a ready check, or a setup step is a call (the runbook called may have one). */
  guarded: boolean;
}

export interface SectionSums {
  seconds: number;
  blocks: number;
  unestimated: number;
}

/**
 * The estimates of a runbook, per `#`/`##` section and in all. A block is a code cell; `skip`
 * blocks don't count, and `os=` alternatives count once (the one for `here`, else the longest).
 * An invalid `estimate=` counts as none (lint reports it).
 */
export function estimateRunbook(text: string, here?: OsName, callEstimate?: (info: string, source: string) => number | undefined): EstimateSummary {
  const cells = parse(text).cells;
  const opts = cells.map((c) => (c.kind === 'code' && isCodeMeta(c.meta) ? parseCellOptions(c.meta.info) : undefined));
  // A runbook call without estimate= takes as long as what it runs (when that can be read).
  cells.forEach((c, i) => {
    const o = opts[i];
    if (!callEstimate || !o || o.estimateSeconds !== undefined || !isCodeMeta(c.meta) || !isCallLanguage(c.languageId)) return;
    const e = callEstimate(c.meta.info, c.value);
    if (e !== undefined) opts[i] = { ...o, estimateSeconds: e };
  });
  const slots = osGroups(
    cells.map((c, i) => ({ kind: c.kind, ...(opts[i]?.os ? { os: opts[i]!.os } : {}) })),
    here,
  );
  // An os= group is one step: the alternative for this system when one is, else the longest.
  const groupEstimate = new Map<number, number | undefined>();
  const groups = new Map<number, { active: boolean; e?: number }[]>();
  slots.forEach((slot, i) => {
    if (slot) groups.set(slot.group, [...(groups.get(slot.group) ?? []), { active: slot.active, e: opts[i]?.estimateSeconds }]);
  });
  for (const [group, alts] of groups) {
    const active = here !== undefined ? alts.find((a) => a.active) : undefined;
    const known = alts.flatMap((a) => (a.e === undefined ? [] : [a.e]));
    groupEstimate.set(group, active ? active.e : known.length ? Math.max(...known) : undefined);
  }
  const counted = new Set<number>();
  const perCell: (number | undefined)[] = [];
  const counts: boolean[] = [];
  const sections: SectionEstimate[] = [];
  const parts = { setup: { seconds: 0, blocks: 0, unestimated: 0 }, teardown: { seconds: 0, blocks: 0, unestimated: 0 } };
  let current: SectionEstimate | undefined;
  cells.forEach((c, i) => {
    if (c.kind !== 'code') {
      perCell.push(undefined);
      counts.push(false);
      for (const h of headingsOf(i === 0 ? withoutFrontMatter(c.value) : c.value)) {
        if (h.level > 2) continue;
        current = { heading: h.text, level: h.level, cell: i, seconds: 0, blocks: 0, unestimated: 0 };
        sections.push(current);
      }
      return;
    }
    const o = opts[i];
    const slot = slots[i];
    // The ready check is a quick look, not a step that takes time.
    let countsHere = o !== undefined && !o.skip && o.part !== 'ready';
    let e = o?.estimateSeconds;
    if (countsHere && slot) {
      if (counted.has(slot.group)) countsHere = false;
      else {
        counted.add(slot.group);
        e = groupEstimate.get(slot.group);
      }
    }
    perCell.push(o?.estimateSeconds);
    counts.push(countsHere);
    if (!countsHere) return;
    if (!current) {
      current = { level: 0, cell: -1, seconds: 0, blocks: 0, unestimated: 0 };
      sections.unshift(current);
    }
    current.blocks++;
    if (e === undefined) current.unestimated++;
    else current.seconds += e;
    if (o?.part === 'setup' || o?.part === 'teardown') {
      const p = parts[o.part];
      p.blocks++;
      if (e === undefined) p.unestimated++;
      else p.seconds += e;
    }
  });
  return {
    sections,
    totalSeconds: sections.reduce((t, s) => t + s.seconds, 0),
    blocks: sections.reduce((t, s) => t + s.blocks, 0),
    unestimated: sections.reduce((t, s) => t + s.unestimated, 0),
    perCell,
    counts,
    parts,
    guarded: opts.some((o, i) => o?.part === 'ready' || (o?.part === 'setup' && isCallLanguage(cells[i]!.languageId))),
  };
}

/**
 * A runbook's blocks as estimate steps from its text, for the app (cells run over SSH): every
 * code cell but `skip` blocks and the `os=` alternatives for another system (`here`, the
 * remote's), each done by its output's exit (stepState); `running` is the cell running now.
 * `host=` blocks count: they run there.
 */
export function textEstimateSteps(
  text: string,
  running?: { cellIndex: number; elapsedSeconds: number },
  here: OsName = 'linux',
  callEstimateOf?: (info: string, source: string) => number | undefined,
  /** A block without estimate=: its learned estimate (learnedEstimate of its past runs), if any. */
  learnedOf?: (info: string, source: string) => number | undefined,
): EstimateStep[] {
  const cells = parse(text).cells;
  const opts = cells.map((c) => (c.kind === 'code' && isCodeMeta(c.meta) ? parseCellOptions(c.meta.info) : undefined));
  cells.forEach((c, i) => {
    const o = opts[i];
    if (!learnedOf || !o || o.estimateSeconds !== undefined || !isCodeMeta(c.meta) || isCallLanguage(c.languageId)) return;
    const e = learnedOf(c.meta.info, c.value);
    if (e !== undefined) opts[i] = { ...o, estimateSeconds: e };
  });
  // A runbook call without estimate= takes as long as what it runs (when that can be read).
  cells.forEach((c, i) => {
    const o = opts[i];
    if (!callEstimateOf || !o || o.estimateSeconds !== undefined || !isCodeMeta(c.meta) || !isCallLanguage(c.languageId)) return;
    const e = callEstimateOf(c.meta.info, c.value);
    if (e !== undefined) opts[i] = { ...o, estimateSeconds: e };
  });
  const slots = osGroups(
    cells.map((c, i) => ({ kind: c.kind, ...(opts[i]?.os ? { os: opts[i]!.os } : {}) })),
    here,
  );
  const steps: EstimateStep[] = [];
  cells.forEach((c, i) => {
    const o = opts[i];
    if (c.kind !== 'code' || o?.skip || o?.part === 'ready' || (slots[i] && !slots[i]!.active)) return;
    const e = {
      ...(o?.estimateSeconds !== undefined ? { estimateSeconds: o.estimateSeconds } : {}),
      ...(o?.part === 'setup' || o?.part === 'teardown' ? { part: o.part } : {}),
    };
    if (running?.cellIndex === i) return void steps.push({ ...e, cell: i, state: 'running', elapsedSeconds: running.elapsedSeconds });
    const a = c.output?.attrs;
    const state = stepState(a?.exit, a?.lines !== undefined, a?.check);
    steps.push({ ...e, cell: i, state: state === 'done' || state === 'skipped' ? 'done' : 'pending' });
  });
  return steps;
}

/**
 * How the setup and teardown stand, from the outputs in the text: the setup `up` when the ready
 * check or a setup step says so (`ready=up`), `run` once a setup step ran or the check said
 * down, `unchecked` while a check may still skip it (the runbook's own, or a setup call's);
 * the teardown `chosen` once a teardown step ran.
 */
export function textPartStates(text: string): Required<PartStates> {
  let readyAttr: string | undefined;
  let guarded = false;
  let setupUp = false;
  let setupRan = false;
  let teardownRan = false;
  for (const c of parse(text).cells) {
    if (c.kind !== 'code' || !isCodeMeta(c.meta)) continue;
    const o = parseCellOptions(c.meta.info);
    const a = c.output?.attrs;
    if (o.part === 'ready') {
      guarded = true;
      readyAttr ??= a?.ready;
    } else if (o.part === 'setup') {
      if (isCallLanguage(c.languageId)) guarded = true;
      if (a?.ready === 'up') setupUp = true;
      else if (a?.exit !== undefined && a.exit !== 'skipped') setupRan = true;
    } else if (o.part === 'teardown' && a?.exit !== undefined && a.exit !== 'skipped') teardownRan = true;
  }
  const setup = setupUp || (!setupRan && readyAttr === 'up') ? 'up' : setupRan || readyAttr === 'down' || !guarded ? 'run' : 'unchecked';
  return { setup, teardown: teardownRan ? 'chosen' : 'offered' };
}

/** Reads a runbook a call names: src= as written, from the file the call is in (undefined: the first). */
export type CallReader = (src: string, from: string | undefined) => { text: string; at?: string } | undefined;

/**
 * How long a runbook call takes: its estimate=, else the estimates of what it runs (its selected
 * sections; calls in it too), read with `read`. Undefined when that can't be known before the run
 * (src= has placeholders, the file can't be read) or nothing in it has an estimate.
 */
export function callEstimate(info: string, source: string, read: CallReader, here?: OsName, depth = 0, from?: string): number | undefined {
  const own = parseCellOptions(info).estimateSeconds;
  if (own !== undefined) return own;
  const call = parseCall(info, source);
  if (call.src === undefined || isDynamicSrc(call.src) || depth >= MAX_CALL_DEPTH) return undefined;
  const got = read(call.src, from);
  if (!got) return undefined;
  const e = estimateRunbook(got.text, here, (i, s) => (got.at === undefined ? undefined : callEstimate(i, s, read, here, depth + 1, got.at)));
  if (call.sections.length === 0) return e.blocks > e.unestimated ? e.totalSeconds : undefined;
  const inPart = inSections(sectionHeadings(got.text), call.sections);
  let sum: number | undefined;
  for (const loc of locateCodeCells(parse(got.text))) {
    const seconds = e.perCell[loc.cellIndex];
    if (e.counts[loc.cellIndex] && seconds !== undefined && inPart(loc.line)) sum = (sum ?? 0) + seconds;
  }
  return sum;
}
