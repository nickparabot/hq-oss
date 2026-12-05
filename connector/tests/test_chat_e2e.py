"""End-to-end: the HQ app's chat stack against a real ``hermes dashboard`` with a stub model.

The app's own TypeScript (src/chat: BackendConnection over the vendored gateway client,
ChatSession, the transcript reducer, api.ts) runs in Node through connector/tests/app-client/
chat.mjs. The dashboard's model is a loopback OpenAI stub (stub_llm.py), so every turn goes
through the real agent loop and gateway with no provider key:

pair + confirm -> ws-ticket -> gateway.ready -> create on first send -> streamed reply -> tool card
-> steer while running -> Stop -> "Stopped" -> client queue drains as the next turn -> socket
dropped mid-turn -> reconnect replay with no lost/duplicated deltas -> rename (+ conflict) ->
branch -> archive/unarchive -> resume from the stored id.

Own throwaway HERMES_HOME (never ~/.hermes); same dashboard fixture as test_e2e_dashboard.py.
"""
from __future__ import annotations

import json
import re
import shutil
import sys

import pytest
from conftest import LIVE_HERMES, ORIGIN, PLUGIN_DIR
from stub_llm import MODEL_ID, StubLLM
from test_app_client_e2e import HARNESS, REPO, _node
from test_e2e_dashboard import AGENT_DIR, BOOT, HERMES_PY, PUBLIC_HOST, _env, dashboard, hermes  # noqa: F401

pytestmark = pytest.mark.e2e


@pytest.fixture(scope="module")
def stub_llm():
    with StubLLM() as srv:
        yield srv


@pytest.fixture(scope="module")
def e2e_home(tmp_path_factory, stub_llm):
    """Overrides the dashboard fixture's home: the plugin plus a model routed to the stub."""
    from hermes_cli.observability.shared_metrics_consent import OFFER_VERSION
    home = tmp_path_factory.mktemp("chat-e2e") / "home"
    assert LIVE_HERMES not in home.resolve().parents and home.resolve() != LIVE_HERMES
    home.mkdir(parents=True)
    (home / "config.yaml").write_text(f"""\
model:
  provider: custom
  base_url: {stub_llm.base_url}
  default: {MODEL_ID}
  context_length: 128000
agent:
  api_max_retries: 1
telemetry:
  shared_metrics:
    enabled: false
    send: false
    offer_version: {OFFER_VERSION}
hq:
  public_origin: {ORIGIN}
  deployment: managed
voice:
  client_direct: false
dashboard:
  public_url: https://{PUBLIC_HOST}
plugins:
  enabled: [hq]
""", encoding="utf-8")
    (home / ".env").write_text("OPENAI_API_KEY=sk-stub-e2e\n", encoding="utf-8")
    shutil.copytree(PLUGIN_DIR, home / "plugins" / "hq", ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    return home


def test_app_chat_stack_against_a_real_dashboard(e2e_home, dashboard, stub_llm, tmp_path):  # noqa: F811
    node = _node()
    r = hermes(e2e_home, "hq", "pair", "--label", "chat e2e", "--no-wait", "--no-qr")
    assert r.returncode == 0, r.stdout + r.stderr
    m = re.search(r"code ([0-9A-Z]{8}-[0-9A-Z]{5}-[0-9A-Z]{5})", r.stdout)
    assert m, r.stdout

    cfg = {
        "base": dashboard["base"], "host": PUBLIC_HOST, "origin": ORIGIN, "code": m.group(1),
        "llm": stub_llm.base_url, "cli": [str(HERMES_PY), str(BOOT)], "cwd": str(AGENT_DIR), "env": _env(e2e_home),
    }
    cfg_file = tmp_path / "chat-e2e.json"
    cfg_file.write_text(json.dumps(cfg), encoding="utf-8")
    cfg_file.chmod(0o600)
    proc = subprocess_run(node, cfg_file)
    out = proc.stdout + proc.stderr
    sys.stdout.write(out)
    if proc.returncode != 0:
        log = (e2e_home / "dashboard.log")
        tools = sorted({t.get("function", {}).get("name", "") for q in stub_llm.requests for t in q.get("tools") or []})
        sys.stdout.write(f"\n--- stub saw {len(stub_llm.requests)} requests; tools offered: {tools}\n")
        for q in stub_llm.requests[-6:]:
            sys.stdout.write("  " + json.dumps([(m.get("role"), str(m.get("content"))[:80]) for m in q.get("messages", [])[-3:]]) + "\n")
        sys.stdout.write("\n--- dashboard.log tail ---\n" + (log.read_text(errors="replace")[-6000:] if log.exists() else ""))
    assert proc.returncode == 0 and "CHAT E2E PASSED" in proc.stdout, out[-8000:]
    assert "FAIL " not in proc.stdout, out[-8000:]
    assert stub_llm.requests, "no turn reached the stub model"


def subprocess_run(node, cfg_file):
    import subprocess
    return subprocess.run([node, "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
                           "--import", str(HARNESS / "hook.mjs"), str(HARNESS / "chat.mjs"), str(cfg_file)],
                          cwd=str(REPO), capture_output=True, text=True, timeout=420)
