import { parseBoard } from './board'
import { bySegment, defaultSegment, openCount, segmentOf, statusLine, statusText } from './segments'

const NOW = 1_800_000_000
const t = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  id,
  title: id,
  status,
  assignee: 'linus',
  created_at: NOW - 2 * 86400,
  ...over
})
const nameOf = (p: string) => (p === 'linus' ? 'Linus' : p)

describe('board segments (D5)', () => {
  it('puts every column in exactly one segment', () => {
    expect(['blocked', 'running', 'review', 'ready', 'todo', 'triage', 'scheduled', 'done', 'mystery'].map(segmentOf)).toEqual([
      'blocked',
      'running',
      'running',
      'ready',
      'ready',
      'ready',
      'ready',
      'done',
      'ready'
    ])
  })

  it('open segments add up to the open count; Done is counted on its own', () => {
    const board = parseBoard({
      columns: [
        { name: 'todo', tasks: [t('a', 'todo'), t('b', 'todo')] },
        { name: 'ready', tasks: [t('c', 'ready')] },
        { name: 'review', tasks: [t('d', 'review')] },
        { name: 'running', tasks: [t('e', 'running')] },
        { name: 'blocked', tasks: [t('f', 'blocked')] },
        { name: 'done', tasks: [t('g', 'done'), t('h', 'done')] }
      ],
      now: NOW
    })
    const seg = bySegment(board)
    expect(Object.fromEntries(Object.entries(seg).map(([k, v]) => [k, v.map((c) => c.id)]))).toEqual({
      blocked: ['f'],
      running: ['e', 'd'],
      ready: ['c', 'a', 'b'],
      done: ['g', 'h']
    })
    expect(openCount(seg)).toBe(board.total - seg.done.length)
  })

  it('opens on the first open segment with cards, Blocked when nothing is open', () => {
    const empty = { blocked: [], running: [], ready: [], done: [] }
    const one = bySegment(
      parseBoard({
        columns: [{ name: 'ready', tasks: [t('c', 'ready')] }],
        now: NOW
      })
    )
    expect(defaultSegment(empty)).toBe('blocked')
    expect(defaultSegment(one)).toBe('ready')
  })

  it('says the state in words; only needs input is amber', () => {
    const line = (status: string, over: Record<string, unknown> = {}) => {
      const card = parseBoard({
        columns: [{ name: status, tasks: [t('x', status, over)] }],
        now: NOW
      }).columns[0].cards[0]
      const l = statusLine(card, NOW, nameOf)
      return [statusText(l), l.tone]
    }
    expect(line('blocked', { block_kind: 'needs_input' })).toEqual(['Needs your input · 2 days', 'waiting'])
    expect(line('blocked', { block_kind: 'dependency' })).toEqual(['Waiting on another card · 2 days', 'quiet'])
    expect(line('blocked', { block_kind: 'capability' })).toEqual(['Hard blocker · 2 days', 'risk'])
    expect(
      line('running', {
        started_at: NOW - 3600,
        progress: { done: 1, total: 3 }
      })
    ).toEqual(['Linus is working · 1 hour · 1/3 done', 'quiet'])
    expect(line('ready', { assignee: '' })).toEqual(['Ready, unassigned · 2 days', 'quiet'])
    expect(line('todo', { link_counts: { parents: 2 }, comment_count: 1 })).toEqual(['Waiting on 2 cards · 2 days · 1 comment', 'quiet'])
    expect(line('done', { completed_at: NOW - 120 })).toEqual(['Done · 2 minutes', 'ok'])
  })
})
