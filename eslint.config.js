// ESLint flat config. Expo's rules plus the HQ guard rails:
//  - G4: Platform only under src/platform/ (see src/platform/index.ts).
//  - G9: SafeAreaView from react-native-safe-area-context, not react-native.
//  - SR-22 / AC-64: no console outside src/log/ (use createLogger; see docs/LOGGING.md).
//  - A3.1: no KeyboardAvoidingView from react-native (wrong offsets under edge-to-edge).
//  - A8 B-1: no Alert from react-native (a native dialog sits above the app lock cover); use
//    showDialog from src/ui/dialog-store.
//  - D0: expo-haptics only through src/ui/haptics.ts, Lucide only through src/ui/icon.tsx (one
//    haptic vocabulary, one icon stroke/size system, per-icon imports that keep the bundle small).
const { defineConfig } = require('eslint/config')
const expoConfig = require('eslint-config-expo/flat')

const RN_PATHS = [
  { name: 'react-native', importNames: ['Platform'], message: 'G4: platform branching lives in src/platform/ only. Import from src/platform.' },
  { name: 'react-native', importNames: ['SafeAreaView'], message: 'G9: use SafeAreaView from react-native-safe-area-context.' },
  { name: 'react-native', importNames: ['Alert'], message: 'A8 B-1: a native Alert sits above the app lock cover. Use showDialog from src/ui/dialog-store.' },
  {
    name: 'react-native',
    importNames: ['KeyboardAvoidingView'],
    message: 'A3.1: Android is edge-to-edge; use KeyboardAvoidingView / KeyboardAwareScrollView from react-native-keyboard-controller.'
  }
]
const HERMES_PATTERN = { group: ['@hermes/shared', '@hermes/shared/*'], message: 'Import Hermes code through src/hermes (the vendored facade).' }
const HAPTICS_PATTERN = { group: ['expo-haptics'], message: 'D0: haptics go through src/ui/haptics.ts (tick, selection, success, warning, error).' }
const LUCIDE_PATTERN = { group: ['lucide-react-native', 'lucide-react-native/*'], message: 'D0: icons go through <Icon name=...> from src/ui/icon.tsx.' }
const D0_PATTERNS = [HAPTICS_PATTERN, LUCIDE_PATTERN]

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ['node_modules/**', 'dist/**', 'tmp/**', 'src/hermes/shared/**', '.expo/**', 'android/**', 'ios/**', 'connector/**', 'relay/**', 'broker/**', '**/.venv/**']
  },
  {
    rules: {
      'no-console': 'error',
      'no-restricted-imports': ['error', { paths: RN_PATHS, patterns: [HERMES_PATTERN, ...D0_PATTERNS] }]
    }
  },
  {
    files: ['src/platform/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: [{ name: 'react-native', importNames: ['SafeAreaView'], message: 'G9' }] }
      ]
    }
  },
  {
    files: ['src/hermes/index.ts'],
    rules: { 'no-restricted-imports': 'off' }
  },
  {
    files: ['src/ui/haptics.ts', 'src/ui/haptics.test.ts'],
    rules: { 'no-restricted-imports': ['error', { paths: RN_PATHS, patterns: [HERMES_PATTERN, LUCIDE_PATTERN] }] }
  },
  {
    files: ['src/ui/icon.tsx'],
    rules: { 'no-restricted-imports': ['error', { paths: RN_PATHS, patterns: [HERMES_PATTERN, HAPTICS_PATTERN] }] }
  },
  {
    files: ['src/log/**', 'scripts/**', 'bin/**', '*.config.js'],
    rules: { 'no-console': 'off' }
  },
  {
    // Node-side tooling for the throwaway hq-dev backend (never bundled into the app).
    files: ['dev-backend/**'],
    languageOptions: { globals: { Buffer: 'readonly', process: 'readonly' } },
    rules: { 'no-console': 'off' }
  }
])
