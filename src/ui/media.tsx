/**
 * Inline media in the transcript (PRD F11, slice D3b): the same components for agent-delivered
 * files and the user's own attachments (AC-M17), aligned to the sender's side.
 *
 *  - MediaGroup: one message's files. Images and videos share a grid of 1 to 4 tiles; more than 4
 *    show the first 3 plus a dimmed 4th with "+N" (AC-M2, AC-M3). Audio gets an AudioBar (AC-M4),
 *    PDFs a PdfCard (AC-M5), anything else a FileCard (AC-M6).
 *  - Every tile and card shows one of the AC-M15 states, each with its own text and icon (never
 *    colour alone): Loading skeleton, not downloaded (size, tap to load: AC-M11), downloading with
 *    bytes of total and Cancel over 1 MB (AC-M10), Gone, Too big, Unsupported, Offline, Failed.
 *  - TalkBack names follow AC-M22: "Image 2 of 6, screenshot-home.png, from Linus"; "+N" reads
 *    "4 more images"; the state is the accessibility value.
 *
 * Nothing here renders a `MEDIA:` tag, a path or a URL: names come from the manifest's cleaned
 * basename (SR-MC-1) and images from `data:` URIs or the user's own local copy.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Image, Pressable, StyleSheet, Text, useWindowDimensions, View, type LayoutChangeEvent } from 'react-native'

import { PROGRESS_THRESHOLD } from '../media/download'
import { bytesText, isLocal, KIND_LABEL, mediaKey, mediaLabel, typeLabel, type ChatMedia } from '../media/model'
import { clockText, type AudioCoordinator, type PlayableSource } from '../media/playback'
import { itemKey, type MediaController, type MediaStatus } from '../media/runtime'
import type { MediaKind } from '../media/wire'
import { IconCircle, PillButton } from './buttons'
import { Icon, type IconName } from './icon'
import { useThemedStyles, type Theme } from './theme'

export type MediaSide = 'agent' | 'user'

export interface MediaGroupProps {
  media: readonly ChatMedia[]
  side: MediaSide
  /** Who delivered the files: the agent's name, or "You". */
  sender: string
  /** The backend's name, for the Gone text (AC-M15). */
  backendLabel: string
  /** The chat's media controller. Agent files render their card only (idle) without one. */
  controller?: MediaController | null
  /** Open the viewer at this item (AC-M7; the viewer is the next slice). */
  onOpen?: (m: ChatMedia, key: string) => void
  /** One-at-a-time audio (AC-M4). */
  audio?: AudioCoordinator | null
  /** The plaintext hq-view copy a player reads (SR-MC-5), released when playback stops. */
  openAudio?: (m: ChatMedia, key: string) => Promise<PlayableSource>
}

/** The controller's key for agent files; a stable local key for the user's own. */
export function keyOf(m: ChatMedia): string {
  return isLocal(m) ? mediaKey(m) : itemKey(m)
}

const READY_LOCAL: MediaStatus = { state: 'idle' }

/** The state of one item, live from the controller; a `see` when it first renders (no download). */
function useMediaStatus(m: ChatMedia, controller: MediaController | null | undefined): MediaStatus {
  const key = keyOf(m)
  useSyncExternalStore(
    (fn) => (controller ? controller.subscribe(fn) : () => undefined),
    () => controller?.snapshot ?? 0
  )
  useEffect(() => {
    if (controller && !isLocal(m)) void controller.see(key)
  }, [controller, key, m])
  if (isLocal(m)) return READY_LOCAL
  if (controller) return controller.statusOf(key)
  return m.available ? { state: 'idle' } : m.reason === 'too_large' ? { state: 'too_big', size: 0, cap: 0 } : m.reason === 'type_not_allowed' ? { state: 'unsupported' } : { state: 'gone' }
}

function sizeOf(m: ChatMedia): number | null {
  if (isLocal(m)) return m.size
  return m.available ? m.size : null
}

