/**
 * D3b media components (src/ui/media.tsx): the AC-M2 grid and "+N", AC-M15 states (each with its
 * own text), AC-M22 labels, AC-M10 progress and Cancel, user-side alignment (AC-M17), audio bar
 * controls, and no `MEDIA:` tag or path ever on screen (AC-M1, SR-MC-1).
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { StyleSheet } from 'react-native'

import type { DisplayRow } from '../chat/display'
import type { LocalMedia } from '../media/model'
import { AudioCoordinator } from '../media/playback'
import type { MediaController, MediaStatus } from '../media/runtime'
import type { MediaItem, MediaItemAvailable } from '../media/wire'
import { ChatRow, type RowHandlers } from './chat'
import { MediaGroup, stateText } from './media'
import { size, ThemeScope } from './theme'

const PATH = '/home/user/.hermes/cache/images/render.png'
const MiB = 1024 * 1024

function item(n: number, over: Partial<MediaItemAvailable> = {}): MediaItemAvailable {
  return {
    id: `med_${String(n).padStart(22, 'A')}`,
    available: true,
    kind: 'image',
    mime: 'image/png',
    name: `shot-${n}.png`,
    size: 412 * 1024,
    etag: `"m1-${n.toString(16).padStart(32, '0')}"`,
    expiresAt: 1_900_000_000,
    createdAt: 1,
    message: { uid: '', rowId: 4, index: 3 },
    ordinal: n,
    ...over
  }
}

/** A stand-in controller: states set by the test, calls recorded. */
class FakeController {
  states = new Map<string, MediaStatus>()
  listeners = new Set<() => void>()
  version = 0
  calls: string[] = []
  fetchResult: unknown = { kind: 'image' }
  subscribe(fn: () => void) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  get snapshot() {
    return this.version
  }
  statusOf(key: string): MediaStatus {
    return this.states.get(key) ?? { state: 'idle' }
  }
  set(key: string, s: MediaStatus) {
    this.states.set(key, s)
    this.version++
    for (const fn of this.listeners) fn()
  }
  async see(key: string) {
    this.calls.push(`see ${key}`)
  }
  async fetch(key: string) {
    this.calls.push(`fetch ${key}`)
    return this.fetchResult
  }
  cancel(key: string) {
    this.calls.push(`cancel ${key}`)
  }
  async retry(key: string) {
    this.calls.push(`retry ${key}`)
    return null
  }
  async bytes() {
    return null
  }
}

const fake = () => new FakeController()
const asCtl = (c: FakeController) => c as unknown as MediaController
const key = (m: MediaItem) => `${m.message.rowId}:${m.ordinal}`
const READY = (over: Partial<Extract<MediaStatus, { state: 'ready' }>> = {}): MediaStatus => ({
  state: 'ready',
  meta: { kind: 'image', mime: 'image/png', size: 10, chunks: 1, createdAt: 0, lastUsed: 0, width: 640, height: 480 },
  preview: { uri: 'data:image/png;base64,AAAA', width: 640, height: 480 },
  ...over
})

function group(media: (MediaItem | LocalMedia)[], c: FakeController | null = fake(), extra: Partial<Parameters<typeof MediaGroup>[0]> = {}) {
  return <MediaGroup media={media} side="agent" sender="Linus" backendLabel="agentbox" controller={c ? asCtl(c) : null} {...extra} />
}

const texts = () => JSON.stringify(screen.toJSON())

