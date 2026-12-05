# hq-connector briefs feed (A8 / PRD S9)

Contract for the app's Ops tab and for the edge (Nick, Anton). Routes are under `/api/plugins/hq/`
and use a device bearer (`hq-device+jwt`) behind the normal dashboard gate. Reference
implementation: `connector/hq/hq_connector/{briefs,cli_briefs,routes_briefs,tools}.py`. Executable
form: `connector/tests/test_briefs.py`.

ACs: AC-53 (briefs feed), AC-54 (last 30 cached on the phone, encrypted), AC-55 (decision chips).

## Rules

* **Read-only for the phone.** The phone can list briefs and read one. It can't publish, edit or
  delete. Publishing happens on the box: `hermes hq brief publish <file|-> --kind daily|weekly
  --title "..."` or the `hq_brief_publish` agent tool (toolset `hq`).
* **The agent tool is opt-in per profile and rate limited (Anton A8 N-7).** A profile gets
  `hq_brief_publish` only when its own `config.yaml` (the root one for `default`) has
  `hq: {brief_tool: true}`. Otherwise the tool is hidden (`check_fn`) and the handler refuses with
  `hq_tool_disabled`. A profile can publish at most 10 briefs through the tool per rolling hour,
  counted in `hq.db` (`brief_tool_publishes`), so the limit holds across processes and restarts.
  Past that it gets `{"ok": false, "error": "rate_limited", "limit_per_hour": 10}` and nothing is
  written or pushed. The CLI is not limited, because it is run by a person or a cron on the box.
* **A brief is Markdown, rendered natively** (SR-25: no HTML, no JS, no WebView).
* **Chips never answer anything (R6).** A `hq-decision:<item_ref>` link becomes a chip. The app
  checks the ref against live state (`GET inbox` for `kanban:` refs, live requests for `req:`) and
  opens the normal decision screen. Anything else shows "Already decided", or "Can't check while
  offline". The brief itself carries no authority.
* **Limits.** Title 120 chars, body 128 KiB, control characters stripped, kinds `daily` and
  `weekly`. The backend keeps the newest 200. `GET briefs` returns at most 30 summaries.
* **Push.** Publishing adds an outbox row of kind `brief` on channel `hq.briefs` with `ref_type`
  none and `ref_id` = the brief id. The push payload carries no content (`{v,b,e,p}` only). The
  app fetches `events/<e>` (target `{type: brief, brief_id}`) and then the brief.

## Routes

| method | path | response |
|---|---|---|
| GET | `briefs` (query `limit=`, max 30) | `{briefs: [{id, kind, title, profile, created_at, bytes, decisions}], count}` (`decisions` = number of distinct chip refs) |
| GET | `briefs/brf_<16-32 id chars>` | the summary fields plus `body` (Markdown), or 404 `unknown_brief` |

Both share one read limiter: 240 requests per 10 minutes per device.

## Edge allowlist (for Nick and Anton, SA-9)

Add these to `00-hq-allowlist.caddy` in the same reviewed edge PR as the C2 and C3 rows (Security
noted the live file lacks C2 rows too, so it fails closed). Same device-bearer `header_regexp` as
the existing `@rest_get` matcher.

| matcher | method | path regexp | body cap |
|---|---|---|---|
| `@rest_get` (extend) | GET | `^/api/plugins/hq/briefs$` (query `limit=` allowed) | 1KB |
| | GET | `^/api/plugins/hq/briefs/brf_[A-Za-z0-9_-]{16,32}$` | 1KB |

No POST rows: there is no phone write path.
