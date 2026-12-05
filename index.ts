// App entry. The push task must be defined at module scope before Expo Router starts, so a data
// message that wakes a closed app (headless) finds it (src/push/background.ts).
import './src/push/background'
import 'expo-router/entry'
