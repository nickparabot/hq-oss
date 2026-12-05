import { fireEvent, render, screen } from '@testing-library/react-native'

import Diagnostics from '../../app/diagnostics'
import { securityVerdict } from '../platform/device-security'

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  // D6b: the screen pads under a FloatingHeader (useSafeAreaInsets).
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})
jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react')
  return { useFocusEffect: (cb: () => void) => useEffect(cb, [cb]) }
})
jest.mock('expo-secure-store', () => {
  const mem = new Map<string, string>()
  return {
    getItemAsync: async (k: string) => mem.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void mem.set(k, v),
    deleteItemAsync: async (k: string) => void mem.delete(k)
  }
})

describe('Diagnostics screen', () => {
  it('renders the security readout without the native module (Jest / unlinked build)', async () => {
    await render(<Diagnostics />)
    expect(screen.getByText('Diagnostics')).toBeTruthy()
    expect(screen.getByText('not available in this build')).toBeTruthy()
    // jest-expo runs as iOS, so the screen shows the iOS wording for the same check.
    expect(screen.getByText('Strong biometric + Secure Enclave: NOT confirmed')).toBeTruthy()
    expect(screen.getByText('Secure Enclave')).toBeTruthy()
  })

  it('with no paired backend, refuses to run the proof and sends nothing (no pasted tokens since A2)', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch' as never)
    await render(<Diagnostics />)
    expect(screen.queryByLabelText('A1 test token')).toBeNull()
    await fireEvent.press(await screen.findByText('Run proof'))
    expect(await screen.findByText('Pair a backend first (Home > Pair a backend)')).toBeTruthy()
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })
})

describe('securityVerdict', () => {
  const s26 = { platform: 'android' as const, implemented: true, biometricStrong: 'available', strongBoxFeature: true }
  const iPhone = { platform: 'ios' as const, implemented: true, biometricStrong: 'available', secureEnclaveAvailable: true, biometryType: 'face' }
  it('needs Class 3 available and StrongBox present (and a StrongBox key when probed)', () => {
    expect(securityVerdict(s26)).toEqual({ biometricClass3: true, strongBox: true })
    expect(securityVerdict(s26, { ok: true, securityLevel: 'strongbox' })).toEqual({ biometricClass3: true, strongBox: true })
    expect(securityVerdict(s26, { ok: true, securityLevel: 'tee' }).strongBox).toBe(false)
    expect(securityVerdict({ ...s26, biometricStrong: 'none_enrolled' }).biometricClass3).toBe(false)
    expect(securityVerdict({ ...s26, strongBoxFeature: false }).strongBox).toBe(false)
  })

  it('reads iOS as biometrics + Secure Enclave, never as StrongBox (I2)', () => {
    expect(securityVerdict(iPhone)).toEqual({ biometricClass3: true, strongBox: false, secureEnclave: true })
    expect(securityVerdict(iPhone, { ok: true, securityLevel: 'secure_hardware' }).secureEnclave).toBe(true)
    // A probe that fell back to a software key does not confirm hardware backing.
    expect(securityVerdict(iPhone, { ok: true, securityLevel: 'software' }).secureEnclave).toBe(false)
    expect(securityVerdict(iPhone, { ok: false, error: 'secure_enclave_unavailable' }).secureEnclave).toBe(false)
    // Simulator: no Secure Enclave, so the verdict cannot be confirmed.
    expect(securityVerdict({ ...iPhone, secureEnclaveAvailable: false }).secureEnclave).toBe(false)
    expect(securityVerdict({ ...iPhone, biometricStrong: 'none_enrolled' }).biometricClass3).toBe(false)
  })
})
