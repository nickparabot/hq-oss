import fs from 'node:fs'
import path from 'node:path'

import { colors, fontSize, motion, paletteFor, projectColors, radius, space, statusBarStyle, type } from './theme'

const ROOT = path.resolve(__dirname, '../..')

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16)
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m)
  return (x + 0.05) / (y + 0.05)
}

describe('D0 tokens (README §5)', () => {
  it('carries the README §5.1 palette', () => {
    expect(colors.light).toMatchObject({ canvas: '#FAFAF8', surface: '#F1F1EE', float: '#FFFFFF', ink: '#111111', ink2: '#5C5C5C', ink3: '#6B6B6B', secondary: '#E8E8E5', waiting: '#E8940C' })
    // D7: ok and risk are a shade deeper than R1 (#1F9D55, #D93636; dark risk #FF5C5C) to pass AA as text.
    expect([colors.light.ok, colors.light.risk, colors.dark.ok, colors.dark.risk]).toEqual(['#14703D', '#B92B27', '#3DBF74', '#FF6B6B'])
    expect(colors.dark).toMatchObject({ canvas: '#0F0F0E', surface: '#1B1B1A', float: '#262624', ink: '#F2F2EF', ink2: '#A3A39F', ink3: '#8E8E8A', secondary: '#2E2E2C', waiting: '#E8940C' })
  })

  it('primary is an ink pill with a white label (off-white with an ink label in dark)', () => {
    expect([colors.light.primary, colors.light.onPrimary]).toEqual(['#111111', '#FFFFFF'])
    expect([colors.dark.primary, colors.dark.onPrimary]).toEqual(['#F2F2EF', '#111111'])
  })

  it('body text tiers and labels meet WCAG AA on the canvas and surfaces in both themes', () => {
    for (const c of [colors.light, colors.dark]) {
      for (const bg of [c.canvas, c.surface]) {
        expect(contrast(c.ink, bg)).toBeGreaterThanOrEqual(4.5)
        expect(contrast(c.ink2, bg)).toBeGreaterThanOrEqual(4.5)
      }
      expect(contrast(c.onPrimary, c.primary)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(c.onSecondary, c.secondary)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(c.waitingInk, c.waitingTint)).toBeGreaterThanOrEqual(4.5)
      // D4: the hold-to-approve label (ink) stays readable over its risk-tinted progress fill.
      expect(contrast(c.ink, c.riskTint)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(c.ink, c.secondary)).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('D7: ok and risk pass AA as text on canvas, surface, float and secondary in both themes', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const c = colors[scheme]
      for (const [bgName, bg] of [['canvas', c.canvas], ['surface', c.surface], ['float', c.float], ['secondary', c.secondary]] as const) {
        for (const tone of ['ok', 'risk'] as const) {
          const ratio = contrast(c[tone], bg)
          if (ratio < 4.5) throw new Error(`${scheme} ${tone} on ${bgName}: ${ratio.toFixed(2)}:1`)
        }
      }
      // A risk-filled pill keeps its canvas label readable.
      expect(contrast(c.canvas, c.risk)).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('D6b: ink-2 and ink-3 pass AA (WCAG 2.x formula) on canvas, surface and float in both themes', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const c = colors[scheme]
      for (const [bgName, bg] of [['canvas', c.canvas], ['surface', c.surface], ['float', c.float]] as const) {
        for (const tier of ['ink2', 'ink3'] as const) {
          const ratio = contrast(c[tier], bg)
          if (ratio < 4.5) throw new Error(`${scheme} ${tier} on ${bgName}: ${ratio.toFixed(2)}:1`)
          expect(ratio).toBeGreaterThanOrEqual(4.5)
        }
      }
      // The tiers stay distinct: ink-3 is quieter than ink-2, ink-2 quieter than ink.
      expect(contrast(c.ink3, c.canvas)).toBeLessThan(contrast(c.ink2, c.canvas))
      expect(contrast(c.ink2, c.canvas)).toBeLessThan(contrast(c.ink, c.canvas))
    }
  })

  it('ink-4 is a graphics-only step: 3:1 on the surface in both themes, quieter than ink-3', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const c = colors[scheme]
      // WCAG 1.4.11 non-text contrast: the fourth chart series must stay visible, not vanish.
      expect(contrast(c.ink4, c.surface)).toBeGreaterThanOrEqual(3)
      // A fourth, distinct step: quieter than ink-3 (which already passes as text).
      expect(contrast(c.ink4, c.surface)).toBeLessThan(contrast(c.ink3, c.surface))
    }
  })

  it('maps every old usePalette key onto the new tokens (no stock blue left)', () => {
    const p = paletteFor(colors.light)
    expect(p).toEqual({
      bg: '#FAFAF8',
      card: '#F1F1EE',
      text: '#111111',
      muted: '#5C5C5C',
      border: '#E8E8E5',
      primary: '#111111',
      onPrimary: '#FFFFFF',
      danger: '#B92B27',
      good: '#14703D',
      warnBg: colors.light.waitingTint,
      warnText: colors.light.waitingInk
    })
    expect(Object.values(paletteFor(colors.dark))).not.toContain('#6ea8ff')
  })

  it('has the fixed type scale, 4-pt spacing, radii and motion', () => {
    expect(Object.values(fontSize)).toEqual([13, 15, 17, 22, 30])
    expect(Object.values(space).every((v) => v % 4 === 0)).toBe(true)
    expect([radius.card, radius.sheet, radius.circle(44)]).toEqual([24, 32, 22])
    expect(type.body).toEqual({ fontFamily: 'HankenGrotesk_400Regular', fontSize: 17, lineHeight: 24 })
    expect(type.mono.fontFamily).toBe('JetBrainsMono_400Regular')
    expect([motion.duration.fast, motion.duration.base, motion.exit(300), motion.exit(200)]).toEqual([200, 300, 225, 150])
  })

  it('status bar icons contrast with the canvas', () => {
    expect([statusBarStyle('light'), statusBarStyle('dark')]).toEqual(['dark', 'light'])
  })
})