describe('MediaGroup grid (AC-M2, AC-M22)', () => {
  it('one image is a single tile at its aspect ratio once its preview is ready', async () => {
    const c = fake()
    const m = item(0)
    c.states.set(key(m), READY())
    await render(group([m], c))
    const tile = screen.getByTestId(`media-tile-${key(m)}`)
    expect(tile.props.accessibilityLabel).toBe('Image, shot-0.png, from Linus')
    expect(texts()).toContain('data:image/png;base64,AAAA')
    expect(c.calls).toContain(`see ${key(m)}`)
  })

  it('2–4 images are a grid; 7 show 3 tiles plus a dimmed 4th "+4" read as "4 more images"', async () => {
    const seven = Array.from({ length: 7 }, (_, i) => item(i))
    await render(group(seven))
    expect(screen.getByTestId('media-grid')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Image 1 of 7, shot-0.png, from Linus' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Image 3 of 7, shot-2.png, from Linus' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '4 more images' })).toBeTruthy()
    expect(screen.getByText('+4')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /shot-4\.png/ })).toBeNull()
  })

  it('4 images are 4 tiles, no "+N"; labels carry the position', async () => {
    await render(group([0, 1, 2, 3].map((i) => item(i))))
    expect(screen.getAllByRole('button', { name: /^Image \d of 4, shot-\d\.png, from Linus$/ })).toHaveLength(4)
    expect(screen.queryByText(/^\+\d/)).toBeNull()
  })

  it('videos sit in the same grid with a play mark when ready (AC-M3)', async () => {
    const c = fake()
    const v = item(1, { kind: 'video', mime: 'video/mp4', name: 'demo.mp4' })
    c.states.set(key(v), READY({ preview: undefined }))
    await render(group([item(0), v], c))
    expect(screen.getByLabelText('Video 2 of 2, demo.mp4, from Linus')).toBeTruthy()
    expect(screen.getByTestId(`media-tile-${key(v)}`).props.accessibilityValue).toEqual({ text: 'Ready' })
  })
})

describe('AC-M15 states', () => {
  const backend = 'agentbox'
  const m = item(0, { size: 3 * MiB })

  it('each state has its own text and icon, none looks like another', () => {
    const states: MediaStatus[] = [
      { state: 'idle' },
      { state: 'gone' },
      { state: 'too_big', size: 30 * MiB, cap: 25 * MiB },
      { state: 'unsupported' },
      { state: 'offline' },
      { state: 'failed', reason: "Couldn't download the file." }
    ]
    const lines = states.map((s) => stateText(s, m, backend))
    expect(lines.map((l) => l?.text)).toEqual([
      'Image · 3 MB · Tap to load',
      "The agent's file is no longer on agentbox.",
      '30 MB is too big to open on the phone (limit 25 MB).',
      "Can't preview this type",
      "You're offline. This file isn't saved on this phone.",
      "Couldn't download the file."
    ])
    expect(new Set(lines.map((l) => l?.icon)).size).toBe(states.length)
    expect(stateText({ state: 'checking' }, m, backend)).toBeNull()
  })

  it('Loading is a skeleton; Gone and Too big have no action; Offline and Failed have Retry', async () => {
    const c = fake()
    const items = [item(0), item(1), item(2), item(3)]
    c.states.set(key(items[0]), { state: 'checking' })
    c.states.set(key(items[1]), { state: 'gone' })
    c.states.set(key(items[2]), { state: 'offline' })
    c.states.set(key(items[3]), { state: 'failed', reason: 'Nope.' })
    await render(group(items, c))
    expect(screen.getByTestId('media-skeleton')).toBeTruthy()
    expect(screen.getByTestId(`media-tile-${key(items[0])}`).props.accessibilityValue).toEqual({ text: 'Loading' })
    const gone = screen.getByTestId(`media-tile-${key(items[1])}`)
    expect(gone.props.accessibilityRole).toBe('image')
    expect(screen.getByText("The agent's file is no longer on agentbox.")).toBeTruthy()
    expect(screen.getByText("You're offline. This file isn't saved on this phone.")).toBeTruthy()
    const retries = screen.getAllByRole('button', { name: 'Retry' })
    expect(retries).toHaveLength(2)
    for (const r of retries) expect(StyleSheet.flatten(r.props.style).minHeight).toBeGreaterThanOrEqual(size.tap)
    await fireEvent.press(retries[0])
    expect(c.calls).toContain(`retry ${key(items[2])}`)
  })

  it('downloads over 1 MB show bytes of total and Cancel; under 1 MB only a loading line', async () => {
    const c = fake()
    const big = item(0, { size: 3 * MiB })
    const small = item(1, { size: 200 * 1024 })
    c.states.set(key(big), { state: 'downloading', received: 1.5 * MiB, total: 3 * MiB })
    c.states.set(key(small), { state: 'downloading', received: 10, total: 200 * 1024 })
    await render(group([big, small], c))
    expect(screen.getByText('1.5 MB of 3 MB')).toBeTruthy()
    expect(screen.getByRole('progressbar', { name: 'Downloading shot-0.png' }).props.accessibilityValue).toMatchObject({ now: 1.5 * MiB, max: 3 * MiB })
    expect(screen.getByText('Loading…')).toBeTruthy()
    const cancel = screen.getAllByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveLength(1)
    expect(StyleSheet.flatten(cancel[0].props.style).minHeight).toBeGreaterThanOrEqual(size.tap)
    await fireEvent.press(cancel[0])
    expect(c.calls).toContain(`cancel ${key(big)}`)
  })

  it('a not-downloaded tile fetches on tap, then opens the viewer; Ready opens it at once (AC-M10)', async () => {
    const c = fake()
    const onOpen = jest.fn()
    const a = item(0)
    const b = item(1)
    c.states.set(key(b), READY())
    await render(group([a, b], c, { onOpen }))
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Image 1 of 2, shot-0.png, from Linus' }))
    })
    expect(c.calls).toContain(`fetch ${key(a)}`)
    expect(onOpen).toHaveBeenCalledWith(a, key(a))
    await fireEvent.press(screen.getByRole('button', { name: 'Image 2 of 2, shot-1.png, from Linus' }))
    expect(onOpen).toHaveBeenLastCalledWith(b, key(b))
  })

  it('a message whose files are all gone shows one Gone card per file (AC-M16)', async () => {
    const gone = (n: number): MediaItem => ({ id: null, available: false, reason: 'unavailable', kind: 'file', name: `r${n}.zip`, createdAt: 1, message: { uid: '', rowId: 9, index: 8 }, ordinal: n })
    await render(group([gone(0), gone(1)], null))
    expect(screen.getAllByText("The agent's file is no longer on agentbox.")).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
  })
})

