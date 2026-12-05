# HQ push relay protocol (hq-relay v1)

Status: contract for R1 (relay, `relay/`) and C2 (connector client). Sources: PRD v1.1 §8.2,
AC-39, AC-44, AC-45; threat model B.4, SR-14 to SR-18; feasibility §9a, G7; economics FN-5;
hosting ruling R-RELAY-1 (`docs/BRIEF.md` locked ruling 13, which amends AC-39, B.4 and FN-5).
The reference implementation is `relay/hq_relay/`, and its tests (`relay/tests/`) are the
executable form of this document. If the two disagree, that is a bug: fix one of them in the
same PR.

## 0. Shape in one paragraph

The relay is a small HTTPS service run by us as its own Coolify application on the prod Coolify
server, in its own container and Docker network, with its own SQLite volume (R-RELAY-1; never on
agentbox). Each **backend** (one `hq-connector` install) enrols once and gets an opaque `backend_id`
plus a secret `backend_key`. The backend registers the push tokens of its paired phones, and later
asks the relay to send an event. The relay turns that into an FCM **data-only** message carrying
exactly `{v, b, e, p}` and nothing else. The phone never talks to the relay: it hands its push token
to its own backend over authenticated TLS (A6), and on a push it fetches
`GET <backend>/api/plugins/hq/events/<e>` from that backend (SR-15). The relay holds no backend
credentials and never calls a backend. Backends call the relay outbound only.

```
 phone ──(token, over device-authenticated TLS)──▶ backend (hq-connector)
 backend ──(backend_key)──▶ relay: PUT /v1/devices, POST /v1/events
 relay ──(FCM HTTP v1, service account)──▶ FCM ──▶ phone: data {v,b,e,p}
 phone ──(device token, TLS)──▶ backend: GET /api/plugins/hq/events/<e>
```

## 1. Conventions

* Base URL: `https://<relay-host>/v1`. The dogfood hostname is Nick's choice at install time
  (runbook `docs/runbooks/relay-install.md`). TLS only. The Coolify proxy terminates TLS and
  proxies to the relay container's port 8787 over the relay's own Docker network. The relay
  itself answers only the routes in this document plus `GET /v1/health` (`{"ok":true}`, no data);
  every other path is `404 not_found`, and bodies over 4096 bytes are refused before they are
  read, so neither depends on proxy configuration.
* Request and response bodies are JSON (`Content-Type: application/json`), UTF-8, **at most 4096
  bytes** per request. Unknown members in a request body are rejected (`400 invalid_request`), so a
  client can't believe it sent a field the relay silently ignored.
* Every error is `{"error": "<code>"}`, sometimes with `"retry_after": <seconds>`. Codes are in §7.
  Error bodies never echo the request.
* Endpoints documented with body `{}` also accept an empty body (no `Content-Length` or `0`).
* base64url is RFC 4648 §5 without padding.
* Clients must send `User-Agent: hq-connector/<version>`. It is not checked; it helps an operator
  tell clients apart without logging anything else.

## 2. Identifiers and secrets

| name | format | made by | secret? | notes |
|---|---|---|---|---|
| `backend_id` (`b`) | `^[A-Za-z0-9][A-Za-z0-9_-]{21}$`: 16 random bytes, base64url, redrawn if it would start with `-` or `_` | relay, at enrolment | no (opaque id) | Random, so it never encodes a hostname, profile or person (B.4). It goes into every push. |
| `backend_key` | `hqrk_` + 43 chars base64url (32 random bytes) | relay, at enrolment and rotation | **yes** | Returned once. The relay stores only its SHA-256. The prefix lets secret scanners spot it. |
| enrolment token | `hqre_` + 43 chars base64url (32 random bytes) | relay operator CLI on the relay host | **yes** | One-time by default (`--uses 1`), expires (default 24 h, max 7 days). Stored as SHA-256. |
| `e` (event id) | `^[A-Za-z0-9_-]{8,64}$` | backend | no | Opaque. The backend must not encode content in it (no kind, repo, profile, timestamp-as-text). C2 uses 16+ random bytes base64url. |
| device push token | FCM: `^[A-Za-z0-9_:.-]{20,4096}$`; APNs: `^[0-9a-fA-F]{64,200}$` | the phone's OS | sensitive | Never logged by the relay. |

