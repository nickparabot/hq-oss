# Vendored team bundle: HQ starter team v1 (household model)

Source: company-repo `product/deliverables/2026-11-05-starter-team/` at commit 959b4c2 (Product PR #275,
branch product/starter-team-spec), copied 2026-11-05. Byte-identical except:
- `answer_key/` is NOT vendored (agents must never see it; the seeder also refuses a bundle that has it);
- `CONTRACT.md` is NOT vendored (the Engineering handoff note; this file replaces it);
- `profiles/INSTALL_SOULS.md` is NOT vendored (it says the SOULs are missing; they are not, see below);
- `profiles/{chief,shopper,accounting}/SOUL.md` ARE vendored: the text is README sections 15.1-15.3,
  extracted from the fenced blocks by script on 2026-11-05 (nothing retyped). `{{TEAM_NAME}}` and
  `{{OWNER_NAME}}` are kept as placeholders, substituted at install.
- `README.md` is scrubbed for public release: the first tenant is no longer named by slug or host, and
  the example tenant in 8.1/8.5 is `demo-tenant`. Prose only; no section moved.

Applied at install by `image/hq_tenant.py seed-team` (not in these files), from this bundle's own keys:
- `routines.yaml` `root: household` - the working tree is `$HERMES_HOME/household/`, not `salon/`;
- `routines.yaml` `seed_file: team.json` - the DEMO flags routine_enabled reads;
- `routines.yaml` `cron_prefix: team` - 14 jobs named `team:*` (13 routines + `team:retention`), and the
  root profile's scripts are `team__<routine>.py`;
- `seed/_meta.json` `state_copies` - the 7 live files (`members`, `pantry`, `price_book`,
  `shopping_list`, `ledger/{transactions,bills,budget}`), never the salon's hardcoded list;
- README sections 8 onward are not installed (9 carries the seeded answers);
- `seed/addresses.csv` goes to `state/private/addresses.csv` (0600 in a 0700 directory), never `seed/`;
- inbox `test_expectation` stripped, `at` dates left on the seed Monday (this generator already writes
  them against `--start`; the seeder detects that and does not shift them a second time);
- `image/DATA_RULES.md` (Legal R-1..R-21, the Ayanda pilot's client-data terms) is NOT appended to these
  SOULs: this team is a household and its privacy rules are its own (README 5.3-5.5). A bundle that
  ships `seed/salon.json`, or sets `data_rules: true`, still gets them, so salon-v1.1 is unchanged.

Update by re-running the archive against the new Product head, never by hand.
