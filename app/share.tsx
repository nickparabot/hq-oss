/**
 * Shared to HQ (PRD AC-37, D-6). One item from another app's share sheet becomes a DRAFT in a
 * chat: the user picks the backend and profile (default: the last used) and taps "Open draft".
 * Nothing is sent from here, and nothing here pairs a backend or answers a decision.
 *
 * The item comes from memory (src/share), put there by the share intake; this route reads no
 * params, so no link can put anything into it.
 */
import * as SecureStore from 'expo-secure-store'
import { router } from 'expo-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, FlatList, Image, StyleSheet, Text, View } from 'react-native'

import { sizeLabel, type Attachment } from '../src/attachments/attachments'
import { discard, prepareLocal } from '../src/attachments/local'
import { backendStore, hostOf } from '../src/backends'
import type { BackendRecord } from '../src/backends/store'
import { listProfiles, type ProfileSummary } from '../src/chat/api'
import { liveFor } from '../src/chat/runtime'
import { errorText } from '../src/chat/session'
import { shareErrorText } from '../src/platform/share-intake'
import { clearHeldShare, heldShare, lastTarget, putHandoff, rememberTarget, sharedText } from '../src/share'
import { Button, Card, EmptyState, Notice } from '../src/ui'
import { DetailScreen, Lead } from '../src/ui/detail'
import { Icon } from '../src/ui/icon'
import { SectionHeader } from '../src/ui/lists'
import { useThemedStyles, type Theme } from '../src/ui/theme'
import { Sheet, SheetRow } from '../src/ui/sheet'

