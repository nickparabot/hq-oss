"""BYO slice 2: ``hermes hq doctor`` BYO checks, ``doctor --edge`` and the pairing gates.

Ids are the BYO security baseline's (security/deliverables/2026-11-03-hq-byo-baseline.md):
BYO-n MUST, BYO-Sn SHOULD, E-n edge rows. The edge tests run against a private Caddy using the
REAL ``dev-backend/00-hq-allowlist.caddy`` (tests/edge_harness.py), over TLS from Caddy's own
local CA, with HTTP/1.1 on every WebSocket row.
"""
from __future__ import annotations

import argparse
import io
import json
import os
import re
import shutil
import stat
import subprocess
import time
from pathlib import Path

import pytest
from conftest import write_config
from edge_harness import ALLOWLIST, Edge

from hermes_hq_connector import byo, cli, edge_probe
from hermes_hq_connector.config import config_findings, load_settings
from hermes_hq_connector.constants import DEVICE_HEADER_B64, PAIR_HEADER_B64

EDGE_PY = Path(edge_probe.__file__)
SECRET = "sk-byo...3301"
CORE = [f"E-{i}" for i in range(1, 34)]
ALL_IDS = [f"E-{i}" for i in range(1, 37)]

needs_caddy = pytest.mark.skipif(shutil.which("caddy") is None, reason="caddy not on PATH (needed for the mock edge)")


@pytest.fixture(scope="module")
def edge(tmp_path_factory):
    if shutil.which("caddy") is None:
        pytest.skip("caddy not on PATH")
    e = Edge(tmp_path_factory.mktemp("edge")).start()
    yield e
    e.stop()


def probe(edge, host, **kw):
    kw.setdefault("timeout", 5)
    return edge_probe.run_probe(edge.origin(host), connect_to=["127.0.0.1"], ctx=edge.ctx(), **kw)


def ids(rep, status):
    return [r.id for r in rep.rows if r.status == status]


def by_id(rep, rid):
    return next(r for r in rep.rows if r.id == rid)


def selfhosted_config(home: Path, origin: str, extra: str = "") -> None:
    write_config(home, f"""\
hq:
  public_origin: {origin}
  deployment: selfhosted
  require_confirmation: true
voice:
  client_direct: false
dashboard:
  public_url: https://ai.test
plugins:
  enabled: [hq]
model:
  api_key: {SECRET}
{extra}""")


def run(argv, *, store=None):
    parser = argparse.ArgumentParser(prog="hermes hq")
    cli.setup_parser(parser)
    args = parser.parse_args(argv)
    out = io.StringIO()
    rc = cli.handle(args, out=out, inp=lambda _p: "", store=store, sleep=lambda s: time.sleep(0.01))
    return rc, out.getvalue()


@pytest.fixture
def tty(monkeypatch):
    """A human at a real terminal (BYO-12 passes)."""
    monkeypatch.setattr(byo, "_isatty", lambda _s: True)
    monkeypatch.delenv("HERMES_KANBAN_TASK", raising=False)


# ---- E-rows against the mock edge (BYO-15) -------------------------------------------------------

@needs_caddy
def test_real_allowlist_passes_every_core_row(edge):
    """BYO-15: the real allowlist passes E-1..E-33; on the host the outside rows are skipped (WARN)."""
    rep = probe(edge, "hq.test")
    assert [r.id for r in rep.rows] == ALL_IDS
    assert ids(rep, "pass") == CORE and ids(rep, "skip") == ["E-34", "E-35", "E-36"]
    assert rep.core_passed and rep.passed and not rep.outside_ran
    assert rep.on_host and rep.loopback and any("loopback" in n for n in rep.notes)
    text = "\n".join(edge_probe.format_report(rep))
    assert "RESULT: 33 passed, 0 failed, 3 skipped" in text and "WARN  the outside-only rows" in text
    assert "not a penetration test" in text


@needs_caddy
def test_ws_rows_are_http11_and_routed_ws_reaches_the_backend(edge):
    """Probe rule 2.2: HTTP/1.1 on every WS row. E-28/E-29 (403 from the backend) prove the pin works."""
    ctx = edge_probe.tls_context()
    import socket
    with socket.create_connection(("127.0.0.1", edge.port)) as raw:
        with edge.ctx().wrap_socket(raw, server_hostname="hq.test") as s:
            assert s.selected_alpn_protocol() == "http/1.1"
    assert ctx.verify_mode.name == "CERT_REQUIRED" and ctx.check_hostname
    rep = probe(edge, "hq.test")
    assert by_id(rep, "E-28").status == "pass" and by_id(rep, "E-29").status == "pass"
    assert by_id(rep, "E-10").status == "pass" and by_id(rep, "E-20").status == "pass"


