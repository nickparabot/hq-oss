"""Phase 1a, connector side: policy, question records, bounded answers, accept log, metrics.

Anton A1: every answer is unsigned (``verified=false`` + label), an answer is not an
authorization, and every answered row has exactly one accept line outside kanban.db.
"""
from __future__ import annotations

import json
import sqlite3

import pytest

from conftest import GOOD_CONFIG, write_config
from hermes_hq_connector.questions import (
    CATEGORIES, MAX_FACT, QuestionError, Questions, UNSIGNED_LABEL, fingerprint, load_policy,
    read_answer_log, reconcile, rollout_status, verify_checkpoint, worker_identity)


def enable(home, *, categories=None, enabled=True):
    cats = ""
    if categories is not None:
        cats = "    blocking_categories:\n" + "".join(f"      - {c}\n" for c in categories)
    # Add the 1a section under the existing hq: block.
    text = GOOD_CONFIG.replace("  public_origin: https://hq.test\n",
                        "  public_origin: https://hq.test\n"
                        f"  blocking_questions:\n    enabled: {'true' if enabled else 'false'}\n" + cats)
    write_config(home, text)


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
    return "t_abc12345"


def ask(store, *, question="Deploy the wallet fix to prod now?", options=("go", "hold"),
        category="prod", checkpoint="did X; on go: deploy", **kw):
    q = Questions(store)
    ident = worker_identity()
    assert ident is not None
    return q.create(identity=ident, policy=load_policy(), question=question, options=list(options),
                    category=category, checkpoint=checkpoint, **kw)


# ---- policy (spec §3) ------------------------------------------------------------------------

def test_policy_is_off_unless_the_profile_opts_in(hermes_home):
    assert load_policy().enabled is False


def test_policy_reads_blocking_categories(enabled_home):
    enable(enabled_home, categories=["prod", "spend"])
    policy = load_policy()
    assert policy.enabled is True
    assert policy.is_blocking_category("prod") and not policy.is_blocking_category("legal")


def test_policy_defaults_to_the_spec_categories(enabled_home):
    policy = load_policy()
    assert policy.blocking_categories == frozenset(
        {"prod", "spend", "external_publish", "legal", "security", "data_destruction",
         "missing_fact"})


def test_create_refuses_when_the_feature_is_off(hermes_home, worker):
    from hermes_hq_connector.store import Store
    with pytest.raises(QuestionError) as exc:
        ask(Store())
    assert exc.value.code == "blocking_questions_disabled"


# ---- identity (P1-6) -------------------------------------------------------------------------

def test_identity_comes_from_the_environment_not_arguments(hermes_home, monkeypatch):
    assert worker_identity() is None
    monkeypatch.setenv("HERMES_KANBAN_TASK", "t_zzz99999")
    monkeypatch.setenv("HERMES_KANBAN_ASSIGNEE", "linus")
    ident = worker_identity(session_id="s1")
    assert ident.task_id == "t_zzz99999" and ident.agent == "linus" and ident.profile == "linus"
    assert ident.board == "default" and ident.session_id == "s1"


# ---- creation --------------------------------------------------------------------------------

def test_blocking_category_makes_a_blocking_question(enabled_home, worker, store):
    q = ask(store)
    assert q.qtype == "blocking" and q.category_blocking is True
    assert q.state == "pending_park" and q.verified is False
    assert q.brief["agent"] == "linus" and q.brief["question"] == q.question
    assert q.brief["options"] == ["go", "hold"]


def test_non_blocking_category_is_advisory(enabled_home, worker, store):
    q = ask(store, category="other", options=("A", "B"))
    assert q.qtype == "advisory"


def test_override_needs_a_reason_and_is_logged(enabled_home, worker, store):
    with pytest.raises(QuestionError) as exc:
        ask(store, category="other", blocking=True)
    assert exc.value.code == "blocking_reason_required"
    q = ask(store, category="other", blocking=True, blocking_reason="blocks the release train")
    assert q.qtype == "blocking" and q.category_blocking is False
    log = (enabled_home / "hq" / "audit.log").read_text()
    assert "question_override" in log and "question_asked" in log


