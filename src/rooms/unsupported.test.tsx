/**
 * The unsupported rooms render is REASON-APPROPRIATE (design gate, Joan's blocking condition on the
 * launch pin `c22b74a`; card t_67cc4bf1).
 *
 * Both screens return early with the same block whenever the store resolves `status:
 * 'unsupported'` — which happens for every reason: a probe that never answered (`unreadable`, the
 * F4 flag the registry drops), an old backend (`not_wired`), a backend with rooms turned off
 * (`connector_disabled`), one still migrating (`migration_pending`), and a literal this build does
 * not declare (`null`). Before the fix both printed the `not_wired` body for all of them.
 *
 * Pinned here, against the REAL screens and the REAL copy (only the store/link/backends edges are
 * stubbed):
 *  - a gap (`unreadable`, `null`) never prints the `not_wired` body, and never the off title: the
 *    gap's own sentence from `roomsLine` is the whole message (title, no body);
 *  - the off family keeps the sentence both screens have always shown;
 *  - the two screens render the SAME words for the same flag — the copy has one source, so they
 *    cannot drift apart again;
 *  - neither screen carries the copy as a literal (a source read, so a future edit that reintroduces
 *    a hardcoded body fails here rather than at the next design gate).
 */
import { render, within } from '@testing-library/react-native'
import { readFileSync } from 'fs'
import { join } from 'path'
import type { ReactElement } from 'react'

import NewRoomScreen from '../../app/room/[backend]/new'
import RoomScreen from '../../app/room/[backend]/[room]'
import type { BackendRecord } from '../backends/store'
import { roomsLine, roomsUnsupportedCopy } from './copy'
import type { RoomsFlag } from './gate'
import type { RoomsState } from './store'

const OFF_TITLE = "Rooms aren't available on this backend."
const OFF_BODY = 'This backend does not host rooms yet.'
const GAP_UNREADABLE = "Couldn't tell whether rooms are available here"
const GAP_UNKNOWN = 'Rooms are unavailable here'
/** Every reason the gate can carry: the off family, `on`, and the two gaps. */
const REASONS: readonly RoomsFlag['reason'][] = ['on', 'not_wired', 'connector_disabled', 'migration_pending', 'unreadable', null]

const record: BackendRecord = {
  id: 'b1',
  origin: 'https://hq.example',
  deviceId: 'd1',
  label: 'Kuda phone',
  name: 'Kuda phone',
  profile: '',
  status: 'active',
  pairedAt: 1,
  fingerprint: 'aaaa',
  securityLevel: 'tee',
  approvalKey: true
}

/** The flag the gate failed on: `status: 'unsupported'` always carries one. */
const mockState: { flag: RoomsFlag } = { flag: { needsYou: false, reason: 'unreadable' } }

jest.mock('../backends', () => ({
  backendStore: { get: async () => record, list: async () => [record] },
  roomsFlagFor: () => mockState.flag,
  onBackendWiped: () => () => undefined
}))

jest.mock('./store', () => ({
  roomsStore: { load: async () => undefined, openRoom: async () => undefined, closeRoom: () => undefined, forget: () => undefined, configure: () => undefined },
  useRoomsState: (): RoomsState => ({ status: 'unsupported', capability: null, flag: mockState.flag, rooms: [], staleAt: null, error: '', needs: [] }),
  useRoomOpenState: () => ({ status: 'idle', log: null, staleAt: null, error: '', approvals: [], driverStatus: null, openedFrom: 0 })
}))

jest.mock('./runtime', () => ({
  configureRooms: () => undefined,
  roomRpcFor: () => ({ request: async () => ({}) })
}))

jest.mock('../chat/runtime', () => ({
  liveFor: (conn: unknown) => ({ conn, transport: { request: async () => ({}) } }),
  useLinkStatus: () => ({ state: 'open', detail: '', attempt: 0 })
}))

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})

jest.mock('expo-router', () => ({
  router: { back: () => undefined, push: () => undefined, replace: () => undefined },
  Stack: { Screen: () => null },
  useLocalSearchParams: () => ({ backend: 'b1', room: 'room-1' })
}))

const flag = (reason: RoomsFlag['reason']): RoomsFlag => ({ needsYou: reason === 'on', reason })

