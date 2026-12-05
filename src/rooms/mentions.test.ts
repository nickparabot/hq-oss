import { roomMentionRoster, filterRoomMentions, roomSendPayload, ROOM_BROADCAST_HANDLES } from './mentions'
import type { RoomRosterMember } from './types'

const members: RoomRosterMember[] = [
  { memberId: 'm-linus', profile: 'linus', displayName: 'Linus', handle: 'linus' },
  { memberId: 'm-anton', profile: 'anton', displayName: 'Anton', handle: 'anton' }
]

describe('B2 room mentions (spec B.2)', () => {
  it('offers the room’s members plus @all and @everyone only', () => {
    const roster = roomMentionRoster(members)
    expect(roster.map((c) => c.handle)).toEqual(['linus', 'anton', 'all', 'everyone'])
    expect(roster.filter((c) => c.broadcast).map((c) => c.broadcast)).toEqual([...ROOM_BROADCAST_HANDLES])
  })

  it('never lets a member shadow a broadcast handle', () => {
    const roster = roomMentionRoster([...members, { memberId: 'm3', profile: 'all', displayName: 'All', handle: '' }])
    const handles = roster.map((c) => c.handle)
    expect(new Set(handles).size).toBe(handles.length)
    expect(handles.filter((h) => h === 'all')).toHaveLength(1)
  })

  it('filters by prefix, broadcasts last when nothing is typed', () => {
    const roster = roomMentionRoster(members)
    expect(filterRoomMentions(roster, '').map((c) => c.handle)).toEqual(['linus', 'anton', 'all', 'everyone'])
    expect(filterRoomMentions(roster, 'an').map((c) => c.handle)).toEqual(['anton'])
    expect(filterRoomMentions(roster, 'ev').map((c) => c.handle)).toEqual(['everyone'])
  })

  it('builds the send payload with member mentions and a broadcast', () => {
    expect(roomSendPayload('hi', ['m-linus'], 'all')).toEqual({ text: 'hi', mentions: [{ kind: 'member', id: 'm-linus' }], broadcast: 'all' })
    expect(roomSendPayload('hi')).toEqual({ text: 'hi' })
  })
})
