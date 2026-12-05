/**
 * R-SCR-1 / AC-82 / SR-21: the pairing screens, the Devices screen and every approval, clarify,
 * sudo or secret surface set FLAG_SECURE (awaited) before they render and restore it after they
 * close, whatever the "Allow screenshots" setting says.
 */
import { act, render, screen } from '@testing-library/react-native'
import type { ReactElement } from 'react'
import { Text } from 'react-native'

import Devices from '../../app/backend/[id]/devices'
import PairConfirm from '../../app/pair/confirm'
import PairStart from '../../app/pair/index'
import PairScan from '../../app/pair/scan'
import VisaSignInRoute from '../../app/visa/index'
import type { HeldKind, HeldRequest } from '../chat/requests'
import { createScreenSecurity, type ScreenSecurity } from '../platform/screen-security'
import { RequestCard } from './decision'
import { ScreenSecurityProvider, SecureSurface } from './secure-surface'
import { HighRiskSheet } from './sheet'

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react')
  return {
    router: { replace: jest.fn(), push: jest.fn(), back: jest.fn() },
    useLocalSearchParams: () => ({ id: 'b1' }),
    useFocusEffect: (cb: () => void) => useEffect(cb, [cb])
  }
})
jest.mock('expo-camera', () => {
  const { View } = jest.requireActual('react-native')
  return { CameraView: View, useCameraPermissions: () => [{ granted: true }, jest.fn()] }
})
jest.mock('expo-secure-store', () => ({ getItemAsync: async () => null, setItemAsync: async () => undefined, deleteItemAsync: async () => undefined }))

/** Setting ON and started, driver calls held until release(). */
async function securityOn() {
  const calls: boolean[] = []
  const waiting: (() => void)[] = []
  const sec = createScreenSecurity({
    setSecure: (secure) =>
      new Promise<void>((resolve) => {
        calls.push(secure)
        waiting.push(resolve)
      })
  })
  const started = sec.start(true)
  await act(async () => {
    await Promise.resolve()
  })
  waiting.shift()?.()
  await started
  calls.length = 0
  const finishAll = async () => {
    await act(async () => {
      for (let i = 0; i < 5; i++) {
        while (waiting.length) waiting.shift()?.()
        await new Promise((r) => setImmediate(r))
      }
    })
  }
  return { sec, calls, finishAll }
}

function inProvider(sec: ScreenSecurity, ui: ReactElement) {
  return <ScreenSecurityProvider value={sec}>{ui}</ScreenSecurityProvider>
}

const ROUTES: [string, () => ReactElement, RegExp][] = [
  ['pair/index', () => <PairStart />, /hermes hq pair/],
  ['pair/scan', () => <PairScan />, /./],
  ['pair/confirm', () => <PairConfirm />, /./],
  ['backend/[id]/devices', () => <Devices />, /./],
  ['visa/index', () => <VisaSignInRoute />, /Muchiround Visa/]
]

describe('sensitive routes, setting ON', () => {
  it.each(ROUTES)('%s: flag set before the screen renders, restored after it closes', async (_name, make) => {
    const t = await securityOn()
    const view = await render(inProvider(t.sec, make()))
    // The hold is taken and the native set is in flight: only the placeholder is on screen.
    expect(t.calls).toEqual([true])
    expect(screen.getByTestId('secure-surface-pending')).toBeTruthy()
    await t.finishAll()
    expect(screen.queryByTestId('secure-surface-pending')).toBeNull()
    expect(t.sec.isSecureNow()).toBe(true)
    await act(async () => view.unmount())
    await t.finishAll()
    expect(t.calls).toEqual([true, false])
  })

  it('pair/index shows its content only after the flag is set', async () => {
    const t = await securityOn()
    await render(inProvider(t.sec, <PairStart />))
    expect(screen.queryByText(/hermes hq pair/)).toBeNull()
    await t.finishAll()
    expect(screen.getByText(/hermes hq pair/)).toBeTruthy()
  })
})

