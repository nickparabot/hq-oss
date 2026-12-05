/**
 * @jest-environment node
 */
import { MAX_ITEMS, answerNeedsInput, blockedReason, decisionComment, listNeedsInput, parseOptions } from './kanban'

const OPTIONS = ['Which DB?', 'Options:', '- A: Postgres', '- B: SQLite', 'Recommended: B', '', 'Thanks'].join('\n')

describe('parseOptions (AC-24)', () => {
  it('parses the exact block, keeps the rest as the prompt', () => {
    expect(parseOptions(OPTIONS)).toEqual({
      options: [
        { key: 'A', text: 'Postgres' },
        { key: 'B', text: 'SQLite' }
      ],
      recommended: 'B',
      prompt: 'Which DB?\n\nThanks'
    })
  })

  it('accepts CRLF', () => {
    expect(parseOptions(OPTIONS.replace(/\n/g, '\r\n'))?.recommended).toBe('B')
  })

  it.each([
    ['no block', 'Just a question'],
    ['one option', 'Options:\n- A: only\nRecommended: A'],
    ['recommended names no option', 'Options:\n- A: x\n- B: y\nRecommended: C'],
    ['no recommended', 'Options:\n- A: x\n- B: y'],
    ['junk line inside', 'Options:\n- A: x\nfoo\n- B: y\nRecommended: A'],
    ['duplicate key', 'Options:\n- A: x\n- A: y\nRecommended: A'],
    ['lowercase key', 'Options:\n- a: x\n- b: y\nRecommended: a']
  ])('%s → null (free text)', (_, text) => {
    expect(parseOptions(text)).toBeNull()
  })
})

describe('blockedReason', () => {
  it('takes the latest blocked event, payload as object or JSON string', () => {
    const task = {
      events: [
        { kind: 'blocked', payload: { reason: 'old' }, created_at: 1 },
        { kind: 'unblocked', created_at: 2 },
        { kind: 'blocked', payload: JSON.stringify({ reason: 'new' }), created_at: 3 },
        { kind: 'heartbeat', created_at: 4 }
      ]
    }
    expect(blockedReason(task)).toEqual({ reason: 'new', at: 3 })
  })

  it('survives junk', () => {
    expect(blockedReason(null)).toEqual({ reason: '', at: 0 })
    expect(blockedReason({ events: [{ kind: 'blocked', payload: '{bad', created_at: 'x' }] })).toEqual({ reason: '', at: 0 })
  })
})

function api(over: Record<string, jest.Mock> = {}) {
  return {
    kanbanBoards: jest.fn(async () => ({ boards: [{ slug: 'main' }, { slug: '../evil' }, { slug: 'ops' }] })),
    kanbanBoard: jest.fn(async (board: string) =>
      board === 'main'
        ? {
            columns: [
              { name: 'ready', tasks: [{ id: 't_r', block_kind: 'needs_input' }] },
              {
                name: 'blocked',
                tasks: [
                  { id: 't_new', title: 'New', assignee: 'linus', block_kind: 'needs_input', created_at: 50 },
                  { id: 't_dep', block_kind: 'dependency' },
                  { id: 'bad id!', block_kind: 'needs_input' }
                ]
              }
            ]
          }
        : { columns: [{ name: 'blocked', tasks: [{ id: 't_old', title: 'Old', block_kind: 'needs_input', created_at: 5 }] }] }
    ),
    kanbanTask: jest.fn(async (_b: string, id: string) => {
      if (id === 't_old') throw new Error('500')
      return { task: { status: 'blocked' }, events: [{ kind: 'blocked', payload: { reason: OPTIONS }, created_at: 100 }] }
    }),
    kanbanComment: jest.fn(async () => ({})),
    kanbanUnblock: jest.fn(async () => ({})),
    ...over
  }
}

