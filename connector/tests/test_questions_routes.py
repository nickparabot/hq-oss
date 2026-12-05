"""Phase 1a HTTP surface: the answer route is the only resolve path, and nothing else resolves.

Anton's ship gates checked here, through Hermes' real auth middlewares (same app as
``test_routes.py``):

- **A1 condition 3** -- ``POST /questions/<id>/answer`` requires a *paired device* session. The
  operator/dashboard session is refused (403) and an unauthenticated caller never reaches the
  route (401). There is no route, verb or tool that resolves a question another way.
- **A1 condition 2** -- answering a question is not an authorization. An open approval wait is
  still open after a question is answered, and the answer endpoint touches no approval state.
- **A1 condition 1** -- every answer is returned and stored as unsigned (``verified=false``, the
  ``answered via HQ (unsigned, pre-1-sec)`` label), and the card comment says the same.
- **AC-26 ordering** -- the decision record comes first and must belong to this device, this
  question and this choice; a mismatch is 409 and nothing is written.
- **Gate item 8** -- the Inbox pins the question with its real choices (no countdown, no free
  comment box) and **gate item 9** -- ``/questions/metrics``.
"""
from __future__ import annotations

import pytest
from conftest import GOOD_CONFIG, write_config
from hqclient import DeviceClient
from test_routes import OP, ORIGIN, _pair_over_http, app, bearer, http  # noqa: F401  (fixtures)

from hermes_hq_connector import questions as Q
from hermes_hq_connector.outbox import Outbox
from hermes_hq_connector.questions import Questions, WorkerIdentity, load_policy

H = "/api/plugins/hq"


@pytest.fixture(autouse=True)
def _reset_limiters():
    from hermes_hq_connector.routes_questions import answer_limiter, read_limiter
    answer_limiter.reset()
    read_limiter.reset()
    yield
    answer_limiter.reset()
    read_limiter.reset()


@pytest.fixture
def enabled(hermes_home):
    """The feature on for this throwaway home (what a profile config looks like after rollout)."""
    write_config(hermes_home, GOOD_CONFIG.replace(
        "  public_origin: https://hq.test\n",
        "  public_origin: https://hq.test\n  blocking_questions:\n    enabled: true\n"))
    return hermes_home


@pytest.fixture
def phone(http):  # noqa: F811
    c = DeviceClient(ORIGIN)
    _pair_over_http(http, c)
    return c


@pytest.fixture
def other_phone(http):  # noqa: F811
    c = DeviceClient(ORIGIN)
    _pair_over_http(http, c)
    return c


def auth(c: DeviceClient) -> dict:
    return bearer(c.device_token())


def ident(task_id: str, *, board: str = "default", profile: str = "linus") -> WorkerIdentity:
    return WorkerIdentity(profile=profile, agent=profile, board=board, task_id=task_id,
                          run_id="77", session_id="")


def ask(store, task_id: str, *, question="Deploy the wallet fix to prod now?",
        options=("go", "hold"), category="prod", checkpoint="state: half way", **kw):
    return Questions(store).create(identity=ident(task_id), policy=load_policy(),
                                   question=question, options=list(options), category=category,
                                   checkpoint=checkpoint, **kw)


def parked(store, task_id: str, **kw):
    """A question that has already been parked through ``kanban_schedule``."""
    q = ask(store, task_id, **kw)
    Questions(store).mark_parked([q.id])
    return q


_REF_N = [0]


def decided(http, phone, q, chosen: str, *, kind="question", ref=None, free_text=None):  # noqa: F811
    # A decision is deduped on client_ref, so every record needs its own (as the app generates one
    # per tap).
    _REF_N[0] += 1
    body = {"client_ref": f"app-{q.id[-10:]}-{_REF_N[0]:04d}", "item_kind": kind,
            "item_ref": ref or f"question:{q.id}", "profile": q.profile,
            "question_snapshot": q.question, "options_snapshot": list(q.options),
            "recommended": q.recommended, "chosen": chosen}
    if free_text is not None:
        body["free_text"] = free_text
    return http.post(f"{H}/decisions", headers=auth(phone), json=body)


def answer(http, phone, q, chosen, **kw):  # noqa: F811
    did = decided(http, phone, q, chosen, **kw).json()["decision_id"]
    return http.post(f"{H}/questions/{q.id}/answer", headers=auth(phone),
                     json={"decision_id": did, "answer": chosen})


