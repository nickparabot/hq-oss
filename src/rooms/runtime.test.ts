/**
 * The app-side rooms wiring (F3 of t_71144293): the store follows the registry's connector flag, so
 * the kill switch reaches a screen that is already open and a flag that answers after the first load
 * can still turn rooms on.
 *
 * `watchRoomsGate` is what Home mounts; these tests drive the real `Registry` (whose `patch` is the
 * same write `refreshBackends()` performs on resume) so the whole chain is exercised: registry write
 * → watcher → `roomsStore.load` → the conjunction re-evaluated.
 */
import { registry } from '../backends'
import { roomsFlagOf } from '../backends/registry'
import type { BackendRecord } from '../backends/store'
import type { RoomsFlag } from './gate'
import { configureRooms, watchRoomsGate } from './runtime'
import { roomsStore, type RoomsCache } from './store'

jest.mock('../chat/runtime', () => ({ liveFor: () => ({ conn: { request: async () => ({}) } }) }))
jest.mock('../storage/content', () => ({
  contentCache: { get: async () => null, set: async () => undefined, remove: async () => undefined }
}))

const rec = (): BackendRecord => ({ id: 'b1', profile: 'linus', status: 'active' }) as BackendRecord

const capable = { driver: true, methods: ['groups.list', 'groups.state', 'groups.log'], protocol_version: 1 }
const listReply = {
  rooms: [{ room_id: 'r1', name: 'Deploy room', members: [{ member_id: 'm1', profile: 'linus', display_name: 'Linus' }], authority_gateway_id: 'gw', authority_epoch: 1, updated_at: 100, latest_seq: 3 }]
}

function memoryCache(): RoomsCache {
  const map = new Map<string, unknown>()
  return {
    async get<T>(b: string, n: string) {
      return (map.has(`${b}/${n}`) ? (map.get(`${b}/${n}`) as T) : null)
    },
    async set(b: string, n: string, v: unknown) {
      map.set(`${b}/${n}`, v)
    },
    async remove(b: string, n: string) {
      map.delete(`${b}/${n}`)
    }
  }
}

/** The singleton the watcher reloads, with fakes for the RPC and the cache and the REAL flag. */
function configureSingleton(calls: string[]): void {
  roomsStore.configure({
    rpc: () =>
      ({
        request: async (method: string) => {
          calls.push(method)
          if (method === 'groups.capabilities') return capable
          if (method === 'groups.list') return listReply
          return {}
        }
      }) as never,
    cache: memoryCache(),
    flag: (r) => roomsFlagOf(registry.get(r.id)),
    now: () => 1000
  })
}

const ops = (flag: RoomsFlag) => ({ briefs: 0, github: false, deploy: false, rooms: flag })
const on: RoomsFlag = { needsYou: true, reason: 'on' }
const off: RoomsFlag = { needsYou: false, reason: 'connector_disabled' }

beforeEach(() => {
  registry.wipe('b1')
  roomsStore.forget('b1')
})

describe('rooms wiring: the kill switch reaches an open screen (F3)', () => {
  it('re-runs the gate when the registry flag changes, closing a ready surface', async () => {
    configureRooms()
    const calls: string[] = []
    configureSingleton(calls)
    registry.patch('b1', { ops: ops(on) })
    const stop = watchRoomsGate(rec())
    await roomsStore.load(rec())
    expect(roomsStore.get('b1').status).toBe('ready')
    expect(roomsStore.get('b1').rooms).toHaveLength(1)

    // The kill switch lands on the backend; the next resume refresh writes it to the registry.
    registry.patch('b1', { ops: ops(off) })
    // The watcher started the load synchronously; joining it is the same promise.
    await roomsStore.load(rec())
    expect(roomsStore.get('b1').status).toBe('unsupported')
    expect(roomsStore.get('b1').rooms).toEqual([])
    stop()
  })

  it('turns rooms on when the flag answers after the first load (cold start)', async () => {
    configureRooms()
    const calls: string[] = []
    configureSingleton(calls)
    // Nothing probed yet: the flag reads as the gap, so the first load is gated off.
    const stop = watchRoomsGate(rec())
    await roomsStore.load(rec())
    expect(roomsStore.get('b1').status).toBe('unsupported')
    // The registry's first probe answers; the watcher loads again and the surface appears.
    registry.patch('b1', { ops: ops(on) })
    await roomsStore.load(rec())
    expect(roomsStore.get('b1').status).toBe('ready')
    stop()
  })

  it('does not reload when a registry write leaves the flag unchanged', () => {
    configureRooms()
    const calls: string[] = []
    configureSingleton(calls)
    registry.patch('b1', { ops: ops(on) })
    const stop = watchRoomsGate(rec())
    calls.length = 0
    // A write that only moves the waiting count must not re-page `groups.list`.
    registry.patch('b1', { waiting: 2 })
    expect(calls).toEqual([])
    stop()
  })

  it('stops on unsubscribe', () => {
    configureRooms()
    const calls: string[] = []
    configureSingleton(calls)
    const stop = watchRoomsGate(rec())
    stop()
    registry.patch('b1', { ops: ops(off) })
    expect(calls).toEqual([])
  })
})