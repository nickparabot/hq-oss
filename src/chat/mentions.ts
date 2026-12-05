/**
 * B1 @mentions (HQ v2 chats spec Part B.1, product/deliverables/2026-11-hq-v2-chats-spec.md).
 *
 * Mentions are **context, not routing**: HQ never sends anything to the mentioned agent and never
 * forwards the user's text. On send it appends ONE identification note to the message it sends to
 * the **current** agent, naming every agent the user picked.
 *
 * Security rules this module owns (Anton RC-4, RC-5; AC-MN1a, AC-MN2, AC-MN2a, AC-MN3):
 *  - A mention is a token `(backendId, profile)` bound at pick time, attached to the span of text
 *    the handle occupies. The note is built from tokens only, never by re-parsing the sent text.
 *  - Editing inside a picked handle drops its token (the text stays as a plain typed handle).
 *  - Every value placed in the note is cleaned (no newlines, brackets or quotes; 64 chars).
 *  - The note identifies another backend by its pairing-verified origin host, never by a name the
 *    backend could choose; the display name is only a label after it.
 *  - A hand-typed note marker is broken before sending, so only HQ's own note is ever real.
 *  - Nothing here makes a request: the roster is built from what is already on the phone, and a
 *    cross-backend mention carries no `message_agent` target (HQ opens no socket to that backend).
 *
 * Pure: no React Native imports, so every rule is unit-tested directly (src/chat/mentions.test.ts).
 */

/** The note's opening marker. Matching it is case-insensitive and ignores extra inner spaces. */
export const NOTE_MARKER = '[@mentions resolved from the HQ roster'
/** The note's closing words: after this the note ends. */
export const NOTE_TAIL = 'say so.]'
/** Every value in the note is cut to this length (AC-MN2a). */
export const NOTE_VALUE_MAX = 64

export interface MentionProfile {
  name: string
  displayName?: string
  isDefault?: boolean
}

/** One paired backend, as the mention path sees it: identity from the record, profiles already cached. */
export interface MentionBackend {
  /** The phone's local backend id (`BackendRecord.id`). Never sent. */
  id: string
  /** The pairing-verified origin host, e.g. `agentbox.example.net` (RC-5). Never a display name. */
  host: string
  /** The phone's display name for the backend. A label only. */
  name: string
  profiles: MentionProfile[]
}

export interface MentionCandidate {
  /** The visible handle without `@`: `linus`, or `linus-agentbox` when two backends share it. */
  handle: string
  backendId: string
  backendHost: string
  backendName: string
  profile: string
  /** Bot Mode title (the profile's display name) or the profile name. */
  title: string
  isDefault: boolean
  /** True on the backend this chat belongs to: listed first, and the only one with a target. */
  current: boolean
  /**
   * The `message_agent` target, set for the current backend only. Absent across backends: only the
   * agent's own backend knows its `hermes peer` routes (FU-B1), so the note gives no target.
   */
  target?: string
}