def parked_card(kanban, title="Deploy the wallet fix"):
    """A real card, parked in ``scheduled`` the way the 1a flow parks it."""
    from hermes_cli import kanban_db as kb
    tid = kb.create_task(kanban, title=title, assignee="linus")
    assert kb.schedule_task(kanban, tid, reason="hq-question:q_x (answer in HQ Inbox)")
    return tid


# ---- A1 condition 3: the device session is the only resolve path --------------------------------

def test_the_operator_session_cannot_answer(http, enabled, store, kanban):  # noqa: F811
    tid = parked_card(kanban)
    q = parked(store, tid)
    r = http.post(f"{H}/questions/{q.id}/answer", headers=OP,
                  json={"decision_id": "dec_" + "a" * 22, "answer": "go"})
    assert r.status_code == 403
    assert Questions(store).get(q.id).state == "open"
    assert Questions(store).get(q.id).answer is None


def test_an_unauthenticated_caller_cannot_even_read_the_question(http, enabled, store, kanban):  # noqa: F811
    tid = parked_card(kanban)
    q = parked(store, tid)
    assert http.get(f"{H}/questions").status_code == 401
    assert http.get(f"{H}/questions/{q.id}").status_code == 401
    assert http.post(f"{H}/questions/{q.id}/answer", json={"answer": "go"}).status_code == 401


def test_there_is_no_other_route_that_resolves_a_question(http, phone, enabled, store, kanban):  # noqa: F811
    tid = parked_card(kanban)
    q = parked(store, tid)
    # The candidate shortcuts a chat surface or a dashboard button would use. Each is absent, not
    # merely unauthorised: 404/405 from the router itself.
    for path, body in ((f"{H}/questions/{q.id}", {"answer": "go"}),
                       (f"{H}/questions/{q.id}/resolve", {"answer": "go"}),
                       (f"{H}/questions/{q.id}/unblock", {}),
                       (f"{H}/inbox/question:{q.id}/answer", {"answer": "go"})):
        r = http.post(path, headers=auth(phone), json=body)
        assert r.status_code in (404, 405), (path, r.status_code, r.text)
    assert Questions(store).get(q.id).state == "open"


# ---- AC-26: the decision record comes first, and it must match --------------------------------

def test_answer_requires_a_decision_record_from_this_device(http, phone, other_phone, enabled,  # noqa: F811
                                                           store, kanban):
    tid = parked_card(kanban)
    q = parked(store, tid)
    r = http.post(f"{H}/questions/{q.id}/answer", headers=auth(phone),
                  json={"decision_id": "", "answer": "go"})
    assert r.status_code == 409 and r.json()["error"] == "decision_required"

    did = decided(http, other_phone, q, "go").json()["decision_id"]
    r = http.post(f"{H}/questions/{q.id}/answer", headers=auth(phone),
                  json={"decision_id": did, "answer": "go"})
    assert r.status_code == 409 and r.json()["error"] == "decision_required"
    assert Questions(store).get(q.id).state == "open"


def test_answer_refuses_a_decision_for_another_item_or_choice(http, phone, enabled, store,  # noqa: F811
                                                              kanban):
    tid = parked_card(kanban)
    q = parked(store, tid)
    # Another item entirely.
    did = decided(http, phone, q, "go", ref="question:q_notthisone123").json()["decision_id"]
    r = http.post(f"{H}/questions/{q.id}/answer", headers=auth(phone),
                  json={"decision_id": did, "answer": "go"})
    assert r.status_code == 409 and r.json()["error"] == "decision_mismatch"
    # A decision of another kind (an approval) cannot be spent on a question.
    did = decided(http, phone, q, "go", kind="needs_input").json()["decision_id"]
    r = http.post(f"{H}/questions/{q.id}/answer", headers=auth(phone),
                  json={"decision_id": did, "answer": "go"})
    assert r.status_code == 409 and r.json()["error"] == "decision_mismatch"
    # A decision for this item but a different choice than the route delivers.
    did = decided(http, phone, q, "hold").json()["decision_id"]
    r = http.post(f"{H}/questions/{q.id}/answer", headers=auth(phone),
                  json={"decision_id": did, "answer": "go"})
    assert r.status_code == 409 and r.json()["error"] == "decision_mismatch"
    assert Questions(store).get(q.id).state == "open"


