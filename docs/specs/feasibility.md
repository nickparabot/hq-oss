# HQ mobile: engineering feasibility spike

Date: 2026-10-29
Author: Linus (VP Engineering)
Version: v1.1 (Android first, D6)
Cards: t_15780e53 (v1 spike), t_a40c5f7a (v1.1 Android-first revision)
Brief: `vp/deliverables/2026-10-29-hq-mobile-programme.md` (v1 read at origin/master 45a6f56; v1.1 re-read at 543a71d, which adds D6)
Status: read-only spike. Nothing deployed. No ports exposed. Caddy, systemd and the gateway were not touched. No Android SDK, JDK or Gradle was installed on the host.

v1.1 changes: §12 is new (build path, dogfood install path, iOS guard rails). §9(b) is re-sliced Android-first, with every slice tagged platform-neutral or Android-specific. §7, §8, §9(c), §10 and §11 are updated for D6. §1 to §6 are unchanged: the findings are platform-independent.

## 0. Bottom line

- **Feasible with no fork of Hermes core.** Every seam the app needs already exists in Hermes v0.22.2 (`d923a5eb487`):
  - a pluggable dashboard-auth provider that both the REST bearer path and the `/api/ws` upgrade honour;
  - plugin REST routes at `/api/plugins/<name>/`;
  - observer hooks for approvals, clarify/sudo prompts and every Kanban transition;
  - a transport-agnostic JSON-RPC client in `@hermes/shared`.
- **`@hermes/shared` bundles under React Native as it is.** Tested on Expo SDK 58 / RN 0.88.1: Metro produced Hermes bytecode for iOS and Android. It needed one Metro resolver shim (11 lines) and zero source changes. Runtime on a real device was NOT run (we have no device or emulator here), so that is the first job of slice A1.
- **Two places push back on the VP rulings:**
  - R2 "scoped": a device credential cannot be scoped today without a core change (§2.4).
  - The Desktop SSH remote transport cannot be reused on mobile (§2.5).
- **Rough size:** 3 connector slices plus 9 app slices, about 12 worker runs of ~90 turns each, plus a relay slice that Security has to design first (§9).
- **D6 (Android first), v1.1:**
  - Build on **EAS cloud**, not a local Gradle toolchain. The host has no KVM, no SDK/JDK, 26 GB free and 9 GB of RAM actually available. `eas build --local` needs the SDK and NDK too, so it is not an option either (§12.1).
  - Dogfood goes onto Kuda's phone in A0 as an internally distributed APK, installed from an EAS link. From then on JS changes reach it over the air with EAS Update; only native changes need a new APK. Play internal testing comes in A8 (§12.2).
  - 9 of the 13 v1 slices are platform-neutral. 4 carry Android-specific work. iOS work is gathered into 4 deferred slices, I1 to I4, about 3–4 runs, which wait for the CEO decision (§9b).
  - CI keeps iOS honest from day one without a Mac or an Apple account: an iOS JS bundle plus `expo prebuild --platform ios` on every PR, and a lint ban on stray `Platform.OS` (§12.3).

Method: I read the code in `~/.hermes/hermes-agent` at `d923a5eb487`. I made two read-only, unauthenticated probes of the local dashboard on 127.0.0.1:9119 (`/api/status` and `/api/auth/providers` are public by design, and one WS upgrade). I built a throwaway Expo app in this card's workspace. I made no authenticated calls and printed no secrets. External facts carry a URL and were accessed 2026-10-29.

## 1. Q1: Does `@hermes/shared` run under React Native?

### 1.1 Static dependency audit (`apps/shared/src`, 12,497 lines including tests)

`apps/shared/package.json` has **no runtime dependencies**; its only devDependency is `typescript`. There are no `node:` imports, no `require`, no Electron and no `Buffer`. Every global that non-test code touches:

