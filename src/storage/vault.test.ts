import { randomBytes } from 'node:crypto'

import { CONTENT_KEY_NAME, ContentCache, MAX_ENTRY_BYTES, MemoryBlobs } from './vault'

function setup() {
  const secrets = new Map<string, string>()
  const store = {
    getItemAsync: async (k: string) => secrets.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => {
      secrets.set(k, v)
    }
  }
  const blobs = new MemoryBlobs()
  const random = (n: number) => new Uint8Array(randomBytes(n))
  return { secrets, store, blobs, cache: new ContentCache({ secrets: store, blobs, random }), random }
}

describe('ContentCache (AC-54, AC-57, AC-65)', () => {
  it('round-trips JSON and stores only ciphertext', async () => {
    const { cache, blobs, secrets } = setup()
    await cache.set('b1', 'briefs.index', { title: 'SECRET-BRIEF-TITLE', n: 3 })
    expect(await cache.get('b1', 'briefs.index')).toEqual({ title: 'SECRET-BRIEF-TITLE', n: 3 })
    const raw = Buffer.from(blobs.map.get('b1/briefs.index')!).toString('latin1')
    expect(raw).not.toContain('SECRET-BRIEF-TITLE')
    expect(secrets.get(CONTENT_KEY_NAME)).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('uses a fresh nonce per write', async () => {
    const { cache, blobs } = setup()
    await cache.set('b1', 'x', 'same')
    const a = Buffer.from(blobs.map.get('b1/x')!)
    await cache.set('b1', 'x', 'same')
    expect(Buffer.from(blobs.map.get('b1/x')!).equals(a)).toBe(false)
  })

  it('binds a blob to its backend and name; tampering or moving reads as empty and is deleted', async () => {
    const { cache, blobs } = setup()
    await cache.set('b1', 'inbox', [1, 2])
    blobs.map.set('b2/inbox', blobs.map.get('b1/inbox')!)
    expect(await cache.get('b2', 'inbox')).toBeNull()
    expect(blobs.map.has('b2/inbox')).toBe(false)
    const t = new Uint8Array(blobs.map.get('b1/inbox')!)
    t[t.length - 1] ^= 1
    blobs.map.set('b1/inbox', t)
    expect(await cache.get('b1', 'inbox')).toBeNull()
  })

  it('a new key (secure store cleared, e.g. reinstall) cannot open old blobs', async () => {
    const { cache, blobs, store, random, secrets } = setup()
    await cache.set('b1', 'x', 'old')
    secrets.clear()
    const again = new ContentCache({ secrets: store, blobs, random })
    expect(await again.get('b1', 'x')).toBeNull()
  })

  it('wipe removes one backend only and drops later writes for it', async () => {
    const { cache, blobs } = setup()
    await cache.set('b1', 'a', 1)
    await cache.set('b2', 'a', 2)
    const late = cache.set('b1', 'b', 3)
    await cache.wipe('b1')
    await late
    await cache.set('b1', 'c', 4)
    expect([...blobs.map.keys()]).toEqual(['b2/a'])
    expect(await cache.get('b1', 'a')).toBeNull()
    expect(await cache.get('b2', 'a')).toBe(2)
  })

  it('accepts the mixed-case names a real id makes (prj_, brf_, dec_ are base64url)', async () => {
    const { cache, blobs } = setup()
    const name = 'projects.chats.prj_A1b2C3d4E5f6G7h8I9j0Kl'
    await cache.set('b1', name, { page: 1 })
    expect(await cache.get('b1', name)).toEqual({ page: 1 })
    expect(blobs.map.has(`b1/${name}`)).toBe(true)
  })

  it('refuses path-like names and oversized entries', async () => {
    const { cache } = setup()
    await expect(cache.get('b1', '../x')).rejects.toThrow('bad cache name')
    await expect(cache.get('../b', 'x')).rejects.toThrow('bad cache name')
    // set/remove must reject too, never throw: every caller writes `…set(…).catch(() => undefined)`
    // so a synchronous throw skips the handler and lands on the screen as a load error.
    await expect(cache.set('b1', '../x', 1)).rejects.toThrow('bad cache name')
    await expect(cache.remove('b1', '../x')).rejects.toThrow('bad cache name')
    await expect(cache.set('b1', 'big', 'x'.repeat(MAX_ENTRY_BYTES))).rejects.toThrow('too large')
  })
})

describe('content key options (Anton A8 N-3)', () => {
  it('passes the secret options on every content-key read and write', async () => {
    const calls: unknown[][] = []
    const secrets = new Map<string, string>()
    const store = {
      getItemAsync: async (k: string, o?: unknown) => {
        calls.push(['get', k, o])
        return secrets.get(k) ?? null
      },
      setItemAsync: async (k: string, v: string, o?: unknown) => {
        calls.push(['set', k, o])
        secrets.set(k, v)
      }
    }
    const opts = { keychainAccessible: 7 }
    const blobs = new MemoryBlobs()
    const random = (n: number) => new Uint8Array(randomBytes(n))
    await new ContentCache({ secrets: store, blobs, random, secretOptions: opts }).set('b1', 'x', 1)
    // A fresh instance (next launch) reads the stored key with the same options.
    expect(await new ContentCache({ secrets: store, blobs, random, secretOptions: opts }).get('b1', 'x')).toBe(1)
    expect(calls).toEqual([
      ['get', CONTENT_KEY_NAME, opts],
      ['set', CONTENT_KEY_NAME, opts],
      ['get', CONTENT_KEY_NAME, opts]
    ])
  })

  it('the app wires WHEN_UNLOCKED_THIS_DEVICE_ONLY', () => {
    jest.isolateModules(() => {
      jest.doMock('expo-file-system', () => ({ Directory: class {}, File: class {}, Paths: {} }))
      jest.doMock('expo-secure-store', () => ({ WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'when-unlocked-this-device', getItemAsync: jest.fn(), setItemAsync: jest.fn() }))
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { CONTENT_KEY_OPTIONS } = require('./content') as typeof import('./content')
      expect(CONTENT_KEY_OPTIONS).toEqual({ keychainAccessible: 'when-unlocked-this-device' })
    })
  })
})
