/**
 * The full-screen media viewer (PRD F11, AC-M7..M9, slice D3c). The route
 * (app/media/[backend]/[session].tsx) feeds it the chat's files and the platform deps.
 *
 *  - Header: Close, "3 of 12", Go to message. Footer: Previous, Share, Save, Next. A horizontal
 *    swipe at 1x also moves between files.
 *  - Images and PDF pages: pinch zoom (1x to 4x), double tap (1x / 2.5x), pan while zoomed.
 *  - Video: expo-video's player with native controls, from a short-lived hq-view copy (SR-MC-5)
 *    released when the page goes away. Audio: the inline AudioBar. Other files: a file card.
 *  - Every AC-M15 state shows its own text and icon; Load, Cancel and Retry act on the chat's
 *    media controller (no download without a tap, AC-M10/M11).
 *  - Share and Save go through `exportMedia`: the SR-MC-7 notice sheet comes first, once per
 *    backend, and nothing is copied out until Continue.
 *
 * Colours and type come from the theme only; every control is 48 dp and labelled (AC-60).
 */
import { useVideoPlayer, VideoView } from 'expo-video'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ActivityIndicator, Animated, Image, Pressable, StyleSheet, Text, View, type GestureResponderEvent, type LayoutChangeEvent } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { LEAVES_BODY, LEAVES_TITLE, type MediaLeavesSetting } from '../media/leaves'
import { bytesText, isLocal, typeLabel, type ChatMedia } from '../media/model'
import type { AudioCoordinator, PlayableSource } from '../media/playback'
import type { MediaController, MediaPreview, MediaStatus } from '../media/runtime'
import { onMediaResumed } from '../media/sweeps'
import { clampPan, clampZoom, DOUBLE_TAP_MS, doubleTapZoom, exportMedia, MAX_PDF_PAGES, positionText, viewerKey, viewerPageCount, type ExportAction, type ExportDeps, type ViewerEntry } from '../media/viewer'
import { FloatingHeader, IconCircle, PillButton, useFloatingHeaderInset } from './buttons'
import { Icon } from './icon'
import { AudioBar, stateText } from './media'
import { Sheet } from './sheet'
import { space, useThemedStyles, type Theme } from './theme'
import { Toast } from './toast'

export interface MediaViewerProps {
  entries: readonly ViewerEntry[]
  start: number
  backendId: string
  backendLabel: string
  /** "Linus" or "You", per file. */
  senderOf: (m: ChatMedia) => string
  controller: MediaController | null
  onClose: () => void
  onGoTo: (anchorId: string) => void
  exportDeps: ExportDeps
  leaves: Pick<MediaLeavesSetting, 'acknowledge'>
  /** The full image for the viewer, as a `data:` or local URI. */
  imageUri: (m: ChatMedia, key: string) => Promise<string | null>
  /** One PDF page (0-based). */
  pdfPage: (m: ChatMedia, key: string, page: number) => Promise<MediaPreview>
  /** The playable copy of a video or audio file (released when it stops). */
  openPlayable: (m: ChatMedia, key: string) => Promise<PlayableSource>
  audio?: AudioCoordinator | null
}

const READY_LOCAL: MediaStatus = { state: 'idle' }

function useStatus(m: ChatMedia, controller: MediaController | null): MediaStatus {
  const key = viewerKey(m)
  useSyncExternalStore(
    (fn) => (controller ? controller.subscribe(fn) : () => undefined),
    () => controller?.snapshot ?? 0
  )
  useEffect(() => {
    if (controller && !isLocal(m)) void controller.see(key)
  }, [controller, key, m])
  if (isLocal(m)) return READY_LOCAL
  if (controller) return controller.statusOf(key)
  return m.available ? { state: 'idle' } : { state: 'gone' }
}

/**
 * Local files are always on the phone; agent files once they are Ready, or Unsupported with their
 * meta (an image over the SR-MC-3 limits: a card, but Share and Save still work).
 */
