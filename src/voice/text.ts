/**
 * What "Read replies aloud" actually says: the reply's prose, not its markup. Code blocks are
 * announced, not read; links read their label; bare URLs become "link". The result is cut to
 * SPEAK_MAX_CHARS at a sentence end where possible (one /api/audio/speak call per reply).
 */
import { SPEAK_MAX_CHARS } from '../backends/client'

export function speakableText(markdown: string, max = SPEAK_MAX_CHARS): string {
  let t = String(markdown ?? '')
  t = t.replace(/```[\s\S]*?(```|$)/g, ' (code block) ')
  t = t.replace(/`([^`\n]+)`/g, '$1')
  t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  t = t.replace(/https?:\/\/\S+/g, 'link')
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  t = t.replace(/^\s{0,3}>\s?/gm, '')
  t = t.replace(/^\s*([-*+]|\d+[.)])\s+/gm, '')
  t = t.replace(/^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*$/gm, '')
  t = t.replace(/\|/g, ', ')
  t = t.replace(/(\*\*|__)(.+?)\1/g, '$2')
  t = t.replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=[^\w*]|$)/g, '$1$2')
  t = t.replace(/[ \t]+/g, ' ')
  t = t.replace(/\n{2,}/g, '\n').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf('\n'))
  return (end > max * 0.5 ? cut.slice(0, end + 1) : cut).trim()
}
