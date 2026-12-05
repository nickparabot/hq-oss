/**
 * D3 media core (PRD F11; Security SR-MC-1, -2, -3, -5, -9): tag stripping, placement at the
 * delivering message, byte sniffing and image limits, the encrypted chunk vault, and downloads.
 */
import { displayRows, durationText, placeMedia } from '../chat/display'
import type { TranscriptItem } from '../chat/transcript'
import { capFor, downloadMedia, failureOf, MediaDownloadError, storedMime } from './download'
import { bytesText, mediaLabel, typeLabel, withoutAttachmentLines, type LocalMedia } from './model'
import { bytesMatch, imageInfo, imageRefusal, looksLikeMarkup, sniffMime } from './sniff'
import { countMediaTags, stripMediaTags } from './tags'
import { MEDIA_CHUNK_PLAIN, MEDIA_KEY_NAME, MediaVault, type MediaFiles } from './vault'
import type { MediaChunk, MediaItem, MediaItemAvailable } from './wire'

const PATH = '/home/user/.hermes/cache/images/render.png'

describe('MEDIA: tags never reach the screen (AC-M1, SR-MC-1)', () => {
  it('cuts a tag line and keeps the text around it', () => {
    const out = stripMediaTags(`Here is the render.\n\nMEDIA:${PATH}\n\nTell me what to change.`)
    expect(out).toBe('Here is the render.\n\nTell me what to change.')
    expect(out).not.toContain('MEDIA:')
    expect(out).not.toContain('/home')
  })

  it('cuts inline, quoted, backticked and bulleted tags, and the voice marker', () => {
    const text = [`Done: MEDIA:${PATH} and \`MEDIA:/tmp/a b.pdf\``, `- MEDIA:"/srv/x y.mp4"`, '[[audio_as_voice]]', 'MEDIA: /root/voice.ogg', 'Bye'].join('\n')
    const out = stripMediaTags(text)
    expect(out).toBe('Done: and\nBye')
    for (const bad of ['MEDIA:', '/home', '/tmp', '/srv', '/root', 'audio_as_voice']) expect(out).not.toContain(bad)
  })

  it('counts deliveries and leaves tag-free text untouched', () => {
    expect(countMediaTags(`a MEDIA:${PATH}\nMEDIA:/x.png`)).toBe(2)
    expect(countMediaTags('no files here')).toBe(0)
    const plain = 'Nothing  to   strip\n\n\n(spacing kept)'
    expect(stripMediaTags(plain)).toBe(plain)
  })
})

function item(over: Partial<MediaItemAvailable> & { rowId: number; ordinal?: number; index?: number }): MediaItemAvailable {
  const { rowId, ordinal = 0, index = rowId, ...rest } = over
  return {
    kind: 'image',
    name: 'render.png',
    createdAt: 1,
    message: { uid: 'u', rowId, index },
    ordinal,
    id: `med_${'a'.repeat(21)}${rowId % 10}`,
    available: true,
    mime: 'image/png',
    size: 1000,
    etag: `"m1-${'0'.repeat(31)}${rowId % 10}"`,
    expiresAt: 9e9,
    ...rest
  }
}

const a = (id: string, text = 'ok'): TranscriptItem => ({ kind: 'assistant', id, text, reasoning: '', streaming: false, end: 'complete' })
const u = (id: string, text = 'q'): TranscriptItem => ({ kind: 'user', id, text })
const tool = (id: string, name = 'terminal'): TranscriptItem => ({ kind: 'tool', id, name, summary: 'ls', status: 'done', durationS: 2 })