function onPhone(m: ChatMedia, status: MediaStatus): boolean {
  return isLocal(m) || status.state === 'ready' || (status.state === 'unsupported' && !!status.meta)
}

export function MediaViewer(props: MediaViewerProps) {
  const s = useThemedStyles(styles)
  const insets = useSafeAreaInsets()
  const headerInset = useFloatingHeaderInset()
  const { entries } = props
  const [index, setIndex] = useState(() => Math.max(0, Math.min(props.start, entries.length - 1)))
  const [notice, setNotice] = useState<ExportAction | null>(null)
  const [dontShow, setDontShow] = useState(false)
  const [busy, setBusy] = useState<ExportAction | null>(null)
  const [toast, setToast] = useState('')
  const entry = entries[index]
  const m = entry?.media
  const status = useStatus(m ?? entries[0].media, props.controller)
  const count = entries.length
  const go = (d: number) => setIndex((i) => Math.max(0, Math.min(count - 1, i + d)))

  const run = async (action: ExportAction, acknowledged = false) => {
    if (!m) return
    setBusy(action)
    try {
      const out = await exportMedia(action, m, props.backendId, props.exportDeps, acknowledged)
      if (out.kind === 'notice') {
        setDontShow(false)
        setNotice(action)
      } else if (out.kind === 'saved' || out.kind === 'error') setToast(out.text)
    } finally {
      setBusy(null)
    }
  }
  const proceed = async () => {
    const action = notice
    setNotice(null)
    if (!action) return
    await props.leaves.acknowledge(props.backendId, dontShow).catch(() => undefined)
    await run(action, true)
  }

  if (!m) return null
  const key = viewerKey(m)
  const ready = onPhone(m, status)
  const pos = positionText(index, count)
  const sender = props.senderOf(m)
  return (
    <View style={s.screen} testID="media-viewer">
      <View style={[s.stage, { paddingTop: headerInset }]}>
        <Page key={key} {...props} m={m} mkey={key} status={status} sender={sender} position={{ index, count }} onSwipe={go} />
      </View>

      <FloatingHeader
        leading="close"
        onLeading={props.onClose}
        leadingLabel="Close viewer"
        center={
          <View style={s.headCenter} accessible accessibilityRole="header" accessibilityLabel={pos ? `${m.name}, ${pos}` : m.name}>
            <Text style={s.headName} numberOfLines={1}>
              {m.name}
            </Text>
            {pos ? <Text style={s.headPos}>{pos}</Text> : null}
          </View>
        }
        actions={[{ icon: 'goToMessage', accessibilityLabel: 'Go to message', onPress: () => props.onGoTo(entry.anchorId), testID: 'viewer-goto' }]}
      />

      <View style={[s.footer, { paddingBottom: insets.bottom + space.xs }]}>
        <IconCircle icon="back" accessibilityLabel="Previous file" onPress={() => go(-1)} disabled={index === 0} testID="viewer-prev" />
        <View style={s.footerMid}>
          <PillButton title="Share" kind="secondary" compact inline icon="share" onPress={() => void run('share')} disabled={!ready || busy !== null} busy={busy === 'share'} testID="viewer-share" />
          <PillButton title="Save" kind="secondary" compact inline icon="download" onPress={() => void run('save')} disabled={!ready || busy !== null} busy={busy === 'save'} testID="viewer-save" />
        </View>
        <IconCircle icon="chevronRight" accessibilityLabel="Next file" onPress={() => go(1)} disabled={index >= count - 1} testID="viewer-next" />
      </View>

      <Toast text={toast} onHide={() => setToast('')} />

      <Sheet visible={notice !== null} onClose={() => setNotice(null)} title={LEAVES_TITLE}>
        <Text style={s.sheetBody}>{LEAVES_BODY}</Text>
        <Pressable
          onPress={() => setDontShow((v) => !v)}
          accessibilityRole="checkbox"
          accessibilityLabel="Don't show this again"
          accessibilityState={{ checked: dontShow }}
          style={s.check}
          testID="leaves-dont-show"
        >
          <Icon name={dontShow ? 'squareCheck' : 'square'} />
          <Text style={s.checkText}>Don&apos;t show this again</Text>
        </Pressable>
        <View style={s.sheetActions}>
          <View style={s.flex}>
            <PillButton title="Cancel" kind="secondary" onPress={() => setNotice(null)} testID="leaves-cancel" />
          </View>
          <View style={s.flex}>
            <PillButton title="Continue" onPress={() => void proceed()} testID="leaves-continue" />
          </View>
        </View>
      </Sheet>
    </View>
  )
}

