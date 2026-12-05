import { latestLineFor, memberCountText, speakerFor, stackedFaces, UNKNOWN_MEMBER_NAME } from './roster'
import type { RoomRosterMember } from './types'

const roster: RoomRosterMember[] = [
  { memberId: 'm-linus', profile: 'linus', displayName: 'Linus', handle: 'linus' },
  { memberId: 'm-anton', profile: 'anton', displayName: 'Anton', handle: 'anton' },
  { memberId: 'm-meredith', profile: 'meredith', displayName: 'Meredith', handle: 'meredith' }
]

describe('B2 speaker resolution (RC-7 / AC-RM2a)', () => {
  it('resolves the speaker from actor.id, never display_name', () => {
    // The event claims "Linus" in its display name, but its server-owned id is Anton's.
    const line = speakerFor({ actor: { kind: 'member', id: 'm-anton' } }, roster)
    expect(line.name).toBe('Anton')
    expect(line.memberId).toBe('m-anton')
    expect(line.isMember).toBe(true)
  })

  it('shows Unknown member with no face for an id not in the roster', () => {
    const line = speakerFor({ actor: { kind: 'member', id: 'm-ghost' } }, roster)
    expect(line.name).toBe(UNKNOWN_MEMBER_NAME)
    expect(line.memberId).toBe('')
    expect(line.isMember).toBe(false)
    expect(line.role).toBe('unknown')
  })

  it('names the human for a user actor and the room for a system actor', () => {
    expect(speakerFor({ actor: { kind: 'user', id: 'u-1' } }, roster).role).toBe('user')
    expect(speakerFor({ actor: { kind: 'gateway', id: 'gw' } }, roster).role).toBe('system')
    expect(speakerFor({ actor: { kind: 'system', id: 'sys' } }, roster).role).toBe('system')
  })

  it('falls back to the profile when a member has no display name', () => {
    const r: RoomRosterMember[] = [{ memberId: 'm1', profile: 'nick', displayName: '', handle: '' }]
    expect(speakerFor({ actor: { kind: 'member', id: 'm1' } }, r).name).toBe('nick')
  })
})

describe('stacked faces (spec B.2: 3, then +n)', () => {
  it('shows at most three faces and counts the rest', () => {
    expect(stackedFaces(roster)).toEqual({ faces: roster, extra: 0 })
    const five = [...roster, { memberId: 'm4', profile: 'n', displayName: 'Nick', handle: '' }, { memberId: 'm5', profile: 'w', displayName: 'Warren', handle: '' }]
    const out = stackedFaces(five)
    expect(out.faces).toHaveLength(3)
    expect(out.extra).toBe(2)
  })

  it('dedupes by member id', () => {
    const dup = [...roster, { memberId: 'm-linus', profile: 'linus', displayName: 'Linus', handle: '' }]
    expect(stackedFaces(dup).faces).toHaveLength(3)
  })
})

describe('Home row preview', () => {
  it('is "<speaker>: <text>" from the latest event', () => {
    const line = latestLineFor({ actor: { kind: 'member', id: 'm-linus' }, payload: { text: 'Deploy is green' } }, roster)
    expect(line).toBe('Linus: Deploy is green')
  })

  it('is empty with no text, and cuts a long first line', () => {
    expect(latestLineFor({ actor: { kind: 'member', id: 'm-linus' }, payload: {} }, roster)).toBe('')
    expect(latestLineFor(null, roster)).toBe('')
    const long = latestLineFor({ actor: { kind: 'member', id: 'm-linus' }, payload: { text: 'x'.repeat(300) } }, roster)
    expect(long.endsWith('…')).toBe(true)
    expect(long.length).toBeLessThanOrEqual(128)
  })

  it('counts members', () => {
    expect(memberCountText(1)).toBe('1 member')
    expect(memberCountText(4)).toBe('4 members')
  })
})
