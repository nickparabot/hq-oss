# Edge allowlist review record: A8 Ops PR and Deploy reads (for Anton, SA-9)

**Status: PROPOSAL. Nothing live has changed.** Changing `00-hq-allowlist.caddy` is a security
change. It goes in as a company-repo PR with Anton's review (SA-9), and Nick installs it on the box
afterwards. This file is the draft for that PR (Anton A8 N-9).

**The allowlist of record is `dev-backend/00-hq-allowlist.caddy`** (hq repo), and the row-by-row
matrix that proves it is `dev-backend/test-matrix.sh` (run locally with
`dev-backend/local-harness.sh`, or from outside the box against the real edge). This document is
the per-version review docket for the sections added after 2d: 2d (v1.3, below) and 2g (v1.6/v1.6a,
at the end).

Reviewed against: `example-org/hq` `feat/a8-followups` (stacked on `feat/a8-ops-play`), the
live addendum file `security/deliverables/2026-10-hq-addendum-1/00-hq-allowlist.caddy` v1.2
(company repo `origin/master`).

## What the app calls

The Ops tab's PR and Deploy sections (`app/(tabs)/ops.tsx`, `src/ops/integrations.ts`) make exactly
four requests, all `GET`, all device-bearer, all through `DeviceClient`
(`src/backends/client.ts`):

| client method | path | app-side check before sending |
|---|---|---|
| `githubPrs()` | `/api/plugins/hq/integrations/github/prs` | none (no query sent) |
| `githubPr(repo, n)` | `/api/plugins/hq/integrations/github/prs/{owner}/{name}/{n}` | `GH_SEG` on owner and name, `n` a positive integer |
| `deployApps()` | `/api/plugins/hq/integrations/deploy/apps` | none |
| `deployApp(app)` | `/api/plugins/hq/integrations/deploy/apps/{app}` | `APP_ID` |

Whether the integrations are on comes from `GET capabilities` (`integrations`, `features`), which
is already allowlisted. The app does not call `GET integrations`, `GET asks*` or
`POST asks/{id}/answer` today, so this proposal leaves them out. Their rows stay drafted in
`connector-integrations.md` for the slice that ships the ask screens. Default-deny means they
return 404 until then.

## Connector checks the edge mirrors

`connector/hq/hq_connector/routes_integrations.py` and `integrations.py`:

* every route calls `caller(request)` (401 without a device or operator session) and shares the
  read limiter (240 per caller per 10 minutes);
* owner and name both match `OWNER_RE` = `^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$`, otherwise
  `repo_not_allowed` (404), and the repo must be in `integrations.github.repos`;
* `{number}` is an int path parameter, and the reader rejects anything outside 1 to 9,999,999
  (`bad_pr_number`, 422);
* `{app}` matches `APP_NAME_RE` = `^[a-z0-9][a-z0-9_.-]{0,63}$` and must be a configured app
  (`app_not_allowed`, 404). The Coolify uuid never comes from the phone.