type PageProps = MediaViewerProps & { m: ChatMedia; mkey: string; status: MediaStatus; sender: string; position: { index: number; count: number }; onSwipe: (d: number) => void }

function Page(props: PageProps) {
  const { m, status } = props
  if (status.state === 'unsupported') return <FilePane {...props} />
  if (!onPhone(m, status)) return <StatePane {...props} />
  switch (m.kind) {
    case 'image':
      return <ImagePage {...props} />
    case 'pdf':
      return <PdfPages {...props} />
    case 'video':
      return <VideoPage {...props} />
    case 'audio':
      return <AudioPage {...props} />
    default:
      return <FilePane {...props} />
  }
}

/** Not on the phone yet, or can't be: the AC-M15 state, plus Load / Cancel / Retry. */
function StatePane({ m, mkey, status, controller, backendLabel }: PageProps) {
  const s = useThemedStyles(styles)
  const line = stateText(status, m, backendLabel)
  const size = !isLocal(m) && m.available ? m.size : null
  return (
    <View style={s.center} testID={`viewer-state-${status.state}`}>
      {status.state === 'checking' ? <ActivityIndicator accessibilityLabel="Loading" /> : null}
      {status.state === 'downloading' ? (
        <>
          <ActivityIndicator />
          <Text style={s.stateText} accessibilityLiveRegion="polite">
            {`${bytesText(status.received)} of ${bytesText(status.total)}`}
          </Text>
          <PillButton title="Cancel" kind="secondary" compact inline onPress={() => controller?.cancel(mkey)} accessibilityHint={`Stops downloading ${m.name}`} />
        </>
      ) : null}
      {line ? (
        <>
          <Icon name={line.icon} size="lg" color="ink2" />
          <Text style={s.stateText}>{status.state === 'idle' ? `${typeLabel(m.kind, isLocal(m) ? m.mime : m.available ? m.mime : undefined, m.name)}${size !== null ? ` · ${bytesText(size)}` : ''}` : line.text}</Text>
        </>
      ) : null}
      {status.state === 'idle' && controller ? <PillButton title="Load" compact inline icon="download" onPress={() => void controller.fetch(mkey)} accessibilityHint={`Downloads ${m.name}`} testID="viewer-load" /> : null}
      {(status.state === 'failed' || status.state === 'offline') && controller ? (
        <PillButton title="Retry" kind="secondary" compact inline icon="retry" onPress={() => void controller.retry(mkey)} testID="viewer-retry" />
      ) : null}
    </View>
  )
}

function FilePane({ m, status }: PageProps) {
  const s = useThemedStyles(styles)
  const size = isLocal(m) ? m.size : m.available ? m.size : null
  const mime = isLocal(m) ? m.mime : m.available ? m.mime : undefined
  return (
    <View style={s.center} testID="viewer-file">
      <View style={s.fileIcon}>
        <Icon name={status.state === 'unsupported' ? 'fileUnknown' : 'fileGeneric'} size="lg" />
      </View>
      <Text style={s.fileName}>{m.name}</Text>
      <Text style={s.stateText}>{[typeLabel(m.kind, mime, m.name), size !== null ? bytesText(size) : ''].filter(Boolean).join(' · ')}</Text>
      <Text style={s.stateText} testID="viewer-file-reason">{`${(status.state === 'unsupported' && status.reason) || "Can't preview this type"}. Share or Save it to open it in another app.`}</Text>
    </View>
  )
}

