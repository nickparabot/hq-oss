# HQ build brief (locked decisions)

HQ is a native mobile app for Hermes, Android first and iOS-compatible, plus `hq-connector`, a Hermes plugin. Approved 2026-10-29 by Kuda (CEO).

## Source documents (company repo, read with `git -C ~/work/company-repo fetch -q origin && git -C ~/work/company-repo show origin/master:<path>`)

Contributors without company-repo access: the PRD, feasibility and programme docs are snapshotted in `docs/specs/` (commit and scope in its README).

| Doc | Path |
|---|---|
| PRD v1.1 (APPROVED; ACs, slices S0 to S9, Decisions A-1 to A-8) | `product/deliverables/2026-10-hq-mobile-prd.md` |
| Feasibility + slice plan A0 to A8, C1 to C3, R1, guard rails G1 to G12 | `engineering/deliverables/2026-10-hq-mobile-feasibility.md` |
| Threat model, SR-1 to SR-33, pairing protocol B.2.3 | `security/deliverables/2026-10-hq-mobile-threat-model.md` |
| Legal, L-1 to L-21 | `legal/deliverables/2026-10-hq-mobile-legal.md` |
| Economics, FN-1 to FN-12, spend envelope (a) | `finance/deliverables/2026-10-hq-mobile-economics.md` |
| Programme brief, D1 to D6, R1 to R9 | `vp/deliverables/2026-10-29-hq-mobile-programme.md` |

## Locked rulings (do not re-open; ask Nick on your card if code can't meet one)

1. **Android first (D6).** Expo modules only, platform code behind adapters, push abstracted over FCM and APNs. CI bundles and prebuilds iOS on every PR (G1 to G12). No iOS builds, Apple accounts or App Store work.
2. **App ids (D-3):** `com.example.hq.dev` (development), `com.example.hq.preview` (preview, the APK Kuda uses daily), `com.example.hq` (production, locked 2026-11-11 and permanent after the first Play upload). Never "Hermes" in the app name or icon (Legal). Licences screen with the Nous MIT notice.
3. **No third-party VPN or app (A-2, Kuda).** The app connects to each backend directly over HTTPS through the `hq-connector` endpoint, with device-key auth (`hq-device` provider, Security B.2.3). On agentbox this is a dedicated hostname whose Caddy route admits only the connector's and the app's paths. The dashboard's password login is never reachable there. Security's addendum defines the exact allowlist.
4. **No secrets on the phone (R2, SR-1).** Hardware-bound P-256 keys in StrongBox/Keystore, short-lived PoP tokens, per-device revoke.
5. **Approvals on the phone (A-5, B.6):** Approve once or Deny, Deny is the default, approve needs the full command, a hold and a Class 3 BiometricPrompt. No "session" or "always". Sudo/secret prompts are read-only plus Deny in v1 (D-2).
6. **Push carries no content (R4).** Only `{backend_id, event_id}`.
7. **OTA updates must be code-signed (D-7, SR-23), dogfood included.** If the EAS plan lacks signing, ship native APK updates only until a self-hosted signed update server exists. No unsigned OTA. No $199/mo plan.
8. **Inbox v0 lands in S3 (D-8).**
9. **App actions never bypass gates (R6).** "Approve merge" is a decision delivered to the agent. The app never calls merge or deploy APIs.
10. **Connector declares `hermes >=0.23.4,<0.24` (R9)**, with a contract test against `gateway-contract.openrpc.json`.
11. **Kuda's phone: Samsung Galaxy S26 Ultra (A-7).** S0 verifies Class 3 biometrics and StrongBox on the device.
12. **Spend envelope (a):** ≤ $25 one-off, ≤ $30/mo for dogfood. Anything above that needs Nick and Kuda.
13. **R-SCR-1 (Kuda 2026-10-30, ruled by Nick). Screenshots are a user setting.**
    - Default: blocked app-wide. A2 N-3 is unchanged: FLAG_SECURE is set in MainActivity.onCreate before the first frame.
    - Settings > "Allow screenshots" lifts it for ordinary screens after start-up. Enabling it needs the Class 3 biometric with no PIN fallback; Cancel changes nothing. Disabling is free and immediate. The setting is stored on the device, not per backend.
    - AC-82 / SR-21 still hold: the pairing screens, the Devices screen and every approval, clarify, sudo or secret sheet are ALWAYS FLAG_SECURE, set (awaited) BEFORE they render and restored after they close. Overlay hiding is unchanged.
    - Accepted risk (CEO): with the setting on, chat transcripts and the recents thumbnail can be captured by screenshots, screen recording, or an app with capture permission. The enable sheet states this in plain words.
