import type { KeyValueStore } from '../backends/store'
import { MAX_RING_BYTES, RECEIPTS_KEY, clip, linkRing, noteRing, parseLinkClose, parseNote, parseReceipt, receiptRing, type Receipt } from './ring'

class MemKV implements KeyValueStore {
  data = new Map<string, string>()
  async getItemAsync(k: string) {
    return this.data.get(k) ?? null
  }
  async setItemAsync(k: string, v: string) {
    this.data.set(k, v)
  }
  async deleteItemAsync(k: string) {
    this.data.delete(k)
  }
}

/** The widest receipt the app writes. */
function wide(t: number): Receipt {
  return { t: 1_793_457_005_000 + t, w: 'task', e: 'evt_01234567', p: 1, f: 'TypeError', v: 'posted_fallback' }
}

describe('diagnostics rings (A6.1)', () => {
  it('keeps the last 20 receipts, newest last, and 20 realistic ones fit one secure-store value', async () => {
    const kv = new MemKV()
    const ring = receiptRing(kv)
    for (let i = 0; i < 25; i += 1) await ring.add(wide(i))
    const list = await ring.read()
    expect(list).toHaveLength(20)
    expect(list[0].t).toBe(1_793_457_005_005)
    expect(list[19].t).toBe(1_793_457_005_024)
    expect((kv.data.get(RECEIPTS_KEY) ?? '').length).toBeLessThanOrEqual(MAX_RING_BYTES)
  })

  it('drops the oldest first when entries would go over the byte budget', async () => {
    const kv = new MemKV()
    const ring = receiptRing(kv)
    for (let i = 0; i < 20; i += 1) await ring.add({ ...wide(i), x: 'SomeVeryLongExceptionClassName', k: 'b,dataString,e,p,title,v,zzzzzzzzzzzzzzzzzzzzzzzz' })
    const list = await ring.read()
    expect(list.length).toBeLessThan(20)
    expect(list[list.length - 1].t).toBe(1_793_457_005_019)
    expect((kv.data.get(RECEIPTS_KEY) ?? '').length).toBeLessThanOrEqual(MAX_RING_BYTES)
  })

  it('serialises concurrent appends (the task and the foreground listener at once)', async () => {
    const ring = receiptRing(new MemKV())
    await Promise.all([0, 1, 2, 3, 4].map((i) => ring.add(wide(i))))
    expect((await ring.read()).map((r) => r.t % 100)).toEqual([0, 1, 2, 3, 4])
  })

  it('reads a corrupt value as empty and drops entries that are not receipts', async () => {
    const kv = new MemKV()
    kv.data.set(RECEIPTS_KEY, '{nope')
    expect(await receiptRing(kv).read()).toEqual([])
    kv.data.set(RECEIPTS_KEY, JSON.stringify([wide(1), { t: 'x' }, { ...wide(2), w: 'elsewhere' }, { ...wide(3), v: 'Approve rm -rf /' }]))
    expect((await receiptRing(kv).read()).map((r) => r.t % 100)).toEqual([1])
  })

  it('never stores free text: clip() keeps ids and codes only', () => {
    expect(clip('posted_fallback', 40)).toBe('posted_fallback')
    expect(clip('Approve rm -rf /', 40)).toBe('Approve_rm_-rf__')
    expect(clip('x'.repeat(100), 12)).toHaveLength(12)
    expect(parseReceipt({ ...wide(0), x: '' })).not.toHaveProperty('x')
  })

  it('link closes: parse, cap and clear', async () => {
    const kv = new MemKV()
    const ring = linkRing(kv)
    for (let i = 0; i < 22; i += 1) await ring.add({ t: i, b: 'a1b2c3d4', by: i % 2 ? 'app' : 'remote', c: i % 2 ? 1000 : 1006, r: i % 2 ? 'suspend' : '', s: 'background', d: 120 })
    expect(await ring.read()).toHaveLength(20)
    expect(parseLinkClose({ t: 1, b: 'a', by: 'someone', c: 1, r: '', s: '', d: 0 })).toBeNull()
    await ring.clear()
    expect(await ring.read()).toEqual([])
  })
})

describe('notes ring (D7b)', () => {
  it('keeps codes and counts only, and refuses free text', async () => {
    const ring = noteRing(new MemKV())
    await ring.add({ t: 1, b: 'b1', k: 'unattributed_live', n: 2 })
    expect(await ring.read()).toEqual([{ t: 1, b: 'b1', k: 'unattributed_live', n: 2 }])
    expect(parseNote({ t: 1, b: 'b1', k: 'has spaces in it', n: 1 })).toBeNull()
    expect(parseNote({ t: 1, b: 'b1', k: '', n: 1 })).toBeNull()
    expect(parseNote({ t: 1, b: 'b1', k: 'x', n: -3 })).toEqual({ t: 1, b: 'b1', k: 'x', n: 0 })
  })
})
