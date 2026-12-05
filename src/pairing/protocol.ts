/**
 * hq-pair v1 and hq-device tokens, client side (docs/protocol/pairing.md, Security B.2.3).
 * The connector's reference client is connector/tests/hqclient.py; this file must produce the
 * same bytes. Signing is delegated to a `Signer` (the Keystore key on the phone, node:crypto in
 * tests), so nothing here ever holds a private key.
 */
import { ascii, b64urlDecode, b64urlEncode, be16, concat, hmacSha256, sha256, utf8 } from './bytes'

export const PAIR_TYP = 'hq-pair+jwt'
export const DEVICE_TYP = 'hq-device+jwt'
/** SA-4: the protected header is exactly these bytes (alg first, no spaces). */
export const PAIR_HEADER_JSON = '{"alg":"ES256","typ":"hq-pair+jwt"}'
export const DEVICE_HEADER_JSON = '{"alg":"ES256","typ":"hq-device+jwt"}'
export const PAIR_HEADER_B64 = b64urlEncode(utf8(PAIR_HEADER_JSON))
export const DEVICE_HEADER_B64 = b64urlEncode(utf8(DEVICE_HEADER_JSON))

export const TOKEN_LIFETIME_S = 60
export const PAYLOAD_SEGMENT_MAX = 1000 // edge allowlist limit (00-hq-allowlist.caddy)
export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export class PairingInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PairingInputError'
  }
}

// ---------------------------------------------------------------- origin

/** https origin only (SR-17, SR-26). No credentials, path, query or fragment. Returns `https://host[:port]`. */
export function normaliseBackendOrigin(raw: string, { allowInsecure = false } = {}): string {
  const text = raw.trim()
  const m = /^(https?):\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?\/?$/i.exec(text)
  if (!m) throw new PairingInputError('The backend address must look like https://host')
  const [, schemeRaw, hostRaw, port] = m
  const scheme = schemeRaw.toLowerCase()
  if (scheme !== 'https' && !allowInsecure) throw new PairingInputError('The backend address must start with https://')
  const host = hostRaw.toLowerCase()
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) throw new PairingInputError('The backend host is not valid')
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) throw new PairingInputError('The backend port is not valid')
  const defaultPort = scheme === 'https' ? '443' : '80'
  return `${scheme}://${host}${port && port !== defaultPort ? `:${port}` : ''}`
}

// ---------------------------------------------------------------- pairing input

export interface PairingInput {
  origin: string
  pairingId: string
  /** HMAC key: the QR secret bytes, or the ASCII of the normalised 10-char manual code. */
  macKey: Uint8Array
  via: 'qr' | 'code'
  profile?: string
}

const PAIRING_ID_RE = /^[0-9A-Z]{8}$/

/** Parse `hq-pair:v1?b=<origin>&id=<pairing_id>&s=<secret>[&p=<profile>]` from the in-app scanner only (SR-20). */
export function parsePairingUri(raw: string, opts: { allowInsecure?: boolean } = {}): PairingInput {
  const text = raw.trim()
  const prefix = 'hq-pair:v1?'
  if (!text.startsWith(prefix) || text.length > 1024) throw new PairingInputError('This is not an HQ pairing code')
  const params = new Map<string, string>()
  for (const part of text.slice(prefix.length).split('&')) {
    const eq = part.indexOf('=')
    if (eq <= 0) throw new PairingInputError('The pairing code is malformed')
    const key = part.slice(0, eq)
    let value: string
    try {
      value = decodeURIComponent(part.slice(eq + 1))
    } catch {
      throw new PairingInputError('The pairing code is malformed')
    }
    if (params.has(key)) throw new PairingInputError('The pairing code is malformed')
    params.set(key, value)
  }
  const origin = normaliseBackendOrigin(params.get('b') ?? '', opts)
  const pairingId = params.get('id') ?? ''
  const secret = params.get('s') ?? ''
  if (!PAIRING_ID_RE.test(pairingId)) throw new PairingInputError('The pairing code has a bad id')
  if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new PairingInputError('The pairing code has a bad secret')
  const profile = params.get('p')
  if (profile !== undefined && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile)) throw new PairingInputError('The pairing code has a bad profile')
  return { origin, pairingId, macKey: b64urlDecode(secret), via: 'qr', profile }
}

/**
 * Manual code `<pairing_id>-XXXXX-XXXXX`. Matching ignores case, '-' and spaces (server rule);
 * Crockford lookalikes O/I/L are mapped to 0/1/1, which is safe because those letters never occur.
 */
export function parseManualCode(originRaw: string, codeRaw: string, opts: { allowInsecure?: boolean } = {}): PairingInput {
  const origin = normaliseBackendOrigin(originRaw, opts)
  const code = codeRaw.replace(/[\s-]/g, '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1')
  if (code.length !== 18 || [...code].some((c) => !CROCKFORD.includes(c))) {
    throw new PairingInputError('The code has 18 letters and digits, like ABCD1234-EFGH5-JK678')
  }
  const pairingId = code.slice(0, 8)
  return { origin, pairingId, macKey: ascii(code.slice(8)), via: 'code' }
}

// ---------------------------------------------------------------- device name (pairing.md §2)

export const NAME_MAX_CODEPOINTS = 64
export const NAME_MAX_UTF8_BYTES = 128

// Server rule (connector names.py): no Cc, Cf, Zl, Zp, Cs. Hermes supports \p{..} with the u flag;
// keep a conservative fallback in case a runtime does not.
const FORBIDDEN = (() => {
  try {
    return new RegExp('[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Cs}\\p{Co}\\p{Cn}\\p{Default_Ignorable_Code_Point}\\u2800]', 'u')
  } catch {
    return /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ud800-\udfff\ue000-\uf8ff\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb]/
  }
})()

