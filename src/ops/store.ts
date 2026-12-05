/**
 * App wiring for the Ops tab (A8): the BriefBook on the encrypted content cache, and the live
 * open-items read the decision chips resolve against (AC-55).
 */
import { clientFor } from '../backends'
import type { BackendRecord } from '../backends/store'
import { parseInbox } from '../push/wire'
import { contentCache } from '../storage/content'
import { BriefBook, type OpenItem } from './briefs'

export const briefBook = new BriefBook(contentCache)

/** The backend's open items right now, or null when it can't be reached (chips say so). */
export async function openItems(record: BackendRecord): Promise<OpenItem[] | null> {
  try {
    const parsed = parseInbox(await clientFor(record).inbox())
    return parsed ? parsed.items : null
  } catch {
    return null
  }
}
