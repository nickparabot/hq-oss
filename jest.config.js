const expoPreset = require('jest-expo/jest-preset')

/** @type {import('jest').Config} */
module.exports = {
  preset: 'jest-expo',
  testMatch: ['<rootDir>/{src,scripts}/**/*.test.{ts,tsx,js,mjs}'],
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/src/hermes/shared/', '<rootDir>/tmp/'],
  modulePathIgnorePatterns: ['<rootDir>/tmp/', '<rootDir>/connector/', '<rootDir>/relay/', '<rootDir>/broker/'],
  // Same fix as the Metro shim: the vendored package imports './x.js' meaning './x.ts'.
  // lucide-react-native's react-native export condition is ESM (.mjs); Jest loads its CJS build.
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
    '^lucide-react-native/icons/(.*)$': '<rootDir>/node_modules/lucide-react-native/dist/cjs/icons/$1.js'
  },
  // jest-expo's list plus `marked` (ESM-only since v13): babel compiles the same file Metro bundles.
  transformIgnorePatterns: [
    ...expoPreset.transformIgnorePatterns.slice(1),
    expoPreset.transformIgnorePatterns[0].replace('(?!(', '(?!(marked|@noble/ciphers|')
  ],
  // react-native-keyboard-controller ships a Jest mock (no native module in Jest).
  setupFiles: [...(expoPreset.setupFiles ?? []), '<rootDir>/jest.setup.js'],
  collectCoverageFrom: ['src/**/*.{ts,tsx}', '!src/hermes/shared/**']
}
