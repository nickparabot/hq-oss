# Metering: usage per business, allowances, and the wall (P2)

Card `t_cc6cfe54`. Plan: `docs/plans/hq-admin-console.md` (P2) on `feat/session-org-spine`.
Decisions of record: Kuda, 2026-11-11, decision 2 (actions for the owner, tokens internally) and
decision 3 (hard stop for staff, degrade for the owner).

Everything here lives in the connector (`connector/hq/hq_connector/metering.py`) and in `hq.db`.
The console (`t_36c4bc8e`, spec `product/deliverables/2026-11-11-admin-console-p0-spec.md`) reads
`usage_daily` read-only; this card owns that table.

## Tables

| table | one row per | written by |
|---|---|---|
| `session_org` | session | the `on_session_start` hook / attribution sweep (spine, P0) |
| `usage_daily` | (org, UTC day) | the nightly rollup |
| `budgets` | org | `hermes hq budget`, console (later) |
| `top_ups` | refill | `hermes hq metering top-up` |
| `usage_alerts` | (org, period, threshold) | the rollup, when a threshold is crossed |
| `usage_unattributed` | UTC day | the rollup, for sessions with no org |

`usage_daily(org_id, day, sessions, messages, input_tokens, output_tokens, cache_read_tokens,
cost_usd)`, `day` is a UTC `'YYYY-MM-DD'` key. The console's window is UTC calendar days,
inclusive; there is no rolling-hours variant anywhere in this table.

`usage_daily` **never** contains an unattributed row. Unattributed usage goes to
`usage_unattributed` (this connector's own bucket) and the console computes its own unattributed
line from `state.db` + `session_org` (Meredith, 2026-11-11: an orphan that travelled through the
rollup could be hidden by a rollup bug). Two writers, one table each.

## The rollup

`hermes hq metering rollup [--day YYYY-MM-DD | --days N]` — default: yesterday (UTC).

* Sources: every profile's `state.db` (`sessions` where `source='hq'`, joined to
  `session_model_usage`) plus `hq.db` for the attribution.
* **Idempotent**: one `BEGIN IMMEDIATE` transaction deletes the day from `usage_daily` and
  `usage_unattributed` and rewrites it. A re-run produces identical rows; a crash leaves the
  previous rollup untouched.
* A session is attributed to the UTC day it **started** (`sessions.started_at`), the whole
  session to one day, because `session_model_usage` is cumulative per (session, model) and carries
  no per-day split. A session that spans midnight is charged once, to the day it began.
* Cost: `actual_cost_usd` when the provider reported it, else `estimated_cost_usd`.
* Sessions with no `session_org` row are attributed at rollup time from their own device, and the
  report says how many were attributed for the first time. Anything still unattributable is
  counted, never folded into a business.

**Nightly**: `metering.NightlyRollup` starts with the dashboard process (`build_router`), ticks
every 15 minutes, and rolls every completed UTC day not yet marked in `meta` (`usage.rollup.<day>`).
A dashboard that was down for three nights repairs itself on the next tick. The marker is written
only after the rollup commits, and it is an optimisation — the delete-and-rewrite is what makes a
double run harmless.

## Allowances

`budgets.token_allowance` is the internal ceiling for the period (`day` / `week` / `month`, UTC
calendar). `top_ups` raise the ceiling for the current period; they do **not** reduce `tokens_used`.

Credit weighting (`period_tokens`): `input_tokens + output_tokens + cache_read_tokens / 10`.
Cache reads are the bulk of real traffic (382M of 402M tokens in a measured 7-day window), so
charging them at face value would put a business at its wall a week early; the allowance is a
cost-control number, not a punitive one.

**This is not the console's number.** The console's "Tokens 7d" is the raw
`input_tokens + output_tokens + cache_read_tokens` from `usage_daily` columns — the reconciliation
number, directly comparable to `state.db`. `tokens_used` is the charged quantity the wall reads.
If a column is ever added (`cache_write`, `reasoning`), it is announced on the card first so the
console moves in the same release.

