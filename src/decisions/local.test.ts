/**
 * @jest-environment node
 */
import { APPROVALS_KEY, ApprovalLog, SNOOZE_KEY, SnoozeBook, snoozeHour, snoozeMorning, type LocalStore } from './local'

function memStore(initial: Record<string, string> = {}): LocalStore & { data: Record<string, string> } {
  const data = { ...initial }
  return {
    data,
    getItemAsync: jest.fn(async (k: string) => data[k] ?? null),
    setItemAsync: jest.fn(async (k: string, v: string) => {
      data[k] = v
    }),
    deleteItemAsync: jest.fn(async (k: string) => {
      delete data[k]
    })
  }
}

describe('snooze times', () => {
  it('one hour', () => {
    expect(snoozeHour(1_000)).toBe(1_000 + 3_600_000)
  })

  it('next 08:00 local, strictly after now', () => {
    const at7 = new Date(2026, 9, 30, 7, 0).getTime()
    expect(snoozeMorning(at7)).toBe(new Date(2026, 9, 30, 8, 0).getTime())
    const at8 = new Date(2026, 9, 30, 8, 0).getTime()
    expect(snoozeMorning(at8)).toBe(new Date(2026, 9, 31, 8, 0).getTime())
    const at23 = new Date(2026, 9, 30, 23, 30).getTime()
    expect(snoozeMorning(at23)).toBe(new Date(2026, 9, 31, 8, 0).getTime())
  })
})

describe('SnoozeBook', () => {
  it('persists, drops expired and malformed entries on load', async () => {
    const store = memStore({ [SNOOZE_KEY]: JSON.stringify({ live: { until: 500, version: 'v' }, old: { until: 50, version: 'v' }, bad: { until: 'x' }, nul: null }) })
    const book = new SnoozeBook(store)
    expect(await book.load(100)).toEqual({ live: { until: 500, version: 'v' } })
  })

  it('unreadable store = nothing snoozed', async () => {
    const store = memStore({ [SNOOZE_KEY]: '{not json' })
    expect(await new SnoozeBook(store).load(0)).toEqual({})
    const failing: LocalStore = { getItemAsync: async () => Promise.reject(new Error('keystore')), setItemAsync: async () => undefined, deleteItemAsync: async () => undefined }
    expect(await new SnoozeBook(failing).load(0)).toEqual({})
  })

  it('snooze / unsnooze write through', async () => {
    const store = memStore()
    const book = new SnoozeBook(store)
    await book.snooze('k', 'v1', 1_000, 0)
    expect(JSON.parse(store.data[SNOOZE_KEY])).toEqual({ k: { until: 1_000, version: 'v1' } })
    await book.unsnooze('k', 0)
    expect(JSON.parse(store.data[SNOOZE_KEY])).toEqual({})
  })

  it('stays bounded', async () => {
    const book = new SnoozeBook(memStore())
    for (let i = 0; i < 230; i++) await book.snooze(`k${i}`, 'v', 10_000 + i, 0)
    expect(Object.keys(await book.load(0))).toHaveLength(200)
  })

  it('hides only the same version, only before until', () => {
    const s = { k: { until: 100, version: 'v' } }
    expect(SnoozeBook.hides(s, 'k', 'v', 99)).toBe(true)
    expect(SnoozeBook.hides(s, 'k', 'v', 100)).toBe(false)
    expect(SnoozeBook.hides(s, 'k', 'w', 50)).toBe(false)
    expect(SnoozeBook.hides(s, 'other', 'v', 50)).toBe(false)
  })
})

describe('ApprovalLog', () => {
  it('records, prunes entries older than 36 h, ignores junk', async () => {
    const h = 3_600_000
    const store = memStore({ [APPROVALS_KEY]: JSON.stringify([1, 'x', null, 40 * h]) })
    const log = new ApprovalLog(store)
    expect(await log.load()).toEqual([1, 40 * h])
    await log.record(40 * h + 1)
    expect(JSON.parse(store.data[APPROVALS_KEY])).toEqual([40 * h, 40 * h + 1])
  })

  it('today counts since local midnight, nothing in the future', () => {
    const midnight = new Date(2026, 9, 30, 0, 0).getTime()
    const now = midnight + 5 * 3_600_000
    expect(ApprovalLog.today([midnight - 1, midnight, now - 1, now, now + 1], now)).toBe(3)
  })
})
