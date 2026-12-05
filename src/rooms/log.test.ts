import { ROOM_CACHE_TTL_MS, ROOM_EVENT_CAP, authorityChanged, cacheExpired, dividerIndex, emptyLog, mergePage, trimCap } from './log'
import type { RoomEventView } from './types'

function ev(seq: number): RoomEventView {
  return { roomId: 'r1', seq, eventId: `e${seq}`, kind: 'message.member', actor: { kind: 'member', id: 'm1' }, payload: { text: `t${seq}` }, createdAt: seq }
}

const auth = { gatewayId: 'gw1', epoch: 1 }

describe('B2 room log at rest (RC-8 / AC-RM8)', () => {
  it('keeps at most 200 events, newest kept', () => {
    const events = Array.from({ length: 260 }, (_, i) => ev(i + 1))
    const { events: kept, dropped } = trimCap(events)
    expect(kept).toHaveLength(ROOM_EVENT_CAP)
    expect(kept[0].seq).toBe(61)
    expect(kept[kept.length - 1].seq).toBe(260)
    expect(dropped).toBe(60)
  })

  it('appends pages in arrival order and dedupes by seq', () => {
    let log = emptyLog(auth, 1000)
    log = mergePage(log, { events: [ev(1), ev(2)], authority: auth, hasMore: false, latestSeq: 2 }, 1000)
    log = mergePage(log, { events: [ev(2), ev(3)], authority: auth, hasMore: false, latestSeq: 3 }, 1000)
    expect(log.events.map((e) => e.seq)).toEqual([1, 2, 3])
    expect(log.seq).toBe(3)
    expect(log.openedAt).toBe(1000)
  })

  it('caps the merged log at 200 and reports older ones exist', () => {
    let log = emptyLog(auth, 1)
    const page = { events: Array.from({ length: 250 }, (_, i) => ev(i + 1)), authority: auth, hasMore: true, latestSeq: 250 }
    log = mergePage(log, page, 1)
    expect(log.events).toHaveLength(ROOM_EVENT_CAP)
    expect(log.hasMore).toBe(true)
  })

  it('drops the cache and reloads from the tail on an authority change', () => {
    let log = emptyLog(auth, 1)
    log = mergePage(log, { events: [ev(1), ev(2)], authority: auth, hasMore: false, latestSeq: 2 }, 1)
    const promoted = { gatewayId: 'gw2', epoch: 5 }
    expect(authorityChanged(log, promoted)).toBe(true)
    log = mergePage(log, { events: [ev(7)], authority: promoted, hasMore: false, latestSeq: 7 }, 2000)
    expect(log.events.map((e) => e.seq)).toEqual([7])
    expect(log.authority).toEqual(promoted)
  })

  it('treats a same-authority page as the same room', () => {
    const log = emptyLog(auth, 1)
    expect(authorityChanged(log, { gatewayId: 'gw1', epoch: 1 })).toBe(false)
    // An unset cached authority is not a change.
    expect(authorityChanged(emptyLog({ gatewayId: '', epoch: 0 }), { gatewayId: 'gw1', epoch: 1 })).toBe(false)
  })

  it('places the "New since you were here" divider at the stored seq', () => {
    const events = [ev(1), ev(2), ev(3), ev(4)]
    expect(dividerIndex(events, 2)).toBe(2)
    expect(dividerIndex(events, 4)).toBe(4)
    expect(dividerIndex(events, 0)).toBe(0)
  })

  it('expires a cache 30 days after the room was last opened', () => {
    const state = { openedAt: 1000 }
    expect(cacheExpired(state, 1000 + ROOM_CACHE_TTL_MS)).toBe(false)
    expect(cacheExpired(state, 1000 + ROOM_CACHE_TTL_MS + 1)).toBe(true)
    expect(cacheExpired({ openedAt: 0 }, 10 ** 12)).toBe(false)
  })
})
