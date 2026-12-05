/**
 * D8 AC-C11: an Automation chat shows a one-line kind chip ("Webhook run"); a Conversation shows
 * none; a chat opened before Home loaded (push, Needs you) reads its profile's list once.
 */
import { act, renderHook } from '@testing-library/react-native'

import type { Rpc } from '../chat/api'
import { chatMarks } from './chat-marks'
import { useKindChip } from './use-kind-chip'

jest.mock('expo-secure-store', () => ({ getItemAsync: async () => null, setItemAsync: async () => undefined, deleteItemAsync: async () => undefined }))

const rpcWith = (sessions: unknown[]) => {
  const request = jest.fn(async () => ({ sessions }))
  return { rpc: { request } as unknown as Rpc, request }
}

describe('useKindChip (AC-C11)', () => {
  it('names the run from a source Home already carried; no extra call', async () => {
    chatMarks.rememberSources('b-chip-1', [
      { id: 'w', source: 'webhook' },
      { id: 'h', source: 'hq' },
      { id: 'e', source: '' }
    ])
    const { rpc, request } = rpcWith([])
    expect((await renderHook(() => useKindChip('b-chip-1', rpc, true, 'nick', 'w'))).result.current).toBe('Webhook run')
    expect((await renderHook(() => useKindChip('b-chip-1', rpc, true, 'nick', 'h'))).result.current).toBe('')
    expect((await renderHook(() => useKindChip('b-chip-1', rpc, true, 'nick', 'e'))).result.current).toBe('Other run')
    expect(request).not.toHaveBeenCalled()
  })

  it('a chat opened from a push reads the profile list once, then shows the chip', async () => {
    const { rpc, request } = rpcWith([{ id: 'k', source: 'kanban', started_at: 1 }])
    const { result } = await renderHook(() => useKindChip('b-chip-2', rpc, true, 'linus', 'k'))
    await act(async () => undefined)
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('session.list', { limit: 200, profile: 'linus' })
    expect(result.current).toBe('Kanban run')
  })

  it('a new chat (no stored id) or an offline link asks nothing and shows nothing', async () => {
    const { rpc, request } = rpcWith([])
    expect((await renderHook(() => useKindChip('b-chip-3', rpc, true, 'nick', null))).result.current).toBe('')
    expect((await renderHook(() => useKindChip('b-chip-3', rpc, false, 'nick', 'x'))).result.current).toBe('')
    await act(async () => undefined)
    expect(request).not.toHaveBeenCalled()
  })
})
