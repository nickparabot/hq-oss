/**
 * The chat screen's kind chip (HQ v2 chats spec A.6, AC-C11): an Automation chat shows one line
 * under its header ("Webhook run"); a Conversation shows nothing. Every chat action stays the same.
 *
 * The source comes from what Home's lists carried this app run (chat-marks.ts, memory only). A
 * chat opened before Home loaded (a push, Needs you) reads its profile's `session.list` once,
 * an existing call. A session that list doesn't carry (a Bot Chat, which is hidden) gets no chip:
 * not found is not "empty source".
 */
import { useEffect, useState } from 'react'

import { listSessions, type Rpc } from '../chat/api'
import { kindChip } from './chat-kind'
import { chatMarks } from './chat-marks'

const asked = new Set<string>()

export function useKindChip(backendId: string, rpc: Rpc, isOpen: boolean, profile: string, storedId: string | null): string {
  const [, bump] = useState(0)
  const known = storedId ? chatMarks.sourceOf(backendId, storedId) : { found: false }
  const key = `${backendId}\n${profile}\n${storedId ?? ''}`
  useEffect(() => {
    if (!storedId || known.found || !isOpen || asked.has(key)) return
    asked.add(key)
    let live = true
    listSessions(rpc, profile)
      .then((rows) => {
        chatMarks.rememberSources(backendId, rows)
        if (live) bump((n) => n + 1)
      })
      .catch(() => asked.delete(key))
    return () => {
      live = false
    }
  }, [backendId, rpc, isOpen, profile, storedId, known.found, key])
  return known.found ? kindChip(known.source) : ''
}
