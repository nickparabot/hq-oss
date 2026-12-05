/** AC-32 "Read replies aloud": the app's instance (per device, off by default). */
import * as SecureStore from 'expo-secure-store'

import { createReadAloudSetting } from '../settings/read-aloud'

export const readAloudSetting = createReadAloudSetting(SecureStore)
