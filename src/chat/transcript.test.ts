/**
 * @jest-environment node
 */
import {
  addNotice,
  addUserMessage,
  applyEvent,
  autonomyFrom,
  clip,
  emptyTranscript,
  fromSnapshot,
  markUserSent,
  PAGE_SIZE,
  parseTodos,
  RESULT_CLIP,
  visibleWindow,
  type AssistantItem,
  type ChatEvent,
  type ToolItem,
  type TranscriptState,
  type UserItem
} from './transcript'

const S = 'live-1'
const ev = (type: string, payload: unknown = {}, seq?: number): ChatEvent => ({ type, payload, session_id: S, seq })
const run = (events: ChatEvent[], from: TranscriptState = emptyTranscript()) => events.reduce(applyEvent, from)

describe('transcript reducer (AC-15/16/17)', () => {
  it('streams deltas into one assistant bubble and ends it on message.complete', () => {
    const s = run([ev('message.start'), ev('message.delta', { text: 'Hel' }), ev('message.delta', { text: 'lo' })])
    expect(s.running).toBe(true)
    expect(s.items).toHaveLength(1)
    expect(s.items[0]).toMatchObject({ kind: 'assistant', text: 'Hello', streaming: true })

    const done = applyEvent(s, ev('message.complete', { text: 'Hello', usage: { context_percent: 12, context_max: 200000 } }))
    expect(done.running).toBe(false)
    expect(done.items[0]).toMatchObject({ kind: 'assistant', text: 'Hello', streaming: false, end: 'complete' })
    expect(done.usage).toMatchObject({ contextPercent: 12, contextMax: 200000 })
  })

  it('returns the same object for unknown and empty events (forward-compatible, no re-render)', () => {
    const s = emptyTranscript()
    expect(applyEvent(s, ev('some.future.event', { x: 1 }))).toBe(s)
    expect(applyEvent(s, ev('message.delta', { text: '' }))).toBe(s)
    expect(applyEvent(s, ev('session.title', { title: '' }))).toBe(s)
  })

  it('paints the final text when no deltas arrived (non-streaming provider / replay gap)', () => {
    const s = run([ev('message.start'), ev('message.complete', { text: 'Final answer' })])
    expect(s.items).toHaveLength(1)
    expect((s.items[0] as AssistantItem).text).toBe('Final answer')
  })

  it('extends a truncated streamed text with the longer final text', () => {
    const s = run([ev('message.delta', { text: 'Partial' }), ev('message.complete', { text: 'Partial and the rest' })])
    expect((s.items[0] as AssistantItem).text).toBe('Partial and the rest')
  })

  it('collects reasoning separately and keeps it collapsed-able', () => {
    const s = run([ev('reasoning.delta', { text: 'think ' }), ev('reasoning.delta', { text: 'more' }), ev('message.delta', { text: 'Answer' })])
    expect(s.items[0]).toMatchObject({ kind: 'assistant', reasoning: 'think more', text: 'Answer' })
  })

  // QA (A3c, real dashboard): thinking.delta is the spinner/wait-notice line, not reasoning.
  it('shows thinking.delta as the status line, replaced per frame and cleared by "", never as reasoning', () => {
    let s = run([ev('message.start'), ev('thinking.delta', { text: '◉_◉ reflecting...' })])
    expect(s.status).toBe('◉_◉ reflecting...')
    s = applyEvent(s, ev('thinking.delta', { text: '(¬‿¬) pondering...' }))
    expect(s.status).toBe('(¬‿¬) pondering...')
    s = applyEvent(s, ev('thinking.delta', { text: '' }))
    expect(s.status).toBe('')
    s = run([ev('message.delta', { text: 'Hi' }), ev('message.complete', { text: 'Hi' })], s)
    expect(s.items[0]).toMatchObject({ kind: 'assistant', text: 'Hi', reasoning: '' })
  })

  // QA (A3c): the agent relays a plain answer through reasoning.available (_relay_thinking).
  it('drops a reasoning.available that only repeats the answer, before or after the deltas', () => {
    const after = run([
      ev('message.start'),
      ev('message.delta', { text: 'stub reply #7: probe' }),
      ev('reasoning.available', { text: 'stub reply #7: probe' }),
      ev('message.complete', { text: 'stub reply #7: probe' })
    ])
    expect(after.items[0]).toMatchObject({ kind: 'assistant', text: 'stub reply #7: probe', reasoning: '' })
    const before = run([ev('message.start'), ev('reasoning.available', { text: 'A long answer' }), ev('message.complete', { text: 'A long answer that continues' })])
    expect(before.items[0]).toMatchObject({ kind: 'assistant', text: 'A long answer that continues', reasoning: '' })
    const real = run([ev('message.start'), ev('reasoning.available', { text: 'I should check the logs' }), ev('message.complete', { text: 'Done.' })])
    expect(real.items[0]).toMatchObject({ kind: 'assistant', text: 'Done.', reasoning: 'I should check the logs' })
  })

  it('renders tool calls as rows that complete with a clipped result and seal the bubble before them', () => {
    const s = run([
      ev('message.delta', { text: 'Let me check.' }),
      ev('tool.generating', { name: 'terminal' }),
      ev('tool.start', { tool_id: 't1', name: 'terminal', args: { command: 'ls -la /srv' } })
    ])
    expect(s.status).toBe('')
    expect(s.items.map((i) => i.kind)).toEqual(['assistant', 'tool'])
    expect((s.items[0] as AssistantItem).streaming).toBe(false)
    const tool = s.items[1] as ToolItem
    expect(tool).toMatchObject({ id: 't1', status: 'running', summary: 'ls -la /srv' })

    const big = 'x'.repeat(RESULT_CLIP + 50)
    const done = applyEvent(s, ev('tool.complete', { tool_id: 't1', name: 'terminal', result: big, duration_s: 1.5 }))
    const t2 = done.items[1] as ToolItem
    expect(t2.status).toBe('done')
    expect(t2.durationS).toBe(1.5)
    expect(t2.result).toContain('50 more characters on the backend')
    expect(t2.result!.length).toBeLessThan(big.length)

    // Text after the tool starts a new bubble below it.
    const after = applyEvent(done, ev('message.delta', { text: 'Found it.' }))
    expect(after.items.map((i) => i.kind)).toEqual(['assistant', 'tool', 'assistant'])
  })

  it('drops an empty streaming bubble when a tool starts first', () => {
    const s = run([ev('message.start'), ev('tool.start', { tool_id: 't1', name: 'read_file', args: { path: '/a' } })])
    expect(s.items.map((i) => i.kind)).toEqual(['tool'])
  })

  it('marks a tool as error from an "Error…" summary and tolerates tool.complete without tool.start', () => {
    const s = run([ev('tool.complete', { tool_id: 'x', name: 'web_search', summary: 'Error: timed out' })])
    expect(s.items[0]).toMatchObject({ kind: 'tool', id: 'x', status: 'error' })
  })

  // QA (A3c): a command the approval gate blocked has no failure summary, only the result object.
  it('marks a tool as error when its result carries an error or a blocked/denied status', () => {
    const blocked = { output: '', exit_code: -1, error: 'BLOCKED: Command flagged as dangerous', status: 'blocked' }
    const s = run([ev('tool.start', { tool_id: 'b', name: 'terminal' }), ev('tool.complete', { tool_id: 'b', name: 'terminal', result: blocked })])
    expect(s.items[0]).toMatchObject({ kind: 'tool', id: 'b', status: 'error' })
    const denied = run([ev('tool.complete', { tool_id: 'd', name: 'terminal', result: { output: '', status: 'denied' } })])
    expect(denied.items[0]).toMatchObject({ status: 'error' })
    const ok = run([ev('tool.complete', { tool_id: 'o', name: 'terminal', result: { output: 'hi', exit_code: 0, error: null } })])
    expect(ok.items[0]).toMatchObject({ status: 'done' })
    const text = run([ev('tool.complete', { tool_id: 't', name: 'read_file', result: 'error: is just file content here' })])
    expect(text.items[0]).toMatchObject({ status: 'done' })
  })

  it('shows Stopped (interrupted) and fails running tools on interrupt (AC-17)', () => {
    const s = run([ev('message.start'), ev('tool.start', { tool_id: 't1', name: 'terminal' }), ev('message.complete', { status: 'interrupted' })])
    expect(s.running).toBe(false)
    const last = s.items[s.items.length - 1] as AssistantItem
    expect(last).toMatchObject({ kind: 'assistant', end: 'interrupted', streaming: false })
    expect((s.items.find((i) => i.kind === 'tool') as ToolItem).status).toBe('error')
  })

  it('records an error end with the failure reason', () => {
    const s = run([ev('message.delta', { text: 'a' }), ev('message.complete', { status: 'error', error: 'rate limited' })])
    expect(s.items[0]).toMatchObject({ end: 'error', error: 'rate limited' })
  })

  it('appends backend errors as notices', () => {
    const s = run([ev('error', { message: 'boom' }), ev('error', {})])
    expect(s.items).toEqual([expect.objectContaining({ kind: 'notice', tone: 'error', text: 'boom' }), expect.objectContaining({ text: 'The backend reported an error.' })])
  })

  it('tracks title, info, usage, status, todos and subagents', () => {
    const s = run([
      ev('session.title', { title: 'Fix the deploy' }),
      ev('session.info', { model: 'opus', running: true, usage: { context_used: 10 } }),
      ev('status.update', { text: 'Compressing…' }),
      ev('todo.updated', { todos: [{ id: 'a', content: 'one', status: 'in_progress' }, { content: 'two', status: 'weird' }, { status: 'pending' }] }),
      ev('subagent.start', { subagent_id: 's1', goal: 'research' }),
      ev('subagent.tool', { subagent_id: 's1', tool_name: 'web_search' }),
      ev('subagent.start', { subagent_id: 's2' })
    ])
    expect(s).toMatchObject({ title: 'Fix the deploy', model: 'opus', running: true, status: 'Compressing…' })
    expect(s.usage.contextUsed).toBe(10)
    expect(s.todos).toEqual([
      { id: 'a', content: 'one', status: 'in_progress' },
      { id: '1', content: 'two', status: 'pending' }
    ])
    expect(s.subagents).toHaveLength(2)
    expect(s.subagents[0]).toMatchObject({ id: 's1', goal: 'research', tool: 'web_search', status: 'running' })
    const done = applyEvent(s, ev('subagent.complete', { subagent_id: 's1' }))
    expect(done.subagents.map((x) => x.id)).toEqual(['s2'])
  })

  it('takes todos from a todo tool.complete', () => {
    const s = run([ev('tool.complete', { tool_id: 't', name: 'todo', todos: [{ content: 'ship', status: 'completed' }] })])
    expect(s.todos).toEqual([{ id: '0', content: 'ship', status: 'completed' }])
  })
})