describe('listNeedsInput', () => {
  it('blocked + needs_input only, valid ids only, oldest first, reason optional', async () => {
    const a = api()
    const items = await listNeedsInput(a)
    expect(a.kanbanBoard).toHaveBeenCalledTimes(2)
    expect(items.map((i) => [i.board, i.taskId, i.blockedAt])).toEqual([
      ['ops', 't_old', 5],
      ['main', 't_new', 100]
    ])
    expect(items[0]).toMatchObject({ reason: '', options: null, title: 'Old' })
    expect(items[1]).toMatchObject({ assignee: 'linus', options: { recommended: 'B' } })
  })

  it('caps the per-card fetches', async () => {
    const many = Array.from({ length: MAX_ITEMS + 10 }, (_, i) => ({ id: `t_${i}`, block_kind: 'needs_input' }))
    const a = api({ kanbanBoards: jest.fn(async () => ({ boards: [{ slug: 'b' }] })), kanbanBoard: jest.fn(async () => ({ columns: [{ name: 'blocked', tasks: many }] })) })
    expect(await listNeedsInput(a)).toHaveLength(MAX_ITEMS)
    expect(a.kanbanTask).toHaveBeenCalledTimes(MAX_ITEMS)
  })
})

describe('decisionComment (AC-25)', () => {
  it('names the owner and UTC time; a label cannot break the format', () => {
    const at = new Date(Date.UTC(2026, 9, 30, 7, 5, 9, 123))
    expect(decisionComment('Kuda (Pixel)', at, 'B: SQLite')).toBe('Decision via HQ (Kuda  Pixel, 2026-10-30 07:05:09Z): B: SQLite')
    expect(decisionComment('\n', at, 'x')).toBe('Decision via HQ (HQ phone, 2026-10-30 07:05:09Z): x')
  })
})

describe('answerNeedsInput', () => {
  const item = { board: 'main', taskId: 't_new' }
  const at = () => new Date(Date.UTC(2026, 0, 1))

  it('checks, comments, unblocks', async () => {
    const a = api()
    const progress = { commented: false }
    expect(await answerNeedsInput(a, item, '  B  ', 'Kuda', progress, at)).toEqual({ status: 'delivered' })
    expect(a.kanbanComment).toHaveBeenCalledWith('main', 't_new', 'Decision via HQ (Kuda, 2026-01-01 00:00:00Z): B', 'hq')
    expect(a.kanbanUnblock).toHaveBeenCalledWith('main', 't_new')
  })

  it('no longer blocked = superseded, nothing posted (AC-27)', async () => {
    const a = api({ kanbanTask: jest.fn(async () => ({ task: { status: 'ready' } })) })
    expect(await answerNeedsInput(a, item, 'B', 'K', { commented: false }, at)).toEqual({ status: 'superseded', now: 'ready' })
    expect(a.kanbanComment).not.toHaveBeenCalled()
    expect(a.kanbanUnblock).not.toHaveBeenCalled()
  })

  it('empty answer is refused before any call', async () => {
    const a = api()
    expect(await answerNeedsInput(a, item, '   ', 'K', { commented: false }, at)).toMatchObject({ status: 'failed', step: 'check' })
    expect(a.kanbanTask).not.toHaveBeenCalled()
  })

  it('comment ok + unblock failed: Retry only unblocks (never a second comment)', async () => {
    const unblock = jest.fn().mockRejectedValueOnce(new Error('502')).mockResolvedValueOnce({})
    const a = api({ kanbanUnblock: unblock })
    const progress = { commented: false }
    expect(await answerNeedsInput(a, item, 'B', 'K', progress, at)).toEqual({ status: 'failed', step: 'unblock', error: '502' })
    expect(progress.commented).toBe(true)
    expect(await answerNeedsInput(a, item, 'B', 'K', progress, at)).toEqual({ status: 'delivered' })
    expect(a.kanbanComment).toHaveBeenCalledTimes(1)
    expect(a.kanbanTask).toHaveBeenCalledTimes(1)
  })

  it('a failed comment can be retried in full', async () => {
    const a = api({ kanbanComment: jest.fn().mockRejectedValueOnce(new Error('403')).mockResolvedValueOnce({}) })
    const progress = { commented: false }
    expect(await answerNeedsInput(a, item, 'B', 'K', progress, at)).toMatchObject({ status: 'failed', step: 'comment' })
    expect(progress.commented).toBe(false)
    expect(a.kanbanUnblock).not.toHaveBeenCalled()
    expect(await answerNeedsInput(a, item, 'B', 'K', progress, at)).toEqual({ status: 'delivered' })
  })
})