def test_call_brief_is_captured_at_park_time(enabled_home, worker, store):
    q = ask(store, brief={"context": ["staging green", "2 min downtime", "fixes RBX display"],
                          "cost_of_waiting": "bug visible another day", "voice_id": "linus-v1",
                          "voice_resolvable": False})
    assert q.brief["context"] == ["staging green", "2 min downtime", "fixes RBX display"]
    assert q.brief["cost_of_waiting"] == "bug visible another day"
    assert q.brief["voice_resolvable"] is False and q.brief["voice_id"] == "linus-v1"


def test_call_brief_limits(enabled_home, worker, store):
    with pytest.raises(QuestionError):
        ask(store, brief={"context": ["a", "b", "c", "d"]})
    with pytest.raises(QuestionError):
        ask(store, brief={"unexpected": "field"})


def test_bad_inputs(enabled_home, worker, store):
    with pytest.raises(QuestionError) as e1:
        ask(store, category="not-a-category")
    assert e1.value.code == "bad_category"
    with pytest.raises(QuestionError) as e2:
        ask(store, options=("go", "go"))
    assert e2.value.code == "duplicate_option"
    with pytest.raises(QuestionError) as e3:
        ask(store, options=("go", "hold"), recommended="maybe")
    assert e3.value.code == "recommended_not_an_option"
    with pytest.raises(QuestionError) as e4:
        ask(store, checkpoint="")
    assert e4.value.code == "bad_checkpoint"


def test_checkpoint_hash_text_and_file(enabled_home, worker, store, tmp_path):
    q = ask(store, checkpoint="line one\nline two")
    assert q.checkpoint_kind == "text" and verify_checkpoint(q)[0] is True
    path = tmp_path / "checkpoint.md"
    path.write_text("state: half done\n")
    f = ask(store, question="Second question?", checkpoint=str(path))
    assert f.checkpoint_kind == "file" and verify_checkpoint(f) == (True, "")
    path.write_text("state: tampered\n")
    ok, why = verify_checkpoint(f)
    assert ok is False and "changed" in why


# ---- loop checks (P9) ------------------------------------------------------------------------

def test_same_question_open_twice_is_refused(enabled_home, worker, store):
    ask(store)
    with pytest.raises(QuestionError) as exc:
        ask(store)
    assert exc.value.code == "already_open"


def test_answered_question_cannot_be_asked_again(enabled_home, worker, store):
    q = ask(store, options=("go", "hold"))
    Questions(store).mark_parked([q.id])
    Questions(store).answer(q.id, answer="go", device_id="d_test", owner_label="Kuda")
    with pytest.raises(QuestionError) as exc:
        ask(store, options=("go", "hold"))
    assert exc.value.code == "already_answered"


def test_third_park_on_one_fingerprint_is_the_loop_breaker(enabled_home, worker, store):
    first = ask(store, options=("go", "hold"))
    Questions(store).cancel([first.id])  # cancelled rows still count: the attempt happened
    second = ask(store, options=("go", "hold"))
    Questions(store).cancel([second.id])
    with pytest.raises(QuestionError) as exc:
        ask(store, options=("go", "hold"))
    assert exc.value.code == "loop_breaker"


def test_fingerprint_normalises_whitespace_and_case():
    a = fingerprint("Deploy to  PROD?", ["go", "hold"])
    b = fingerprint("deploy to prod?", ["GO", "hold"])
    assert a == b
    assert a != fingerprint("Deploy to staging?", ["go", "hold"])


# ---- answers (P1-3, A1 conditions 1/3/4) -----------------------------------------------------

def test_answer_by_option_and_label(enabled_home, worker, store):
    q = ask(store)
    Questions(store).mark_parked([q.id])
    answered, created = Questions(store).answer(
        q.id, answer="hold", device_id="d_1", owner_label="Kuda S26", decision_id="dec_x")
    assert created is True and answered.state == "answered"
    assert answered.answer == "hold" and answered.answer_kind == "option"
    assert answered.verified is False and answered.verified is not True
    data = answered.as_dict()
    assert data["answer_label"] == UNSIGNED_LABEL and data["verified"] is False
    assert data["waiting"] is False


def test_answer_by_short_fact_is_quoted_on_resume(enabled_home, worker, store):
    q = ask(store, options=())
    Questions(store).mark_parked([q.id])
    answered, _ = Questions(store).answer(q.id, answer="the box is ZIM-04 on 10.1.2.9",
                                          device_id="d_1")
    assert answered.answer_kind == "fact"
    assert answered.bounded_answer() == '"the box is ZIM-04 on 10.1.2.9"'


