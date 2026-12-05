/**
 * The app's `groups.*` RPC surface for hosted rooms (HQ v2 chats spec Part B.2; card t_ef78bdaf).
 *
 * Eleven methods, and no others (HQ-RS-3). Every call goes through `RoomRpc`, which refuses any
 * method outside `PHONE_ROOM_METHODS` and — critically — has no path to `approval.respond`
 * (HQ-RS-2): a room approval is `groups.approve` with `choice: 'deny'` (see approve.ts). A test on
 * this layer asserts both, and that no `session` / `always` / `all` ever leaves the app.
 *
 * The server's own hard caps (10 messages per send, 3 rounds) are the server's: HQ shows the
 * refusal text the server returns and never re-implements a cap here.
 */
import { buildGroupsApprove, type GroupsApproveParams } from './approve'
import { isPhoneRoomMethod, parseCapabilities, type PhoneRoomMethod, type RoomsCapability } from './gate'
import {
  parseAuthority,
  parseDriverStatus,
  parseEvent,
  parseRoom,
  parseRoomList,
  type PendingRoomAction,
  type RoomAuthority,
  type RoomDriverStatusView,
  type RoomEventView,
  type RoomSummary
} from './types'

export interface Rpc {
  request<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>
}

export class RoomMethodError extends Error {
  readonly method: string
  constructor(method: string) {
    super(`refused room method: ${method}`)
    this.name = 'RoomMethodError'
    this.method = method
  }
}

/**
 * Wraps the socket so only the eleven phone methods can reach it, and records what was called
 * (the allowlist test reads `calls`). `approval.respond` and the seven authority/peer methods are
 * refused here as well as by the connector.
 */
export class RoomRpc {
  readonly calls: string[] = []
  private readonly rpc: Rpc

  constructor(rpc: Rpc) {
    this.rpc = rpc
  }

  async request<T>(method: PhoneRoomMethod, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (!isPhoneRoomMethod(method)) throw new RoomMethodError(method)
    this.calls.push(method)
    return this.rpc.request<T>(method, params)
  }
}

function profileParam(profile: string): Record<string, unknown> {
  return profile ? { profile } : {}
}

export async function roomCapabilities(rpc: RoomRpc, profile: string): Promise<RoomsCapability> {
  return parseCapabilities(await rpc.request<unknown>('groups.capabilities', profileParam(profile)))
}

export async function listRooms(rpc: RoomRpc, profile: string, opts: { limit?: number; offset?: number; includeDisbanded?: boolean } = {}): Promise<{ rooms: RoomSummary[]; nextOffset: number | null }> {
  const params: Record<string, unknown> = { ...profileParam(profile) }
  if (opts.limit != null) params.limit = opts.limit
  if (opts.offset != null) params.offset = opts.offset
  if (opts.includeDisbanded) params.include_disbanded = true
  return parseRoomList(await rpc.request<unknown>('groups.list', params))
}

export interface RoomStateView {
  room: RoomSummary | null
  driverStatus: RoomDriverStatusView | null
}

export async function roomState(rpc: RoomRpc, profile: string, roomId: string): Promise<RoomStateView> {
  const raw = (await rpc.request<unknown>('groups.state', { ...profileParam(profile), room_id: roomId })) as Record<string, unknown>
  return { room: parseRoom(raw?.room), driverStatus: parseDriverStatus(raw?.driver_status, roomId) }
}

export interface RoomLogView {
  events: RoomEventView[]
  authority: RoomAuthority
  hasMore: boolean
  latestSeq: number
}

export async function roomLog(rpc: RoomRpc, profile: string, roomId: string, sinceSeq: number, limit = 100): Promise<RoomLogView> {
  const raw = (await rpc.request<unknown>('groups.log', { ...profileParam(profile), room_id: roomId, since_seq: sinceSeq, limit })) as Record<string, unknown>
  const events = Array.isArray(raw?.events) ? raw.events.map(parseEvent).filter((e): e is RoomEventView => e !== null) : []
  return {
    events,
    authority: parseAuthority(raw?.authority),
    hasMore: raw?.has_more === true,
    latestSeq: typeof raw?.latest_seq === 'number' ? raw.latest_seq : events.reduce((m, e) => Math.max(m, e.seq), 0)
  }
}

/** `groups.send` with a client `event_id`, so a retry never double-posts (AC-RM3). */
export async function sendRoomMessage(rpc: RoomRpc, profile: string, roomId: string, eventId: string, payload: Record<string, unknown>): Promise<RoomEventView | null> {
  const raw = (await rpc.request<unknown>('groups.send', { ...profileParam(profile), room_id: roomId, event_id: eventId, payload })) as Record<string, unknown>
  return parseEvent(raw?.event)
}

export async function stopRoom(rpc: RoomRpc, profile: string, roomId: string): Promise<number> {
  const raw = (await rpc.request<unknown>('groups.stop', { ...profileParam(profile), room_id: roomId })) as Record<string, unknown>
  return typeof raw?.cancelled === 'number' ? raw.cancelled : 0
}

export async function retryRoom(rpc: RoomRpc, profile: string, roomId: string, taskId: string): Promise<boolean> {
  const raw = (await rpc.request<unknown>('groups.retry', { ...profileParam(profile), room_id: roomId, task_id: taskId })) as Record<string, unknown>
  return raw?.retried === true
}

export async function renameRoom(rpc: RoomRpc, profile: string, roomId: string, eventId: string, name: string): Promise<RoomSummary | null> {
  const raw = (await rpc.request<unknown>('groups.rename', { ...profileParam(profile), room_id: roomId, event_id: eventId, name })) as Record<string, unknown>
  return parseRoom(raw?.room)
}

export async function disbandRoom(rpc: RoomRpc, profile: string, roomId: string): Promise<boolean> {
  const raw = (await rpc.request<unknown>('groups.disband', { ...profileParam(profile), room_id: roomId })) as Record<string, unknown>
  return !!raw?.tombstone
}

export async function createRoom(rpc: RoomRpc, profile: string, roomId: string, name: string, members: Record<string, unknown>[]): Promise<RoomSummary | null> {
  const raw = (await rpc.request<unknown>('groups.create', { ...profileParam(profile), room_id: roomId, name, members })) as Record<string, unknown>
  return parseRoom(raw?.room)
}

/**
 * Room approvals go through `groups.approve` only, never `approval.respond` (HQ-RS-2). The params
 * are built by approve.ts, which rejects anything but Deny in the 0.22.2 era.
 */
export async function approveRoom(rpc: RoomRpc, profile: string, action: PendingRoomAction, choice: string): Promise<Record<string, unknown>> {
  const params: GroupsApproveParams = buildGroupsApprove(action, choice)
  return rpc.request<Record<string, unknown>>('groups.approve', { ...profileParam(profile), ...params })
}

