"""C3 integrations and asks, unit level: settings, the read-only guards, gh through a real
subprocess (a fake ``gh`` executable), Coolify through a fake transport, and the ask lifecycle."""
from __future__ import annotations

import json
import sqlite3

import pytest
from integ_helpers import HEAD, gh_calls, install_fake_gh, integrations_config, set_gh_state, token_file

from hermes_hq_connector import integrations as I
from hermes_hq_connector.asks import AskError, AskLog, decision_comment
from hermes_hq_connector.config import root_config


@pytest.fixture
def gh_dir(tmp_path):
    return tmp_path / "ghbin"


@pytest.fixture
def on(hermes_home, gh_dir, tmp_path):
    gh = install_fake_gh(gh_dir)
    integrations_config(hermes_home, gh=gh, token=token_file(tmp_path / "secrets"))
    return I.load_integrations(root_config())


# ---- settings -----------------------------------------------------------------------------------

def test_off_by_default(hermes_home):
    s = I.load_integrations(root_config())
    assert not s.github_enabled and not s.deploy_enabled
    assert I.public_summary(s) == {"github": {"enabled": False, "repos": []},
                                   "deploy": {"enabled": False, "provider": None, "apps": []}, "read_only": True}


def test_enabled_and_public_summary_has_no_secrets(on, tmp_path):
    assert on.github_enabled and on.deploy_enabled and on.repos == ("example-org/hq",)
    summary = json.dumps(I.public_summary(on))
    for leak in ("coolify.test", "coolify-token", "DO-NOT-LEAK", str(tmp_path), "abc123def"):
        assert leak not in summary
    assert json.loads(summary)["deploy"]["apps"] == [{"name": "zim-platform", "environment": "production"}]


@pytest.mark.parametrize("mode", [0o640, 0o604, 0o644])
def test_token_file_must_be_0600(hermes_home, tmp_path, mode):
    tok = token_file(tmp_path)
    tok.chmod(mode)
    integrations_config(hermes_home, token=tok)
    s = I.load_integrations(root_config())
    assert not s.deploy_enabled
    assert any(f.code == "deploy_disabled" and "0600" in f.message for f in s.findings)


def test_bad_settings_turn_the_integration_off_not_the_connector(hermes_home, tmp_path):
    integrations_config(hermes_home, gh=tmp_path / "no-such-gh", repos=("example-org/hq", "not a repo"))
    s = I.load_integrations(root_config())
    assert not s.github_enabled
    codes = {f.code for f in s.findings}
    assert {"github_repo_invalid", "github_gh_missing"} <= codes
    assert all(f.level == "warn" for f in s.findings)


def test_deploy_base_url_must_be_https(hermes_home, tmp_path):
    integrations_config(hermes_home, token=token_file(tmp_path))
    cfg = root_config()
    cfg["hq"]["integrations"]["deploy"]["base_url"] = "http://coolify.test"
    assert not I.load_integrations(cfg).deploy_enabled


# ---- R6 guards ------------------------------------------------------------------------------------

@pytest.mark.parametrize("args", [["pr", "merge", "1"], ["api", "repos/x/y/pulls/1/merge", "-X", "PUT"],
                                  ["pr", "review", "1", "--approve"], ["pr", "close", "1"], ["pr", "edit", "1"],
                                  ["workflow", "run", "deploy"], ["pr"], []])
def test_gh_argv_refuses_anything_but_view_diff_list(args):
    with pytest.raises(I.ForbiddenCall):
        I.gh_argv("gh", args)


@pytest.mark.parametrize("path", ["/api/v1/deploy", "/api/v1/applications/abc123def/restart",
                                  "/api/v1/applications/abc123def/start", "/api/v1/applications/abc123def/stop",
                                  "/api/v1/applications/abc123def/envs", "/api/v1/deployments/abc123def",
                                  "/api/v1/applications/abc123def/../deploy", "/api/v1/applications"])
def test_coolify_path_allowlist_refuses_deploy_and_lifecycle_calls(path):
    with pytest.raises(I.ForbiddenCall):
        I.coolify_url("https://coolify.test", path)