def test_answer_limits(enabled_home, worker, store):
    q = ask(store, options=("go", "hold"))
    Questions(store).mark_parked([q.id])
    # A short string outside the options is a fact ("Other..." on the phone), not a choice.
    answered, _ = Questions(store).answer(q.id, answer="hold until Friday")
    assert answered.answer_kind == "fact"
    # Claiming it is an option when it is not one is refused.
    q2 = ask(store, question="Which one?", options=("go", "hold"), category="other")
    Questions(store).mark_parked([q2.id])
    with pytest.raises(QuestionError) as e1:
        Questions(store).answer(q2.id, answer="later maybe", answer_kind="option")
    assert e1.value.code == "answer_not_an_option"
    q2 = ask(store, question="Where is the key?", options=())
    Questions(store).mark_parked([q2.id])
    with pytest.raises(QuestionError) as e2:
        Questions(store).answer(q2.id, answer="x" * (MAX_FACT + 1))
    assert e2.value.code == "answer_too_long"


def test_long_free_text_is_a_note_and_never_injected(enabled_home, worker, store):
    q = ask(store, options=("go", "hold"))
    Questions(store).mark_parked([q.id])
    note = "y" * 1000
    answered, _ = Questions(store).answer(q.id, answer="go", free_text=note, device_id="d_1")
    assert answered.free_text == note
    assert answered.bounded_answer() == "go"  # P1-3: the note is not the answer


def test_answer_is_write_once_and_idempotent(enabled_home, worker, store):
    q = ask(store)
    Questions(store).mark_parked([q.id])
    qs = Questions(store)
    first, created = qs.answer(q.id, answer="go", device_id="d_1")
    assert created is True
    again, created_again = qs.answer(q.id, answer="go", device_id="d_1")
    assert created_again is False and again.answer == "go"
    with pytest.raises(QuestionError) as exc:
        qs.answer(q.id, answer="hold", device_id="d_1")
    assert exc.value.code == "already_answered"
    with store._conn() as conn:
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("UPDATE task_questions SET answer = 'hold' WHERE id = ?", (q.id,))


def test_answer_only_to_an_open_question(enabled_home, worker, store):
    q = ask(store)  # still pending_park: the card was never parked
    with pytest.raises(QuestionError) as exc:
        Questions(store).answer(q.id, answer="go", device_id="d_1")
    assert exc.value.code == "not_open"


def test_answer_is_not_an_authorization(enabled_home, worker, store):
    """A1 condition 2: the answer is data. No approval gate, no transition, is satisfied by it."""
    q = ask(store)
    Questions(store).mark_parked([q.id])
    Questions(store).answer(q.id, answer="go", device_id="d_1")
    data = Questions(store).get(q.id).as_dict()
    assert "authorized" not in json.dumps(data).lower()
    # The row records no approval: there is no column that an approval gate reads, and the
    # decisions table only ever holds the human's own answer.
    assert data["verified"] is False


def test_rows_are_never_deleted(enabled_home, worker, store):
    q = ask(store)
    with store._conn() as conn:
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute("DELETE FROM task_questions WHERE id = ?", (q.id,))


# ---- accept log + reconciliation (A1 condition 4) --------------------------------------------

def test_accept_log_line_and_reconcile(enabled_home, worker, store):
    q = ask(store)
    Questions(store).mark_parked([q.id])
    Questions(store).answer(q.id, answer="go", device_id="d_1", decision_id="dec_1")
    lines = read_answer_log()
    assert len(lines) == 1 and lines[0]["question_id"] == q.id
    assert lines[0]["user"] == "hq:d_1" and lines[0]["ts"] > 0
    assert set(lines[0]) == {"board", "hq_session_id", "question_id", "task_id", "ts",
                             "user", "answer_kind"}
    assert reconcile(store)["ok"] is True


def test_reconcile_finds_a_missing_line(enabled_home, worker, store):
    q = ask(store)
    Questions(store).mark_parked([q.id])
    Questions(store).answer(q.id, answer="go", device_id="d_1")
    path = enabled_home / "hq" / "question-answers.log"
    path.write_text("")
    report = reconcile(store)
    assert report["ok"] is False and report["missing_log_line"] == [q.id]