describe('approval, clarify, sudo and secret surfaces, setting ON', () => {
  const req = (kind: HeldKind): HeldRequest => ({
    id: `r-${kind}`,
    kind,
    tier: kind === 'approval' ? 'T1' : kind === 'clarify' ? 'T0' : 'RO',
    sessionId: 's',
    title: `A ${kind} request`,
    detail: 'rm -rf /tmp/x',
    replayed: false,
    receivedAt: 0,
    state: 'open',
    approval: kind === 'approval' ? { command: 'rm -rf /tmp/x', truncated: false, description: `A ${kind} request`, toolName: 'terminal', smartDenied: false, canOnce: true, queueId: 'q' } : undefined,
    clarify: kind === 'clarify' ? { questions: [{ qid: 'q0', question: `A ${kind} request`, choices: ['yes', 'no'], multi: false }] } : undefined
  })
  const actions = { onReview: jest.fn(), onRefuse: jest.fn(), onQuick: jest.fn() }
  const shown = (kind: HeldKind) => screen.queryByTestId(`request-${kind}`)

  it.each<HeldKind>(['approval', 'clarify', 'sudo', 'secret'])('%s card: secure before render, restored after', async (kind) => {
    const t = await securityOn()
    const view = await render(inProvider(t.sec, <RequestCard req={req(kind)} actions={actions} />))
    expect(t.calls).toEqual([true])
    expect(shown(kind)).toBeNull()
    await t.finishAll()
    expect(shown(kind)).toBeTruthy()
    await act(async () => view.unmount())
    await t.finishAll()
    expect(t.calls).toEqual([true, false])
  })

  it('high-risk confirm sheet: the Modal mounts only after the flag is set', async () => {
    const t = await securityOn()
    const view = await render(inProvider(t.sec, <HighRiskSheet title="Turn approvals off?" effect="Commands run without asking." onConfirm={jest.fn()} onCancel={jest.fn()} />))
    expect(t.calls).toEqual([true])
    expect(screen.queryByText('Turn approvals off?')).toBeNull()
    await t.finishAll()
    expect(screen.getByText('Turn approvals off?')).toBeTruthy()
    await act(async () => view.unmount())
    await t.finishAll()
    expect(t.calls).toEqual([true, false])
  })

  it('nested surfaces: the flag stays until the last one closes', async () => {
    const t = await securityOn()
    const two = (inner: boolean) =>
      inProvider(
        t.sec,
        <SecureSurface>
          <Text>outer</Text>
          {inner ? <RequestCard req={req('approval')} actions={actions} /> : null}
        </SecureSurface>
      )
    const view = await render(two(true))
    await t.finishAll()
    expect(t.sec.snapshot().holds).toBe(2)
    await view.rerender(two(false))
    await t.finishAll()
    expect(t.calls).toEqual([true])
    await act(async () => view.unmount())
    await t.finishAll()
    expect(t.calls).toEqual([true, false])
  })

  it('if the flag cannot be set, the high-risk sheet cancels and never shows', async () => {
    const sec = createScreenSecurity({ setSecure: async (s) => (s ? Promise.reject(new Error('no window')) : undefined) })
    await sec.start(true)
    const onCancel = jest.fn()
    await render(inProvider(sec, <HighRiskSheet title="Turn approvals off?" effect="x" onConfirm={jest.fn()} onCancel={onCancel} />))
    await act(async () => {
      await new Promise((r) => setImmediate(r))
    })
    expect(onCancel).toHaveBeenCalled()
    expect(screen.queryByText('Turn approvals off?')).toBeNull()
  })

  it('if the flag cannot be set, a card shows an error instead of the request', async () => {
    const sec = createScreenSecurity({ setSecure: async (s) => (s ? Promise.reject(new Error('no window')) : undefined) })
    await sec.start(true)
    await render(inProvider(sec, <RequestCard req={req('secret')} actions={actions} />))
    await act(async () => {
      await new Promise((r) => setImmediate(r))
    })
    expect(screen.getByTestId('secure-surface-failed')).toBeTruthy()
    expect(shown('secret')).toBeNull()
  })
})

describe('setting OFF (default)', () => {
  it('sensitive surfaces render at once with no native call: the window is already secure', async () => {
    const calls: boolean[] = []
    const sec = createScreenSecurity({ setSecure: async (s) => void calls.push(s) })
    await sec.start(false)
    const view = await render(inProvider(sec, <PairStart />))
    expect(screen.getByText(/hermes hq pair/)).toBeTruthy()
    await act(async () => view.unmount())
    await act(async () => {
      await new Promise((r) => setImmediate(r))
    })
    expect(calls).toEqual([])
  })
})
