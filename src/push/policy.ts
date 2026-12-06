/**
 * Notification rules on this phone (PRD 8.2; AC-39a, AC-40, AC-42, AC-43). Pure, so every rule is
 * unit-tested; src/push/runtime.ts owns persistence and the OS calls.
 *
 *  - Per-device switches per channel; hq.security is always on (AC-40).
 *  - Quiet hours (local time, default off): only hq.decisions.urgent and hq.security alert, and
 *    only when "Let urgent through" is on (default on). System Do Not Disturb still wins (the OS).
 *  - Per-backend mute: 1 h, 8 h, until 08:00, or until turned off. hq.security is never muted.
 *  - One notification per backend and channel, grouped per backend; events within 60 s collapse.
 *  - Text is built here from the event kind and the nickname this phone gave the backend. No
 *    command, message, repo or card title ever reaches the lock screen.
 */
import { CHANNELS, URGENT_CHANNELS, fallbackChannel, type ChannelId } from './channels'
import type { EventKind, PushEvent } from './wire'

export interface QuietHours {
  on: boolean
  /** Minutes after local midnight. */
  start: number
  end: number
  letUrgentThrough: boolean
}

/** A mute ends at `until` (epoch ms); `null` = until turned off. */
export type Mute = { until: number | null }

export interface NotifyPrefs {
  channels: Record<ChannelId, boolean>
  quiet: QuietHours
  mutes: Record<string, Mute>
}

export function defaultPrefs(): NotifyPrefs {
  return {
    channels: Object.fromEntries(CHANNELS.map((c) => [c.id, c.defaultOn])) as Record<ChannelId, boolean>,
    quiet: { on: false, start: 22 * 60, end: 7 * 60, letUrgentThrough: true },
    mutes: {}
  }
}

function minutes(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1440 ? v : fallback
}

/** Read stored prefs, filling anything missing or malformed with the defaults. */
export function normalisePrefs(raw: unknown): NotifyPrefs {
  const d = defaultPrefs()
  const r = raw && typeof raw === 'object' ? (raw as Partial<NotifyPrefs>) : {}
  const ch = r.channels && typeof r.channels === 'object' ? r.channels : {}
  for (const c of CHANNELS) {
    const v = (ch as Record<string, unknown>)[c.id]
    d.channels[c.id] = c.mandatory ? true : typeof v === 'boolean' ? v : c.defaultOn
  }
  const q = r.quiet && typeof r.quiet === 'object' ? r.quiet : ({} as Partial<QuietHours>)
  d.quiet = {
    on: q.on === true,
    start: minutes(q.start, d.quiet.start),
    end: minutes(q.end, d.quiet.end),
    letUrgentThrough: q.letUrgentThrough !== false
  }
  if (r.mutes && typeof r.mutes === 'object') {
    for (const [id, m] of Object.entries(r.mutes)) {
      const until = (m as Mute | null)?.until
      if (/^[A-Za-z0-9_-]{1,64}$/.test(id) && (until === null || (typeof until === 'number' && Number.isFinite(until)))) d.mutes[id] = { until }
    }
  }
  return d
}

/** Channels this phone wants pushes for (sent to each backend at registration). */
export function enabledChannels(prefs: NotifyPrefs): ChannelId[] {
  return CHANNELS.filter((c) => c.mandatory || prefs.channels[c.id]).map((c) => c.id)
}

export function inQuietHours(q: QuietHours, local: Date): boolean {
  if (!q.on || q.start === q.end) return false
  const m = local.getHours() * 60 + local.getMinutes()
  return q.start < q.end ? m >= q.start && m < q.end : m >= q.start || m < q.end
}

export function isMuted(prefs: NotifyPrefs, backendId: string, now: number): boolean {
  const m = prefs.mutes[backendId]
  if (!m) return false
  return m.until === null || m.until > now
}

export type MuteChoice = '1h' | '8h' | 'morning' | 'off'

/** The end of a mute chosen now (local time for "until 08:00"). */
export function muteUntil(choice: MuteChoice, now: number): number | null {
  if (choice === '1h') return now + 3600_000
  if (choice === '8h') return now + 8 * 3600_000
  if (choice === 'morning') {
    const d = new Date(now)
    d.setHours(8, 0, 0, 0)
    if (d.getTime() <= now) d.setDate(d.getDate() + 1)
    return d.getTime()
  }
  return null
}

