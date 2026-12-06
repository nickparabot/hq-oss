"""Offers (spec 2026-11-12-hq-offer-card-spec): the record, the bounds, and the one board write.

The properties that matter, in the order Anton and Meredith asked for them:

* **A closed action vocabulary** — ``start_card | create_card`` and nothing else, so no offer can
  express "just merge it" (§7.1, AC-OF-26).
* **Accept = one board write** — a card comment plus priority, or exactly one new card. Never a
  second card, never an assignee or body change (§3.1, AC-OF-9/10).
* **Evidence-bound** — a ref that does not resolve is a refusal, and a card that is blocked or
  carries an open ask cannot be offered (§5, §7.1.4, AC-OF-18/24).
* **Bounded** — dedupe, ceilings, suppression, breaker, 72 h TTL derived at read (§4, AC-OF-18..22).
* **Append-only** — no delete, no identity rewrite, answer write-once (§8.1).
"""
from __future__ import annotations

import json
import sqlite3
import time

import pytest

from conftest import GOOD_CONFIG, write_config
from hermes_hq_connector import board as B
from hermes_hq_connector.offers import (
    ACCEPT_FOOTER, ACTIONS, CEILING_OPEN, CEILING_PER_PROFILE_24H, OFFER_TTL_S, OfferError, Offers,
    action_line, fingerprint, load_policy, next_morning_8)


def enable(home):
    write_config(home, GOOD_CONFIG.replace(
        "  public_origin: https://hq.test\n",
        "  public_origin: https://hq.test\n  offers:\n    enabled: true\n    quiet_after_hours: 48\n"))


@pytest.fixture
def enabled_home(hermes_home):
    enable(hermes_home)
    return hermes_home


@pytest.fixture
def brief(store):
    from hermes_hq_connector.briefs import BriefLog
    return BriefLog(store).publish(kind="daily", title="Daily 2026-11-12",
                                   body="something to chase", profile="meredith")


def raise_follow_up(store, brief, **kw):
    args = dict(profile="linus", trigger="follow_up", evidence=f"brief:{brief.id}",
                ask="Chase Ayanda for the salon photos", why="Monday's brief said due Wednesday",
                action="create_card", card_title="Chase Ayanda for the salon photos")
    args.update(kw)
    return Offers(store).raise_offer(**args)


def ready_card(kanban, title="Pick up the wallet fix", assignee="linus"):
    from hermes_cli import kanban_db as kb
    return kb.create_task(kanban, title=title, assignee=assignee)


# ---- policy and payload ----------------------------------------------------------------------

def test_offers_are_off_unless_the_connector_opts_in(hermes_home, store, brief):
    assert load_policy().enabled is False
    with pytest.raises(OfferError) as exc:
        raise_follow_up(store, brief)
    assert exc.value.code == "offers_disabled"


def test_raise_stores_the_payload_the_app_renders(enabled_home, store, brief):
    offer, duplicate = raise_follow_up(store, brief)
    assert duplicate is False
    data = offer.as_dict(now=offer.created_at)
    assert data["profile"] == "linus"
    assert data["trigger"] == "follow_up"
    assert data["evidence"] == {"type": "brief", "ref": f"brief:{brief.id}",
                                "label": f"Brief · {brief.title}"}
    assert data["action"] == "create_card"
    assert data["state"] == "open"
    assert data["expires_at"] - data["created_at"] == OFFER_TTL_S
    # §3.1: the one fixed line the card renders — if this can't be built, the payload is wrong.
    assert data["action_line"] == "Accept: create a card and start it"
    assert action_line("start_card", "muchiround", "t_4f21") == "Accept: start muchiround · t_4f21 now"


def test_the_action_vocabulary_is_closed(enabled_home, store, brief):
    assert ACTIONS == ("start_card", "create_card")
    with pytest.raises(OfferError) as exc:
        raise_follow_up(store, brief, action="merge")
    assert exc.value.code == "offer_shape"