**Why one `b` per backend, not per phone.** B.4 says "a per-backend key issued at pairing
(connector ↔ relay registration)". The pairing in question is the connector's enrolment with the
relay, and `b` is random per enrolment. A backend that wants per-phone ids (so that two phones
paired to it can't be linked by `b`) can enrol once per phone; the relay doesn't care. C2 decides
this and documents it; the relay contract is the same either way.

**Key custody on the backend (C2).** `backend_key` lives on the backend only: in a 0600 file under
`$HERMES_HOME/hq/`, never in `config.yaml`, never in logs, never sent to a phone. The phone only
ever learns `b`.

## 3. Authentication

Every endpoint except `GET /v1/health` and `POST /v1/backends` takes

```
Authorization: Bearer hqrk_<43 chars>
```

The relay hashes the presented key (SHA-256) and looks up the backend by hash. The backend found
**is** the caller's identity. There is no `backend_id` in any request body or path, so a backend
can't name another backend at all: tenant isolation is structural, not a check that could be
forgotten (B.4: "can send only to device tokens registered for that same backend_id").

* Missing, malformed or unknown key: `401 unauthorized`, with no hint of which.
* Repeated auth failures from one client address: `429 rate_limited` (§6).
* `POST /v1/backends` takes `Authorization: Bearer hqre_<43 chars>` (an enrolment token) instead.

## 4. Endpoints

### 4.1 `GET /v1/health`

No auth. `200 {"ok": true}`. Reveals nothing else (no version, no counts).

### 4.2 `POST /v1/backends`: enrol a backend

```
POST /v1/backends
Authorization: Bearer hqre_…
{}
```

`201 {"backend_id": "<22 chars>", "backend_key": "hqrk_…"}`

* The body must be `{}`. Nothing about the backend (hostname, name, owner) is sent or stored.
* Each successful enrolment uses up one use of the enrolment token. When none are left, or it has
  expired or been revoked, the answer is `401 unauthorized`.
* The relay operator makes enrolment tokens on the relay host only:
  `hq-relay admin enrol-token create [--uses N] [--ttl 24h]` (runbook). The token travels to the
  backend operator out of band, and is typed into `hermes hq relay enrol` (C2) on the backend.
  Never paste it into Kanban, Basecamp, chat or a PR.
* Rate limit: §6.

### 4.3 `POST /v1/backend/rotate`: rotate the key

Auth: current `backend_key`. Body `{}`.
`200 {"backend_id": "<same>", "backend_key": "hqrk_<new>"}`. The old key stops working at once.
`b` and the device registrations are unchanged, so phones notice nothing. Rotate yearly and after
any suspected exposure (SR-18 asks this of push credentials; we apply it to backend keys too).

### 4.4 `DELETE /v1/backend`: leave the relay

Auth: `backend_key`. `204`. Deletes the backend and every device registration under it. The key
stops working. Used on connector uninstall and by "Delete my data" flows on managed backends.

### 4.5 `PUT /v1/devices`: register a device

```
PUT /v1/devices
Authorization: Bearer hqrk_…
{"token": "<device push token>", "platform": "fcm"}
```

* `platform` is `"fcm"` (Android, v1) or `"apns"` (iOS, I3). The app's `PushTransport` returns
  `{provider, token}` (G7); the backend passes `provider` through as `platform`.
* `201 {"registered": true}` when new, `200 {"registered": true}` when the same
  `(backend, token)` was already registered. Re-registering the same token with a different
  platform replaces the platform.
* `422 platform_unavailable` for `"apns"` until I3 ships the APNs sender. The relay keeps a stub so
  the interface is fixed now.
* `409 device_limit` past 50 devices per backend.
* The same token may be registered by several backends (one phone paired to agentbox and to a
  managed tenant). Each registration is separate; deleting one leaves the others.
* What the relay stores, and all it stores, per registration (SR-16, AC-39):
  `(backend_id, device_push_token, platform, created_at)`.

The backend calls this when a paired phone hands it a token (A6), and again whenever the phone
reports a new token (FCM rotates them).

### 4.6 `DELETE /v1/devices`: unregister a device

```
DELETE /v1/devices
Authorization: Bearer hqrk_…
{"token": "<device push token>"}
```

`204`, whether or not the token was registered to this backend (idempotent, and it reveals
nothing). It never touches another backend's registration of the same token. The backend calls this
on device revoke, on "Remove this backend" (AC-13), and when the phone reports push turned off.

### 4.7 `POST /v1/events`: send an event

```
POST /v1/events
Authorization: Bearer hqrk_…
{"e": "<event id>", "p": 1}
```

Optional: `"tokens": ["<token>", …]` (1 to 50) narrows delivery to those of **this backend's**
registered tokens. Tokens in the list that aren't registered to this backend are skipped and counted
in `skipped`; the relay never sends to them. Without `tokens`, the event goes to every device
registered to the backend.

* `p` is `0` or `1`: the priority hint. `1` means "a T1 decision or a security event is waiting"
  (PRD §8.2 `hq.decisions.urgent`, `hq.security`).

Response `200`:

```json
{"sent": 2, "failed": 0, "skipped": 0, "pruned": ["<token>"], "p": 1, "retryable": false}
```

| member | meaning |
|---|---|
| `sent` | messages FCM accepted |
| `failed` | messages that failed for a reason other than a dead token |
| `skipped` | `tokens` entries not registered to this backend |
| `pruned` | tokens FCM reported as dead (`UNREGISTERED`, `SENDER_ID_MISMATCH`). The relay has already deleted these registrations; the backend should mark them inactive and wait for the phone to re-register. |
| `p` | the priority actually delivered (see the alert cap in §6) |
| `retryable` | `true` when at least one failure was transient (FCM 429/5xx or a timeout, after the relay's own single retry). The backend may resend the **same** `e` later; the app dedupes by `e`. |

A backend with no devices (or a `tokens` list with none registered) gets `200` with `sent: 0`.
`503 provider_unavailable` means the relay couldn't get an FCM access token at all (credential
missing, or Google's token endpoint failing); nothing was sent and the backend should retry with
backoff.

The relay sends the event synchronously and answers when every device has been tried. Each FCM call
has a 10 s timeout, so with ≤50 devices a client should allow 60 s. C2's sender is a background task,
so this doesn't block a user action.

## 5. The push payload (SR-14, AC-39)

For each target device the relay sends one FCM HTTP v1 message:

```json
{
  "message": {
    "token": "<device push token>",
    "data": {"v": "1", "b": "<backend_id>", "e": "<event id>", "p": "1"},
    "android": {"priority": "HIGH", "ttl": "86400s"}
  }
}
```

* `data` has **exactly** the four keys `v`, `b`, `e`, `p`. FCM data values are strings, so the app
  parses `v` and `p` as integers.
  * `v` is the payload version, always `"1"` here.
  * `b` is set by the relay from the authenticated caller, never taken from the request. A backend
    can't make a phone believe a push came from a different backend.
  * `e` and `p` come from the request after validation.
* No `notification` block, no title, body, image, click action, channel, tag, `collapse_key` or
  `fcm_options.analytics_label`. A content-free data message is the whole point (R4).
* `android.priority` is transport metadata, not content: `HIGH` for `p = 1` (so it wakes a phone in
  Doze), `NORMAL` for `p = 0`. `ttl` is 24 h: a stale wake-up is harmless because the app fetches the
  event and is told if it's gone (AC-41).
* Size: the payload is under 200 bytes, well inside FCM's and APNs's 4 KB (G7).
* **APNs (I3):** the same four values go in the custom-data part of a `mutable-content` notification
  with a fixed, content-free placeholder alert, which the Notification Service Extension replaces
  after fetching the event (B.4). The `PushProvider` interface (`relay/hq_relay/providers.py`) takes
  the same four-key dict, so I3 adds a sender without touching this contract.

The app **must** treat a push as a wake-up hint only (SR-15): never render anything from it, never
act on it, and check `b` against the backends it holds (an unknown `b` is dropped).

## 6. Rate limits and caps

All limits are per backend unless marked otherwise. They are enforced in the relay process
(sliding windows in memory; a restart resets them). Over a limit, the answer is
`429 {"error": "rate_limited", "retry_after": <s>}` with a `Retry-After` header, and nothing is
sent.

| what | limit |
|---|---|
| `POST /v1/events` | 60 per minute and 600 per hour |
| `PUT /v1/devices` | 30 per hour |
| registered devices | 50 (`409 device_limit`) |
| `POST /v1/backends` | 10 per hour per client address |
| `POST /v1/backend/rotate` | 5 per hour |
| failed authentications | 20 per 10 minutes per client address (then every request from that address gets `429` until the window clears) |

**Alert cap (AC-44 backstop).** At most 10 events with `p = 1` per backend per rolling hour are
delivered with `p = 1`. Past that, the relay still sends the event but with `p = "0"` and
`android.priority NORMAL`, and the response carries `"p": 0`. This is a backstop: the backend owns
AC-44 (it knows which events should alert, and rolls the count into the next event it serves from
`/events/<e>`). A buggy or compromised backend still can't keep a phone waking at high priority.

The client address is the TCP peer, or with `HQ_RELAY_TRUST_PROXY=1` (set in the image, because
the Coolify proxy is the peer) the last `X-Forwarded-For` hop, which the proxy appends. The relay
hostname's DNS record is DNS-only (not behind a CDN), so that hop is the real client.

## 7. Error codes

| HTTP | `error` | when | client action |
|---|---|---|---|
| 400 | `invalid_request` | bad JSON, wrong types, unknown or missing members, a value that fails its format | fix the request; don't retry as is |
| 401 | `unauthorized` | missing, malformed, unknown or revoked key; spent, expired or revoked enrolment token | stop; re-enrol only with a fresh enrolment token from the relay operator |
| 404 | `not_found` | unknown path | |
| 405 | `method_not_allowed` | wrong method on a known path | |
| 409 | `device_limit` | 50 devices already registered | unregister stale devices first |
| 411 | `length_required` | no `Content-Length` on a request with a body | |
| 413 | `too_large` | body over 4096 bytes | |
| 415 | `unsupported_media_type` | `Content-Type` isn't `application/json` | |
| 422 | `platform_unavailable` | `platform` has no sender on this relay (`apns` until I3) | keep the token on the backend; register again after I3 |
| 429 | `rate_limited` | §6 | wait `retry_after` seconds |
| 500 | `internal` | a relay bug | retry with backoff; report |
| 503 | `provider_unavailable` | no FCM access token could be obtained | retry with backoff (start at 30 s, cap 15 min) |

## 8. What the relay logs, and what it never logs (SR-16)

One line per request, to stderr (the container log, `docker logs`):
`<method> <route> <status> <ms> b=<backend_id or -> sent=<n> failed=<n> pruned=<n>`.

Never logged: device tokens, event ids, the `data` payload, keys, enrolment tokens, the
`Authorization` header, request bodies, client addresses, FCM access tokens, and the content of the
service-account file. FCM error bodies are reduced to their status code before logging. The
Coolify proxy's access log is off for the relay's routes (runbook step 6 checks it), so the edge
doesn't log client addresses either.

## 9. FCM credentials (SR-18)

* The relay reads the service-account JSON from the path in `HQ_RELAY_FCM_CREDENTIALS`.
* In production (R-RELAY-1) that file is a host file on the Coolify server,
  `/data/hq-relay/secrets/fcm-service-account.json`, owned by the relay user (uid 10001), mode
  0400, bind-mounted read-only at `/run/secrets/fcm-service-account.json` in the relay container
  only (`relay/docker-compose.yml`). It is never in the image, a build arg, an env value or the
  Coolify database.
* The relay refuses to start if the file is readable by group or others, or if its owner is not
  root or the relay's own (non-root) user. A file owned by the relay user must also be 0400 (not
  writable). Files under systemd's `$CREDENTIALS_DIRECTORY` (`LoadCredential=`, the old VM
  variant) are accepted at 0600. The relay refuses to run as root at all.
* It is never in git (`bin/ci` fails on tracked credential files), never on agentbox, and never in
  an EAS build environment.
* Least privilege (closes B.4's "exact role name UNVERIFIED"). `projects.messages.send` needs
  exactly one IAM permission, `cloudmessaging.messages.create`
  (https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages/send, accessed
  2026-10-30). The predefined roles that carry it, `roles/firebasecloudmessaging.admin` and
  `roles/cloudmessaging.editor`, also carry topic-subscription and delivery-data permissions
  (https://docs.cloud.google.com/iam/docs/roles-permissions/firebasecloudmessaging, accessed
  2026-10-30). So the runbook creates a **custom role with only `cloudmessaging.messages.create`**
  and binds the relay's service account to that alone. The relay requests only the
  `https://www.googleapis.com/auth/firebase.messaging` OAuth scope.
* Rotation: yearly, and at once after any relay incident. Steps are in the runbook.

## 10. Versioning

The path carries the API version (`/v1`) and the payload carries its own (`v`). Additive response
members may appear in v1 at any time, so clients must ignore members they don't know. Anything else
(new request members, a new payload key) is a v2.
