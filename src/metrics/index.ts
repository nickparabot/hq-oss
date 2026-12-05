/** The app's dogfood counters (src/metrics/dogfood.ts), in expo-secure-store. Local only (AC-62). */
import * as SecureStore from 'expo-secure-store'

import { DogfoodMetrics } from './dogfood'

export const metrics = new DogfoodMetrics(SecureStore)
