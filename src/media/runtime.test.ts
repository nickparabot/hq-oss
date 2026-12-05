/**
 * D3b media controller (src/media/runtime.ts): every AC-M15 state, Cancel, refetch on 410 and at
 * turn end, previews only from the vault (AC-M11), wiping dropped files (AC-M14), and the network
 * layer: requests name files only by opaque id and never carry a path (AC-M20, SR-MC-1).
 * The real DeviceClient runs against a fake fetch; the real MediaVault against in-memory files.
 */
import { DeviceClient, type HttpFetch, type HttpResponse } from '../backends/client'
import { createSoftDeviceKey } from '../testing/soft-device-key'
import { capFor } from './download'
import { createMediaLeavesSetting, MEDIA_LEAVES_KEY } from './leaves'
import { disposeMediaControllers, INLINE_IMAGE_BYTES, itemKey, MediaController, mediaControllerCount, mediaControllerFor, type MediaRuntimeDeps } from './runtime'
import { MediaVault, type MediaFiles } from './vault'

const ORIGIN = 'https://hq.test'
const SID = '20261101_121434_9331e2'
const PATH = '/home/user/.hermes/cache/images/render.png'

const id = (n: number) => `med_${String(n).padStart(22, 'A')}`
const etag = (n: number) => `"m1-${n.toString(16).padStart(32, '0')}"`

function png(width: number, height: number, pad = 0): Uint8Array {
  const out: number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  const be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
  const chunk = (type: string, data: number[]) => out.push(...be(data.length), ...[...type].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0)
  chunk('IHDR', [...be(width), ...be(height), 8, 6, 0, 0, 0])
  chunk('IDAT', [7, 7, 7])
  chunk('IEND', [])
  if (!pad) return new Uint8Array(out)
  // Padding after IEND: the header still sniffs as PNG; the size crosses the bound under test.
  const big = new Uint8Array(out.length + pad)
  big.set(out)
  return big
}
const pdf = () => new TextEncoder().encode('%PDF-1.7\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n')

interface FileSpec {
  n: number
  kind: 'image' | 'video' | 'audio' | 'pdf' | 'file'
  mime: string
  name: string
  bytes: Uint8Array
  rowId: number
  ordinal?: number
  size?: number
  expiresAt?: number
}

function wire(f: FileSpec, n = f.n) {
  return {
    id: id(n),
    available: true,
    kind: f.kind,
    mime: f.mime,
    name: f.name,
    size: f.size ?? f.bytes.length,
    etag: etag(n),
    created_at: 1793535229,
    message: { uid: 'a'.repeat(32), row_id: f.rowId, index: f.rowId - 1 },
    ordinal: f.ordinal ?? 0,
    expires_at: f.expiresAt ?? 1_900_000_000
  }
}

function res(status: number, body: string | Uint8Array, headers: Record<string, string> = {}): HttpResponse {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n: string) => h.get(n.toLowerCase()) ?? null },
    text: async () => (typeof body === 'string' ? body : ''),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  }
}

