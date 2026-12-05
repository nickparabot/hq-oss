/**
 * A6.1 Push diagnostics screen: headline, local test, receipts (newest first), checks, and the
 * socket closes behind a disclosure. Plus the entry row on More → Notifications.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native'

import { CHANNELS } from '../push/channels'
import { NotificationsScreen } from './notifications-screen'
import { PushDiagnosticsScreen, type PushDiagnosticsProps } from './push-diagnostics-screen'

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react')
  return { useFocusEffect: (cb: () => void) => useEffect(cb, [cb]) }
})

const NOW = new Date(2026, 9, 31, 14, 30).getTime()

function props(over: Partial<PushDiagnosticsProps> = {}): PushDiagnosticsProps {
  return {
    support: { ok: true, provider: 'fcm' },
    permission: { status: 'granted', canAskAgain: true },
    importances: Object.fromEntries(CHANNELS.map((c) => [c.id, c.importance])),
    battery: { optimised: false, powerSaver: false },
    registrations: [{ name: 'agentbox', state: 'registered' }],
    token: { hash: 'AbCd1234', since: NOW - 3600_000 },
    now: NOW,
    receipts: [
      { t: new Date(2026, 9, 31, 14, 26, 25).getTime(), w: 'task', e: 'evt_01234567', p: 0, f: 'ok', v: 'posted' },
      { t: new Date(2026, 9, 31, 14, 27, 0).getTime(), w: 'fg', e: 'evt_89abcdef', p: 1, f: 'timeout', v: 'posted_fallback' }
    ],
    links: [{ t: NOW, b: 'a1b2c3d4', by: 'remote', c: 1006, r: '', s: 'active', d: 35 }],
    actions: { refresh: jest.fn(async () => undefined), localTest: jest.fn(async () => 'posted' as const), clear: jest.fn(async () => undefined) },
    ...over
  }
}

describe('Push diagnostics screen (A6.1)', () => {
  it('leads with the verdict and lists the newest push first', async () => {
    await render(<PushDiagnosticsScreen {...props()} />)
    expect(screen.getByText('Everything HQ can check on this phone is ready.')).toBeTruthy()
    const rows = screen.getAllByTestId('receipt')
    expect(rows[0].props.accessibilityLabel).toMatch(/^14:27:00 {2}Shown \(generic: the event fetch failed\)\. Open app · event evt_89abcdef… · urgent · fetch timeout$/)
    expect(rows[1].props.accessibilityLabel).toMatch(/^14:26:25 {2}Shown\. Background task/)
    expect(screen.getByLabelText('Push token: AbCd1234 · first seen 1 h ago')).toBeTruthy()
  })

  it('the local test button posts and confirms', async () => {
    const p = props()
    await render(<PushDiagnosticsScreen {...p} />)
    await fireEvent.press(screen.getByLabelText('Show a local test notification'))
    await waitFor(() => expect(screen.getByText('Test posted. Check the notification shade.')).toBeTruthy())
    expect(p.actions.localTest).toHaveBeenCalledTimes(1)
    expect(p.actions.refresh).toHaveBeenCalled()
  })

  it('names the first blocker and explains an empty ring', async () => {
    await render(<PushDiagnosticsScreen {...props({ permission: { status: 'denied', canAskAgain: false }, receipts: [] })} />)
    expect(screen.getByText('Notification permission: Blocked in Android settings.')).toBeTruthy()
    expect(screen.getByTestId('receipts-empty')).toBeTruthy()
  })

  it('keeps socket closes behind a disclosure', async () => {
    await render(<PushDiagnosticsScreen {...props()} />)
    expect(screen.queryAllByTestId('link-close')).toHaveLength(0)
    expect(screen.getByText('1 recorded, 1 not by HQ')).toBeTruthy()
    await fireEvent.press(screen.getByTestId('links-toggle'))
    expect(screen.getAllByTestId('link-close')[0].props.accessibilityLabel).toMatch(/Dropped with no close frame \(network or OS\)\. Code 1006 · after 35 s · app open$/)
  })

  it('More → Notifications links to it', async () => {
    const openDiagnostics = jest.fn()
    await render(
      <NotificationsScreen
        support={{ ok: true, provider: 'fcm' }}
        permission={{ status: 'granted', canAskAgain: true }}
        channels={{}}
        prefs={null}
        book={null}
        backends={[]}
        actions={{ refresh: async () => undefined, ask: async () => null, openSettings: async () => undefined, setChannel: async () => undefined, setQuiet: async () => undefined, mute: async () => undefined, openDiagnostics }}
      />
    )
    await fireEvent.press(screen.getByTestId('open-push-diagnostics'))
    expect(openDiagnostics).toHaveBeenCalled()
  })
})
