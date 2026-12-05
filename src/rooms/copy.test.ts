import { readFileSync } from 'fs'
import { join } from 'path'

import { roomsLine } from './copy'
import { ROOMS_REASONS, UNASKED_ROOMS_FLAG, isRoomsReason, parseRoomsFlag, type RoomsReason } from './gate'

/**
 * The connector's own declared set, read from source so drift is a test failure and not a silent
 * fallback. `ROOMS_REASONS` is the closed set of `features.rooms.reason` literals
 * (connector/hq/hq_connector/__init__.py).
 */
function declaredReasonLiterals(): string[] {
  const path = join(__dirname, '..', '..', 'connector', 'hq', 'hq_connector', '__init__.py')
  const src = readFileSync(path, 'utf8')
  const block = /ROOMS_REASONS\s*=\s*frozenset\(\{([\s\S]*?)\}\)/.exec(src)
  if (!block) throw new Error(`no ROOMS_REASONS frozenset in ${path}`)
  return [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
}

/** The line for a declared literal, as the flag would carry it. */
const lineFor = (reason: RoomsReason) => roomsLine({ needsYou: reason === 'on', reason })

describe('rooms line copy (C-6)', () => {
  it('is total over the connector’s own declared literals, and declares no more', () => {
    const declared = declaredReasonLiterals()
    expect(declared).toHaveLength(5)
    expect([...ROOMS_REASONS].sort()).toEqual([...declared].sort())
    for (const r of declared) expect(isRoomsReason(r)).toBe(true)
  })

  it('gives each declared literal a DISTINCT sentence', () => {
    const texts = ROOMS_REASONS.map((r) => lineFor(r).text)
    expect(new Set(texts).size).toBe(ROOMS_REASONS.length)
  })

  it('carries the verbatim sentence and tone for each literal', () => {
    expect(lineFor('on')).toEqual({ text: 'Rooms: on', tone: 'ok' })
    expect(lineFor('not_wired')).toEqual({ text: "Rooms off — this backend hasn't been updated for rooms yet", tone: 'off' })
    expect(lineFor('connector_disabled')).toEqual({ text: 'Rooms off — turned off for this backend', tone: 'off' })
    expect(lineFor('migration_pending')).toEqual({ text: 'Rooms off — this backend is still updating, so rooms will be available shortly', tone: 'off' })
    expect(lineFor('unreadable')).toEqual({ text: "Couldn't tell whether rooms are available here", tone: 'gap' })
  })

  it('tones: ok for on, off for the three off literals, gap for unreadable and the couldn’t-ask case', () => {
    expect(lineFor('on').tone).toBe('ok')
    for (const r of ['not_wired', 'connector_disabled', 'migration_pending'] as const) expect(lineFor(r).tone).toBe('off')
    expect(lineFor('unreadable').tone).toBe('gap')
    expect(roomsLine(UNASKED_ROOMS_FLAG).tone).toBe('gap')
  })

  it('an absent flag reads as the not_wired sentence (an older backend, a fact, not a gap)', () => {
    expect(roomsLine(parseRoomsFlag(undefined))).toEqual(lineFor('not_wired'))
    expect(roomsLine(parseRoomsFlag(null)).text).toBe("Rooms off — this backend hasn't been updated for rooms yet")
  })

  it('an undeclared literal reaches the fallback, and nothing else does', () => {
    const unknown = roomsLine(parseRoomsFlag({ needs_you: true, reason: 'brand_new_state' }))
    expect(unknown).toEqual({ text: 'Rooms are unavailable here', tone: 'gap' })
    // No declared literal (nor the couldn't-ask case) may print the fallback.
    for (const r of ROOMS_REASONS) expect(lineFor(r).text).not.toBe(unknown.text)
    expect(roomsLine(UNASKED_ROOMS_FLAG).text).not.toBe(unknown.text)
    // The gap sentence is not a member of the "off" family.
    for (const r of ['not_wired', 'connector_disabled', 'migration_pending'] as const) expect(unknown.text).not.toBe(lineFor(r).text)
  })
})
