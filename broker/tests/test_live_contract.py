"""Read-only contract check against the Composio TEST project (E2 card: the only live call
allowed). Off unless HQC_LIVE_CONTRACT=1 and COMPOSIO_API_KEY is set:

    set -a; . ~/.config/composio/hq-connect-test.env; set +a
    HQC_LIVE_CONTRACT=1 broker/bin/test -q tests/test_live_contract.py

It fetches the live tool listing at each pinned version and compares it with the committed
snapshot. A difference means: run bin/catalog-regen, then re-review (BR-8b). The key is never
printed; on failure only slugs are named.
"""

from __future__ import annotations

import json
import os
import runpy
from pathlib import Path

import pytest

from hq_broker.catalog import CATALOG_DIR

pytestmark = pytest.mark.skipif(
    os.environ.get("HQC_LIVE_CONTRACT") != "1" or not os.environ.get("COMPOSIO_API_KEY"),
    reason="live contract check is opt-in (TEST project key)")

REGEN = runpy.run_path(str(Path(__file__).resolve().parents[1] / "bin" / "catalog-regen"))


def test_live_listing_matches_the_pinned_snapshot():
    pins = json.loads((CATALOG_DIR / "pins.json").read_text())
    for toolkit, version in pins.items():
        snapshot = json.loads((CATALOG_DIR / toolkit / version / "listing.json").read_text())
        live = REGEN["fetch"](toolkit, version, os.environ["COMPOSIO_API_KEY"])
        got = {it["slug"]: REGEN["canonical_sha256"](it.get("input_parameters") or {})
               for it in live["items"]}
        want = {s: v["input_sha256"] for s, v in snapshot["tools"].items()}
        assert set(got) == set(want), {"new": sorted(set(got) - set(want)),
                                       "gone": sorted(set(want) - set(got))}
        changed = sorted(s for s in got if got[s] != want[s])
        assert not changed, f"upstream schemas changed at {toolkit}@{version}: {changed}"
        assert all(it.get("version") == version for it in live["items"])
