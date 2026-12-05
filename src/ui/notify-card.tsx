/**
 * AC-78: the notification permission is asked in context, after the first pairing (this card on
 * the Inbox), never at first launch, with a one-line purpose. Denied for good: a fix card with
 * "Open settings". "Not now" hides it on this phone for a week.
 */
import type { PermissionState } from '../platform/push'
import { AskCard } from './permission'

export const NOTIFY_PURPOSE = 'HQ tells you when an agent needs a decision. Notifications say what kind of thing is waiting and on which backend, never what it says.'
export const PROMPT_SNOOZE_MS = 7 * 24 * 3600_000

/** Whether the Inbox shows the card. */
export function showNotifyCard(input: { supported: boolean; permission: PermissionState | null; activeBackends: number; dismissedAt: number | null; now: number }): 'ask' | 'fix' | null {
  if (!input.supported || !input.permission || input.activeBackends === 0) return null
  if (input.permission.status === 'granted') return null
  if (input.dismissedAt !== null && input.now - input.dismissedAt < PROMPT_SNOOZE_MS) return null
  return input.permission.canAskAgain ? 'ask' : 'fix'
}

export function NotifyCard({ mode, onAsk, onSettings, onLater }: { mode: 'ask' | 'fix'; onAsk: () => void; onSettings: () => void; onLater: () => void }) {
  return (
    <AskCard
      icon="bell"
      title={mode === 'ask' ? 'Get told when something needs you' : 'Notifications are off for HQ'}
      body={NOTIFY_PURPOSE}
      role={mode === 'fix' ? 'alert' : undefined}
      testID={`notify-card-${mode}`}
      later={{ title: 'Not now', onPress: onLater }}
      primary={
        mode === 'ask'
          ? { title: 'Turn on', accessibilityLabel: 'Turn on notifications', onPress: onAsk }
          : { title: 'Open settings', onPress: onSettings }
      }
    />
  )
}
