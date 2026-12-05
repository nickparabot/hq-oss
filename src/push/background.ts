/**
 * Module-scope definition of the push task (expo-task-manager needs it before the app renders,
 * and a closed app is started headless with only this bundle's entry). Imported first by index.ts.
 */
import { pushTransport } from '../platform/push'
import { BACKGROUND_TASK, handlePushPayload } from './runtime'

pushTransport.defineBackgroundHandler(BACKGROUND_TASK, async (payload) => {
  await handlePushPayload(payload, 'task')
})

// A6.1: register at module scope too (the expo-notifications 58 pattern), not only once a screen
// has opened. The registration persists in expo-task-manager, so a headless start after a
// reboot or an app update finds the task without HQ being opened first. Idempotent.
pushTransport.registerBackgroundHandler(BACKGROUND_TASK).catch(() => undefined)
