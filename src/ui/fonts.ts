/**
 * Bundled fonts (README §5.3, decision Q4): Hanken Grotesk 400/500 for the UI and JetBrains Mono
 * 400 for commands and code. Both are SIL OFL 1.1; the files and their licences live in
 * `assets/fonts/<family>/` and are listed in THIRD_PARTY_NOTICES (scripts/licences.mjs).
 *
 * The keys are the family names `theme.font` uses. The root layout keeps the native splash up
 * until these load (or fail), so the first frame never flashes the system font.
 */
import { useFonts } from 'expo-font'

import { font } from './theme'

export const FONT_ASSETS = {
  [font.regular]: require('../../assets/fonts/hanken-grotesk/HankenGrotesk_400Regular.ttf'),
  [font.medium]: require('../../assets/fonts/hanken-grotesk/HankenGrotesk_500Medium.ttf'),
  [font.mono]: require('../../assets/fonts/jetbrains-mono/JetBrainsMono_400Regular.ttf')
} as const

/**
 * True once the fonts are usable OR failed to load. A failed load must never strand the app on
 * the splash: text then falls back to the system face, which is ugly but works.
 */
export function useAppFontsReady(): boolean {
  const [loaded, error] = useFonts(FONT_ASSETS)
  return loaded || error != null
}
