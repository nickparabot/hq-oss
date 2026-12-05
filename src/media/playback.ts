/**
 * Inline audio playback (AC-M4): one item plays at a time across every chat; starting another
 * pauses (and releases) the first; playback stops when HQ leaves the foreground (AC-33, G6).
 *
 * The player reads a short-lived plaintext copy under hq-view (SR-MC-5), handed over by `open`
 * with its `release`, which runs when the item stops, another starts, or the app backgrounds.
 *
 * Pure apart from the injected player factory (expo-audio in the app, a fake in tests).
 */

export interface PlayerLike {
  play(): void
  pause(): void
  seekTo(seconds: number): Promise<void> | void
  remove(): void
  addListener(event: 'playbackStatusUpdate', fn: (s: { currentTime?: number; duration?: number; playing?: boolean; didJustFinish?: boolean }) => void): { remove(): void }
}

export interface PlayableSource {
  uri: string
  release(): void
}

export interface AudioView {
  playing: boolean
  loading: boolean
  /** Seconds. */
  position: number
  duration: number
  error: string
}

const STOPPED: AudioView = { playing: false, loading: false, position: 0, duration: 0, error: '' }

export interface AudioDeps {
  create(uri: string): PlayerLike
  /** Audio mode: no background playback, duck others (as read-aloud). */
  prepare?(): Promise<void>
}

export class AudioCoordinator {
  private readonly d: AudioDeps
  private key: string | null = null
  private player: PlayerLike | null = null
  private source: PlayableSource | null = null
  private sub: { remove(): void } | null = null
  private view: AudioView = STOPPED
  private readonly errors = new Map<string, string>()
  private readonly listeners = new Set<() => void>()
  private token = 0
  private version = 0

  constructor(deps: AudioDeps) {
    this.d = deps
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  get snapshot(): number {
    return this.version
  }

  private emit(): void {
    this.version++
    for (const fn of [...this.listeners]) fn()
  }

  get current(): string | null {
    return this.key
  }

  viewOf(key: string): AudioView {
    if (key === this.key) return this.view
    const error = this.errors.get(key)
    return error ? { ...STOPPED, error } : STOPPED
  }

  /** Play, or pause when this item is playing, or resume when it is paused. */
  async toggle(key: string, open: () => Promise<PlayableSource>): Promise<void> {
    if (key === this.key && this.player) {
      if (this.view.playing) this.player.pause()
      else this.player.play()
      this.view = { ...this.view, playing: !this.view.playing }
      this.emit()
      return
    }
    this.stop()
    const my = ++this.token
    this.key = key
    this.errors.delete(key)
    this.view = { ...STOPPED, loading: true }
    this.emit()
    let source: PlayableSource | null = null
    try {
      source = await open()
      if (my !== this.token) {
        source.release()
        return
      }
      await this.d.prepare?.()
      if (my !== this.token) {
        source.release()
        return
      }
      const player = this.d.create(source.uri)
      this.player = player
      this.source = source
      this.sub = player.addListener('playbackStatusUpdate', (s) => {
        if (this.player !== player) return
        if (s.didJustFinish) {
          this.stop()
          return
        }
        this.view = {
          playing: s.playing ?? this.view.playing,
          loading: false,
          position: Number.isFinite(s.currentTime) ? (s.currentTime as number) : this.view.position,
          duration: Number.isFinite(s.duration) && (s.duration as number) > 0 ? (s.duration as number) : this.view.duration,
          error: ''
        }
        this.emit()
      })
      player.play()
      this.view = { ...this.view, playing: true, loading: false }
      this.emit()
    } catch {
      source?.release()
      if (my !== this.token) return
      this.release()
      const message = "Couldn't play this file."
      this.key = null
      this.errors.set(key, message)
      this.view = STOPPED
      this.emit()
    }
  }

  /** Seek within the playing item (scrub bar, and its accessibility actions). */
  seek(key: string, seconds: number): void {
    if (key !== this.key || !this.player) return
    const to = Math.max(0, Math.min(this.view.duration || seconds, seconds))
    void Promise.resolve(this.player.seekTo(to)).catch(() => undefined)
    this.view = { ...this.view, position: to }
    this.emit()
  }

  /** Stop and release whatever plays (another item, background, chat closed). Safe any time. */
  stop(): void {
    this.token++
    const had = this.key !== null
    this.release()
    this.key = null
    this.view = STOPPED
    if (had) this.emit()
  }

  /** Stop only if `key` is the one playing (its tile unmounted). */
  stopIf(key: string): void {
    if (this.key === key) this.stop()
  }

  private release(): void {
    const { player, source, sub } = this
    this.player = null
    this.source = null
    this.sub = null
    try {
      sub?.remove()
    } catch {
      // gone
    }
    if (player) {
      try {
        player.pause()
        player.remove()
      } catch {
        // already released
      }
    }
    source?.release()
  }
}

/** "1:05", "12:40", "1:02:03". */
export function clockText(seconds: number): string {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}
