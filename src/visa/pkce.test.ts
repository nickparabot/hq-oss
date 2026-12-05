import { createHash } from 'node:crypto'

import { b64urlDecode } from '../pairing/bytes'
import { codeChallengeS256, constantTimeEqual, createPkce, randomToken, registrationNonce } from './pkce'
import { counterRandom } from '../testing/visa'

const b64 = (buf: Buffer) => buf.toString('base64url')

describe('PKCE S256 (RFC 7636)', () => {
  it('matches the RFC 7636 appendix B vector', () => {
    expect(codeChallengeS256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  })

  it('makes a 43-char verifier from 32 random bytes and its S256 challenge (node:crypto)', () => {
    const p = createPkce(counterRandom())
    expect(p.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(b64urlDecode(p.verifier)).toHaveLength(32)
    expect(p.challenge).toBe(b64(createHash('sha256').update(p.verifier, 'ascii').digest()))
  })

  it('refuses verifiers outside RFC 7636 4.1', () => {
    expect(() => codeChallengeS256('short')).toThrow()
    expect(() => codeChallengeS256('a'.repeat(129))).toThrow()
    expect(() => codeChallengeS256(`${'a'.repeat(42)} `)).toThrow()
  })

  it('fails closed on a bad random source', () => {
    expect(() => randomToken(() => new Uint8Array(32))).toThrow(/zeros/)
    expect(() => randomToken(() => new Uint8Array(31).fill(7))).toThrow(/bad random/)
    expect(() => randomToken(counterRandom(), 8)).toThrow()
  })

  it('never repeats state/verifier across calls', () => {
    const r = counterRandom()
    const seen = new Set(Array.from({ length: 50 }, () => randomToken(r)))
    expect(seen.size).toBe(50)
  })
})

describe('SR-38 registration nonce (pairing.md 10.1)', () => {
  const c = Buffer.from(Array.from({ length: 32 }, (_, i) => i))
  const jkt = 'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs'

  it("equals the connector's visa.registration_nonce for the same inputs", () => {
    // Fixed vector from connector/hq/hq_connector/visa.py registration_nonce(bytes(range(32)), jkt).
    expect(registrationNonce(b64(c), jkt)).toBe('ba7Hc5LJH2rgejccjocdbjV88ZQLc63LLirmMfcugjs')
  })

  it('is SHA-256("hq-visa-reg-v1" || c || jkt) (node:crypto)', () => {
    const want = b64(createHash('sha256').update(Buffer.concat([Buffer.from('hq-visa-reg-v1'), c, Buffer.from(jkt, 'ascii')])).digest())
    expect(registrationNonce(b64(c), jkt)).toBe(want)
  })

  it('changes with the key or the challenge', () => {
    const other = Buffer.from(c)
    other[0] = 99
    expect(registrationNonce(b64(other), jkt)).not.toBe(registrationNonce(b64(c), jkt))
    expect(registrationNonce(b64(c), `${jkt.slice(0, 42)}A`)).not.toBe(registrationNonce(b64(c), jkt))
  })

  it('refuses a short challenge or a malformed jkt', () => {
    expect(() => registrationNonce(b64(c.subarray(0, 16)), jkt)).toThrow()
    expect(() => registrationNonce(b64(c), 'not a thumbprint')).toThrow()
  })
})

describe('constantTimeEqual', () => {
  it('compares exactly', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true)
    expect(constantTimeEqual('abc', 'abd')).toBe(false)
    expect(constantTimeEqual('abc', 'abcd')).toBe(false)
    expect(constantTimeEqual('', '')).toBe(true)
  })
})
