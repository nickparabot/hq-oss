/**
 * Relay voice (PRD AC-31..AC-34, feasibility §5). The phone records and plays; the backend
 * transcribes and speaks with its own provider. No provider key ever reaches the phone, and the
 * app never calls /api/audio/voice-config (AC-34; scripts/guardrails.mjs fails CI if it does).
 *
 *  - Dictation: expo-audio records AAC/m4a (mono, 16 kHz). The recording goes to
 *    POST /api/audio/transcribe; the transcript lands in the composer for review and is never
 *    sent by itself (AC-31). Recording stops when HQ leaves the foreground (AC-33).
 *  - Read aloud: POST /api/audio/speak, played with other audio ducked, Stop always one tap
 *    (AC-32). Playback stops when HQ leaves the foreground (AC-33; locked-screen playback needs a
 *    media foreground service, which G6 bans).
 */
import { AudioQuality, IOSOutputFormat, createAudioPlayer, requestRecordingPermissionsAsync, setAudioModeAsync, useAudioRecorder, type AudioPlayer, type RecordingOptions } from 'expo-audio'
import { File, Paths } from 'expo-file-system'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { AppState } from 'react-native'

import { MAX_RECORDING_BYTES, type DeviceClient } from '../backends/client'
import { createLogger } from '../log'
import { PermissionNeeded } from '../ui/permission'
import { speakableText } from './text'

const log = createLogger('voice')

/** Dictation stops by itself after this long (≈ 4 MB at 48 kbps, far under the 25 MiB cap). */
export const MAX_DICTATION_MS = 10 * 60 * 1000
export const RECORDING_MIME = 'audio/m4a'

export const DICTATION_OPTIONS: RecordingOptions = {
  extension: '.m4a',
  sampleRate: 16000,
  numberOfChannels: 1,
  bitRate: 48000,
  android: { outputFormat: 'mpeg4', audioEncoder: 'aac', maxFileSize: MAX_RECORDING_BYTES },
  ios: { outputFormat: IOSOutputFormat.MPEG4AAC, audioQuality: AudioQuality.MEDIUM },
  web: { mimeType: 'audio/webm', bitsPerSecond: 48000 }
}

export type DictationState = 'idle' | 'recording' | 'transcribing'

export interface Dictation {
  state: DictationState
  elapsedMs: number
  /** Starts recording; asks for the microphone the first time (AC-78). Throws PermissionNeeded. */
  start(): Promise<void>
  /** Stops and transcribes. */
  stop(): Promise<void>
  /** Stops and throws the recording away. */
  cancel(): Promise<void>
}

function deleteQuietly(uri: string | null | undefined): void {
  if (!uri) return
  try {
    const f = new File(uri)
    if (f.exists) f.delete()
  } catch {
    // gone
  }
}

/**
 * Hold-to-talk or tap-to-toggle dictation for one chat. `onTranscript` gets the text (possibly
 * empty: the backend heard nothing); `onError` gets a message to show.
 */
