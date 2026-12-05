"""AC-63 / R9 / SR-32: contract tests against ``gateway-contract.openrpc.json`` for every gateway
entry the app uses, for the pinned Hermes range. CI fails on drift.

Four sources must agree with the pin (``hq_connector/app_contract.json``):

1. the app's own sources: every method, server request and notification it names is pinned;
2. the vendored ``@hermes/shared`` openrpc the app is built against (pinned tag);
3. every Hermes **release** tag inside ``>=0.23.2,<0.24`` in the hermes-agent checkout (the
   generated openrpc is committed upstream and kept fresh by Hermes' own CI);
4. the Hermes this suite runs against: its openrpc re-rendered from the live pydantic contracts
   (not the committed file), and each pinned method registered by a gateway handler.

Canary tags (``v0.23.2+canary.*``) report base version 0.23.2, so the range admits them, but they
are builds of the NEXT release and do drift. They are listed (warning), not failed: a backend on a
canary is caught at runtime by ``/capabilities.contract.backend.match`` (see ``contract.py``).
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import warnings
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
AGENT_DIR = Path(os.environ.get("HQ_HERMES_AGENT_DIR", os.path.expanduser("~/.hermes/hermes-agent")))
OPENRPC_REL = "apps/shared/src/gateway-contract.openrpc.json"
sys.path.insert(0, str(REPO / "connector" / "tools"))

import app_contract as tool  # noqa: E402

from hermes_hq_connector import contract  # noqa: E402
from hermes_hq_connector.constants import HERMES_RANGE  # noqa: E402

SECTIONS = tuple(contract.SECTIONS)


@pytest.fixture(scope="module")
def manifest() -> dict:
    return contract.load_manifest()


def pinned(manifest: dict) -> dict:
    return {s: dict(manifest[s]) for s in SECTIONS}


def names(manifest: dict) -> dict:
    return {s: sorted(manifest[s]) for s in SECTIONS}


def test_manifest_pins_the_connector_range_and_the_vendored_tag(manifest):
    vendor = json.loads((REPO / "src/hermes/shared/VENDOR.json").read_text())
    assert manifest["hermes_range"] == HERMES_RANGE == tool.HERMES_RANGE
    assert manifest["hermes_tag"] == vendor["tag"]
    plugin = (REPO / "connector/hq/plugin.yaml").read_text()
    assert f'requires_hermes: "{HERMES_RANGE}"' in plugin
    assert manifest["hash"] == contract.set_hash(pinned(manifest))


def test_every_gateway_entry_the_app_uses_is_pinned(manifest):
    doc = json.loads(tool.VENDORED_OPENRPC.read_text())
    used = tool.used_entries(doc)
    for s in SECTIONS:
        missing = sorted(set(used[s]) - set(manifest[s]))
        assert not missing, f"app uses {s} not in the contract manifest: {missing} (connector/bin/contract --write)"
    # The core of the chat path must be covered whatever the scan finds.
    for m in ("client.capabilities", "session.create", "prompt.submit", "session.resume", "session.list"):
        assert m in manifest["methods"]
    assert {"approval", "clarify"} <= set(manifest["server_requests"])


def test_manifest_matches_the_vendored_openrpc(manifest):
    doc = json.loads(tool.VENDORED_OPENRPC.read_text())
    assert contract.diff(pinned(manifest), contract.hashes_for(doc, names(manifest))) == []
    assert tool.main([]) == 0


def test_hash_ignores_annotations_but_catches_wire_changes(manifest):
    doc = json.loads(tool.VENDORED_OPENRPC.read_text())
    idx = contract.entry_index(doc)
    entry = idx["methods"]["session.title"]
    base = contract.entry_hash(doc, entry)
    schemas = doc["components"]["schemas"]
    ref = entry["params"][0]["schema"]["$ref"].rsplit("/", 1)[1]
    edited = json.loads(json.dumps(doc))
    edited["components"]["schemas"][ref]["description"] = "a new docstring"
    assert contract.entry_hash(edited, entry) == base
    renamed = json.loads(json.dumps(doc))
    props = renamed["components"]["schemas"][ref].setdefault("properties", {})
    props["brand_new_field"] = {"type": "string"}
    renamed["components"]["schemas"][ref].setdefault("required", []).append("brand_new_field")
    assert contract.entry_hash(renamed, entry) != base
    # A property literally called "title" is a field, not an annotation.
    result_ref = entry["result"]["schema"]["$ref"].rsplit("/", 1)[1]
    assert "title" in schemas[result_ref].get("properties", {})
    gone = json.loads(json.dumps(doc))
    del gone["components"]["schemas"][result_ref]["properties"]["title"]
    assert contract.entry_hash(gone, entry) != base


def _tags_in_range() -> tuple[list[str], list[str]]:
    from hermes_cli.plugins_manifest import version_satisfies
    out = subprocess.run(["git", "-C", str(AGENT_DIR), "tag", "-l", "v*"], capture_output=True, text=True, check=False)
    tags = [t for t in out.stdout.split() if version_satisfies(HERMES_RANGE, t) and re.match(r"^v\d+\.\d+\.\d+", t)]
    # version_satisfies is permissive on unparseable input; keep only real versions in range.
    releases = [t for t in tags if re.fullmatch(r"v\d+\.\d+\.\d+", t)]
    canaries = [t for t in tags if t not in releases]
    return releases, canaries


def _doc_at(tag: str) -> dict:
    raw = subprocess.run(["git", "-C", str(AGENT_DIR), "show", f"{tag}:{OPENRPC_REL}"], capture_output=True, check=True).stdout
    return json.loads(raw)


def test_every_release_in_the_pinned_range_matches(manifest):
    releases, canaries = _tags_in_range()
    if not releases:
        pytest.skip(f"no hermes-agent checkout with release tags at {AGENT_DIR}")
    assert manifest["hermes_tag"] in releases
    for tag in releases:
        drift = contract.diff(pinned(manifest), contract.hashes_for(_doc_at(tag), names(manifest)))
        assert drift == [], f"Hermes {tag} is inside {HERMES_RANGE} but its gateway contract drifted: {drift}"
    for tag in canaries:
        drift = contract.diff(pinned(manifest), contract.hashes_for(_doc_at(tag), names(manifest)))
        if drift:
            warnings.warn(f"canary {tag} drifts from the pin (caught at runtime by /capabilities): {drift}")


def test_installed_hermes_live_contracts_match(manifest):
    """Re-render the openrpc from the running install's pydantic models (not the committed file)."""
    from hermes_cli.plugins_manifest import running_hermes_version, version_satisfies
    assert version_satisfies(HERMES_RANGE, running_hermes_version())
    sys.path.insert(0, str(AGENT_DIR))
    try:
        import importlib
        gen = importlib.import_module("scripts.gen_gateway_contracts")
    finally:
        sys.path.remove(str(AGENT_DIR))
    live = json.loads(gen.render_openrpc())
    drift = contract.diff(pinned(manifest), contract.hashes_for(live, names(manifest)))
    assert drift == [], f"installed Hermes {running_hermes_version()} drifted: {drift}"


