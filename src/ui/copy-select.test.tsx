/**
 * A3.2 (Kuda 2026-10-31: "I can not highlight and copy your responses"): every Markdown text
 * node is selectable, links stay nested Text (no Pressable), and Copy puts the exact reply text
 * on the clipboard. Also the chat's Reconnecting / Tap to retry banner.
 */
import { fireEvent, render, screen } from '@testing-library/react-native'
import * as Clipboard from 'expo-clipboard'

import type { AssistantItem } from '../chat/transcript'
import { TranscriptRow } from './chat'
import { copyText } from './clipboard'
import type { Palette } from './index'
import { LinkBanner, canRetry } from './link-banner'
import { Markdown } from './markdown'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }))

const palette = new Proxy({}, { get: () => '#123456' }) as Palette

const REPLY = [
  '# Heading',
  '',
  'A paragraph with **bold**, `code` and a [link](https://example.com/a).',
  '',
  '- first item',
  '- second item',
  '',
  '> quoted line',
  '',
  '| col a | col b |',
  '|---|---|',
  '| one | two |',
  '',
  '<i>raw html</i>'
].join('\n')

/** The outermost Text that holds `text` (nested Text inherit their root's selectability). */
function rootText(text: string) {
  let node = screen.getByText(text, { exact: false })
  while (node.parent) {
    let up = node.parent
    while (up && (up.type as unknown) !== 'Text') up = up.parent as typeof up
    if (!up) break
    node = up
  }
  return node
}

describe('Markdown: highlight and copy (A3.2)', () => {
  it('marks every block of text selectable: paragraphs, headings, list items, quotes, tables, raw HTML', async () => {
    await render(<Markdown text={REPLY} palette={palette} onLink={jest.fn()} onCopy={jest.fn()} />)
    for (const t of ['Heading', 'A paragraph with', 'first item', 'second item', 'quoted line', 'col a', 'one', 'two', '<i>raw html</i>']) {
      expect({ t, selectable: rootText(t).props.selectable }).toEqual({ t, selectable: true })
    }
  })

  it('links are nested Text inside the selectable paragraph, not Pressables', async () => {
    const onLink = jest.fn()
    await render(<Markdown text={REPLY} palette={palette} onLink={onLink} onCopy={jest.fn()} />)
    const link = screen.getByText('link')
    expect(rootText('link')).toBe(rootText('A paragraph with'))
    expect(rootText('link').props.selectable).toBe(true)
    for (let up = link.parent; up; up = up.parent) expect(up.props.accessibilityRole).not.toBe('button')
    await fireEvent.press(link)
    expect(onLink).toHaveBeenCalledWith('https://example.com/a')
  })
})

describe('Copy reply (A3.2)', () => {
  const item: AssistantItem = { kind: 'assistant', id: 'a1', text: REPLY, reasoning: '', streaming: false } as AssistantItem

  it('copies the exact raw Markdown of the reply to the clipboard and confirms', async () => {
    const copied = jest.fn()
    const h = { onLink: jest.fn(), onCopy: (v: string) => void copyText(v, copied), expandedId: null, onToggle: jest.fn() }
    await render(<TranscriptRow item={item} h={h} />)
    await fireEvent.press(screen.getByLabelText('Copy reply'))
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(REPLY)
    expect(copied).toHaveBeenCalledTimes(1)
  })

  it('has no Copy while the reply is still streaming', async () => {
    const h = { onLink: jest.fn(), onCopy: jest.fn(), expandedId: null, onToggle: jest.fn() }
    await render(<TranscriptRow item={{ ...item, streaming: true }} h={h} />)
    expect(screen.queryByLabelText('Copy reply')).toBeNull()
  })

  it('the row is not one big pressable that could swallow the long-press selection', async () => {
    const h = { onLink: jest.fn(), onCopy: jest.fn(), expandedId: null, onToggle: jest.fn() }
    await render(<TranscriptRow item={item} h={h} />)
    // The only buttons are the small Copy target; the reply text sits under no button.
    expect(screen.getAllByRole('button').map((b) => b.props.accessibilityLabel)).toEqual(['Copy reply'])
    for (let up = screen.getByText('first item').parent; up; up = up.parent) expect(up.props.accessibilityRole).not.toBe('button')
  })
})

describe('Link banner (A3.2)', () => {
  it('says Reconnecting… while coming back, with no retry yet', async () => {
    await render(<LinkBanner status={{ state: 'reconnecting', detail: 'Reconnecting…', attempt: 0 }} onRetry={jest.fn()} />)
    expect(screen.getByText('Reconnecting…')).toBeTruthy()
    expect(screen.queryByText('Tap to retry')).toBeNull()
  })

  it('after a failed attempt it is one Tap to retry target that calls resume', async () => {
    const retry = jest.fn()
    await render(<LinkBanner status={{ state: 'reconnecting', detail: 'Could not reach the backend.', attempt: 1 }} onRetry={retry} />)
    expect(screen.getByText('Could not reach the backend.')).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: /Tap to retry/ }))
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('offers retry when offline or paused, never when revoked or unauthorized', () => {
    expect(canRetry({ state: 'offline', attempt: 4 })).toBe(true)
    expect(canRetry({ state: 'suspended', attempt: 0 })).toBe(true)
    expect(canRetry({ state: 'revoked', attempt: 0 })).toBe(false)
    expect(canRetry({ state: 'unauthorized', attempt: 0 })).toBe(false)
    expect(canRetry({ state: 'connecting', attempt: 0 })).toBe(false)
  })
})