The edge takes the narrowest shape the connector would accept **and** the app ever sends. It has
no leading zeros in the PR number (`Number` never prints them), and the repo name uses the owner
pattern (the connector's route already applies `OWNER_RE` to both). This is tighter than the C3
draft's name pattern `[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}`. A name that starts with `.` or `_` gets
a 404 from the connector anyway.

## Proposed section 2d (v1.3 — landed)

Insert after section 2c (briefs) in `(hq_allowlist)`, and bump the header to v1.3:

```caddy
# v1.3 (2026-10-31, <card>): section 2d, Ops PR + Deploy read GETs for A8, reviewed against
# example-org/hq <sha>. Nothing else changed.
```

```caddy
	# ---------- 2d. Ops PR + Deploy reads (addendum v1.3, A8 / C3) ----------
	# Reviewed against example-org/hq <sha>, connector/hq/hq_connector/routes_integrations.py
	# (route table, OWNER_RE) and integrations.py (APP_NAME_RE, PR number range). Every route
	# calls the connector's session check (401 without one), shares the 240/10 min read limiter,
	# and is read-only: the connector never merges or deploys (R6). The repo and the app must
	# also be in the box's integrations allowlist, which the edge cannot see.
	# Owner and name: OWNER_RE. PR number: 1..9999999 with no leading zero. App: APP_NAME_RE.
	# `?repo=` on the list needs no rule: path_regexp ignores the query, and ?token=/?internal=
	# are already refused above.
	@hq_ops_get {
		method GET
		path_regexp hoget ^/api/plugins/hq/integrations/(github/prs|github/prs/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[1-9][0-9]{0,6}|deploy/apps|deploy/apps/[a-z0-9][a-z0-9_.-]{0,63})$
		header_regexp dhoget Authorization "^Bearer eyJhbG...QifQ\.[A-Za-z0-9_-]{16,1000}\.[A-Za-z0-9_-]{86}$"
	}
	handle @hq_ops_get {
		request_body {
			max_size 1KB
		}
		import hq_proxy {args[0]} {args[1]}
	}
```

In section 4 (catch-all), add to the comment: `integrations` and `asks*` other than the four reads
above, and any non-GET on `integrations/*`.

Keep the `eyJhbG...QifQ` prefix byte-identical to the other device matchers in the live file.
It is shortened here exactly as the live file shortens it in comments. Copy it from `@rest_get`.

## Checks for the reviewer

Run each of these against `hq-dev` after install. Each one must give the result shown.

| request | expected |
|---|---|
| `GET /api/plugins/hq/integrations/github/prs` with device bearer | 200 (or `github_disabled` 404 from the connector) |
| `GET …/github/prs/example-org/hq/20` with device bearer | 200 / connector JSON |
| `GET …/github/prs/example-org/hq/020` | 404 from the edge (bare, no JSON) |
| `GET …/github/prs/example-org/../20`, `…/hq/0`, `…/hq/12345678` | 404 from the edge |
| `GET …/deploy/apps/zim-platform` with device bearer | 200 / connector JSON |
| `GET …/deploy/apps/Zim` | 404 from the edge |
| `POST …/deploy/apps/zim-platform` | 404 from the edge |
| `GET …/github/prs` with a `basic` token or none | 404 from the edge |
| `GET /api/plugins/hq/integrations`, `GET /api/plugins/hq/asks` | 404 from the edge (not in this proposal) |

---

# v1.6 / v1.6a — Phase 1a blocking questions (section 2g, added 2026-11-06)

**Status: LANDED IN THE COPY OF RECORD. This section is the SA-9 paperwork for a change that was
already live before it was reviewed** (containment-order exception; Anton's review is
`security/reviews/2026-11-06-sa9-review-hq-allowlist-v1.6.md`, company repo PR #280: **PASS on the
change, do not revert**). `dev-backend/00-hq-allowlist.caddy` is byte-identical to the deployed
`/etc/caddy/sites.d/00-hq-allowlist.caddy` — v1.5 plus the two edits below and their version notes,
nothing else.

Reviewed against: `example-org/hq` `main` `2a591f3` (the connector build PR #52 shipped at
`18a800b`) — `connector/hq/hq_connector/routes_questions.py` and `questions.py`.

## What the app calls

Three requests, all device-bearer, all through `DeviceClient` (`src/backends/client.ts`):

| client method | request | path |
|---|---|---|
| `questions()` (client.ts:411) | GET | `/api/plugins/hq/questions` |
| `question(id)` (client.ts:415) | GET | `/api/plugins/hq/questions/{id}` |
| `answerQuestion(id, body)` (client.ts:426) | POST | `/api/plugins/hq/questions/{id}/answer` |

That is the whole surface. **No screen calls `GET /questions/metrics`** — which is v1.6a: the route
was in v1.6's GET matcher and was dropped before this PR. Gate item 9's metrics are an ops read on
the box, not a phone read.

## The two edits

Inside the device-JWT matchers; every other matcher is untouched.

```caddy
		path_regexp rget ^/api/plugins/hq/(capabilities|devices|inbox|events/[A-Za-z0-9_-]{1,128})$|^/api/plugins/hq/questions$|^/api/plugins/hq/questions/q_[A-Za-z0-9_-]{20}$|^/api/profiles/sessions$|...
		path_regexp rpost ^/api/auth/ws-ticket$|^/api/audio/speak$|^/api/plugins/kanban/tasks/[A-Za-z0-9_-]{1,64}/comments$|^/api/plugins/hq/questions/q_[A-Za-z0-9_-]{20}/answer$
```

(shown elided — the file is the reference, this is the shape of the delta.)

Both new alternatives are in `@rest_get` / `@rest_post`, so they inherit what those handlers already
enforce and grant nothing new:

* credential: the exact SA-4 device JWS shape (`eyJhbG...QifQ` header, 86-char ES256 signature);
* body cap: 1KB on the GETs, 256KB on the answer POST (the answer body is the decision record plus at
  most 280 characters of quoted fact, P1-3 — far under the cap);
* no cookie ever reaches the backend, `Origin`/`X-Forwarded-Prefix` are stripped (`hq_proxy`);
* `?token=` / `?internal=` are refused with 400 before any routing, and `@raw_path_bad` (v1.5) still
  covers these paths: every allowed byte is in `[A-Za-z0-9_.~/-]`, so a `%`-escape, `//` or a dot
  segment in a question path is a bare 404.

## Connector checks the edge mirrors

`routes_questions.py` / `questions.py` at `2a591f3`:

* question ids: `QUESTION_ID_RE = ^q_[A-Za-z0-9_-]{20}$` (`questions.py:41`). The edge regexp is the
  same string, so 19 and 21 id characters are a 404 at the edge, not a 422 from the connector. The
  app's own guard is looser (`QUESTION_ID = /^q_[A-Za-z0-9_-]{16,32}$/`, `client.ts:72`) — the edge
  being stricter is the safe direction.
* every route calls `device_session(request)` — 401 without a paired device, 403 for an operator
  session. `POST .../answer` additionally writes the decision record first (AC-26) and stores the
  answer `verified = 0` (Phase 1a answers are unsigned, A1 condition 1).
* per-device limiters: `read_limiter = SlidingWindowLimiter(240, 600.0)` and
  `answer_limiter = SlidingWindowLimiter(60, 600.0)` (`routes_questions.py:31-32`).

## Test matrix

`dev-backend/test-matrix.sh` section **L** (55 rows, 5 of them header checks) is the machine form of
this section. It covers the three routed shapes, the `POST answer` body cap (413 at 2KB), the
`/questions/metrics` deny rows with `?days=`, a trailing slash, a POST and a near-miss prefix, the id
boundaries (q_+19 and q_+21 deny), wrong method on every path, `HEAD`, prefix overmatch
(`questionsx`, `question`, `questions.json`), the parser-differential rows (`%2F` inside the id,
`%2E%2E`, `%00`, `//`, `--path-as-is` dot segments) and the wrong-credential rows (none, pair-shaped,
`basic`-shaped, HS256, Basic auth, cookie only).

`dev-backend/local-harness.sh` additionally asserts that **only** the three allowed (method, path)
shapes ever reach the upstream, and never a `metrics` path. No root, no `/etc` write, no reload:
`./dev-backend/local-harness.sh`.

## Checks for the reviewer

Run these against `hq-dev` after install. `401` (not `200`) from the connector is the correct routed
result for a fake device JWS — it proves the edge forwarded.

| request | expected |
|---|---|
| `GET /api/plugins/hq/questions` with device bearer | 401 (routed) |
| `GET /api/plugins/hq/questions?state=all&limit=200` | 401 (routed) |
| `GET /api/plugins/hq/questions/q_<20>` with device bearer | 401 (routed) |
| `POST /api/plugins/hq/questions/q_<20>/answer` with device bearer | 401 (routed) |
| `GET /api/plugins/hq/questions/metrics`, `…/metrics?days=365`, `…/metrics/` | 404 (v1.6a) |
| `GET …/questions/q_<19>` and `GET …/questions/q_<21>` | 404 from the edge |
| `GET …/questions/`, `GET …/questions/<id>/`, `GET …/questions/<id>/answer` | 404 from the edge |
| `POST …/questions`, `PUT|PATCH|DELETE …/questions/<id>`, `HEAD …/questions` | 404 from the edge |
| `GET …/questions/q_<20>%2Fa`, `--path-as-is …/questions/../admin/pairings` | 404 from the edge |
| `GET …/questions` with no bearer, a pair token, or a `basic` token | 404 from the edge |
| `GET …/questions?token=x` | 400 (query guard) |

## Known cosmetic debt (deliberately not fixed here)

The `# v1.6` version note in the file still says *"Anton's SA-9 review is PENDING and carded"*. That
line is now stale in **both** copies (the review passed). It was left alone so this PR keeps the repo
file byte-identical to the live file (`sha256 d57ba68f…52c6`) — a comment-only edit in one copy would
break that equality, and editing the live copy needs a reload for no behavioural change. Fold the
sentence into the next version bump (v1.7), which touches `/etc` anyway.
