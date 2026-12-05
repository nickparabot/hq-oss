/**
 * Software stand-in for modules/hq-device-key, for Jest and the Node end-to-end harness only.
 * NEVER imported by app code: the app's keys live in the Keystore. Same API and byte formats
 * (raw r||s signatures, base64url coordinates) as the Kotlin module.
 */
import { generateKeyPairSync, randomBytes, sign as nodeSign, type KeyObject } from 'node:crypto'

import type { BiometricPromptText, DeviceKeyBackend, KeyKind, PublicKeyInfo, SecurityLevel } from '../pairing/key-api'

interface Entry {
  kind: KeyKind
  privateKey: KeyObject
  info: PublicKeyInfo
}

export interface SoftDeviceKey extends DeviceKeyBackend {
  readonly entries: Map<string, Entry>
  prompts: BiometricPromptText[]
  /** Make the next biometric prompt fail with this code (e.g. biometric_cancelled). */
  failNextBiometric?: string
}

function coded(code: string): Error {
  return Object.assign(new Error(code), { code })
}

/**
 * `securityLevel` is what generateKey reports. It defaults to 'tee' so the pairing flow's
 * hardware check (HARDWARE_LEVELS, N-1) passes in tests; pass 'software' or 'unknown' to test
 * the refusal. The keys are node:crypto keys whatever it says.
 */
export function createSoftDeviceKey({ securityLevel = 'tee' }: { securityLevel?: SecurityLevel } = {}): SoftDeviceKey {
  const entries = new Map<string, Entry>()
  const backend: SoftDeviceKey = {
    entries,
    prompts: [],
    capabilities: () => ({ platform: 'other', implemented: true, strongBox: false, biometricStrong: 'available' }),
    randomBytes: (n) => randomBytes(n).toString('base64url'),
    async generateKey(alias, kind) {
      if (entries.has(alias)) throw coded('key_exists')
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
      const info: PublicKeyInfo = { x: jwk.x, y: jwk.y, securityLevel }
      entries.set(alias, { kind, privateKey, info })
      return info
    },
    async getPublicKey(alias) {
      return entries.get(alias)?.info ?? null
    },
    async deleteKey(alias) {
      entries.delete(alias)
      return true
    },
    async sign(alias, data) {
      const e = entries.get(alias)
      if (!e) throw coded('no_key')
      if (e.kind !== 'transport') throw coded('auth_required')
      return nodeSign('sha256', Buffer.from(data, 'base64url'), { key: e.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    },
    async signWithBiometric(alias, data, prompt) {
      backend.prompts.push(prompt)
      const e = entries.get(alias)
      if (!e) throw coded('no_key')
      if (e.kind !== 'approval') throw coded('bad_kind')
      if (backend.failNextBiometric) {
        const code = backend.failNextBiometric
        backend.failNextBiometric = undefined
        throw coded(code)
      }
      return nodeSign('sha256', Buffer.from(data, 'base64url'), { key: e.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    }
  }
  return backend
}
