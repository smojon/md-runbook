/**
 * markdown-it plugins that show what belongs to a block: the ↓ line above it, the block (with its
 * `os=` alternatives and saved output), and the ↑ line below it. Files without these lines are
 * drawn as before. Kept free of DOM and VS Code APIs so it can be unit tested.
 */

import { LEAD_CLASS, SEE_CLASS } from './blockMarks.js';

/** The parts of markdown-it these plugins use. */
interface Token {
  type: string;
  info: string;
  content: string;
  level: number;
  nesting: number;
  block: boolean;
  attrJoin(name: string, value: string): void;
}
interface StateCore {
  tokens: Token[];
  Token: new (type: string, tag: string, nesting: number) => Token;
}
export interface MarkdownIt {
  core: { ruler: { push(name: string, rule: (state: StateCore) => void): void } };
}

/** As core's lead.ts: the sign, then one bold text to the end (a period may follow it). */
const isLead = (content: string): boolean => {
  const bold = content.slice(2).trim().replace(/\.$/, '');
  if (!content.startsWith('↓ **') || bold.length < 5 || !bold.endsWith('**')) return false;
  const inner = bold.slice(2, -2).replace(/(`+)([^`]+)\1(?!`)/g, 'x');
  return !/^[\s*_.]*$/.test(inner) && !inner.includes('**');
};
const isSee = (content: string): boolean => content.startsWith('↑ **You see:**');

/** The group's class in the Markdown preview (renderer/preview.css). */
export const GROUP_CLASS = 'mdrb-group';

const RUNS = /^\s*(?:sh|bash|pwsh|powershell|cmd|runbook)(?=$|[\s{])/i;
const OS = /\sos=/;

/** At `i`: a paragraph (3 tokens) that is `kind`. */
const paragraph = (tokens: readonly Token[], i: number, kind: (content: string) => boolean): boolean => {
  const open = tokens[i];
  return open?.type === 'paragraph_open' && open.level === 0 && kind(tokens[i + 1]?.content ?? '');
};
const fence = (t: Token | undefined): boolean => t?.type === 'fence' && t.level === 0 && RUNS.test(t.info);
const html = (t: Token | undefined, text: string): boolean => t?.type === 'html_block' && t.level === 0 && t.content.trimStart().startsWith(text);

/** The index after the saved output (and its earlier runs) that starts at `i`; `i` when there is none. */
function afterOutput(tokens: readonly Token[], i: number): number {
  if (!html(tokens[i], '<!-- md-runbook:output start') || !html(tokens[i + 2], '<!-- md-runbook:output end')) return i;
  const end = i + 3;
  if (!html(tokens[end], '<details>')) return end;
  for (let k = end; k < tokens.length; k++) if (tokens[k]!.content.includes('</details>') && tokens[k]!.type === 'html_block') return k + 1;
  return end;
}

/** Markdown preview: wraps each group in a `<div class="mdrb-group">`. */
export function blockGroupPlugin(md: MarkdownIt): void {
  md.core.ruler.push('mdrb_block_groups', (state) => {
    const tokens = state.tokens;
    const out: Token[] = [];
    for (let i = 0; i < tokens.length; ) {
      const lead = paragraph(tokens, i, isLead) && fence(tokens[i + 3]);
      let end = lead ? i + 3 : i;
      if (!lead && !fence(tokens[i])) {
        out.push(tokens[i++]!);
        continue;
      }
      let last = tokens[end]!;
      end = afterOutput(tokens, end + 1);
      while (OS.test(last.info) && fence(tokens[end]) && OS.test(tokens[end]!.info)) {
        last = tokens[end]!;
        end = afterOutput(tokens, end + 1);
      }
      const see = paragraph(tokens, end, isSee);
      if (see) end += 3;
      const group = tokens.slice(i, end);
      if (lead || see) {
        const open = new state.Token('mdrb_group_open', 'div', 1);
        open.block = true;
        open.attrJoin('class', GROUP_CLASS);
        const close = new state.Token('mdrb_group_close', 'div', -1);
        close.block = true;
        out.push(open, ...group, close);
      } else out.push(...group);
      i = end;
    }
    state.tokens = out;
  });
}

const LINE = 'border-left:3px solid var(--vscode-textBlockQuote-border,#8888);padding:2px 0 2px 10px;';

/**
 * Notebook: a Markdown cell can't hold the code cell, so only its own part is marked, with the same
 * line at its left: a ↓ paragraph at its end (the block is below), a ↑ one at its start. A ↓ after
 * other text is further from it than from its block (VS Code's gap between cells is about 32px).
 * `drawn` is called for each cell drawn (blockJoin.ts then moves its lines next to the code).
 */
export function blockLinePlugin(md: MarkdownIt, drawn?: () => void): void {
  md.core.ruler.push('mdrb_block_lines', (state) => {
    const tokens = state.tokens;
    if (paragraph(tokens, 0, isSee)) {
      tokens[0]!.attrJoin('style', `${LINE}margin-top:0;`);
      tokens[0]!.attrJoin('class', SEE_CLASS);
    }
    const last = tokens.length - 3;
    if (last >= 0 && paragraph(tokens, last, isLead)) {
      tokens[last]!.attrJoin('style', `${LINE}margin-bottom:0;${last > 0 ? 'margin-top:40px;' : ''}`);
      tokens[last]!.attrJoin('class', LEAD_CLASS);
    }
    drawn?.();
  });
}