/** A fake connector: a manifest of `files` (mutable), content by id with ranges. */
function backend(initial: FileSpec[], extra: unknown[] = []) {
  const state = {
    files: initial,
    extra,
    /** Id number → number of the served file (lets a test re-mint ids). */
    alias: new Map<number, number>(),
    manifestFail: 0 as number | 'network',
    contentFail: new Map<string, number>(),
    /** Resolve to release a held content response. */
    hold: null as null | Promise<void>,
    pages: 1
  }
  const calls: { url: string; init: Parameters<HttpFetch>[1] }[] = []
  const fetch: HttpFetch = async (url, init) => {
    calls.push({ url, init })
    const u = new URL(url)
    if (u.pathname === `/api/plugins/hq/sessions/${SID}/media`) {
      if (state.manifestFail === 'network') throw new TypeError('Network request failed')
      if (state.manifestFail) return res(state.manifestFail, JSON.stringify({ error: 'x' }))
      const cursor = Number(u.searchParams.get('cursor') ?? 0)
      const items = [...state.files.map((f) => wire(f)), ...state.extra]
      const per = Math.ceil(items.length / state.pages) || 1
      const page = items.slice(cursor, cursor + per)
      const next = cursor + per < items.length ? cursor + per : null
      return res(200, JSON.stringify({ session_id: SID, profile: 'default', items: page, next_cursor: next, partial: false }))
    }
    const m = /^\/api\/plugins\/hq\/media\/(med_[A-Za-z0-9_-]{22})$/.exec(u.pathname)
    if (m) {
      if (state.hold) await state.hold
      const fail = state.contentFail.get(m[1])
      if (fail) {
        state.contentFail.delete(m[1])
        return res(fail, JSON.stringify({ error: 'x' }))
      }
      const f = state.files.find((x) => id(x.n) === m[1])
      if (!f) return res(404, JSON.stringify({ error: 'not_found' }))
      const range = /^bytes=(\d+)-(\d*)$/.exec((init.headers as Record<string, string>).Range ?? '')
      const start = range ? Number(range[1]) : 0
      const end = range && range[2] ? Math.min(Number(range[2]), f.bytes.length - 1) : f.bytes.length - 1
      const body = f.bytes.slice(start, end + 1)
      return res(206, body, { 'content-range': `bytes ${start}-${end}/${f.bytes.length}`, 'content-length': String(body.length), etag: etag(f.n), 'content-type': f.mime })
    }
    return res(404, '{}')
  }
  return { state, calls, fetch }
}

function memoryFiles() {
  const map = new Map<string, Uint8Array>()
  const files: MediaFiles = {
    async read(b, e, n) {
      return map.get(`${b}/${e}/${n}`) ?? null
    },
    async write(b, e, n, bytes) {
      map.set(`${b}/${e}/${n}`, bytes.slice())
    },
    async removeEntry(b, e) {
      for (const k of [...map.keys()]) if (k.startsWith(`${b}/${e}/`)) map.delete(k)
    },
    async removeBackend(b) {
      for (const k of [...map.keys()]) if (k.startsWith(`${b}/`)) map.delete(k)
    },
    async removeAll() {
      map.clear()
    },
    async entries(backendId) {
      const set = new Set<string>()
      for (const k of map.keys()) {
        const [b, e] = k.split('/')
        if (!backendId || b === backendId) set.add(`${b}/${e}`)
      }
      return [...set].map((s) => ({ backendId: s.split('/')[0], entry: s.split('/')[1] }))
    }
  }
  return { map, files }
}

