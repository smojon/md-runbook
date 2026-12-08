/**
 * A runbook derived from another (its base): a full copy the project adapts, which keeps the link.
 *
 * - The front matter's `base:` names the base, relative to the file.
 * - A comment at the end (`<!-- md-runbook:base-parts … -->`) records a short hash of each part of
 *   the base as it was when the file was derived or last updated.
 *
 * With the recorded hashes, the file itself and the base as it is now, each part is one of: the
 * same, changed here, changed in the base, or changed in both (a conflict). So the comparison and
 * the update need neither git history nor a copy of the old base (a CI checkout has no history).
 *
 * A part is a front matter line, a paragraph of text, or a code block. Outputs, the signature
 * block and task-list ticks are no part of the comparison. Platform-neutral.
 */

import { signedAs, uncheckTaskBoxes } from './callCopy';
import { isCallLanguage } from './call';
import { parseCellOptions, rewriteInfoTokens } from './cellOptions';
import { locateCodeCells } from './locate';
import { isFenceClose, matchFenceOpen } from './fence';
import { withFrontMatterValues } from './incident';
import { BLANK_RE, frontMatterCloseLine, splitLines, toLf } from './lines';
import { isCodeMeta } from './model';
import { parse } from './parser';
import { frontMatterLines } from './secrets';
import { sha256Hex } from './sha256';
import { withoutSignature } from './signing';

/** The front matter key that names the base. */
export const BASE_KEY = 'base';

/** The front matter key that records the base's signed name and version (`ops/upgrade version 3`), as its file gave them. */
export const BASE_VERSION_KEY = 'base-version';

const BASE_KEY_RE = /^base[ \t]*:/i;
const BASE_VERSION_RE = /^base-version[ \t]*:/i;
/** The lines md-runbook writes: no part of the comparison. */
const OWN_KEYS_RE = /^base(?:-version)?[ \t]*:/i;
const PARTS_COMMENT_RE = /^[ \t]*<!--[ \t]*md-runbook:base-parts\b([0-9a-f\s]*)-->[ \t]*(?:\r?\n)?/gm;
/** Hashes per line of the comment. */
const PARTS_PER_LINE = 12;
const HASH_LENGTH = 8;

export type BasePartKind = 'front' | 'text' | 'step';

export interface BasePart {
  kind: BasePartKind;
  /** Short hash of what the part says (outputs, ticks and trailing spaces set aside). */
  hash: string;
  /** What to call it: a step's name= (else its first line), a paragraph's first line, a front matter line. */
  label: string;
  /** A step's name=. */
  name?: string;
  /** Its bytes in the file. A step from the base comes without its output. */
  raw: string;
}

export type BaseChangeKind = 'changed' | 'added' | 'removed';

export interface BaseChange {
  kind: BasePartKind;
  what: BaseChangeKind;
  label: string;
}

export interface BaseConflict {
  /** The parts here, and the base's now: both changed since the file was derived or last updated. */
  mine: string[];
  base: string[];
}

export interface BaseStatus {
  /** What this file changed (the project's adaptations). */
  mine: BaseChange[];
  /** What the base changed since: an update pulls these. */
  base: BaseChange[];
  conflicts: BaseConflict[];
  /** The file has no record of the base's parts yet: every difference counts as changed here. */
  unrecorded: boolean;
  /**
   * A signed base's name and version (`ops/upgrade version 3`), as the files give them (only a
   * verification proves who signed): `recorded` when this file was derived or last updated,
   * `now` in the base today.
   */
  version?: { recorded?: string; now?: string };
}

export interface BaseUpdate {
  status: BaseStatus;
  /**
   * The file after the update: the base's changes pulled, this file's kept, the record renewed.
   * Undefined when there are conflicts and `conflicts` doesn't say which side wins.
   */
  text?: string;
  /** The update changed the file's parts, so its signature block was removed. */
  signatureRemoved: boolean;
}

/** The base a runbook names in its front matter (`base: ../standards/upgrade.runbook.md`), as written. */
export function baseOf(text: string): string | undefined {
  return frontMatterValue(text, BASE_KEY_RE);
}

