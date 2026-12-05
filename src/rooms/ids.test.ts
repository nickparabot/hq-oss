/** Client-minted ids are unique per call and stable in shape (AC-RM3). */
import { newEventId, newRoomId } from './ids'

describe('room ids', () => {
  it('mints a distinct room id per call', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newRoomId()))
    expect(ids.size).toBe(200)
    for (const id of ids) expect(id).toMatch(/^room-[A-Za-z0-9-]{8,}$/)
  })

  it('mints a distinct event id per call', () => {
    const a = newEventId()
    const b = newEventId()
    expect(a).not.toBe(b)
    expect(a).toMatch(/^ev-[A-Za-z0-9-]{8,}$/)
  })
})