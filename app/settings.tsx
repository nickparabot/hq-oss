/** Settings route. The screen lives in src/settings/settings-screen.tsx (R-SCR-1). */
import { appLock, screenshotSetting } from '../src/settings'
import { backgroundGraceSetting } from '../src/chat/grace-setting'
import { readAloudSetting } from '../src/voice/setting'
import { deviceDeletion } from '../src/settings/delete-my-data-device'
import { SettingsScreen } from '../src/settings/settings-screen'

export default function Settings() {
  return (
    <SettingsScreen setting={screenshotSetting} readAloud={readAloudSetting} grace={backgroundGraceSetting} lock={appLock} deletion={deviceDeletion} />
  )
}
