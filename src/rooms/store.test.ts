import type { BackendRecord } from '../backends/store'
import type { RoomsFlag } from './gate'
import { RoomsStore, logName, type RoomsCache } from './store'

/** The connector's flag when rooms are on: `needs_you: true` with `reason: 'on'` (C-6). */
const onFlag = (): RoomsFlag => ({ needsYou: true, reason: 'on' })

interface Call {
  method: string
  params?: Record<string, unknown>
}

function memoryCache() {
  const map = new Map<string, unknown>()
  const sets: { name: string; value: unknown }[] = []
  const cache: RoomsCache = {
    async get<T>(b: string, n: string) {
      return (map.has(`${b}/${n}`) ? (map.get(`${b}/${n}`) as T) : null)
    },
    async set(b: string, n: string, v: unknown) {
      map.set(`${b}/${n}`, v)
      sets.push({ name: n, value: v })
    },
    async remove(b: string, n: string) {
      map.delete(`${b}/${n}`)
    }
  }
  return { cache, map, sets }
}

function record(): BackendRecord {
  return { id: 'b1', profile: 'linus' } as BackendRecord
}

function events(from: number, to: number) {
  const out = []
  for (let s = from; s <= to; s += 1) out.push({ room_id: 'r1', seq: s, event_id: `e${s}`, kind: 'message.member', actor: { kind: 'member', id: 'm1' }, payload: { text: `t${s}` }, created_at: s })
  return out
}

function rpcFactory(replies: Record<string, unknown>, calls: Call[]) {
  return () =>
    ({
      request: async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params })
        const r = replies[method]
        return typeof r === 'function' ? (r as (p?: Record<string, unknown>) => unknown)(params) : r ?? {}
      }
    }) as never
}

const capable = { driver: true, methods: ['groups.list', 'groups.state', 'groups.log'], protocol_version: 1 }
const listReply = { rooms: [{ room_id: 'r1', name: 'Deploy room', members: [{ member_id: 'm1', profile: 'linus', display_name: 'Linus' }], authority_gateway_id: 'gw', authority_epoch: 1, updated_at: 100, latest_seq: 3 }] }
const logReply = (events_: unknown[], hasMore = false, authority = { gateway_id: 'gw', epoch: 1 }) => ({ events: events_, cursor: 3, latest_seq: 3, has_more: hasMore, authority })

