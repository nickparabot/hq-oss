/**
 * Which slash commands leave the phone, and which need the high-risk gate first.
 * Security A3 B-1, as decided by the CEO and VP ruling R-A3-1 (2026-10-29).
 *
 *  - The phone runs only commands the backend lists in `commands.catalog` (its `pairs` and their
 *    aliases), plus its skills. Anything else (hidden, gateway-only, unknown, a typo) is refused
 *    here and never goes on the wire. One exception: /approve, which is gateway-only and so not in
 *    `pairs`, is allowed when the catalog's `commands` map knows it (R-A3-1 point 1).
 *  - /yolo (turning it on), /approvals smart|off and /approve are HIGH RISK: they let commands run
 *    without anyone answering. They run only after the confirm sheet (plain-words effect and
 *    scope, hold to confirm) and the Class 3 BiometricPrompt on the approval key. Cancel at either
 *    step sends nothing. This guards a lost or unlocked phone, not the owner.
 *  - Making things safer (/yolo off, /approvals manual, the banner's Turn off) never asks.
 *
 *  - Input with control, format (zero-width / bidi) or non-ASCII whitespace characters is refused
 *    outright, and the rest is split with Python's whitespace rules (py-text.ts, Security A3 F-1),
 *    so the phone classifies exactly the command the backend will parse.
 *
 * Documented in docs/CHAT.md ("Slash commands on the phone"). Keep them in sync.
 */

import { pySplitFirst, pyStrip, unsafeSlashChar } from './py-text'

/** The dispatchable view of `commands.catalog`. Names are lowercase, without the slash. */
export interface SlashCatalog {
  /** Command names the phone may send, aliases included, mapped to their canonical name. */
  commands: ReadonlyMap<string, string>
  /** Skills: sent with command.dispatch only, and never when the name is also a command. */
  skills: ReadonlySet<string>
}

/** The autonomy state the chat shows (from session.info: `yolo`, `approval_mode`). */
export interface Autonomy {
  /** Commands run without asking in this session (any source: session flag, approvals off). */
  yolo: boolean
  /** The profile's persistent approvals.mode: manual | smart | off ('' = unknown). */
  approvalMode: string
}

export interface HighRisk {
  /** Short title for the confirm sheet and the biometric prompt. */
  title: string
  /** The exact effect and scope, in plain words. */
  effect: string
  /** Bound into the signed biometric digest. */
  action: string
}

export type SlashVerdict =
  | { ok: false; reason: string }
  | { ok: true; kind: 'command' | 'skill'; name: string; canonical: string; arg: string; highRisk?: HighRisk }

const HIDDEN = 'hidden'

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function bare(name: string): string {
  return name.replace(/^\/+/, '').trim().toLowerCase()
}

/** Build the dispatch allowlist from a raw `commands.catalog` reply. Garbage gives an empty one. */
export function parseCatalog(raw: unknown): SlashCatalog {
  const c = (raw && typeof raw === 'object' ? raw : {}) as { pairs?: unknown; canon?: unknown; commands?: unknown; skills?: unknown }
  const meta = (c.commands && typeof c.commands === 'object' ? c.commands : {}) as Record<string, { desktop?: unknown } | undefined>
  const disposition = (name: string) => str(meta[`/${name}`]?.desktop ?? meta[name]?.desktop)
  const commands = new Map<string, string>()
  const known = new Set<string>(Object.keys(meta).map(bare))
  for (const pair of Array.isArray(c.pairs) ? c.pairs : []) {
    if (!Array.isArray(pair)) continue
    const name = bare(str(pair[0]))
    known.add(name)
    if (name && disposition(name) !== HIDDEN) commands.set(name, name)
  }
  for (const [alias, target] of Object.entries(c.canon && typeof c.canon === 'object' ? (c.canon as Record<string, unknown>) : {})) {
    const a = bare(alias)
    const t = bare(str(target))
    known.add(a)
    if (a && commands.has(t)) commands.set(a, t)
  }
  // R-A3-1: /approve is gateway-only (absent from pairs) but allowed, behind the high-risk gate.
  if (meta['/approve'] || meta.approve) commands.set('approve', 'approve')
  const skills = new Set<string>()
  for (const skill of Object.keys(c.skills && typeof c.skills === 'object' ? (c.skills as object) : {})) {
    const name = bare(skill)
    // A skill must never shadow a command: the backend could resolve the name to the command.
    if (name && !known.has(name) && !commands.has(name)) skills.add(name)
  }
  return { commands, skills }
}

