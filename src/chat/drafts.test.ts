/**
 * @jest-environment node
 */
import { DRAFT_MAX_CHARS, DraftStore, draftKey, newChatKey } from './drafts'

function memKv() {
  const mem = new Map<string, string>()
  return {
    mem,
    getItemAsync: async (k: string) => mem.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void mem.set(k, v),
    deleteItemAsync: async (k: string) => void mem.delete(k)
  }
}

describe('drafts (AC-20e)', () => {
  it('keys are secure-store safe and scoped per backend + session', () => {
    expect(draftKey('b/1', 'sess:2')).toBe('hq.draft.v1.b_1.sess_2')
    expect(draftKey('b', 'x'.repeat(200)).length).toBeLessThanOrEqual('hq.draft.v1.b.'.length + 96)
    expect(newChatKey('')).toBe('new-default')
    expect(newChatKey('work')).toBe('new-work')
  })

  it('saves, restores, caps length and deletes on empty', async () => {
    const kv = memKv()
    const d = new DraftStore(kv)
    await d.set('b1', 's1', 'hello')
    expect(await d.get('b1', 's1')).toBe('hello')
    expect(await d.get('b2', 's1')).toBe('')
    await d.set('b1', 's2', 'y'.repeat(DRAFT_MAX_CHARS + 10))
    expect((await d.get('b1', 's2')).length).toBe(DRAFT_MAX_CHARS)
    await d.set('b1', 's1', '   ')
    expect(await d.get('b1', 's1')).toBe('')
    expect(kv.mem.has(draftKey('b1', 's1'))).toBe(false)
  })

  it('moves a new chat draft to its stored id', async () => {
    const d = new DraftStore(memKv())
    await d.set('b1', newChatKey('p'), 'unsent')
    await d.move('b1', newChatKey('p'), 'stored-9')
    expect(await d.get('b1', 'stored-9')).toBe('unsent')
    expect(await d.get('b1', newChatKey('p'))).toBe('')
    await d.move('b1', 'nothing', 'x') // no-op
    expect(await d.get('b1', 'x')).toBe('')
  })

  it('wipeBackend removes every draft of that backend and its index, nothing else', async () => {
    const kv = memKv()
    const d = new DraftStore(kv)
    await d.set('b1', 'a', '1')
    await d.set('b1', 'b', '2')
    await d.set('b2', 'a', 'keep')
    await d.wipeBackend('b1')
    expect([...kv.mem.keys()].filter((k) => k.includes('.b1.'))).toEqual([])
    expect(await d.get('b2', 'a')).toBe('keep')
  })

  it('concurrent saves, a move and a wipe never leave a draft behind (N-6: one chain per backend)', async () => {
    const mem = new Map<string, string>()
    // A slow store: every call yields, so unserialized read-modify-write on the index would race.
    const tick = () => new Promise((r) => setTimeout(r, Math.random() * 3))
    const kv = {
      getItemAsync: async (k: string) => (await tick(), mem.get(k) ?? null),
      setItemAsync: async (k: string, v: string) => void (await tick(), mem.set(k, v)),
      deleteItemAsync: async (k: string) => void (await tick(), mem.delete(k))
    }
    const d = new DraftStore(kv)
    await d.set('b1', newChatKey('p'), 'first')
    const ops = [d.set('b1', 'a', '1'), d.move('b1', newChatKey('p'), 'stored'), d.set('b1', 'b', '2'), d.set('b1', 'c', '3')]
    await Promise.all(ops)
    expect(JSON.parse(mem.get('hq.draft.v1.b1._index') ?? '[]').sort()).toEqual([draftKey('b1', 'a'), draftKey('b1', 'b'), draftKey('b1', 'c'), draftKey('b1', 'stored')].sort())
    const late = d.set('b1', 'd', 'racing the wipe')
    await Promise.all([d.wipeBackend('b1'), late])
    expect([...mem.keys()]).toEqual([])
  })

  it('after a wipe, later saves for that backend are dropped (N-7) and reads are empty', async () => {
    const kv = memKv()
    const d = new DraftStore(kv)
    await d.wipeBackend('b1')
    await d.set('b1', 's', 'debounced save landing after the wipe')
    await d.move('b1', 's', 't')
    expect(kv.mem.size).toBe(0)
    expect(await d.get('b1', 's')).toBe('')
    await d.set('b2', 's', 'other backends are unaffected')
    expect(await d.get('b2', 's')).toBe('other backends are unaffected')
  })

  it('a failing store reads as no draft', async () => {
    const d = new DraftStore({
      getItemAsync: async () => {
        throw new Error('keystore locked')
      },
      setItemAsync: async () => undefined,
      deleteItemAsync: async () => undefined
    })
    expect(await d.get('b', 's')).toBe('')
  })
})