/** Both screens, rendered against the one stubbed status/flag. */
const screens: readonly { name: string; testID: string; node: () => ReactElement }[] = [
  { name: 'in-room', testID: 'room-unsupported', node: () => <RoomScreen /> },
  { name: 'new-room', testID: 'new-room-unsupported', node: () => <NewRoomScreen /> }
]

/** Render a screen for a reason and hand back the block, waited for (the store read is async). */
async function blockFor(s: (typeof screens)[number], reason: RoomsFlag['reason']) {
  mockState.flag = flag(reason)
  // RNTL 14's `render` is async: it wraps the mount in act, so the store read flushes here.
  const view = await render(s.node())
  return within(await view.findByTestId(s.testID))
}

describe('the unsupported rooms render is reason-appropriate', () => {
  it.each(screens)('$name: a gap (`unreadable`) prints the gap sentence and NOT the not_wired body', async (s) => {
    const block = await blockFor(s, 'unreadable')
    // The gap's own sentence, from the one source the BackendsSheet row draws its line from.
    expect(block.getByRole('header')).toHaveTextContent(GAP_UNREADABLE)
    expect(block.getByRole('header')).toHaveTextContent(roomsLine(flag('unreadable')).text)
    // Neither half of the `not_wired` claim may be printed for a reason that is not off.
    expect(block.queryByText(OFF_BODY)).toBeNull()
    expect(block.queryByText(OFF_TITLE)).toBeNull()
  })

  it.each(screens)('$name: an undeclared literal (`null`) prints the fallback gap sentence, never the not_wired body', async (s) => {
    const block = await blockFor(s, null)
    expect(block.getByRole('header')).toHaveTextContent(GAP_UNKNOWN)
    expect(block.queryByText(OFF_BODY)).toBeNull()
    expect(block.queryByText(OFF_TITLE)).toBeNull()
  })

  it.each(screens)('$name: every off reason keeps the current sentence pair', async (s) => {
    for (const reason of ['not_wired', 'connector_disabled', 'migration_pending'] as const) {
      const block = await blockFor(s, reason)
      expect(block.getByRole('header')).toHaveTextContent(OFF_TITLE)
      expect(block.getByText(OFF_BODY)).toBeTruthy()
      expect(block.queryByText(roomsLine(flag(reason)).text)).toBeNull()
    }
  })

  it('both screens render the same words for the same flag (one copy source, no drift)', async () => {
    for (const reason of REASONS) {
      const expected = roomsUnsupportedCopy(flag(reason))
      const seen: string[] = []
      for (const s of screens) {
        const block = await blockFor(s, reason)
        expect(block.getByRole('header')).toHaveTextContent(expected.title)
        if (expected.body) expect(block.getByText(expected.body)).toBeTruthy()
        else expect(block.queryByText(OFF_BODY)).toBeNull()
        seen.push(`${s.name}:${expected.title}`)
      }
      expect(new Set(seen.map((x) => x.split(':')[1])).size).toBe(1)
    }
  })

  it('the copy is total: every reason the gate can carry is either the off pair or its own gap sentence', () => {
    for (const reason of REASONS) {
      const copy = roomsUnsupportedCopy(flag(reason))
      const line = roomsLine(flag(reason))
      if (line.tone === 'gap') expect(copy).toEqual({ title: line.text })
      else expect(copy).toEqual({ title: OFF_TITLE, body: OFF_BODY })
    }
    // A gap never reaches the off pair, and the off family never reaches a gap sentence.
    expect(roomsUnsupportedCopy(flag('unreadable')).body).toBeUndefined()
    expect(roomsUnsupportedCopy(flag(null)).title).not.toBe(OFF_TITLE)
    expect(roomsUnsupportedCopy(flag('not_wired')).title).toBe(OFF_TITLE)
  })

  it('neither screen carries the copy as a literal — it comes from copy.ts, not from the view', () => {
    const files = ['../../app/room/[backend]/[room].tsx', '../../app/room/[backend]/new.tsx']
    for (const f of files) {
      const src = readFileSync(join(__dirname, f), 'utf8')
      expect(src).not.toContain('This backend does not host rooms yet.')
      expect(src).not.toContain("Rooms aren't available on this backend.")
      expect(src).toContain('RoomsUnsupported')
    }
  })
})