function makeVault() {
  const secrets = new Map<string, string>()
  const { map, files } = memoryFiles()
  let seed = 7
  const vault = new MediaVault({
    secrets: {
      getItemAsync: async (k) => secrets.get(k) ?? null,
      setItemAsync: async (k, v) => void secrets.set(k, v),
      deleteItemAsync: async (k) => void secrets.delete(k)
    },
    files,
    random: (n) => new Uint8Array(n).map(() => (seed = (seed * 48271) % 2147483647) & 255),
    now: () => 1_000_000
  })
  return { vault, map }
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

async function setup(files: FileSpec[], extra: unknown[] = [], over: Partial<MediaRuntimeDeps> = {}) {
  const keys = createSoftDeviceKey()
  await keys.generateKey('hq.t.b1', 'transport')
  const be = backend(files, extra)
  const client = new DeviceClient({ id: 'b1', origin: ORIGIN, deviceId: 'd_abc' }, { keys, fetch: be.fetch, nowSeconds: () => 1_800_000_000 })
  const { vault, map } = makeVault()
  const pdfFirstPage = jest.fn(async () => ({ uri: 'data:image/png;base64,UEFHRQ==', width: 720, height: 1018, pageCount: 3 }))
  const c = new MediaController({ client, vault, backendId: 'b1', sessionId: SID, profile: 'default', base64: b64, pdfFirstPage, nowSeconds: () => 1_800_000_000, ...over })
  return { c, be, vault, map, pdfFirstPage }
}

const IMG: FileSpec = { n: 1, kind: 'image', mime: 'image/png', name: 'render.png', bytes: png(640, 480), rowId: 4 }
const DOC: FileSpec = { n: 2, kind: 'pdf', mime: 'application/pdf', name: 'report.pdf', bytes: pdf(), rowId: 4, ordinal: 1 }
const key = (f: FileSpec) => `${f.rowId}:${f.ordinal ?? 0}`

/** No request carries a path, a file name or a path-ish query (AC-M20, SR-MC-1). */
function assertNoPaths(calls: { url: string; init: Parameters<HttpFetch>[1] }[]) {
  expect(calls.length).toBeGreaterThan(0)
  for (const { url, init } of calls) {
    const u = new URL(url)
    expect(u.origin).toBe(ORIGIN)
    expect(u.pathname).toMatch(/^\/api\/plugins\/hq\/(sessions\/[A-Za-z0-9_]+\/media|media\/med_[A-Za-z0-9_-]{22})$/)
    expect(url).not.toMatch(/[?&](path|url|file)=|\/home|%2F|render\.png|report\.pdf|\/api\/(media|files|fs)\b/)
    expect(JSON.stringify(init)).not.toMatch(/\/home|render\.png|report\.pdf|MEDIA:/)
    expect(init.body ?? undefined).toBeUndefined()
  }
}

describe('MediaController: manifest and states (AC-M15, AC-M24)', () => {
  it('reads every manifest page in message order and keys items by message and position', async () => {
    const { c, be } = await setup([DOC, IMG, { ...IMG, n: 3, name: 'early.png', rowId: 2 }])
    be.state.pages = 3
    expect(c.manifestState).toEqual({ state: 'idle' })
    await c.refresh()
    expect(c.manifestState).toEqual({ state: 'ready', partial: false })
    expect(c.all.map((m) => m.name)).toEqual(['early.png', 'render.png', 'report.pdf'])
    expect(c.all.map(itemKey)).toEqual(['2:0', '4:0', '4:1'])
    expect(be.calls.filter((x) => x.url.includes('/sessions/'))).toHaveLength(3)
    assertNoPaths(be.calls)
  })

  it('an item not in the vault stays a card with no request for its bytes (AC-M11)', async () => {
    const { c, be } = await setup([IMG, DOC])
    await c.refresh()
    await c.see(key(IMG))
    await c.see(key(DOC))
    expect(c.statusOf(key(IMG))).toEqual({ state: 'idle' })
    expect(c.statusOf(key(DOC))).toEqual({ state: 'idle' })
    expect(be.calls.some((x) => x.url.includes('/media/med_'))).toBe(false)
  })

  it('unavailable manifest items map to Gone, Too big and Unsupported', async () => {
    const base = { kind: 'file', created_at: 1, message: { uid: '', row_id: 9, index: 8 }, id: null, available: false }
    const { c } = await setup([], [
      { ...base, name: 'a.zip', ordinal: 0, reason: 'unavailable' },
      { ...base, name: 'b.mov', ordinal: 1, reason: 'too_large' },
      { ...base, name: 'c.html', ordinal: 2, reason: 'type_not_allowed' }
    ])
    await c.refresh()
    expect(c.statusOf('9:0').state).toBe('gone')
    expect(c.statusOf('9:1').state).toBe('too_big')
    expect(c.statusOf('9:2').state).toBe('unsupported')
  })

  it('a manifest bigger than the client cap is Too big with the cap, and nothing downloads (AC-M19)', async () => {
    const huge = { ...IMG, size: capFor('image', 'image/png') + 1 }
    const { c, be } = await setup([huge])
    await c.refresh()
    await c.see(key(huge))
    expect(c.statusOf(key(huge))).toEqual({ state: 'too_big', size: huge.size, cap: capFor('image', 'image/png') })
    expect(await c.fetch(key(huge))).toBeNull()
    expect(be.calls.some((x) => x.url.includes('/media/med_'))).toBe(false)
  })

  it('manifest offline and failed are separate states, and keep the items already shown', async () => {
    const { c, be } = await setup([IMG])
    await c.refresh()
    be.state.manifestFail = 'network'
    await c.refresh()
    expect(c.manifestState).toEqual({ state: 'offline' })
    expect(c.all).toHaveLength(1)
    be.state.manifestFail = 500
    await c.refresh()
    expect(c.manifestState).toEqual({ state: 'failed' })
  })

  it('turn end re-reads the manifest so new files show without reopening (AC-M24)', async () => {
    const { c, be } = await setup([IMG])
    await c.refresh()
    const seen: number[] = []
    c.subscribe(() => seen.push(c.all.length))
    be.state.files = [IMG, { ...IMG, n: 5, name: 'new.png', rowId: 7 }]
    await c.turnEnded()
    expect(c.all.map((m) => m.name)).toEqual(['render.png', 'new.png'])
    expect(seen.at(-1)).toBe(2)
  })
})

describe('MediaController: downloads (AC-M10, SR-MC-9)', () => {
  it('download by id: checking → downloading (bytes of total) → ready with an image data: preview', async () => {
    const { c, be } = await setup([IMG])
    await c.refresh()
    const states: string[] = []
    c.subscribe(() => states.push(c.statusOf(key(IMG)).state))
    const meta = await c.fetch(key(IMG))
    expect(meta).toMatchObject({ kind: 'image', mime: 'image/png', size: IMG.bytes.length, width: 640, height: 480 })
    expect(states).toContain('downloading')
    const s = c.statusOf(key(IMG))
    expect(s.state).toBe('ready')
    if (s.state !== 'ready') throw new Error('not ready')
    expect(s.preview?.uri.startsWith('data:image/png;base64,')).toBe(true)
    expect(s.preview).toMatchObject({ width: 640, height: 480 })
    assertNoPaths(be.calls)
  })

  it('a reopened chat shows the cached preview with no content request', async () => {
    const { c, be, vault } = await setup([IMG])
    await c.refresh()
    await c.fetch(key(IMG))
    const client = new DeviceClient({ id: 'b1', origin: ORIGIN, deviceId: 'd_abc' }, { keys: createSoftDeviceKey(), fetch: be.fetch })
    const again = new MediaController({ client: { mediaManifest: (s, p, k) => c['d'].client.mediaManifest(s, p, k), mediaChunk: (...a) => client.mediaChunk(...a) }, vault, backendId: 'b1', sessionId: SID, profile: 'default', base64: b64 })
    await again.refresh()
    const before = be.calls.length
    const states: string[] = []
    again.subscribe(() => states.push(again.statusOf(key(IMG)).state))
    await again.see(key(IMG))
    expect(states[0]).toBe('checking')
    expect(again.statusOf(key(IMG))).toMatchObject({ state: 'ready', preview: { width: 640, height: 480 } })
    expect(be.calls.slice(before)).toEqual([])
  })

  it('PDF page 1 comes from the platform renderer; a corrupt PDF is Unsupported (SR-MC-4)', async () => {
    const { c, pdfFirstPage } = await setup([DOC])
    await c.refresh()
    await c.fetch(key(DOC))
    expect(pdfFirstPage).toHaveBeenCalledTimes(1)
    expect(c.statusOf(key(DOC))).toMatchObject({ state: 'ready', preview: { pageCount: 3 } })

    const bad = await setup([DOC], [], { pdfFirstPage: async () => Promise.reject(new Error('ERR_PDF')) })
    await bad.c.refresh()
    await bad.c.fetch(key(DOC))
    expect(bad.c.statusOf(key(DOC))).toEqual({ state: 'unsupported' })
  })

  it('images over the inline bound are Ready with no inline preview (the viewer opens them)', async () => {
    const big = { ...IMG, bytes: png(100, 100, INLINE_IMAGE_BYTES) }
    const { c } = await setup([big])
    await c.refresh()
    await c.fetch(key(big))
    const s = c.statusOf(key(big))
    expect(s.state).toBe('ready')
    expect(s.state === 'ready' && s.preview).toBeFalsy()
  })

  it('Cancel stops the download, keeps nothing and returns to the card; the next tap starts again', async () => {
    const { c, be, map } = await setup([IMG])
    await c.refresh()
    let release!: () => void
    be.state.hold = new Promise((r) => (release = r))
    const p = c.fetch(key(IMG))
    await new Promise((r) => setTimeout(r, 0))
    expect(c.statusOf(key(IMG)).state).toBe('downloading')
    c.cancel(key(IMG))
    expect(c.statusOf(key(IMG))).toEqual({ state: 'idle' })
    release()
    expect(await p).toBeNull()
    expect(c.statusOf(key(IMG))).toEqual({ state: 'idle' })
    expect([...map.keys()].filter((k) => k.endsWith('meta.bin'))).toEqual([])
    be.state.hold = null
    expect(await c.fetch(key(IMG))).not.toBeNull()
    expect(c.statusOf(key(IMG)).state).toBe('ready')
  })

  it('410 re-reads the manifest and retries once with the new id', async () => {
    const { c, be } = await setup([IMG])
    await c.refresh()
    be.state.contentFail.set(id(1), 410)
    const manifestReads = () => be.calls.filter((x) => x.url.includes('/sessions/')).length
    const before = manifestReads()
    expect(await c.fetch(key(IMG))).not.toBeNull()
    expect(manifestReads()).toBe(before + 1)
    expect(c.statusOf(key(IMG)).state).toBe('ready')
  })

  it('an expired id reads the manifest before asking for bytes', async () => {
    const old = { ...IMG, expiresAt: 1_700_000_000 }
    const { c, be } = await setup([old])
    await c.refresh()
    be.state.files = [{ ...IMG, n: 1 }]
    const before = be.calls.length
    expect(await c.fetch(key(old))).not.toBeNull()
    expect(be.calls[before].url).toContain('/sessions/')
  })

  it('a 404 the manifest confirms is Gone; offline and server errors are Offline and Failed with Retry', async () => {
    const { c, be } = await setup([IMG, { ...IMG, n: 6, rowId: 5 }, { ...IMG, n: 7, rowId: 6 }])
    await c.refresh()
    be.state.files = be.state.files.filter((f) => f.n !== 1)
    be.state.extra = [{ ...wire(IMG), id: null, available: false, reason: 'unavailable' }]
    await c.fetch(key(IMG))
    expect(c.statusOf(key(IMG)).state).toBe('gone')

    const offline = await setup([{ ...IMG, n: 6, rowId: 5 }], [], {})
    await offline.c.refresh()
    offline.be.state.hold = Promise.reject(new TypeError('Network request failed'))
    offline.be.state.hold.catch(() => undefined)
    await offline.c.fetch('5:0')
    expect(offline.c.statusOf('5:0')).toEqual({ state: 'offline' })
    offline.be.state.hold = null
    expect(await offline.c.retry('5:0')).not.toBeNull()

    be.state.contentFail.set(id(7), 500)
    await c.fetch('6:0')
    expect(c.statusOf('6:0')).toMatchObject({ state: 'failed' })
    expect(await c.retry('6:0')).not.toBeNull()
  })

  it('bytes that do not match the declared type are Unsupported (SR-MC-2)', async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    const { c } = await setup([{ ...IMG, bytes: svg }])
    await c.refresh()
    await c.fetch(key(IMG))
    expect(c.statusOf(key(IMG))).toEqual({ state: 'unsupported' })
  })
})

