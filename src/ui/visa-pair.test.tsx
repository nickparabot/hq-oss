/**
 * Pairing states and copy (product spec 2026-11-11 "first-owner pairing" §4 and §6; AC-FO-8…12):
 * the waiting screen counts down live from the wall clock, a lapsed window is a named outcome with
 * one way forward, an expired business row can be cleared, and no string promises a phone call.
 *
 * AC-104: the recovery waiting screen, and the labels the rest of the app reads off it.
 *
 * A business that lost its only owner phone gets it back 72 h after the owner signs in again. That
 * screen is the whole difference between "someone will check it's you" (a process that did not
 * exist) and a real countdown, so it is tested here rather than only through the connector.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'

import type { BackendRecord } from '../backends/store'
import type { Business } from '../visa/businesses'
import { BusinessList, PendingApproval, PendingExpired, RecoveryReady, SetupDone, countdownText, recoveryTimeLeft, rowState, waitingChip, whenLabel } from './visa-pair'


jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))

/**
 * Spec §4.H / AC-FO-10: the promises this app must never make again. Split so a grep for the
 * forbidden strings over app/, src/, connector/ and docs/ stays empty (the gate scans source text).
 */
const PHANTOM_STRINGS = ['will ' + 'call you', 'When they call or send ' + 'a voice note', 'read them ' + 'this code']

const SALON: Business = { orgId: 'org1', name: "Ayanda's Mobile Salon", origin: 'https://hq.ourco.example', host: 'hq.ourco.example', role: 'owner' }

const rec = (over: Partial<BackendRecord> = {}): BackendRecord => ({
  id: 'b1',
  origin: SALON.origin,
  deviceId: 'd_abcdefabcdef',
  label: 'Phone',
  name: 'Phone',
  profile: '',
  status: 'pending',
  pairedAt: 1_700_000_000,
  fingerprint: 'ABCD:EFGH:IJKL:MNOP',
  securityLevel: 'tee',
  approvalKey: true,
  ...over
})

afterEach(() => {
  jest.useRealTimers()
})

describe('countdownText (spec 4.D, PO-4)', () => {
  const nowMs = Date.UTC(2026, 10, 11, 12, 0, 0)
  const nowS = Math.floor(nowMs / 1000)

  it('says how many minutes are left, nine minutes out', () => {
    expect(countdownText(nowS + 9 * 60, nowMs)).toBe(
      `Waiting until ${clock(nowS + 9 * 60)} — about 9 minutes left. Leaving this screen cancels the set-up.`
    )
  })

  it('says "less than a minute" inside the last minute', () => {
    expect(countdownText(nowS + 30, nowMs)).toBe(
      `Waiting until ${clock(nowS + 30)} — less than a minute left. Leaving this screen cancels the set-up.`
    )
  })

  it('never shows negative time after the deadline', () => {
    expect(countdownText(nowS - 600, nowMs)).toContain('less than a minute left')
  })
})

describe('PendingApproval (AC-FO-8, AC-FO-11 copy)', () => {
  it('ticks the countdown from the wall clock and reports the deadline once', async () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-11-11T12:00:00Z'))
    const until = Math.floor(Date.now() / 1000) + 9 * 60
    const onExpired = jest.fn()
    await render(<PendingApproval record={rec()} business={SALON.name} approver="owner" pendingUntil={until} onCancel={jest.fn()} onExpired={onExpired} />)
    expect(screen.getByTestId('pair-countdown').props.children).toMatch(/about 9 minutes left/)
    // Nine minutes later minus 30 s: the last-minute wording, not a stale "about 9 minutes".
    await act(async () => {
      jest.advanceTimersByTime(9 * 60_000 - 30_000)
    })
    expect(screen.getByTestId('pair-countdown').props.children).toMatch(/less than a minute left/)
    expect(onExpired).not.toHaveBeenCalled()
    // Past the deadline: the route is told once, and the timer keeps ticking harmlessly.
    await act(async () => {
      jest.advanceTimersByTime(40_000)
    })
    expect(onExpired).toHaveBeenCalledTimes(1)
    await act(async () => {
      jest.advanceTimersByTime(5_000)
    })
    expect(onExpired).toHaveBeenCalledTimes(1)
  })

  it('a legacy approver:"ops" record gets honest copy: no call, no read-back, same countdown', async () => {
    const until = Math.floor(Date.now() / 1000) + 600
    await render(<PendingApproval record={rec({ approver: 'ops' })} business={SALON.name} approver="ops" pendingUntil={until} onCancel={jest.fn()} />)
    expect(screen.getByText('Muchiround is approving this phone')).toBeTruthy()
    expect(screen.getByText(`Someone at Muchiround is checking this phone before it joins ${SALON.name}. It usually takes a few minutes.`)).toBeTruthy()
    expect(screen.getByText('If you contact us, give us this code.')).toBeTruthy()
    expect(screen.getByText(/about 10 minutes left/)).toBeTruthy()
    // AC-FO-10: no phantom-call promise survives. Assembled from parts so the grep gate over the
    // source tree stays clean while the test still proves the strings are gone.
    for (const phrase of PHANTOM_STRINGS) expect(screen.queryByText(new RegExp(phrase))).toBeNull()
  })
})

