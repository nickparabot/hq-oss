"""The offer routes: one tap, one board write, one decision record (spec §8.1, AC-OF-9..14).

Checked through Hermes' real auth middlewares, like ``test_questions_routes.py``:

* only a paired device may read or answer (403 for the operator session, 401 unauthenticated);
* the decision record comes first and must say exactly what the route is about to deliver;
* an offer lands in ``/inbox`` as tier ``O`` and **not** in the T1 count or the badge;
* the answer closes the decision with ``ok | superseded | expired | failed``.
"""
from __future__ import annotations

import pytest
from conftest import GOOD_CONFIG, write_config
from hqclient import DeviceClient
from test_routes import OP, ORIGIN, _pair_over_http, app, bearer, http  # noqa: F401  (fixtures)

from hermes_hq_connector.briefs import BriefLog
from hermes_hq_connector.offers import Offers

H = "/api/plugins/hq"


@pytest.fixture(autouse=True)
def _reset_limiters():
    from hermes_hq_connector.routes_offers import answer_limiter, read_limiter
    answer_limiter.reset()
    read_limiter.reset()
    yield
    answer_limiter.reset()
    read_limiter.reset()


@pytest.fixture
def enabled(hermes_home):
    write_config(hermes_home, GOOD_CONFIG.replace(
        "  public_origin: https://hq.test\n",
        "  public_origin: https://hq.test\n  offers:\n    enabled: true\n"))
    return hermes_home


@pytest.fixture
def phone(http):  # noqa: F811
    c = DeviceClient(ORIGIN)
    _pair_over_http(http, c)
    return c


def auth(c: DeviceClient) -> dict:
    return bearer(c.device_token())


@pytest.fixture
def offer(store):
    brief = BriefLog(store).publish(kind="daily", title="Daily 2026-11-12",
                                    body="chase the photos", profile="meredith")
    o, _ = Offers(store).raise_offer(profile="linus", trigger="follow_up",
                                     evidence=f"brief:{brief.id}",
                                     ask="Chase Ayanda for the salon photos",
                                     why="Monday's brief said due Wednesday",
                                     action="create_card",
                                     card_title="Chase Ayanda for the salon photos")
    return o


_REF_N = [0]


def decided(http, phone, offer, chosen, *, item_kind="offer", item_ref=None, free_text=None):  # noqa: F811
    _REF_N[0] += 1
    body = {"client_ref": f"appo-{offer.id[-10:]}-{_REF_N[0]:04d}", "item_kind": item_kind,
            "item_ref": item_ref or f"offer:{offer.id}", "profile": offer.profile,
            "question_snapshot": offer.ask, "options_snapshot": ["accept", "decline", "snooze"],
            "chosen": chosen}
    if free_text is not None:
        body["free_text"] = free_text
    return http.post(f"{H}/decisions", headers=auth(phone), json=body)


def answered(http, phone, offer, chosen, **body):  # noqa: F811
    did = decided(http, phone, offer, chosen, free_text=body.get("note")).json()["decision_id"]
    return http.post(f"{H}/offers/{offer.id}/answer", headers=auth(phone),
                     json={"decision_id": did, "choice": chosen.split(":")[0], **body})


# ---- auth ------------------------------------------------------------------------------------

def test_the_operator_session_cannot_read_or_answer_an_offer(http, enabled, offer):  # noqa: F811
    assert http.get(f"{H}/offers", headers=OP).status_code == 403
    r = http.post(f"{H}/offers/{offer.id}/answer", headers=OP,
                  json={"decision_id": "dec_" + "a" * 22, "choice": "accept"})
    assert r.status_code == 403


def test_an_unauthenticated_caller_gets_nothing(http, enabled, offer):  # noqa: F811
    assert http.get(f"{H}/offers").status_code == 401


# ---- the surface -----------------------------------------------------------------------------

def test_the_inbox_lists_an_offer_as_tier_o_and_never_in_the_t1_count(http, enabled, phone, offer):  # noqa: F811
    body = http.get(f"{H}/inbox", headers=auth(phone)).json()
    rows = [i for i in body["items"] if i["kind"] == "offer"]
    assert len(rows) == 1
    row = rows[0]
    assert row["tier"] == "O"
    assert row["item_ref"] == f"offer:{offer.id}"
    assert row["target"] == {"type": "offer", "offer_id": offer.id}
    assert row["offer"]["action_line"] == "Accept: create a card and start it"
    assert body["counts"]["t1"] == 0
    assert body["counts"]["open"] == 1


def test_the_offers_list_answers_with_the_group_and_its_counts(http, enabled, phone, offer):  # noqa: F811
    body = http.get(f"{H}/offers", headers=auth(phone)).json()
    assert [o["id"] for o in body["offers"]] == [offer.id]
    assert body["counts"] == {"open": 1, "snoozed": 0, "awake": 1}
    one = http.get(f"{H}/offers/{offer.id}", headers=auth(phone)).json()
    assert one["offer"]["ask"] == offer.ask
    assert [e["kind"] for e in one["events"]] == ["raised"]


