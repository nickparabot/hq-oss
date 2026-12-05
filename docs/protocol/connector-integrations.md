# hq-connector integrations, asks and capabilities (C3 / PRD S6)

Contract for the app side (A8 ask/PR screens) and for the edge (Nick, Anton). Routes are under
`/api/plugins/hq/` and use a device bearer (`hq-device+jwt`) behind the normal dashboard gate.
Reference implementation: `connector/hq/hq_connector/{integrations,asks,cli_asks,contract,
routes_integrations}.py`. Executable form: `connector/tests/test_integrations*.py`,
`test_routes_integrations.py`, `test_cli_asks.py`, `test_contract_openrpc.py`.

ACs: AC-14 (version gate), AC-29 (R6: no merge/deploy API), AC-30 (agent outcome beside the
decision), AC-51 (read-only status), AC-52 (asks), AC-63 (app gateway contract test).

## Rules

* **Read-only (R6, AC-29).** GitHub is read through the backend's own `gh` login with exactly three
  argv shapes: `gh pr view`, `gh pr diff` and `gh pr list`. Coolify is read with `GET` on two path
  shapes, `/api/v1/applications/<uuid>` and `/api/v1/deployments/applications/<uuid>`. Anything
  else raises `ForbiddenCall` before a process or socket opens. Coolify's deploy, start, restart
  and stop endpoints are GETs too, so the check is a path allowlist, not a method check.
  `test_integrations_r6.py` checks it in three ways: a static scan, the exact route list, and the
  external calls made at runtime.
* **A merge or deploy ask is a decision, not an action.** The human's answer goes to the asking
  agent, and the agent runs its own gate (CI, signoff, review rules) before it merges or deploys,
  or declines. HQ never merges or deploys.
* **Credentials stay on the backend (R2, SR-1).** The phone never receives a GitHub or Coolify
  token, the token file path or the Coolify base URL. Responses are built from allowlisted fields.
  `/capabilities` and `GET integrations` say on/off, repo names and app names, and nothing else.
* **Allowlists.** Only the configured repos and apps can be read, so a device token can't turn the
  backend's `gh` login into a general GitHub reader.
