/**
 * Test helpers for the Visa client: unsigned compact JWS builders (the phone checks claims, not
 * signatures; the connector verifies signatures) and a fixed config. Test-only.
 */
import { b64urlEncode, utf8 } from '../pairing/bytes'
import { visaConfig, type VisaConfig } from '../visa/config'

export const TEST_HOST = 'hq.ourco.example'
export const TEST_CONFIG = visaConfig(TEST_HOST) as VisaConfig

export function jws(header: Record<string, unknown>, payload: Record<string, unknown>): string {
  const enc = (o: Record<string, unknown>) => b64urlEncode(utf8(JSON.stringify(o)))
  return `${enc(header)}.${enc(payload)}.${'A'.repeat(128)}`
}

export function idToken(over: Record<string, unknown> = {}, header: Record<string, unknown> = { alg: 'ES384', kid: 'k1' }): string {
  const now = 1_793_550_000
  return jws(header, {
    iss: TEST_CONFIG.issuer,
    aud: TEST_CONFIG.clientId,
    sub: 'u_ayanda',
    nonce: 'n'.repeat(43),
    iat: now,
    exp: now + 3600,
    auth_time: now - 20,
    name: 'Ayanda',
    email: 'ayanda@example.com',
    organizations: ['org1'],
    organization_roles: ['org1:hq-owner'],
    ...over
  })
}

export function tenantToken(over: Record<string, unknown> = {}, header: Record<string, unknown> = { alg: 'ES384', typ: 'at+jwt', kid: 'k1' }): string {
  const now = 1_793_550_000
  return jws(header, {
    iss: TEST_CONFIG.issuer,
    aud: 'https://hq-test.ourco.example',
    sub: 'u_ayanda',
    client_id: TEST_CONFIG.clientId,
    organization_id: 'org1',
    scope: 'hq:approve hq:chat hq:read',
    jti: 'j1',
    iat: now,
    exp: now + 300,
    ...over
  })
}

/** Deterministic, non-zero "random" bytes for tests. */
export function counterRandom(): (n: number) => Uint8Array {
  let c = 1
  return (n) => Uint8Array.from({ length: n }, () => (c++ % 251) + 1)
}
