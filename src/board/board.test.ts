import fs from 'node:fs'
import path from 'node:path'

import { API, DeviceClient } from '../backends/client'
import {
  age,
  byAssignee,
  byStatus,
  commentBody,
  failedSince,
  loadStuck,
  MAX_CARDS,
  parseBoard,
  parseBoards,
  parseLog,
  parseTask,
  postComment,
  STUCK_FETCH_BUDGET,
  unblockBody,
  unblockWithComment
} from './board'

const NOW = 1_800_000_000
const DAY = 86_400

function task(id: string, status: string, over: Record<string, unknown> = {}) {
  return { id, title: `Card ${id}`, status, assignee: 'linus', priority: 0, created_at: NOW - 10 * DAY, started_at: null, completed_at: null, block_kind: null, link_counts: { parents: 0, children: 0 }, comment_count: 0, progress: null, latest_summary: null, consecutive_failures: 0, ...over }
}

function board(cols: Record<string, unknown[]>) {
  const order = ['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done']
  return { columns: order.map((name) => ({ name, tasks: cols[name] ?? [] })), now: NOW, assignees: [], tenants: [], latest_event_id: 1 }
}

describe('parseBoards / parseBoard', () => {
  it('keeps valid slugs, marks the current board, drops archived and junk', () => {
    const boards = parseBoards({
      current: 'muchiround',
      boards: [
        { slug: 'default', name: 'Default', total: 3, counts: { todo: 3 } },
        { slug: 'muchiround', name: 'Muchiround', total: 9, counts: { blocked: 2, done: 7 } },
        { slug: '../etc', name: 'x' },
        { slug: 'old', archived: true }
      ]
    })
    expect(boards.map((b) => b.slug)).toEqual(['default', 'muchiround'])
    expect(boards[1]).toMatchObject({ current: true, counts: { blocked: 2, done: 7 } })
  })

  it('columns come out in workflow order, bad ids are dropped, strings are capped', () => {
    const raw = board({ done: [task('t_2', 'done')], todo: [task('t_1', 'todo', { title: 'x'.repeat(5000) }), task('bad id!', 'todo')] })
    const b = parseBoard({ ...raw, columns: [...raw.columns].reverse() })
    expect(b.columns.map((c) => c.name)).toEqual(['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done'])
    expect(b.total).toBe(2)
    expect(b.columns[1].cards[0].title.length).toBe(300)
  })

  it(`stops at ${MAX_CARDS} cards and says so`, () => {
    const many = Array.from({ length: MAX_CARDS + 5 }, (_, i) => task(`t_${i}`, 'done'))
    const b = parseBoard(board({ done: many }))
    expect(b.total).toBe(MAX_CARDS)
    expect(b.truncated).toBe(true)
  })
})

describe('views (AC-46)', () => {
  const b = parseBoard(
    board({
      todo: [task('t_1', 'todo', { assignee: 'nick' })],
      running: [task('t_2', 'running')],
      blocked: [task('t_3', 'blocked', { block_kind: 'needs_input' })],
      done: [task('t_4', 'done'), task('t_5', 'done', { assignee: '' })],
      review: [task('t_6', 'review', { assignee: '' })]
    })
  )

  it('By status: non-empty columns in order, Done collapsed', () => {
    const s = byStatus(b)
    expect(s.map((x) => [x.key, x.cards.length, x.collapsed])).toEqual([
      ['todo', 1, false],
      ['running', 1, false],
      ['blocked', 1, false],
      ['review', 1, false],
      ['done', 2, true]
    ])
  })

  it('By assignee: open cards only, busiest first, Unassigned last, cards in workflow order', () => {
    const s = byAssignee(b)
    expect(s.map((x) => x.title)).toEqual(['@linus', '@nick', 'Unassigned'])
    expect(s[0].cards.map((c) => c.id)).toEqual(['t_2', 't_3'])
    expect(s[2].cards.map((c) => c.id)).toEqual(['t_6'])
  })
})

