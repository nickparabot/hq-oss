/**
 * Draw text so the screen shows what runs (Security A4 B-3, Trojan Source; same class as A3 F-1).
 *
 * Every codepoint that is invisible, reorders text or drives a terminal is replaced with a visible
 * ⟨U+XXXX⟩ escape: bidi controls and isolates (U+202A..U+202E, U+2066..U+2069, U+061C, U+200E/F),
 * zero-width characters, BOM, C0/C1 controls (ESC, so ANSI sequences can't hide or recolour text),
 * U+2028/U+2029, non-ASCII whitespace (Python's and JavaScript's), every Default_Ignorable
 * codepoint (variation selectors, tag characters, Hangul fillers…) and lone surrogates.
 * Newline and tab stay as layout. A literal ⟨ in the input is escaped too, so the text can't fake
 * an escape: every ⟨ on screen starts one of ours.
 *
 * The base table is the A3 F-1 slash-gate table (py-text.ts isHiddenOrSpecial); this adds the
 * default-ignorables, which are harmless in a slash argument but can hide text in a command.
 */
import { isHiddenOrSpecial } from './py-text'

const DEFAULT_IGNORABLE = (() => {
  try {
    return new RegExp('\\p{Default_Ignorable_Code_Point}', 'u')
  } catch {
    // Conservative fallback for a runtime without Unicode property escapes.
    return /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufff8]|\udb40[\udc00-\udfff]/
  }
})()

const ESCAPE_OPEN = 0x27e8

export function escapeCodepoint(cp: number): string {
  return `⟨U+${cp.toString(16).toUpperCase().padStart(4, '0')}⟩`
}

/** Would this codepoint be invisible, reorder text or drive a terminal? (newline / tab: no) */
export function isHiddenCodepoint(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0
  if (cp === 0x0a || cp === 0x09) return false
  if (cp >= 0xd800 && cp <= 0xdfff) return true
  return isHiddenOrSpecial(ch) || DEFAULT_IGNORABLE.test(ch)
}

export interface VisibleText {
  /** What the screen draws (and what an approval is bound to). */
  text: string
  /** How many hidden codepoints were escaped (a literal ⟨ is not counted). */
  hidden: number
}

export function visibleText(s: string): VisibleText {
  let text = ''
  let hidden = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp === ESCAPE_OPEN) text += escapeCodepoint(cp)
    else if (isHiddenCodepoint(ch)) {
      text += escapeCodepoint(cp)
      hidden++
    } else text += ch
  }
  return { text, hidden }
}
