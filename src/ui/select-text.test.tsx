/**
 * D7c item 1 (Kuda 2026-11-02: "highlighting responses only works one line at a time"): "Select
 * text" opens the whole message as ONE selectable text node, Markdown flattened, MEDIA: tags gone.
 */
import { fireEvent, render, screen } from '@testing-library/react-native'
import { StyleSheet } from 'react-native'
import * as Clipboard from 'expo-clipboard'

import type { AssistantItem, UserItem } from '../chat/transcript'
import { TranscriptRow, type RowHandlers } from './chat'
import { markdownPlain, markdownSegments } from './markdown-plain'
import { SelectTextReader, selectTextSegments } from './select-text'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))

const REPLY = [
  '# Plan',
  '',
  'First paragraph with **bold**, _em_, `code` and a [link](https://example.com/a).',
  '',
  '- one',
  '- two',
  '  - nested',
  '',
  '1. first',
  '2. second',
  '',
  '> quoted',
  '',
  '```ts',
  'const x = 1',
  '```',
  '',
  '| a | b |',
  '|---|---|',
  '| c | d |',
  '',
  'MEDIA:/home/user/.hermes/cache/images/secret-report.png',
  '',
  'Last line.'
].join('\n')

type Json = { type: string; props: Record<string, unknown>; children: (Json | string)[] | null }
/** Host Text nodes with `selectable` in the rendered tree. */
function selectableTexts(node: unknown): number {
  if (!node || typeof node === 'string') return 0
  if (Array.isArray(node)) return node.reduce((n: number, c) => n + selectableTexts(c), 0)
  const j = node as Json
  return (j.type === 'Text' && j.props.selectable ? 1 : 0) + selectableTexts(j.children)
}

function handlers(over: Partial<RowHandlers> = {}): RowHandlers {
  return { onLink: jest.fn(), onCopy: jest.fn(), expandedId: null, onToggle: jest.fn(), ...over }
}

describe('markdownPlain (the flattened message)', () => {
  it('drops Markdown syntax, keeps code text verbatim and the reading order', () => {
    const plain = markdownPlain(REPLY.replace(/MEDIA:\S+/, ''))
    expect(plain).toBe(
      [
        'Plan',
        '',
        'First paragraph with bold, em, code and a link.',
        '',
        '• one',
        '• two',
        '  • nested',
        '',
        '1. first',
        '2. second',
        '',
        'quoted',
        '',
        'const x = 1',
        '',
        'a\tb',
        'c\td',
        '',
        'Last line.'
      ].join('\n')
    )
    for (const syntax of ['**', '# ', '](', '```', '> ', '|---']) expect(plain).not.toContain(syntax)
  })

  it('marks code (spans and blocks) as mono segments', () => {
    const mono = markdownSegments('Run `npm ci` then:\n\n```\nbin/ci\n```').filter((x) => x.mono)
    expect(mono.map((x) => x.text)).toEqual(['npm ci', 'bin/ci'])
  })

  it('keeps task markers as plain text, not glyphs', () => {
    expect(markdownPlain('- [x] done\n- [ ] todo')).toBe('[x] done\n[ ] todo')
  })
})

describe('SelectTextReader', () => {
  it('renders the whole message in one selectable Text node', async () => {
    await render(<SelectTextReader target={{ text: REPLY, markdown: true }} onClose={jest.fn()} />)
    const body = screen.getByTestId('select-text-body')
    expect(body.props.selectable).toBe(true)
    // Every block lives inside that one node: no sibling Text holds any of it.
    for (const part of ['Plan', 'First paragraph with bold', 'nested', 'quoted', 'const x = 1', 'Last line.']) {
      let node = screen.getByText(part, { exact: false })
      while (node !== body && node.parent) node = node.parent
      expect({ part, inside: node === body }).toEqual({ part, inside: true })
    }
    expect(selectableTexts(screen.toJSON())).toBe(1)
  })

  it('never shows a MEDIA: tag or its path (SR-MC-1), on screen or in Copy all', async () => {
    await render(<SelectTextReader target={{ text: REPLY, markdown: true }} onClose={jest.fn()} />)
    const plain = selectTextSegments({ text: REPLY, markdown: true })
      .map((x) => x.text)
      .join('')
    expect(plain).not.toMatch(/MEDIA|secret-report|\.hermes/)
    expect(screen.queryByText(/MEDIA:|secret-report/)).toBeNull()
    await fireEvent.press(screen.getByTestId('select-text-copy'))
    const copied = (Clipboard.setStringAsync as jest.Mock).mock.lastCall?.[0] as string
    expect(copied).toBe(plain)
    expect(copied).not.toMatch(/MEDIA|secret-report/)
    expect(await screen.findByText('Copied')).toBeTruthy()
  })

  it('a user message is shown as typed (no Markdown pass)', async () => {
    await render(<SelectTextReader target={{ text: '**not bold** for me', markdown: false }} onClose={jest.fn()} />)
    expect(screen.getByTestId('select-text-body').props.children).toEqual(['**not bold** for me'])
  })

  it('is labelled: the title, the close and Copy all buttons, the text surface', async () => {
    const onClose = jest.fn()
    await render(<SelectTextReader target={{ text: 'Hello\n\nWorld', markdown: true }} onClose={onClose} />)
    expect(screen.getByText('Select text')).toBeTruthy()
    expect(screen.getByLabelText('Copy all')).toBeTruthy()
    expect(screen.getByTestId('select-text-body').props.accessibilityLabel).toBe('Message text. Hello\n\nWorld')
    await fireEvent.press(screen.getByLabelText('Close'))
    expect(onClose).toHaveBeenCalled()
  })

  it('is closed when there is no target', async () => {
    await render(<SelectTextReader target={null} onClose={jest.fn()} />)
    expect(screen.queryByTestId('select-text-body')).toBeNull()
  })
})

