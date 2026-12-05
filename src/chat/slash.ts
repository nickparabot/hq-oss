/**
 * Slash commands (AC-20f): the backend's `commands.catalog`, filtered for a phone, and
 * dispatched through stock `slash.exec`, falling back to `command.dispatch` for skill / send /
 * alias / prefill directives (Desktop's order, apps/desktop use-prompt-actions/slash.ts).
 *
 * Every send passes slashPolicy (slash-policy.ts) first: commands the catalog doesn't offer are
 * refused before anything reaches the wire, and high-risk ones need `confirmed` (the confirm
 * sheet + Class 3 biometric, done by the screen) or runSlash refuses them too.
 */
import { pySplitFirst, pyStrip } from './py-text'
import { parseCatalog, passHighRiskGate, slashPolicy, type Autonomy, type HighRisk, type SlashCatalog } from './slash-policy'

export { EMPTY_CATALOG, parseCatalog, passHighRiskGate, slashPolicy, type Autonomy, type HighRisk, type SlashCatalog, type SlashVerdict } from './slash-policy'

export interface SlashEntry {
  /** Without the leading slash. */
  name: string
  description: string
  kind: 'command' | 'skill'
  /** Desktop disposition, shown when it is not plain ("advanced"). */
  disposition: string
}

/** Dispositions that make no sense on a phone (desktop.* in hermes_cli/commands.py). */
const HIDDEN_DISPOSITIONS = new Set(['hidden', 'terminal', 'messaging', 'composer-voice'])

interface Catalog {
  pairs?: unknown
  commands?: Record<string, { desktop?: string | null } | undefined>
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** Suggestions for the composer. Dispatch is decided by slashPolicy, not by this list. */
export function catalogEntries(raw: unknown): SlashEntry[] {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Catalog
  const out = new Map<string, SlashEntry>()
  for (const pair of Array.isArray(c.pairs) ? c.pairs : []) {
    if (!Array.isArray(pair)) continue
    const name = str(pair[0]).replace(/^\/+/, '').trim()
    if (!name || out.has(name)) continue
    const disposition = str(c.commands?.[name]?.desktop ?? c.commands?.[`/${name}`]?.desktop)
    if (HIDDEN_DISPOSITIONS.has(disposition)) continue
    out.set(name, { name, description: str(pair[1]), kind: 'command', disposition })
  }
  // Only skills that don't collide with a command (parseCatalog decides, same as dispatch).
  for (const name of parseCatalog(raw).skills) {
    if (!out.has(name)) out.set(name, { name, description: 'Skill', kind: 'skill', disposition: '' })
  }
  return [...out.values()]
}

/** Entries matching what follows the `/` (prefix first, then substring), at most `limit`. */
export function filterEntries(entries: SlashEntry[], typed: string, limit = 8): SlashEntry[] {
  const q = typed.replace(/^\/+/, '').split(/\s/)[0].toLowerCase()
  if (!q) return entries.slice(0, limit)
  const prefix = entries.filter((e) => e.name.toLowerCase().startsWith(q))
  const rest = entries.filter((e) => !e.name.toLowerCase().startsWith(q) && (e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q)))
  return [...prefix, ...rest].slice(0, limit)
}

/** Python-stripped, so text the backend would read as a slash command always takes the gate. */
export function isSlash(text: string): boolean {
  return /^\/[A-Za-z0-9]/.test(pyStrip(text.trim()))
}

/** Name and argument the way the backend splits them (Python str.split, Security A3 F-1). */
export function splitCommand(text: string): { name: string; arg: string } {
  const { head, rest } = pySplitFirst(pyStrip(text).replace(/^\/+/, ''))
  return { name: head, arg: rest }
}

export interface SlashRpc {
  request<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>
}

/** What a command changed in the autonomy state, when the phone can tell from the reply. */
export interface AutonomyChange {
  /** The session's own /yolo flag. */
  sessionYolo?: boolean
  approvalMode?: string
}

export type SlashOutcome =
  | { kind: 'output'; text: string; autonomy?: AutonomyChange }
  | { kind: 'send'; text: string }
  | { kind: 'prefill'; text: string }
  | { kind: 'error'; text: string }

interface Dispatch {
  type?: string
  output?: string | null
  message?: string | null
  target?: string | null
  notice?: string | null
  warning?: string | null
}

function fromDispatch(d: Dispatch | null | undefined, name: string): SlashOutcome | null {
  if (!d || typeof d !== 'object' || !d.type) return null
  switch (d.type) {
    case 'send':
    case 'skill':
      return d.message ? { kind: 'send', text: d.message } : { kind: 'output', text: d.notice || d.output || `/${name}` }
    case 'prefill':
      return { kind: 'prefill', text: d.message || d.target || '' }
    case 'alias':
      return d.target ? { kind: 'prefill', text: `/${d.target.replace(/^\/+/, '')} ` } : null
    case 'exec':
    case 'plugin':
      return { kind: 'output', text: d.output || d.notice || `/${name}: no output` }
    default:
      return null
  }
}

export interface RunSlashOptions {
  /** What the backend offers (parseCatalog). Anything not in it is refused. */
  catalog: SlashCatalog
  autonomy: Autonomy
  /** The user passed the high-risk gate (confirm sheet + biometric) for THIS text. */
  confirmed?: boolean
}

