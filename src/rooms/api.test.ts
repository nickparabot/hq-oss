import { RoomMethodError, RoomRpc, approveRoom, listRooms, roomCapabilities, roomLog, roomState, sendRoomMessage, type Rpc } from './api'
import { PHONE_ROOM_METHODS } from './gate'

interface Call {
  method: string
  params?: Record<string, unknown>
}

function fakeRpc(replies: Record<string, unknown> = {}) {
  const calls: Call[] = []
  const rpc: Rpc = {
    async request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
      calls.push({ method, params })
      return (replies[method] ?? {}) as T
    }
  }
  return { calls, rpc }
}

describe('B2 RPC layer (HQ-RS-3, HQ-RS-2)', () => {
  it('refuses any method outside the eleven', async () => {
    const rpc = new RoomRpc(fakeRpc().rpc)
    await expect(rpc.request('groups.promote' as never)).rejects.toBeInstanceOf(RoomMethodError)
    await expect(rpc.request('approval.respond' as never)).rejects.toBeInstanceOf(RoomMethodError)
    await expect(rpc.request('groups.peer.invite' as never)).rejects.toBeInstanceOf(RoomMethodError)
  })

  it('lets every one of the eleven through and records it', async () => {
    const inner = fakeRpc()
    const rpc = new RoomRpc(inner.rpc)
    for (const m of PHONE_ROOM_METHODS) await rpc.request(m)
    expect(inner.calls.map((c) => c.method)).toEqual([...PHONE_ROOM_METHODS])
  })

  it('parses capabilities, list, state and log', async () => {
    const inner = fakeRpc({
      'groups.capabilities': { driver: true, methods: ['groups.list', 'groups.state', 'groups.log'], protocol_version: 1 },
      'groups.list': { rooms: [{ room_id: 'r1', name: 'Room', members: [{ member_id: 'm1', profile: 'linus' }], updated_at: 5 }] },
      'groups.state': { room: { room_id: 'r1', name: 'Room' }, driver_status: { pending_actions: [] } },
      'groups.log': { events: [{ room_id: 'r1', seq: 1, event_id: 'e1', kind: 'message.member', actor: { kind: 'member', id: 'm1' }, payload: { text: 'hi' } }], cursor: 1, latest_seq: 1, has_more: false, authority: { gateway_id: 'gw', epoch: 1 } }
    })
    const rpc = new RoomRpc(inner.rpc)
    expect((await roomCapabilities(rpc, 'linus')).driver).toBe(true)
    expect((await listRooms(rpc, 'linus')).rooms[0].roomId).toBe('r1')
    expect((await roomState(rpc, 'linus', 'r1')).driverStatus?.pendingActions).toEqual([])
    const log = await roomLog(rpc, 'linus', 'r1', 0)
    expect(log.events[0].seq).toBe(1)
    expect(log.authority).toEqual({ gatewayId: 'gw', epoch: 1 })
  })

  it('sends a client event_id on groups.send', async () => {
    const inner = fakeRpc({ 'groups.send': { event: { room_id: 'r1', seq: 9, event_id: 'e9', kind: 'message.user', actor: { kind: 'user', id: 'u' }, payload: {} } } })
    const rpc = new RoomRpc(inner.rpc)
    await sendRoomMessage(rpc, 'linus', 'r1', 'client-1', { text: 'hi' })
    expect(inner.calls[0].params).toMatchObject({ room_id: 'r1', event_id: 'client-1', payload: { text: 'hi' } })
  })

  it('sends groups.approve with choice deny and nothing else', async () => {
    const inner = fakeRpc()
    const rpc = new RoomRpc(inner.rpc)
    const action = { kind: 'approval', roomId: 'r1', memberId: 'm1', taskId: 't1', requestId: 'q1', sessionId: 's1', command: 'ls', cwd: null, executionGeneration: 1 }
    await approveRoom(rpc, 'linus', action, 'deny')
    expect(inner.calls[0]).toEqual({ method: 'groups.approve', params: { profile: 'linus', room_id: 'r1', member_id: 'm1', task_id: 't1', execution_generation: 1, choice: 'deny', request_id: 'q1' } })
  })

  it('never lets session / always / all leave the app for a room approval', async () => {
    const inner = fakeRpc()
    const rpc = new RoomRpc(inner.rpc)
    const action = { kind: 'approval', roomId: 'r1', memberId: 'm1', taskId: 't1', requestId: 'q1', sessionId: 's1', command: 'ls', cwd: null, executionGeneration: 1 }
    for (const bad of ['session', 'always', 'all', 'once']) {
      await expect(approveRoom(rpc, 'linus', action, bad)).rejects.toThrow()
    }
    // Nothing was sent.
    expect(inner.calls).toHaveLength(0)
    const wire = JSON.stringify(inner.calls)
    expect(wire).not.toContain('always')
    expect(wire).not.toContain('"all"')
    expect(wire).not.toContain('session')
  })
})