describe('D0 guard rails (source scan)', () => {
  const walk = (d: string): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]))
  const sources = ['app', 'src']
    .flatMap((d) => walk(path.join(ROOT, d)))
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f) && !f.includes(`${path.sep}hermes${path.sep}shared${path.sep}`))
  const read = (f: string) => fs.readFileSync(f, 'utf8')

  it('no emoji or Unicode glyphs as icons (Lucide via src/ui/icon.tsx instead)', () => {
    const glyph = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{25A0}-\u{25FF}\u2715\uFF0B\u2605\u203A\u2713]/u
    const hits = sources.flatMap((f) =>
      read(f)
        .split('\n')
        .map((line, i) => [path.relative(ROOT, f), i + 1, line] as const)
        .filter(([, , line]) => glyph.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line))
        .map(([f2, n]) => `${f2}:${n}`)
    )
    expect(hits).toEqual([])
  })

  it("no 'monospace' system font and no forced-light screens", () => {
    expect(sources.filter((f) => /fontFamily:\s*'monospace'/.test(read(f))).map((f) => path.relative(ROOT, f))).toEqual([])
    expect(read(path.join(ROOT, 'app/_layout.tsx'))).not.toMatch(/LIGHT_CONTENT/)
  })

  it('the root layout holds the splash until fonts load and themes the status bar', () => {
    const layout = read(path.join(ROOT, 'app/_layout.tsx'))
    expect(layout).toMatch(/SplashScreen\.preventAutoHideAsync\(\)/)
    expect(layout).toMatch(/if \(!fontsReady\) return null/)
    expect(layout).toMatch(/<StatusBar style=\{statusBarStyle\(scheme\)\} \/>/)
  })
})

describe('D9 project tones (spec C.3)', () => {
  it('the 8 palette keys exist in both schemes and each letter ink passes AA on its fill', () => {
    for (const scheme of ['light', 'dark'] as const) {
      expect(Object.keys(projectColors[scheme]).sort()).toEqual(['amber', 'blue', 'green', 'orange', 'rose', 'slate', 'teal', 'violet'])
      for (const tone of Object.values(projectColors[scheme])) expect(contrast(tone.ink, tone.fill)).toBeGreaterThanOrEqual(4.5)
    }
  })
})