* **Off by default.** An integration that is off has no reads and no asks (AC-21: "integration asks
  if enabled"). `hermes hq integrations` says why one is off. `/capabilities` `self_check` carries
  the same findings, but a device session gets `{level, code}` only: messages can echo config values
  (gh path, repo strings, app keys), so the detail stays on the box (Security N-C1).
* **No redirects.** The Coolify reader refuses every 3xx: urllib's default handler would replay the
  bearer token to any `Location` (a write path, another host, https to http). A 3xx is `deploy_error`
  and the redirect target never gets a request (Security B-1).

## Configuration (root `config.yaml`)

```yaml
hq:
  integrations:
    github:
      enabled: true
      repos: [example-org/hq, example-org/zim-platform]   # required allowlist, owner/name
      # gh_path: gh                                     # optional; must be on PATH
    deploy:
      enabled: true
      provider: coolify                                 # the only provider in v1
      base_url: https://coolify.example.com             # https only
      token_file: /home/user/.config/hq/coolify-token   # mode 0600, a READ-ONLY Coolify token
      apps:
        zim-platform: {uuid: abcd1234, environment: production}
```

| key | rule | if it fails |
|---|---|---|
| `github.repos[]` | `owner/name` (the `REPO_RE` pattern) | that entry is ignored (`github_repo_invalid`) |
| `github` with no valid repos | | GitHub stays off (`github_no_repos`) |
| `github.gh_path` | on `PATH` | GitHub stays off (`github_gh_missing`) |
| `deploy.base_url` | an `https://` origin: no user, path, query or fragment | deploys stay off (`deploy_disabled`) |
| `deploy.token_file` | a regular file, mode 0600 or stricter, owned by the user running Hermes (the token is never in `config.yaml`) | deploys stay off (`deploy_disabled`) |
| `deploy.apps.<name>` | name `[a-z0-9][a-z0-9_.-]{0,63}`, uuid `[A-Za-z0-9]{6,64}`, environment `[a-z0-9][a-z0-9_-]{0,31}` | that app is ignored (`deploy_app_invalid`) |

Reads are cached for 30 s. `gh` gets 20 s and a 4 MiB output cap; Coolify gets 10 s.

## Routes

| method + path | who | returns |
|---|---|---|
| `GET capabilities` | device | adds `integrations` (= `GET integrations`), `contract` (below), `features.{asks,integrations}`, `hermes.in_range` |
| `GET integrations` | device | `{github: {enabled, repos}, deploy: {enabled, provider, apps: [{name, environment}]}, read_only: true}` |
| `GET integrations/github/prs?repo=` | device | `{prs: [...], errors: [{repo, error}]}`: open PRs in one or every allowlisted repo |
| `GET integrations/github/prs/{owner}/{name}/{number}` | device | one PR: title, state, base/head, head sha, review state, mergeable, checks, diff stat, changed files (max 300), the first 200 diff lines, `full_url` for the browser (AC-51) |
| `GET integrations/deploy/apps` | device | `{apps: [...]}`: status of every configured app |
| `GET integrations/deploy/apps/{app}` | device | one app's status and its last 5 deployments |
| `GET asks?state=open\|answered\|agent_done\|agent_declined\|withdrawn\|expired\|all&limit=` | device | `{asks: [...]}`, at most 200 |
| `GET asks/{ask_id}` | device | the ask plus live `pr` or `deploy` status (`pr_error` / `deploy_error` when the read fails) |
| `POST asks/{ask_id}/answer` | paired device only (operator session: 403) | `{ask, decision, comment_posted}` |

Errors are `{"error": code}`. Codes: `github_disabled` / `deploy_disabled` (404),
`repo_not_allowed` / `app_not_allowed` (404), `bad_pr_number` (422), `unknown_ask` (404),
`rate_limited` (429), upstream failures (`github_timeout` 504, `github_unavailable` 503,
`github_error` / `deploy_unreachable` / `deploy_unauthorized` / `deploy_error` 502,
`deploy_misconfigured` 503) and the answer codes below. A Coolify 3xx is `deploy_error`. The read routes allow 240 calls per caller per 10 minutes (each cache miss can
start `gh`). Answers allow 60 per device per 10 minutes.

`capabilities.contract` is `{pinned_tag, app_contract_hash, backend: {available, match, drift[]}}`.
The app blocks chat outside `hermes.supported_range` (AC-14). Inside the range, `match: false`
shows a warning with the drift count. `match: null` means not checked and shows nothing.

## Ask lifecycle

An ask is an agent asking a human "may I merge / deploy?". Both tables (`asks`, `ask_events`) are
append-only (SQL triggers). The state of an ask is its last `ask_events` row:

```
open --answer--> answered (approve | request_changes | hold) --agent--> agent_done | agent_declined
open --agent withdraws / card leaves review--> withdrawn
open --expires_at passes (7 days)--> expired          (derived; nothing is written)
```

Sources:

* **agent**: `hermes hq ask merge --repo OWNER/NAME --pr N --sha HEAD --recommend approve --reason "..."`
  or `hermes hq ask deploy --app NAME [--env production] --commit SHA40 ...`. A deploy ask needs the
  full 40-hex commit (`commit_required` / `bad_commit`, Security N-C2), so an Approve always binds one
  commit (SR-11). The command prints the ask id. The agent reads the answer with
  `hermes hq ask status|wait <id>` (`wait` exits 0 when answered and 3 on timeout); the text output
  prints the full bound SHA and, after an Approve, "merge/deploy only this exact head <sha>" (N-C4), then reports its gate's result with `hermes hq ask done <id>` or
  `hermes hq ask declined <id> --reason "..."` (AC-30). `--board/--task` link the ask to a Kanban card.
* **kanban**: a card in `review` whose body or comments link a PR in an allowlisted repo (PRD 8.1
  row 4). The answer is also posted on the card as `Decision via HQ (<owner label>, <UTC time>): ...`;
  an Approve adds "Approved: merge/deploy only this exact head <full sha>".

Each new ask enqueues a `merge_ask` / `deploy_ask` push event (`hq.decisions.urgent`, p=1, T1) and
shows up as an Inbox item with `source: "ask"`.

**Answering** (same order as other decisions, AC-26):

1. `POST decisions` with `item_kind: merge|deploy`, `item_ref` = the ask's `item_ref`, `chosen` =
   `approve|request_changes|hold`, and `free_text` if any.
2. `POST asks/{id}/answer` with `{decision_id, answer, text?, seen_sha?}`. No other keys are allowed.
   * `decision_required` (409): the decision doesn't exist or belongs to another device.
   * `decision_mismatch` (409): the kind, ref, answer or text differ from the decision.
   * `github_disabled` / `deploy_disabled` (409): the ask's integration was turned off after it was
     raised. `GET asks` already hides it; it can't be answered either (Security N-C3).
   * SR-11, Approve only: both kinds need `seen_sha` (`seen_sha_required`, 422). If it is not the
     ask's head, the answer fails with `stale_view` (409). For a merge the connector then re-reads the
     PR head, and if it moved, fails with `head_moved` (409, with the new `head_sha`). A deploy ask
     stored without a commit (before N-C2) can't be approved (`commit_required`, 409).
   * `already_answered` / `withdrawn` mark the decision `superseded`. `expired` marks it `expired`.
   * On a Kanban-linked ask, the card comment must post, otherwise `comment_failed` (502). A retry
     with the same decision posts it again.
3. The connector appends the decision delivery (`ok`, or the failure reason). `GET decisions/{id}`
   for a merge/deploy decision carries `agent_outcome` beside the record. The record itself never
   changes.

## Edge allowlist (for Nick and Anton, SA-9)

C3 needs these rows added to `00-hq-allowlist.caddy`. Changing that file is a security change: a
company-repo PR with Anton's review. The connector checks every value again; the edge rows only
narrow what reaches it. Same device-bearer `header_regexp` as the existing `@rest_get` /
`@rest_post` matchers.

| matcher | method | path regexp | body cap |
|---|---|---|---|
| `@rest_get` (extend) | GET | `^/api/plugins/hq/integrations$` | 1KB |
| | GET | `^/api/plugins/hq/integrations/github/prs$` (query `repo=` allowed) | 1KB |
| | GET | `^/api/plugins/hq/integrations/github/prs/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}/[0-9]{1,7}$` | 1KB |
| | GET | `^/api/plugins/hq/integrations/deploy/apps$` | 1KB |
| | GET | `^/api/plugins/hq/integrations/deploy/apps/[a-z0-9][a-z0-9_.-]{0,63}$` | 1KB |
| | GET | `^/api/plugins/hq/asks$` (query `state=`, `limit=` allowed) | 1KB |
| | GET | `^/api/plugins/hq/asks/ask_[A-Za-z0-9_-]{16}$` | 1KB |
| `@rest_post` (extend) | POST | `^/api/plugins/hq/asks/ask_[A-Za-z0-9_-]{16}/answer$` | 16KB |

The A8 Ops tab uses only the four PR/Deploy reads. The edge PR proposed for those is drafted, with
tighter patterns, in `edge-allowlist-a8-ops.md` (Anton A8 N-9).

C2's own rows (`decisions`, `decisions/{id}`, `push/registration`) are listed in
`connector-push.md`. They are not repeated here.

## AC-63: app gateway contract

`connector/hq/hq_connector/app_contract.json` pins the gateway methods and events the app uses, the
Hermes tag they were taken from, and `hermes_range` (= `plugin.yaml` `requires_hermes` =
`src/backends/compat.ts` `HQ_HERMES_RANGE`; `compat.test.ts` checks all three). `connector/bin/contract`
checks that the manifest covers every gateway method, server request and notification the app
sources name (`--write` regenerates the hashes from the vendored openrpc). It is stdlib-only, so it
runs without a Hermes install.
`test_contract_openrpc.py` checks the pin against the vendored `gateway-contract.openrpc.json`,
every release tag in the range, and the installed Hermes. `bin/ci` runs both.