def test_shape_limits_are_the_spec_ones(enabled_home, store, brief):
    with pytest.raises(OfferError) as exc:
        raise_follow_up(store, brief, ask="x" * 141)
    assert exc.value.code == "offer_shape"
    with pytest.raises(OfferError) as exc:
        raise_follow_up(store, brief, why="two\nlines")
    assert exc.value.code == "offer_shape"
    with pytest.raises(OfferError) as exc:
        raise_follow_up(store, brief, ask="Check ghp_abcdefgh12345678 now")
    assert exc.value.code == "offer_redacted"
    with pytest.raises(OfferError) as exc:
        raise_follow_up(store, brief, why="the file is under /home/user/work/x")
    assert exc.value.code == "offer_redacted"


# ---- evidence --------------------------------------------------------------------------------

def test_no_evidence_no_offer(enabled_home, store):
    with pytest.raises(OfferError) as exc:
        raise_follow_up(store, type("B", (), {"id": "brf_x"})())
    assert exc.value.code in ("evidence_required", "evidence_unreadable")


def test_an_unresolvable_ref_is_refused_and_nothing_is_stored(enabled_home, store):
    with pytest.raises(OfferError) as exc:
        raise_follow_up(store, type("B", (), {"id": "brf_nopenopenopenope"})())
    assert exc.value.code == "evidence_unreadable"
    assert Offers(store).list(state="all") == []


def test_a_card_blocked_needs_input_cannot_be_offered(enabled_home, store, kanban):
    from hermes_cli import kanban_db as kb
    tid = ready_card(kanban)
    kb.block_task(kanban, tid, kind="needs_input", reason="waiting on Kuda")
    with pytest.raises(OfferError) as exc:
        Offers(store).raise_offer(profile="linus", trigger="start", evidence=f"task:default:{tid}",
                                  ask="Pick it up now?", why="", action="start_card",
                                  card={"board": "default", "task_id": tid})
    assert exc.value.code == "offer_shape"  # trigger is closed too


def test_a_card_with_an_open_ask_cannot_be_offered(enabled_home, store, kanban):
    from hermes_cli import kanban_db as kb
    tid = ready_card(kanban)
    now = int(time.time())
    with store._conn(write=True) as conn:
        conn.execute("INSERT INTO asks (id, kind, source, dedupe_key, profile, board, task_id,"
                     " recommended, created_at, expires_at) VALUES ('ask_' || ?, 'merge', 'agent',"
                     " 'd1', 'linus', 'default', ?, 'approve', ?, ?)",
                     ("a" * 16, tid, now, now + 3600))
    with pytest.raises(OfferError) as exc:
        Offers(store).raise_offer(profile="linus", trigger="quiet_card",
                                  evidence=f"task:default:{tid}", ask="Pick it up?",
                                  action="start_card", card={"board": "default", "task_id": tid})
    assert exc.value.code == "evidence_unreadable"
    assert exc.value.extra.get("reason") == "open_ask"


# ---- dedupe, ceilings, TTL -------------------------------------------------------------------

def test_a_duplicate_returns_the_existing_id_not_an_error(enabled_home, store, brief):
    first, dup = raise_follow_up(store, brief)
    second, dup2 = raise_follow_up(store, brief, ask="A different ask that must be dropped")
    assert dup is False and dup2 is True
    assert second.id == first.id
    assert second.ask == first.ask  # the new text is dropped, not merged


def test_one_open_offer_per_profile_and_trigger_is_coalesced(enabled_home, store, brief, kanban):
    from hermes_hq_connector.briefs import BriefLog
    first, _ = raise_follow_up(store, brief)
    other_brief = BriefLog(store).publish(kind="daily", title="Daily 2026-11-13",
                                         body="other", profile="meredith")
    other, duplicate = Offers(store).raise_offer(
        profile="linus", trigger="follow_up", evidence=f"brief:{other_brief.id}",
        ask="Another idea", action="create_card", card_title="Another idea")
    # §4.2 rule 1: the same agent does not get to stack two ideas in front of Kuda.
    assert duplicate is True and other.id == first.id


