"""A8 (PRD S9): the briefs feed (AC-53 to AC-55), its CLI, agent tool and routes, and
``hermes hq metrics`` (M-1 to M-3, M-7 hand-off) against a real Kanban board."""
from __future__ import annotations

import io
import json

import pytest
from hqclient import DeviceClient
from test_cli import run
from test_routes import ORIGIN, _pair_over_http, app, bearer, http  # noqa: F401  (fixtures)

from hermes_hq_connector import briefs as B
from hermes_hq_connector.briefs import BriefError, BriefLog, decision_refs

H = "/api/plugins/hq"
BODY = "# Daily brief\n\n- PR #18 is green\n\nhq-decision:kanban:muchiround:t_1234\n\n| a | b |\n|---|---|\n| 1 | 2 |\n"


def _events(store, kind):
    with store._conn() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM push_events WHERE kind = ?", (kind,)).fetchall()]


# ---- model ---------------------------------------------------------------------------------------

def test_publish_validates_and_wakes_the_phone_without_content(store):
    log = BriefLog(store)
    b = log.publish(kind="daily", title="  Daily   brief  ", body=BODY.replace("\n", "\r\n") + "\x00", profile="nick")
    assert b.title == "Daily brief" and "\r" not in b.body and "\x00" not in b.body and b.profile == "nick"
    assert B.BRIEF_ID_RE.match(b.id) and b.summary()["decisions"] == 1
    assert log.get(b.id).body == b.body and log.count() == 1
    (ev,) = _events(store, "brief")
    # R4: the outbox row is the brief id and the channel; no title, no body.
    assert ev["channel"] == "hq.briefs" and ev["ref_id"] == b.id and ev["ref_type"] == "none" and ev["priority"] == 0
    assert "Daily" not in json.dumps(ev)
    for bad, code in ((dict(kind="monthly"), "bad_kind"), (dict(title=""), "title_required"),
                      (dict(title="x" * 121), "title_too_long"), (dict(title="a\u202eb"), "bad_title"),
                      (dict(body="  \n"), "body_required"), (dict(body="x" * (B.MAX_BODY_BYTES + 1)), "body_too_large")):
        args = {"kind": "daily", "title": "t", "body": "b", **bad}
        with pytest.raises(BriefError) as e:
            log.publish(**args)
        assert e.value.code == code


def test_feed_keeps_the_newest_and_lists_at_most_30(store, monkeypatch):
    monkeypatch.setattr(B, "KEEP", 5)
    log = BriefLog(store)
    ids = [log.publish(kind="weekly", title=f"w{i}", body="x", now=1000 + i).id for i in range(8)]
    assert log.count() == 5 and [b.id for b in log.list()] == list(reversed(ids[3:]))
    assert log.get(ids[0]) is None and log.get("../etc") is None
    assert len(log.list(limit=999)) == 5 and len(log.list(limit=0)) == 1


def test_decision_refs_are_deduped_in_order():
    assert decision_refs("hq-decision:req:abc\nx hq-decision:ask:ask_1 hq-decision:req:abc") == ["req:abc", "ask:ask_1"]
    assert decision_refs("hq-decision:<bad>") == []


# ---- CLI and agent tool --------------------------------------------------------------------------

def test_cli_publish_and_list(store, tmp_path):
    f = tmp_path / "brief.md"
    f.write_text(BODY, encoding="utf-8")
    rc, out = run(["brief", "publish", str(f), "--kind", "daily", "--title", "Daily 30 Oct"], store=store)
    assert rc == 0 and "published brf_" in out and "1 decision chips" in out
    rc, out = run(["brief", "publish", str(f), "--kind", "weekly", "--title", "W44", "--json"], store=store)
    assert rc == 0 and json.loads(out)["kind"] == "weekly"
    rc, out = run(["brief", "list"], store=store)
    assert rc == 0 and out.index("W44") < out.index("Daily 30 Oct")
    rc, out = run(["brief", "publish", str(tmp_path / "nope.md"), "--kind", "daily", "--title", "x"], store=store)
    assert rc == 1 and "file_not_found" in out
    (tmp_path / "bin.md").write_bytes(b"\xff\xfe")
    rc, out = run(["brief", "publish", str(tmp_path / "bin.md"), "--kind", "daily", "--title", "x"], store=store)
    assert rc == 1 and "not_utf8" in out


def test_cli_publish_from_stdin(store):
    import argparse

    from hermes_hq_connector import cli
    parser = argparse.ArgumentParser(prog="hermes hq")
    cli.setup_parser(parser)
    args = parser.parse_args(["brief", "publish", "-", "--kind", "daily", "--title", "stdin"])
    out = io.StringIO()
    assert cli.handle(args, out=out, store=store, stdin=io.StringIO("# hi\n")) == 0
    assert BriefLog(store).list()[0].body == "# hi\n"


