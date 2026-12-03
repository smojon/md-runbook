/**
 * Notebook: moves a block's ↓ and ↑ lines (blockLinePlugin) across VS Code's gap between cells, next
 * to the code. Only what is drawn moves: each cell keeps its height.
 *
 * VS Code cuts off what a Markdown cell draws outside its box, so the box is opened first. That box
 * is VS Code's own, and may change: a line moves only when nothing around it cuts it off, and stays
 * where it was otherwise. Until the extension says how wide the gap is, nothing moves.
 */

import { LEAD_CLASS, SEE_CLASS, cuts } from './blockMarks.js';

/** Around an element, through shadow roots. */
function around(e: Element): Element | null {
  if (e.parentElement) return e.parentElement;
  const root = e.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

function place(line: HTMLElement, host: HTMLElement, px: number): void {
  const before = host.style.overflow;
  if (px > 0) host.style.overflow = 'visible';
  let open = px > 0;
  for (let e = around(line); open && e && e !== document.body; e = around(e)) open = !cuts(getComputedStyle(e));
  if (!open) {
    host.style.overflow = before === 'visible' ? '' : before;
    line.style.position = '';
    line.style.top = '';
    return;
  }
  line.style.position = 'relative';
  line.style.top = line.classList.contains(LEAD_CLASS) ? `${px}px` : `${-px}px`;
}

/**
 * Places every line on the page, now and after each `drawn()` (a cell was drawn) or `gap()`. `ask`
 * asks the extension for the gap: again until it answers, as VS Code drops a message sent early.
 */
export function blockJoin(ask: () => void): { drawn(): void; gap(px: number): void } {
  let px: number | undefined;
  let timers: ReturnType<typeof setTimeout>[] = [];
  let asked = 0;
  const again = (): void => {
    if (px !== undefined || asked++ >= 20) return;
    ask();
    setTimeout(again, 1000);
  };
  again();
  const all = (): void => {
    if (px === undefined) return;
    // Cells draw in shadow roots. VS Code's class names are not relied on.
    const by = px;
    document.querySelectorAll<HTMLElement>('div').forEach((host) => {
      host.shadowRoot?.querySelectorAll<HTMLElement>(`p.${LEAD_CLASS}, p.${SEE_CLASS}`).forEach((line) => place(line, host, by));
    });
  };
  const soon = (): void => {
    for (const t of timers) clearTimeout(t);
    // The text is drawn before it is on the page: now, and again in case that takes longer.
    timers = [0, 150, 1000].map((ms) => setTimeout(all, ms));
  };
  return {
    drawn: soon,
    gap: (value) => {
      px = value;
      soon();
    },
  };
}
