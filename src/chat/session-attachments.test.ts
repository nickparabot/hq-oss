/**
 * @jest-environment node
 *
 * ChatSession.sendWithAttachments (AC-35/36/38): upload first, prompt second; any failure sends
 * nothing and detaches what was queued, so Retry doesn't attach twice.
 */
import type { Attachment, AttachIo } from '../attachments/attachments'
import type { ChatEvent, UserItem } from './transcript'
import { ChatSession, type ChatTransport } from './session'

type Handler = (params: Record<string, unknown>) => unknown

function transport(handlers: Record<string, Handler>) {
  const calls: [string, Record<string, unknown>][] = []
  const t: ChatTransport & { calls: typeof calls } = {
    calls,
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push([method, params])
      const h = handlers[method]
      if (!h) throw new Error(`unexpected ${method}`)
      return (await h(params)) as T
    },
    onAny: (_h: (e: ChatEvent) => void) => () => undefined,
    onReady: (_h: () => void) => () => undefined,
    sessionReplayBarrier: () => undefined
  }
  return t
}

const base: Record<string, Handler> = {
  'session.create': () => ({ session_id: 'live-1', stored_session_id: 'stored-1', info: {} }),
  'prompt.submit': () => ({ status: 'ok' }),
  'image.attach_bytes': () => ({ attached: true, path: '/gw/i.jpg', text: '[image]' }),
  'file.attach': () => ({ attached: true, ref_text: '@file:up/n.txt' }),
  'image.detach': () => ({})
}

const io: AttachIo = { sizeOf: async () => 4, readBase64: async () => Buffer.from('data').toString('base64') }
const a = (id: string, kind: Attachment['kind'], name: string): Attachment => ({ id, kind, name, mime: 'application/octet-stream', size: 4, uri: 'file:///c/x', status: 'ready' })

describe('ChatSession.sendWithAttachments', () => {
  it('uploads each attachment, then submits one prompt with the refs', async () => {
    const t = transport(base)
    const s = new ChatSession(t, { profile: 'work' })
    const statuses: string[] = []
    const r = await s.sendWithAttachments('look', [a('1', 'image', 'cat.jpg'), a('2', 'file', 'n.txt')], { io, onStatus: (id, st) => statuses.push(`${id}:${st}`) })
    expect(r).toEqual({ ok: true })
    expect(t.calls.map((c) => c[0])).toEqual(['session.create', 'image.attach_bytes', 'file.attach', 'prompt.submit'])
    expect(t.calls[3][1]).toMatchObject({ session_id: 'live-1', text: 'look\n\n[image]\n@file:up/n.txt' })
    expect(statuses).toEqual(['1:uploading', '1:done', '2:uploading', '2:done'])
    const user = s.current.transcript.items.find((i) => i.kind === 'user') as UserItem
    expect(user.text).toBe('look\n\nImage: cat.jpg\nFile: n.txt')
    expect(user.text).not.toContain('/gw/')
  })

  it('a failed upload sends nothing and detaches already-queued images', async () => {
    const t = transport({ ...base, 'file.attach': () => Promise.reject(Object.assign(new Error('x'), { code: 4017 })) })
    const s = new ChatSession(t, { profile: '' })
    const onStatus = jest.fn()
    const r = await s.sendWithAttachments('hi', [a('1', 'image', 'cat.jpg'), a('2', 'file', 'n.txt')], { io, onStatus })
    expect(r).toEqual({ ok: false, failedId: '2', message: "The backend couldn't read this file." })
    expect(onStatus).toHaveBeenLastCalledWith('2', 'failed', "The backend couldn't read this file.")
    const ms = t.calls.map((c) => c[0])
    expect(ms).not.toContain('prompt.submit')
    expect(t.calls.find((c) => c[0] === 'image.detach')?.[1]).toEqual({ session_id: 'live-1', path: '/gw/i.jpg' })
    expect(s.current.transcript.items.filter((i) => i.kind === 'user')).toHaveLength(0)
  })

  it('a failed prompt.submit detaches the queued images too', async () => {
    const t = transport({ ...base, 'prompt.submit': () => Promise.reject(new Error('down')) })
    const s = new ChatSession(t, { profile: '' })
    const r = await s.sendWithAttachments('hi', [a('1', 'image', 'cat.jpg')], { io, onStatus: () => undefined })
    expect(r.ok).toBe(false)
    expect(t.calls.map((c) => c[0])).toContain('image.detach')
  })

  it('no attachments: a plain send', async () => {
    const t = transport(base)
    const s = new ChatSession(t, { profile: '' })
    expect(await s.sendWithAttachments('hi', [], { io, onStatus: () => undefined })).toEqual({ ok: true })
    expect(t.calls.map((c) => c[0])).toEqual(['session.create', 'prompt.submit'])
  })
})
