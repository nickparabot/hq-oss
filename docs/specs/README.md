# Specs (snapshots from the company repo)

`docs/BRIEF.md` cites the HQ source documents by their company-repo paths, which contributors outside
the company can't open. These are read-only copies of the ones you need to write code:

| File | Company-repo path | What's in it |
|---|---|---|
| `prd.md` | `product/deliverables/2026-10-hq-mobile-prd.md` | PRD v1.1: acceptance criteria (AC-*), slices S0 to S9, decisions A-1 to A-8 |
| `feasibility.md` | `engineering/deliverables/2026-10-hq-mobile-feasibility.md` | slice plan A0 to A8, C1 to C3, guard rails G1 to G12 |
| `programme.md` | `vp/deliverables/2026-10-29-hq-mobile-programme.md` | programme brief, D1 to D6, R1 to R9 |

Snapshot of company repo `master` at `834c569eea0701d0a13064db464650a816031397` (2026-11-01).

- **Don't edit these copies.** The company repo is the source of truth. If one is wrong or out of date,
  say so on your PR or issue and the maintainer refreshes the snapshot in a PR.
- **`docs/BRIEF.md` wins** over all of them: its locked rulings amend these docs (e.g. R-RELAY-1 amends
  PRD AC-39, R-BG-1 amends AC-80).
- **Not copied:** the threat model and its addenda (SR-*), legal (L-*) and economics (FN-*). For
  security requirements, use `docs/protocol/`, `docs/SECURITY-NOTES.md` and the SR-* comments in the
  code. If you need an SR's wording, ask on your PR and Security answers there.
