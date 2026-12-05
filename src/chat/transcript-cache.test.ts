import { INDEX_NAME, MAX_AGE_MS, MAX_SESSIONS, applyBounds, boundedTranscriptCache, entryName, type TranscriptStore } from './transcript-cache'
import { offlineItems } from './session'
import type { TranscriptItem } from './transcript'

function memoryStore(): TranscriptStore & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>()
  return {
    map,
    get: async <T,>(b: string, n: string) => (map.has(`${b}/${n}`) ? (structuredClone(map.get(`${b}/${n}`)) as T) : null),
    set: async (b, n, v) => void map.set(`${b}/${n}`, structuredClone(v)),
    remove: async (b, n) => void map.delete(`${b}/${n}`)
  }
}

const msg = (text: string): TranscriptItem[] => [{ kind: 'user', id: 'u1', text }]
const chats = (store: { map: Map<string, unknown> }, b = 'b1') => [...store.map.keys()].filter((k) => k.startsWith(`${b}/chat.`) && !k.endsWith(INDEX_NAME))

describe('bounded offline transcripts (Anton A8 N-4)', () => {
  it('keeps at most 20 sessions per backend, dropping the least recently saved', async () => {
    const store = memoryStore()
    let t = 1_000_000
    const cache = boundedTranscriptCache(store, 'b1', offlineItems, () => t)
    for (let i = 0; i < MAX_SESSIONS + 5; i += 1) {
      t += 1000
      await cache.save(`s${i}`, msg(`m${i}`))
    }
    expect(chats(store)).toHaveLength(MAX_SESSIONS)
    expect(await cache.load('s0')).toBeNull()
    expect(await cache.load('s4')).toBeNull()
    expect((await cache.load('s5'))?.items).toEqual(msg('m5'))
    // re-saving an old session makes it the newest; the oldest kept one goes instead
    t += 1000
    await cache.save('s5', msg('m5b'))
    t += 1000
    await cache.save('s99', msg('new'))
    expect(await cache.load('s5')).not.toBeNull()
    expect(await cache.load('s6')).toBeNull()
    expect(chats(store)).toHaveLength(MAX_SESSIONS)
    // another backend has its own budget
    const other = boundedTranscriptCache(store, 'b2', offlineItems, () => t)
    await other.save('s0', msg('x'))
    expect(chats(store, 'b2')).toHaveLength(1)
    expect(chats(store)).toHaveLength(MAX_SESSIONS)
  })

  it('drops copies older than 14 days, on load and on the next save', async () => {
    const store = memoryStore()
    let t = 5_000_000_000
    const cache = boundedTranscriptCache(store, 'b1', offlineItems, () => t)
    await cache.save('old', msg('old'))
    t += 2 * 86_400_000
    await cache.save('older-but-fresh', msg('fresh'))
    t += MAX_AGE_MS - 86_400_000 // 'old' is now 15 days old, the other 13
    expect(await cache.load('old')).toBeNull()
    expect(store.map.has(`b1/${entryName('old')}`)).toBe(false)
    expect(await cache.load('older-but-fresh')).not.toBeNull()
    t += 2 * 86_400_000
    await cache.save('new', msg('n'))
    expect(chats(store).map((k) => k.slice(3))).toEqual([entryName('new')])
  })

  it('two sessions saving at once both stay in the index', async () => {
    const store = memoryStore()
    const cache = boundedTranscriptCache(store, 'b1', offlineItems, () => 1)
    await Promise.all(Array.from({ length: 6 }, (_, i) => cache.save(`p${i}`, msg(`m${i}`))))
    const index = store.map.get(`b1/${INDEX_NAME}`) as { name: string }[]
    expect(index.map((e) => e.name).sort()).toEqual(Array.from({ length: 6 }, (_, i) => entryName(`p${i}`)).sort())
  })

  it('still checks the stored id and filters what is kept offline', async () => {
    const store = memoryStore()
    const cache = boundedTranscriptCache(store, 'b1', offlineItems, () => 1)
    await cache.save('s1', [{ kind: 'assistant', id: 'a', text: 'hi', reasoning: 'secret', streaming: false, end: 'complete' }])
    expect((await cache.load('s1'))?.items).toEqual([{ kind: 'assistant', id: 'a', text: 'hi', reasoning: '', streaming: false, end: 'complete' }])
    store.map.set(`b1/${entryName('s1')}`, { id: 'someone-else', at: 1, items: [] })
    expect(await cache.load('s1')).toBeNull()
  })

  it('applyBounds ignores junk order and applies both limits', () => {
    const now = MAX_AGE_MS * 3
    const entries = Array.from({ length: 30 }, (_, i) => ({ name: `chat.0000000${i % 10}.${i}`, at: now - i * 3600_000 }))
    entries.push({ name: 'chat.aaaaaaaa.1', at: now - MAX_AGE_MS })
    const { keep, drop } = applyBounds(entries.reverse(), now)
    expect(keep).toHaveLength(MAX_SESSIONS)
    expect(keep[0].at).toBe(now)
    expect(drop).toHaveLength(11)
  })
})
