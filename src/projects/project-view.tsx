/**
 * D9 HQ Projects UI pieces (HQ v2 chats spec C.4 and C.6; mockups 11 and 12 prompts):
 *
 *   ProjectMark       the emoji, or the name's first letter on one of the 8 project tones
 *   ProjectsStrip     Home's chip row between the pinned rows and the Automations row (AC-P12)
 *   ProjectTagMark    the small mark at the start of a filed Conversation's meta line (AC-P13)
 *   useProjectSheets  the Move sheet (AC-P15), New / Edit project, All projects (with Archived),
 *                     and the Delete confirmation (AC-P19), shared by Home, Automations and the
 *                     project screen so each says and does the same thing.
 *
 * Colour never carries meaning alone: every mark sits next to the name. Every target is at least
 * 48 dp. A pinned device (HQ-RS-13, `record.profile`) gets no New project, Edit, Archive or Delete.
 */
import { router } from 'expo-router'
import { useMemo, useState, type ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'

import { backendName } from '../backends'
import type { BackendRecord } from '../backends/store'
import { badgeText } from '../ui/agent-avatar'
import { PillButton } from '../ui/buttons'
import { CanvasFade } from '../ui/fade'
import { Icon } from '../ui/icon'
import { ListRow } from '../ui/lists'
import { Notice } from '../ui'
import { Sheet, SheetRow } from '../ui/sheet'
import { colors as palette, projectColors, useTheme, useThemedStyles, type Theme } from '../ui/theme'
import { chipA11y, cleanName, currentProjectOf, markOf, NAME_MAX, nameKey, PROJECT_COLORS, tagName, type Project, type ProjectColor, type StripChip } from './model'
import type { FolderList } from './folders'
import { ProjectError, projectsStore, useProjectsState } from './index'

// ---------------------------------------------------------------- marks

export function ProjectMark({ project, size = 28 }: { project: Pick<Project, 'emoji' | 'name' | 'color'>; size?: number }) {
  const s = useThemedStyles(markStyles)
  const { scheme } = useTheme()
  const mark = markOf(project)
  if (mark.kind === 'emoji') {
    return (
      <View style={[s.box, { width: size, height: size }]} accessible={false} importantForAccessibility="no-hide-descendants">
        <Text style={[s.emoji, { lineHeight: size }]} allowFontScaling={false}>
          {mark.text}
        </Text>
      </View>
    )
  }
  const tone = projectColors[scheme][mark.color]
  return (
    <View style={[s.box, s.circle, { width: size, height: size, borderRadius: size / 2, backgroundColor: tone.fill }]} accessible={false} importantForAccessibility="no-hide-descendants">
      <Text style={[s.letter, { color: tone.ink }]} allowFontScaling={false}>
        {mark.text}
      </Text>
    </View>
  )
}

/** The tag's mark at caption size (AC-P13): emoji or a small letter circle, then the name. */
export function ProjectTagMark({ project }: { project: Pick<Project, 'emoji' | 'name' | 'color'> }) {
  const s = useThemedStyles(markStyles)
  return (
    <View style={s.tag} testID="row-project-tag">
      <ProjectMark project={project} size={16} />
      <Text style={s.tagText} numberOfLines={1}>
        {tagName(project.name)}
      </Text>
    </View>
  )
}

const markStyles = (t: Theme) =>
  StyleSheet.create({
    box: { alignItems: 'center', justifyContent: 'center' },
    circle: {},
    emoji: { ...t.type.callout, textAlign: 'center' },
    letter: { ...t.type.captionMedium },
    // tagName() already caps the name at 16 characters, so the tag never shrinks; the preview does.
    tag: { flexDirection: 'row', alignItems: 'center', gap: t.space.xxs, flexShrink: 0 },
    tagText: { ...t.type.captionMedium, color: t.colors.ink2 }
  })

// ---------------------------------------------------------------- the strip (AC-P12)

const CHIP_FADE = 32

/** D9 QA polish: with this many projects or fewer, the strip doesn't scroll and "All projects" is always in view. */
export const STRIP_STATIC_MAX = 3

export function ProjectsStrip({ chips, onOpen, onAll }: { chips: StripChip[]; onOpen: (p: Project) => void; onAll: () => void }) {
  const s = useThemedStyles(stripStyles)
  const fits = chips.length <= STRIP_STATIC_MAX
  const items = (
    <>
      {chips.map((c) => (
        <Pressable
          key={c.project.id}
          onPress={() => onOpen(c.project)}
          accessibilityRole="button"
          accessibilityLabel={chipA11y(c.project.name, c.chats, c.waiting)}
          accessibilityHint="Opens the project"
          testID={`project-chip-${c.project.id}`}
          style={({ pressed }) => [s.chip, fits && s.chipShrink, c.dimmed && s.dimmed, pressed && s.pressed]}
        >
          <ProjectMark project={c.project} size={24} />
          <Text style={s.name} numberOfLines={1}>
            {c.project.name}
          </Text>
          {c.waiting > 0 ? (
            <View style={s.badge} testID={`project-chip-waiting-${c.project.id}`}>
              <Text style={s.badgeText} allowFontScaling={false}>
                {badgeText(c.waiting)}
              </Text>
            </View>
          ) : null}
        </Pressable>
      ))}
      <Pressable onPress={onAll} accessibilityRole="button" accessibilityLabel="All projects" testID="projects-all" style={({ pressed }) => [s.chip, s.allChip, pressed && s.pressed]}>
        <Icon name="grid" size="sm" color="ink2" />
        <Text style={s.name} numberOfLines={1}>
          All projects
        </Text>
      </Pressable>
    </>
  )
  return (
    <View style={s.wrap} testID="projects-strip">
      {/* D9 QA polish 1: a caption (the group-label style) so the strip doesn't read as part of a chat row. */}
      <Text style={s.caption} accessibilityRole="header" testID="projects-caption">
        Projects
      </Text>
      {fits ? (
        <View style={s.fixedRow} accessibilityLabel="Projects">
          {items}
        </View>
      ) : (
        <View style={s.strip}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.row} accessibilityLabel="Projects">
            {items}
          </ScrollView>
          {/* D9 QA polish 2: the agents row's trailing fade, so the cut-off chips read as scrollable. */}
          <CanvasFade edge="right" width={CHIP_FADE} />
        </View>
      )}
    </View>
  )
}

