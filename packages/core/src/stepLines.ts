/**
 * The step lines a runbook's blocks need, as prose findings (rule `prose-step`): a reader sees what
 * a block does, and which block a text is about, without reading twice.
 *
 * - Right above each block, a paragraph of its own: `↓ **List the cluster's namespaces.**`. It
 *   starts with a verb and has at most 20 words; a block that changes something doesn't start with
 *   a reading verb (Show, Check, …). Adjacent `os=` blocks are one step: one line above the first.
 * - Right after a block, plain text starts with `↑ **You see:**`. A heading, a manual step, a box,
 *   another block, a block's shown output or the next ↓ line may follow a block too.
 *
 * A runbook is checked once it has a ↓ line (it writes its steps so), or always with `always`
 * (.md-runbook-prose.json "steps": {"files": [...]}, for a new runbook that has none yet). It can't
 * tell whether the sentence is true: a person reads that.
 */

import { parseCellOptions } from './cellOptions';
import { LEAD_MARK, SEE_MARK, lastParagraph, leadText, stepLeads } from './lead';
import { LINE_RE } from './lines';
import { isCodeMeta } from './model';
import { osGroups } from './os';
import { parse } from './parser';
import type { ProseFinding } from './prose';
import { atxHeading, withoutFrontMatter } from './title';

/** How a repository checks its step lines (.md-runbook-prose.json "steps"). */
export interface StepOptions {
  /** Check the runbook even when it has no ↓ line yet. */
  always?: boolean;
  /** Words a ↓ line has at most (a code span or a link counts as one). Default 20. */
  words?: number;
  /** The verbs a ↓ line may start with, besides the reading ones. Default: STEP_VERBS. */
  verbs?: readonly string[];
  /** The verbs of a block that only reads. Default: STEP_READING. */
  reading?: readonly string[];
}

export const STEP_WORDS = 20;

/** A block that only reads starts with one of these; so does no block that changes something. */
export const STEP_READING: readonly string[] = 'ask check compare count find list look print query read search show'.split(' ');

/** The other verbs a ↓ line may start with. */
export const STEP_VERBS: readonly string[] = (
  'add allow answer apply approve authorise authorize back block break bring build call change clean clone close collect commit ' +
  'connect continue copy create cut delete deploy download draw empty end fetch fill generate get give go ' +
  'import install join keep let load log make mark measure merge migrate move name open play post prepare ' +
  'promote propose publish pull push put record refresh register release remove rename renew repair replace ' +
  'reset restart restore revert roll rotate run save scale see seal seed send set sign simulate start stop ' +
  'store switch take tell test trust try turn undo uninstall unlock unseal update upgrade upload use ' +
  'verify wait watch write'
).split(' ');

/** A command that changes something (outside a line that only pretends to: STEP_HARMLESS). */
const CHANGES =
  /\bkubectl\b[^|;&\n]*\s(?:delete|apply|create|patch|annotate|label|scale|replace)\s|\brollout restart\b|\bhelm\b[^|;&\n]*\s(?:install|upgrade|uninstall)\s|\bgit\b[^|;&\n]*\spush\b|\bterraform\b[^|;&\n]*\s(?:apply|destroy)\b|--purge\b|\s-X\s*(?:DELETE|POST|PUT|PATCH)\b/;
const HARMLESS = /--dry-run|\bauth can-i\b|annotate applications? .*refresh=/;

/** What may follow a block instead of a ↑ line: a box, a time line, a comment, a manual step, a fence. */
const MAY_FOLLOW = /^(?:>|\*⏱|<!--|(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s|`{3,}|~{3,})/;

const WORD_RE = /[\p{L}\p{N}\p{M}_][\p{L}\p{N}\p{M}_'’-]*/gu;

/** A ↓ line's words: a code span or a link counts as one. */
export function stepWords(lead: string): string[] {
  const text = lead
    .slice(LEAD_MARK.length)
    .replace(/(`+)[^`]+?\1(?!`)/g, ' CODE ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, ' LINK ');
  return text.match(WORD_RE) ?? [];
}

const countLines = (s: string): number => s.match(/\r\n|\n|\r/g)?.length ?? 0;

/** Maybe a ↓ line: a line starts with `↓ **` (in an example too: stepLeads tells). */
const mayHaveLead = (text: string): boolean => new RegExp(`(?:^|\\n)${LEAD_MARK} \\*\\*`).test(text);

