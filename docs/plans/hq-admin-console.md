# HQ admin side — what Muchiround sees and can do

Status: draft for Kuda's decisions. Author: Nick, 2026-11-11.
Grounding: measured on this backend the same day (see "What exists today").

## The ask

Plan the operator side of HQ: what Muchiround sees across businesses and users, what we can
provision from our desktop, analytics and usage per business, token refills, and the recovery
paths that today need a database client.

## What exists today (measured, not assumed)

| Piece | State | Evidence |
|---|---|---|
| Tenant identity | Logto org per business, MFA-required, role `hq-owner`/`hq-staff`/`hq-viewer` | `provision.py` (`once`, `member add`), org `pilot-dogfood` |
| Provisioning | CLI only: org + role + app registration + host allowlist + assetlinks | `provision.py`, edge v1.9 |
| Devices | `devices` table, 8 rows; CLI `hermes hq devices` list/confirm/revoke/rename | `~/.hermes/hq/hq.db` |
| Projects | `projects`, `project_members`, 2 rows; folder roots from config | `hermes hq projects` |
| Decisions / questions | `decisions` 7, `task_questions` 14, `briefs` 11 | `hq.db` |
| Push | `push_events` 103, `push_registrations` 1 | `hq.db` |
| Audit | append-only JSONL `~/.hermes/hq/audit.log` | routes + `hermes hq doctor` |
| Dogfood scorecard | `hermes hq metrics` M-1..M-11 (needs_input age, decision latency, HQ share, relay p95) | run today |
| **Usage per session** | tokens, cache, cost in `state.db.session_model_usage` (3,961 rows lifetime; 384.7M in / 41.4M out) | measured |
| **Usage per business** | **does not exist** — `sessions` has no org column; nothing links a conversation to an org | `PRAGMA table_info(sessions)` |
| **Business registry** | **does not exist** locally — orgs live only in Logto; no local list of businesses, plans, hosts, owners | `hq.db` tables: 17, none is `orgs` |

Last 7 days on this backend: 102 sessions, ~$6.95 estimated model cost, of which `source='hq'` is
10 sessions / 17.9M input / 1.03M output / 382M cache reads / ~$3.41 — HQ conversations are the
single biggest driver, and cache reads dominate the token count.

**The gap is one spine, not five features:** every request is already authenticated by a device
that carries `visa_org`, but nothing writes that org onto the session it creates. Fix that and
usage, analytics, budgets and refills all fall out of data we already collect.

## Surfaces

1. **`admin.ourco.example` — the operator console** (Muchiround staff only, Cloudflare Access +
   the `hq-owner` of the *Muchiround* org; never reachable from a tenant host). Read-only by
   default; every write is an audited action with a typed confirmation.
2. **`hqctl` (extends `hermes hq`)** — the same API from a terminal, for provisioning and for
   anything the console does not do yet. The console must not become the only path: scripts,
   CI and agents use the CLI.
3. **Desktop provisioning** — a "New business" flow that is one screen and one command:
   org + owner + host + allowlist + assetlinks + first brief, with a checklist that fails loudly.
   Today this is a six-step manual sequence with four places to get it wrong.

## Data model (the spine)

```sql
orgs(id TEXT PK,            -- Logto organization id
     slug TEXT UNIQUE, name TEXT, host TEXT UNIQUE,   -- https://hq.<domain>
     plan TEXT, status TEXT,                          -- active | suspended | deleted
     owner_visa_sub TEXT, owner_email TEXT,
     created_at INT, notes TEXT);

org_members(org_id TEXT, visa_sub TEXT, email TEXT, role TEXT,
            added_at INT, added_by TEXT, PRIMARY KEY(org_id, visa_sub));

session_org(session_id TEXT PK, org_id TEXT, device_id TEXT, started_at INT);
-- written by the connector when it creates the session; backfilled for the 23 existing hq sessions

usage_daily(org_id TEXT, day TEXT, sessions INT, messages INT, input_tokens INT,
            output_tokens INT, cache_read_tokens INT, cost_usd REAL,
            PRIMARY KEY(org_id, day));                  -- rolled up nightly from session_model_usage

budgets(org_id TEXT PK, period TEXT, token_allowance INT, tokens_used INT,
        soft_pct INT DEFAULT 80, hard_stop INT DEFAULT 1, updated_at INT);

top_ups(id TEXT PK, org_id TEXT, tokens INT, note TEXT, created_by TEXT, created_at INT);
```