/** The base's signed name and version when this file was derived or last updated (`ops/upgrade version 3`). */
export function recordedBaseVersion(text: string): string | undefined {
  return frontMatterValue(text, BASE_VERSION_RE);
}

function frontMatterValue(text: string, key: RegExp): string | undefined {
  for (const line of frontMatterLines(text) ?? []) {
    if (!key.test(line)) continue;
    let v = line.slice(line.indexOf(':') + 1).trim();
    const quoted = /^(["'])(.*)\1\s*(?:#.*)?$/.exec(v);
    if (quoted) v = quoted[2]!;
    else v = v.replace(/\s+#.*$/, '').trim();
    return v === '' ? undefined : v;
  }
  return undefined;
}

/** The 0-based line of the front matter's `base:`, for a lint problem. */
export function baseLine(text: string): number {
  const at = (frontMatterLines(text) ?? []).findIndex((l) => BASE_KEY_RE.test(l));
  return at < 0 ? 0 : at + 1;
}

/** The recorded hashes of the base's parts, or undefined when the file has no record. */
export function recordedParts(text: string): string[] | undefined {
  let last: string | undefined;
  for (const m of text.matchAll(PARTS_COMMENT_RE)) last = m[1]!;
  return last === undefined ? undefined : last.split(/\s+/).filter((h) => h !== '');
}

function withoutRecord(text: string): string {
  return text.replace(PARTS_COMMENT_RE, '');
}

function recordComment(hashes: readonly string[], eol: string): string {
  const rows: string[] = [];
  for (let i = 0; i < hashes.length; i += PARTS_PER_LINE) rows.push(hashes.slice(i, i + PARTS_PER_LINE).join(' '));
  return ['<!-- md-runbook:base-parts', ...rows, '-->'].join(eol) + eol;
}

const hashOf = (kind: BasePartKind, said: string): string => sha256Hex(`${kind}\n${said}`).slice(0, HASH_LENGTH);

const short = (s: string): string => (s.length > 70 ? s.slice(0, 69) + '…' : s);

/** What a text says: lines without trailing spaces, no blank lines around, ticks removed. */
function said(raw: string): string {
  const lines = toLf(raw).split('\n').map((l) => l.trimEnd());
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return uncheckTaskBoxes(lines.join('\n'));
}

/** A markup cell's bytes as paragraphs: each with the blank lines after it (the first with those before it). */
function paragraphs(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let filled = false;
  let fence: ReturnType<typeof matchFenceOpen> = null;
  let blankAfter = false;
  for (const line of splitLines(raw)) {
    const blank = fence === null && BLANK_RE.test(line.text);
    if (!blank && blankAfter && filled) {
      out.push(cur);
      cur = '';
      filled = false;
    }
    cur += line.text + line.eol;
    if (blank) {
      blankAfter = filled;
      continue;
    }
    blankAfter = false;
    filled = true;
    if (fence) {
      if (isFenceClose(line.text, fence)) fence = null;
    } else fence = matchFenceOpen(line.text);
  }
  if (cur !== '') out.push(cur);
  return out;
}

/**
 * The parts of a runbook, in order: its front matter lines (without `base:`), then its paragraphs
 * and code blocks. Its signature block and its record of the base are no parts.
 * `keepOutputs`: a step's raw bytes keep its output block.
 */
export function baseParts(text: string, keepOutputs = true): BasePart[] {
  const body = withoutRecord(withoutSignature(text.replace(/^﻿/, '')));
  const parts: BasePart[] = [];
  const lines = splitLines(body);
  const close = frontMatterCloseLine(lines.map((l) => l.text));
  for (let i = 1; i < close; i++) {
    const t = lines[i]!.text;
    if (BLANK_RE.test(t) || OWN_KEYS_RE.test(t)) continue;
    parts.push({ kind: 'front', hash: hashOf('front', t.trimEnd()), label: short(t.trim()), raw: t });
  }
  const rest = lines.slice(close + 1).map((l) => l.text + l.eol).join('');
  for (const cell of parse(rest).cells) {
    const m = cell.meta;
    if (isCodeMeta(m)) {
      const name = parseCellOptions(m.info).name;
      const first = cell.value.split('\n').find((l) => l.trim() !== '')?.trim() ?? m.lang;
      parts.push({
        kind: 'step',
        hash: hashOf('step', `${m.info.trim()}\n${said(cell.value)}`),
        label: short(name ?? first),
        ...(name !== undefined ? { name } : {}),
        raw: m.lead + m.open + m.body + m.close + (keepOutputs ? (m.output?.raw ?? '') + (m.history?.raw ?? '') : '') + m.trail,
      });
      continue;
    }
    for (const raw of paragraphs(m.lead + m.content + m.trail)) {
      const s = said(raw);
      if (s === '') continue;
      parts.push({ kind: 'text', hash: hashOf('text', s), label: short(s.split('\n')[0]!.trim()), raw });
    }
  }
  return parts;
}

/** The folder part of a `base:` path (`../standards/upgrade.md` → `../standards`); '' for a bare file name. */
function folderOf(basePath: string | undefined): string {
  if (basePath === undefined || isBaseAddress(basePath)) return '';
  const parts = basePath.split(/[\\/]+/);
  parts.pop();
  return parts.join('/');
}

/** `rel` (relative to `dir`) as a path relative to where `dir` is relative to; `.` and `..` resolved. */
function joinPath(dir: string, rel: string): string {
  const out: string[] = [];
  for (const seg of [...dir.split('/'), ...rel.split(/[\\/]+/)]) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..' && out.length > 0 && out[out.length - 1] !== '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

/**
 * The base's text as it reads from the derived runbook's folder: the `src=` of its runbook calls,
 * relative to the base, made relative to the derived file (`dir`: the base's folder from there).
 * So a derived runbook in another folder still calls the standard's own runbooks. Nothing else is
 * moved: `cwd` stays as written, and blocks run in the derived runbook's folder.
 */
export function rebaseCalls(baseText: string, dir: string): string {
  if (dir === '' || dir === '.') return baseText;
  const lines = splitLines(baseText);
  let changed = false;
  for (const loc of locateCodeCells(parse(baseText.replace(/^﻿/, '')))) {
    if (!isCallLanguage(loc.language)) continue;
    const info = rewriteInfoTokens(loc.info, (t) => {
      if (t.key.toLowerCase() !== 'src' || t.value === undefined || /^(?:[\\/~]|[A-Za-z]:)/.test(t.value)) return undefined;
      return `src="${joinPath(dir, t.value)}"`;
    });
    const line = lines[loc.line];
    if (info === loc.info || !line || !line.text.includes(loc.info)) continue;
    line.text = line.text.replace(loc.info, () => info);
    changed = true;
  }
  return changed ? lines.map((l) => l.text + l.eol).join('') : baseText;
}

/** Index pairs of a longest common subsequence of `a` and `b`. */
function lcs(a: readonly string[], b: readonly string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  const w = m + 1;
  const t = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    }
  }
  const out: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) out.push([i++, j++]);
    else if (t[(i + 1) * w + j]! >= t[i * w + j + 1]!) i++;
    else j++;
  }
  return out;
}