@needs_caddy
def test_passthrough_proxy_fails_the_deny_rows(edge):
    rep = probe(edge, "open.test")
    assert not rep.passed
    deny = [f"E-{i}" for i in range(1, 11)]
    assert set(deny) <= set(ids(rep, "fail"))
    assert by_id(rep, "E-1").hint == edge_probe.H_PASSTHROUGH
    assert by_id(rep, "E-17").hint == edge_probe.H_URL_CREDS
    assert by_id(rep, "E-30").hint == edge_probe.H_BODY_CAP
    assert by_id(rep, "E-31").status == "fail"  # Server / Set-Cookie leak through, no hq_headers


@needs_caddy
def test_catch_all_404_fails_the_positive_rows(edge):
    """Baseline 2.1 item 3: "all 404" is not enough; the positive rows tell allowlist from nothing."""
    rep = probe(edge, "deny.test")
    assert not rep.passed
    for rid in ("E-25", "E-26", "E-27", "E-28", "E-29", "E-33"):
        assert by_id(rep, rid).status == "fail", rid
    assert all(by_id(rep, f"E-{i}").status == "pass" for i in range(1, 11))
    assert by_id(rep, "E-25").hint == edge_probe.H_REFUSING
    assert by_id(rep, "E-28").hint == edge_probe.H_WS
    assert by_id(rep, "E-33").hint == edge_probe.H_OLD


@needs_caddy
def test_pre_v15_allowlist_fails_the_canaries(edge):
    """SA-9 canaries: an allowlist without @raw_path_bad and section 2f fails E-21, E-22, E-33."""
    rep = probe(edge, "old.test")
    failed = ids(rep, "fail")
    assert {"E-21", "E-22", "E-33"} <= set(failed)
    assert set(failed) <= {"E-21", "E-22", "E-24", "E-33"}
    assert by_id(rep, "E-21").hint == edge_probe.H_OLD_CANON and by_id(rep, "E-33").hint == edge_probe.H_OLD


@needs_caddy
def test_missing_host_rewrite_is_named(edge):
    rep = probe(edge, "nohost.test")
    e26 = by_id(rep, "E-26")
    assert e26.status == "fail" and "got 400" in e26.detail and e26.hint == edge_probe.H_HOST


@needs_caddy
def test_basic_auth_layer_is_caught_by_e32(edge):
    """SA-2: basic_auth on the HQ host. Its 401 even looks like the backend's on E-25..E-27; E-32 catches it."""
    rep = probe(edge, "basic.test")
    assert by_id(rep, "E-32").status == "fail" and by_id(rep, "E-32").hint == edge_probe.H_AUTH_LAYER
    assert by_id(rep, "E-25").status == "pass"  # why E-32 has to exist
    assert not rep.passed


@needs_caddy
def test_untrusted_certificate_fails_closed(edge):
    """Probe rule 2.2: TLS verified with system CAs, never -k. Caddy's local CA is not trusted."""
    rep = edge_probe.run_probe(edge.origin("hq.test"), connect_to=["127.0.0.1"], timeout=5)
    assert not rep.passed and rep.fatal.startswith("TLS")
    assert all(r.status == "fail" for r in rep.rows if r.id in CORE)
    assert edge_probe.H_TLS in "\n".join(edge_probe.format_report(rep))


@needs_caddy
def test_output_never_carries_bodies_headers_or_credentials(edge):
    """Probe rule 2.2 / BYO-11: status and header NAMES only."""
    c = edge_probe.Creds.fresh()
    reps = [probe(edge, h, creds=c) for h in ("hq.test", "open.test", "basic.test")]
    text = "\n".join(line for r in reps for line in edge_probe.format_report(r))
    text += json.dumps([r.as_dict() for r in reps])
    for leak in (c.dev.split(" ")[1], c.pair.split(" ")[1], c.basic.split(" ")[1], c.ticket, "unauthorized",
                 "leak=1", "uvicorn", "127.0.0.1"):
        assert leak not in text, leak


