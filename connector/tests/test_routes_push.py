"""C2 HTTP routes through Hermes' real auth middlewares (same app as test_routes.py):
/inbox, /events/<e>, /push/registration, /decisions."""
from __future__ import annotations

import pytest
from conftest import fcm_token
from hqclient import DeviceClient
from test_routes import OP, ORIGIN, _pair_over_http, app, bearer, http  # noqa: F401  (fixtures)

from hermes_hq_connector.outbox import Outbox

H = "/api/plugins/hq"


@pytest.fixture
def phone(http):  # noqa: F811
    c = DeviceClient(ORIGIN)
    _pair_over_http(http, c)
    return c


def auth(c: DeviceClient) -> dict:
    return bearer(c.device_token())


DECISION = {"client_ref": "app-0000000001", "item_kind": "clarify", "item_ref": "req:42", "profile": "linus",
            "question_snapshot": "Which repo?", "options_snapshot": ["hq", "zim"], "recommended": "hq",
            "chosen": "zim"}


def test_inbox_lists_open_requests_and_needs_input_cards(http, phone, provider, kanban):  # noqa: F811
    from hermes_cli import kanban_db as kb
    out = Outbox(provider.store)
    out.add("clarify", dedupe_key="hi:c1", ref_id="c1", session_id="sess-c", profile="linus")
    out.add("approval", dedupe_key="hi:a1", ref_id="a1", session_id="sess-a", profile="nick")
    tid = kb.create_task(kanban, title="Choose a name", assignee="meredith")
    kb.block_task(kanban, tid, reason="Options:\n- A: Ndege\n- B: Shiri\nRecommended: A", kind="needs_input")
    r = http.get(f"{H}/inbox", headers=auth(phone))
    assert r.status_code == 200, r.text
    body = r.json()
    kinds = [(i["kind"], i["tier"]) for i in body["items"]]
    assert kinds[0] == ("approval", "T1")  # T1 first (AC-21)
    assert set(kinds) == {("approval", "T1"), ("clarify", "T0"), ("needs_input", "T0")}
    card = next(i for i in body["items"] if i["kind"] == "needs_input")
    assert card["task"]["title"] == "Choose a name" and card["task"]["reason"].startswith("Options:")
    assert card["target"] == {"type": "task", "board": "default", "task_id": tid}
    assert body["counts"] == {"open": 3, "t1": 1, "t0": 2}
    sess = next(i for i in body["items"] if i["kind"] == "approval")
    assert sess["target"] == {"type": "session", "session_id": "sess-a"} and "prompt" not in sess
    assert http.get(f"{H}/inbox").status_code == 401


def test_a_wait_in_a_room_renders_room_shaped_from_the_link(http, phone, provider, kanban):  # noqa: F811
    """C-6: the room-ness is a fact about the *wait*, resolved at read time — not the row's shape.

    A room member's approval fires the plain hook too (both key on ``hi:{request_id}``), so the row
    the phone is told about may be the plain one. The wire must still carry the room target and the
    room kind, or the same wait renders as a room approval or a chat approval depending on which
    process wrote first.
    """
    out = Outbox(provider.store)
    out.add("approval", dedupe_key="hi:r-room", ref_id="r-room", session_id="sess-room", profile="linus")
    out.link_room("r-room", "room_42")
    r = http.get(f"{H}/inbox", headers=auth(phone))
    assert r.status_code == 200, r.text
    item = next(i for i in r.json()["items"] if i["event_id"])
    assert (item["kind"], item["source"]) == ("room_approval", "room")
    assert item["target"] == {"type": "room", "room_id": "room_42"}
    ev = http.get(f"{H}/events/{item['event_id']}", headers=auth(phone)).json()
    assert ev["kind"] == "room_approval" and ev["target"] == {"type": "room", "room_id": "room_42"}
    assert "room_id" not in {k for k in ev if k == "dedupe_key"}, "the row is not pushed back out"
    # The link is the only place room-ness lives, so removing it restores the session target —
    # same row, same wait, nothing else changed.
    with provider.store._conn(write=True) as conn:
        conn.execute("DELETE FROM wait_rooms WHERE request_id = ?", ("r-room",))
    item = next(i for i in http.get(f"{H}/inbox", headers=auth(phone)).json()["items"] if i["event_id"])
    assert item["kind"] == "approval" and item["source"] == "session"
    assert item["target"] == {"type": "session", "session_id": "sess-room"}


def test_event_detail_open_resolved_gone(http, phone, provider):  # noqa: F811
    out = Outbox(provider.store)
    eid = out.add("approval", dedupe_key="hi:z", ref_id="z", session_id="sess-z", profile="linus")
    r = http.get(f"{H}/events/{eid}", headers=auth(phone))
    assert r.status_code == 200, r.text
    ev = r.json()
    assert ev["event_id"] == eid and ev["kind"] == "approval" and ev["channel"] == "hq.decisions.urgent"
    assert ev["state"] == "open" and ev["target"] == {"type": "session", "session_id": "sess-z"}
    assert ev["tier"] == "T1" and ev["v"] == 1 and ev["open_decisions"] == 1
    out.resolve_by_dedupe("hi:z", "approved")
    assert http.get(f"{H}/events/{eid}", headers=auth(phone)).json()["state"] == "resolved"
    gone = http.get(f"{H}/events/AAAAAAAAAAAAAAAAAAAAAA", headers=auth(phone))
    assert gone.status_code == 404 and gone.json() == {"error": "event_gone"}
    assert http.get(f"{H}/events/{eid}").status_code == 401


