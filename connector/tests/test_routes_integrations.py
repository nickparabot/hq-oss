"""C3 HTTP routes through Hermes' real auth middlewares: /capabilities (integrations, contract,
no secrets), /integrations/*, /asks, the answer flow (AC-26 record first, AC-27, AC-30, AC-52,
SR-11 head binding) and the Kanban decision comment."""
from __future__ import annotations

import json

import pytest
from hqclient import DeviceClient
from integ_helpers import HEAD, NEW_HEAD, install_fake_gh, integrations_config, set_gh_state, token_file
from test_routes import OP, ORIGIN, _pair_over_http, app, bearer, http  # noqa: F401  (fixtures)

from hermes_hq_connector import integrations as I
from hermes_hq_connector.asks import AskLog
from hermes_hq_connector.config import root_config

H = "/api/plugins/hq"
SECRET = "coolify-read-token-DO-NOT-LEAK"


@pytest.fixture
def gh_dir(tmp_path):
    return tmp_path / "ghbin"


@pytest.fixture
def enabled(hermes_home, gh_dir, tmp_path, monkeypatch):
    gh = install_fake_gh(gh_dir)
    integrations_config(hermes_home, gh=gh, token=token_file(tmp_path / "secrets", SECRET))
    from test_integrations import FakeCoolify
    fake = FakeCoolify()
    monkeypatch.setattr(I, "_http_get", fake)
    return fake


@pytest.fixture
def phone(http):  # noqa: F811
    c = DeviceClient(ORIGIN)
    _pair_over_http(http, c)
    return c


def auth(c: DeviceClient) -> dict:
    return bearer(c.device_token())


def asks(store) -> AskLog:
    return AskLog(store, I.load_integrations(root_config()))


def record(http, phone, ask_id, chosen, *, kind="merge", text=None, ref=None):  # noqa: F811
    body = {"client_ref": f"app-{chosen}-{ask_id[-8:]}", "item_kind": kind, "item_ref": ref or f"ask:{ask_id}",
            "profile": "linus", "question_snapshot": "Merge example-org/hq#12?",
            "options_snapshot": ["Approve merge", "Request changes", "Hold"], "recommended": "Approve merge",
            "chosen": chosen}
    if text is not None:
        body["free_text"] = text
    r = http.post(f"{H}/decisions", headers=auth(phone), json=body)
    return r


def test_capabilities_reports_integrations_contract_and_no_secrets(http, phone, enabled, tmp_path):  # noqa: F811
    r = http.get(f"{H}/capabilities", headers=auth(phone))
    assert r.status_code == 200, r.text
    caps = r.json()
    assert caps["integrations"]["github"] == {"enabled": True, "repos": ["example-org/hq"]}
    assert caps["integrations"]["deploy"]["apps"] == [{"name": "zim-platform", "environment": "production"}]
    assert caps["integrations"]["read_only"] is True and caps["features"]["asks"] is True
    assert caps["hermes"]["in_range"] is True and caps["hermes"]["supported_range"] == ">=0.23.2,<0.24"
    c = caps["contract"]
    assert c["pinned_tag"] == "v0.23.2" and len(c["app_contract_hash"]) == 64
    assert c["backend"]["available"] is True and c["backend"]["match"] is True
    for leak in (SECRET, "coolify.test", "coolify-token", str(tmp_path), "abc123def", "gh_path"):
        assert leak not in r.text


def test_capabilities_with_integrations_off(http, phone):  # noqa: F811
    caps = http.get(f"{H}/capabilities", headers=auth(phone)).json()
    assert caps["integrations"]["github"]["enabled"] is False and caps["features"]["integrations"] is False


def test_integration_reads(http, phone, enabled):  # noqa: F811
    r = http.get(f"{H}/integrations/github/prs/example-org/hq/12", headers=auth(phone))
    assert r.status_code == 200, r.text
    pr = r.json()
    assert pr["title"] == "R1: push relay service" and pr["diff"]["shown"] == 200 and pr["head_sha"] == HEAD
    assert http.get(f"{H}/integrations/github/prs/someone/else/1", headers=auth(phone)).json() == {"error": "repo_not_allowed"}
    assert [p["number"] for p in http.get(f"{H}/integrations/github/prs", headers=auth(phone)).json()["prs"]] == [12]
    apps = http.get(f"{H}/integrations/deploy/apps", headers=auth(phone)).json()["apps"]
    assert apps[0]["state"] == "running" and "fqdn" not in json.dumps(apps) and "SECRET" not in json.dumps(apps)
    assert http.get(f"{H}/integrations/deploy/apps/nope", headers=auth(phone)).status_code == 404
    assert http.get(f"{H}/integrations/github/prs/example-org/hq/12").status_code == 401


def test_integration_reads_when_off(http, phone):  # noqa: F811
    r = http.get(f"{H}/integrations/github/prs/example-org/hq/12", headers=auth(phone))
    assert r.status_code == 404 and r.json() == {"error": "github_disabled"}
    assert http.get(f"{H}/integrations/deploy/apps", headers=auth(phone)).json() == {"error": "deploy_disabled"}