@needs_caddy
def test_standalone_script_needs_no_hermes(edge, tmp_path):
    """F-3: the same probe runs from a laptop with a plain python3 and the stdlib (no Hermes import)."""
    py = shutil.which("python3")
    env = {"PATH": os.environ.get("PATH", ""), "SSL_CERT_FILE": str(edge.ca), "HOME": str(tmp_path)}
    r = subprocess.run([py, "-I", str(EDGE_PY), edge.origin("hq.test"), "--connect-to", "127.0.0.1"],
                       capture_output=True, text=True, env=env, timeout=120, cwd=tmp_path)
    assert r.returncode == 0, r.stdout + r.stderr
    assert "RESULT: 33 passed, 0 failed, 3 skipped" in r.stdout
    r = subprocess.run([py, "-I", str(EDGE_PY), edge.origin("deny.test"), "--connect-to", "127.0.0.1", "--json"],
                       capture_output=True, text=True, env=env, timeout=120, cwd=tmp_path)
    assert r.returncode == 1 and json.loads(r.stdout)["passed"] is False


# ---- probe logic without a network ---------------------------------------------------------------

def test_fake_credentials_have_the_shapes_the_allowlist_filters_on():
    c = edge_probe.Creds.fresh()
    assert edge_probe.DEVICE_HEADER == DEVICE_HEADER_B64 and edge_probe.PAIR_HEADER == PAIR_HEADER_B64
    allow = ALLOWLIST.read_text()
    dev_re = re.search(r'header_regexp dget Authorization "([^"]+)"', allow).group(1)
    pair_re = re.search(r'header_regexp pair Authorization "([^"]+)"', allow).group(1)
    assert re.match(dev_re, c.dev) and re.match(pair_re, c.pair)
    assert not re.match(dev_re, c.pair) and not re.match(dev_re, c.basic) and "." not in c.basic
    assert len(c.ticket) == 43 and edge_probe.Creds.fresh().dev != c.dev  # fresh per run


GOOD_HDRS = {"strict-transport-security": ["max-age=31536000"], "x-content-type-options": ["nosniff"],
             "cache-control": ["no-store"], "referrer-policy": ["no-referrer"]}


def fake_edge(monkeypatch, addrs, *, bad_addr=None, open_ports=(), http=None):
    """Replace the network: answer each row as the real edge would (in run_probe's call order),
    except on ``bad_addr``, which answers 200 to everything (a different server on IPv6, say)."""
    creds = edge_probe.Creds.fresh()
    rows = edge_probe.build_rows(creds)
    plan = [None] * len(addrs) + [r for r in rows for _ in addrs]  # preflight GET / per address first
    calls = iter(plan)

    def fake_send(method, path, headers, body, *, host, port, addr, ctx, timeout, upgrade=False):
        if port == 80:
            if http is None:
                raise edge_probe.ProbeError("connect", "refused")
            return http
        row = next(calls)
        assert row is None or (row.method, row.path) == (method, path)
        if addr == bad_addr:
            return edge_probe.Response(200, {}, 0)
        return edge_probe.Response(404 if row is None else row.expect, GOOD_HDRS, 0)

    monkeypatch.setattr(edge_probe, "send", fake_send)
    monkeypatch.setattr(edge_probe, "_tcp_open", lambda a, p, t: p in open_ports)
    return edge_probe.run_probe("https://hq.example.com", connect_to=addrs, creds=creds)


def test_every_row_runs_on_every_address_and_v6_only_failures_count(monkeypatch):
    """BYO-S8: AAAA present -> every row over IPv6 too; a v6-only failure fails the row."""
    v4, v6 = "192.0.2.10", "2001:db8::10"
    rep = fake_edge(monkeypatch, [v4], bad_addr=None)
    assert rep.passed
    rep = fake_edge(monkeypatch, [v4, v6], bad_addr=v6)
    assert not rep.on_host and rep.outside_ran and not rep.passed
    e1 = by_id(rep, "E-1")
    assert e1.status == "fail" and e1.detail.startswith(f"IPv6 {v6}") and v4 not in e1.detail
    assert any("every row runs against each" in n for n in rep.notes)
    assert {"E-34", "E-35", "E-36"} <= set(ids(rep, "pass"))


def _outside_probe(monkeypatch, *, open_ports=(), http=None):
    return fake_edge(monkeypatch, ["192.0.2.10"], open_ports=open_ports, http=http)


def test_outside_rows_pass_when_ports_are_closed(monkeypatch):
    rep = _outside_probe(monkeypatch)
    assert rep.passed and rep.outside_ran and ids(rep, "skip") == []


def test_outside_rows_fail_on_open_ports_and_block_the_pass(monkeypatch):
    """E-34/E-35 failing is an ERROR and blocks pairing (baseline 2.3)."""
    rep = _outside_probe(monkeypatch, open_ports=(9119, 2019))
    assert by_id(rep, "E-34").status == "fail" and "9119" in by_id(rep, "E-34").hint
    assert by_id(rep, "E-35").status == "fail"
    assert rep.core_passed and rep.outside_failed and not rep.passed


