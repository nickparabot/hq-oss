/**
 * Settings > Privacy > "Delete my data": the exact label Legal's page and the Play listing name,
 * behind a confirm dialog, with nothing happening on Cancel or before the tap.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'

import { currentDialog, dismissDialog } from '../ui/dialog-store'
import { SettingsScreen } from './settings-screen'
import type { DeleteMyDataDeps } from './delete-my-data'
import type { EnableResult, ScreenshotSetting } from './screenshots'
import type { BackendRecord } from '../backends/store'

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})

const setting: ScreenshotSetting = {
  read: jest.fn(async () => false),
  start: jest.fn(async () => false),
  enable: jest.fn(async (): Promise<EnableResult> => ({ ok: true })),
  disable: jest.fn(async () => undefined)
}

function record(id: string): BackendRecord {
  return {
    id,
    origin: 'https://hq-dev.ourhost.example',
    deviceId: `d_${id}`,
    label: id,
    name: id,
    profile: '',
    status: 'active',
    pairedAt: 1,
    fingerprint: 'a:b:c:d',
    securityLevel: 'tee',
    approvalKey: true
  }
}

function deletion(records: BackendRecord[]): DeleteMyDataDeps & { remove: jest.Mock; openAccountPage: jest.Mock } {
  return {
    list: jest.fn(async () => records),
    remove: jest.fn(async () => ({ revoked: true })),
    openAccountPage: jest.fn(async () => true)
  }
}

const row = () => screen.getByTestId('delete-my-data')

/** A promise the test settles by hand, to look at the screen mid-run. */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** Let the pending promises and React updates settle. */
async function flush() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

/** Press one button of the open dialog, the way DialogHost does (close, then run). */
async function pressDialog(text: string) {
  const button = currentDialog()?.buttons.find((b) => b.text === text)
  expect(button).toBeTruthy()
  await act(async () => {
    dismissDialog()
    button?.onPress?.()
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
  })
}

beforeEach(() => dismissDialog())

