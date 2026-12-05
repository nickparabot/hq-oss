/**
 * The full-screen media viewer (PRD F11, AC-M7..M9). Route: /media/<backendId>/<storedSessionId>
 * ?profile=<name>. The chat hands over the files it shows (src/media/viewer.ts); the URL carries
 * no file name, id or path (SR-MC-1/10). A cold start (no hand-off) lists the chat's agent files
 * from its media controller.
 *
 * Android back (AC-76): an open sheet closes first (Modal onRequestClose), then back closes the
 * viewer, before anything on the chat underneath.
 */
import { File } from 'expo-file-system'
import { Stack, router, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, BackHandler, View } from 'react-native'

import { backendStore } from '../../../src/backends'
import { backendName } from '../../../src/backends/identity'
import type { BackendRecord } from '../../../src/backends/store'
import { chatMedia, exportDeps, mediaAudio, mediaLeaves, pdfPage, playableSource } from '../../../src/media/app'
import { isLocal, type ChatMedia } from '../../../src/media/model'
import { closeViewer, requestGoTo, viewerSession, type ViewerEntry } from '../../../src/media/viewer'
import { EmptyState, Notice } from '../../../src/ui'
import { agentIdentity } from '../../../src/ui/agent-identity'
import { MediaViewer } from '../../../src/ui/media-viewer'
import { useThemedStyles, type Theme } from '../../../src/ui/theme'

export default function MediaViewerScreen() {
  const params = useLocalSearchParams<{ backend: string; session: string; profile?: string }>()
  const s = useThemedStyles(styles)
  const [record, setRecord] = useState<BackendRecord | null | undefined>(undefined)
  const backendId = String(params.backend)
  const storedId = String(params.session)

  useEffect(() => {
    backendStore
      .get(backendId)
      .then((r) => setRecord(r ?? null))
      .catch(() => setRecord(null))
  }, [backendId])

  const close = useCallback(() => {
    closeViewer()
    if (router.canGoBack()) router.back()
  }, [])

  // AC-76: back closes the viewer first (sheets close themselves before this runs).
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        close()
        return true
      })
      return () => sub.remove()
    }, [close])
  )

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false, title: 'Media' }} />
      {record === undefined ? <ActivityIndicator style={s.spinner} /> : null}
      {record === null || (record && record.status !== 'active') ? (
        <View style={s.pad}>
          <Notice tone="error">This backend is not paired on this phone any more.</Notice>
        </View>
      ) : null}
      {record && record.status === 'active' ? <Viewer record={record} storedId={storedId} profile={String(params.profile ?? '')} onClose={close} /> : null}
    </View>
  )
}

function Viewer({ record, storedId, profile, onClose }: { record: BackendRecord; storedId: string; profile: string; onClose: () => void }) {
  const s = useThemedStyles(styles)
  const handoff = viewerSession(record.id, storedId)
  const controller = useMemo(() => chatMedia(record, handoff?.profile ?? profile, storedId), [record, handoff?.profile, profile, storedId])
  const agentName = handoff?.sender ?? agentIdentity(profile).name
  // Cold start: the chat's agent files, from the manifest.
  const [fallback, setFallback] = useState<ViewerEntry[] | null>(null)
  useEffect(() => {
    if (handoff) return
    let live = true
    void controller.refresh().finally(() => {
      if (live) setFallback(controller.all.filter((m) => m.available).map((m) => ({ media: m, anchorId: `r${m.message.rowId}` })))
    })
    return () => {
      live = false
    }
  }, [handoff, controller])
  const entries = handoff?.entries ?? fallback

  const bytesOf = useCallback(
    async (m: ChatMedia, key: string): Promise<{ bytes: Uint8Array; mime: string } | null> => {
      if (isLocal(m)) return { bytes: await new File(m.uri).bytes(), mime: m.mime }
      const got = await controller.bytes(key)
      return got ? { bytes: got.bytes, mime: got.meta.mime } : null
    },
    [controller]
  )
  // SR-MC-3 (Anton D3 B-1): the controller checks the whole file against the decode limits before
  // it makes a `data:` URI; a refused image becomes its `unsupported` card (Share/Save still work).
  const imageUri = useCallback(
    async (m: ChatMedia, key: string) => {
      if (isLocal(m)) return m.uri
      const got = await controller.image(key)
      return got && 'uri' in got ? got.uri : null
    },
    [controller]
  )
  const pdf = useCallback(
    async (m: ChatMedia, key: string, page: number) => {
      const got = await bytesOf(m, key)
      if (!got) throw new Error('not on this phone')
      return pdfPage(got.bytes, page)
    },
    [bytesOf]
  )
  const playable = useCallback((m: ChatMedia, key: string) => playableSource(controller, m, key), [controller])
  const deps = useMemo(() => exportDeps(controller), [controller])

  if (!entries) return <ActivityIndicator style={s.fill} accessibilityLabel="Loading" />
  if (!entries.length) return <EmptyState title="No files in this chat" body="Files the agent sends show up here." />
  return (
    <MediaViewer
      entries={entries}
      start={handoff?.start ?? 0}
      backendId={record.id}
      backendLabel={backendName(record)}
      senderOf={(m) => (isLocal(m) ? 'You' : agentName)}
      controller={controller}
      onClose={onClose}
      onGoTo={(anchorId) => {
        requestGoTo(record.id, storedId, anchorId)
        onClose()
      }}
      exportDeps={deps}
      leaves={mediaLeaves}
      imageUri={imageUri}
      pdfPage={pdf}
      openPlayable={playable}
      audio={mediaAudio}
    />
  )
}

const styles = (t: Theme) => ({
  screen: { flex: 1, backgroundColor: t.colors.canvas },
  spinner: { marginTop: t.space.xxl },
  pad: { padding: t.space.screen },
  fill: { flex: 1 }
})