function kindIcon(kind: MediaKind): IconName {
  return kind === 'image' ? 'image' : kind === 'video' ? 'video' : kind === 'audio' ? 'audio' : kind === 'pdf' ? 'file' : 'fileGeneric'
}

/** The state line a tile or card shows, and its icon (AC-M15). Null: the content itself shows. */
export function stateText(status: MediaStatus, m: ChatMedia, backendLabel: string): { text: string; icon: IconName } | null {
  switch (status.state) {
    case 'gone':
      return { text: `The agent's file is no longer on ${backendLabel}.`, icon: 'fileGone' }
    case 'too_big':
      return {
        text: status.size && status.cap ? `${bytesText(status.size)} is too big to open on the phone (limit ${bytesText(status.cap)}).` : 'This file is too big to open on the phone.',
        icon: 'limit'
      }
    case 'unsupported':
      return { text: status.reason ?? "Can't preview this type", icon: 'fileUnknown' }
    case 'offline':
      return { text: "You're offline. This file isn't saved on this phone.", icon: 'offline' }
    case 'failed':
      return { text: status.reason || "Couldn't download the file.", icon: 'alert' }
    case 'idle': {
      if (isLocal(m)) return null
      const size = sizeOf(m)
      return { text: `${KIND_LABEL[m.kind]}${size !== null ? ` · ${bytesText(size)}` : ''} · Tap to load`, icon: kindIcon(m.kind) }
    }
    default:
      return null
  }
}

/** The accessibility value: the state in words (AC-M22: states are never colour alone). */
export function stateValue(status: MediaStatus, m: ChatMedia, backendLabel: string): string {
  switch (status.state) {
    case 'checking':
      return 'Loading'
    case 'downloading':
      return `Downloading, ${bytesText(status.received)} of ${bytesText(status.total)}`
    case 'ready':
      return isLocal(m) ? '' : 'Ready'
    default:
      return stateText(status, m, backendLabel)?.text ?? ''
  }
}

// ---------- the group ----------

function isVisual(m: ChatMedia): boolean {
  return (m.kind === 'image' || m.kind === 'video') && (isLocal(m) || m.available)
}

export function MediaGroup(props: MediaGroupProps) {
  const s = useThemedStyles(groupStyles)
  const { media, side } = props
  if (!media.length) return null
  const count = media.length
  const pos = new Map<ChatMedia, number>(media.map((m, i) => [m, i]))
  const visual = media.filter(isVisual)
  const rest = media.filter((m) => !isVisual(m))
  return (
    <View style={[s.group, side === 'user' ? s.user : s.agent]} testID={`media-group-${side}`}>
      {visual.length ? <MediaGrid {...props} items={visual} pos={pos} count={count} /> : null}
      {rest.map((m) => {
        const position = { index: pos.get(m) ?? 0, count }
        if (m.kind === 'audio' && (isLocal(m) || m.available)) return <AudioBar key={keyOf(m)} {...props} m={m} position={position} />
        if (m.kind === 'pdf' && (isLocal(m) || m.available)) return <PdfCard key={keyOf(m)} {...props} m={m} position={position} />
        return <FileCard key={keyOf(m)} {...props} m={m} position={position} />
      })}
    </View>
  )
}

const groupStyles = (t: Theme) =>
  StyleSheet.create({
    group: { gap: t.space.xs, maxWidth: '100%' },
    agent: { alignSelf: 'stretch' },
    // AC-M17: the user's own files sit on the user's side, like their bubbles.
    user: { alignSelf: 'flex-end', width: '80%' }
  })

// ---------- grid ----------

const MAX_TILES = 4