# ---- AC-26 ordering and the three answers ----------------------------------------------------

def test_the_decision_record_is_required_and_must_match(http, enabled, phone, offer, store):  # noqa: F811
    r = http.post(f"{H}/offers/{offer.id}/answer", headers=auth(phone),
                  json={"decision_id": "dec_" + "b" * 22, "choice": "accept"})
    assert r.status_code == 409 and r.json()["error"] == "decision_required"
    # A record for another item, or with another chosen value, is a mismatch: nothing is written.
    did = decided(http, phone, offer, "decline:not_now").json()["decision_id"]
    r = http.post(f"{H}/offers/{offer.id}/answer", headers=auth(phone),
                  json={"decision_id": did, "choice": "accept"})
    assert r.status_code == 409 and r.json()["error"] == "decision_mismatch"
    assert Offers(store).get(offer.id).state == "open"


def test_accept_creates_one_card_and_closes_the_record_ok(http, enabled, phone, offer, kanban):  # noqa: F811
    from hermes_cli import kanban_db as kb
    before = {t.id for t in kb.list_tasks(kanban)}
    r = answered(http, phone, offer, "accept")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["delivery"] == "ok" and body["card_id"]
    assert body["offer"]["state"] == "accepted"
    assert set(t.id for t in kb.list_tasks(kanban)) - before == {body["card_id"]}
    log = http.get(f"{H}/decisions", headers=auth(phone)).json()
    row = log["decisions"][0]
    assert row["item_kind"] == "offer" and row["item_ref"] == f"offer:{offer.id}"
    assert row["delivery_result"] == "ok"


def test_a_second_answer_is_superseded_and_delivers_nothing(http, enabled, phone, offer):  # noqa: F811
    assert answered(http, phone, offer, "decline:not_now", reason="not_now").status_code == 200
    # The same answer again is idempotent (a retried tap); a *different* answer is superseded.
    assert answered(http, phone, offer, "decline:not_now", reason="not_now").status_code == 200
    r = answered(http, phone, offer, "decline:never", reason="never")
    assert r.status_code == 409 and r.json()["error"] == "already_answered"
    log = http.get(f"{H}/decisions", headers=auth(phone)).json()["decisions"]
    assert log[0]["delivery_result"] == "superseded"


def test_an_expired_offer_records_expired(http, enabled, phone, store):  # noqa: F811
    brief = BriefLog(store).publish(kind="daily", title="Old", body="x")
    offer, _ = Offers(store).raise_offer(profile="linus", trigger="follow_up",
                                         evidence=f"brief:{brief.id}", ask="Old idea",
                                         action="create_card", card_title="Old idea",
                                         now=1000)
    r = answered(http, phone, offer, "accept")
    assert r.status_code == 409 and r.json()["error"] == "expired"
    log = http.get(f"{H}/decisions", headers=auth(phone)).json()["decisions"]
    assert log[0]["delivery_result"] == "expired"


def test_decline_records_the_reason_and_the_note(http, enabled, phone, offer):  # noqa: F811
    r = answered(http, phone, offer, "decline:wrong_approach", reason="wrong_approach",
                 note="too early")
    assert r.status_code == 200, r.text
    assert r.json()["offer"]["state"] == "declined"
    assert r.json()["offer"]["reason"] == "wrong_approach"
    assert r.json()["offer"]["note"] == "too early"


def test_a_third_snooze_is_refused(http, enabled, phone, store):  # noqa: F811
    import time as _t
    brief = BriefLog(store).publish(kind="daily", title="Later", body="x")
    o, _ = Offers(store).raise_offer(profile="linus", trigger="follow_up",
                                     evidence=f"brief:{brief.id}", ask="Later idea",
                                     action="create_card", card_title="Later idea")
    first = answered(http, phone, o, "snooze:1", snooze=1)
    assert first.status_code == 200, first.text
    assert first.json()["snoozed_until"]
    assert answered(http, phone, o, "snooze:2", snooze=2).status_code == 200
    third = answered(http, phone, o, "snooze:1", snooze=1)
    assert third.status_code == 409 and third.json()["error"] == "snooze_limit"


def test_an_offer_answered_elsewhere_is_superseded_in_the_inbox(http, enabled, phone, offer):  # noqa: F811
    assert answered(http, phone, offer, "accept").status_code == 200
    assert http.get(f"{H}/inbox", headers=auth(phone)).json()["items"] == []


def test_the_push_event_detail_reports_the_group_not_an_action(http, enabled, phone, offer, store):  # noqa: F811
    from hermes_hq_connector.outbox import Outbox
    with store._conn() as conn:
        event = conn.execute("SELECT id FROM push_events WHERE kind = 'offer'").fetchone()
    body = http.get(f"{H}/events/{event['id']}", headers=auth(phone)).json()
    assert body["kind"] == "offer" and body["tier"] == "O"
    assert body["target"] == {"type": "offers", "open": 1}