describe('card detail (AC-48)', () => {
  const raw = {
    task: { ...task('t_9', 'blocked', { block_kind: 'dependency', body: 'line\n'.repeat(30), latest_summary: 'older' }) },
    comments: [
      { id: 1, author: 'nick', body: 'first', created_at: NOW - 100 },
      { id: 2, author: 'linus', body: '', created_at: NOW - 50 }
    ],
    events: [
      { kind: 'created', created_at: NOW - 10 * DAY },
      { kind: 'blocked', payload: { reason: 'Waiting on the relay' }, created_at: NOW - 2 * DAY },
      { kind: 'commented', created_at: NOW - DAY }
    ],
    links: { parents: ['t_1'], children: ['t_2', 't_3'] },
    link_tasks: [
      { id: 't_1', title: 'Parent', status: 'done' },
      { id: 't_2', title: 'Child', status: 'todo' }
    ],
    runs: [
      { id: 1, profile: 'linus', outcome: 'crashed', summary: null, ended_at: NOW - 3 * DAY },
      { id: 2, profile: 'linus', outcome: 'blocked', summary: 'Built the client; waiting on the relay', ended_at: NOW - 2 * DAY }
    ]
  }

  it('parses links with status, comments, the last run with a summary and the block reason', () => {
    const d = parseTask(raw)
    expect(d).not.toBeNull()
    if (!d) return
    expect(d.parentCards).toEqual([{ id: 't_1', title: 'Parent', status: 'done' }])
    expect(d.childCards).toEqual([
      { id: 't_2', title: 'Child', status: 'todo' },
      { id: 't_3', title: 't_3', status: '' }
    ])
    expect(d.commentList.map((c) => c.body)).toEqual(['first'])
    expect(d.lastRun).toMatchObject({ summary: 'Built the client; waiting on the relay', outcome: 'blocked', profile: 'linus' })
    expect(d.blockReason).toBe('Waiting on the relay')
    expect(d.blockedAt).toBe(NOW - 2 * DAY)
    expect(d.parents).toBe(1)
    expect(d.children).toBe(2)
  })

  it('falls back to the card summary when no run has one; a junk reply is null', () => {
    const d = parseTask({ ...raw, runs: [] })
    expect(d?.lastRun?.summary).toBe('older')
    expect(parseTask({ task: { id: '../../x' } })).toBeNull()
    expect(parseTask('nope')).toBeNull()
  })

  it('failedSince: the latest decisive lifecycle event, ignoring bookkeeping events', () => {
    expect(failedSince([{ kind: 'spawned', created_at: 1 }, { kind: 'crashed', created_at: 5 }, { kind: 'reclaimed', created_at: 6 }])).toBe(5)
    expect(failedSince([{ kind: 'crashed', created_at: 5 }, { kind: 'spawned', created_at: 6 }])).toBe(0)
    expect(failedSince([{ kind: 'gave_up', created_at: 9 }, { kind: 'commented', created_at: 10 }])).toBe(9)
    expect(failedSince([])).toBe(0)
  })

  it('parseLog keeps only the content fields', () => {
    expect(parseLog({ content: 'hello', exists: true, truncated: true, path: '/home/user/secret' })).toEqual({ content: 'hello', exists: true, truncated: true })
  })
})

