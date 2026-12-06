import { act, fireEvent, render, screen } from '@testing-library/react-native'

import { VisaSignIn } from '../../app/visa/index'
import type { SignInResult } from './client'
import { VisaError } from './errors'
import { forgetBackend } from '../backends'
import type { BackendRecord } from '../backends/store'
import { maskEmail } from './format'

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
jest.mock('expo-router', () => ({ router: { push: jest.fn(), replace: jest.fn(), back: jest.fn() } }))
jest.mock('expo-secure-store', () => ({ getItemAsync: async () => null, setItemAsync: async () => undefined, deleteItemAsync: async () => undefined, WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6 }))
// AC-FO-9: starting again clears the lapsed record (and its keys) before reopening set-up.
jest.mock('../backends', () => {
  const actual = jest.requireActual('../backends')
  return { ...actual, forgetBackend: jest.fn(async () => undefined) }
})

const result: SignInResult = {
  idToken: 'id.token.sig',
  identity: { sub: 'u', authTime: 1, name: 'Ayanda', email: 'ayanda@example.com', organizations: ['org1'], organizationRoles: ['org1:hq-owner'] }
}

const SALON = { id: 'org1', name: "Ayanda's Mobile Salon", description: 'hq:v1 origin=https://hq-test.ourco.example' }

function fake(over: Partial<{ configured: boolean; signIn: () => Promise<SignInResult>; userinfo: () => Promise<Record<string, unknown>> }> = {}) {
  return {
    configured: over.configured ?? true,
    signIn: jest.fn(over.signIn ?? (async () => result)),
    signOut: jest.fn(async () => undefined),
    identity: jest.fn(() => null),
    hasStoredSession: jest.fn(async () => false),
    userinfo: jest.fn(over.userinfo ?? (async () => ({ sub: 'u', organization_data: [SALON, { id: 'org2', name: 'Dura', description: 'riders' }] })))
  }
}

async function tapSignIn() {
  await act(async () => {
    fireEvent.press(screen.getByText('Sign in with Muchiround Visa'))
  })
}