# ---- GitHub through a real subprocess ---------------------------------------------------------

def test_pr_detail_through_gh(on, gh_dir):
    pr = I.GitHubReader(on).pr("example-org/hq", 12)
    assert pr["title"] == "R1: push relay service" and pr["head_sha"] == HEAD and pr["review_state"] == "REVIEW_REQUIRED"
    assert pr["checks"]["state"] == "failed" and (pr["checks"]["passed"], pr["checks"]["failed"], pr["checks"]["pending"]) == (1, 1, 1)
    assert pr["diff_stat"] == {"additions": 120, "deletions": 4, "changed_files": 3}
    assert [f["path"] for f in pr["files"]] == ["relay/server.py", "README.md"]
    assert pr["diff"]["shown"] == 200 and pr["diff"]["truncated"] is True and pr["diff"]["lines"][0] == "+line 0"
    assert pr["diff"]["full_url"] == "https://github.com/example-org/hq/pull/12/files"
    calls = gh_calls(gh_dir)
    assert [c[:2] for c in calls] == [["pr", "view"], ["pr", "diff"]]
    assert all("-R" in c and "example-org/hq" in c for c in calls)
    I.GitHubReader(on).pr("example-org/hq", 12)
    assert len(gh_calls(gh_dir)) == 2  # cached


def test_pr_reads_are_limited_to_allowlisted_repos(on, gh_dir):
    for repo in ("someone/else", "example-org/hq2", "example-org/hq;rm"):
        with pytest.raises(I.IntegrationError) as e:
            I.GitHubReader(on).pr(repo, 1)
        assert e.value.code == "repo_not_allowed"
    assert gh_calls(gh_dir) == []


def test_pr_list_and_gh_failure(on, gh_dir):
    assert [p["number"] for p in I.GitHubReader(on).list_prs("example-org/hq")] == [12]
    set_gh_state(gh_dir, fail=True)
    I.cache.clear()
    with pytest.raises(I.IntegrationError) as e:
        I.GitHubReader(on).pr("example-org/hq", 12)
    assert e.value.code == "github_error"


def test_head_sha_is_never_cached(on, gh_dir):
    r = I.GitHubReader(on)
    assert r.head_sha("example-org/hq", 12) == HEAD
    set_gh_state(gh_dir, head="c" * 40)
    assert r.head_sha("example-org/hq", 12) == "c" * 40


# ---- Coolify through a fake transport ----------------------------------------------------------

class FakeCoolify:
    def __init__(self):
        self.calls = []

    def __call__(self, url, headers, timeout):
        self.calls.append((url, dict(headers)))
        if url.endswith("/api/v1/applications/abc123def"):
            return 200, json.dumps({"status": "running:healthy", "git_commit_sha": "d" * 40, "git_branch": "main",
                                    "fqdn": "https://zim.example", "environment_variables": "SECRET=1"}).encode()
        if "/api/v1/deployments/applications/abc123def" in url:
            return 200, json.dumps([{"status": "finished", "commit": "d" * 40, "created_at": "2026-10-30T06:00:00Z",
                                     "finished_at": "2026-10-30T06:04:00Z", "logs": "secret log"}]).encode()
        return 404, b""


def test_deploy_status_reads_two_paths_and_returns_allowlisted_fields(on):
    fake = FakeCoolify()
    st = I.DeployReader(on, http_get=fake).status("zim-platform")
    assert st == {"app": "zim-platform", "environment": "production", "provider": "coolify", "state": "running",
                  "health": "healthy", "commit": "d" * 40, "branch": "main",
                  "deployments": [{"status": "finished", "commit": "d" * 40, "created_at": "2026-10-30T06:00:00Z",
                                   "finished_at": "2026-10-30T06:04:00Z"}]}
    assert [u for u, _ in fake.calls] == ["https://coolify.test/api/v1/applications/abc123def",
                                          "https://coolify.test/api/v1/deployments/applications/abc123def?skip=0&take=5"]
    assert fake.calls[0][1]["Authorization"] == "Bearer coolify-read-token-DO-NOT-LEAK"
    with pytest.raises(I.IntegrationError) as e:
        I.DeployReader(on, http_get=fake).status("other-app")
    assert e.value.code == "app_not_allowed"


