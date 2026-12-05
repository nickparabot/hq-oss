# Google Play Console setup and the first release (A8)

Status 2026-11-11: Kuda gave GO. The Play Console **organisation** account for Kudapara Pty Ltd is verified
(D-U-N-S and the kudapara.com website check are done, which clears L-1 and L-2). The application id is
locked: **`com.example.hq`**. Nothing has been uploaded yet.

The split is deliberate: the Console is behind Kuda's Google account, so the clicks there are his. Everything
else (build, submit, assets, copy, docs) is ours.

## 0. The short version

Two clicks are Kuda's, because they need his Google account. Everything else is done or staged here.

1. **Create the app** (§1). No service account, no Google Cloud, no API keys.
2. **Upload the AAB by hand** when the build finishes (§5): Console → Internal testing → Create release →
   Upload, and drag in the `.aab` downloaded from the EAS build page.

The service-account route in §2 is **optional automation** for later — it lets `eas submit` do step 2 with no
clicks. Do not start with it; it is three consoles deep and buys nothing on the first upload.

## 0b. What only Kuda can do

| Step | Where | Why only him |
|---|---|---|
| Create the app | Play Console → Create app | Needs his Google account and the DDA |
| App content declarations | Play Console → App content | Legal attestations, signed by the account holder |
| Upload the AAB | Play Console → Internal testing → Create release | Same account |
| Tester list and rollout | Play Console → Internal testing | His call who is in |
| *Optional:* service account | Google Cloud + Play Console + expo.dev | Only if he wants `eas submit` to replace the manual upload |

## 1. Create the app

Play Console → **Create app**. The values matter:

| Field | Value |
|---|---|
| App name | `HQ` (the Play title; it can be edited later, the package cannot) |
| Default language | English (United States) |
| App or game | App |
| Free or paid | Free |
| Package name | `com.example.hq` — **permanent**, locked 2026-11-11 |
| Declarations | Accept the developer programme policies and US export laws |

The Play title stays "HQ" until the public name clears Harvey's clearance search (L-3). Editing a title later
is normal; the package name can never change.

## 2. The service account that lets EAS submit

`eas submit` uploads the AAB through the Google Play Developer API. With `--non-interactive` (the only mode an
agent can drive) it uses the key stored against the app on Expo's servers, so the key goes to EAS, not to a
file in the repo — the `Play` guard rail fails CI if `serviceAccountKeyPath` ever appears in `eas.json`.

1. **Google Cloud console** → the project linked to Play (or a new one) → **APIs & Services** → enable
   **Google Play Android Developer API**.
2. **IAM & Admin → Service accounts → Create**: name `eas-submit`, no roles needed at the project level.
   Create a **JSON key** and download it. Treat the file as a credential: `chmod 600`, never in a repo, never
   in chat.
3. **Play Console → Users and permissions → Invite new users**: the service account's email
   (`eas-submit@<project>.iam.gserviceaccount.com`), permissions **Admin** for the first upload (after that,
   *Release to testing tracks* and *Manage testing tracks* are enough). Invite, then **Save**.
4. **expo.dev → @your-expo-account/hq → Credentials → Android → Google Service Account Key → Upload** the JSON.
   Delete the local copy once EAS has it, or keep it 600-mode outside the repo.

Then `eas submit -p android --profile production --non-interactive` works from this box with no prompts.

## 3. App content declarations (draft answers)

Play will not let a release roll out until these are done. These are the answers the app supports; anything
about data must match Harvey's published notice, not this table, if the two ever disagree.

| Section | Answer |
|---|---|
| Privacy policy | `https://kudapara.com/hq/privacy` — Harvey's v1.1 text (card t_78ba4b64). The deletion page is `https://kudapara.com/hq/account-deletion` |
| App access | *All or some functionality is restricted*: the app needs a backend. Instructions: pair with the backend URL and pairing code supplied to testers; without a backend the app shows only the pairing screen |
| Ads | No ads |
| Content rating | Questionnaire: category *Utility, Productivity, Communication or Other*; no violence, sex, profanity, drugs, gambling, or user-generated content shown to strangers; AI answers appear only to the user. Expected rating: Everyone / 3+ |
| Target audience | 18 and over. Not designed for children |
| News app | No |
| COVID-19 apps | No |
| Data safety | Table below |
| Government apps | No |
| Financial features | None: no payments, no lending, no crypto. Managed backends are sold outside the app and the app links to no purchase path |
| Health | No |

### Data safety draft (verified against the build, 2026-11-11)