def test_push_registration_lifecycle(http, phone, provider):  # noqa: F811
    r = http.get(f"{H}/push/registration", headers=auth(phone))
    assert r.status_code == 200 and r.json()["registration"] is None and r.json()["relay_enrolled"] is False
    r = http.post(f"{H}/push/registration", headers=auth(phone),
                  json={"token": fcm_token(7), "platform": "fcm", "channels": ["hq.decisions.urgent"]})
    assert r.status_code == 200, r.text
    reg = r.json()["registration"]
    assert reg["channels"] == ["hq.decisions.urgent", "hq.security"] and reg["state"] == "pending"
    assert fcm_token(7) not in r.text  # the token is never echoed back
    r = http.delete(f"{H}/push/registration", headers=auth(phone))
    assert r.json() == {"removed": True}
    from hermes_hq_connector.push import PushRegistry
    assert PushRegistry(provider.store).tombstones() == [fcm_token(7)]


@pytest.mark.parametrize("body,status", [
    ({"token": "short", "platform": "fcm"}, 422),
    ({"token": fcm_token(1), "platform": "webpush"}, 422),
    ({"token": fcm_token(1), "platform": "fcm", "channels": ["hq.nope"]}, 422),
    ({"token": fcm_token(1), "platform": "fcm", "backend_id": "x"}, 400),
])
def test_push_registration_validation(http, phone, body, status):  # noqa: F811
    assert http.post(f"{H}/push/registration", headers=auth(phone), json=body).status_code == status


def test_push_registration_is_rate_limited_per_device(http, phone):  # noqa: F811
    codes = [http.post(f"{H}/push/registration", headers=auth(phone),
                       json={"token": fcm_token(i), "platform": "fcm"}).status_code for i in range(21)]
    assert codes[:20] == [200] * 20 and codes[20] == 429


def test_operator_sessions_cannot_register_or_decide(http):  # noqa: F811
    assert http.post(f"{H}/push/registration", headers=OP, json={"token": fcm_token(1), "platform": "fcm"}).status_code == 403
    assert http.post(f"{H}/decisions", headers=OP, json=DECISION).status_code == 403
    assert http.get(f"{H}/decisions", headers=OP).status_code == 200  # history is readable by the operator


def test_decision_flow_records_device_from_the_session(http, phone, provider):  # noqa: F811
    r = http.post(f"{H}/decisions", headers=auth(phone), json=DECISION)
    assert r.status_code == 201, r.text
    d = r.json()
    assert d["decided_by"] == {"device_id": phone.device_id, "owner_label": "Kuda S26"}
    assert d["backend_id"] == provider.store.install_id() and d["surface"] == "hq"
    assert d["delivery_result"] is None and d["question_snapshot"] == "Which repo?"
    again = http.post(f"{H}/decisions", headers=auth(phone), json=DECISION)
    assert again.status_code == 200 and again.json()["decision_id"] == d["decision_id"]
    r = http.post(f"{H}/decisions/{d['decision_id']}/delivery", headers=auth(phone),
                  json={"result": "superseded", "reason": "answered on Desktop"})
    assert r.status_code == 200 and r.json()["delivery_result"] == "superseded"
    r = http.post(f"{H}/decisions/{d['decision_id']}/delivery", headers=auth(phone), json={"result": "ok"})
    assert r.status_code == 409 and r.json() == {"error": "delivery_closed"}
    other = DeviceClient(ORIGIN)
    _pair_over_http(http, other)
    r = http.post(f"{H}/decisions/{d['decision_id']}/delivery", headers=auth(other), json={"result": "failed"})
    assert r.status_code == 403
    hist = http.get(f"{H}/decisions?profile=linus&kind=clarify", headers=auth(other)).json()
    assert [x["decision_id"] for x in hist["decisions"]] == [d["decision_id"]]
    assert http.get(f"{H}/decisions?kind=approval", headers=auth(other)).json()["decisions"] == []
    one = http.get(f"{H}/decisions/{d['decision_id']}", headers=auth(other))
    assert one.status_code == 200 and one.json()["deliveries"][0]["reason"] == "answered on Desktop"
    audit = (provider.store.path.parent / "audit.log").read_text()
    assert "decision_recorded" in audit and "Which repo" not in audit


def test_decisions_have_no_update_or_delete_route(app):  # noqa: F811
    methods = {}
    for route in app.routes:
        path = getattr(route, "path", "")
        if path.startswith(f"{H}/decisions"):
            methods.setdefault(path, set()).update(getattr(route, "methods", set()))
    assert methods == {f"{H}/decisions": {"GET", "POST"}, f"{H}/decisions/{{decision_id}}": {"GET"},
                       f"{H}/decisions/{{decision_id}}/delivery": {"POST"}}


def test_bad_decision_bodies(http, phone):  # noqa: F811
    r = http.post(f"{H}/decisions", headers=auth(phone), json=dict(DECISION, item_kind="approval", chosen="always"))
    assert r.status_code == 422 and r.json() == {"error": "approval_choice_not_allowed"}
    r = http.post(f"{H}/decisions", headers=auth(phone), json=dict(DECISION, decided_by="d_someone"))
    assert r.status_code == 400
    r = http.post(f"{H}/decisions", headers={**auth(phone), "Content-Type": "application/json"}, content=b"{nope")
    assert r.status_code == 400


def test_capabilities_reports_push_state(http, phone):  # noqa: F811
    caps = http.get(f"{H}/capabilities", headers=auth(phone)).json()
    assert "push" in caps