/**
 * Run `/name arg` on a live session. Never throws; errors come back as `{kind:'error'}`.
 * Refused commands, and high-risk ones without `confirmed`, never reach the wire.
 */
export async function runSlash(rpc: SlashRpc, sessionId: string, profile: string, text: string, options: RunSlashOptions): Promise<SlashOutcome> {
  const verdict = slashPolicy(text, options.catalog, options.autonomy, profile)
  if (!verdict.ok) return { kind: 'error', text: verdict.reason }
  if (verdict.highRisk && !options.confirmed) return { kind: 'error', text: `/${verdict.name} needs your confirmation first.` }
  // Send exactly what was classified: the verdict's name and argument, never the raw text.
  const { name, arg } = verdict
  const base = profile ? { profile } : {}
  if (verdict.kind === 'skill') {
    // Skills go straight to command.dispatch: slash.exec would run a same-named command first.
    try {
      const r = await rpc.request<Dispatch>('command.dispatch', { ...base, session_id: sessionId, name, arg })
      return fromDispatch(r, name) ?? { kind: 'error', text: `/${name}: unexpected reply` }
    } catch (error) {
      return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
    }
  }
  if (verdict.canonical === 'yolo') {
    // Explicit on/off through config.set, never the toggle: what was confirmed is what happens.
    const on = verdict.arg.toLowerCase() === 'on' || (!verdict.arg && !options.autonomy.yolo)
    try {
      const r = await rpc.request<{ value?: string }>('config.set', { ...base, session_id: sessionId, key: 'yolo', value: on ? 'on' : 'off' })
      const now = r?.value === '1' || r?.value === 'on'
      return {
        kind: 'output',
        text: now ? 'Autonomy on: this chat runs commands without asking.' : 'Autonomy off for this chat: commands ask again.',
        autonomy: { sessionYolo: now }
      }
    } catch (error) {
      return { kind: 'error', text: `/yolo failed: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  let execError: unknown = null
  try {
    const r = await rpc.request<Dispatch>('slash.exec', { ...base, session_id: sessionId, command: arg ? `${name} ${arg}` : name }, 60_000)
    const d = fromDispatch(r, name)
    if (d) return d
    const body = r?.output || `/${name}: no output`
    const out: SlashOutcome = { kind: 'output', text: r?.warning ? `warning: ${r.warning}\n${body}` : body }
    // run_approval_mode_command replies "Approval mode: <mode> (persistent profile setting)."
    const mode = verdict.canonical === 'approvals' ? /Approval mode:\s*(manual|smart|off)\b/i.exec(body) : null
    return mode ? { ...out, autonomy: { approvalMode: mode[1].toLowerCase() } } : out
  } catch (error) {
    execError = error
  }
  try {
    const r = await rpc.request<Dispatch>('command.dispatch', { ...base, session_id: sessionId, name, arg })
    return fromDispatch(r, name) ?? { kind: 'error', text: `/${name}: unexpected reply` }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (execError && /not a quick\/plugin\/(?:bundle\/)?skill command/i.test(msg)) {
      return { kind: 'error', text: `/${name} failed: ${execError instanceof Error ? execError.message : String(execError)}` }
    }
    return { kind: 'error', text: msg }
  }
}

export interface SlashFlow {
  rpc: SlashRpc
  profile: string
  /** The backend's catalog (fetched on demand). A failed fetch must resolve to EMPTY_CATALOG. */
  catalog: () => Promise<SlashCatalog>
  autonomy: () => Autonomy
  /** The live session id (may create the session; only called once the command is allowed). */
  sessionId: () => Promise<string>
  hasApprovalKey: boolean
  /** The confirm sheet: plain-words effect, hold to confirm. False on Cancel / back. */
  holdToConfirm: (risk: HighRisk) => Promise<boolean>
  /** Class 3 BiometricPrompt on the approval key. Throws on cancel / failure. */
  biometric: (risk: HighRisk) => Promise<void>
}

/**
 * The composer's slash path: policy, then (for high-risk commands) the confirm sheet and the
 * biometric, then the wire. A refused or cancelled command sends nothing at all, not even
 * session.create.
 */
export async function sendSlash(text: string, flow: SlashFlow): Promise<SlashOutcome | { kind: 'cancelled' }> {
  const catalog = await flow.catalog()
  const verdict = slashPolicy(text, catalog, flow.autonomy(), flow.profile)
  if (!verdict.ok) return { kind: 'error', text: verdict.reason }
  if (verdict.highRisk) {
    const gate = await passHighRiskGate(verdict.highRisk, { hasApprovalKey: flow.hasApprovalKey, holdToConfirm: flow.holdToConfirm, biometric: flow.biometric })
    if (gate === 'no-key') return { kind: 'error', text: `/${verdict.name} needs this phone's approval key, and it has none. Run it on the desktop.` }
    if (gate !== 'confirmed') return { kind: 'cancelled' }
  }
  let sid: string
  try {
    sid = await flow.sessionId()
  } catch (error) {
    return { kind: 'error', text: `/${verdict.name}: ${error instanceof Error ? error.message : String(error)}` }
  }
  // Re-check against the same catalog and the state now (it may have changed while confirming).
  return runSlash(flow.rpc, sid, flow.profile, text, { catalog, autonomy: flow.autonomy(), confirmed: !!verdict.highRisk })
}
