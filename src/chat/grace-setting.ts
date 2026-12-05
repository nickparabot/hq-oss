/** R-BG-1 "Stay connected after leaving HQ": the app's instance (per device, default 2 minutes). */
import * as SecureStore from 'expo-secure-store'

import { createBackgroundGraceSetting } from '../settings/background-grace'

export const backgroundGraceSetting = createBackgroundGraceSetting(SecureStore)