def test_answer_body_is_strict(http, phone, enabled, store, kanban):  # noqa: F811
    tid = parked_card(kanban)
    q = parked(store, tid)
    did = decided(http, phone, q, "go").json()["decision_id"]
    for body in ({"decision_id": did, "answer": "go", "verified": True},
                 {"decision_id": did, "answer": ["go"]},
                 {"decision_id": did, "answer": "go", "signature": "x"}):
        r = http.post(f"{H}/questions/{q.id}/answer", headers=auth(phone), json=body)
        assert r.status_code == 400 and r.json()["error"] == "invalid_request", body
    assert Questions(store).get(q.id).state == "open"


# ---- the happy path: answer -> comment -> unblock ----------------------------------------------

def test_answer_posts_the_comment_and_unblocks_the_card(http, phone, enabled, provider, kanban):  # noqa: F811
    from hermes_cli import kanban_db as kb
    tid = parked_card(kanban)
    q = parked(provider.store, tid)
    r = answer(http, phone, q, "go")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["created"] is True
    assert body["verified"] is False and body["label"] == Q.UNSIGNED_LABEL
    assert body["comment_posted"] is True and body["unblocked"] is True
    assert body["question"]["answer"] == "go" and body["question"]["state"] == "answered"
    assert body["question"]["verified"] is False
    assert body["question"]["answer_label"] == Q.UNSIGNED_LABEL
    assert "signature" not in body["question"]  # 1a has none: it is not a signed resolve

    comments = kb.list_comments(kanban, tid)
    assert comments[-1].author == "hq"
    assert comments[-1].body.startswith("Answered via HQ (Kuda S26, unsigned, pre-1-sec): go")
    assert comments[-1].body == "Answered via HQ (Kuda S26, unsigned, pre-1-sec): go"

    task = kb.get_task(kanban, tid)
    assert task.status == "ready", task.status  # resumed: the dispatcher can pick it up again


def test_a_short_fact_answer_is_delivered_and_a_long_one_is_only_a_note(http, phone, enabled,  # noqa: F811
                                                                       provider, kanban):
    from hermes_cli import kanban_db as kb
    tid = parked_card(kanban)
    q = parked(provider.store, tid, question="Which commit is the rollback target?",
               options=(), category="missing_fact")
    r = answer(http, phone, q, "4f2c1ab")
    assert r.status_code == 200, r.text
    assert r.json()["question"]["answer_kind"] == "fact"
    assert "4f2c1ab" in kb.list_comments(kanban, tid)[-1].body


def test_a_second_device_cannot_overwrite_the_first_answer(http, phone, other_phone, enabled,  # noqa: F811
                                                           provider, kanban):
    tid = parked_card(kanban)
    q = parked(provider.store, tid)
    assert answer(http, phone, q, "go").status_code == 200
    r = answer(http, other_phone, q, "hold")
    assert r.status_code == 409 and r.json()["error"] == "already_answered"
    assert Questions(provider.store).get(q.id).answer == "go"


def test_an_idempotent_retry_answers_once(http, phone, enabled, provider, kanban):  # noqa: F811
    from hermes_cli import kanban_db as kb
    tid = parked_card(kanban)
    q = parked(provider.store, tid)
    did = decided(http, phone, q, "go").json()["decision_id"]
    body = {"decision_id": did, "answer": "go"}
    first = http.post(f"{H}/questions/{q.id}/answer", headers=auth(phone), json=body)
    again = http.post(f"{H}/questions/{q.id}/answer", headers=auth(phone), json=body)
    assert first.status_code == 200 and first.json()["created"] is True
    assert again.status_code == 200 and again.json()["created"] is False
    assert len([c for c in kb.list_comments(kanban, tid)
                if c.body.startswith("Answered via HQ")]) == 1


# ---- A1 condition 2: an answer is not an authorization ----------------------------------------

def test_answering_a_question_does_not_satisfy_an_approval(http, phone, enabled, provider,  # noqa: F811
                                                           kanban):
    out = Outbox(provider.store)
    event = out.add("approval", dedupe_key="hi:prod-deploy", ref_id="req-prod-1",
                    session_id="sess-prod", profile="linus")
    tid = parked_card(kanban)
    q = parked(provider.store, tid, category="prod")
    assert answer(http, phone, q, "go").status_code == 200
    # The approval wait is untouched: still open, still unanswered, and no decision record of the
    # approval kind exists. The agent's own fail-closed gate still runs.
    open_refs = [e.id for e in out.open_requests()]
    assert event in open_refs
    kinds = [d.item_kind for d in __import__("hermes_hq_connector.decisions", fromlist=["DecisionLog"])
             .DecisionLog(provider.store).list()]
    assert "approval" not in kinds


