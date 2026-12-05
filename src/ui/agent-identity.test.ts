import { AGENT_SHAPES, AGENTS, FALLBACK_COLORS, agentIdentity, fnv1a, humanIdentity, initialsFor } from './agent-identity'

describe('agent identity (README §5.2)', () => {
  it('pins the named table: profile -> name, shape, colour', () => {
    const table = Object.keys(AGENTS).map((k) => {
      const id = agentIdentity(k)
      return [k, id.name, id.shape, id.color, id.eyes, id.fallback]
    })
    expect(table).toEqual([
      ['default', 'Nick', 'diamond', '#111111', '#FFFFFF', false],
      ['linus', 'Linus', 'squircle', '#2F6BFF', '#FFFFFF', false],
      ['meredith', 'Meredith', 'egg', '#12A594', '#FFFFFF', false],
      ['warren', 'Warren', 'circle', '#1F9D55', '#FFFFFF', false],
      ['leila', 'Leila', 'flower', '#FF6B1A', '#FFFFFF', false],
      ['alex', 'Alex', 'star', '#F2398F', '#FFFFFF', false],
      ['harvey', 'Harvey', 'triangle', '#8A5A3C', '#FFFFFF', false],
      ['anton', 'Anton', 'hexagon', '#5B6470', '#FFFFFF', false],
      ['eileen', 'Eileen', 'cloud', '#F5A524', '#FFFFFF', false]
    ])
  })

  it("names each named agent's department (COMPANY.md); unknown profiles have none (D5 board cards)", () => {
    expect(Object.keys(AGENTS).map((k) => [k, agentIdentity(k).role])).toEqual([
      ['default', 'Chief of staff'],
      ['linus', 'Engineering'],
      ['meredith', 'Product'],
      ['warren', 'Finance'],
      ['leila', 'Sales'],
      ['alex', 'Marketing'],
      ['harvey', 'Legal'],
      ['anton', 'Security'],
      ['eileen', 'Customer success']
    ])
    expect(agentIdentity('research-bot').role).toBe('')
  })

  it('every named agent has a distinct shape', () => {
    expect(new Set(Object.values(AGENTS).map((a) => a.shape)).size).toBe(AGENT_SHAPES.length)
  })

  it('matches profile names case- and whitespace-insensitively; empty means Nick', () => {
    expect(agentIdentity('  Linus ')).toMatchObject({ name: 'Linus', shape: 'squircle', fallback: false })
    expect(agentIdentity('MEREDITH').shape).toBe('egg')
    expect(agentIdentity('').name).toBe('Nick')
  })

  it('swaps Nick to off-white with ink eyes in dark mode; other agents keep their colour', () => {
    expect(agentIdentity('default', 'dark')).toMatchObject({ color: '#F2F2EF', eyes: '#111111' })
    expect(agentIdentity('linus', 'dark')).toMatchObject({ color: '#2F6BFF', eyes: '#FFFFFF' })
  })

  it('unknown profiles get a deterministic fallback (stable across calls and case)', () => {
    const a = agentIdentity('research-bot')
    expect(a.fallback).toBe(true)
    expect(a.name).toBe('research-bot')
    expect(agentIdentity('research-bot')).toEqual(a)
    expect(agentIdentity('Research-Bot')).toMatchObject({ shape: a.shape, color: a.color })
    expect(AGENT_SHAPES).toContain(a.shape)
    expect(FALLBACK_COLORS).toContain(a.color)
  })

  it('pins the hash so BYO agent identities never drift between releases', () => {
    expect(fnv1a('')).toBe(0x811c9dc5)
    expect(fnv1a('a')).toBe(0xe40c292c)
    expect(fnv1a('foobar')).toBe(0xbf9cf968)
    const pinned = ['research-bot', 'sales', 'ops-1', 'zed'].map((p) => {
      const id = agentIdentity(p)
      return [p, id.shape, id.color]
    })
    expect(pinned).toMatchSnapshot()
  })

  it('a fallback never reproduces a named agent (shape + colour) and spreads over shapes', () => {
    const taken = new Set(Object.values(AGENTS).map((a) => `${a.shape}|${a.color}`))
    const shapes = new Set<string>()
    for (let i = 0; i < 500; i += 1) {
      const id = agentIdentity(`agent-${i}`)
      expect(taken.has(`${id.shape}|${id.color}`)).toBe(false)
      shapes.add(id.shape)
    }
    expect(shapes.size).toBe(AGENT_SHAPES.length)
  })

  it('the human gets initials', () => {
    expect(initialsFor('Ada Lovelace')).toBe('AL')
    expect(initialsFor('kuda')).toBe('K')
    expect(initialsFor('  Ada  Byron  Lovelace ')).toBe('AL')
    expect(initialsFor('')).toBe('?')
    expect(humanIdentity('Kuda', 'kp')).toEqual({ kind: 'human', name: 'Kuda', initials: 'KP' })
  })
})
