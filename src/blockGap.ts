/**
 * How far the notebook's ↓ and ↑ lines move to be next to their block (renderer/blockJoin.ts): VS
 * Code's gap between a Markdown cell and a code cell, which depends on settings. As VS Code computes
 * it (notebookOptions, bottomToolbarGap), with its code cells' margin.
 */

/** VS Code's margin above and below a code cell. */
const CODE_MARGIN = 6;

export interface GapSettings {
  /** notebook.cellToolbarLocation: one place, or one per notebook type. */
  cellToolbarLocation?: unknown;
  /** notebook.insertToolbarLocation */
  insertToolbarLocation?: unknown;
  /** notebook.experimental.insertToolbarAlignment */
  insertToolbarAlignment?: unknown;
  /** notebook.compactView */
  compactView?: unknown;
}

export function blockGap(s: GapSettings, notebookType: string): number {
  const by = s.cellToolbarLocation;
  const toolbar =
    typeof by === 'object' && by !== null
      ? ((by as Record<string, unknown>)[notebookType] ?? (by as Record<string, unknown>)['default'] ?? 'right')
      : (by ?? 'right');
  let gap = 18;
  if (toolbar === 'hidden' && s.insertToolbarAlignment !== 'left') {
    const between = s.insertToolbarLocation ?? 'both';
    gap = between === 'betweenCells' || between === 'both' ? (s.compactView === false ? 20 : 12) : 0;
  }
  return gap + CODE_MARGIN;
}
