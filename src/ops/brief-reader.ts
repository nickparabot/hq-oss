/**
 * Brief reader text (slice D5, mockup 05). Pure: the byline time, the editorial date line and the
 * read-time estimate. English only for now, like the rest of the app (no Intl dependency, so
 * Hermes and Jest format the same way).
 */
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** Reading speed for the estimate (words per minute). */
export const WORDS_PER_MINUTE = 200

/** "Sunday 1 November" in the phone's time zone; the year is added when it isn't `now`'s year. */
export function longDate(createdAt: number, now: number): string {
  const d = new Date(createdAt * 1000)
  const base = `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`
  return d.getFullYear() === new Date(now).getFullYear() ? base : `${base} ${d.getFullYear()}`
}

/** "08:02" in the phone's time zone. */
export function clockTime(createdAt: number): string {
  const d = new Date(createdAt * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** Whole minutes to read the Markdown body, at least 1. Link targets and markup don't count. */
export function readMinutes(body: string): number {
  const text = body
    .replace(/```[\s\S]*?```/g, ' code ')
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/[#>*_`|[\]-]/g, ' ')
  const words = text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length
  return Math.max(1, Math.ceil(words / WORDS_PER_MINUTE))
}

/** "Daily brief · Sunday 1 November · 3 min read" */
export function briefDateLine(kind: 'daily' | 'weekly', createdAt: number, body: string, now: number): string {
  return `${kind === 'weekly' ? 'Weekly' : 'Daily'} brief · ${longDate(createdAt, now)} · ${readMinutes(body)} min read`
}
