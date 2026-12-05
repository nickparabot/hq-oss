import { router } from 'expo-router'
import { APP_NAME, appVersion, NON_AFFILIATION_NOTICE } from '../src/app-info'
import { HERMES_PIN } from '../src/hermes'
import { DetailScreen, Footnote, Group, InfoRow, NavRow } from '../src/ui/detail'
import { ScreenTitle } from '../src/ui/screen-title'

export default function About() {
  return (
    <DetailScreen>
      <ScreenTitle title={APP_NAME} subline={`Version ${appVersion()}`} />
      <Group>
        <InfoRow label="Version" value={appVersion()} />
        <InfoRow label="Gateway client" value={`Hermes ${HERMES_PIN.tag} (${HERMES_PIN.sha.slice(0, 11)})`} />
      </Group>
      <Footnote>{NON_AFFILIATION_NOTICE}</Footnote>
      <Group>
        <NavRow title="Open-source licences" description="Every package bundled in this app, with its licence text" accessibilityLabel="Open-source licences" onPress={() => router.push('/licences')} />
      </Group>
    </DetailScreen>
  )
}
