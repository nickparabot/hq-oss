# HQ security notes (app)

Plain statements of what the app's protections do and do not do, for reviewers and for anyone
who changes them. Source rules: the threat model (SR-1 to SR-33) and Anton's slice reviews, linked
from `docs/BRIEF.md`.

## App lock is a UI gate only (AC-56, Anton A8 N-2)

The optional app lock (Settings > App lock, `src/settings/app-lock.ts`, `src/ui/lock-gate.tsx`)
hides the app behind a full-screen cover until a Class 3 fingerprint succeeds. That is all it is.

**What it does**

* Covers the app on a cold start, and on return after 60 s in the background. The cover is a Modal
  above every sheet. In-app dialogs are dropped when the lock engages, and HQ has no native alerts
  (Anton A8 B-1).
* With the lock on, leaving the app puts up a blank cover at once, so the recents thumbnail shows
  nothing. The window is held FLAG_SECURE while locked, hidden or loading, even with "Allow
  screenshots" on (Anton A8 N-1).
* Turning the lock on or off needs the same Class 3 fingerprint as an approval. A borrowed phone
  that is already unlocked can't quietly switch it off.

**What it does not do**

* **No crypto binding.** Unlocking does not unwrap or release any key. The content-cache key
  (`hq.cache.key.v1`, `src/storage/vault.ts`) sits in expo-secure-store as
  `WHEN_UNLOCKED_THIS_DEVICE_ONLY` (Anton A8 N-3). It is readable whenever the *device* is
  unlocked, whether or not the app lock is on or the cover is up. The device keys
  (`modules/hq-device-key`) are separate. They are not gated by the app lock either.
* So the lock does **not** protect against code running inside the app process, a rooted or
  debuggable device, a backup or forensic image taken while the device is unlocked, or an attacker
  who can drive the app below the React tree (for example accessibility automation granted by the
  owner).
* It does **not** replace the per-approval gate. Approve still needs the full command, a hold and
  its own Class 3 BiometricPrompt (AC-23, BRIEF ruling 5), whatever the lock state is.
* It does **not** stop sockets, push handling or cache writes in the background. Those follow
  R-BG-1 and the content rules (SR-19), not the lock.

**If it ever needs to be stronger,** the next step is to bind the content-cache key to user
authentication (a Keystore key with `setUserAuthenticationRequired`, unwrapped on unlock), so the
cached transcripts and briefs are unreadable until the fingerprint succeeds. That is a native-module
change plus a migration of the existing cache. It needs its own card and Anton's review. Until then,
describe the lock to users as "hides HQ until you use your fingerprint", never as encryption.

## Offline cache bounds (AC-54, AC-57, Anton A8 N-4)

Everything below is AES-GCM encrypted under the content-cache key above, per backend, and wiped
with the backend.

| what | bound | where |
|---|---|---|
| chat transcripts | at most 20 sessions per backend and none older than 14 days since last saved; finished user and assistant text only, newest 50 messages per session | `src/chat/transcript-cache.ts`, `src/chat/session.ts` |
| brief bodies | the live kept-30 index from `GET briefs`; every refresh deletes any other body, including ones opened from a push; at most 30 + 10 between refreshes | `src/ops/briefs.ts` |
| dogfood metrics | numbers and timestamps only, stored JSON at most 1900 bytes (under SecureStore's 2048) | `src/metrics/dogfood.ts` (Anton A8 N-8) |

Transcripts cached by a build before N-4 have no index entry, so pruning never names them. They are
still encrypted, and they go when the backend is removed or the app is reinstalled.
