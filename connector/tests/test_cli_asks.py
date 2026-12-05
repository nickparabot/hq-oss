"""``hermes hq ask`` and ``hermes hq integrations`` (C3): the agent side of merge/deploy asks."""
from __future__ import annotations

import json

import pytest
from integ_helpers import HEAD, install_fake_gh, integrations_config, token_file
from test_cli import run


@pytest.fixture
def on(hermes_home, tmp_path):
    integrations_config(hermes_home, gh=install_fake_gh(tmp_path / "ghbin"), token=token_file(tmp_path / "s"))


def test_integrations_status_never_prints_secrets(on, tmp_path):
    rc, out = run(["integrations"])
    assert rc == 0 and "github: on (example-org/hq)" in out and "deploy: on (coolify: zim-platform)" in out
    rc, out = run(["integrations", "--json"])
    data = json.loads(out)
    assert data["github"]["enabled"] and data["findings"] == []
    assert "DO-NOT-LEAK" not in out and "coolify.test" not in out and str(tmp_path) not in out


def test_integrations_off_explains_why(hermes_home, tmp_path):
    integrations_config(hermes_home, gh=tmp_path / "missing-gh")
    rc, out = run(["integrations"])
    assert rc == 0 and "github: off" in out and "not on PATH" in out


def test_merge_ask_lifecycle_from_the_agent_side(on, store):
    rc, out = run(["ask", "merge", "--repo", "example-org/hq", "--pr", "12", "--sha", HEAD, "--recommend", "approve",
                   "--reason", "CI green, Anton read it", "--json"], store=store)
    assert rc == 0, out
    ask = json.loads(out)
    assert ask["state"] == "open" and ask["target"]["head_sha"] == HEAD and ask["recommended"] == "approve"
    rc, out = run(["ask", "wait", ask["ask_id"], "--timeout", "0"], store=store)
    assert rc == 3 and "state=open" in out
    from hermes_hq_connector.asks import AskLog
    from hermes_hq_connector.config import root_config
    from hermes_hq_connector.integrations import load_integrations
    AskLog(store, load_integrations(root_config())).answer(
        ask["ask_id"], answer="approve", text="", decision_id="dec_x", device_id="d", owner_label="Kuda S26", sha=HEAD)
    rc, out = run(["ask", "wait", ask["ask_id"], "--json"], store=store)
    assert rc == 0 and json.loads(out)["answer"]["label"] == "Approve merge" and json.loads(out)["answer"]["sha"] == HEAD
    rc, out = run(["ask", "declined", ask["ask_id"], "--reason", "bin/ci red"], store=store)
    assert rc == 0 and "Agent declined: bin/ci red" in out
    rc, out = run(["ask", "done", ask["ask_id"]], store=store)
    assert rc == 1 and "outcome_already_reported" in out
    rc, out = run(["ask", "list", "--state", "all"], store=store)
    assert ask["ask_id"] in out


def test_ask_refusals(on, store, hermes_home):
    rc, out = run(["ask", "merge", "--repo", "someone/else", "--pr", "1", "--recommend", "approve", "--reason", "x"],
                  store=store)
    assert rc == 1 and "repo_not_allowed" in out
    rc, out = run(["ask", "deploy", "--app", "zim-platform", "--commit", "d" * 40, "--recommend", "hold",
                   "--reason", "Friday"], store=store)
    assert rc == 0 and "deploy zim-platform (production)" in out
    with pytest.raises(SystemExit):
        run(["ask", "merge", "--repo", "example-org/hq", "--pr", "1", "--reason", "no recommendation"])
    rc, out = run(["ask", "status", "ask_AAAAAAAAAAAAAAAA"], store=store)
    assert rc == 1 and "unknown_ask" in out
    from conftest import GOOD_CONFIG, write_config
    write_config(hermes_home, GOOD_CONFIG)
    rc, out = run(["ask", "merge", "--repo", "example-org/hq", "--pr", "1", "--recommend", "approve", "--reason", "x"],
                  store=store)
    assert rc == 1 and "github_disabled" in out


def test_withdraw(on, store):
    rc, out = run(["ask", "deploy", "--app", "zim-platform", "--commit", "d" * 40, "--recommend", "approve",
                   "--reason", "x", "--json"], store=store)
    ask_id = json.loads(out)["ask_id"]
    rc, out = run(["ask", "withdraw", ask_id, "--reason", "rolled into the next release"], store=store)
    assert rc == 0 and "state=withdrawn" in out
    rc, out = run(["ask", "list"], store=store)
    assert out.strip() == "no asks"
