/**
 * Settings (PRD 4, More > Settings): "Allow screenshots" (R-SCR-1), "Stay connected after leaving
 * HQ" (R-BG-1) and "Read replies aloud" (AC-32).
 *
 * Off by default: HQ blocks screenshots, screen recording and the recent-apps preview. Turning it
 * on opens a sheet that says plainly what becomes capturable, then asks for the Class 3
 * fingerprint or face (no PIN). Cancel changes nothing. Turning it off is one tap, no biometric.
 *
 * This screen reads no route params: no link, intent or backend message can change the setting.
 */
import { useEffect, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'

import { keyErrorMessage } from '../pairing/key-api'
import { GRACE_CHOICES, graceLabel, useBackgroundGrace, type BackgroundGraceSetting } from './background-grace'
import { ACCOUNT_DELETION_URL, deleteMyData, deleteMyDataMessage, type DeleteMyDataDeps, type DeleteMyDataProgress, type DeleteMyDataResult } from './delete-my-data'
import type { ReadAloudSetting } from './read-aloud'
import { useReadAloud } from './read-aloud'
import type { ScreenshotSetting } from './screenshots'
import type { AppLock } from './app-lock'
import { useAppLock } from '../ui/lock-gate'
import { Button, Notice } from '../ui'
import { DetailScreen, Group, InfoRow, NavRow, ToggleRow, ValueRow } from '../ui/detail'
import { showDialog } from '../ui/dialog'
import { useThemedStyles, type Theme } from '../ui/theme'
import { Sheet, SheetRow } from '../ui/sheet'
import { Toast } from '../ui/toast'

export function SettingsScreen({
  setting,
  readAloud,
  grace,
  lock,
  deletion
}: {
  setting: ScreenshotSetting
  readAloud?: ReadAloudSetting
  grace?: BackgroundGraceSetting
  lock?: AppLock
  deletion?: DeleteMyDataDeps
}) {
  const st = useThemedStyles(styles)
  const [allowed, setAllowed] = useState<boolean | null>(null)
  const [sheet, setSheet] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [snack, setSnack] = useState('')

  useEffect(() => {
    let live = true
    void setting.read().then((v) => live && setAllowed(v))
    return () => {
      live = false
    }
  }, [setting])

  const toggle = () => {
    if (allowed === null || busy) return
    if (allowed) {
      // Making things safer never needs a biometric.
      setBusy(true)
      void setting
        .disable()
        .then(() => {
          setAllowed(false)
          setSnack('Screenshots are blocked again')
        })
        .finally(() => setBusy(false))
      return
    }
    setError('')
    setSheet(true)
  }

  const confirmEnable = async () => {
    setBusy(true)
    setError('')
    try {
      const r = await setting.enable()
      if (r.ok) {
        setAllowed(true)
        setSheet(false)
        setSnack('Screenshots allowed')
      } else if (r.code !== 'biometric_cancelled') {
        setError(r.code === 'store_failed' ? "Couldn't save the setting. Nothing changed." : keyErrorMessage({ code: r.code }))
      }
    } finally {
      setBusy(false)
    }
  }

  const closeSheet = () => {
    if (busy) return
    setSheet(false)
    setError('')
  }

  const on = allowed === true
  return (
    <>
      <DetailScreen title="Settings" testID="settings-screen">
        <Group title="Privacy">
          {/* The row is the control; the switch only shows the state. */}
          <ToggleRow
            title="Allow screenshots"
            description={on ? 'On. Pairing, Devices and approval prompts stay blocked.' : 'Off. HQ blocks screenshots and screen recording.'}
            value={on}
            onToggle={toggle}
            disabled={allowed === null || busy}
            testID="allow-screenshots"
          />
          {lock ? <AppLockRow lock={lock} onSaved={setSnack} /> : null}
          {/* Play User Data policy: the in-app deletion path. Legal's page names this row exactly. */}
          {deletion ? <DeleteMyDataRow deps={deletion} /> : null}
        </Group>
        {grace ? <StayConnectedRow setting={grace} onSaved={setSnack} /> : null}
        {readAloud ? <ReadAloudRow setting={readAloud} onError={setSnack} /> : null}
      </DetailScreen>

      <Sheet visible={sheet} onClose={closeSheet} title="Allow screenshots?">
        <View style={st.sheet} testID="enable-screenshots-sheet">
          <Text style={st.body}>
            With this on, your chats can be captured: by screenshots, by screen recording, and by any app you have allowed to record your screen. The
            recent-apps preview will show them too.
          </Text>
          <Text style={st.body}>Pairing, Devices, and approval or secret prompts stay blocked.</Text>
          <Text style={st.quiet}>Confirm with your fingerprint or face. You can turn it off at any time.</Text>
          {error ? <Notice tone="error">{error}</Notice> : null}
          <Button title="Allow with fingerprint" onPress={() => void confirmEnable()} busy={busy} />
          <Button title="Cancel" kind="secondary" onPress={closeSheet} disabled={busy} />
        </View>
      </Sheet>

      <Toast text={snack} onHide={() => setSnack('')} />
    </>
  )
}

/**
 * Play User Data policy: the in-app deletion path. Removes every backend (the same wipe as Unpair,
 * for every one of them) and then opens the account-deletion page, which finishes the Muchiround
 * Visa account half. Nothing runs until the dialog's destructive button.
 *
 * The outcome stays on the row (never a toast that disappears): if the page did not open, the
 * address is selectable and Retry stays on screen.
 */
function DeleteMyDataRow({ deps }: { deps: DeleteMyDataDeps }) {
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<DeleteMyDataProgress | null>(null)
  const [result, setResult] = useState<DeleteMyDataResult | null>(null)

  const run = () => {
    setBusy(true)
    setProgress(null)
    setResult(null)
    void deleteMyData(deps, setProgress)
      .then((r) => setResult(r))
      .finally(() => {
        setBusy(false)
        setProgress(null)
      })
  }

  const retryPage = () => {
    setBusy(true)
    void deps
      .openAccountPage(ACCOUNT_DELETION_URL)
      .then((opened) => setResult((r) => (r ? { ...r, accountPageOpened: opened } : r)))
      .catch(() => undefined)
      .finally(() => setBusy(false))
  }

  const confirm = () => {
    if (busy) return
    showDialog(
      'Delete my data?',
      'Your chats, drafts, files and keys on this phone are deleted, and each connected backend is told to forget it. Your Muchiround Visa account is not deleted here; the page that opens next does that.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete my data', style: 'destructive', onPress: run }
      ]
    )
  }

  const pageMissed = result !== null && !result.accountPageOpened
  const incomplete = result !== null && (result.listFailed || result.removed < result.paired)
  const description = busy
    ? progress
      ? `Removing ${progress.done} of ${progress.total}…`
      : 'Removing your data…'
    : result
      ? deleteMyDataMessage(result)
      : "Deletes this phone's HQ data, then opens the account page."

  return (
    <>
      <NavRow
        title="Delete my data"
        description={description}
        descriptionTone={busy ? 'waiting' : incomplete || pageMissed ? 'risk' : 'quiet'}
        onPress={confirm}
        busy={busy}
        accessibilityLabel="Delete my data"
        accessibilityHint="Asks first. Your account deletion finishes on the web page."
        testID="delete-my-data"
      />
      {pageMissed && !busy ? (
        <>
          <NavRow
            title="Account deletion page"
            value="Retry"
            onPress={retryPage}
            accessibilityHint="Opens the page again in your browser"
            testID="delete-my-data-retry"
          />
          <InfoRow label="Page address" value={ACCOUNT_DELETION_URL} tone="waiting" testID="delete-my-data-page-url" />
        </>
      ) : null}
    </>
  )
}

