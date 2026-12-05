# Connector media routes (M1): agent files to the phone by opaque id

**Binding spec:** Security, `security/deliverables/2026-11-hq-media-delivery.md` (company repo, PR #190),
ruling R-MEDIA-1. Product behaviour: PRD v1.3 F11 (AC-M1 to AC-M24, company repo PR #189).
**Code:** `connector/hq/hq_connector/media.py` (delivery, roots, mint, fetch), `media_sniff.py`
(type by magic bytes), `routes_media.py` (the two routes, limits), `media_schema.py` (the table).
**App:** `src/media/wire.ts` (types, parsers) and `DeviceClient.mediaManifest` / `mediaChunk`
(`src/backends/client.ts`). The chat UI, the encrypted media cache and the viewers are D3 (SR-MC).

## Routes

Both under `/api/plugins/hq/`, GET only, device sessions only (an operator session gets
403 `device_only`). Nothing in either route reads a path, URL or file name from the client.

### `GET sessions/{session_id}/media?profile=<p>&cursor=<n>`

- `session_id`: `^[A-Za-z0-9_-]{1,128}$`. `profile`: `default` or an existing
  `^[a-z0-9][a-z0-9_-]{0,63}$` profile; omitted = the device's bound profile, else `default`.
  A device bound to a profile gets 404 for any other one. Unknown session or profile: 404.
- 30 requests per minute per device (429 + `Retry-After`).
- Reads the session's last 5,000 active messages from that profile's `state.db` (read-only
  connection) and mints at most 200 items (256 KiB) per page, all within ONE 2 s budget. A page
  that hits the budget ends early (always after at least one item); `next_cursor` is then the next
  page's `cursor` (the "more" flag: null means done). `partial` is true when the scan was cut short.
- Expired ids are purged on every manifest read and by an hourly timer.

```json
{"session_id": "20261101_121434_9331e2", "profile": "default",
 "items": [
   {"id": "med_<22>", "available": true, "kind": "image", "mime": "image/png", "name": "render.png",
    "size": 412331, "etag": "\"m1-<32 hex>\"", "created_at": 1793535229,
    "message": {"uid": "<message_uid>", "row_id": 41, "index": 40}, "ordinal": 0, "expires_at": 1793621629},
   {"id": null, "available": false, "reason": "unavailable", "kind": "file", "name": "report.zip",
    "created_at": 1793535300, "message": {"uid": "…", "row_id": 44, "index": 43}, "ordinal": 0}],
 "next_cursor": null, "partial": false, "limits": {"chunk_bytes": 8388608}}
```

`message.row_id` is the transcript message's `row_id` (session.resume / session.history), which is
how D3 places the bubble; `uid` is its `message_uid`; `index` its 0-based position. `reason` is
`unavailable`, `type_not_allowed` or `too_large`; the exact reason is in the audit log only.

### `GET media/{media_id}`

`med_` + 22 base64url. One `Range: bytes=` per request, at most 8 MiB per response; `If-Range`
with the item's `etag`.

| Case | Answer |
|---|---|
| Range | 206, exact `Content-Range`, body clamped to 8 MiB |
| No Range, file ≤ 8 MiB | 200, whole file |
| No Range, file > 8 MiB | 400 `range_required` |
| Multi-range, unsatisfiable or malformed | 416, `Content-Range: bytes */<size>` |
| `If-Range` differs | the Range is ignored (200 or 400 as above) |
| Unknown, expired, other device's, other profile's id; session deleted; its message deactivated (rewind/undo) or removed | 404 `not_found`, one body |
| File changed since minted (dev, ino, size, mtime, ctime, type) or a symlink/FIFO/dir now in its place | 410 `changed`: re-read the manifest |
| Revoked or pending device | 401 (the hq-device provider) |
| Over 120/min, 1 GiB per 10 min, 4 in flight per device, 16 per process | 429 + `Retry-After` (the in-flight gate is checked first, so a request it refuses spends no byte budget; bytes a response never sent are refunded) |

Headers: `Content-Type` (sniffed), `X-Content-Type-Options: nosniff`, `Content-Disposition:
attachment` (ASCII `filename` + `filename*`), `Accept-Ranges: bytes`, `ETag`, `Cache-Control:
no-store`. An in-flight body re-checks the device every 1 MiB and stops if it was revoked.

## What is delivered, and from where

Delivered = `MEDIA:` tags in `assistant` messages (the gateway's own `extract_media`, which masks
fenced code, blockquotes and JSON values; an inline-code tag of an existing file counts, as it does
for Telegram) plus results of `text_to_speech`, `text_to_speech_tool` and `image_generate`
(`success: true`, first of `host_image`, `image`, `agent_visible_image`).

A tool row counts as a producer result only when it pairs with its call **inside its own turn**
(tool_call_ids are not unique: llama.cpp emits one constant id). A `user` row starts a new turn; a
result pairs with the nearest preceding assistant call carrying its id. The row's own `tool_name`
column (written by the executor) must be a producer tool and must equal the paired call's name.
Missing column, no call in the turn, a different name, or one id naming two different tools in
one message: not a delivery. The three gateway
constants are vendored and pinned to upstream by `test_srm8_vendored_gateway_constants_match_upstream`.

Roots (resolved at use): the session's profile home and the root home `cache/{images,audio,videos,
documents,screenshots,generated}` and legacy `*_cache` / `browser_screenshots`, Kanban attachment
roots, and `hq.media.extra_roots` (root `config.yaml` only). `hermes hq doctor` reports
`media_extra_root_unsafe` (error) for `/`, `$HOME` or an ancestor of it, a Hermes home, a symlink, a
world-writable dir, `/tmp`, or a root under or containing a denied path; such a root is never used
even if the error is ignored. The same rules apply to every built-in and Kanban root (including a
`HERMES_KANBAN_ATTACHMENTS_ROOT` override): a root that is itself a symlink, or that resolves to
`$HOME` or above, is skipped.

Types (sniffed; the extension must agree): PNG, JPEG, GIF, WebP; MP4/MOV, WebM; MP3, M4A, Ogg/Opus,
WAV, FLAC; PDF; OOXML docx/xlsx/pptx (must carry its main part, `word/document.xml`, `xl/workbook.xml` or
`ppt/presentation.xml`; no macros; no `AndroidManifest.xml`, `classes*.dex`, `META-INF/MANIFEST.MF` or `*.so`); UTF-8 txt/md/csv/json with no NUL, no private key
and no shebang. Caps: image 25 MiB, video 200, audio 50, pdf 50, OOXML 25, text 2.

## Edge allowlist

Allowlist v1.4 section 2e (`dev-backend/00-hq-allowlist.caddy`, a byte copy of
`security/deliverables/2026-11-hq-media-delivery/00-hq-allowlist.caddy`) admits exactly:

```
^/api/plugins/hq/(sessions/[A-Za-z0-9_-]{1,128}/media|media/med_[A-Za-z0-9_-]{22})$
```

GET only, device-shaped bearer, 1 KB body cap, and `path=`, `url=`, `file=` in the query are 404 at
the edge. `/api/media*`, `/api/files/*` and `/api/fs/*` stay default-deny. `test-matrix.sh` section J
pins it (285 rows). `test_media_routes_match_the_edge_regexps` fails CI if the connector's id or
session-id shape drifts from the edge regexp.

**Install (Nick, after Anton passes the M1 PR):** see the PR body, "For Nick".