describe('Sign in with Muchiround Visa screen (AC-86, AC-1)', () => {
  it('signs in and shows who, with the email masked', async () => {
    const client = fake()
    await render(<VisaSignIn client={client} loadRecords={async () => []} />)
    await tapSignIn()
    expect(client.signIn).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Ayanda')).toBeTruthy()
    expect(screen.getByText('a…@example.com')).toBeTruthy()
    expect(screen.queryByText('ayanda@example.com')).toBeNull()
    expect(screen.getByText('Sign out of Visa')).toBeTruthy()
  })

  it('says so when the account has no business yet', async () => {
    const client = fake({ signIn: async () => ({ ...result, identity: { ...result.identity, organizations: [] } }), userinfo: async () => ({ sub: 'u', organization_data: [] }) })
    await render(<VisaSignIn client={client} loadRecords={async () => []} />)
    await tapSignIn()
    expect(screen.getByText(/don't belong to any business on HQ yet/)).toBeTruthy()
  })

  it('a cancelled sign-in goes back quietly', async () => {
    await render(<VisaSignIn client={fake({ signIn: async () => Promise.reject(new VisaError('cancelled')) })} />)
    await tapSignIn()
    expect(screen.getByText('Sign in with Muchiround Visa')).toBeTruthy()
    expect(screen.queryByText(/Couldn't|Can't/)).toBeNull()
  })

  it.each([
    ['network', "Can't reach Muchiround Visa. Check your connection and try again."],
    ['clock', "Your phone's date and time are wrong. Fix them in Settings, then try again."],
    ['no_browser', /Custom Tabs/],
    ['state_mismatch', "Couldn't sign in with Muchiround Visa. Try again."]
  ] as const)('%s shows the Flow 2 copy', async (code, text) => {
    await render(<VisaSignIn client={fake({ signIn: async () => Promise.reject(new VisaError(code)) })} />)
    await tapSignIn()
    expect(screen.getByText(text)).toBeTruthy()
  })

  it('a build without the App Link host cannot start a sign-in', async () => {
    const client = fake({ configured: false })
    await render(<VisaSignIn client={client} loadRecords={async () => []} />)
    expect(screen.getByText("This version of HQ can't sign in with Muchiround Visa yet.")).toBeTruthy()
    await tapSignIn()
    expect(client.signIn).not.toHaveBeenCalled()
  })

  it('sign out clears the screen', async () => {
    const client = fake()
    await render(<VisaSignIn client={client} loadRecords={async () => []} />)
    await tapSignIn()
    await act(async () => {
      fireEvent.press(screen.getByText('Sign out of Visa'))
    })
    expect(client.signOut).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Sign in with Muchiround Visa')).toBeTruthy()
  })
})

describe('maskEmail', () => {
  it('keeps the first letter and the domain', () => {
    expect(maskEmail('ayanda@example.com')).toBe('a…@example.com')
    expect(maskEmail('@x')).toBe('')
    expect(maskEmail(undefined)).toBe('')
  })
})

describe('Your businesses (A-V2, AC-87)', () => {
  const { router } = jest.requireMock('expo-router') as { router: { push: jest.Mock } }

  it('lists only hq:v1 organizations with the role, and opens set-up for one', async () => {
    const client = fake()
    await render(<VisaSignIn client={client} loadRecords={async () => []} />)
    await tapSignIn()
    expect(client.userinfo).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Your businesses')).toBeTruthy()
    expect(screen.getByText("Ayanda's Mobile Salon")).toBeTruthy()
    expect(screen.getByText('hq-test.ourco.example')).toBeTruthy()
    expect(screen.getByText('Owner')).toBeTruthy()
    expect(screen.queryByText('Dura')).toBeNull()
    await act(async () => {
      fireEvent.press(screen.getByText('Set up this phone'))
    })
    expect(router.push).toHaveBeenCalledWith({ pathname: '/visa/setup', params: { org: 'org1' } })
    const { peekBusiness } = jest.requireActual('./businesses') as typeof import('./businesses')
    expect(peekBusiness('org1')).toMatchObject({ origin: 'https://hq-test.ourco.example', role: 'owner' })
  })

  it('marks a live pending request as waiting, with no button', async () => {
    const until = Math.floor(Date.now() / 1000) + 1800
    const pending: BackendRecord = { id: 'b1', origin: 'https://hq-test.ourco.example', deviceId: 'd', label: 'x', name: 'x', profile: '', status: 'pending', pairedAt: 1, pendingUntil: until, fingerprint: 'f', securityLevel: 'tee', approvalKey: true, approver: 'ops' }
    await render(<VisaSignIn client={fake()} loadRecords={async () => [pending]} />)
    await tapSignIn()
    expect(screen.getByText('Waiting for Muchiround')).toBeTruthy()
    expect(screen.queryByText('Set up this phone')).toBeNull()
    expect(screen.queryByText('Start again')).toBeNull()
  })

  it('a lapsed pending request is Expired with Start again, which clears it and reopens set-up', async () => {
    const { router } = jest.requireMock('expo-router') as { router: { push: jest.Mock } }
    const stale: BackendRecord = { id: 'b1', origin: 'https://hq-test.ourco.example', deviceId: 'd', label: 'x', name: 'x', profile: '', status: 'pending', pairedAt: 1, pendingUntil: Math.floor(Date.now() / 1000) - 60, fingerprint: 'f', securityLevel: 'tee', approvalKey: true, approver: 'owner' }
    await render(<VisaSignIn client={fake()} loadRecords={async () => [stale]} />)
    await tapSignIn()
    // The old dead row: no "Waiting…" chip, a named outcome and one way forward (AC-FO-9).
    expect(screen.getByText('Expired')).toBeTruthy()
    expect(screen.queryByText('Waiting for the owner')).toBeNull()
    expect(screen.queryByText('Waiting for Muchiround')).toBeNull()
    await act(async () => {
      fireEvent.press(screen.getByText('Start again'))
    })
    expect(forgetBackend).toHaveBeenCalledWith(expect.objectContaining({ id: 'b1', status: 'pending' }))
    expect(router.push).toHaveBeenCalledWith({ pathname: '/visa/setup', params: { org: 'org1' } })
  })

  it('a recovery past its 72 h is Recovery ready with Check now, which opens its screen and never restarts', async () => {
    const { router } = jest.requireMock('expo-router') as { router: { push: jest.Mock } }
    ;(forgetBackend as unknown as jest.Mock).mockClear()
    const ready: BackendRecord = { id: 'b1', origin: 'https://hq-test.ourco.example', deviceId: 'd', label: 'x', name: 'x', profile: '', status: 'pending', pairedAt: 1, pendingUntil: Math.floor(Date.now() / 1000) - 60, fingerprint: 'f', securityLevel: 'tee', approvalKey: true, approver: 'recovery' }
    await render(<VisaSignIn client={fake()} loadRecords={async () => [ready]} />)
    await tapSignIn()
    expect(screen.getByText('Recovery ready')).toBeTruthy()
    expect(screen.queryByText('Expired')).toBeNull()
    expect(screen.queryByText('Start again')).toBeNull()
    await act(async () => {
      fireEvent.press(screen.getByText('Check now'))
    })
    // The check lives on the phone's own screen; the recovery itself is never thrown away here.
    expect(router.push).toHaveBeenCalledWith({ pathname: '/backend/[id]', params: { id: 'b1' } })
    expect(forgetBackend).not.toHaveBeenCalled()
  })

  it('a viewer row says View only', async () => {
    const client = fake({ signIn: async () => ({ ...result, identity: { ...result.identity, organizationRoles: ['org1:hq-viewer'] } }) })
    await render(<VisaSignIn client={client} loadRecords={async () => []} />)
    await tapSignIn()
    expect(screen.getByText('View only')).toBeTruthy()
  })

  it('shows the Visa error when userinfo fails', async () => {
    await render(<VisaSignIn client={fake({ userinfo: async () => Promise.reject(new VisaError('network')) })} loadRecords={async () => []} />)
    await tapSignIn()
    expect(screen.getByText(/Can't reach Muchiround Visa/)).toBeTruthy()
  })
})