export type Verdict = { post: true; alert: boolean } | { post: false; reason: 'channel_off' | 'muted' | 'quiet' | 'silenced' | 'resolved' }

/**
 * Whether an event becomes a notification on this phone, and whether it may alert.
 * Android can't silence one post on a loud channel, so "does not alert" means not posted: the
 * item is still in the Inbox and the badge.
 */
export function decide(channel: ChannelId, input: { prefs: NotifyPrefs; backendId: string; now: number; local: Date; silenced?: boolean; resolved?: boolean }): Verdict {
  const { prefs } = input
  if (input.resolved) return { post: false, reason: 'resolved' }
  const security = channel === 'hq.security'
  if (!security && !prefs.channels[channel]) return { post: false, reason: 'channel_off' }
  if (!security && isMuted(prefs, input.backendId, input.now)) return { post: false, reason: 'muted' }
  if (inQuietHours(prefs.quiet, input.local) && !(URGENT_CHANNELS.has(channel) && prefs.quiet.letUrgentThrough)) return { post: false, reason: 'quiet' }
  // AC-44: past the backend's 10 alerting pushes an hour, the connector marks events silenced.
  if (input.silenced && !security) return { post: false, reason: 'silenced' }
  return { post: true, alert: true }
}

// ------------------------------------------------------------------ collapse (AC-42)

export const COLLAPSE_MS = 60_000

/** Last post per `<backend>|<channel>`: when, and how many collapsed into it. */
export type CollapseBook = Record<string, { at: number; count: number }>

export function collapseKey(backendId: string, channel: ChannelId): string {
  return `${backendId}|${channel}`
}

/** Record one more post; returns how many events the notification now stands for. */
export function collapse(book: CollapseBook, key: string, now: number): { book: CollapseBook; count: number } {
  const prev = book[key]
  const count = prev && now - prev.at <= COLLAPSE_MS ? prev.count + 1 : 1
  const next: CollapseBook = {}
  for (const [k, v] of Object.entries(book)) if (now - v.at <= 10 * COLLAPSE_MS) next[k] = v
  next[key] = { at: now, count }
  return { book: next, count }
}

// ------------------------------------------------------------------ text (SR-15)

const WHAT: Record<EventKind, string> = {
  approval: 'Approval waiting',
  sudo: 'Sudo request waiting',
  clarify: 'Question for you',
  needs_input: 'A card needs your answer',
  question: 'A card is parked on a question for you',
  offer: 'An agent offered to start work',
  device_paired: 'New device paired',
  device_revoked: 'A device was removed',
  test: 'Test notification',
  turn_failed: 'A turn failed',
  turn_done: 'Work finished',
  brief: 'New brief',
  board: 'A card changed',
  unknown: 'Something needs you'
}

export interface Rendered {
  channel: ChannelId
  title: string
  body: string
}

/** Strip anything that isn't plain one-line text from the phone's own nickname. */
export function safeNickname(name: string): string {
  const n = name.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').trim()
  return (n || 'your backend').slice(0, 40)
}

/** AC-39a: built locally from the kind and the local nickname. `count` = collapsed events. */
export function renderEvent(event: PushEvent, nickname: string, count = 1): Rendered {
  const nick = safeNickname(nickname)
  const decisions = event.channel === 'hq.decisions.urgent' || event.channel === 'hq.decisions'
  const open = event.openDecisions ?? 0
  let title = `${WHAT[event.kind]} · ${nick}`
  if (decisions && (count > 1 || open > 1)) title = `${Math.max(count, open)} decisions waiting · ${nick}`
  else if (count > 1) title = `${count} updates · ${nick}`
  let body = decisions ? 'Open HQ to review.' : event.channel === 'hq.security' ? 'Open HQ to check your devices.' : 'Open HQ to see it.'
  if (event.rolledUp > 0) body = `${body} ${event.rolledUp} more arrived quietly.`
  return { channel: event.channel, title, body }
}

/** AC-39a fallback when the event can't be fetched in 10 s: generic text, channel by the p bit. */
export function renderFallback(p: 0 | 1, nickname: string): Rendered {
  return { channel: fallbackChannel(p), title: `Something needs you · ${safeNickname(nickname)}`, body: 'Open HQ to see what it is.' }
}

/** "22:00" from minutes after midnight. */
export function clock(m: number): string {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}