function ImagePage({ m, mkey, imageUri, sender, position, onSwipe }: PageProps) {
  const s = useThemedStyles(styles)
  const [uri, setUri] = useState<string | null | undefined>(isLocal(m) ? m.uri : undefined)
  useEffect(() => {
    if (isLocal(m)) return
    let live = true
    imageUri(m, mkey)
      .then((u) => live && setUri(u))
      .catch(() => live && setUri(null))
    return () => {
      live = false
    }
  }, [m, mkey, imageUri])
  if (uri === undefined) return <ActivityIndicator style={s.flex} accessibilityLabel="Loading" />
  if (uri === null) return <Failed text="Couldn't open this image." />
  return (
    <Zoomable onSwipe={onSwipe} label={`${m.kind === 'image' ? 'Image' : 'File'} ${position.count > 1 ? `${position.index + 1} of ${position.count}, ` : ''}${m.name}, from ${sender}`}>
      {/* SR-MC-3: decoded at the view's size, not the file's (Fresco ResizeOptions on Android). */}
      <Image source={{ uri }} style={s.fill} resizeMode="contain" resizeMethod="resize" accessibilityIgnoresInvertColors testID="viewer-image" />
    </Zoomable>
  )
}

/** Bumps when HQ returns to the foreground: the page's plaintext copy was swept, decrypt again (N-7). */
function useResumeEpoch(): number {
  const [epoch, setEpoch] = useState(0)
  useEffect(() => onMediaResumed(() => setEpoch((e) => e + 1)), [])
  return epoch
}

function PdfPages({ m, mkey, status, pdfPage, onSwipe }: PageProps) {
  const s = useThemedStyles(styles)
  const epoch = useResumeEpoch()
  const known = status.state === 'ready' ? status.preview?.pageCount : undefined
  const [page, setPage] = useState(0)
  const [pages, setPages] = useState<number | undefined>(known)
  // The last page that resolved; a different `page` reads as loading until its render lands.
  const [got, setGot] = useState<{ page: number; uri: string | null } | null>(null)
  useEffect(() => {
    let live = true
    // SR-MC-4: never past the first 200 pages (the pager can't get there either).
    if (page >= MAX_PDF_PAGES) return
    pdfPage(m, mkey, page)
      .then((r) => {
        if (!live) return
        setGot({ page, uri: r.uri })
        if (r.pageCount) setPages(r.pageCount)
      })
      .catch(() => live && setGot({ page, uri: null }))
    return () => {
      live = false
    }
  }, [m, mkey, page, pdfPage, epoch])
  const total = pages ?? known
  const last = total ? viewerPageCount(total) - 1 : 0
  const shown = !got || got.page !== page ? undefined : got.uri === null ? null : { page: got.page, uri: got.uri }
  return (
    <View style={s.flex}>
      {shown === undefined ? <ActivityIndicator style={s.flex} accessibilityLabel="Loading the page" /> : null}
      {shown === null ? <Failed text="Can't show this PDF on the phone. Share or Save it to open it in another app." /> : null}
      {shown ? (
        <Zoomable onSwipe={onSwipe} label={`Page ${shown.page + 1}${total ? ` of ${total}` : ''} of ${m.name}`}>
          <Image source={{ uri: shown.uri }} style={s.fill} resizeMode="contain" accessibilityIgnoresInvertColors testID="viewer-pdf-page" />
        </Zoomable>
      ) : null}
      {total && total > 1 ? (
        <View style={s.pager}>
          <IconCircle icon="back" variant="secondary" accessibilityLabel="Previous page" onPress={() => setPage((p) => Math.max(0, p - 1))} disabled={page === 0} testID="pdf-prev" />
          <Text style={s.pagerText} accessibilityLiveRegion="polite">{`Page ${page + 1} of ${total}`}</Text>
          <IconCircle icon="chevronRight" variant="secondary" accessibilityLabel="Next page" onPress={() => setPage((p) => Math.min(last, p + 1))} disabled={page >= last} testID="pdf-next" />
        </View>
      ) : null}
      {total && total > MAX_PDF_PAGES ? (
        <Text style={s.pagerNote} testID="pdf-cap-note">
          {`Showing the first ${MAX_PDF_PAGES} pages. Share or Save it to read the rest.`}
        </Text>
      ) : null}
    </View>
  )
}