def test_each_pinned_method_has_a_gateway_handler(manifest):
    """A contract with no handler would pass the schema check and fail on the wire."""
    sources = "\n".join(p.read_text(encoding="utf-8") for p in (AGENT_DIR / "tui_gateway").rglob("*.py")
                        if "contracts" not in p.parts)
    for m in manifest["methods"]:
        assert f'"{m}"' in sources or f"'{m}'" in sources, f"no tui_gateway handler names {m}"


def test_runtime_capabilities_contract_reports_the_running_hermes(manifest, hermes_home):
    contract._cache.clear()
    report = contract.backend_contract()
    assert report["pinned_tag"] == manifest["hermes_tag"] and report["app_contract_hash"] == manifest["hash"]
    assert report["backend"]["available"] is True, "the installed Hermes ships apps/shared openrpc"
    assert report["backend"]["match"] is True and report["backend"]["drift"] == []


def test_runtime_capabilities_contract_flags_drift(manifest, hermes_home, tmp_path, monkeypatch):
    doc = json.loads(tool.VENDORED_OPENRPC.read_text())
    ref = contract.entry_index(doc)["methods"]["prompt.submit"]["params"][0]["schema"]["$ref"].rsplit("/", 1)[1]
    doc["components"]["schemas"][ref]["properties"]["text"] = {"type": "integer"}
    fake = tmp_path / "openrpc.json"
    fake.write_text(json.dumps(doc))
    monkeypatch.setattr(contract, "running_openrpc_path", lambda: fake)
    contract._cache.clear()
    report = contract.backend_contract()
    assert report["backend"]["match"] is False and "methods:prompt.submit" in report["backend"]["drift"]
    monkeypatch.setattr(contract, "running_openrpc_path", lambda: None)
    contract._cache.clear()
    assert contract.backend_contract()["backend"] == {"available": False, "match": None, "drift": []}
