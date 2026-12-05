/**
 * F5 of t_71144293: the rooms store keeps room names, transcripts, needs and the pending-approval
 * memory in memory, and `RoomsStore.forget` had no caller outside tests — so a revoke or an unpair
 * left that backend's rooms readable for the rest of the process (SR-19 / RC-8).
 *
 * `src/backends` is mocked here so the wipe-hook set can be read directly; the real thing registers
 * five other stores, and this test is about the rooms registration, not the hub.
 */
import type { BackendRecord } from '../backends/store'
import { configureRooms } from './runtime'
import { roomsStore, type RoomsCache } from './store'

const mockHooks: { fn: (id: string) => void }[] = []
const mockUnsubscribed: string[] = []

jest.mock('../backends', () => ({
  onBackendWiped: (fn: (id: string) => void) => {
    mockHooks.push({ fn })
    return () => {
      mockUnsubscribed.push('rooms')
    }
  },
  registry: { subscribe: () => () => undefined, get: () => ({ ops: null }) },
  roomsFlagFor: () => ({ needsYou: true, reason: 'on' })
}))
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

describe('rooms wiring: a removal wipes that backend’s rooms (F5)', () => {
  it('registers exactly one wipe hook and forgets the backend it is called with', async () => {
    configureRooms()
    configureRooms() // idempotent: a second mount must not register a second hook
    expect(mockHooks).toHaveLength(1)

    roomsStore.configure({
      rpc: () =>
        ({
          request: async (method: string) => {
            if (method === 'groups.capabilities') return capable
            if (method === 'groups.list') return listReply
            if (method === 'groups.state') return { room: listReply.rooms[0], driver_status: { pending_actions: [] } }
            if (method === 'groups.log') return { events: [], cursor: 0, latest_seq: 0, has_more: false, authority: { gateway_id: 'gw', epoch: 1 } }
            return {}
          }
        }) as never,
      cache: memoryCache(),
      flag: () => ({ needsYou: true, reason: 'on' }),
      now: () => 1000
    })

    await roomsStore.load(rec())
    await roomsStore.openRoom(rec(), 'r1')
    expect(roomsStore.get('b1').status).toBe('ready')
    expect(roomsStore.get('b1').rooms).toHaveLength(1)
    expect(roomsStore.get('b1').needs).toEqual([])

    // The removal path (unpair, self-revoke, confirmed revoke) fires the hook set.
    mockHooks[0].fn('b1')

    expect(roomsStore.get('b1').status).toBe('idle')
    expect(roomsStore.get('b1').rooms).toEqual([])
    expect(roomsStore.openState('b1', 'r1').status).toBe('idle')
    expect(mockUnsubscribed).toEqual([])
  })
})