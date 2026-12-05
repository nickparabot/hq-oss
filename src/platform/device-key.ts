/**
 * TS API for the hardware device key (feasibility §9b A2, guard rail G5: P-256 / ES256 only).
 * Backed by the local Expo module modules/hq-device-key (Kotlin; the Swift side throws
 * NotImplemented until I2). Lives in src/platform/ because what it can do is platform-specific (G4).
 *
 * Two keys per paired backend (SR-24: nothing is shared between backends):
 *   transport  hq.t.<backendId>  no per-use auth; signs the <=60 s device tokens (SR-5)
 *   approval   hq.a.<backendId>  Class 3 BiometricPrompt per use, no PIN fallback (B.2.6, SR-12)
 * Private keys never leave the Keystore. Signatures come back as raw r||s base64url (JWS ES256).
 */
import { requireOptionalNativeModule } from 'expo'

import type { DeviceKeyBackend, DeviceKeyCapabilities } from '../pairing/key-api'
import { NotImplementedError, platformName } from './index'

export * from '../pairing/key-api'

type Native = Omit<DeviceKeyBackend, 'capabilities' | 'signWithBiometric'> & {
  getCapabilities(): DeviceKeyCapabilities
  signWithBiometric(alias: string, dataB64url: string, prompt: Record<string, string>): Promise<string>
}

const native = requireOptionalNativeModule<Native>('HqDeviceKey')

function requireNative(): Native {
  if (!native) throw new NotImplementedError('hq-device-key (native module not linked in this build)', platformName === 'ios' ? 'I2' : 'A2')
  return native
}

export const hardwareDeviceKey: DeviceKeyBackend = {
  capabilities: () => (native ? native.getCapabilities() : { platform: platformName, implemented: false }),
  randomBytes: (length) => requireNative().randomBytes(length),
  generateKey: (alias, kind) => requireNative().generateKey(alias, kind),
  getPublicKey: (alias) => requireNative().getPublicKey(alias),
  deleteKey: (alias) => requireNative().deleteKey(alias),
  sign: (alias, data) => requireNative().sign(alias, data),
  signWithBiometric: (alias, data, prompt) =>
    requireNative().signWithBiometric(alias, data, {
      title: prompt.title,
      subtitle: prompt.subtitle ?? '',
      description: prompt.description ?? '',
      cancel: prompt.cancel ?? 'Cancel'
    })
}