const sameHashes = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((h, i) => h === b[i]);
const startsWith = (a: readonly string[], b: readonly string[]): boolean => a.length > b.length && sameHashes(a.slice(0, b.length), b);
const endsWith = (a: readonly string[], b: readonly string[]): boolean => a.length > b.length && sameHashes(a.slice(a.length - b.length), b);

/** What turned `before` into `after`: steps paired by name= then in order, the other parts in order. */
function changes(before: readonly BasePart[], after: readonly BasePart[]): BaseChange[] {
  const out: BaseChange[] = [];
  for (const kind of ['front', 'text', 'step'] as const) {
    const a = before.filter((p) => p.kind === kind);
    const b = after.filter((p) => p.kind === kind);
    // The same on both sides: no change.
    for (let i = a.length - 1; i >= 0; i--) {
      const j = b.findIndex((p) => p.hash === a[i]!.hash);
      if (j >= 0) {
        a.splice(i, 1);
        b.splice(j, 1);
      }
    }
    for (let i = a.length - 1; i >= 0; i--) {
      const j = a[i]!.name === undefined ? -1 : b.findIndex((p) => p.name === a[i]!.name);
      if (j >= 0) {
        out.push({ kind, what: 'changed', label: b[j]!.label });
        a.splice(i, 1);
        b.splice(j, 1);
      }
    }
    const pairs = Math.min(a.length, b.length);
    for (let i = 0; i < pairs; i++) out.push({ kind, what: 'changed', label: b[i]!.label });
    for (const p of b.slice(pairs)) out.push({ kind, what: 'added', label: p.label });
    for (const p of a.slice(pairs)) out.push({ kind, what: 'removed', label: p.label });
  }
  return out;
}

