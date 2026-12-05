/**
 * @jest-environment node
 *
 * Byte-level checks for the A2 pairing client against node:crypto and the connector's reference
 * client (connector/tests/hqclient.py). The cross-language round trip against the real connector
 * is connector/tests/test_app_client_e2e.py.
 */
import { createHash, createHmac, createPublicKey, randomBytes, verify } from 'node:crypto'

import { b64urlDecode, b64urlEncode, hmacSha256, sha256, utf8 } from './bytes'
import {
  DEVICE_HEADER_B64,
  PAIR_HEADER_B64,
  PairingInputError,
  buildDeviceToken,
  buildPairToken,
  canonicalDeviceName,
  deviceNameProblem,
  jwkOf,
  jwkThumbprint,
  normaliseBackendOrigin,
  pairingMac,
  parseManualCode,
  parsePairingUri,
  shortFingerprint
} from './protocol'
import { createSoftDeviceKey } from '../testing/soft-device-key'

const ORIGIN = 'https://hq-dev.ourhost.example'
const SECRET = randomBytes(32).toString('base64url')

function uri(extra = ''): string {
  return `hq-pair:v1?b=${encodeURIComponent(ORIGIN)}&id=ABCD1234&s=${SECRET}${extra}`
}

function decodeJson(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
}

function verifyJws(token: string, jwk: { x: string; y: string }): boolean {
  const [h, p, s] = token.split('.')
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' })
  return verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))
}

describe('bytes', () => {
  it('base64url matches Buffer for every length 0..70', () => {
    for (let n = 0; n <= 70; n++) {
      const b = randomBytes(n)
      expect(b64urlEncode(b)).toBe(b.toString('base64url'))
      expect(Buffer.from(b64urlDecode(b.toString('base64url'))).equals(b)).toBe(true)
    }
    expect(() => b64urlDecode('a+b/')).toThrow()
  })

  it('sha256 and HMAC-SHA256 match node:crypto (block edges, long keys)', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000]) {
      const d = randomBytes(n)
      expect(Buffer.from(sha256(d)).toString('hex')).toBe(createHash('sha256').update(d).digest('hex'))
      for (const k of [randomBytes(10), randomBytes(32), randomBytes(64), randomBytes(100)]) {
        expect(Buffer.from(hmacSha256(k, d)).toString('hex')).toBe(createHmac('sha256', k).update(d).digest('hex'))
      }
    }
  })
})

describe('pairing input', () => {
  it('parses the connector URI (origin percent-encoded with safe="")', () => {
    const p = parsePairingUri(uri('&p=kuda'))
    expect(p).toMatchObject({ origin: ORIGIN, pairingId: 'ABCD1234', via: 'qr', profile: 'kuda' })
    expect(Buffer.from(p.macKey).toString('base64url')).toBe(SECRET)
  })

  it('rejects other schemes, http, duplicates, bad ids and secrets', () => {
    expect(() => parsePairingUri('https://evil.example/?id=1')).toThrow(PairingInputError)
    expect(() => parsePairingUri(`hq-pair:v1?b=${encodeURIComponent('http://x.example')}&id=ABCD1234&s=${SECRET}`)).toThrow('https://')
    expect(() => parsePairingUri(`${uri()}&id=ABCD1234`)).toThrow('malformed')
    expect(() => parsePairingUri(uri().replace('ABCD1234', 'abcd1234'))).toThrow('bad id')
    expect(() => parsePairingUri(uri().replace(SECRET, SECRET.slice(1)))).toThrow('bad secret')
    expect(() => parsePairingUri(uri('&p=../etc'))).toThrow('bad profile')
  })

  it('normalises origins and refuses paths, credentials and queries', () => {
    expect(normaliseBackendOrigin(' HTTPS://HQ-Dev.Ourhost.example/ ')).toBe('https://hq-dev.ourhost.example')
    expect(normaliseBackendOrigin('https://h.example:443')).toBe('https://h.example')
    expect(normaliseBackendOrigin('https://h.example:8443')).toBe('https://h.example:8443')
    for (const bad of ['https://u:p@h.example', 'https://h.example/x', 'https://h.example?a=1', 'ftp://h.example', 'https://h..example']) {
      expect(() => normaliseBackendOrigin(bad)).toThrow(PairingInputError)
    }
  })

  it('parses a manual code: ignores case, dashes and spaces; maps O/I/L', () => {
    const p = parseManualCode(ORIGIN, 'abcd1234-efgh5-jk678')
    expect(p.pairingId).toBe('ABCD1234')
    expect(Buffer.from(p.macKey).toString('ascii')).toBe('EFGH5JK678')
    expect(Buffer.from(parseManualCode(ORIGIN, 'ABCD1234 EFGHS 0O1IL').macKey).toString('ascii')).toBe('EFGHS00111')
    expect(() => parseManualCode(ORIGIN, 'ABCD1234-EFGH5')).toThrow(PairingInputError)
    expect(() => parseManualCode(ORIGIN, 'ABCD1234-EFGH5-JK67U')).toThrow(PairingInputError)
  })
})

