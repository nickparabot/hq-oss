import { ChatSession, OFFLINE_MESSAGES, offlineItems, type ChatTransport, type TranscriptCache } from './session'
import type { TranscriptItem } from './transcript'

function transport(fail: boolean): ChatTransport {
  return {
    request: async (method: string) => {
      if (fail) throw new Error('offline')
      if (method === 'session.resume') return { session_id: 'live1', stored_session_id: 'st1', messages: [{ role: 'user', text: 'live hello', row_id: 1 }], info: {} }
      return {}
    },
    onAny: () => () => undefined,
    onReady: () => () => undefined
  } as unknown as ChatTransport
}

function memoryCache(): TranscriptCache & { saved: Map<string, TranscriptItem[]> } {
  const saved = new Map<string, TranscriptItem[]>()
  return {
    saved,
    load: async (id) => (saved.has(id) ? { at: 1234, items: saved.get(id) ?? [] } : null),
    save: async (id, items) => void saved.set(id, items)
  }
}

describe('offline transcripts (AC-57)', () => {
  it('keeps only finished user and assistant text, newest 50, no reasoning or tools', () => {
    const items: TranscriptItem[] = [
      { kind: 'user', id: 'u0', text: 'sending', sending: true },
      { kind: 'tool', id: 't1', name: 'terminal', status: 'done' } as unknown as TranscriptItem,
      { kind: 'assistant', id: 'a1', text: 'answer', reasoning: 'secret thoughts', streaming: false, end: 'complete' },
      { kind: 'assistant', id: 'a2', text: 'half', reasoning: '', streaming: true }
    ]
    expect(offlineItems(items)).toEqual([{ kind: 'assistant', id: 'a1', text: 'answer', reasoning: '', streaming: false, end: 'complete' }])
    const many = Array.from({ length: 80 }, (_, i): TranscriptItem => ({ kind: 'user', id: `u${i}`, text: `m${i}` }))
    const kept = offlineItems(many)
    expect(kept).toHaveLength(OFFLINE_MESSAGES)
    expect(kept[0].id).toBe('u30')
  })

  it('shows the cached copy when resume fails, and a live resume replaces and re-saves it', async () => {
    const cache = memoryCache()
    cache.saved.set('st1', [{ kind: 'user', id: 'u1', text: 'cached hello' }])
    const off = new ChatSession(transport(true), { profile: 'linus', storedId: 'st1', cache })
    await off.open()
    expect(off.current.cachedAt).toBe(1234)
    expect(off.current.loadError).toBe('')
    expect(off.current.transcript.items.map((i) => (i as { text: string }).text)).toEqual(['cached hello'])

    const on = new ChatSession(transport(false), { profile: 'linus', storedId: 'st1', cache })
    await on.open()
    expect(on.current.cachedAt).toBeNull()
    expect(on.current.transcript.items.some((i) => (i as { text?: string }).text === 'live hello')).toBe(true)
    expect(cache.saved.get('st1')?.map((i) => (i as { text: string }).text)).toEqual(['live hello'])
  })

  it('without a cached copy the error still shows', async () => {
    const s = new ChatSession(transport(true), { profile: 'linus', storedId: 'st9', cache: memoryCache() })
    await s.open()
    expect(s.current.loadError).toBe('offline')
  })
})