describe('MediaController: wipes and registry (AC-M14, SR-MC-5)', () => {
  it('a file the manifest drops or marks gone loses its cached copy', async () => {
    const { c, be, map } = await setup([IMG, DOC])
    await c.refresh()
    await c.fetch(key(IMG))
    await c.fetch(key(DOC))
    const entries = () => new Set([...map.keys()].map((k) => k.split('/')[1])).size
    expect(entries()).toBe(2)
    be.state.files = [DOC]
    be.state.extra = [{ ...wire(IMG), id: null, available: false, reason: 'unavailable' }]
    await c.refresh()
    expect(entries()).toBe(1)
    expect(c.statusOf(key(IMG)).state).toBe('gone')
    be.state.files = []
    be.state.extra = []
    await c.refresh()
    expect(entries()).toBe(0)
  })

  it('one controller per (backend, storedId); a wipe disposes that backend only and aborts its downloads', async () => {
    disposeMediaControllers()
    const { c, be } = await setup([IMG])
    const deps = () => ({ client: { mediaManifest: jest.fn(), mediaChunk: jest.fn() }, vault: {} as never, backendId: 'b1', sessionId: SID, profile: '', base64: b64 })
    const a = mediaControllerFor('b1', 's1', deps)
    expect(mediaControllerFor('b1', 's1', deps)).toBe(a)
    const b = mediaControllerFor('b2', 's1', deps)
    expect(b).not.toBe(a)
    expect(mediaControllerCount()).toBe(2)
    disposeMediaControllers('b1')
    expect(a.isDisposed).toBe(true)
    expect(b.isDisposed).toBe(false)
    expect(mediaControllerCount()).toBe(1)
    expect(mediaControllerFor('b1', 's1', deps)).not.toBe(a)
    disposeMediaControllers()
    expect(mediaControllerCount()).toBe(0)

    await c.refresh()
    let release!: () => void
    be.state.hold = new Promise((r) => (release = r))
    const p = c.fetch(key(IMG))
    await new Promise((r) => setTimeout(r, 0))
    c.dispose()
    release()
    expect(await p).toBeNull()
    expect(c.statusOf(key(IMG))).toEqual({ state: 'idle' })
  })
})