Everything else (devices, decisions, briefs, push, media) already keys on this backend and gains
`org_id` from `session_org` or `devices.visa_org` — no new source of truth.

## Phases

**P0 — attribution and the read-only console (this week)**
- `session_org` written on every HQ session creation; backfill the 23 existing `source='hq'` rows.
- `orgs` + `org_members` synced from Logto on a schedule (`hqctl orgs sync`), so the console never
  invents a business that Visa does not have.
- `usage_daily` rollup nightly; console page "Businesses" listing each org with 7/30-day tokens,
  cost, sessions, devices, last activity.
- Acceptance: Kuda opens `admin.ourco.example`, sees `kudapara pilot` with a real token number
  that matches `state.db` for the same window, and can open one business to see its devices,
  members and recent decisions.

**P1 — provisioning from the desktop (next)**
- `POST /admin/orgs` → Visa org (MFA-required) + `hq-owner` role + host + allowlist entry +
  assetlinks + first brief, as one idempotent job with a step log.
- Device ops: confirm (the ops path that today needs `hermes hq devices confirm`), revoke,
  and **AC-104 recovery** (72 h timer) so unpairing the last owner phone stops being fatal.
- Acceptance: a new business goes from "Kuda types a name" to "owner's phone signed in" with no
  terminal and no database client.

**P2 — budgets, refills, and the weekly digest**
- Allowance per plan, burn-rate projection ("at this rate the allowance ends Thursday"),
  alerts at 80%/100% to the ops channel, manual top-up, and a policy at the wall: hard stop
  (default) or degrade to the cheaper model.
- Weekly digest per business: sessions, decisions answered, tokens, cost, top three users,
  errors. One email/Brief per owner, one roll-up for us.
- Acceptance: a business that hits its allowance stops cleanly with an explainable message to its
  owner, and Muchiround gets told before it happens.

**P3 — fleet scale and money**
- Many backends (per-tenant or shared), relay health per business, version skew, allowlist drift
  (the v1.6→v1.9 lesson: the edge copy must match what serves, checked, not remembered).
- Billing export per org (ties to Finance, envelope a: ≤$25 one-off, ≤$30/mo).
- Acceptance: with N businesses, one screen answers "who is on which version, who is spending
  what, who is broken".

## Decisions (settled by Kuda, 2026-11-11)

1. **The console lives at `admin.ourco.example`**, behind Cloudflare Access — separate host,
   separate auth, never reachable from a tenant host. No admin surface inside the app.
2. **A plan meters actions for the owner** (messages, decisions) and **tokens internally** for cost
   control. The owner sees usage they can reason about; we see the money.
3. **At the allowance wall: hard stop for staff seats, degrade to the cheaper model for owner
   seats.** An owner locked out of their own business is a support incident; a staff seat can wait.
   The console must show *which* state a business is in, and the owner must be told before it happens.
4. **One Hermes per business** for the first ten customers — clean isolation at higher cost.
   Consequence: `session_org` is a reporting and cost spine, not a security boundary, because a
   tenant's sessions only ever exist inside that tenant's Hermes. It still gets written, because
   cost per business and the fleet view both need it, and because a future shared backend must not
   require a redesign.

These four are recorded in `company-repo/DECISIONS.md`.

## Risks

- **The console is the crown jewels.** It sees every business. Separate host, separate auth,
  read-only default, audited writes, no tenant-host route to it.
- **Attribution gaps are silent.** A session with no `session_org` row must be visible as
  "unattributed" on the console, never quietly dropped into "other" — otherwise the numbers lie
  exactly when someone is over budget.
- **Logto is the source of truth for identity.** The local `orgs` table is a cache; a business that
  exists in one and not the other is an incident, not a merge conflict.
- **Do not build the console before the spine.** A dashboard over unattributed sessions is
  decoration.
