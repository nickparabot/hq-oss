# Chat on the phone: safety rules

These are the safety rules the A3 chat core enforces on the phone. The code is the source of truth. These notes are kept in sync with it.

## Slash commands on the phone

Code: `src/chat/slash-policy.ts` (the policy) and `src/chat/slash.ts` (`sendSlash` and `runSlash`).
History: Security A3 B-1, then the CEO decision and VP ruling R-A3-1 (2026-10-29).

### What the phone sends

The phone sends only what the backend offers it. Every slash command is checked against the backend's `commands.catalog` before anything goes on the wire.

| Typed | What happens |
|---|---|
| A command in the catalog's `pairs`, or one of its aliases (`canon`) | Sent, the same as on Desktop: `slash.exec`, falling back to `command.dispatch` |
| A skill from the catalog | Sent with `command.dispatch` only, never `slash.exec` |
| A skill whose name is also a command (allowed or not) | Refused, so a skill can never shadow a command |
| `/approve [session\|always]` | Allowed even though it is gateway-only, behind the high-risk gate |
| Anything else: a `hidden` command, other gateway-only commands, unknown names, typos | Refused on the phone. Nothing is sent, not even `session.create` |
| More than one line, or control characters | Refused (one command per send) |
| Hidden or special characters: C0/C1 controls (tab aside), U+2028/U+2029, format characters (zero-width, bidi, BOM), any whitespace other than ASCII space and tab | Refused, with the codepoint named. Nothing is sent (Security A3 F-1) |
| `/approvals` with an argument other than `manual`, `smart` or `off` | Refused (an argument the phone can't read is not assumed safe) |
| Anything, when the catalog could not be loaded | Refused (fails closed) |

The phone splits the command name and argument with Python's whitespace rules (`src/chat/py-text.ts`: CPython's `str.isspace()` set, checked against the fixture `src/chat/fixtures/python-isspace.json`), the same way the backend's `str.strip()` / `str.split()` do. JavaScript's whitespace differs (U+0085 and U+001C..U+001F are whitespace only in Python), so "/approvals off" plus a NEL used to classify as an unknown argument while the backend saved `off`. What goes on the wire is the classified name and argument, not the raw text.

Queue refuses slash text, because slash commands run straight away.

### High-risk commands

These commands let commands run without anyone answering:

| Command | Effect shown on the confirm sheet |
|---|---|
| `/yolo` (turning it on) or `/yolo on` | "/yolo: this session runs every command without asking, until you turn it off." |
| `/approvals off` | "/approvals off: EVERY session on profile <p> runs without asking, until you turn it back on." |
| `/approvals smart` | "/approvals smart: in EVERY session on profile <p>, commands judged low-risk run without asking you, until you change it back." |
| `/approve`, `/approve session`, `/approve always` | "the dangerous command waiting in this session runs", plus the session or permanent scope |

Each one runs only after both of these steps:

1. **The confirm sheet.** It states the effect and scope in plain words, and you hold the button to confirm (about 1.2 s; a tap does nothing).
2. **The Class 3 BiometricPrompt** on the backend's approval key. It signs a digest of `slash:<action>`. There is no PIN fallback.

If you cancel at either step, nothing is sent. A phone with no approval key cannot run these commands. This gate protects against a lost or unlocked phone, not against the owner.

`/yolo` goes out as an explicit `config.set {key: "yolo", value: "on"|"off"}` and never as the toggle, so what you confirmed is exactly what happens.

### Making things safer never asks

`/yolo off` and `/yolo` while autonomy is on, `/approvals manual` and a bare `/approvals` all run without the gate.

### The autonomy banner

`session.info` reports `yolo` and `approval_mode`. While `yolo` is true, the chat shows a persistent banner: "Autonomy on: commands run without asking." Under it, the banner gives the scope: "This chat only", or "Approvals are off for every chat on profile <p>".

**Turn off** is a single tap, with no biometric:

- if approvals are `off`, it sends `slash.exec "approvals manual"`;
- it then sends `config.set yolo off` for this session.

If the backend was started with `--yolo` (HERMES_YOLO_MODE), the phone cannot turn autonomy off. The banner stays, which is the truth.

### Known gap

The gate runs on the client only. The hq-device connector has no per-method RPC scope for device tokens yet (Security A3 N-1), so a modified client could skip the gate. Server-side scoping is S3 work.