const BADGE = 20

const stripStyles = (t: Theme) =>
  StyleSheet.create({
    wrap: { paddingTop: t.space.xs },
    // The same caption as Home's group labels (GroupLabel, sectionStyles.group).
    caption: { ...t.type.captionMedium, color: t.colors.ink2, paddingTop: t.space.xs, paddingBottom: t.space.xs },
    strip: { marginHorizontal: -t.space.screen, paddingBottom: t.space.xs },
    row: { paddingHorizontal: t.space.screen, paddingRight: t.space.screen + CHIP_FADE, gap: t.space.xs },
    fixedRow: { flexDirection: 'row', gap: t.space.xs, paddingBottom: t.space.xs },
    chipShrink: { flexShrink: 1, minWidth: 0 },
    allChip: { flexShrink: 0 },
    chip: { minHeight: t.size.tap, maxWidth: 220, flexDirection: 'row', alignItems: 'center', gap: t.space.xs, paddingHorizontal: t.space.md, borderRadius: t.radius.pill, backgroundColor: t.colors.surface },
    dimmed: { opacity: 0.5 },
    pressed: { backgroundColor: t.colors.secondary },
    name: { ...t.type.calloutMedium, color: t.colors.ink, flexShrink: 1 },
    // The one attention colour (README §5.2), light ink on amber as every other badge.
    badge: { minWidth: BADGE, height: BADGE, paddingHorizontal: t.space.xxs, borderRadius: BADGE / 2, backgroundColor: t.colors.waiting, alignItems: 'center', justifyContent: 'center' },
    badgeText: { ...t.type.captionMedium, color: palette.light.ink, lineHeight: BADGE }
  })