describe('device name (pairing.md §2, Security R-1)', () => {
  it('accepts plain, accented (NFC) and RTL names', () => {
    for (const ok of ['Kuda S26 Ultra', 'Téléphone', 'טלפון של קודה', 'a b']) expect(deviceNameProblem(ok)).toBe('')
  })

  it('rejects what the connector rejects, plus default-ignorables', () => {
    expect(deviceNameProblem('')).toBe('length')
    expect(deviceNameProblem('x'.repeat(65))).toBe('length')
    expect(deviceNameProblem('é'.repeat(65))).toBe('length')
    expect(deviceNameProblem(' lead')).toBe('untrimmed')
    expect(deviceNameProblem('trail\u00a0')).toBe('untrimmed')
    expect(deviceNameProblem('e\u0301')).toBe('not_nfc')
    for (const c of ['\u0000', '\u007f', '\u202e', '\u200b', '\ufeff', '\u2028', '\u3164', '\u034f', '\ufe0f', '\u2800', '\ue000']) {
      expect(deviceNameProblem(`a${c}b`)).toBe('control_or_format_char')
    }
    expect(deviceNameProblem('😀'.repeat(33))).toBe('utf8_length')
  })

  it('canonicalises input (trim + NFC) before validating', () => {
    expect(canonicalDeviceName('  Te\u0301l  ')).toBe('T\u00e9l')
    expect(() => canonicalDeviceName('   ')).toThrow(PairingInputError)
  })
})

