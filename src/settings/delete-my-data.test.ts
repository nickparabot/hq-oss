/**
 * Play User Data policy (in-app deletion): Settings > Privacy > "Delete my data" removes every
 * backend, then opens the account-deletion page. These are the pure rules; delete-my-data-device
 * .test.tsx covers the real revoke/wipe wiring.
 */
import { ACCOUNT_DELETION_URL, deleteMyData, deleteMyDataMessage, type DeleteMyDataDeps, type DeleteMyDataResult } from './delete-my-data'
import type { BackendRecord } from '../backends/store'

function record(id: string, over: Partial<BackendRecord> = {}): BackendRecord {
  return {
    id,
    origin: 'https://hq-dev.ourhost.example',
    deviceId: `d_${id}`,
    label: id,
    name: id,
    profile: '',
    status: 'active',
    pairedAt: 1,
    fingerprint: 'a:b:c:d',
    securityLevel: 'tee',
    approvalKey: true,
    ...over
  }
}

function deps(records: BackendRecord[], over: Partial<DeleteMyDataDeps> = {}): DeleteMyDataDeps & { remove: jest.Mock; openAccountPage: jest.Mock } {
  return {
    list: jest.fn(async () => records),
    remove: jest.fn(async () => ({ revoked: true })),
    openAccountPage: jest.fn(async () => true),
    ...over
  } as DeleteMyDataDeps & { remove: jest.Mock; openAccountPage: jest.Mock }
}

describe('Delete my data', () => {
  it('opens the published account-deletion page, and that URL is the one Legal names', async () => {
    const d = deps([])
    await deleteMyData(d)
    expect(ACCOUNT_DELETION_URL).toBe('https://kudapara.com/hq/account-deletion')
    expect(d.openAccountPage).toHaveBeenCalledWith('https://kudapara.com/hq/account-deletion')
  })

  it('with nothing paired it still opens the page (the account half is the point)', async () => {
    const d = deps([])
    const result = await deleteMyData(d)
    expect(d.remove).not.toHaveBeenCalled()
    expect(result).toMatchObject({ paired: 0, removed: 0, unrevoked: 0, accountPageOpened: true })
  })

  it('removes every paired backend, revoked ones included, and opens the page afterwards', async () => {
    const order: string[] = []
    const d = deps([record('a'), record('b', { status: 'revoked' })], {
      remove: jest.fn(async (r: BackendRecord) => {
        order.push(`remove:${r.id}`)
        return { revoked: true }
      }),
      openAccountPage: jest.fn(async () => {
        order.push('open')
        return true
      })
    })
    const result = await deleteMyData(d)
    expect(order).toEqual(['remove:a', 'remove:b', 'open'])
    expect(result).toMatchObject({ paired: 2, removed: 2, unrevoked: 0, accountPageOpened: true })
  })

  it('one unreachable backend does not stop the rest, and is reported as unrevoked', async () => {
    const d = deps([record('a'), record('b'), record('c')], {
      remove: jest.fn(async (r: BackendRecord) => ({ revoked: r.id !== 'b' }))
    })
    const result = await deleteMyData(d)
    expect(d.remove).toHaveBeenCalledTimes(3)
    expect(result).toMatchObject({ paired: 3, removed: 3, unrevoked: 1, accountPageOpened: true })
  })

  it('a backend whose wipe throws is skipped, and the page still opens', async () => {
    const d = deps([record('a'), record('b')], {
      remove: jest.fn(async (r: BackendRecord) => {
        if (r.id === 'a') throw new Error('keystore gone')
        return { revoked: true }
      })
    })
    const result = await deleteMyData(d)
    expect(result).toMatchObject({ paired: 2, removed: 1, unrevoked: 0, accountPageOpened: true })
  })

  it('a listing failure is reported as unknown, not as none: listFailed is set and the page still opens', async () => {
    const d = deps([], { list: jest.fn(async () => Promise.reject(new Error('secure store unavailable'))) })
    const result = await deleteMyData(d)
    expect(result).toMatchObject({ paired: 0, removed: 0, listFailed: true, accountPageOpened: true })
  })

  it('reports how many backends it has handled, for the row progress line', async () => {
    const d = deps([record('a'), record('b')])
    const seen: { done: number; total: number }[] = []
    await deleteMyData(d, (p) => seen.push(p))
    expect(seen).toEqual([
      { done: 1, total: 2 },
      { done: 2, total: 2 }
    ])
  })

  it('says so when no browser took the page', async () => {
    const d = deps([record('a')], { openAccountPage: jest.fn(async () => Promise.reject(new Error('no browser'))) })
    const result = await deleteMyData(d)
    expect(result).toMatchObject({ removed: 1, accountPageOpened: false })
  })
})

describe('The line a non-engineer reads', () => {
  const result = (over: Partial<DeleteMyDataResult> = {}): DeleteMyDataResult => ({
    paired: 0,
    removed: 0,
    unrevoked: 0,
    listFailed: false,
    accountPageOpened: true,
    ...over
  })

  it('nothing paired, page open', () => {
    expect(deleteMyDataMessage(result())).toBe('Nothing was paired with this phone. The account deletion continues on the web page.')
  })

  it('everything removed, page open', () => {
    expect(deleteMyDataMessage(result({ paired: 1, removed: 1 }))).toBe('Deleted from this phone. The account deletion continues on the web page.')
  })

  it('a page that did not open is said plainly, in every outcome', () => {
    for (const r of [
      result({ accountPageOpened: false }),
      result({ paired: 2, removed: 2, accountPageOpened: false }),
      result({ paired: 2, removed: 1, accountPageOpened: false }),
      result({ listFailed: true, accountPageOpened: false })
    ]) {
      const message = deleteMyDataMessage(r)
      expect(message).toContain("The account deletion page didn't open.")
      expect(message).not.toMatch(/page is open|continues on the web page/)
    }
  })

  it('a partial wipe never claims the phone was deleted', () => {
    const message = deleteMyDataMessage(result({ paired: 2, removed: 1 }))
    expect(message).toContain('Only 1 of 2 backends were removed; some data is still on this phone. Try again.')
    expect(message).not.toContain('Deleted from this phone')
  })

  it('an unreadable list is unknown, not none', () => {
    const message = deleteMyDataMessage(result({ listFailed: true }))
    expect(message).toContain("Couldn't read this phone's backends, so nothing was removed. Try again.")
    expect(message).not.toContain('Nothing was paired')
  })

  it('an unreachable backend is named, one or many', () => {
    expect(deleteMyDataMessage(result({ paired: 2, removed: 2, unrevoked: 1 }))).toContain("one backend didn't confirm the revoke")
    expect(deleteMyDataMessage(result({ paired: 3, removed: 3, unrevoked: 2 }))).toContain("2 backends didn't confirm the revoke")
  })
})