describe('"This copy leaves HQ" (SR-MC-7)', () => {
  function store(init: Record<string, string> = {}) {
    const m = new Map(Object.entries(init))
    return {
      m,
      s: {
        getItemAsync: async (k: string) => m.get(k) ?? null,
        setItemAsync: async (k: string, v: string) => void m.set(k, v),
        deleteItemAsync: async (k: string) => void m.delete(k)
      }
    }
  }

  it('shows once per backend, "Don\'t show again" turns it off on this phone, forget re-arms it', async () => {
    const { m, s } = store()
    const leaves = createMediaLeavesSetting(s)
    expect(await leaves.needsNotice('b1')).toBe(true)
    await leaves.acknowledge('b1', false)
    expect(await leaves.needsNotice('b1')).toBe(false)
    expect(await leaves.needsNotice('b2')).toBe(true)
    await leaves.forget('b1')
    expect(await leaves.needsNotice('b1')).toBe(true)
    await leaves.acknowledge('b2', true)
    expect(await leaves.needsNotice('b3')).toBe(false)
    expect(JSON.parse(m.get(MEDIA_LEAVES_KEY)!)).toEqual({ v: 1, never: true, seen: ['b2'] })
    // A fresh read of the same store keeps the choice.
    expect(await createMediaLeavesSetting(s).needsNotice('b9')).toBe(false)
  })

  it('a corrupt value reads as not told; only backend ids are stored', async () => {
    const { s } = store({ [MEDIA_LEAVES_KEY]: '{"v":1,"seen":["../x", 3, "ok"]}' })
    const leaves = createMediaLeavesSetting(s)
    expect(await leaves.needsNotice('ok')).toBe(false)
    expect(await leaves.needsNotice('../x')).toBe(true)
    await expect(leaves.acknowledge('../x', false)).rejects.toThrow()
    expect(await createMediaLeavesSetting(store({ [MEDIA_LEAVES_KEY]: 'nope' }).s).needsNotice('a')).toBe(true)
  })
})

