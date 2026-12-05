/**
 * PKCE (RFC 7636, S256 only: the only method Visa advertises), state and nonce for the Visa sign-in.
 *
 * Pure TypeScript over src/pairing/bytes.ts (the React Native runtime has no WebCrypto). Random
 * bytes are injected; the app passes the native SecureRandom (hq-device-key randomBytes).
 */
import { ascii, b64urlDecode, b64urlEncode, concat, sha256 } from '../pairing/bytes'

export type RandomBytes = (length: number) => Uint8Array

/** RFC 7636 section 4.1: 43-128 characters of the unreserved set. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/
const B64URL_43 = /^[A-Za-z0-9_-]{43}$/
/** RFC 7638 SHA-256 thumbprint, base64url (the connector's `jkt`). */
const JKT = /^[A-Za-z0-9_-]{43}$/

/** `bytes` (16..64) fresh random bytes, base64url. Fails closed on a short or repeated-zero read. */
export function randomToken(random: RandomBytes, bytes = 32): string {
  if (!Number.isInteger(bytes) || bytes < 16 || bytes > 64) throw new Error('randomToken: 16..64 bytes')
  const r = random(bytes)
  if (!(r instanceof Uint8Array) || r.length !== bytes) throw new Error('randomToken: bad random source')
  if (r.every((b) => b === 0)) throw new Error('randomToken: random source returned zeros')
  return b64urlEncode(r)
}

/** `BASE64URL(SHA256(ASCII(code_verifier)))`. */
export function codeChallengeS256(verifier: string): string {
  if (!VERIFIER.test(verifier)) throw new Error('code_verifier must be 43-128 unreserved characters')
  return b64urlEncode(sha256(ascii(verifier)))
}

export interface Pkce {
  verifier: string
  challenge: string
}

/** A 256-bit verifier (43 chars) and its S256 challenge. */
export function createPkce(random: RandomBytes): Pkce {
  const verifier = randomToken(random, 32)
  return { verifier, challenge: codeChallengeS256(verifier) }
}

/**
 * SR-38 registration nonce for `/pair/visa` (pairing.md 10.1; connector `visa.registration_nonce`):
 * `b64url(SHA-256("hq-visa-reg-v1" || c || jkt))`, where c is the connector challenge (raw bytes,
 * sent as 43-char base64url) and jkt the new transport key's RFC 7638 thumbprint (ASCII).
 * The ID token echoes it, which binds the Visa sign-in to that challenge and that device key.
 */
export function registrationNonce(challengeB64url: string, jkt: string): string {
  if (!B64URL_43.test(challengeB64url)) throw new Error('challenge must be 32 bytes, base64url')
  if (!JKT.test(jkt)) throw new Error('jkt must be a base64url SHA-256 thumbprint')
  const c = b64urlDecode(challengeB64url)
  return b64urlEncode(sha256(concat(ascii('hq-visa-reg-v1'), c, ascii(jkt))))
}

/** Length-independent-time string compare for state and nonce. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  let diff = a.length ^ b.length
  const n = Math.max(a.length, b.length)
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0)
  return diff === 0
}
