/**
 * D3c media viewer (src/media/viewer.ts + src/ui/media-viewer.tsx): "n of N", prev/next and swipe
 * bounds, double-tap zoom maths, the SR-MC-7 notice before any Share or Save, the save fallback on
 * old Android, Go to message, the AC-M15 states with Load / Cancel / Retry, video through
 * expo-video from a released hq-view copy, PDF pages, and no path or `MEDIA:` tag on screen.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native'

import { bytesText } from './model'

import type { LocalMedia } from './model'
import type { MediaController, MediaStatus } from './runtime'
import {
  clampPan,
  clampZoom,
  closeViewer,
  doubleTapZoom,
  exportMedia,
  MAX_ZOOM,
  openViewer,
  positionText,
  requestGoTo,
  saveTargetFor,
  takeGoTo,
  viewerSession,
  type ExportDeps,
  type ViewerEntry
} from './viewer'
import type { MediaItemAvailable } from './wire'
import { MAX_PDF_PAGES, viewerPageCount } from './viewer'
import { mediaAppState, onMediaResumed } from './sweeps'
import { createScreenSecurity } from '../platform/screen-security'
import { MediaViewer, type MediaViewerProps } from '../ui/media-viewer'

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})

const PATH = '/home/user/.hermes/cache/images/render.png'

function item(n: number, over: Partial<MediaItemAvailable> = {}): MediaItemAvailable {
  return {
    id: `med_${String(n).padStart(22, 'A')}`,
    available: true,
    kind: 'image',
    mime: 'image/png',
    name: `shot-${n}.png`,
    size: 412 * 1024,
    etag: `"m1-${n}"`,
    expiresAt: 1_900_000_000,
    createdAt: 1,
    message: { uid: '', rowId: 10 + n, index: n },
    ordinal: 0,
    ...over
  }
}

const local: LocalMedia = { local: true, key: 'a1', kind: 'image', name: 'cat.jpg', size: 2048, mime: 'image/jpeg', uri: 'file:///cache/att/cat.jpg' }

class FakeController {
  states = new Map<string, MediaStatus>()
  listeners = new Set<() => void>()
  version = 0
  calls: string[] = []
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
  async see() {}
  async fetch(key: string) {
    this.calls.push(`fetch ${key}`)
    return null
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

const META = { kind: 'image' as const, mime: 'image/png', size: 1, chunks: 1, createdAt: 1, lastUsed: 1 }
const READY: MediaStatus = { state: 'ready', meta: META }

function deps(over: Partial<ExportDeps> = {}): ExportDeps & { log: string[] } {
  const log: string[] = []
  return {
    log,
    leaves: { needsNotice: async () => false },
    bytes: async () => ({ bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' }),
    writeShare: (_b, name) => {
      log.push(`write ${name}`)
      return { uri: 'file:///cache/hq-share/x/shot.png', name }
    },
    share: async (_u, mime) => {
      log.push(`share ${mime}`)
    },
    save: async (_u, name, _m, target) => {
      log.push(`save ${name} ${target}`)
      return 'content://media/1'
    },
    available: () => true,
    canSaveDirect: () => true,
    ...over
  }
}

describe('viewer model', () => {
  it('reads "n of N", and nothing for one file', () => {
    expect(positionText(2, 12)).toBe('3 of 12')
    expect(positionText(0, 1)).toBe('')
  })

  it('zooms between 1x and 4x; double tap toggles 1x and 2.5x', () => {
    expect(clampZoom(0.3)).toBe(1)
    expect(clampZoom(9)).toBe(MAX_ZOOM)
    expect(clampZoom(Number.NaN)).toBe(1)
    expect(doubleTapZoom(1)).toBe(2.5)
    expect(doubleTapZoom(2.5)).toBe(1)
    expect(doubleTapZoom(3.7)).toBe(1)
  })

  it('never pans a zoomed page past its edge, and not at all at 1x', () => {
    expect(clampPan(500, 2, 400)).toBe(200)
    expect(clampPan(-500, 2, 400)).toBe(-200)
    expect(clampPan(40, 1, 400)).toBe(0)
  })

  it('saves each kind to its collection', () => {
    expect(saveTargetFor({ kind: 'image' })).toBe('pictures')
    expect(saveTargetFor({ kind: 'video' })).toBe('movies')
    expect(saveTargetFor({ kind: 'audio' })).toBe('music')
    expect(saveTargetFor({ kind: 'pdf' })).toBe('downloads')
    expect(saveTargetFor({ kind: 'file' })).toBe('downloads')
  })

  it('keeps the hand-off for its own chat only, and drops it on close', () => {
    const entries: ViewerEntry[] = [{ media: item(1), anchorId: 'r11' }]
    openViewer({ backendId: 'b1', storedId: 's1', profile: 'linus', sender: 'Linus', entries, start: 5 })
    expect(viewerSession('b1', 's2')).toBeNull()
    expect(viewerSession('b1', 's1')?.start).toBe(0)
    closeViewer()
    expect(viewerSession('b1', 's1')).toBeNull()
  })

  it('Go to message is taken once, by the same chat', () => {
    requestGoTo('b1', 's1', 'r11')
    expect(takeGoTo('b1', 'other')).toBeNull()
    expect(takeGoTo('b1', 's1')).toBe('r11')
    expect(takeGoTo('b1', 's1')).toBeNull()
  })
})

describe('exportMedia (SR-MC-7)', () => {
  it('asks for the notice first and copies nothing out until it is acknowledged', async () => {
    const d = deps({ leaves: { needsNotice: async () => true } })
    expect(await exportMedia('share', item(1), 'b1', d)).toEqual({ kind: 'notice' })
    expect(d.log).toEqual([])
    expect(await exportMedia('share', item(1), 'b1', d, true)).toEqual({ kind: 'shared' })
    expect(d.log).toEqual(['write shot-1.png', 'share image/png'])
  })

  it('saves to the kind collection, and to the share sheet before Android 10', async () => {
    const d = deps()
    expect(await exportMedia('save', item(1, { kind: 'video', name: 'clip.mp4' }), 'b1', d)).toEqual({ kind: 'saved', text: 'Saved to Movies' })
    expect(d.log).toEqual(['write clip.mp4', 'save clip.mp4 movies'])
    const old = deps({ canSaveDirect: () => false })
    expect(await exportMedia('save', item(1), 'b1', old)).toEqual({ kind: 'shared' })
    expect(old.log).toEqual(['write shot-1.png', 'share image/png'])
  })

  it('says so when the file is not on the phone, the platform has no share, or it fails', async () => {
    expect(await exportMedia('share', item(1), 'b1', deps({ bytes: async () => null }))).toEqual({ kind: 'error', text: "This file isn't on this phone. Load it first." })
    expect(await exportMedia('save', item(1), 'b1', deps({ available: () => false }))).toEqual({ kind: 'error', text: "Saving isn't available on this phone." })
    const boom = deps({
      share: async () => {
        throw new Error(PATH)
      }
    })
    const out = await exportMedia('share', item(1), 'b1', boom)
    expect(out).toEqual({ kind: 'error', text: "Couldn't share the file." })
  })
})

async function viewer(over: Partial<MediaViewerProps> & { ctl?: FakeController } = {}) {
  const ctl = over.ctl ?? new FakeController()
  const props: MediaViewerProps = {
    entries: [
      { media: item(1), anchorId: 'r11' },
      { media: item(2), anchorId: 'r12' },
      { media: local, anchorId: 'u1' }
    ],
    start: 0,
    backendId: 'b1',
    backendLabel: 'agentbox',
    senderOf: (m) => ('local' in m ? 'You' : 'Linus'),
    controller: ctl as unknown as MediaController,
    onClose: jest.fn(),
    onGoTo: jest.fn(),
    exportDeps: deps(),
    leaves: { acknowledge: jest.fn(async () => undefined) },
    imageUri: jest.fn(async () => 'data:image/png;base64,AAAA'),
    pdfPage: jest.fn(async (_m, _k, page: number) => ({ uri: `data:image/png;base64,P${page}`, width: 100, height: 141, pageCount: 3 })),
    openPlayable: jest.fn(async () => ({ uri: 'file:///cache/hq-view/v/clip.mp4', release: jest.fn() })),
    ...over
  }
  const view = await render(<MediaViewer {...props} />)
  return { props, ctl, view }
}

function shownText(): string {
  return JSON.stringify(screen.toJSON())
}

describe('MediaViewer', () => {
  it('shows "n of N", moves with prev/next within bounds, and Go to message names the row', async () => {
    const ctl = new FakeController()
    ctl.states.set('11:0', READY)
    ctl.states.set('12:0', READY)
    const { props } = await viewer({ ctl })
    await waitFor(() => expect(screen.getByTestId('viewer-image')).toBeTruthy())
    expect(screen.getByText('1 of 3')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Previous file' })).toBeDisabled()
    await fireEvent.press(screen.getByRole('button', { name: 'Next file' }))
    expect(screen.getByText('2 of 3')).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: 'Next file' }))
    expect(screen.getByText('3 of 3')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Next file' })).toBeDisabled()
    await fireEvent.press(screen.getByRole('button', { name: 'Go to message' }))
    expect(props.onGoTo).toHaveBeenCalledWith('u1')
    await fireEvent.press(screen.getByRole('button', { name: 'Close viewer' }))
    expect(props.onClose).toHaveBeenCalled()
    await act(async () => undefined)
  })

  it('a file not on the phone shows its size and Load; downloading shows bytes and Cancel; failed has Retry', async () => {
    const { ctl } = await viewer()
    expect(screen.getByText('Image · 412 KB')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Share' })).toBeDisabled()
    await fireEvent.press(screen.getByRole('button', { name: 'Load' }))
    expect(ctl.calls).toContain('fetch 11:0')
    await act(async () => ctl.set('11:0', { state: 'downloading', received: 2 * 1024 * 1024, total: 5 * 1024 * 1024 }))
    expect(screen.getByText(`${bytesText(2 * 1024 * 1024)} of ${bytesText(5 * 1024 * 1024)}`)).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }))
    expect(ctl.calls).toContain('cancel 11:0')
    await act(async () => ctl.set('11:0', { state: 'failed', reason: "Couldn't download the file." }))
    await fireEvent.press(screen.getByRole('button', { name: 'Retry' }))
    expect(ctl.calls).toContain('retry 11:0')
    await act(async () => ctl.set('11:0', { state: 'gone' }))
    expect(screen.getByText("The agent's file is no longer on agentbox.")).toBeTruthy()
    expect(shownText()).not.toContain(PATH)
    expect(shownText()).not.toContain('MEDIA:')
  })

  it('Share shows the "leaves HQ" sheet first; Continue records it and then shares', async () => {
    const ctl = new FakeController()
    ctl.states.set('11:0', READY)
    const d = deps({ leaves: { needsNotice: async () => true } })
    const { props } = await viewer({ ctl, exportDeps: d })
    await waitFor(() => expect(screen.getByTestId('viewer-image')).toBeTruthy())
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Share' })))
    expect(screen.getByText('This copy leaves HQ.')).toBeTruthy()
    expect(d.log).toEqual([])
    await fireEvent.press(screen.getByRole('checkbox', { name: "Don't show this again" }))
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Continue' })))
    expect(props.leaves.acknowledge).toHaveBeenCalledWith('b1', true)
    expect(d.log).toEqual(['write shot-1.png', 'share image/png'])
  })

  it('Cancel on the sheet copies nothing', async () => {
    const ctl = new FakeController()
    ctl.states.set('11:0', READY)
    const d = deps({ leaves: { needsNotice: async () => true } })
    const { props } = await viewer({ ctl, exportDeps: d })
    await waitFor(() => expect(screen.getByTestId('viewer-image')).toBeTruthy())
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Save' })))
    await act(async () => fireEvent.press(screen.getByTestId('leaves-cancel')))
    expect(props.leaves.acknowledge).not.toHaveBeenCalled()
    expect(d.log).toEqual([])
  })

  it('plays video from the hq-view copy and releases it when the page goes', async () => {
    const release = jest.fn()
    const ctl = new FakeController()
    ctl.states.set('11:0', { state: 'ready', meta: { ...META, kind: 'video', mime: 'video/mp4' } })
    const { view } = await viewer({
      ctl,
      entries: [{ media: item(1, { kind: 'video', mime: 'video/mp4', name: 'clip.mp4' }), anchorId: 'r11' }],
      openPlayable: jest.fn(async () => ({ uri: 'file:///cache/hq-view/v/clip.mp4', release }))
    })
    await waitFor(() => expect(screen.getByTestId('viewer-video')).toBeTruthy())
    expect(screen.getByLabelText('Video, clip.mp4')).toBeTruthy()
    await view.unmount()
    expect(release).toHaveBeenCalled()
  })

  it('pages through a PDF with its own page buttons', async () => {
    const ctl = new FakeController()
    ctl.states.set('11:0', READY)
    const { props } = await viewer({ ctl, entries: [{ media: item(1, { kind: 'pdf', mime: 'application/pdf', name: 'report.pdf' }), anchorId: 'r11' }] })
    await waitFor(() => expect(screen.getByText('Page 1 of 3')).toBeTruthy())
    await fireEvent.press(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(screen.getByText('Page 2 of 3')).toBeTruthy())
    expect(props.pdfPage).toHaveBeenLastCalledWith(expect.anything(), '11:0', 1)
    expect(screen.getByLabelText('Page 2 of 3 of report.pdf')).toBeTruthy()
  })

  it('a double tap zooms the image to 2.5x and a second one back to 1x; a swipe at 1x moves on', async () => {
    const ctl = new FakeController()
    ctl.states.set('11:0', READY)
    ctl.states.set('12:0', READY)
    await viewer({ ctl })
    await waitFor(() => expect(screen.getByTestId('viewer-image')).toBeTruthy())
    const zoom = screen.getByTestId('viewer-zoom')
    expect(zoom.props.accessibilityLabel).toBe('Image 1 of 3, shot-1.png, from Linus')
    expect(zoom.props.accessibilityHint).toBe('Pinch or double tap to zoom')
    const tap = async (at: number) => {
      await fireEvent(zoom, 'responderGrant', { nativeEvent: { pageX: 100, pageY: 100, touches: [] } })
      await fireEvent(zoom, 'responderRelease', { nativeEvent: { pageX: 100, pageY: 100, timestamp: at, touches: [] } })
    }
    const scaleNow = () => {
      const inner = zoom.children[0] as unknown as { props: { style: unknown } }
      const flat = [inner.props.style].flat(Infinity) as { transform?: Record<string, number>[] }[]
      const t = flat.find((x) => x && x.transform)?.transform ?? []
      return t.find((x) => 'scale' in x)?.scale
    }
    await tap(1000)
    await tap(1100)
    expect(scaleNow()).toBe(2.5)
    await tap(5000)
    await tap(5100)
    expect(scaleNow()).toBe(1)
    await fireEvent(zoom, 'responderGrant', { nativeEvent: { pageX: 300, pageY: 100, touches: [] } })
    await fireEvent(zoom, 'responderMove', { nativeEvent: { pageX: 100, pageY: 110, touches: [{ pageX: 100, pageY: 110 }] } })
    await fireEvent(zoom, 'responderRelease', { nativeEvent: { pageX: 100, pageY: 110, timestamp: 9000, touches: [] } })
    expect(screen.getByText('2 of 3')).toBeTruthy()
  })

  it('every control is at least 48 dp', async () => {
    const ctl = new FakeController()
    ctl.states.set('11:0', READY)
    await viewer({ ctl })
    await waitFor(() => expect(screen.getByTestId('viewer-image')).toBeTruthy())
    for (const b of screen.getAllByRole('button')) {
      const flat = [b.props.style].flat(Infinity).reduce((a: Record<string, unknown>, x: unknown) => ({ ...a, ...((typeof x === 'object' && x) || {}) }), {})
      const h = Number(flat.minHeight ?? flat.height ?? 0) + 2 * Number(b.props.hitSlop ?? 0)
      expect([b.props.accessibilityLabel, h >= 48]).toEqual([b.props.accessibilityLabel, true])
    }
  })
})

describe('MediaViewer: D3.1 security fixes (Anton D3 B-1, N-2, N-6, N-7)', () => {
  const TOO_LARGE: MediaStatus = { state: 'unsupported', reason: 'Too large to show on the phone', meta: { ...META, width: 20000, height: 20000, frames: 1 } }

  it('SR-MC-3: a refused image is the file card with its reason, no Image is mounted, and Share/Save still work', async () => {
    const ctl = new FakeController()
    ctl.states.set('11:0', TOO_LARGE)
    const d = deps()
    const { props } = await viewer({ ctl, exportDeps: d })
    expect(screen.getByTestId('viewer-file')).toBeTruthy()
    expect(screen.getByTestId('viewer-file-reason').props.children).toBe('Too large to show on the phone. Share or Save it to open it in another app.')
    expect(screen.queryByTestId('viewer-image')).toBeNull()
    expect(props.imageUri).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Share' })).not.toBeDisabled()
    await act(async () => fireEvent.press(screen.getByRole('button', { name: 'Share' })))
    expect(d.log).toEqual(['write shot-1.png', 'share image/png'])
  })

  it('SR-MC-3: when the controller refuses the bytes on the viewer path, the page turns into the card (no decode)', async () => {
    const ctl = new FakeController()
    ctl.states.set('11:0', READY)
    const imageUri = jest.fn(async () => {
      ctl.set('11:0', TOO_LARGE)
      return null
    })
    await viewer({ ctl, imageUri })
    await waitFor(() => expect(screen.getByTestId('viewer-file')).toBeTruthy())
    expect(screen.queryByTestId('viewer-image')).toBeNull()
    expect(shownText()).not.toContain('data:')
  })

  it('SR-MC-3: the full image decodes at the view size (resizeMethod resize)', async () => {
    const ctl = new FakeController()
    ctl.states.set('11:0', READY)
    await viewer({ ctl })
    await waitFor(() => expect(screen.getByTestId('viewer-image')).toBeTruthy())
    expect(screen.getByTestId('viewer-image').props.resizeMethod).toBe('resize')
  })

  it('SR-MC-4: a 350-page PDF pages through the first 200 only, and says so (N-2)', async () => {
    const ctl = new FakeController()
    ctl.states.set('11:0', READY)
    const pdfPage = jest.fn(async (_m: unknown, _k: string, page: number) => ({ uri: `data:image/png;base64,P${page}`, width: 100, height: 141, pageCount: 350 }))
    await viewer({ ctl, pdfPage, entries: [{ media: item(1, { kind: 'pdf', mime: 'application/pdf', name: 'big.pdf' }), anchorId: 'r11' }] })
    await waitFor(() => expect(screen.getByText('Page 1 of 350')).toBeTruthy())
    expect(screen.getByTestId('pdf-cap-note').props.children).toBe('Showing the first 200 pages. Share or Save it to read the rest.')
    for (let i = 0; i < 205; i++) await fireEvent.press(screen.getByRole('button', { name: 'Next page' }))
    await waitFor(() => expect(screen.getByText('Page 200 of 350')).toBeTruthy())
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()
    expect(Math.max(...pdfPage.mock.calls.map((c) => c[2]))).toBe(199)
    expect(viewerPageCount(350)).toBe(MAX_PDF_PAGES)
    expect(viewerPageCount(12)).toBe(12)
  })

  it('SR-MC-5: an open video decrypts a fresh hq-view copy when HQ returns to the foreground (N-7)', async () => {
    const released: string[] = []
    let n = 0
    const openPlayable = jest.fn(async () => {
      const uri = `file:///cache/hq-view/v${++n}/clip.mp4`
      return { uri, release: () => released.push(uri) }
    })
    const ctl = new FakeController()
    ctl.states.set('11:0', { state: 'ready', meta: { ...META, kind: 'video', mime: 'video/mp4' } })
    const swept: string[] = []
    const io = { sweepView: () => swept.push('view'), sweepShare: () => swept.push('share') }
    const { view } = await viewer({ ctl, openPlayable, entries: [{ media: item(1, { kind: 'video', mime: 'video/mp4', name: 'clip.mp4' }), anchorId: 'r11' }] })
    await waitFor(() => expect(screen.getByTestId('viewer-video')).toBeTruthy())
    expect(openPlayable).toHaveBeenCalledTimes(1)
    await act(async () => mediaAppState('background', io))
    await act(async () => mediaAppState('inactive', io))
    expect(openPlayable).toHaveBeenCalledTimes(1)
    await act(async () => mediaAppState('active', io))
    await waitFor(() => expect(openPlayable).toHaveBeenCalledTimes(2))
    expect(swept).toEqual(['view', 'view', 'share'])
    expect(released).toEqual(['file:///cache/hq-view/v1/clip.mp4'])
    await view.unmount()
    expect(released).toEqual(['file:///cache/hq-view/v1/clip.mp4', 'file:///cache/hq-view/v2/clip.mp4'])
  })

  it('SR-MC-6: the viewer takes no hold and clears none; it follows the screenshots setting (N-6)', async () => {
    const window: boolean[] = []
    const sec = createScreenSecurity({ setSecure: async (secure) => void window.push(secure) })
    const acquire = jest.spyOn(sec, 'acquire')
    const settle = () => act(async () => new Promise((r) => setTimeout(r, 0)))
    const ctl = new FakeController()
    ctl.states.set('11:0', READY)

    // Setting off (the default): secure while the viewer is open and after it closes.
    await sec.start(false)
    let v = await viewer({ ctl })
    await settle()
    expect(sec.snapshot()).toMatchObject({ applied: true, holds: 0 })
    await v.view.unmount()
    expect(sec.snapshot()).toMatchObject({ applied: true, holds: 0 })

    // Setting on: capturable with the viewer open.
    await sec.setAllowed(true)
    v = await viewer({ ctl })
    await settle()
    expect(sec.snapshot()).toMatchObject({ applied: false, holds: 0 })
    await v.view.unmount()

    // Over a held approval: still secure while the viewer opens and closes on top of it.
    const hold = sec.acquire()
    await hold.ready
    v = await viewer({ ctl })
    await settle()
    expect(sec.snapshot()).toMatchObject({ applied: true, holds: 1 })
    await v.view.unmount()
    await settle()
    expect(sec.snapshot()).toMatchObject({ applied: true, holds: 1 })
    hold.release()
    await settle()
    expect(sec.snapshot()).toMatchObject({ applied: false, holds: 0 })
    expect(acquire).toHaveBeenCalledTimes(1) // the approval's own hold only
    expect(window).toEqual([false, true, false])
  })

  it('SR-MC-6: no media surface can touch the window flag (nothing in them imports screen security)', () => {
    const fs = jest.requireActual<typeof import('fs')>('fs')
    const path = jest.requireActual<typeof import('path')>('path')
    const root = path.resolve(__dirname, '../..')
    for (const f of ['src/ui/media-viewer.tsx', 'src/ui/media.tsx', 'app/media/[backend]/[session].tsx', 'src/media/viewer.ts', 'src/media/app.ts']) {
      const src = fs.readFileSync(path.join(root, f), 'utf8')
      expect([f, /screen-security|screenSecurity|setScreenSecure|SecureSurface/.test(src)]).toEqual([f, false])
    }
  })
})

describe('mediaAppState: when plaintext copies go (SR-MC-5, SR-MC-7, Anton D3 N-7)', () => {
  it('background sweeps hq-view; foreground sweeps hq-view again and old share copies, then re-opens viewer pages; inactive does nothing', () => {
    const log: string[] = []
    const off = onMediaResumed(() => log.push('resumed'))
    const io = { sweepView: () => log.push('view'), sweepShare: () => log.push('share') }
    mediaAppState('inactive', io)
    expect(log).toEqual([])
    mediaAppState('background', io)
    expect(log).toEqual(['view'])
    mediaAppState('active', io)
    expect(log).toEqual(['view', 'view', 'share', 'resumed'])
    off()
    mediaAppState('active', io)
    expect(log.filter((x) => x === 'resumed')).toHaveLength(1)
  })
})