describe('B2 rooms store (AC-RM1, AC-RM8)', () => {
  it('shows no rooms at all when driver is not true', async () => {
    const calls: Call[] = []
    const { cache } = memoryCache()
    const store = new RoomsStore()
    store.configure({ rpc: rpcFactory({ 'groups.capabilities': { driver: false, methods: ['groups.list'] } }, calls), cache, flag: onFlag, now: () => 1000 })
    await store.load(record())
    expect(store.get('b1').status).toBe('unsupported')
    expect(store.get('b1').rooms).toEqual([])
    expect(calls.map((c) => c.method)).toEqual(['groups.capabilities'])
  })

  it('lists rooms through groups.list and never pages groups.log on Home', async () => {
    const calls: Call[] = []
    const { cache } = memoryCache()
    const store = new RoomsStore()
    store.configure({ rpc: rpcFactory({ 'groups.capabilities': capable, 'groups.list': listReply, 'groups.log': logReply(events(1, 3)) }, calls), cache, flag: onFlag, now: () => 1000 })
    await store.load(record())
    expect(store.get('b1').status).toBe('ready')
    expect(store.get('b1').rooms.map((r) => r.roomId)).toEqual(['r1'])
    expect(calls.some((c) => c.method === 'groups.log')).toBe(false)
  })

  it('pages groups.log only when the room is opened, capping at 200 events', async () => {
    const calls: Call[] = []
    const { cache, sets } = memoryCache()
    const store = new RoomsStore()
    store.configure({
      rpc: rpcFactory({ 'groups.capabilities': capable, 'groups.list': listReply, 'groups.state': { room: listReply.rooms[0], driver_status: { pending_actions: [] } }, 'groups.log': logReply(events(1, 250)) }, calls),
      cache,
      flag: onFlag,
      now: () => 1000
    })
    await store.load(record())
    expect(calls.some((c) => c.method === 'groups.log')).toBe(false)
    await store.openRoom(record(), 'r1')
    expect(calls.filter((c) => c.method === 'groups.log')).toHaveLength(1)
    const log = store.openState('b1', 'r1').log
    expect(log?.events).toHaveLength(200)
    expect(log?.events[0].seq).toBe(51)
    expect(sets.some((s) => s.name === logName('r1'))).toBe(true)
  })

  it('never writes approval content to the cache (RC-8)', async () => {
    const calls: Call[] = []
    const { cache, sets } = memoryCache()
    const store = new RoomsStore()
    const state = {
      room: listReply.rooms[0],
      driver_status: { pending_actions: [{ kind: 'approval', task_id: 't1', member_id: 'm1', request_id: 'secret-req', session_id: 'secret-sess', command: 'rm -rf /' }] }
    }
    store.configure({ rpc: rpcFactory({ 'groups.capabilities': capable, 'groups.list': listReply, 'groups.state': state, 'groups.log': logReply(events(1, 1)) }, calls), cache, flag: onFlag, now: () => 1000 })
    await store.load(record())
    await store.openRoom(record(), 'r1')
    const wire = JSON.stringify(sets.map((s) => s.value))
    expect(wire).not.toContain('secret-req')
    expect(wire).not.toContain('secret-sess')
    expect(wire).not.toContain('rm -rf /')
    expect(wire).not.toContain('request_id')
    // The T1 item is present, but carries ids only.
    expect(store.get('b1').needs.some((n) => n.kind === 'approval' && n.tier === 'T1')).toBe(true)
    expect(JSON.stringify(store.get('b1').needs)).not.toContain('rm -rf /')
  })

  it('drops a room’s row and cache when it disappears from groups.list', async () => {
    const calls: Call[] = []
    const { cache, map } = memoryCache()
    const list = { rooms: listReply.rooms }
    const store = new RoomsStore()
    store.configure({ rpc: rpcFactory({ 'groups.capabilities': capable, 'groups.list': () => list, 'groups.state': { room: listReply.rooms[0], driver_status: { pending_actions: [] } }, 'groups.log': logReply(events(1, 1)) }, calls), cache, flag: onFlag, now: () => 1000 })
    await store.load(record())
    await store.openRoom(record(), 'r1')
    expect(map.has(`b1/${logName('r1')}`)).toBe(true)
    list.rooms = []
    await store.load(record())
    expect(store.get('b1').rooms).toEqual([])
    expect(map.has(`b1/${logName('r1')}`)).toBe(false)
  })

  it('drops the cache when the authority epoch changes on open', async () => {
    const calls: Call[] = []
    const { cache } = memoryCache()
    let authority = { gateway_id: 'gw', epoch: 1 }
    let page = events(1, 2)
    const store = new RoomsStore()
    store.configure({
      rpc: rpcFactory({ 'groups.capabilities': capable, 'groups.list': listReply, 'groups.state': { room: listReply.rooms[0], driver_status: { pending_actions: [] } }, 'groups.log': () => logReply(page, false, authority) }, calls),
      cache,
      flag: onFlag,
      now: () => 1000
    })
    await store.load(record())
    await store.openRoom(record(), 'r1')
    expect(store.openState('b1', 'r1').log?.events.map((e) => e.seq)).toEqual([1, 2])
    authority = { gateway_id: 'gw2', epoch: 5 }
    page = events(7, 7)
    await store.openRoom(record(), 'r1')
    expect(store.openState('b1', 'r1').log?.events.map((e) => e.seq)).toEqual([7])
    expect(store.openState('b1', 'r1').log?.authority).toEqual({ gatewayId: 'gw2', epoch: 5 })
  })

  it('serves a cached list, marked stale, when the backend is unreachable', async () => {
    const { cache } = memoryCache()
    await cache.set('b1', 'rooms.index', { rooms: listReply.rooms, at: 500 })
    const store = new RoomsStore()
    store.configure({
      rpc: rpcFactory({ 'groups.capabilities': () => { throw new Error('offline') } }, []),
      cache,
      flag: onFlag,
      now: () => 1000
    })
    await store.load(record())
    expect(store.get('b1').rooms).toHaveLength(1)
    expect(store.get('b1').staleAt).toBe(500)
  })

  it('hides the surface when the connector flag is off, and records why (C-6)', async () => {
    const calls: Call[] = []
    const { cache } = memoryCache()
    const store = new RoomsStore()
    // A capable gateway, but the connector says rooms are off for THIS backend: nothing is shown.
    store.configure({
      rpc: rpcFactory({ 'groups.capabilities': capable, 'groups.list': listReply }, calls),
      cache,
      flag: () => ({ needsYou: false, reason: 'connector_disabled' }),
      now: () => 1000
    })
    await store.load(record())
    expect(store.get('b1').status).toBe('unsupported')
    expect(store.get('b1').rooms).toEqual([])
    expect(store.get('b1').flag).toEqual({ needsYou: false, reason: 'connector_disabled' })
    // The gate failed before the list: only the capability was read.
    expect(calls.map((c) => c.method)).toEqual(['groups.capabilities'])
  })

  it('fails CLOSED on an unreadable flag: no surface, the reason is kept (C-6)', async () => {
    const calls: Call[] = []
    const { cache } = memoryCache()
    const store = new RoomsStore()
    store.configure({
      rpc: rpcFactory({ 'groups.capabilities': capable, 'groups.list': listReply }, calls),
      cache,
      flag: () => ({ needsYou: false, reason: 'unreadable' }),
      now: () => 1000
    })
    await store.load(record())
    expect(store.get('b1').status).toBe('unsupported')
    expect(store.get('b1').flag.reason).toBe('unreadable')
    expect(calls.map((c) => c.method)).toEqual(['groups.capabilities'])
  })

  it('shows rooms only when the gateway capability AND the connector flag both pass (C-6)', async () => {
    const calls: Call[] = []
    const { cache } = memoryCache()
    const store = new RoomsStore()
    store.configure({
      rpc: rpcFactory({ 'groups.capabilities': capable, 'groups.list': listReply }, calls),
      cache,
      flag: () => ({ needsYou: true, reason: 'on' }),
      now: () => 1000
    })
    await store.load(record())
    expect(store.get('b1').status).toBe('ready')
    expect(store.get('b1').flag).toEqual({ needsYou: true, reason: 'on' })
  })
})