export const EMPTY_CATALOG: SlashCatalog = { commands: new Map(), skills: new Set() }

const profileLabel = (profile: string) => (profile ? `"${profile}"` : 'default')

function highRiskFor(canonical: string, arg: string, autonomy: Autonomy, profile: string): HighRisk | null | { refuse: string } {
  const a = pyStrip(arg).toLowerCase()
  switch (canonical) {
    case 'yolo':
      if (a === 'off' || (a === '' && autonomy.yolo)) return null
      if (a !== '' && a !== 'on') return { refuse: 'Use /yolo, /yolo on or /yolo off.' }
      return { title: 'Turn on autonomy for this chat?', effect: '/yolo: this session runs every command without asking, until you turn it off.', action: 'yolo:on' }
    case 'approvals':
      if (a === 'off')
        return {
          title: 'Turn off approvals for the profile?',
          effect: `/approvals off: EVERY session on profile ${profileLabel(profile)} runs without asking, until you turn it back on.`,
          action: 'approvals:off'
        }
      if (a === 'smart')
        return {
          title: 'Let an AI reviewer approve commands?',
          effect: `/approvals smart: in EVERY session on profile ${profileLabel(profile)}, commands judged low-risk run without asking you, until you change it back.`,
          action: 'approvals:smart'
        }
      if (a === '' || a === 'manual') return null
      // Fail closed: an argument the phone can't read is not assumed to be safe.
      return { refuse: 'Use /approvals, /approvals manual, /approvals smart or /approvals off.' }
    case 'approve': {
      const scope =
        a === 'always'
          ? ' Commands like it will run without asking from now on, in every session.'
          : a === 'session'
            ? ' Commands like it will run without asking for the rest of this session.'
            : ''
      return { title: 'Approve the pending command?', effect: `/approve${a ? ` ${a}` : ''}: the dangerous command waiting in this session runs.${scope}`, action: `approve:${a || 'once'}` }
    }
    default:
      return null
  }
}

/**
 * Decide whether `/name arg` may leave the phone, and whether it needs the high-risk gate.
 * Pure: the same verdict on the screen and in runSlash.
 */
export function slashPolicy(text: string, catalog: SlashCatalog, autonomy: Autonomy, profile: string): SlashVerdict {
  // Security A3 F-1: refuse hidden / non-ASCII whitespace before classifying, then split the way
  // the backend does (Python str.split), so the verdict is about what the backend will parse.
  const line = text.replace(/^[ \t\n]+|[ \t\n]+$/g, '')
  const unsafe = unsafeSlashChar(line)
  if (unsafe) return { ok: false, reason: unsafe }
  const { head: name, rest: arg } = pySplitFirst(line.replace(/^\/+/, ''))
  if (!name) return { ok: false, reason: 'Type a command after the slash.' }
  const key = name.toLowerCase()
  const canonical = catalog.commands.get(key)
  if (canonical) {
    const risk = highRiskFor(canonical, arg, autonomy, profile)
    if (risk && 'refuse' in risk) return { ok: false, reason: risk.refuse }
    return risk ? { ok: true, kind: 'command', name, canonical, arg, highRisk: risk } : { ok: true, kind: 'command', name, canonical, arg }
  }
  if (catalog.skills.has(key)) return { ok: true, kind: 'skill', name, canonical: key, arg }
  return { ok: false, reason: `/${name} isn't a command this backend offers the phone. Check the spelling, or run it on the desktop.` }
}

/**
 * The high-risk gate: the confirm sheet (hold to confirm), then the Class 3 BiometricPrompt on
 * the approval key. Confirmed only when both succeed. No approval key → refused (no PIN fallback).
 */
export async function passHighRiskGate(
  risk: HighRisk,
  steps: { hasApprovalKey: boolean; holdToConfirm: (risk: HighRisk) => Promise<boolean>; biometric: (risk: HighRisk) => Promise<void> }
): Promise<'confirmed' | 'cancelled' | 'no-key'> {
  if (!steps.hasApprovalKey) return 'no-key'
  if (!(await steps.holdToConfirm(risk))) return 'cancelled'
  try {
    await steps.biometric(risk)
    return 'confirmed'
  } catch {
    return 'cancelled'
  }
}
