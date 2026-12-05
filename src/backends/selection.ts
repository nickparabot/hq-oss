/**
 * Which backend Chats, Board and the Inbox header show (PRD 4: one switcher at the top of each).
 * Remembered on this phone (an id only, no data) so the app reopens where you left it.
 *
 * Pure: the key-value store is injected.
 */
import type { KeyValueStore } from './store'

export const SELECTED_KEY = 'hq.backends.selected.v1'
const ID = /^[A-Za-z0-9_-]{1,64}$/

export class Selection {
  private readonly kv: KeyValueStore
  private id = ''
  private loaded = false
  private readonly listeners = new Set<() => void>()
  constructor(kv: KeyValueStore) {
    this.kv = kv
  }

  current(): string {
    return this.id
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  async load(): Promise<string> {
    if (this.loaded) return this.id
    try {
      const v = await this.kv.getItemAsync(SELECTED_KEY)
      // A set() that raced the read wins.
      if (!this.loaded && v && ID.test(v)) this.id = v
    } catch {
      // Nothing remembered.
    }
    this.loaded = true
    return this.id
  }

  /** The selected id if it is still usable, else the first usable one (and remember that). */
  resolve(usable: readonly { id: string }[]): string {
    const ok = usable.some((b) => b.id === this.id)
    if (!ok) this.set(usable[0]?.id ?? '')
    return this.id
  }

  set(id: string): void {
    this.loaded = true
    if (id === this.id) return
    this.id = id
    for (const fn of this.listeners) fn()
    const write = id ? this.kv.setItemAsync(SELECTED_KEY, id) : this.kv.deleteItemAsync(SELECTED_KEY)
    write.catch(() => undefined)
  }

  /** The backend is gone: if it was selected, select nothing (the screens pick the next). */
  wipe(id: string): void {
    if (this.id === id) this.set('')
  }
}
