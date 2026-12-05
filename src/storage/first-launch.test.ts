import { METRICS_KEY } from '../metrics/dogfood'
import { APP_LOCK_KEY } from '../settings/app-lock'
import { clearSecureStoreOnFirstLaunch, SECURE_KEYS } from './first-launch'
import { CONTENT_KEY_NAME } from './vault'

function fakes(markerExists: boolean, failOn?: string) {
  const deleted: string[] = []
  let created = false
  const store = {
    deleteItemAsync: async (key: string) => {
      if (key === failOn) throw new Error('keychain unavailable')
      deleted.push(key)
    }
  }
  const marker = { exists: () => markerExists || created, create: () => (created = true) }
  return { store, marker, deleted, wasCreated: () => created }
}

describe('clearSecureStoreOnFirstLaunch (G10)', () => {
  it('wipes every declared key and writes the marker on first launch', async () => {
    const f = fakes(false)
    await expect(clearSecureStoreOnFirstLaunch(f.store, f.marker)).resolves.toBe(true)
    expect(f.deleted).toEqual([...SECURE_KEYS])
    expect(f.wasCreated()).toBe(true)
  })

  it('does nothing when the install marker exists', async () => {
    const f = fakes(true)
    await expect(clearSecureStoreOnFirstLaunch(f.store, f.marker)).resolves.toBe(false)
    expect(f.deleted).toEqual([])
  })

  it('does not write the marker if the wipe fails, so the next launch retries', async () => {
    const f = fakes(false, SECURE_KEYS[1])
    await expect(clearSecureStoreOnFirstLaunch(f.store, f.marker)).rejects.toThrow('keychain unavailable')
    expect(f.wasCreated()).toBe(false)
  })

  it('is idempotent across launches', async () => {
    const f = fakes(false)
    await clearSecureStoreOnFirstLaunch(f.store, f.marker)
    await expect(clearSecureStoreOnFirstLaunch(f.store, f.marker)).resolves.toBe(false)
    expect(f.deleted).toHaveLength(SECURE_KEYS.length)
  })

  it('declares the content key, the app lock and the dogfood counters (Anton A8 N-5)', () => {
    for (const key of [CONTENT_KEY_NAME, APP_LOCK_KEY, METRICS_KEY]) expect(SECURE_KEYS).toContain(key)
    expect([CONTENT_KEY_NAME, APP_LOCK_KEY, METRICS_KEY]).toEqual(['hq.cache.key.v1', 'hq.settings.appLock.v1', 'hq.metrics.dogfood.v1'])
  })
})
