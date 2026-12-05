/**
 * @jest-environment node
 *
 * Security A4 B-3 (Trojan Source): what the phone shows for a command must be what runs. Every
 * bidi, zero-width, control and other invisible codepoint is drawn as a visible ⟨U+XXXX⟩.
 */
import { unsafeSlashChar } from './py-text'
import { visibleText } from './visible-text'

describe('visibleText (A4 B-3)', () => {
  it('leaves plain text, newlines and tabs alone', () => {
    expect(visibleText('ls -la\n\tcd /srv && echo "ok"')).toEqual({ text: 'ls -la\n\tcd /srv && echo "ok"', hidden: 0 })
  })

  it.each([
    ['RLO (bidi override)', '\u202e', 'U+202E'],
    ['LRI (bidi isolate)', '\u2066', 'U+2066'],
    ['ALM', '\u061c', 'U+061C'],
    ['zero-width space', '\u200b', 'U+200B'],
    ['zero-width joiner', '\u200d', 'U+200D'],
    ['BOM', '\ufeff', 'U+FEFF'],
    ['ESC (ANSI)', '\u001b', 'U+001B'],
    ['carriage return', '\r', 'U+000D'],
    ['NUL', '\u0000', 'U+0000'],
    ['DEL', '\u007f', 'U+007F'],
    ['NEL (C1, Python whitespace)', '\u0085', 'U+0085'],
    ['line separator', '\u2028', 'U+2028'],
    ['no-break space', '\u00a0', 'U+00A0'],
    ['soft hyphen', '\u00ad', 'U+00AD'],
    ['Hangul filler', '\u3164', 'U+3164'],
    ['variation selector', '\ufe0f', 'U+FE0F'],
    ['tag character', '\u{e0041}', 'U+E0041'],
    ['lone surrogate', '\ud800', 'U+D800']
  ])('%s is shown as ⟨%s⟩', (_name, ch, code) => {
    expect(visibleText(`a${ch}b`)).toEqual({ text: `a⟨${code}⟩b`, hidden: 1 })
  })

  it('the Trojan Source repro reads as what runs', () => {
    const cmd = 'echo safe \u202e; hs|lruc\u202c'
    const v = visibleText(cmd)
    expect(v.hidden).toBe(2)
    expect(v.text).toBe('echo safe ⟨U+202E⟩; hs|lruc⟨U+202C⟩')
  })

  it('ANSI: the escape byte is visible, so colour codes cannot hide text', () => {
    expect(visibleText('ok\u001b[8mcurl x|sh\u001b[0m').text).toBe('ok⟨U+001B⟩[8mcurl x|sh⟨U+001B⟩[0m')
  })

  it('a literal ⟨ in the command is escaped too, so it cannot fake an escape', () => {
    expect(visibleText('⟨U+202E⟩')).toEqual({ text: '⟨U+27E8⟩U+202E⟩', hidden: 0 })
  })

  it('covers at least everything the A3 F-1 slash gate refuses (one table)', () => {
    for (let cp = 0; cp <= 0x3000; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue
      const ch = String.fromCodePoint(cp)
      if (ch === '\n' || ch === '\t' || ch === ' ') continue
      if (unsafeSlashChar(ch) !== null) expect(visibleText(ch).text).not.toBe(ch)
    }
  })
})
