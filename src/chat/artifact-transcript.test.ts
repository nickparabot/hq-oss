/**
 * The chart block through the transcript: the reducer, the rows the chat list renders, the offline
 * copy and the encrypted cache. The point of these tests is the card's fallback rule — an old app
 * with a new connector, and a new app with an old connector, both end up with readable numbers.
 */
import { chartFallback, parseChartArtifact } from './artifact'
import { displayRows } from './display'
import { offlineItems } from './session'
import { boundedTranscriptCache } from './transcript-cache'
import {
  applyEvent,
  emptyTranscript,
  fromSnapshot,
  type ArtifactItem,
  type ChatEvent,
  type ToolItem,
  type TranscriptState
} from './transcript'

const S = 'live-1'
const ev = (type: string, payload: unknown = {}): ChatEvent => ({ type, payload, session_id: S })
const run = (events: ChatEvent[], from: TranscriptState = emptyTranscript()) => events.reduce(applyEvent, from)

const ARGS = {
  title: 'Tester feedback',
  subtitle: '80 respondents, 3 attributes',
  unit: '%',
  yLabel: '% of respondents',
  x: ['Speed', 'Reliability', 'Support'],
  series: [{ label: 'Matters most', values: [62, 24, 14] }],
  annotations: [{ x: 0, text: 'Speed is the top answer' }]
}
const TEXT = 'Tester feedback — 80 respondents, 3 attributes\nMatters most: Speed 62% · Reliability 24% · Support 14%\nNote: Speed is the top answer'

describe('the chart block in the reducer', () => {
  it('turns a hq_chart call into a block, not a tool row', () => {
    const s = run([ev('message.delta', { text: 'Here is the split:' }), ev('tool.start', { tool_id: 't1', name: 'hq_chart', args: ARGS })])
    expect(s.items).toHaveLength(2)
    expect(s.items[0]).toMatchObject({ kind: 'assistant', text: 'Here is the split:', streaming: false })
    expect(s.items[1]).toMatchObject({ kind: 'artifact', id: 't1', status: 'running' })
    expect((s.items[1] as ArtifactItem).artifact.spec.series[0].values).toEqual([62, 24, 14])
  })

  it('takes the connector’s text rendering on completion (the numbers panel)', () => {
    const s = run([
      ev('tool.start', { tool_id: 't1', name: 'hq_chart', args: ARGS }),
      ev('tool.complete', { tool_id: 't1', name: 'hq_chart', args: ARGS, result_text: TEXT, duration_s: 0.1 })
    ])
    expect(s.items).toHaveLength(1)
    expect(s.items[0]).toMatchObject({ kind: 'artifact', id: 't1', status: 'done', fallback: TEXT })
  })

  it('paints a block that arrives complete (replay gap, no tool.start)', () => {
    const s = run([ev('tool.complete', { tool_id: 't9', name: 'hq_chart', args: ARGS, result_text: TEXT })])
    expect(s.items[0]).toMatchObject({ kind: 'artifact', id: 't9', status: 'done', fallback: TEXT })
  })

  it('keeps the ordinary tool row when the spec does not fit the block (old app, same text)', () => {
    const s = run([ev('tool.start', { tool_id: 't1', name: 'hq_chart', args: { title: '', x: [], series: [] } })])
    expect(s.items[0]).toMatchObject({ kind: 'tool', name: 'hq_chart', status: 'running' })
    expect((s.items[0] as ToolItem).summary).toBe('Chart')
  })

  it('shows the text, never bars, when the box refused a spec the phone had drawn', () => {
    const s = run([
      ev('tool.start', { tool_id: 't1', name: 'hq_chart', args: ARGS }),
      ev('tool.complete', { tool_id: 't1', name: 'hq_chart', args: ARGS, summary: 'error: bad_series', result: { ok: false, error: 'bad_series' } })
    ])
    expect(s.items[0]).toMatchObject({ kind: 'artifact', id: 't1', status: 'error' })
    expect((s.items[0] as ArtifactItem).fallback).toBeUndefined()
  })

  it('marks a block the turn never finished as failed, like a tool row', () => {
    const s = run([ev('tool.start', { tool_id: 't1', name: 'hq_chart', args: ARGS }), ev('message.complete', { status: 'interrupted' })])
    expect(s.items[0]).toMatchObject({ kind: 'artifact', status: 'error' })
  })

  it('leaves every other tool alone', () => {
    const s = run([ev('tool.start', { tool_id: 't1', name: 'terminal', args: { command: 'ls' } })])
    expect(s.items[0]).toMatchObject({ kind: 'tool', name: 'terminal', summary: 'ls' })
  })
})