def test_agent_tool_publishes_and_reports_errors(store):
    from hermes_hq_connector.tools import BRIEF_PUBLISH_SCHEMA, make_brief_publish
    tool = make_brief_publish(lambda: store, enabled=lambda: True)
    ok = json.loads(tool({"title": "From the agent", "kind": "daily", "markdown": BODY}))
    assert ok["ok"] and ok["brief"]["decisions"] == 1
    assert json.loads(tool({"title": "x", "kind": "daily", "markdown": 5})) == {"ok": False, "error": "bad_body"}
    assert json.loads(tool({})) == {"ok": False, "error": "bad_kind"}
    assert BRIEF_PUBLISH_SCHEMA["parameters"]["required"] == ["title", "kind", "markdown"]


def _opt_in(home, profile, value="true"):
    target = home if profile == "default" else home / "profiles" / profile
    target.mkdir(parents=True, exist_ok=True)
    cfg = target / "config.yaml"
    old = cfg.read_text(encoding="utf-8") if cfg.exists() else ""
    if "hq:" in old:
        cfg.write_text(old.replace("hq:\n", f"hq:\n  brief_tool: {value}\n", 1), encoding="utf-8")
    else:
        cfg.write_text(old + f"hq:\n  brief_tool: {value}\n", encoding="utf-8")


def test_agent_tool_is_opt_in_per_profile(store, hermes_home, monkeypatch):
    """Anton A8 N-7: off unless the profile's own config says hq.brief_tool: true."""
    from hermes_hq_connector.tools import make_brief_publish, tool_enabled
    args = {"title": "t", "kind": "daily", "markdown": "x"}
    tool = make_brief_publish(lambda: store)
    # default profile (HERMES_HOME = the root): no opt-in in the root config yet
    assert tool_enabled() is False
    assert json.loads(tool(args)) == {"ok": False, "error": "hq_tool_disabled"}
    assert BriefLog(store).count() == 0
    _opt_in(hermes_home, "default", "'true'")  # a string "true" is not a YAML true
    assert tool_enabled() is False
    write_back = (hermes_home / "config.yaml").read_text(encoding="utf-8").replace("brief_tool: 'true'", "brief_tool: true")
    (hermes_home / "config.yaml").write_text(write_back, encoding="utf-8")
    assert tool_enabled() is True and json.loads(tool(args))["ok"] is True
    # a named profile reads its own config, not the root's
    (hermes_home / "profiles" / "nick").mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(hermes_home / "profiles" / "nick"))
    assert tool_enabled() is False and json.loads(tool(args))["error"] == "hq_tool_disabled"
    _opt_in(hermes_home, "nick")
    assert tool_enabled() is True and tool_enabled("linus") is False
    assert json.loads(tool(args))["ok"] is True
    assert [b.profile for b in BriefLog(store).list()] == ["nick", "default"]


def test_agent_tool_is_rate_limited_per_profile(store):
    """Anton A8 N-7: 10 per profile per rolling hour, durable in hq.db; the CLI path is not limited."""
    log = BriefLog(store)
    for i in range(B.TOOL_LIMIT_PER_HOUR):
        log.publish(kind="daily", title=f"t{i}", body="x", profile="nick", now=10_000 + i, hourly_limit=10)
    with pytest.raises(BriefError) as e:
        log.publish(kind="daily", title="over", body="x", profile="nick", now=10_100, hourly_limit=10)
    assert e.value.code == "rate_limited" and e.value.status == 429
    assert log.count() == 10  # the refused brief was not written, and no push was queued
    assert len(_events(store, "brief")) == 10
    # another profile has its own budget, and the CLI (no limit) still publishes
    log.publish(kind="daily", title="other", body="x", profile="linus", now=10_100, hourly_limit=10)
    log.publish(kind="daily", title="cli", body="x", profile="nick", now=10_100)
    # an hour after the first publish, one slot frees up
    log.publish(kind="daily", title="later", body="x", profile="nick", now=10_000 + B.RATE_WINDOW_S, hourly_limit=10)
    with pytest.raises(BriefError):
        log.publish(kind="daily", title="again", body="x", profile="nick", now=10_000 + B.RATE_WINDOW_S, hourly_limit=10)
    with store._conn() as conn:  # the ledger prunes itself to the window
        assert conn.execute("SELECT MIN(at) FROM brief_tool_publishes").fetchone()[0] > 10_000


def test_agent_tool_reports_the_limit(store):
    from hermes_hq_connector.tools import make_brief_publish
    tool = make_brief_publish(lambda: store, enabled=lambda: True)
    args = {"title": "t", "kind": "weekly", "markdown": "x"}
    for _ in range(B.TOOL_LIMIT_PER_HOUR):
        assert json.loads(tool(args))["ok"] is True
    assert json.loads(tool(args)) == {"ok": False, "error": "rate_limited", "limit_per_hour": 10}