function MediaGrid(props: MediaGroupProps & { items: ChatMedia[]; pos: Map<ChatMedia, number>; count: number }) {
  const s = useThemedStyles(gridStyles)
  const { items, pos, count } = props
  const { height: screenH } = useWindowDimensions()
  const shown = items.length > MAX_TILES ? items.slice(0, MAX_TILES) : items
  const more = items.length > MAX_TILES ? items.length - (MAX_TILES - 1) : 0
  if (shown.length === 1) {
    const m = shown[0]
    return (
      <View style={{ maxHeight: Math.round(screenH * 0.6) }}>
        <MediaTile {...props} m={m} position={{ index: pos.get(m) ?? 0, count }} single />
      </View>
    )
  }
  const rows: ChatMedia[][] = []
  for (let i = 0; i < shown.length; i += 2) rows.push(shown.slice(i, i + 2))
  return (
    <View style={s.grid} testID="media-grid">
      {rows.map((row, r) => (
        <View key={r} style={s.row}>
          {row.map((m, c) => {
            const last = r * 2 + c === shown.length - 1
            return (
              <View key={keyOf(m)} style={s.cell}>
                <MediaTile {...props} m={m} position={{ index: pos.get(m) ?? 0, count }} more={last ? more : 0} moreKind={moreKind(items.slice(MAX_TILES - 1))} />
              </View>
            )
          })}
        </View>
      ))}
    </View>
  )
}

function moreKind(rest: ChatMedia[]): string {
  if (rest.every((m) => m.kind === 'image')) return 'images'
  if (rest.every((m) => m.kind === 'video')) return 'videos'
  return 'files'
}

const gridStyles = (t: Theme) =>
  StyleSheet.create({
    grid: { gap: t.space.xxs },
    row: { flexDirection: 'row', gap: t.space.xxs },
    cell: { flex: 1 }
  })

function MediaTile({
  m,
  position,
  sender,
  backendLabel,
  controller,
  onOpen,
  single = false,
  more = 0,
  moreKind: kindWord = 'images'
}: MediaGroupProps & { m: ChatMedia; position: { index: number; count: number }; single?: boolean; more?: number; moreKind?: string }) {
  const s = useThemedStyles(tileStyles)
  const status = useMediaStatus(m, controller)
  const key = keyOf(m)
  const label = more ? `${more} more ${kindWord}` : mediaLabel(m, position, sender)
  const preview = previewOf(m, status)
  const ratio = single && preview && preview.width > 0 && preview.height > 0 ? preview.width / preview.height : single ? 4 / 3 : 1
  const press = usePress(m, key, status, controller, onOpen)
  const line = stateText(status, m, backendLabel)
  return (
    <View style={[s.tile, { aspectRatio: ratio }]}>
      <Pressable
        onPress={press ?? undefined}
        disabled={!press}
        accessibilityRole={press ? 'button' : 'image'}
        accessibilityLabel={label}
        accessibilityValue={{ text: stateValue(status, m, backendLabel) }}
        testID={`media-tile-${key}`}
        style={({ pressed }) => [s.fill, pressed && !!press && s.pressed]}
      >
        {status.state === 'checking' ? <View style={s.skeleton} testID="media-skeleton" /> : null}
        {/* SR-MC-3: decoded at the tile's size (Fresco ResizeOptions on Android). */}
        {preview && m.kind === 'image' ? <Image source={{ uri: preview.uri }} style={s.image} resizeMode="cover" resizeMethod="resize" accessibilityIgnoresInvertColors testID={`media-image-${key}`} /> : null}
        {m.kind === 'video' && (status.state === 'ready' || isLocal(m)) ? (
          <View style={s.video}>
            <View style={s.play}>
              <Icon name="play" color="onPrimary" filled />
            </View>
          </View>
        ) : null}
        {line && !more ? (
          <View style={s.state}>
            <Icon name={line.icon} color="ink2" />
            <Text style={s.stateText} numberOfLines={single ? 3 : 4}>
              {line.text}
            </Text>
          </View>
        ) : null}
        {more ? (
          <View style={s.more}>
            <Text style={s.moreText}>+{more}</Text>
          </View>
        ) : null}
      </Pressable>
      {status.state === 'downloading' ? <Progress status={status} m={m} onCancel={() => controller?.cancel(key)} /> : null}
      {status.state === 'failed' || status.state === 'offline' ? (
        <View style={s.action}>
          <PillButton title="Retry" kind="secondary" compact inline icon="retry" onPress={() => void controller?.retry(key)} />
        </View>
      ) : null}
    </View>
  )
}

