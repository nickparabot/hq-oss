/**
 * The rooms line on a backend row (HQ v2 chats spec Part B.2, C-6). One sentence per state, total
 * over the connector's declared `features.rooms.reason` literals and their `needs_you`
 * (connector/hq/hq_connector/__init__.py: `ROOMS_REASONS`), plus a fallback reachable only from a
 * literal a newer backend adds.
 *
 * The row always carries a line, on and off, so "no rooms here yet" and "rooms are off here" never
 * look alike: on launch day that difference is the whole diagnostic.
 *
 * The tone is not a colour — the UI maps it to ink (D0 tokens). `gap` means the state could not be
 * learned (a flag this build cannot read, or a probe that never answered) and must NOT read like the
 * calm or the off tone: an unreadable capability is a silence, and reading it as "off" would be a
 * claim the phone cannot make.
 */
import { ROOMS_REASONS, type RoomsFlag, type RoomsReason } from './gate'

export type RoomsTone = 'ok' | 'off' | 'gap'

export interface RoomsLine {
  text: string
  tone: RoomsTone
}

/**
 * The five declared literals, each with a DISTINCT sentence. Total by construction: the key type is
 * `RoomsReason`, so dropping a literal is a compile error, and a test proves the wording against the
 * connector's own set.
 */
const COPY: Record<RoomsReason, RoomsLine> = {
  on: { text: 'Rooms: on', tone: 'ok' },
  not_wired: { text: "Rooms off — this backend hasn't been updated for rooms yet", tone: 'off' },
  connector_disabled: { text: 'Rooms off — turned off for this backend', tone: 'off' },
  migration_pending: { text: 'Rooms off — this backend is still updating, so rooms will be available shortly', tone: 'off' },
  // Never the "off" family: `unreadable` is the server saying it cannot tell, not that rooms are off.
  unreadable: { text: "Couldn't tell whether rooms are available here", tone: 'gap' }
}

/** Only for a reason this build does not declare (a newer backend): a gap, not an off state. */
const FALLBACK: RoomsLine = { text: 'Rooms are unavailable here', tone: 'gap' }

/** The line for a parsed flag. `reason: null` is an undeclared literal, never an off state. */
export function roomsLine(flag: RoomsFlag): RoomsLine {
  return flag.reason === null ? FALLBACK : COPY[flag.reason]
}

/**
 * The unsupported screen's copy — the block the in-room and the new-room screens both land on
 * whenever the gate fails, for **any** reason. The screen knows the flag (the store keeps it), so it
 * must not print one reason's sentence for another's.
 *
 * Split by the same axis the row's line is: the **off family keeps the sentence both screens have
 * always shown**; a **gap** does not. "This backend does not host rooms yet." is the `not_wired`
 * claim, and "Rooms aren't available on this backend." makes the same claim, so neither may be
 * printed for a reason that is not off — a probe that never answered (`unreadable`, the F4 flag) or
 * a literal this build does not declare (`null`) is a silence, and the phone cannot claim it read
 * the backend. A gap's sentence from `roomsLine` is therefore the whole message: title only, no
 * body, exactly as the unpaired state is drawn.
 *
 * The sentences themselves are NOT re-worded here: they come from `roomsLine`, the one source the
 * BackendsSheet row already uses, so a row and the screen it opens never disagree.
 */
export interface RoomsUnsupportedCopy {
  title: string
  body?: string
}

/** The off family's unsupported screen: unchanged, the sentence both screens have always shown. */
const UNSUPPORTED_OFF: RoomsUnsupportedCopy = {
  title: "Rooms aren't available on this backend.",
  body: 'This backend does not host rooms yet.'
}

/** The unsupported screen's title/body for this flag: a gap reads as a gap, an off reason as off. */
export function roomsUnsupportedCopy(flag: RoomsFlag): RoomsUnsupportedCopy {
  const line = roomsLine(flag)
  return line.tone === 'gap' ? { title: line.text } : UNSUPPORTED_OFF
}

/** The connector's declared literals, re-exported so the copy's totality and wording are testable. */
export const ROOMS_LITERALS: readonly RoomsReason[] = ROOMS_REASONS
