# Programme: native mobile app for Hermes (codename HQ)

**Date:** 2026-10-29
**Owner:** Nick (VP), for Kuda (CEO)
**Status:** CEO decisions locked. Spec and reviews in progress. Engineering builds only after Kuda approves the spec.

## 1. What we are building

A native iOS and Android app that does what Hermes Desktop does, plus the operating layer we use to run Muchiround: a decisions inbox, push notifications, a Kanban board, PRs and deploys, and briefs. It is a public product. People can connect one or more Hermes backends, including ones they run themselves. At first, Muchiround sets the backends up for customers (managed backends).

Codename "HQ". It is a working name only; see R8.

## 2. CEO decisions (Kuda, 2026-10-29, CLI session with Nick)

| # | Decision |
|---|---|
| D1 | Build a native mobile equivalent of Hermes Desktop with our workflow insights built in. |
| D2 | Stack: Expo / React Native. One codebase for iOS and Android. Reuse Nous's MIT-licensed `@hermes/shared` gateway client. Build iOS in Expo's EAS cloud, because we have no Mac. |
| D3 | Distribution: a public App Store and Google Play listing, as a Muchiround product. Onboarding for many users is in scope. |
| D4 | Multiple backends: a user can connect several Hermes backends, including bring-your-own. At first, Muchiround sets them up on the customer's behalf. |
| D5 | v1 = the Desktop core (chat with every profile, streaming tool calls, approvals and clarify, sessions, voice, attachments) plus the workflow layer (decisions inbox, push, board, PRs and deploys, briefs). v2 = file browser and previews, cron, skills, settings. |
| D6 | **Android first** (follow-up, same day). Kuda: "this project will smoothen the way we work and we will work faster agentically to reach our lnr north star. for now lets start with the focus on android because thats the device i use everyday and we can build with ios compatibility in mind". v1 targets Android only. Code, design and security choices must stay iOS-compatible: no Android-only APIs without an iOS path, Expo modules over raw native ones, and the push relay abstracted over FCM and APNs. iOS builds, Apple enrolment and App Store work wait for a later CEO decision. |
| D7 | **Build order and screenshots** (Kuda, HQ chat 2026-10-30). A4 (approvals) first, then A5; the whole v1 chain through A8 carded now. Screenshots become a setting under ruling R-SCR-1: blocked by default, "Allow screenshots" in Settings behind a Class 3 biometric, while pairing, Devices and every decision sheet stay FLAG_SECURE (AC-82 unchanged). |
| D8 | **Push relay on the prod Coolify server** (Kuda, 2026-10-30): "we use the coolify server. It should be secure enough to house all of our infrastructure". Amends AC-39 hosting, threat model B.4 hosting and FN-5. Containment per R-RELAY-1 (own app and network, non-root, read-only rootfs, secret file mount, limits; still never on agentbox). See DECISIONS 2026-10-30. |
| D9 | **Play internal testing deferred** (Kuda, 2026-10-30). A8 builds without the production build, submit or final app id. |
| D10 | **Managed customers on one shared tenant VPS** (Kuda, HQ chat 2026-10-31): "a single vps seperate from the one with our production apps ... each instance in its own docker container and have a persistent volume ... because of resource constraints this is the only viable option now compared to a vps per customer". AMENDS R5 and SR-28 for managed tenants. Containment conditions in ruling R-TENANT-1 (DECISIONS 2026-10-31): separate control plane from prod Coolify, one container and volume per tenant, hardened runtime (gVisor evaluated), a network per tenant, per-tenant limits and disk quota, per-tenant secrets, managed defaults built into the template, off-box backups and audit. Never agentbox, never 198.51.100.10. |
| D11 | **Clients sign in with Muchiround Visa** (Kuda, HQ chat 2026-10-31). One Visa organization per tenant, with roles owner/staff/viewer mapped to HQ permissions; the QR is kept for staff phones and laptops; 2FA required for owners; the device key stays the per-phone credential (R2 unchanged); CLI pairing stays as break-glass. Spec, Security delta, Eng spike and a Legal note are carded now; the build comes after Ayanda's test is running. DECISIONS 2026-10-31. **AMENDED 2026-11-01:** Ayanda's instance pairs through Visa, not CLI; the owner path is built before she starts. Q-1..Q-4 answered; R-D11-1 standing support seat (viewer-only, shared account). |

