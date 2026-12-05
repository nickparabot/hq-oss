/**
 * "Your businesses" (HQ D11 A-V2; spec v1.1 Flow 2 step 5, AC-87; spike section 3).
 *
 * Built from userinfo `organization_data` ({id, name, description}) and the ID token's
 * `organization_roles` (`<org id>:<role>`). No JWT customizer. The provisioning script (V0) writes
 * the organization's description as the strict machine string `hq:v1 origin=https://<host>`;
 * only Visa admins can set it. A row whose description doesn't parse EXACTLY is not shown (the
 * caller logs `visa_org_unparsable` with a count, no names).
 *
 * Why trusting the description is safe enough (spike F-1): a wrong origin fails closed. Visa only
 * mints a tenant token for a registered resource indicator, and the connector at the real origin
 * only accepts its own `aud` and its own `organization_id`.
 */
export type VisaRole = 'owner' | 'staff' | 'viewer'

export interface Business {
  orgId: string
  /** The organization's name: the business display name ("Ayanda's Mobile Salon"). */
  name: string
  /** `https://<host>`: the tenant HQ origin and the tenant API resource indicator. */
  origin: string
  host: string
  /** From the ID token's `organization_roles`; null if the token names no HQ role for the org. */
  role: VisaRole | null
}

export interface BusinessList {
  businesses: Business[]
  /** Organizations whose description is not `hq:v1 origin=…` (other products, or a typo). */
  unparsable: number
}

const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/
/** Lower-case DNS host, at least two labels, no port, no path, nothing after it. */
const DESCRIPTION = /^hq:v1 origin=(https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}))$/
const NAME_MAX = 120

export const ROLE_OF_ORG_ROLE: Record<string, VisaRole> = { 'hq-owner': 'owner', 'hq-staff': 'staff', 'hq-viewer': 'viewer' }

export const ROLE_LABEL: Record<VisaRole, string> = { owner: 'Owner', staff: 'Staff', viewer: 'View only' }

/** `hq:v1 origin=https://host` → the origin, else null. */
export function parseOrgDescription(description: unknown): { origin: string; host: string } | null {
  if (typeof description !== 'string' || description.length > 300) return null
  const m = DESCRIPTION.exec(description)
  if (!m || m[2].length > 253) return null
  return { origin: m[1], host: m[2] }
}

/** The strongest HQ role the ID token names for `orgId` (one per member in practice). */
export function roleFor(orgId: string, organizationRoles: readonly string[]): VisaRole | null {
  let best: VisaRole | null = null
  const rank: Record<VisaRole, number> = { owner: 3, staff: 2, viewer: 1 }
  for (const entry of organizationRoles) {
    if (typeof entry !== 'string') continue
    const i = entry.indexOf(':')
    if (i <= 0 || entry.slice(0, i) !== orgId) continue
    const role = ROLE_OF_ORG_ROLE[entry.slice(i + 1)]
    if (role && (!best || rank[role] > rank[best])) best = role
  }
  return best
}

/** Turns userinfo + the ID token's roles into the business list, sorted by name. */
export function parseBusinesses(userinfo: Record<string, unknown>, organizationRoles: readonly string[]): BusinessList {
  const raw = userinfo.organization_data
  const out: Business[] = []
  let unparsable = 0
  const seen = new Set<string>()
  if (Array.isArray(raw)) {
    for (const item of raw.slice(0, 200)) {
      const o = item as { id?: unknown; name?: unknown; description?: unknown } | null
      const id = o && typeof o.id === 'string' && ORG_ID.test(o.id) ? o.id : null
      const parsed = o ? parseOrgDescription(o.description) : null
      const name = o && typeof o.name === 'string' ? o.name.trim().slice(0, NAME_MAX) : ''
      if (!id || !parsed || !name) {
        unparsable += 1
        continue
      }
      if (seen.has(id)) continue
      seen.add(id)
      out.push({ orgId: id, name, origin: parsed.origin, host: parsed.host, role: roleFor(id, organizationRoles) })
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return { businesses: out, unparsable }
}

/** Hands the chosen business from the list to the set-up screen in memory (ids only, no token). */
let chosen: Business | undefined
export function holdBusiness(b: Business): void {
  chosen = b
}
export function peekBusiness(orgId: string): Business | undefined {
  return chosen && chosen.orgId === orgId ? chosen : undefined
}
export function clearBusiness(): void {
  chosen = undefined
}
