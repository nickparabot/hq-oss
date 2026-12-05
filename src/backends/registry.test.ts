import { BackendHttpError } from './client'
import { countWaiting, displayStatus, EMPTY_HEALTH, opsTabVisible, probe, Registry, type ProbeApi } from './registry'
import type { BackendRecord } from './store'

function api(over: Partial<Record<keyof ProbeApi, jest.Mock>> = {}) {
  const calls: string[] = []
  const a = {
    calls,
    capabilities: jest.fn(async () => (calls.push('caps'), {})),
    kanbanBoards: jest.fn(async () => (calls.push('boards'), { boards: [{ slug: 'default', counts: { todo: 2 } }, { slug: 'ops', counts: { blocked: 2 } }] })),
    kanbanBoard: jest.fn(async (slug: string) => {
      calls.push(`board:${slug}`)
      return { columns: [{ name: 'blocked', tasks: [{ id: 't_1', block_kind: 'needs_input' }, { id: 't_2', block_kind: 'dependency' }] }] }
    }),
    profileNames: jest.fn(async () => (calls.push('profiles'), ['default', 'linus'])),
    ...over
  }
  return a
}

const rec = (id: string, status: BackendRecord['status'] = 'active') => ({ id, status }) as BackendRecord

describe('A7 registry (D4, AC-9)', () => {
  it('counts needs_input cards, reading only boards that have blocked cards (data-light)', async () => {
    const a = api()
    expect(await countWaiting(a)).toBe(1)
    expect(a.calls).toEqual(['boards', 'board:ops'])
  })

  it('probe: reachable, Kanban on, waiting count and profile names', async () => {
    const h = await probe(api(), EMPTY_HEALTH, 1000)
    expect(h).toEqual({ reach: 'connected', lastSeen: 1000, checkedAt: 1000, waiting: 1, kanban: true, profiles: ['default', 'linus'], ops: { briefs: 0, github: false, deploy: false, rooms: { needsYou: false, reason: 'not_wired' } } })
  })

  it('probe carries the connector rooms flag from the same reply, parsed closed (C-6)', async () => {
    const on = await probe(api({ capabilities: jest.fn(async () => ({ features: { rooms: { needs_you: true, reason: 'on' } } })) }), EMPTY_HEALTH, 1)
    expect(on.ops?.rooms).toEqual({ needsYou: true, reason: 'on' })
    const off = await probe(api({ capabilities: jest.fn(async () => ({ features: { rooms: { needs_you: false, reason: 'connector_disabled' } } })) }), EMPTY_HEALTH, 1)
    expect(off.ops?.rooms).toEqual({ needsYou: false, reason: 'connector_disabled' })
    // Malformed: a flag that is not a room flag at all reads as a backend without rooms, never on.
    const bad = await probe(api({ capabilities: jest.fn(async () => ({ features: { rooms: 'yes' } })) }), EMPTY_HEALTH, 1)
    expect(bad.ops?.rooms).toEqual({ needsYou: false, reason: 'not_wired' })
  })

  it('probe: a 404 from Kanban hides the Board (AC-46) without failing the backend', async () => {
    const h = await probe(api({ kanbanBoards: jest.fn(async () => Promise.reject(new BackendHttpError(404, ''))) }), EMPTY_HEALTH, 5)
    expect(h).toMatchObject({ reach: 'connected', kanban: false, waiting: 0 })
  })

  it('probe: a Kanban network error keeps what was known (no flicker of the Board tab)', async () => {
    const prev = { ...EMPTY_HEALTH, kanban: true, waiting: 3 }
    const h = await probe(api({ kanbanBoards: jest.fn(async () => Promise.reject(new Error('net'))) }), prev, 5)
    expect(h).toMatchObject({ kanban: true, waiting: 3 })
  })

  it('probe: a failed capabilities call drops the rooms flag to the gap (F4, t_71144293)', async () => {
    // Before the fix a failed probe returned `next` with `prev.ops` intact, so a backend that went
    // offline after one good probe kept `needsYou: true` and the unreadable arm was cold-start only.
    const prev = {
      ...EMPTY_HEALTH,
      reach: 'connected' as const,
      lastSeen: 10,
      checkedAt: 10,
      kanban: true,
      profiles: ['linus'],
      ops: { briefs: 3, github: true, deploy: false, rooms: { needsYou: true as const, reason: 'on' as const } }
    }
    const off = await probe(api({ capabilities: jest.fn(async () => Promise.reject(new TypeError('Network request failed'))) }), prev, 200)
    expect(off.reach).toBe('offline')
    expect(off.ops?.rooms).toEqual({ needsYou: false, reason: 'unreadable' })
    // The Ops tab keeps its other cached inputs (cached briefs stay readable offline, AC-54).
    expect(off.ops?.briefs).toBe(3)
    expect(off.ops?.github).toBe(true)
  })

  it('probe: offline keeps last seen; 401 is "refused", never a revoke (no wipe from a background 401)', async () => {
    const prev = { ...EMPTY_HEALTH, reach: 'connected' as const, lastSeen: 100 }
    const off = await probe(api({ capabilities: jest.fn(async () => Promise.reject(new TypeError('Network request failed'))) }), prev, 200)
    expect(off).toMatchObject({ reach: 'offline', lastSeen: 100, checkedAt: 200 })
    const refused = await probe(api({ capabilities: jest.fn(async () => Promise.reject(new BackendHttpError(401, ''))) }), prev, 300)
    expect(refused.reach).toBe('refused')
  })

  it('refreshAll probes active backends only, a few at a time', async () => {
    const reg = new Registry()
    const apis = new Map<string, ReturnType<typeof api>>()
    const records = [rec('a'), rec('b', 'revoked'), rec('c', 'pending'), rec('d'), rec('e'), rec('f')]
    let live = 0
    let peak = 0
    await reg.refreshAll(
      records,
      (r) => {
        const a = api({
          capabilities: jest.fn(async () => {
            live += 1
            peak = Math.max(peak, live)
            await new Promise((res) => setTimeout(res, 5))
            live -= 1
            return {}
          })
        })
        apis.set(r.id, a)
        return a
      },
      2
    )
    expect([...apis.keys()].sort()).toEqual(['a', 'd', 'e', 'f'])
    expect(peak).toBeLessThanOrEqual(2)
    expect(reg.get('a').reach).toBe('connected')
    expect(reg.get('b')).toBe(EMPTY_HEALTH)
  })

  it('wipe forgets one backend only, and a probe in flight at the wipe cannot write it back', async () => {
    const reg = new Registry()
    reg.patch('keep', { waiting: 2, profiles: ['nick'] })
    let release: () => void = () => undefined
    const slow = api({ capabilities: jest.fn(() => new Promise<unknown>((res) => (release = () => res({})))) })
    const p = reg.refresh('gone', slow)
    reg.wipe('gone')
    release()
    await p
    expect(reg.snapshot().has('gone')).toBe(false)
    expect(reg.get('keep')).toMatchObject({ waiting: 2, profiles: ['nick'] })
  })

  it('concurrent refreshes of one backend share a probe', async () => {
    const reg = new Registry()
    const a = api()
    await Promise.all([reg.refresh('x', a), reg.refresh('x', a)])
    expect(a.capabilities).toHaveBeenCalledTimes(1)
  })

  it('switcher states: connected, reconnecting, offline with last seen, revoked (AC-8)', () => {
    const now = 10 * 60_000
    const h = { ...EMPTY_HEALTH, reach: 'offline' as const, lastSeen: now - 5 * 60_000, checkedAt: now }
    expect(displayStatus(rec('a'), h, 'open', now)).toEqual({ state: 'connected', text: 'Connected' })
    expect(displayStatus(rec('a'), h, 'reconnecting', now).state).toBe('reconnecting')
    expect(displayStatus(rec('a'), h, null, now)).toEqual({ state: 'offline', text: 'Offline, last seen 5 min ago' })
    expect(displayStatus(rec('a'), { ...h, reach: 'connected', lastSeen: now }, null, now).state).toBe('connected')
    expect(displayStatus(rec('a', 'revoked'), h, null, now)).toEqual({ state: 'revoked', text: 'Removed this phone' })
    expect(displayStatus(rec('a'), h, 'revoked', now).state).toBe('revoked')
    expect(displayStatus(rec('a'), { ...h, reach: 'refused' }, null, now)).toEqual({ state: 'revoked', text: 'Refused this phone' })
  })
})

describe('opsTabVisible (AC-53, AC-54, AC-57)', () => {
  const off = { briefs: 0, github: false, deploy: false, rooms: { needsYou: false, reason: 'not_wired' } as const }
  it('follows the live features once a probe answered', () => {
    expect(opsTabVisible({ ...off, briefs: 2 }, false)).toBe(true)
    expect(opsTabVisible({ ...off, github: true }, false)).toBe(true)
    expect(opsTabVisible(off, true)).toBe(false)
  })
  it('keeps the tab for cached briefs while the features are unknown (offline cold start)', () => {
    expect(opsTabVisible(null, true)).toBe(true)
    expect(opsTabVisible(null, false)).toBe(false)
  })
})