@pytest.mark.parametrize("status,loc,ok", [(308, "https://hq.example.com/api/plugins/hq/capabilities", True),
                                           (301, "https://hq.example.com/", True),
                                           (308, "https://evil.example/", False),
                                           (200, "", False), (401, "", False)])
def test_e36_cleartext(monkeypatch, status, loc, ok):
    rep = _outside_probe(monkeypatch, http=edge_probe.Response(status, {"location": [loc]} if loc else {}, 0))
    assert (by_id(rep, "E-36").status == "pass") is ok


def test_unresolvable_host_fails_with_a_dns_hint():
    rep = edge_probe.run_probe("https://nothing-here.invalid", timeout=2)
    assert not rep.passed and "does not resolve" in rep.fatal


@pytest.mark.parametrize("bad", ["http://hq.example.com", "https://hq.example.com/path", "hq.example.com",
                                 "https://user@hq.example.com", "https://hq.example.com/?q=1"])
def test_edge_flag_must_be_a_bare_https_origin(hermes_home, bad):
    rc, out = run(["doctor", "--edge", bad])
    assert rc == 2 and "--edge must" in out


# ---- doctor --edge -> record -> pair (BYO-4, BYO-14, BYO-12) -------------------------------------

@pytest.fixture
def edge_home(hermes_home, edge, monkeypatch):
    monkeypatch.setenv("SSL_CERT_FILE", str(edge.ca))  # the default context loads it; still verified
    selfhosted_config(hermes_home, edge.origin("hq.test"))
    return hermes_home


@needs_caddy
def test_doctor_edge_records_a_pass_and_unlocks_pairing(edge_home, edge, store, tty):
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 1 and "no passing edge check is recorded" in out and store.list_devices() == []
    rc, out = run(["doctor", "--edge", edge.origin("hq.test"), "--connect-to", "127.0.0.1"])
    assert rc == 0, out
    assert "PASS  E-33" in out and "SKIP  E-34" in out and "pairing unlocked" in out
    rec_path = edge_home / "hq" / "edge-check.json"
    assert stat.S_IMODE(rec_path.stat().st_mode) == 0o600
    rec_text = rec_path.read_text()
    rec = json.loads(rec_text)
    assert rec["passed"] is True and rec["origin"] == edge.origin("hq.test") and rec["outside_ran"] is False
    assert set(rec) == {"origin", "connector_version", "allowlist_sha256", "checked_at", "passed",
                        "origin_matches_config", "outside_ran", "probe_mode", "rows"}
    assert rec["probe_mode"] == "connect_to_loopback"  # Anton N4
    assert "WARN  The edge check that unlocked pairing did not go through the public edge: it ran with " \
        "--connect-to a loopback address" in out
    assert "N4" not in out  # no review ids in user-facing output
    assert "127.0.0.1" not in rec_text and "Bearer" not in rec_text  # no IPs, no credentials
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 0, out
    assert "warning: the outside-only edge rows" in out and "Or enter manually" in out
    assert "warning: the edge check that unlocked pairing did not go through the public edge" in out
    rc, out = run(["doctor"])
    assert "WARN  edge_probe_mode: the edge check that unlocked pairing" in out and "pairing_locked" not in out


@needs_caddy
def test_failed_edge_check_keeps_pairing_locked(edge_home, edge, store, tty):
    selfhosted_config(edge_home, edge.origin("deny.test"))
    rc, out = run(["doctor", "--edge", edge.origin("deny.test"), "--connect-to", "127.0.0.1"])
    assert rc == 1 and "FAIL  E-25" in out and "fix: " in out and "pairing stays locked" in out
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 1 and "did not pass" in out


@needs_caddy
def test_byo4_edge_origin_must_equal_public_origin(edge_home, edge, store, tty):
    """BYO-4: a pass for another hostname neither exits 0 nor unlocks pairing for this one."""
    selfhosted_config(edge_home, "https://hq.example.com")
    rc, out = run(["doctor", "--edge", edge.origin("hq.test"), "--connect-to", "127.0.0.1"])
    assert rc == 1 and "FAIL  BYO-4" in out
    assert json.loads((edge_home / "hq" / "edge-check.json").read_text())["passed"] is False
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 1 and "different hostname" in out