const tileStyles = (t: Theme) =>
  StyleSheet.create({
    tile: { width: '100%', borderRadius: t.radius.inner, overflow: 'hidden', backgroundColor: t.colors.surface },
    fill: { flex: 1, minHeight: t.size.tap, alignItems: 'center', justifyContent: 'center' },
    pressed: { opacity: 0.8 },
    skeleton: { ...StyleSheet.absoluteFill, backgroundColor: t.colors.secondary },
    image: { ...StyleSheet.absoluteFill },
    video: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center', backgroundColor: t.colors.primary },
    play: { width: t.size.tap, height: t.size.tap, borderRadius: t.radius.circle(t.size.tap), alignItems: 'center', justifyContent: 'center', backgroundColor: t.colors.scrim },
    state: { alignItems: 'center', gap: t.space.xs, padding: t.space.sm },
    stateText: { ...t.type.caption, color: t.colors.ink2, textAlign: 'center' },
    more: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center', backgroundColor: t.colors.scrim },
    moreText: { ...t.type.title, color: t.colors.onPrimary },
    action: { position: 'absolute', bottom: t.space.xs, alignSelf: 'center' }
  })

function previewOf(m: ChatMedia, status: MediaStatus): { uri: string; width: number; height: number } | null {
  if (isLocal(m)) return m.kind === 'image' ? { uri: m.uri, width: m.width ?? 0, height: m.height ?? 0 } : null
  return status.state === 'ready' && status.preview ? status.preview : null
}

/**
 * What a tap does in each state: Ready or Unsupported opens the viewer; not downloaded fetches
 * the full file (AC-M10) and then opens it; Gone and Too big have no action (no retry).
 */
function usePress(m: ChatMedia, key: string, status: MediaStatus, controller: MediaController | null | undefined, onOpen: MediaGroupProps['onOpen']): (() => void) | null {
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  if (isLocal(m)) return onOpen ? () => onOpen(m, key) : null
  switch (status.state) {
    case 'ready':
    case 'unsupported':
      return onOpen ? () => onOpen(m, key) : null
    case 'idle':
      if (!controller) return null
      return () => {
        void controller.fetch(key).then((meta) => {
          if (meta && live.current) onOpen?.(m, key)
        })
      }
    default:
      return null
  }
}

/** Bytes of total and Cancel for downloads over 1 MB (AC-M10, AC-38's rule); a quiet line under. */
function Progress({ status, m, onCancel }: { status: Extract<MediaStatus, { state: 'downloading' }>; m: ChatMedia; onCancel: () => void }) {
  const s = useThemedStyles(progressStyles)
  const big = status.total > PROGRESS_THRESHOLD
  const share = status.total > 0 ? Math.min(1, status.received / status.total) : 0
  return (
    <View style={s.wrap} testID="media-progress">
      <View style={s.line}>
        <Text style={s.text} numberOfLines={1}>
          {big ? `${bytesText(status.received)} of ${bytesText(status.total)}` : 'Loading…'}
        </Text>
        {big ? <PillButton title="Cancel" kind="secondary" compact inline onPress={onCancel} accessibilityHint={`Stops downloading ${m.name}`} /> : null}
      </View>
      {big ? (
        <View style={s.track} accessible accessibilityRole="progressbar" accessibilityLabel={`Downloading ${m.name}`} accessibilityValue={{ min: 0, max: status.total, now: status.received }}>
          <View style={[s.fillBar, { width: `${Math.round(share * 100)}%` }]} />
        </View>
      ) : null}
    </View>
  )
}

