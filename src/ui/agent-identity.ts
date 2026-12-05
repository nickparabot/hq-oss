/**
 * Agent identity (README §5.2, the signature of "HQ quiet"): every agent profile gets a fixed
 * shape and colour, so a 10-agent org is scannable at a glance. Keys are Hermes profile names,
 * lower-cased; `default` is Nick (the Chief of Staff runs on the default profile).
 *
 * Unknown profiles (BYO backends, phase b) get a deterministic identity from a hash of the name:
 * one of the 9 shapes × one of 9 fallback colours, never colliding with a named agent's exact
 * shape+colour pair. The human gets a grey circle with initials.
 *
 * Pure data, no React: AgentAvatar renders it, and unit tests pin it.
 */
import type { Scheme } from './theme'

export const AGENT_SHAPES = ['diamond', 'squircle', 'egg', 'circle', 'flower', 'star', 'triangle', 'hexagon', 'cloud'] as const
export type AgentShape = (typeof AGENT_SHAPES)[number]

export interface AgentIdentity {
  kind: 'agent'
  /** Display name: "Nick", "Linus", or the profile name as given for unknown profiles. */
  name: string
  /** The agent's department or role ("Finance", "Chief of staff"); empty for unknown profiles. */
  role: string
  /** The normalised profile key the identity was derived from. */
  profile: string
  shape: AgentShape
  /** Fill colour for the scheme the identity was resolved for. */
  color: string
  /** Eye colour (white dots; Nick's swap to ink in dark mode). */
  eyes: string
  /** True when the identity came from the hash fallback, not the table. */
  fallback: boolean
}

export interface HumanIdentity {
  kind: 'human'
  name: string
  initials: string
}

const WHITE = '#FFFFFF'
const INK = '#111111'
const OFF_WHITE = '#F2F2EF'

interface Entry {
  name: string
  /** COMPANY.md department, sentence case. */
  role: string
  shape: AgentShape
  color: string
  /** Dark-mode override (Nick turns off-white with ink eyes). */
  dark?: { color: string; eyes: string }
}

/** README §5.2. Keep in sync with the table there. */
export const AGENTS: Readonly<Record<string, Entry>> = {
  default: { name: 'Nick', role: 'Chief of staff', shape: 'diamond', color: INK, dark: { color: OFF_WHITE, eyes: INK } },
  linus: { name: 'Linus', role: 'Engineering', shape: 'squircle', color: '#2F6BFF' },
  meredith: { name: 'Meredith', role: 'Product', shape: 'egg', color: '#12A594' },
  warren: { name: 'Warren', role: 'Finance', shape: 'circle', color: '#1F9D55' },
  leila: { name: 'Leila', role: 'Sales', shape: 'flower', color: '#FF6B1A' },
  alex: { name: 'Alex', role: 'Marketing', shape: 'star', color: '#F2398F' },
  harvey: { name: 'Harvey', role: 'Legal', shape: 'triangle', color: '#8A5A3C' },
  anton: { name: 'Anton', role: 'Security', shape: 'hexagon', color: '#5B6470' },
  eileen: { name: 'Eileen', role: 'Customer success', shape: 'cloud', color: '#F5A524' }
}

/**
 * Fallback colours for unknown profiles. All mid-tone, so the white dot eyes read on each, and
 * all hold in both themes (no ink, no off-white). Order is part of the contract: changing it
 * changes every BYO agent's colour, so append only.
 */
export const FALLBACK_COLORS = ['#2F6BFF', '#12A594', '#1F9D55', '#FF6B1A', '#F2398F', '#8A5A3C', '#5B6470', '#F5A524', '#0E7C9A'] as const

/** 32-bit FNV-1a over the UTF-16 code units. Stable across platforms and JS engines. */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

export function normaliseProfile(profile: string): string {
  return profile.trim().toLowerCase()
}

const TAKEN = new Set(Object.values(AGENTS).map((a) => `${a.shape}|${a.color}`))

function fallbackEntry(key: string): Entry {
  const h = fnv1a(key)
  const shape = AGENT_SHAPES[h % AGENT_SHAPES.length]
  let ci = Math.floor(h / AGENT_SHAPES.length) % FALLBACK_COLORS.length
  // Never impersonate a named agent: step to the next colour if the pair is taken.
  for (let n = 0; n < FALLBACK_COLORS.length && TAKEN.has(`${shape}|${FALLBACK_COLORS[ci]}`); n += 1) ci = (ci + 1) % FALLBACK_COLORS.length
  return { name: '', role: '', shape, color: FALLBACK_COLORS[ci] }
}

/** The identity for a profile name, resolved for a colour scheme. */
export function agentIdentity(profile: string, scheme: Scheme = 'light'): AgentIdentity {
  const key = normaliseProfile(profile) || 'default'
  const known = AGENTS[key]
  const entry = known ?? fallbackEntry(key)
  const dark = scheme === 'dark' ? entry.dark : undefined
  return {
    kind: 'agent',
    name: known ? known.name : profile.trim(),
    role: known ? known.role : '',
    profile: key,
    shape: entry.shape,
    color: dark?.color ?? entry.color,
    eyes: dark?.eyes ?? WHITE,
    fallback: !known
  }
}

/** "Ada Lovelace" -> "AL"; "Kuda" -> "K"; "" -> "?". Letters only, upper-cased, max 2. */
export function initialsFor(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean)
  if (words.length === 0) return '?'
  const first = [...words[0]][0]
  const last = words.length > 1 ? [...words[words.length - 1]][0] : ''
  return (first + last).toUpperCase()
}

export function humanIdentity(name: string, initials?: string): HumanIdentity {
  return { kind: 'human', name: name.trim(), initials: (initials?.trim() || initialsFor(name)).slice(0, 2).toUpperCase() }
}
