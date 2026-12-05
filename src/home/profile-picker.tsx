/**
 * Home's profile pickers (moved out of app/(tabs)/home.tsx in D7c so they can be tested alone).
 */
import { useState } from 'react'
import { StyleSheet, Text } from 'react-native'

import { AgentAvatar } from '../ui/agent-avatar'
import { Icon } from '../ui/icon'
import { ListRow } from '../ui/lists'
import { Sheet, SheetRow } from '../ui/sheet'
import { useThemedStyles, type Theme } from '../ui/theme'
import { SearchField } from './home-view'
import type { HomeChatsModel } from './use-home-chats'

export type PickerChats = Pick<HomeChatsModel, 'profiles' | 'labelOf' | 'newChatDefault' | 'filter' | 'newChat' | 'setFilter'>

/** More profiles than this and the pickers get a search field at the top (D7c). */
export const PICKER_SEARCH_MIN = 9

/**
 * New chat (AC-15: any profile, last used first) and the Chats agent filter (AC-20). D7c: the sheet
 * scrolls (src/ui/sheet.tsx), and with more than 8 profiles a search field sits above the list,
 * matching the display name, the profile name and the description.
 */
export function ProfilePicker({
  chats,
  mode,
  onClose,
  extra
}: {
  chats: PickerChats
  mode: 'new' | 'filter' | null
  onClose: () => void
  /** D9 (spec C.6): "New project…" at the end of the new-chat menu, where Home offers it. */
  extra?: { label: string; onPress: () => void }
}) {
  const s = useThemedStyles(styles)
  const [query, setQuery] = useState('')
  const ps = chats.profiles ?? []
  const close = () => {
    setQuery('')
    onClose()
  }
  const pick = (name: string) => {
    close()
    if (mode === 'new') chats.newChat(name)
    else chats.setFilter(name)
  }
  const ordered = mode === 'new' ? [...ps].sort((a, b) => Number(b.name === chats.newChatDefault) - Number(a.name === chats.newChatDefault)) : ps
  const searchable = ps.length >= PICKER_SEARCH_MIN
  const q = searchable ? query.trim().toLowerCase() : ''
  const shown = q ? ordered.filter((x) => [chats.labelOf(x), x.name, x.description ?? ''].some((v) => v.toLowerCase().includes(q))) : ordered
  return (
    <Sheet
      visible={mode !== null}
      onClose={close}
      title={mode === 'new' ? 'New chat with' : 'Show chats from'}
      header={
        searchable ? (
          <SearchField value={query} onChange={setQuery} placeholder="Search agents" accessibilityLabel="Search agents" autoFocus={false} testID="picker-search" />
        ) : undefined
      }
    >
      {mode === 'filter' && !q ? <SheetRow label="All agents" selected={chats.filter === ''} onPress={() => pick('')} /> : null}
      {q && !shown.length ? <Text style={s.noMatch}>No agents match “{query.trim()}”.</Text> : null}
      {shown.map((x) => (
        <ListRow
          key={x.name}
          title={chats.labelOf(x)}
          subtitle={x.description || undefined}
          leading={<AgentAvatar profile={x.name} size={32} decorative />}
          meta={mode === 'new' && x.name === chats.newChatDefault ? 'Last used' : undefined}
          trailing={mode === 'filter' && chats.filter === x.name ? <Icon name="check" color="ink" /> : undefined}
          onPress={() => pick(x.name)}
          accessibilityLabel={mode === 'new' ? `New chat with ${chats.labelOf(x)}` : `${chats.labelOf(x)}${chats.filter === x.name ? ', selected' : ''}`}
          testID={`${mode}-profile-${x.name}`}
        />
      ))}
      {mode === 'new' && extra && !q ? (
        <SheetRow
          label={extra.label}
          onPress={() => {
            close()
            extra.onPress()
          }}
        />
      ) : null}
    </Sheet>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    noMatch: { ...t.type.callout, color: t.colors.ink2, paddingVertical: t.space.md }
  })