const progressStyles = (t: Theme) =>
  StyleSheet.create({
    wrap: { position: 'absolute', left: 0, right: 0, bottom: 0, padding: t.space.xs, gap: t.space.xxs, backgroundColor: t.colors.float },
    line: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: t.space.xs },
    text: { ...t.type.caption, color: t.colors.ink2, flexShrink: 1 },
    track: { height: t.space.xxs, borderRadius: t.radius.pill, backgroundColor: t.colors.secondary, overflow: 'hidden' },
    fillBar: { height: '100%', backgroundColor: t.colors.primary }
  })

// ---------- cards ----------

function CardShell({ children, testID }: { children: React.ReactNode; testID?: string }) {
  const s = useThemedStyles(cardStyles)
  return (
    <View style={s.card} testID={testID}>
      {children}
    </View>
  )
}

/** The shared head of a card: kind icon, name, a meta line (type · size, or the state). */
function CardHead({ m, icon, meta, label, value, onPress }: { m: ChatMedia; icon: IconName; meta: string; label: string; value: string; onPress: (() => void) | null }) {
  const s = useThemedStyles(cardStyles)
  return (
    <Pressable
      onPress={onPress ?? undefined}
      disabled={!onPress}
      accessibilityRole={onPress ? 'button' : 'text'}
      accessibilityLabel={label}
      accessibilityValue={{ text: value }}
      style={({ pressed }) => [s.head, pressed && !!onPress && s.pressed]}
    >
      <View style={s.icon}>
        <Icon name={icon} color="ink2" />
      </View>
      <View style={s.body}>
        <Text style={s.name} numberOfLines={1}>
          {m.name}
        </Text>
        <Text style={s.meta} numberOfLines={3}>
          {meta}
        </Text>
      </View>
    </Pressable>
  )
}

const cardStyles = (t: Theme) =>
  StyleSheet.create({
    card: { borderRadius: t.radius.inner, backgroundColor: t.colors.surface, overflow: 'hidden', gap: t.space.xs, paddingBottom: t.space.xs },
    head: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, minHeight: t.size.tap, paddingHorizontal: t.space.sm, paddingTop: t.space.xs },
    pressed: { opacity: 0.8 },
    icon: { width: t.size.iconButton, height: t.size.iconButton, borderRadius: t.radius.circle(t.size.iconButton), alignItems: 'center', justifyContent: 'center', backgroundColor: t.colors.secondary },
    body: { flex: 1, minWidth: 0, gap: t.space.xxs },
    name: { ...t.type.calloutMedium, color: t.colors.ink },
    meta: { ...t.type.caption, color: t.colors.ink2 },
    actions: { flexDirection: 'row', flexWrap: 'wrap', gap: t.space.xs, paddingHorizontal: t.space.sm },
    page: { width: '100%', backgroundColor: t.colors.float },
    progressHost: { minHeight: t.size.tap + t.space.lg }
  })

function metaLine(m: ChatMedia, status: MediaStatus, backendLabel: string, extra = ''): string {
  const state = stateText(status, m, backendLabel)
  if (state && status.state !== 'idle') return state.text
  const size = sizeOf(m)
  const type = typeLabel(m.kind, isLocal(m) ? m.mime : m.available ? m.mime : undefined, m.name)
  return [type, extra, size !== null ? bytesText(size) : ''].filter(Boolean).join(' · ')
}