describe('Stuck (AC-47)', () => {
  function api(details: Record<string, unknown>) {
    const calls: string[] = []
    return {
      calls,
      kanbanTask: jest.fn(async (_b: string, id: string) => {
        calls.push(id)
        if (!(id in details)) throw new Error('404')
        return details[id]
      })
    }
  }
  const ev = (kind: string, at: number) => ({ kind, created_at: at, payload: kind === 'blocked' ? { reason: 'r' } : null })

  it('blocked cards by age with block kind, and todo cards behind a parent stuck > 24 h, oldest first', async () => {
    const b = parseBoard(
      board({
        blocked: [task('t_b1', 'blocked', { block_kind: 'needs_input' }), task('t_b2', 'blocked', { block_kind: 'capability' })],
        todo: [
          task('t_c1', 'todo', { link_counts: { parents: 1, children: 0 } }),
          task('t_c2', 'todo', { link_counts: { parents: 1, children: 0 } }),
          task('t_c3', 'todo', { link_counts: { parents: 1, children: 0 } }),
          task('t_c4', 'todo')
        ],
        ready: [task('t_p3', 'ready', { consecutive_failures: 2 })],
        done: [task('t_p4', 'done')]
      })
    )
    const a = api({
      t_b1: { task: { id: 't_b1', status: 'blocked' }, events: [ev('blocked', NOW - 3 * DAY)] },
      t_b2: { task: { id: 't_b2', status: 'blocked' }, events: [ev('blocked', NOW - 3600)] },
      // c1 waits on b2 (blocked only 1 h: not stuck yet); c2 waits on p3 (crashed 2 days ago); c3 on b1.
      t_c1: { task: { id: 't_c1', status: 'todo' }, links: { parents: ['t_b2'], children: [] }, link_tasks: [{ id: 't_b2', title: 'B2', status: 'blocked' }] },
      t_c2: { task: { id: 't_c2', status: 'todo' }, links: { parents: ['t_p3'], children: [] }, link_tasks: [{ id: 't_p3', title: 'P3', status: 'ready' }] },
      t_c3: { task: { id: 't_c3', status: 'todo' }, links: { parents: ['t_b1'], children: [] }, link_tasks: [{ id: 't_b1', title: 'B1', status: 'blocked' }] },
      t_p3: { task: { id: 't_p3', status: 'ready' }, events: [ev('spawned', NOW - 2 * DAY - 10), ev('crashed', NOW - 2 * DAY)] }
    })
    const { items, partial } = await loadStuck(a, 'muchiround', b)
    expect(partial).toBe(false)
    expect(items.map((i) => [i.card.id, i.why, i.label])).toEqual([
      ['t_b1', 'blocked', 'Needs input'],
      ['t_c3', 'parent', 'Parent blocked'],
      ['t_c2', 'parent', 'Parent crashed'],
      ['t_b2', 'blocked', 'Hard blocker']
    ])
    expect(items[2].parent).toMatchObject({ id: 't_p3', title: 'Card t_p3' })
    // Each card read once (b1 is both a blocked card and a parent); c4 has no parents: never read.
    expect(a.calls.filter((x) => x === 't_b1')).toHaveLength(1)
    expect(a.calls).not.toContain('t_c4')
  })

  it('stops at the fetch budget and reports a partial view', async () => {
    const many = Array.from({ length: STUCK_FETCH_BUDGET + 10 }, (_, i) => task(`t_${i}`, 'blocked', { block_kind: 'transient', started_at: NOW - i }))
    const a = api({})
    const { items, partial } = await loadStuck(a, '', parseBoard(board({ blocked: many })))
    expect(a.calls).toHaveLength(STUCK_FETCH_BUDGET)
    expect(partial).toBe(true)
    // Unread cards still list, aged from what the board row knows.
    expect(items).toHaveLength(STUCK_FETCH_BUDGET + 10)
  })
})

describe('writes (AC-49)', () => {
  const at = new Date(Date.UTC(2026, 9, 30, 9, 15, 0))

  it('comments are signed with the phone label; needs_input unblocks keep the AC-25 line', () => {
    expect(commentBody('Kuda S26', 'looks good')).toBe('looks good\n\n— via HQ (Kuda S26)')
    expect(unblockBody('Kuda (S26)\n', at, 'B', 'needs_input')).toBe('Decision via HQ (Kuda  S26, 2026-10-30 09:15:00Z): B')
    expect(unblockBody('Kuda S26', at, 'relay is up', 'dependency')).toBe('Unblocked via HQ (Kuda S26, 2026-10-30 09:15:00Z): relay is up')
  })

  function writeApi(status = 'blocked', blockKind = 'dependency') {
    return {
      kanbanTask: jest.fn(async () => ({ task: { id: 't_1', status, block_kind: blockKind } })),
      kanbanComment: jest.fn(async () => ({ ok: true })),
      kanbanUnblock: jest.fn(async () => ({ task: {} }))
    }
  }

  it('unblock: check, comment, then unblock', async () => {
    const api = writeApi()
    const r = await unblockWithComment(api, 'muchiround', 't_1', ' relay is up ', 'Kuda S26', { commented: false }, () => at)
    expect(r).toEqual({ status: 'done' })
    expect(api.kanbanComment).toHaveBeenCalledWith('muchiround', 't_1', 'Unblocked via HQ (Kuda S26, 2026-10-30 09:15:00Z): relay is up', 'hq')
    expect(api.kanbanUnblock).toHaveBeenCalledWith('muchiround', 't_1')
  })

  it('a comment is required, and nothing is posted on a card someone already unblocked', async () => {
    const api = writeApi('ready')
    expect(await unblockWithComment(api, 'b', 't_1', '   ', 'x', { commented: false })).toMatchObject({ status: 'failed', step: 'check' })
    expect(await unblockWithComment(api, 'b', 't_1', 'ok', 'x', { commented: false })).toEqual({ status: 'superseded', now: 'ready' })
    expect(api.kanbanComment).not.toHaveBeenCalled()
    expect(api.kanbanUnblock).not.toHaveBeenCalled()
  })

  it('Retry after a failed unblock does not post the comment twice', async () => {
    const api = writeApi()
    api.kanbanUnblock.mockRejectedValueOnce(new Error('HTTP 502'))
    const progress = { commented: false }
    expect(await unblockWithComment(api, 'b', 't_1', 'go', 'x', progress)).toMatchObject({ status: 'failed', step: 'unblock' })
    expect(await unblockWithComment(api, 'b', 't_1', 'go', 'x', progress)).toEqual({ status: 'done' })
    expect(api.kanbanComment).toHaveBeenCalledTimes(1)
    expect(api.kanbanUnblock).toHaveBeenCalledTimes(2)
  })

  it('postComment refuses an empty comment and reports a failed one', async () => {
    const api = { kanbanComment: jest.fn(async () => ({ ok: true })) }
    expect(await postComment(api, 'b', 't_1', '  ', 'x')).toMatchObject({ status: 'failed' })
    api.kanbanComment.mockRejectedValueOnce(new Error('HTTP 404'))
    expect(await postComment(api, 'b', 't_1', 'hi', 'x')).toEqual({ status: 'failed', step: 'comment', error: 'HTTP 404' })
  })

  it('age text', () => {
    expect(age(NOW - 30, NOW)).toBe('just now')
    expect(age(NOW - 3 * 3600, NOW)).toBe('3 hours')
    expect(age(NOW - 3 * DAY, NOW)).toBe('3 days')
    expect(age(0, NOW)).toBe('')
  })
})

