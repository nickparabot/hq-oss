/**
 * SR-MC-5 at the app-wiring level (Anton D3 N-9), with the real storage.ts / app.ts wiring over an
 * in-memory file system (src/testing/memory-fs.ts) and the real MediaVault, MediaController and
 * MediaViewer:
 *
 *  - nothing under hq-media parses as PNG, PDF or MP4 plaintext, and no plaintext marker is in it;
 *  - hq-view is empty after the bubble's PDF page 1, after the viewer closes, and on background;
 *    an open video gets a fresh copy on foreground (N-7);
 *  - Share hands out OOXML as .docx (N-5), and a wipe leaves no hq-media, hq-view or hq-share.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native'

import { memoryDisk } from '../testing/memory-fs'
import { MediaViewer } from '../ui/media-viewer'
import { exportDeps, pdfPage, pdfFirstPage, playableSource } from './app'
import type { ChatMedia } from './model'
import { MediaController } from './runtime'
import { sniffMime } from './sniff'
import { base64, mediaVault, sweepShareFiles, sweepViewFiles, wipeBackendMedia } from './storage'
import { mediaAppState } from './sweeps'
import { exportMedia, viewerKey } from './viewer'
import type { MediaChunk, MediaItemAvailable } from './wire'

jest.mock('expo-file-system', () => jest.requireActual('../testing/memory-fs').expoFileSystem)

// These three tests drive the real vault, controller and viewer over memory-fs — seconds of crypto
// and file I/O each, not milliseconds. Jest's 5 s default failed the middle one intermittently on a
// loaded box (a shared CI host with Kanban workers), which reads as a product failure and is not one:
// the assertions never failed, the clock did. A real hang still fails, at 30 s.
jest.setTimeout(30_000)
jest.mock('expo-secure-store', () => {
  const m = new Map<string, string>()
  return {
    getItemAsync: async (k: string) => m.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => void m.set(k, v),
    deleteItemAsync: async (k: string) => void m.delete(k),
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1
  }
})
jest.mock('../platform/device-key', () => {
  const { randomBytes } = jest.requireActual<typeof import('crypto')>('crypto')
  return { hardwareDeviceKey: { randomBytes: (n: number) => randomBytes(n).toString('base64url') } }
})
jest.mock('../backends', () => ({ clientFor: jest.fn(), onBackendWiped: jest.fn() }))
jest.mock('expo-audio', () => ({ createAudioPlayer: jest.fn(), setAudioModeAsync: jest.fn(async () => undefined) }))
jest.mock('../platform/media', () => {
  const { File } = jest.requireActual('../testing/memory-fs')
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  return {
    mediaNative: {
      available: () => true,
      sdkInt: () => 34,
      // The platform renderer reads the hq-view copy and writes the page bitmap next to it.
      renderPdfPage: jest.fn(async (src: string, _page: number, width: number, out: string) => {
        if (!new File(src).exists || !src.includes('/hq-view/')) throw new Error('ERR_PATH')
        new File(out).write(png)
        return { pageCount: 3, width, height: Math.round(width * 1.414) }
      }),
      share: jest.fn(async () => undefined),
      saveToCollection: jest.fn(async () => 'Download/HQ')
    }
  }
})
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native')
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }
})

const MARK = 'HQ-PLAINTEXT-MARKER-7f3a'
const enc = (s: string) => new TextEncoder().encode(s)
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
function png(width: number, height: number): Uint8Array {
  const be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
  const head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be(13), ...enc('IHDR'), ...be(width), ...be(height), 8, 6, 0, 0, 0, 0, 0, 0, 0]
  return cat(new Uint8Array(head), enc(`IDAT${MARK}`), new Uint8Array(1500 * 1024).fill(0x41))
}
const PDF = cat(enc(`%PDF-1.7\n% ${MARK}\n`), new Uint8Array(1200 * 1024).fill(0x20), enc('\n%%EOF\n'))
const MP4 = cat(new Uint8Array([0, 0, 0, 0x18]), enc('ftypisom'), new Uint8Array(12), enc(MARK), new Uint8Array(2200 * 1024).fill(0x42))
const DOCX = cat(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), enc(MARK), new Uint8Array(64))
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

const BACKEND = 'bWire1'
let n = 0
function item(kind: MediaItemAvailable['kind'], mime: string, name: string, bytes: Uint8Array): MediaItemAvailable & { bytes: Uint8Array } {
  n++
  return {
    id: `med_${String(n).padStart(22, 'A')}`,
    available: true,
    kind,
    mime,
    name,
    size: bytes.length,
    etag: `"m1-${n.toString(16).padStart(32, '0')}"`,
    expiresAt: 1_900_000_000,
    createdAt: 1,
    message: { uid: '', rowId: 10 + n, index: n },
    ordinal: 0,
    bytes
  }
}

function controllerFor(files: (MediaItemAvailable & { bytes: Uint8Array })[]) {
  const client = {
    mediaManifest: async () => ({ sessionId: 's1', profile: 'default', items: files.map(({ bytes: _b, ...m }) => m), nextCursor: null, partial: false, chunkBytes: 8 * 1024 * 1024 }),
    mediaChunk: async (id: string, range?: { start: number; end?: number }): Promise<MediaChunk> => {
      const f = files.find((x) => x.id === id)!
      const start = range?.start ?? 0
      const end = Math.min(range?.end ?? f.bytes.length - 1, f.bytes.length - 1)
      return { status: 206, bytes: f.bytes.slice(start, end + 1), start, end, total: f.bytes.length, etag: f.etag, mime: f.mime }
    }
  }
  return new MediaController({ client, vault: mediaVault, backendId: BACKEND, sessionId: 's1', profile: 'default', base64, pdfFirstPage, nowSeconds: () => 1_800_000_000 })
}

const keyOf = (m: MediaItemAvailable) => `${m.message.rowId}:${m.ordinal}`
const contains = (hay: Uint8Array, needle: Uint8Array) => {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer
    return true
  }
  return false
}

beforeEach(() => memoryDisk.reset())

describe('SR-MC-5 at the app wiring (Anton D3 N-9)', () => {
  it('nothing under hq-media parses as PNG, PDF or MP4 plaintext; the PDF preview leaves hq-view empty', async () => {
    const files = [item('image', 'image/png', 'render.png', png(640, 480)), item('pdf', 'application/pdf', 'report.pdf', PDF), item('video', 'video/mp4', 'clip.mp4', MP4)]
    const c = controllerFor(files)
    await c.refresh()
    for (const f of files) expect(await c.fetch(keyOf(f))).not.toBeNull()
    expect(c.statusOf(keyOf(files[0]))).toMatchObject({ state: 'ready', preview: { width: 640 } })
    expect(c.statusOf(keyOf(files[1]))).toMatchObject({ state: 'ready', preview: { pageCount: 3 } })

    const stored = memoryDisk.under('/doc/hq-media')
    expect(stored.length).toBeGreaterThanOrEqual(3 * 3)
    const mark = enc(MARK)
    for (const p of stored) {
      const bytes = memoryDisk.files.get(p)!
      expect([p, sniffMime(bytes)]).not.toEqual([p, expect.stringMatching(/^(image\/png|application\/pdf|video\/mp4)$/)])
      expect([p, contains(bytes, mark)]).toEqual([p, false])
      expect(p).not.toMatch(/render|report|clip|\.png|\.pdf|\.mp4/)
    }
    // Round trip: the vault still opens what it stored.
    expect((await c.bytes(keyOf(files[2])))?.bytes).toEqual(MP4)
    expect(memoryDisk.under('/cache/hq-view')).toEqual([])
  })

  it('hq-view holds the one copy only while a page is open: empty on background, a fresh copy on foreground, empty after the viewer closes', async () => {
    const video = item('video', 'video/mp4', 'clip.mp4', MP4)
    const doc = item('pdf', 'application/pdf', 'report.pdf', PDF)
    const c = controllerFor([video, doc])
    await c.refresh()
    await c.fetch(keyOf(video))
    await c.fetch(keyOf(doc))
    const io = { sweepView: sweepViewFiles, sweepShare: () => sweepShareFiles() }
    const viewerPdf = async (m: ChatMedia, key: string, page: number) => {
      const got = await c.bytes(key)
      if (!got) throw new Error('not on this phone')
      return pdfPage(got.bytes, page)
    }
    const view = await render(
      <MediaViewer
        entries={[
          { media: video, anchorId: 'r1' },
          { media: doc, anchorId: 'r2' }
        ]}
        start={0}
        backendId={BACKEND}
        backendLabel="agentbox"
        senderOf={() => 'Linus'}
        controller={c}
        onClose={jest.fn()}
        onGoTo={jest.fn()}
        exportDeps={exportDeps(c)}
        leaves={{ acknowledge: jest.fn(async () => undefined) }}
        imageUri={async () => null}
        pdfPage={viewerPdf}
        openPlayable={(m, key) => playableSource(c, m, key)}
      />
    )
    await waitFor(() => expect(screen.getByTestId('viewer-video')).toBeTruthy())
    const open = memoryDisk.under('/cache/hq-view')
    expect(open).toHaveLength(1)
    expect(memoryDisk.files.get(open[0])).toEqual(MP4)

    await act(async () => mediaAppState('background', io))
    expect(memoryDisk.under('/cache/hq-view')).toEqual([])
    await act(async () => mediaAppState('active', io))
    await waitFor(() => expect(memoryDisk.under('/cache/hq-view')).toHaveLength(1))
    expect(memoryDisk.under('/cache/hq-view')[0]).not.toBe(open[0])

    // Next file: the video page goes (its copy with it); the PDF page renders and releases at once.
    await fireEvent.press(screen.getByRole('button', { name: 'Next file' }))
    await waitFor(() => expect(screen.getByTestId('viewer-pdf-page')).toBeTruthy())
    expect(memoryDisk.under('/cache/hq-view')).toEqual([])
    await view.unmount()
    expect(memoryDisk.under('/cache/hq-view')).toEqual([])
    expect([...memoryDisk.dirs].filter((d) => d.startsWith('/cache/hq-view/'))).toEqual([])
  })

  it('Share hands out OOXML as .docx with its type; a wipe leaves no hq-media, hq-view or hq-share (N-5)', async () => {
    const doc = item('file', DOCX_MIME, 'plan.docx', DOCX)
    const c = controllerFor([doc])
    await c.refresh()
    expect(await c.fetch(keyOf(doc))).toMatchObject({ mime: DOCX_MIME })
    const deps = exportDeps(c)
    const out = await exportMedia('share', doc, BACKEND, { ...deps, leaves: { needsNotice: async () => false } }, true)
    expect(out.kind).not.toBe('error')
    const shared = memoryDisk.under('/cache/hq-share')
    expect(shared).toHaveLength(1)
    expect(shared[0]).toMatch(/\/plan\.docx$/)
    const { mediaNative } = jest.requireMock('../platform/media')
    expect(mediaNative.share).toHaveBeenCalledWith(expect.stringMatching(/hq-share\/.*\/plan\.docx$/), DOCX_MIME, expect.any(String))
    expect(viewerKey(doc)).toBe(keyOf(doc))

    await wipeBackendMedia(BACKEND)
    expect(memoryDisk.under('/doc/hq-media')).toEqual([])
    expect(memoryDisk.under('/cache/hq-share')).toEqual([])
    expect(memoryDisk.under('/cache/hq-view')).toEqual([])
  })
})
