/**
 * @jest-environment node
 *
 * R-SCR-1 "Allow screenshots": default off, Class 3 to enable, free to disable, device-only,
 * and nothing external can flip it.
 */
import fs from 'node:fs'
import path from 'node:path'

import { redirectSystemPath } from '../../app/+native-intent'
import { createScreenSecurity, type ScreenSecurityDriver } from '../platform/screen-security'
import { SECURE_KEYS } from '../storage/first-launch'
import { ENABLE_PROMPT, SCREENSHOTS_KEY, createScreenshotSetting, type SettingStore } from './screenshots'

function memStore(initial: Record<string, string> = {}) {
  const mem = new Map(Object.entries(initial))
  const ops: string[] = []
  const store: SettingStore = {
    getItemAsync: async (k) => mem.get(k) ?? null,
    setItemAsync: async (k, v) => {
      ops.push(`set ${k}`)
      mem.set(k, v)
    },
    deleteItemAsync: async (k) => {
      ops.push(`delete ${k}`)
      mem.delete(k)
    }
  }
  return { store, mem, ops }
}

function setup(opts: { stored?: Record<string, string>; confirm?: () => Promise<void> } = {}) {
  const s = memStore(opts.stored)
  const calls: boolean[] = []
  const driver: ScreenSecurityDriver = {
    setSecure: async (secure) => {
      calls.push(secure)
      s.ops.push(`secure ${secure}`)
    }
  }
  const screen = createScreenSecurity(driver)
  const confirm = jest.fn(opts.confirm ?? (async () => undefined))
  const setting = createScreenshotSetting({ store: s.store, screen, confirm })
  return { ...s, calls, screen, confirm, setting }
}

const coded = (code: string) => Object.assign(new Error(code), { code })

describe('default', () => {
  it('is off on a fresh install, and start-up never clears the flag', async () => {
    const t = setup()
    expect(await t.setting.read()).toBe(false)
    expect(await t.setting.start()).toBe(false)
    expect(t.calls).toEqual([])
    expect(t.screen.isSecureNow()).toBe(true)
  })

  it('is off when the stored value is anything but the exact ON marker, or unreadable', async () => {
    for (const v of ['1', 'true', 'ALLOW', 'allow ', '']) {
      const t = setup({ stored: { [SCREENSHOTS_KEY]: v } })
      expect(await t.setting.start()).toBe(false)
      expect(t.calls).toEqual([])
    }
    const broken = setup()
    broken.store.getItemAsync = async () => {
      throw new Error('keystore')
    }
    expect(await broken.setting.start()).toBe(false)
    expect(broken.calls).toEqual([])
  })

  it('a stored ON clears the flag after start-up has read it', async () => {
    const t = setup({ stored: { [SCREENSHOTS_KEY]: 'allow' } })
    expect(await t.setting.start()).toBe(true)
    expect(t.calls).toEqual([false])
  })

  it('lives on the device only: one global key, wiped on a fresh install (G10)', () => {
    expect(SCREENSHOTS_KEY).not.toMatch(/backend|\{|\$/)
    expect(SECURE_KEYS).toContain(SCREENSHOTS_KEY)
  })
})

describe('enable needs the Class 3 biometric', () => {
  it('succeeds only after the biometric succeeds', async () => {
    const t = setup()
    await t.setting.start()
    expect(await t.setting.enable()).toEqual({ ok: true })
    expect(t.confirm).toHaveBeenCalledTimes(1)
    expect(t.confirm).toHaveBeenCalledWith(ENABLE_PROMPT)
    expect(t.ops).toEqual([`set ${SCREENSHOTS_KEY}`, 'secure false'])
    expect(await t.setting.read()).toBe(true)
  })

  it.each(['biometric_cancelled', 'biometric_lockout', 'biometric_unavailable', 'biometric_timeout', 'not_implemented', 'error'])('%s changes nothing', async (code) => {
    const t = setup({ confirm: async () => Promise.reject(code === 'error' ? new Error('boom') : coded(code)) })
    await t.setting.start()
    expect(await t.setting.enable()).toEqual({ ok: false, code })
    expect(await t.setting.read()).toBe(false)
    expect(t.ops).toEqual([])
    expect(t.screen.isSecureNow()).toBe(true)
  })

  it('a failed save after the biometric leaves it off', async () => {
    const t = setup()
    await t.setting.start()
    t.store.setItemAsync = async () => {
      throw new Error('disk')
    }
    expect(await t.setting.enable()).toEqual({ ok: false, code: 'store_failed' })
    expect(t.calls).toEqual([])
  })
})

describe('disable is free and immediate', () => {
  it('needs no biometric and sets the flag before it forgets the value', async () => {
    const t = setup({ stored: { [SCREENSHOTS_KEY]: 'allow' } })
    await t.setting.start()
    t.ops.length = 0
    await t.setting.disable()
    expect(t.confirm).not.toHaveBeenCalled()
    expect(t.ops).toEqual(['secure true', `delete ${SCREENSHOTS_KEY}`])
    expect(await t.setting.read()).toBe(false)
  })
})

describe('nothing external can flip the setting', () => {
  it.each(['/settings', '/settings?allowScreenshots=1', 'hq-dev://settings?allow=1', 'hq-dev:///settings', 'intent://settings#Intent;end'])('%s routes to "/"', (p) => {
    expect(redirectSystemPath({ path: p, initial: true })).toBe('/')
    expect(redirectSystemPath({ path: p, initial: false })).toBe('/')
  })

  it('only the boot sequence and the Settings screen use the setting, and neither reads links or params', () => {
    const root = path.resolve(__dirname, '../..')
    const walk = (d: string): string[] =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]))
    const sources = ['app', 'src']
      .flatMap((d) => walk(path.join(root, d)))
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f) && !f.includes('/src/hermes/shared/'))
      .map((f) => path.relative(root, f))
    const users = sources.filter((f) => /from '[./]*\/?(src\/)?settings(\/index)?'|screenshotSetting|createScreenshotSetting/.test(fs.readFileSync(path.join(root, f), 'utf8')))
    expect(users.sort()).toEqual(['app/_layout.tsx', 'app/settings.tsx', 'src/settings/index.ts', 'src/settings/screenshots.ts'])
    for (const f of ['app/settings.tsx', 'src/settings/settings-screen.tsx', 'src/settings/screenshots.ts', 'src/settings/index.ts']) {
      expect([f, /useLocalSearchParams|useGlobalSearchParams|Linking|useURL|getInitialURL/.test(fs.readFileSync(path.join(root, f), 'utf8'))]).toEqual([f, false])
    }
    // The boot sequence only calls start(): it reads the stored value, it never writes one.
    const layout = fs.readFileSync(path.join(root, 'app/_layout.tsx'), 'utf8')
    expect(layout).toMatch(/screenshotSetting\.start\(\)/)
    expect(layout).not.toMatch(/screenshotSetting\.(enable|disable)|setAllowed/)
  })
})