describe('optimistic user messages', () => {
  it('adds a sending bubble, then clears sending on success', () => {
    const { state, id } = addUserMessage(emptyTranscript(), 'hi')
    expect(state.running).toBe(true)
    expect(state.items[0]).toMatchObject({ kind: 'user', text: 'hi', sending: true })
    const ok = markUserSent(state, id, true)
    expect((ok.items[0] as UserItem).sending).toBe(false)
    expect(ok.items).toHaveLength(1)
  })

  it('adds a "Not sent" notice and stops running on failure', () => {
    const { state, id } = addUserMessage(emptyTranscript(), 'hi')
    const bad = markUserSent(state, id, false, 'socket closed')
    expect(bad.running).toBe(false)
    expect(bad.items[1]).toMatchObject({ kind: 'notice', tone: 'error', text: 'Not sent: socket closed' })
  })

  it('steers keep the running flag and are tagged', () => {
    const base = { ...emptyTranscript(), running: false }
    const { state } = addUserMessage(base, 'go left', { steer: true })
    expect(state.running).toBe(false)
    expect(state.items[0]).toMatchObject({ steer: true, sending: false })
  })

  it('addNotice appends', () => {
    expect(addNotice(emptyTranscript(), 'hello').items[0]).toMatchObject({ kind: 'notice', tone: 'info', text: 'hello' })
  })
})

