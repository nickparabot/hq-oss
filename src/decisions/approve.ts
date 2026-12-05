/**
 * The T1 approve gate (PRD A-5, AC-23, SR-12, SR-21, threat model B.6). Pure: the UI supplies
 * the clock, the signer (Class 3 BiometricPrompt over the backend's approval key) and the fatigue
 * log, so every rule is unit-tested here and can't be skipped by a screen.
 *
 * Order, all required:
 *  1. the request is an open approval that offered `once` (never session / always / all);
 *  2. this phone can approve: an approval key exists and Class 3 biometrics are available
 *     (else: "This phone can't approve high-risk actions…", AC-23);
 *  3. the command is approvable on a phone: not cut at the 64 KB keep limit and at most 8 KB
 *     (Security A4 B-2; otherwise Deny only, "Answer on Desktop or the CLI");
 *  4. the full command has been on screen for >= 1 s (dwell, B.6 tapjacking), the user scrolled
 *     to its end (A4 B-1), and it is still the text that was shown (content hash, A4 B-3);
 *  5. the hold-to-confirm finished (the screen calls us from its long-press only);
 *  6. the anti-fatigue interstitial was acknowledged when > 10 approvals in 10 min (AC-23a);
 *  7. the approval key signs H(request_id ‖ kind ‖ content hash ‖ challenge ‖ expiry) behind a
 *     Class 3 BiometricPrompt with no PIN fallback. Cancel / failure = nothing is sent.
 *     An invalidated key (enrolment changed) = AC-23b message; Deny keeps working.
 *
 * Until the connector verifies the signature (SR-13, stage P) the challenge is a client nonce
 * and this is a client-side gate (PRD §3: a UX gate, not a security boundary, before SR-8/SR-13).
 */
import { b64urlEncode, sha256, utf8 } from '../pairing/bytes'
import { keyErrorCode } from '../pairing/key-api'
import type { AnswerOutcome, HeldRequest, RequestCenter } from '../chat/requests'
import { answerable, approvalTooLong } from '../chat/requests'
import { contentHash } from './shown'

export { contentHash } from './shown'
export { APPROVE_MAX_BYTES } from '../chat/requests'

export const DWELL_MS = 1000
export const HOLD_MS = 1200
export const SIGNATURE_TTL_S = 60
export const FATIGUE_WINDOW_MS = 10 * 60_000
/** "More than 10 within 10 minutes" → the 11th needs the interstitial. */
export const FATIGUE_LIMIT = 10

export const CANT_APPROVE = "This phone can't approve high-risk actions. Deny here, or approve on Desktop."
export const ENROLMENT_CHANGED = 'Fingerprints changed on this phone. Re-pair to approve high-risk actions.'

export type ApproveBlock = 'not_approval' | 'not_offered' | 'not_answerable' | 'too_long' | 'cant_approve' | 'key_invalidated' | 'too_soon' | 'not_read' | 'changed' | 'slow_down'

export interface ApproveContext {
  /** The backend record has an approval key (pairing made one). */
  approvalKey: boolean
  /** BiometricManager.canAuthenticate(BIOMETRIC_STRONG) === 'available'. */
  class3: boolean
  /** The approval key was invalidated earlier (enrolment changed). */
  keyInvalidated: boolean
  /** When the full command became visible on this screen (ms). */
  shownAt: number
  /** The user scrolled the command box to its end (or it fits on screen). */
  readToEnd: boolean
  /** contentHash of the request as this screen rendered it. */
  shownHash: string
  now: number
  /** Approval timestamps (ms) from the fatigue log. */
  recentApprovals: readonly number[]
  /** The user went through the "Slow down" interstitial for this request. */
  slowDownAcknowledged: boolean
}

/** Why Approve is not available right now (null = it is). Deny is never gated. */
export function approveBlock(req: HeldRequest, ctx: ApproveContext): ApproveBlock | null {
  if (req.kind !== 'approval' || !req.approval) return 'not_approval'
  if (!req.approval.canOnce) return 'not_offered'
  if (!answerable(req)) return 'not_answerable'
  if (approvalTooLong(req.approval)) return 'too_long'
  if (ctx.keyInvalidated) return 'key_invalidated'
  if (!ctx.approvalKey || !ctx.class3) return 'cant_approve'
  if (ctx.now - ctx.shownAt < DWELL_MS) return 'too_soon'
  if (!ctx.readToEnd) return 'not_read'
  if (!ctx.shownHash || ctx.shownHash !== contentHash(req)) return 'changed'
  if (needsSlowDown(ctx.recentApprovals, ctx.now) && !ctx.slowDownAcknowledged) return 'slow_down'
  return null
}

export function needsSlowDown(recent: readonly number[], now: number): boolean {
  return recent.filter((t) => t > now - FATIGUE_WINDOW_MS && t <= now).length >= FATIGUE_LIMIT
}


/** H(request_id ‖ kind ‖ content hash ‖ challenge ‖ expiry), domain-separated and bound to the pairing. */
export function approvalDigest(input: { origin: string; deviceId: string; req: HeldRequest; challenge: string; expiry: number }): string {
  const line = ['hq-approval:v1', input.origin, input.deviceId, input.req.id, input.req.kind, contentHash(input.req), input.challenge, String(input.expiry)].join('\n')
  return b64urlEncode(sha256(utf8(line)))
}

export interface ApproveDeps {
  center: Pick<RequestCenter, 'approveOnceAfterGate' | 'get'>
  origin: string
  deviceId: string
  /** Class 3 BiometricPrompt over the approval key; rejects with a key-api error code. */
  sign: (digestB64url: string) => Promise<void>
  randomChallenge: () => string
  /** Record an approval in the fatigue log (only after delivery). */
  recordApproval: (at: number) => Promise<void> | void
}

export type ApproveResult = { ok: true; outcome: AnswerOutcome } | { ok: false; block: ApproveBlock } | { ok: false; keyError: string }

/**
 * Run the gate and, only if every step passes, deliver `once`. Called from the hold-to-confirm's
 * completion: never from a tap, a notification or a deep link.
 */
export async function approveOnce(id: string, ctx: ApproveContext, deps: ApproveDeps): Promise<ApproveResult> {
  const req = deps.center.get(id)
  if (!req) return { ok: false, block: 'not_answerable' }
  const block = approveBlock(req, ctx)
  if (block) return { ok: false, block }
  const expiry = Math.floor(ctx.now / 1000) + SIGNATURE_TTL_S
  try {
    await deps.sign(approvalDigest({ origin: deps.origin, deviceId: deps.deviceId, req, challenge: deps.randomChallenge(), expiry }))
  } catch (error) {
    return { ok: false, keyError: keyErrorCode(error) }
  }
  // The card may have ended (or been replayed with other content) while the prompt was up:
  // re-check before sending. approveOnceAfterGate checks the shown hash again itself.
  const after = deps.center.get(id)
  if (!after || !answerable(after)) return { ok: true, outcome: after?.state === 'superseded' ? 'superseded' : 'refused' }
  if (contentHash(after) !== ctx.shownHash) return { ok: true, outcome: 'refused' }
  const outcome = await deps.center.approveOnceAfterGate(id, ctx.shownHash)
  if (outcome === 'delivered') await deps.recordApproval(ctx.now)
  return { ok: true, outcome }
}