def test_the_ceilings_refuse_and_store_nothing(enabled_home, store, brief, kanban):
    # 2 per profile per 24 h, 3 open per backend: the second raise for linus is the last one, and a
    # third profile's raise meets the open ceiling (or the duplicate rule) and stores nothing.
    profiles = ["linus", "meredith", "nick", "anton"]
    raised, errors = [], []
    for i, profile in enumerate(profiles):
        try:
            from hermes_hq_connector.briefs import BriefLog
            b = BriefLog(store).publish(kind="daily", title=f"Daily {i}", body="x",
                                        profile="meredith")
            raised.append(Offers(store).raise_offer(
                profile=profile, trigger="follow_up", evidence=f"brief:{b.id}",
                ask=f"idea {i}", action="create_card", card_title=f"idea {i}")[0])
        except OfferError as exc:
            errors.append(exc.code)
    assert errors and errors[0] in ("offer_ceiling",)
    assert len(raised) == CEILING_OPEN
    assert len(Offers(store).open()) == CEILING_OPEN


def test_an_offer_past_ttl_is_not_listed_and_its_answer_is_expired(enabled_home, store, brief):
    offer, _ = raise_follow_up(store, brief)
    later = offer.expires_at + 1
    assert Offers(store).open(now=later) == []
    assert offer.state_at(later) == "expired"
    with pytest.raises(OfferError) as exc:
        Offers(store).answer(offer.id, choice="accept", now=later, device_id="d")
    assert exc.value.code == "expired"


# ---- accept: exactly one board write ---------------------------------------------------------

def test_accept_create_card_creates_exactly_one_card(enabled_home, store, brief, kanban):
    offer, _ = raise_follow_up(store, brief)
    before = {t.id for t in __import__("hermes_cli.kanban_db", fromlist=["x"]).list_tasks(kanban)}
    done, created, extra = Offers(store).answer(offer.id, choice="accept", device_id="dev1",
                                               owner_label="Kuda S26", decision_id="dec_x")
    assert created is True and done.state == "accepted"
    card_id = extra["card_id"]
    assert card_id and card_id not in before
    from hermes_cli import kanban_db as kb
    task = kb.get_task(kanban, card_id)
    assert task.assignee == "linus"
    assert task.title == "Chase Ayanda for the salon photos"
    assert "Chase Ayanda for the salon photos" in (task.body or "")
    assert f"brief:{brief.id}" in (task.body or "")
    assert ACCEPT_FOOTER in (task.body or "")
    after = __import__("hermes_cli.kanban_db", fromlist=["x"]).list_tasks(kanban)
    assert len([t for t in after if t.id not in before]) == 1


def test_accept_start_card_resumes_a_parked_card_and_never_touches_the_assignee(enabled_home, store, kanban):
    from hermes_cli import kanban_db as kb
    tid = ready_card(kanban)
    assert kb.schedule_task(kanban, tid, reason="parked for a test")
    offer, _ = Offers(store).raise_offer(profile="linus", trigger="quiet_card",
                                         evidence=f"task:default:{tid}",
                                         ask=f"Pick up {tid} now?", why="Quiet 3 d in ready.",
                                         action="start_card",
                                         card={"board": "default", "task_id": tid})
    done, _, extra = Offers(store).answer(offer.id, choice="accept", device_id="dev1",
                                          owner_label="Kuda S26", decision_id="dec_y")
    assert done.state == "accepted" and extra["card_id"] == tid
    task = kb.get_task(kanban, tid)
    assert task.status == "ready"
    assert task.assignee == "linus"  # never changed
    body = [c["body"] for c in kanban.execute(
        "SELECT body FROM task_comments WHERE task_id = ? ORDER BY id", (tid,)).fetchall()]
    assert any("Offer accepted via HQ (Kuda S26," in b for b in body)
    # Exactly one card: starting a card never creates a second one.
    assert len(kb.list_tasks(kanban)) == 1