describe('fromSnapshot (resume, AC-20/AC-58)', () => {
  it('rebuilds stored history with stable row ids and skips empty rows', () => {
    const s = fromSnapshot({
      messages: [
        { role: 'user', text: 'q', row_id: 1 },
        { role: 'assistant', text: '', reasoning: '', row_id: 2 },
        { role: 'tool', name: 'terminal', args: { command: 'pwd' }, tool_call_id: 'tc1', row_id: 3 },
        { role: 'assistant', text: 'a', row_id: 4 },
        { role: 'user', text: 'steer this', display_kind: 'steer', row_id: 5 },
        { role: 'system', text: 'compressed', row_id: 6 }
      ],
      info: { title: 'T', model: 'm' },
      queued: { user: 'next please' },
      todo_state: { todos: [{ content: 'x' }] }
    })
    expect(s.items.map((i) => `${i.kind}:${i.id}`)).toEqual(['user:r1', 'tool:tc1', 'assistant:r4', 'user:r5', 'notice:r6'])
    expect(s.items[3]).toMatchObject({ steer: true })
    expect(s).toMatchObject({ title: 'T', model: 'm', running: false, serverQueued: 'next please' })
    expect(s.todos).toHaveLength(1)
  })

  it('adds the in-flight turn (user, corrections, partial assistant) while running', () => {
    const s = fromSnapshot({
      messages: [{ role: 'user', text: 'earlier', row_id: 1 }],
      running: true,
      inflight: { user: 'now', assistant: 'half', corrections: ['and also'], streaming: true }
    })
    expect(s.running).toBe(true)
    expect(s.items.map((i) => i.kind)).toEqual(['user', 'user', 'user', 'assistant'])
    expect(s.items[2]).toMatchObject({ text: 'and also', steer: true })
    expect(s.items[3]).toMatchObject({ text: 'half', streaming: true })
  })

  it('does not duplicate the in-flight user message already in history', () => {
    const s = fromSnapshot({ messages: [{ role: 'user', text: 'now', row_id: 1 }], running: true, inflight: { user: 'now', assistant: '' } })
    expect(s.items.filter((i) => i.kind === 'user')).toHaveLength(1)
  })

  it('keeps previous title/model/subagents only where the snapshot is silent', () => {
    const prev = { ...emptyTranscript(), title: 'old', model: 'mm', subagents: [{ id: 's', goal: 'g', status: 'running', startedAt: 1 }] }
    expect(fromSnapshot({ running: true }, prev)).toMatchObject({ title: 'old', model: 'mm', subagents: prev.subagents })
    expect(fromSnapshot({ running: false }, prev).subagents).toEqual([])
  })

  it('tolerates null fields from older gateways', () => {
    expect(fromSnapshot({ messages: null, info: null, inflight: null, queued: null, todo_state: null }).items).toEqual([])
  })
})