def test_inbox_lists_open_asks_as_t1_and_event_detail(http, phone, enabled, provider):  # noqa: F811
    ask, _ = asks(provider.store).create_merge(repo="example-org/hq", pr_number=12, head_sha=HEAD,
                                               recommended="approve", reason="CI green", profile="linus")
    body = http.get(f"{H}/inbox", headers=auth(phone)).json()
    item = next(i for i in body["items"] if i["source"] == "ask")
    assert item["kind"] == "merge" and item["tier"] == "T1" and item["item_ref"] == f"ask:{ask.id}"
    assert item["target"]["type"] == "ask" and item["target"]["ask_id"] == ask.id
    assert item["target"]["repo"] == "example-org/hq" and item["ask"]["recommended"] == "approve"
    with provider.store._conn() as conn:
        eid = conn.execute("SELECT id FROM push_events WHERE dedupe_key = ?", (f"ask:{ask.id}",)).fetchone()["id"]
    ev = http.get(f"{H}/events/{eid}", headers=auth(phone)).json()
    assert ev["kind"] == "merge_ask" and ev["target"] == {"type": "ask", "ask_id": ask.id} and ev["state"] == "open"
    assert ev["tier"] == "T1" and ev["open_decisions"] == 1
    detail = http.get(f"{H}/asks/{ask.id}", headers=auth(phone)).json()
    assert detail["pr"]["checks"]["state"] == "failed" and detail["options"] == ["Approve merge", "Request changes", "Hold"]
    assert detail["reason"] == "CI green" and detail["state"] == "open"


def test_asks_hidden_when_the_integration_is_turned_off(http, phone, enabled, provider, hermes_home):  # noqa: F811
    asks(provider.store).create_merge(repo="example-org/hq", pr_number=12, recommended="approve", reason="x")
    from conftest import GOOD_CONFIG, write_config
    write_config(hermes_home, GOOD_CONFIG)
    items = http.get(f"{H}/inbox", headers=auth(phone)).json()["items"]
    assert [i for i in items if i["source"] == "ask"] == []


def test_answer_approve_merge_full_flow_and_agent_declines(http, phone, enabled, provider):  # noqa: F811
    ask, _ = asks(provider.store).create_merge(repo="example-org/hq", pr_number=12, head_sha=HEAD,
                                               recommended="approve", reason="CI green", profile="linus")
    # AC-26: no decision record, no delivery.
    r = http.post(f"{H}/asks/{ask.id}/answer", headers=auth(phone),
                  json={"decision_id": "dec_" + "A" * 22, "answer": "approve", "seen_sha": HEAD})
    assert r.status_code == 409 and r.json() == {"error": "decision_required"}
    dec = record(http, phone, ask.id, "approve")
    assert dec.status_code == 201, dec.text
    did = dec.json()["decision_id"]
    r = http.post(f"{H}/asks/{ask.id}/answer", headers=auth(phone), json={"decision_id": did, "answer": "hold"})
    assert r.status_code == 409 and r.json() == {"error": "decision_mismatch"}
    r = http.post(f"{H}/asks/{ask.id}/answer", headers=auth(phone), json={"decision_id": did, "answer": "approve"})
    assert r.status_code == 422 and r.json() == {"error": "seen_sha_required"}
    r = http.post(f"{H}/asks/{ask.id}/answer", headers=auth(phone),
                  json={"decision_id": did, "answer": "approve", "seen_sha": HEAD})
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["ask"]["state"] == "answered" and out["ask"]["answer"]["label"] == "Approve merge"
    assert out["decision"]["delivery_result"] == "ok" and out["comment_posted"] is None
    # Idempotent retry.
    r2 = http.post(f"{H}/asks/{ask.id}/answer", headers=auth(phone),
                   json={"decision_id": did, "answer": "approve", "seen_sha": HEAD})
    assert r2.status_code == 200 and r2.json()["ask"]["answer"]["decision_id"] == did
    before = http.get(f"{H}/decisions/{did}", headers=auth(phone)).json()
    assert before["agent_outcome"] is None
    # The agent's gate refuses (AC-30): History shows it; the decision record is unchanged.
    asks(provider.store).report(ask.id, outcome="declined", reason="bin/ci red after rebase")
    after = http.get(f"{H}/decisions/{did}", headers=auth(phone)).json()
    assert after["agent_outcome"]["label"] == "Agent declined: bin/ci red after rebase"
    assert {k: v for k, v in after.items() if k != "agent_outcome"} == {k: v for k, v in before.items() if k != "agent_outcome"}
    hist = http.get(f"{H}/decisions?kind=merge", headers=auth(phone)).json()["decisions"]
    assert hist[0]["agent_outcome"]["result"] == "declined"
    assert http.get(f"{H}/asks?state=agent_declined", headers=auth(phone)).json()["asks"][0]["ask_id"] == ask.id


