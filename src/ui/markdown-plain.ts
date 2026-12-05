/**
 * D7c "Select text": a message's Markdown flattened to plain text, as one run of segments the
 * reader draws inside ONE selectable Text (src/ui/select-text.tsx). No `**`, `#`, `>` or link
 * syntax survives; code blocks keep their text verbatim (and render monospace). Uses the same lexer
 * as the chat renderer (`tokenize`), so what you select is what you read in the bubble.
 *
 * SR-MC-1: callers strip MEDIA: tags first (stripMediaTags); this module never sees a path.
 */
import type { Token, Tokens } from 'marked'

import { tokenize } from './markdown'

export interface PlainSegment {
  text: string
  /** Code (blocks, spans and math): drawn in the mono face. */
  mono?: boolean
}

function decode(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

/** Inline tokens to segments (strong, em, del lose their markers; a link keeps its text). */
function inline(tokens: Token[] | undefined, out: PlainSegment[]): void {
  if (!tokens) return
  for (const t of tokens) {
    switch (t.type) {
      case 'strong':
      case 'em':
      case 'del':
      case 'link':
        inline((t as Tokens.Strong).tokens, out)
        break
      case 'codespan':
        out.push({ text: decode((t as Tokens.Codespan).text), mono: true })
        break
      case 'image': {
        const img = t as Tokens.Image
        out.push({ text: `[image${img.text ? `: ${img.text}` : ''}]` })
        break
      }
      case 'br':
        out.push({ text: '\n' })
        break
      case 'text': {
        const tt = t as Tokens.Text
        if (tt.tokens) inline(tt.tokens, out)
        else out.push({ text: decode(tt.text) })
        break
      }
      default:
        out.push({ text: decode((t as { text?: string; raw: string }).text ?? t.raw) })
    }
  }
}

/** One block; `indent` prefixes every line of a nested list item. */
function block(t: Token, out: PlainSegment[], indent: string): void {
  switch (t.type) {
    case 'space':
    case 'hr':
      return
    case 'heading':
    case 'paragraph':
      out.push({ text: indent })
      inline((t as Tokens.Paragraph).tokens, out)
      out.push({ text: '\n\n' })
      return
    case 'text': {
      const tt = t as Tokens.Text
      out.push({ text: indent })
      if (tt.tokens) inline(tt.tokens, out)
      else out.push({ text: decode(tt.text) })
      out.push({ text: '\n\n' })
      return
    }
    case 'code':
      out.push({ text: (t as Tokens.Code).text, mono: true })
      out.push({ text: '\n\n' })
      return
    case 'blockquote':
      for (const child of (t as Tokens.Blockquote).tokens) block(child, out, indent)
      return
    case 'list': {
      const l = t as Tokens.List
      const start = typeof l.start === 'number' ? l.start : 1
      l.items.forEach((item, i) => {
        const marker = item.task ? (item.checked ? '[x]' : '[ ]') : l.ordered ? `${start + i}.` : '•'
        out.push({ text: `${indent}${marker} ` })
        item.tokens.forEach((child, j) => {
          if (child.type === 'text') {
            if (j > 0) out.push({ text: `\n${indent}  ` })
            inline((child as Tokens.Text).tokens ?? [child], out)
          } else if (child.type === 'list') {
            out.push({ text: '\n' })
            block(child, out, `${indent}  `)
            // A nested list ends with its own break; drop the double one so items stay tight.
            trimTrailingBreaks(out)
          } else if (child.type !== 'space') {
            out.push({ text: '\n' })
            block(child, out, `${indent}  `)
            trimTrailingBreaks(out)
          }
        })
        out.push({ text: '\n' })
      })
      out.push({ text: '\n' })
      return
    }
    case 'table': {
      const tb = t as Tokens.Table
      const row = (cells: Tokens.TableCell[]) => {
        cells.forEach((c, j) => {
          if (j > 0) out.push({ text: '\t' })
          inline(c.tokens, out)
        })
        out.push({ text: '\n' })
      }
      row(tb.header)
      tb.rows.forEach(row)
      out.push({ text: '\n' })
      return
    }
    case 'html':
    default:
      out.push({ text: `${indent}${t.raw.trim()}` })
      out.push({ text: '\n\n' })
  }
}

function trimTrailingBreaks(out: PlainSegment[]): void {
  while (out.length && !out[out.length - 1].mono && /^\n+$/.test(out[out.length - 1].text)) out.pop()
}

/** Adjacent plain segments merged; trailing blank lines dropped. */
function tidy(out: PlainSegment[]): PlainSegment[] {
  trimTrailingBreaks(out)
  const merged: PlainSegment[] = []
  for (const s of out) {
    if (!s.text) continue
    const last = merged[merged.length - 1]
    if (last && !!last.mono === !!s.mono) last.text += s.text
    else merged.push({ ...s })
  }
  const last = merged[merged.length - 1]
  if (last && !last.mono) last.text = last.text.replace(/\s+$/, '')
  return merged.filter((s) => s.text)
}

export function markdownSegments(markdown: string): PlainSegment[] {
  const out: PlainSegment[] = []
  for (const t of tokenize(markdown)) block(t, out, '')
  return tidy(out)
}

/** The whole message as one plain string (what "Copy all" puts on the clipboard). */
export function markdownPlain(markdown: string): string {
  return markdownSegments(markdown)
    .map((s) => s.text)
    .join('')
}