describe('paths never leave the phone (SR-MC-1)', () => {
  it('the manifest name of a path-like file never reaches the request or the item', async () => {
    const { c, be } = await setup([{ ...IMG, name: PATH }])
    await c.refresh()
    await c.fetch(key(IMG))
    expect(c.all[0].name).toBe('file')
    for (const x of be.calls) expect(x.url).not.toContain('/home')
  })
})

/** A GIF of `frames` frames, each with ~1 KB of image data, so most frames lie past the first 64 KiB. */
function longGif(frames: number): Uint8Array {
  const out = [...'GIF89a'].map((c) => c.charCodeAt(0))
  out.push(10, 0, 10, 0, 0, 0, 0) // 10x10, no global table
  for (let i = 0; i < frames; i++) {
    out.push(0x21, 0xf9, 4, 0, 0, 0, 0, 0) // graphic control extension
    out.push(0x2c, 0, 0, 0, 0, 10, 0, 10, 0, 0) // image descriptor
    out.push(2) // LZW minimum code size
    for (let b = 0; b < 4; b++) out.push(250, ...new Array<number>(250).fill(0x4c)) // 4 sub-blocks of 250 bytes
    out.push(0) // terminator
  }
  out.push(0x3b)
  return new Uint8Array(out)
}

describe('SR-MC-3: image decode limits on the preview and viewer paths (Anton D3 B-1)', () => {
  const HUGE: FileSpec = { ...IMG, n: 11, name: 'huge.png', bytes: png(20000, 20000) }
  const LONG: FileSpec = { n: 12, kind: 'image', mime: 'image/gif', name: 'long.gif', bytes: longGif(1000), rowId: 5 }

  it('a 20,000 x 20,000 PNG never reaches Ready with a data: preview: it is a card (unsupported) that can still be shared', async () => {
    const { c } = await setup([HUGE])
    await c.refresh()
    const meta = await c.fetch(key(HUGE))
    expect(meta).toMatchObject({ kind: 'image', width: 20000, height: 20000, frames: 1 })
    const s = c.statusOf(key(HUGE))
    expect(s).toMatchObject({ state: 'unsupported', reason: expect.stringMatching(/Too large/), meta: { width: 20000 } })
    expect(JSON.stringify(s)).not.toContain('data:')
    // The viewer path asks the controller and gets a refusal, never a URI.
    expect(await c.image(key(HUGE))).toEqual({ refused: expect.stringMatching(/Too large/) })
    // Share and Save still have the bytes (the design keeps the file).
    expect((await c.bytes(key(HUGE)))?.bytes.length).toBe(HUGE.bytes.length)
  })

  it('a 1,000-frame GIF counts its frames over the whole file (not the first 64 KiB) and is refused', async () => {
    expect(LONG.bytes.length).toBeGreaterThan(64 * 1024 * 4)
    const { c } = await setup([LONG])
    await c.refresh()
    const meta = await c.fetch(key(LONG))
    expect(meta?.frames).toBeGreaterThan(300)
    expect(c.statusOf(key(LONG))).toMatchObject({ state: 'unsupported', reason: expect.stringMatching(/frames/) })
    expect(JSON.stringify(c.statusOf(key(LONG)))).not.toContain('data:')
    expect(await c.image(key(LONG))).toEqual({ refused: expect.stringMatching(/frames/) })
  })

  it('a reopened chat refuses from the stored meta, and an entry stored without a frame count is re-checked on read', async () => {
    const { c, vault, be } = await setup([HUGE, LONG])
    await c.refresh()
    // An entry from before D3.1: width/height from the head only, no frames.
    const w = await vault.writer('b1', etag(LONG.n))
    await w.append(LONG.bytes)
    await w.finish({ kind: 'image', mime: 'image/gif', width: 10, height: 10 })
    await c.fetch(key(HUGE))
    const again = new MediaController({ client: c['d'].client, vault, backendId: 'b1', sessionId: SID, profile: 'default', base64: b64 })
    await again.refresh()
    const before = be.calls.length
    await again.see(key(HUGE))
    await again.see(key(LONG))
    expect(again.statusOf(key(HUGE))).toMatchObject({ state: 'unsupported', reason: expect.stringMatching(/Too large/) })
    expect(again.statusOf(key(LONG))).toMatchObject({ state: 'unsupported', reason: expect.stringMatching(/frames/) })
    expect(be.calls.slice(before).some((x) => x.url.includes('/media/med_'))).toBe(false)
  })

  it('images within the limits still preview, and the viewer gets their data: URI from the controller', async () => {
    const SMALL: FileSpec = { ...LONG, n: 13, bytes: longGif(3), rowId: 6 }
    const { c } = await setup([IMG, SMALL])
    await c.refresh()
    await c.fetch(key(IMG))
    await c.fetch(key(SMALL))
    expect(c.statusOf(key(IMG))).toMatchObject({ state: 'ready', preview: { width: 640 } })
    expect(c.statusOf(key(SMALL))).toMatchObject({ state: 'ready', meta: { frames: 3 } })
    const got = await c.image(key(IMG))
    expect(got && 'uri' in got && got.uri.startsWith('data:image/png;base64,')).toBe(true)
  })

  it('the viewer path re-checks the bytes even when the status says Ready (no trust in a stale verdict)', async () => {
    const { c, vault } = await setup([HUGE])
    await c.refresh()
    // Plant a lying meta: the vault holds a 20k x 20k header but the meta claims 10 x 10.
    const w = await vault.writer('b1', etag(HUGE.n))
    await w.append(HUGE.bytes)
    await w.finish({ kind: 'image', mime: 'image/png', width: 10, height: 10, frames: 1 })
    expect(await c.image(key(HUGE))).toEqual({ refused: expect.stringMatching(/Too large/) })
    expect(c.statusOf(key(HUGE))).toMatchObject({ state: 'unsupported' })
  })
})
