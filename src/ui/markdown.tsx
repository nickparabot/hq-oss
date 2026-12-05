/**
 * Native Markdown (AC-16, SR-25): `marked`'s lexer turns text into tokens and we render them as
 * React Native views. No HTML, no WebView, no JS from the backend is ever executed. Raw HTML in
 * a message is shown as text. Inline math (`$…$`, `\(…\)`) renders as monospace text; display
 * math as a monospace block. Links open through `onLink` (domain-first confirmation).
 *
 * Every block of text is `selectable` (A3.2: long-press to highlight and copy, as in the user's
 * own bubbles): paragraphs, headings, list items, quotes and table cells. Links are nested Text
 * with onPress, never a Pressable, so a selection can run across them.
 */
import { Lexer, type Token, type Tokens } from 'marked'
import { memo, useMemo, type ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import { Icon } from './icon'
import type { Palette } from './index'
import { font, iconSize, space, type } from './theme'

export interface MarkdownProps {
  text: string
  palette: Palette
  onLink: (url: string) => void
  onCopy: (code: string) => void
  /** Base font size; scales with the system font scale (AC-60). */
  size?: number
  color?: string
  /**
   * `reader` (D5, the brief reader): the theme's type scale instead of `size` — body 17/24, headings
   * on the title and body-medium steps, bold as the medium face (two weights, README §5.3) — and
   * paragraph spacing for long reading. `chat` (default) is unchanged.
   */
  variant?: 'chat' | 'reader'
}

// A fresh lexer per call: a shared `new Lexer()` keeps its token list between lex() calls, so
// every message would also render every earlier message's blocks.
const LEX_OPTIONS = { gfm: true, breaks: false } as const

/** Math delimiters → code spans, so they render verbatim in monospace (no KaTeX, no HTML). */
export function protectMath(text: string): string {
  return text
    .replace(/\$\$([\s\S]+?)\$\$/g, (_m, body: string) => `\n\`\`\`math\n${body.trim()}\n\`\`\`\n`)
    .replace(/\\\[([\s\S]+?)\\\]/g, (_m, body: string) => `\n\`\`\`math\n${body.trim()}\n\`\`\`\n`)
    .replace(/\\\((.+?)\\\)/g, (_m, body: string) => `\`${body}\``)
    .replace(/(^|[^\\$\w])\$([^\s$](?:[^$\n]*[^\s$])?)\$(?!\w)/g, (_m, pre: string, body: string) => `${pre}\`${body}\``)
}

export function tokenize(text: string): Token[] {
  try {
    return Lexer.lex(protectMath(text), LEX_OPTIONS)
  } catch {
    return [{ type: 'paragraph', raw: text, text, tokens: [{ type: 'text', raw: text, text }] } as Tokens.Paragraph]
  }
}

function decode(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

interface Ctx {
  p: Palette
  size: number
  color: string
  onLink: (url: string) => void
  onCopy: (code: string) => void
  reader: boolean
}

function inline(tokens: Token[] | undefined, ctx: Ctx, keyPrefix: string): ReactNode[] {
  if (!tokens) return []
  return tokens.map((t, i) => {
    const key = `${keyPrefix}.${i}`
    switch (t.type) {
      case 'strong':
        return (
          <Text key={key} style={ctx.reader ? styles.readerStrong : styles.strong}>
            {inline((t as Tokens.Strong).tokens, ctx, key)}
          </Text>
        )
      case 'em':
        return (
          <Text key={key} style={styles.em}>
            {inline((t as Tokens.Em).tokens, ctx, key)}
          </Text>
        )
      case 'del':
        return (
          <Text key={key} style={styles.del}>
            {inline((t as Tokens.Del).tokens, ctx, key)}
          </Text>
        )
      case 'codespan':
        return (
          <Text key={key} style={[styles.codespan, { backgroundColor: ctx.p.border, color: ctx.color }]}>
            {decode((t as Tokens.Codespan).text)}
          </Text>
        )
      case 'link': {
        const link = t as Tokens.Link
        return (
          <Text key={key} style={{ color: ctx.p.primary, textDecorationLine: 'underline' }} accessibilityRole="link" onPress={() => ctx.onLink(link.href)}>
            {inline(link.tokens, ctx, key)}
          </Text>
        )
      }
      case 'image': {
        const img = t as Tokens.Image
        // Never fetch remote images from message text; show the alt and the link.
        return (
          <Text key={key} style={{ color: ctx.p.primary }} accessibilityRole="link" onPress={() => ctx.onLink(img.href)}>
            [image{img.text ? `: ${img.text}` : ''}]
          </Text>
        )
      }
      case 'br':
        return <Text key={key}>{'\n'}</Text>
      case 'text': {
        const tt = t as Tokens.Text
        return tt.tokens ? <Text key={key}>{inline(tt.tokens, ctx, key)}</Text> : <Text key={key}>{decode(tt.text)}</Text>
      }
      case 'escape':
      case 'html':
      default:
        return <Text key={key}>{decode((t as { text?: string; raw: string }).text ?? t.raw)}</Text>
    }
  })
}

function CodeBlock({ code, lang, ctx }: { code: string; lang: string; ctx: Ctx }) {
  const math = lang === 'math'
  return (
    <View style={[styles.code, { backgroundColor: ctx.p.bg, borderColor: ctx.p.border }]}>
      <View style={styles.codeHead}>
        <Text style={[type.caption, { color: ctx.p.muted }]}>{math ? 'math' : lang || 'code'}</Text>
        <Pressable
          onPress={() => ctx.onCopy(code)}
          accessibilityRole="button"
          accessibilityLabel={math ? 'Copy math' : 'Copy code'}
          hitSlop={8}
          style={({ pressed }) => [styles.copy, pressed && { opacity: 0.6 }]}
        >
          <Text style={[type.calloutMedium, { color: ctx.p.primary }]}>Copy</Text>
        </Pressable>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator nestedScrollEnabled>
        <Text selectable style={[styles.codeText, { color: ctx.color, fontSize: ctx.size - 2 }]}>
          {code}
        </Text>
      </ScrollView>
    </View>
  )
}

function Table({ token, ctx, k }: { token: Tokens.Table; ctx: Ctx; k: string }) {
  const cell = (c: Tokens.TableCell, j: number, header: boolean) => (
    <View key={j} style={[styles.cell, { borderColor: ctx.p.border }]}>
      <Text style={[{ color: ctx.color, fontSize: ctx.size - 1 }, header && styles.strong]} selectable>
        {inline(c.tokens, ctx, `${k}.${j}`)}
      </Text>
    </View>
  )
  return (
    <ScrollView horizontal nestedScrollEnabled style={styles.block}>
      <View style={[styles.table, { borderColor: ctx.p.border }]}>
        <View style={[styles.tr, { backgroundColor: ctx.p.bg }]}>{token.header.map((c, j) => cell(c, j, true))}</View>
        {token.rows.map((row, r) => (
          <View key={r} style={styles.tr}>
            {row.map((c, j) => cell(c, j, false))}
          </View>
        ))}
      </View>
    </ScrollView>
  )
}

function block(t: Token, ctx: Ctx, key: string): ReactNode {
  const base = ctx.reader ? { ...type.body, color: ctx.color } : { color: ctx.color, fontSize: ctx.size, lineHeight: Math.round(ctx.size * 1.42) }
  const blockStyle = ctx.reader ? styles.readerBlock : styles.block
  switch (t.type) {
    case 'space':
      return null
    case 'heading': {
      const h = t as Tokens.Heading
      if (ctx.reader) {
        return (
          <Text key={key} style={[h.depth <= 1 ? type.title : type.bodyMedium, styles.readerHeading, { color: ctx.color }]} accessibilityRole="header" selectable>
            {inline(h.tokens, ctx, key)}
          </Text>
        )
      }
      const size = h.depth <= 1 ? ctx.size + 6 : h.depth === 2 ? ctx.size + 3 : ctx.size + 1
      return (
        <Text key={key} style={[base, styles.heading, { fontSize: size, lineHeight: Math.round(size * 1.3) }]} accessibilityRole="header" selectable>
          {inline(h.tokens, ctx, key)}
        </Text>
      )
    }
    case 'paragraph':
      return (
        <Text key={key} style={[base, blockStyle]} selectable>
          {inline((t as Tokens.Paragraph).tokens, ctx, key)}
        </Text>
      )
    case 'code': {
      const c = t as Tokens.Code
      return <CodeBlock key={key} code={c.text} lang={c.lang ?? ''} ctx={ctx} />
    }
    case 'blockquote':
      return (
        <View key={key} style={[styles.quote, { borderColor: ctx.p.border }]}>
          {(t as Tokens.Blockquote).tokens.map((child, i) => block(child, { ...ctx, color: ctx.p.muted }, `${key}.${i}`))}
        </View>
      )
    case 'list': {
      const l = t as Tokens.List
      const start = typeof l.start === 'number' ? l.start : 1
      return (
        <View key={key} style={blockStyle}>
          {l.items.map((item, i) => (
            <View key={i} style={styles.li}>
              {item.task ? (
                <View style={[styles.bullet, { height: ctx.size * 1.45, justifyContent: 'center' }]} accessible accessibilityLabel={item.checked ? 'Done' : 'Not done'}>
                  <Icon name={item.checked ? 'squareCheck' : 'square'} size={iconSize.sm} color={ctx.color} />
                </View>
              ) : (
                <Text style={[base, styles.bullet]}>{l.ordered ? `${start + i}.` : '•'}</Text>
              )}
              <View style={{ flex: 1 }}>
                {item.tokens.map((child, j) =>
                  child.type === 'text' ? (
                    <Text key={j} style={base} selectable>
                      {inline((child as Tokens.Text).tokens ?? [child], ctx, `${key}.${i}.${j}`)}
                    </Text>
                  ) : (
                    block(child, ctx, `${key}.${i}.${j}`)
                  )
                )}
              </View>
            </View>
          ))}
        </View>
      )
    }
    case 'table':
      return <Table key={key} token={t as Tokens.Table} ctx={ctx} k={key} />
    case 'hr':
      return <View key={key} style={[styles.hr, { backgroundColor: ctx.p.border }]} />
    case 'text': {
      const tt = t as Tokens.Text
      return (
        <Text key={key} style={[base, blockStyle]} selectable>
          {tt.tokens ? inline(tt.tokens, ctx, key) : decode(tt.text)}
        </Text>
      )
    }
    case 'html':
    default:
      return (
        <Text key={key} style={[base, blockStyle]} selectable>
          {t.raw}
        </Text>
      )
  }
}

export const Markdown = memo(function Markdown({ text, palette, onLink, onCopy, size = 16, color, variant = 'chat' }: MarkdownProps) {
  const tokens = useMemo(() => tokenize(text), [text])
  const reader = variant === 'reader'
  const ctx: Ctx = { p: palette, size: reader ? (type.body.fontSize ?? size) : size, color: color ?? palette.text, onLink, onCopy, reader }
  return <View>{tokens.map((t, i) => block(t, ctx, String(i)))}</View>
})

const styles = StyleSheet.create({
  block: { marginBottom: 8 },
  heading: { fontWeight: '700', marginTop: 4, marginBottom: 6 },
  strong: { fontWeight: '700' },
  readerStrong: { fontFamily: font.medium },
  readerBlock: { marginBottom: space.md },
  readerHeading: { marginTop: space.xs, marginBottom: space.xs },
  em: { fontStyle: 'italic' },
  del: { textDecorationLine: 'line-through' },
  codespan: { fontFamily: font.mono, borderRadius: 4, paddingHorizontal: 3 },
  code: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, marginBottom: 8, overflow: 'hidden' },
  codeHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingLeft: 12 },
  copy: { minHeight: 44, minWidth: 64, alignItems: 'center', justifyContent: 'center' },
  codeText: { fontFamily: font.mono, padding: 12, paddingTop: 0 },
  quote: { borderLeftWidth: 3, paddingLeft: 12, marginBottom: 8 },
  li: { flexDirection: 'row', gap: 8 },
  bullet: { minWidth: 18 },
  table: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 6 },
  tr: { flexDirection: 'row' },
  cell: { borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 8, paddingVertical: 6, minWidth: 80, maxWidth: 260 },
  hr: { height: StyleSheet.hairlineWidth, marginVertical: 12 }
})
