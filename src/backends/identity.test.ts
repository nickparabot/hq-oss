import { BACKEND_COLORS, backendName, cleanName, colorHex, colorOf, isBackendColor, MAX_NAME_CHARS, profileLabel, sharedProfileNames } from './identity'

const rec = (id: string, pairedAt: number, over: { color?: string; displayName?: string } = {}) => ({ id, origin: `https://${id}.example`, pairedAt, ...over })

describe('A7 backend identity (AC-8, AC-10)', () => {
  it('ten backends paired in order get ten different colours', () => {
    const all = Array.from({ length: 10 }, (_, i) => rec(`b${i}`, i))
    const colours = all.map((b) => colorOf(b, all))
    expect(new Set(colours).size).toBe(10)
    expect(colours[0]).toBe('blue')
  })

  it('a chosen colour wins, and the others skip it', () => {
    const all = [rec('a', 1), rec('b', 2, { color: 'blue' }), rec('c', 3)]
    expect(colorOf(all[1], all)).toBe('blue')
    expect(colorOf(all[0], all)).toBe('green')
    expect(colorOf(all[2], all)).toBe('orange')
  })

  it('an unknown stored colour falls back to the automatic one', () => {
    const all = [rec('a', 1, { color: 'javascript:alert(1)' })]
    expect(colorOf(all[0], all)).toBe('blue')
    expect(isBackendColor('javascript:alert(1)')).toBe(false)
  })

  it('wraps after the palette runs out (more than ten backends still works)', () => {
    const all = Array.from({ length: 12 }, (_, i) => rec(`b${String(i).padStart(2, '0')}`, i))
    expect(colorOf(all[10], all)).toBe(BACKEND_COLORS[0])
  })

  it('every colour has a light and a dark hex', () => {
    for (const c of BACKEND_COLORS) {
      expect(colorHex(c, false)).toMatch(/^#[0-9a-f]{6}$/)
      expect(colorHex(c, true)).toMatch(/^#[0-9a-f]{6}$/)
      expect(colorHex(c, false)).not.toBe(colorHex(c, true))
    }
  })

  it('names: the display name, else the host', () => {
    expect(backendName({ origin: 'https://hq.ourhost.example' })).toBe('hq.ourhost.example')
    expect(backendName({ origin: 'https://hq.ourhost.example', displayName: 'Agentbox' })).toBe('Agentbox')
  })

  it('cleanName drops bidi overrides, zero-width and control characters, collapses spaces and caps the length', () => {
    expect(cleanName('  Agen\u202Etbox\u200B \n prod  ')).toBe('Agentbox prod')
    expect(cleanName('\u0007')).toBe('')
    expect(Array.from(cleanName('x'.repeat(100))).length).toBe(MAX_NAME_CHARS)
    // Emoji survive and are counted as one character each.
    expect(cleanName('🦉 Owl')).toBe('🦉 Owl')
  })

  it('AC-10: only names that exist on another backend get the backend suffix', () => {
    const map = new Map([
      ['a', ['default', 'linus', 'nick']],
      ['b', ['default', 'meredith']],
      ['c', ['nick']]
    ])
    const shared = sharedProfileNames('a', map)
    expect([...shared].sort()).toEqual(['default', 'nick'])
    expect(profileLabel('default', 'Agentbox', shared)).toBe('default · Agentbox')
    expect(profileLabel('linus', 'Agentbox', shared)).toBe('linus')
    expect([...sharedProfileNames('b', new Map([['b', ['x']]]))]).toEqual([])
  })
})