/**
 * Compare a derived runbook with its base as it is now, and build the updated file.
 * `conflicts`: which side a part changed on both sides takes (`mine`: this file's, `base`: the
 * base's); without it, conflicts leave `text` undefined.
 */
export function updateFromBase(derivedText: string, baseText: string, conflicts?: 'mine' | 'base'): BaseUpdate {
  const eol = /\r\n/.test(derivedText) ? '\r\n' : '\n';
  const mine = baseParts(derivedText);
  const theirs = baseParts(toLf(rebaseCalls(baseText, folderOf(baseOf(derivedText)))).replace(/\n/g, eol), false);
  const theirHashes = theirs.map((p) => p.hash);
  const recorded = recordedParts(derivedText);
  const old = recorded ?? theirHashes;
  const myHashes = mine.map((p) => p.hash);

  const was = recordedBaseVersion(derivedText);
  const now = signedAs(baseText);
  const version = was !== undefined || now !== undefined ? { version: { ...(was !== undefined ? { recorded: was } : {}), ...(now !== undefined ? { now } : {}) } } : {};
  const status: BaseStatus = { mine: [], base: [], conflicts: [], unrecorded: recorded === undefined, ...version };
  const merged: BasePart[] = [];
  const inMine = new Map(lcs(old, myHashes));
  const inBase = new Map(lcs(old, theirHashes));

  const settle = (o: readonly string[], l: readonly BasePart[], n: readonly BasePart[]): void => {
    if (o.length === 0 && l.length === 0 && n.length === 0) return;
    const lh = l.map((p) => p.hash);
    const nh = n.map((p) => p.hash);
    if (sameHashes(nh, o)) {
      status.mine.push(...changes(n, l));
      merged.push(...l);
    } else if (sameHashes(lh, o)) {
      status.base.push(...changes(l, n));
      merged.push(...n);
    } else if (sameHashes(lh, nh)) {
      merged.push(...l);
    } else if (startsWith(nh, o) || endsWith(nh, o)) {
      // The base only added parts next to what this file changed: both are kept.
      const first = startsWith(nh, o);
      const added = first ? n.slice(o.length) : n.slice(0, n.length - o.length);
      const kept = first ? n.slice(0, o.length) : n.slice(n.length - o.length);
      status.mine.push(...changes(kept, l));
      status.base.push(...changes([], added));
      merged.push(...(first ? [...l, ...added] : [...added, ...l]));
    } else if (startsWith(lh, o) || endsWith(lh, o)) {
      const first = startsWith(lh, o);
      const added = first ? l.slice(o.length) : l.slice(0, l.length - o.length);
      const kept = first ? l.slice(0, o.length) : l.slice(l.length - o.length);
      status.base.push(...changes(kept, n));
      status.mine.push(...changes([], added));
      merged.push(...(first ? [...n, ...added] : [...added, ...n]));
    } else if (o.length > 1 && l.length === o.length && n.length === o.length) {
      // As many parts on each side as before: neither added nor removed one, so they pair up
      // in order. Two steps in a row, one changed here and one in the base, are no conflict.
      for (let i = 0; i < o.length; i++) settle([o[i]!], [l[i]!], [n[i]!]);
    } else {
      status.conflicts.push({ mine: l.map((p) => p.label), base: n.map((p) => p.label) });
      merged.push(...(conflicts === 'base' ? n : l));
    }
  };

  let o0 = 0;
  let l0 = 0;
  let n0 = 0;
  for (let o = 0; o < old.length; o++) {
    const l = inMine.get(o);
    const n = inBase.get(o);
    if (l === undefined || n === undefined) continue;
    settle(old.slice(o0, o), mine.slice(l0, l), theirs.slice(n0, n));
    merged.push(mine[l]!);
    o0 = o + 1;
    l0 = l + 1;
    n0 = n + 1;
  }
  settle(old.slice(o0), mine.slice(l0), theirs.slice(n0));

  if (status.conflicts.length > 0 && conflicts === undefined) return { status, signatureRemoved: false };

  const upToDate = status.base.length === 0 && status.conflicts.length === 0 && recorded !== undefined && sameHashes(recorded, theirHashes) && was === now;
  if (upToDate) return { status, text: derivedText, signatureRemoved: false };

  const unsigned = withoutSignature(derivedText);
  const text = render(merged, baseOf(derivedText), now, theirHashes, eol, derivedText.startsWith('﻿'));
  return { status, text, signatureRemoved: unsigned !== derivedText };
}