// ---------------------------------------------------------------- sheets (AC-P15, AC-P19)

export interface MovableRow {
  profile: string
  id: string
  rootId?: string
  title: string
}

type SheetState =
  | { t: 'none' }
  | { t: 'move'; row: MovableRow }
  | { t: 'form'; project: Project | null; then?: (p: Project) => void }
  | { t: 'all' }
  | { t: 'delete'; project: Project }

export interface ProjectSheets {
  openMove: (row: MovableRow) => void
  openNew: (then?: (p: Project) => void) => void
  openEdit: (p: Project) => void
  openAll: () => void
  openDelete: (p: Project) => void
  element: ReactNode
}

/**
 * The sheets every projects surface shares. `toast(text, undo?)` is the screen's toast; moves and
 * Undo go through the store (connector first, then the local index).
 */
export function useProjectSheets(record: BackendRecord, toast: (text: string, undo?: () => void) => void): ProjectSheets {
  const [sheet, setSheet] = useState<SheetState>({ t: 'none' })
  const state = useProjectsState(record.id)
  const pinned = !!record.profile
  const close = () => setSheet({ t: 'none' })

  const move = async (row: MovableRow, projectId: string | null) => {
    close()
    const before = currentProjectOf(state.list, row)
    try {
      await projectsStore.move(record, row, projectId)
      const target = projectId ? state.list?.projects.find((p) => p.id === projectId) : null
      // AC-P15: "Moved to <name> · Undo"; Undo restores the previous project, or none.
      toast(target ? `Moved to ${target.name}` : 'Removed from its project', () => {
        void projectsStore.move(record, row, before).catch((e: unknown) => toast(e instanceof ProjectError ? e.message : "Couldn't undo."))
      })
    } catch (e) {
      toast(e instanceof ProjectError ? e.message : "Couldn't move it. Try again.")
    }
  }

  const element = (
    <>
      <MoveSheet
        visible={sheet.t === 'move'}
        row={sheet.t === 'move' ? sheet.row : null}
        projects={(state.list?.projects ?? []).filter((p) => !p.archived)}
        current={sheet.t === 'move' ? currentProjectOf(state.list, sheet.row) : null}
        canCreate={!pinned}
        onClose={close}
        onPick={(row, id) => void move(row, id)}
        onNew={(row) => setSheet({ t: 'form', project: null, then: (p) => void move(row, p.id) })}
      />
      <ProjectFormSheet
        visible={sheet.t === 'form'}
        project={sheet.t === 'form' ? sheet.project : null}
        existing={state.list?.projects ?? []}
        // D9b: the folder picker, Edit only, unpinned only (HQ-RS-13, AC-P3a).
        folders={sheet.t === 'form' && sheet.project && !pinned ? { load: () => projectsStore.folders(record), backendLabel: backendName(record) } : null}
        onClose={close}
        onSave={async (fields) => {
          const s = sheet
          if (s.t !== 'form') return
          if (s.project) {
            await projectsStore.update(record, s.project, fields)
            close()
            toast('Saved.')
          } else {
            const p = await projectsStore.create(record, fields)
            close()
            if (s.then) s.then(p)
            else toast(`Made ${p.name}.`)
          }
        }}
      />
      <AllProjectsSheet
        visible={sheet.t === 'all'}
        record={record}
        canManage={!pinned}
        onClose={close}
        onOpen={(p) => {
          close()
          router.push({ pathname: '/project/[backend]/[id]', params: { backend: record.id, id: p.id } })
        }}
        onNew={() => setSheet({ t: 'form', project: null })}
        onRestore={async (p) => {
          try {
            await projectsStore.update(record, p, { archived: false })
            toast(`Restored ${p.name}.`)
          } catch (e) {
            toast(e instanceof ProjectError ? e.message : "Couldn't restore it.")
          }
        }}
        onDelete={(p) => setSheet({ t: 'delete', project: p })}
      />
      <DeleteProjectSheet
        project={sheet.t === 'delete' ? sheet.project : null}
        onClose={close}
        onConfirm={async (p) => {
          close()
          try {
            await projectsStore.remove(record, p)
            toast(`Deleted ${p.name}. Its chats are still in Chats.`)
            return true
          } catch (e) {
            toast(e instanceof ProjectError ? e.message : "Couldn't delete it.")
            return false
          }
        }}
      />
    </>
  )

  return {
    openMove: (row) => setSheet({ t: 'move', row }),
    openNew: (then) => setSheet({ t: 'form', project: null, then }),
    openEdit: (p) => setSheet({ t: 'form', project: p }),
    openAll: () => {
      void projectsStore.loadArchived(record)
      setSheet({ t: 'all' })
    },
    openDelete: (p) => setSheet({ t: 'delete', project: p }),
    element
  }
}