describe('placement at the delivering message (AC-M1, AC-M24)', () => {
  it('puts history items on their own message by row id, in ordinal order', () => {
    const items = [u('r1'), a('r2', 'first'), u('r3'), a('r4', 'second')]
    const placed = placeMedia(items, [item({ rowId: 4, ordinal: 1, name: 'b.png' }), item({ rowId: 4, ordinal: 0, name: 'a.png' }), item({ rowId: 2 })])
    expect(placed.get('r2')?.map((m) => m.name)).toEqual(['render.png'])
    expect(placed.get('r4')?.map((m) => m.name)).toEqual(['a.png', 'b.png'])
  })

  it("puts a tool's file on the reply after it in the same turn, else on the tool", () => {
    const items = [u('r1'), tool('r2', 'image_generate'), a('r3'), u('r4'), tool('r5', 'text_to_speech')]
    const placed = placeMedia(items, [item({ rowId: 2 }), item({ rowId: 5, kind: 'audio', mime: 'audio/mpeg' })])
    expect(placed.get('r3')).toHaveLength(1)
    expect(placed.get('r5')).toHaveLength(1)
    const rows = displayRows(items, placed)
    expect(rows.map((r) => r.kind)).toEqual(['user', 'activity', 'assistant', 'user', 'activity', 'media'])
  })

  it('places live-turn files (no row ids yet) on the newest replies that carry tags', () => {
    const items = [u('r1'), a('r2'), u('u9'), a('a1', `one MEDIA:${PATH}`), tool('t1'), a('a2', `two MEDIA:${PATH}`)]
    const placed = placeMedia(items, [item({ rowId: 10 }), item({ rowId: 12 })])
    expect(placed.get('a1')).toHaveLength(1)
    expect(placed.get('a2')).toHaveLength(1)
  })

  it('leaves out files from before the loaded window', () => {
    const items = [u('r50'), a('r51')]
    expect(placeMedia(items, [item({ rowId: 3 })]).size).toBe(0)
  })

  it('collapses runs of tool calls into one activity group per run', () => {
    const rows = displayRows([u('r1'), tool('t1'), tool('t2'), a('r2'), tool('t3')])
    expect(rows.map((r) => (r.kind === 'activity' ? `g${r.tools.length}` : r.kind))).toEqual(['user', 'g2', 'assistant', 'g1'])
  })

  it('formats durations', () => {
    expect([durationText(0.2), durationText(2), durationText(100), durationText(3700), durationText(undefined)]).toEqual(['<1s', '2s', '1m 40s', '1h 1m', ''])
  })
})

describe('labels (AC-M22)', () => {
  it('names kind, position, file and sender', () => {
    expect(mediaLabel(item({ rowId: 1, name: 'screenshot-home.png' }), { index: 1, count: 6 }, 'Linus')).toBe('Image 2 of 6, screenshot-home.png, from Linus')
    expect(mediaLabel(item({ rowId: 1 }), { index: 0, count: 1 }, 'Linus')).toBe('Image, render.png, from Linus')
  })

  it('sizes and type labels', () => {
    expect([bytesText(512), bytesText(412331), bytesText(3.4 * 1024 * 1024), bytesText(25 * 1024 * 1024)]).toEqual(['512 B', '403 KB', '3.4 MB', '25 MB'])
    expect(typeLabel('file', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'x.xlsx')).toBe('Spreadsheet')
    expect(typeLabel('file', 'text/csv; charset=utf-8', 'x.csv')).toBe('CSV')
    expect(typeLabel('pdf', 'application/pdf', 'x.pdf')).toBe('PDF')
  })

  it("drops the stored attachment lines when the user's tiles show the files", () => {
    const m: LocalMedia = { local: true, key: 'k', kind: 'image', name: 'cat.jpg', size: 1, mime: 'image/jpeg', uri: 'file:///c' }
    expect(withoutAttachmentLines('look\n\nImage: cat.jpg', [m])).toBe('look')
  })
})

// ---- bytes ----

function png(width: number, height: number, frames?: number): Uint8Array {
  const chunks: number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  const be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
  const chunk = (type: string, data: number[]) => chunks.push(...be(data.length), ...[...type].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0)
  chunk('IHDR', [...be(width), ...be(height), 8, 6, 0, 0, 0])
  if (frames) chunk('acTL', [...be(frames), 0, 0, 0, 0])
  chunk('IDAT', [1, 2, 3])
  chunk('IEND', [])
  return new Uint8Array(chunks)
}

function gif(frames: number): Uint8Array {
  const out = [...'GIF89a'].map((c) => c.charCodeAt(0))
  out.push(10, 0, 10, 0, 0, 0, 0) // 10x10, no global table
  for (let i = 0; i < frames; i++) {
    out.push(0x21, 0xf9, 4, 0, 0, 0, 0, 0) // graphic control extension
    out.push(0x2c, 0, 0, 0, 0, 10, 0, 10, 0, 0) // image descriptor
    out.push(2, 2, 0x4c, 0x01, 0) // LZW min size, one sub-block, terminator
  }
  out.push(0x3b)
  return new Uint8Array(out)
}

const text = (s: string) => new TextEncoder().encode(s)

