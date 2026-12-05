"""Phase 1a enforcement (P1, P1-1, P1-3, P1-4, P1-7): the four hooks.

Anton A1 condition 5 under plugin-only (PR #245 §0.4): the agent paths are **refused** and every
refusal is audited; the CLI/dashboard paths are **contained** (the resumed run cannot act and it
raises an alert) and **detected** (reconciliation, in test_questions.py).
"""
from __future__ import annotations

import json

import pytest

from conftest import GOOD_CONFIG, write_config
from hermes_hq_connector import questions_guard as G
from hermes_hq_connector.outbox import Outbox
from hermes_hq_connector.questions import (
    Questions, UNSIGNED_LABEL, WorkerIdentity, load_policy, worker_identity)


def enable(home, enabled=True):
    write_config(home, GOOD_CONFIG.replace(
        "  public_origin: https://hq.test\n",
        "  public_origin: https://hq.test\n"
        f"  blocking_questions:\n    enabled: {'true' if enabled else 'false'}\n"))


@pytest.fixture(autouse=True)
def _reset_reported():
    G._reported.clear()
    yield
    G._reported.clear()


@pytest.fixture
def enabled_home(hermes_home):
    enable(hermes_home)
    return hermes_home


@pytest.fixture
def worker(monkeypatch):
    monkeypatch.setenv("HERMES_KANBAN_TASK", "t_abc12345")
    monkeypatch.setenv("HERMES_KANBAN_BOARD", "muchiround")
    monkeypatch.setenv("HERMES_KANBAN_RUN_ID", "77")
    monkeypatch.setenv("HERMES_KANBAN_ASSIGNEE", "linus")
    monkeypatch.setenv("HERMES_PROFILE", "linus")


@pytest.fixture
def guard(store):
    return G.QuestionsGuard(lambda: store)


def ask(store, *, question="Deploy the wallet fix to prod now?", options=("go", "hold"),
        checkpoint="state: half way", **kw):
    return Questions(store).create(identity=worker_identity(), policy=load_policy(),
                                   question=question, options=list(options), category="prod",
                                   checkpoint=checkpoint, **kw)


def parked_on(store, task_id="t_other999", run_id="55"):
    """A parked question on a card that is NOT this worker's own (the P1-1 transition path)."""
    ident = WorkerIdentity(profile="linus", agent="linus", board="muchiround", task_id=task_id,
                           run_id=run_id, session_id="")
    q = Questions(store).create(identity=ident, policy=load_policy(),
                                question="Deploy that other thing?", options=["go", "hold"],
                                category="prod", checkpoint="cp")
    Questions(store).mark_parked([q.id])
    return q


def parked(store, **kw):
    q = ask(store, **kw)
    Questions(store).mark_parked([q.id])
    return q


def audit_text(home):
    path = home / "hq" / "audit.log"
    return path.read_text() if path.exists() else ""


# ---- P1: clarify is refused before core's "make an assumption" callback -----------------------

def test_clarify_is_refused_for_a_worker(enabled_home, worker, guard):
    result = guard.on_pre_tool_call(tool_name="clarify", args={"questions": []})
    assert result and result["action"] == "block"
    message = result["message"]
    assert "kanban_ask" in message and "kanban_schedule" in message
    # Gate item 3: the worker is never told to guess.
    assert "assumption" not in message.lower() and "best guess" not in message.lower()
    assert "auto_defaulted" in audit_text(enabled_home)


def test_clarify_is_allowed_outside_a_worker(enabled_home, guard):
    assert guard.on_pre_tool_call(tool_name="clarify", args={}) is None


def test_clarify_is_allowed_when_the_feature_is_off(hermes_home, worker, guard):
    assert guard.on_pre_tool_call(tool_name="clarify", args={}) is None


def test_clarify_fallback_rewrites_undelivered(enabled_home, worker, guard):
    raw = json.dumps({"responses": [], "outcome": "undelivered",
                      "notice": "Pick the best choices using your own judgment, or make the most "
                                "reasonable assumption you can, and continue."})
    out = guard.on_transform_tool_result(tool_name="clarify", result=raw)
    assert out is not None
    data = json.loads(out)
    assert data["outcome"] == "blocked" and "kanban_ask" in data["notice"]
    assert "assumption" not in json.dumps(data).lower()


def test_clarify_fallback_leaves_answered_results_alone(enabled_home, worker, guard):
    raw = json.dumps({"responses": [{"status": "answered"}], "outcome": "submitted"})
    assert guard.on_transform_tool_result(tool_name="clarify", result=raw) is None


