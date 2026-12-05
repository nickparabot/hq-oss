/**
 * Push diagnostics (A6.1): turn what the phone knows into plain sentences, so one device test
 * says where a push stops. Pure (unit-tested in diagnose.test.ts).
 *
 * Checks, in the order a push needs them: build has push → permission → the channels exist and
 * aren't blocked → battery → a registration per backend. Then the receipt ring explains each push
 * that reached JS, and the link ring each socket close.
 */
import type { LinkClose, Receipt } from '../diagnostics/ring'
import type { BatteryState, ChannelImportance, PermissionState, PushSupport } from '../platform/push'
import { CHANNELS } from './channels'
import type { RegState } from './store'

export type Tone = 'good' | 'warn' | 'bad'

export interface Check {
  id: string
  label: string
  value: string
  tone: Tone
}

export interface DiagnoseInput {
  support: PushSupport
  permission: PermissionState | null
  importances: Record<string, ChannelImportance>
  battery: BatteryState | null
  /** Active backends: nickname and registration state (undefined = never tried). */
  registrations: { name: string; state: RegState | undefined }[]
  token: { hash: string; since: number } | null
  now: number
}

export function age(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h`
  return `${Math.round(h / 24)} days`
}

const REG: Record<RegState, string> = {
  registered: 'Registered',
  relay_pending: 'Waiting for the relay',
  unavailable: "Can't take push yet",
  refused: 'Refused this phone',
  rate_limited: 'Rate limited, retrying',
  error: "Couldn't register"
}

export function diagnose(input: DiagnoseInput): Check[] {
  const out: Check[] = []
  const { support, permission } = input
  out.push(
    support.ok
      ? { id: 'build', label: 'This build', value: `Push on (${support.provider.toUpperCase()})`, tone: 'good' }
      : { id: 'build', label: 'This build', value: support.reason === 'not_configured' ? 'No Firebase config: push is off' : support.reason === 'ios_later' ? 'iPhone push comes later' : 'No push on this device', tone: 'bad' }
  )
  out.push(
    permission?.status === 'granted'
      ? { id: 'permission', label: 'Notification permission', value: 'Allowed', tone: 'good' }
      : { id: 'permission', label: 'Notification permission', value: permission ? (permission.status === 'denied' ? 'Blocked in Android settings' : 'Not asked yet') : 'Unknown', tone: 'bad' }
  )
  for (const c of CHANNELS) {
    const imp = input.importances[c.id]
    const tone: Tone = imp === undefined ? 'warn' : imp === 'none' ? 'bad' : imp === c.importance || (imp === 'max' && c.importance === 'high') ? 'good' : 'warn'
    const value = imp === undefined ? 'Not created yet' : imp === 'none' ? 'Off in Android settings' : `${imp[0].toUpperCase()}${imp.slice(1)} (HQ default: ${c.importance})`
    out.push({ id: `channel:${c.id}`, label: c.name, value, tone })
  }
  const b = input.battery
  out.push({
    id: 'battery',
    label: 'Battery optimisation',
    value: b?.optimised == null ? 'Unknown on this device' : b.optimised ? 'Optimised: Android may hold pushes while the phone sleeps' : 'Unrestricted',
    tone: b?.optimised ? 'warn' : b?.optimised === false ? 'good' : 'warn'
  })
  if (b?.powerSaver) out.push({ id: 'power', label: 'Power saving', value: 'On: background work is limited', tone: 'warn' })
  out.push(
    input.token
      ? { id: 'token', label: 'Push token', value: `${input.token.hash} · first seen ${age(input.now - input.token.since)} ago`, tone: 'good' }
      : { id: 'token', label: 'Push token', value: 'None yet', tone: support.ok && permission?.status === 'granted' ? 'bad' : 'warn' }
  )
  if (input.registrations.length === 0) out.push({ id: 'reg', label: 'Backends', value: 'None paired', tone: 'warn' })
  for (const r of input.registrations) {
    out.push({ id: `reg:${r.name}`, label: r.name, value: r.state ? REG[r.state] : 'Not registered yet', tone: r.state === 'registered' ? 'good' : r.state === 'relay_pending' || r.state === undefined ? 'warn' : 'bad' })
  }
  return out
}

/** The one-line headline: the first bad check, else the first warning, else all good. */
export function headline(checks: Check[]): { tone: Tone; text: string } {
  const bad = checks.find((c) => c.tone === 'bad')
  if (bad) return { tone: 'bad', text: `${bad.label}: ${bad.value}.` }
  const warn = checks.find((c) => c.tone === 'warn' && !c.id.startsWith('channel:hq.board'))
  if (warn) return { tone: 'warn', text: `${warn.label}: ${warn.value}.` }
  return { tone: 'good', text: 'Everything HQ can check on this phone is ready.' }
}

// ------------------------------------------------------------------ receipts

const PATH: Record<Receipt['w'], string> = { task: 'Background task', fg: 'Open app', local: 'Local test' }

const VERDICT: Record<string, { text: string; tone: Tone }> = {
  posted: { text: 'Shown', tone: 'good' },
  posted_fallback: { text: 'Shown (generic: the event fetch failed)', tone: 'warn' },
  skipped_quiet: { text: 'Not shown: quiet hours', tone: 'warn' },
  skipped_channel_off: { text: 'Not shown: that kind is switched off', tone: 'warn' },
  skipped_muted: { text: 'Not shown: backend muted', tone: 'warn' },
  skipped_silenced: { text: 'Not shown: over the hourly limit', tone: 'warn' },
  skipped_resolved: { text: 'Not shown: already answered', tone: 'good' },
  resolved: { text: 'Not shown: already answered', tone: 'good' },
  gone: { text: 'Not shown: the event is gone', tone: 'warn' },
  duplicate: { text: 'Already handled (the other path got it)', tone: 'good' },
  not_ours: { text: 'Refused: not an HQ push', tone: 'bad' },
  unknown_backend: { text: 'Not shown: no paired backend claimed it', tone: 'bad' },
  failed: { text: 'Error while handling', tone: 'bad' }
}

export function clock(t: number): string {
  const d = new Date(t)
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
}

export interface ReceiptLine {
  key: string
  title: string
  detail: string
  tone: Tone
}

export function receiptLine(r: Receipt, i: number): ReceiptLine {
  const v = VERDICT[r.v] ?? { text: r.v, tone: 'warn' as Tone }
  const parts = [PATH[r.w]]
  if (r.e) parts.push(`event ${r.e}…`)
  if (r.p !== null) parts.push(r.p === 1 ? 'urgent' : 'normal')
  if (r.f !== '-') parts.push(r.f === 'ok' ? 'fetch ok' : `fetch ${r.f}`)
  if (r.x) parts.push(r.x)
  if (r.k) parts.push(`keys ${r.k}`)
  return { key: `${r.t}-${i}`, title: `${clock(r.t)}  ${v.text}`, detail: parts.join(' · '), tone: v.tone }
}

export function linkLine(l: LinkClose, i: number): ReceiptLine {
  const after = l.d < 0 ? 'before it was ready' : `after ${age(l.d * 1000)}`
  const state = l.s === 'active' ? 'app open' : l.s === 'background' ? 'app in background' : l.s
  if (l.by === 'app') {
    return { key: `${l.t}-${i}`, title: `${clock(l.t)}  HQ closed it (${l.r})`, detail: `Code ${l.c} · ${after} · ${state}`, tone: 'good' }
  }
  const why = l.c === 1006 ? 'Dropped with no close frame (network or OS)' : l.c === 1001 ? 'Going away' : l.c === 1000 ? 'Closed by the backend' : `Closed (${l.c})`
  return { key: `${l.t}-${i}`, title: `${clock(l.t)}  ${why}`, detail: `Code ${l.c} · ${after} · ${state}`, tone: l.c === 1000 ? 'good' : 'warn' }
}
