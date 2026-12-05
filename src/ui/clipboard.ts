/** The app's one copy path (expo-clipboard): code blocks, tool results and whole replies (A3.2). */
import * as Clipboard from 'expo-clipboard'

/** Copies `value` exactly as given, then calls `onCopied` (the screen shows the "Copied" snack). */
export async function copyText(value: string, onCopied: () => void): Promise<void> {
  await Clipboard.setStringAsync(value)
  onCopied()
}