/** AC-56: app lock. The row is the control; changing it needs a fingerprint either way. */
function AppLockRow({ lock, onSaved }: { lock: AppLock; onSaved: (text: string) => void }) {
  const st = useAppLock(lock)
  const [busy, setBusy] = useState(false)
  const toggle = () => {
    const next = !st.enabled
    setBusy(true)
    lock
      .setEnabled(next)
      .then(() => onSaved(next ? 'HQ locks when you open it' : 'App lock is off'))
      .catch((e: unknown) => onSaved(keyErrorMessage(e)))
      .finally(() => setBusy(false))
  }
  return (
    <ToggleRow
      title="App lock"
      description={st.enabled ? 'On. Fingerprint when HQ opens, and after a minute away.' : 'Off. Approvals still need your fingerprint.'}
      value={st.enabled}
      onToggle={toggle}
      disabled={busy || !st.loaded}
      accessibilityHint="Needs your fingerprint to change"
      testID="app-lock-row"
    />
  )
}

/**
 * R-BG-1: how long the connection stays up after leaving HQ. One row that shows the value; the
 * choice is a sheet of four large rows (progressive disclosure). Per device.
 */
function StayConnectedRow({ setting, onSaved }: { setting: BackgroundGraceSetting; onSaved: (text: string) => void }) {
  const st = useThemedStyles(styles)
  const ms = useBackgroundGrace(setting)
  const [open, setOpen] = useState(false)
  const pick = (next: number) => {
    setOpen(false)
    if (next === ms) return
    setting
      .set(next)
      .then(() => onSaved(next === 0 ? 'HQ disconnects as soon as you leave' : `HQ stays connected for ${graceLabel(next)} after you leave`))
      .catch(() => onSaved("Couldn't save the setting."))
  }
  return (
    <>
      <Group title="Connection">
        <ValueRow
          title="Stay connected after leaving HQ"
          description={ms === 0 ? 'Off. HQ disconnects as soon as you switch apps.' : `${graceLabel(ms)}. Come back sooner and the chat carries on with no pause.`}
          value={graceLabel(ms)}
          onPress={() => setOpen(true)}
          accessibilityLabel={`Stay connected after leaving HQ: ${graceLabel(ms)}`}
          accessibilityHint="Choose how long HQ keeps its connection when you switch apps"
          testID="stay-connected"
        />
      </Group>
      <Sheet visible={open} onClose={() => setOpen(false)} title="Stay connected after leaving HQ">
        <Text style={[st.quiet, st.sheetLead]}>
          Covers the camera, file pickers and quick app switches. After this, HQ disconnects and notifications take over.
        </Text>
        {GRACE_CHOICES.map((c) => (
          <SheetRow key={c.ms} label={c.label} detail={c.ms === 0 ? 'Disconnect right away' : c.ms === 120_000 ? 'Default' : undefined} selected={c.ms === ms} onPress={() => pick(c.ms)} />
        ))}
      </Sheet>
    </>
  )
}

/** AC-32: per device. Audio is made by the backend; the phone only plays it. */
function ReadAloudRow({ setting, onError }: { setting: ReadAloudSetting; onError: (text: string) => void }) {
  const on = useReadAloud(setting)
  const toggle = () => void setting.set(!on).catch(() => onError("Couldn't save the setting."))
  return (
    <Group title="Voice">
      <ToggleRow
        title="Read replies aloud"
        description={on ? 'On for this phone. Replies in the open chat are spoken by your backend. Stop is one tap.' : 'Off. Replies are not spoken.'}
        value={on}
        onToggle={toggle}
        testID="read-aloud"
      />
    </Group>
  )
}

const styles = (t: Theme) =>
  StyleSheet.create({
    sheet: { gap: t.space.sm, paddingBottom: t.space.xs },
    body: { ...t.type.body, color: t.colors.ink },
    quiet: { ...t.type.callout, color: t.colors.ink2 },
    sheetLead: { paddingBottom: t.space.xs }
  })
