# Vendored team bundle: salon team v1.1 (mobile model)

Source: company-repo `product/deliverables/2026-10-31-salon-team/` at commit 49c6704 (Product PR #177,
branch product/salon-team-template), copied 2026-10-31 by `git archive`. Byte-identical except:
- `answer_key/` is NOT vendored (agents must never see it; the seeder also refuses a bundle that has it);
- `intake-ayanda.md` is NOT vendored (a questionnaire for Ayanda, not tenant data).

Applied at install by `image/hq_tenant.py seed-team` (not in these files):
- Legal R-1: `notes` dropped from customers.csv (generate_seed.py still writes it);
- Legal R-2 / README 8.2: addresses.csv goes to state/private/ (0600), never seed/;
- README sections 8-14 are not installed (section 11 quotes the Books answer key);
- `image/DATA_RULES.md` (Legal R-1..R-21 for agents) appended to every SOUL;
- inbox `test_expectation` stripped and `at` dates shifted with `--start`.
Update by re-running the archive command against the new Product head, never by hand.