/** AC-P15: active projects with the current one ticked, then "No project" and "New project…". */
export function MoveSheet({
  visible,
  row,
  projects,
  current,
  canCreate,
  onClose,
  onPick,
  onNew
}: {
  visible: boolean
  row: MovableRow | null
  projects: Project[]
  current: string | null
  canCreate: boolean
  onClose: () => void
  onPick: (row: MovableRow, projectId: string | null) => void
  onNew: (row: MovableRow) => void
}) {
  const s = useThemedStyles(sheetStyles)
  return (
    <Sheet visible={visible && !!row} onClose={onClose} title="Move to project">
      {projects.map((p) => (
        <ListRow
          key={p.id}
          title={p.name}
          leading={<ProjectMark project={p} size={28} />}
          meta={`${p.memberCount} ${p.memberCount === 1 ? 'chat' : 'chats'}`}
          trailing={current === p.id ? <Icon name="check" color="ink" /> : undefined}
          onPress={() => row && onPick(row, p.id)}
          accessibilityLabel={`${p.name}, ${p.memberCount} ${p.memberCount === 1 ? 'chat' : 'chats'}${current === p.id ? ', selected' : ''}`}
          testID={`move-to-${p.id}`}
        />
      ))}
      {projects.length === 0 ? <Text style={s.note}>No projects yet.</Text> : null}
      <SheetRow label="No project" selected={current === null && projects.length > 0} onPress={() => row && onPick(row, null)} />
      {canCreate ? <SheetRow label="New project…" onPress={() => row && onNew(row)} /> : null}
    </Sheet>
  )
}

export interface FormFields {
  name: string
  emoji: string
  color: ProjectColor | ''
  /** D9b: only when the folder changed. A path picked from `GET projects/folders`, or null to unlink. */
  folder_path?: string | null
}

/** D9b: where Edit project's folder picker gets its list (never a typed path, AC-P19). */
export interface FolderSource {
  load: () => Promise<FolderList>
  backendLabel: string
}

type Picked = { path: string; label: string } | null

/**
 * New project and Edit project: name, emoji, colour (C.3) and, in Edit on an unpinned device,
 * the linked folder (D9b, C.5). The folder is chosen only from the connector's list; there is no
 * path field anywhere (AC-P19).
 */