/**
 * The five bypasses the d201da0e security review (t_2a05a190) found in the rooms gate. Each test
 * asserts the BYPASS is closed; the repros that opened them are on the parent card (F1/F1b/F2).
 */
describe('rooms gate: the d201da0e bypasses stay closed (t_71144293)', () => {
  const offFlag = (): RoomsFlag => ({ needsYou: false, reason: 'connector_disabled' })

  it('F1: a kill switch closes a cached surface even when the capabilities probe throws', async () => {
    const { cache, map } = memoryCache()
    await cache.set('b1', 'rooms.index', { rooms: listReply.rooms, at: 500 })
    await cache.set('b1', logName('r1'), { events: [], authority: { gatewayId: '', epoch: 0 }, openedAt: 500, seq: 0 })
    const calls: Call[] = []
    const store = new RoomsStore()
    store.configure({
      // Offline: the probe never answers. Before the fix the cached list was restored and marked
      // ready, so Home drew the rooms surface on a backend whose flag is off.
      rpc: rpcFactory({ 'groups.capabilities': () => { throw new Error('offline') } }, calls),
      cache,
      flag: offFlag,
      now: () => 1000
    })
    await store.load(record())
    expect(store.get('b1').status).toBe('unsupported')
    expect(store.get('b1').rooms).toEqual([])
    expect(calls.some((c) => c.method === 'groups.list')).toBe(false)
    // Nothing is left on disk to restore it on the next offline load.
    expect(map.has('b1/rooms.index')).toBe(false)
    expect(map.has(`b1/${logName('r1')}`)).toBe(false)
  })

  it('F1b: a gate failure drops the cached index, not only the per-room logs', async () => {
    const { cache, map } = memoryCache()
    await cache.set('b1', 'rooms.index', { rooms: listReply.rooms, at: 500 })
    const store = new RoomsStore()
    store.configure({
      rpc: rpcFactory({ 'groups.capabilities': capable, 'groups.list': listReply }, []),
      cache,
      flag: offFlag,
      now: () => 1000
    })
    await store.load(record())
    expect(store.get('b1').status).toBe('unsupported')
    expect(map.has('b1/rooms.index')).toBe(false)
  })

  it('F2: openRoom refuses a gated-off surface (no groups.state, no groups.log)', async () => {
    const calls: Call[] = []
    const { cache } = memoryCache()
    const store = new RoomsStore()
    store.configure({
      rpc: rpcFactory({ 'groups.capabilities': capable, 'groups.list': listReply, 'groups.state': { room: listReply.rooms[0] }, 'groups.log': logReply(events(1, 3)) }, calls),
      cache,
      flag: offFlag,
      now: () => 1000
    })
    await store.load(record())
    expect(store.get('b1').status).toBe('unsupported')
    calls.length = 0
    await store.openRoom(record(), 'r1')
    // The review reproduced groups.state + groups.log here; both must now be absent.
    expect(calls).toEqual([])
    expect(store.openState('b1', 'r1').status).toBe('idle')
  })

  it('F2: openRoom refuses a deep link before any load when the flag is off', async () => {
    const calls: Call[] = []
    const { cache } = memoryCache()
    const store = new RoomsStore()
    store.configure({
      rpc: rpcFactory({ 'groups.state': { room: listReply.rooms[0] }, 'groups.log': logReply(events(1, 3)) }, calls),
      cache,
      flag: offFlag,
      now: () => 1000
    })
    await store.openRoom(record(), 'r1')
    expect(calls).toEqual([])
  })

  it('F3: the next load after the flag flips off closes a ready surface', async () => {
    let flag: RoomsFlag = onFlag()
    const { cache, map } = memoryCache()
    const store = new RoomsStore()
    store.configure({
      rpc: rpcFactory({ 'groups.capabilities': capable, 'groups.list': listReply }, []),
      cache,
      flag: () => flag,
      now: () => 1000
    })
    await store.load(record())
    expect(store.get('b1').status).toBe('ready')
    flag = offFlag()
    await store.load(record())
    expect(store.get('b1').status).toBe('unsupported')
    expect(store.get('b1').rooms).toEqual([])
    expect(map.has('b1/rooms.index')).toBe(false)
  })

  it('F4: a flag that is on keeps the cached surface readable while the probe fails', async () => {
    // The relay of F1: with the flag ON, the stale path still works (AC-57 is not collateral damage).
    const { cache } = memoryCache()
    await cache.set('b1', 'rooms.index', { rooms: listReply.rooms, at: 500 })
    const store = new RoomsStore()
    store.configure({ rpc: rpcFactory({ 'groups.capabilities': () => { throw new Error('offline') } }, []), cache, flag: onFlag, now: () => 1000 })
    await store.load(record())
    expect(store.get('b1').status).toBe('ready')
    expect(store.get('b1').staleAt).toBe(500)
  })
})
