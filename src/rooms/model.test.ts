import { roomHomeRow, roomMatches, roomMentionsOf, roomNeedsItems, roomRows, roomWaitingCount } from './model'
import type { PendingRoomAction, RoomEventView, RoomSummary } from './types'

const members = [
  { memberId: 'm-linus', profile: 'linus', displayName: 'Linus', handle: 'linus' },
  { memberId: 'm-anton', profile: 'anton', displayName: 'Anton', handle: 'anton' }
]

const room: RoomSummary = {
  roomId: 'r1',
  name: 'Deploy room',
  members,
  authorityGatewayId: 'gw1',
  authorityEpoch: 1,
  revision: 2,
  createdAt: 10,
  updatedAt: 100,
  latestSeq: 5,
  disbandedAt: null,
  latestLine: ''
}

describe('B2 Home row (AC-RM1)', () => {
  it('is a Conversation with faces, member count and preview', () => {
    const row = roomHomeRow(room, members, 'Linus: green')
    expect(row.kind).toBe('conversation')
    expect(row.name).toBe('Deploy room')
    expect(row.memberCount).toBe(2)
    expect(row.faces).toHaveLength(2)
    expect(row.preview).toBe('Linus: green')
    expect(row.lastActive).toBe(100)
  })

  it('falls back to the member count when the backend sends no preview', () => {
    expect(roomHomeRow(room).preview).toBe('2 members')
  })

  it('drops disbanded rooms and sorts newest first', () => {
    const rows = roomRows([
      room,
      { ...room, roomId: 'r2', name: 'Old', updatedAt: 50 },
      { ...room, roomId: 'r3', name: 'Gone', disbandedAt: 5 }
    ])
    expect(rows.map((r) => r.roomId)).toEqual(['r1', 'r2'])
  })

  it('searches by name and id', () => {
    const row = roomHomeRow(room)
    expect(roomMatches(row, 'deploy')).toBe(true)
    expect(roomMatches(row, 'r1')).toBe(true)
    expect(roomMatches(row, 'zzz')).toBe(false)
  })
})

describe('B2 room @user mentions (R-3)', () => {
  const events: RoomEventView[] = [
    { roomId: 'r1', seq: 1, eventId: 'e1', kind: 'message.member', actor: { kind: 'member', id: 'm-linus' }, payload: { text: 'hi' }, createdAt: 1 },
    { roomId: 'r1', seq: 2, eventId: 'e2', kind: 'message.member', actor: { kind: 'member', id: 'm-anton' }, payload: { text: 'kuda?', mentions: [{ kind: 'user', id: 'user' }] }, createdAt: 2 },
    { roomId: 'r1', seq: 3, eventId: 'e3', kind: 'message.member', actor: { kind: 'member', id: 'm-linus' }, payload: { text: 'and?', mention_user: true }, createdAt: 3 }
  ]

  it('finds member messages that name the user', () => {
    const mentions = roomMentionsOf(events, members, (id) => members.find((m) => m.memberId === id)?.displayName ?? '')
    expect(mentions.map((m) => m.memberId)).toEqual(['m-anton', 'm-linus'])
    expect(mentions[0].agentName).toBe('Anton')
  })

  it('ignores messages that do not mention the user', () => {
    expect(roomMentionsOf([events[0]], members, () => '')).toEqual([])
  })
})

describe('B2 Needs you (AC-RM4)', () => {
  const rosterOf = () => members
  const approval: PendingRoomAction = { kind: 'approval', roomId: 'r1', memberId: 'm-linus', taskId: 't1', requestId: 'q1', sessionId: 's1', command: 'rm -rf /', cwd: null, executionGeneration: 1 }

  it('makes a mention a T0 with "Open room"', () => {
    const items = roomNeedsItems({ rooms: [room], rosterOf, mentions: [{ roomId: 'r1', memberId: 'm-anton', agentName: 'Anton', at: 5 }] })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'mention', tier: 'T0', action: 'open_room' })
    expect(items[0].question).toBe('Anton asked for you in Deploy room')
  })

  it('makes an approval a T1 that never carries the command', () => {
    const items = roomNeedsItems({ rooms: [room], rosterOf, approvals: [approval] })
    expect(items[0]).toMatchObject({ kind: 'approval', tier: 'T1', action: 'deny_approval' })
    expect(JSON.stringify(items[0])).not.toContain('rm -rf /')
    expect(JSON.stringify(items[0])).not.toContain('q1')
    expect(JSON.stringify(items[0])).not.toContain('s1')
  })

  it('counts a room’s open items for its amber badge', () => {
    const items = roomNeedsItems({
      rooms: [room],
      rosterOf,
      mentions: [{ roomId: 'r1', memberId: 'm-anton', agentName: 'Anton', at: 5 }],
      approvals: [approval]
    })
    expect(roomWaitingCount(items, 'r1')).toBe(2)
    expect(roomWaitingCount(items, 'r2')).toBe(0)
  })
})
