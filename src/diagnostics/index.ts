/**
 * The diagnostics rings on this phone (A6.1), in expo-secure-store: the last 20 pushes and the
 * last 20 socket closes. Ids, codes and verdicts only (src/diagnostics/ring.ts). Readable from
 * the headless push task. Shown on More → Notifications → Push diagnostics.
 */
import * as SecureStore from 'expo-secure-store'

import type { CloseInfo } from '../chat/connection'
import { clip, linkRing, noteRing, receiptRing, type LinkClose, type Receipt } from './ring'

export const pushReceipts = receiptRing(SecureStore)
export const linkCloses = linkRing(SecureStore)
export const notes = noteRing(SecureStore)

const listeners = new Set<() => void>()

/** Re-read the rings when either changes (the diagnostics screen). */
export function onDiagnosticsChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function changed(): void {
  for (const fn of listeners) fn()
}

/** Never throws: diagnostics must not break the push path. */
export async function recordReceipt(r: Receipt): Promise<void> {
  try {
    await pushReceipts.add(r)
    changed()
  } catch {
    // SecureStore unavailable: nothing to record into.
  }
}

/** One socket close of one backend's link, with the app state at the time. */
export function recordLinkClose(backendId: string, info: CloseInfo, appState: string | null | undefined): void {
  const entry: LinkClose = {
    t: Date.now(),
    b: clip(backendId, 8),
    by: info.by,
    c: info.code,
    r: clip(info.reason, 24),
    s: clip(appState ?? 'unknown', 12),
    d: info.openMs < 0 ? -1 : Math.round(info.openMs / 1000)
  }
  void linkCloses
    .add(entry)
    .then(changed)
    .catch(() => undefined)
}

/** One note (codes and counts only; see ring.ts Note). Never throws. */
export function recordNote(backendId: string, kind: string, count: number): void {
  void notes
    .add({ t: Date.now(), b: clip(backendId, 8), k: clip(kind, 24), n: Math.max(0, Math.round(count)) })
    .then(changed)
    .catch(() => undefined)
}

export async function clearDiagnostics(): Promise<void> {
  await Promise.all([pushReceipts.clear(), linkCloses.clear(), notes.clear()]).catch(() => undefined)
  changed()
}