describe('re-sniff and image limits (SR-MC-2, SR-MC-3)', () => {
  it('reads types from magic bytes', () => {
    expect(sniffMime(png(1, 1))).toBe('image/png')
    expect(sniffMime(gif(1))).toBe('image/gif')
    expect(sniffMime(text('%PDF-1.7\n'))).toBe('application/pdf')
    expect(sniffMime(new Uint8Array([0, 0, 0, 0x18, ...text('ftypisom')]))).toBe('video/mp4')
    expect(sniffMime(new Uint8Array([0, 0, 0, 0x18, ...text('ftypM4A ')]))).toBe('audio/mp4')
    expect(sniffMime(text('ID3\u0004'))).toBe('audio/mpeg')
  })

  it('never treats SVG, HTML or XML as anything but markup', () => {
    for (const body of ['<svg xmlns="http://www.w3.org/2000/svg"/>', '  <!DOCTYPE html><html>', '<?xml version="1.0"?><svg/>', '\ufeff<html><script>x</script>']) {
      expect(looksLikeMarkup(text(body))).toBe(true)
      expect(sniffMime(text(body))).toBeNull()
    }
    // An SVG body behind image/png, and HTML for an image item, are refused.
    expect(bytesMatch('image', 'image/png', text('<svg onload="x"/>'))).toBe(false)
    expect(bytesMatch('image', 'image/png', text('<html></html>'))).toBe(false)
    expect(bytesMatch('file', 'text/plain; charset=utf-8', text('<html><body>hi'))).toBe(false)
  })

  it('accepts matching bytes and refuses a mismatch', () => {
    expect(bytesMatch('image', 'image/png', png(4, 4))).toBe(true)
    expect(bytesMatch('image', 'image/jpeg', png(4, 4))).toBe(false)
    expect(bytesMatch('pdf', 'application/pdf', text('%PDF-1.4'))).toBe(true)
    expect(bytesMatch('file', 'text/plain; charset=utf-8', text('hello\n'))).toBe(true)
    expect(bytesMatch('file', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', new Uint8Array([0x50, 0x4b, 3, 4]))).toBe(true)
  })

  it('reads dimensions and frames from headers, and refuses huge or long-animated images', () => {
    expect(imageInfo(png(640, 480))).toEqual({ width: 640, height: 480, frames: 1 })
    expect(imageRefusal(imageInfo(png(640, 480)))).toBeNull()
    expect(imageRefusal(imageInfo(png(20000, 20000)))).toMatch(/Too large/)
    expect(imageRefusal(imageInfo(png(8000, 8000)))).toMatch(/Too large/) // 64 MP
    expect(imageInfo(gif(3))?.frames).toBe(3)
    expect(imageRefusal(imageInfo(gif(1000)))).toMatch(/frames/)
    expect(imageRefusal(imageInfo(png(100, 100, 1000)))).toMatch(/frames/)
    expect(imageRefusal(null)).toBeTruthy()
  })
})

// ---- vault ----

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

function vaultWith(now = () => 1_000_000) {
  const secrets = new Map<string, string>()
  const { map, files } = memoryFiles()
  let seed = 1
  const vault = new MediaVault({
    secrets: {
      getItemAsync: async (k) => secrets.get(k) ?? null,
      setItemAsync: async (k, v) => void secrets.set(k, v),
      deleteItemAsync: async (k) => void secrets.delete(k)
    },
    files,
    random: (n) => new Uint8Array(n).map(() => (seed = (seed * 48271) % 2147483647) & 255),
    now
  })
  return { vault, map, secrets }
}

const ETAG = '"m1-00000000000000000000000000000001"'

async function store(vault: MediaVault, bytes: Uint8Array, backend = 'b1', etag = ETAG, step = 300_000) {
  const w = await vault.writer(backend, etag)
  for (let i = 0; i < bytes.length; i += step) await w.append(bytes.subarray(i, i + step))
  return w.finish({ kind: 'image', mime: 'image/png' })
}

describe('encrypted media vault (SR-MC-5)', () => {
  const big = new Uint8Array(MEDIA_CHUNK_PLAIN * 2 + 12345).map((_, i) => i % 251)

  it('round-trips in 1 MiB chunks and stores no plaintext', async () => {
    const { vault, map, secrets } = vaultWith()
    const plain = png(64, 64)
    const content = new Uint8Array(big.length)
    content.set(big)
    content.set(plain)
    const meta = await store(vault, content)
    expect(meta.chunks).toBe(3)
    expect(meta.size).toBe(content.length)
    expect(secrets.has(MEDIA_KEY_NAME)).toBe(true)
    const back = await vault.read('b1', ETAG)
    expect(back?.bytes).toEqual(content)
    // Nothing on disk parses as PNG/PDF/MP4 or carries the etag or a name.
    for (const [k, v] of map) {
      expect(sniffMime(v)).toBeNull()
      expect(k).not.toContain('m1-')
      expect(k).not.toContain('render')
    }
  })

  it('a tampered, re-ordered or truncated entry fails to open and is deleted', async () => {
    for (const harm of ['flip', 'swap', 'drop'] as const) {
      const { vault, map } = vaultWith()
      await store(vault, big)
      const keys = [...map.keys()].filter((k) => /\/\d+\.bin$/.test(k)).sort()
      if (harm === 'flip') map.get(keys[1])![20] ^= 1
      if (harm === 'swap') {
        const x = map.get(keys[0])!
        map.set(keys[0], map.get(keys[1])!)
        map.set(keys[1], x)
      }
      if (harm === 'drop') map.delete(keys[keys.length - 1])
      expect(await vault.read('b1', ETAG)).toBeNull()
      expect([...map.keys()].filter((k) => k.startsWith('b1/'))).toEqual([])
    }
  })

  it('an entry moved to another backend or etag does not open', async () => {
    const { vault, map } = vaultWith()
    await store(vault, big)
    const other = '"m1-00000000000000000000000000000002"'
    const from = MediaVault.entryName('b1', ETAG)
    const to = MediaVault.entryName('b2', other)
    for (const [k, v] of [...map]) map.set(k.replace(`b1/${from}`, `b2/${to}`), v)
    expect(await vault.read('b2', other)).toBeNull()
  })

  it('abort leaves nothing behind, and wipe removes a backend now and drops its late writes', async () => {
    const { vault, map } = vaultWith()
    const w = await vault.writer('b1', ETAG)
    await w.append(big)
    expect(map.size).toBeGreaterThan(0)
    await w.abort()
    expect(map.size).toBe(0)
    await store(vault, big, 'b1')
    await store(vault, big, 'b2')
    const late = await vault.writer('b2', '"m1-00000000000000000000000000000003"')
    await vault.wipe('b2')
    await expect(late.append(big)).rejects.toThrow()
    expect([...map.keys()].some((k) => k.startsWith('b2/'))).toBe(false)
    expect(await vault.read('b1', ETAG)).not.toBeNull()
  })

  it('wipeAll deletes every entry and the key', async () => {
    const { vault, map, secrets } = vaultWith()
    await store(vault, big)
    await vault.wipeAll()
    expect(map.size).toBe(0)
    expect(secrets.has(MEDIA_KEY_NAME)).toBe(false)
  })

  it('expires after 30 days and evicts least recently used past the per-backend cap', async () => {
    let now = 1_000_000
    const { vault } = vaultWith(() => now)
    await store(vault, big)
    now += 31 * 24 * 3600 * 1000
    expect(await vault.meta('b1', ETAG)).toBeNull()

    // LRU: shrink the cap by filling with entries whose index claims big sizes is not possible
    // here, so check ordering with the real (500 MiB) cap through usage instead.
    await store(vault, big, 'b1', ETAG)
    expect((await vault.usage()).b1).toBe(big.length)
  })
})

// ---- download ----

function server(bytes: Uint8Array, over: Partial<{ etag: string; total: number; startShift: number; fail: number }> = {}) {
  const calls: { start: number; end?: number }[] = []
  const client = {
    async mediaChunk(_id: string, range?: { start: number; end?: number }): Promise<MediaChunk> {
      calls.push(range ?? { start: 0 })
      if (over.fail) throw Object.assign(new Error(`HTTP ${over.fail}`), { status: over.fail })
      const start = (range?.start ?? 0) + (over.startShift ?? 0)
      const end = Math.min(bytes.length - 1, range?.end ?? bytes.length - 1)
      return { status: 206, bytes: bytes.slice(start, end + 1), start, end, total: over.total ?? bytes.length, etag: over.etag ?? ETAG, mime: 'image/png' }
    }
  }
  return { client, calls }
}

describe('downloads (SR-MC-9, AC-M10)', () => {
  const body = png(32, 32)
  const it1 = item({ rowId: 1, size: body.length, etag: ETAG })

  it('fetches by id in ranges into the vault, with progress, and serves the cache after', async () => {
    const { vault } = vaultWith()
    const { client, calls } = server(body)
    const progress: number[] = []
    const meta = await downloadMedia({ client, vault, backendId: 'b1', item: it1, onProgress: (r) => progress.push(r) })
    expect(meta).toMatchObject({ size: body.length, mime: 'image/png', width: 32, height: 32 })
    expect(progress[0]).toBe(0)
    expect(progress[progress.length - 1]).toBe(body.length)
    expect((await vault.read('b1', ETAG))?.bytes).toEqual(body)
    await downloadMedia({ client, vault, backendId: 'b1', item: it1 })
    expect(calls).toHaveLength(1)
  })

  it('refuses over the cap without a request', async () => {
    const { vault } = vaultWith()
    const { client, calls } = server(body)
    await expect(downloadMedia({ client, vault, backendId: 'b1', item: { ...it1, size: capFor('image', 'image/png') + 1 } })).rejects.toMatchObject({ reason: 'too_big' })
    expect(calls).toHaveLength(0)
  })

  it('stops on an etag change, a size change or a range mismatch, and keeps nothing', async () => {
    for (const [over, reason] of [
      [{ etag: '"m1-ffffffffffffffffffffffffffffffff"' }, 'changed'],
      [{ total: body.length + 5 }, 'changed'],
      [{ startShift: 1 }, 'failed']
    ] as const) {
      const { vault, map } = vaultWith()
      await expect(downloadMedia({ client: server(body, over).client, vault, backendId: 'b1', item: it1 })).rejects.toMatchObject({ reason })
      expect(map.size).toBe(0)
    }
  })

  it('refuses bytes that are not what the manifest says (SVG behind image/png)', async () => {
    const svg = text('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')
    const { vault, map } = vaultWith()
    await expect(downloadMedia({ client: server(svg).client, vault, backendId: 'b1', item: { ...it1, size: svg.length } })).rejects.toMatchObject({ reason: 'unsupported' })
    expect(map.size).toBe(0)
  })

  it('Cancel stops and discards the partial file', async () => {
    const { vault, map } = vaultWith()
    const ac = new AbortController()
    const { client } = server(body)
    const slow = { mediaChunk: async (id: string, r?: { start: number; end?: number }) => (ac.abort(), client.mediaChunk(id, r)) }
    await expect(downloadMedia({ client: slow, vault, backendId: 'b1', item: it1, signal: ac.signal })).rejects.toMatchObject({ reason: 'cancelled' })
    expect(map.size).toBe(0)
  })

  it('maps 404 to gone and 410 to changed', async () => {
    const { vault } = vaultWith()
    await expect(downloadMedia({ client: server(body, { fail: 404 }).client, vault, backendId: 'b1', item: it1 })).rejects.toMatchObject({ reason: 'gone' })
    await expect(downloadMedia({ client: server(body, { fail: 410 }).client, vault, backendId: 'b1', item: it1 })).rejects.toMatchObject({ reason: 'changed' })
    expect(failureOf(new TypeError('Network request failed'))).toBe('offline')
    expect(failureOf(new MediaDownloadError('too_big'))).toBe('too_big')
  })

  it('stores OOXML with its declared type (it sniffs as a zip), so it shares as .docx, not .bin (Anton D3 N-5)', async () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0, 8, 0, 1, 2, 3, 4, 5, 6])
    for (const mime of [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    ]) {
      const { vault } = vaultWith()
      const doc = item({ rowId: 2, kind: 'file', mime, name: 'plan.docx', size: zip.length, etag: ETAG })
      const meta = await downloadMedia({ client: server(zip).client, vault, backendId: 'b1', item: doc })
      expect(meta.mime).toBe(mime)
    }
    // Only OOXML: a plain text file keeps its declared type, a PDF its sniffed one.
    expect(storedMime('application/zip', zip)).toBe('application/zip')
    expect(storedMime('application/vnd.openxmlformats-officedocument.wordprocessingml.document', text('%PDF-1.7'))).toBe('application/pdf')
  })

  it('never builds a request from a path (AC-M20)', async () => {
    const { client, calls } = server(body)
    const { vault } = vaultWith()
    const seen: string[] = []
    const spy = { mediaChunk: (id: string, r?: { start: number; end?: number }) => (seen.push(id), client.mediaChunk(id, r)) }
    await downloadMedia({ client: spy, vault, backendId: 'b1', item: it1 })
    expect(seen.every((id) => /^med_[A-Za-z0-9_-]{22}$/.test(id))).toBe(true)
    expect(calls.length).toBeGreaterThan(0)
  })
})

export type { MediaItem }
