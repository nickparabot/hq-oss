/**
 * Muchiround Visa (Logto 1.45.0) as HQ uses it (HQ D11; spec v1.1 AC-86; spike sections 1 and 7).
 *
 * Endpoints are pinned, not discovered at run time: a fetched discovery document could only move
 * them somewhere else. Checked against the live discovery document on 2026-11-01:
 * issuer https://visa.ourco.example/oidc, ID tokens ES384 only, PKCE S256 only,
 * `authorization_response_iss_parameter_supported: true` (RFC 9207), token auth method `none`
 * allowed (public client), `organization_data` / `organization_roles` / `auth_time` in
 * claims_supported, and no DPoP.
 *
 * The client id is the HQ Native app V0 created (company-repo shared/hq-visa/README.md, Kanban
 * t_64fd2553): a public client, auth code + PKCE + refresh only, no secret, token exchange and
 * device flow off (SR-38, SR-44). Not a secret.
 */

export const VISA_ISSUER = 'https://visa.ourco.example/oidc'
export const HQ_VISA_CLIENT_ID = 'azbxvr3ljg4j2q602hxva'

export const VISA_ENDPOINTS = {
  authorization: `${VISA_ISSUER}/auth`,
  token: `${VISA_ISSUER}/token`,
  userinfo: `${VISA_ISSUER}/me`,
  revocation: `${VISA_ISSUER}/token/revocation`
} as const

/** Registered on the HQ app as `https://<linkHost>/app/auth/callback` (V0 `once --link-host`). */
export const REDIRECT_PATH = '/app/auth/callback'
export const REDIRECT_PREFIX = '/app/auth/'

/**
 * Scopes for every HQ sign-in. `offline_access` gives the refresh token the phone needs to mint
 * tenant tokens (refresh grant + organization_id + resource, spike F-1). The organization scopes
 * put `organizations` / `organization_roles` in the ID token and `organization_data` in userinfo.
 */
export const SIGN_IN_SCOPES = ['openid', 'offline_access', 'profile', 'email', 'urn:logto:scope:organizations', 'urn:logto:scope:organization_roles'] as const

/** Per-tenant API resource scopes (V0 `tenant add`; role = scope set, spec 2.1). */
export const TENANT_SCOPES = ['hq:approve', 'hq:chat', 'hq:read'] as const

/** Generic organization resource: its scope is not role-filtered on Logto (spike F-2). Never used. */
export const GENERIC_ORG_RESOURCE = 'urn:logto:resource:organizations'

/** Clock skew allowed on token times, as on the connector (pairing.md section 6). */
export const CLOCK_SKEW_S = 30

/** Owner pairing needs `auth_time` no older than this at the connector (spec 2.1, SR-38). */
export const MAX_AUTH_AGE_S = 300

export interface VisaConfig {
  issuer: string
  clientId: string
  authorizationEndpoint: string
  tokenEndpoint: string
  userinfoEndpoint: string
  revocationEndpoint: string
  /** The App Link host, also the Auth Tab's https redirect host. */
  redirectHost: string
  redirectPath: string
  redirectUri: string
}

const HOST = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/**
 * The Visa config for a build, or null when the build has no App Link host (HQ_APP_LINK_HOST):
 * without a verified https redirect there is no way back from Visa, so sign-in is unavailable.
 */
export function visaConfig(linkHost: string | undefined): VisaConfig | null {
  if (!linkHost || !HOST.test(linkHost)) return null
  return {
    issuer: VISA_ISSUER,
    clientId: HQ_VISA_CLIENT_ID,
    authorizationEndpoint: VISA_ENDPOINTS.authorization,
    tokenEndpoint: VISA_ENDPOINTS.token,
    userinfoEndpoint: VISA_ENDPOINTS.userinfo,
    revocationEndpoint: VISA_ENDPOINTS.revocation,
    redirectHost: linkHost,
    redirectPath: REDIRECT_PATH,
    redirectUri: `https://${linkHost}${REDIRECT_PATH}`
  }
}