describe('AC-50: the app has no way to create, assign, archive, link or re-prioritise a card', () => {
  const ROOT = path.resolve(__dirname, '../..')

  it('the device client exposes only the read, comment and unblock Kanban calls', () => {
    const kanban = Object.getOwnPropertyNames(DeviceClient.prototype).filter((n) => n.toLowerCase().includes('kanban'))
    expect(kanban.sort()).toEqual(['kanbanBoard', 'kanbanBoards', 'kanbanComment', 'kanbanLog', 'kanbanTask', 'kanbanUnblock'])
  })

  it('the only PATCH body the client can send is {status: "ready"} (unblock)', async () => {
    const sent: { method: string; url: string; body?: string }[] = []
    const keys = { sign: async () => 'A'.repeat(86), randomBytes: () => 'r'.repeat(22) } as never
    const c = new DeviceClient({ id: 'x', origin: 'https://hq.test', deviceId: 'd_1' }, {
      keys,
      fetch: async (url, init) => {
        sent.push({ method: init.method, url, body: init.body })
        return { ok: true, status: 200, text: async () => '{}' }
      }
    })
    await c.kanbanUnblock('b', 't_1')
    expect(sent).toEqual([{ method: 'PATCH', url: 'https://hq.test/api/plugins/kanban/tasks/t_1?board=b', body: '{"status":"ready"}' }])
  })

  it('no app or src file calls a Kanban write route other than comments and the unblock PATCH', () => {
    const files: string[] = []
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name)
        if (e.isDirectory()) {
          if (!['node_modules', 'hermes'].includes(e.name)) walk(f)
        } else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) files.push(f)
      }
    }
    walk(path.join(ROOT, 'src'))
    walk(path.join(ROOT, 'app'))
    // Every Kanban path the code builds, after `${API.kanban}` or a literal /api/plugins/kanban.
    const uses: string[] = []
    for (const f of files) {
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/(?:\$\{API\.kanban\}|\/api\/plugins\/kanban)([^'`"\s]*)/g)) uses.push(m[1])
    }
    const allowed = /^(?:|\/board\$\{boardQuery\(board\)\}|\/boards|\/tasks\/\$\{kanbanId\(taskId\)\}(?:\/comments|\/log)?(?:\$\{boardQuery\(board\)\}|\$\{q\})?)$/
    expect(uses.length).toBeGreaterThan(0)
    expect(uses.filter((u) => !allowed.test(u))).toEqual([])
    expect(API.kanban).toBe('/api/plugins/kanban')
  })
})
