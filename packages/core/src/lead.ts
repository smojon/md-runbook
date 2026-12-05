/**
 * The ↓ line: a paragraph of its own right above a block that says what the block does
 * (`↓ **List the cluster's namespaces.**`). It is the step's display name, never its identity:
 * history, learned times and progress don't read it.
 */

import { isFenceClose, matchFenceOpen } from './fence';
import { LINE_RE } from './lines';
import { OsName, osGroups } from './os';
import { shownText } from './shownText';
import { atxHeading, withoutFrontMatter } from './title';

export const LEAD_MARK = '↓';

/** How the text right after a block starts when it says what one sees. */
export const SEE_MARK = '↑ **You see:**';

/** A step's name from its ↓ line is cut to this many characters. */
export const LEAD_MAX = 120;

/** Longer paragraphs are no name; the limit also bounds the work below. */
const PARAGRAPH_MAX = 2000;

/** Text outside code spans, as plain text: links and images as their text, no emphasis, no escapes. */
function plainText(s: string): string {
  return s
    .replace(/!?\[([^[\]]*)\]\([^()]*\)/g, '$1')
    .replace(/(^|[^\\])\*\*(?=\S)/g, '$1')
    .replace(/(\S)\*\*/g, '$1')
    .replace(/(^|[^\w\\])__(?=\S)/g, '$1')
    .replace(/(\S)__(?!\w)/g, '$1')
    .replace(/(^|[^\w*\\])\*(?=\S)([^*]*[^*\s])\*(?![\w*])/g, '$1$2')
    .replace(/(^|[^\w\\])_(?=\S)([^_]*[^_\s])_(?!\w)/g, '$1$2')
    .replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

/** A ↓ paragraph's text as the step's name: no ↓, no Markdown, no final period. All of it is bold. */
export function leadText(paragraph: string): string | undefined {
  // The sign, one space, then one bold text to the end (a period may follow it): an ordinary
  // sentence with an arrow names nothing.
  if (!paragraph.startsWith(`${LEAD_MARK} **`) || paragraph.length > PARAGRAPH_MAX) return undefined;
  const bold = paragraph.slice(LEAD_MARK.length + 1).replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  if (bold.length < 5 || !bold.endsWith('**')) return undefined;
  const text = bold.slice(2, -2);
  // Emphasis may go around a code span, so each span waits as one private-use character.
  const spans: string[] = [];
  const held = text.replace(/[\uE000\uE001]/g, '').replace(/(`+)([^`]+)\1(?!`)/g, (_all, _ticks: string, code: string) => {
    spans.push(code.trim());
    return '\uE000';
  });
  if (/^[\s*_.]*$/.test(held) || held.includes('**')) return undefined;
  let k = 0;
  const plain = plainText(held)
    .replace(/\uE000/g, () => spans[k++]!)
    .trim();
  const name = /[^.]\.$/.test(plain) ? plain.slice(0, -1).trimEnd() : plain;
  return name === '' ? undefined : shownText(name, LEAD_MAX);
}

/** The name in the last paragraph of `markdown` (the text right above a block), when it is a ↓ line. */
export function leadOf(markdown: string): string | undefined {
  if (!markdown.includes(LEAD_MARK)) return undefined;
  const p = lastParagraph(markdown);
  return p === undefined || p.comment ? undefined : leadText(p.text);
}

/**
 * The last paragraph of `markdown` (the text right above a block), its lines joined with spaces,
 * and its first line (0-based). Undefined when there is none: blank, a heading or a fence last, or
 * code indented 4 or more. `comment`: it holds an HTML comment (maybe hidden text, so no name).
 */
export function lastParagraph(markdown: string): { text: string; line: number; comment: boolean } | undefined {
  const lines = markdown.split(LINE_RE);
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === '') end--;
  let start = end;
  let fence: ReturnType<typeof matchFenceOpen> = null;
  // A ↓ in a fenced block that doesn't run (```text) is an example, not a name.
  const fenced = lines.map((l) => {
    if (fence) {
      if (isFenceClose(l, fence)) fence = null;
      return true;
    }
    fence = matchFenceOpen(l);
    return fence !== null;
  });
  while (start > 0 && lines[start - 1]!.trim() !== '' && !fenced[start - 1] && !atxHeading(lines[start - 1]!)) start--;
  const paragraph = lines.slice(start, end);
  // Indented 4 or more: code.
  if (paragraph.length === 0 || /^(?: {4}|\t)/.test(paragraph[0]!)) return undefined;
  const text = paragraph.map((l) => l.trim()).join(' ');
  return { text, line: start, comment: text.includes('<!--') || text.includes('-->') };
}

/**
 * For each cell, the name its ↓ line gives it: the line right above a code cell, or above the
 * first of its adjacent `os=` alternatives. Undefined for the others.
 */
export function stepLeads(cells: readonly { kind: 'markup' | 'code'; text: string; os?: readonly OsName[] }[]): (string | undefined)[] {
  const slots = osGroups(cells);
  const out: (string | undefined)[] = [];
  cells.forEach((c, i) => {
    const prev = cells[i - 1];
    const slot = slots[i];
    if (c.kind !== 'code' || !prev) out.push(undefined);
    else if (prev.kind === 'markup') out.push(leadOf(i === 1 ? withoutFrontMatter(prev.text) : prev.text));
    else out.push(slot && slots[i - 1]?.group === slot.group ? out[i - 1] : undefined);
  });
  return out;
}

/** Which sides of a cell belong to the same group as its neighbour (↓ line, block, ↑ line). */
export interface CellJoin {
  above: boolean;
  below: boolean;
}

/**
 * For each cell, what it is drawn as one with: a ↓ line and the block under it, a block and the
 * ↑ line right after it, and the `os=` alternatives of such a block.
 */
export function cellJoins(cells: readonly { kind: 'markup' | 'code'; text: string; os?: readonly OsName[] }[]): CellJoin[] {
  const slots = osGroups(cells);
  const leads = stepLeads(cells);
  const joins = cells.map(() => ({ above: false, below: false }));
  const join = (i: number): void => {
    joins[i]!.below = true;
    joins[i + 1]!.above = true;
  };
  for (let i = 0; i < cells.length; i++) {
    if (cells[i]!.kind !== 'code') continue;
    // The alternatives of one step: i..end.
    let end = i;
    while (slots[i] && slots[end + 1]?.group === slots[i]!.group) end++;
    const lead = leads[i] !== undefined;
    const next = cells[end + 1];
    const see = next?.kind === 'markup' && next.text.trimStart().startsWith(SEE_MARK);
    if (lead) join(i - 1);
    if (lead || see) for (let k = i; k < end; k++) join(k);
    if (see) join(end);
    i = end;
  }
  return joins;
}
