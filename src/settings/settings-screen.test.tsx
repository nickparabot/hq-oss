/**
 * R-SCR-1 Settings screen: off by default, the enable sheet says what becomes capturable, enabling
 * goes through the biometric gate (Cancel changes nothing), disabling is one tap.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'

import type { EnableResult, ScreenshotSetting } from './screenshots'
import { SettingsScreen } from './settings-screen'
import { BACKGROUND_GRACE_KEY, createBackgroundGraceSetting } from './background-grace'

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})

function fake(initial: boolean, enableResult: EnableResult = { ok: true }) {
  let on = initial
  const setting: ScreenshotSetting & { enable: jest.Mock; disable: jest.Mock } = {
    read: jest.fn(async () => on),
    start: jest.fn(async () => on),
    enable: jest.fn(async () => {
      if (enableResult.ok) on = true
      return enableResult
    }),
    disable: jest.fn(async () => {
      on = false
    })
  }
  return setting
}

const row = () => screen.getByTestId('allow-screenshots')

describe('Settings > Allow screenshots', () => {
  it('is off by default and says so', async () => {
    await render(<SettingsScreen setting={fake(false)} />)
    expect(row().props.accessibilityState).toMatchObject({ checked: false })
    expect(screen.getByText(/Off\. HQ blocks screenshots and screen recording\./)).toBeTruthy()
  })

  it('turning it on opens the sheet with the accepted risk in plain words; nothing changes yet', async () => {
    const setting = fake(false)
    await render(<SettingsScreen setting={setting} />)
    await act(async () => fireEvent.press(row()))
    expect(screen.getByTestId('enable-screenshots-sheet')).toBeTruthy()
    expect(screen.getByText(/your chats can be captured: by screenshots, by screen recording, and by any app you have allowed to record your screen/)).toBeTruthy()
    expect(screen.getByText(/recent-apps preview will show them too/)).toBeTruthy()
    expect(screen.getByText(/Pairing, Devices, and approval or secret prompts stay blocked/)).toBeTruthy()
    expect(setting.enable).not.toHaveBeenCalled()
  })

  it('Cancel in the sheet changes nothing', async () => {
    const setting = fake(false)
    await render(<SettingsScreen setting={setting} />)
    await act(async () => fireEvent.press(row()))
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Cancel' })))
    expect(setting.enable).not.toHaveBeenCalled()
    expect(row().props.accessibilityState).toMatchObject({ checked: false })
  })

  it('a cancelled biometric changes nothing and shows no error', async () => {
    const setting = fake(false, { ok: false, code: 'biometric_cancelled' })
    await render(<SettingsScreen setting={setting} />)
    await act(async () => fireEvent.press(row()))
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Allow with fingerprint' })))
    expect(setting.enable).toHaveBeenCalledTimes(1)
    expect(row().props.accessibilityState).toMatchObject({ checked: false })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a failed biometric says why and leaves it off', async () => {
    await render(<SettingsScreen setting={fake(false, { ok: false, code: 'biometric_unavailable' })} />)
    await act(async () => fireEvent.press(row()))
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Allow with fingerprint' })))
    expect(screen.getByText(/Set up a fingerprint or face unlock/)).toBeTruthy()
    expect(row().props.accessibilityState).toMatchObject({ checked: false })
  })

  it('a successful biometric turns it on', async () => {
    const setting = fake(false)
    await render(<SettingsScreen setting={setting} />)
    await act(async () => fireEvent.press(row()))
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Allow with fingerprint' })))
    expect(row().props.accessibilityState).toMatchObject({ checked: true })
    expect(screen.getByText(/On\. Pairing, Devices and approval prompts stay blocked\./)).toBeTruthy()
  })

  it('turning it off is one tap: no sheet, no biometric', async () => {
    const setting = fake(true)
    await render(<SettingsScreen setting={setting} />)
    expect(row().props.accessibilityState).toMatchObject({ checked: true })
    await act(async () => fireEvent.press(row()))
    expect(setting.disable).toHaveBeenCalledTimes(1)
    expect(setting.enable).not.toHaveBeenCalled()
    expect(screen.queryByTestId('enable-screenshots-sheet')).toBeNull()
    expect(row().props.accessibilityState).toMatchObject({ checked: false })
  })
})

describe('Settings > Stay connected after leaving HQ (R-BG-1)', () => {
  function store(initial: Record<string, string> = {}) {
    const m = new Map(Object.entries(initial))
    return {
      m,
      getItemAsync: jest.fn(async (k: string) => m.get(k) ?? null),
      setItemAsync: jest.fn(async (k: string, v: string) => void m.set(k, v)),
      deleteItemAsync: jest.fn(async (k: string) => void m.delete(k))
    }
  }

  it('shows 2 minutes by default and offers Off / 1 / 2 / 5 minutes in a sheet', async () => {
    const grace = createBackgroundGraceSetting(store())
    await render(<SettingsScreen setting={fake(false)} grace={grace} />)
    await act(async () => undefined)
    expect(screen.getByLabelText('Stay connected after leaving HQ: 2 minutes')).toBeTruthy()
    await act(async () => fireEvent.press(screen.getByTestId('stay-connected')))
    for (const label of ['Off, Disconnect right away', '1 minute', '2 minutes, Default', '5 minutes']) expect(screen.getByRole('button', { name: label })).toBeTruthy()
    expect(screen.getByRole('button', { name: '2 minutes, Default' }).props.accessibilityState).toMatchObject({ selected: true })
  })

  it('picking a value stores it on the device and the row follows', async () => {
    const st = store()
    const grace = createBackgroundGraceSetting(st)
    await render(<SettingsScreen setting={fake(false)} grace={grace} />)
    await act(async () => fireEvent.press(screen.getByTestId('stay-connected')))
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Off, Disconnect right away' })))
    expect(st.m.get(BACKGROUND_GRACE_KEY)).toBe('0')
    expect(grace.value).toBe(0)
    expect(screen.getByText(/Off\. HQ disconnects as soon as you switch apps\./)).toBeTruthy()
    await act(async () => fireEvent.press(screen.getByTestId('stay-connected')))
    await act(async () => fireEvent.press(screen.getByRole('button', { name: '5 minutes' })))
    expect(st.m.get(BACKGROUND_GRACE_KEY)).toBe('300000')
    expect(screen.getByLabelText('Stay connected after leaving HQ: 5 minutes')).toBeTruthy()
  })

  it('loads the stored value', async () => {
    const grace = createBackgroundGraceSetting(store({ [BACKGROUND_GRACE_KEY]: '60000' }))
    await render(<SettingsScreen setting={fake(false)} grace={grace} />)
    await act(async () => undefined)
    expect(screen.getByLabelText('Stay connected after leaving HQ: 1 minute')).toBeTruthy()
  })
})