describe('tokens', () => {
  it('pair token: exact header bytes, raw UTF-8 payload, MAC per hqclient.py, self-signature verifies', async () => {
    const keys = createSoftDeviceKey()
    const pub = await keys.generateKey('hq.t.test', 'transport')
    const jwk = jwkOf(pub)
    const pairing = parsePairingUri(uri())
    const nonce = randomBytes(32).toString('base64url')
    const name = 'Kuda’s Téléphone'
    const token = await buildPairToken({ pairing, jwk, name, nonce, now: 1_800_000_000 }, (d) => keys.sign('hq.t.test', d))

    const [h, p, s] = token.split('.')
    expect(h).toBe(PAIR_HEADER_B64)
    expect(Buffer.from(h, 'base64url').toString()).toBe('{"alg":"ES256","typ":"hq-pair+jwt"}')
    expect(s).toHaveLength(86)
    expect(Buffer.from(p, 'base64url').toString('utf8')).toContain('Téléphone') // not \u-escaped
    const payload = decodeJson(p)
    expect(payload).toMatchObject({ pairing_id: 'ABCD1234', name, nonce, iat: 1_800_000_000, exp: 1_800_000_060, aud: ORIGIN, jwk })

    // hqclient.py: SEC1 || be16(len(name_utf8)) || name_utf8 || nonce
    const sec1 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')])
    const nameB = Buffer.from(name, 'utf8')
    const len = Buffer.alloc(2)
    len.writeUInt16BE(nameB.length)
    const expected = createHmac('sha256', Buffer.from(SECRET, 'base64url')).update(Buffer.concat([sec1, len, nameB, Buffer.from(nonce)])).digest('base64url')
    expect(payload.mac).toBe(expected)
    expect(verifyJws(token, jwk)).toBe(true)
  })

  it('manual-code MAC uses the ASCII of the normalised code', async () => {
    const keys = createSoftDeviceKey()
    const jwk = jwkOf(await keys.generateKey('hq.t.x', 'transport'))
    const p = parseManualCode(ORIGIN, 'ABCD1234-EFGH5-JK678')
    const sec1 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')])
    const msg = Buffer.concat([sec1, Buffer.from([0, 4]), Buffer.from('Kuda'), Buffer.from('n'.repeat(43))])
    expect(pairingMac(p.macKey, jwk, 'Kuda', 'n'.repeat(43))).toBe(createHmac('sha256', 'EFGH5JK678').update(msg).digest('base64url'))
  })

  it('device token: exact header, claims, 60 s lifetime, verifies', async () => {
    const keys = createSoftDeviceKey()
    const jwk = jwkOf(await keys.generateKey('hq.t.d', 'transport'))
    const jti = keys.randomBytes(16)
    const token = await buildDeviceToken({ deviceId: 'dev_123', origin: ORIGIN, jti, now: 100 }, (d) => keys.sign('hq.t.d', d))
    const [h, p] = token.split('.')
    expect(h).toBe(DEVICE_HEADER_B64)
    expect(decodeJson(p)).toEqual({ sub: 'dev_123', aud: ORIGIN, iat: 100, exp: 160, jti })
    expect(verifyJws(token, jwk)).toBe(true)
    await expect(buildDeviceToken({ deviceId: 'dev 1', origin: ORIGIN, jti, now: 1 }, async () => '')).rejects.toThrow('bad device id')
    await expect(buildDeviceToken({ deviceId: 'd', origin: ORIGIN, jti: 'short', now: 1 }, async () => '')).rejects.toThrow('bad jti')
  })

  it('refuses a payload over the edge limit and a non-ES256 signer', async () => {
    const keys = createSoftDeviceKey()
    const jwk = jwkOf(await keys.generateKey('hq.t.big', 'transport'))
    const pairing = parsePairingUri(uri())
    await expect(
      buildPairToken({ pairing, jwk, name: 'x'.repeat(700), nonce: 'n'.repeat(43), now: 1 }, (d) => keys.sign('hq.t.big', d))
    ).rejects.toThrow('too large')
    await expect(buildPairToken({ pairing, jwk, name: 'x', nonce: 'n'.repeat(43), now: 1 }, async () => 'AAAA')).rejects.toThrow('non-ES256')
  })

  it('thumbprint is RFC 7638 and the short fingerprint matches the connector format', async () => {
    const keys = createSoftDeviceKey()
    const jwk = jwkOf(await keys.generateKey('hq.t.fp', 'transport'))
    const canonical = JSON.stringify({ crv: 'P-256', kty: 'EC', x: jwk.x, y: jwk.y })
    const t = createHash('sha256').update(canonical).digest('base64url')
    expect(jwkThumbprint(jwk)).toBe(t)
    expect(shortFingerprint(jwk)).toBe(`${t.slice(0, 4)}:${t.slice(4, 8)}:${t.slice(8, 12)}:${t.slice(12, 16)}`)
  })

  it('utf8 is TextEncoder UTF-8', () => {
    expect(Buffer.from(utf8('é😀')).toString('hex')).toBe(Buffer.from('é😀', 'utf8').toString('hex'))
  })
})
