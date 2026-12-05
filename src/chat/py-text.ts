/**
 * Text rules that match the Python backend, for the slash gate (Security A3 F-1).
 *
 * The backend parses a slash command with str.strip() / str.split(), and Python's whitespace is
 * not JavaScript's: U+0085 (NEL) and U+001C..U+001F are whitespace in Python and not in JS
 * (`\s`, String.prototype.trim), and U+FEFF is the reverse. A gate that tokenises with JS rules
 * can see "/approvals off\u0085" as arg "off\u0085" (not high risk) while the backend saves "off".
 * So the phone tokenises with Python's set, and refuses anything unusual before it classifies.
 */

/**
 * Python's str.isspace() set (CPython, Unicode 16). str.strip() and str.split() with no argument
 * use exactly this set. Kept in step with fixtures/python-isspace.json by py-text.test.ts.
 */
export const PY_WHITESPACE: ReadonlySet<number> = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
  0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000
])

export function isPySpace(ch: string): boolean {
  const cp = ch.codePointAt(0)
  return cp !== undefined && PY_WHITESPACE.has(cp)
}

/** Python's str.strip(). */
export function pyStrip(s: string): string {
  const cps = [...s]
  let start = 0
  let end = cps.length
  while (start < end && isPySpace(cps[start])) start++
  while (end > start && isPySpace(cps[end - 1])) end--
  return cps.slice(start, end).join('')
}

/** Python's s.split(None, 1) on a stripped string: the first word and the stripped rest. */
export function pySplitFirst(s: string): { head: string; rest: string } {
  const body = pyStrip(s)
  const cps = [...body]
  const i = cps.findIndex(isPySpace)
  return i < 0 ? { head: body, rest: '' } : { head: cps.slice(0, i).join(''), rest: pyStrip(cps.slice(i + 1).join('')) }
}

const FORMAT = /\p{Cf}/u
const JS_SPACE = /\s/u

/**
 * The A3 F-1 table, one codepoint: true for C0/C1 controls other than tab (newline included),
 * U+2028/U+2029, format characters (Cf: zero-width, bidi, BOM), and any whitespace other than
 * ASCII space / tab in either Python's or JavaScript's sense. The slash gate refuses all of these;
 * visible-text.ts draws them as escapes (keeping newline as a line break).
 */
export function isHiddenOrSpecial(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0
  if (cp === 0x20 || cp === 0x09) return false
  return cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0x2028 || cp === 0x2029 || FORMAT.test(ch) || PY_WHITESPACE.has(cp) || JS_SPACE.test(ch)
}

/**
 * Why `s` may not go to the backend as a slash command, or null when it is plain.
 * Refused: C0/C1 controls (tab and newline aside; newline gets its own message), U+2028/U+2029,
 * format characters (Cf: zero-width, bidi, BOM), and any whitespace other than ASCII space / tab
 * in either Python's or JavaScript's sense.
 */
export function unsafeSlashChar(s: string): string | null {
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp === 0x0a || cp === 0x0d) return 'A slash command must be a single line.'
    if (isHiddenOrSpecial(ch)) {
      return `A slash command can't contain hidden or special characters (found U+${cp.toString(16).toUpperCase().padStart(4, '0')}). Retype it with plain spaces. Nothing was sent.`
    }
  }
  return null
}