@needs_caddy
def test_doctor_edge_json(edge_home, edge):
    rc, out = run(["doctor", "--edge", edge.origin("hq.test"), "--connect-to", "127.0.0.1", "--json"])
    doc = json.loads(out)
    assert rc == 0 and doc["ok"] and doc["passed"] and doc["public_origin_matches"] is True
    assert [r["id"] for r in doc["rows"]] == ALL_IDS


def _record(home: Path, **over):
    from hermes_hq_connector.constants import CONNECTOR_VERSION
    rows = {i: "pass" for i in CORE}
    rows.update({"E-34": "skip", "E-35": "skip", "E-36": "skip"})
    rec = {"origin": "https://hq.example.com", "connector_version": CONNECTOR_VERSION,
           "allowlist_sha256": byo.kit_allowlist_sha(), "checked_at": int(time.time()), "passed": True,
           "origin_matches_config": True, "outside_ran": False, "probe_mode": "dns", "rows": rows}
    rec.update(over)
    path = home / "hq" / "edge-check.json"
    path.parent.mkdir(mode=0o700, exist_ok=True)
    path.write_text(json.dumps(rec))
    path.chmod(0o600)
    return path


@pytest.mark.parametrize("over,why", [
    ({"checked_at": int(time.time()) - 8 * 24 * 3600}, "more than 7 days old"),
    ({"connector_version": "0.0.1"}, "changed since the last edge check"),
    ({"allowlist_sha256": "0" * 64}, "changed since the last edge check"),
    ({"passed": False}, "did not pass"),
    ({"rows": {"E-1": "fail"}}, "did not pass"),
    ({"origin": "https://other.example.com"}, "different hostname"),
    ({"rows": {**{i: "pass" for i in CORE}, "E-34": "fail"}}, "ports open from outside"),
    ({"checked_at": "yesterday"}, "no valid time"),
])
def test_pair_refuses_on_any_stale_or_failed_record(hermes_home, store, tty, over, why):
    """BYO-14 fails closed on every way the record can be wrong."""
    selfhosted_config(hermes_home, "https://hq.example.com")
    _record(hermes_home, **over)
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 1 and why in out and store.list_devices() == []


@pytest.mark.parametrize("mode, warned, how", [
    ("dns", False, ""),
    ("dns_loopback", True, "resolved to a loopback address"),
    ("connect_to", True, "bypasses DNS"),
    ("connect_to_loopback", True, "--connect-to a loopback address"),
    (None, True, "does not say how the edge was reached"),
])
def test_n4_probe_mode_is_surfaced_by_pair_and_doctor(hermes_home, store, tty, mode, warned, how):
    """Anton N4: a loopback or --connect-to pass still unlocks pairing (current behaviour, Anton's call)
    but pair and doctor both say so. A record without probe_mode (older connector) warns too."""
    selfhosted_config(hermes_home, "https://hq.example.com")
    rec = _record(hermes_home, probe_mode=mode)
    if mode is None:
        data = json.loads(rec.read_text())
        del data["probe_mode"]
        rec.write_text(json.dumps(data))
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 0 and "Or enter manually" in out, out  # still unlocks
    assert ("did not go through the public edge" in out) is warned and how in out
    rc, dout = run(["doctor"])
    assert ("WARN  edge_probe_mode:" in dout) is warned and how in dout
    rc, jout = run(["doctor", "--json"])
    codes = [f["code"] for f in json.loads(jout)["byo_findings"]]
    assert ("edge_probe_mode" in codes) is warned and "edge_outside_not_run" in codes


def test_n4_probe_mode_values():
    rep = edge_probe.ProbeReport(origin="https://h.test", host="h.test", port=443, addresses=[], on_host=False,
                                 loopback=False)
    assert rep.probe_mode == "dns"
    rep.loopback = True
    assert rep.probe_mode == "dns_loopback"
    rep.connect_to = True
    assert rep.probe_mode == "connect_to_loopback" and rep.as_dict()["probe_mode"] == "connect_to_loopback"
    rep.loopback = False
    assert rep.probe_mode == "connect_to"


def test_pair_refuses_a_record_with_loose_permissions_or_garbage(hermes_home, store, tty):
    selfhosted_config(hermes_home, "https://hq.example.com")
    path = _record(hermes_home)
    path.chmod(0o644)
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 1 and ("unsafe permissions" in out or "hq/edge-check.json is 0644" in out)
    path.chmod(0o600)
    path.write_text("{not json")
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 1 and "cannot be read" in out
    _record(hermes_home)
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 0, out


