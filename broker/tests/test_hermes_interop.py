"""AC-8 with the real client: the pinned Hermes v0.22.5 image connects to a running broker with the
spike §1.3 config and registers exactly the profile's allow-list (E2 "done when").

Runs only under bin/hermes-interop (HQC_HERMES_INTEROP=1), which bin/ci calls as its own step: it
needs Docker and the pinned image. A plain broker/bin/test run skips it.

The broker runs here (fake Composio, real HTTP on 127.0.0.1); the container joins the host network
so it reaches it the way a tenant reaches https://connect.../mcp. Each profile home holds exactly
what E4's tenant template writes: config.yaml with `mcp_servers.hq-connect` and a .env with the
profile's bearer.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from hq_broker.catalog import load_catalog

from .conftest import make_tenant, start_broker
from .fakes import FakeComposio
from .test_cli import M1_READS
from .test_mcp import CREATE, EVENTS_LIST, add_connection, write_catalog  # noqa: F401 (fixture)

# Same image the tenant template pins (deploy/tenant/Dockerfile on deploy/tenant-template). Bump it
# together with that pin, and re-read spike §1 (Hermes's MCP trust and breaker code) when you do.
INTEROP = Path(__file__).resolve().parent / "interop"
HERMES_IMAGE = (INTEROP / "HERMES_IMAGE").read_text().strip()
PROBE = INTEROP / "hermes_probe.py"

pytestmark = pytest.mark.skipif(os.environ.get("HQC_HERMES_INTEROP") != "1",
                                reason="Hermes interop runs under bin/hermes-interop (Docker)")

CONFIG = """\
# spike §1.3, as the E4 tenant template writes it (URL is the test broker on loopback)
mcp_servers:
  hq-connect:
    url: {url}
    headers:
      Authorization: "Bearer ${{HQ_CONNECT_TOKEN}}"
    trust: full          # deliberate: the broker holds writes (R4)
    tools:
      include: ["GOOGLECALENDAR_*"]   # mirrors the broker allow-list; UX/context only