describe('cards (AC-M5, AC-M6)', () => {
  it('PDF card: page 1, name, page count and size; tap opens', async () => {
    const c = fake()
    const onOpen = jest.fn()
    const pdf = item(0, { kind: 'pdf', mime: 'application/pdf', name: 'report.pdf', size: 412 * 1024 })
    c.states.set(key(pdf), READY({ preview: { uri: 'data:image/png;base64,UA==', width: 720, height: 1018, pageCount: 3 } }))
    await render(group([pdf], c, { onOpen }))
    expect(screen.getByText('PDF · 3 pages · 412 KB')).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: 'PDF, report.pdf, from Linus' }))
    expect(onOpen).toHaveBeenCalledWith(pdf, key(pdf))
  })

  it('file card: type label and size with Open; unsupported says so and still opens (Share/Save)', async () => {
    const c = fake()
    const onOpen = jest.fn()
    const doc = item(0, { kind: 'file', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', name: 'plan.docx', size: 12 * 1024 })
    const svg = item(1, { kind: 'file', mime: 'text/plain; charset=utf-8', name: 'logo.txt', size: 900 })
    c.states.set(key(svg), { state: 'unsupported' })
    await render(group([doc, svg], c, { onOpen }))
    expect(screen.getByText('Word document · 12 KB')).toBeTruthy()
    expect(screen.getByText("Text · 900 B · Can't preview this type")).toBeTruthy()
    const open = screen.getAllByRole('button', { name: 'Open' })
    expect(open).toHaveLength(2)
    for (const o of open) expect(StyleSheet.flatten(o.props.style).minHeight).toBeGreaterThanOrEqual(size.tap)
    await fireEvent.press(open[0])
    expect(onOpen).toHaveBeenCalledWith(doc, key(doc))
  })
})

