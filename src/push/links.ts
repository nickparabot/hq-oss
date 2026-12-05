/**
 * Where a tapped notification goes (AC-41) and the push-tap App Link (AC-81, SR-20).
 *
 *  - A notification carries only `{backend, event}` (the phone's local backend id and the opaque
 *    event id). Tapping opens `/e/<backend>/<event>`, which fetches the event first and then opens
 *    the exact item. Nothing is approved from a notification (SR-15).
 *  - The optional verified App Link `https://<host>/app/e/<b>/<e>` (b = relay backend id) maps to
 *    the same route. It exists only when the build sets HQ_APP_LINK_HOST (app.config.ts) and the
 *    host serves assetlinks.json; every other URL still goes to "/" (app/+native-intent.tsx).
 *
 * Pure: no React Native imports.
 */
import type { EventTarget, PushEvent } from './wire'

export const APP_LINK_PREFIX = '/app/e/'
const SEG = /^[A-Za-z0-9_-]{1,64}$/
const EVENT = /^[A-Za-z0-9_-]{8,64}$/

export function eventPath(backend: string, event: string): string {
  return `/e/${backend}/${event}`
}

/**
 * `path` as Expo Router hands it to redirectSystemPath (a full URL or a path). Returns the in-app
 * route for an HQ push-tap link on `host`, or null for anything else.
 */
export function appLinkRoute(path: string, host: string | undefined): string | null {
  if (!host) return null
  let url: URL
  try {
    url = new URL(path)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.hostname !== host || url.port || url.username || url.password || url.search || url.hash) return null
  if (!url.pathname.startsWith(APP_LINK_PREFIX)) return null
  const parts = url.pathname.slice(APP_LINK_PREFIX.length).split('/')
  if (parts.length !== 2 || !SEG.test(parts[0]) || !EVENT.test(parts[1])) return null
  return eventPath(parts[0], parts[1])
}

export type TapPlan =
  | { kind: 'gone'; message: string }
  | { kind: 'session'; sessionId: string }
  | { kind: 'card'; board: string; task: string }
  /** 1a: a card parked on a blocking question opens the question, not the card. */
  | { kind: 'question'; questionId: string }
  | { kind: 'devices' }
  | { kind: 'brief'; briefId: string }
  | { kind: 'inbox'; message: string }

export const GONE_TEXT = 'That item is gone: it was answered, expired or removed.'
export const ANSWERED_TEXT = 'That was already answered.'

/** What to open for a fetched event (or `null` = the backend said 404 event_gone). */
export function planTap(event: PushEvent | null): TapPlan {
  if (!event) return { kind: 'gone', message: GONE_TEXT }
  const t: EventTarget = event.target
  if (event.state === 'resolved') return { kind: 'inbox', message: ANSWERED_TEXT }
  if (t.type === 'session') return { kind: 'session', sessionId: t.sessionId }
  if (t.type === 'task') return { kind: 'card', board: t.board || 'default', task: t.taskId }
  if (t.type === 'question') return { kind: 'question', questionId: t.questionId }
  if (t.type === 'device') return { kind: 'devices' }
  // A8: a new brief opens that brief (cached or live), never anything that answers.
  if (t.type === 'brief') return { kind: 'brief', briefId: t.briefId }
  return { kind: 'inbox', message: '' }
}