Play counts data as *collected* when it leaves the device, even when it goes only to the user's own backend.
Linus verified each flow on `main` @14773f6 (card t_cfe2a168), which corrected the first draft of this table.

| Data type | Collected | Shared | Purpose | Optional |
|---|---|---|---|---|
| Messages (in-app messages to the agent) | Yes | No — they go to the user's own backend | App functionality | Required for chat |
| Photos and videos (attachments) | Yes | No | App functionality | Optional |
| Audio (dictation) | **Yes** — recorded on the device (AAC, mono 16 kHz) and posted to `/api/audio/transcribe` on the user's backend. Nothing transcribes on-device | No | App functionality | Optional |
| Files and documents (attachments) | Yes | No | App functionality | Optional |
| Device or other IDs (FCM push token, device id) | Yes | Google (FCM) as our processor | Push notifications | Required for push; the app runs without it |
| Personal info — email | Managed backends only (*Sign in with Muchiround Visa*) | No | Account management | Optional |
| App activity (content reports the user sends) | Yes | No | App functionality, safety | Optional |

**Not collected, and the app must not be made to collect them later without changing this:** location, contacts,
calendar, SMS or call logs, health, financial info, browsing history, advertising ID, and crash logs — no crash
SDK ships (no Sentry, Bugsnag or Crashlytics in `package.json`).

- **Encrypted in transit: yes.** Pairing rejects any non-`https` backend origin and the chat socket is derived
  as `wss` from it, so a plaintext path does not exist.
- **Deletion:** the in-app path today is unpairing a phone — it revokes the device key on the backend, wipes the
  local data and removes the push registration shortly afterwards (asynchronous, and skipped if the phone is
  offline; Harvey v1.1 states both). The **account** deletion request is the web page. A single in-app
  "Delete my data" row is in build (card t_b5058428) — do not claim it on the form until it ships.
- **Retention:** a relay registration is deleted on unpair, when the backend removes the device, when Google
  reports the token dead, or on request. There is no idle sweep, so the old "90 days inactive" claim is gone
  from the notice (Harvey v1.1) and must not reappear here.

The privacy notice and this table must agree. Harvey's v1.1 pair (`legal/deliverables/hq-play/` in
`company-repo`) is the version the Console answers are checked against.


## 4. Store listing

Assets live in `docs/play/assets/` in this repo. All are within Play's limits; the icon and feature graphic
carry no text that Play crops.

| Asset | File | Play requirement |
|---|---|---|
| App icon | `docs/play/assets/play-icon-512.png` | 512×512, 32-bit PNG |
| Feature graphic | `docs/play/assets/feature-graphic-1024x500.png` | 1024×500, no alpha |
| Phone screenshots (3) | `docs/play/assets/screenshots/*.png` | 1080×1920, 9:16, min 2 |

The screenshots are the real HQ components rendered at 1080×1920 through the QA harnesses (`~/work/hq-qa/qaweb`),
not mockups. Before the **production** track, re-shoot them on a real device from the shipped build: Play
reviewers read a listing image as a claim about the app.

Copy (title, short description, full description, release notes) comes from Marketing, card t_c1a8adaf, and is
kept at `docs/play/listing-copy.md` once it lands.

## 5. The first release

1. `GOOGLE_SERVICES_JSON=/home/user/.config/hq/google-services.json APP_VARIANT=production eas build -p android --profile production`
   → an AAB. Confirm `extra.push.fcm` is `true` first (see `docs/RELEASE.md`); a build without FCM is a build
   without push.
2. `eas submit -p android --profile production --non-interactive` → the AAB lands on the **internal** track as a
   **draft** with `changesNotSentForReview: true`. The submit never rolls anything out.
3. Play Console → Testing → Internal testing → **Create release** → review → **Start rollout**. Add testers by
   email list; each tester opens the opt-in link once.
4. Record the **app signing key** SHA-256 (Play Console → Test and release → App integrity) in
   `docs/RELEASE.md`. It is the fingerprint `scripts/assetlinks.js` needs for the App Link host.

Closed testing (12 testers, 14 days) is a **personal**-account rule; an organisation account is out of scope
(Legal §0 item 2). Internal testing has no such gate.

## 6. What must not happen

- Never upload an AAB built from an unmerged branch. Build from `main` after the id PR is merged.
- Never commit the service account JSON, a keystore, or `serviceAccountKeyPath` to this repo.
- Never roll out to a public track before L-3 (name), L-4 (privacy and deletion pages) and L-15 (EEA/UK GDPR)
  are closed. Internal testing is the ceiling for now.
