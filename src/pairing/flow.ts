/**
 * The pairing flow (B.2.3 steps 3-5, pairing.md §2-§5): QR/code → keys → Class 3 consent → redeem.
 *
 *  1. Generate the transport key (signs device tokens) and the approval key (Class 3 per use).
 *     Either key must report a hardware level (HARDWARE_LEVELS, SR-3 / N-1) or pairing stops.
 *  2. Class 3 BiometricPrompt: the approval key signs a consent digest over origin, pairing id,
 *     key thumbprint and name. Pairing is high-risk (B.2.6), so no biometric = no pairing. This is
 *     a client-side gate (server verification is SR-13, public launch); the signature is not sent.
 *  3. Build the hq-pair+jwt (self-signed by the transport key, MAC'd with the QR secret or code)
 *     and POST it to /api/plugins/hq/pair/redeem. Exactly one request.
 *  4. Store the backend record (identifiers only). On any failure both keys are deleted.
 */
import { aliasFor, InsecureKeyError, isHardwareLevel, type BiometricPromptText, type DeviceKeyBackend, type PublicKeyInfo } from './key-api'
import { b64urlEncode } from './bytes'
import {
  buildPairToken,
  canonicalDeviceName,
  jwkOf,
  pairingConsentMessage,
  shortFingerprint,
  type PairingInput,
  type PublicJwk
} from './protocol'
import { API, readJson, type HttpFetch } from '../backends/client'
import type { BackendRecord, BackendStore } from '../backends/store'

export interface PairDeps {
  keys: DeviceKeyBackend
  fetch: HttpFetch
  store: Pick<BackendStore, 'put'>
  nowSeconds?: () => number
  /** Override for tests without a biometric (never in the app). */
  skipBiometric?: boolean
}

export type PairErrorCode =
  | 'pairing_unavailable'
  | 'bad_mac'
  | 'key_already_registered'
  | 'rate_limited'
  | 'unauthorized'
  | 'origin_mismatch'
  | 'network'
  | 'server'
  | 'key'

export class PairError extends Error {
  readonly code: PairErrorCode
  constructor(code: PairErrorCode, message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'PairError'
    this.code = code
  }
}

export const PAIR_ERROR_TEXT: Record<PairErrorCode, string> = {
  pairing_unavailable: 'This pairing code has expired or was already used. Ask for a new one.',
  bad_mac: 'The code did not match. Check it and try again (5 wrong tries cancel the code).',
  key_already_registered: 'This phone key is already registered on that backend.',
  rate_limited: 'Too many attempts. Wait a minute, then try again.',
  unauthorized: 'The backend refused the pairing request. Check the phone clock and ask for a new code.',
  origin_mismatch: 'The backend answered for a different address. Pairing stopped.',
  network: 'Could not reach the backend. Check the connection and try again.',
  server: 'The backend had a problem. Try again in a moment.',
  key: 'Could not create the hardware key.'
}

export interface PairResult {
  record: BackendRecord
  jwk: PublicJwk
  transport: PublicKeyInfo
}

export interface PreparedPairing {
  backendId: string
  name: string
  transport: PublicKeyInfo
  jwk: PublicJwk
  fingerprint: string
  approvalKey: boolean
}

/** Steps 1-2: keys + biometric consent. Separate so the screen can show the fingerprint early. */
export async function preparePairing(input: PairingInput, rawName: string, deps: PairDeps, prompt: BiometricPromptText): Promise<PreparedPairing> {
  const name = canonicalDeviceName(rawName)
  const backendId = deps.keys.randomBytes(12)
  const tAlias = aliasFor('transport', backendId)
  const aAlias = aliasFor('approval', backendId)
  try {
    const transport = await deps.keys.generateKey(tAlias, 'transport')
    if (!isHardwareLevel(transport.securityLevel)) throw new InsecureKeyError()
    const jwk = jwkOf(transport)
    let approvalKey = false
    if (!deps.skipBiometric) {
      const approval = await deps.keys.generateKey(aAlias, 'approval')
      if (!isHardwareLevel(approval.securityLevel)) throw new InsecureKeyError()
      approvalKey = true
      await deps.keys.signWithBiometric(aAlias, b64urlEncode(pairingConsentMessage(input, jwk, name)), prompt)
    }
    return { backendId, name, transport, jwk, fingerprint: shortFingerprint(jwk), approvalKey }
  } catch (error) {
    await discardKeys(deps.keys, backendId)
    throw error
  }
}

export async function discardKeys(keys: DeviceKeyBackend, backendId: string): Promise<void> {
  for (const kind of ['transport', 'approval'] as const) {
    try {
      await keys.deleteKey(aliasFor(kind, backendId))
    } catch {
      // Best effort: a missing key is fine.
    }
  }
}

/** Steps 3-4. Deletes the keys on failure. */
export async function redeemPairing(input: PairingInput, prepared: PreparedPairing, deps: PairDeps): Promise<PairResult> {
  const { keys } = deps
  const tAlias = aliasFor('transport', prepared.backendId)
  try {
    const now = deps.nowSeconds?.() ?? Math.floor(Date.now() / 1000)
    const token = await buildPairToken(
      { pairing: input, jwk: prepared.jwk, name: prepared.name, nonce: keys.randomBytes(32), now },
      (data) => keys.sign(tAlias, data)
    )
    let res
    try {
      res = await deps.fetch(`${input.origin}${API.redeem}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })
    } catch (error) {
      throw new PairError('network', PAIR_ERROR_TEXT.network, error)
    }
    let body: Record<string, unknown> = {}
    try {
      body = ((await readJson(res)) ?? {}) as Record<string, unknown>
    } catch {
      body = {}
    }
    if (res.status !== 201) {
      const code = typeof body.error === 'string' ? body.error : ''
      const known: PairErrorCode =
        code === 'pairing_unavailable' || code === 'bad_mac' || code === 'key_already_registered' || code === 'rate_limited'
          ? code
          : res.status === 401
            ? 'unauthorized'
            : res.status === 410
              ? 'pairing_unavailable'
              : res.status === 429
                ? 'rate_limited'
                : 'server'
      throw new PairError(known, PAIR_ERROR_TEXT[known])
    }
    if (body.backend_origin !== input.origin) throw new PairError('origin_mismatch', PAIR_ERROR_TEXT.origin_mismatch)
    const deviceId = body.device_id
    if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) throw new PairError('server', PAIR_ERROR_TEXT.server)
    const record: BackendRecord = {
      id: prepared.backendId,
      origin: input.origin,
      deviceId,
      label: typeof body.label === 'string' ? body.label : prepared.name,
      name: prepared.name,
      profile: typeof body.profile === 'string' ? body.profile : (input.profile ?? ''),
      status: body.status === 'active' ? 'active' : 'pending',
      pairedAt: now,
      fingerprint: prepared.fingerprint,
      securityLevel: prepared.transport.securityLevel,
      approvalKey: prepared.approvalKey
    }
    await deps.store.put(record)
    return { record, jwk: prepared.jwk, transport: prepared.transport }
  } catch (error) {
    await discardKeys(keys, prepared.backendId)
    throw error
  }
}