describe('helpers', () => {
  it('visibleWindow shows the tail, 30 per page (AC-59)', () => {
    const items = Array.from({ length: 75 }, (_, i) => i)
    expect(visibleWindow(items, 1)).toEqual({ items: items.slice(45), hiddenBefore: 45 })
    expect(visibleWindow(items, 2).items).toHaveLength(2 * PAGE_SIZE)
    expect(visibleWindow(items, 3)).toEqual({ items, hiddenBefore: 0 })
    expect(visibleWindow(items, 0).items).toHaveLength(PAGE_SIZE)
  })

  it('clip leaves short text alone', () => {
    expect(clip('abc')).toBe('abc')
    expect(clip('abcdef', 3)).toMatch(/^abc\n… \(3 more/)
  })

  it('parseTodos rejects non-arrays', () => {
    expect(parseTodos({})).toEqual([])
    expect(parseTodos([{ title: 't', status: 'cancelled' }])).toEqual([{ id: '0', content: 't', status: 'cancelled' }])
  })
})

describe('autonomy state (R-A3-1 banner)', () => {
  it('comes from the resume snapshot info and survives a snapshot without it', () => {
    const on = fromSnapshot({ messages: [], info: { yolo: true, approval_mode: 'OFF' } }, emptyTranscript())
    expect(on.autonomy).toEqual({ yolo: true, approvalMode: 'off' })
    expect(fromSnapshot({ messages: [], info: {} }, on).autonomy).toEqual({ yolo: true, approvalMode: 'off' })
    expect(autonomyFrom(null, on.autonomy)).toBe(on.autonomy)
    expect(autonomyFrom({ yolo: 'yes' }, on.autonomy)).toBe(on.autonomy)
  })
})