/** Retry for Failed and Offline; Cancel while downloading. Shared by every card. */
function CardActions({ m, status, keyId, controller, children }: { m: ChatMedia; status: MediaStatus; keyId: string; controller: MediaController | null | undefined; children?: React.ReactNode }) {
  const s = useThemedStyles(cardStyles)
  const retry = status.state === 'failed' || status.state === 'offline'
  if (!retry && status.state !== 'downloading' && !children) return null
  return (
    <>
      {status.state === 'downloading' ? (
        <View style={s.progressHost}>
          <Progress status={status} m={m} onCancel={() => controller?.cancel(keyId)} />
        </View>
      ) : null}
      {retry || children ? (
        <View style={s.actions}>
          {retry ? <PillButton title="Retry" kind="secondary" compact inline icon="retry" onPress={() => void controller?.retry(keyId)} /> : null}
          {children}
        </View>
      ) : null}
    </>
  )
}

export function PdfCard(props: MediaGroupProps & { m: ChatMedia; position: { index: number; count: number } }) {
  const s = useThemedStyles(cardStyles)
  const { m, controller, backendLabel, onOpen } = props
  const status = useMediaStatus(m, controller)
  const key = keyOf(m)
  const press = usePress(m, key, status, controller, onOpen)
  const preview = status.state === 'ready' ? status.preview : undefined
  const pages = preview?.pageCount ? `${preview.pageCount} ${preview.pageCount === 1 ? 'page' : 'pages'}` : ''
  const { height: screenH } = useWindowDimensions()
  return (
    <CardShell testID={`media-pdf-${key}`}>
      {status.state === 'checking' ? <View style={[s.page, { aspectRatio: 1 / Math.SQRT2 }]} testID="media-skeleton" /> : null}
      {preview ? (
        <Pressable onPress={press ?? undefined} disabled={!press} accessibilityRole={press ? 'button' : 'image'} accessibilityLabel={`Page 1 of ${m.name}`}>
          <Image source={{ uri: preview.uri }} style={[s.page, { aspectRatio: preview.width / Math.max(1, preview.height), maxHeight: Math.round(screenH * 0.5) }]} resizeMode="contain" accessibilityIgnoresInvertColors />
        </Pressable>
      ) : null}
      <CardHead m={m} icon="file" meta={metaLine(m, status, backendLabel, pages)} label={mediaLabel(m, props.position, props.sender)} value={stateValue(status, m, backendLabel)} onPress={press} />
      <CardActions m={m} status={status} keyId={key} controller={controller} />
    </CardShell>
  )
}

export function FileCard(props: MediaGroupProps & { m: ChatMedia; position: { index: number; count: number } }) {
  const { m, controller, backendLabel, onOpen } = props
  const status = useMediaStatus(m, controller)
  const key = keyOf(m)
  const unavailable = status.state === 'gone' || status.state === 'too_big'
  const icon: IconName = status.state === 'gone' ? 'fileGone' : status.state === 'too_big' ? 'limit' : status.state === 'unsupported' ? 'fileUnknown' : kindIcon(m.kind)
  // A file card always opens the viewer's file view (Share and Save live there, AC-M6).
  const open = !unavailable && onOpen && status.state !== 'downloading' ? () => onOpen(m, key) : null
  const meta = status.state === 'unsupported' ? `${metaLine(m, { state: 'idle' }, backendLabel)} · ${status.reason ?? "Can't preview this type"}` : metaLine(m, status, backendLabel)
  return (
    <CardShell testID={`media-file-${key}`}>
      <CardHead m={m} icon={icon} meta={meta} label={mediaLabel(m, props.position, props.sender)} value={stateValue(status, m, backendLabel)} onPress={null} />
      <CardActions m={m} status={status} keyId={key} controller={controller}>
        {open ? <PillButton title="Open" kind="secondary" compact inline onPress={open} accessibilityHint={`Opens ${m.name}`} /> : null}
      </CardActions>
    </CardShell>
  )
}

// ---------- audio ----------

const SEEK_STEP_S = 10