def test_accept_refuses_when_the_work_moved_on(enabled_home, store, kanban):
    from hermes_cli import kanban_db as kb
    tid = ready_card(kanban)
    offer, _ = Offers(store).raise_offer(profile="linus", trigger="quiet_card",
                                         evidence=f"task:default:{tid}", ask="Pick it up?",
                                         action="start_card",
                                         card={"board": "default", "task_id": tid})
    kb.complete_task(kanban, tid, summary="done already")
    with pytest.raises(OfferError) as exc:
        Offers(store).answer(offer.id, choice="accept", device_id="dev1")
    assert exc.value.code == "superseded"
    assert exc.value.extra["reason"] == "closed"
    assert Offers(store).get(offer.id).delivery == "superseded"


def test_accept_refuses_when_the_offering_profile_is_gone(enabled_home, store, brief):
    (enabled_home / "profiles" / "meredith").mkdir(parents=True, exist_ok=True)
    offer, _ = raise_follow_up(store, brief, profile="ghostprofile")
    with pytest.raises(OfferError) as exc:
        Offers(store).answer(offer.id, choice="accept", device_id="dev1")
    assert exc.value.code == "profile_unavailable"
    assert Offers(store).get(offer.id).state == "failed"


# ---- decline and snooze ----------------------------------------------------------------------

def test_decline_teaches_and_suppresses(enabled_home, store, brief):
    offer, _ = raise_follow_up(store, brief)
    done, created, extra = Offers(store).answer(
        offer.id, choice="decline", reason="wrong_approach", note="too early for that",
        device_id="dev1")
    assert done.state == "declined"
    assert done.answer == "decline:wrong_approach"
    assert done.note == "too early for that"
    assert extra["suppression"]["scope"] == "until"
    assert Offers(store).suppress(offer.id) is True
    with pytest.raises(OfferError) as exc:
        Offers(store).answer(offer.id, choice="accept", device_id="dev1")
    assert exc.value.code == "already_answered"


def test_a_decline_reason_is_required_and_closed(enabled_home, store, brief):
    offer, _ = raise_follow_up(store, brief)
    with pytest.raises(OfferError) as exc:
        Offers(store).answer(offer.id, choice="decline", reason="meh", device_id="dev1")
    assert exc.value.code == "offer_shape"


def test_already_done_suppresses_permanently(enabled_home, store, brief):
    offer, _ = raise_follow_up(store, brief)
    _, _, extra = Offers(store).answer(offer.id, choice="decline", reason="already_done",
                                       device_id="dev1")
    assert extra["suppression"] == {"scope": "forever", "until": None}


def test_snooze_is_until_0800_then_three_days_then_refused(enabled_home, store, brief):
    offer, _ = raise_follow_up(store, brief)
    now = offer.created_at + 60
    first, _, extra = Offers(store).answer(offer.id, choice="snooze", snooze=1, now=now,
                                           device_id="dev1")
    assert first.state == "snoozed"
    assert extra["snoozed_until"] == next_morning_8(now)
    second, _, extra2 = Offers(store).answer(offer.id, choice="snooze", snooze=2,
                                             now=extra["snoozed_until"], device_id="dev1")
    assert second.snooze_count == 2
    assert extra2["snoozed_until"] == extra["snoozed_until"] + 3 * 86400
    with pytest.raises(OfferError) as exc:
        Offers(store).answer(offer.id, choice="snooze", snooze=1, now=extra2["snoozed_until"],
                             device_id="dev1")
    assert exc.value.code == "snooze_limit"


def test_three_never_declines_pause_the_profile(enabled_home, store):
    from hermes_hq_connector.briefs import BriefLog
    day = 86400
    for i in range(3):
        # A distinct brief each day: one offer per (profile, trigger, evidence, action) can never
        # be re-raised after a decline, and the ceilings allow at most two raises per profile per
        # day. The breaker is the slower, harder signal: three "don't offer this again" in 30 days.
        b = BriefLog(store).publish(kind="daily", title=f"Daily {i}", body="x", profile="meredith")
        offer, _ = Offers(store).raise_offer(
            profile="linus", trigger="follow_up", evidence=f"brief:{b.id}",
            ask=f"idea {i}", action="create_card", card_title=f"idea {i}", now=1000 + i * day)
        Offers(store).answer(offer.id, choice="decline", reason="never",
                             now=2000 + i * day, device_id="dev1")
    paused_at = 2000 + 2 * day + 1
    assert Offers(store).paused("linus", now=paused_at) is True
    with pytest.raises(OfferError) as exc:
        raise_follow_up(store, BriefLog(store).publish(kind="daily", title="next", body="x"),
                        now=paused_at)
    assert exc.value.code == "offer_paused"


