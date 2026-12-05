/**
 * Room approvals (HQ v2 chats spec Part B.2/B.4, HQ-RS-1; AC-RM5; card t_ef78bdaf).
 *
 * The phone is **Deny-only for the whole 0.22.2 era**:
 *  - the pending-approval payload carries a redacted `command` and **no `cwd` key at all**
 *    (`tools/approval.py`, `server.py::_pending_approval_request_payload`), so the "missing
 *    working directory disables Approve" rule (RC-10) disables it for every room approval;
 *  - so the sheet offers Deny and "Approve on Desktop" and **no Approve control**, and
 *  - the client sends `groups.approve` with `choice: 'deny'` and nothing else.
 *
 * Room approvals never go through `approval.respond` (HQ-RS-2): that is the bypass the FU-B6 guard
 * closes, and this module has no path to it.
 *
 * Approval data (`session_id`, `request_id`, the command) is held **in memory only** — never written
 * to the room cache, drafts or logs (Anton RC-8). `PendingApprovalMemory` is that memory; it has no
 * persistence hook by construction, and the store test asserts nothing from it reaches storage.
 */
import type { PendingRoomAction } from './types'

/** The era gate. False until `cwd` ships upstream (FU-B7) *and* FU-B6 is verified (AC-RM5). */
export const ROOM_APPROVE_ERA_OPEN = false

export const APPROVE_ON_DESKTOP = 'Approve on Desktop'

export interface GroupsApproveParams {
  room_id: string
  member_id: string
  task_id: string
  execution_generation: number
  choice: 'once' | 'deny'
  request_id: string
}

export function roomApprovals(status: { pendingActions: readonly PendingRoomAction[] } | null): PendingRoomAction[] {
  if (!status) return []
  return status.pendingActions.filter((a) => a.kind === 'approval')
}

/**
 * A working directory is present only when the payload carried a non-empty `cwd`. `null` means the
 * key did not exist (0.22.2) and is treated the same as empty: Approve is off either way.
 */
export function hasWorkingDirectory(a: Pick<PendingRoomAction, 'cwd'>): boolean {
  return typeof a.cwd === 'string' && a.cwd.trim() !== ''
}

/** Approve is offered only when the command and the working directory are both present (RC-10). */
export function approveEnabled(a: Pick<PendingRoomAction, 'command' | 'cwd'>, eraOpen = ROOM_APPROVE_ERA_OPEN): boolean {
  if (!eraOpen) return false
  return a.command.trim() !== '' && hasWorkingDirectory(a)
}

/** The only choice the phone may send. Deny in the 0.22.2 era; `once` only after the revival gate. */
export function approveChoice(a: Pick<PendingRoomAction, 'command' | 'cwd'>, eraOpen = ROOM_APPROVE_ERA_OPEN): 'deny' | 'once' {
  return approveEnabled(a, eraOpen) ? 'once' : 'deny'
}

export class RoomApprovalError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.name = 'RoomApprovalError'
    this.code = code
  }
}

/**
 * Build the `groups.approve` params. Rejects every choice but `deny` unless the era is open *and*
 * Approve is actually enabled for this action — so a `once` can never leave the app for a room
 * approval in the 0.22.2 era (AC-RM5 (b)). `session`, `always` and `all` are never accepted.
 */
export function buildGroupsApprove(a: PendingRoomAction, choice: string, eraOpen = ROOM_APPROVE_ERA_OPEN): GroupsApproveParams {
  if (choice !== 'deny' && choice !== 'once') throw new RoomApprovalError('choice_not_allowed')
  if (choice === 'once' && !approveEnabled(a, eraOpen)) throw new RoomApprovalError('approve_disabled')
  if (!a.roomId || !a.memberId || !a.taskId) throw new RoomApprovalError('incomplete_action')
  return {
    room_id: a.roomId,
    member_id: a.memberId,
    task_id: a.taskId,
    execution_generation: a.executionGeneration,
    choice: choice as 'once' | 'deny',
    request_id: a.requestId
  }
}

/**
 * In-memory store for pending-approval data (RC-8). Deliberately holds nothing on disk: no cache
 * reference, no serialisation. Cleared when the room is left or the app restarts.
 */
export class PendingApprovalMemory {
  private readonly map = new Map<string, PendingRoomAction>()

  private static key(a: Pick<PendingRoomAction, 'roomId' | 'taskId' | 'memberId'>): string {
    return `${a.roomId}\u0000${a.memberId}\u0000${a.taskId}`
  }

  put(a: PendingRoomAction): void {
    if (a.kind !== 'approval') return
    this.map.set(PendingApprovalMemory.key(a), a)
  }

  /** Replace the whole set for a room from a fresh `groups.state` read. */
  putAll(roomId: string, actions: readonly PendingRoomAction[]): void {
    this.forgetRoom(roomId)
    for (const a of actions) this.put(a)
  }

  get(a: Pick<PendingRoomAction, 'roomId' | 'taskId' | 'memberId'>): PendingRoomAction | null {
    return this.map.get(PendingApprovalMemory.key(a)) ?? null
  }

  forgetRoom(roomId: string): void {
    for (const k of [...this.map.keys()]) if (k.startsWith(`${roomId}\u0000`)) this.map.delete(k)
  }

  clear(): void {
    this.map.clear()
  }

  get size(): number {
    return this.map.size
  }
}