export function AudioBar(props: MediaGroupProps & { m: ChatMedia; position: { index: number; count: number } }) {
  const s = useThemedStyles(audioStyles)
  const { m, controller, audio, openAudio, backendLabel } = props
  const status = useMediaStatus(m, controller)
  const key = keyOf(m)
  useSyncExternalStore(
    (fn) => (audio ? audio.subscribe(fn) : () => undefined),
    () => audio?.snapshot ?? 0
  )
  const view = audio?.viewOf(key)
  const [width, setWidth] = useState(0)
  // The bar going away (chat closed, row recycled) stops its sound.
  useEffect(() => () => audio?.stopIf(key), [audio, key])
  const blocked = status.state === 'gone' || status.state === 'too_big' || status.state === 'unsupported' || status.state === 'downloading' || status.state === 'checking'
  const canPlay = !!audio && !!openAudio && !blocked
  const toggle = async () => {
    if (!audio || !openAudio) return
    if (!isLocal(m) && controller && status.state !== 'ready') {
      const meta = await controller.fetch(key)
      if (!meta) return
    }
    await audio.toggle(key, () => openAudio(m, key))
  }
  const playing = !!view?.playing
  const duration = view?.duration ?? 0
  const position = view?.position ?? 0
  const share = duration > 0 ? Math.min(1, position / duration) : 0
  const label = mediaLabel(m, props.position, props.sender)
  const line = view?.error || metaLine(m, status, backendLabel)
  return (
    <CardShell testID={`media-audio-${key}`}>
      <View style={s.row}>
        <IconCircle
          icon={playing ? 'pause' : 'play'}
          variant="primary"
          accessibilityLabel={`${playing ? 'Pause' : 'Play'} ${m.name}`}
          onPress={() => void toggle()}
          disabled={!canPlay}
          testID={`media-audio-toggle-${key}`}
        />
        <View style={s.body} accessible accessibilityLabel={label} accessibilityValue={{ text: stateValue(status, m, backendLabel) }}>
          <Text style={s.name} numberOfLines={1}>
            {m.name}
          </Text>
          <Text style={s.meta} numberOfLines={2}>
            {view?.loading ? 'Loading…' : duration ? `${clockText(position)} / ${clockText(duration)}` : line}
          </Text>
        </View>
      </View>
      <Pressable
        onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)}
        onPress={(e) => {
          if (audio && duration && width) audio.seek(key, (e.nativeEvent.locationX / width) * duration)
        }}
        disabled={!duration}
        accessibilityRole="adjustable"
        accessibilityLabel={`Position in ${m.name}`}
        accessibilityValue={{ min: 0, max: Math.round(duration), now: Math.round(position), text: `${clockText(position)} of ${clockText(duration)}` }}
        accessibilityActions={[
          { name: 'increment', label: `Forward ${SEEK_STEP_S} seconds` },
          { name: 'decrement', label: `Back ${SEEK_STEP_S} seconds` }
        ]}
        onAccessibilityAction={(e) => {
          if (!audio) return
          audio.seek(key, position + (e.nativeEvent.actionName === 'increment' ? SEEK_STEP_S : -SEEK_STEP_S))
        }}
        style={s.scrub}
        testID={`media-audio-scrub-${key}`}
      >
        <View style={s.track}>
          <View style={[s.fill, { width: `${Math.round(share * 100)}%` }]} />
        </View>
      </Pressable>
      <CardActions m={m} status={status} keyId={key} controller={controller} />
    </CardShell>
  )
}

const audioStyles = (t: Theme) =>
  StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: t.space.sm, paddingHorizontal: t.space.sm, paddingTop: t.space.xs },
    body: { flex: 1, minWidth: 0, gap: t.space.xxs },
    name: { ...t.type.calloutMedium, color: t.colors.ink },
    meta: { ...t.type.caption, color: t.colors.ink2 },
    scrub: { minHeight: t.size.tap, justifyContent: 'center', paddingHorizontal: t.space.sm },
    track: { height: t.space.xxs, borderRadius: t.radius.pill, backgroundColor: t.colors.secondary, overflow: 'hidden' },
    fill: { height: '100%', backgroundColor: t.colors.primary }
  })

