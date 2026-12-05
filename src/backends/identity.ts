/**
 * How a backend looks on this phone (PRD 5.3, AC-8, AC-10): an editable display name and colour,
 * stored on the record (this phone only, never sent), and `profile · backend` labels when two
 * backends have a profile with the same name.
 *
 * Pure: no React Native imports, so the rules are unit-tested directly.
 */
import type { BackendRecord } from './store'

/** Ten distinct colours (AC-8: at least 10 backends, each its own colour by default). */
export const BACKEND_COLORS = ['blue', 'green', 'orange', 'purple', 'teal', 'pink', 'amber', 'red', 'indigo', 'slate'] as const
export type BackendColor = (typeof BACKEND_COLORS)[number]

/** Light and dark variants, each >= 3:1 against that theme's card colour (a dot, not text). */
const HEX: Record<BackendColor, { light: string; dark: string }> = {
  blue: { light: '#1f5fbf', dark: '#6ea8ff' },
  green: { light: '#1a7f37', dark: '#57d38c' },
  orange: { light: '#c2410c', dark: '#fb923c' },
  purple: { light: '#7c3aed', dark: '#c4b5fd' },
  teal: { light: '#0f766e', dark: '#5eead4' },
  pink: { light: '#be185d', dark: '#f9a8d4' },
  amber: { light: '#a16207', dark: '#facc15' },
  red: { light: '#b91c1c', dark: '#fca5a5' },
  indigo: { light: '#4338ca', dark: '#a5b4fc' },
  slate: { light: '#475569', dark: '#cbd5e1' }
}

export const COLOR_NAMES: Record<BackendColor, string> = {
  blue: 'Blue',
  green: 'Green',
  orange: 'Orange',
  purple: 'Purple',
  teal: 'Teal',
  pink: 'Pink',
  amber: 'Amber',
  red: 'Red',
  indigo: 'Indigo',
  slate: 'Slate'
}

export function isBackendColor(v: unknown): v is BackendColor {
  return typeof v === 'string' && (BACKEND_COLORS as readonly string[]).includes(v)
}

export function colorHex(color: BackendColor, dark: boolean): string {
  return HEX[color][dark ? 'dark' : 'light']
}

type Ident = Pick<BackendRecord, 'id' | 'origin' | 'pairedAt'> & { displayName?: string; color?: string }

/**
 * The colour this backend shows in. A chosen colour wins. Otherwise backends get the palette in
 * pairing order, skipping colours another backend chose, so the first ten never share one.
 */
export function colorOf(record: Ident, all: readonly Ident[]): BackendColor {
  if (isBackendColor(record.color)) return record.color
  const taken = new Set(all.map((b) => b.color).filter(isBackendColor))
  const free = BACKEND_COLORS.filter((c) => !taken.has(c))
  const unchosen = [...all].filter((b) => !isBackendColor(b.color)).sort((a, b) => a.pairedAt - b.pairedAt || a.id.localeCompare(b.id))
  const index = Math.max(0, unchosen.findIndex((b) => b.id === record.id))
  const pool = free.length ? free : BACKEND_COLORS
  return pool[index % pool.length]
}

export function hostOf(origin: string): string {
  return origin.replace(/^https?:\/\//, '')
}

/** What the backend is called on this phone: the name you gave it, else its host. */
export function backendName(record: Pick<Ident, 'origin' | 'displayName'>): string {
  return record.displayName || hostOf(record.origin)
}

export const MAX_NAME_CHARS = 40

/**
 * A display name as typed, made safe to show: control, bidi-override and zero-width characters
 * are dropped (a name can't reorder or hide the text around it), whitespace runs collapse, and it
 * is capped. '' means "use the host".
 */
export function cleanName(input: string): string {
  return Array.from(
    input
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  )
    .slice(0, MAX_NAME_CHARS)
    .join('')
    .trim()
}

/**
 * AC-10: profile names that also exist on another paired backend. Those show as
 * `profile · backend` everywhere; a name only this backend has stays bare.
 */
export function sharedProfileNames(backendId: string, profilesByBackend: ReadonlyMap<string, readonly string[]>): Set<string> {
  const mine = profilesByBackend.get(backendId) ?? []
  const elsewhere = new Set<string>()
  for (const [id, names] of profilesByBackend) if (id !== backendId) for (const n of names) elsewhere.add(n)
  return new Set(mine.filter((n) => elsewhere.has(n)))
}

export function profileLabel(name: string, backend: string, shared: ReadonlySet<string>): string {
  return shared.has(name) ? `${name} · ${backend}` : name
}
