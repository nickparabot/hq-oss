/**
 * Device-security readout for the A1 diagnostics screen (BRIEF rule 11).
 * Backed by the local Expo module modules/hq-device-info (Kotlin on Android, Swift on iOS;
 * the Secure Enclave readout landed in slice I2).
 * Lives in src/platform/ because what it reports is platform-specific (G4).
 */
import { requireOptionalNativeModule } from 'expo'

import { platformName } from './index'

export interface DeviceSecurityInfo {
  platform: 'android' | 'ios' | 'other'
  implemented: boolean
  sdkInt?: number
  release?: string
  manufacturer?: string
  model?: string
  /** BiometricManager.canAuthenticate(BIOMETRIC_STRONG): "available" means Class 3 is usable. */
  biometricStrong?: string
  /** PackageManager.FEATURE_STRONGBOX_KEYSTORE */
  strongBoxFeature?: boolean
  /** iOS: LAContext biometry type — "face", "touch", "optic" or "none". */
  biometryType?: string
  /** iOS: this device has a hardware Secure Enclave (false in the Simulator). */
  secureEnclaveAvailable?: boolean
  deferredTo?: string
}

export interface HardwareKeyProbe {
  ok: boolean
  error?: string
  /** KeyInfo security level of a throwaway P-256 key requested with setIsStrongBoxBacked(true). */
  securityLevel?: 'strongbox' | 'tee' | 'software' | 'secure_hardware' | 'unknown_secure' | 'unknown'
  generateMs?: number
  signMsMedian?: number
  signMsMax?: number
}

interface HqDeviceInfoNative {
  getSecurityInfo(): DeviceSecurityInfo
  probeHardwareKey(): Promise<HardwareKeyProbe>
}

const native = requireOptionalNativeModule<HqDeviceInfoNative>('HqDeviceInfo')

export function getDeviceSecurityInfo(): DeviceSecurityInfo {
  if (!native) return { platform: platformName, implemented: false }
  return native.getSecurityInfo()
}

export async function probeHardwareKey(): Promise<HardwareKeyProbe> {
  if (!native) return { ok: false, error: 'native module not linked in this build' }
  return native.probeHardwareKey()
}

/** One-line verdicts for the A1 acceptance check: Class 3 biometrics + hardware key backing. */
export interface SecurityVerdict {
  biometricClass3: boolean
  strongBox: boolean
  /** iOS only: a Secure Enclave key is usable for the hardware probe. Absent on Android. */
  secureEnclave?: boolean
}

export function securityVerdict(info: DeviceSecurityInfo, probe?: HardwareKeyProbe): SecurityVerdict {
  const verdict: SecurityVerdict = {
    biometricClass3: info.biometricStrong === 'available',
    strongBox: info.strongBoxFeature === true && (probe === undefined || (probe.ok && probe.securityLevel === 'strongbox'))
  }
  if (info.platform === 'ios') {
    verdict.secureEnclave =
      info.secureEnclaveAvailable === true &&
      (probe === undefined || (probe.ok && probe.securityLevel === 'secure_hardware'))
  }
  return verdict
}