/** A picked mention: the token, plus the span of composer text its handle occupies. */
export interface MentionToken {
  backendId: string
  backendHost: string
  backendName: string
  profile: string
  title: string
  /** The visible handle without `@`. */
  handle: string
  target?: string
  /** Index of the `@` in the composer text. */
  start: number
  /** Index after the handle's last character (exclusive). */
  end: number
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/**
 * A handle-safe slug: lower case, runs of anything that is not a letter or digit become one `-`,
 * no leading or trailing `-`. Empty stays empty (the caller falls back to the profile name).
 */
export function slug(input: string): string {
  return str(input)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** `hermes` is the target `message_agent` accepts for a backend's default profile. */
export function targetFor(candidate: Pick<MentionCandidate, 'profile' | 'isDefault' | 'current'>): string | undefined {
  if (!candidate.current) return undefined
  return candidate.isDefault ? 'hermes' : candidate.profile
}

/**
 * The suffix that keeps two backends' handles apart: the phone's display name, slugged, numbered
 * when two paired backends slug to the same display name (`agentbox`, `agentbox-2`, …).
 * Numbering follows the order the backends are passed in (pairing order).
 */
export function backendSuffixes(backends: readonly MentionBackend[]): Map<string, string> {
  const out = new Map<string, string>()
  const seen = new Map<string, number>()
  for (const b of backends) {
    const base = slug(b.name) || slug(b.host)
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    out.set(b.id, n === 1 ? base : `${base}-${n}`)
  }
  return out
}

/**
 * The roster: every profile on every paired backend, this chat's backend first, then the others
 * grouped by backend. Hidden Bots are included: Desktop still resolves mentions of them.
 *
 * The handle is the title slug (or the profile name). When the same handle exists on more than one
 * backend it takes its backend suffix (`@linus-agentbox`), and same-backend collisions get a
 * number, so every handle in the roster is unique.
 */
export function buildMentionRoster(backends: readonly MentionBackend[], currentId: string): MentionCandidate[] {
  const ordered = [...backends].sort((a, b) => Number(b.id === currentId) - Number(a.id === currentId))
  const suffixes = backendSuffixes(ordered)
  const rows: MentionCandidate[] = []
  for (const b of ordered) {
    for (const p of b.profiles) {
      const profile = str(p.name)
      if (!profile) continue
      const title = str(p.displayName) || profile
      const base = slug(title) || slug(profile) || 'agent'
      rows.push({
        handle: base,
        backendId: b.id,
        backendHost: b.host,
        backendName: b.name,
        profile,
        title,
        isDefault: p.isDefault === true,
        current: b.id === currentId
      })
    }
  }
  // A handle shared across backends carries the backend suffix; a handle that is still taken
  // (two titles that slug the same, on one backend) gets a number, in roster order.
  const across = new Map<string, Set<string>>()
  for (const r of rows) {
    const set = across.get(r.handle) ?? new Set<string>()
    set.add(r.backendId)
    across.set(r.handle, set)
  }
  for (const r of rows) {
    const shared = (across.get(r.handle)?.size ?? 0) > 1
    r.handle = shared ? `${r.handle}-${suffixes.get(r.backendId) ?? slug(r.backendHost)}` : r.handle
  }
  const used = new Set<string>()
  for (const r of rows) {
    if (!used.has(r.handle)) {
      used.add(r.handle)
      continue
    }
    let n = 2
    while (used.has(`${r.handle}-${n}`)) n += 1
    r.handle = `${r.handle}-${n}`
    used.add(r.handle)
  }
  for (const r of rows) {
    r.target = targetFor(r)
    if (!r.current) delete r.target
  }
  return rows
}

/** What the composer offers after `@`: the roster order, current backend first. Empty typed = all. */
export function filterMentions(roster: readonly MentionCandidate[], typed: string, limit = 8): MentionCandidate[] {
  const q = slug(str(typed))
  if (!q) return roster.slice(0, limit)
  // `@hermes` always means that backend's default profile.
  const match = (c: MentionCandidate): boolean =>
    q === 'hermes' ? c.isDefault : slug(c.title) === q || slug(c.profile) === q || slug(c.title).startsWith(q) || slug(c.profile).startsWith(q)
  const exact = roster.filter((c) => (q === 'hermes' ? c.isDefault : slug(c.title) === q || slug(c.profile) === q))
  const prefix = roster.filter((c) => !exact.includes(c) && match(c))
  return [...exact, ...prefix].slice(0, limit)
}

export interface MentionQuery {
  /** Index of the `@`. */
  start: number
  /** What has been typed after it (no whitespace). */
  typed: string
}

/**
 * The `@word` being typed at the end of the composer text, or null. Only a token that follows
 * whitespace (or the start of the text) counts, so an e-mail address is never a mention, and a
 * token that already contains whitespace is finished.
 */
export function mentionQuery(text: string, caret?: number): MentionQuery | null {
  const body = typeof caret === 'number' && caret >= 0 && caret <= text.length ? text.slice(0, caret) : text
  const start = body.lastIndexOf('@')
  if (start < 0) return null
  if (start > 0 && !/\s/.test(body[start - 1])) return null
  const typed = body.slice(start + 1)
  if (!typed || /[\s@]/.test(typed)) return null
  return { start, typed }
}

/** Insert a picked handle at the token's span. The token covers exactly the `@handle` inserted. */
export function insertMention(text: string, query: MentionQuery, candidate: MentionCandidate): { text: string; token: MentionToken } {
  const handle = `@${candidate.handle}`
  const tail = text.slice(query.start + 1 + query.typed.length)
  const next = `${text.slice(0, query.start)}${handle}${/^\s/.test(tail) ? '' : ' '}${tail}`
  return {
    text: next,
    token: {
      backendId: candidate.backendId,
      backendHost: candidate.backendHost,
      backendName: candidate.backendName,
      profile: candidate.profile,
      title: candidate.title,
      handle: candidate.handle,
      ...(candidate.target ? { target: candidate.target } : {}),
      start: query.start,
      end: query.start + handle.length
    }
  }
}

/**
 * Tokens whose handle is still exactly where it was picked. Anything the user typed inside a picked
 * handle (or over it) turns that handle into plain text and drops its token (RC-4).
 */
export function reconcileMentions(tokens: readonly MentionToken[], text: string): MentionToken[] {
  return tokens.filter((t) => text.slice(t.start, t.end) === `@${t.handle}`)
}

/**
 * Tokens after an edit that stayed outside them: an edit before a handle shifts its span, and only
 * an edit that touches a handle's own span drops that handle (RC-4). `reconcileMentions` alone
 * would drop every token after an insertion earlier in the message, which would silently lose a
 * mention the user never touched.
 */
export function shiftMentions(tokens: readonly MentionToken[], prevText: string, nextText: string): MentionToken[] {
  const prev = str(prevText)
  const next = str(nextText)
  if (prev === next) return [...tokens]
  const max = Math.min(prev.length, next.length)
  let head = 0
  while (head < max && prev[head] === next[head]) head += 1
  let tail = 0
  while (tail < max - head && prev[prev.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1
  const delta = next.length - prev.length
  const editStart = head
  const editEnd = prev.length - tail
  const out: MentionToken[] = []
  for (const t of tokens) {
    if (t.end <= editStart) {
      out.push(t)
    } else if (t.start >= editEnd) {
      out.push({ ...t, start: t.start + delta, end: t.end + delta })
    }
    // else: the edit overlaps this handle's span, so it is plain text now.
  }
  return out
}

/** Newlines and other control characters, square brackets and both kinds of quotes go; spaces collapse. */
export function cleanNoteValue(input: string): string {
  const cleaned = str(input)
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ')
    .replace(/[[\]()]/g, '')
    .replace(/["'`\u2018\u2019\u201c\u201d\u00ab\u00bb]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.slice(0, NOTE_VALUE_MAX).trim()
}

function hostOfToken(t: MentionToken): string {
  return cleanNoteValue(t.backendHost)
}

/** The identification note, built from tokens only and naming them in pick order. */
export function buildMentionNote(tokens: readonly MentionToken[]): string {
  if (!tokens.length) return ''
  const rows = tokens.map((t) => {
    const where = t.target ? ` (message_agent target: "${cleanNoteValue(t.target)}")` : ''
    return `@${cleanNoteValue(t.handle)} = agent profile "${cleanNoteValue(t.profile)}" ("${cleanNoteValue(t.title)}") on ${hostOfToken(t)} ("${cleanNoteValue(t.backendName)}")${where}`
  })
  return `${NOTE_MARKER} — the user is referring to: ${rows.join('; ')}. If they want one of these agents contacted, compose your own message and send it with your message_agent tool; never forward the user's text verbatim. If this session has no message_agent tool, or the target's machine is not reachable from yours, ${NOTE_TAIL}`
}

/**
 * Break a note marker the user typed themselves: the leading `[` becomes `(` (AC-MN2a (b)).
 * Case-insensitive; extra spaces inside the marker do not save it.
 */
export function neutraliseForgedNotes(text: string): string {
  return str(text).replace(/\[\s*@\s*mentions\s+resolved\s+from\s+the\s+HQ\s+roster/gi, (m) => `(${m.slice(1)}`)
}

/**
 * What actually goes on the wire: the user's text with any forged marker broken, plus HQ's one note
 * at the end when a mention was picked. Text with no mentions and no marker is returned unchanged.
 */
export function composeMentioned(text: string, tokens: readonly MentionToken[]): string {
  const body = neutraliseForgedNotes(text)
  if (!tokens.length) return body
  const note = buildMentionNote(tokens)
  return body.trim() ? `${body.trimEnd()}\n\n${note}` : note
}

/** One mention as the transcript shows it: the chip under the user's bubble. */
export interface MentionChip {
  handle: string
  title: string
  backendName: string
}

export interface StrippedNote {
  text: string
  mentions: MentionChip[]
}

const CLAUSE = /@([^=\s]+) = agent profile "[^"]*" \("([^"]*)"\) on ([^"\s]+) \("([^"]*)"\)/

/**
 * The transcript never shows the raw note (spec B.1): this takes HQ's own note off the end of a
 * stored user message and returns the agents it named, for the "Mentioned: …" chip. A marker the
 * user typed (broken before sending) is not a note and stays as the plain text it now is.
 */
export function stripMentionNote(text: string): StrippedNote {
  const body = str(text)
  const at = body.lastIndexOf(NOTE_MARKER)
  if (at < 0) return { text: body, mentions: [] }
  const note = body.slice(at)
  if (!note.trimEnd().endsWith(NOTE_TAIL)) return { text: body, mentions: [] }
  const inner = note.slice(note.indexOf('— the user is referring to: ') + '— the user is referring to: '.length)
  const cut = inner.indexOf('. If they want one of these agents contacted')
  if (cut < 0) return { text: body, mentions: [] }
  const mentions: MentionChip[] = []
  for (const clause of inner.slice(0, cut).split(/;\s/)) {
    const m = CLAUSE.exec(clause.trim())
    if (m) mentions.push({ handle: m[1], title: m[2], backendName: m[4] })
  }
  return { text: body.slice(0, at).replace(/\s+$/, ''), mentions }
}