def test_pair_and_confirm_refuse_without_a_terminal(hermes_home, store, monkeypatch):
    """BYO-12: stdin and stdout must both be TTYs under selfhosted."""
    selfhosted_config(hermes_home, "https://hq.example.com")
    _record(hermes_home)
    monkeypatch.delenv("HERMES_KANBAN_TASK", raising=False)
    for stdin_tty, stdout_tty in ((False, False), (True, False), (False, True)):
        monkeypatch.setattr(byo, "_isatty", lambda s, a=stdin_tty, b=stdout_tty: a if s is byo.sys.stdin else b)
        rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
        assert rc == 1 and "needs a real terminal" in out and "Or enter manually" not in out
        rc, out = run(["devices", "confirm", "d_x"], store=store)
        assert rc == 1 and "needs a real terminal" in out
    assert store.list_devices() == []


def test_pair_refuses_inside_a_kanban_worker(hermes_home, store, tty, monkeypatch):
    selfhosted_config(hermes_home, "https://hq.example.com")
    _record(hermes_home)
    monkeypatch.setenv("HERMES_KANBAN_TASK", "t_123")
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 1 and "Kanban worker" in out
    rc, out = run(["devices", "confirm", "d_x"], store=store)
    assert rc == 1 and "Kanban worker" in out


def test_confirm_deny_stays_open_to_scripts(hermes_home, store, monkeypatch):
    """Denying can only take access away, so BYO-12 doesn't block it."""
    selfhosted_config(hermes_home, "https://hq.example.com")
    monkeypatch.setattr(byo, "_isatty", lambda _s: False)
    rc, out = run(["devices", "confirm", "d_unknown", "--deny"], store=store)
    assert "needs a real terminal" not in out and "unknown device" in out


def test_dogfood_pairing_is_unchanged(hermes_home, store, monkeypatch):
    """The gates are BYO-only: agentbox (dogfood) pairs without a TTY or an edge record, as before."""
    monkeypatch.setattr(byo, "_isatty", lambda _s: False)
    rc, out = run(["pair", "--no-wait", "--no-qr"], store=store)
    assert rc == 0 and "Or enter manually" in out


def test_pair_prompt_says_root_when_the_user_is_privileged(hermes_home, monkeypatch):
    """BYO-S4 on the pair prompt (baseline 5.7)."""
    selfhosted_config(hermes_home, "https://hq.example.com")
    monkeypatch.setattr(byo, "privileged_user", lambda: ["this user is in the docker group(s)"])
    assert cli._root_note() == " On this box, that includes root."
    monkeypatch.setattr(byo, "privileged_user", lambda: [])
    assert cli._root_note() == ""


# ---- local BYO checks ----------------------------------------------------------------------------

def test_doctor_output_unchanged_for_existing_callers(hermes_home):
    """Default doctor on a dogfood/managed config prints exactly what it printed before slice 2."""
    rc, out = run(["doctor"])
    assert rc == 0 and "BYO host checks" not in out and "Next:" not in out
    rc, out = run(["doctor", "--json"])
    assert "byo_findings" not in json.loads(out)


def test_selfhosted_doctor_adds_the_byo_section(hermes_home):
    selfhosted_config(hermes_home, "https://hq.example.com")
    rc, out = run(["doctor"])
    assert "BYO host checks" in out and "pairing_locked" in out
    assert "hermes hq doctor --edge https://hq.example.com" in out
    rc, out = run(["doctor", "--json"])
    assert any(f["code"] == "pairing_locked" for f in json.loads(out)["byo_findings"])


def test_byo9_devtoken_plugin_is_an_error(hermes_home):
    selfhosted_config(hermes_home, "https://hq.example.com")
    (hermes_home / "profiles" / "alice" / "plugins" / byo.DEVTOKEN_PLUGIN).mkdir(parents=True)
    write_config(hermes_home / "profiles" / "alice", "voice:\n  client_direct: false\n")
    f = [x for x in config_findings(load_settings()) if x.code == "devtoken_present"]
    assert f and f[0].level == "error" and "alice" in f[0].message and "BYO-9" in f[0].message
    rc, out = run(["doctor"])
    assert rc == 1 and "devtoken_present" in out


@pytest.mark.parametrize("how", ["enabled", "state"])
def test_byo9_devtoken_enabled_or_state_dir(hermes_home, how):
    extra = f"  - {byo.DEVTOKEN_PLUGIN}\n" if how == "enabled" else ""
    selfhosted_config(hermes_home, "https://hq.example.com")
    if extra:
        text = (hermes_home / "config.yaml").read_text().replace("enabled: [hq]", "enabled:\n  - hq\n" + extra)
        (hermes_home / "config.yaml").write_text(text)
    else:
        (hermes_home / byo.DEVTOKEN_STATE).mkdir()
    assert any(x.code == "devtoken_present" for x in config_findings(load_settings()))


