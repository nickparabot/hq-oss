/**
 * Share target JS side (AC-37, D-6): the native record is re-validated, and a share only ever
 * becomes a draft.
 */
import { parseShare, SHARE_FILE_MAX, SHARE_MAX_AGE_MS, SHARE_TEXT_MAX, shareErrorText, takePendingShare } from '../platform/share-intake'
import { claimPresentation, clearHeldShare, heldShare, holdShare, lastTarget, LAST_TARGET_KEY, mergeDraft, onShareHeld, putHandoff, rememberTarget, sharedText, takeHandoff } from './index'

const INBOX = 'file:///data/cache/share-inbox/'
const NOW = 1_800_000_000_000
const LEAF = `${'a1'.repeat(16)}.bin`
const rec = (o: Record<string, unknown>) => JSON.stringify({ v: 1, at: NOW - 1000, ...o })

describe('parseShare', () => {
  it('text: control and bidi characters stripped, capped, subject kept', () => {
    const item = parseShare(rec({ kind: 'text', text: 'hi\u202E there\u0007', subject: ' Re: \u2066x ' }), INBOX, NOW)
    expect(item).toEqual({ kind: 'text', text: 'hi there', subject: 'Re: x', truncated: false })
    const long = parseShare(rec({ kind: 'text', text: 'y'.repeat(SHARE_TEXT_MAX + 5) }), INBOX, NOW)
    expect(long).toMatchObject({ kind: 'text', truncated: true })
    expect(long?.kind === 'text' && long.text.length).toBe(SHARE_TEXT_MAX)
    expect(parseShare(rec({ kind: 'text', text: '  \u202E ' }), INBOX, NOW)).toEqual({ kind: 'error', error: 'empty', name: '' })
  })

  it('file: only a random leaf inside our share inbox', () => {
    expect(parseShare(rec({ kind: 'file', file: LEAF, name: '../x/report.pdf', mime: 'application/pdf', size: 10 }), INBOX, NOW)).toEqual({
      kind: 'file',
      uri: `${INBOX}${LEAF}`,
      name: 'report.pdf',
      mime: 'application/pdf',
      size: 10
    })
    for (const file of ['../../databases/hq.db', '/etc/passwd', 'abc.bin', `${'A1'.repeat(16)}.bin`, `${LEAF}/../x`]) {
      expect(parseShare(rec({ kind: 'file', file, name: 'a', size: 10 }), INBOX, NOW)).toBeNull()
    }
  })

  it('file: size checks', () => {
    expect(parseShare(rec({ kind: 'file', file: LEAF, name: 'a', size: 0 }), INBOX, NOW)).toEqual({ kind: 'error', error: 'empty', name: 'a' })
    expect(parseShare(rec({ kind: 'file', file: LEAF, name: 'a', size: SHARE_FILE_MAX + 1 }), INBOX, NOW)).toEqual({ kind: 'error', error: 'too_large', name: 'a' })
    expect(parseShare(rec({ kind: 'file', file: LEAF, name: 'a', size: 'big' }), INBOX, NOW)).toEqual({ kind: 'error', error: 'empty', name: 'a' })
  })

  it('rejects junk, wrong versions, stale and future records', () => {
    expect(parseShare(null, INBOX, NOW)).toBeNull()
    expect(parseShare('not json', INBOX, NOW)).toBeNull()
    expect(parseShare('"str"', INBOX, NOW)).toBeNull()
    expect(parseShare('x'.repeat(70_000), INBOX, NOW)).toBeNull()
    expect(parseShare(JSON.stringify({ v: 2, at: NOW, kind: 'text', text: 'x' }), INBOX, NOW)).toBeNull()
    expect(parseShare(JSON.stringify({ v: 1, at: NOW - SHARE_MAX_AGE_MS - 1, kind: 'text', text: 'x' }), INBOX, NOW)).toBeNull()
    expect(parseShare(JSON.stringify({ v: 1, at: NOW + 120_000, kind: 'text', text: 'x' }), INBOX, NOW)).toBeNull()
    expect(parseShare(rec({ kind: 'pair', uri: 'hq-pair:v1?...' }), INBOX, NOW)).toBeNull()
    expect(parseShare(rec({ kind: 'decision', approve: true }), INBOX, NOW)).toBeNull()
  })

  it('error records map unknown codes to unreadable', () => {
    expect(parseShare(rec({ kind: 'error', error: 'type', name: 'a.exe' }), INBOX, NOW)).toEqual({ kind: 'error', error: 'type', name: 'a.exe' })
    expect(parseShare(rec({ kind: 'error', error: 'rm -rf', name: '' }), INBOX, NOW)).toEqual({ kind: 'error', error: 'unreadable', name: '' })
  })

  it('error text for each refusal', () => {
    expect(shareErrorText({ kind: 'error', error: 'too_large', name: 'a.mp4' })).toContain('up to 50 MB')
    expect(shareErrorText({ kind: 'error', error: 'unsupported', name: '' })).toContain('one item at a time')
    expect(shareErrorText({ kind: 'error', error: 'source', name: 'x' })).toContain("can't take files shared that way")
    expect(shareErrorText({ kind: 'error', error: 'unreadable', name: '' })).toContain('what you shared')
  })

  it('no native module (iOS until I4, web, tests): nothing pending', () => {
    expect(takePendingShare()).toBeNull()
  })
})