def test_deploy_unauthorized_maps_to_a_code(on):
    with pytest.raises(I.IntegrationError) as e:
        I.DeployReader(on, http_get=lambda u, h, t: (401, b"")).status("zim-platform")
    assert e.value.code == "deploy_unauthorized"


# ---- asks -----------------------------------------------------------------------------------------

def test_ask_lifecycle_and_append_only(on, store):
    log = AskLog(store, on)
    ask, created = log.create_merge(repo="example-org/hq", pr_number=12, head_sha=HEAD, recommended="approve",
                                    reason="CI green, reviewed by Anton", profile="linus")
    assert created and ask.state() == "open" and ask.item_ref == f"ask:{ask.id}"
    assert [a.id for a in log.open()] == [ask.id]
    ask, created = log.answer(ask.id, answer="approve", text="", decision_id="dec_x", device_id="d1", owner_label="Kuda S26")
    assert created and ask.state() == "answered"
    again, created = log.answer(ask.id, answer="approve", text="", decision_id="dec_x", device_id="d1", owner_label="Kuda S26")
    assert not created and again.answer_event().decision_id == "dec_x"
    with pytest.raises(AskError) as e:
        log.answer(ask.id, answer="hold", text="", decision_id="dec_y", device_id="d2", owner_label="Other")
    assert e.value.code == "already_answered" and e.value.status == 409 and e.value.extra["by"] == "Kuda S26"
    ask = log.report(ask.id, outcome="declined", reason="bin/ci red on the merge commit")
    assert ask.state() == "agent_declined"
    assert ask.outcome() == {"result": "declined", "reason": "bin/ci red on the merge commit", "at": ask.outcome()["at"],
                             "label": "Agent declined: bin/ci red on the merge commit"}
    assert log.outcome_for_decision("dec_x")["label"].startswith("Agent declined")
    with pytest.raises(AskError):
        log.report(ask.id, outcome="done")
    with store._conn(write=True) as conn:
        for sql in ("UPDATE asks SET reason = 'x'", "DELETE FROM asks", "UPDATE ask_events SET text = 'x'",
                    "DELETE FROM ask_events"):
            with pytest.raises(sqlite3.IntegrityError):
                conn.execute(sql)


def test_ask_validation(on, store):
    log = AskLog(store, on)
    with pytest.raises(AskError) as e:
        log.create_merge(repo="someone/else", pr_number=1, recommended="approve", reason="x")
    assert e.value.code == "repo_not_allowed"
    with pytest.raises(AskError) as e:
        log.create_merge(repo="example-org/hq", pr_number=1, recommended="", reason="x")
    assert e.value.code == "bad_recommended"
    with pytest.raises(AskError) as e:
        log.create_merge(repo="example-org/hq", pr_number=1, recommended="approve", reason="")
    assert e.value.code == "bad_reason"
    with pytest.raises(AskError) as e:
        log.create_deploy(app="zim-platform", environment="staging", recommended="approve", reason="x")
    assert e.value.code == "bad_environment"
    ask, _ = log.create_deploy(app="zim-platform", commit_sha="d" * 40, recommended="hold", reason="Friday")
    assert ask.target() == {"type": "deploy", "app": "zim-platform", "environment": "production", "commit": "d" * 40}
    with pytest.raises(AskError) as e:
        log.answer(ask.id, answer="request_changes", text="  ", decision_id="dec_z", device_id="d", owner_label="K")
    assert e.value.code == "bad_text"