def test_byo9_not_enforced_on_dogfood_but_shown_with_byo_flag(hermes_home):
    (hermes_home / "plugins" / byo.DEVTOKEN_PLUGIN).mkdir(parents=True)
    assert not any(x.code == "devtoken_present" for x in config_findings(load_settings()))
    rc, out = run(["doctor", "--byo"])
    assert rc == 1 and "devtoken_present" in out


def test_byo10_state_modes(hermes_home, store):
    selfhosted_config(hermes_home, "https://hq.example.com")
    store.list_devices()  # creates hq/ 0700 and hq.db 0600
    assert not any(x.code == "state_modes" for x in config_findings(load_settings()))
    os.chmod(hermes_home / "hq", 0o755)
    os.chmod(hermes_home / "hq" / "hq.db", 0o644)
    f = next(x for x in config_findings(load_settings()) if x.code == "state_modes")
    assert f.level == "error" and "hq/ is 0755" in f.message and "hq/hq.db is 0644" in f.message
    os.chmod(hermes_home / "hq", 0o700)
    os.chmod(hermes_home / "hq" / "hq.db", 0o600)


def _plugin_copy(home: Path) -> Path:
    dst = home / "plugins" / "hq"
    shutil.copytree(byo.Path(byo.__file__).resolve().parent.parent, dst,
                    ignore=shutil.ignore_patterns("__pycache__"))
    for p in [dst, *dst.rglob("*")]:
        p.chmod(0o755 if p.is_dir() else 0o644)
    return dst


def test_byo10_plugin_tree_must_not_be_writable_by_others(hermes_home):
    selfhosted_config(hermes_home, "https://hq.example.com")
    dst = _plugin_copy(hermes_home)
    assert not any(x.code == "plugin_modes" for x in config_findings(load_settings()))
    (dst / "hq_connector" / "provider.py").chmod(0o666)
    f = next(x for x in config_findings(load_settings()) if x.code == "plugin_modes")
    assert "plugins/hq/hq_connector/provider.py is group/other writable" in f.message and "BYO-10" in f.message
    (dst / "hq_connector" / "provider.py").chmod(0o644)
    (dst / "evil.py").symlink_to("/etc/hostname")
    assert any("symlink" in x.message for x in config_findings(load_settings()) if x.code == "plugin_modes")
    (dst / "evil.py").unlink()
    (hermes_home / "plugins").chmod(0o777)
    assert any("plugins is group/other writable" in x.message
               for x in config_findings(load_settings()) if x.code == "plugin_modes")
    (hermes_home / "plugins").chmod(0o755)


def test_byo10_group_write_only_for_a_private_group(hermes_home, monkeypatch):
    """Under umask 002 Python writes __pycache__ 0775 into the plugin: fine for a user-private group
    (no one else is in it), an error for any shared group, always an error for world-write."""
    selfhosted_config(hermes_home, "https://hq.example.com")
    dst = _plugin_copy(hermes_home)
    cache = dst / "hq_connector" / "__pycache__"
    cache.mkdir()
    (cache / "x.pyc").write_bytes(b"")
    cache.chmod(0o775)
    (cache / "x.pyc").chmod(0o664)
    monkeypatch.setattr(byo, "_private_group", lambda gid, uid: True)
    assert not any(x.code == "plugin_modes" for x in config_findings(load_settings()))
    monkeypatch.setattr(byo, "_private_group", lambda gid, uid: False)
    f = next(x for x in config_findings(load_settings()) if x.code == "plugin_modes")
    assert "__pycache__ is group/other writable" in f.message
    monkeypatch.setattr(byo, "_private_group", lambda gid, uid: True)
    (cache / "x.pyc").chmod(0o666)
    assert any(x.code == "plugin_modes" for x in config_findings(load_settings()))


def test_private_group_detection_is_real():
    import grp
    import pwd
    me = pwd.getpwuid(os.geteuid())
    g = grp.getgrgid(me.pw_gid)
    assert byo._private_group(me.pw_gid, os.geteuid()) is (g.gr_name == me.pw_name
                                                           and all(m == me.pw_name for m in g.gr_mem))
    assert byo._private_group(0, os.geteuid()) is (me.pw_name == "root")