describe('draft-only handoff', () => {
  afterEach(() => clearHeldShare())

  it('a held share is presented once; a new share replaces it', () => {
    const seen = jest.fn()
    const off = onShareHeld(seen)
    holdShare({ kind: 'text', text: 'a', subject: '', truncated: false })
    expect(claimPresentation()).toBe(true)
    expect(claimPresentation()).toBe(false)
    holdShare({ kind: 'text', text: 'b', subject: '', truncated: false })
    expect(heldShare()).toMatchObject({ text: 'b' })
    expect(claimPresentation()).toBe(true)
    expect(seen).toHaveBeenCalledTimes(2)
    off()
    clearHeldShare()
    expect(claimPresentation()).toBe(false)
  })

  it('handoff is per backend + profile and taken once', () => {
    putHandoff('b1', 'work', { text: 'hello', attachments: [] })
    expect(takeHandoff('b1', 'other')).toBeNull()
    expect(takeHandoff('b1', 'work')).toEqual({ text: 'hello', attachments: [] })
    expect(takeHandoff('b1', 'work')).toBeNull()
  })

  it('sharedText puts the subject first unless the text already carries it', () => {
    expect(sharedText('https://x.y/z', 'Article')).toBe('Article\nhttps://x.y/z')
    expect(sharedText('Article https://x.y', 'Article')).toBe('Article https://x.y')
    expect(sharedText('', 'Only subject')).toBe('Only subject')
    expect(sharedText(' t ', '')).toBe('t')
  })

  it('mergeDraft never overwrites what the user typed', () => {
    expect(mergeDraft('', 'shared', 100)).toBe('shared')
    expect(mergeDraft('my note', 'shared', 100)).toBe('my note\n\nshared')
    expect(mergeDraft('my note shared', 'shared', 100)).toBe('my note shared')
    expect(mergeDraft('my note', '', 100)).toBe('my note')
    expect(mergeDraft('abc', 'defghij', 6)).toBe('abc\n\nd')
  })

  it('last target round-trips; junk is ignored', async () => {
    const mem = new Map<string, string>()
    const store = { getItemAsync: async (k: string) => mem.get(k) ?? null, setItemAsync: async (k: string, v: string) => void mem.set(k, v), deleteItemAsync: async (k: string) => void mem.delete(k) }
    expect(await lastTarget(store)).toBeNull()
    await rememberTarget(store, { backendId: 'b1', profile: 'work' })
    expect(await lastTarget(store)).toEqual({ backendId: 'b1', profile: 'work' })
    mem.set(LAST_TARGET_KEY, '{nope')
    expect(await lastTarget(store)).toBeNull()
    mem.set(LAST_TARGET_KEY, JSON.stringify({ backendId: 1 }))
    expect(await lastTarget(store)).toBeNull()
  })
})
