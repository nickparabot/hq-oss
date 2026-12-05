/* global jest */
// Native libraries with official Jest mocks (A3.1).
jest.mock('react-native-keyboard-controller', () => require('react-native-keyboard-controller/jest'))

// A6 push: no native notifications module in Jest. Tests that care replace these per test.
jest.mock('expo-notifications', () => ({
  AndroidImportance: { UNKNOWN: 0, UNSPECIFIED: 1, NONE: 2, MIN: 3, LOW: 4, DEFAULT: 5, HIGH: 6, MAX: 7 },
  AndroidNotificationVisibility: { UNKNOWN: 0, PUBLIC: 1, PRIVATE: 2, SECRET: 3 },
  BackgroundNotificationTaskResult: { NewData: 0, NoData: 1, Failed: 2 },
  DEFAULT_ACTION_IDENTIFIER: 'expo.modules.notifications.actions.DEFAULT',
  getPermissionsAsync: jest.fn(async () => ({ granted: false, status: 'undetermined', canAskAgain: true })),
  requestPermissionsAsync: jest.fn(async () => ({ granted: true, status: 'granted', canAskAgain: true })),
  getDevicePushTokenAsync: jest.fn(async () => ({ type: 'android', data: 'fcm-test-token-0123456789abcdef' })),
  addPushTokenListener: jest.fn(() => ({ remove: jest.fn() })),
  setNotificationChannelAsync: jest.fn(async () => null),
  getNotificationChannelsAsync: jest.fn(async () => []),
  scheduleNotificationAsync: jest.fn(async () => 'id'),
  setBadgeCountAsync: jest.fn(async () => true),
  addNotificationResponseReceivedListener: jest.fn(() => ({ remove: jest.fn() })),
  addNotificationReceivedListener: jest.fn(() => ({ remove: jest.fn() })),
  getLastNotificationResponseAsync: jest.fn(async () => null),
  clearLastNotificationResponseAsync: jest.fn(async () => undefined),
  setNotificationHandler: jest.fn(),
  registerTaskAsync: jest.fn(async () => null)
}))
// A6.1 Push diagnostics reads the battery-optimisation state.
jest.mock('expo-battery', () => ({
  isBatteryOptimizationEnabledAsync: jest.fn(async () => false),
  getPowerStateAsync: jest.fn(async () => ({ batteryLevel: 1, batteryState: 2, lowPowerMode: false }))
}))
jest.mock('expo-task-manager', () => ({ defineTask: jest.fn(), isTaskDefined: jest.fn(() => false) }))
// D0: Reanimated has no worklet runtime in Jest, and its bundled mock fails to initialise under
// jest-expo's native resolution. This stand-in covers the API surface src/ui uses; animations
// resolve to their target value immediately.
jest.mock('react-native-reanimated', () => {
  const { Easing, View } = jest.requireActual('react-native')
  const Animated = { View, createAnimatedComponent: (c) => c }
  return {
    __esModule: true,
    default: Animated,
    ...Animated,
    Easing,
    useSharedValue: (v) => ({ value: v }),
    useAnimatedStyle: (fn) => fn(),
    useReducedMotion: () => false,
    withTiming: (v) => v,
    withRepeat: (v) => v,
    cancelAnimation: () => undefined
  }
})
// D3c: expo-video has no native player in Jest. The viewer renders a plain View with its props.
jest.mock('expo-video', () => {
  const { View } = jest.requireActual('react-native')
  const React = jest.requireActual('react')
  return {
    useVideoPlayer: jest.fn((source, setup) => {
      const player = { source, loop: false, play: jest.fn(), pause: jest.fn(), release: jest.fn() }
      if (setup) setup(player)
      return player
    }),
    VideoView: (props) => React.createElement(View, { ...props, player: undefined, testID: props.testID ?? 'video-view' })
  }
})