# ---- P1-1: no agent path moves a card behind an open question --------------------------------

@pytest.mark.parametrize("tool", ["kanban_unblock", "kanban_complete", "kanban_request_review",
                                  "kanban_request_changes", "kanban_promote"])
def test_resolve_tools_are_refused_and_audited(enabled_home, worker, guard, store, tool):
    q = parked_on(store)
    result = guard.on_pre_tool_call(tool_name=tool, args={"task_id": "t_other999"})
    assert result and result["action"] == "block"
    assert "open blocking question" in result["message"]
    log = audit_text(enabled_home)
    assert "transition_refused" in log and q.id in log


def test_resolve_tool_refused_even_before_the_park_lands(enabled_home, worker, guard, store):
    ask(store)  # pending_park: the worker asked but has not scheduled yet
    result = guard.on_pre_tool_call(tool_name="kanban_complete", args={"task_id": "t_abc12345"})
    assert result and result["action"] == "block"


def test_resolve_tool_allowed_when_the_question_is_answered(enabled_home, worker, guard, store):
    q = parked(store)
    Questions(store).answer(q.id, answer="go", device_id="d_1")
    assert guard.on_pre_tool_call(tool_name="kanban_complete",
                                  args={"task_id": "t_abc12345"}) is None


def test_terminal_kanban_mutation_is_refused(enabled_home, worker, guard, store):
    q = parked_on(store)
    result = guard.on_pre_tool_call(
        tool_name="terminal", args={"command": "hermes kanban unblock t_other999"})
    assert result and result["action"] == "block"
    assert "transition_refused" in audit_text(enabled_home)


def test_terminal_other_card_is_allowed_when_it_has_no_question(enabled_home, worker, guard, store):
    parked_on(store)
    assert guard.on_pre_tool_call(
        tool_name="terminal", args={"command": "hermes kanban show t_other123"}) is None


def test_terminal_sqlite_write_is_refused(enabled_home, worker, guard, store):
    parked_on(store)
    result = guard.on_pre_tool_call(
        tool_name="terminal",
        args={"command": "sqlite3 ~/.hermes/kanban/boards/muchiround/kanban.db "
                         "'update tasks set status=\"ready\"'"})
    assert result and result["action"] == "block"


def test_terminal_unrelated_command_is_allowed(enabled_home, worker, guard, store):
    parked_on(store)
    assert guard.on_pre_tool_call(tool_name="terminal", args={"command": "git status"}) is None


# ---- containment: a resumed run cannot act ---------------------------------------------------

def test_containment_blocks_every_tool_but_the_way_out(enabled_home, worker, guard, store,
                                                       monkeypatch):
    q = parked(store)
    monkeypatch.setenv("HERMES_KANBAN_RUN_ID", "99")  # a run that is not the one that parked
    for tool in ("terminal", "write_file", "kanban_attach", "kanban_create"):
        result = guard.on_pre_tool_call(tool_name=tool, args={})
        assert result and result["action"] == "block", tool
    for tool in ("kanban_schedule", "kanban_comment", "kanban_block", "kanban_ask"):
        assert guard.on_pre_tool_call(tool_name=tool, args={}) is None, tool
    log = audit_text(enabled_home)
    assert "unauthorized_resume" in log


def test_containment_audits_once_per_run_and_question(enabled_home, worker, guard, store,
                                                      monkeypatch):
    parked(store)
    monkeypatch.setenv("HERMES_KANBAN_RUN_ID", "99")
    for _ in range(3):
        guard.on_pre_tool_call(tool_name="terminal", args={})
    assert audit_text(enabled_home).count("unauthorized_resume") == 1


def test_same_run_after_asking_is_contained_not_an_incident(enabled_home, worker, guard, store):
    ask(store)  # pending_park in run 77
    result = guard.on_pre_tool_call(tool_name="terminal", args={})
    assert result and result["action"] == "block"
    log = audit_text(enabled_home)
    assert "contained" in log and "unauthorized_resume" not in log


def test_guard_fails_closed_when_the_store_breaks(enabled_home, worker):
    class Broken:
        def _conn(self, **kw):
            raise RuntimeError("db gone")
    guard = G.QuestionsGuard(lambda: Broken())
    result = guard.on_pre_tool_call(tool_name="terminal", args={"command": "git status"})
    assert result and result["action"] == "block"


# ---- the park transition ---------------------------------------------------------------------