describe('Settings > Privacy > Delete my data', () => {
  it('sits in the Privacy group with exactly the label Legal published', async () => {
    await render(<SettingsScreen setting={setting} deletion={deletion([record('a')])} />)
    expect(row().props.accessibilityLabel).toBe('Delete my data')
    expect(screen.getByText('Delete my data')).toBeTruthy()
    expect(screen.getByText("Deletes this phone's HQ data, then opens the account page.")).toBeTruthy()
  })

  it('is not shown for a screen that was given no deletion wiring', async () => {
    await render(<SettingsScreen setting={setting} />)
    expect(screen.queryByTestId('delete-my-data')).toBeNull()
  })

  it('asks first, and says what is deleted here, what the backend is told, and where the account half continues', async () => {
    const deps = deletion([record('a')])
    await render(<SettingsScreen setting={setting} deletion={deps} />)
    await act(async () => fireEvent.press(row()))
    const dialog = currentDialog()
    expect(dialog?.title).toBe('Delete my data?')
    expect(dialog?.message).toMatch(/chats, drafts, files and keys .* are deleted/)
    expect(dialog?.message).toMatch(/each connected backend is told to forget it/)
    expect(dialog?.message).toMatch(/Muchiround Visa account is not deleted here/)
    expect(dialog?.message).not.toMatch(/push registration|revokes this phone/)
    expect(dialog?.buttons.map((b) => b.text)).toEqual(['Cancel', 'Delete my data'])
    expect(dialog?.buttons.find((b) => b.text === 'Delete my data')?.style).toBe('destructive')
    expect(deps.remove).not.toHaveBeenCalled()
    expect(deps.openAccountPage).not.toHaveBeenCalled()
  })

  it('Cancel changes nothing', async () => {
    const deps = deletion([record('a')])
    await render(<SettingsScreen setting={setting} deletion={deps} />)
    await act(async () => fireEvent.press(row()))
    await pressDialog('Cancel')
    expect(deps.remove).not.toHaveBeenCalled()
    expect(deps.openAccountPage).not.toHaveBeenCalled()
  })

  it('confirming removes every backend and then opens the account page', async () => {
    const deps = deletion([record('a'), record('b')])
    await render(<SettingsScreen setting={setting} deletion={deps} />)
    await act(async () => fireEvent.press(row()))
    await pressDialog('Delete my data')
    expect(deps.remove).toHaveBeenCalledTimes(2)
    expect(deps.openAccountPage).toHaveBeenCalledWith('https://kudapara.com/hq/account-deletion')
  })

  it('the nothing-paired case still opens the account page', async () => {
    const deps = deletion([])
    await render(<SettingsScreen setting={setting} deletion={deps} />)
    await act(async () => fireEvent.press(row()))
    await pressDialog('Delete my data')
    expect(deps.remove).not.toHaveBeenCalled()
    expect(deps.openAccountPage).toHaveBeenCalledTimes(1)
  })

  it('is busy and disabled while it runs, with progress, and a tap then does nothing', async () => {
    const first = deferred<{ revoked: boolean }>()
    const second = deferred<{ revoked: boolean }>()
    let calls = 0
    const deps = deletion([record('a'), record('b')])
    deps.remove = jest.fn(() => (calls++ === 0 ? first.promise : second.promise))
    await render(<SettingsScreen setting={setting} deletion={deps} />)
    await act(async () => fireEvent.press(row()))
    await pressDialog('Delete my data')

    expect(row().props.accessibilityState).toMatchObject({ disabled: true, busy: true })
    expect(screen.getByText('Removing your data…')).toBeTruthy()

    await act(async () => {
      first.resolve({ revoked: true })
      await flush()
    })
    expect(screen.getByText('Removing 1 of 2…')).toBeTruthy()

    await act(async () => fireEvent.press(row()))
    expect(currentDialog()).toBeNull()

    await act(async () => {
      second.resolve({ revoked: true })
      await flush()
    })
    expect(row().props.accessibilityState).toMatchObject({ busy: false })
    expect(screen.getByText(/Deleted from this phone/)).toBeTruthy()
  })

  it('keeps the page address and a Retry on screen when the browser did not open the page', async () => {
    const deps = deletion([record('a')])
    deps.openAccountPage = jest.fn(async () => {
      throw new Error('no browser')
    })
    await render(<SettingsScreen setting={setting} deletion={deps} />)
    await act(async () => fireEvent.press(row()))
    await pressDialog('Delete my data')

    expect(screen.getByText(/The account deletion page didn't open\./)).toBeTruthy()
    expect(screen.getByTestId('delete-my-data-page-url')).toBeTruthy()
    expect(screen.getByText('https://kudapara.com/hq/account-deletion')).toBeTruthy()
    expect(screen.getByTestId('delete-my-data-retry')).toBeTruthy()

    deps.openAccountPage = jest.fn(async () => true)
    await act(async () => {
      fireEvent.press(screen.getByTestId('delete-my-data-retry'))
      await flush()
    })
    expect(screen.queryByTestId('delete-my-data-retry')).toBeNull()
    expect(screen.getByText(/The account deletion continues on the web page\./)).toBeTruthy()
  })

  it('never says the phone was deleted when a backend could not be removed', async () => {
    const deps = deletion([record('a'), record('b')])
    deps.remove = jest.fn(async (r: BackendRecord) => {
      if (r.id === 'a') throw new Error('keystore gone')
      return { revoked: true }
    })
    await render(<SettingsScreen setting={setting} deletion={deps} />)
    await act(async () => fireEvent.press(row()))
    await pressDialog('Delete my data')

    expect(screen.getByText(/Only 1 of 2 backends were removed; some data is still on this phone\. Try again\./)).toBeTruthy()
    expect(screen.queryByText(/^Deleted from this phone/)).toBeNull()
  })

  it('says the phone could not be read when listing fails, not that nothing was paired', async () => {
    const deps = deletion([])
    deps.list = jest.fn(async () => {
      throw new Error('secure store unavailable')
    })
    await render(<SettingsScreen setting={setting} deletion={deps} />)
    await act(async () => fireEvent.press(row()))
    await pressDialog('Delete my data')

    expect(screen.getByText(/Couldn't read this phone's backends, so nothing was removed\. Try again\./)).toBeTruthy()
    expect(screen.queryByText(/Nothing was paired with this phone/)).toBeNull()
  })
})
