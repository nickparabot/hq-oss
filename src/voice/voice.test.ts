/**
 * @jest-environment node
 *
 * Relay voice (AC-31..AC-34): transcribe and speak go to the backend, with caps on what is sent
 * and on what is parsed back. No client-side provider keys, no voice-config.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { DeviceClient, isBase64, MAX_RECORDING_BYTES, MAX_SPEECH_RESPONSE_BYTES, MAX_TRANSCRIPT_RESPONSE_BYTES, SPEAK_MAX_CHARS, type HttpFetch } from '../backends/client'
import { createSoftDeviceKey } from '../testing/soft-device-key'
import { speakableText } from './text'

const ORIGIN = 'https://hq-dev.ourhost.example'

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  return { ok: status >= 200 && status < 300, status, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null }, text: async () => text }
}

async function client(fetchImpl: HttpFetch) {
  const keys = createSoftDeviceKey()
  await keys.generateKey('hq.t.b1', 'transport')
  const calls: { url: string; init: Parameters<HttpFetch>[1] }[] = []
  const c = new DeviceClient(
    { id: 'b1', origin: ORIGIN, deviceId: 'd_abc' },
    {
      keys,
      fetch: async (url, init) => {
        calls.push({ url, init })
        return fetchImpl(url, init)
      },
      nowSeconds: () => 1_800_000_000
    }
  )
  return { c, calls }
}

const B64 = Buffer.from('audio-bytes').toString('base64')

describe('transcribe', () => {
  it('posts a data URL to /api/audio/transcribe with the profile; returns the trimmed transcript', async () => {
    const { c, calls } = await client(async () => reply(200, { ok: true, transcript: '  hello there ' }))
    expect(await c.transcribe(B64, 'audio/m4a', 'work')).toBe('hello there')
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(`${ORIGIN}/api/audio/transcribe?profile=work`)
    expect(calls[0].init.method).toBe('POST')
    expect(JSON.parse(calls[0].init.body!)).toEqual({ data_url: `data:audio/m4a;base64,${B64}`, mime_type: 'audio/m4a' })
  })

  it('refuses non-audio types, oversize recordings and bad profiles before any request', async () => {
    const { c, calls } = await client(async () => reply(200, { ok: true, transcript: 'x' }))
    await expect(c.transcribe(B64, 'text/html', '')).rejects.toThrow('not an audio recording')
    await expect(c.transcribe('', 'audio/m4a', '')).rejects.toThrow('recording too large')
    const big = 'A'.repeat(Math.ceil((MAX_RECORDING_BYTES + 3) / 3) * 4)
    await expect(c.transcribe(big, 'audio/m4a', '')).rejects.toThrow('recording too large')
    await expect(c.transcribe(B64, 'audio/m4a', '../x')).rejects.toThrow('bad profile name')
    expect(calls).toHaveLength(0)
  })

  it('caps the reply it parses', async () => {
    const huge = { ok: true, transcript: 'x'.repeat(MAX_TRANSCRIPT_RESPONSE_BYTES) }
    const { c } = await client(async () => reply(200, huge))
    await expect(c.transcribe(B64, 'audio/m4a', '')).rejects.toThrow('response larger than')
    const { c: c2 } = await client(async () => reply(200, { ok: true }, { 'content-length': String(MAX_TRANSCRIPT_RESPONSE_BYTES + 1) }))
    await expect(c2.transcribe(B64, 'audio/m4a', '')).rejects.toThrow('response larger than')
  })

  it('a reply without ok + transcript is an error', async () => {
    const { c } = await client(async () => reply(200, { ok: false, error: 'stt off' }))
    await expect(c.transcribe(B64, 'audio/m4a', '')).rejects.toThrow('no transcript')
  })
})

describe('speak', () => {
  it('posts capped text to /api/audio/speak and returns checked audio', async () => {
    const { c, calls } = await client(async () => reply(200, { ok: true, data_url: `data:audio/mpeg;base64,${B64}` }))
    expect(await c.speak(` ${'y'.repeat(SPEAK_MAX_CHARS + 50)} `, 'work')).toEqual({ mime: 'audio/mpeg', base64: B64 })
    expect(calls[0].url).toBe(`${ORIGIN}/api/audio/speak?profile=work`)
    expect(JSON.parse(calls[0].init.body!).text).toHaveLength(SPEAK_MAX_CHARS)
  })

  it('refuses empty text without a request', async () => {
    const { c, calls } = await client(async () => reply(200, {}))
    await expect(c.speak('   ', '')).rejects.toThrow('nothing to say')
    expect(calls).toHaveLength(0)
  })

  it.each([
    ['html type', { ok: true, data_url: `data:text/html;base64,${B64}` }],
    ['unknown audio type', { ok: true, data_url: `data:audio/x-evil;base64,${B64}` }],
    ['not base64', { ok: true, data_url: 'data:audio/mpeg;base64,<script>' }],
    ['not a data url', { ok: true, data_url: 'https://evil.example/a.mp3' }],
    ['ok false', { ok: false, data_url: `data:audio/mpeg;base64,${B64}` }]
  ])('rejects %s', async (_n, body) => {
    const { c } = await client(async () => reply(200, body))
    await expect(c.speak('hi', '')).rejects.toThrow('no playable audio')
  })

  it('caps the speech reply at 16 MiB', async () => {
    const { c } = await client(async () => reply(200, {}, { 'content-length': String(MAX_SPEECH_RESPONSE_BYTES + 1) }))
    await expect(c.speak('hi', '')).rejects.toThrow('response larger than')
  })
})

describe('isBase64', () => {
  it('strict standard base64', () => {
    expect(isBase64('QUJD')).toBe(true)
    expect(isBase64('QUI=')).toBe(true)
    expect(isBase64('QQ==')).toBe(true)
    expect(isBase64('')).toBe(false)
    expect(isBase64('QUJ')).toBe(false)
    expect(isBase64('QU J')).toBe(false)
    expect(isBase64('QU-_')).toBe(false)
    expect(isBase64('Q===')).toBe(false)
  })
})

describe('speakableText', () => {
  it('reads prose, announces code, drops markup and URLs', () => {
    const md = '# Title\n\nSee **bold** and _it_ [docs](https://x.y).\n\n```sh\nrm -rf /\n```\n- one\n- two\nhttps://evil.example/long'
    const out = speakableText(md)
    expect(out).toBe('Title\nSee bold and it docs.\n (code block) \none\ntwo\nlink')
    expect(out).not.toContain('rm -rf')
  })

  it('cuts at a sentence end when it can', () => {
    const t = `${'a'.repeat(70)}. ${'b'.repeat(50)}`
    expect(speakableText(t, 100)).toBe(`${'a'.repeat(70)}.`)
    expect(speakableText('x'.repeat(200), 100)).toHaveLength(100)
  })
})

describe('AC-34: the app never calls voice-config', () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (name === 'node_modules' || name === 'shared') continue
      if (statSync(p).isDirectory()) walk(p, out)
      else if (/\.(ts|tsx|js)$/.test(name) && !/\.test\./.test(name)) out.push(p)
    }
    return out
  }
  // Comments may name it (to say it's never called); a string literal may not.
  it('no voice-config string literal in app/ or src/', () => {
    const root = join(__dirname, '..', '..')
    const hits = [...walk(join(root, 'app')), ...walk(join(root, 'src'))].filter((f) => /['"`][^'"`\n]*voice-config/.test(readFileSync(f, 'utf8')))
    expect(hits).toEqual([])
  })
})
