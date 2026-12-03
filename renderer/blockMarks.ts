/**
 * What the notebook's ↓ and ↑ lines (blockGroupPlugin.ts), the code that moves them (blockJoin.ts)
 * and the extension (src/taskLists.ts) share. Kept free of DOM and VS Code APIs so it can be unit
 * tested.
 */

export const LEAD_CLASS = 'mdrb-lead';
export const SEE_CLASS = 'mdrb-see';

/** The extension's answer to GapQuestion, and what it sends when a setting changes. */
export interface GapMessage {
  type: 'blockGap';
  /** How far the lines move. */
  px: number;
}
export interface GapQuestion {
  type: 'blockGap?';
}

const MAX_GAP = 60;

export function isGap(m: unknown): m is GapMessage {
  const g = m as Partial<GapMessage> | null;
  return typeof g === 'object' && g !== null && g.type === 'blockGap' && Number.isFinite(g.px) && g.px! >= 0 && g.px! <= MAX_GAP;
}

/** Whether an element with these computed styles cuts off what is drawn outside it. */
export function cuts(style: { overflowX: string; overflowY: string; clipPath: string; contain: string }): boolean {
  return (
    style.overflowX !== 'visible' ||
    style.overflowY !== 'visible' ||
    (style.clipPath !== '' && style.clipPath !== 'none') ||
    /paint|strict|content/.test(style.contain)
  );
}