/** Whether a runbook writes its steps with ↓ lines: one of its blocks has one (not only an example). */
export function hasStepLines(text: string): boolean {
  if (!mayHaveLead(text)) return false;
  const cells = parse(text).cells.map((c) => ({ kind: c.kind, text: c.value, os: isCodeMeta(c.meta) ? parseCellOptions(c.meta.info).os : undefined }));
  return stepLeads(cells).some((l) => l !== undefined);
}

/** The step-line findings of a runbook, in file order (0-based lines). */
export function checkStepLines(text: string, options: StepOptions = {}): ProseFinding[] {
  if (!options.always && !hasStepLines(text)) return [];
  const limit = options.words ?? STEP_WORDS;
  const reading = new Set((options.reading ?? STEP_READING).map((v) => v.toLowerCase()));
  const verbs = new Set([...reading, ...(options.verbs ?? STEP_VERBS).map((v) => v.toLowerCase())]);
  const doc = parse(text);
  // Each cell's text and its first line in the file.
  const cells: { kind: 'markup' | 'code'; text: string; line: number; info: string }[] = [];
  let line = 0;
  for (const c of doc.cells) {
    const m = c.meta;
    if (isCodeMeta(m)) {
      cells.push({ kind: 'code', text: m.body, line: line + countLines(m.lead), info: m.info });
      line += countLines(m.lead + m.open + m.body + m.close + (m.output?.raw ?? '') + (m.history?.raw ?? '') + m.trail);
    } else {
      cells.push({ kind: 'markup', text: m.content, line: line + countLines(m.lead), info: '' });
      line += countLines(m.lead + m.content + m.trail);
    }
  }
  const slots = osGroups(cells.map((c) => ({ kind: c.kind, text: c.text, os: c.kind === 'code' ? parseCellOptions(c.info).os : undefined })));
  const found: ProseFinding[] = [];
  const add = (at: number, message: string, sentence?: string): void => void found.push({ rule: 'prose-step', line: at, message, ...(sentence ? { sentence } : {}) });
  for (let i = 0; i < cells.length; i++) {
    if (cells[i]!.kind !== 'code') continue;
    // The alternatives of one step: i..end, one ↓ line above the first.
    let end = i;
    while (slots[i] && slots[end + 1]?.group === slots[i]!.group) end++;
    const fence = cells[i]!.line;
    const prev = cells[i - 1];
    const markdown = prev?.kind === 'markup' ? (i === 1 ? withoutFrontMatter(prev.text) : prev.text) : '';
    const p = markdown === '' ? undefined : lastParagraph(markdown);
    if (p === undefined || !p.text.startsWith(`${LEAD_MARK} `)) add(fence, `No ↓ line above this block: say what it does (${LEAD_MARK} **List the pods.**)`);
    else {
      const at = prev!.line + countLines(prev!.text) - countLines(markdown) + p.line;
      if (p.comment || leadText(p.text) === undefined) add(at, `The ↓ line is one bold text: ${LEAD_MARK} **List the pods.**`, p.text);
      else {
        const words = stepWords(p.text);
        const verb = words[0]?.toLowerCase() ?? '';
        if (!verbs.has(verb)) add(at, `Start the ↓ line with a verb ("${words[0] ?? ''}" is not in the list)`, p.text);
        if (words.length > limit) add(at, `${words.length} words in the ↓ line, at most ${limit}`, p.text);
        const code = cells
          .slice(i, end + 1)
          .flatMap((c) => c.text.split(LINE_RE))
          .filter((l) => !HARMLESS.test(l))
          .join('\n');
        if (reading.has(verb) && CHANGES.test(code)) add(at, `The ↓ line says "${words[0]}", but the block changes something`, p.text);
      }
    }
    const next = cells[end + 1];
    if (next?.kind === 'markup') {
      const lines = next.text.split(LINE_RE);
      const k = lines.findIndex((l) => l.trim() !== '' && !l.startsWith('<!--'));
      const first = k < 0 ? '' : lines[k]!.trim();
      const ok = first === '' || first.startsWith(`${LEAD_MARK} **`) || first.startsWith(SEE_MARK) || MAY_FOLLOW.test(first) || atxHeading(lines[k]!) !== undefined;
      if (!ok) add(next.line + k, `Text after a block: start it with ${SEE_MARK}`, first);
    }
    i = end;
  }
  return found;
}