function VideoPage({ m, mkey, openPlayable }: PageProps) {
  const s = useThemedStyles(styles)
  const [src, setSrc] = useState<PlayableSource | null | undefined>(undefined)
  // SR-MC-5: background swept the hq-view copy; the foreground decrypts a fresh one (Anton D3 N-7).
  const epoch = useResumeEpoch()
  useEffect(() => {
    let live = true
    let got: PlayableSource | null = null
    openPlayable(m, mkey)
      .then((p) => {
        got = p
        if (live) setSrc(p)
        else p.release()
      })
      .catch(() => live && setSrc(null))
    return () => {
      live = false
      got?.release()
    }
  }, [m, mkey, openPlayable, epoch])
  if (src === undefined) return <ActivityIndicator style={s.flex} accessibilityLabel="Loading the video" />
  if (src === null) return <Failed text="Couldn't play this video." />
  // Keyed by the copy: a re-opened copy gets a fresh player.
  return <Player key={src.uri} uri={src.uri} label={`Video, ${m.name}`} />
}

function Player({ uri, label }: { uri: string; label: string }) {
  const s = useThemedStyles(styles)
  const player = useVideoPlayer(uri, (p) => {
    p.loop = false
  })
  return <VideoView player={player} style={s.fill} nativeControls contentFit="contain" allowsPictureInPicture={false} accessibilityLabel={label} testID="viewer-video" />
}

function AudioPage(props: PageProps) {
  const s = useThemedStyles(styles)
  const { m, mkey, openPlayable } = props
  return (
    <View style={s.center}>
      <View style={s.audio}>
        <AudioBar media={[m]} side="agent" sender={props.sender} backendLabel={props.backendLabel} controller={props.controller} audio={props.audio} openAudio={() => openPlayable(m, mkey)} m={m} position={props.position} />
      </View>
    </View>
  )
}

function Failed({ text }: { text: string }) {
  const s = useThemedStyles(styles)
  return (
    <View style={s.center}>
      <Icon name="alert" size="lg" color="ink2" />
      <Text style={s.stateText}>{text}</Text>
    </View>
  )
}

/**
 * Pinch (two fingers) and pan while zoomed; a double tap toggles 1x / 2.5x. At 1x a horizontal
 * swipe moves to the previous or next file.
 */
