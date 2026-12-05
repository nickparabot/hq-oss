/**
 * @jest-environment node
 *
 * Security A2 review (t_c2fe1996) fixes: N-1 hardware allow-list, N-2 self-removal gate,
 * N-3 app-wide FLAG_SECURE plugin, N-4 external URLs -> "/", N-10 response size cap.
 */
import { randomBytes } from 'node:crypto'

import { redirectSystemPath } from '../../app/+native-intent'
import { MAX_RESPONSE_BYTES, ResponseTooLargeError, readJson, type HttpResponse } from '../backends/client'
import { createSoftDeviceKey } from '../testing/soft-device-key'
import { preparePairing, redeemPairing, type PairDeps } from './flow'
import { HARDWARE_LEVELS, gateSelfRemoval, isHardwareLevel, keyErrorCode, keyErrorMessage, type SecurityLevel } from './key-api'
import { parsePairingUri } from './protocol'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { addSecureWindow, MARKER } = require('../../plugins/with-secure-window.js') as { addSecureWindow: (src: string) => string; MARKER: string }

const ORIGIN = 'https://hq-dev.ourhost.example'
const URI = `hq-pair:v1?b=${encodeURIComponent(ORIGIN)}&id=ABCD1234&s=${randomBytes(32).toString('base64url')}`

function coded(code: string): Error {
  return Object.assign(new Error(code), { code })
}

