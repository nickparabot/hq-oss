/**
 * Home's last loaded chat lists per backend, for this app run only (D8). Never written to storage.
 * The Automations screen starts from it, marked stale while the link is down (AC-C9, AC-57).
 * No imports on purpose: backends/index.ts wipes it on every removal path (SR-19).
 */
import type { ProfileSummary } from '../chat/api'
import type { HomeSession } from './model'

export interface LoadedLists {
  profiles: ProfileSummary[]
  lists: { profile: string; rows: HomeSession[] }[]
  status: Map<string, string>
  /** Epoch ms of the load. */
  at: number
}

export const lastLoaded = new Map<string, LoadedLists>()