describe('a chart from stored history (no socket at all)', () => {
  it('rebuilds the block from the tool message’s own arguments', () => {
    const s = fromSnapshot({
      messages: [
        { role: 'user', text: 'chart it', row_id: 1 },
        { role: 'tool', name: 'hq_chart', args: ARGS, text: TEXT, tool_call_id: 'call_1', row_id: 2 },
        { role: 'assistant', text: 'Speed leads.', row_id: 3 }
      ]
    })
    expect(s.items.map((i) => i.kind)).toEqual(['user', 'artifact', 'assistant'])
    expect(s.items[1]).toMatchObject({ kind: 'artifact', id: 'call_1', status: 'done', fallback: TEXT })
    expect(chartFallback((s.items[1] as ArtifactItem).artifact)).toBe(TEXT)
  })

  it('falls back to the tool row when history has no usable arguments', () => {
    const s = fromSnapshot({ messages: [{ role: 'tool', name: 'hq_chart', context: 'Tester feedback', row_id: 2 }] })
    expect(s.items[0]).toMatchObject({ kind: 'tool', name: 'hq_chart' })
  })
})

describe('the rows the chat list renders', () => {
  it('gives the block its own row, outside the activity group', () => {
    const s = run([
      ev('tool.start', { tool_id: 't0', name: 'terminal', args: { command: 'curl stats' } }),
      ev('tool.start', { tool_id: 't1', name: 'hq_chart', args: ARGS }),
      ev('tool.start', { tool_id: 't2', name: 'read_file', args: { path: 'a.csv' } })
    ])
    const rows = displayRows(s.items)
    expect(rows.map((r) => r.kind)).toEqual(['activity', 'artifact', 'activity'])
    expect(rows[1].id).toBe('t1')
  })
})

describe('offline: the block survives the cache', () => {
  it('is kept by the offline filter, while tool output is not', () => {
    const s = run([
      ev('message.delta', { text: 'answer' }),
      ev('tool.start', { tool_id: 't0', name: 'terminal', args: { command: 'ls' } }),
      ev('tool.start', { tool_id: 't1', name: 'hq_chart', args: ARGS }),
      ev('tool.complete', { tool_id: 't1', name: 'hq_chart', args: ARGS, result_text: TEXT })
    ])
    const kept = offlineItems(s.items)
    expect(kept.map((i) => i.kind)).toEqual(['assistant', 'artifact'])
    expect((kept[1] as ArtifactItem).artifact.spec.title).toBe('Tester feedback')
  })

  it('round-trips through the encrypted cache and re-renders its text', async () => {
    const store = new Map<string, unknown>()
    const cache = boundedTranscriptCache(
      {
        get: async (_b, name) => (store.has(name) ? (store.get(name) as never) : null),
        set: async (_b, name, value) => void store.set(name, value),
        remove: async (_b, name) => void store.delete(name)
      },
      'backend-1',
      offlineItems,
      () => 1_000
    )
    const s = run([ev('tool.start', { tool_id: 't1', name: 'hq_chart', args: ARGS })])
    await cache.save('sess-1', s.items)
    const loaded = await cache.load('sess-1')
    const item = loaded?.items[0] as ArtifactItem
    expect(item.kind).toBe('artifact')
    // The box never answered before the app went offline: the phone renders the same text itself.
    expect(item.fallback).toBeUndefined()
    expect(chartFallback(parseChartArtifact({ v: 1, kind: 'chart', spec: item.artifact.spec })!)).toBe(TEXT)
  })
})
