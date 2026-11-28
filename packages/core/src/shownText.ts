/**
 * Text from outside (a certificate's key ID or principals) made safe to show on one line: control
 * characters (C0, DEL, C1), line and paragraph separators, bidi controls and invisible characters become `\u{…}`
 * escapes, so a value can't fake another line or reorder what follows; long text is cut with `…`.
 */

/**
 * Bidi controls, Unicode's Bidi_Control property (U+061C, U+200E, U+200F, U+202A–U+202E,
 * U+2066–U+2069): they reorder the text shown.
 */
export const isBidiControl = (n: number): boolean =>
  n === 0x061c || n === 0x200e || n === 0x200f || (n >= 0x202a && n <= 0x202e) || (n >= 0x2066 && n <= 0x2069);

/**
 * Characters shown as nothing, or as a blank that isn't one: soft hyphen (U+00AD), Mongolian
 * vowel separator (U+180E), zero-width space and joiners (U+200B–U+200D), word joiner and
 * invisible operators (U+2060–U+2064), variation selectors (U+FE00–U+FE0F), U+FEFF, Hangul filler
 * (U+3164) and tag characters (U+E0000–U+E007F).
 */
export const isInvisible = (n: number): boolean =>
  n === 0x00ad ||
  n === 0x180e ||
  (n >= 0x200b && n <= 0x200d) ||
  (n >= 0x2060 && n <= 0x2064) ||
  (n >= 0xfe00 && n <= 0xfe0f) ||
  n === 0xfeff ||
  n === 0x3164 ||
  (n >= 0xe0000 && n <= 0xe007f);

/**
 * Unicode's Extended_Pictographic. Hermes (the app's engine) may lack property escapes: there, the
 * blocks most emoji are in.
 */
const PICTOGRAPHIC: { test(c: string): boolean } = (() => {
  try {
    return new RegExp('^\\p{Extended_Pictographic}$', 'u');
  } catch {
    return {
      test: (c: string): boolean => {
        const n = c.codePointAt(0) ?? 0;
        return (n >= 0x1f000 && n <= 0x1faff) || (n >= 0x2600 && n <= 0x27bf) || [0xa9, 0xae, 0x203c, 0x2049, 0x2122, 0x2139, 0x2b50, 0x2b55].includes(n);
      },
    };
  }
})();
/** Skin tones (Emoji_Modifier, U+1F3FB–U+1F3FF). */
const MODIFIER = { test: (c: string): boolean => (c.codePointAt(0) ?? 0) >= 0x1f3fb && (c.codePointAt(0) ?? 0) <= 0x1f3ff };

/**
 * Whether the invisible character at code point `k` of `cps` is part of an emoji: a joiner
 * (U+200D) between two pictographs (👩‍💻, ❤️‍🔥, 👩🏽‍💻), or an emoji presentation selector
 * (U+FE0E, U+FE0F) right after one (⚠️).
 */
function inEmoji(cps: readonly string[], k: number): boolean {
  const n = cps[k]!.codePointAt(0)!;
  const before = cps[k - 1];
  if (n === 0xfe0e || n === 0xfe0f) return before !== undefined && PICTOGRAPHIC.test(before);
  if (n !== 0x200d || before === undefined || cps[k + 1] === undefined || !PICTOGRAPHIC.test(cps[k + 1]!)) return false;
  // Before the joiner: a pictograph, maybe with its presentation selector or skin tone.
  const b = before.codePointAt(0)!;
  if (PICTOGRAPHIC.test(before)) return true;
  return (b === 0xfe0f || MODIFIER.test(before)) && cps[k - 2] !== undefined && PICTOGRAPHIC.test(cps[k - 2]!);
}

/**
 * The first bidi control or invisible character of `s` (by code point, so tag characters count):
 * its UTF-16 index and `U+XXXX`, or undefined. A reviewer can't see them, and a bidi control
 * shows code in another order than it runs (Trojan Source, CVE-2021-42574). Joiners and
 * presentation selectors inside emoji are allowed.
 */
export function hiddenCharacter(s: string): { index: number; code: string; bidi: boolean } | undefined {
  const cps = [...s];
  let index = 0;
  for (let k = 0; k < cps.length; k++) {
    const n = cps[k]!.codePointAt(0)!;
    if (isBidiControl(n) || (isInvisible(n) && !inEmoji(cps, k))) return { index, code: `U+${n.toString(16).toUpperCase().padStart(4, '0')}`, bidi: isBidiControl(n) };
    index += cps[k]!.length;
  }
  return undefined;
}

const escaped = (n: number): boolean => n < 0x20 || (n >= 0x7f && n <= 0x9f) || n === 0x2028 || n === 0x2029 || isBidiControl(n) || isInvisible(n);

/** `s` on one line, escaped, at most `max` characters (code points) before the escapes. */
export function shownText(s: string, max = 64): string {
  const chars = [...s];
  const cut = chars.length > max;
  const out = (cut ? chars.slice(0, max) : chars).map((c) => {
    const n = c.codePointAt(0)!;
    return escaped(n) ? `\\u{${n.toString(16)}}` : c;
  });
  return out.join('') + (cut ? '…' : '');
}

/** Items joined with `, `, each shown safely; past `maxItems`, `+N more`. */
export function shownList(items: readonly string[], maxItems = 8, max = 64): string {
  const shown = items.slice(0, maxItems).map((i) => shownText(i, max));
  return items.length > maxItems ? `${shown.join(', ')}, +${items.length - maxItems} more` : shown.join(', ');
}
