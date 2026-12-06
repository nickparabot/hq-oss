/**
 * "HQ quiet" design tokens (redesign README §5, slice D0). The one source of colour, type, space,
 * shape, elevation and motion values for every screen. Screens read them through `useTheme()`;
 * untouched A-series screens keep calling `usePalette()`, which is now a compatibility shim over
 * these tokens (see `paletteFor`), so the whole app picks up the warm neutrals and the ink primary.
 *
 * Rules (README §5): monochrome chrome, colour only in agents and small status accents; one
 * grotesk in two weights (400/500) on a fixed 13/15/17/22/30 scale; a 4-pt spacing scale; pill,
 * 24 (card), 32 (sheet) and circle radii; exactly one soft shadow, for floating controls only;
 * ease-out-quart motion at 200/300 ms with exits at 75%, all of it honouring reduce motion.
 */
import { createContext, createElement, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { AccessibilityInfo, useColorScheme, type TextStyle, type ViewStyle } from 'react-native'

export type Scheme = 'light' | 'dark'

/** README §5.1. Accents stay small (dots, pills, badges); they never fill large areas. */
export interface Colors {
  /** Screen background: warm-tinted, never pure white or black. */
  canvas: string
  /** Grouped cards, code blocks, incoming bubbles. */
  surface: string
  /** Floating controls: header buttons, nav capsule, composer (light adds `shadow.float`). */
  float: string
  /**
   * Text tiers. D6b (Nick's D4/D5 QA review): ink-3 carries body-size text (tab counts on the
   * segmented track, task ids, Source lines, dark meta), so both ink-2 and ink-3 pass WCAG AA
   * (4.5:1) on the canvas, the surface and the float tone in both themes (theme.test.ts).
   */
  ink: string
  ink2: string
  ink3: string
  /**
   * The fourth neutral step: graphics only (chart series 4 and marks that must stay distinct from
   * ink-3 without opacity). It clears WCAG 1.4.11 (3:1) on the surface in both themes
   * (theme.test.ts); it is NOT a text tier and never carries body text.
   */
  ink4: string
  /** The one primary action per screen: an ink pill with a canvas-white label. */
  primary: string
  onPrimary: string
  /** Every other action. */
  secondary: string
  onSecondary: string
  /** Quiet separators where a structure still needs an edge (inputs). The design has no dividers. */
  hairline: string
  /** "Needs you": the only attention colour. Fill/dot use only. */
  waiting: string
  /** Readable text on `waitingTint` (the amber fill fails contrast as text). */
  waitingInk: string
  waitingTint: string
  /**
   * Done / healthy. D7 (QA audit): ok and risk also colour text (status badges, error notices,
   * danger labels), so both pass WCAG AA (4.5:1) as text on the canvas, surface, float and
   * secondary tones in both themes (theme.test.ts). Light ok and risk, and dark risk, are a shade
   * deeper than the R1 values for that.
   */
  ok: string
  /** High risk, deny tone, errors. */
  risk: string
  /** A quiet fill in the risk hue (hold-to-approve progress). Ink text stays readable on it. */
  riskTint: string
  /** Behind modal sheets. */
  scrim: string
}

const LIGHT: Colors = {
  canvas: '#FAFAF8',
  surface: '#F1F1EE',
  float: '#FFFFFF',
  ink: '#111111',
  ink2: '#5C5C5C',
  ink3: '#6B6B6B',
  ink4: '#838380',
  primary: '#111111',
  onPrimary: '#FFFFFF',
  secondary: '#E8E8E5',
  onSecondary: '#111111',
  hairline: '#E8E8E5',
  waiting: '#E8940C',
  waitingInk: '#8A5200',
  waitingTint: '#FCF1DE',
  ok: '#14703D',
  risk: '#B92B27',
  riskTint: '#F6DEDC',
  scrim: 'rgba(17, 17, 17, 0.4)'
}

const DARK: Colors = {
  canvas: '#0F0F0E',
  surface: '#1B1B1A',
  float: '#262624',
  ink: '#F2F2EF',
  ink2: '#A3A39F',
  ink3: '#8E8E8A',
  ink4: '#6A6A66',
  primary: '#F2F2EF',
  onPrimary: '#111111',
  secondary: '#2E2E2C',
  onSecondary: '#F2F2EF',
  hairline: '#2E2E2C',
  waiting: '#E8940C',
  waitingInk: '#F0B04A',
  waitingTint: '#2A2113',
  ok: '#3DBF74',
  risk: '#FF6B6B',
  riskTint: '#3A2020',
  scrim: 'rgba(0, 0, 0, 0.6)'
}

export const colors: Record<Scheme, Colors> = { light: LIGHT, dark: DARK }

/**
 * D9 project colours (HQ v2 chats spec C.3, P-1): the fixed palette of 8 a project may carry,
 * never a free hex. Each is a quiet fill for the letter mark plus an ink of the same hue that
 * passes WCAG AA (4.5:1) on that fill (theme.test.ts). Small marks only; never a large area.
 */
export type ProjectTone = 'slate' | 'blue' | 'teal' | 'green' | 'amber' | 'orange' | 'rose' | 'violet'
export const projectColors: Record<Scheme, Record<ProjectTone, { fill: string; ink: string }>> = {
  light: {
    slate: { fill: '#E3E6EA', ink: '#3B4552' },
    blue: { fill: '#DCE7F7', ink: '#1F4E8C' },
    teal: { fill: '#D5EEEC', ink: '#12615B' },
    green: { fill: '#DCEFDF', ink: '#1E6B33' },
    amber: { fill: '#FBEBCB', ink: '#7A4D00' },
    orange: { fill: '#FCE1D2', ink: '#8F3B12' },
    rose: { fill: '#F8DCE2', ink: '#8E2440' },
    violet: { fill: '#E7E0F6', ink: '#4F3290' }
  },
  dark: {
    slate: { fill: '#2A2F36', ink: '#B8C2CF' },
    blue: { fill: '#1C2A40', ink: '#9DBFF0' },
    teal: { fill: '#15302E', ink: '#86D3CB' },
    green: { fill: '#18301E', ink: '#93D3A1' },
    amber: { fill: '#33270F', ink: '#F0C46A' },
    orange: { fill: '#3A2216', ink: '#F2A57A' },
    rose: { fill: '#3A1D25', ink: '#F09AB0' },
    violet: { fill: '#2A2240', ink: '#C5B2F2' }
  }
}

/** 4-pt scale, semantic names (README §5.4). `screen` is the 20 dp margin. */
export const space = {
  xxs: 4,
  xs: 8,
  sm: 12,
  md: 16,
  screen: 20,
  lg: 24,
  xl: 32,
  xxl: 48
} as const

/**
 * Pill for buttons, single-line inputs and chips; 24 for cards; 32 for sheets; `circle(d)` for icon
 * buttons. `inner` (16) is for boxes that grow with content and can't be pills: multi-line fields,
 * code blocks, notices nested in a card.
 */
export const radius = {
  pill: 999,
  inner: 16,
  card: 24,
  sheet: 32,
  circle: (diameter: number) => diameter / 2
} as const

/** Minimum tap target (PRD) and the floating icon-button diameter (README §5.4). */
export const size = {
  tap: 48,
  primaryTap: 56,
  iconButton: 44,
  /** The standard list row (ChatRow; Needs you's folded summary, AC-C21). Grows with large text. */
  row: 64
} as const

/** Font families as registered by `src/ui/fonts.ts`. Weight lives in the family (400 or 500). */
export const font = {
  regular: 'HankenGrotesk_400Regular',
  medium: 'HankenGrotesk_500Medium',
  mono: 'JetBrainsMono_400Regular'
} as const

export const fontWeight = { regular: '400', medium: '500' } as const

/** The fixed scale (README §5.3): 13 / 15 / 17 / 22 / 30. Body is 17 with line height ~1.4. */
export const fontSize = { caption: 13, callout: 15, body: 17, title: 22, display: 30 } as const

const lineHeight = { caption: 18, callout: 21, body: 24, title: 28, display: 36 } as const

type Step = keyof typeof fontSize

function textStyle(step: Step, weight: 'regular' | 'medium'): TextStyle {
  // fontFamily carries the weight. No fontWeight here: on Android a weight next to a custom
  // family can trigger synthetic bolding of an already-medium face.
  return { fontFamily: font[weight], fontSize: fontSize[step], lineHeight: lineHeight[step] }
}

/** Ready-made text styles. Colour is applied by the caller from `Colors` (ink, ink2, ...). */
export const type = {
  caption: textStyle('caption', 'regular'),
  captionMedium: textStyle('caption', 'medium'),
  callout: textStyle('callout', 'regular'),
  calloutMedium: textStyle('callout', 'medium'),
  body: textStyle('body', 'regular'),
  bodyMedium: textStyle('body', 'medium'),
  title: textStyle('title', 'medium'),
  display: textStyle('display', 'medium'),
  /** Commands, diffs and code blocks only (README §5.3). */
  mono: { fontFamily: font.mono, fontSize: fontSize.callout, lineHeight: lineHeight.callout } as TextStyle,
  monoSmall: { fontFamily: font.mono, fontSize: fontSize.caption, lineHeight: lineHeight.caption } as TextStyle,
  /** A code the user compares by eye (the pairing key fingerprint): mono at the display step. */
  monoDisplay: { fontFamily: font.mono, fontSize: fontSize.display, lineHeight: lineHeight.display } as TextStyle
} as const

/**
 * The "HQ" wordmark on the welcome screen. It is the logo, not text, so it sits outside the fixed
 * type scale on purpose; nothing else may use it.
 */
export const wordmark: TextStyle = { fontFamily: font.medium, fontSize: 64, lineHeight: 72, letterSpacing: -1.5 }

/**
 * Chrome over the live camera (pair/scan). The feed is not the canvas, so these hold in both
 * themes: a black backdrop before the first frame, a white frame, and a dark scrim behind the hint.
 */
export const cameraChrome = {
  backdrop: '#000000',
  frame: '#FFFFFF',
  hintScrim: 'rgba(0, 0, 0, 0.6)',
  hintInk: '#FFFFFF'
} as const

/** Icon sizes for the Lucide wrapper (`src/ui/icon.tsx`). Stroke is fixed at 1.75. */
export const iconSize = { sm: 16, md: 20, lg: 24 } as const
export const ICON_STROKE = 1.75

/**
 * Exactly one shadow, `0 2 12 rgba(0,0,0,.06)`, for floating controls only. Cards stay flat.
 * `boxShadow` renders the same soft shadow on Android (new architecture) and iOS, which a single
 * `elevation` value can't (Android elevation shadows are darker and not tunable). In dark mode the
 * float tone (#262624) does the lifting and the shadow is invisible by design.
 */
export const shadow: { float: ViewStyle; floatDark: ViewStyle } = {
  float: { boxShadow: '0px 2px 12px rgba(0, 0, 0, 0.06)' },
  /**
   * D6b (Nick, D5 QA): the one exception in dark mode. A control that floats over long reading
   * text (the brief's Reply capsule) needs a soft dark shadow so the float tone separates from
   * the copy scrolling under it.
   */
  floatDark: { boxShadow: '0px 4px 16px rgba(0, 0, 0, 0.45)' }
}

/**
 * Motion (README §5.5): ease-out-quart, 200 ms for small state changes, 300 ms for sheets and
 * cards; exits run at 75% of the entrance. `bezier` feeds `Easing.bezier(...)` (Reanimated or RN).
 */
export const motion = {
  bezier: [0.25, 1, 0.5, 1] as const,
  duration: { fast: 200, base: 300 } as const,
  exit: (enterMs: number) => Math.round(enterMs * 0.75),
  /** One revolution of the agent "working" arc. */
  spinMs: 1400
} as const

export interface Theme {
  scheme: Scheme
  colors: Colors
  space: typeof space
  radius: typeof radius
  size: typeof size
  type: typeof type
  shadow: typeof shadow
  motion: typeof motion
}

export function themeFor(scheme: Scheme): Theme {
  return { scheme, colors: colors[scheme], space, radius, size, type, shadow, motion }
}

const THEMES: Record<Scheme, Theme> = { light: themeFor('light'), dark: themeFor('dark') }

/**
 * Pins a subtree to one scheme. Only the dev showcases use it (light and dark panels side by side
 * for QA); the app itself never overrides the phone's setting (decision Q1).
 */
const SchemeOverride = createContext<Scheme | null>(null)

export function ThemeScope({ scheme, children }: { scheme: Scheme; children?: ReactNode }) {
  return createElement(SchemeOverride.Provider, { value: scheme }, children)
}

/** Decision Q1: the theme follows the phone's setting. */
export function useScheme(): Scheme {
  const forced = useContext(SchemeOverride)
  const system = useColorScheme() === 'dark' ? 'dark' : 'light'
  return forced ?? system
}

export function useTheme(): Theme {
  return THEMES[useScheme()]
}

/** expo-status-bar style for a scheme: dark icons on the light canvas, light icons on dark. */
export function statusBarStyle(scheme: Scheme): 'dark' | 'light' {
  return scheme === 'dark' ? 'light' : 'dark'
}

/**
 * True while the OS "remove animations" / reduce-motion setting is on. Animations must then jump
 * to their end state (the working arc stands still). Starts false and corrects on the first read.
 */
let knownReduce = false

export function useReduceMotion(): boolean {
  // D6b: start from the last value read, so a card or pill mounted after the first read never
  // animates for a frame before the setting arrives.
  const [reduce, setReduce] = useState(() => knownReduce)
  useEffect(() => {
    let live = true
    const set = (on: boolean) => {
      knownReduce = on
      if (live) setReduce(on)
    }
    AccessibilityInfo.isReduceMotionEnabled()
      .then(set)
      .catch(() => undefined)
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', set)
    return () => {
      live = false
      sub.remove()
    }
  }, [])
  return reduce
}

// ---------- compatibility shim (A-series screens) ----------

/** The pre-D0 palette shape. Kept so untouched screens render; new code uses `useTheme()`. */
export interface Palette {
  bg: string
  card: string
  text: string
  muted: string
  border: string
  primary: string
  onPrimary: string
  danger: string
  good: string
  warnBg: string
  warnText: string
}

/** Old keys onto the new palette: warm neutrals, ink primary (no more #1f5fbf blue). */
export function paletteFor(c: Colors): Palette {
  return {
    bg: c.canvas,
    card: c.surface,
    text: c.ink,
    muted: c.ink2,
    border: c.hairline,
    primary: c.primary,
    onPrimary: c.onPrimary,
    danger: c.risk,
    good: c.ok,
    warnBg: c.waitingTint,
    warnText: c.waitingInk
  }
}

const PALETTES: Record<Scheme, Palette> = { light: paletteFor(LIGHT), dark: paletteFor(DARK) }

export function usePalette(): Palette {
  return PALETTES[useScheme()]
}

/**
 * Theme-aware StyleSheet: `factory` is a module-level `(t) => StyleSheet.create({...})`, re-run only
 * when the scheme flips (themes are per-scheme constants, so the memo key is stable).
 */
export function useThemedStyles<T>(factory: (t: Theme) => T): T {
  const t = useTheme()
  return useMemo(() => factory(t), [factory, t])
}
