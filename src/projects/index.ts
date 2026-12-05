/**
 * D9 app wiring for HQ Projects: the shared store on the encrypted content cache and the device
 * client. Screens import `projectsStore` and the hooks from here; store.ts and model.ts stay pure
 * enough to test with fakes.
 */
import { clientFor, deviceKeys, onBackendWiped } from '../backends'
import { contentCache } from '../storage/content'
import { projectsStore } from './store'

projectsStore.configure({
  api: (record) => clientFor(record),
  cache: contentCache,
  // RC-C3: a fresh 24-character url-safe reference per create; a retry of the same call reuses it
  // only inside the store's own create (one call, one reference).
  clientRef: () => deviceKeys.randomBytes(18).replace(/[^A-Za-z0-9_-]/g, '').padEnd(16, '0').slice(0, 32)
})

// AC-P23 / AC-65: the cache files go with contentCache.wipe(backendId); the in-memory copy here.
onBackendWiped((id) => projectsStore.forget(id))

export { projectsStore, useProjectsState, ProjectError, type ProjectsState } from './store'
export * from './model'