export function ProjectFormSheet({
  visible,
  project,
  existing,
  folders,
  onClose,
  onSave
}: {
  visible: boolean
  project: Project | null
  existing: readonly Project[]
  /** Edit on an unpinned device only (HQ-RS-13: a pinned device has no folder picker). */
  folders?: FolderSource | null
  onClose: () => void
  onSave: (fields: FormFields) => Promise<void>
}) {
  const s = useThemedStyles(sheetStyles)
  const { colors, scheme } = useTheme()
  const key = project?.id ?? 'new'
  // `folder` undefined = unchanged; null = unlink; else the picked folder.
  const [form, setForm] = useState<{ key: string; name: string; emoji: string; color: ProjectColor | ''; folder?: Picked }>({ key: '', name: '', emoji: '', color: '' })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const [list, setList] = useState<{ status: 'idle' | 'loading' | 'ready' | 'error'; data?: FolderList; error?: string }>({ status: 'idle' })
  // Reset the fields whenever the sheet opens for another project (or for a new one).
  const f = form.key === key && visible ? form : { key, name: project?.name ?? '', emoji: project?.emoji ?? '', color: project?.color ?? '' }
  if (visible && form.key !== key) {
    setForm(f)
    setError('')
    setPicking(false)
  }
  const name = cleanName(f.name)
  const taken = useMemo(() => existing.some((p) => p.id !== project?.id && nameKey(p.name) === nameKey(name)), [existing, name, project?.id])
  const loadFolders = () => {
    if (!folders) return
    setList({ status: 'loading' })
    folders.load().then(
      (data) => setList({ status: 'ready', data }),
      (e: unknown) => setList({ status: 'error', error: e instanceof ProjectError ? e.code : 'network' })
    )
  }
  const openPicker = () => {
    setPicking(true)
    loadFolders()
  }
  const current = project?.folder ?? null
  const shown: { label: string; detail: string } =
    f.folder === undefined
      ? current
        ? { label: current.label, detail: current.missing ? 'Linked folder not found' : !current.allowed ? 'Linked folder no longer allowed' : 'Linked' }
        : { label: 'None', detail: 'New chats start in the agent\'s usual folder' }
      : f.folder
        ? { label: f.folder.label, detail: 'Saved when you tap Save' }
        : { label: 'None', detail: current ? 'Unlinked when you tap Save' : 'New chats start in the agent\'s usual folder' }
  const selectedPath = f.folder === undefined ? (current?.allowed ? current.path : '') : (f.folder?.path ?? '')
  const save = async () => {
    if (!name) return setError('Use 1 to 40 characters')
    if (taken) return setError(`A project called ${name} already exists`)
    setBusy(true)
    try {
      await onSave({ name, emoji: f.emoji.trim(), color: f.color, ...(f.folder !== undefined ? { folder_path: f.folder ? f.folder.path : null } : {}) })
      setForm({ key: '', name: '', emoji: '', color: '' })
    } catch (e) {
      setError(e instanceof ProjectError ? e.message : "Couldn't save. Try again.")
    } finally {
      setBusy(false)
    }
  }
  const pick = (folder: Picked) => {
    setForm({ ...f, folder })
    setError('')
    setPicking(false)
  }

  if (picking && folders) {
    const data = list.data
    return (
      <Sheet visible={visible} onClose={() => setPicking(false)} title="Linked folder">
        <Text style={s.note}>New chats in this project start in this folder, so the agent reads that repo&apos;s instructions. Only folders the operator allows on {folders.backendLabel} are listed.</Text>
        {list.status === 'loading' || list.status === 'idle' ? (
          <Text style={s.note} testID="folder-picker-loading">
            Loading folders…
          </Text>
        ) : list.status === 'error' ? (
          <View style={s.block} testID="folder-picker-error">
            <Notice tone="error">Couldn&apos;t load the folders from {folders.backendLabel}.</Notice>
            <PillButton title="Retry" kind="secondary" compact inline onPress={loadFolders} testID="folder-picker-retry" />
          </View>
        ) : data && data.roots.length === 0 ? (
          <View style={s.block} testID="folder-picker-no-roots">
            <Text style={s.body}>No folders can be linked on {folders.backendLabel} yet.</Text>
            <Text style={s.note}>The operator chooses which repos HQ may offer. Until then, chats in this project start without a folder.</Text>
          </View>
        ) : data && data.folders.length === 0 ? (
          <Text style={s.body} testID="folder-picker-none">
            No git folders found in {data.roots.join(', ')}.
          </Text>
        ) : (
          (data?.folders ?? []).map((x) => (
            <ListRow
              key={x.path}
              title={x.label}
              subtitle={x.path}
              leading={<Icon name="folder" color="ink2" />}
              trailing={selectedPath === x.path ? <Icon name="check" color="ink" /> : undefined}
              onPress={() => pick({ path: x.path, label: x.label })}
              accessibilityLabel={`${x.label}${selectedPath === x.path ? ', selected' : ''}`}
              testID={`folder-option-${x.label}`}
            />
          ))
        )}
        <SheetRow label="No linked folder" selected={!selectedPath} onPress={() => pick(null)} />
        <SheetRow label="Back" onPress={() => setPicking(false)} />
      </Sheet>
    )
  }

  return (
    <Sheet visible={visible} onClose={onClose} title={project ? 'Edit project' : 'New project'}>
      <Text style={s.label}>Name</Text>
      <TextInput
        value={f.name}
        onChangeText={(v) => (setForm({ ...f, name: v.slice(0, NAME_MAX + 8) }), setError(''))}
        placeholder="HQ"
        placeholderTextColor={colors.ink3}
        style={s.input}
        maxLength={NAME_MAX + 8}
        accessibilityLabel="Project name"
        autoFocus={!project}
        testID="project-name"
      />
      <Text style={s.label}>Emoji (optional)</Text>
      <TextInput
        value={f.emoji}
        onChangeText={(v) => (setForm({ ...f, emoji: v.slice(0, 16) }), setError(''))}
        placeholder="One emoji"
        placeholderTextColor={colors.ink3}
        style={s.input}
        maxLength={16}
        accessibilityLabel="Project emoji, optional"
        testID="project-emoji"
      />
      <Text style={s.label}>Colour (shown when there is no emoji)</Text>
      <View style={s.swatches} accessibilityRole="radiogroup">
        {PROJECT_COLORS.map((c) => {
          const tone = projectColors[scheme][c]
          const on = (f.color || 'slate') === c
          return (
            <Pressable
              key={c}
              onPress={() => setForm({ ...f, color: c })}
              accessibilityRole="radio"
              accessibilityState={{ selected: on }}
              accessibilityLabel={c}
              testID={`project-color-${c}`}
              style={[s.swatch, on && s.swatchOn]}
            >
              <View style={[s.swatchDot, { backgroundColor: tone.fill, borderColor: tone.ink }]}>{on ? <Icon name="check" size="sm" color={tone.ink} /> : null}</View>
            </Pressable>
          )
        })}
      </View>
      {project && folders ? (
        <>
          <Text style={s.label}>Linked folder (optional)</Text>
          <ListRow
            title={shown.label}
            subtitle={shown.detail}
            leading={<Icon name="folder" color="ink2" />}
            chevron
            onPress={openPicker}
            accessibilityLabel={`Linked folder, ${shown.label}. ${shown.detail}`}
            accessibilityHint="Choose from the folders this backend allows"
            testID="project-folder-row"
          />
        </>
      ) : null}
      {error ? (
        <Text style={s.error} accessibilityLiveRegion="polite" testID="project-form-error">
          {error}
        </Text>
      ) : null}
      <PillButton title={project ? 'Save' : 'Make project'} onPress={() => void save()} disabled={busy || !name} testID="project-save" />
    </Sheet>
  )
}

