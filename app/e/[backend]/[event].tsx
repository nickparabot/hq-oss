/**
 * A tapped notification (AC-41). Route: /e/<backend>/<event>; <backend> is this phone's id for the
 * backend, or the relay id when the tap came through the push-tap App Link (AC-81).
 *
 * The event is fetched from the backend first (SR-15, ≤ 10 s). Then the exact item opens: the live
 * prompt for an approval / clarify / sudo (its decision screen, after the backend's socket replays
 * it), the card for a needs_input, the Devices screen for a pairing or revoke. If it is gone or
 * already answered, the app says so and opens Home (Needs you). Nothing is ever approved from here.
 */
import { Stack, router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native'

import { backendName, backendStore, clientFor, selection } from '../../../src/backends'
import { BackendHttpError } from '../../../src/backends/client'
import type { BackendRecord } from '../../../src/backends/store'
import { answerable } from '../../../src/chat/requests'
import { liveFor } from '../../../src/chat/runtime'
import { FETCH_TIMEOUT_MS } from '../../../src/push/pipeline'
import { planTap, type TapPlan } from '../../../src/push/links'
import { pushBook } from '../../../src/push/runtime'
import { parseEvent } from '../../../src/push/wire'
import { Button, Notice } from '../../../src/ui'
import { DetailScreen } from '../../../src/ui/detail'
import { useThemedStyles, type Theme } from '../../../src/ui/theme'

const SEG = /^[A-Za-z0-9_-]{1,64}$/
const EVENT = /^[A-Za-z0-9_-]{8,64}$/
/** How long to wait for the backend's socket to replay a session prompt. */
const PROMPT_WAIT_MS = 12_000

function toInbox(notice: string) {
  router.replace(notice ? { pathname: '/home', params: { notice } } : '/home')
}

async function findRecord(id: string): Promise<BackendRecord | undefined> {
  const direct = await backendStore.get(id)
  if (direct) return direct
  const local = await pushBook.backendFor(id)
  return local ? backendStore.get(local) : undefined
}

function timeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))])
}

export default function EventTap() {
  const st = useThemedStyles(makeStyles)
  const params = useLocalSearchParams<{ backend: string; event: string }>()
  const backend = String(params.backend ?? '')
  const event = String(params.event ?? '')
  const [state, setState] = useState<{ phase: 'loading' | 'waiting' | 'error'; text: string }>({ phase: 'loading', text: '' })
  const cancelled = useRef(false)

  const openSession = useCallback(async (record: BackendRecord, sessionId: string) => {
    setState({ phase: 'waiting', text: `Opening the prompt on ${backendName(record)}…` })
    const live = liveFor(record)
    const deadline = Date.now() + PROMPT_WAIT_MS
    while (!cancelled.current && Date.now() < deadline) {
      const req = live.requests.all().find((r) => r.sessionId === sessionId && answerable(r))
      if (req) {
        router.replace({ pathname: '/decision/[backend]/[key]', params: { backend: record.id, key: `req:${req.id}` } })
        return
      }
      await live.sync()
      await new Promise((r) => setTimeout(r, 600))
    }
    if (!cancelled.current) toInbox(`Couldn't open the prompt on ${backendName(record)} yet. If it is still waiting, it is in Needs you on Home.`)
  }, [])

  const run = useCallback(async () => {
    if (!SEG.test(backend) || !EVENT.test(event)) return toInbox('That link is not one HQ made.')
    const record = await findRecord(backend)
    if (!record || record.status !== 'active') return toInbox("That backend isn't paired with this phone any more.")
    let plan: TapPlan
    try {
      const raw = await timeout(clientFor(record).event(event), FETCH_TIMEOUT_MS)
      const parsed = parseEvent(raw, event)
      if (!parsed) throw new Error('bad event')
      plan = planTap(parsed)
    } catch (error) {
      if (error instanceof BackendHttpError && error.status === 404) plan = planTap(null)
      else {
        if (!cancelled.current) setState({ phase: 'error', text: `Couldn't reach ${backendName(record)}. Check your connection and try again.` })
        return
      }
    }
    if (cancelled.current) return
    // The item belongs to this backend: the switcher follows, so Home and Board agree.
    selection.set(record.id)
    if (plan.kind === 'gone' || plan.kind === 'inbox') return toInbox(plan.message)
    if (plan.kind === 'card') return router.replace({ pathname: '/card/[backend]/[board]/[task]', params: { backend: record.id, board: plan.board, task: plan.task } })
    if (plan.kind === 'question') return router.replace({ pathname: '/decision/[backend]/[key]', params: { backend: record.id, key: `question:${plan.questionId}` } })
    if (plan.kind === 'brief') return router.replace({ pathname: '/brief/[backend]/[id]', params: { backend: record.id, id: plan.briefId } })
    if (plan.kind === 'devices') return router.replace({ pathname: '/backend/[id]/devices', params: { id: record.id } })
    await openSession(record, plan.sessionId)
  }, [backend, event, openSession])

  useFocusEffect(
    useCallback(() => {
      cancelled.current = false
      void run()
      return () => {
        cancelled.current = true
      }
    }, [run])
  )

  return (
    <DetailScreen center onBack={() => toInbox('')}>
      <Stack.Screen options={{ title: 'Opening', headerShown: false }} />
      <View style={st.body}>
        {state.phase === 'error' ? (
          <>
            <Notice tone="error">{state.text}</Notice>
            <Button
              title="Try again"
              onPress={() => {
                setState({ phase: 'loading', text: '' })
                void run()
              }}
            />
            <Button title="Open Home" kind="secondary" onPress={() => toInbox('')} />
          </>
        ) : (
          <View style={st.waiting} accessibilityLiveRegion="polite">
            <ActivityIndicator size="large" color={st.spinner.color} />
            <Text style={st.text}>{state.text || 'Checking with your backend…'}</Text>
            <View style={st.full}>
              <Button title="Open Home" kind="secondary" onPress={() => toInbox('')} />
            </View>
          </View>
        )}
      </View>
    </DetailScreen>
  )
}

const makeStyles = (t: Theme) =>
  StyleSheet.create({
    body: { gap: t.space.md },
    waiting: { alignItems: 'center', gap: t.space.md },
    spinner: { color: t.colors.ink },
    text: { ...t.type.body, color: t.colors.ink2, textAlign: 'center' },
    full: { alignSelf: 'stretch' }
  })
