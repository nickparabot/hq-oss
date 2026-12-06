# HQ pairing and device-auth protocol (hq-connector v0.1.0)

Status: implemented in `connector/` (C1; Visa sign-in pairing in section 10, C-V2). Sources: Security B.2.3 (pairing), B.2.7, SR-1..SR-12;
addendum-1 SA-3, SA-4, SA-5, SA-6a, SA-7, SA-13. The reference client is
`connector/tests/hqclient.py`. The app must produce the same bytes.

> **For Anton (Security review): one deviation from B.2.3.** The pairing MAC input puts a
> **2-byte big-endian length prefix in front of `name`**. B.2.3 has `pubkey || name || nonce`,
> where the boundary between `name` and `nonce` is ambiguous: `("ab", "cd…")` and
> `("abc", "d…")` give the same input. The prefix makes the encoding injective. See
> [MAC](#3-pairing-mac).

All base64url below is RFC 4648 §5 without padding. "Origin" means `hq.public_origin` from the
root `config.yaml` (for example `https://hq.ourhost.example`).

## 1. Pairing URI (QR) and manual code

`hermes hq pair` (or the operator-only `POST /api/plugins/hq/admin/pairings`) creates a pairing.
It is single use, lasts 5 minutes or less (`--ttl` 30-300 s), and is shown once:

```
hq-pair:v1?b=<urlencoded origin>&id=<pairing_id>&s=<secret>[&p=<urlencoded profile>]
```

| field        | value |
|--------------|-------|
| `pairing_id` | 8 chars of Crockford base32 `[0-9A-Z]{8}`. An identifier, not a secret. |
| `secret`     | 32 random bytes, base64url (43 chars). Only in the QR. |
| manual code  | `<pairing_id>-XXXXX-XXXXX`: the id, then 10 Crockford base32 chars (50 bits). The user types it; matching ignores case, `-` and spaces. |

The URI carries no API key, password or session. The secret and the short code exist only in the
pairing row. Both are wiped on redeem, expiry, cancel or invalidation, and are never logged
(SA-7).

## 2. Pair token (`hq-pair+jwt`)

The app generates its device key (P-256, non-exportable, StrongBox/Keystore or Secure Enclave)
and sends **one** request:

```
POST /api/plugins/hq/pair/redeem
Authorization: Bearer <pair token>
```

The pair token is a compact JWS:

* Protected header, **exactly** these bytes before base64url:
  `{"alg":"ES256","typ":"hq-pair+jwt"}`. Any other header bytes (key order, spaces, extra
  members) are rejected, and the edge allowlist matches the encoded segment.
* Signature: ES256 by the **embedded** key, raw `r||s` (64 bytes, 86 chars). DER is rejected.
* Payload:

| claim        | rule |
|--------------|------|
| `pairing_id` | `[0-9A-Z]{8}` |
| `jwk`        | `{"kty":"EC","crv":"P-256","x":…,"y":…}`, the device public key (point validated) |
| `name`       | device name, validated and never transformed (rules below) |
| `nonce`      | base64url, 22-128 chars (128 bits or more of randomness); the app sends 43 chars (32 random bytes) |
| `iat`, `exp` | `exp - iat` 60 s or less; up to 30 s clock skew |
| `aud`        | must equal the origin |
| `mac`        | base64url HMAC-SHA256, 43 chars (§3) |

**`name` rules.** The server rejects the token (401, audit reason `bad_name`) instead of fixing
the name, because the MAC covers the exact bytes sent. A valid name:

* is 1-64 code points and at most 128 UTF-8 bytes;
* has no leading or trailing whitespace of any kind (NBSP included; trim with a Unicode-aware
  trim, not Java `String.trim()`);
* is NFC (normalise on the device before computing the MAC);
* contains no character of Unicode category Cc (C0/C1 controls, DEL), Cf (bidi controls such as
  U+202E, zero-width characters, BOM), Zl, Zp, Cs, Co (private use) or Cn (unassigned);
* contains no Default_Ignorable_Code_Point (Hangul fillers, CGJ, variation selectors, ...) and no
  U+2800 BRAILLE PATTERN BLANK (Security R-1). These render as nothing.

Any of these would let a hostile device spoof the name shown in the operator's confirmation
prompt. The same rule covers operator-set labels. The server (`connector/hq/hq_connector/names.py`)
and the app (`src/pairing/protocol.ts`, `deviceNameProblem`) implement it identically; the app
refuses a bad name before it spends the pairing.

The app serialises the payload as raw UTF-8 JSON (no `\uXXXX` escaping): the edge allows a payload
segment of at most 1000 characters, and escaped non-ASCII names can overflow it.

`/pair/redeem` is a Hermes **token route**. The `hq-device` provider's `verify_token` accepts only
`hq-pair+jwt` bearers, and the handler also checks that the principal's provider is `hq-device`.
A token from another token provider (for example drain) cannot redeem (SA-3).

## 3. Pairing MAC

```
key = secret bytes (QR: base64url-decoded `s`)
    | ASCII of the normalised short code (manual: 10 chars, upper case, no '-' or spaces)

msg = SEC1(pubkey)            65 bytes: 0x04 || X(32) || Y(32), from `jwk`
   || be16(len(name_utf8))     2 bytes, big-endian (accepted by Security; see below)
   || name_utf8                the `name` claim exactly as sent (validated per section 2), UTF-8
   || nonce_ascii              the `nonce` claim as sent

mac = base64url(HMAC-SHA256(key, msg))
```

This format is **frozen for hq-pair v1** (Security ruling on C1). SEC1 has a fixed length and the
nonce is last with a fixed alphabet, so with the length prefix the encoding is injective; no
domain-separation label is needed because the key is single purpose and single use. Any change
after the app ships needs a new `typ` or URI version.

The server checks the MAC against both keys in constant time. The MAC binds the device key and the
name to someone who saw the QR or the code. The JWS self-signature proves possession of the key.

## 4. Redeem responses

| status | body | meaning |
|--------|------|---------|
| 201 | `{"device_id","status":"pending"\|"active","label","profile","backend_origin","token":{"typ":"hq-device+jwt","alg":"ES256","max_lifetime_s":60}}` | device created |
| 401 | `{"detail":"Unauthorized"}` | bad pair token (header, signature, aud, times, claims) |
| 401 | `{"error":"bad_mac"}` | wrong MAC. The 5th failure invalidates the pairing. |
| 409 | `{"error":"key_already_registered"}` | this public key is already a device |
| 410 | `{"error":"pairing_unavailable"}` | unknown, expired, used, cancelled or invalidated |
| 429 | `{"error":"rate_limited"}` + `Retry-After: 60` | more than 10 redeems a minute for one `pairing_id`, or more than 60 a minute process-wide |

The 410 does not say which case applies. Treat it as "ask for a new code".

## 5. Confirmation and pending-device polling (B.2.3 step 4)

When `hq.require_confirmation` is true (the default, and always on for `deployment: managed`),
the device starts as `pending`. The operator confirms it on the issuing surface: the waiting
`hermes hq pair` prompt, `hermes hq devices confirm <id> [--deny]`, or
`POST /api/plugins/hq/admin/devices/{id}/confirm`. The issuing surface shows the device's key
fingerprint (the first 16 characters of its RFC 7638 thumbprint). The app **must** show its own
fingerprint, computed the same way, on its "Confirm this phone" screen, so the operator compares
the two before approving. A confirmation sent more than 5 minutes after
the redeem is treated as a deny, which revokes the device. A device that stays pending never gets
access.

While a device is pending, every device token gets **401**. The app should poll
`GET /api/plugins/hq/capabilities` with a fresh device token every 2-3 s and show "Confirm this
phone on your computer". The first 200 means the device is active. It should give up after 5
minutes, or on any 401 after the window, and ask the user to pair again. A denied device is
revoked and never becomes active.

## 6. Device token (`hq-device+jwt`)

Every request carries a fresh token:

```
Authorization: Bearer <device token>
```

* Header bytes exactly `{"alg":"ES256","typ":"hq-device+jwt"}`. Signature ES256, raw `r||s`.
* Payload: `sub` = `device_id`, `aud` = origin, `iat`, `exp` (`exp - iat` 60 s or less, 30 s
  skew), `jti` (base64url, 16-128 chars, single use).
* `jti` replay cache: SQLite, shared by every process on the root. A reused `jti` gets 401, so
  **mint one token per request**. Do not cache tokens.
* Revoked, pending, unknown or denied devices get 401.

The session's `user_id` is `hq-device:<device_id>`, with provider `hq-device` and full operator
scope (B.2.4, dogfood). The app shows that scope.

## 7. WebSocket

1. `POST /api/auth/ws-ticket` with a device bearer returns `{"ticket","ttl_seconds":30}`. The
   connector caps this at 30 tickets a minute per device (429 after that).
2. Open `wss://<host>/api/ws` with
   `Sec-WebSocket-Protocol: hermes-gateway-v1, hermes-gateway-ticket.<ticket>`. The server selects
   `hermes-gateway-v1`, and the first frame is `gateway.ready`.
3. **Revoke** closes the device's live `/api/ws` sockets with close code **4403** within about 1 s,
   including revokes made from the CLI in another process. It also purges the device's unused
   tickets. 4403 means "this device was revoked": wipe local state and go back to pairing.
4. Revoke does **not** close the device's kanban-events or audio WebSockets (core does not track
   them). They survive until they disconnect or the dashboard restarts. For a lost or compromised
   device, the operator must restart the dashboard after revoking (connector/README.md, "Revoking
   a device"). The revoke response says so in `sockets_not_closed` and `note`.

## 8. Other routes (`/api/plugins/hq/`)

| route | auth | notes |
|-------|------|-------|
| `GET capabilities` | device or operator | connector/Hermes versions, auth posture, protocol constants, self-check, `session.device_id` (SA-5) |
| `GET devices` | device or operator | `current: true` marks the caller |
| `DELETE devices/{id}` | device or operator | revoke (a device can revoke itself or others: operator scope) |
| `admin/*` | operator only | create/inspect pairings, confirm, revoke. A device session gets 403, and the edge never allowlists these on the HQ hostname. |

Upstream gaps (tracked in the C1 PR): core does not register the kanban-events and audio sockets
as live transports, so revoke cannot close them (an open one survives until it disconnects or the
dashboard restarts; a new one needs a fresh ticket, and revoke purges tickets). Accepted for
dogfood only; it is a public-launch blocker under SR-7. `hq-device` also shows as a sign-in button on the dashboard `/login` page, where it
answers 503 with a message.

## 9. App client (A2)

The app's implementation lives in `src/pairing/` and `modules/hq-device-key/`, and
`connector/tests/test_app_client_e2e.py` runs it against a real dashboard in CI.

* **Keys.** Two P-256 keys per paired backend, both non-exportable, StrongBox first with a TEE
  fallback. Only hardware levels are accepted (`strongbox`, `tee`, `secure_hardware`,
  `unknown_secure`); a software key, an unknown level or an unreadable KeyInfo is deleted and
  pairing fails. The module refuses natively and `flow.ts` checks again.
  * *Transport key*: signs `hq-device+jwt`. No per-use user auth (it signs every request).
    Its JWK is the one sent in the pair token; its thumbprint is the fingerprint.
  * *Approval key*: Class 3 biometric per use (BiometricPrompt with a CryptoObject, no device
    credential fallback, invalidated on biometric enrolment change). Used to gate pairing and
    revokes on the device now, and high-risk approvals later (B.2.6). iOS is a stub that throws
    `NotImplemented` (I2).
* **Pairing.** Scan the QR (in-app scanner only, camera permission only; `hq-pair:` is never a
  registered scheme) or type the manual code plus the origin. The app validates the name (§2),
  passes the Class 3 gate, generates the keys, sends the pair token, then polls `capabilities`
  (§5) while it shows its fingerprint. On any failure, including 410 for a used or expired pairing,
  it deletes both keys.
* **Requests.** One fresh device token (new `jti`) per request (§6). Tokens are never cached or
  logged.
* **WebSocket.** `ws-ticket`, then `/api/ws` with the ticket subprotocol (§7). The backend
  detail screen's "Check connection" runs exactly this and waits for `gateway.ready`. Close code
  4403 means the device was revoked: the app deletes both keys at once, marks the backend revoked
  and offers only "Remove from this phone", which deletes the entry. A 401 on the ticket is
  reported as "revoked, still pending, or a wrong phone clock" and wipes nothing.
* **Revoke.** The devices screen lists `GET devices` and revokes with `DELETE devices/{id}`
  after the Class 3 gate. Revoking the current device (or "Unpair") also deletes both keys and the
  entry on the phone; "Unpair" does so even if the server call fails. Removing THIS phone still
  works when the approval key is unusable (`key_invalidated` after an enrolment change,
  `biometric_lockout`, `biometric_unavailable`, `no_key`): self-removal only lowers privilege.
  Revoking another device always needs the Class 3 prompt.
* **Pending.** Leaving the confirm screen before the operator confirms (Back, Cancel) deletes the
  pending entry and both keys. The server-side pending device never gets access: a confirmation
  after 5 minutes counts as a deny (§5), and the operator can deny it at once.
* **Screen security.** `FLAG_SECURE` is set for the whole app in `MainActivity.onCreate` before the
  first frame (`plugins/with-secure-window.js`), plus overlay hiding on API 31+ and obscured-touch
  filtering below it.
* **Entry points.** Preview and production register no URL scheme (launcher only). The dev build
  keeps `hq-dev://` for the dev client, and `app/+native-intent.tsx` sends every external URL to
  `/` in every build.
* **Replies.** Every JSON reply is capped at 256 KiB (`MAX_RESPONSE_BYTES`, Content-Length first,
  then the body).

## 10. Pairing with Muchiround Visa (HQ D11, slice C-V2)

Status: implemented in `connector/` (C-V2), off unless `hq.visa.enabled` (C-V1 config). Sources:
spec v1.1 (company-repo PR #183, `product/hq-visa-signin` 767e2fa) sections 2-4 and AC-88..AC-93;
Security delta 2026-10-31 SR-38, SR-41, SR-42, SR-45, SR-48; spike 2026-10-31 sections 2 and 7.2.
Reference client: `DeviceClient.pair_with_visa` / `owner_approval` in `connector/tests/hqclient.py`.
Fake issuer: `connector/tests/fakevisa.py`. Tests: `test_visa_pair.py` (HTTP, every reject) and
`test_visa_pair_e2e.py` (a real dashboard plus `hermes hq devices confirm` in another process).

Checked against live Visa (Logto 1.45.0) discovery and JWKS on 2026-11-01, read-only: issuer
`https://visa.ourco.example/oidc`; `id_token_signing_alg_values_supported` = `[ES384]`; one EC
P-384 key; `auth_time` in `claims_supported`; **no** `dpop_signing_alg_values_supported` (so the
binding below is ours, DPoP-style, SR-49 stays open); `device_code` and `token-exchange` are
advertised globally, so the HQ Native app must keep them off (SR-38/SR-44, V0's job, not the tenant's).

CLI/QR pairing (sections 1-5) is unchanged. A CLI-paired device has no Visa identity and no role:
it keeps full operator scope on the connector, and it can never approve a Visa phone.

### 10.1 Flow

```
phone                                           tenant connector (offline: JWKS FILE only)
-----                                           ------------------------------------------
new transport key T + approval key A (Keystore, as section 9)
POST /api/plugins/hq/pair/visa/challenge
  Bearer hq-visa-pair+jwt {stage:"challenge", jwk:T}  --->  burn jti; mint c (32 B), bound to jkt(T),
                                                 <---      5 min, single use; 201 {challenge: b64url(c)}
nonce = b64url(SHA-256("hq-visa-reg-v1" || c || jkt(T)))
Auth Tab sign-in (prompt=login, nonce) -> ID token; refresh grant with
organization_id + resource=<origin> -> tenant token (aud=origin, 300 s)
POST /api/plugins/hq/pair/visa
  Bearer hq-visa-pair+jwt {stage:"register", jwk:T, approval_jwk:A, name, nonce:b64url(c),
                           ath: b64url(SHA-256(tenant token))}
  body {visa_token, id_token}                    --->  1. JWS by T, aud, <= 60 s; ath == SHA-256(visa_token)
                                                       2. burn the JWS jti
                                                       3. burn c; it must have been minted for jkt(T)
                                                       4. C-V1 rules on both Visa tokens; ID token nonce ==
                                                          H(c, jkt(T)), auth_time <= 5 min; burn both jtis
                                                       5. first owner of an attested tenant: device
                                                          ACTIVE now; everyone else PENDING with role
                                                          from scope (SR-43 / PO-1)
                                                 <---  201 {device_id, status:"active"|"pending", role,
                                                            approver, pending_until, first_owner}
poll GET capabilities (401 while pending, as section 5)
```

So a stolen tenant token is useless alone (no device key to sign an `ath` for it), a stolen ID token
is useless for another key (its nonce names `jkt(T)`), and a stolen challenge is useless without a
Visa sign-in that echoes it (SR-38).

### 10.2 `hq-visa-pair+jwt`

Protected header, byte for byte: `{"alg":"ES256","typ":"hq-visa-pair+jwt"}` (no other members, no
whitespace). ES256, raw `r||s` signature (86 chars), self-signed by the key in `jwk` (the NEW
transport key). The payload segment may be up to **2000** chars (two JWKs and a name); every other
hq JWS stays at 1000. Unknown claims are refused.

| Claim | challenge | register | Rule |
|---|---|---|---|
| `stage` | `"challenge"` | `"register"` | a token for one stage is refused on the other path |
| `jwk` | yes | yes | public P-256 JWK of the new transport key (no `d`) |
| `aud` | yes | yes | exactly `hq.public_origin` |
| `iat`, `exp` | yes | yes | `exp - iat <= 60`, 30 s skew (section 6) |
| `jti` | yes | yes | 16-128 base64url chars, single use (`visa-pair:<jkt>` replay namespace) |
| `approval_jwk` | - | yes | public P-256 JWK of the Class 3 approval key; must differ from `jwk`; neither key may belong to any device already |
| `name` | - | yes | section 2 name rules; becomes the label |
| `nonce` | - | yes | the challenge, base64url (43 chars) |
| `ath` | - | yes | `b64url(SHA-256(ASCII(visa_token)))` (43 chars) |

Both paths are connector token routes (`register_token_route`), like `/pair/redeem`. Body of
`/pair/visa`: exactly `{"visa_token": "...", "id_token": "..."}`, each at most 8192 chars.

### 10.3 Results

| Status | Body | Meaning / app copy (spec v1.1 Flow 2) |
|---|---|---|
| 201 | `{device_id, status:"active"\|"pending", role, approver:"owner"\|"ops"\|"recovery", pending_until, first_owner, ...}` | `status:"active"` + `first_owner:true`: the first owner phone; the app goes straight to the done screen. `status:"pending"`: show the fingerprint and wait (for an owner phone, for ops on a tenant with no MFA attestation, or 72 h for a recovery, 10.11). `approver` and a numeric `pending_until` are always present, including on an active first-owner row (a shipped app refuses a 201 without them) |
| 401 | `{"error":"visa_token","reason":<code>}` | a Visa token rule failed. Codes: `aud_generic_org_token` (F-2), `org_missing` (F-3), `org`, `aud`, `client_id`, `iss`, `time`, `lifetime`, `scope`, `signature`, `nonce`, `auth_stale` (re-run sign-in with `prompt=login` once), `sub_mismatch`, `replay`, `kid_unknown` ("Couldn't check your sign-in. Muchiround has been told."; also logged as the ops alert `visa_jwks_unknown_kid`), `ath` |
| 401 | `{"error":"challenge_key_mismatch"}` | the challenge was minted for another key (it is burned now) |
| 401 | `Unauthorized` | the pair JWS itself failed (shape, signature, aud, lifetime, stage, replayed jti) |
| 404 | `{"error":"visa_disabled"}` | `hq.visa` is off or broken on this tenant ("needs an update") |
| 409 | `{"error":"owner_not_enrolled"}` | staff/viewer before the tenant has an active owner phone |
| 409 | `{"error":"last_owner_device"}` | (revoke) the last active owner phone of a business cannot unpair itself (AC-104) |
| 409 | `{"error":"key_already_registered"}` | a key is already a device's transport or approval key |
| 410 | `{"error":"challenge_unavailable"}` | unknown, used or expired challenge: start again |
| 429 | `{"error":"too_many_pending"}` / `rate_limited` | at most 3 pending Visa requests per tenant (SR-42); 60 challenges/min, 60 registrations/min per process, 10/min per Visa `sub` |

### 10.4 Who confirms a device (SR-41, SR-43 / PO-1)

| New device | `approver` | Window | How |
|---|---|---|---|
| Owner phone, tenant has no active owner phone (and never had one) | `ops` | **30 min** | `hermes hq devices confirm <id>` (or the operator dashboard) at a terminal — break-glass only: nothing calls the phone, pages anyone or reads the code back. `hermes hq devices` shows `visa:owner (waits for ops)`, and a lapsed request shows `expired (window closed)`. Refused once any owner phone is active. |
| **First owner phone** of a tenant whose org MFA is attested (`hq.visa.first_owner_auto_adopt: true` **and** `hq.visa.first_owner_mfa_attested_at`, the date `provision.py mfa verify` last exited 0) | n/a — created **active** in the same request | n/a | Nothing to do: `201 {status:"active", first_owner:true, approved_by:"visa:first-owner"}`. No pending row, no pending screen, no app release needed. Refused for any business that has ever had a confirmed owner device (`409 owner_recovery_unsupported`, and never auto-adopt again). |
| **First owner phone** of a tenant with no attestation (flag absent or false, note missing, unparsable or older than 45 days) | `ops` | 30 min | The fallback, unchanged: `hermes hq devices confirm <id>` (or the operator dashboard). `hermes hq devices` shows `visa:owner (waits for ops)` and the `approved_by` column shows `cli`. **Where the attestation is on, the CLI refuses this confirmation** ("this phone activates itself") — a CLI confirm would be a bypass of the anchor. |
| Owner's next phone, staff, viewer (Kuda's seat, the Muchiround Support seat: viewers like any other) | `owner` | **10 min** | `confirm-by-owner` from an active owner phone (10.5). Ops **cannot** confirm these (`hermes hq devices confirm` exits 1: "must be approved from an owner phone"). |
| Owner phone of a business that HAD an owner phone and has none active (a lost or wiped phone) | `recovery` | **72 h** | nobody (AC-104, 10.11): the phone activates itself on its first request after the deadline. Ops is told at T0 and at activation, can `--deny` it, and cannot approve it early. |

A confirmation after the window is a deny (the device is revoked with `revoke_reason` =
`approval_expired`, not `confirmation_denied`). Deny is always allowed to ops.
The 30-minute ops window is no longer on the self-serve path: it is the break-glass/fallback window
(`OPS_CONFIRM_WINDOW_S`), kept for tenants without an MFA attestation and for app/connector version
skew. Every other window above is 10 min.
The role comes only from the tenant token's scope: `hq:approve hq:chat hq:read` = owner,
`hq:chat hq:read` = staff, `hq:read` = viewer, anything else refused.

### 10.5 `POST /api/plugins/hq/devices/{id}/confirm-by-owner`

Device bearer (`hq-device+jwt`) of an **active Visa owner device** of this tenant's organization.
Staff, viewer, CLI-paired devices and operator sessions get 403 `{"error":"role"}`.

1. The owner phone reads `GET /api/plugins/hq/devices`. For an owner (or operator) session each
   pending Visa device carries `join`: `{approver, role, visa_sub, jkt, challenge, expires_at, name,
   email}`. `email` is masked (`a…@example.com`) and is the ONLY form the tenant stores; `name` is
   the Visa display name if it passes the section 2 name rules. Both come from the connector-verified
   ID token, never from the requester's QR (SR-42). The QR carries only the device id and `jkt`,
   and the app must check the scanned `jkt` equals `join.jkt` before showing Approve.
2. Class 3 BiometricPrompt over the approval key signs (SHA256withECDSA over these 32 bytes):

   ```
   SHA-256(UTF-8("hq-device-approval:v1\n" origin "\n" approver_device_id "\n" device_id "\n"
                 jkt "\n" visa_sub "\n" role "\n" challenge "\n" decision))
   ```
3. Body: exactly `{"decision": "approve"|"deny", "challenge": join.challenge, "signature": <86 chars>}`.

| Status | Body |
|---|---|
| 200 | the device (`status` `active` or `revoked`) |
| 401 | `{"error":"bad_signature"}`: not the approver's approval key, or signed over other values (another decision, role, device, challenge) |
| 403 | `{"error":"role"}` |
| 404 | `{"error":"unknown_device"}` |
| 409 | `{"error":"not_awaiting_owner"}` (not pending, waits for ops, the approver itself, another org) / `{"error":"challenge_mismatch"}` |
| 410 | `{"error":"request_expired"}` (the device is revoked) |
| 429 | `rate_limited` (30 per 10 min per approving device) |

The challenge is cleared on approve or deny, so an approval cannot be replayed. On approve the
connector emits the content-free `device_paired` `hq.security` push, as for every activation.

### 10.6 Roles on the connector's own routes (AC-90), and what they do NOT cover

| Route | owner / CLI-paired / operator | staff | viewer |
|---|---|---|---|
| `GET capabilities`, `inbox`, `events/*`, `decisions*`, `briefs*`, `asks*`, `integrations*` | yes | yes | yes |
| `POST decisions` | any kind | `clarify` only | 403 `role` |
| `POST decisions/{id}/delivery` | yes | yes | 403 `role` |
| `POST asks/{id}/answer` (merge/deploy) | yes | 403 `role` | 403 `role` |
| `GET devices` | all devices (+ `join` for pending Visa devices) | own devices only | own devices only |
| `DELETE devices/{id}` | any | own only | own only |
| `POST devices/{id}/confirm-by-owner` | Visa **owner** only | 403 | 403 |
| push registration | yes | yes | yes |

`capabilities.auth.role` tells the app the session's role; `auth.role_enforced` is
`"connector_routes_only"` and `auth.scope` stays `"operator"`.

**SR-8 gap, stated plainly.** Every other route (Hermes core and other plugins: `/api/ws` chat,
`/api/auth/ws-ticket`, kanban comments and edits, audio) is NOT role-checked. Until SR-8 ships, any
active device, a viewer included, has full operator scope there and can, for example, answer an
approval prompt over the chat socket. Staff and viewer seats are not a security boundary before
SR-8 (Security delta 3.6, SR-45); the app says "Read-only in the app", never "read-only".

### 10.7 Device record and audit (SR-48)

New `devices` columns (added in place on start-up; existing rows read as CLI-paired): `role`,
`visa_sub`, `visa_org`, `membership_checked_at` (the registration time; the daily re-check that
updates it is a later slice), `approval_x`/`approval_y`, `approver`, `pending_until`,
`approval_challenge`, `visa_email` (masked), `visa_name`, `approved_by`. Challenges live in
`visa_challenges` (only their SHA-256).

Audit lines (`<root>/hq/audit.log`): `visa_challenge`, `visa_pair` (`sub`, `org`, `role`,
`client_id`, `auth_time`, `approver`, outcome, reason), `visa_jwks_unknown_kid`,
`device_confirm` (ops), `device_owner_confirm` (`approver` = the owner device). No email, name or
token is ever written. Logto puts no `amr` in its tokens, so none is recorded.

### 10.8 Edge

Tenant edge allowlist v1.3 (proposed, Anton reviews per SA-9): section 2d of
`deploy/tenant/edge/00-hq-allowlist.caddy` adds `@visa_pair` (POST `^/api/plugins/hq/pair/visa(/challenge)?$`,
`hq-visa-pair+jwt` shape, 24KB) and `@visa_confirm_by_owner` (POST
`^/api/plugins/hq/devices/d_<12>/confirm-by-owner$`, device shape, 1KB). Matrix section I in
`deploy/tenant/tests/edge-test-matrix.sh` (24 rows). Local run 2026-11-01 against caddy 2.11.2 with
the build-time sed + cap pre-check applied and a mock upstream: 194 passed, 0 failed.

### 10.9 Not in this slice

The daily membership re-check (`POST devices/me/visa`, L3), the local `sub` deny list (L1),
break-glass gating of `hermes hq pair` on Visa-linked tenants
(AC-100), the 5-denials lock (SR-42), and the "link a CLI-paired device to Visa" step (AC-101).
Owner recovery (AC-104) and the last-owner unpair guard ARE in this slice — section 10.11.

## 11. App side of Visa sign-in (HQ D11, slice A-V1)

Status: implemented in the app; pairing with the result (tenant list, `/pair/visa`) is A-V2. Spec v1.1
AC-86, AC-1 (amended); spike section 1; Security SR-20, SR-38, SR-50. Runbook: `docs/runbooks/app-links.md`.

* **Browser tab.** `modules/hq-auth-tab` (TS: `src/platform/auth-tab.ts`) opens Visa in an Android
  **Auth Tab** (`androidx.browser` 1.9.0, Chrome 137+) with the https redirect
  `https://<linkHost>/app/auth/callback`; Chrome verifies the host's Digital Asset Links and returns
  the redirect through the Activity Result API. Without Auth Tab support it opens a **Custom Tab**
  and the redirect returns on the verified App Link (`plugins/with-visa-auth-tab.js` adds
  `pathPrefix /app/auth/` to the existing `/app/e/` filter; guard rail AC-86). No WebView, no custom
  scheme, no `@logto/rn`. `app/+native-intent.tsx` keeps the redirect out of the router.
* **Client** (`src/visa/`). HQ Native app `azbxvr3ljg4j2q602hxva` (V0), public client: auth code +
  PKCE S256, `client_id` only. Endpoints pinned to `https://visa.ourco.example/oidc` (checked
  against the live 1.45.0 discovery document). Every request: fresh 256-bit `state`, `nonce` and
  verifier; `prompt=login consent`; scopes `openid offline_access profile email
  urn:logto:scope:organizations urn:logto:scope:organization_roles` (+ `hq:approve hq:chat hq:read`
  when a tenant `resource` is named). For pairing, the nonce is section 10.1's
  `registrationNonce(c, jkt)`.
* **Redirect checks.** Exactly `https://<linkHost>/app/auth/callback` (no port, user info or
  fragment), every parameter at most once, `state` (constant-time), then `iss` = the Visa issuer
  (RFC 9207), then `code`.
* **ID token checks** (claims, not the signature: it comes straight from the token endpoint over
  TLS, OIDC Core 3.1.3.7; the connector verifies signatures): `alg` ES384, `iss`, `aud` = HQ client,
  `azp` if present, our `nonce`, `iat` within 30 s of the phone clock (else "wrong date and time"),
  `auth_time` from this sign-in (`>= iat - elapsed - 30 s`, so `prompt=login` was honoured).
* **Tenant token** (`tenantToken(org, origin)`): refresh grant with `organization_id` and
  `resource`; refused on the phone before use if `aud` is the generic org resource (F-2),
  `organization_id` is missing or another org (F-3), `client_id`/`iss`/`typ` differ, or the scope
  is not one of the three role sets. 403 MFA -> the 2FA screen (A-V2); `invalid_grant` wipes the
  refresh token. Calls are serialised (rotation with reuse detection).
* **Storage.** ID, access and tenant tokens: memory only. Refresh token: `expo-secure-store` key
  `hq.visa.refresh.v1` (`WHEN_UNLOCKED_THIS_DEVICE_ONLY`, in `SECURE_KEYS`), bound to issuer, client
  id and `sub`, rotated on every use, never sent to a tenant, never logged. "Sign out of Visa" wipes
  it first, then revokes it at Visa (best effort).


---

## 12. Linking an already-paired phone to Visa (SR-43, second half)

The pilot path is: pair the phone by QR/CLI (section 2), *then* sign in to Muchiround Visa on that
same phone. Before this step existed, a phone that was already trusted was told there was no phone
of hers left: `register` for an owner seat on a business that **had** an owner device answers
`409 owner_recovery_unsupported`, which is correct for a *new* phone (recovery, AC-104) and wrong
for this one.

### 12.1 Flow

1. `POST pair/visa/challenge`, stage `challenge`, signed by the device's **registered transport
   key** (the same key that signs its device tokens). Unchanged route, unchanged challenge table.
2. The phone generates no keys: it re-exports the public halves of `hq.t.<backendId>` (transport)
   and `hq.a.<backendId>` (Class 3 approval). The approval key signs a link consent digest with a
   BiometricPrompt — client-side gate only, not sent, exactly like the pairing consent.
3. Visa sign-in with `nonce = registrationNonce(challenge, jkt)` and `resource = <tenant origin>`;
   the tenant token comes from the refresh grant as in section 10.1.
4. `POST pair/visa`, stage **`link`**, signed by the transport key:
   `{stage:"link", jwk, approval_jwk, name, nonce, ath}` — `ath = b64url(SHA-256(visa_token))`, the
   same binding as `register`. Body: `{visa_token, id_token}`. **No device bearer**: the signing
   key IS the device, and the connector resolves the row from it.
5. `201`:
   - `{applied:true, role, link_role, approver:""}` — an **owner** seat is attached at once. The
     same row gains `visa_sub`, `visa_org`, `role`, `approval_x/y`, `visa_email` (masked),
     `visa_name`, `approved_by='self'`. No new device, no new key, the CLI pairing is untouched,
     and the phone is now the root of the owner approval chain (SR-41).
   - `{applied:false, approver:"owner", pending_until}` — a **staff/viewer** seat is a grant from
     the owner's phone, so it is held in the `link_*` columns for 10 minutes and completed by
     `POST devices/{id}/confirm-by-owner` (section 10.5, same message and signature). The device
     keeps its current role while it waits. Deny, or a lapse, clears the link and leaves the device
     exactly as it was.

### 12.2 Results

| Status | Body | Meaning |
|---|---|---|
| 201 | `applied:true` | identity live on this phone now |
| 201 | `applied:false` | waiting for the owner's phone (10 min) |
| 401 | `Unauthorized` | bad/mis-staged proof, replayed `jti`, wrong `aud`, expired |
| 401 | `{"error":"visa_token","reason":…}` | the Visa tokens did not verify (as 10.3) |
| 404 | `{"error":"unknown_device"}` | the signing key is on no device row: pair first |
| 409 | `{"error":"device_not_active"}` | the row is pending or revoked |
| 409 | `{"error":"device_already_linked"}` | it already carries a different Visa identity |
| 409 | `{"error":"key_already_registered"}` | the approval key belongs to another device |
| 429 | `{"error":"too_many_pending"}` | SR-42 cap (pending registrations + pending links) |

### 12.3 Audit and edge

One `visa_link_acquired` line per attempt: `outcome`, `device_id`, `role`, `sub`, `org`,
`client_id`, `auth_time`, `approver` (`self` or `owner`) and `reason` on rejects — never an email,
a name or a token. `hermes hq devices` shows a linked phone as `visa:<role>` and a waiting link as
`cli (link to visa:<role> waits for an owner phone)`.

The edge needs no new row: this is `POST /api/plugins/hq/pair/visa` (allowlist v1.8, section 2i)
with the same bearer shape, payload cap and 24 KB body cap. Recovery is unchanged: a **new** phone
on a business that had an owner device still gets `409 owner_recovery_unsupported`.