/** "All projects": every active project, New project, then Archived projects (C.4 Archive). */
export function AllProjectsSheet({
  visible,
  record,
  canManage,
  onClose,
  onOpen,
  onNew,
  onRestore,
  onDelete
}: {
  visible: boolean
  record: BackendRecord
  canManage: boolean
  onClose: () => void
  onOpen: (p: Project) => void
  onNew: () => void
  onRestore: (p: Project) => Promise<void>
  onDelete: (p: Project) => void
}) {
  const s = useThemedStyles(sheetStyles)
  const state = useProjectsState(record.id)
  const active = (state.list?.projects ?? []).filter((p) => !p.archived)
  const archived = state.archived ?? []
  return (
    <Sheet visible={visible} onClose={onClose} title="All projects">
      {active.map((p) => (
        <ListRow
          key={p.id}
          title={p.name}
          leading={<ProjectMark project={p} size={28} />}
          meta={`${p.memberCount} ${p.memberCount === 1 ? 'chat' : 'chats'}`}
          onPress={() => onOpen(p)}
          accessibilityLabel={chipA11y(p.name, p.memberCount, 0)}
          testID={`all-projects-${p.id}`}
        />
      ))}
      {canManage ? <SheetRow label="New project" onPress={onNew} /> : null}
      {archived.length ? <Text style={s.group}>Archived projects · {archived.length}</Text> : null}
      {archived.map((p) => (
        <View key={p.id} style={s.archivedRow} testID={`archived-${p.id}`}>
          <ListRow title={p.name} leading={<ProjectMark project={p} size={28} />} onPress={() => onOpen(p)} accessibilityLabel={`${p.name}, archived project. Opens it`} />
          {canManage ? (
            <View style={s.archivedActions}>
              <PillButton title="Restore" kind="secondary" compact inline onPress={() => void onRestore(p)} testID={`restore-${p.id}`} />
              <PillButton title="Delete" kind="secondary" compact inline onPress={() => onDelete(p)} testID={`delete-${p.id}`} />
            </View>
          ) : null}
        </View>
      ))}
    </Sheet>
  )
}