`tokens_used` and `pct` are advisory cached columns; `budget_state()` recomputes both from
`usage_daily` on every read, so a stale `tokens_used` cannot open a wall.

## The wall (Kuda decision 3)

`budget_state(conn, org)` answers *which state a business is in* and why:

| state | meaning |
|---|---|
| `ok` | under `soft_pct` (or no allowance: the wall is disabled for that business) |
| `soft` | at/over `soft_pct`, under the allowance |
| `degraded` | over the allowance; owner seats continue on the cheaper model |
| `stopped` | over the allowance; staff seats are refused |

`seat_state(business_state, role)` applies the rule: over the allowance a **staff** seat is
`stopped` (unless the budget sets `hard_stop = 0`, then it degrades too) and an **owner** seat is
`degraded`. An owner is never locked out of their own business.

Enforcement is at the two seams a plugin owns:

1. **Degrade** — an `llm_request` middleware (`Wall.request_model`) rewrites the model to
   `hq.usage.degrade_model` (default `deepseek/deepseek-v4-flash`) for a degraded owner seat. It
   never rewrites a staff seat's model: staff stop at the socket instead.
2. **Stop** — `sockets.install_ticket_limiter` refuses the `/api/auth/ws-ticket` mint for a
   stopped staff seat with HTTP **402** and a plain-language `detail`. The app shows that string as
   is; it names the allowance, the actions used, and says the rest of the app still works.

State is cached per org for 60 s in the dashboard process: a rollup one minute stale cannot let a
business blow through its ceiling.

The app learns the state from `GET /api/plugins/hq/capabilities` → `usage` (this device's own
business only) and `features.metering`.

## Alerts

At `soft_pct` (80) and 100 the rollup writes one `usage_alerts` row per (org, period, threshold) and
enqueues one `usage_alert` push event (`hq.alerts`). Same wall, same period, never announced
twice — the primary key is the guard, not the caller. The alert carries the burn-rate projection
("at this rate the allowance ends Thursday (2026-11-19)"), computed from the elapsed days of the
period.

## CLI

```
hermes hq metering rollup [--day D | --days N] [--json]
hermes hq metering report [--days N] [--json]      # UTC-day window from usage_daily
hermes hq metering show <org_id> [--json]          # state, allowance, actions, projection, copy
hermes hq metering budget <org_id> --tokens N [--period month|week|day] [--soft-pct 80] [--json]
hermes hq metering top-up <org_id> --tokens N [--note TEXT] [--json]
```

`report` is the rolled-up view (UTC days). `hermes hq usage [--days N]` is the spine's live view
(rolling N×24 h straight from `state.db`, unattributed as its own bucket). They answer different
questions on purpose; the console uses `usage_daily`.

Config (all optional, root `config.yaml`):

```yaml
hq:
  usage:
    enabled: true                          # false disables the wall everywhere
    degrade_model: deepseek/deepseek-v4-flash
```

## Merge note: `session_org` and `feat/session-org-spine`

`feat/session-org-spine` (P0) defines the same `session_org(session_id, org_id, device_id,
started_at)` inside `orgs_schema.SCHEMA`, plus triggers that make a row immutable. This branch
declares the identical table with `CREATE TABLE IF NOT EXISTS` and its own attribution fallback, so
either branch may land first without breaking the other. **Whichever merges second deletes the
duplicate**: this branch's `metering.SCHEMA` copy of `session_org`, `attribute()`,
`attribute_now()` and `hooks.on_session_start` go away in favour of `orgs.attribute_from_state` +
`orgs.Attribution`. Until then both write `INSERT OR IGNORE` into the same table with the same
columns, and metering reads it through the same query, so the numbers are identical either way.

## Tests

`connector/tests/test_metering.py` (11), plus one case each in `test_routes.py` (the capability
payload) and `test_sockets.py` (the 402 gate). Idempotence, the day boundary, the attribution gap,
the seat rule, the degrade rewrite, the ticket stop, alert-once, top-up, and the nightly marker are
all exercised against throwaway `hq.db` / `state.db` files.