describe('AudioBar (AC-M4)', () => {
  it('downloads on first play, plays one at a time, and names its controls', async () => {
    const c = fake()
    c.fetchResult = { kind: 'audio' }
    const players: { uri: string; playing: boolean }[] = []
    const audio = new AudioCoordinator({
      create: (uri) => {
        const p = { uri, playing: false, play: () => (p.playing = true), pause: () => (p.playing = false), seekTo: () => undefined, remove: () => undefined, addListener: () => ({ remove: () => undefined }) }
        players.push(p)
        return p
      }
    })
    const a = item(0, { kind: 'audio', mime: 'audio/mpeg', name: 'brief.mp3' })
    const b = item(1, { kind: 'audio', mime: 'audio/mpeg', name: 'note.mp3' })
    const openAudio = jest.fn(async (_m: unknown, k: string) => ({ uri: `file:///cache/hq-view/${k}/file.mp3`, release: () => undefined }))
    await render(group([a, b], c, { audio, openAudio }))
    expect(screen.getByLabelText('Audio 1 of 2, brief.mp3, from Linus')).toBeTruthy()
    const scrub = screen.getByLabelText('Position in brief.mp3')
    expect(scrub.props.accessibilityRole).toBe('adjustable')
    expect(scrub.props.accessibilityActions.map((x: { name: string }) => x.name)).toEqual(['increment', 'decrement'])
    expect(StyleSheet.flatten(scrub.props.style).minHeight).toBeGreaterThanOrEqual(size.tap)
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Play brief.mp3' }))
    })
    expect(c.calls).toContain(`fetch ${key(a)}`)
    expect(audio.current).toBe(key(a))
    expect(screen.getByRole('button', { name: 'Pause brief.mp3' })).toBeTruthy()
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Play note.mp3' }))
    })
    expect(audio.current).toBe(key(b))
    expect(players[0].playing).toBe(false)
    expect(screen.getByRole('button', { name: 'Play brief.mp3' })).toBeTruthy()
  })

  it('a gone audio item is a Gone card with no play control', async () => {
    const g: MediaItem = { id: null, available: false, reason: 'unavailable', kind: 'audio', name: 'old.mp3', createdAt: 1, message: { uid: '', rowId: 9, index: 8 }, ordinal: 0 }
    await render(group([g], null))
    expect(screen.getByText("The agent's file is no longer on agentbox.")).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Play/ })).toBeNull()
  })
})

