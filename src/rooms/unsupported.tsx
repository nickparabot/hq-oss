/**
 * The unsupported rooms block (HQ v2 chats spec Part B.2; the F2 arm of card t_71144293).
 *
 * Both room screens land here whenever the store resolves `status: 'unsupported'` — the in-room
 * screen on a deep link or on an open room whose backend fails the gate, and the new-room screen
 * because `capable` requires a `ready` surface. One component, so the two screens cannot drift:
 * they previously each carried the same hardcoded pair of sentences, which printed the `not_wired`
 * body for every reason, including a probe that never answered (Joan's blocking condition on the
 * launch pin `c22b74a`).
 *
 * The words come from `roomsUnsupportedCopy` (copy.ts) — the same source the BackendsSheet row
 * draws its rooms line from. Presentational only: the gate, the store and the fail-closed arm are
 * untouched.
 */
import { StyleSheet, View } from 'react-native'

import { FloatingHeader, useFloatingHeaderInset } from '../ui/buttons'
import { EmptyState } from '../ui/lists'
import { useThemedStyles, type Theme } from '../ui/theme'
import { roomsUnsupportedCopy } from './copy'
import type { RoomsFlag } from './gate'

export function RoomsUnsupported({
  flag,
  header,
  onBack,
  testID
}: {
  /** The flag the gate failed on, kept by the store so the screen can say why (C-6). */
  flag: RoomsFlag
  /** The screen's own header title: "Room" or "New room". */
  header: string
  onBack: () => void
  testID: string
}) {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const copy = roomsUnsupportedCopy(flag)
  return (
    <>
      <FloatingHeader leading="back" onLeading={onBack} title={header} />
      <View style={[s.margins, { paddingTop: top }]}>
        <EmptyState title={copy.title} body={copy.body} testID={testID} />
      </View>
    </>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    margins: { paddingHorizontal: t.space.screen }
  })