/** C.4 Delete: names the project and its chat count; deletes the grouping only (no biometric). */
export function DeleteProjectSheet({ project, onClose, onConfirm }: { project: Project | null; onClose: () => void; onConfirm: (p: Project) => Promise<boolean> }) {
  const s = useThemedStyles(sheetStyles)
  return (
    <Sheet visible={!!project} onClose={onClose} title="Delete project">
      <Text style={s.body} testID="delete-project-text">
        {project ? `Delete the project ${project.name}? Its ${project.memberCount} ${project.memberCount === 1 ? 'chat stays' : 'chats stay'} in Chats. This can't be undone.` : ''}
      </Text>
      <SheetRow label="Delete project" danger onPress={() => project && void onConfirm(project)} />
      <SheetRow label="Cancel" onPress={onClose} />
    </Sheet>
  )
}

const SWATCH = 48
const DOT = 32

const sheetStyles = (t: Theme) =>
  StyleSheet.create({
    note: { ...t.type.callout, color: t.colors.ink2, paddingVertical: t.space.xs },
    body: { ...t.type.body, color: t.colors.ink, paddingVertical: t.space.xs },
    label: { ...t.type.captionMedium, color: t.colors.ink2, paddingTop: t.space.sm, paddingBottom: t.space.xxs },
    input: { ...t.type.body, color: t.colors.ink, minHeight: t.size.tap, paddingHorizontal: t.space.md, borderRadius: t.radius.pill, backgroundColor: t.colors.surface },
    swatches: { flexDirection: 'row', flexWrap: 'wrap', gap: t.space.xxs, paddingBottom: t.space.sm },
    swatch: { width: SWATCH, height: SWATCH, alignItems: 'center', justifyContent: 'center', borderRadius: SWATCH / 2 },
    swatchOn: { backgroundColor: t.colors.secondary },
    swatchDot: { width: DOT, height: DOT, borderRadius: DOT / 2, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
    error: { ...t.type.callout, color: t.colors.risk, paddingBottom: t.space.sm },
    group: { ...t.type.captionMedium, color: t.colors.ink2, paddingTop: t.space.md, paddingBottom: t.space.xs },
    block: { gap: t.space.sm, paddingVertical: t.space.xs },
    archivedRow: { gap: t.space.xxs, paddingBottom: t.space.xs },
    archivedActions: { flexDirection: 'row', gap: t.space.xs }
  })