## Links in agent output (Security A3 B-2)

`src/ui/sheet.tsx` `linkTarget` decides which links can be opened. It is our own strict parser, not `new URL()`, because React Native's `URL` is regex-based and is not WHATWG.

- **Allowed:** only `http`, `https` and `mailto` (one plain address).
- **Refused:** userinfo (`https://accounts.google.com:443@evil.example`), backslashes, whitespace and control characters, non-ASCII hosts (IDN homographs; punycode `xn--` is fine), and ports above 65535.
- **The dialog title** is the exact host the browser will open, in lowercase.

## Drafts (Security A3 B-3, N-6, N-7)

Drafts live in expo-secure-store. `forgetBackend()` closes the backend's chat socket, wipes its drafts, and then deletes the keys and the record. Every removal path calls it: Unpair, self-revoke from Devices, and the pairing cleanup.

A confirmed revoke (close 4403, `markRevoked`) wipes the keys and the drafts, and keeps the record marked as revoked.

The writes for each backend are serialized, and a wiped backend is tombstoned, so a debounced save can't land after the wipe.

## Approvals, clarify and replay (A4 / PRD S3)

Server requests land in `RequestCenter` (`src/chat/requests.ts`), one per backend connection.

| Request | Tier | What the phone can send |
|---|---|---|
| `approval` | T1 | `{choice: "deny"}` (one tap), or `{choice: "once"}` only through `src/decisions/approve.ts`: full command on screen for 1 s, hold, Class 3 BiometricPrompt over the approval key. `session`, `always` and `all` are never sent. |
| `clarify` | T0 | `{answers: {qid: text \| null}}`. The backend sends the first choice as `"<text> (Recommended)"`; the phone strips the suffix and marks the first choice itself. The backend accepts the bare text. |
| `sudo`, `secret`, `vault.*` | RO | Nothing but a JSON-RPC error frame (code 4001, "cancelled on the HQ phone"). No field for a password or secret exists (D-2, SR-1). |

Answers go through `request.answer {id, result}`. `"expired"` means the request already ended on another surface or timed out, so the card turns "answered elsewhere" (AC-27).

Replay. When the socket drops, open cards turn `stale` and cannot be answered. On every `gateway.ready` (reconnect and cold start), `src/decisions/sync.ts` calls `session.active_list`, then `session.activate {omit_messages: true}` for each session whose status is `waiting`. Activate adds this socket as another viewer and does not displace Desktop. The backend re-delivers the open requests with the same ids, and the cards open again. When every activate succeeded, `resynced()` ends the cards that did not come back. If an activate fails, nothing is presumed ended.

### E2E

`connector/tests/test_approvals_e2e.py` drives `connector/tests/app-client/approvals.mjs` (the app's own RequestCenter, gate and sync) against a real dashboard with the stub model. The stub's `approve <tag>` turn runs `rm -rf hq-e2e-scratch-<tag>`, a recursive delete of a path that doesn't exist: harmless, but the gate asks. `ask <tag>` calls `clarify`. The run covers:

- Deny: the agent is told the command was blocked.
- Approve once: the command runs.
- Clarify: answered with the recommended choice.
- Socket killed mid-approval: the card goes stale, the same id is replayed, it is approved, and the agent proceeds.
- App killed mid-approval: a fresh connection and RequestCenter get it back through `active_list` and `activate`, it is approved, and the agent proceeds.
- A second answer to a settled id: `expired`.

## Typed blocks in a reply (charts)

A reply can carry one typed block: a small bar chart, emitted by the connector's `hq_chart` tool.
The block is the tool call's own arguments, so it needs no new gateway method, no new route and no
new permission, and the tool's result is the block's text rendering — which is exactly what a client
that does not know the block shows (an old app shows the ordinary tool row with those numbers).

No HTML, no WebView, no remote code, no URL to fetch: a spec is data, every string is stripped of
control and format characters and capped, and a spec that breaks a limit is refused whole. The
renderer (`src/ui/chart.tsx`) draws plain Views from the theme tokens; a tap on a bar names its
values and "Show numbers" opens the text.

Contract, limits and the fallback matrix: `docs/protocol/chat-artifacts.md`. The text rendering is
pinned on both sides by `src/chat/fixtures/chart-golden.json`.