describe('N-1: only hardware key levels are accepted', () => {
  it('allow-list matches the Kotlin KeySecurityLevel.HARDWARE set exactly', () => {
    expect([...HARDWARE_LEVELS].sort()).toEqual(['secure_hardware', 'strongbox', 'tee', 'unknown_secure'])
    for (const level of HARDWARE_LEVELS) expect(isHardwareLevel(level)).toBe(true)
    for (const level of ['software', 'unknown', '', 'TEE', undefined, null, 2]) expect(isHardwareLevel(level)).toBe(false)
  })

  it.each<SecurityLevel>(['software', 'unknown'])('pairing refuses a %s key, sends nothing and deletes both keys', async (level) => {
    const keys = createSoftDeviceKey({ securityLevel: level })
    const fetch = jest.fn()
    const deps: PairDeps = { keys, fetch, store: { put: jest.fn() } }
    const err = await preparePairing(parsePairingUri(URI), 'Kuda S26', deps, { title: 'Pair?' }).catch((e: unknown) => e)
    expect(keyErrorCode(err)).toBe('insecure_hardware')
    expect(keyErrorMessage(err)).toMatch(/hardware-protected/)
    expect(keys.entries.size).toBe(0)
    expect(keys.prompts).toHaveLength(0)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each<SecurityLevel>(['strongbox', 'tee', 'secure_hardware', 'unknown_secure'])('pairing accepts a %s key', async (level) => {
    const keys = createSoftDeviceKey({ securityLevel: level })
    const prepared = await preparePairing(parsePairingUri(URI), 'Kuda S26', { keys, fetch: jest.fn(), store: { put: jest.fn() } }, { title: 'Pair?' })
    expect(prepared.transport.securityLevel).toBe(level)
    expect(keys.entries.size).toBe(2)
  })
})

describe('N-2: this phone can always remove itself', () => {
  it('runs the prompt when there is an approval key', async () => {
    const confirm = jest.fn(async () => undefined)
    await expect(gateSelfRemoval(true, confirm)).resolves.toBe('confirmed')
    expect(confirm).toHaveBeenCalledTimes(1)
    await expect(gateSelfRemoval(false, confirm)).resolves.toBe('not_required')
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it.each(['key_invalidated', 'biometric_lockout', 'biometric_unavailable', 'no_key'])('%s does not block self-removal', async (code) => {
    await expect(gateSelfRemoval(true, async () => Promise.reject(coded(code)))).resolves.toBe('bypassed')
  })

  it.each(['biometric_cancelled', 'biometric_timeout', 'biometric_error', 'sign_failed'])('%s still stops it', async (code) => {
    await expect(gateSelfRemoval(true, async () => Promise.reject(coded(code)))).rejects.toMatchObject({ code })
  })
})

describe('N-3: FLAG_SECURE app-wide in MainActivity.onCreate', () => {
  const TEMPLATE = `package com.example.hq.preview

import android.os.Build
import android.os.Bundle

import com.facebook.react.ReactActivity

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    setTheme(R.style.AppTheme);
    super.onCreate(null)
  }
}
`
  it('sets the flag before super.onCreate, adds the import, and is idempotent', () => {
    const out = addSecureWindow(TEMPLATE)
    const flag = out.indexOf('window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)')
    expect(flag).toBeGreaterThan(out.indexOf('setTheme('))
    expect(flag).toBeLessThan(out.indexOf('super.onCreate(null)'))
    expect(out).toContain('import android.view.WindowManager')
    expect(out).toContain('if (Build.VERSION.SDK_INT >= 31) window.setHideOverlayWindows(true)')
    expect(out.indexOf('filterTouchesWhenObscured')).toBeGreaterThan(out.indexOf('super.onCreate(null)'))
    expect(addSecureWindow(out)).toBe(out)
    expect(out.split(MARKER)).toHaveLength(2)
  })

  it('fails the prebuild instead of silently skipping when the template changes', () => {
    expect(() => addSecureWindow(TEMPLATE.replace('super.onCreate(null)', 'super.onCreate2(null)'))).toThrow(/FLAG_SECURE/)
  })
})

describe('N-4: no external URL routes into the app', () => {
  it.each(['/pair/scan', '/pair/confirm', '/backend/abc/devices', '/backend/abc', '/', 'hq-dev://pair/scan?x=1', ''])('%s -> "/"', (path) => {
    expect(redirectSystemPath({ path, initial: true })).toBe('/')
    expect(redirectSystemPath({ path, initial: false })).toBe('/')
    // With the A6 App Link host set, everything else still goes home.
    expect(redirectSystemPath({ path, initial: true }, 'hq.ourhost.example')).toBe('/')
  })
  it('maps only the verified push-tap App Link (A6, AC-81)', () => {
    const link = 'https://hq.ourhost.example/app/e/AbCdEfGhIjKlMnOpQrStUv/evt_0123456789abcdef'
    expect(redirectSystemPath({ path: link, initial: true }, 'hq.ourhost.example')).toBe('/e/AbCdEfGhIjKlMnOpQrStUv/evt_0123456789abcdef')
    expect(redirectSystemPath({ path: link, initial: true })).toBe('/')
    expect(redirectSystemPath({ path: link.replace('hq.', 'evil.'), initial: true }, 'hq.ourhost.example')).toBe('/')
  })
})

describe('N-10: response size cap', () => {
  const res = (text: string, length?: string): HttpResponse & { read: jest.Mock } => {
    const read = jest.fn(async () => text)
    return { ok: true, status: 200, headers: { get: (n: string) => (n === 'content-length' ? (length ?? null) : null) }, text: read, read }
  }

  it('parses small replies and treats an empty body as null', async () => {
    await expect(readJson(res('{"a":1}'))).resolves.toEqual({ a: 1 })
    await expect(readJson(res(''))).resolves.toBeNull()
  })

  it('refuses on Content-Length without reading the body', async () => {
    const r = res('{}', String(MAX_RESPONSE_BYTES + 1))
    await expect(readJson(r)).rejects.toBeInstanceOf(ResponseTooLargeError)
    expect(r.read).not.toHaveBeenCalled()
  })

  it('refuses an oversized body when no length is declared, counting UTF-8 bytes', async () => {
    await expect(readJson(res(`"${'a'.repeat(MAX_RESPONSE_BYTES)}"`))).rejects.toBeInstanceOf(ResponseTooLargeError)
    // 3-byte characters: under the cap in UTF-16 units, over it in bytes.
    const wide = `"${'€'.repeat(Math.floor(MAX_RESPONSE_BYTES / 2))}"`
    expect(wide.length).toBeLessThan(MAX_RESPONSE_BYTES)
    await expect(readJson(res(wide))).rejects.toBeInstanceOf(ResponseTooLargeError)
    await expect(readJson(res(`"${'a'.repeat(MAX_RESPONSE_BYTES - 2)}"`))).resolves.toHaveLength(MAX_RESPONSE_BYTES - 2)
  })

  it('the redeem path uses the cap too', async () => {
    const keys = createSoftDeviceKey()
    const deps: PairDeps = {
      keys,
      fetch: async () => ({ ok: true, status: 201, text: async () => `{"pad":"${'x'.repeat(MAX_RESPONSE_BYTES)}"}` }),
      store: { put: jest.fn() }
    }
    const input = parsePairingUri(URI)
    const prepared = await preparePairing(input, 'Kuda S26', deps, { title: 'Pair?' })
    // The oversized body is discarded unparsed, so there is no backend_origin to accept.
    await expect(redeemPairing(input, prepared, deps)).rejects.toMatchObject({ code: 'origin_mismatch' })
    expect(keys.entries.size).toBe(0)
  })
})
