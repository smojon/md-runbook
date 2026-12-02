/**
 * The 👇 line: a paragraph of its own right above a block that says what the block does
 * (`👇 **List the cluster's namespaces.**`). It is the step's display name, never its identity:
 * history, learned times and progress don't read it.
 */

import { isFenceClose, matchFenceOpen } from './fence';
import { LINE_RE } from './lines';
import { OsName, osGroups } from './os';
import { shownText } from './shownText';
import { atxHeading, withoutFrontMatter } from './title';

export const LEAD_MARK = '👇';

/** A step's name from its 👇 line is cut to this many characters. */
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

/** A 👇 paragraph's text as the step's name: no 👇, no Markdown, no final period. */
export function leadText(paragraph: string): string | undefined {
  // A skin tone or a presentation selector may follow the hand.
  const m = /^👇(?:\u{1F3FB}|\u{1F3FC}|\u{1F3FD}|\u{1F3FE}|\u{1F3FF}|️|︎)*/u.exec(paragraph);
  if (!m) return undefined;
  const text = paragraph.slice(m[0].length).replace(/\s+/g, ' ').trim();
  if (text === '' || text.length > PARAGRAPH_MAX) return undefined;
  // Emphasis may go around a code span, so each span waits as one private-use character.
  const spans: string[] = [];
  const held = text.replace(/[]/g, '').replace(/(`+)([^`]+)\1(?!`)/g, (_all, _ticks: string, code: string) => {
    spans.push(code.trim());
    return '';
  });
  let k = 0;
  const plain = plainText(held)
    .replace(//g, () => spans[k++]!)
    .trim();
  const name = /[^.]\.$/.test(plain) ? plain.slice(0, -1).trimEnd() : plain;
  return name === '' ? undefined : shownText(name, LEAD_MAX);
}

/** The name in the last paragraph of `markdown` (the text right above a block), when it is a 👇 line. */
export function leadOf(markdown: string): string | undefined {
  if (!markdown.includes(LEAD_MARK)) return undefined;
  const lines = markdown.split(LINE_RE);
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === '') end--;
  let start = end;
  let fence: ReturnType<typeof matchFenceOpen> = null;
  // A 👇 in a fenced block that doesn't run (```text) is an example, not a name.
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
  // Indented 4 or more: code. With a comment in it: maybe hidden text, so no name.
  if (paragraph.length === 0 || /^(?: {4}|\t)/.test(paragraph[0]!)) return undefined;
  const text = paragraph.map((l) => l.trim()).join(' ');
  return text.includes('<!--') || text.includes('-->') ? undefined : leadText(text);
}

/**
 * For each cell, the name its 👇 line gives it: the line right above a code cell, or above the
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