describe('both directions and safety (AC-M17, AC-M1, SR-MC-1)', () => {
  it("the user's own attachments use the same tiles, on the user's side", async () => {
    const local: LocalMedia = { local: true, key: 'a1', kind: 'image', name: 'cat.jpg', size: 2048, mime: 'image/jpeg', uri: 'file:///data/cache/att/cat.jpg', width: 300, height: 200 }
    await render(<MediaGroup media={[local]} side="user" sender="You" backendLabel="agentbox" />)
    expect(StyleSheet.flatten(screen.getByTestId('media-group-user').props.style).alignSelf).toBe('flex-end')
    expect(screen.getByLabelText('Image, cat.jpg, from You')).toBeTruthy()
  })

  it('a reply with MEDIA: tags renders its text and tiles with no tag and no path, light and dark', async () => {
    for (const scheme of ['light', 'dark'] as const) {
      const c = fake()
      const m = item(0, { name: 'render.png', message: { uid: '', rowId: 4, index: 3 } })
      c.states.set(key(m), READY())
      const row: DisplayRow = { kind: 'assistant', id: 'r4', item: { kind: 'assistant', id: 'r4', text: `Here it is:\nMEDIA:${PATH}\nDone.`, reasoning: '', streaming: false }, media: [m] }
      const h: RowHandlers = {
        onLink: jest.fn(),
        onCopy: jest.fn(),
        expandedId: null,
        onToggle: jest.fn(),
        renderMedia: (media, side) => <MediaGroup media={media} side={side} sender="Linus" backendLabel="agentbox" controller={asCtl(c)} />
      }
      const view = await render(
        <ThemeScope scheme={scheme}>
          <ChatRow row={row} h={h} />
        </ThemeScope>
      )
      const json = texts()
      expect(json).not.toContain('MEDIA:')
      expect(json).not.toContain('/home/')
      expect(json).not.toContain('.hermes')
      expect(screen.getByLabelText('Image, render.png, from Linus')).toBeTruthy()
      await fireEvent.press(screen.getByTestId('copy-reply'))
      expect((h.onCopy as jest.Mock).mock.calls[0][0]).not.toMatch(/MEDIA:|\/home\//)
      await view.unmount()
    }
  })

  it('reasoning and an opened tool result show no MEDIA: tag or path, and Copy result has none (Anton D3 N-1)', async () => {
    const tag = `MEDIA:${PATH}`
    const row: DisplayRow = { kind: 'assistant', id: 'r5', item: { kind: 'assistant', id: 'r5', text: 'Done.', reasoning: `I will send it.\n${tag}\nok`, streaming: false }, media: [] }
    const tools: DisplayRow = {
      kind: 'activity',
      id: 'g1',
      tools: [{ kind: 'tool', id: 't1', name: 'text_to_speech', summary: 'brief', status: 'done', result: `{"ok": true}\n${tag}\n[[audio_as_voice]]`, durationS: 2 }]
    }
    const h: RowHandlers = { onLink: jest.fn(), onCopy: jest.fn(), expandedId: 'r5:r', onToggle: jest.fn(), openGroups: new Set(['g1']), onToggleGroup: jest.fn() }
    const view = await render(
      <ThemeScope scheme="light">
        <ChatRow row={row} h={h} />
      </ThemeScope>
    )
    expect(texts()).toContain('I will send it.')
    expect(texts()).not.toContain('MEDIA:')
    expect(texts()).not.toContain('/home/')
    await view.unmount()
    const view2 = await render(
      <ThemeScope scheme="light">
        <ChatRow row={tools} h={{ ...h, expandedId: 't1' }} />
      </ThemeScope>
    )
    expect(texts()).toContain('{\\"ok\\": true}')
    expect(texts()).not.toContain('MEDIA:')
    expect(texts()).not.toContain('/home/')
    await fireEvent.press(screen.getByRole('button', { name: 'Copy result' }))
    expect((h.onCopy as jest.Mock).mock.calls.at(-1)[0]).not.toMatch(/MEDIA:|\/home\//)
    await view2.unmount()
  })
})

describe('SR-MC-3 at the UI (Anton D3 B-1)', () => {
  it('an image over the decode limits is a card with the reason: no Image is mounted, and a tap still opens the viewer (Share/Save)', async () => {
    const c = fake()
    const m = item(0, { name: 'huge.png' })
    c.states.set(key(m), { state: 'unsupported', reason: 'Too large to show on the phone', meta: { kind: 'image', mime: 'image/png', size: 10, chunks: 1, createdAt: 0, lastUsed: 0, width: 20000, height: 20000, frames: 1 } })
    const onOpen = jest.fn()
    await render(<MediaGroup media={[m]} side="agent" sender="Linus" backendLabel="agentbox" controller={asCtl(c)} onOpen={onOpen} />)
    expect(screen.getByText('Too large to show on the phone')).toBeTruthy()
    expect(screen.queryByTestId(`media-image-${key(m)}`)).toBeNull()
    expect(texts()).not.toContain('data:')
    await fireEvent.press(screen.getByTestId(`media-tile-${key(m)}`))
    expect(onOpen).toHaveBeenCalledWith(m, key(m))
  })

  it('a ready preview decodes at the tile size (resizeMethod resize)', async () => {
    const c = fake()
    const m = item(0)
    c.states.set(key(m), READY())
    await render(<MediaGroup media={[m]} side="agent" sender="Linus" backendLabel="agentbox" controller={asCtl(c)} />)
    expect(screen.getByTestId(`media-image-${key(m)}`).props.resizeMethod).toBe('resize')
  })
})