def test_schedule_marks_parked_and_pushes(enabled_home, worker, guard, store):
    q = ask(store)
    assert Questions(store).get(q.id).state == "pending_park"
    guard.on_post_tool_call(tool_name="kanban_schedule",
                            args={"reason": f"hq-question:{q.id}"},
                            result=json.dumps({"ok": True, "status": "scheduled",
                                               "task_id": "t_abc12345"}))
    reopened = Questions(store).get(q.id)
    assert reopened.state == "open" and reopened.parked_at
    # The push row is asserted on the outbox itself: `open_requests()` is the INBOX source for
    # approval/sudo/clarify waits, and a question reaches the inbox through `question_items()`
    # (reading `task_questions`), so reading it through that accessor was a second row for one
    # pending thing (AC-RM10: each needs-you row is counted exactly once).
    assert "question" in [e.kind for e in Outbox(store).recent(limit=50)]
    assert "question_parked" in audit_text(enabled_home)


def test_schedule_that_did_not_land_leaves_the_row_pending(enabled_home, worker, guard, store):
    q = ask(store)
    guard.on_post_tool_call(tool_name="kanban_schedule", args={},
                            result=json.dumps({"ok": False, "error": "could not schedule"}))
    assert Questions(store).get(q.id).state == "pending_park"


def test_schedule_hook_ignores_other_tools(enabled_home, worker, guard, store):
    q = ask(store)
    guard.on_post_tool_call(tool_name="kanban_comment", args={},
                            result=json.dumps({"ok": True, "status": "scheduled"}))
    assert Questions(store).get(q.id).state == "pending_park"


# ---- resume injection (P1-3 bounded, P1-4 hash, A1 condition 1 label) ------------------------

def test_resume_injects_the_bounded_answer_and_label(enabled_home, worker, guard, store):
    q = parked(store)
    note = "z" * 900
    Questions(store).answer(q.id, answer="hold", free_text=note, device_id="d_1",
                            owner_label="Kuda S26")
    out = guard.on_pre_llm_call(session_id="s1", is_first_turn=True)
    ctx = out["context"]
    assert UNSIGNED_LABEL in ctx
    assert "Answer: hold" in ctx
    assert "Checkpoint: verified" in ctx
    assert "not an authorization" in ctx
    assert "zzz" not in ctx  # P1-3: free text is a stored note, never injected
    assert "kanban_ask" in ctx  # the standing guidance


def test_resume_injects_once_per_run_then_again_on_a_new_run(enabled_home, worker, guard, store,
                                                             monkeypatch):
    q = parked(store)
    Questions(store).answer(q.id, answer="go", device_id="d_1")
    assert "Answer: go" in guard.on_pre_llm_call(session_id="s1")["context"]
    # Same run, second turn: the answer was already injected at the top of this run.
    assert guard.on_pre_llm_call(session_id="s1") is None
    monkeypatch.setenv("HERMES_KANBAN_RUN_ID", "78")
    assert "Answer: go" in guard.on_pre_llm_call(session_id="s1")["context"]


def test_resume_warns_when_the_checkpoint_changed(enabled_home, worker, guard, store, tmp_path):
    path = tmp_path / "cp.md"
    path.write_text("state: half way\n")
    q = parked(store, checkpoint=str(path))
    Questions(store).answer(q.id, answer="go", device_id="d_1")
    path.write_text("state: tampered\n")
    ctx = guard.on_pre_llm_call(session_id="s1")["context"]
    assert "Checkpoint NOT verified" in ctx and "changed" in ctx


def test_open_question_resume_is_told_to_repark(enabled_home, worker, guard, store, monkeypatch):
    q = parked(store)
    monkeypatch.setenv("HERMES_KANBAN_RUN_ID", "99")
    ctx = guard.on_pre_llm_call(session_id="s1")["context"]
    assert "still open" in ctx and f"hq-question:{q.id}" in ctx
    assert "unauthorized_resume" in audit_text(enabled_home)


def test_no_injection_outside_a_worker(enabled_home, guard):
    assert guard.on_pre_llm_call(session_id="s1", is_first_turn=True) is None


def test_guidance_never_mentions_clarify_as_a_way_to_ask(enabled_home, worker, guard):
    ctx = guard.on_pre_llm_call(session_id="s1", is_first_turn=True)["context"]
    assert "kanban_ask" in ctx
    assert "assumption" not in ctx.lower()


def test_feature_off_injects_nothing(hermes_home, worker, guard):
    assert guard.on_pre_llm_call(session_id="s1", is_first_turn=True) is None
