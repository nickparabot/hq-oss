# PRD: HQ mobile v1.2 (Android first; Desktop core + workflow layer, multi-backend)

Status: **APPROVED v1.1** by Kuda, 2026-10-29 (CLI session with Nick). The build starts now. See the Decisions table below. **v1.2** applies CEO ruling R-OPS-1 (2026-10-31) to section 4 only.
Owner: Meredith (Product). Implementer after approval: Linus (Engineering). Kanban: t_97b60de1 (v1.0), t_21323999 (v1.1), t_a8baed01 (v1.2).
Date: 2026-10-29 (v1.1); 2026-10-31 (v1.2).

Changelog:
- **v1.2 (2026-10-31, t_a8baed01):** R-OPS-1 (Kuda, "a"): HQ keeps the Ops tab, read-only, with three collapsible sections (Briefs, Pull requests, Deploys). Amends section 4 and the IA row of appendix A; "Briefs tab" references in 8.5, AC-53 and S9 now point at Ops tab → Briefs section. Known gap noted in section 4 (PR and Deploy sections fail closed on hq.ourhost.example until SA-9 review). No other requirement changes.
- v1.1 (2026-10-29, t_21323999): reviews reconciled, D6 Android first (appendix A).
- v1.0 (2026-10-29, t_97b60de1): first draft.
Brief (locked): `vp/deliverables/2026-10-29-hq-mobile-programme.md` at origin/master, including **D6 Android first** (PR #154). D1 to D6 are final and are not re-opened here. VP rulings R1 to R9 stand, with R2 read as Security amended it (section 3.1).

Reviews reconciled in this version (read with `git show origin/<branch>:<path>` on 2026-10-29):

| Review | Author | PR | Branch head read | Ids folded in |
|---|---|---|---|---|
| Threat model + agentbox exposure | Anton (Security) | #156 | `9c74b87` | SR-1 to SR-33, R2 ruling, B.6 approval rules, F-0 to F-9 |
| Legal rulings | Harvey (Legal) | #158 | `79b31ff` | L-1 to L-21, K-1 to K-9, FC-1 to FC-9 |
| Economics v1.1 | Warren (Finance) | #153 | `ee0bdc7` | FN-1 to FN-12 (ids assigned here, section 10.3) |
| Feasibility v1.1 | Linus (Engineering) | #155 | `da27add` | Slices A0–A8, C1–C3, R1, I1–I4; guard rails G1–G12 |

What changed from v1.0 is listed in appendix A. The short version:
1. **D6 applied.** v1 is Android only. Every AC carries a platform tag. Android conventions (back gesture, notification channels, permissions) are new ACs in F10. iOS work is listed as later (section 6.3).
2. **Every Security, Legal and Finance requirement is now a tagged requirement** (section 10 maps each id to the AC that implements it, or says why it is not a PRD item).
3. **Approvals got stricter.** On the phone: Approve once or Deny only, Deny is the default, approve needs a hold, a Class 3 fingerprint and a full view of the command (Security B.6). "Allow for this session" is gone from the app.
4. **Eight disagreements** go to Nick in section 11. One of them (R2 scope) Anton has already ruled on, and I take his ruling.
5. **Questions for Kuda went from 5 to 4.** Four of the v1.0 questions were answered by the reviews; three new ones came out of them (section 15).

---

## Decisions (Kuda, 2026-10-29)

| # | Decision |
|---|---|
| A-1 | PRD v1.1 approved as written, with Nick's §11 rulings (PR #152 comment), except D-5 as amended below. Doc PRs #151–#158 merge, and the Android build starts. |
| A-2 | **D-5 AMENDED (Kuda):** "why are we installing third party apps, our app should connect to the remote hermes on its own merit." No Tailscale, WireGuard or any other third-party VPN/app. The app reaches each backend directly over HTTPS through an HQ endpoint that the `hq-connector` serves. It authenticates with its own device keys (the `hq-device` provider, pairing per Security B.2.3), which is the same path managed and bring-your-own backends use. For agentbox, this is a dedicated hostname whose Caddy route admits only the connector's and the app's paths. The dashboard's password login stays behind Caddy basic auth on `ai.ourhost.example` and is never exposed on the HQ hostname. Security defines the route allowlist (addendum card). |
| A-3 | Q-2 accepted: Linus may contact Nous and file upstream issues and PRs to hermes-agent (F-4, F-5, OAuth redirect). |
| A-4 | Q-3 accepted: phase (b) is decided after 4 weeks of dogfood. A managed pilot for businesses (≤3) comes first; the public bring-your-own listing comes after. |
| A-5 | Q-4 accepted: high-risk approvals on the phone take a full view of the command, a hold and a Class 3 fingerprint. There is no "allow for session" and no "always". |
| A-6 | K-1 accepted: Kudapara Pty Ltd publishes, and the Google Play Developer Distribution Agreement is approved. Kuda starts the D-U-N-S number and the account steps (Legal §1.3). |
| A-7 | Q-1 answered: **Samsung Galaxy S26 Ultra.** It has an ultrasonic fingerprint sensor, expected Class 3, and S0 verifies Class 3 and StrongBox on the device. |
| A-8 | The 7 dashboard logins (2026-07-06 to 2026-10-08) were Kuda's or Nick's. No incident. |

---

## 0. Summary

1. **HQ is first an internal velocity tool (D6).** The first and, in v1, only user is Kuda, on the Android phone he carries every day. It serves the LNR north star by making the agent org decide faster. The public product (managed customers, bring-your-own users) is phase (b), a separate CEO decision (R7).
2. **The job is deciding, not chatting.** On our own board (`muchiround`, read-only query on 2026-10-29), workers have filed 104 `needs_input` blocks since 2026-07-21. 39 cards are blocked on `needs_input` right now. The median one has been waiting 13.4 days, and 40 of the 50 blocked cards are more than 7 days old. When a block does get answered, the median wait is 0.54 h. Answers come either within the hour or not at all. A phone that turns a block into one tap goes straight at that gap.
3. **Home is the Decisions inbox.** It collects every open decision on every paired backend: approvals, clarify questions, Kanban `needs_input` cards, and merge and deploy asks. Low-risk questions are answered in one tap. High-risk approvals take a deliberate hold and a fingerprint, and show the full command first. Every answer is written to an append-only decision log.
4. **v1 matches Desktop's core** for chat (streaming tool calls, approvals and clarify inline, steer and interrupt, sessions, voice through the backend, attachments). Section 7 lists every Desktop feature as v1, v2 or never.
5. **No HQ account.** Each backend is its own identity. Pairing puts a hardware-bound P-256 key on the phone and nothing else. In dogfood that key has full operator scope on the backend, by Security's ruling, with compensating controls. Server-enforced scope blocks the public launch (SR-8).
6. **Android first, iOS-ready.** Expo modules, platform code only behind adapters, push abstracted over FCM and APNs, and CI that bundles and prebuilds iOS on every PR (Linus's guard rails G1–G12). iOS needs about 3–4 more runs (I1–I4) when Kuda decides.
7. **Distribution:** an internally distributed APK on Kuda's phone from slice S0, updated over the air. Kuda uses HQ daily from S2. Play internal testing comes in S9.

---

## 1. Problem

| Who | Today | Pain |
|---|---|---|
| Kuda (operator of a 12-profile org) | Decisions arrive by Basecamp, CLI sessions with Nick, Desktop, and Kanban comments. Merges wait for him in GitHub. | Nothing shows him one list of "what is waiting on me". Blocks go stale: median 13.4 days for the 39 open `needs_input` cards. Approving anything from his Android phone means SSH or a web UI. |
| An individual with one Hermes (phase b) | Telegram or Discord for chat, and Desktop at the desk. | Approvals and clarify questions stall a turn until they are back at the desk. |
| A managed customer (phase b) | Muchiround will run a Hermes for them (D4). No terminal skills, no desktop install. | They need a front door that works with no setup, on a phone, over mobile data. |

Data gap: we don't have time-to-decision data for approvals and clarify. Only Kanban events are logged. Dogfood has to measure it (section 14).

---

## 2. Personas and phases

**P-A. Operator: Kuda.** The v1 user. He runs an agent organisation of 12 profiles on one backend, agentbox, on an Android phone. He mostly decides: approves merges, answers `needs_input`, reads briefs, and chats now and then to steer one agent. Success: in five minutes he can see and clear everything waiting on him, and he trusts that no tap bypassed a gate.

**P-B. Individual: one Hermes, one or two profiles.** Phase (b). A developer running Hermes on a VPS or a laptop. Compares us with Herald, Hermex and Conduit. Success: pairs in under 3 minutes without exposing the backend to the internet by hand.

**P-C. Managed-backend customer.** Phase (b). A small business in Zimbabwe or the diaspora (businesses only, per Legal's recommendation K-9). Muchiround set up their Hermes on an isolated VM (R5). Often on Android and mobile data (ASSUMPTION, to check in the pilot, FU-10). Success: taps an invite link, sees "Connected to <Business> HQ", and never sees a hostname, port or key.

**Phases:**
- **(a) Dogfood = internal tooling.** P-A only. APK on Kuda's phone, then Play internal testing. Backend: agentbox only. Budget: Finance envelope (a), ≤ $25 one-off and ≤ $30/mo (FN-2). No tenant VMs.
- **(b) Public product.** Pilot (≤ 3 managed tenants, FN-6), then a public Play listing. Starts only on Kuda's decision (R7, FN-1). Every AC tagged **P** is built for this phase.

---

## 3. Principles, and how the rulings apply

### 3.1 R2, as Security ruled it

Linus showed that a device credential cannot be route-scoped today: any verified dashboard session reaches all of `/api/*`, including `/api/pty`, config and env routes, and `GET /api/audio/voice-config`, which hands STT/TTS provider keys to any signed-in client when `voice.client_direct` is true (the default). Anton verified this independently and ruled (threat model B.2.2). **I take his ruling as written:**

- **Mandatory now, dogfood included:** the phone never holds a Hermes API key, dashboard password, provider key or Nous token (SR-1). The credential is device-bound and per-device revocable (SR-3, SR-7).
- **Dogfood (APK, Play internal testing):** the device credential has **full operator scope**, provided SR-3, SR-5, SR-6, SR-7, SR-9, SR-12, SR-30 and SR-33 all hold. The app tells the user so plainly (AC-3).
- **`voice.client_direct: false`** on every backend HQ connects to (SR-30). The connector refuses to start on managed backends and warns on BYO otherwise (AC-14a). The app never calls `voice-config` (AC-34).
- **Public launch (any external user or managed tenant) is blocked** until scope is enforced server-side (SR-8). In practice that means an upstream route-scope PR to Hermes (F-4), which needs Kuda's OK to contact Nous (Q-2).
- **Until SR-8 ships, the biometric approval signature is a UX gate, not a security boundary**, because a full-scope token can answer approvals over the raw WebSocket. Nobody should count AC-23 as protection before SR-8 and SR-13 ship.

My v1.0 "R2 clarification" (Q-5) is therefore answered and dropped.

### 3.2 R4, confirmed

Security confirmed R4 (B.4). Push is an FCM **data-only** message `{v, b, e, p}`: version, an opaque backend id (random per pairing, never the hostname), an opaque event id, and a priority bit. The app treats it as a wake-up hint, never as an instruction, and never renders text from the relay (SR-14, SR-15). Host-sealed previews and lock-screen actions stay a v2 question for Security (FU-9).

### 3.3 Decisions go through the agent (R3, R6)

Every workflow action is either:
- a response to an open Hermes server request (approval or clarify), which stock Hermes resolves; or
- a message to the owning agent (a Kanban comment plus unblock, or a connector-delivered decision event), which the agent acts on through its own gates.

The app holds no GitHub, Coolify or deploy credentials. Security and Legal both confirmed R6. Legal adds one rule to R3: connectors send data, never executable UI code (L-16).

### 3.4 Approvals on a phone are narrower than on Desktop (Security B.6, which supersedes my v1.0 ruling)

- Choices on mobile: **Approve once** and **Deny**. `session`, `always` and `all` are never offered. Once the approval mediator exists (SR-13, phase b), the connector also downgrades them if a device sends them.
- **Deny is the default focus.** Approve needs a deliberate hold after the command has been on screen for at least 1 s, then a Class 3 biometric (fingerprint on most Android phones). A PIN is not accepted for this.
- No approve action on notifications.
- YOLO and approval-mode changes are never in the app.

This makes approving slower than the "one tap" in v1.0. I accept it, and Q-4 asks Kuda to accept it as risk owner. Low-risk items (clarify, `needs_input`) stay one tap.

### 3.5 Android first, iOS-compatible (D6)

- Build for Android only in v1. Every choice must have an iOS path: Expo modules first, platform code only under `src/platform/` with an iOS stub next to each Android adapter (G4), P-256 keys only (G5), push behind a `PushTransport` / `PushProvider` interface (G7), no Android-only security dependency (G8).
- Android-only extras (home-screen widget, quick-settings tile) are additive v1.x candidates, never the only way to do something (G12).
- CI proves iOS still bundles and prebuilds on every PR (G2). No Apple account, Mac or iOS build is needed in v1.

### 3.6 Mobile first, light on data

Every screen shows the decision or answer first. Context (tool output, diffs, logs) is one tap deeper. The technical view (raw tool args, event ids) is behind "Details". The app never downloads a full transcript on open: it pages from the tail, compresses images before upload, and caches a little for offline reading, encrypted (SR-19).

---

## 4. Information architecture

Bottom tabs, in this order:

1. **Inbox** (home): open decisions across all backends, plus a History segment for the decision log.
2. **Chats**: sessions for the selected backend and profile, plus New chat.
3. **Board**: Kanban for the selected backend. Hidden when the backend has no Kanban board.
4. **Ops**: a read-only overview with three collapsible sections: Briefs, Pull requests, Deploys (R-OPS-1). Hidden when none of its sections has data.
5. **More**: backends, devices, notifications, about and licences, report a problem, delete my data.

**CEO ruling R-OPS-1 (Kuda, 2026-10-31, "a"): HQ keeps the Ops tab.** This replaces the v1.1 product ruling ("there is no Ops tab … `ops.tsx` becomes `briefs.tsx`"). Linus's module layout stands: the tab is `ops.tsx`.

The Ops tab is read-only. It has three collapsible sections, in this order:

1. **Briefs**: open by default. Unread state, inline decision chips (`hq-decision:<item_ref>`, AC-55) and the encrypted offline cache (last 30 per backend) all live here, as 8.5 and AC-53 to AC-55 define. Shown once the backend's feed has at least one brief.
2. **Pull requests**: collapsed by default. A read-only list of PRs linked to cards or asks (8.4 fields: title, repo, author agent, checks, review state, diff stat). Shown only when `integrations.github` is enabled on the backend.
3. **Deploys**: collapsed by default. Read-only deploy status. Shown only when `integrations.deploy` is enabled on the backend.

The Ops tab is the overview, not where decisions happen. PRs and deploys still appear where the decision is (Inbox items and card detail). Merges and deploys are still requested by an agent and answered in the Inbox with a fingerprint (AC-23, AC-51, AC-52); the Ops tab has no Approve merge, Request changes, Hold or deploy control. Tapping a PR or deploy row that has an open ask opens that Inbox item; otherwise it opens the read-only detail. The app never calls a merge or deploy API (R6).

**Known gap (v1.2):** on agentbox, the Pull requests and Deploys sections fail closed through the `hq.ourhost.example` edge (404) until the C3 integration GET routes (`integrations/github/prs*`, `integrations/deploy/apps*`) are proposed and pass Security's SA-9 change-control review (card t_e65c0318, item N-9; Security addendum 1, allowlist v1.2 note). Until then the app shows those sections as "Not available on this connection" rather than an error or an empty list, and Briefs works normally. Linus must not build against those routes on hq before they are allowlisted (SA-9).

A backend switcher sits at the top of Chats, Board and Ops. The Inbox is always "All backends", with a filter chip per backend. Profiles are a horizontal roster under the switcher in Chats. Tabs appear only when their data exists. Nobody sees an empty Board tab.

Android: the system back gesture moves through this hierarchy as AC-76 defines. Tabs keep their own stack.

---

## 5. Onboarding and backends

### 5.1 Account: none in v1

- The backend already is the identity and the authority. An HQ account would add a password store, recovery flows, personal data and a second thing to breach, to sync a list the phone already holds. Herald, Hermex and Conduit ship with no account.
- What we lose: the backend list doesn't follow you to a new phone. You re-pair, which is good for security.
- Legal notes that pairing a BYO backend probably isn't "account creation" for Play's deletion rule, but the relay holds a registration per device, so we comply anyway: "Remove this backend" and "Delete my data" in the app, plus a web deletion page for managed customers (L-8, AC-13).
- The push relay knows only `(backend_id, device_push_token, platform, created_at)` and nothing about the person (SR-16).

### 5.2 Pairing a backend (Security B.2.3, Engineering C1/A2)

**Bring your own (P-A for agentbox in dogfood; P-B later).**
1. On the backend, on an authenticated surface only: `hermes hq pair --name "Kuda Pixel"` (or the connector's dashboard tab). It creates a pairing that is single use and expires after 5 minutes, and shows:
   - a QR code: `hq-pair:v1?b=<https origin>&id=<pairing_id>&s=<secret ≥128 bits>&fp=<SPKI SHA-256, optional>`;
   - an 8-character manual code (Crockford base32, 40 bits) that is invalidated after 5 wrong attempts.
   It contains no API key and no password.
2. In the app: More → Backends → Add → Scan QR (in-app scanner only), or Enter code.
3. The app shows what it is about to trust (AC-3), including "This phone will be able to do anything you can do on <backend>" while scope is full.
4. The phone creates its keys in Android Keystore (AC-4), proves possession of the pairing secret, and asks for a fingerprint (pairing is high risk, SR-12).
5. The backend side confirms "Pair 'Kuda Pixel'?" on the issuing surface. That is the default for BYO (the operator can turn it off) and always on for managed (SR-2).
6. Done: "Paired with <name>". The profile roster loads.

**Reachability.** The app needs the backend over HTTPS, and never offers plain HTTP in release builds (AC-7).
- For BYO the app recommends a private network first (Tailscale, WireGuard, VPN). If the backend is public: OAuth/OIDC, never the password provider, and reverse-proxy auth on every path (Security B.3). The app shows the backend's auth posture (AC-7a).
- **For dogfood on agentbox this is an open conflict (D-5).** Security requires containment A.4 a–d on agentbox before the APK pairs (SR-33). Step a puts Caddy basic auth on every path of `ai.ourhost.example`, and the app cannot pass that without holding a password, which SR-1 forbids. Nick rules on the route (section 11).

**Managed invite (P-C, phase b).** See AC-6 and disagreement D-1. Ops runs `hermes hq invite --label "<Customer>"` on the customer's VM. The customer opens a single-use invite link (verified App Link) on their phone. The app shows "Connect to <Customer> HQ, set up by Kudapara" with the same trust summary. Redemption creates a pending device, which Muchiround ops confirms. Profile-scoped invites need SR-8 first.

### 5.3 Several backends

- At least 10 backends per device, each with an editable display name and colour.
- The switcher shows each backend's status: connected, reconnecting, offline (with last seen), or credential revoked.
- One socket per backend in the foreground. A second socket opens only while a turn in another profile is streaming (cap 2). Other backends refresh Inbox counts over REST on app open and pull-to-refresh, and stay current through push. Nothing runs a socket in the background (G6).
- If two backends have a profile with the same name, it shows as `profile · backend` everywhere.
- Credentials and cached data are isolated per backend, so a malicious BYO backend can't read another backend's data (SR-24).

### 5.4 Profile roster

- Lists profiles through stock `profiles.list`. One socket serves every profile (Engineering Q3). The connector must be enabled in each profile whose events should push (Engineering §3 caveat).
- Each row shows avatar or initial, name, description, a live state dot (idle / working / waiting on you), and an unread count.
- **Per-device profile scoping is phase (b)** (needs SR-8). In dogfood the device sees every profile.
- Creating, editing or deleting profiles is v2.

### 5.5 Devices and revoke

- More → Backends → <backend> → Devices lists every paired device: name, platform, paired at, last seen, and "this device".
- Revoke another device from the phone (fingerprint-gated). It takes effect at the next token mint (at most one token lifetime later), and the connector closes that device's live sockets (SR-7).
- From the backend: `hermes hq devices list` and `hermes hq devices revoke <id>`. That is step 1 of the lost-phone runbook (L-18).
- The `devices:manage` scope (only some devices may revoke others) is phase (b), with SR-8.

---

## 6. Android conventions (new in v1.1)

### 6.1 What Android v1 does

| Area | Convention | AC |
|---|---|---|
| Back | System back and predictive back (Android 14+) through Expo Router. Back closes the top sheet first, then collapses an expanded item, then goes up the stack. On a tab root, back goes to Inbox; on Inbox it leaves the app. Back on an approval sheet or a biometric prompt is Cancel: nothing is delivered. Back never discards a draft. No action is reachable only through back (G9). | AC-76 |
| Notification channels | Six channels created on first launch (table in 8.2), each mapped to an iOS interruption level for later. The user can change them in system settings. More → Notifications shows each channel's state and links to system settings. | AC-77 |
| Runtime permissions | Asked in context, never at first launch: notifications (`POST_NOTIFICATIONS`, Android 13+) after the first pairing, camera on first scan, microphone on first dictation. Never background location, contacts or SMS (Legal 3.6). A denied permission shows an inline fix card with "Open settings". | AC-78 |
| Layout | Edge-to-edge with safe-area insets; follows system light/dark; works with gesture and 3-button navigation; font scale up to 200% (AC-60). | AC-79 |
| Background | No foreground service, no WorkManager socket, no long-lived background connection. Background = content-free push plus replay on reconnect (G6). | AC-80 |
| Links | Verified App Links (`autoVerify` + `assetlinks.json`) for invites and push-tap routes. The `hq-pair:` scheme is accepted only from the in-app scanner, never as an exported intent filter (SR-20, G11). | AC-81 |
| Sensitive screens | `FLAG_SECURE` on approval, pairing and secret-prompt screens and on the recents thumbnail; overlays hidden on approval screens (API 31+) (SR-21). Screenshots of those screens are blank by design. | AC-82 |
| Share | The Android share sheet (`ACTION_SEND`) can send text, a URL, an image or a file into a draft (AC-37). This needs one exported activity, which conflicts with SR-20 as written (D-6). | AC-37 |
| Keys | Android Keystore, StrongBox when present, TEE otherwise; key attestation requested at pairing (SR-3; verification is phase b, SR-4). | AC-4 |
| Biometrics | `BiometricPrompt` with `BIOMETRIC_STRONG` (Class 3) bound to a `CryptoObject`. Many face-unlock implementations are Class 2 and won't qualify, so Kuda's phone matters (Q-1). | AC-23 |

### 6.2 v1.x candidates (Android extras, additive only, G12)

- **Home-screen widget:** count of open decisions per backend, tap opens Inbox. No answering from the widget.
- **Quick-settings tile:** "Decisions: N", tap opens Inbox.
- **Deny from a notification:** Security allows it (B.6). Not in v1, because content-free push means the notification can't show what is being denied. Revisit with FU-9.
- **Locked-screen TTS playback:** needs a media foreground service, which G6 bans from the core flow. v1 stops playback when the app leaves the foreground (AC-33). v1.x if Kuda asks for it, as a scoped G6 exception.
- **Approval transport** (`ctx.register_approval_transport`), which would let the phone answer without an open socket: Security to rule (Engineering §4).

Each lives in its own config plugin and never carries a core function.

### 6.3 iOS later (deferred by D6; schedule only after the CEO's iOS decision)

| Item | iOS counterpart of | Slice |
|---|---|---|
| Apple Developer enrolment (Kudapara, D-U-N-S), bundle id, APNs topic-specific key, EAS iOS credentials, TestFlight | L-1, FN-11 | I1 |
| Secure Enclave P-256 implementation of `hq-device-key` | AC-4 (Keystore) | I2 |
| APNs sender in the relay; `mutable-content` placeholder + Notification Service Extension that fetches the event | AC-39, AC-39a | I3 |
| Notification categories and interruption levels (time-sensitive for T1) | AC-77 channels | I3 |
| Face ID / Touch ID via LocalAuthentication bound to the Secure Enclave key | AC-23 | I2 |
| Swipe-back edge gesture (same stack as AC-76) | AC-76 | I4 |
| Share extension (needs a dev client) | AC-37 | I4 |
| Keychain clearing on first launch (built now, G10; verified on iOS later) | AC-13 | I4 |
| ATS with no `NSAllowsArbitraryLoads` | AC-7 | I1 |
| App Review: 4.2.7 notes, 2.5.2 / 2.5.19, 4.7 reporting, 5.1.1(v) deletion, 5.1.2(i) consent screen, IAP position (L-21) | L-8, L-9, L-12 | I4 |
| App Attest (if Security keeps attestation) | SR-4 | phase b |
| Not planned even on iOS in v1/v2: Watch, CarPlay, Live Activities, Siri/Shortcuts, wake word | | |

---

## 7. Desktop features: v1, v2, never

Sources: Desktop user guide (S-2) and `apps/desktop/src` at the baseline. "Never" means never in the mobile app. Platform: every v1 row is Android v1 unless noted; the iOS build gets the same rows later.

| Desktop feature | Where in source | HQ | Why |
|---|---|---|---|
| Streaming chat with live tool activity and tool-call summaries | `app/session/hooks/use-message-stream`, `lib/tool-result-summary.ts` | **v1** | Core (D5) |
| Reasoning / thinking blocks | `lib/reasoning-blocks.ts` | **v1** (collapsed by default) | Core |
| Markdown, code, tables, math | `lib/markdown-*` | **v1**, rendered natively with no HTML (SR-25). Mermaid v2 | Core |
| Approvals inline (dangerous command) | `store/prompts.ts`, `store/server-requests.ts` | **v1**: Approve once / Deny only (3.4) | Core |
| Clarify inline | `store/clarify.ts` | **v1** | Core |
| Sudo / secret / vault prompts | `components/prompt-overlays*.tsx` | **v1 read-only** ("Answer on Desktop or the CLI", plus Deny); answering is **v2**. Open: D-2 | R2's spirit; Linus has sudo sheets in A4 |
| MCP setup prompts | server request kinds | **v2** | Settings domain (D5) |
| Steer a running turn | `session.steer` | **v1** | Core |
| Interrupt / stop | `session.interrupt` | **v1** | Core |
| Queue while busy | `store/composer-queue.ts` | **v1** (send, delete) / **v2** (edit, pause) | |
| Undo last turn | `session.undo` | **v2** | |
| Sessions list, search, resume | `session.list`, `session.resume` | **v1** | Core |
| Branch / rename a session | `session.branch`, `session.title` | **v1** | Core (D5) |
| Archive / delete a session | `session.archive`, `session.delete` | **v1** archive / **v2** delete | |
| Pin sessions, timeline rail, find in page | various | **v2** | Polish |
| Session export, profile export/import | `lib/session-export.ts` | **never** | Desk task |
| Model picker and reasoning effort per chat | `model.options` | **v1** (this chat only) / **v2** (defaults) | |
| Context-usage meter | `session.context_breakdown` | **v1** (one meter) | |
| Per-session YOLO, approval mode menu | status bar, `approval-mode-menu.tsx` | **never** | R6; Security B.6 |
| Voice dictation (STT) | `/api/audio/transcribe`, `/api/audio/transcribe-stream` | **v1**, relay only | Core; SR-1 |
| Read replies aloud (TTS) | `/api/audio/speak`, `/api/audio/speak-stream` | **v1**, relay only, foreground only | Core; G6 |
| Client-direct voice | `GET /api/audio/voice-config` | **never** | SR-1, SR-30 |
| Live voice (GPT-Live, WebRTC), barge-in | `lib/voice-live.ts` | **v2** | Needs `react-native-webrtc` |
| Wake word | `store/wake-word.ts` | **never** in v1/v2 | |
| Image attach (camera, library) | `image.attach_bytes` (25 MiB) | **v1** | Core |
| File and PDF attach | `file.attach`, `pdf.attach` (50 MiB, 25 pages) | **v1**, client cap 25 MiB for files | Engineering Q6 |
| Share into a chat | n/a | **v1** (Android share sheet; D-6) | |
| Generated and tool images in transcript | `lib/generated-images.ts` | **v1** | Core |
| Artifacts gallery, file browser and previews | `store/artifacts.ts`, `app/right-sidebar` | **v2** | D5 |
| Terminal | right sidebar | **never** | Threat model |
| Git review, commit, push, create PR; worktrees | `lib/desktop-git.ts` | **never**. Replaced by PR decisions (8.4) | R6 |
| Live subagents: list, stop / steer | `store/subagents.ts` | **v1** list + Stop / **v2** steer | |
| Task/todo progress above composer | `store/todos.ts` | **v1** | |
| Bot Mode roster and Bot Chat | `plugins/hermes-bots` | **v1**: a profile row opens its canonical "Bot Chat" (resolved by title, never by stored id). Group chats **v2** | |
| Kanban plugin | `plugins/kanban` | **v1** via Board (8.3) | Workflow layer |
| Command Center / Agents pages | `app/command-center` | **v2** | |
| Cron, skills, toolsets, MCP, plugins, settings, messaging setup | `app/capabilities`, `app/settings` | **v2** (D5) | |
| Memory graph | `app/starmap` | **v2** | |
| Multi-connection registry | `store/connections.ts` | **v1** (5.3) | D4 |
| Hermes Cloud connection mode | Settings → Gateways | **v2**, Product decision (v1.0 Q-4 closed, appendix A) | Depends on Nous terms |
| Native notifications | `store/native-notifications.ts` | **v1** via push and channels (8.2) | |
| Reactions | `message.react` | **v2** | |
| Drafts survive lost sessions / composer history | `store/composer-input-history.ts` | **v1** drafts / **v2** history | |
| Command palette, keybinds, tray, themes, pets | various | **never** | Desktop-only |
| Slash commands | `commands.catalog` | **v1** | |
| UI languages | `i18n` | **v1** English / **v2** + Shona, Ndebele | P-C |
| Self-update of backend from client | `store/updates.ts` | **never** for managed (R9) / **v2** read-only version | |

---

## 8. Workflow layer

### 8.1 Decisions inbox (home)

**Item sources (v1):**

| Source | How it is found | How the answer is delivered | Recommended option |
|---|---|---|---|
| Approval (dangerous command) | Open server request, kind approval (replayed through `open_requests` on reconnect) | `approval.respond` with `once` or `deny` only | Shown as a label, never as the primary button: "Suggested: Deny (risk flag)" when the backend flags risk (including `smart_denied`), otherwise "Suggested: Approve once". Deny keeps the default focus either way (SR-21). |
| Clarify | Open server request, kind clarify | Response frame | The agent's first choice (Hermes convention). No choices → free text, nothing recommended. |
| Kanban `needs_input` | Card blocked with kind `needs_input` (the connector reads the task row, because the `blocked` hook carries no kind) | Comment `Decision via HQ (<owner label>, <UTC time>): <answer>`, then unblock | The structured block in AC-24, else free text with "Answer and unblock" |
| Merge ask | A card in `review` with a linked PR, or a `merge-ask` connector event | A decision to the owning agent (comment plus connector event). The agent runs its own gate (R6). | The asking agent's recommendation (required field) |
| Deploy ask | `deploy-ask` connector event | Same as merge | Same |

**Risk tiers:**
- **T0** (clarify, `needs_input`): one tap.
- **T1** (approval, merge, deploy): opens a detail screen. Approve = hold after ≥1 s on screen, then Class 3 fingerprint. Deny = one tap, no biometric.

**Item anatomy.**
- Collapsed: source icon, backend chip, profile avatar, the question, age. T0 shows the recommended option as the primary button and "Other options". T1 shows "Review" (primary) and "Deny".
- Expanded / T1 detail: the full question and context. For approvals and merges, exactly what SR-11 lists: the full command in monospace, scrollable, never ellipsised, with redaction markers; the target (backend nickname and host, profile, session title, working directory; repo, PR number and head SHA for merges; app, environment and commit for deploys); for merges the diff stat and the first 200 lines of the diff with "Open full diff" in the browser; the agent's reason, labelled as the agent's words.
- Details (one more tap): raw ids, session id, request id, timestamps.

**Anti-fatigue (Security B.6):** T1 and T0 are separate groups. The Inbox header shows today's count of high-risk approvals. More than 10 high-risk approvals within 10 minutes brings up a "Slow down — review the policy on the backend" interstitial. Recurring safe commands should go into Hermes's server-side allow-list, reviewed on the backend, not answered faster on the phone.

**Decision record** (append-only, on the backend, from slice S7): `decision_id, backend_id, item_kind, item_ref, question_snapshot, options_snapshot, recommended, chosen, free_text?, decided_by (device_id + owner label), decided_at (UTC), delivered_at, delivery_result (ok / superseded / expired / failed + reason), surface (hq)`. device_id is on every record (SR-6). In phase (b) records ship off-box, append-only (SR-27). Before S7, `needs_input` answers are still auditable through the Kanban comment.

**Ordering:** T1 first, then oldest first. Snooze (1 h, or until 08:00 local) hides an item on this device only.

**Answer states:** Sending… → Delivered (collapses into History) or Failed (stays, with reason and Retry). Expired or already answered elsewhere: "This was already answered on <surface> at <time>", nothing delivered. An expired approval is a deny on the server (Hermes's own timeout).

### 8.2 Push notifications and Android channels

| Event | Channel id (name shown) | Android importance | Default | iOS later |
|---|---|---|---|---|
| New T1 decision (approval, merge, deploy) | `hq.decisions.urgent` (Approvals, merges, deploys) | High (heads-up, sound) | On | time-sensitive |
| New T0 decision (clarify, `needs_input`) | `hq.decisions` (Questions for you) | Default | On | active |
| Turn failed or interrupted | `hq.alerts` (Problems) | Default | On | active |
| Turn finished in a session you last messaged while backgrounded | `hq.turns` (Finished work) | Low (no sound) | On | passive |
| Brief published | `hq.briefs` (Briefs) | Low | On | passive |
| A card you commented on changes status | `hq.board` (Board updates) | Min | Off | passive |
| Device paired or revoked on a backend you hold | `hq.security` (Device security) | High | On; can't be turned off in the app | time-sensitive |

**Payload and rendering (SR-14, SR-15, AC-39a).** On a data message the app tries, for up to 10 s, to fetch `GET <backend>/api/plugins/hq/events/<e>` over authenticated TLS. On success it builds the notification locally from the event kind and the backend nickname stored on the phone: "Approval waiting · agentbox". No message content, command or repo name appears on the lock screen. If the fetch fails (Doze, no network, tunnel down), it posts a generic "Something needs you · agentbox" on `hq.decisions.urgent` when p = 1, or `hq.decisions` when p = 0. Relay text is never rendered.

**Grouping:** one group per backend. Events within 60 s collapse ("3 decisions waiting · agentbox"). The launcher badge (where the launcher supports one) equals open decisions across backends.

**Quiet hours:** per device, local time, default off. During quiet hours only `hq.decisions.urgent` and `hq.security` alert, and only if "Let urgent through" is on (default on). System Do Not Disturb still wins. Each backend can be muted for 1 h, 8 h, until 08:00, or until turned back on.

**Rate limit:** at most 10 alerting pushes per backend per hour, after which they are silent and the next one carries the count.

### 8.3 Board

Uses the stock Kanban plugin API (`/api/plugins/kanban/*`).
- Views: By status (default; Done collapsed), By assignee, and Stuck (blocked cards by age with block kind, plus `todo` cards whose parents have been blocked, crashed or `gave_up` for more than 24 h).
- Card detail: title, assignee, status, age, body (collapsed after 10 lines), parents and children with status, comments, last run summary. Worker log behind Details.
- Actions: Comment; Unblock with a comment (required); answer `needs_input` (inbox flow); approve a review card if the backend exposes the review path.
- Not in v1: create, assign, re-prioritise, archive, link.
- Board selector when there are several boards.

### 8.4 PRs and deploys (optional integration, R3 and R6)

- Off until enabled in the connector config on the backend (`integrations.github`, `integrations.deploy`). No app settings for it in v1.
- Shows PRs linked to cards or asks: title, repo, author agent, checks, review state, diff stat, changed files, and the first 200 lines of the diff (SR-11). Read through the backend's own `gh` login. The phone never gets a GitHub token.
- Answers: Approve merge (T1), Request changes (text required), Hold. Delivered to the agent, which runs its gate. If the gate refuses: "Agent declined: <reason>". The app never calls a merge or deploy API (R6).

### 8.5 Briefs

- An agent publishes markdown with `hermes hq brief publish <file> --kind daily|weekly --title ...` (or a connector tool).
- The Ops tab → Briefs section (open by default, section 4) lists title, kind, published at, author profile and unread state. Renders headings, lists, tables, links and lazy images natively.
- `hq-decision:<item_ref>` in a brief renders as an inline decision chip with the inbox flow.
- Keeps the last 30 briefs per backend for offline reading, encrypted (SR-19).

---

## 9. Acceptance criteria

**How to read the tags.** Each AC ends with a bracket:
- **Platform:** `Android v1` (built and tested on Android now; the code is platform-neutral, and the same AC applies to the iOS build later), or `Android v1 · iOS later: <difference>` where the iOS build differs, or `iOS later` for iOS-only items (section 6.3).
- **Stage:** **D** = required before the dogfood APK is paired with agentbox or used daily; **P** = required for phase (b) (pilot or public listing), not for dogfood.
- **Sources:** SR-x (Security), L-x (Legal), FN-x (Finance, ids in 10.3), G-x (Engineering guard rail), R-x (VP ruling).

"Connector" means the HQ Hermes plugin (`hq-connector`).

### F1. Pairing and backends

- **AC-1** A fresh install with no backends shows one screen: "Add a Hermes backend" with Scan QR, Enter code and "I was invited". No forced tour, and no sign-up or account screen anywhere. [Android v1 · D]
- **AC-2** `hermes hq pair` runs only on an authenticated backend surface (CLI or the connector's dashboard tab). It prints a QR code carrying a secret of ≥128 bits and an 8-character manual code (≥40 bits). Both work once and expire after 5 minutes. The manual code is invalidated after 5 wrong attempts. A reused code fails with "This code was already used". [Android v1 · D · SR-2]
- **AC-3** Before pairing, the app shows backend display name, Hermes version, connector version, URL host and, while scope is full, "This phone will be able to do anything you can do on <backend>". The user must tap "Pair this phone". [Android v1 · D · SR-11, B.2.4]
- **AC-4** Pairing creates two non-exportable P-256 keys in Android Keystore (StrongBox when present, TEE otherwise, attestation requested): a transport key with no per-use authentication, and an approval key that needs a Class 3 biometric for each use. The device's public key is bound into the pairing redemption. The app never receives or stores `API_SERVER_KEY`, the dashboard password, a provider key or a Nous token. No RSA or Ed25519 keys anywhere. [Android v1 · iOS later: Secure Enclave P-256 (I2) · D · SR-1, SR-3, G5]
- **AC-4a** Access tokens are minted by proof of possession: the phone signs a fresh server nonce with the transport key, and the connector checks the signature and the revoke list. Tokens live ≤60 s in dogfood and ≤5 min in phase (b). No refresh token is stored on the phone. The WebSocket authenticates with a ws-ticket sent as a subprotocol, so no credential ever appears in a URL. [Android v1 · D · SR-5, SR-9]
- **AC-5** Pairing needs a Class 3 fingerprint on the phone, and a confirmation on the issuing backend surface ("Pair 'Kuda Pixel'? [Confirm]"). The confirmation is on by default for BYO (the operator can turn it off) and always on for managed backends. [Android v1 · D (BYO) / P (managed) · SR-2, SR-12]
- **AC-6** Managed invites (`hermes hq invite`): single use, secret ≥128 bits, delivered as a verified App Link. Redeeming one creates a pending device that Muchiround ops confirm on the issuing surface; until then the customer sees "Waiting for <Business> to confirm this phone". Invite lifetime is **open (D-1)**: Product proposes 72 h, Security's SR-2 says ≤5 min. Invites scoped to listed profiles need SR-8. [Android v1 · P · SR-2, SR-8, D-1]
- **AC-7** Release builds refuse every `http://` URL, loopback included. Debug builds allow loopback and emulator addresses only. Only system CAs are trusted (no user CAs). Certificate errors block the connection with no "continue anyway". When the QR carried an `fp`, the app pins that SPKI fingerprint (always on for managed backends). [Android v1 · iOS later: ATS config (I1) · D · SR-17, SR-26, L-16]
- **AC-7a** When `/api/status` reports the `basic` password provider on a public address, the pairing screen and the backend detail show a red warning: "This backend is protected only by a password on the public internet." It links to the setup guidance (private network, or OAuth/OIDC). [Android v1 · P · SR-26]
- **AC-8** At least 10 paired backends, each with an editable name and colour. The switcher shows connected, reconnecting, offline (last seen) or revoked. [Android v1 · D]
- **AC-9** Only the foreground backend holds a socket. A second socket opens only while another profile's turn streams (cap 2). Background backends update Inbox counts through REST on app open and pull-to-refresh, and through push. [Android v1 · D · G6]
- **AC-10** The roster lists the backend's profiles (all of them in dogfood). Per-device profile scoping arrives with SR-8. If two backends share a profile name, it shows as `name · backend`. [Android v1 · D (list) / P (scoping) · SR-8]
- **AC-11** Each backend's device list shows every paired device (name, platform, paired at, last seen, "this device"). Revoking another device needs a fingerprint. A revoked device fails at its next token mint (within one token lifetime), its live sockets are closed by the connector, and it shows "This phone was removed from <backend>" with Remove. The `devices:manage` scope is phase (b). [Android v1 · D · SR-7, SR-12, SR-8]
- **AC-12** `hermes hq devices list|rename|revoke` works on the backend with no app present. [Android v1 · D · SR-7, L-18]
- **AC-13** "Remove this backend" wipes the backend's keys and cached data from the phone, deletes the relay registration, and revokes the credential on the backend. If revoke fails, it says so and shows the CLI command. "Delete my data" (More) does the same for every backend. [Android v1 · iOS later: Keychain clearing on first launch (G10, built now) · D (remove) / P (Delete my data, web deletion page) · L-8, SR-19]
- **AC-14** The connector declares a supported Hermes range (`>=0.22.2,<0.23` at baseline). Outside it, pairing or connecting shows "This backend runs Hermes X; HQ needs Y–Z" and no chat surface. [Android v1 · D · R9, SR-32]
- **AC-14a** On start-up the connector checks that `voice.client_direct` is false and that the dashboard isn't gated by the `basic` provider on a public, non-loopback address. If either fails, it refuses to start on a managed backend, and warns on BYO (CLI log plus a warning card in the app). [Android v1 · D · SR-30, SR-31, B.2.7]

### F2. Chat (Desktop core)

- **AC-15** New chat with any roster profile. The first token renders within 2 s of the backend emitting it, measured on Wi-Fi on Kuda's phone. Tool calls show as collapsible rows (name, one-line summary, status) that expand to args and result. [Android v1 · D]
- **AC-16** Reasoning blocks are collapsed by default. Markdown, code (with copy), tables and inline math render natively, with no HTML or JS execution. Links open in the external browser with the domain shown first. [Android v1 · D · SR-25, L-16]
- **AC-17** While a turn runs, Send becomes "Steer" (`session.steer`, "Steer queued for next checkpoint"). Stop sends `session.interrupt`, and the turn ends "Stopped". [Android v1 · D]
- **AC-18** Messages sent while busy go into a visible queue above the composer. Each can be deleted. The queue comes from the gateway, so a second device sees it too. [Android v1 · D]
- **AC-19** Approvals and clarify in the open session render inline as cards and use the inbox's delivery and rules (AC-21 to AC-27). Answering in one place resolves it in both. [Android v1 · D]
- **AC-20** Sessions: list per profile (newest first, title, preview, last active; Bot Mode hidden rows excluded, with a profile row opening its "Bot Chat" resolved by title, never by stored id); search by title and id; resume from the tail, paged 30 messages at a time; branch (`session.branch`, named "<title> (branch)"); inline rename (`session.title`, conflict message "A session with this title already exists"); archive with Undo. [Android v1 · D]
- **AC-20a** Model picker per chat from `model.options`; it affects this chat only. A switch the gateway flags as risky needs a confirmation. [Android v1 · D]
- **AC-20b** A context-usage meter in the chat header. [Android v1 · D]
- **AC-20c** The live subagents strip shows count, names and elapsed time. Stop (`subagent.interrupt`) is behind a confirmation. [Android v1 · D]
- **AC-20d** The task/todo list shows above the composer when the turn has todos. [Android v1 · D]
- **AC-20e** Drafts are saved per session on the phone (encrypted, SR-19) and survive app kill and a lost session ("Restored your unsent message"). [Android v1 · D]
- **AC-20f** Typing `/` lists `commands.catalog` entries with desktop disposition, including skill and quick commands, and dispatches through stock `slash.exec` / `command.dispatch`. [Android v1 · D]
- **AC-20g** Sudo, secret and vault prompts show as read-only cards: what is asked, by which profile, plus "Answer on Desktop or the CLI" and Deny/Cancel. The phone never collects a secret in v1. **Open (D-2).** [Android v1 · D · SR-1, SR-21]

### F3. Voice and attachments

- **AC-31** Dictation: hold-to-talk or tap-to-toggle records on the phone (`expo-audio`) and sends audio to the backend relay (`/api/audio/transcribe` or `/api/audio/transcribe-stream`). The transcript lands in the composer for review and is never sent automatically. [Android v1 · D · SR-1]
- **AC-32** "Read replies aloud" can be turned on per device. Audio comes from the backend (`/api/audio/speak` or `speak-stream`), plays through the phone's audio session, ducks other audio, and Stop is always one tap. [Android v1 · D]
- **AC-33** Recording stops when the app leaves the foreground. Playback also stops when the app leaves the foreground in v1 (locked-screen playback needs a media foreground service: v1.x candidate, 6.2). [Android v1 · iOS later: background audio mode, same v1.x decision · D · G6]
- **AC-34** The app never calls `GET /api/audio/voice-config` and never receives provider credentials. A test asserts that no provider key appears in the app's memory or logs in the dogfood build. [Android v1 · D · SR-1, SR-30]
- **AC-35** Images from camera and library are resized to a long edge ≤2048 px and re-encoded (JPEG/WebP) before upload with `image.attach_bytes` (backend limit 25 MiB). The user sees a thumbnail and can remove it before sending. [Android v1 · D]
- **AC-36** Files (Storage Access Framework picker) go through `file.attach` with a client-enforced 25 MiB cap. PDFs go through `pdf.attach` (50 MiB, 25 pages). Anything over a limit is refused before upload, with the limit in the message. If the backend lacks poppler (error 5028), the app says "This backend can't read PDFs yet" and keeps the draft. [Android v1 · iOS later: Files app picker · D · SR-10]
- **AC-37** Share into HQ from another app's share sheet: text, a URL, an image or a file. The user picks a backend and profile (default: last used) and lands in a draft, never an automatic send. Input is size-capped and type-checked. **Open (D-6):** needs one exported `ACTION_SEND` activity. [Android v1 · iOS later: share extension (I4) · D · SR-20, D-6]
- **AC-38** Upload progress shows for attachments over 1 MB. A failed upload keeps the draft and the attachment, with Retry. [Android v1 · D]

### F4. Decisions inbox

- **AC-21** The Inbox is home and lists every open item from every paired backend (approvals, clarify, `needs_input`, and integration asks if enabled), T1 first, then oldest first. It updates live for the foreground backend and on open and refresh for the others. [Android v1 · D]
- **AC-22** A collapsed item shows source, backend, profile, question and age. T0 items show the recommended option as the primary button plus "Other options". T1 items show "Review" and "Deny"; nothing approves from the collapsed state. [Android v1 · D · SR-11, SR-21]
- **AC-23** The T1 detail screen shows everything listed in 8.1 (full command, never ellipsised; target; diff for merges; the agent's reason; any smart-approval verdict). Options are **Approve once** and **Deny** only; `session`, `always` and `all` never appear. Deny has the default focus. Approve is a hold-to-confirm that is enabled only after the screen has been visible for 1 s, followed by a `BiometricPrompt` (`BIOMETRIC_STRONG`) whose `CryptoObject` signs `H(request_id ‖ kind ‖ content hash ‖ server challenge ‖ expiry)`. No PIN fallback. If the phone has no Class 3 biometric enrolled, Approve is disabled with "This phone can't approve high-risk actions. Deny here, or approve on Desktop." [Android v1 · iOS later: Face ID / Touch ID with Secure Enclave key (I2) · D (client-side) / P (server-verified, SR-13) · SR-11, SR-12, SR-21, B.6]
- **AC-23a** Anti-fatigue: T1 and T0 are grouped separately, the Inbox header shows today's high-risk approval count, and more than 10 high-risk approvals within 10 minutes show a "Slow down" interstitial before the next one. [Android v1 · D · B.6]
- **AC-23b** If the biometric enrolment changes, the approval key becomes unusable. The app says "Fingerprints changed on this phone. Re-pair to approve high-risk actions." Deny and T0 keep working. [Android v1 · D · SR-12]
- **AC-24** A `needs_input` reason containing a block of this exact shape:
  ```
  Options:
  - A: <text>
  - B: <text>
  Recommended: A
  ```
  renders A and B as buttons with A recommended. Any other reason renders as text with "Answer and unblock" (free text required). The format is published in the connector README and a Muchiround skill (FU-4). [Android v1 · D]
- **AC-25** Answering a `needs_input` item posts `Decision via HQ (<owner label>, <UTC time>): <answer>` and then unblocks the card. If either step fails, nothing is recorded as delivered, and the item shows Retry. [Android v1 · D]
- **AC-26** From slice S7, every answer writes a decision record (fields in 8.1, including device_id) on the backend before delivery. Records are append-only: the connector has no update or delete API for them. History shows records per backend, filterable by profile and kind. Before S7, History shows "Decision history arrives with the next update". In phase (b), records ship off-box, append-only, with alerting. [Android v1 · D (local log) / P (off-box) · SR-6, SR-27]
- **AC-27** An item already answered elsewhere or expired shows "Already answered on <surface> at <time>" (or "Expired"), delivers nothing, and is recorded as `superseded` or `expired`. [Android v1 · D]
- **AC-28** Snooze (1 h, or until 08:00 local) hides an item on this device only. It reappears when the snooze ends or the item changes. [Android v1 · D]
- **AC-29** Merge and deploy asks are delivered only as decisions to the owning agent. An automated test proves that neither the app nor the connector's HQ-facing API contains a call to GitHub merge endpoints or deploy endpoints. [Android v1 · D · R6]
- **AC-30** If the agent declines after Approve merge or Approve deploy, the item shows in History as "Agent declined: <reason>". The original decision record is unchanged. [Android v1 · D]

### F5. Push

- **AC-39** Push is an FCM data-only message with exactly `{v, b, e, p}` (opaque backend id that is random per pairing, opaque event id, priority bit). The relay stores only `(backend_id, device_push_token, platform, created_at)`, authenticates each backend with its own key, can send only to devices registered to that backend, rate-limits per backend, logs no payloads, and is not hosted on agentbox or the product hosts. The FCM service-account key lives only on the relay host or in a secrets manager, in a Firebase project owned by Kudapara. [Android v1 · iOS later: APNs sender behind the same `PushProvider` interface (I3) · D · SR-14, SR-16, SR-18, L-19, G7, FN-5]
- **AC-39a** On a push, the app fetches the event from the backend over authenticated TLS for up to 10 s and builds the notification locally (kind + local backend nickname, no content). If the fetch fails, it posts a generic notification on the channel the priority bit selects. It never renders text from the relay. [Android v1 · iOS later: Notification Service Extension with a placeholder alert (I3) · D · SR-15]
- **AC-40** Each event in 8.2 can be turned on or off per device. `hq.security` can't be turned off in the app; if the user disables it in system settings, More → Notifications shows a warning. Defaults match the table. [Android v1 · D]
- **AC-41** Tapping a push opens the exact item (inbox item, chat, card or brief) after fetching it. If it's gone, the app says so and opens the Inbox. Notifications carry no approve action. [Android v1 · D · SR-15]
- **AC-42** One notification group per backend; events within 60 s collapse. The launcher badge (where supported) equals open decisions across backends and resets to the true count on app open. [Android v1 · D]
- **AC-43** Quiet hours per device: only `hq.decisions.urgent` and `hq.security` alert, and only if "Let urgent through" is on. Per-backend mute for 1 h, 8 h, until 08:00, or until turned off. [Android v1 · D]
- **AC-44** At most 10 alerting pushes per backend per hour; then silent, with the count rolled into the next one. [Android v1 · D · SR-16]
- **AC-45** p95 push latency from the event on the backend to the notification on Kuda's phone is ≤30 s over a 7-day dogfood window. Relay hosting stays inside Finance envelope (a). [Android v1 · D · FN-2, FN-5]

### F6. Board

- **AC-46** The Board tab appears only when the backend's Kanban API answers. Views: By status (default), By assignee, Stuck; board selector when there are several boards. [Android v1 · D]
- **AC-47** Stuck lists blocked cards by age with block kind, and `todo` cards whose parent has been blocked, crashed or `gave_up` for more than 24 h. [Android v1 · D]
- **AC-48** Card detail as in 8.3. The worker log is behind Details. [Android v1 · D]
- **AC-49** Comment and "Unblock with comment" work and show in Desktop's Kanban view within 5 s. [Android v1 · D]
- **AC-50** Creating, assigning, archiving, linking or re-prioritising cards isn't possible from the app in v1. [Android v1 · D]

### F7. PRs and deploys

- **AC-51** Off by default. With `integrations.github` enabled, ask items and card detail show PR title, repo, checks, review state, diff stat, changed files and the first 200 lines of the diff ("Open full diff" opens the browser), fetched through the backend's own `gh`. The app holds no GitHub token. [Android v1 · D · SR-11, R6]
- **AC-52** Answers are Approve merge (T1, AC-23 rules), Request changes (text required) and Hold, delivered under AC-29 and AC-30. [Android v1 · D]

### F8. Briefs

- **AC-53** `hermes hq brief publish <file> --kind daily|weekly --title <t>` (and an agent tool) adds a brief to the backend's feed. The Ops tab → Briefs section appears once a feed has at least one brief (R-OPS-1, section 4). [Android v1 · D]
- **AC-54** Briefs render natively (headings, lists, tables, links, lazy images), show unread state, and keep the last 30 per backend offline, encrypted. [Android v1 · D · SR-19, SR-25]
- **AC-55** `hq-decision:<item_ref>` in a brief renders as an inline decision chip using the inbox flow, or "Already decided". [Android v1 · D]

### F9. Cross-cutting, security, legal

- **AC-56** Optional app lock (fingerprint) on open; on by default for managed backends, where the invite sets the policy. [Android v1 · D (optional) / P (managed default)]
- **AC-57** Offline: the app opens with the cached Inbox (marked stale with age), the last 50 messages of each recent session, and cached briefs. Answering offline queues nothing: "You're offline — decisions need a connection." [Android v1 · D]
- **AC-58** After returning to the foreground, the foreground backend's socket is ready within 3 s p50 on Wi-Fi. Open requests replay through `open_requests`, and the client sends `client.capabilities {"server_requests": true}` after `gateway.ready` on every connection. A gap longer than the replay ring falls back to `session.resume`. [Android v1 · D]
- **AC-59** Transcript loading never fetches more than 30 messages per request. History images load lazily when visible. [Android v1 · D]
- **AC-60** Accessibility: Android font scale up to 200% without clipping primary actions; every control labelled for TalkBack; tap targets ≥48 dp. [Android v1 · iOS later: Dynamic Type, VoiceOver, 44 pt · D]
- **AC-61** More → About → "Open-source licences" lists every bundled package with its licence text, including the full MIT text with "Copyright (c) 2025 Nous Research". The About screen carries Legal's non-affiliation wording verbatim (Legal 2.3) with the final app name. `THIRD_PARTY_NOTICES` is generated at build time, and CI fails on any GPL, AGPL, LGPL or unlicensed dependency until Legal clears it. Present from the first build. [Android v1 · D (licences, scan) / P (wording with final name) · L-4, L-5]
- **AC-62** Crash and diagnostic reporting is opt-in, sends no message content, commands or tokens, and is described in the Privacy notice. Any crash SDK needs Legal's clearance first and is declared in Data safety. [Android v1 · P (for any SDK) · L-6, SR-22]
- **AC-63** The connector ships contract tests against `gateway-contract.openrpc.json` for every method the app uses, for the pinned range, and CI fails on drift. [Android v1 · D · R9, SR-32]
- **AC-64** No tokens, pairing secrets, commands or message content in logcat, crash reports or analytics. Release builds strip debug logging. [Android v1 · D · SR-22]
- **AC-65** Local data: keys in Keystore; small secrets in `expo-secure-store`; cached content (messages, briefs, drafts) encrypted with a Keystore-wrapped key; excluded from Auto Backup; wiped for a backend on revoke or removal. [Android v1 · D · SR-19, G10]
- **AC-66** Every Android component sets `exported` explicitly. Only the launcher activity and the verified App Links handler are exported (plus the share target if D-6 allows it). [Android v1 · D · SR-20]
- **AC-67** Nothing supplied by a backend or connector is executed: no WebView JS bridges, no remote UI code. EAS Update is used for fixes within reviewed functionality and can never change native permissions or security config. [Android v1 · D · L-16, SR-23, SR-25]
- **AC-68** The client caps WebSocket frame size and attachment size per backend (no reliance on the server's 384 MiB frame limit). An oversized frame closes that connection with an error, not the app. [Android v1 · D · SR-10]
- **AC-69** Credentials and state are isolated per backend: a backend can never read another backend's tokens, data or decision items. [Android v1 · P · SR-24]
- **AC-70** Every agent message has "Report this response". With the user's explicit consent it sends only the excerpt the user selects to Kudapara's report endpoint, and the published contact point is shown. [Android v1 · iOS later: same, 4.7 · P · L-9]
- **AC-71** The app and its listing show no prices, purchase buttons, payment links or sign-up flows that lead to payment. Managed backends are sold off-app. [Android v1 · D (standing rule) · L-10, FN-8]
- **AC-72** Managed onboarding shows, before first use, a consent screen naming the model providers the agent uses and the transfer abroad, and records the business customer's consent (version, timestamp) on their backend. [Android v1 · iOS later: also satisfies 5.1.2(i) · P (managed) · L-12]
- **AC-73** Release signing and updates: the APK signing key and any OTA code-signing key are held in the company vault, never in git or on a worker box; the signing-cert SHA-256 is recorded in the app repo; EAS Update uses runtime version policy `fingerprint`; OTA updates are end-to-end code-signed (**open, D-7**); EAS internal-build links require an Expo login. [Android v1 · D · SR-23, L-19, FN-3]
- **AC-74** Store metadata: no "Hermes" in the app name, icon, developer name, short description or package id; package under `com.kudapara.*` (**D-3**); "Hermes Agent" at most twice in the full description, referentially, with the non-affiliation sentence; target audience 18+ with an honest IARC answer; Data safety form matches the build (messages, audio, attachments, device ids collected for app functionality; encrypted in transit; deletion available). [Android v1 · P · L-3, L-5, L-6, L-20]
- **AC-75** A reviewer demo backend: a sandboxed agent with no real tools and no Muchiround or user data, with test credentials in Play Console. [Android v1 · P · L-17]

### F10. Android conventions

- **AC-76** Back: system back and predictive back work on every screen as 6.1 defines. Back from an approval sheet or biometric prompt delivers nothing. Back never discards a draft. No action is reachable only through back. [Android v1 · iOS later: edge swipe-back on the same stack (I4) · D · G9]
- **AC-77** The six channels in 8.2 exist from first launch with the importances shown. More → Notifications shows each channel's on/off state and opens the system channel settings. [Android v1 · iOS later: categories and interruption levels (I3) · D · G7]
- **AC-78** Runtime permissions are requested in context (notifications after first pairing on Android 13+, camera on first scan, microphone on first dictation), each with a one-line purpose. The manifest requests no background location, contacts or SMS permission. A denied permission shows a fix card with "Open settings". [Android v1 · iOS later: purpose strings in the same `app.config.ts` · D · Legal 3.6]
- **AC-79** Edge-to-edge layout with safe-area insets; light and dark follow the system; checked with gesture and 3-button navigation. [Android v1 · D · G9]
- **AC-80** The manifest has no `FOREGROUND_SERVICE` permission, and nothing in the core flow holds a background connection (checked against the prebuild output in CI). [Android v1 · D · G6]
- **AC-81** Invite and push-tap routes are verified App Links (`assetlinks.json` hosted on the chosen domain, with `apple-app-site-association` reserved on the same domain). The `hq-pair:` URI is accepted only from the in-app scanner. [Android v1 · iOS later: universal links · D (push routes) / P (invites) · SR-20, G11]
- **AC-82** `FLAG_SECURE` is set on approval, pairing and secret-prompt screens (and their recents thumbnails), and overlay windows are hidden on approval screens where the OS supports it. [Android v1 · D · SR-21]

(AC numbers from v1.0 are kept so references stay valid. New ACs are suffixed (4a, 7a, 14a, 20g, 23a, 23b, 39a) or numbered 64–82.)

---

## 10. Review requirements register

Every Security, Legal and Finance id, where it lives in this PRD, and its stage. "Not a PRD item" means the requirement is real but owned and verified outside the app's ACs; it is still a gate.

### 10.1 Security (Anton, PR #156)

| Id | Requirement (short) | Where in PRD | Stage |
|---|---|---|---|
| SR-1 | No Hermes API key, dashboard password, provider key or Nous token on the phone | AC-4, AC-31, AC-34, AC-20g; 3.1 | D |
| SR-2 | Pairing from an authenticated surface; ≥128-bit QR / ≥40-bit code + 5 attempts; TTL ≤5 min; single use; confirmation (required for managed) | AC-2, AC-5, AC-6 (D-1) | D (confirmation P) |
| SR-3 | Non-exportable P-256 key in Keystore (StrongBox if present); platform-neutral protocol | AC-4 | D |
| SR-4 | Key attestation and Play Integrity verified at pairing for managed | Phase (b) backlog; G8 says pairing must not depend on it | P |
| SR-5 | Access tokens ≤5 min (dogfood ≤60 s), proof of possession, no refresh token | AC-4a | D |
| SR-6 | device_id on every session; logged on auth, pair, revoke, approval | AC-26, decision record (8.1) | D |
| SR-7 | Per-device revoke from CLI, dashboard, another device; within one TTL; sockets closed | AC-11, AC-12 | D |
| SR-8 | Server-enforced scope; `admin` never granted to a phone by default | AC-6, AC-10, AC-11 (scoping parts); 3.1; Q-2 | **P (launch-blocking)** |
| SR-9 | No credentials in URLs; WS ticket subprotocol; TLS only | AC-4a | D |
| SR-10 | Size caps on frames and attachments | AC-36, AC-68 | D |
| SR-11 | Approval screens show full command, target, diff for merges | AC-3, AC-22, AC-23, AC-51 | D |
| SR-12 | Class 3 biometric with CryptoObject signature for high-risk approvals and pairing; no PIN | AC-5, AC-11, AC-23, AC-23b | D (client) / P (server-verified) |
| SR-13 | Connector approval mediator: verify signature, reject replay, downgrade session/always/all | AC-23 (stage P); 3.4 | P |
| SR-14 | Content-free FCM data-only payload | AC-39 | D |
| SR-15 | Push is a wake-up hint; content fetched over TLS; no approve in notifications | AC-39a, AC-41 | D |
| SR-16 | Relay: per-backend key, targets only own devices, rate limits, no payload logs, not on agentbox | AC-39, AC-44 | D |
| SR-17 | Cleartext off, system CAs only, optional SPKI pin | AC-7 | D |
| SR-18 | Push credentials only on relay host / secrets manager; rotation documented | AC-39 | D |
| SR-19 | Local secrets in Keystore / secure-store; content cache encrypted and minimal; backup exclusion; wipe on revoke | AC-13, AC-20e, AC-54, AC-65 | D |
| SR-20 | Explicit `exported`; only launcher + verified App Links; pairing URI only from scanner | AC-66, AC-81; AC-37 (D-6) | D |
| SR-21 | FLAG_SECURE and overlay hiding; Deny default focus; hold-to-confirm | AC-20g, AC-22, AC-23, AC-82 | D |
| SR-22 | No secrets, commands or content in logs, crash reports, analytics | AC-62, AC-64 | D |
| SR-23 | Signing and OTA keys in vault; cert fingerprint recorded; OTA end-to-end signed; OTA can't alter native config | AC-67, AC-73 (D-7) | D |
| SR-24 | Per-backend isolation in the app | AC-69; 5.3 | P |
| SR-25 | No HTML/JS from backend content; native markdown; external links show domain | AC-16, AC-54, AC-67 | D |
| SR-26 | Show backend auth posture; refuse http:// in release | AC-7, AC-7a | P (warning) / D (http refusal, via SR-17) |
| SR-27 | Audit trail shipped off-box, append-only, alerting (managed) | AC-26 | P |
| SR-28 | Managed: one VM per tenant, no east-west, no shared users or daemons | Not a PRD item (ops/infra); gate for the pilot | P |
| SR-29 | Managed: customer secrets only on their VM; break-glass via bastion, logged | Not a PRD item (ops); the app never collects provider keys (AC-20g, AC-34) | P |
| SR-30 | `voice.client_direct: false` on every backend; connector refuses (managed) / warns (BYO) | AC-14a, AC-34; 3.1 | D |
| SR-31 | Managed internet-exposed: no `basic` provider; OAuth/OIDC + device provider; edge rate limits; tunnel | AC-14a (check); otherwise ops | P |
| SR-32 | Version pinned; range declared; contract tests; staged upgrades | AC-14, AC-63 | P (staged upgrades) / D (range, tests) |
| SR-33 | agentbox has containment A.4 a–d applied before the APK pairs with it | Section 17 dependency; D-5 | **D (blocks pairing)** |

Security follow-ups F-0 to F-9 are Security's proposals and are not repeated here. F-0 (containment on agentbox, and confirming the 7 dashboard logins) and F-6 / F-7 (connector security parts, relay) are on the dogfood critical path (section 17).

### 10.2 Legal (Harvey, PR #158)

| Id | Requirement (short) | Where in PRD | Blocks |
|---|---|---|---|
| L-1 | Kudapara Pty Ltd publishes; Play organisation account; DDA accepted with Kuda's approval (K-1) | S9 dependency; D-3 | Play internal testing |
| L-2 | D-U-N-S, kudapara.com verified, kudapara.com email, public contact details (K-2) | S9 dependency | Play internal testing |
| L-3 | Public name without "Hermes", cleared; package `com.kudapara.*` (K-3) | AC-74; D-3 | Public listing |
| L-4 | Open-source licences screen, `THIRD_PARTY_NOTICES`, lockfile licence scan | AC-61 (in S0) | Distribution beyond Kuda's phone |
| L-5 | Non-affiliation wording; no Nous logos | AC-61, AC-74 | Public listing |
| L-6 | Privacy notice live and linked; Data safety matches build | AC-62, AC-74 | Closed testing and public |
| L-7 | App Terms live and linked | Phase (b) backlog: More → About links Terms (P) | Public listing |
| L-8 | In-app remove backend / delete my data, plus web deletion page | AC-13 | Public listing |
| L-9 | "Report this response" and published contact; handling routine | AC-70 | Public listing |
| L-10 | Consumption-only: no prices or pay flows | AC-71 | Public (standing rule) |
| L-11 | Managed Service Agreement, AUP, DPA, subprocessor list | Not a PRD item; gate for the first external managed customer | P (managed) |
| L-12 | Managed onboarding consents (sensitive data, transfer, model providers) | AC-72 | P (managed) |
| L-13 | HQ in Kudapara's POTRAZ DP1 application and transfer notice | Not a PRD item; gate | Public in Zimbabwe / any ZW managed customer |
| L-14 | POPIA Information Officer; PAIA manual lists HQ | Not a PRD item; gate | Public in South Africa |
| L-15 | No EEA/UK distribution until a GDPR pass (K-4) | Non-goal 13; listing countries | Public in EEA/UK |
| L-16 | TLS-only transport; no remote executable UI; EAS Update for fixes only | AC-7, AC-16, AC-67 | Public (and closed testing) |
| L-17 | Reviewer demo backend with test credentials | AC-75 | Production access |
| L-18 | Incident runbook: lost device = revoke first; breach notices | AC-12 enables it; runbook is Security's (FC-5) | Public (recommended before internal testing) |
| L-19 | Expo, Firebase, Google Cloud accounts in Kudapara's name; keys escrowed | AC-39, AC-73; S0 and S7 dependency | Before first Play upload |
| L-20 | Target audience 18+; honest IARC answers | AC-74 | Public listing |
| L-21 | Apple items (enrolment, 4.2.7, 5.1.2(i), IAP) | Section 6.3 (I1, I4) | iOS decision |

Legal's Kuda decisions K-1 to K-9 stay with Legal and are not repeated in my questions (section 15). Where my questions touch one, I say so.

### 10.3 Finance (Warren, PR #153 v1.1). Ids FN-1 to FN-12 assigned here, with the source section

| Id | Requirement (source) | Where in PRD | Stage |
|---|---|---|---|
| FN-1 | Two phases, two envelopes: (a) dogfood = internal tooling `hq_internal_tooling`; (b) public = `hq_mobile`, starts only on a CEO decision (§6.2, §6.3 item 1) | Section 2 phases; Q-3 | D / P |
| FN-2 | Envelope (a): ≤ $25 one-off, ≤ $30/mo, worst case $205 over 6 months; Finance approves inside it on the card (§6.2a) | AC-45; section 17 | D |
| FN-3 | EAS cloud builds are the default; start on Free, Starter ($19/mo) when the queue blocks or builds pass 15/month; local Gradle on agentbox not approved while free disk < 40 GB (§1.1) | S0; AC-73; D-7 | D |
| FN-4 | Envelope (b): ≤ $50 one-off, ≤ $75/mo (§6.2b) | Phase (b) | P |
| FN-5 | Push relay on a separate small VM (CX23 + IPv4 + backups, $8.39/mo; CX33 fallback if CX23 is unavailable); FCM at no cost; APNs later with no new relay cost (§1) | AC-39, AC-45; S7 | D |
| FN-6 | No tenant VMs in phase (a). Pilot: at most 3 tenants, named and approved by Kuda, torn down within 7 days of the pilot's end (§6.2b, §6.3 item 2) | Section 2; non-goal 7 | P |
| FN-7 | Model tokens are BYO key by default; no tokens bundled in a flat price; resale only as prepaid metered credits at cost + 20%, after a Kuda exception (§2.2, §6.3 item 4) | Non-goal 6; AC-72 names providers | P |
| FN-8 | Free consumption-only app; managed hosting sold on the web (Starter $29 / Standard $49 / Pro $129, BYO key) (§3.2 option A) | AC-71 | D (standing rule) |
| FN-9 | Billing for managed hosting goes through the existing Pay-gem processors (Pesepay for Zimbabwe via ZimCo, Paystack via Kudapara), no second payments stack (§4) | Not a PRD item (outside the app); FU-11 | P |
| FN-10 | Needs Kuda's explicit exception: EAS Production ($199), recurring vendor > $75/mo, dedicated tenants, paid acquisition, contractors / a Mac / test devices, new payment accounts, local Android toolchain (§6.3) | Section 17; D-7 | D / P |
| FN-11 | Apple Developer Program, iOS builds and App Store work are out of v1 (later, iOS decision) (§1, §6.3 item 10) | Section 6.3 | iOS decision |
| FN-12 | Pilot → public gate: ≥2 pilot tenants paying list price for 2 consecutive months; measured support hours within assumption; Legal verdict on consumption-only (§6.4) | Section 14 exit gates | P |

### 10.4 Engineering guard rails (Linus, PR #155 §12.3)

G1 (CNG, no committed native dirs), G2 (iOS bundle and prebuild on every PR), G3 (native deps must support iOS), G4 (platform code only behind adapters) and G5 (P-256 only) are CI rules for S0 onward. They are referenced where they shape an AC: G5 → AC-4; G6 → AC-9, AC-33, AC-80; G7 → AC-39, AC-77; G8 → SR-4 row; G9 → AC-76, AC-79; G10 → AC-13, AC-65; G11 → AC-81; G12 → section 6.2. Acceptance for G1–G4 is "the CI job exists and is a required check" (S0 done-definition).

---

## 11. Disagreements for Nick to rule on

Each row: the conflict, who holds which position, my recommendation, and what it blocks. D-4 is already ruled; it is listed so the record is complete.

| # | Topic | Positions | Product recommendation | Blocks |
|---|---|---|---|---|
| D-1 | Managed invite lifetime | **Product (AC-6, v1.0):** a 72 h single-use invite link, so a non-technical customer can open it when convenient. **Security (SR-2):** pairing TTL ≤5 min, confirmation on the issuing surface required for managed. | Keep confirmation (it meets SR-2's intent): redeeming the link only creates a *pending* device that ops confirm. Allow the link itself to live 72 h, with a ≥128-bit secret, single use, revocable by ops, and bound to the customer's label. A 5-minute window would need ops and the customer on a call for every phone. Anton to accept or set another lifetime. | Phase (b) pilot only (S1 builds BYO pairing; invites are not in dogfood) |
| D-2 | Sudo / secret / vault prompts on the phone | **Engineering (A4):** sudo sheets in the approvals slice. **Product (v1.0, AC-20g):** read-only in v1 ("Answer on Desktop or the CLI", plus Deny); answering is v2. **Security:** treats secret/sudo prompts as high risk (biometric, FLAG_SECURE) if they are ever answered. | Read-only plus Deny in v1. Typing a sudo password or a secret into the phone and sending it over the network is exactly what SR-1 keeps off the device, and Kuda answers these at a desk today. Revisit in v2 with Security's design. Removes some A4 scope. | S3 scope |
| D-3 | Publisher and Android application id | **Engineering (§12.2):** ids `com.muchiround.hq.dev` / `.preview` / `com.muchiround.hq`; Play organisation account "under Muchiround LLC". **Legal (L-1, L-3, ruling 1.2):** Kudapara Pty Ltd publishes, on a Play organisation account; package id under `com.kudapara.*`. | Follow Legal: it rules on entities. Use `com.example.hq.dev` / `com.example.hq.preview` from S0 and keep the production id a placeholder until the public name is chosen (L-3). The production id can never change after the first Play upload; changing the preview id later forces Kuda to reinstall and re-pair. | S0 (ids), S9 (Play upload) |
| D-4 | R2 "scoped" device credentials (Linus's objection) | **Linus (§2.4):** scope is impossible without a core change; every verified session reaches all of `/api/*`, including pty, config and `voice-config`, which returns provider keys to any signed-in client. **Anton (B.2.2):** agrees on the facts and rules. | **Ruled by Anton; Product takes the ruling** (section 3.1): full scope for dogfood only, with SR-3/5/6/7/9/12/30/33; `voice.client_direct: false` everywhere (SR-30, containment A.4 d); server-enforced scope (SR-8, upstream route-scope PR F-4) blocks the public launch. Nick: confirm only. Kuda: Q-2 (contacting Nous). | Public launch (SR-8) |
| D-5 | How the dogfood phone reaches agentbox | **AMENDED by Kuda (A-2):** no third-party VPN or app. The app connects directly over HTTPS to a dedicated HQ hostname served by the `hq-connector`, with device-key auth. Caddy admits only the connector's and the app's paths there; the dashboard password login is never exposed on it. Security defines the allowlist. | (superseded) | S1 (pairing with agentbox) |
| D-6 | Share into HQ (AC-37) vs exported components | **Product (AC-37):** share sheet into a draft is v1 (the phone's equivalent of drag-and-drop). **Security (SR-20):** only the launcher and verified App Links are exported. A share target needs one exported `ACTION_SEND` activity. | Amend SR-20 to allow one exported `ACTION_SEND` activity that only creates a draft (never sends, never pairs, never answers a decision), with size caps and type checks. If Anton declines, AC-37 moves to v1.x. | S4 scope |
| D-7 | Code-signed OTA updates in dogfood | **Security (SR-23):** if EAS Update is used, end-to-end code signing is mandatory, dogfood included. **Engineering (§12.2):** which EAS plan includes code signing is UNVERIFIED; Security to decide whether dogfood needs it. **Finance (FN-2, FN-10):** envelope (a) is ≤ $30/mo; EAS Production ($199/mo) needs a Kuda exception. | S0 checks the plan first. If signing works on Free or Starter, sign. If it needs Production, then Anton chooses between: (i) a self-hosted, code-signed update server (no vendor cost; Linus sizes it), or (ii) unsigned EAS Update for Kuda-only dogfood, with internal-build links behind an Expo login, signing required before Play internal testing. Product prefers (i) if it costs ≤1 run. Not $199/mo. | S0 (update channel) |
| D-8 | When the Inbox ships | **Engineering (§9b):** the inbox screen arrives in A6, after the connector's push outbox and the relay (C2 + R1). **Product:** the Inbox is why HQ exists (M-1, M-2). | Ship an **Inbox v0** in S3, right after chat: the foreground backend's approvals and clarify (from `open_requests`) plus `needs_input` cards read straight from the stock Kanban API, with AC-21 to AC-25 and AC-27 to AC-28. The decision log (AC-26), other backends and push follow in S7–S8. Linus to size the extra work; if it costs more than half a run, keep his order. | S3 / S8 order |

---

## 12. Competitor matrix

All facts accessed 2026-10-29 from the sources in section 20. "?" means the source doesn't say. UNVERIFIED means a source claims it but I couldn't confirm it.

| | Herald | Hermex | Hermes Conduit | ERMIS / "Hermes AI" | Hermes Desktop (+ Webapp) | **HQ v1** |
|---|---|---|---|---|---|---|
| Publisher | lukethedev, solo (S-1) | Uzair Ansar (S-4) | Long Cheung Ho (S-6) | Ilya Vishneuski (S-7) | Nous Research (S-2) | Kudapara (Pty) Ltd (Legal L-1) |
| Platforms | iPhone, iPad, Watch, CarPlay, Android (S-1). iOS listing "In review with Apple" (S-3): **iOS live status UNVERIFIED** | iPhone, iPad, iOS 18+ (S-4) | iPhone, iPad, Watch, CarPlay, iOS 17+ (S-6, S-8) | iPhone, iOS 17+ (S-7) | macOS, Windows, Linux; Webapp in any browser (S-2) | **Android** (v1); iOS later from the same codebase |
| Price | $12.99 once; Google Play bought separately (S-1) | Free, no IAP (S-4, S-5) | Free, MIT (S-6, S-8) | Free + IAP; **IAP prices UNVERIFIED** (S-7) | Free (MIT) | Free app; managed backends sold off-app (L-10, FN-8) |
| What it connects to | Your own Hermes (S-1) | `hermes-webui`, or a "Bot Mode" beta direct to a host (S-4, S-5) | Your Hermes dashboard plus their notifier plugin (S-6, S-8) | "Hosted for you", or your own server (S-7) | Local, remote, SSH, Hermes Cloud (S-2) | Any Hermes with the HQ connector, or one we manage (phase b) |
| Account | None (S-1) | None in app (S-4) | None (S-8) | ? (S-7) | Nous account for Web Access (S-2) | None |
| Several backends | Yes (S-3) | Yes (S-4 review) | Yes (S-6) | Own server + Hermes Cloud (S-7) | Yes (S-2) | Yes |
| Streaming tool calls | ? | Yes (S-4) | Yes (S-6) | ? | Yes | Yes |
| Approvals | Yes, card + push, allow once/session/always/deny (S-3) | Yes (Bot Mode beta) (S-4) | Yes, from a notification and the Watch (S-6) | ? | Yes | Yes: once/deny, full command, hold + fingerprint |
| Clarify | ? | Yes (S-4) | Yes (S-6) | ? | Yes | Yes |
| Steer / stop | ? | Queue, steer, stop (S-4) | Steer or stop (S-6) | ? | Yes | Yes |
| Sessions | Resume (S-3) | Open existing (S-4) | Branch, pin, archive, delete (S-6) | ? | Yes | List, resume, branch, rename, archive |
| Voice | Wake word, STT through your Hermes (S-3) | Dictation (S-4) | Live voice, classic voice, read aloud (S-6) | ? | Yes | Dictation + read aloud through the backend |
| Kanban | Create, assign, move, comments, logs (S-3) | Boards and cards (S-4) | Follow tasks, add tasks (S-6) | ? | Kanban plugin | Board + Stuck view + answer `needs_input` |
| Push privacy | ? | Relay; preview E2E-encrypted (S-4, S-5) | Encrypted on host, relay sees routing only (S-6) | Reply notifications (S-7) | Native OS notifications | Content-free (R4); sealed preview proposed for v2 |
| **Single decisions queue across backends** | No (S-3) | Bots inbox (single host) (S-4) | No (S-6) | No (S-7) | No | **Yes** |
| **`needs_input` as a decision with recommended option** | No | No | No | No | No | **Yes** |
| **Decision log (who, what, when, which device)** | No | No | No | No | No | **Yes** |
| **Merge / deploy as gated decisions to the agent** | No | Diffs of file edits (S-4) | No | No | Git review + Create PR (S-2) | **Yes (R6)** |
| **Briefs** | No | No | No | No | No | **Yes** |
| **Managed backend + invite** | No | No | No | "Hosted for you" (S-7) | Hermes Cloud (S-2) | **Yes, phase (b) (R5)** |
| Watch / CarPlay / widgets / Live Activities | Yes (S-1) | Live Activities (S-4) | Yes (S-6) | ? | n/a | No (widget is a v1.x candidate on Android) |

**What HQ does that they don't:** a single decisions queue across backends; `needs_input` cards as decisions with a recommended option; an append-only decision log; merges and deploys delivered as decisions that the agent gates; briefs; and (phase b) a managed backend with an invite. Herald is the only competitor that lists Android, so on Android v1 HQ competes mostly with Herald and the Desktop Webapp in a phone browser.

**Where they beat HQ v1, and we accept it:** Conduit's live voice, Watch and CarPlay; Herald's group chats and wake word; Hermex's and Conduit's encrypted previews and lock-screen actions; free or one-time pricing for BYO users; and every iOS competitor on iPhone until the iOS decision.

**Do-nothing alternative:** the Desktop Webapp in a phone browser over HTTPS. No push, no decisions model, and on agentbox it sits behind the password login Security just rated HIGH.

---

## 13. Non-goals for v1

1. iOS builds, Apple enrolment, TestFlight and App Store work (D6; section 6.3).
2. Files, cron, skills, settings, MCP, plugins and messaging setup (D5, v2).
3. Terminal, git UI and worktrees, or any direct GitHub, Coolify or deploy API call (R6).
4. Watch, CarPlay, widgets, Live Activities, Siri or Shortcuts, wake word, live voice. (Android widget and quick-settings tile are v1.x candidates.)
5. Group chats, bot-to-bot @mentions UI, creating or editing profiles.
6. An HQ account, in-app purchases, subscriptions, prices, or resold model tokens (L-10, FN-7, FN-8).
7. Provisioning managed backends from the app, and any tenant VM in phase (a) (R5, FN-6).
8. Hermes Cloud as a backend type (depends on Nous terms; revisit in v2).
9. Push previews or notification actions (FU-9).
10. Answering sudo, secret or vault prompts on the phone (AC-20g; D-2).
11. Languages other than English.
12. Tablet-optimised layouts.
13. Distribution in the EEA or the UK (L-15, Legal K-4).
14. Any change to Hermes core inside our repos (R1). Upstream PRs to Nous are allowed and are how SR-8 gets done (Q-2).

---

## 14. Success metrics: dogfood phase (a)

Cohort: Kuda, on his Android phone, against agentbox. Distribution: the preview APK from S0, with OTA updates; Play internal testing from S9. Window: 4 weeks from the first build that passes the S3 done-definition (pairing, chat, Inbox v0).

| # | Metric | Baseline (source) | Target |
|---|---|---|---|
| M-1 | Open `needs_input` cards older than 7 days on `muchiround` | 40 blocked cards >7 d; 39 open `needs_input`, median age 13.4 d (board query, 2026-10-29) | ≤5 by the end of week 4 |
| M-2 | Median time from `needs_input` block to answer | 0.54 h for the 40 answered since 2026-07-21; most never answered | ≤2 h median, and ≥90% answered within 24 h |
| M-3 | Share of Kuda's decisions (approvals, clarify, `needs_input`, merge asks) made in HQ | Not measured today. Counted from "Decision via HQ" Kanban comments from S3, and from connector records from S7 | ≥70% by week 4 |
| M-4 | Decisions delivered to the wrong backend, profile or item | n/a | **0** (stops dogfood) |
| M-5 | App actions that bypassed an agent gate or approval | n/a | **0** (stops dogfood) |
| M-6 | Crash-free sessions | n/a | ≥99.5% |
| M-7 | Push latency p95 | n/a | ≤30 s (AC-45), from S8 |
| M-8 | Foreground reconnect p50 | n/a | ≤3 s (AC-58) |
| M-9 | Approval fatigue: "Slow down" interstitials shown per week | n/a | Tracked, no target; >2/week triggers a review of the backend allow-list (B.6) |
| M-10 | Weekly check with Kuda (5 questions) | n/a | "I would be upset to lose HQ" ≥4/5 by week 4 |
| M-11 | Dogfood spend | Envelope (a) | Inside ≤ $25 one-off and ≤ $30/mo (FN-2) |

v1.0's M-9 (pilot customer time to first chat) moves to phase (b).

**Exit gates.**
- Dogfood → phase (b) pilot: Kuda's decision (FN-1, Q-3). Product asks for M-4 = 0, M-5 = 0, M-6 met, and M-1 or M-2 met.
- Pilot → public listing (R7): SR-8 and every other **P** item in section 10, Legal's public gates, and Finance's §6.4 gate (FN-12).

---

## 15. Open questions for Kuda (4)

The v1.0 questions, checked against the reviews:
- **v1.0 Q-1 (how managed customers pay): answered.** Legal (L-10, 3.4) and Finance (option A) agree on a free consumption-only app with managed hosting sold off-app. Dropped. Legal's K-5 asks Kuda to confirm it.
- **v1.0 Q-2 (dogfood cohort): answered by D6 and Finance.** Dogfood is Kuda only; a pilot customer is phase (b) (FN-1, FN-6; Legal L-11 to L-13). Dropped, and reframed as new Q-3.
- **v1.0 Q-3 ("always allow" from the inbox): answered.** Security B.6 / SR-13: not on mobile at all. Dropped.
- **v1.0 Q-4 (Hermes Cloud backends): not answered by any review.** It is a scope call, so I decide it: not in v1 (non-goal 8). Dropped.
- **v1.0 Q-5 (R2 and R4 clarifications): answered.** Security ruled on R2 (B.2.2) and confirmed R4 (B.4). Dropped.

New questions:

1. **Q-1. Which Android phone do you use, and is a fingerprint enrolled on it?**
   High-risk approvals and pairing need a "Class 3" biometric (SR-12). Fingerprint sensors almost always qualify. Many face-unlock systems don't, and a PIN is not accepted. Without one, the phone can deny but not approve high-risk actions.
   Recommend: **tell Linus the model before S1, and enrol a fingerprint.** S0 checks StrongBox and Class 3 support on the phone itself.
2. **Q-2. May we contact Nous Research and file upstream issues and PRs to hermes-agent?**
   The public launch is blocked until device credentials can be scoped (SR-8), which needs a Nous merge: route scope on sessions (F-4), plus plugin-declared public paths (F-5) and a mobile-friendly OAuth redirect. Linus won't file without your OK, and Legal's K-6 (an optional courtesy approach to Nous) is the same contact.
   Recommend: **yes, start now with issues, then PRs.** Nous's merge timing is the longest lead time on the public path, and dogfood doesn't wait on it.
3. **Q-3. When do we consider phase (b), and who does it serve first?**
   Recommend: **decide after 4 weeks of dogfood, and only if M-4 = 0, M-5 = 0 and M-1 or M-2 is met.** Lead with a managed pilot for businesses (at most 3 named tenants, FN-6; businesses only per Legal K-9), and do the public BYO listing after that. Managed backends are where our margin is (Finance §3.2), and BYO users already have Herald and the Webapp.
4. **Q-4. Do you accept the slower approve on the phone?**
   Security's rules (B.6) make a high-risk approval a deliberate act: open the item, read the full command, hold Approve, then fingerprint. That takes about 3 seconds instead of one tap. "Allow for this session" and "always" are not offered on the phone. Questions and `needs_input` stay one tap.
   Recommend: **accept.** The phone is the device most likely to be lost or shoulder-surfed, and until SR-8 ships the phone's credential is full operator scope. If dogfood shows approval fatigue (M-9), the fix is a reviewed allow-list on the backend, not a faster button.

---

## 16. Build slices S0–S9 (Android first, aligned with Linus's v1.1 plan)

Order: S0 → S1 → S2 (**Kuda uses HQ daily from here**) → S3 → (S4 ∥ S5 ∥ S6) → S7 → S8 → S9. Each slice is about one to two ~90-turn runs. "Linus" gives his slice ids. JS-only slices reach Kuda's phone over the air; slices with native changes ship a new preview APK.

| Slice | Linus | Content | ACs | Native change? | Depends on |
|---|---|---|---|---|---|
| **S0** Skeleton, first APK, runtime proof | A0 + A1 | Expo Router app (SDK ≥ 58), vendored `@hermes/shared` with the Metro shim, CI with G1–G5 and the iOS bundle/prebuild jobs, EAS profiles `development` / `preview` / `production`, EAS Update channels with `fingerprint` runtime, the licences screen, logging rules. Preview APK on Kuda's phone; runtime proof against a dev Hermes (not agentbox). Checks StrongBox and Class 3 support on his phone. | AC-61 (licences, scan), AC-64, AC-73, AC-79, AC-80 | Yes (first APK) | Expo account in Kudapara's name (L-19); D-3 ids; D-7; Q-1 |
| **S1** Pairing, device keys, devices | C1 + A2 | `hq-connector` with the `hq-device` provider (PoP tokens, jti cache, revoke, socket kill), `hermes hq pair` / `devices`, start-up self-checks; Kotlin `hq-device-key` module (two keys) with Swift stub; pairing flow, ws-ticket subprotocol; backend detail and devices screens | AC-1 to AC-5, AC-7, AC-7a (warning UI), AC-11 to AC-14a, AC-4a, AC-65, AC-66, AC-82 (pairing) | Yes | SR-33 / F-0 done on agentbox; **D-5** reachability; Security sign-off on pairing |
| **S2** Chat core | A3 | Profile roster, sessions, streaming transcript, tool cards, steer/interrupt, queue, model picker, meter, subagents, todos, drafts, slash, Android back, reconnect replay | AC-15 to AC-20f, AC-58, AC-59, AC-60, AC-67, AC-68, AC-76 | No (OTA) | S1 |
| **S3** Approvals + Inbox v0 | A4 (+ D-8) | Inline approvals and clarify with the B.6 rules; sudo/secret read-only cards; Inbox v0 for the foreground backend (server requests + `needs_input` from the stock Kanban API); snooze | AC-19, AC-20g, AC-21 to AC-25, AC-23a, AC-23b, AC-27, AC-28, AC-82 | Possibly (FLAG_SECURE, BiometricPrompt via the S1 module) | S2; **D-2**, **D-8** |
| **S4** Voice, attachments, share | A5 | Relay voice (record, transcribe, speak), images, PDFs, files with caps, share target | AC-31 to AC-38, AC-78 (mic, camera) | Yes (permissions, share target) | S2; **D-6** |
| **S5** Board + multi-backend | A7 | Kanban client and views; backend registry, switcher, colours, background refresh | AC-8 to AC-10, AC-46 to AC-50 | No | S2 |
| **S6** Integrations + contract tests | C3 | `gh` PR status, deploy status (read-only), merge/deploy asks, `/capabilities`, contract test in connector CI | AC-14, AC-29, AC-30, AC-51, AC-52, AC-63 | No | S1 |
| **S7** Push backend + decision log | C2 + R1 | Hook → SQLite outbox → sender in the dashboard process; `/inbox`, `/events/{id}`; decision records; relay service with an FCM HTTP v1 sender and an APNs stub, hosted off agentbox | AC-26, AC-39, AC-44, AC-45 (infra) | No | S1; Security relay design (F-7); Firebase project in Kudapara's name (L-19); relay VM inside envelope (a) (FN-5) |
| **S8** Push in app + Inbox v1 | A6 | FCM token, relay registration, the six channels, notification permission, local rendering, deep links by event id, cross-backend Inbox, badge, quiet hours | AC-21 (all backends), AC-39a, AC-40 to AC-43, AC-77, AC-78 (notifications), AC-81 (push routes) | Yes | S3, S5, S7 |
| **S9** Briefs, polish, Play internal testing | A8 | Ops tab (read-only; Briefs, Pull requests, Deploys sections per R-OPS-1): Ops tab → Briefs section and chips, offline cache, app lock, accessibility pass, dogfood metrics instrumentation; production AAB and `eas submit --track internal` | AC-53 to AC-57, AC-60 (pass), AC-62 (if any SDK), M-1 to M-11 | Yes (production build) | S6, S8; L-1, L-2 (Play org account), L-4 |

**Phase (b) backlog** (not sliced until Kuda's R7 decision): SR-8 (upstream scope, F-4), SR-13 approval mediator, SR-4 attestation, SR-24, SR-26, SR-27, SR-31; AC-6 invites, AC-7a stage P, AC-56 managed default, AC-69 to AC-75; Legal L-3, L-5 to L-18, L-20; Finance FN-4, FN-6 to FN-9, FN-12.

**iOS (deferred, D6):** I1 to I4, about 3–4 runs (section 6.3). Optional: one unsigned `eas build -p ios --profile simulator` at the end of S0 and before each Expo SDK bump, to catch native iOS compile breaks. It needs Kuda's OK because D6 defers iOS builds. Default: off.

---

## 17. Dependencies and their status (2026-10-29)

| Dependency | Owner | Blocks | Status |
|---|---|---|---|
| Containment A.4 a–d on agentbox and confirmation that the 7 dashboard logins were Kuda's or Nick's (F-0) | Nick, Kuda | S1 pairing with agentbox (SR-33) | Open. PR #157 (proxy loopback bind, part of A-3) is merged; I have not verified a–d |
| Dogfood reachability route (D-5, amended A-2: dedicated HQ hostname, no VPN) | Anton (allowlist), Nick (Caddy + DNS) | S1 | Ruled 2026-10-29; Security addendum carded |
| Expo account, Firebase project and Google Cloud project in Kudapara's name (L-19) | Kuda (accounts), Linus | S0, S7 | Open |
| Kuda's phone model and fingerprint (Q-1) | Kuda | S0 checks, S1 | Answered: Samsung Galaxy S26 Ultra (A-7) |
| Relay design and FCM key custody (F-7) | Anton, Linus, Warren | S7 | Open |
| Play organisation account: D-U-N-S, kudapara.com verification, $25, DDA approval (L-1, L-2, K-1, K-2) | Kuda | S9 only | Open. Legal advises starting D-U-N-S now (it takes about a week) |
| Public name (L-3, K-3) | Kuda, Harvey | Production app id, public listing | Open; not needed for dogfood |
| Upstream route scope (SR-8, F-4) and Nous contact (Q-2, K-6) | Kuda, Linus | Public launch | Open |

---

## 18. Proposed follow-up cards (not created; Nick decides)

- FU-2 (Linus, after approval): the build chain S0–S9 (section 16).
- FU-3 (Anton): security review of the connector's pairing and decision-record store before S1 and S7 merge (overlaps Security F-6 and F-9).
- FU-4 (Nick or Meredith): a Muchiround skill so workers write `needs_input` reasons in the AC-24 format, including "Recommended:". Without it, M-1 and M-2 depend on free text.
- FU-5 (Nick): the daily brief cron on agentbox using `hermes hq brief publish` (AC-53).
- FU-6 (Meredith): v2 spec: answering sudo/secret prompts, full diff viewer, Board creation, group chats, file browser, cron, skills, settings.
- FU-7 (Meredith + Alex): store listing copy and screenshots, after Legal names the app (phase b).
- FU-8 (Anton + Linus): BYO reachability without your own HTTPS (relay tunnel) — whether it is acceptable at all.
- FU-9 (Anton): host-sealed push previews, Deny from a notification, and the approval transport, for v1.x/v2.
- FU-10 (Meredith): P-C user research with the first pilot business (device, data cost, language), at the start of phase (b).
- FU-11 (Linus + Warren): managed-hosting billing as a Pay-gem processor purpose (Finance F-2), at the start of phase (b).
- FU-12 (Meredith): v1.x spec for the Android widget and quick-settings tile, after 2 weeks of dogfood.

(v1.0's FU-1, this reconciliation, is done.)

---

## 19. Design quality appendix (shared/design-quality.md)

1. **Quality bar:**
   - [Onboarding checklist (mobile)](https://www.checklist.design/mobile/onboarding-checklist)
   - [Empty state](https://www.checklist.design/web-app/empty-state)
   - [Showing input error](https://www.checklist.design/flows/showing-input-error)
   - [Toast](https://www.checklist.design/design-system/toast)
   - [Modal](https://www.checklist.design/design-system/modal)
   - [Skeleton](https://www.checklist.design/design-system/skeleton)
   - [Button](https://www.checklist.design/design-system/button)
2. **In scope:** single-screen first run (AC-1); skeletons for Inbox, Chats and Board; snackbars for Delivered and Retry; bottom sheets for confirmations; the T1 detail screen.
3. **Empty, zero, no results and load error are different screens:**
   - Inbox empty: "Nothing waiting on you."
   - Inbox load error: "Couldn't reach <backend>", with Retry and last-updated age. It never shows as empty.
   - Search no-results: names the query.
   - Offline: banner plus cached data marked stale (AC-57).
   - Permission denied: fix card with "Open settings" (AC-78).
4. **Loading and success:** a skeleton on first load. An answer shows Sending…, then a Delivered snackbar with the decision summary, or Failed inline with the reason and Retry.
5. **One primary action per screen:**
   - T0 inbox item: the recommended option.
   - T1 item (collapsed): Review. T1 detail: Deny has focus; Approve is a hold control, visually secondary until held.
   - Pairing: "Pair this phone".
   - Chat: Send (Steer while running).
   - Blocked card: "Answer and unblock".
6. **Mobile:** 48 dp targets (AC-60); one item expands at a time; back behaves as AC-76; destructive and T1 actions get fingerprint or confirmation; Deny is never hidden.
7. **Money movement:** none in v1 (AC-71). If that changes, this appendix must be redone.

---

## 20. Sources (all accessed 2026-10-29)

- S-1 Herald, About: https://heraldapp.dev/about
- S-2 Hermes Desktop user guide: https://hermes-agent.nousresearch.com/docs/user-guide/desktop
- S-3 Herald, Features: https://heraldapp.dev/features
- S-4 Hermex, App Store listing: https://apps.apple.com/us/app/hermex/id6767006319
- S-5 Hermex, website and FAQ: https://hermexapp.com/
- S-6 Hermes Conduit, App Store listing: https://apps.apple.com/us/app/hermes-conduit/id6790977764
- S-7 ERMIS – Client for Hermes, App Store listing: https://apps.apple.com/us/app/ermis-client-for-hermes/id6759341434
- S-8 Hermes Conduit, website: https://hermesconduit.app/
- S-9 Hermex push privacy (same as S-4/S-5, the "Is it secure?" FAQ)
- S-10 Feature request for an official iPhone app: https://github.com/NousResearch/hermes-agent/issues/98196
- S-11 Community `hermes-mobile` plugin: https://hermes-agent.nousresearch.com/docs/plugins/hermes-mobile
- Android platform facts (Keystore, BiometricPrompt classes, FLAG_SECURE, exported components, App Links, network security config, FCM data messages) are as cited in the Security review (PR #156, section B), not re-fetched for this PRD.
- Internal: the four reviews in the header table; `vp/deliverables/2026-10-29-hq-mobile-programme.md` and DECISIONS.md (D6) at origin/master `ccd1630`; `apps/desktop/src` and `apps/shared` at Hermes `d923a5eb487`; the `muchiround` Kanban DB (read-only aggregate counts only).

---

## Appendix A. Changes from v1.0

| Area | v1.0 | v1.1 | Why |
|---|---|---|---|
| Platforms | iOS + Android | Android v1; iOS later (6.3); every AC tagged | D6 |
| Framing | Public product with dogfood first | Internal velocity tool first (phase a), public second (phase b) | D6, FN-1 |
| R2 | "No backend-held secret on the phone" (my clarification, Q-5) | Anton's ruling: full scope for dogfood with listed controls; SR-8 blocks public | Security B.2.2; Linus §2.4 |
| Inbox approvals | Allow once / Allow for session / Deny; recommended option as one-tap primary; biometric with passcode fallback | Approve once / Deny; Deny default focus; hold + Class 3 fingerprint, no PIN; full command screen; anti-fatigue | Security B.6, SR-11/12/13/21 |
| "Always allow" in session view | Behind a confirmation sheet | Never on the phone | SR-13 |
| Pairing | QR + 8-char code, 10 min | ≥128-bit QR / 40-bit code with 5-attempt limit, 5 min; PoP tokens ≤60 s; fingerprint to pair | SR-2, SR-5, SR-12 |
| Profile scope, `devices:manage` | v1 | Phase (b), needs SR-8 | Security / Linus |
| Push rendering | Generic title, detail after tap | Fetch event (≤10 s), render locally, generic fallback by priority bit; six Android channels | SR-15; Linus A6 |
| Merge diff | Diff viewer v2; stats only | Diff stat + first 200 lines in v1; full viewer v2 | SR-11 |
| Locked-screen TTS | v1 | Foreground only; v1.x candidate | G6 |
| Voice endpoints | `voice.record` / `voice.tts` | `/api/audio/transcribe(-stream)`, `/api/audio/speak(-stream)` | Linus §5 |
| Attachment limits | Pending spike | 25 MiB images and files, 50 MiB / 25 pages PDFs, client caps | Linus §6 |
| IA | Ops not discussed | Ops tab kept (Briefs, PRs, Deploys); R-OPS-1 (v1.2; v1.1 had "No Ops tab; Briefs tab kept") | CEO ruling R-OPS-1, 2026-10-31 (amends the v1.1 product ruling on Linus's layout) |
| New ACs | — | 4a, 7a, 14a, 20g, 23a, 23b, 39a, 64–82 (security, legal, Android conventions) | Reviews + D6 |
| Slices | S0–S9 by feature | S0–S9 mapped to A0–A8, C1–C3, R1; Inbox v0 proposed earlier (D-8); phase (b) backlog; I1–I4 | Linus §9b |
| Metrics | Cohort Kuda + pilot; TestFlight | Kuda only; APK then Play internal; M-11 spend; pilot metric moved to phase (b) | D6, FN-2 |
| Questions for Kuda | Q-1 to Q-5 | Four new (phone, Nous contact, phase (b), slower approve); all five old ones answered or decided | Reviews |
| Section 13 (dependencies on reviews) | Open asks | Replaced by the register (section 10) and the status table (section 17) | Reviews landed |