def test_plugin_registers_the_tool(hermes_home):
    import hermes_hq_connector as core
    from hermes_hq_connector.tools import tool_enabled

    class Ctx:
        def __init__(self):
            self.tools = []

        def register_tool(self, **kw):
            self.tools.append(kw)

    ctx = Ctx()
    core._register_tools(ctx, None)
    by_name = {t["name"]: t for t in ctx.tools}
    # hq_chart (chat artifacts v1) is display-only and always offered; the brief tool is opt-in.
    assert set(by_name) == {"hq_brief_publish", "hq_chart"}
    t = by_name["hq_brief_publish"]
    assert t["toolset"] == "hq" and callable(t["handler"])
    # N-7: hidden unless the profile opted in
    assert t["check_fn"] is tool_enabled and t["check_fn"]() is False


# ---- routes --------------------------------------------------------------------------------------

@pytest.fixture
def phone(http):  # noqa: F811
    c = DeviceClient(ORIGIN)
    _pair_over_http(http, c)
    return c


def test_routes_list_detail_and_capabilities(http, phone, store):  # noqa: F811
    caps = http.get(f"{H}/capabilities", headers=bearer(phone.device_token())).json()
    assert caps["features"]["briefs"] == 0
    b = BriefLog(store).publish(kind="daily", title="Daily", body=BODY)
    r = http.get(f"{H}/briefs", headers=bearer(phone.device_token()))
    assert r.status_code == 200, r.text
    data = r.json()
    assert data["count"] == 1 and data["briefs"][0]["id"] == b.id and "body" not in data["briefs"][0]
    r = http.get(f"{H}/briefs/{b.id}", headers=bearer(phone.device_token()))
    assert r.status_code == 200 and r.json()["body"] == BODY
    for bad in ("brf_doesnotexist_00000000", "x"):
        r = http.get(f"{H}/briefs/{bad}", headers=bearer(phone.device_token()))
        assert r.status_code == 404 and r.json() == {"error": "unknown_brief"}
    assert http.get(f"{H}/briefs").status_code == 401
    caps = http.get(f"{H}/capabilities", headers=bearer(phone.device_token())).json()
    assert caps["features"]["briefs"] == 1
    # The push for it resolves to the brief, as info (nothing to answer).
    (ev,) = _events(store, "brief")
    e = http.get(f"{H}/events/{ev['id']}", headers=bearer(phone.device_token())).json()
    assert e["kind"] == "brief" and e["target"] == {"type": "brief", "brief_id": b.id} and e["state"] == "info"


def test_brief_routes_are_read_only(http, phone, store):  # noqa: F811
    r = http.post(f"{H}/briefs", headers=bearer(phone.device_token()), json={"title": "x", "kind": "daily", "body": "y"})
    assert r.status_code in (404, 405) and BriefLog(store).count() == 0


# ---- metrics -------------------------------------------------------------------------------------

def test_metrics_from_a_real_board(store, kanban):
    import time

    from hermes_cli import kanban_db as kb

    from hermes_hq_connector import cli_metrics
    old = kb.create_task(kanban, title="old", assignee="meredith")
    fresh = kb.create_task(kanban, title="fresh", assignee="linus")
    answered = kb.create_task(kanban, title="answered", assignee="nick")
    other = kb.create_task(kanban, title="transient", assignee="nick")
    for t in (old, fresh, answered):
        assert kb.block_task(kanban, t, reason="Pick A or B", kind="needs_input")
    assert kb.block_task(kanban, other, reason="flaky", kind="transient")
    now = int(time.time())
    # Age the "old" block by 8 days (test board only).
    kanban.execute("UPDATE task_events SET created_at = ? WHERE task_id = ? AND kind = 'blocked'", (now - 8 * 86400, old))
    kanban.commit()
    kb.add_comment(kanban, answered, "hq", "Decision via HQ (Kuda S26, 2026-10-30 07:05:09Z): A")
    kb.unblock_task(kanban, answered)
    kb.unblock_task(kanban, other)
    m = cli_metrics.compute(store, now=now + 5, boards=["default"])
    assert m["M-1"]["open_needs_input"] == 2 and m["M-1"]["open_over_7d"] == 1
    assert m["M-2"]["answered"] == 1 and m["M-2"]["within_24h_pct"] == 100.0
    assert m["M-3"]["needs_input_answered"] == 1 and m["M-3"]["needs_input_via_hq"] == 1
    assert m["M-3"]["needs_input_share_pct"] == 100.0
    assert "human-reported" in m["M-4"]["source"] and m["M-7"]["handoff_events"] == 0
    rc, out = run(["metrics"], store=store)
    assert rc == 0 and "M-1" in out and "M-11" in out and "Pick A or B" not in out
    rc, out = run(["metrics", "--json"], store=store)
    assert rc == 0 and json.loads(out)["window_days"] == 7