def test_byo10_profile_plugin_copies_are_checked_too(hermes_home, monkeypatch):
    monkeypatch.setattr(byo, "_private_group", lambda gid, uid: False)
    selfhosted_config(hermes_home, "https://hq.example.com")
    write_config(hermes_home / "profiles" / "bob", "voice:\n  client_direct: false\n")
    dst = _plugin_copy(hermes_home / "profiles" / "bob")
    dst.chmod(0o775)
    f = next(x for x in config_findings(load_settings()) if x.code == "plugin_modes")
    assert "bob: plugins/hq is group/other writable" in f.message


def test_byo13_edge_file(hermes_home, tmp_path):
    good = tmp_path / "00-hq-allowlist.caddy"
    good.write_bytes(ALLOWLIST.read_bytes())
    rc, out = run(["doctor", "--edge-file", str(good)])
    assert rc == 0 and "edge_file_identical" in out
    good.write_bytes(ALLOWLIST.read_bytes().replace(b"respond 404", b"basic_auth", 1))
    rc, out = run(["doctor", "--edge-file", str(good)])
    assert rc == 1 and "edge_file_modified" in out and "BYO-13" in out
    rc, out = run(["doctor", "--edge-file", str(tmp_path / "missing.caddy")])
    assert rc == 1 and "edge_file_unreadable" in out


def test_should_checks_bind_api_server_relay(hermes_home):
    selfhosted_config(hermes_home, "https://hq.example.com",
                      "platforms:\n  api_server:\n    enabled: true\n    host: 0.0.0.0\n")
    f = {x.code: x for x in byo.should_findings(listening=lambda p: ["0.0.0.0"], in_container=lambda: False,
                                                 tcp_answers=lambda h, p: True)}
    assert f["dashboard_bind_public"].level == "warn"
    assert f["api_server_exposed"].level == "warn" and "BYO-S3" in f["api_server_exposed"].message
    assert "BYO-S5" in f["caddy_admin_tcp"].message
    assert f["relay_not_enrolled"].level == "info"
    f = {x.code: x for x in byo.should_findings(listening=lambda p: ["::"], in_container=lambda: True,
                                                 tcp_answers=lambda h, p: False)}
    assert "dashboard_bind_container" in f and "127.0.0.1:9119:9119" in f["dashboard_bind_container"].message
    assert "caddy_admin_tcp" not in f
    f = {x.code for x in byo.should_findings(listening=lambda p: ["127.0.0.1"], in_container=lambda: False,
                                             tcp_answers=lambda h, p: False)}
    assert not f & {"dashboard_bind_public", "dashboard_bind_container"}


def test_should_checks_plugin_enablement_per_profile(hermes_home):
    selfhosted_config(hermes_home, "https://hq.example.com")
    write_config(hermes_home / "profiles" / "carol", "voice:\n  client_direct: false\n")
    f = {x.code: x for x in byo.should_findings(listening=lambda p: [], tcp_answers=lambda h, p: False)}
    assert "carol" in f["plugin_not_enabled_profiles"].message and "plugin_not_enabled" not in f


def test_should_checks_old_relay_key(hermes_home):
    from hermes_hq_connector.relay_client import RelayCredentials, save_credentials
    save_credentials(RelayCredentials(url="https://relay.test", backend_id="b" * 22, backend_key="hqrk_" + "k" * 43,
                                      enrolled_at=int(time.time()) - 400 * 24 * 3600))
    f = {x.code for x in byo.should_findings(listening=lambda p: [], tcp_answers=lambda h, p: False)}
    assert "relay_key_old" in f


def test_doctor_never_prints_config_secrets(hermes_home, tmp_path):
    """BYO-11 over every new doctor output path."""
    selfhosted_config(hermes_home, "https://hq.example.com",
                      f"dashboard_extra:\n  password: {SECRET}\n")
    edge_file = tmp_path / "a.caddy"
    edge_file.write_text("x")
    outs = [run(argv)[1] for argv in (["doctor"], ["doctor", "--json"], ["doctor", "--byo"],
                                      ["doctor", "--edge-file", str(edge_file)],
                                      ["doctor", "--edge", "https://nothing-here.invalid"])]
    assert all(SECRET not in o for o in outs)


def test_setup_next_steps_point_at_the_edge_gate(hermes_home, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    rc, out = run(["setup", "--host", "hq.example.com"])
    assert rc == 0 and "hermes hq doctor --edge https://hq.example.com" in out
    assert "Pairing stays locked until that edge check passes" in out and "edge_probe.py" in out