def test_approve_is_bound_to_the_head_on_screen(http, phone, enabled, provider, gh_dir):  # noqa: F811
    ask, _ = asks(provider.store).create_merge(repo="example-org/hq", pr_number=12, recommended="approve", reason="x")
    did = record(http, phone, ask.id, "approve").json()["decision_id"]
    set_gh_state(gh_dir, head=NEW_HEAD)  # someone pushed after the phone loaded the diff
    r = http.post(f"{H}/asks/{ask.id}/answer", headers=auth(phone),
                  json={"decision_id": did, "answer": "approve", "seen_sha": HEAD})
    assert r.status_code == 409 and r.json() == {"error": "head_moved", "head_sha": NEW_HEAD}
    assert asks(provider.store).get(ask.id).state() == "open"
    assert http.get(f"{H}/decisions/{did}", headers=auth(phone)).json()["delivery_result"] == "failed"


def test_request_changes_needs_text_and_second_answer_is_superseded(http, phone, enabled, provider):  # noqa: F811
    ask, _ = asks(provider.store).create_deploy(app="zim-platform", commit_sha="d" * 40, recommended="hold", reason="Friday")
    r = record(http, phone, ask.id, "request_changes", kind="deploy")
    assert r.status_code == 422 and r.json() == {"error": "free_text_required"}
    r = record(http, phone, ask.id, "approve", kind="deploy", ref="task:default:t1")
    assert r.status_code == 422 and r.json() == {"error": "bad_item_ref"}
    r = record(http, phone, ask.id, "merge_now", kind="deploy")
    assert r.status_code == 422 and r.json() == {"error": "ask_choice_not_allowed"}
    did = record(http, phone, ask.id, "request_changes", kind="deploy", text="Wait for the migration").json()["decision_id"]
    r = http.post(f"{H}/asks/{ask.id}/answer", headers=auth(phone),
                  json={"decision_id": did, "answer": "request_changes", "text": "Wait for the migration"})
    assert r.status_code == 200, r.text
    assert r.json()["ask"]["answer"]["text"] == "Wait for the migration"
    # Another phone answers too late: AC-27 says who answered and when, and delivers nothing.
    other = DeviceClient(ORIGIN)
    _pair_over_http(http, other)
    did2 = record(http, other, ask.id, "hold", kind="deploy").json()["decision_id"]
    r = http.post(f"{H}/asks/{ask.id}/answer", headers=auth(other), json={"decision_id": did2, "answer": "hold"})
    assert r.status_code == 409 and r.json()["error"] == "already_answered" and r.json()["by"] == "Kuda S26"
    assert http.get(f"{H}/decisions/{did2}", headers=auth(other)).json()["delivery_result"] == "superseded"


def test_deploy_approve_bound_to_the_commit(http, phone, enabled, provider):  # noqa: F811
    ask, _ = asks(provider.store).create_deploy(app="zim-platform", commit_sha="d" * 40, recommended="approve", reason="x")
    did = record(http, phone, ask.id, "approve", kind="deploy").json()["decision_id"]
    r = http.post(f"{H}/asks/{ask.id}/answer", headers=auth(phone),
                  json={"decision_id": did, "answer": "approve", "seen_sha": "e" * 40})
    assert r.status_code == 409 and r.json() == {"error": "stale_view"}


def test_operator_sessions_cannot_answer(http, enabled, provider):  # noqa: F811
    ask, _ = asks(provider.store).create_merge(repo="example-org/hq", pr_number=12, recommended="approve", reason="x")
    r = http.post(f"{H}/asks/{ask.id}/answer", headers=OP, json={"decision_id": "x", "answer": "hold"})
    assert r.status_code == 403


def test_kanban_card_ask_answer_is_posted_on_the_card(http, phone, enabled, provider, kanban):  # noqa: F811
    from hermes_cli import kanban_db as kb
    tid = kb.create_task(kanban, title="Review R1", assignee="nick", body="PR: https://github.com/example-org/hq/pull/12")
    kanban.execute("UPDATE tasks SET status = 'review' WHERE id = ?", (tid,))
    kanban.commit()
    item = next(i for i in http.get(f"{H}/inbox", headers=auth(phone)).json()["items"] if i["source"] == "ask")
    assert item["ask"]["origin"] == "kanban" and item["ask"]["task_id"] == tid and item["ask"]["recommended"] is None
    ask_id = item["target"]["ask_id"]
    did = record(http, phone, ask_id, "approve").json()["decision_id"]
    r = http.post(f"{H}/asks/{ask_id}/answer", headers=auth(phone),
                  json={"decision_id": did, "answer": "approve", "seen_sha": HEAD})
    assert r.status_code == 200 and r.json()["comment_posted"] is True
    comments = kb.list_comments(kanban, tid)
    assert comments[-1].author == "hq"
    assert comments[-1].body.startswith("Decision via HQ (Kuda S26, ") and "Approve merge of example-org/hq#12 at aaaaaaaaaaaa." in comments[-1].body
    assert kb.get_task(kanban, tid).status == "review"  # a decision, not a merge or a status change