export default function ShareScreen() {
  const st = useThemedStyles(makeStyles)
  const item = useMemo(() => heldShare(), [])
  const [backends, setBackends] = useState<BackendRecord[] | null>(null)
  const [backendId, setBackendId] = useState('')
  const [profile, setProfile] = useState('')
  const [attachment, setAttachment] = useState<Attachment | null>(null)
  const [prepError, setPrepError] = useState('')
  const [preparing, setPreparing] = useState(item?.kind === 'file')
  const [sheet, setSheet] = useState<'none' | 'backend' | 'profile'>('none')
  const [profiles, setProfiles] = useState<ProfileSummary[] | null>(null)
  const [profilesError, setProfilesError] = useState('')

  // Backends + the last used target.
  useEffect(() => {
    let live = true
    void Promise.all([backendStore.list(), lastTarget(SecureStore)]).then(([all, last]) => {
      if (!live) return
      const usable = all.filter((b) => b.status === 'active')
      setBackends(usable)
      const keep = last && usable.find((b) => b.id === last.backendId)
      setBackendId(keep ? keep.id : (usable[0]?.id ?? ''))
      setProfile(keep && last ? last.profile : '')
    })
    return () => {
      live = false
    }
  }, [])

  // A shared file goes through the same type check, caps and resize as a picked one.
  useEffect(() => {
    if (item?.kind !== 'file') return
    let live = true
    prepareLocal({ uri: item.uri, name: item.name, mime: item.mime, size: item.size })
      .then((a) => (live ? setAttachment(a) : discard(a)))
      .catch((e) => {
        discard(item)
        if (live) setPrepError(errorText(e))
      })
      .finally(() => live && setPreparing(false))
    return () => {
      live = false
    }
  }, [item])

  // Leaving without opening a draft throws the staged copy away.
  const attachmentRef = useRef<Attachment | null>(null)
  useEffect(() => {
    attachmentRef.current = attachment
  }, [attachment])
  const openedRef = useRef(false)
  useEffect(
    () => () => {
      if (openedRef.current) return
      if (attachmentRef.current) discard(attachmentRef.current)
      clearHeldShare()
    },
    []
  )

  const record = backends?.find((b) => b.id === backendId) ?? null

  const openProfiles = () => {
    if (!record) return
    setSheet('profile')
    setProfiles(null)
    setProfilesError('')
    listProfiles(liveFor(record).transport)
      .then(setProfiles)
      .catch((e) => {
        setProfiles([])
        setProfilesError(`Couldn't load profiles: ${errorText(e)}`)
      })
  }

  const openDraft = () => {
    if (!record || !item || item.kind === 'error') return
    const text = item.kind === 'text' ? sharedText(item.text, item.subject) : ''
    putHandoff(record.id, profile, { text, attachments: attachment ? [attachment] : [] })
    void rememberTarget(SecureStore, { backendId: record.id, profile })
    openedRef.current = true
    clearHeldShare()
    router.replace({ pathname: '/chat/[backend]/[session]', params: { backend: record.id, session: 'new', profile } })
  }

  const close = () => {
    if (router.canGoBack()) router.back()
    else router.replace('/')
  }

  if (!item) {
    return (
      <DetailScreen title="Share" leading="close" onBack={close}>
        <EmptyState title="Nothing is waiting to be shared." icon="share" />
        <Button title="Close" kind="secondary" onPress={close} />
      </DetailScreen>
    )
  }

  const refused = item.kind === 'error' ? shareErrorText(item) : prepError
  const ready = !!record && !refused && !preparing && (item.kind === 'text' || !!attachment)

  return (
    <>
      <DetailScreen title="Shared to HQ" leading="close" onBack={close} testID="share-screen">
        <Lead>This opens as a draft. Nothing is sent until you tap Send in the chat.</Lead>

        <Card>
          {item.kind === 'text' ? (
            <>
              {item.subject ? <Text style={st.subject}>{item.subject}</Text> : null}
              <Text style={st.body} numberOfLines={8}>
                {item.text}
              </Text>
              {item.truncated ? <Text style={st.caption}>Long text: only the first 8,000 characters are kept.</Text> : null}
            </>
          ) : item.kind === 'file' ? (
            preparing ? (
              <View style={st.fileRow}>
                <ActivityIndicator color={st.spinner.color} />
                <Text style={st.quiet}>Checking {item.name}…</Text>
              </View>
            ) : attachment ? (
              <View style={st.fileRow}>
                {attachment.kind === 'image' ? (
                  <Image source={{ uri: attachment.uri }} style={st.thumb} accessibilityIgnoresInvertColors accessibilityLabel={`Image ${attachment.name}`} />
                ) : (
                  <View style={st.fileIcon}>
                    <Icon name={attachment.kind === 'pdf' ? 'file' : 'paperclip'} size="lg" color="ink2" />
                  </View>
                )}
                <View style={st.fileText}>
                  <Text style={st.subject} numberOfLines={2}>
                    {attachment.name}
                  </Text>
                  <Text style={st.quiet}>
                    {attachment.kind === 'image' ? 'Image' : attachment.kind === 'pdf' ? 'PDF' : 'File'} · {sizeLabel(attachment.size)}
                  </Text>
                </View>
              </View>
            ) : null
          ) : null}
          {refused ? <Notice tone="error">{refused}</Notice> : null}
        </Card>

        {backends && !backends.length ? (
          <Notice>Pair a backend first. Then share again.</Notice>
        ) : (
          <View style={st.target}>
            <SectionHeader title="Draft in" />
            <SheetRow label={record ? hostOf(record.origin) : 'Backend'} detail={backends && backends.length > 1 ? 'Backend · tap to change' : 'Backend'} onPress={() => backends && backends.length > 1 && setSheet('backend')} />
            <SheetRow label={profile || 'Default profile'} detail="Profile · tap to change" onPress={openProfiles} />
          </View>
        )}

        <View style={st.actions}>
          <Button title="Open draft" onPress={openDraft} disabled={!ready} accessibilityHint="Opens a new chat with this in the message box. Nothing is sent." />
          <Button title="Discard" kind="secondary" onPress={close} />
        </View>
      </DetailScreen>

      <Sheet visible={sheet === 'backend'} onClose={() => setSheet('none')} title="Backend">
        {(backends ?? []).map((b) => (
          <SheetRow
            key={b.id}
            label={hostOf(b.origin)}
            detail={b.label}
            selected={b.id === backendId}
            onPress={() => {
              setBackendId(b.id)
              setProfile('')
              setSheet('none')
            }}
          />
        ))}
      </Sheet>

      <Sheet visible={sheet === 'profile'} onClose={() => setSheet('none')} title="Profile" scroll={false}>
        {profiles === null ? <ActivityIndicator style={st.loading} color={st.spinner.color} /> : null}
        {profilesError ? <Notice tone="error">{profilesError}</Notice> : null}
        <SheetRow
          label="Default profile"
          selected={!profile}
          onPress={() => {
            setProfile('')
            setSheet('none')
          }}
        />
        <FlatList
          data={(profiles ?? []).filter((x) => !x.isDefault)}
          keyExtractor={(x) => x.name}
          renderItem={({ item: x }) => (
            <SheetRow
              label={x.displayName}
              detail={x.name !== x.displayName ? x.name : x.description}
              selected={x.name === profile}
              onPress={() => {
                setProfile(x.name)
                setSheet('none')
              }}
            />
          )}
        />
      </Sheet>
    </>
  )
}

const makeStyles = (t: Theme) =>
  StyleSheet.create({
    subject: { ...t.type.bodyMedium, color: t.colors.ink },
    body: { ...t.type.body, color: t.colors.ink },
    caption: { ...t.type.caption, color: t.colors.ink2 },
    quiet: { ...t.type.callout, color: t.colors.ink2 },
    spinner: { color: t.colors.ink2 },
    fileRow: { flexDirection: 'row', gap: t.space.sm, alignItems: 'center' },
    thumb: { width: t.size.primaryTap + t.space.md, height: t.size.primaryTap + t.space.md, borderRadius: t.radius.inner },
    fileIcon: { width: t.size.primaryTap + t.space.md, height: t.size.primaryTap + t.space.md, borderRadius: t.radius.inner, backgroundColor: t.colors.canvas, alignItems: 'center', justifyContent: 'center' },
    fileText: { flex: 1, gap: 2 },
    target: { gap: t.space.xxs },
    actions: { gap: t.space.sm },
    loading: { margin: t.space.lg }
  })
