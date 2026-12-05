/**
 * What this phone may do on a backend, by its Visa role (HQ D11 A-V2; spec v1.1 3.1, AC-90,
 * SR-45). The connector refuses the same actions on its own routes (pairing.md 10.6); the app
 * hides them so a viewer never sees a button that would fail.
 *
 * Not a security boundary before SR-8: core Hermes routes are not role-checked yet, so the copy
 * says "Read-only in the app", never "read-only".
 */
import type { BackendRecord } from './store'

export type Role = 'owner' | 'staff' | 'viewer' | 'operator'

/** A CLI/QR-paired device has no Visa role and keeps full operator scope. */
export function roleOf(record: Pick<BackendRecord, 'role'> | null | undefined): Role {
  return record?.role ?? 'operator'
}

export function isViewer(record: Pick<BackendRecord, 'role'> | null | undefined): boolean {
  return roleOf(record) === 'viewer'
}

/** Approvals (T1), sudo/secret refusals, Kanban needs_input: owner and operator only (3.1). */
export function canDecide(record: Pick<BackendRecord, 'role'> | null | undefined): boolean {
  const r = roleOf(record)
  return r === 'owner' || r === 'operator'
}

/** T0 clarify answers: staff may answer too (connector: `POST decisions` kind clarify). */
export function canAnswerClarify(record: Pick<BackendRecord, 'role'> | null | undefined): boolean {
  return roleOf(record) !== 'viewer'
}

/** Chat (send, steer, stop, attachments, dictation): everyone but viewers. */
export function canSend(record: Pick<BackendRecord, 'role'> | null | undefined): boolean {
  return roleOf(record) !== 'viewer'
}

/** Whether this phone may act on one decision: `kind` is the request kind or "kanban". */
export function canActOn(record: Pick<BackendRecord, 'role'> | null | undefined, kind: string, tier?: string): boolean {
  if (canDecide(record)) return true
  return kind === 'clarify' && tier !== 'T1' && canAnswerClarify(record)
}

export const READ_ONLY_BAR = 'Read-only in the app'
export const VIEW_ONLY_COMPOSER = 'View only: you can read, not send.'

/** "Ayanda decides this" when the owner's name is known; else the business. */
export function decidesText(record: Pick<BackendRecord, 'business'> | null | undefined): string {
  return record?.business ? `The owner of ${record.business} decides this.` : 'The owner decides this.'
}

/** The role from `capabilities.auth.role` (pairing.md 10.6), if the connector sent a known one. */
export function roleFromCapabilities(caps: { auth?: { role?: unknown } } | null | undefined): BackendRecord['role'] | null {
  const r = caps?.auth?.role
  return r === 'owner' || r === 'staff' || r === 'viewer' ? r : null
}