def test_reconcile_finds_an_orphan_line(enabled_home, worker, store):
    path = enabled_home / "hq" / "question-answers.log"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('{"question_id":"q_' + "z" * 20 + '","user":"hq:d","ts":1}\n')
    report = reconcile(store)
    assert report["ok"] is False and len(report["orphan_log_line"]) == 1


def test_reconcile_finds_a_forged_answer_row(enabled_home, worker, store):
    """The detective control: an answered row written any other way has no accept line."""
    q = ask(store)
    Questions(store).mark_parked([q.id])
    with store._conn(write=True) as conn:
        conn.execute("UPDATE task_questions SET state='answered', answered_at=1, answer='go',"
                     " answer_kind='option' WHERE id = ?", (q.id,))
    report = reconcile(store)
    assert report["ok"] is False and report["missing_log_line"] == [q.id]


# ---- metrics (gate item 9) -------------------------------------------------------------------

def test_metrics_median_stale_and_per_agent(enabled_home, worker, store, monkeypatch):
    import time
    now = int(time.time())
    qs = Questions(store)
    a = ask(store, question="One?", options=("go", "hold"))
    qs.mark_parked([a.id], now=now - 1000)
    qs.answer(a.id, answer="go", device_id="d", now=now - 400)
    b = ask(store, question="Two?", options=("go", "hold"), category="other")
    qs.mark_parked([b.id], now=now - 90000)  # parked > 24 h and still open
    m = qs.metrics(days=7, now=now)
    assert m["answered"] == 1 and m["open"] == 1 and m["parked_over_24h"] == 1
    assert m["alert"] is False  # gate item 9 alerts above 5
    assert m["median_blocked_to_answered_s"] == 600
    assert m["per_agent"]["linus"]["asked"] == 2 and m["per_agent"]["linus"]["blocking"] == 1
    assert m["per_agent"]["linus"]["blocking_rate"] == 0.5


def test_metrics_alert_above_five(hermes_home, monkeypatch):
    import time
    from hermes_hq_connector.store import Store
    enable(hermes_home)
    monkeypatch.setenv("HERMES_KANBAN_TASK", "t_stale001")
    monkeypatch.setenv("HERMES_KANBAN_ASSIGNEE", "linus")
    store = Store()
    qs = Questions(store)
    now = int(time.time())
    for i in range(6):
        q = ask(store, question=f"Stale {i}?", options=("go", "hold"), category="other")
        qs.mark_parked([q.id], now=now - 3 * 86400)
    assert qs.metrics(days=7, now=now)["alert"] is True


# ---- rollout check (gate item 10) ------------------------------------------------------------

def test_rollout_status_reports_missing_plugin_and_feature(hermes_home):
    root = hermes_home
    (root / "profiles" / "linus").mkdir(parents=True)
    write_config(root / "profiles" / "linus", GOOD_CONFIG)
    status = rollout_status()
    assert status["count"] == 1 and status["all_plugin_enabled"] is False
    row = status["profiles"][0]
    assert "plugins.enabled does not include hq" in row["problems"]
    assert "platform_toolsets.cli does not include hq_questions" in row["problems"]
    assert row["feature_enabled"] is False


def test_rollout_status_accepts_a_configured_profile(hermes_home):
    root = hermes_home
    prof = root / "profiles" / "linus"
    (prof / "plugins").mkdir(parents=True)
    (prof / "plugins" / "hq").mkdir()
    write_config(prof, GOOD_CONFIG.replace(
        "hq:\n  public_origin: https://hq.test\n",
        "hq:\n  public_origin: https://hq.test\n  blocking_questions:\n    enabled: true\n")
        + "plugins:\n  enabled:\n    - hq\nplatform_toolsets:\n  cli:\n    - hermes-cli\n    - hq_questions\n")
    status = rollout_status()
    assert status["all_plugin_enabled"] is True
    assert status["feature_enabled_in"] == ["linus"]


def test_categories_constant_matches_the_spec():
    assert set(CATEGORIES) == {"prod", "spend", "external_publish", "legal", "security",
                               "data_destruction", "missing_fact", "other"}
