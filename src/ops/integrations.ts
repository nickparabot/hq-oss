/**
 * Ops tab readers (A8, PRD S9) for C3's read-only integrations: open pull requests and deploy
 * status. Nothing here (or behind these routes) can merge or deploy (R6); a merge or deploy is an
 * agent's ask in the Inbox (AC-29, AC-30).
 *
 * Every field is re-validated: a backend can show a title, never a link the phone did not build.
 * PR links are rebuilt as https://github.com/<repo>/pull/<n> from validated parts.
 *
 * Pure: no React Native imports.
 */

const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/
const APP = /^[a-z0-9][a-z0-9_.-]{0,63}$/
const ENV = /^[a-z0-9][a-z0-9_-]{0,31}$/
const SHA = /^[0-9a-f]{7,40}$/
const LOGIN = /^[A-Za-z0-9-]{1,39}(\[bot\])?$/
const CODE = /^[a-z_]{1,40}$/
export const MAX_ROWS = 100

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

 
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g

function text(v: unknown, max = 200): string {
  return typeof v === 'string' ? v.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

export interface PrRow {
  key: string
  repo: string
  number: number
  title: string
  url: string
  draft: boolean
  author: string
  review: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | 'NONE'
  /** ISO time as GitHub sent it ('' when missing). */
  updatedAt: string
}

const REVIEWS = new Set(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'])

export function parsePrs(raw: unknown): { prs: PrRow[]; errors: { repo: string; error: string }[] } | null {
  const r = obj(raw)
  if (!Array.isArray(r.prs)) return null
  const prs: PrRow[] = []
  const seen = new Set<string>()
  for (const item of r.prs.slice(0, MAX_ROWS)) {
    const p = obj(item)
    const repo = typeof p.repo === 'string' && REPO.test(p.repo) ? p.repo : ''
    const n = p.number
    if (!repo || typeof n !== 'number' || !Number.isInteger(n) || n < 1) continue
    const key = `${repo.toLowerCase()}#${n}`
    if (seen.has(key)) continue
    seen.add(key)
    const review = typeof p.review_state === 'string' && REVIEWS.has(p.review_state) ? (p.review_state as PrRow['review']) : 'NONE'
    prs.push({
      key,
      repo,
      number: n,
      title: text(p.title) || `#${n}`,
      url: `https://github.com/${repo}/pull/${n}`,
      draft: p.draft === true,
      author: typeof p.author === 'string' && LOGIN.test(p.author) ? p.author : '',
      review,
      updatedAt: typeof p.updated_at === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z?$/.test(p.updated_at) ? p.updated_at : ''
    })
  }
  prs.sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0))
  const errors = (Array.isArray(r.errors) ? r.errors : []).slice(0, 20).flatMap((e) => {
    const x = obj(e)
    return typeof x.repo === 'string' && REPO.test(x.repo) && typeof x.error === 'string' && CODE.test(x.error) ? [{ repo: x.repo, error: x.error }] : []
  })
  return { prs, errors }
}

export function reviewLabel(r: PrRow['review'], draft: boolean): { text: string; tone: 'good' | 'warn' | 'danger' | 'muted' } {
  if (draft) return { text: 'Draft', tone: 'muted' }
  if (r === 'APPROVED') return { text: 'Approved', tone: 'good' }
  if (r === 'CHANGES_REQUESTED') return { text: 'Changes requested', tone: 'danger' }
  if (r === 'REVIEW_REQUIRED') return { text: 'Needs review', tone: 'warn' }
  return { text: 'No review', tone: 'muted' }
}

export interface DeployRow {
  key: string
  app: string
  environment: string
  state: string
  health: string
  commit: string
  branch: string
  error: string
}

export function parseDeploys(raw: unknown): DeployRow[] | null {
  const r = obj(raw)
  if (!Array.isArray(r.apps)) return null
  const out: DeployRow[] = []
  for (const item of r.apps.slice(0, MAX_ROWS)) {
    const a = obj(item)
    if (typeof a.app !== 'string' || !APP.test(a.app)) continue
    const environment = typeof a.environment === 'string' && ENV.test(a.environment) ? a.environment : ''
    const key = `${a.app}:${environment}`
    if (out.some((x) => x.key === key)) continue
    out.push({
      key,
      app: a.app,
      environment,
      state: text(a.state, 40).toLowerCase() || 'unknown',
      health: text(a.health, 40).toLowerCase(),
      commit: typeof a.commit === 'string' && SHA.test(a.commit) ? a.commit.slice(0, 7) : '',
      branch: text(a.branch, 100),
      error: typeof a.error === 'string' && CODE.test(a.error) ? a.error : ''
    })
  }
  return out
}

export function deployTone(d: DeployRow): 'good' | 'warn' | 'danger' | 'muted' {
  if (d.error) return 'danger'
  if (/^(running|healthy)/.test(d.state) && (!d.health || d.health === 'healthy')) return 'good'
  if (/(exited|failed|unhealthy|degraded|error)/.test(`${d.state} ${d.health}`)) return 'danger'
  if (/(starting|restarting|deploying|queued|in_progress)/.test(d.state)) return 'warn'
  return 'muted'
}

/** What the connector's error codes mean to Kuda (integrations.py IntegrationError codes). */
export function opsErrorText(code: string): string {
  if (code === 'github_disabled' || code === 'deploy_disabled') return 'Turned off on this backend.'
  if (code === 'rate_limited') return 'Too many reads. Try again in a minute.'
  if (code.startsWith('gh_') || code.startsWith('github_')) return "The backend couldn't read GitHub."
  if (code.startsWith('deploy_') || code.startsWith('coolify_')) return "The backend couldn't read the deploy host."
  return "Couldn't read this."
}
