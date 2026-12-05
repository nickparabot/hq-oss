/**
 * @jest-environment node
 */
import { readFileSync } from 'fs'
import { join } from 'path'

import { PY_WHITESPACE, pySplitFirst, pyStrip, unsafeSlashChar } from './py-text'

/** Generated once with CPython (see the fixture's "generator"); no Python at test time. */
const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'python-isspace.json'), 'utf8')) as { isspace: number[] }

describe('Python whitespace parity (Security A3 F-1)', () => {
  it('PY_WHITESPACE is exactly the CPython str.isspace() set', () => {
    const ours = [...PY_WHITESPACE].sort((a, b) => a - b)
    const missing = fixture.isspace.filter((cp) => !PY_WHITESPACE.has(cp))
    const extra = ours.filter((cp) => !fixture.isspace.includes(cp))
    expect({ missing, extra }).toEqual({ missing: [], extra: [] })
    expect(ours).toEqual(fixture.isspace)
  })

  it('covers the codepoints JavaScript does not treat as whitespace', () => {
    for (const cp of [0x1c, 0x1d, 0x1e, 0x1f, 0x85]) {
      expect(/\s/u.test(String.fromCodePoint(cp))).toBe(false)
      expect(PY_WHITESPACE.has(cp)).toBe(true)
    }
  })

  it('pyStrip / pySplitFirst behave like str.strip() / str.split(None, 1)', () => {
    expect(pyStrip('\u0085 off\u3000\u001c')).toBe('off')
    expect(pyStrip('\ufeffoff')).toBe('\ufeffoff') // BOM is not Python whitespace
    expect(pySplitFirst('approvals\u0085off')).toEqual({ head: 'approvals', rest: 'off' })
    expect(pySplitFirst('  title  a  b \u2003')).toEqual({ head: 'title', rest: 'a  b' })
    expect(pySplitFirst('usage')).toEqual({ head: 'usage', rest: '' })
  })
})

describe('unsafeSlashChar', () => {
  it('allows plain text with ASCII spaces and tabs', () => {
    expect(unsafeSlashChar('/title hello\tworld ü 😀')).toBeNull()
  })

  it('refuses every whitespace codepoint but space and tab, every control, and format characters', () => {
    for (const cp of fixture.isspace) {
      if (cp === 0x20 || cp === 0x09) continue
      expect(unsafeSlashChar(`/approvals off${String.fromCodePoint(cp)}`)).not.toBeNull()
    }
    for (let cp = 0; cp <= 0x9f; cp++) {
      if (cp === 0x20 || cp === 0x09 || (cp > 0x20 && cp < 0x7f)) continue
      expect(unsafeSlashChar(`/x${String.fromCodePoint(cp)}`)).not.toBeNull()
    }
    for (const cp of [0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202e, 0x2066, 0x2069, 0xfeff, 0x00ad, 0x180e]) {
      expect(unsafeSlashChar(`/approvals${String.fromCodePoint(cp)} off`)).not.toBeNull()
    }
  })
})
