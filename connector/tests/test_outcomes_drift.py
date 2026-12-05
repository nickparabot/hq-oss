"""Drift: the outcome vocabulary is enumerated from a tree we do not pin, so something must re-read it.

**What this proves:** every *literal* outcome in the installed Hermes is in our tables, and
``_validate_decision``'s return set is exactly ``TRANSPORT_FAILURES``. A new
``human.outcome = "…"`` in a Hermes bump therefore fails **here**, instead of silently rendering as
the named fallback on every surface.

**What it cannot prove:** a token built from a variable. ``f"transport_{failure}"`` has no literal to
find and a future ``f"{kind}_{x}"`` would slip past a literal scan entirely, so this is paired with
the enumerable variable sets (``_validate_decision``) rather than trusted alone. It **detects
additions of literal forms; it cannot prove completeness** — reading a green run as "the outcome set
is fully covered" is exactly the overclaim this docstring exists to prevent.

Marked ``requires_hermes``: it reads the installed tree, which is only the tree we pin inside the
pinned range. A pin bump is the thing that can add a token, so a pin bump is what reds this.
"""
from __future__ import annotations

import os
import re
from pathlib import Path

import pytest

from hermes_hq_connector.outcomes import OUTCOME_LABELS, TRANSPORT_FAILURES

pytestmark = pytest.mark.requires_hermes

#: `human.outcome = <rhs>` — the RHS may be a literal, a variable, or an f-string.
_ASSIGNMENT = re.compile(r"human\.outcome\s*=\s*(.+)")
_LITERAL = re.compile(r"^[\"']([a-z_]{1,32})[\"']\s*$")
_RETURN_LITERAL = re.compile(r"^\s*return\s+[\"']([a-z_]{1,32})[\"']\s*$")


def _hermes_root() -> Path:
    """The installed tree, the same one the seam tests run against (``HERMES_AGENT_DIR`` when set)."""
    env = os.environ.get("HERMES_AGENT_DIR", "").strip()
    if env:
        return Path(env)
    import hermes_cli
    return Path(hermes_cli.__file__).resolve().parents[1]


def _python_files(root: Path):
    for path in root.rglob("*.py"):
        parts = set(path.parts)
        if {"__pycache__", "node_modules", "tests"} & parts:
            continue
        yield path


def test_every_literal_outcome_in_the_installed_tree_is_known():
    root = _hermes_root()
    assert (root / "tools").is_dir(), f"not a Hermes tree: {root}"
    found: dict[str, str] = {}
    for path in _python_files(root):
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if "human.outcome" not in text:
            continue
        for lineno, line in enumerate(text.splitlines(), 1):
            m = _ASSIGNMENT.search(line)
            if not m:
                continue
            lit = _LITERAL.match(m.group(1).strip())
            if lit:  # a literal form: this is what the test can see, and all it claims to see
                found.setdefault(lit.group(1), f"{path.relative_to(root)}:{lineno}")
    assert found, "no literal human.outcome assignments found — the scan is broken, not the tree"
    unknown = {token: where for token, where in found.items() if token not in OUTCOME_LABELS}
    assert not unknown, f"outcome tokens written by the installed Hermes but absent from the table: {unknown}"


def test_validate_decision_returns_exactly_the_transport_failures():
    """The variable half: `f"transport_{failure}"` has no literal, so its source set is read here."""
    source = (_hermes_root() / "hermes_cli" / "approval_transport.py").read_text(encoding="utf-8")
    body = source.split("def _validate_decision", 1)[1].split("\ndef ", 1)[0]
    returns = {m.group(1) for m in (_RETURN_LITERAL.match(line) for line in body.splitlines()) if m}
    assert returns == set(TRANSPORT_FAILURES), (
        f"_validate_decision returns {sorted(returns)}, the table enumerates "
        f"{sorted(TRANSPORT_FAILURES)} — a bump added or removed a transport failure")
