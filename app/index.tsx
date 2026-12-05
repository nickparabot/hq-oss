import { Redirect, router, useFocusEffect } from 'expo-router'
import { useCallback, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { backendStore, hostOf } from '../src/backends'
import type { BackendRecord } from '../src/backends/store'
import { createLogger } from '../src/log'
import { heldShare } from '../src/share'
import { useSharePresenter } from '../src/share/present'
import { StatusBadge } from '../src/ui'
import { FloatingHeader, PillButton, useFloatingHeaderInset } from '../src/ui/buttons'
import { Icon } from '../src/ui/icon'
import { useThemedStyles, type Theme } from '../src/ui/theme'
import { WELCOME_ACTIONS, Welcome } from '../src/ui/welcome'
import { visa } from '../src/visa'

const log = createLogger('home')

/**
 * D11 A-V1 (AC-1 amended): only in a build with the App Link host Visa redirects to, so the tab has
 * a verified https redirect to come back to. Secondary next to Welcome's one primary (Pair).
 */
const VISA_SIGN_IN = visa.configured ? (
  <PillButton title="Sign in with Muchiround Visa" kind="secondary" onPress={() => router.push('/visa')} testID="welcome-visa" />
) : null

export default function Home() {
  const s = useThemedStyles(styles)
  const [backends, setBackends] = useState<BackendRecord[] | null>(null)
  useSharePresenter()

  useFocusEffect(
    useCallback(() => {
      backendStore
        .list()
        .then(setBackends)
        .catch((error: unknown) => {
          log.error('backend list failed', error)
          setBackends([])
        })
    }, [])
  )

  const paired = backends ?? []
  // With a usable backend, the app opens on Home (Needs you first, PRD v1.3 §4, AC-21).
  // A shared item waiting for its draft wins: the share screen is pushed over home instead.
  if (paired.some((b) => b.status === 'active') && !heldShare()) return <Redirect href="/home" />
  return (
    <View style={s.screen}>
      {backends === null ? null : paired.length === 0 ? <Welcome visaAction={VISA_SIGN_IN} /> : <NotYetActive paired={paired} />}
    </View>
  )
}

/** Paired backends that are not usable yet (waiting for confirmation, or revoked), and Pair another. */
function NotYetActive({ paired }: { paired: BackendRecord[] }) {
  const s = useThemedStyles(styles)
  const top = useFloatingHeaderInset()
  const bottom = useSafeAreaInsets().bottom
  return (
    <>
      <ScrollView contentContainerStyle={[s.content, { paddingTop: top, paddingBottom: bottom + s.content.paddingBottom }]}>
        <Text style={s.title} accessibilityRole="header">
          Backends
        </Text>
        {paired.map((b) => (
          <Pressable
            key={b.id}
            accessibilityRole="button"
            accessibilityLabel={`${hostOf(b.origin)}, ${b.status}`}
            onPress={() => router.push({ pathname: '/backend/[id]', params: { id: b.id } })}
            style={({ pressed }) => [s.card, pressed && s.pressed]}
          >
            <View style={s.cardText}>
              <Text style={s.host} numberOfLines={1}>
                {hostOf(b.origin)}
              </Text>
              <Text style={s.meta} numberOfLines={1}>
                {b.label}
                {b.profile ? ` · profile ${b.profile}` : ''}
              </Text>
              <StatusBadge status={b.status} />
            </View>
            <Icon name="chevronRight" color="ink3" />
          </Pressable>
        ))}
        {/* D11 A-V1 (AC-1 amended): only in a build with the App Link host Visa redirects to. */}
        {visa.configured ? <PillButton title="Sign in with Muchiround Visa" kind="secondary" onPress={() => router.push('/visa')} testID="backends-visa" /> : null}
        <PillButton title="Pair another backend" icon="qrCode" onPress={() => router.push('/pair')} />
      </ScrollView>
      <FloatingHeader title="HQ" actions={WELCOME_ACTIONS} />
    </>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    content: { paddingHorizontal: t.space.screen, gap: t.space.sm, paddingBottom: t.space.xxl },
    title: { ...t.type.display, color: t.colors.ink, marginBottom: t.space.xs },
    card: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, minHeight: t.size.primaryTap, padding: t.space.screen, borderRadius: t.radius.card, backgroundColor: t.colors.surface },
    cardText: { flex: 1, gap: t.space.xs },
    host: { ...t.type.bodyMedium, color: t.colors.ink },
    meta: { ...t.type.callout, color: t.colors.ink2 },
    pressed: { opacity: 0.8 }
  })