## 3. Facts already verified (do not redo)

- **agentbox Android constraints (checked 2026-10-29):** no `/dev/kvm`, so no Android emulator on the host; test on Kuda's real phone. No Android SDK or JDK installed. The disk was 97% full; Nick pruned 14 GB of Docker build cache and it now has 25 GB free (92%). A local Gradle toolchain needs about 10–15 GB and several GB of RAM alongside the workers, so EAS cloud builds are the default unless the spike shows otherwise.
- **agentbox (198.51.100.20):**
  - Hermes v0.22.2, git install, commit `d923a5eb487` (2026-10-15).
  - `hermes-gateway`, `hermes-dashboard` and `campfire-adapter` run as systemd user units behind Caddy.
  - 15 GB RAM, x86_64 Linux, Node 26.9. There is no Mac.
- **Listeners:**
  - The API server is enabled on `127.0.0.1:8642`, with `API_SERVER_KEY` set.
  - The dashboard listens on `0.0.0.0:9119` and has basic auth configured. Caddy serves `ai.ourhost.example` → 9119.
  - The Basecamp signature proxy listens on `0.0.0.0:9876`.
  - Whether :9119 and :9876 can be reached from outside without going through Caddy is NOT verified (Security, section A of their card).
- **Hermes protocols** (docs: developer-guide/programmatic-integration):
  - ACP over stdio.
  - TUI-gateway JSON-RPC over stdio or WebSocket (`tui_gateway/ws.py`). It carries approvals, clarify, sudo/secret prompts, steer, session list/resume/branch and subagent status, and replays `open_requests` when a client reconnects.
  - The OpenAI-compatible API server: HTTP + SSE, `/v1/runs`, `/api/sessions/{id}/chat/stream`.
- **Breaking-change precedent:** a WebSocket client must call `client.capabilities {"server_requests": true}` after `gateway.ready`, or every approval and clarify is refused for it.
- **Desktop source:**
  - The app lives in `~/.hermes/hermes-agent/apps/desktop` (Electron 40, React, @assistant-ui).
  - The shared TS package `apps/shared` (`@hermes/shared`) has `json-rpc-channel.ts`, `json-rpc-gateway.ts`, `gateway-contract.openrpc.json` with generated types, `gateway-events.ts`, reconnect backoff and `websocket-url.ts`.
  - The licence is MIT, © 2025 Nous Research.
- **Market (as of 2026-10-20):**
  - No official Nous mobile app has been released. Nous is hiring a mobile engineer, and the feature request is NousResearch/hermes-agent#98196.
  - Third-party clients:
    - Herald: iPhone, iPad, Watch, CarPlay and Android, $12.99 once.
    - Hermex: iPhone, free.
    - Hermes Conduit.
    - ERMIS / "Hermes AI": iPhone, with in-app purchases.
    - An unattributed "Hermes Agent App" on TestFlight.
- **Entities (DECISIONS 2026-10-23):** Kudapara Pty Ltd (South Africa) owns and licenses the platform. ZimCo is the Zimbabwe operating company. Legal rules on which one publishes the app.

## 4. VP rulings (reviewers may challenge on their PR)

- **R1. A client, not a fork.** The app never modifies Hermes core. Everything that has to run next to Hermes ships as a Hermes plugin (the "HQ connector") that installs on any Hermes. Bring-your-own backends then get the same features as managed ones.
- **R2. The phone never holds a Hermes API key or dashboard password.** Pairing by QR code or short code mints a per-device credential, bound to a device keypair (Secure Enclave / Android Keystore), scoped, and revocable per device. Security owns the exact design.
- **R3. The workflow layer is generic first.**
  - The decisions inbox collects open Hermes server requests (approval, clarify), Kanban cards blocked `needs_input`, and items from configured integrations.
  - GitHub PRs and deploys (gh, Coolify) are optional connector integrations, not hard-coded Muchiround behaviour.
  - Muchiround's own setup is customer zero.
