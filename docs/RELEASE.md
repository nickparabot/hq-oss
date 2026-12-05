# Builds, ids and updates

## Variants (BRIEF rule 2, PRD D-3)

`APP_VARIANT` selects the variant in `app.config.ts`. `eas.json` sets it per build profile.

| `eas.json` profile | Name | Android / iOS id | Output | Channel |
|---|---|---|---|---|
| `development` | HQ Dev | `com.example.hq.dev` | dev-client APK, internal distribution | `development` |
| `preview` | HQ Preview | `com.example.hq.preview` | release APK, internal distribution (Kuda's daily app) | `preview` |
| `production` | HQ | `com.example.hq` | AAB for Play internal testing (A8) | `production` |

The production id was locked by Kuda on 2026-11-11 (L-3 id decision) and can never change after the first Play upload. It sits under `com.kudapara.*` as Legal requires. The Play **title** stays "HQ" until the public name clears Harvey's clearance search (L-3 name); a title can be edited later, the package name cannot. CI fails if the production id carries "placeholder". "Hermes" never appears in the app name or icon.

EAS project: `@your-expo-account/hq` (project id `00000000-0000-0000-0000-000000000000`, owner `your-expo-account`, set in `app.config.ts`). Created 2026-10-29. The CI/agent token lives at `~/.config/expo/expo.env` on agentbox (`EXPO_TOKEN`). Source it with `set -a; . ~/.config/expo/expo.env; set +a`, and never print it.

## OTA updates: OFF (BRIEF rule 7, D-7, SR-23)

- `runtimeVersion` is a **static string** (`RUNTIME_VERSION = '1'` in `app.config.ts`), not `{ policy: 'fingerprint' }`. With updates off the value is inert, and a fingerprint can never match between this box and EAS: the hash reads the `GOOGLE_SERVICES_JSON` file secret (which also flips `extra.push.fcm`), EAS's external config file, and a post-`expo prebuild` native tree. Two builds died in CONFIGURE_EXPO_UPDATES with "Runtime version mismatch" before this changed (t_0d13c6b2, builds `91696fe0` / `fa78548c`). CI fails if the policy is anything but a static string while signing is unset.
- `updates.enabled: false`, `checkAutomatically: 'NEVER'`, no `updates.url`. The app never fetches an update.
- CI fails if updates are enabled or an update URL is set without `updates.codeSigningCertificate`, and if any script or workflow runs `eas update`.
- To turn OTA on: settle code signing (EAS plan, or a self-hosted signed update server per D-7), add the certificate and `codeSigningMetadata`, keep the private key in the company vault (AC-73), then enable. CI then requires `{ policy: 'fingerprint' }` back — pair it with `sourceSkips` (`PackageJsonScriptsAll`) and the external-config-file exclusion from expo/eas-cli#3954, or CLI builds break again. Until then, every change ships as a new APK.

## Building from this box

`eas build -p android --profile preview` works from agentbox with `EXPO_TOKEN` (see above); it archives the working tree, so commit first. `GOOGLE_SERVICES_JSON` is not here (it is an EAS file secret), so a CLI-built preview APK has **no FCM** — `extra.push.fcm` is `false` and the app says "Push isn't set up in this build". Dashboard/GitHub-triggered builds do get push. OTA is off, so there is no runtime-version comparison to fail any more.

`npx expo prebuild -p android --no-install` rewrites tracked `package.json` scripts (`android: start --android` → `run:android`) because CNG owns them. Anyone running it locally must `git checkout package.json` afterwards, or the prebuild dirties the tree and CI's tree check fails.

## Signing (AC-73)

The Android keystore is EAS-managed from A1 and escrowed by Security (L-19). Record the signing certificate SHA-256 here when the first build exists:

| Variant | Signing cert SHA-256 | Recorded |
|---|---|---|
| development | (A1) | |
| preview | (A1) | |
| production | (A8) | |

## Play internal testing (A8)

**Status 2026-11-11:** GO from Kuda — the Play Console organisation account is verified (D-U-N-S + kudapara.com website verification done, L-1/L-2). The application id is locked (step 1). Nothing has been uploaded yet. Nick runs these by hand; no script, `bin/` entry or workflow runs them (the `Play` guard rail fails CI if one does).

1. ~~Settle the application id~~ **Done 2026-11-11:** `com.example.hq` (PR that renamed `PRODUCTION_ID_PLACEHOLDER` and flipped the `ids` guard rail). The Play **title** stays "HQ" until the public name clears L-3; titles are editable, ids are not.
2. Play Console: create the app with package `com.example.hq`, finish the content declarations (privacy policy URL, ads, content rating, target audience, data safety, app access), and give EAS a service account with release permission. The key goes to EAS credentials or a 600-mode file outside the repo — never the repo (`serviceAccountKeyPath` is refused by the guard rail).
3. `eas build -p android --profile production` gives an AAB (`buildType: app-bundle`, `APP_VARIANT=production`, remote `autoIncrement`). Export `GOOGLE_SERVICES_JSON=/home/user/.config/hq/google-services.json` first or the build has no FCM (see below).
4. `eas submit -p android --profile production` uploads to the `internal` track with `releaseStatus: draft` and `changesNotSentForReview: true`, so the release is never rolled out by the submit itself. Roll it out to testers from the Console.
5. Record the production signing cert SHA-256 (Play Console → App integrity, the app signing key) in the Signing table above.
6. Closed testing is not required for an organisation account (Legal §0 item 2); the 12-tester/14-day rule is scoped to personal accounts.