/** "" when valid, else a short reason. Mirrors connector names.py (plus Security R-1). */
export function deviceNameProblem(name: string): string {
  const cps = [...name]
  if (cps.length < 1 || cps.length > NAME_MAX_CODEPOINTS) return 'length'
  if (FORBIDDEN.test(name)) return 'control_or_format_char'
  if (utf8(name).length > NAME_MAX_UTF8_BYTES) return 'utf8_length'
  if (name !== name.trim() || /^[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]|[\s\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]$/.test(name)) return 'untrimmed'
  if (name.normalize('NFC') !== name) return 'not_nfc'
  return ''
}

/** Canonicalise user input the way the server expects (NFC, trimmed), then validate. */
export function canonicalDeviceName(raw: string): string {
  const name = raw.normalize('NFC').trim()
  const problem = deviceNameProblem(name)
  if (problem) throw new PairingInputError('Use 1-64 visible characters for the phone name')
  return name
}

// ---------------------------------------------------------------- keys and JWS

export interface PublicJwk {
  kty: 'EC'
  crv: 'P-256'
  x: string
  y: string
}

export function jwkOf(pub: { x: string; y: string }): PublicJwk {
  if (b64urlDecode(pub.x).length !== 32 || b64urlDecode(pub.y).length !== 32) throw new Error('bad P-256 coordinates')
  return { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y }
}

export function sec1(jwk: PublicJwk): Uint8Array {
  return concat(new Uint8Array([4]), b64urlDecode(jwk.x), b64urlDecode(jwk.y))
}

/** RFC 7638 thumbprint (members in lexical order). */
export function jwkThumbprint(jwk: PublicJwk): string {
  return b64urlEncode(sha256(utf8(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`)))
}

/** Same as the connector's short_fingerprint: first 16 thumbprint chars in groups of 4. */
export function shortFingerprint(jwk: PublicJwk): string {
  const t = jwkThumbprint(jwk).slice(0, 16)
  return [0, 4, 8, 12].map((i) => t.slice(i, i + 4)).join(':')
}

/** HMAC-SHA256(key, SEC1(pubkey) || be16(len(name_utf8)) || name_utf8 || nonce_ascii), base64url. */
export function pairingMac(macKey: Uint8Array, jwk: PublicJwk, name: string, nonce: string): string {
  const nameBytes = utf8(name)
  return b64urlEncode(hmacSha256(macKey, concat(sec1(jwk), be16(nameBytes.length), nameBytes, ascii(nonce))))
}

/** Signs `signingInput` (ASCII) with ES256; returns raw r||s base64url (86 chars). */
export type Signer = (signingInputB64url: string) => Promise<string>

async function compact(headerB64: string, payload: Record<string, unknown>, sign: Signer, maxPayload = PAYLOAD_SEGMENT_MAX): Promise<string> {
  // Raw UTF-8 JSON, no \uXXXX escaping (JSON.stringify leaves non-ASCII as is).
  const body = b64urlEncode(utf8(JSON.stringify(payload)))
  if (body.length > maxPayload) throw new PairingInputError('The token is too large (shorten the phone name)')
  const signingInput = `${headerB64}.${body}`
  const sig = await sign(b64urlEncode(ascii(signingInput)))
  if (!/^[A-Za-z0-9_-]{86}$/.test(sig)) throw new Error('signer returned a non-ES256 signature')
  return `${signingInput}.${sig}`
}

/** Compact ES256 JWS with exact header bytes (used by src/visa/pair.ts for hq-visa-pair+jwt). */
export function compactJws(headerB64: string, payload: Record<string, unknown>, sign: Signer, maxPayload: number): Promise<string> {
  return compact(headerB64, payload, sign, maxPayload)
}

export interface PairTokenInput {
  pairing: PairingInput
  jwk: PublicJwk
  name: string
  nonce: string
  now: number
}

export function buildPairPayload({ pairing, jwk, name, nonce, now }: PairTokenInput): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]{22,128}$/.test(nonce)) throw new Error('nonce must be 22-128 base64url chars')
  return {
    pairing_id: pairing.pairingId,
    jwk,
    name,
    nonce,
    iat: now,
    exp: now + TOKEN_LIFETIME_S,
    aud: pairing.origin,
    mac: pairingMac(pairing.macKey, jwk, name, nonce)
  }
}

export async function buildPairToken(input: PairTokenInput, sign: Signer): Promise<string> {
  return compact(PAIR_HEADER_B64, buildPairPayload(input), sign)
}

export interface DeviceTokenInput {
  deviceId: string
  origin: string
  jti: string
  now: number
}

/** One token per request: the connector keeps a jti replay cache (pairing.md §6). */
export async function buildDeviceToken({ deviceId, origin, jti, now }: DeviceTokenInput, sign: Signer): Promise<string> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) throw new Error('bad device id')
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(jti)) throw new Error('bad jti')
  return compact(DEVICE_HEADER_B64, { sub: deviceId, aud: origin, iat: now, exp: now + TOKEN_LIFETIME_S, jti }, sign)
}

/** What the approval key signs at pairing time (client-side Class 3 gate, B.2.6; not sent). */
export function pairingConsentMessage(pairing: PairingInput, jwk: PublicJwk, name: string): Uint8Array {
  return sha256(utf8(`hq-pair-consent:v1\n${pairing.origin}\n${pairing.pairingId}\n${jwkThumbprint(jwk)}\n${name}`))
}