| Module | Global / API | RN status | Action |
|---|---|---|---|
| `json-rpc-channel.ts:161` | `new TextDecoder()` at module load | Provided by Hermes from Expo SDK 58 / RN 0.88 ([Expo docs, `expo` package "TextEncoder and TextDecoder"](https://docs.expo.dev/versions/latest/sdk/expo/)). Older RN does not have it ([SurrealDB RN notes](https://surrealdb.com/docs/reference/javascript/frameworks/react-native), [facebook/hermes#1072](https://github.com/facebook/hermes/discussions/1072)). | Pin SDK ≥ 58. No polyfill. |
| `json-rpc-gateway.ts:206,212,409,491` | `new WebSocket(url)`, `WebSocket.OPEN` | RN ships a global `WebSocket`. **UNVERIFIED** on device that the static `WebSocket.OPEN` is defined. | Check in A1. Fallback: pass `socketFactory` (`json-rpc-gateway.ts:35`) or compare `readyState === 1`. |
| `json-rpc-gateway.ts:67` | `new URL(value).protocol` | RN's `URL` is reduced. The SurrealDB note above says `protocol` is missing on some versions. **UNVERIFIED** on 0.88. | Check in A1. Fallback: `react-native-url-polyfill`. |
| `websocket-url.ts:113-118` | `window.location` | Guarded by `typeof window === 'undefined'`. | Always pass `protocol` and `host` explicitly (the app does this anyway). |
| `websocket-url.ts:140`, `catalog-install.ts:30` | `URLSearchParams` | Present in RN. `toString` / `set` are the only uses. | None expected. Check in A1. |
| `json-rpc-channel.ts:177` | `timer.unref?.()` | Optional-chained, so it is a no-op off Node. | None. |
| `i18n.ts:200` | `document` | Guarded by `typeof document === 'undefined'`. | None. |
| `translucency.ts`, `theme-presets.ts`, `skin.ts` | Electron window-material *data* only (no API calls) | Inert. | Don't import. |

The Expo base tsconfig includes `lib: ["DOM","ESNext"]` (`node_modules/expo/tsconfig.base.json`), so the DOM *types* the package uses typecheck. Runtime presence is a separate question, and the table above answers it.

### 1.2 Bundle test (throwaway, card workspace only, not pushed)

```
npx create-expo-app@latest hqspike --template blank-typescript   # expo ~58.0.21, react-native 0.88.1
cp -r ~/.hermes/hermes-agent/apps/shared vendor/hermes-shared && npm i ./vendor/hermes-shared
# App.tsx imports '@hermes/shared' (root) + '@hermes/shared/json-rpc-channel' and
# constructs JsonRpcRequestChannel, JsonRpcGatewayClient, buildHermesWebSocketUrl, wireFrameText(TextEncoder bytes)
npx tsc --noEmit            -> only *.test.ts errors (vitest types absent); 0 errors in non-test sources
npx expo export --platform android --platform ios
```

- **First attempt: FAIL.** Metro could not resolve `./billing-policy.js` from `charge-settlement.ts:1`. The package uses NodeNext-style `.js` specifiers that point at `.ts` files: 12 sites across `billing-*`, `charge-settlement`, `gateway-events`, `json-rpc-channel` and `json-rpc-gateway`. Vite maps `.js`→`.ts`; Metro does not.
- **Fix:** an 11-line `metro.config.js` `resolveRequest` that retries a relative `*.js` request without the extension.
- **Second attempt: PASS.**
  ```
  Android Bundled 5279ms index.ts (642 modules) -> index-….hbc (1.6MB)
  iOS Bundled 8774ms index.ts (644 modules)     -> index-….hbc (1.6MB)
  ```
- **Packaging gaps:**
  - The `exports` map omits `./json-rpc-gateway`, `./websocket-url` and `./gateway-contract`. Import those from the package root (`index.ts` re-exports them) or add the subpaths in our vendored copy.
  - `gateway-contract.generated.ts` is 6,189 lines of types only, so it costs nothing at runtime.

**Not verified:** runtime execution on the Hermes VM. The `hermes-compiler` npm package ships only `hermesc`, with no VM, and there is no device or emulator on agentbox. Slice A1 runs the same smoke screen on an EAS development build.

### 1.3 Reuse vs fork

| Reuse as-is (vendored, pinned to a Hermes tag) | Fork / wrap | Do not use |
|---|---|---|
| `json-rpc-channel`, `json-rpc-gateway` (replay, open_requests, heartbeat, reconnect), `gateway-events`, `gateway-contract.generated` + `.openrpc.json`, `reconnect-backoff`, `ansi`, `format`, `fuzzy`, `slash`, `reasoning-effort`, `model-search-text` | `websocket-url` (add `authMode: 'device'` minting; never fall back to `window`), `i18n` (keep catalog logic, drop the `<html lang>` mirror) | `translucency`, `theme-presets`, `skin`, `cron-trigger-controller`, `update-debt`, `billing-*`, `charge-settlement` (Nous billing, desktop update UX) |

How we vendor: a `git subtree` or a copy script, pinned to the Hermes release tag the connector declares (R9). The contract test (slice C3) diffs `gateway-contract.openrpc.json` between the pinned tag and the backend's reported version.

## 2. Q2: How a remote client authenticates to the gateway WebSocket today

### 2.1 The endpoint

- **Path.** The WebSocket is served by the **dashboard process**, not the messaging gateway: `@router.websocket("/api/ws")` at `hermes_cli/web_routers/chat_ws.py:701`. It hands off to `tui_gateway/ws.py:295 handle_ws`.
- **Who uses it.** The web SPA (`web/src/lib/gatewayClient.ts:59` `path: "/api/ws"`) and Desktop both use this path.
- **Sibling routes.** Voice uses `/api/audio/transcribe-stream` and `/api/audio/speak-stream` (`audio.py:515,592`), with the same auth gate.
- **On agentbox** (probe output):
  ```
  GET 127.0.0.1:9119/api/status -> version 0.22.2, auth_required True, auth_providers ['basic'], auth_flows ['cookie','native_pkce']
  WS upgrade 127.0.0.1:9119/api/ws (no credential) -> HTTP 403
  GET /api/plugins/kanban/board (no credential) -> 401
  listeners: 0.0.0.0:9119, 0.0.0.0:9876, 127.0.0.1:8642
  ```

### 2.2 Accepted credentials

Logic: `hermes_cli/web_server_chat.py:250 _ws_auth_reason`.

Loopback-bound, ungated: `?token=<_SESSION_TOKEN>` (the per-process token injected into the SPA). Peers must be loopback (`:139 _ws_client_reason`).

Gated, i.e. `auth_required` (non-loopback bind or a non-loopback `dashboard.public_url`, `web_server.py:551`), as agentbox is:

1. `?internal=`: a process-lifetime credential, only for server-spawned children (`:290`).
2. A **single-use 30 s ticket**, from `POST /api/auth/ws-ticket` (`dashboard_auth/routes.py:556`, auth required). It can be sent as `?ticket=` or as a `Sec-WebSocket-Protocol` pair, `hermes-gateway-v1` + `hermes-gateway-ticket.<t>` (`:207-222`, `:299-318`). The web SPA uses `?ticket=` (`web/src/lib/api.ts:275`). No in-tree client uses the subprotocol form yet.
3. `?token=<user session access token>`: verified by `_verify_access_token` across **every registered dashboard-auth provider's `verify_session`** (`:322-363`; `dashboard_auth/middleware.py:120`). The same seam accepts `Authorization: Bearer` on REST (`middleware.py:173`).
4. The legacy `_SESSION_TOKEN` is explicitly refused in gated mode.

Providers are plugins: bundled `basic` (user/password, HMAC-signed stateless sessions), `nous` (Portal OAuth), `self_hosted` and `drain` (token-only), all under `plugins/dashboard_auth/`. Third parties register via **`ctx.register_dashboard_auth_provider`** (`hermes_cli/plugins.py:735`). The protocol (`dashboard_auth/base.py:92-148`) has `verify_session`, `refresh_session`, `revoke_session`, an optional `complete_password_login` and an optional `verify_token`.

### 2.3 Desktop's remote modes

| Mode | How it auths | Mobile reuse |
|---|---|---|
| `remote` URL, `authMode: 'token'` | Stored session token in the WS URL (`?token=`) and as REST bearer | **Yes, as the model.** The app is a URL-remote client. |
| `remote` URL, `authMode: 'oauth'` (`native_pkce`) | RFC 8252 PKCE brokered by the gateway (`dashboard_auth/native_flow.py`; `electron/native-oauth.ts`), then mints a ticket per WS (`remote-oauth-ticket.ts`) | **No, as built.** `/auth/native/authorize` accepts only `http://127.0.0.1` / `[::1]` loopback redirects (`routes.py:242-274`). iOS `ASWebAuthenticationSession` needs a custom scheme or claimed https. Using it would need an upstream change, and it would also put the dashboard login (password) on the phone, which R2 forbids. |
| `cloud` | Nous-hosted; treated like `remote` (`connection-config.ts:427-432`) | n/a |
| SSH (`savedSsh`) | See 2.5 | **No** |

### 2.4 What this means for R2 (pairing and device credential)

**R2 is achievable without forking core.** The connector registers a dashboard-auth provider, `hq-device`, with `supports_session = True`:

- Each phone generates a **P-256 key in the Secure Enclave or Android Keystore**. That is the only curve the Secure Enclave supports, and it is what every RN module below exposes.
- Pairing registers the public key with the connector.
- From then on, the phone **self-mints short-lived (≤60 s) ES256 tokens**: `{backend_id, device_id, iat, exp, jti, aud}` signed by the hardware key.
- `verify_session(access_token)` checks the signature against the registered key, `exp`, the `jti` replay cache and revocation, and returns a `Session(user_id="device:<id>", provider="hq-device")`.
- This works unchanged for REST (`Authorization: Bearer`) and for the WS upgrade. Prefer `POST /api/auth/ws-ticket` with the bearer, then open the socket with the subprotocol ticket, so the token never sits in a URL or proxy log.
- No refresh token is ever stored on the phone. Revocation is immediate: delete the key row.

**Objection to R2 "scoped", with evidence.** A `Session` from *any* provider is a full dashboard session. No per-route scope exists:

- `gated_auth_middleware` admits any verified session to all of `/api/*`.
- That includes `/api/console`, `/api/pty`, config/env routes, and **`GET /api/audio/voice-config`, which returns the profile's STT/TTS provider API keys** to the client (`audio.py:146-160`, `tools/voice_client_config.py:60-62`; the gate is `voice.client_direct`, default **true**).

So a stolen device token equals full operator access, including provider keys. Options:

- **(a) v1 dogfood:** accept full scope, but set `voice.client_direct: false` on managed backends, keep tokens at ≤60 s, require biometrics (Android BiometricPrompt) for pairing, and make revocation visible.
- **(b)** Ship an upstream PR adding a route-scope field to `Session` that the middleware enforces. That needs a Nous merge, which the "client, not a fork" rule (R1) still allows.
- **(c)** Have the connector proxy only an allow-listed surface under `/api/plugins/hq/…`. But that cannot cover `/api/ws`, which is the core of the product.

My recommendation is (a) for the dogfood APK and Play internal testing, and (b) before public launch. Security (Anton) owns the decision.

**Pairing needs one pre-auth endpoint, and plugins can't make one.** `PUBLIC_API_PATHS` is a frozen constant (`dashboard_auth/public_paths.py:9`), and plugin routes sit behind the gate. Ways to bootstrap:

- **(i) Through the public `/auth/password-login` seam (`routes.py:447`).** It dispatches to any provider with `supports_password`. The `hq-device` provider treats `username=pair:<pairing_id>` and `password=<one-time code>.<device pubkey>.<signature>` as a pairing redemption. Works today with no core change. It's hacky, it sets an unused cookie, and it is rate-limited per IP (good).
- **(ii) Relay-brokered pairing.** The QR code carries the backend URL plus a one-time code. The phone posts its public key to *our* relay, and the connector pulls it outbound. Clean, but it puts the relay in the trust path for key registration.
- **(iii) An upstream PR** for plugin-declared public paths.

My pick for v1 is (i), with (iii) proposed upstream. The QR code is generated from an *authenticated* surface: a `hermes hq pair` CLI command, or the connector's dashboard tab. So it never needs the dashboard password on the phone.

### 2.5 Operator lead: Desktop's SSH backend transport

The CLI warning "reconnect Desktop for an SSH backend" (`hermes_cli/update_inventory.py:553`, `update_abort_recovery.py:237`) refers to Desktop SSH remote mode:

- `apps/desktop/electron/ssh-connection.ts` (1,433 lines) spawns the **system `ssh` binary** with `node:child_process`. It uses ControlMaster, `~/.ssh/config`, the agent, and `ssh -N -L` port forwards.
- `remote-lifecycle.ts` (1,833 lines) probes the remote install over SSH and spawns a detached `hermes serve --isolated --port 0 --ssh-owner-nonce … --ssh-session-token-file …`. It scrapes `HERMES_DASHBOARD_READY port=<n>`, then talks to that private loopback dashboard through the tunnel using the per-spawn session token (`web_server.py:565 _desktop_loopback_auth_exempt`).

**Verdict: not reusable for mobile.**

- iOS cannot spawn processes and has no `ssh` binary.
- A JS SSH implementation would put a **shell-capable SSH private key** on the phone. That is strictly worse than the API key R2 forbids.
- The lifecycle owns and kills remote processes, which a phone that gets suspended in the background cannot do safely.

**What is reusable:**

- The *routing* ideas: `?profile=` on a URL-remote host, the per-profile socket pool, `remoteProfile` mapping (`connection-config.ts:599-603`) and `resolveGatewayWsUrl` (`@hermes/shared`).
- The **URL-remote mode** as the template for a new `authMode: 'device'`.
- SSH remains a valid *operator* path for setting up a bring-your-own backend from a laptop. It is not a phone transport.

## 3. Q3: One WebSocket for every profile, or one per profile?

**One `/api/ws` can serve every profile.** Profile is a per-call parameter:

- `session.create` / `session.list` take `profile?: string` (`gateway-contract.generated.ts:3046-3047, 3235-3236`).
- The handlers resolve `_profile_home(profile)` (`tui_gateway/methods_session.py:334,623`).
- Profile admin is `profiles.list/describe/create/configure/get_asset/set_asset` (`methods_profiles.py`, contract `:5405-5415`).
- REST takes `?profile=`, e.g. `/api/profiles/sessions?profile=all` (`electron/profile-session-routing.ts:30-45`).
- `connection-config.ts:599`: "A URL-remote/cloud host serves every profile via ?profile=".

How **Desktop** switches profiles (`apps/desktop/src/store/gateway.ts:34-44`):

- It keeps one "active" socket, plus **one socket per *other* profile that has live work**, so background sessions keep streaming.
- All sockets feed one `handleGatewayEvent`.
- Locally it may spawn a per-profile `hermes serve --profile X` backend. For a URL remote, the backend stays the same and only the scope changes.

Mobile recommendation:

- One socket per backend in the foreground. Pass `profile` on `session.*`.
- Open a second socket only while a turn in another profile is streaming (cap it at 2).
- Rely on push for background, because iOS suspends JS and sockets die. Replay plus `open_requests` on reconnect closes the gap (`methods_session.py:2338-2341`).
- Breaking-change precedent from the brief: right after `gateway.ready` (`ws.py:367`), send `client.capabilities {server_requests:true}` (`methods_voice.py:442`, `server_requests.py:116-132`). `JsonRpcRequestChannel` already does this (`json-rpc-channel.ts:511`).

**Caveat:** plugins and plugin hooks are enabled **per profile** (`plugins.enabled` in each profile's config, `web_server_dashboard.py:791-804`). So the connector has to be enabled in every profile whose events should push.

## 4. Q4: Can a plugin observe server requests and Kanban transitions?

**Yes, with observer hooks only. No core change.** From `hermes_cli/plugins.py:109-200`, `VALID_HOOKS`:

| Event | Hook | Fire site / kwargs |
|---|---|---|
| Approval opened / answered | `pre_approval_request`, `post_approval_response` (`:147`) | `tools/approval_prompt.py:242,342`, `approval_gateway_wait.py:113,203`, `approval_smart.py:166`. Kwargs: command (redacted), description, pattern_key(s), session_key, surface; the response adds choice and decided_by. |
| Any human wait (clarify, sudo, approval) | `on_human_input_request` / `on_human_input_resolved` (`:147`) | `tools/human_input_hooks.py:61` (`clarify_tool.py`, `terminal_tool_sudo.py`, approval paths). Payload: kind, request_id, session_id, session_key, platform, redacted prompt; never the human's answer. |
| Kanban | `kanban_task_claimed/completed/blocked` (`:162`), `on_kanban_task_updated`, `on_kanban_worker_exited`, `on_kanban_dispatch_tick` (`:177`) | Fired after commit (`hermes_cli/kanban_db.py:3233-3235`). `blocked` carries `reason` but **not `kind`**, so the connector reads the task row to filter `needs_input`. |
| Turn / session lifecycle | `on_session_start/end`, `agent_loop_stopped`, `subagent_stop` | e.g. "long task finished" pushes |

Constraints that shape the design:

- **Hooks fire in whichever process runs the agent or mutates the board.** That can be the dashboard (`/api/ws` sessions), the messaging gateway, each Kanban worker process, cron, or the CLI. So the connector can't keep push state in memory.
  - Design: every hook appends `{event_id, kind, profile, session_id|task_id, ts}` to a per-backend SQLite outbox.
  - One sender, a supervised background task in the dashboard process, delivers to the relay with retry and dedupe.
- `request_id` from the hooks is not the JSON-RPC server-request id. The push carries only an opaque `event_id` (R4). The app opens the socket, and `open_requests` replay shows the live prompt. So no hook-to-RPC id mapping is needed.
- There is also `ctx.register_approval_transport` (`plugins.py:430`): "receives a redacted ApprovalRequest and returns only a correlated decision". In principle the app could *answer* approvals with no socket open (lock-screen actions). It is inactive until `security.approval.transport: <name>` selects it, and it is one-per-profile. That is a v1.1 candidate; Security has to rule on it.

## 5. Q5: Voice

Voice is **backend-centred and reusable**:

| Path | Endpoint | Where it runs |
|---|---|---|
| Relay STT, upload | `POST /api/audio/transcribe` (base64 data URL, audio/*) `audio.py:83` | backend |
| Relay STT, streaming | WS `/api/audio/transcribe-stream` `:515` | backend |
| Relay TTS | `POST /api/audio/speak`, WS `/api/audio/speak-stream` `:292,592` | backend |
| Client-direct | `GET /api/audio/voice-config` returns provider + **API key** to the client (`:146`; `apps/desktop/src/lib/voice-client-direct.ts`) | client calls the provider directly |
| GPT-Live | `POST /api/audio/voice-live/session` exchanges an SDP offer; WebRTC from the client to OpenAI; delegations become Hermes turns (`:185`; `lib/voice-live.ts`) | client WebRTC, key stays on backend |
| Leases | `/api/audio/stt-lease`, `/api/audio/tts-lease` `:349,481` | backend-issued |

Mobile v1:

- Use **relay mode only**: `expo-audio` records, then upload or stream to `/api/audio/*`, then play the returned audio.
- Never accept provider keys on the phone. Managed backends set `voice.client_direct: false` (see 2.4).
- GPT-Live needs WebRTC (`react-native-webrtc`, a dev build). That is v2.

## 6. Q6: Attachments

Over the **gateway WebSocket** (the app's path):

| Method | Input | Limit / behaviour |
|---|---|---|
| `image.attach_bytes` (`tui_gateway/methods_prompt.py:941`) | base64 `content_base64` | **25 MiB** decoded (`prompt_attachments.py:16`), magic-byte sniffed, extension allow-list |
| `image.attach` (`:913`) | host `path` | gateway-visible path only (useless from a phone) |
| `pdf.attach` (`:972`) | path or base64 | **50 MiB, 25 pages** (`prompt_attachments.py:17-18`). Rasterised via `pdftoppm` at 150 dpi; returns error 5028 if poppler is missing on the backend. |
| `file.attach` (`:1030`) | `data_url` (any MIME) or path | Staged into `<session home>/attachments/`, returns an `@file:` ref (`prompt_attachments.py:187-230`). **No per-file cap in the handler**; the bound is the WS frame. |
| WS frame cap | — | `ws_max_size = 384 MiB` (`hermes_cli/web_server.py:468`) |

Over the **OpenAI-compatible API server** (`gateway/platforms/api_server.py`, :8642):

- Inline image data URLs only. Anything else returns `unsupported_content_type` (`:488`, `:505-536`).
- Request cap: 10 MB (`:233`). Media data-URL inlining stops at 5 MB (`:860`).

**Not suitable for the app.**

Mobile v1:

- Images: client-side downscale, then `image.attach_bytes`.
- PDFs: `pdf.attach`.
- Other files: `file.attach` with a **client-enforced 25 MiB cap**, because a single 384 MiB base64 JSON frame would OOM a phone.
- Chunked upload is a v2 connector endpoint.

## 7. Q7: Expo / EAS

D6 note: the iOS facts below still hold and are kept for the deferred iOS slices (I1–I4). Nothing in v1 needs an Apple account. The Android build and install path is in §12.

- **iOS without a Mac: yes** (deferred by D6).
  - "EAS Submit works on macOS, Linux, and Windows, so you don't need a Mac to ship iOS builds" ([docs.expo.dev/submit/ios](https://docs.expo.dev/submit/ios/)).
  - `eas build --platform ios` runs on Expo's cloud macOS workers ([docs.expo.dev/build/setup](https://docs.expo.dev/build/setup/)).
  - EAS syncs entitlements and capabilities with the Apple Developer portal ([ios-capabilities](https://docs.expo.dev/build-reference/ios-capabilities/)).
  - Needs a paid Apple Developer account (Finance / Legal) and an Expo account.
  - **UNVERIFIED in practice** until slice A0 runs the first `eas build` (no Expo or Apple credentials exist yet).
- **Expo Go is not enough. A development build (`expo-dev-client`, built on EAS) is required from slice A1.** Reasons:
  - push is removed from Expo Go on Android from SDK 53 ([sending-notifications-custom](https://docs.expo.dev/push-notifications/sending-notifications-custom/));
  - Face ID is not testable in Expo Go (iOS only; Android BiometricPrompt works in a dev build either way) ([local-authentication](https://docs.expo.dev/versions/v58.0.0/sdk/local-authentication/));
  - the hardware keypair module is third-party native.

| v1 need | Module | In Expo Go? | Note |
|---|---|---|---|
| Hardware device keypair (R2) | **No first-party Expo module.** Candidates: `expo-secure-enclave` ([GitHub](https://github.com/umar-tariq-1/expo-secure-enclave)), `react-native-biometric-signature` ([GitHub](https://github.com/chamodanethra/react-native-biometric-signature)) | No | Both bind **every signature to a biometric prompt**. Unusable for ≤60 s auth tokens (a biometric prompt on every reconnect). We need a key with no per-use biometric for transport auth, plus a biometric-gated key for approvals and pairing. **Plan: a small in-house Expo module** (Kotlin `KeyPairGenerator` EC P-256 in Android Keystore, StrongBox when present, TEE otherwise: slice A2; Swift `SecKeyCreateRandomKey` with `kSecAttrTokenIDSecureEnclave`: deferred slice I2, same TS API). Maintenance and quality of both third-party modules: **UNVERIFIED**. |
| Small secrets (backend URL, device id) | `expo-secure-store` (Keychain / Keystore) ([docs](https://docs.expo.dev/versions/v58.0.0/sdk/securestore/)) | Yes | iOS Keychain items **survive uninstall**, so clear them on first launch. |
| Biometrics | `expo-local-authentication` | Partly (no Face ID) | |
| Passkeys | none first-party (**UNVERIFIED** third-party) | No | Not needed: the device key covers R2. Defer. |
| App attestation (Security may want it) | `expo-app-integrity` (App Attest / Play Integrity) ([docs](https://docs.expo.dev/versions/latest/sdk/app-integrity/)) | — | Optional hardening of pairing. |
| Push | `expo-notifications` + `getDevicePushTokenAsync()` for raw APNs/FCM tokens, so our own relay can send direct, not through Expo's push service (R4) ([docs](https://docs.expo.dev/push-notifications/sending-notifications-custom/)) | No (SDK ≥53) | v1: an FCM (Firebase) project only. APNs key deferred with iOS. Both publisher-owned, Legal/Finance. |
| Audio capture + playback | `expo-audio` ([docs](https://docs.expo.dev/versions/v58.0.0/sdk/audio/)) | Yes | Background recording is opt-in config. |
| QR scanner | `expo-camera` `CameraView` barcode scanning ([docs](https://docs.expo.dev/versions/v58.0.0/sdk/camera/)) | Yes | |
| Attach files and photos | `expo-document-picker`, `expo-image-picker`, `expo-image-manipulator` | Yes | **UNVERIFIED** individually on SDK 58. |

## 8. Q8: Effort

These figures assume one ~90-turn worker run per slice and include tests. Wall clock depends on Kuda's review cadence and on the external blockers (accounts, Security sign-off), not on build effort.

- **Connector plugin (Python, a Hermes user plugin): 3 slices** (C1–C3), plus relay R1 once Security designs it.
- **App v1 (Expo, Android): 9 slices** (A0–A8).
- **Total for Android v1: about 13 runs.** D6 does not cut the slice count much, because most of the work is platform-neutral, but it removes the iOS QA pass from every app slice and takes Apple enrolment off the critical path.
- **iOS later: about 3–4 runs** (I1–I4 in §9b), when the CEO decides.
- About 3 more runs if Security requires (b) in §2.4 as an upstream PR before Play internal testing.

## 9. Recommendations

### (a) Architecture

**Connector plugin `hq-connector`** (a Hermes user plugin; enabled per profile; declares `hermes >=0.22.2,<0.23`):

| Responsibility | Mechanism |
|---|---|
| Device auth | `register_dashboard_auth_provider(HqDeviceProvider)`: `verify_session` (ES256 device JWT, ≤60 s, jti replay cache, revocation), `supports_password` used only as the pairing redemption seam (§2.4 i) |
| Pairing UX | `hermes hq pair [--profile X] [--label "Kuda Android"]` (`register_cli_command`) prints a QR / short code (one-time, 5 min, single use); dashboard tab with the same function |
| Device admin | `/api/plugins/hq/devices` GET / DELETE (revoke), behind the normal gate |
| Push events | hooks (`pre_approval_request`, `on_human_input_request`, `kanban_task_blocked` filtered to `needs_input`, `kanban_task_completed`, `on_session_end`, optional) → SQLite outbox under `$HERMES_HOME/hq/` → a supervised sender in the dashboard process → relay `{backend_id, event_id}` only (R4) |
| Inbox API | `/api/plugins/hq/inbox`: merged open items. Server requests come from the WS; the connector adds Kanban `needs_input` cards and integration items (R3). `/api/plugins/hq/events/{event_id}` returns push detail. |
| Integrations (optional, R3/R6) | `gh` PR list and status, Coolify deploy status. Read-only. "Approve merge" becomes a Kanban comment or a decision delivered to the agent; the app never calls merge APIs. |
| Capabilities | `/api/plugins/hq/capabilities`: connector version, Hermes version, enabled integrations, contract hash |

Reused core surfaces (no connector code): `/api/ws` (chat, streaming tools, approvals, clarify, sessions, profiles), `/api/audio/*`, `/api/plugins/kanban/*` (board), `/api/profiles/sessions`.

**Push relay** (ours, R4): stateless HTTPS. Stores `{backend_id, device_id, apns|fcm token}` and is authenticated by a per-backend relay key minted at connector install. It sends content-free pushes. Security designs this; Finance prices it.

**App module layout (Expo Router):**

```
app/                      # routes only
  (onboarding)/pair.tsx   # QR scan -> pairing
  (tabs)/inbox.tsx  chat/[backend]/[profile]/[session].tsx  board.tsx  ops.tsx  settings.tsx
src/
  hermes/                 # vendored @hermes/shared (pinned tag) + metro .js shim
  backends/               # registry of backends (D4), per-backend connection manager, socket pool (§3)
  auth/                   # device-key native module bindings, token minting, pairing client
  chat/                   # transcript store, streaming tool calls, approval/clarify sheets, attachments
  voice/                  # expo-audio capture -> /api/audio relay, playback
  inbox/ board/ ops/      # workflow layer; board = /api/plugins/kanban client
  push/                   # expo-notifications, token registration with relay, deep links by event_id
modules/hq-device-key/    # in-house Expo module (Swift/Kotlin), Secure Enclave / StrongBox P-256
```

### (b) Build slice plan (~90-turn runs), Android first (v1.1)

Platform tag:
- **N**: platform-neutral. TypeScript, Python or server code that runs the same on iOS. Most of the work.
- **A**: Android-specific work inside the slice: native Kotlin, Android manifest and permissions, FCM, APK/AAB distribution. Each A item names the iOS counterpart it defers.
- **I**: iOS, deferred by D6. Not scheduled until the CEO decides.

| # | Slice | Tag | Depends on | Done = |
|---|---|---|---|---|
| A0 | Expo app skeleton (Expo Router, SDK ≥ 58), EAS project, vendored `@hermes/shared` + Metro shim, CI (tsc, lint, jest, iOS guard-rail jobs §12.3), `eas.json` profiles `development` / `preview` / `production`, `expo-updates` with channels and `runtimeVersion` policy `fingerprint`, a CI job that runs `eas update --channel preview` on merge | N, plus A: the first `eas build -p android` for the dev-client and preview APKs | Kuda/Finance: an Expo account only (free plan is enough to start, §12.1). No Apple or Google Play account needed. | Kuda installs the dev-client and preview APKs from their EAS links (§12.2); a trivial JS change reaches the preview APK by OTA |
| A1 | Runtime proof on **Kuda's Android phone**: connect to a **dev** Hermes over the URL-remote token mode on a test box; `gateway.ready` → `client.capabilities` → `session.list` → one streamed prompt; check the `WebSocket.OPEN` / `URL` items in §1.1 | N (code), A (device) | A0 | screen recording plus logs from the phone |
| C1 | `hq-connector` scaffold: plugin manifest, `HqDeviceProvider` (verify, revoke, jti cache), `hermes hq pair`, device table, pairing redemption via the password-login seam; pytest suite | N | Security sign-off on §2.4 | pytest green; the local dashboard admits a test-signed token on `/api/ws` and REST |
| A2 | `modules/hq-device-key`: TS API + **Kotlin** implementation (Keystore P-256, StrongBox when present; one key with no per-use auth for transport tokens, one BiometricPrompt-gated key for pairing and approvals); Swift side is a stub that throws `NotImplemented`. Pairing flow (QR → key → redeem), token minting, ws-ticket subprotocol | A (Kotlin); TS API and pairing flow N. Defers I2. | A1, C1 | the phone pairs to a dev backend; revocation kills the next connect |
| A3 | Chat core: profile picker, sessions list/resume, streaming transcript, tool-call cards, interrupt/steer. Android hardware back and predictive-back handled through Expo Router. | N | A2 | parity checklist vs Desktop core (PRD ACs). **Dogfood milestone: Kuda uses HQ for real from here; each later slice reaches him by OTA unless it changes native code.** |
| A4 | Approvals + clarify + sudo sheets (server requests), reconnect replay / `open_requests` | N | A3 | kill the app mid-approval, reopen, answer, the agent proceeds |
| A5 | Attachments (images, PDFs, files with the 25 MiB cap) + voice relay (record, transcribe, speak) | N (permission strings go in `app.config.ts` for both platforms) | A3 | ACs |
| C2 | Push: hook → outbox → sender → relay client; `/inbox`, `/events/{id}` | N | C1, R1 | an event lands in the relay sandbox with no content in the payload |
| R1 | Push relay service (separate repo or service; hosting per R5). `PushProvider` interface with an **FCM HTTP v1** sender; the APNs sender is an interface stub | A (FCM sender); interface N. Defers I3. | Security design, Finance envelope, an FCM project | an FCM test push reaches Kuda's phone |
| A6 | Push in app: `getDevicePushTokenAsync()` (FCM token), registration with the relay as `{provider:"fcm", token}`, `POST_NOTIFICATIONS` runtime permission (Android 13+), notification channels (approvals = high importance, Kanban = default, done = low), deep link by `event_id`, inbox screen | A (channels, permission, FCM token); inbox and deep links N | A4, C2, R1 | an approval on the locked phone deep-links to the live prompt |
| A7 | Board (Kanban API client) + multi-backend registry (D4) | N | A3 | two backends switchable; board read and comment |
| C3 | Integrations (gh PRs, Coolify deploys, read-only) + `/capabilities` + contract test against `gateway-contract.openrpc.json` for the pinned range (R9) | N | C1 | the contract test runs in connector CI |
| A8 | Ops tab (PRs / deploys / briefs), polish. `production` profile (AAB) + `eas submit -p android --track internal` to **Play internal testing** (R7, §12.2 step 4) | N (ops tab), A (Play distribution) | A6, A7, C3; Google Play Console account (Finance/Legal) | team testers installed from Play internal testing |

**Deferred iOS slices (D6; schedule only after the CEO decision):**

| # | Slice | Est. | Note |
|---|---|---|---|
| I1 | Apple Developer enrolment, bundle id, APNs key, EAS iOS credentials, first `eas build -p ios`, TestFlight | 0.5 run + account lead time | Finance/Legal own the account |
| I2 | Swift Secure Enclave implementation of `hq-device-key` behind the A2 TS API | 1 run | Built and tested on EAS macOS workers only |
| I3 | APNs sender in the relay behind the R1 `PushProvider` interface; iOS notification categories mapped from the A6 channel table | 0.5–1 run | |
| I4 | iOS QA pass: background suspension vs replay (§9c risk 5), Keychain-survives-uninstall clearing, safe areas, App Review prep (risk 9) | 1 run | |

Order (Android v1): A0 → A1 → (C1 ∥ A0 follow-ups) → A2 → A3 (**dogfood daily from here**) → (A4 ∥ A5 ∥ A7 ∥ C3) → C2 + R1 → A6 → A8.

Critical path: the Expo account (A0, now the only account A0 needs), Security's sign-off on §2.4 (C1) and the relay design (R1). The Google Play Console account is needed only by A8, and the FCM project only by R1/A6.

### (c) Risks

1. **A device token is full operator scope** (§2.4). That includes `/api/pty`, config, and provider keys via `voice-config`. Mitigation: `voice.client_direct: false`, ≤60 s tokens, hardware keys, an upstream route-scope PR. Owner: Security.
2. **Pairing rides the password-login seam** (§2.4 i). An upstream refactor of `/auth/password-login` could break it. Pin the Hermes range (R9) and propose upstream public plugin paths.
3. **Upstream churn.** Hermes moves fast. 0.22.x already changed WS auth (ticket subprotocol, `client.capabilities`). The vendored `@hermes/shared` plus the contract test are the guard. Managed-backend upgrades are gated (R9).
4. **Runtime RN gaps not yet proven** (`WebSocket.OPEN`, `URL.protocol`, TextDecoder on device). Low risk, polyfills exist. A1 settles it.
5. **Background (iOS later; Android too under Doze).** Sockets die on suspend. Android is more forgiving, but v1 must not depend on that (guard rail G6, §12.3): long tool runs are only visible through push. Replay on reconnect is proven in Desktop, but a long background gap may exceed the replay ring. The fallback is a full `session.resume`.
6. **Hooks fire in many processes** (gateway, dashboard, Kanban workers, cron). The outbox has to be multi-process-safe (SQLite WAL) and deduped. Kanban `blocked` lacks `kind`, so it costs an extra DB read.
7. **Big attachments.** One JSON frame of base64 up to 384 MiB. The client must cap it.
8. **Hardware-key modules.** Off-the-shelf modules force a biometric per signature. In-house native code is a maintenance surface we own: Kotlin in v1, Swift in I2, with no Android SDK or Mac locally, so every native change is verified only through EAS builds and Kuda's phone (§12.1).
9. **Store/review risk.** An app that remote-controls an agent with shell access may get extra review scrutiny: Play review at public launch, App Review later. Play internal testing has a lighter review. Legal and Product own the listing copy (R8).
11. **Build-minute ceiling (new, D6).** The EAS free plan has 15 Android builds a month on a low-priority queue. Native churn in A0–A2 and A6 could exhaust that in a week. Mitigation: native changes batched per slice; JS by OTA; Starter ($19/mo) if the queue blocks Kuda (Finance, §12.1).
12. **Signing-key custody (new, D6).** The EAS-managed Android keystore is the identity of every sideloaded APK, and it becomes the Play upload key. If it is lost, Kuda has to uninstall and re-pair. Back it up (`eas credentials`) into the company vault; Security owns custody.
10. **agentbox exposure (seen, not tested):** :9119 and :9876 listen on 0.0.0.0. Whether they are reachable from outside is Security's card (brief §3).

## 10. Rulings: positions

- R1, R3, R4, R5, R6, R7, R8, R9: no objection. The code supports all of them. R7 as revised by D6 (direct APK, then Play internal testing) is the easier path: no store account is needed for the first install (§12.2).
- D6: no objection. It costs nothing to keep iOS open if the guard rails in §12.3 run in CI from A0.
- **R2: one objection.** "Scoped" is not possible without core work (§2.4). I propose full scope plus the listed mitigations for dogfood, and a route-scope upstream PR before public launch. Anton decides.

## 11. Proposed follow-up cards (not created)

1. Security (Anton): rule on §2.4. Covers token scope (a/b/c), the pairing bootstrap (i/ii/iii), `voice.client_direct` on managed backends, whether App Attest is required, and the push relay auth design.
2. Finance/Legal (Warren/Harvey): an Expo account now (needed for A0). A Google Play Console account under the publisher entity (organisation account, §12.2) and an FCM project before A8 / R1. EAS plan (free vs Starter, §12.1). Apple Developer and APNs key custody are deferred by D6.
3. Engineering A0 + A1 (Linus): skeleton, EAS Android dev-client and preview APKs, OTA channel, on-device runtime proof on Kuda's phone.
3b. Security (Anton): custody of the EAS-managed Android keystore and the internal-build link setting (§12.2); exposure rules for an ephemeral Metro tunnel (§12.1).
4. Engineering C1 (Linus): `hq-connector` auth provider + pairing CLI. Blocked on card 1.
5. Engineering (Linus): draft upstream issue/PR for NousResearch/hermes-agent: (a) Session route scopes; (b) plugin-declared public auth paths; (c) non-loopback (claimed-https / custom-scheme) redirect for `native_pkce`. File only after Kuda approves contacting Nous.
6. Engineering (Linus, after Security): push relay R1.
7. Product (Meredith): fold §6 attachment limits, §5 voice modes and §3 profile behaviour into the PRD ACs.

## 12. Android first (D6): build path, dogfood install, iOS guard rails

### 12.1 Build path: EAS cloud (recommended) vs a local Gradle toolchain

Host facts, checked on agentbox 2026-10-29 for this card:

```
ls /dev/kvm                      -> No such file or directory
which java javac sdkmanager adb gradle -> (none)   ANDROID_HOME unset, no ~/Android
df -h /                          -> 301G size, 263G used, 26G avail (92%)
free -g                          -> 15 total, 6 used, 9 available (buff/cache 9)
nproc -> 8    node -> v26.9.0
```

| | EAS cloud build | Local Gradle (`expo run:android` or `eas build --local`) |
|---|---|---|
| Host install | None. `eas-cli` via npx. | JDK 17 + Android SDK (platform, build-tools) + NDK + CMake. `eas build --local` also needs the SDK and NDK ([docs.expo.dev/build-reference/local-builds](https://docs.expo.dev/build-reference/local-builds/)). **The card forbids installing it.** |
| Disk | ~0 (build artefacts stay on EAS) | Estimate 10–15 GB with Gradle caches and one project build dir (brief §3). That takes the root disk from 92% to about 96–97%, the level Nick just pruned us back from. |
| RAM | ~0 | Estimate 4–6 GB peak: the RN template's Gradle daemon is `-Xmx2048m` plus metaspace, a Kotlin daemon, and parallel clang for the new-architecture C++ on 8 cores. With 9 GB available and Kanban workers running, that risks the OOM killer taking a worker. Not measured; measuring would need the install. |
| Emulator | n/a | None anyway: no `/dev/kvm`. |
| Cost | Free plan: 15 Android builds/month, low-priority queue, EAS Update to 1K MAUs. Starter: $19/mo with $45 of build credit and a high-priority queue ([expo.dev/pricing](https://expo.dev/pricing), 2026-10-29). | Host capacity, operator time, and the disk/RAM risk above. |
| Reproducibility | Pinned EAS images; same pipeline later builds iOS on macOS workers (I1). | Drifts with the host. |

**Recommendation: EAS cloud for every native build.** Free plan to start; Finance moves us to Starter if the low-priority queue blocks Kuda for more than an hour a build or we pass 15 native builds a month.

What still runs on agentbox (no SDK needed, proven in the v1 spike where marked):
- `npm ci`, `tsc --noEmit`, ESLint, Jest.
- `npx expo export --platform android --platform ios`: the JS/Hermes-bytecode bundle for both platforms (**proven**, §1.2).
- `npx expo prebuild --platform android|ios --no-install` into a scratch dir: generates the native projects from config plugins so their output can be checked. Nothing generated is committed (CNG, G1). Runs without an SDK; **UNVERIFIED** on SDK 58 until A0.
- `eas update`: publishes JS updates. Needs no SDK.

Live dev loop: the dev-client APK on Kuda's phone loads JS from Metro. The phone is not on agentbox's LAN, so Metro would need a tunnel (`npx expo start --tunnel`, or the Cloudflare quick-tunnel we already use). That exposes source to the internet while it runs. Default: **no live Metro**. Workers ship JS to the dev client and the preview APK as EAS Update builds on a `development` / `preview` branch. An ephemeral tunnel is only for a debugging session Kuda is in, and only under the rules Security sets (§11 item 3b).

Fallback if EAS is unavailable or blocked: a GitHub Actions `ubuntu-latest` runner (it ships with the Android SDK) runs `eas build --local -p android`. That is still off-host, so the "no SDK on agentbox" rule holds. Not set up; only if needed.

### 12.2 Dogfood install path to Kuda's phone

Three installable variants, one Android `applicationId` each, so they can sit side by side:

| Profile (`eas.json`) | applicationId | What it is | Update channel |
|---|---|---|---|
| `development` | `com.muchiround.hq.dev` | Dev-client APK (`developmentClient: true`, `distribution: "internal"`). Debug menu, loads any compatible update or a Metro URL. For workers and debugging. | `development` |
| `preview` | `com.muchiround.hq.preview` | Release-mode APK (`distribution: "internal"`, `android.buildType: "apk"`). **The app Kuda uses every day.** | `preview` |
| `production` | `com.muchiround.hq` | AAB for Play (`eas submit`). From A8. | `production` |

The final ids are placeholders until the name is settled (R8). The Android id can never change after the first Play upload, so Legal should settle it before A8, not before A0.

Steps:

1. **First install (A0).** `eas build -p android --profile preview` finishes with an install URL and a QR code ([internal distribution](https://docs.expo.dev/build/internal-distribution/), [APK install](https://docs.expo.dev/build-reference/apk/)). Kuda opens it on the phone, allows "Install unknown apps" once for the browser, and installs. No Play account, no USB, no adb.
   - Turn **off** "Unauthenticated access to internal builds" in the EAS project settings, so the link needs an Expo login. The APK holds no secrets (keys are minted on the device, §2.4), but it is still our binary.
2. **Pairing (A2).** Kuda runs `hermes hq pair --label "Kuda Android"` (or uses the connector's dashboard tab) and scans the QR code in the app.
3. **Updates.**
   - **JS / assets (most changes): EAS Update, over the air.** A CI job runs `eas update --channel preview` after a reviewed merge. The app checks on launch and applies the update on the next cold start (expo-updates default). No reinstall.
   - `runtimeVersion` policy `fingerprint` ([runtime versions](https://docs.expo.dev/eas-update/runtime-versions/)): any native change gives a new fingerprint, so an update can never land on an APK whose native code cannot run it.
   - **Native changes** (a new module, a config-plugin change, an SDK bump, A2/A6 Kotlin): a new `preview` APK from the same link flow. It installs over the old one and keeps the data, because EAS signs it with the same keystore.
   - Rollback: republish the previous update to the channel (`eas update:republish` / `eas update:rollback`).
   - Update signing: expo-updates supports code-signed manifests. Which EAS plan it needs is **UNVERIFIED**. Security decides whether the dogfood phase needs it (the channel is already behind our Expo account).
4. **Play internal testing (A8).**
   - Needs a Google Play Console account ($25 one-time). Recommend an **organisation** account under Muchiround LLC: personal accounts created after 2023-11-13 must run a 12-tester, 14-day closed test before production access ([Play Console help](https://support.google.com/googleplay/android-developer/answer/14151465)). Internal testing itself is open to either. The organisation account needs a D-U-N-S number, which takes time, so Finance/Legal should start it early.
   - The first AAB for a new app goes up through the Play Console by hand. After that, `eas submit -p android --track internal`.
   - With Play App Signing, Google re-signs the app. The EAS keystore becomes the upload key. A Play-installed `com.muchiround.hq` is a different app from the sideloaded `.preview`, so both can sit on the phone; Kuda drops `.preview` when he is happy with Play.
   - OTA keeps working on Play builds (channel `production`).

### 12.3 Guard rails that keep v1 iOS-ready

| # | Guard rail | How it is enforced |
|---|---|---|
| G1 | **Continuous Native Generation.** No committed `android/` or `ios/` directory. Every native setting lives in `app.config.ts` plus config plugins, with the `ios` block (bundle id, permission strings, associated domains) filled in alongside `android`. | CI fails if `android/` or `ios/` is tracked. |
| G2 | **iOS bundles and prebuilds on every PR**, on Linux, without a Mac or an Apple account: `expo export --platform ios` (proven in §1.2) and `expo prebuild --platform ios --no-install` in a scratch dir. | CI jobs `ios-bundle` and `ios-prebuild`, required checks. |
| G3 | **Dependencies must support iOS.** Prefer Expo SDK modules. Any third-party native module needs an iOS implementation (podspec / `expo-module.config.json` platforms include `ios`). | A CI script walks `node_modules` for native deps added by the PR and fails on an Android-only one. Exceptions are written into the PR and the deliverable. |
| G4 | **Platform code only behind adapters.** `Platform.OS`, `Platform.select` and `*.android.tsx` / `*.ios.tsx` files only under `src/platform/`. Every Android adapter has an iOS file next to it, even if it is a stub that throws `NotImplemented` with an I-slice reference. | ESLint `no-restricted-syntax` / `no-restricted-imports` outside `src/platform/`. |
| G5 | **One TS API for the hardware key** (`modules/hq-device-key`): P-256 / ES256 only, the one curve both the Secure Enclave and StrongBox support. No RSA or Ed25519, even though Android Keystore offers them. The Swift stub ships from A2. | Module API review in A2; the connector rejects other `alg` values. |
| G6 | **Design for iOS background rules.** No Android foreground service, WorkManager socket or long-lived background connection in the core flow. Background = content-free push + replay / `open_requests` on reconnect. | Code review; no `FOREGROUND_SERVICE` permission in the manifest (checked from the prebuild output). |
| G7 | **Push abstracted over FCM and APNs.** App: `PushTransport` returns `{provider, token}`. Relay: `PushProvider` interface; FCM sender in R1, APNs sender in I3. Payload stays content-free and under both platforms' 4 KB limit. The A6 Android channel table carries an iOS category / interruption-level column. | Relay contract tests run against both a real FCM sender and a fake APNs sender. |
| G8 | **No Android-only security dependency.** Pairing and auth must not need Play Integrity. If Security wants attestation, `expo-app-integrity` covers Play Integrity and App Attest together. | Security review (§11 item 1). |
| G9 | **Navigation and layout.** Expo Router for navigation; Android back and predictive-back come from it. No action is reachable only through the back gesture. Safe-area insets everywhere. | PRD ACs (Meredith) and review. |
| G10 | **Storage assumptions.** `expo-secure-store` only. Implement now the iOS first-launch Keychain clearing (§7: Keychain items survive uninstall), even though Android wipes app data on uninstall. | Unit test of first-launch logic. |
| G11 | **Deep links** go through Expo Router with a custom scheme plus https links. Host `assetlinks.json` now, and reserve `apple-app-site-association` on the same domain. | A6 ACs. |
| G12 | **Android-only extras are additive.** Home-screen widget and quick-settings tile are v1.x candidates. They live in their own config plugin and never carry core functions. | Slice review. |

Optional, needs a CEO OK because D6 defers iOS builds: one `eas build -p ios --profile simulator` at the end of A0 and before each Expo SDK bump. I expect simulator builds to need no Apple account (unsigned), but that is **UNVERIFIED**. It would catch native iOS compile breaks that G2 cannot. It costs one of the 15 free iOS builds a month. Default: off.

## Appendix: evidence index

- Hermes source: `~/.hermes/hermes-agent` at `d923a5eb487` (0.22.2, 2026-10-15). All file:line references are against that commit.
- Spike project: `/home/user/.hermes/kanban/boards/muchiround/workspaces/t_15780e53/hqspike` (throwaway, not pushed; `metro.config.js`, `App.tsx`, `export.log`).
- External docs accessed 2026-10-29: the URLs inline above.
- v1.1 host facts (§12.1): `ls /dev/kvm`, `which java javac sdkmanager adb gradle`, `df -h /`, `free -g`, `nproc` on agentbox, 2026-10-29 (card t_a40c5f7a). No packages were installed.
