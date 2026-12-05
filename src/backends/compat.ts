/**
 * AC-14 (R9, SR-32): HQ only talks to Hermes versions it was built and contract-tested against.
 *
 * The app holds its own range (it must equal the connector's `requires_hermes` and the pin in
 * `connector/hq/hq_connector/app_contract.json`; `compat.test.ts` checks both). Outside the range,
 * pairing and connecting say "This backend runs Hermes X; HQ needs Y–Z" and there is no chat
 * surface. Inside the range, a drifted gateway contract (a canary build, a patched backend) is a
 * warning, from `/capabilities.contract.backend` (C3).
 */
import type { Capabilities } from './client'

export const HQ_HERMES_RANGE = '>=0.23.2,<0.24'

type Version = [number, number, number]

/** `0.23.2`, `v0.23.2`, `0.23.2+canary.x` → [0, 23, 2]; pre-releases (`-rc1`) and junk → null. */
export function parseVersion(raw: unknown): Version | null {
  if (typeof raw !== 'string') return null
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(\+[0-9A-Za-z.-]+)?$/.exec(raw.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function cmp(a: Version, b: Version): number {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}

/** Strict: `>=`, `<`, `<=`, `>`, `==` clauses joined by commas. An unparseable version fails. */
export function satisfies(version: unknown, range: string = HQ_HERMES_RANGE): boolean {
  const v = parseVersion(version)
  if (!v) return false
  return range.split(',').every((clause) => {
    const m = /^\s*(>=|<=|==|>|<)\s*v?(\d+)\.(\d+)(?:\.(\d+))?\s*$/.exec(clause)
    if (!m) return false
    const c = cmp(v, [Number(m[2]), Number(m[3]), Number(m[4] ?? 0)])
    switch (m[1]) {
      case '>=':
        return c >= 0
      case '<=':
        return c <= 0
      case '>':
        return c > 0
      case '<':
        return c < 0
      default:
        return c === 0
    }
  })
}

/** `>=0.23.2,<0.24` → `0.23.2–0.23.x` (the "Y–Z" of AC-14). */
export function describeRange(range: string = HQ_HERMES_RANGE): string {
  const lo = /(?:^|,)\s*>=\s*v?(\d+\.\d+\.\d+)/.exec(range)?.[1]
  const hi = /(?:^|,)\s*<\s*v?(\d+)\.(\d+)(?:\.0)?\s*(?:,|$)/.exec(range)
  if (lo && hi) {
    const minor = Number(hi[2])
    return minor > 0 ? `${lo}–${hi[1]}.${minor - 1}.x` : `${lo}–${Number(hi[1]) - 1}.x`
  }
  return range
}

export type Compat =
  | { ok: true; version: string; warning: string | null }
  | { ok: false; version: string; message: string }

export function checkCompat(caps: Capabilities, range: string = HQ_HERMES_RANGE): Compat {
  const raw = caps.hermes?.version
  const version = typeof raw === 'string' && raw.length <= 64 ? raw : ''
  if (!satisfies(version, range)) {
    const shown = parseVersion(version) ? version.replace(/^v/, '') : 'an unknown version'
    return { ok: false, version, message: `This backend runs Hermes ${shown}; HQ needs ${describeRange(range)}.` }
  }
  const backend = caps.contract?.backend
  if (backend?.match === false) {
    const n = Array.isArray(backend.drift) ? backend.drift.length : 0
    return {
      ok: true,
      version,
      warning: `This backend's Hermes ${version.replace(/^v/, '')} differs from the build HQ was tested against (${n} gateway change${n === 1 ? '' : 's'}). Some chat features may fail.`
    }
  }
  return { ok: true, version, warning: null }
}
