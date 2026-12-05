import { DeviceClient, type HttpFetch, type HttpResponse } from '../backends/client'
import { createSoftDeviceKey } from '../testing/soft-device-key'
import {
  cleanMediaName,
  MEDIA_CHUNK_BYTES,
  parseContentRange,
  parseMediaFeature,
  parseMediaItem,
  parseMediaManifest,
  rangeHeader
} from './wire'

const ORIGIN = 'https://hq.test'
const ID = 'med_' + 'A'.repeat(22)
const ETAG = '"m1-' + 'a'.repeat(32) + '"'
const SID = '20261101_121434_9331e2'

const available = {
  id: ID,
  available: true,
  kind: 'image',
  mime: 'image/png',
  name: 'render.png',
  size: 412331,
  etag: ETAG,
  created_at: 1793535229,
  message: { uid: 'a'.repeat(32), row_id: 41, index: 40 },
  ordinal: 0,
  expires_at: 1793621629
}
const missing = {
  id: null,
  available: false,
  reason: 'unavailable',
  kind: 'file',
  name: 'report.zip',
  created_at: 1793535300,
  message: { uid: 'b'.repeat(32), row_id: 44, index: 43 },
  ordinal: 0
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

async function client(reply: (url: string, init: Parameters<HttpFetch>[1]) => HttpResponse) {
  const keys = createSoftDeviceKey()
  await keys.generateKey('hq.t.b1', 'transport')
  const calls: { url: string; init: Parameters<HttpFetch>[1] }[] = []
  const c = new DeviceClient(
    { id: 'b1', origin: ORIGIN, deviceId: 'd_abc' },
    {
      keys,
      fetch: async (url, init) => {
        calls.push({ url, init })
        return reply(url, init)
      },
      nowSeconds: () => 1_800_000_000
    }
  )
  return { c, calls }
}

describe('M1 media wire (SR-MC-1, SR-M-16)', () => {
  it('parses an available and an unavailable item', () => {
    expect(parseMediaItem(available)).toEqual({
      id: ID,
      available: true,
      kind: 'image',
      mime: 'image/png',
      name: 'render.png',
      size: 412331,
      etag: ETAG,
      createdAt: 1793535229,
      message: { uid: 'a'.repeat(32), rowId: 41, index: 40 },
      ordinal: 0,
      expiresAt: 1793621629
    })
    expect(parseMediaItem(missing)).toMatchObject({ id: null, available: false, reason: 'unavailable', name: 'report.zip' })
  })

  it('never keeps a path-like or invisible-bearing name', () => {
    for (const bad of ['/home/user/x.png', 'a\\b.png', '~x.png', '.env', 'a\u202eb.png', 'x\u200b.png', ' a.png', 'x'.repeat(129)]) {
      expect(cleanMediaName(bad)).toBe('file')
      expect(parseMediaItem({ ...available, name: bad })?.name).toBe('file')
    }
    expect(cleanMediaName('résumé 2026.pdf')).toBe('résumé 2026.pdf')
  })

  it('drops items whose mime is outside the kind allowlist, or with a malformed id or etag', () => {
    expect(parseMediaItem({ ...available, mime: 'image/svg+xml' })).toBeNull()
    expect(parseMediaItem({ ...available, kind: 'image', mime: 'text/html' })).toBeNull()
    expect(parseMediaItem({ ...available, id: 'med_short' })).toBeNull()
    expect(parseMediaItem({ ...available, id: '/etc/passwd' })).toBeNull()
    expect(parseMediaItem({ ...available, etag: 'W/"x"' })).toBeNull()
    expect(parseMediaItem({ ...available, kind: 'archive' })).toBeNull()
    expect(parseMediaItem({ ...missing, reason: 'symlink_escape' })).toMatchObject({ reason: 'unavailable' })
  })

  it('parses a manifest page, de-duplicating ids', () => {
    const m = parseMediaManifest({
      session_id: SID,
      profile: 'anton',
      items: [available, available, missing, { junk: true }],
      next_cursor: 200,
      partial: false,
      limits: { chunk_bytes: MEDIA_CHUNK_BYTES }
    })
    expect(m?.items).toHaveLength(2)
    expect(m).toMatchObject({ sessionId: SID, profile: 'anton', nextCursor: 200, partial: false, chunkBytes: MEDIA_CHUNK_BYTES })
    expect(parseMediaManifest({ session_id: 'a/b', items: [] })).toBeNull()
    expect(parseMediaManifest({ session_id: SID, items: [], limits: { chunk_bytes: 1e12 } })?.chunkBytes).toBe(MEDIA_CHUNK_BYTES)
  })

  it('reads capabilities.features.media; anything else means no inline media', () => {
    const caps = {
      features: {
        briefs: 0,
        media: { version: 1, chunk_bytes: MEDIA_CHUNK_BYTES, id_ttl_s: 86400, caps: { image: 25 * 1024 * 1024 }, kinds: ['image', 'zip'], thumbnails: false }
      }
    }
    expect(parseMediaFeature(caps)).toEqual({ version: 1, chunkBytes: MEDIA_CHUNK_BYTES, idTtlS: 86400, caps: { image: 25 * 1024 * 1024 }, kinds: ['image'], thumbnails: false })
    expect(parseMediaFeature({ features: { media: true } })).toBeNull()
    expect(parseMediaFeature({ features: {} })).toBeNull()
    expect(parseMediaFeature({ features: { media: { version: 2, chunk_bytes: 1, id_ttl_s: 1, caps: {} } } })).toBeNull()
  })

  it('agrees with the connector contract pin', () => {
    const pin = require('../../connector/hq/hq_connector/app_contract.json') as { connector_features: { media: unknown } }
    expect(parseMediaFeature({ features: { media: pin.connector_features.media } })).toMatchObject({ version: 1, chunkBytes: MEDIA_CHUNK_BYTES, thumbnails: false })
  })

  it('Content-Range and Range helpers', () => {
    expect(parseContentRange('bytes 0-9/20')).toEqual({ start: 0, end: 9, total: 20 })
    expect(parseContentRange('bytes */20')).toBeNull()
    expect(parseContentRange('bytes 9-0/20')).toBeNull()
    expect(parseContentRange('bytes 0-20/20')).toBeNull()
    expect(rangeHeader(0)).toBe('bytes=0-')
    expect(rangeHeader(5, 9)).toBe('bytes=5-9')
    expect(() => rangeHeader(-1)).toThrow()
    expect(() => rangeHeader(5, 4)).toThrow()
  })
})

describe('DeviceClient media calls (SR-M-1, SR-MC-1, SR-MC-9)', () => {
  it('manifest: the session id and profile only; never path=, url= or file=', async () => {
    const { c, calls } = await client(() => res(200, JSON.stringify({ session_id: SID, profile: 'anton', items: [available], next_cursor: null })))
    const m = await c.mediaManifest(SID, 'anton')
    await c.mediaManifest(SID, '', 200)
    expect(m.items[0]).toMatchObject({ id: ID })
    expect(calls.map((x) => x.url)).toEqual([`${ORIGIN}/api/plugins/hq/sessions/${SID}/media?profile=anton`, `${ORIGIN}/api/plugins/hq/sessions/${SID}/media?cursor=200`])
    for (const { url, init } of calls) {
      expect(url).not.toMatch(/[?&](path|url|file)=/)
      expect(init.method).toBe('GET')
      expect(init.headers.Authorization).toMatch(/^Bearer eyJ/)
    }
    await expect(c.mediaManifest('../x', '')).rejects.toThrow('bad session id')
    await expect(c.mediaManifest(SID, '../x')).rejects.toThrow()
    expect(calls).toHaveLength(2)
  })

  it('manifest for another session is refused', async () => {
    const { c } = await client(() => res(200, JSON.stringify({ session_id: 'other', items: [] })))
    await expect(c.mediaManifest(SID, '')).rejects.toThrow('not a media manifest')
  })

  it('content: by id, with Range and If-Range, fresh token per chunk', async () => {
    const body = new Uint8Array([1, 2, 3, 4])
    const { c, calls } = await client(() => res(206, body, { 'content-range': 'bytes 10-13/100', 'content-length': '4', etag: ETAG, 'content-type': 'image/png' }))
    const chunk = await c.mediaChunk(ID, { start: 10, end: 13 }, ETAG)
    expect(chunk).toMatchObject({ status: 206, start: 10, end: 13, total: 100, etag: ETAG, mime: 'image/png' })
    expect(Array.from(chunk.bytes)).toEqual([1, 2, 3, 4])
    await c.mediaChunk(ID, { start: 10, end: 13 })
    expect(calls[0].url).toBe(`${ORIGIN}/api/plugins/hq/media/${ID}`)
    expect(calls[0].init.headers).toMatchObject({ Range: 'bytes=10-13', 'If-Range': ETAG })
    expect(calls[0].init.headers.Authorization).not.toBe(calls[1].init.headers.Authorization)
    await expect(c.mediaChunk('/etc/passwd')).rejects.toThrow('bad media id')
    await expect(c.mediaChunk('med_short')).rejects.toThrow('bad media id')
  })

  it('content: a Content-Range that disagrees with the request or the body is refused', async () => {
    const body = new Uint8Array([1, 2, 3, 4])
    const wrongStart = await client(() => res(206, body, { 'content-range': 'bytes 0-3/100' }))
    await expect(wrongStart.c.mediaChunk(ID, { start: 10 })).rejects.toThrow('Content-Range')
    const wrongLen = await client(() => res(206, body, { 'content-range': 'bytes 10-20/100' }))
    await expect(wrongLen.c.mediaChunk(ID, { start: 10 })).rejects.toThrow('Content-Range')
  })

  it('content: over 8 MiB is refused before and after reading', async () => {
    const big = await client(() => res(200, new Uint8Array(1), { 'content-length': String(MEDIA_CHUNK_BYTES + 1) }))
    await expect(big.c.mediaChunk(ID)).rejects.toThrow('larger than')
    const huge = await client(() => res(200, new Uint8Array(MEDIA_CHUNK_BYTES + 1)))
    await expect(huge.c.mediaChunk(ID)).rejects.toThrow('larger than')
  })

  it('content: errors carry the code (404 not_found, 410 changed, 400 range_required, 429)', async () => {
    for (const [status, code] of [
      [404, 'not_found'],
      [410, 'changed'],
      [400, 'range_required'],
      [416, 'range_not_satisfiable'],
      [429, 'rate_limited']
    ] as const) {
      const { c } = await client(() => res(status, JSON.stringify({ error: code })))
      await expect(c.mediaChunk(ID)).rejects.toMatchObject({ status, code })
    }
  })
})