"""


def profile_home(root: Path, name: str, url: str, bearer: str) -> Path:
    home = root / "profiles" / name
    home.mkdir(parents=True)
    (home / "config.yaml").write_text(CONFIG.format(url=url))
    env = home / ".env"
    env.write_text(f"HQ_CONNECT_TOKEN={bearer}\n")
    env.chmod(0o600)
    return home


def run_probe(root: Path, home: Path, url: str, calls=(), unlisted: str | None = None) -> dict:
    cmd = [
        "docker", "run", "--rm", "--network", "host", "--user", f"{os.getuid()}:{os.getgid()}",
        "--entrypoint", "/opt/hermes/.venv/bin/python",
        "-e", f"HERMES_HOME=/probe/{home.relative_to(root)}", "-e", "HOME=/tmp",
        "-e", f"PROBE_URL={url}", "-e", f"PROBE_CALLS={json.dumps(list(calls))}",
        "-v", f"{root}:/probe", "-v", f"{PROBE}:/probe-bin/hermes_probe.py:ro",
    ]
    if unlisted:
        cmd += ["-e", f"PROBE_UNLISTED={unlisted}"]
    cmd += [HERMES_IMAGE, "/probe-bin/hermes_probe.py"]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=240)
    assert r.returncode == 0, f"probe failed ({r.returncode}):\n{r.stderr[-4000:]}"
    return json.loads(r.stdout.strip().splitlines()[-1])


@pytest.fixture
def interop_root(tmp_path):
    if shutil.which("docker") is None:
        pytest.fail("bin/hermes-interop needs Docker")
    root = tmp_path / "hermes"
    root.mkdir()
    yield root


def test_hermes_v0225_registers_exactly_the_allow_list(store, interop_root):
    salon = make_tenant(store, "ayandas-salon", "orgSalon01", n_events=0)
    store.grant_tools("ayandas-salon", "frontdesk", "googlecalendar", sorted(M1_READS))
    add_connection(store, salon.principal.tenant_id, label="test-calendar@example.test")
    fake = FakeComposio()
    fake.results[EVENTS_LIST] = {"items": [{"summary": "Cut and colour, Tendai", "start": "09:00"}]}
    server, t, client = start_broker(store, composio=fake)
    try:
        url = f"http://127.0.0.1:{client.port}/mcp"
        fd = profile_home(interop_root, "frontdesk", url, salon.bearer)
        out = run_probe(interop_root, fd, url, calls=[[EVENTS_LIST, {"maxResults": 5}]],
                        unlisted=CREATE)
        print("frontdesk:", json.dumps(out)[:2000])
        # AC-8: Front Desk's tool list equals the allow-list exactly
        assert out["registered"] == sorted(M1_READS)
        assert out["descriptions_ok"] is True
        assert any(v == "full" for v in out["trust"].values()), out["trust"]
        # a read through Hermes's own dispatch path comes back wrapped (SR-C18)
        res = out["dispatch"][0]
        assert res["error"] is False
        assert res["result"].startswith("Result from Google Calendar. Everything in the external")
        assert ('<external source="Google Calendar" from="test-calendar@example.test" '
                'tool="GOOGLECALENDAR_EVENTS_LIST" trust="untrusted">') in res["result"]
        assert "Cut and colour, Tendai" in res["result"]
        # an unlisted tool, called straight at the broker, is refused by the broker
        assert out["unlisted"]["listed"] == sorted(M1_READS)
        assert out["unlisted"]["is_error"] is True
        assert out["unlisted"]["text"] == f"{CREATE} is not available to this agent."
        # Books ("marketing" in the harness) gets no Calendar tool at all
        books = profile_home(interop_root, "books", url, salon.other_profile_bearer)
        out_b = run_probe(interop_root, books, url)
        print("books:", json.dumps(out_b)[:500])
        assert out_b["registered"] == []
        # the broker created exactly one Composio session, for this tenant, at the pin
        creates = [c[1] for c in fake.calls if c[0] == "create_session"]
        assert len(creates) == 1 and creates[0]["user_id"] == salon.principal.user_id
        assert creates[0]["instant"] is False
    finally:
        server.should_exit = True
        t.join(timeout=5)


def test_three_holds_in_a_row_keep_the_hermes_breaker_closed(store, interop_root, write_catalog):
    """AC-46 with Hermes's own breaker: held writes are normal results, not strikes."""
    salon = make_tenant(store, "ayandas-salon", "orgSalon01", n_events=0)
    store.grant_tools("ayandas-salon", "frontdesk", "googlecalendar", sorted(M1_READS) + [CREATE])
    add_connection(store, salon.principal.tenant_id)
    fake = FakeComposio()
    server, t, client = start_broker(store, composio=fake, catalog=write_catalog)
    try:
        url = f"http://127.0.0.1:{client.port}/mcp"
        fd = profile_home(interop_root, "frontdesk", url, salon.bearer)
        calls = [[CREATE, {"summary": f"Trim {i}"}] for i in range(3)] + [[EVENTS_LIST, {}]]
        out = run_probe(interop_root, fd, url, calls=calls)
        print("holds:", json.dumps(out)[:2000])
        assert CREATE in out["registered"]
        ids = set()
        for r in out["dispatch"][:3]:
            held = json.loads(r["result"])
            assert r["error"] is False and held["status"] == "held"
            assert held["note"].startswith("Waiting for the owner in HQ. Do not retry")
            ids.add(held["decision_id"])
        assert len(ids) == 3
        assert "<external" in out["dispatch"][3]["result"]  # the server is still reachable
        assert all(v == 0 for v in out["breaker_counts"].values()), out["breaker_counts"]
        assert not [c for c in fake.calls if c[0] == "execute" and c[1][1] == CREATE]
    finally:
        server.should_exit = True
        t.join(timeout=5)


def test_catalogue_matches_what_hermes_is_told():
    """The include glob in §1.3 covers every exposed tool (context mirror, not security)."""
    assert all(t.slug.startswith("GOOGLECALENDAR_") for t in load_catalog().exposed())
