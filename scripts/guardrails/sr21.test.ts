/**
 * @jest-environment node
 *
 * Guard rail SR-21 as amended by R-SCR-1: only the screen-security adapter clears FLAG_SECURE.
 * Runs the rule on fixtures and on the real tree (same file set as scripts/guardrails.mjs static).
 */
import fs from 'node:fs'
import path from 'node:path'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ADAPTER, NATIVE_CLEAR_FILE, sr21Violations } = require('./sr21.js') as {
  ADAPTER: string
  NATIVE_CLEAR_FILE: string
  sr21Violations: (files: { path: string; text: string }[]) => string[]
}

const ROOT = path.resolve(__dirname, '../..')
const KT_CLEAR = 'activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)'

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'tmp', 'dist', '.expo'].includes(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(path.relative(ROOT, p))
  }
  return out
}

describe('SR-21 (R-SCR-1): who may clear FLAG_SECURE', () => {
  it('the real tree passes: one native clear in the module, one JS call site in the adapter', () => {
    const ours = ['app', 'src', 'modules']
      .flatMap((d) => walk(path.join(ROOT, d)))
      .filter((f) => !f.startsWith('src/hermes/shared/') && /\.(t|j)sx?$|\.kt$|\.swift$/.test(f) && !/\.test\./.test(f))
    const files = ours.map((f) => ({ path: f, text: fs.readFileSync(path.join(ROOT, f), 'utf8') }))
    expect(sr21Violations(files)).toEqual([])
    const kt = files.find((f) => f.path === NATIVE_CLEAR_FILE)
    expect(kt!.text.split('clearFlags(').length - 1).toBe(1)
    expect(files.find((f) => f.path === ADAPTER)!.text).toMatch(/native\.setScreenSecure\(secure\)/)
  })

  it.each([
    ['src/ui/x.tsx', 'window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)'],
    ['modules/hq-device-info/android/src/main/java/X.kt', KT_CLEAR],
    ['modules/x/X.kt', 'window.setFlags(0, WindowManager.LayoutParams.FLAG_SECURE)'],
    ['modules/x/X.kt', 'attrs.flags = attrs.flags and WindowManager.LayoutParams.FLAG_SECURE.inv()'],
    ['modules/x/X.kt', 'window.setHideOverlayWindows(false)'],
    ['src/x.ts', 'setSecureWindow(false)'],
    ['app/x.tsx', 'native.setScreenSecure(false)'],
    ['src/ui/secure-surface.tsx', 'mod.setScreenSecure(true)']
  ])('refuses %s: %s', (file, code) => {
    expect(sr21Violations([{ path: file, text: code }])).toHaveLength(1)
  })

  it('refuses a second clear in the module or a second call site in the adapter', () => {
    expect(sr21Violations([{ path: NATIVE_CLEAR_FILE, text: `${KT_CLEAR}\n${KT_CLEAR}` }])).toHaveLength(1)
    expect(sr21Violations([{ path: ADAPTER, text: 'native.setScreenSecure(a)\nnative.setScreenSecure(false)' }])).toHaveLength(1)
  })
})
