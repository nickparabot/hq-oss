/**
 * Anton A8 B-1: the app lock cover must sit above sheets and dialogs. Sheets are RN Modals (their
 * own Android windows), so the cover is a Modal too, and every Sheet hides while covered. Native
 * Alerts are gone: confirms are in-app dialogs that the lock drops.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { Text } from 'react-native'

import { LOCK_AFTER_MS, createAppLock } from '../settings/app-lock'
import { DialogHost } from './dialog'
import { currentDialog, dismissDialog, showDialog } from './dialog-store'
import { LockGate } from './lock-gate'
import { Sheet } from './sheet'

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))

function setup(stored: string | null) {
  const map = new Map<string, string>()
  if (stored !== null) map.set('hq.settings.appLock.v1', stored)
  let t = 0
  let pass = false
  const confirm = jest.fn(async () => {
    if (!pass) throw Object.assign(new Error('biometric_cancelled'), { code: 'biometric_cancelled' })
  })
  const lock = createAppLock({
    store: { getItemAsync: async (k) => map.get(k) ?? null, setItemAsync: async (k, v) => void map.set(k, v), deleteItemAsync: async (k) => void map.delete(k) },
    confirm,
    now: () => t
  })
  return { lock, confirm, advance: (ms: number) => (t += ms), allow: (on = true) => (pass = on) }
}

// RNTL 14 walks host elements: RN's Modal renders a host 'Modal' carrying its props.
type Host = ReturnType<typeof screen.getByTestId>

function modalOf(node: Host): Host | null {
  for (let n: Host | null = node; n; n = n.parent) if (n.type === 'Modal') return n
  return null
}

function allModals(): Host[] {
  return screen.container.queryAll((n) => n.type === 'Modal')
}

function App({ lock }: { lock: ReturnType<typeof setup>['lock'] }) {
  return (
    <LockGate lock={lock}>
      <Text>SCREEN-BODY</Text>
      <Sheet visible onClose={() => undefined} title="Stop this subagent?">
        <Text>SECRET-SUBAGENT-GOAL</Text>
      </Sheet>
    </LockGate>
  )
}

afterEach(() => {
  dismissDialog()
})

describe('LockGate cover (Anton A8 B-1)', () => {
  it('locks with a Sheet open: the cover is a Modal and the sheet is not visible', async () => {
    const t = setup('1')
    await t.lock.load()
    t.allow()
    await t.lock.unlock()
    // The cover's automatic prompt will be cancelled, so it stays locked.
    t.allow(false)
    await render(<App lock={t.lock} />)
    // Unlocked: the sheet is up, no cover.
    expect(screen.getByText('SECRET-SUBAGENT-GOAL')).toBeTruthy()
    expect(screen.queryByTestId('app-lock')).toBeNull()

    // 60 s away, back: locked.
    await act(async () => {
      t.lock.onAppState('background')
      t.advance(LOCK_AFTER_MS)
      t.lock.onAppState('active')
    })
    const cover = screen.getByTestId('app-lock')
    const coverModal = modalOf(cover)
    expect(coverModal).not.toBeNull()
    expect(coverModal!.props.visible).toBe(true)
    expect(coverModal!.props.animationType).toBe('none')
    expect(screen.getByText('HQ is locked')).toBeTruthy()
    // The sheet's Modal is not visible and its content is gone.
    expect(screen.queryByText('SECRET-SUBAGENT-GOAL')).toBeNull()
    // Only the cover's Modal is visible (a hidden Modal may not render a host at all).
    expect(allModals().filter((m) => m.props.visible !== false)).toEqual([coverModal])
    // Back on the cover does nothing (it can't be dismissed).
    expect(() => coverModal!.props.onRequestClose()).not.toThrow()
    expect(screen.getByTestId('app-lock')).toBeTruthy()

    // Unlock: the sheet comes back.
    t.allow()
    await act(async () => {
      await t.lock.unlock()
    })
    expect(screen.queryByTestId('app-lock')).toBeNull()
    expect(screen.getByText('SECRET-SUBAGENT-GOAL')).toBeTruthy()
  })

  it('an open dialog is dropped when the lock engages; none of its buttons run', async () => {
    const t = setup('1')
    await t.lock.load()
    t.allow()
    await t.lock.unlock()
    t.allow(false)
    await render(<App lock={t.lock} />)
    const stop = jest.fn()
    const keep = jest.fn()
    await act(async () => {
      showDialog('Switch model?', 'gpt-x costs more', [
        { text: 'Cancel', style: 'cancel', onPress: keep },
        { text: 'Switch', onPress: stop }
      ])
    })
    expect(screen.getByText('gpt-x costs more')).toBeTruthy()
    await act(async () => {
      t.lock.onAppState('background')
      t.advance(LOCK_AFTER_MS)
      t.lock.onAppState('active')
    })
    expect(screen.queryByText('gpt-x costs more')).toBeNull()
    expect(currentDialog()).toBeNull()
    t.allow()
    await act(async () => {
      await t.lock.unlock()
    })
    expect(screen.queryByText('gpt-x costs more')).toBeNull()
    expect(stop).not.toHaveBeenCalled()
    expect(keep).not.toHaveBeenCalled()
  })

  it('N-1: in the background with the lock on, the cover is up and blank', async () => {
    const t = setup('1')
    await t.lock.load()
    t.allow()
    await t.lock.unlock()
    await render(<App lock={t.lock} />)
    await act(async () => t.lock.onAppState('background'))
    expect(modalOf(screen.getByTestId('app-lock'))!.props.visible).toBe(true)
    expect(screen.queryByText('HQ is locked')).toBeNull()
    expect(screen.queryByText('SECRET-SUBAGENT-GOAL')).toBeNull()
    await act(async () => t.lock.onAppState('active'))
    expect(screen.queryByTestId('app-lock')).toBeNull()
    expect(screen.getByText('SECRET-SUBAGENT-GOAL')).toBeTruthy()
  })

  it('before the setting is read the cover is up and blank', async () => {
    const t = setup('1')
    await render(<App lock={t.lock} />)
    expect(modalOf(screen.getByTestId('app-lock'))!.props.visible).toBe(true)
    expect(screen.queryByText('SECRET-SUBAGENT-GOAL')).toBeNull()
  })
})

describe('in-app dialogs (no native Alert)', () => {
  it('shows title, message, actions first and Cancel last; a button runs once and closes', async () => {
    await render(<DialogHost />)
    const onStop = jest.fn()
    await act(async () => {
      showDialog('Stop this subagent?', 'the goal', [
        { text: 'Keep running', style: 'cancel' },
        { text: 'Stop', style: 'destructive', onPress: onStop }
      ])
    })
    expect(screen.getByText('Stop this subagent?')).toBeTruthy()
    expect(screen.getByText('the goal')).toBeTruthy()
    const labels = screen.getAllByRole('button').map((b) => b.props.accessibilityLabel)
    expect(labels.filter((l) => l !== 'Close')).toEqual(['Stop', 'Keep running'])
    await fireEvent.press(screen.getByLabelText('Stop'))
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(currentDialog()).toBeNull()
    expect(screen.queryByText('the goal')).toBeNull()
  })

  it('the scrim runs the cancel button only', async () => {
    await render(<DialogHost />)
    const onCancel = jest.fn()
    const onOpen = jest.fn()
    await act(async () => {
      showDialog('example.com', 'Open in your browser?', [
        { text: 'Cancel', style: 'cancel', onPress: onCancel },
        { text: 'Open', onPress: onOpen }
      ])
    })
    // The scrim sits outside the accessibility-modal sheet, so it's hidden from queries by default.
    await fireEvent.press(screen.getByLabelText('Close', { includeHiddenElements: true }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onOpen).not.toHaveBeenCalled()
    expect(currentDialog()).toBeNull()
  })

  it('no buttons means a single OK', async () => {
    await render(<DialogHost />)
    await act(async () => showDialog("Can't open this link", 'HQ only opens web and email links.'))
    await fireEvent.press(screen.getByLabelText('OK'))
    expect(currentDialog()).toBeNull()
  })

  it('Android back runs the cancel button only', async () => {
    await render(<DialogHost />)
    const onCancel = jest.fn()
    const onRevoke = jest.fn()
    await act(async () => {
      showDialog('Revoke?', 'It loses access at once.', [
        { text: 'Cancel', style: 'cancel', onPress: onCancel },
        { text: 'Revoke', style: 'destructive', onPress: onRevoke }
      ])
    })
    await act(async () => allModals()[0].props.onRequestClose())
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onRevoke).not.toHaveBeenCalled()
    expect(currentDialog()).toBeNull()
  })
})