function Zoomable({ children, label, onSwipe }: { children: React.ReactNode; label: string; onSwipe: (d: number) => void }) {
  const s = useThemedStyles(styles)
  const [scale] = useState(() => new Animated.Value(1))
  const [tx] = useState(() => new Animated.Value(0))
  const [ty] = useState(() => new Animated.Value(0))
  const box = useRef({ w: 1, h: 1 })
  const cur = useRef({ scale: 1, x: 0, y: 0 })
  const gesture = useRef({ startDist: 0, startScale: 1, startX: 0, startY: 0, pageX: 0, pageY: 0, dx: 0, dy: 0, pinched: false })
  const lastTap = useRef(0)

  const apply = (next: { scale: number; x: number; y: number }) => {
    const sc = clampZoom(next.scale)
    const x = clampPan(next.x, sc, box.current.w)
    const y = clampPan(next.y, sc, box.current.h)
    cur.current = { scale: sc, x, y }
    scale.setValue(sc)
    tx.setValue(x)
    ty.setValue(y)
  }

  // Plain responder props (no PanResponder object built during render).
  const onGrant = (e: GestureResponderEvent) => {
    const { pageX, pageY } = e.nativeEvent
    gesture.current = { startDist: 0, startScale: cur.current.scale, startX: cur.current.x, startY: cur.current.y, pageX, pageY, dx: 0, dy: 0, pinched: false }
  }
  const onMove = (e: GestureResponderEvent) => {
    const g = gesture.current
    const touches = e.nativeEvent.touches
    if (touches.length >= 2) {
      const d = Math.hypot(touches[0].pageX - touches[1].pageX, touches[0].pageY - touches[1].pageY)
      if (!g.startDist) {
        g.startDist = d
        g.startScale = cur.current.scale
      }
      g.pinched = true
      apply({ scale: (g.startScale * d) / Math.max(1, g.startDist), x: cur.current.x, y: cur.current.y })
      return
    }
    g.dx = e.nativeEvent.pageX - g.pageX
    g.dy = e.nativeEvent.pageY - g.pageY
    if (cur.current.scale > 1) apply({ scale: cur.current.scale, x: g.startX + g.dx, y: g.startY + g.dy })
  }
  const onRelease = (e: GestureResponderEvent) => {
    const g = gesture.current
    const moved = Math.abs(g.dx) > 10 || Math.abs(g.dy) > 10
    if (!moved && !g.pinched) {
      const at = e.nativeEvent.timestamp
      if (at - lastTap.current < DOUBLE_TAP_MS) {
        lastTap.current = 0
        apply({ scale: doubleTapZoom(cur.current.scale), x: 0, y: 0 })
      } else lastTap.current = at
      return
    }
    if (!g.pinched && cur.current.scale <= 1 && Math.abs(g.dx) > 60 && Math.abs(g.dx) > Math.abs(g.dy)) onSwipe(g.dx < 0 ? 1 : -1)
  }
  return (
    <View
      style={s.flex}
      onLayout={(e: LayoutChangeEvent) => {
        box.current = { w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height }
      }}
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
      accessibilityHint="Pinch or double tap to zoom"
      testID="viewer-zoom"
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      onResponderTerminationRequest={() => cur.current.scale <= 1}
      onResponderGrant={onGrant}
      onResponderMove={onMove}
      onResponderRelease={onRelease}
    >
      <Animated.View style={[s.flex, { transform: [{ translateX: tx }, { translateY: ty }, { scale }] }]}>{children}</Animated.View>
    </View>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    screen: { flex: 1, backgroundColor: t.colors.canvas },
    stage: { flex: 1 },
    flex: { flex: 1 },
    fill: { width: '100%', height: '100%' },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: t.space.sm, paddingHorizontal: t.space.screen },
    headCenter: { alignItems: 'center', maxWidth: '100%' },
    headName: { ...t.type.calloutMedium, color: t.colors.ink },
    headPos: { ...t.type.caption, color: t.colors.ink2 },
    footer: { flexDirection: 'row', alignItems: 'center', gap: t.space.xs, paddingHorizontal: t.space.md, paddingTop: t.space.xs },
    footerMid: { flex: 1, flexDirection: 'row', justifyContent: 'center', gap: t.space.xs },
    stateText: { ...t.type.callout, color: t.colors.ink2, textAlign: 'center' },
    fileIcon: { width: t.size.primaryTap, height: t.size.primaryTap, borderRadius: t.radius.circle(t.size.primaryTap), backgroundColor: t.colors.secondary, alignItems: 'center', justifyContent: 'center' },
    fileName: { ...t.type.bodyMedium, color: t.colors.ink, textAlign: 'center' },
    pager: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: t.space.sm, paddingTop: t.space.xs },
    pagerText: { ...t.type.callout, color: t.colors.ink2 },
    pagerNote: { ...t.type.caption, color: t.colors.ink2, textAlign: 'center', paddingTop: t.space.xxs, paddingHorizontal: t.space.screen },
    audio: { alignSelf: 'stretch' },
    sheetBody: { ...t.type.body, color: t.colors.ink },
    check: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, minHeight: t.size.tap, marginTop: t.space.xs },
    checkText: { ...t.type.callout, color: t.colors.ink },
    sheetActions: { flexDirection: 'row', gap: t.space.xs, marginTop: t.space.md }
  })
