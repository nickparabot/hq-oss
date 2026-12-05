/**
 * `MEDIA:` tags in transcript text (SR-MC-1, AC-M1). An agent delivers a file by writing
 * `MEDIA:/some/path` in its reply; the connector turns that into a manifest item with an opaque id.
 * The phone never shows, copies, logs or sends the path: every tag is cut from the visible text
 * and the copied text, and the media bubble stands in its place.
 *
 * Cut everywhere, code blocks included. The gateway ignores tags inside code (so they are not
 * deliveries), but a path inside a code block is still a path the phone must not display.
 *
 * Pure: no React, no native modules.
 */

/**
 * A tag and the path after it: a whole quoted or backticked tag (its path may hold spaces), or
 * `MEDIA:`, optional spaces, then a quoted run or a run of non-space characters.
 */
const TAG = /`\s*MEDIA:[^`\n]*`|"\s*MEDIA:[^"\n]*"|'\s*MEDIA:[^'\n]*'|\bMEDIA:\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|\S+)[`'"]?/g

/** The gateway's voice-note marker travels with TTS deliveries; it is plumbing, never prose. */
const VOICE_MARKER = /\[\[audio_as_voice\]\]/g

/** True when the text carries at least one delivery tag (used to place live-turn media). */
export function countMediaTags(text: string): number {
  return (text.match(TAG) ?? []).length
}

/**
 * The text with every tag removed. A line that held only tags disappears; blank runs left behind
 * collapse to one empty line, and the ends are trimmed, so the message reads as if the agent had
 * written it without the tags.
 */
export function stripMediaTags(text: string): string {
  if (!text.includes('MEDIA:') && !text.includes('[[audio_as_voice]]')) return text
  const lines = text.split('\n')
  const out: string[] = []
  for (const line of lines) {
    const had = TAG.test(line) || VOICE_MARKER.test(line)
    TAG.lastIndex = 0
    VOICE_MARKER.lastIndex = 0
    if (!had) {
      out.push(line)
      continue
    }
    const cut = line.replace(TAG, '').replace(VOICE_MARKER, '').replace(/[ \t]{2,}/g, ' ')
    // A list bullet left with nothing after it goes too ("- ", "2. ").
    if (/^\s*(?:[-*+]|\d+[.)])?\s*$/.test(cut)) continue
    out.push(cut.replace(/\s+$/, ''))
  }
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
