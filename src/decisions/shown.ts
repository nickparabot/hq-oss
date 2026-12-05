/**
 * What the decision screen shows for an approval, and the hash an approval is bound to
 * (Security A4 B-3). The screen draws `shownApproval(req)`; `contentHash` covers exactly those
 * strings, so the signed digest and the client-side "is this still what you saw?" check refer to
 * the displayed text, escapes included, never to a raw string the screen could render differently.
 *
 * Type-only import from requests.ts: requests.ts imports this module at runtime.
 */
import { sha256, utf8 } from '../pairing/bytes'
import type { HeldRequest } from '../chat/requests'
import { visibleText } from '../chat/visible-text'

export interface ShownApproval {
  toolName: string
  command: string
  description: string
  /** Hidden codepoints escaped across command, reason and tool name (warning banner when > 0). */
  hidden: number
}

export function shownApproval(req: Pick<HeldRequest, 'approval'>): ShownApproval {
  const a = req.approval
  const tool = visibleText(a?.toolName ?? '')
  const command = visibleText(a?.command ?? '')
  const description = visibleText(a?.description ?? '')
  return { toolName: tool.text, command: command.text, description: description.text, hidden: tool.hidden + command.hidden + description.hidden }
}

function hex(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += b.toString(16).padStart(2, '0')
  return s
}

/** The content an approval covers: kind, session, tool, command and reason, as shown. */
export function contentHash(req: Pick<HeldRequest, 'kind' | 'sessionId' | 'approval'>): string {
  const s = shownApproval(req)
  return hex(sha256(utf8(JSON.stringify([req.kind, req.sessionId, s.toolName, s.command, s.description]))))
}
