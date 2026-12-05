/**
 * Bottom navigation (PRD v1.3 §4), drawn as the floating NavCapsule (D1, README §5.6):
 * Home · Board · Briefs. Home (Needs you + Chats, slice D2) is the first tab, so back on the Board
 * or Briefs root goes to Home and back on Home leaves the app (AC-76, 6.1). Each tab keeps its own
 * stack. The More tab is gone: its screens open from the backends sheet behind the backend capsule.
 *
 * README A9: Board and Briefs are ALWAYS in the capsule. A backend without Kanban shows the Board
 * empty state, and Briefs shows "No briefs yet", instead of the tab appearing and disappearing.
 * Briefs is the R-OPS-1 Ops surface; the route stays `ops`.
 *
 * Every tab root draws its own FloatingHeader (backend capsule), so the stock header is off.
 */
import { Tabs, type BottomTabBarProps } from 'expo-router/js-tabs'
import { useEffect } from 'react'
import { AppState } from 'react-native'

import { refreshBackends } from '../../src/backends'
import { useSharePresenter } from '../../src/share/present'
import { type IconName } from '../../src/ui/icon'
import { NavCapsuleTabBar } from '../../src/ui/nav-capsule'
import { useTheme } from '../../src/ui/theme'

/** The capsule's Lucide icon per tab route. */
const TAB_ICONS: Record<string, IconName> = { home: 'home', board: 'squareKanban', ops: 'newspaper' }

function tabBar(props: BottomTabBarProps) {
  return <NavCapsuleTabBar {...props} icons={TAB_ICONS} />
}

export default function TabsLayout() {
  const { colors: c } = useTheme()
  // AC-37: a shared item opens the share screen over whatever tab is showing.
  useSharePresenter()
  // AC-9: background backends refresh over REST on app open (and when the app comes back).
  useEffect(() => {
    void refreshBackends()
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refreshBackends()
    })
    return () => sub.remove()
  }, [])
  return (
    <Tabs
      // AC-76: back on a non-first tab root goes to the first tab; on the first it leaves the app.
      backBehavior="firstRoute"
      tabBar={tabBar}
      screenOptions={{
        headerShown: false,
        // Every tab scrolls under the floating capsule and pads its own scroll content with
        // useNavCapsuleInset() (capsule + lift + safe area + a breath), so the last row clears it.
        sceneStyle: { backgroundColor: c.canvas }
      }}
    >
      <Tabs.Screen name="home" options={{ title: 'Home', tabBarAccessibilityLabel: 'Home: needs you and chats' }} />
      <Tabs.Screen name="board" options={{ title: 'Board', tabBarAccessibilityLabel: 'Board' }} />
      <Tabs.Screen name="ops" options={{ title: 'Briefs', tabBarAccessibilityLabel: 'Briefs: briefs, pull requests and deploys' }} />
    </Tabs>
  )
}