- **R4. One central push relay, run by us.** The APNs and FCM keys belong to the publisher, so all pushes go through it. A push carries no content: only an opaque event id and a backend id. The app then fetches the detail from the backend. Security must confirm this.
- **R5 (AMENDED by D10 / R-TENANT-1: one shared tenant VPS, a hardened container per customer). Managed backends never run on agentbox or on the product hosts** (Coolify 198.51.100.10). Each customer gets an isolated VM or equivalent, and tenants never share a shell. Finance and Security own the hosting design and COGS. Provisioning automation is a later phase.
- **R6. App actions never bypass policy.** "Approve merge" in the app is a decision delivered to the agent, which then runs its own gate. The app never calls the GitHub merge API directly.
- **R7. Dogfood first.** v1 goes to Kuda's Android phone first, as an APK installed directly through internal distribution (no store needed), then Play internal testing for the team. Public store submission is a separate CEO decision, made after Legal and Security sign off.
- **R8. Naming.** "HQ" is a codename. The public name must not imply Nous endorsement. Legal rules on whether "Hermes" can appear in the name and listing, and what attribution the MIT licence requires.
- **R9. Version pinning.** The connector declares a supported Hermes version range, and contract tests run against `gateway-contract.openrpc.json`. Hermes upgrades on managed backends are gated changes.

## 5. Strategy fit (stated once)

**Kuda's framing (D6):** HQ is first an internal velocity tool. It makes the agent org faster and so serves the LNR north star. The public product comes second. Finance budgets the dogfood phase as internal tooling and the public launch separately.


STRATEGY.md sets LNR as the north star. Its spend rule: no material scale opex justified off non-leads streams until LNR is at least $4.5K/mo for 3 consecutive months. Adjacent ventures are "ignore for spend/focus". HQ is a new venture outside LNR. Kuda's decision stands. Finance states the spend envelope that keeps HQ inside the rule (developer accounts, EAS, push relay, a managed-VM pilot) and names anything that would need an explicit exception.

## 6. Workstreams (parallel root cards)

| Dept | Card scope | Deliverable path (via company-repo PR) |
|---|---|---|
| Product (Meredith) | v1 PRD with numbered acceptance criteria | `product/deliverables/2026-10-hq-mobile-prd.md` |
| Security (Anton) | Threat model, pairing/auth, push relay, tenant isolation; plus the live agentbox exposure check | `security/deliverables/2026-10-hq-mobile-threat-model.md` |
| Legal (Harvey) | Publisher entity, naming and attribution, store policies, Terms and Privacy for the app and the managed service, data protection | `legal/deliverables/2026-10-hq-mobile-legal.md` |
| Finance (Warren) | Costs, unit economics, pricing options, store-fee mechanics, spend envelope | `finance/deliverables/2026-10-hq-mobile-economics.md` |
| Engineering (Linus) | Read-only feasibility spike that answers §7 | `engineering/deliverables/2026-10-hq-mobile-feasibility.md` |

Shared rules for every card:

- Post your PR URL on your own card only.
- Propose follow-up cards in your deliverable. Don't create them.
- Work in your own worktree off `origin/master`, never in the shared checkout at `~/work/company-repo`.

Nick creates the engineering build chain only after Kuda approves the PRD.

## 7. Open engineering questions (feasibility spike)

1. Does `@hermes/shared` run under React Native's JS engine? List every Node, DOM or Electron dependency and what must be polyfilled or forked.
2. How does a remote client authenticate to the gateway WebSocket today (dashboard basic auth, session token, Nous OAuth, the webapp)? Which endpoint and path does the webapp use?
3. Does one gateway WebSocket serve every profile, or is it one per profile? How does Desktop switch profiles?
4. Can a plugin observe "server request opened" (approval, clarify) and Kanban transitions, so it can emit push events (observer hooks, plugin hooks)?
5. Voice: what does Desktop use for STT and TTS, and does it run on the backend (reusable) or on the client?
6. Attachments: what are the limits and paths (`image.attach`, API inline images; non-image files are unsupported over the API)?
7. Expo: confirm that EAS can build and submit iOS without a Mac. List the native modules v1 needs (secure storage, biometrics/passkeys, push, audio capture and playback, a QR scanner) and whether Expo Go is enough or a dev client is needed.
8. Estimate: effort for the connector plugin and for the app v1, sliced to fit worker runs.