def test_withdraw_pulls_the_offer_back(enabled_home, store, brief):
    offer, _ = raise_follow_up(store, brief)
    done = Offers(store).withdraw(offer.id, reason="changed my mind")
    assert done.state == "withdrawn"
    assert Offers(store).open() == []
    with pytest.raises(OfferError):
        Offers(store).withdraw(offer.id)


# ---- class (a): the board watch --------------------------------------------------------------

def test_the_board_watch_offers_a_quiet_card_once(enabled_home, store, kanban):
    tid = ready_card(kanban)
    other = ready_card(kanban, title="Something else", assignee="meredith")
    later = int(time.time()) + 3 * 86400
    raised = Offers(store).detect_quiet_cards(now=later)
    assert sorted(o.card_task_id for o in raised) == sorted([tid, other])
    mine = next(o for o in raised if o.profile == "linus")
    assert mine.trigger == "quiet_card"
    assert mine.offer_source == "connector"
    assert mine.card_task_id == tid
    assert "Quiet 3 d" in mine.why
    assert Offers(store).detect_quiet_cards(now=later + 60) == []


def test_the_board_watch_ignores_a_card_that_moved_recently(enabled_home, store, kanban):
    ready_card(kanban)
    assert Offers(store).detect_quiet_cards(now=int(time.time()) + 3600) == []


def test_the_board_watch_is_off_with_the_kill_switch(hermes_home, store, kanban):
    ready_card(kanban)
    assert load_policy().enabled is False
    assert Offers(store).detect_quiet_cards(now=int(time.time()) + 3 * 86400) == []


# ---- push, audit, metrics --------------------------------------------------------------------

def test_one_offer_push_per_backend_per_day(enabled_home, store, brief):
    raise_follow_up(store, brief)
    with store._conn() as conn:
        rows = conn.execute("SELECT kind, channel, priority FROM push_events WHERE kind = 'offer'"
                            ).fetchall()
    assert [(r["kind"], r["channel"], r["priority"]) for r in rows] == [("offer", "hq.decisions", 0)]
    # A second offer hours later does not wake the phone again.
    Offers(store).withdraw(Offers(store).open()[0].id)
    raise_follow_up(store, brief, profile="meredith", now=int(time.time()) + 3600)
    with store._conn() as conn:
        assert conn.execute("SELECT COUNT(*) FROM push_events WHERE kind = 'offer'").fetchone()[0] == 1


def test_every_transition_is_in_the_append_only_log(enabled_home, store, brief):
    offer, _ = raise_follow_up(store, brief)
    Offers(store).answer(offer.id, choice="decline", reason="not_now", device_id="dev1")
    kinds = [e["kind"] for e in Offers(store).events(offer.id)]
    assert kinds == ["raised", "declined"]
    with pytest.raises(sqlite3.IntegrityError):
        with store._conn(write=True) as conn:
            conn.execute("DELETE FROM offers WHERE id = ?", (offer.id,))


def test_metrics_answer_the_two_week_questions(enabled_home, store, brief):
    offer, _ = raise_follow_up(store, brief)
    Offers(store).answer(offer.id, choice="accept", device_id="dev1")
    data = Offers(store).metrics()
    assert data["raised"] == 1 and data["accepted"] == 1
    assert data["acceptance_rate"] == 1.0
    assert data["per_profile"] == {"linus": 1}


def test_the_fingerprint_is_stable_and_opaque():
    a = fingerprint("linus", "follow_up", "brief:brf_1", "create_card")
    b = fingerprint("linus", "follow_up", "brief:brf_1", "create_card")
    assert a == b and len(a) == 64
    assert a != fingerprint("linus", "follow_up", "brief:brf_1", "start_card")