describe('chat rows: the entry points', () => {
  const reply: AssistantItem = { kind: 'assistant', id: 'a1', text: 'Hello **there**\n\nMEDIA:/tmp/x.png', reasoning: '', streaming: false } as AssistantItem
  const mine: UserItem = { kind: 'user', id: 'u1', text: 'my own message' } as UserItem

  it('a finished reply has Select text next to Copy; it opens the reader with the stripped reply', async () => {
    const onSelectText = jest.fn()
    await render(<TranscriptRow item={reply} h={handlers({ onSelectText })} />)
    expect(screen.getByLabelText('Copy reply')).toBeTruthy()
    await fireEvent.press(screen.getByLabelText('Select text'))
    expect(onSelectText).toHaveBeenCalledWith({ text: 'Hello **there**', markdown: true })
  })

  it('no Select text while the reply streams', async () => {
    await render(<TranscriptRow item={{ ...reply, streaming: true }} h={handlers({ onSelectText: jest.fn() })} />)
    expect(screen.queryByLabelText('Select text')).toBeNull()
  })

  it('per-block selection in the reply is unchanged', async () => {
    await render(<TranscriptRow item={reply} h={handlers({ onSelectText: jest.fn() })} />)
    let node = screen.getByText('there')
    while (node.parent && (node.parent.type as unknown) === 'Text') node = node.parent
    expect(node.props.selectable).toBe(true)
  })

  it('long-press on the user bubble opens its menu (and the accessibility action does too)', async () => {
    const onUserMessage = jest.fn()
    await render(<TranscriptRow item={mine} h={handlers({ onUserMessage })} />)
    const bubble = screen.getByTestId('user-bubble')
    await fireEvent(bubble, 'longPress')
    expect(onUserMessage).toHaveBeenCalledWith('my own message')
    await fireEvent(bubble, 'accessibilityAction', { nativeEvent: { actionName: 'longpress' } })
    expect(onUserMessage).toHaveBeenCalledTimes(2)
    expect(bubble.props.accessibilityHint).toBe('Long-press to copy or select text')
  })

  it('without a menu handler the user bubble stays natively selectable (as before)', async () => {
    await render(<TranscriptRow item={mine} h={handlers()} />)
    expect(screen.queryByTestId('user-bubble')).toBeNull()
    expect(screen.getByText('my own message').props.selectable).toBe(true)
  })
})

describe('Select text header circles (D8 AC-C23)', () => {
  it('close and copy share one float surface, size and shadow, and neither has an outline ring', async () => {
    await render(<SelectTextReader target={{ text: 'Hello', markdown: false }} onClose={jest.fn()} />)
    const styleOf = (id: string) => {
      const raw = screen.getByTestId(id).props.style
      return StyleSheet.flatten(typeof raw === 'function' ? raw({ pressed: false }) : raw)
    }
    const close = styleOf('header-leading')
    const copy = styleOf('select-text-copy')
    expect(copy).toEqual(close)
    for (const st of [close, copy]) {
      expect(st.borderWidth ?? 0).toBe(0)
      expect(st.borderColor).toBeUndefined()
      expect(st.outlineWidth ?? 0).toBe(0)
      expect(st.backgroundColor).toBeTruthy()
    }
  })
})
