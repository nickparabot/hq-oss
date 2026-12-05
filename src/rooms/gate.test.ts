import { PHONE_ROOM_METHODS, REFUSED_ROOM_METHODS, ROOMS_REASONS, UNASKED_ROOMS_FLAG, isPhoneRoomMethod, isRoomsReason, parseCapabilities, parseRoomsFlag, roomsAvailable, roomsSupported, rosterEditable, ROOM_NEVER_METHODS } from './gate'

describe('B2 capability gate and method allowlist', () => {
  it('partitions the gateway’s 18 groups.* methods into 11 phone + 7 refused, with no overlap', () => {
    expect(PHONE_ROOM_METHODS).toHaveLength(11)
    expect(REFUSED_ROOM_METHODS).toHaveLength(7)
    const all = new Set<string>([...PHONE_ROOM_METHODS, ...REFUSED_ROOM_METHODS])
    expect(all.size).toBe(18)
    for (const m of PHONE_ROOM_METHODS) expect(REFUSED_ROOM_METHODS).not.toContain(m)
  })

  it('never treats approval.respond as a room method', () => {
    expect(isPhoneRoomMethod('approval.respond')).toBe(false)
    expect(ROOM_NEVER_METHODS).toContain('approval.respond')
    for (const m of ROOM_NEVER_METHODS) expect(isPhoneRoomMethod(m)).toBe(false)
  })

  it('refuses the authority and peer methods', () => {
    for (const m of REFUSED_ROOM_METHODS) expect(isPhoneRoomMethod(m)).toBe(false)
  })

  it('parses capabilities defensively', () => {
    expect(parseCapabilities(null)).toEqual({ driver: false, methods: [], protocolVersion: 0 })
    expect(parseCapabilities({ driver: 'yes', methods: 'x' })).toEqual({ driver: false, methods: [], protocolVersion: 0 })
    expect(parseCapabilities({ driver: true, methods: ['groups.list', 7, 'groups.state'], protocol_version: 3 })).toEqual({
      driver: true,
      methods: ['groups.list', 'groups.state'],
      protocolVersion: 3
    })
  })

  it('shows no rooms without driver: true', () => {
    expect(roomsSupported({ driver: false, methods: ['groups.list', 'groups.state', 'groups.log'], protocolVersion: 1 })).toBe(false)
  })

  it('needs driver: true AND the read methods advertised', () => {
    const ok = { driver: true, methods: ['groups.list', 'groups.state', 'groups.log'], protocolVersion: 1 }
    expect(roomsSupported(ok)).toBe(true)
    expect(roomsSupported({ ...ok, methods: ['groups.list', 'groups.state'] })).toBe(false)
    expect(roomsSupported({ ...ok, methods: ['groups.list', 'groups.log'] })).toBe(false)
  })

  it('keeps membership read-only until a roster method is advertised (FU-B3)', () => {
    expect(rosterEditable({ driver: true, methods: ['groups.list'], protocolVersion: 1 })).toBe(false)
    expect(rosterEditable({ driver: true, methods: ['groups.list', 'groups.members.set'], protocolVersion: 1 })).toBe(true)
  })

  it('parses the connector rooms flag, failing closed (C-6)', () => {
    // On ONLY when needs_you is exactly boolean true AND reason is 'on'.
    expect(parseRoomsFlag({ needs_you: true, reason: 'on' })).toEqual({ needsYou: true, reason: 'on' })
    expect(parseRoomsFlag({ needs_you: 'true', reason: 'on' })).toEqual({ needsYou: false, reason: 'on' })
    expect(parseRoomsFlag({ needs_you: 1, reason: 'on' })).toEqual({ needsYou: false, reason: 'on' })
    // needs_you true is not enough without the 'on' reason.
    for (const r of ['not_wired', 'connector_disabled', 'migration_pending', 'unreadable'] as const) {
      expect(parseRoomsFlag({ needs_you: true, reason: r }).needsYou).toBe(false)
    }
  })

  it('reads an absent or non-object flag as a backend without rooms yet (not_wired, C-6)', () => {
    for (const raw of [undefined, null, 'on', 7, [], true]) {
      expect(parseRoomsFlag(raw)).toEqual({ needsYou: false, reason: 'not_wired' })
    }
  })

  it('reads a reason this build does not declare as unknown, never as off (C-6)', () => {
    expect(parseRoomsFlag({ needs_you: true, reason: 'something_new' })).toEqual({ needsYou: false, reason: null })
    expect(parseRoomsFlag({ needs_you: true })).toEqual({ needsYou: false, reason: null })
    expect(parseRoomsFlag({ needs_you: true, reason: 7 })).toEqual({ needsYou: false, reason: null })
  })

  it('gates on the conjunction: the gateway capability AND the connector flag (C-6)', () => {
    const okCap = { driver: true, methods: ['groups.list', 'groups.state', 'groups.log'], protocolVersion: 1 }
    const on = parseRoomsFlag({ needs_you: true, reason: 'on' })
    expect(roomsAvailable(okCap, on)).toBe(true)
    // Either half failing closes the gate; the flag can only ever remove rooms.
    expect(roomsAvailable(okCap, UNASKED_ROOMS_FLAG)).toBe(false)
    expect(roomsAvailable(okCap, { needsYou: false, reason: 'not_wired' })).toBe(false)
    expect(roomsAvailable({ ...okCap, driver: false }, on)).toBe(false)
    expect(roomsAvailable({ ...okCap, methods: ['groups.list'] }, on)).toBe(false)
  })

  it('isRoomsReason covers exactly the five declared literals', () => {
    for (const r of ROOMS_REASONS) expect(isRoomsReason(r)).toBe(true)
    expect(isRoomsReason('on ')).toBe(false)
    expect(isRoomsReason('unknown')).toBe(false)
    expect(isRoomsReason('')).toBe(false)
  })
})