def test_ask_refused_when_integration_off(hermes_home, store):
    log = AskLog(store, I.load_integrations(root_config()))
    with pytest.raises(AskError) as e:
        log.create_merge(repo="example-org/hq", pr_number=1, recommended="approve", reason="x")
    assert e.value.code == "github_disabled" and e.value.status == 409
    with pytest.raises(AskError) as e:
        log.create_deploy(app="zim-platform", recommended="approve", reason="x")
    assert e.value.code == "deploy_disabled"


def test_ask_expiry_and_withdraw(on, store):
    now = [1_800_000_000]
    log = AskLog(store, on, clock=lambda: now[0])
    a, _ = log.create_merge(repo="example-org/hq", pr_number=3, recommended="approve", reason="x", ttl_s=600)
    b, _ = log.create_merge(repo="example-org/hq", pr_number=4, recommended="approve", reason="y")
    log.withdraw(b.id, reason="superseded by #5")
    now[0] += 601
    assert log.get(a.id).state(now[0]) == "expired" and log.get(b.id).state(now[0]) == "withdrawn"
    assert log.open() == []
    with pytest.raises(AskError) as e:
        log.answer(a.id, answer="approve", text="", decision_id="d", device_id="d", owner_label="K")
    assert e.value.code == "expired" and e.value.status == 410


def test_ask_push_event_is_content_free_and_resolves(on, store):
    log = AskLog(store, on)
    ask, _ = log.create_merge(repo="example-org/hq", pr_number=12, recommended="approve",
                              reason="SECRET-REASON-TEXT", title="SECRET-TITLE")
    with store._conn() as conn:
        row = dict(conn.execute("SELECT * FROM push_events WHERE dedupe_key = ?", (f"ask:{ask.id}",)).fetchone())
    assert row["kind"] == "merge_ask" and row["channel"] == "hq.decisions.urgent" and row["priority"] == 1
    assert "SECRET" not in json.dumps(row) and "example-org" not in json.dumps(row)
    from hermes_hq_connector.outbox import Outbox
    assert Outbox(store).open_requests() == []  # asks are not session prompts
    log.answer(ask.id, answer="hold", text="", decision_id="d", device_id="d", owner_label="K")
    assert Outbox(store).get(row["id"]).resolved_at is not None


def test_kanban_review_cards_become_asks_and_leave(on, store, kanban):
    from hermes_cli import kanban_db as kb
    tid = kb.create_task(kanban, title="Review R1", assignee="nick",
                         body="Please review https://github.com/example-org/hq/pull/12 and https://github.com/x/y/pull/1")
    other = kb.create_task(kanban, title="Unlisted repo", assignee="nick", body="https://github.com/someone/else/pull/9")
    for t in (tid, other):
        kanban.execute("UPDATE tasks SET status = 'review' WHERE id = ?", (t,))
    kanban.commit()
    from hermes_hq_connector import board
    log = AskLog(store, on)
    log.sync_kanban(board.review_cards(["default"]))
    log.sync_kanban(board.review_cards(["default"]))  # idempotent
    opened = log.open()
    assert len(opened) == 1 and opened[0].source == "kanban" and opened[0].task_id == tid
    assert opened[0].target()["number"] == 12 and opened[0].profile == "nick" and opened[0].recommended == ""
    kanban.execute("UPDATE tasks SET status = 'done' WHERE id = ?", (tid,))
    kanban.commit()
    log.sync_kanban(board.review_cards(["default"]))
    assert log.open() == [] and log.get(opened[0].id).state() == "withdrawn"


def test_decision_comment_wording(on, store):
    log = AskLog(store, on)
    ask, _ = log.create_merge(repo="example-org/hq", pr_number=12, head_sha=HEAD, recommended="approve", reason="x")
    ask, _ = log.answer(ask.id, answer="approve", text="", decision_id="d", device_id="d", owner_label="Kuda S26")
    text = decision_comment(ask, owner_label="Kuda S26", at=1_800_000_000)
    assert text.startswith("Decision via HQ (Kuda S26, 2027-01-15 08:00 UTC): Approve merge of example-org/hq#12 at aaaaaaaaaaaa.")
    assert "you own the gate" in text and f"hermes hq ask declined {ask.id}" in text
