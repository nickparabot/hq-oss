/**
 * Haptics (README §5.5). Every haptic in the app goes through this module, never expo-haptics
 * directly, so the vocabulary stays small and consistent:
 *   tick       light impact: send, each rising step of hold-to-approve
 *   selection  segmented controls, pickers
 *   success    a completed approval (after the biometric)
 *   warning    a refused or risky action
 *   error      a failure (deny failed, send failed)
 *
 * Fire-and-forget and never throws: a device without a vibrator (or with haptics off) just does
 * nothing, and under Jest the module is a no-op so tests stay deterministic.
 */
import * as Haptics from 'expo-haptics'

export interface HapticsApi {
  tick(): void
  selection(): void
  success(): void
  warning(): void
  error(): void
}

type Impl = Pick<typeof Haptics, 'impactAsync' | 'selectionAsync' | 'notificationAsync' | 'ImpactFeedbackStyle' | 'NotificationFeedbackType'>

export function createHaptics(impl: Impl, enabled: boolean): HapticsApi {
  const fire = (run: () => Promise<unknown>) => {
    if (!enabled) return
    try {
      run().catch(() => undefined)
    } catch {
      // Unsupported device or missing native module: haptics are a nicety, never an error.
    }
  }
  return {
    tick: () => fire(() => impl.impactAsync(impl.ImpactFeedbackStyle.Light)),
    selection: () => fire(() => impl.selectionAsync()),
    success: () => fire(() => impl.notificationAsync(impl.NotificationFeedbackType.Success)),
    warning: () => fire(() => impl.notificationAsync(impl.NotificationFeedbackType.Warning)),
    error: () => fire(() => impl.notificationAsync(impl.NotificationFeedbackType.Error))
  }
}

export const haptics: HapticsApi = createHaptics(Haptics, process.env.NODE_ENV !== 'test')
