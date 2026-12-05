/**
 * The platform-neutral hardware-key API (feasibility §9b A2, G5: P-256 / ES256 only). Types,
 * alias naming and error texts only: no native import, so Node harnesses can load it. The
 * implementation is src/platform/device-key.ts (Keystore via modules/hq-device-key).
 *
 * Two keys per paired backend (SR-24: nothing is shared between backends):
 *   transport  hq.t.<backendId>  no per-use auth; signs the <=60 s device tokens (SR-5)
 *   approval   hq.a.<backendId>  Class 3 BiometricPrompt per use, no PIN fallback (B.2.6, SR-12)
 */
export type KeyKind = 'transport' | 'approval'
export type SecurityLevel = 'strongbox' | 'tee' | 'secure_hardware' | 'unknown_secure' | 'software' | 'unknown'

/**
 * SR-3 (Security A2 review N-1): the only levels that count as a hardware key. An allow-list, so
 * 'software', 'unknown' or anything new is refused. Same set as KeySecurityLevel.HARDWARE in
 * modules/hq-device-key (which already refuses natively; this is the second check).
 */
export const HARDWARE_LEVELS: readonly SecurityLevel[] = ['strongbox', 'tee', 'secure_hardware', 'unknown_secure']

export function isHardwareLevel(level: unknown): boolean {
  return typeof level === 'string' && (HARDWARE_LEVELS as readonly string[]).includes(level)
}

export interface PublicKeyInfo {
  /** base64url, 32 bytes */
  x: string
  /** base64url, 32 bytes */
  y: string
  securityLevel: SecurityLevel
}

export interface DeviceKeyCapabilities {
  platform: 'android' | 'ios' | 'other'
  implemented: boolean
  sdkInt?: number
  strongBox?: boolean
  /** BiometricManager.canAuthenticate(BIOMETRIC_STRONG); "available" means Class 3 is usable. */
  biometricStrong?: string
  model?: string
  manufacturer?: string
  deferredTo?: string
}

export interface BiometricPromptText {
  title: string
  subtitle?: string
  description?: string
  cancel?: string
}

/** What the pairing flow and the API client need. Tests inject a node:crypto implementation. */
export interface DeviceKeyBackend {
  capabilities(): DeviceKeyCapabilities
  randomBytes(length: number): string
  generateKey(alias: string, kind: KeyKind): Promise<PublicKeyInfo>
  getPublicKey(alias: string): Promise<PublicKeyInfo | null>
  deleteKey(alias: string): Promise<boolean>
  /** Transport keys only. */
  sign(alias: string, dataB64url: string): Promise<string>
  /** Approval keys only: shows a Class 3 BiometricPrompt bound to the signature. */
  signWithBiometric(alias: string, dataB64url: string, prompt: BiometricPromptText): Promise<string>
}

/** Stable error codes from the native module (HqDeviceKeyModule.kt). */
export const KEY_ERRORS = {
  biometric_cancelled: 'You cancelled the fingerprint or face check.',
  biometric_lockout: 'Too many attempts. Unlock your phone, then try again.',
  biometric_unavailable: 'Set up a fingerprint or face unlock (Class 3) on this phone first.',
  biometric_timeout: 'The fingerprint or face check timed out.',
  key_invalidated: 'Your biometric enrolment changed, so this pairing key no longer works. Pair again.',
  insecure_hardware: 'This phone could not create a hardware-protected key.',
  api_below_28: 'HQ needs Android 9 or later for hardware keys.',
  api_below_30: 'HQ needs Android 11 or later for fingerprint-protected keys.',
  no_key: 'The key for this backend is missing. Pair again.',
  not_implemented: 'Hardware keys are not available on this platform yet.'
} as const

/**
 * SR-19 (Security A2 review N-2): key errors that must not stop this phone from removing ITSELF
 * (unpair, self-revoke, local wipe). After an enrolment change the approval key is gone for good,
 * and a lockout can last; self-removal only lowers privilege. Revoking another device keeps the
 * hard Class 3 gate. A cancel is never in this list: cancelling means "don't".
 */
export const SELF_REMOVAL_BYPASS_CODES: readonly string[] = ['key_invalidated', 'biometric_lockout', 'biometric_unavailable', 'no_key']

/**
 * The Class 3 gate for removing this phone from a backend. Runs `confirm` (the biometric prompt)
 * when the phone has an approval key; on a SELF_REMOVAL_BYPASS_CODES error it lets the removal go
 * ahead ('bypassed'). Any other error (cancel, timeout) is rethrown and nothing is removed.
 */
export async function gateSelfRemoval(approvalKey: boolean, confirm: () => Promise<void>): Promise<'confirmed' | 'bypassed' | 'not_required'> {
  if (!approvalKey) return 'not_required'
  try {
    await confirm()
    return 'confirmed'
  } catch (error) {
    if (SELF_REMOVAL_BYPASS_CODES.includes(keyErrorCode(error))) return 'bypassed'
    throw error
  }
}

/** A key the keystore did not report as hardware-backed (SR-3, N-1). */
export class InsecureKeyError extends Error {
  readonly code = 'insecure_hardware'
  constructor() {
    super('the key is not hardware-backed')
    this.name = 'InsecureKeyError'
  }
}

export function keyErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : (error as { name?: unknown } | null)?.name === 'NotImplementedError' ? 'not_implemented' : 'error'
}

export function keyErrorMessage(error: unknown): string {
  const code = keyErrorCode(error)
  return (KEY_ERRORS as Record<string, string>)[code] ?? `Key operation failed (${code}).`
}

export function aliasFor(kind: KeyKind, backendId: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(backendId)) throw new Error('bad backend id')
  return `hq.${kind === 'transport' ? 't' : 'a'}.${backendId}`
}