describe('PendingExpired (spec 4.E, PO-5)', () => {
  it('renders the exact copy with Start again primary and Close secondary', async () => {
    const onStartAgain = jest.fn()
    const onCancel = jest.fn()
    await render(<PendingExpired onStartAgain={onStartAgain} onCancel={onCancel} />)
    expect(screen.getByText('This request expired')).toBeTruthy()
    expect(screen.getByText("Nobody approved this phone in time, so the request was closed and this phone wasn't set up. Nothing was kept.")).toBeTruthy()
    expect(screen.getByText('If you still need this phone, start again. The owner needs to be ready to approve when you do.')).toBeTruthy()
    await act(async () => {
      fireEvent.press(screen.getByText('Start again'))
    })
    expect(onStartAgain).toHaveBeenCalledTimes(1)
    await act(async () => {
      fireEvent.press(screen.getByText('Close'))
    })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})

describe('SetupDone (spec 4.B/4.C)', () => {
  it('first owner: says it is the owner phone and that there is no call to wait for', async () => {
    await render(<SetupDone name="Phone" business={SALON.name} role="owner" firstOwner onOpen={jest.fn()} />)
    expect(screen.getByText(/There's no call to wait for: Muchiround Visa already confirmed you as an owner\./)).toBeTruthy()
    expect(screen.getByText(/It's the owner phone — it can approve every other phone and device/)).toBeTruthy()
  })

  it('the owner’s next phone keeps the approval-chain copy', async () => {
    await render(<SetupDone name="Phone" business={SALON.name} role="owner" onOpen={jest.fn()} />)
    expect(screen.getByText(/It's the start of your approval chain: your next phone is approved from this one\./)).toBeTruthy()
    expect(screen.queryByText(/no call to wait for/)).toBeNull()
  })
})

describe('rowState (AC-FO-9, the dead row)', () => {
  const nowMs = 1_700_000_000_000

  it('a live pending record is waiting for its approver', () => {
    expect(rowState(SALON, [rec({ pendingUntil: 1_700_000_300, approver: 'owner' })], nowMs)).toEqual({ kind: 'waiting', approver: 'owner' })
    expect(rowState(SALON, [rec({ pendingUntil: 1_700_000_300, approver: 'ops' })], nowMs)).toEqual({ kind: 'waiting', approver: 'ops' })
  })

  it('a pending record past its deadline is expired, not waiting', () => {
    expect(rowState(SALON, [rec({ pendingUntil: 1_700_000_000 })], nowMs)).toEqual({ kind: 'expired' })
    expect(rowState(SALON, [rec({ pendingUntil: 1_699_999_400 })], nowMs)).toEqual({ kind: 'expired' })
  })

  it('a recovery past its deadline is ready to check, never expired (AC-104)', () => {
    expect(rowState(SALON, [rec({ pendingUntil: 1_700_000_000, approver: 'recovery' })], nowMs)).toEqual({ kind: 'recovery_ready' })
    // Before the deadline it is still an honest wait.
    expect(rowState(SALON, [rec({ pendingUntil: 1_700_000_300, approver: 'recovery' })], nowMs)).toEqual({ kind: 'waiting', approver: 'recovery' })
  })

  it('an active record wins over an older expired one', () => {
    expect(rowState(SALON, [rec({ id: 'old', status: 'pending', pendingUntil: 1 }), rec({ id: 'new', status: 'active' })], nowMs)).toEqual({ kind: 'set_up' })
  })
})

describe('BusinessList expired row (spec 4.G, AC-FO-9)', () => {
  it('shows the Expired chip and Start again, and nothing else', async () => {
    const onRestart = jest.fn()
    await render(
      <BusinessList
        businesses={[SALON]}
        states={{ org1: { kind: 'expired' } }}
        onSetUp={jest.fn()}
        onOpen={jest.fn()}
        onRestart={onRestart}
      />
    )
    expect(screen.getByText('Expired')).toBeTruthy()
    expect(screen.queryByText('Waiting for Muchiround')).toBeNull()
    expect(screen.queryByText('Waiting for the owner')).toBeNull()
    expect(screen.queryByText('Set up this phone')).toBeNull()
    await act(async () => {
      fireEvent.press(screen.getByText('Start again'))
    })
    expect(onRestart).toHaveBeenCalledWith(SALON)
  })
})

describe('BusinessList recovery row (AC-104)', () => {
  it('a ready recovery shows Recovery ready and Check now, never Expired or Start again', async () => {
    const onRestart = jest.fn()
    const onCheck = jest.fn()
    await render(
      <BusinessList
        businesses={[SALON]}
        states={{ org1: { kind: 'recovery_ready' } }}
        onSetUp={jest.fn()}
        onOpen={jest.fn()}
        onRestart={onRestart}
        onCheck={onCheck}
      />
    )
    expect(screen.getByText('Recovery ready')).toBeTruthy()
    expect(screen.queryByText('Expired')).toBeNull()
    expect(screen.queryByText('Start again')).toBeNull()
    await act(async () => {
      fireEvent.press(screen.getByText('Check now'))
    })
    expect(onCheck).toHaveBeenCalledWith(SALON)
    expect(onRestart).not.toHaveBeenCalled()
  })
})

/** Local HH:MM, the same clock the app prints (the countdown is wall-clock, not UTC). */
function clock(unixS: number): string {
  const d = new Date(unixS * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// ---- AC-104 recovery: the 72 h waiting screen and its labels ----
const record = { fingerprint: 'ABCD:EFGH:IJKL:MNOP', name: 'Ayanda’s phone' }
const T0 = 1_800_000_000
const in72h = T0 + 72 * 3600

describe('waitingChip', () => {
  it('says who the phone waits for, and that a recovery waits for nobody', () => {
    expect(waitingChip('ops')).toBe('Waiting for Muchiround')
    expect(waitingChip('owner')).toBe('Waiting for the owner')
    expect(waitingChip('recovery')).toBe('Recovery in progress')
  })
})

describe('recoveryTimeLeft', () => {
  it('floors the hours (1 h 0 m 1 s is about one hour, never two) and never says "1 hours"', () => {
    expect(recoveryTimeLeft(in72h, T0)).toEqual({ fact: '72 hours', phrase: 'about 72 hours from now' })
    expect(recoveryTimeLeft(in72h, in72h - 3601)).toEqual({ fact: '1 hour', phrase: 'about 1 hour from now' })
    expect(recoveryTimeLeft(in72h, in72h - 3600)).toEqual({ fact: '1 hour', phrase: 'about 1 hour from now' })
    expect(recoveryTimeLeft(in72h, in72h - 1800)).toEqual({ fact: '<1 hour', phrase: 'less than an hour from now' })
    expect(recoveryTimeLeft(in72h, in72h - 1)).toEqual({ fact: '<1 hour', phrase: 'less than an hour from now' })
    expect(recoveryTimeLeft(in72h, in72h)).toEqual({ fact: 'Ready — tap Check now', phrase: 'any minute now' })
    expect(recoveryTimeLeft(in72h, in72h + 10 * 3600)).toEqual({ fact: 'Ready — tap Check now', phrase: 'any minute now' })
  })
})

describe('whenLabel', () => {
  it('names the day, not just the clock — a 72 h deadline crosses two of them', () => {
    // Derived from the same Date the component uses, so the test is timezone-agnostic.
    const d = new Date(in72h * 1000)
    expect(whenLabel(in72h)).toMatch(
      new RegExp(`^\\w{3} ${d.getDate()} \\w{3}, \\d{2}:\\d{2}$`)
    )
  })
})

describe('RecoveryReady (AC-104: the deadline is an activation, not an expiry)', () => {
  it('says the 72 hours are up, offers Check now and Close, and never the expiry copy', async () => {
    const onCheck = jest.fn()
    const onCancel = jest.fn()
    await render(<RecoveryReady business="Ayanda’s Mobile Salon" onCheck={onCheck} onCancel={onCancel} />)
    expect(screen.getByText('The 72 hours are up. Tap Check now to finish becoming the owner phone.')).toBeTruthy()
    // The lapsed-request copy would be a lie here: nothing was closed and nothing was thrown away.
    expect(screen.queryByText('This request expired')).toBeNull()
    expect(screen.queryByText(/Nothing was kept/)).toBeNull()
    expect(screen.queryByText('Start again')).toBeNull()
    await act(async () => {
      fireEvent.press(screen.getByText('Check now'))
    })
    expect(onCheck).toHaveBeenCalledTimes(1)
    await act(async () => {
      fireEvent.press(screen.getByText('Close'))
    })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('shows the check notice next to Check now', async () => {
    await render(
      <RecoveryReady
        business="Ayanda’s Mobile Salon"
        checkNotice={{ tone: 'warn', text: `Still waiting. This phone becomes the owner phone on ${whenLabel(in72h)}.` }}
        onCheck={() => {}}
        onCancel={() => {}}
      />
    )
    expect(screen.getByText(`Still waiting. This phone becomes the owner phone on ${whenLabel(in72h)}.`)).toBeTruthy()
  })
})

describe('PendingApproval', () => {
  it('a recovery shows the countdown, no code, no spinner, and a Check now button', async () => {
    const onCheck = jest.fn()
    await render(
      <PendingApproval
        record={record}
        business="Ayanda’s Mobile Salon"
        approver="recovery"
        pendingUntil={in72h}
        nowSeconds={T0}
        onCancel={() => {}}
        onCheck={onCheck}
      />
    )
    expect(screen.getByTestId('visa-pending-recovery')).toBeTruthy()
    expect(screen.getByText('Ayanda’s Mobile Salon is recovering its owner phone')).toBeTruthy()
    expect(screen.getByText('Becomes the owner phone')).toBeTruthy()
    expect(screen.getByText('72 hours')).toBeTruthy()
    expect(
      screen.getByText(
        `No phone can approve new phones for Ayanda’s Mobile Salon right now, so this phone is recovering owner access. It becomes the owner phone on ${whenLabel(in72h)} (about 72 hours from now), unless Muchiround stops it. You don't need to call anyone.`
      )
    ).toBeTruthy()
    // Recovery does not poll: no ActivityIndicator on screen.
    expect(JSON.stringify(screen.toJSON())).not.toContain('ActivityIndicator')
    // There is nobody to read a code to, so the code is not on screen.
    expect(screen.queryByText("This phone's code")).toBeNull()
    fireEvent.press(screen.getByText('Check now'))
    expect(onCheck).toHaveBeenCalledTimes(1)
    // Leaving must not cancel a 72 h wait: the button says Close, not Cancel set-up.
    expect(screen.queryByText('Cancel set-up')).toBeNull()
    expect(screen.getByText('Close')).toBeTruthy()
  })

  it('renders <1 hour, 1 hour, and overdue wording cleanly and never renders "1 hours"', async () => {
    const cases: { nowSeconds: number; fact: string; phrase: string }[] = [
      { nowSeconds: in72h - 1800, fact: '<1 hour', phrase: 'less than an hour from now' },
      { nowSeconds: in72h - 3600, fact: '1 hour', phrase: 'about 1 hour from now' },
      { nowSeconds: in72h + 600, fact: 'Ready — tap Check now', phrase: 'any minute now' }
    ]
    for (const c of cases) {
      const { unmount } = await render(
        <PendingApproval
          record={record}
          business="Ayanda’s Mobile Salon"
          approver="recovery"
          pendingUntil={in72h}
          nowSeconds={c.nowSeconds}
          onCancel={() => {}}
          onCheck={() => {}}
        />
      )
      expect(screen.getByText(c.fact)).toBeTruthy()
      expect(screen.getByText(new RegExp(`\\(${c.phrase}\\)`))).toBeTruthy()
      expect(screen.queryByText(/1 hours/i)).toBeNull()
      await unmount()
    }
  })

  it('shows checkNotice adjacent to Check now when provided', async () => {
    await render(
      <PendingApproval
        record={record}
        business="Ayanda’s Mobile Salon"
        approver="recovery"
        pendingUntil={in72h}
        nowSeconds={T0}
        checkNotice={{ tone: 'warn', text: `Still waiting. This phone becomes the owner phone on ${whenLabel(in72h)}.` }}
        onCancel={() => {}}
        onCheck={() => {}}
      />
    )
    expect(screen.getByText(`Still waiting. This phone becomes the owner phone on ${whenLabel(in72h)}.`)).toBeTruthy()
  })

  it('the two human-approved paths are unchanged, and still show the code and spinner', async () => {
    for (const approver of ['ops', 'owner'] as const) {
      const { unmount } = await render(
        <PendingApproval
          record={record}
          business="Ayanda’s Mobile Salon"
          approver={approver}
          pendingUntil={T0 + 600}
          nowSeconds={T0}
          onCancel={() => {}}
        />
      )
      expect(screen.getByTestId(approver === 'ops' ? 'visa-pending-ops' : 'visa-pending-owner')).toBeTruthy()
      expect(screen.getByText("This phone's code")).toBeTruthy()
      expect(JSON.stringify(screen.toJSON())).toContain('ActivityIndicator')
      expect(screen.queryByText('Check now')).toBeNull()
      await unmount()
    }
  })
})
