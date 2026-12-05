/**
 * The rooms surface, pinned to the spec (HQ v2 chats spec Part B.2):
 *  - AC-RM1: a room row shows stacked faces (3, then "+n"), the name, the member count, the latest
 *    line and the time, and carries the amber badge while anything needs you;
 *  - AC-RM2a: the transcript names a speaker from the roster id, never from a display name, and an
 *    unknown id reads "Unknown member";
 *  - AC-RM5: a pending room approval offers Deny and "Approve on Desktop" and NO Approve control;
 *  - AC-RM9: a MEDIA: reference in a room event renders as plain text with no link or preview.
 */
import { fireEvent, render, screen } from '@testing-library/react-native'

import { roomHomeRow, type RoomHomeRow } from './model'
import { speakerFor } from './roster'
import type { RoomEventView, RoomRosterMember } from './types'
import { RoomApprovalBar, RoomLine, RoomRow } from './view'

const roster: RoomRosterMember[] = [
  { memberId: 'm1', profile: 'linus', displayName: 'Linus', handle: 'linus' },
  { memberId: 'm2', profile: 'meredith', displayName: 'Meredith', handle: 'meredith' },
  { memberId: 'm3', profile: 'warren', displayName: 'Warren', handle: 'warren' },
  { memberId: 'm4', profile: 'anton', displayName: 'Anton', handle: 'anton' }
]

const event = (over: Partial<RoomEventView> = {}): RoomEventView => ({
  roomId: 'room-1',
  seq: 1,
  eventId: 'e1',
  kind: 'message.member',
  actor: { kind: 'member', id: 'm2' },
  payload: { text: 'Ship it' },
  createdAt: 1_700_000_000,
  ...over
})

const rowOf = (members: RoomRosterMember[], preview = ''): RoomHomeRow =>
  roomHomeRow(
    {
      roomId: 'room-1',
      name: 'Launch',
      members,
      authorityGatewayId: 'gw',
      authorityEpoch: 1,
      revision: 1,
      createdAt: 0,
      updatedAt: 1_700_000_000,
      latestSeq: 9,
      disbandedAt: null,
      latestLine: ''
    },
    members,
    preview
  )

describe('RoomRow (AC-RM1)', () => {
  it('shows the name, member count, preview and time, with +n past three faces', async () => {
    await render(<RoomRow row={rowOf(roster, 'Meredith: Ship it')} now={1_700_000_300_000} onPress={() => undefined} testID="room-row" />)
    expect(screen.getByText('Launch')).toBeTruthy()
    expect(screen.getByText('Meredith: Ship it')).toBeTruthy()
    expect(screen.getByText('+1')).toBeTruthy()
    expect(screen.getByLabelText(/Launch, 4 members, Meredith: Ship it/)).toBeTruthy()
  })

  it('shows the amber waiting badge while the room needs you', async () => {
    await render(<RoomRow row={rowOf(roster)} waiting={2} onPress={() => undefined} />)
    expect(screen.getByLabelText('2 waiting on you')).toBeTruthy()
    expect(screen.getByText('2')).toBeTruthy()
  })

  it('falls back to the member count when the backend sent no preview', async () => {
    await render(<RoomRow row={rowOf(roster.slice(0, 2))} onPress={() => undefined} />)
    expect(screen.getByText('2 members')).toBeTruthy()
  })
})

describe('RoomLine (AC-RM2a, AC-RM9)', () => {
  it('names the speaker from the roster id, not from the display name in the event', async () => {
    const forged = event({ actor: { kind: 'member', id: 'm2' }, payload: { text: 'hi', display_name: 'Linus' } })
    const speaker = speakerFor(forged, roster)
    await render(<RoomLine speaker={speaker} text="hi" at={1_700_000_000} />)
    expect(screen.getByText('Meredith')).toBeTruthy()
    expect(screen.queryByText('Linus')).toBeNull()
  })

  it('shows "Unknown member" for an actor id that is not in the roster', async () => {
    const speaker = speakerFor(event({ actor: { kind: 'member', id: 'ghost' } }), roster)
    await render(<RoomLine speaker={speaker} text="hi" at={1_700_000_000} />)
    expect(screen.getByText('Unknown member')).toBeTruthy()
  })

  it('renders a MEDIA: reference as plain text with no link and a quiet note', async () => {
    await render(<RoomLine speaker={speakerFor(event(), roster)} text="here MEDIA:/tmp/x.png" hasMediaRef at={1_700_000_000} />)
    expect(screen.getByText('here MEDIA:/tmp/x.png')).toBeTruthy()
    expect(screen.getByText('File shared. Room files open on Desktop.')).toBeTruthy()
    expect(screen.queryByRole('link')).toBeNull()
  })
})

describe('RoomApprovalBar (AC-RM5)', () => {
  const action = { command: 'rm -rf build', cwd: null }

  it('offers Deny and "Approve on Desktop" and no Approve control', async () => {
    const onDeny = jest.fn()
    const onDesktop = jest.fn()
    await render(<RoomApprovalBar action={action} who="Linus" busy={false} onDeny={onDeny} onApproveOnDesktop={onDesktop} />)
    expect(screen.getByText('Linus needs approval')).toBeTruthy()
    fireEvent.press(screen.getByTestId('room-approval-deny'))
    fireEvent.press(screen.getByTestId('room-approval-desktop'))
    expect(onDeny).toHaveBeenCalledTimes(1)
    expect(onDesktop).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Approve')).toBeNull()
    // The command itself is never rendered here: approval content stays in memory only (RC-8).
    expect(screen.queryByText(/rm -rf/)).toBeNull()
  })
})