# ---- gate item 8: the Inbox pins it with real choices, no countdown --------------------------

def test_inbox_pins_the_open_question_with_its_choices(http, phone, enabled, provider, kanban):  # noqa: F811
    tid = parked_card(kanban)
    q = parked(provider.store, tid, question="Deploy the wallet fix to prod now?",
               options=("go", "hold"), recommended="hold")
    body = http.get(f"{H}/inbox", headers=auth(phone)).json()
    item = next(i for i in body["items"] if i["kind"] == "question")
    assert item["source"] == "question" and item["tier"] == "T1"  # pinned with the approvals
    assert item["target"] == {"type": "question", "question_id": q.id, "board": "default",
                              "task_id": tid}
    qd = item["question"]
    assert qd["options"] == ["go", "hold"] and qd["recommended"] == "hold"
    assert qd["verified"] is False and qd["label"] == Q.UNSIGNED_LABEL
    assert qd["task_id"] == tid and qd["agent"] == "linus"
    # No countdown anywhere: a question never expires (spec §2), so the app must not draw a clock.
    blob = str(body).lower()
    for word in ("countdown", "expires_at", "timeout", "deadline"):
        assert word not in blob
    # Answered questions leave the Inbox.
    assert answer(http, phone, q, "go").status_code == 200
    after = http.get(f"{H}/inbox", headers=auth(phone)).json()
    assert [i["kind"] for i in after["items"] if i["kind"] == "question"] == []


def test_question_detail_and_list(http, phone, enabled, provider, kanban):  # noqa: F811
    tid = parked_card(kanban)
    q = parked(provider.store, tid)
    r = http.get(f"{H}/questions/{q.id}", headers=auth(phone))
    assert r.status_code == 200
    detail = r.json()["question"]
    assert detail["checkpoint_sha"] and detail["brief"]["agent"] == "linus"
    assert detail["verified"] is False and r.json()["label"] == Q.UNSIGNED_LABEL
    listed = http.get(f"{H}/questions", headers=auth(phone)).json()
    assert [x["question_id"] for x in listed["questions"]] == [q.id]
    assert listed["questions"][0].get("answer") is None
    assert http.get(f"{H}/questions/q_nosuchquestion", headers=auth(phone)).status_code == 404
    assert http.get(f"{H}/questions", headers=auth(phone), params={"state": "nope"}).status_code == 422


# ---- gate item 9: metrics over HTTP ---------------------------------------------------------

def test_metrics_over_http(http, phone, enabled, provider, kanban):  # noqa: F811
    tid = parked_card(kanban)
    a = parked(provider.store, tid, question="One?", options=("go", "hold"))
    parked(provider.store, tid, question="Two?", options=("go", "hold"), category="other")
    assert answer(http, phone, a, "go").status_code == 200
    m = http.get(f"{H}/questions/metrics", headers=auth(phone)).json()
    assert m["answered"] == 1 and m["open"] == 1
    assert m["alert"] is False
    assert m["per_agent"]["linus"]["asked"] == 2 and m["per_agent"]["linus"]["blocking"] == 1
    assert http.get(f"{H}/questions/metrics", headers=OP).status_code == 403


# ---- failure paths never lose or forge an answer --------------------------------------------

def test_an_unblocked_card_whose_question_is_still_open_is_detectable(http, phone, enabled,  # noqa: F811
                                                                     provider, kanban):
    """A CLI/dashboard unblock that got past the containment leaves an answer-less resume.

    The connector cannot refuse that transition (K1 = NO, PR #245 §0.4), so the detector is the
    reconciliation: an ``answered`` row without an accept line, or an open row on a card that is
    no longer parked. Here the second: the row stays open and the card is resumable, which is
    exactly the state the resumed-run containment refuses.
    """
    from hermes_cli import kanban_db as kb
    tid = parked_card(kanban)
    q = parked(provider.store, tid)
    assert kb.unblock_task(kanban, tid)  # the human CLI path, simulated
    assert Questions(provider.store).open_for_task("default", tid)[0].id == q.id
    assert Questions(provider.store).get(q.id).state == "open"


def test_a_question_that_was_never_parked_cannot_be_answered(http, phone, enabled, provider,  # noqa: F811
                                                             kanban):
    tid = parked_card(kanban)
    q = ask(provider.store, tid)  # created by kanban_ask, park not landed yet
    r = answer(http, phone, q, "go")
    assert r.status_code == 409 and r.json()["error"] == "not_open"
    assert Questions(provider.store).get(q.id).state == "pending_park"
