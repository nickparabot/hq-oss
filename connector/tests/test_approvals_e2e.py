"""End-to-end (A4 / PRD S3): approvals, clarify and reconnect replay, from the HQ app's own code
against a real ``hermes dashboard`` with the stub model.

The app's RequestCenter, approve gate and open-request sync (src/chat/requests.ts,
src/decisions/approve.ts, src/decisions/sync.ts) run in Node through
connector/tests/app-client/approvals.mjs:

approval (T1, full command) -> Deny -> refused -> approve once through the gate -> the command runs
-> clarify answered -> socket killed mid-approval -> stale -> reconnect replays the same id ->
approve -> agent proceeds -> app killed mid-approval -> cold start (fresh connection and
RequestCenter) replays it via session.active_list + session.activate -> approve -> agent proceeds
-> a second answer to a settled request is "expired".

The stub's ``approve <tag>`` turn runs ``rm -rf hq-e2e-scratch-<tag>``: a path that does not exist
(harmless) that the dangerous-command gate still asks about. Own throwaway HERMES_HOME.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys

import pytest
from stub_llm import StubLLM
from test_app_client_e2e import HARNESS, REPO, _node
from test_chat_e2e import e2e_home  # noqa: F401  (stub-model home)
from test_e2e_dashboard import AGENT_DIR, BOOT, HERMES_PY, PUBLIC_HOST, _env, dashboard, hermes  # noqa: F401
from conftest import ORIGIN

pytestmark = pytest.mark.e2e


@pytest.fixture(scope="module")
def stub_llm():
    with StubLLM() as srv:
        yield srv


def test_approvals_clarify_and_replay_against_a_real_dashboard(e2e_home, dashboard, stub_llm, tmp_path):  # noqa: F811
    node = _node()
    r = hermes(e2e_home, "hq", "pair", "--label", "approvals e2e", "--no-wait", "--no-qr")
    assert r.returncode == 0, r.stdout + r.stderr
    m = re.search(r"code ([0-9A-Z]{8}-[0-9A-Z]{5}-[0-9A-Z]{5})", r.stdout)
    assert m, r.stdout

    cfg = {
        "base": dashboard["base"], "host": PUBLIC_HOST, "origin": ORIGIN, "code": m.group(1),
        "llm": stub_llm.base_url, "cli": [str(HERMES_PY), str(BOOT)], "cwd": str(AGENT_DIR), "env": _env(e2e_home),
    }
    cfg_file = tmp_path / "approvals-e2e.json"
    cfg_file.write_text(json.dumps(cfg), encoding="utf-8")
    cfg_file.chmod(0o600)
    proc = subprocess.run([node, "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
                           "--import", str(HARNESS / "hook.mjs"), str(HARNESS / "approvals.mjs"), str(cfg_file)],
                          cwd=str(REPO), capture_output=True, text=True, timeout=420)
    out = proc.stdout + proc.stderr
    sys.stdout.write(out)
    if proc.returncode != 0:
        log = e2e_home / "dashboard.log"
        tools = sorted({t.get("function", {}).get("name", "") for q in stub_llm.requests for t in q.get("tools") or []})
        sys.stdout.write(f"\n--- stub saw {len(stub_llm.requests)} requests; tools offered: {tools}\n")
        for q in stub_llm.requests[-8:]:
            sys.stdout.write("  " + json.dumps([(m.get("role"), str(m.get("content"))[:120]) for m in q.get("messages", [])[-3:]]) + "\n")
        sys.stdout.write("\n--- dashboard.log tail ---\n" + (log.read_text(errors="replace")[-6000:] if log.exists() else ""))
    assert proc.returncode == 0 and "APPROVALS E2E PASSED" in proc.stdout, out[-8000:]
    assert "FAIL " not in proc.stdout, out[-8000:]
