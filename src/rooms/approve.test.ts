import { APPROVE_ON_DESKTOP, PendingApprovalMemory, RoomApprovalError, approveChoice, approveEnabled, buildGroupsApprove, hasWorkingDirectory, roomApprovals } from './approve'
import { parseDriverStatus } from './types'

function action(over: Record<string, unknown> = {}) {
  return {
    kind: 'approval',
    roomId: 'r1',
    memberId: 'm1',
    taskId: 't1',
    requestId: 'req1',
    sessionId: 's1',
    command: 'rm -rf /tmp/x',
    cwd: null as string | null,
    executionGeneration: 2,
    ...over
  }
}

describe('B2 room approvals (HQ-RS-1, RC-10, AC-RM5)', () => {
  it('reads a missing cwd key as "no working directory" and never crashes', () => {
    const status = parseDriverStatus({ pending_actions: [{ kind: 'approval', task_id: 't1', command: 'ls' }] }, 'r1')
    expect(status?.pendingActions[0].cwd).toBeNull()
    expect(hasWorkingDirectory(status!.pendingActions[0])).toBe(false)
  })

  it('disables Approve for the whole 0.22.2 era (no cwd anywhere)', () => {
    expect(approveEnabled(action())).toBe(false)
    expect(approveEnabled(action({ cwd: '' }))).toBe(false)
    expect(approveChoice(action())).toBe('deny')
  })

  it('would enable Approve only when both command and cwd are present AND the era is open', () => {
    const ok = action({ cwd: '/home/user/work' })
    expect(approveEnabled(ok)).toBe(false) // era closed
    expect(approveEnabled(ok, true)).toBe(true)
    expect(approveEnabled(action({ command: '   ', cwd: '/x' }), true)).toBe(false)
    expect(approveChoice(ok, true)).toBe('once')
  })

  it('builds groups.approve params with choice deny and nothing else', () => {
    expect(buildGroupsApprove(action(), 'deny')).toEqual({
      room_id: 'r1',
      member_id: 'm1',
      task_id: 't1',
      execution_generation: 2,
      choice: 'deny',
      request_id: 'req1'
    })
  })

  it('rejects every choice but deny in the 0.22.2 era', () => {
    for (const bad of ['once', 'session', 'always', 'all']) {
      expect(() => buildGroupsApprove(action(), bad)).toThrow(RoomApprovalError)
    }
    // Even a well-formed action cannot be approved once while the era is closed.
    expect(() => buildGroupsApprove(action({ cwd: '/x' }), 'once')).toThrow(RoomApprovalError)
  })

  it('rejects an incomplete action', () => {
    expect(() => buildGroupsApprove(action({ taskId: '' }), 'deny')).toThrow(RoomApprovalError)
  })

  it('filters pending actions to approvals', () => {
    const status = parseDriverStatus({ pending_actions: [{ kind: 'approval', task_id: 'a' }, { kind: 'retry', task_id: 'b' }] }, 'r1')
    expect(roomApprovals(status)).toHaveLength(1)
    expect(roomApprovals(null)).toEqual([])
  })

  it('keeps approval data in memory only, and clears it on leave', () => {
    const mem = new PendingApprovalMemory()
    const a = action() as unknown as ReturnType<typeof action> & { kind: string }
    mem.putAll('r1', [a as never])
    expect(mem.size).toBe(1)
    expect(mem.get(a)).not.toBeNull()
    mem.forgetRoom('r1')
    expect(mem.size).toBe(0)
  })

  it('offers "Approve on Desktop" as the era’s only approve affordance', () => {
    expect(APPROVE_ON_DESKTOP).toBe('Approve on Desktop')
  })
})
