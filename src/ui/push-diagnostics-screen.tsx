/**
 * More → Notifications → Push diagnostics (A6.1). One screen that says where a push stops:
 *
 *  1. A headline: the first problem found, or "ready".
 *  2. "Show a local test notification": HQ posts one itself on the approvals channel. If it
 *     appears, the display path works and any gap is before it (FCM, the task, the fetch).
 *  3. The last pushes this phone handled (newest first), then the checks behind the headline,
 *     then the socket closes behind a disclosure (they matter only when chasing drops).
 *
 * Nothing here holds content or a token: event ids are cut to 12 characters, the token is a hash.
 */
import { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import type { LinkClose, Receipt } from '../diagnostics/ring'
import { diagnose, headline, linkLine, receiptLine, type DiagnoseInput, type ReceiptLine, type Tone } from '../push/diagnose'
import { DetailScreen, Footnote, Group } from './detail'
import { Icon } from './icon'
import { Button, Notice } from './index'
import { SectionHeader } from './lists'
import { Toast } from './toast'
import { useTheme, useThemedStyles, type Theme } from './theme'

export interface PushDiagnosticsActions {
  refresh: () => Promise<void>
  localTest: () => Promise<'posted' | 'failed'>
  clear: () => Promise<void>
}

export interface PushDiagnosticsProps extends DiagnoseInput {
  receipts: Receipt[]
  links: LinkClose[]
  actions: PushDiagnosticsActions
}

type ToneKey = 'ok' | 'risk' | 'waitingInk'

function toneKey(tone: Tone): ToneKey {
  return tone === 'good' ? 'ok' : tone === 'bad' ? 'risk' : 'waitingInk'
}

/** A status dot with the tone in words beside it (never colour alone): the title says it. */
function Dot({ tone }: { tone: Tone }) {
  const st = useThemedStyles(styles)
  const { colors: c } = useTheme()
  return <View style={[st.dot, { backgroundColor: tone === 'warn' ? c.waiting : c[toneKey(tone)] }]} />
}

function Line({ line, testID }: { line: ReceiptLine; testID?: string }) {
  const st = useThemedStyles(styles)
  return (
    <View style={st.line} accessible accessibilityLabel={`${line.title}. ${line.detail}`} testID={testID}>
      <Dot tone={line.tone} />
      <View style={st.text}>
        <Text style={st.lineTitle}>{line.title}</Text>
        <Text style={st.detail} selectable>
          {line.detail}
        </Text>
      </View>
    </View>
  )
}

export function PushDiagnosticsScreen(props: PushDiagnosticsProps) {
  const st = useThemedStyles(styles)
  const { colors: c } = useTheme()
  const { actions } = props
  const [busy, setBusy] = useState(false)
  const [showLinks, setShowLinks] = useState(false)
  const [snack, setSnack] = useState('')
  const checks = diagnose(props)
  const head = headline(checks)
  const receipts = [...props.receipts].reverse()
  const links = [...props.links].reverse()
  const drops = props.links.filter((l) => l.by === 'remote').length

  const test = () => {
    setBusy(true)
    void actions
      .localTest()
      .then((r) => setSnack(r === 'posted' ? 'Test posted. Check the notification shade.' : "Couldn't post the test. See the list below."))
      .finally(() => {
        setBusy(false)
        void actions.refresh()
      })
  }

  return (
    <>
      <DetailScreen title="Push diagnostics" testID="push-diagnostics">
        <Notice tone={head.tone === 'bad' ? 'error' : head.tone === 'good' ? 'good' : 'warn'}>{head.text}</Notice>

        <View style={st.stack}>
          <Button title="Show a local test notification" onPress={test} busy={busy} accessibilityHint="HQ posts one notification itself, on the approvals channel." />
          <Footnote>If this one appears but a push from your backend doesn&apos;t, the problem is before the phone shows it. The list below says where.</Footnote>
        </View>

        <View style={st.stack}>
          <SectionHeader title="Last pushes on this phone" />
          {receipts.length === 0 ? (
            <Text style={st.empty} testID="receipts-empty">
              None yet. If a push was sent and nothing is listed here, it never reached HQ: check the battery setting and the permission above.
            </Text>
          ) : (
            <View style={st.card}>
              {receipts.map((r, i) => (
                <Line key={`${r.t}-${i}`} line={receiptLine(r, i)} testID="receipt" />
              ))}
            </View>
          )}
        </View>

        <Group title="This phone">
          {checks.map((ck) => (
            <View key={ck.id} style={st.check} accessible accessibilityLabel={`${ck.label}: ${ck.value}`} testID={`check-${ck.id}`}>
              <Dot tone={ck.tone} />
              <View style={st.text}>
                <Text style={st.checkTitle}>{ck.label}</Text>
                <Text style={[st.detail, ck.tone !== 'good' && { color: c[toneKey(ck.tone)] }]}>{ck.value}</Text>
              </View>
            </View>
          ))}
        </Group>

        <View style={st.stack}>
          <Pressable
            onPress={() => setShowLinks((v) => !v)}
            accessibilityRole="button"
            accessibilityState={{ expanded: showLinks }}
            accessibilityLabel={`Connection closes, ${props.links.length}`}
            style={({ pressed }) => [st.disclosure, pressed && st.pressed]}
            testID="links-toggle"
          >
            <View style={st.text}>
              <Text style={st.lineTitle}>Connection closes</Text>
              <Text style={st.detail}>{props.links.length === 0 ? 'None recorded' : `${props.links.length} recorded, ${drops} not by HQ`}</Text>
            </View>
            <View style={st.trail}>
              <Text style={st.toggleText}>{showLinks ? 'Hide' : 'Show'}</Text>
              <Icon name={showLinks ? 'chevronDown' : 'chevronRight'} size="sm" color="ink2" />
            </View>
          </Pressable>
          {showLinks && links.length > 0 ? (
            <View style={st.card}>
              {links.map((l, i) => (
                <Line key={`${l.t}-${i}`} line={linkLine(l, i)} testID="link-close" />
              ))}
            </View>
          ) : null}
        </View>

        <View style={st.stack}>
          <Button title="Clear these lists" kind="secondary" onPress={() => void actions.clear().then(() => setSnack('Cleared.'))} />
          <Footnote>Kept on this phone only: times, event ids cut short, results and codes. Never a message, a command or the push token.</Footnote>
        </View>
      </DetailScreen>
      <Toast text={snack} onHide={() => setSnack('')} />
    </>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    stack: { gap: t.space.xs },
    empty: { ...t.type.callout, color: t.colors.ink2 },
    card: { backgroundColor: t.colors.surface, borderRadius: t.radius.card, paddingHorizontal: t.space.md, paddingVertical: t.space.xxs },
    line: { minHeight: t.size.primaryTap + t.space.xs, flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingVertical: t.space.xs },
    check: { minHeight: t.size.primaryTap, flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingVertical: t.space.xs },
    text: { flex: 1, gap: 2 },
    lineTitle: { ...t.type.bodyMedium, color: t.colors.ink },
    checkTitle: { ...t.type.calloutMedium, color: t.colors.ink },
    detail: { ...t.type.callout, color: t.colors.ink2 },
    dot: { width: t.space.xs, height: t.space.xs, borderRadius: t.radius.circle(t.space.xs) },
    disclosure: { minHeight: t.size.primaryTap + t.space.xs, borderRadius: t.radius.card, backgroundColor: t.colors.surface, paddingHorizontal: t.space.md, flexDirection: 'row', alignItems: 'center', gap: t.space.sm },
    pressed: { opacity: 0.8 },
    trail: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs },
    toggleText: { ...t.type.calloutMedium, color: t.colors.ink }
  })
