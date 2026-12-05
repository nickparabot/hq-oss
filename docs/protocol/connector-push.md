# hq-connector push, inbox and decision log (C2 / PRD S7)

Contract for the app side (A6/S8). Routes are under `/api/plugins/hq/`, device bearer
(`hq-device+jwt`) only. Reference implementation: `connector/hq/hq_connector/{outbox,sender,
hooks,push,decisions,routes_push}.py`; executable form: `connector/tests/test_push_*.py`,
`test_routes_push.py`. Relay contract: `push-relay.md`.

## Decisions made here

* **One relay `b` per backend enrolment** (push-relay.md section 2 left it to C2). `hermes hq relay
  enrol` mints it at the relay; it is random and never the hostname. A phone learns it from
  `POST push/registration` and `capabilities.push.backend_id`. Per-phone ids would need an enrolment
  token per pairing for no gain in dogfood (both phones are Kuda's); revisit for managed tenants.
* Decision records carry `backend_id` = the connector's random `install_id` (stable even if the
  backend re-enrols with the relay).
* The relay key lives in `<root>/hq/relay.json` (0600, dir 0700). Never in `config.yaml`, logs or a response.

## Event pipeline

hooks (any process) -> `push_events` in `<root>/hq/hq.db` -> sender thread in the dashboard process
-> relay `POST /v1/events {e, p, tokens}`. Rows hold ids only: kind, profile, session/task/device id.

| kind | channel | p | from |
|---|---|---|---|
| approval, sudo | hq.decisions.urgent | 1 | `on_human_input_request` |
| clarify | hq.decisions | 0 | `on_human_input_request` |
| needs_input | hq.decisions | 0 | `kanban_task_blocked` + task row `block_kind` |
| device_paired, device_revoked | hq.security | 1 | device table (same txn) |
| test | hq.alerts | 0 | `hermes hq push test` |
| merge_ask, deploy_ask | hq.decisions.urgent | 1 | `hermes hq ask` / Kanban review card (C3, `connector-integrations.md`) |

A wait answered before the push goes out is cancelled (no wake-up). AC-44: at most 10 `p=1` per
rolling hour per backend, then `p=0` with `silenced: true`; the next alerting event's `rolled_up`
is the count. Undelivered events expire after 24 h; rows are kept 7 days (AC-45 window).

## Routes

* `GET inbox` -> `{backend_id, items: [{item_ref, event_id, kind, tier, source, profile, opened_at,
  target, task?}], counts}`. T1 first, then oldest. Session prompts carry no text: read
  `open_requests` on `/api/ws`. `needs_input` items carry the card (title, reason, board).
* `GET events/{e}` -> `{v:1, event_id, backend_id, kind, channel, tier, priority, created_at,
  profile, target, state: open|resolved|info, resolution, silenced, rolled_up, open_decisions}`;
  `404 {"error":"event_gone"}` when pruned or unknown (AC-41: say so, open the Inbox).
* `GET|POST|DELETE push/registration` -> body `{token, platform: fcm|apns, channels?: [...]}`.
  Defaults per PRD 8.2 (`hq.board` off); `hq.security` is always added. The token is never echoed.
  20 per device per hour. Operator sessions get 403.
* `POST decisions` (record BEFORE delivering; AC-26) body `{client_ref, item_kind, item_ref,
  profile?, question_snapshot, options_snapshot, recommended?, chosen, free_text?}`. `decided_by`
  (device_id + label) and `decided_at` come from the server. Same `client_ref` = same record.
  Approvals accept `once|deny` only; sudo `deny` only.
* `POST decisions/{id}/delivery` `{result: ok|superseded|expired|failed, reason?}` (deciding device
  only; closed after a non-`failed` result). `GET decisions?profile=&kind=&before=&limit=`,
  `GET decisions/{id}`. No update or delete exists, in the API or in SQL (triggers).