export function useDictation(opts: { client: () => DeviceClient; profile: string; onTranscript: (text: string) => void; onError: (message: string) => void }): Dictation {
  const recorder = useAudioRecorder(DICTATION_OPTIONS)
  const [state, setState] = useState<DictationState>('idle')
  const [elapsedMs, setElapsed] = useState(0)
  const startedAt = useRef(0)
  const stateRef = useRef<DictationState>('idle')
  const cb = useRef(opts)
  useEffect(() => {
    cb.current = opts
  })

  const set = (s: DictationState) => {
    stateRef.current = s
    setState(s)
  }

  const finish = useCallback(
    async (keep: boolean) => {
      if (stateRef.current !== 'recording') return
      set(keep ? 'transcribing' : 'idle')
      let uri: string | null = null
      try {
        await recorder.stop()
        uri = recorder.uri
      } catch {
        log.warn('recorder stop failed')
      }
      await setAudioModeAsync({ allowsRecording: false }).catch(() => undefined)
      if (!keep || !uri) {
        deleteQuietly(uri)
        set('idle')
        return
      }
      try {
        const f = new File(uri)
        if (!f.exists || f.size === 0) throw new Error('empty recording')
        if (f.size > MAX_RECORDING_BYTES) throw new Error('recording too large')
        const text = await cb.current.client().transcribe(await f.base64(), RECORDING_MIME, cb.current.profile)
        cb.current.onTranscript(text)
      } catch (error) {
        const status = (error as { status?: number } | null)?.status
        cb.current.onError(
          status === 400 || status === 500
            ? "The backend couldn't transcribe that. Is speech-to-text set up on it?"
            : status === 413
              ? 'That recording is too long for the backend.'
              : `Couldn't transcribe: ${error instanceof Error ? error.message : 'unknown error'}`
        )
      } finally {
        deleteQuietly(uri)
        set('idle')
      }
    },
    [recorder]
  )

  const start = useCallback(async () => {
    if (stateRef.current !== 'idle') return
    const perm = await requestRecordingPermissionsAsync()
    if (!perm.granted) throw new PermissionNeeded('microphone', perm.canAskAgain)
    await speech.stop()
    await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true, shouldPlayInBackground: false, interruptionMode: 'doNotMix' })
    await recorder.prepareToRecordAsync()
    recorder.record()
    startedAt.current = Date.now()
    setElapsed(0)
    set('recording')
  }, [recorder])

  // Timer and the hard stop at MAX_DICTATION_MS.
  useEffect(() => {
    if (state !== 'recording') return
    const h = setInterval(() => {
      const ms = Date.now() - startedAt.current
      setElapsed(ms)
      if (ms >= MAX_DICTATION_MS) void finish(true)
    }, 250)
    return () => clearInterval(h)
  }, [state, finish])

  // AC-33: leaving the foreground stops the recording (and transcribes what was said).
  useEffect(() => {
    const sub = AppState.addEventListener('change', (s) => {
      if (s !== 'active' && stateRef.current === 'recording') void finish(true)
    })
    return () => sub.remove()
  }, [finish])

  // Leaving the chat throws an unfinished recording away.
  useEffect(
    () => () => {
      if (stateRef.current === 'recording') void finish(false)
    },
    [finish]
  )

  return { state, elapsedMs, start, stop: () => finish(true), cancel: () => finish(false) }
}

// ── read aloud ───────────────────────────────────────────────────────────────

export type SpeechState = 'idle' | 'loading' | 'playing'

class SpeechPlayer {
  private player: AudioPlayer | null = null
  private file: File | null = null
  private status: SpeechState = 'idle'
  private token = 0
  private readonly listeners = new Set<() => void>()

  get state(): SpeechState {
    return this.status
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private set(s: SpeechState): void {
    this.status = s
    for (const fn of this.listeners) fn()
  }

  /** Speak `markdown` through the backend. A newer call or stop() cancels this one. */
  async speak(client: DeviceClient, profile: string, markdown: string): Promise<void> {
    const text = speakableText(markdown)
    if (!text) return
    await this.stop()
    const my = ++this.token
    this.set('loading')
    try {
      const audio = await client.speak(text, profile)
      if (my !== this.token) return
      const ext = audio.mime === 'audio/mpeg' ? 'mp3' : audio.mime === 'audio/ogg' ? 'ogg' : audio.mime === 'audio/wav' ? 'wav' : 'flac'
      const file = new File(Paths.cache, `hq-speech-${my}.${ext}`)
      file.write(audio.base64, { encoding: 'base64' })
      if (my !== this.token) {
        deleteQuietly(file.uri)
        return
      }
      // AC-32: duck other audio; nothing plays in the background (AC-33, G6).
      await setAudioModeAsync({ playsInSilentMode: true, shouldPlayInBackground: false, interruptionMode: 'duckOthers', allowsRecording: false })
      const player = createAudioPlayer({ uri: file.uri })
      this.player = player
      this.file = file
      player.addListener('playbackStatusUpdate', (s) => {
        if (s.didJustFinish && this.player === player) void this.stop()
      })
      player.play()
      this.set('playing')
    } catch (error) {
      if (my === this.token) this.set('idle')
      throw error
    }
  }

  /** One tap, always (AC-32). Safe to call at any time. */
  async stop(): Promise<void> {
    this.token += 1
    const player = this.player
    const file = this.file
    this.player = null
    this.file = null
    if (player) {
      try {
        player.pause()
        player.remove()
      } catch {
        // already released
      }
    }
    if (file) deleteQuietly(file.uri)
    if (this.status !== 'idle') this.set('idle')
  }
}

export const speech = new SpeechPlayer()

// AC-33: playback stops when HQ leaves the foreground.
AppState.addEventListener('change', (s) => {
  if (s !== 'active') void speech.stop()
})

export function useSpeechState(): SpeechState {
  return useSyncExternalStore(
    (fn) => speech.subscribe(fn),
    () => speech.state
  )
}
