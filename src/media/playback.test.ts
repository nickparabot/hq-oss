/**
 * AC-M4 inline audio: one item at a time, the hq-view copy released on every stop, seek bounds.
 */
import { AudioCoordinator, clockText, type PlayerLike } from './playback'

function fakes() {
  const players: (PlayerLike & { uri: string; playing: boolean; removed: boolean; emit: (s: object) => void; seeks: number[] })[] = []
  const create = (uri: string) => {
    let fn: ((s: object) => void) | null = null
    const p = {
      uri,
      playing: false,
      removed: false,
      seeks: [] as number[],
      play() {
        p.playing = true
      },
      pause() {
        p.playing = false
      },
      seekTo(s: number) {
        p.seeks.push(s)
      },
      remove() {
        p.removed = true
      },
      addListener(_e: string, f: (s: object) => void) {
        fn = f
        return { remove: () => (fn = null) }
      },
      emit: (s: object) => fn?.(s)
    }
    players.push(p)
    return p
  }
  const released: string[] = []
  const source = (uri: string) => async () => ({ uri, release: () => released.push(uri) })
  return { players, create, released, source }
}

describe('AudioCoordinator (AC-M4)', () => {
  it('plays, pauses and resumes one item; another item stops and releases the first', async () => {
    const f = fakes()
    const a = new AudioCoordinator({ create: f.create })
    await a.toggle('a', f.source('file:///cache/hq-view/1/file.mp3'))
    expect(a.current).toBe('a')
    expect(a.viewOf('a').playing).toBe(true)
    await a.toggle('a', f.source('unused'))
    expect(a.viewOf('a').playing).toBe(false)
    expect(f.players[0].playing).toBe(false)
    await a.toggle('a', f.source('unused'))
    expect(f.players[0].playing).toBe(true)
    await a.toggle('b', f.source('file:///cache/hq-view/2/file.ogg'))
    expect(f.players[0]).toMatchObject({ playing: false, removed: true })
    expect(f.released).toEqual(['file:///cache/hq-view/1/file.mp3'])
    expect(a.current).toBe('b')
    expect(a.viewOf('a').playing).toBe(false)
  })

  it('status updates set position and duration; finishing stops and releases', async () => {
    const f = fakes()
    const a = new AudioCoordinator({ create: f.create })
    await a.toggle('a', f.source('u1'))
    f.players[0].emit({ currentTime: 12.4, duration: 65, playing: true })
    expect(a.viewOf('a')).toMatchObject({ position: 12.4, duration: 65, playing: true })
    a.seek('a', 500)
    expect(f.players[0].seeks).toEqual([65])
    a.seek('a', -3)
    expect(f.players[0].seeks.at(-1)).toBe(0)
    f.players[0].emit({ didJustFinish: true })
    expect(a.current).toBeNull()
    expect(f.released).toEqual(['u1'])
  })

  it('stop (app background) and stopIf (bar unmounted) release; a failed open shows an error', async () => {
    const f = fakes()
    const a = new AudioCoordinator({ create: f.create })
    await a.toggle('a', f.source('u1'))
    a.stopIf('other')
    expect(a.current).toBe('a')
    a.stop()
    expect(f.players[0].removed).toBe(true)
    expect(f.released).toEqual(['u1'])
    await a.toggle('b', async () => Promise.reject(new Error('not on this phone')))
    expect(a.current).toBeNull()
    expect(a.viewOf('b').error).toBe("Couldn't play this file.")
  })

  it('a newer toggle wins over a slow open, whose copy is released unplayed', async () => {
    const f = fakes()
    const a = new AudioCoordinator({ create: f.create })
    let release!: () => void
    const slow = a.toggle('a', () => new Promise((r) => (release = () => r({ uri: 'slow', release: () => f.released.push('slow') }))))
    await a.toggle('b', f.source('fast'))
    release()
    await slow
    expect(a.current).toBe('b')
    expect(f.players.map((p) => p.uri)).toEqual(['fast'])
    expect(f.released).toEqual(['slow'])
  })

  it('clock text', () => {
    expect([clockText(0), clockText(65), clockText(760), clockText(3723), clockText(NaN)]).toEqual(['0:00', '1:05', '12:40', '1:02:03', '0:00'])
  })
})