14. **R-RELAY-1** (Kuda 2026-10-30: "we use the coolify server. It should be secure enough to house all of our infrastructure"). AMENDS PRD AC-39 ("is not hosted on agentbox or the product hosts"), threat model B.4 ("must not run on agentbox or the product hosts"), Finance FN-5 (separate VM) and the hold card's VM step.
    The push relay runs on the prod Coolify server (198.51.100.10) as its OWN Coolify application. Containment conditions (Nick), each one checked in review and at deploy:
    1. Its own container and its own Docker network. It is not attached to any other app's network and has no access to any other app's database, Redis or volumes. Only the Coolify proxy reaches it.
    2. Runs as non-root, with a read-only root filesystem except its own data volume. No docker.sock, no host mounts, no privileged mode or added capabilities.
    3. Its own SQLite volume (no shared Postgres). It stores only (backend_id, device_push_token, platform, created_at) as before.
    4. The FCM service-account key is a Coolify secret/file mount readable only by the relay user. It is never in the image, git, build args, logs or the EAS environment.
    5. Its own hostname through the Coolify proxy, exposing only the contract routes plus a health endpoint with no data.
    6. Memory and CPU limits, so it can't starve the prod apps.
    7. Per-backend keys, send-only-to-own-devices, rate limits, no payload or token logs: unchanged (AC-39 otherwise holds).
    8. Still never on agentbox.
    Accepted risk (CEO): the key that can wake every HQ device sits on the same host as prod; the payload carries no content, so a stolen key sends empty wake-ups only.
15. **R-BG-1 (Kuda 2026-10-31, ruled by Nick). AMENDS AC-80/G6 "no background socket" to "no background socket beyond a short grace":**
    - Leaving the app no longer closes the socket immediately. It closes after a grace period; coming back within the grace keeps the same connection (no pause at all).
    - Settings → "Stay connected after leaving HQ": Off (immediate) / 1 minute / **2 minutes (default)** / 5 minutes. Stored on the device.
    - Implemented with a plain JS timer only: NO foreground service, no wake lock, no new permission. G6 guard rails (FOREGROUND_SERVICE blocked, no UIBackgroundModes) stay as they are and must stay green. If the OS freezes JS first, the foreground probe in item 1 recovers.
    - The second pooled socket (pool.dropSecond) follows the same grace.
    - Opening our own camera, photo/file pickers, share sheet, permission dialogs or the biometric prompt must never cause a pause (they are covered by the grace; verify with a test of the AppState sequence active→background→active within 5 s).
    - Push still covers anything after the grace.
    - ("The foreground probe in item 1" is A3.2 item 1: on return, a link that still says open is probed with a cheap gateway request, ~4 s timeout, and invalidated + redialled on failure. Code: `src/chat/lifecycle.ts`, `src/chat/connection.ts`.)

## Contributors (Kuda, 2026-10-29)

- **Trusted contributors:** two human contributors (one owns the iOS slices I1–I4 and tests them on their own iPhone with their own signing). Same workflow and gate as the agents below.
- iOS **development** is allowed (D6 amended). Kudapara's Apple account, EAS iOS builds, TestFlight and the App Store still wait for Kuda's iOS decision.
- Auth and key paths (`modules/hq-device-key`, `connector/`, pairing, tokens) get a Security (Anton) read before merge, whoever the author is.
- Never push to `main` directly; it can't be branch-protected on this account. Nick checks for direct pushes before any build or install.

## Workflow (every slice)

- One branch per slice from `origin/main`. If your parent slice's PR isn't merged yet, `git merge origin/<parent-branch>` first (stacking). Always open the PR with `--base main`.
- `bin/ci` (defined in A0) must pass locally on a clean tree, then `gh signoff`. Nick gates independently and merges. Never merge yourself.
- Post your PR URL as a comment on your own card only. Don't create cards; propose follow-ups in the PR body.
- Commit and push WIP after each green step. If the budget is running low, push and `kanban_block` with a Next list. Never exit silently.
- Never print or commit secrets. Credentials are read from files named in your card, by path.
- Before any heavy build or test run, check the host isn't already running one: `ps -eo pid,args | awk '/[b]in\/ci|[v]ite build|[r]spec|[g]radle/'`.
