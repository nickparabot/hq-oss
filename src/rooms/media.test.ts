/** AC-RM9 (RC-9): a room event is text only — no link, no preview, no media request. */
import { roomLineText, roomMediaRefs } from './media'

const ev = (payload: Record<string, unknown>) => ({ payload })

describe('roomLineText', () => {
  it('returns the message text and nothing that could be fetched', () => {
    const body = roomLineText(ev({ text: 'hello room' }))
    expect(body).toEqual({ text: 'hello room', hasMediaRef: false })
  })

  it('keeps a MEDIA: tag as plain characters and flags it (never a link)', () => {
    const body = roomLineText(ev({ text: 'here MEDIA:/tmp/secret.png ok' }))
    expect(body.text).toBe('here MEDIA:/tmp/secret.png ok')
    expect(body.hasMediaRef).toBe(true)
  })

  it('flags an attachments array without reading it', () => {
    const body = roomLineText(ev({ text: 'see attached', attachments: [{ id: 'a1' }] }))
    expect(body.hasMediaRef).toBe(true)
  })

  it('reads a streamed delta as the body', () => {
    expect(roomLineText(ev({ delta: 'partial' })).text).toBe('partial')
  })
})

describe('roomMediaRefs', () => {
  it('is always empty, whatever the payload claims', () => {
    expect(
      roomMediaRefs(ev({ text: 'MEDIA:/tmp/x.png', attachments: [{ url: 'https://example.test/x.png' }] }))
    ).toEqual([])
  })
})