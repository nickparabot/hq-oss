/**
 * @jest-environment node
 *
 * Phone-local pins and the continued-by-you set (spec A.3 C-10, A.7): AC-C12, AC-C13, AC-C14.
 * Stored per backend in the encrypted key-value store, surviving a restart, wiped with the backend.
 */
import { createChatMarks, marksKey, PIN_MAX } from './chat-marks'

function memoryKv() {
  const m = new Map<string, string>()
  return {
    m,
    getItemAsync: jest.fn(async (k: string) => m.get(k) ?? null),
    setItemAsync: jest.fn(async (k: string, v: string) => void m.set(k, v)),
    deleteItemAsync: jest.fn(async (k: string) => void m.delete(k))
  }
}

describe('pins (AC-C13)', () => {
  it('pin / unpin per backend, at most 20; the 21st is refused', async () => {
    const kv = memoryKv()
    const marks = createChatMarks(kv)
    for (let i = 0; i < PIN_MAX; i++) expect(await marks.pin('b1', `s${i}`)).toBe('ok')
    expect(await marks.pin('b1', 's-extra')).toBe('full')
    expect((await marks.load('b1')).pins).toHaveLength(PIN_MAX)
    expect(await marks.pin('b2', 's-extra')).toBe('ok')
    await marks.unpin('b1', 's0')
    expect(await marks.pin('b1', 's-extra')).toBe('ok')
    expect((await marks.load('b1')).pins).not.toContain('s0')
  })

  it('survive an app restart (a fresh store over the same storage), keys SecureStore-safe', async () => {
    const kv = memoryKv()
    await createChatMarks(kv).pin('b:1/x', 'sess-1')
    const again = createChatMarks(kv)
    expect((await again.load('b:1/x')).pins).toEqual(['sess-1'])
    expect([...kv.m.keys()]).toEqual([marksKey('b:1/x', 'pins')])
    expect(marksKey('b:1/x', 'pins')).toMatch(/^[A-Za-z0-9._-]+$/)
  })

  it('a pin whose session is gone from a full load is dropped quietly', async () => {
    const marks = createChatMarks(memoryKv())
    await marks.pin('b1', 'a')
    await marks.pin('b1', 'b')
    await marks.prunePins('b1', new Set(['b']))
    expect((await marks.load('b1')).pins).toEqual(['b'])
  })
})

describe('continued by you (AC-C12)', () => {
  it('a send in an Automation adds it; a known Conversation is left alone', async () => {
    const marks = createChatMarks(memoryKv())
    marks.rememberSources('b1', [
      { id: 'w', source: 'webhook' },
      { id: 'h', source: 'hq' },
      { id: 'e', source: '' },
      { id: 'm' }
    ])
    for (const id of ['w', 'h', 'e', 'm', 'unseen']) await marks.noteUserSent('b1', id)
    expect((await marks.load('b1')).continued).toEqual(['w', 'e', 'm', 'unseen'])
  })
})

describe('archive (AC-C14) and the wipe', () => {
  it('forget unpins and un-continues; restore puts both back', async () => {
    const marks = createChatMarks(memoryKv())
    await marks.pin('b1', 'w')
    await marks.markContinued('b1', 'w')
    const was = await marks.forget('b1', 'w')
    expect(was).toEqual({ pinned: true, continued: true })
    expect(await marks.load('b1')).toEqual({ pins: [], continued: [] })
    await marks.restore('b1', 'w', was)
    expect(await marks.load('b1')).toEqual({ pins: ['w'], continued: ['w'] })
  })

  it('wipeBackend deletes both lists and the source map, and ignores later writes', async () => {
    const kv = memoryKv()
    const marks = createChatMarks(kv)
    await marks.pin('b1', 'a')
    await marks.markContinued('b1', 'c')
    await marks.pin('b2', 'keep')
    marks.rememberSources('b1', [{ id: 'a', source: 'cron' }])
    await marks.wipeBackend('b1')
    expect([...kv.m.keys()]).toEqual([marksKey('b2', 'pins')])
    expect(marks.sourceOf('b1', 'a')).toEqual({ found: false })
    await marks.pin('b1', 'late')
    expect(kv.m.has(marksKey('b1', 'pins'))).toBe(false)
  })
})