/** What `updateFromBase` reports, without building the file. */
export function baseStatus(derivedText: string, baseText: string): BaseStatus {
  return updateFromBase(derivedText, baseText).status;
}

/** Whether the base has changes this file has not pulled (or conflicts to settle). */
export function isBehindBase(s: BaseStatus): boolean {
  return s.base.length > 0 || s.conflicts.length > 0;
}

function endsWithBlankLine(s: string): boolean {
  return /(?:\r\n|\n|\r)[ \t]*(?:\r\n|\n|\r)$/.test(s);
}

function render(parts: readonly BasePart[], base: string | undefined, version: string | undefined, record: readonly string[], eol: string, bom: boolean): string {
  const front = parts.filter((p) => p.kind === 'front').map((p) => p.raw);
  let body = '';
  for (const p of parts) {
    if (p.kind === 'front') continue;
    if (body !== '') {
      if (!/(?:\r\n|\n|\r)$/.test(body)) body += eol;
      // Parts from two files meet here: keep them apart, as every paragraph and block is.
      if (!endsWithBlankLine(body) && !/^[ \t]*(?:\r\n|\n|\r)/.test(p.raw)) body += eol;
    }
    body += p.raw;
  }
  if (body !== '' && !/(?:\r\n|\n|\r)$/.test(body)) body += eol;
  let text = (front.length > 0 ? ['---', ...front, '---'].join(eol) + eol : '') + body;
  if (base !== undefined) text = withFrontMatterValues(text, { [BASE_KEY]: base, ...(version !== undefined ? { [BASE_VERSION_KEY]: version } : {}) });
  if (!endsWithBlankLine(text) && text !== '') text += eol;
  return (bom ? '﻿' : '') + text + recordComment(record, eol);
}

/**
 * A new runbook derived from `baseText`: the base without its outputs and signature, with
 * `base: basePath` in its front matter and the record of the base's parts at its end.
 * `basePath` is relative to the new file, with `/`.
 */
export function deriveFrom(baseText: string, basePath: string): string {
  const eol = /\r\n/.test(baseText) ? '\r\n' : '\n';
  const parts = baseParts(rebaseCalls(baseText, folderOf(basePath)), false);
  return render(parts, basePath, signedAs(baseText), parts.map((p) => p.hash), eol, baseText.startsWith('﻿'));
}

/** `2 steps changed, 1 added, 3 text changes`: the changes of one side, counted. Empty: `nothing`. */
export function formatBaseChanges(list: readonly BaseChange[]): string {
  const count = (kind: BasePartKind, what: BaseChangeKind): number => list.filter((c) => c.kind === kind && c.what === what).length;
  const out: string[] = [];
  const steps: string[] = [];
  for (const what of ['changed', 'added', 'removed'] as const) {
    const n = count('step', what);
    if (n > 0) steps.push(steps.length === 0 ? `${n} step${n === 1 ? '' : 's'} ${what}` : `${n} ${what}`);
  }
  out.push(...steps);
  const text = list.filter((c) => c.kind === 'text').length;
  if (text > 0) out.push(`${text} text change${text === 1 ? '' : 's'}`);
  const front = list.filter((c) => c.kind === 'front').length;
  if (front > 0) out.push(`${front} front matter change${front === 1 ? '' : 's'}`);
  return out.length === 0 ? 'nothing' : out.join(', ');
}

/** Whether `base:` is a web address (not read from a file next to the runbook). */
export function isBaseAddress(base: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(base);
}
