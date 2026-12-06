"""AC-104: owner recovery with the 72 h delay, and the last-owner-phone unpair guard.

The hole this closes (2026-11-11): a business that had a confirmed owner phone and then lost it
(unpaired, wiped, dropped in a river) dead-ended. ``register_visa_device`` answered
``409 owner_recovery_unsupported`` and the app said "Contact Muchiround: they will check it's you"
— a human process that did not exist. The only way out was editing ``devices.confirmed_at`` in
``~/.hermes/hq/hq.db``, i.e. data surgery on a security boundary.

Now:
  * an owner phone on a tenant that HAD an owner phone but has none active is a RECOVERY: pending,
    ``approver="recovery"``, active by itself after 72 h, no human step;
  * ops is told at T0 (log + audit ``owner_recovery_started``) and at activation
    (``owner_recovery_completed``); ops can stop a recovery with ``--deny`` but never hurry one;
  * the last active owner phone cannot unpair itself (``409 last_owner_device``); ops break-glass
    (dashboard operator session, ``hermes hq devices revoke --force``) still can.
"""
from __future__ import annotations

import json
import time

import pytest
from test_visa_pair import (  # the C-V2 fixtures and helpers, unchanged
    OPERATOR_TOKEN, bearer, ops_confirm, owner, pair, visa, vprovider, http)  # noqa: F401

from conftest import audit_text

RECOVERY_H = 72 * 3600


def _rewind(store, device_id: str, seconds: int) -> None:
    """Move a pending deadline ``seconds`` into the past, as 72 h of wall clock would."""
    with store._conn(write=True) as conn:
        conn.execute("UPDATE devices SET pending_until = pending_until - ? WHERE id = ?", (seconds, device_id))


def _events(hermes_home, event: str) -> list[dict]:
    lines = [json.loads(x) for x in audit_text(hermes_home).splitlines() if x.strip()]
    return [x for x in lines if x.get("event") == event]


# ---- the recovery itself ------------------------------------------------------------------------

def test_owner_recovery_starts_a_72h_timer_instead_of_refusing(http, visa, vprovider, hermes_home):
    ayanda = owner(http, visa, vprovider)
    # Ops break-glass removal (a lost phone): the guarded path is the phone's own unpair.
    vprovider.store.revoke_device(ayanda.device_id, by="cli", reason="lost", allow_last_owner=True)
    replacement, r = pair(http, visa, name="Ayanda's replacement")
    assert r.status_code == 201, r.text
    body = r.json()
    assert (body["status"], body["role"], body["approver"]) == ("pending", "owner", "recovery")
    assert RECOVERY_H - 5 <= body["pending_until"] - int(time.time()) <= RECOVERY_H
    # Pending means no capabilities yet: the phone polls, as in every other pending window.
    assert http.get("/api/plugins/hq/capabilities", headers=bearer(replacement.device_token())).status_code == 401
    assert vprovider.store.get_device(replacement.device_id).is_recovery
    # AC-104 T0: the ops channel is told, in the audit, with no token or email.
    started = _events(hermes_home, "owner_recovery_started")
    assert len(started) == 1 and started[0]["device_id"] == replacement.device_id
    assert started[0]["org"] and started[0]["until"] == body["pending_until"]
    text = audit_text(hermes_home)
    assert "eyJ" not in text and "ayanda@example.test" not in text


def test_recovery_activates_by_itself_after_72h_on_the_next_poll(http, visa, vprovider, hermes_home):
    ayanda = owner(http, visa, vprovider)
    vprovider.store.revoke_device(ayanda.device_id, by="cli", reason="lost", allow_last_owner=True)
    replacement, r = pair(http, visa, name="Ayanda's replacement")
    assert r.status_code == 201 and r.json()["approver"] == "recovery"
    # 71 h in: still pending.
    _rewind(vprovider.store, replacement.device_id, RECOVERY_H - 3600)
    assert http.get("/api/plugins/hq/capabilities", headers=bearer(replacement.device_token())).status_code == 401
    # 72 h and one minute in: the phone's own poll activates it, no human step.
    _rewind(vprovider.store, replacement.device_id, 3600 + 60)
    caps = http.get("/api/plugins/hq/capabilities", headers=bearer(replacement.device_token()))
    assert caps.status_code == 200, caps.text
    assert caps.json()["auth"]["role"] == "owner"
    device = vprovider.store.get_device(replacement.device_id)
    assert device.status == "active" and device.approved_by == "recovery:72h"
    assert device.confirmed_at and device.owner_id  # R-1: set with status, same statement
    # The tenant has its owner phone back: a staff phone can be added again.
    _, staff = pair(http, visa, "viewer", "user0viewer000000001")
    assert staff.status_code == 201 and staff.json()["approver"] == "owner"
    completed = _events(hermes_home, "owner_recovery_completed")
    assert len(completed) == 1 and completed[0]["device_id"] == replacement.device_id


def test_ops_listing_activates_a_due_recovery_too(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    vprovider.store.revoke_device(ayanda.device_id, by="cli", reason="lost", allow_last_owner=True)
    replacement, _ = pair(http, visa, name="Ayanda's replacement")
    _rewind(vprovider.store, replacement.device_id, RECOVERY_H + 60)
    activated = vprovider.store.activate_due_recovery()
    assert [d.id for d in activated] == [replacement.device_id]
    assert vprovider.store.get_device(replacement.device_id).status == "active"
    assert vprovider.store.activate_due_recovery() == []  # idempotent


def test_a_new_recovery_supersedes_the_previous_one(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    vprovider.store.revoke_device(ayanda.device_id, by="cli", reason="lost", allow_last_owner=True)
    first, r = pair(http, visa, name="First attempt")
    assert r.status_code == 201 and r.json()["approver"] == "recovery"
    second, r = pair(http, visa, name="Second attempt")
    assert r.status_code == 201 and r.json()["approver"] == "recovery"
    old = vprovider.store.get_device(first.device_id)
    assert old.status == "revoked" and old.revoked_by == "recovery"
    now_device = vprovider.store.get_device(second.device_id)
    assert now_device.status == "pending"
    # Restarting can only delay: the second phone's own deadline is a full 72 h away.
    assert now_device.pending_until - int(time.time()) > RECOVERY_H - 5


def test_ops_can_stop_a_recovery_but_never_hurry_it(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    vprovider.store.revoke_device(ayanda.device_id, by="cli", reason="lost", allow_last_owner=True)
    replacement, _ = pair(http, visa, name="Ayanda's replacement")
    with pytest.raises(ValueError, match="AC-104"):
        ops_confirm(vprovider, replacement.device_id)  # approving would skip the 72 h
    assert vprovider.store.get_device(replacement.device_id).status == "pending"
    denied = ops_confirm(vprovider, replacement.device_id, approve=False)
    assert denied.status == "revoked"


def test_staff_phone_on_a_tenant_with_no_owner_phone_still_waits_for_an_owner(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    vprovider.store.revoke_device(ayanda.device_id, by="cli", reason="lost", allow_last_owner=True)
    _, r = pair(http, visa, "viewer", "user0viewer000000002")
    assert (r.status_code, r.json()) == (409, {"error": "owner_not_enrolled"})


# ---- the unpair guard ---------------------------------------------------------------------------

def test_last_owner_phone_cannot_unpair_itself(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    url = f"/api/plugins/hq/devices/{ayanda.device_id}"
    r = http.delete(url, headers=bearer(ayanda.device_token()))
    assert (r.status_code, r.json()) == (409, {"error": "last_owner_device"})
    assert vprovider.store.get_device(ayanda.device_id).status == "active"


def test_owner_phone_can_unpair_when_a_second_owner_phone_is_active(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    second, r = pair(http, visa, name="Ayanda's second phone")
    assert r.status_code == 201
    from test_visa_pair import approve
    assert approve(http, ayanda, second.device_id).json()["status"] == "active"
    r = http.delete(f"/api/plugins/hq/devices/{ayanda.device_id}", headers=bearer(ayanda.device_token()))
    assert r.status_code == 200, r.text
    assert vprovider.store.get_device(ayanda.device_id).status == "revoked"


def test_ops_break_glass_can_remove_the_last_owner_phone(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    r = http.delete(f"/api/plugins/hq/admin/devices/{ayanda.device_id}", headers=bearer(OPERATOR_TOKEN))
    assert r.status_code == 200, r.text
    assert vprovider.store.get_device(ayanda.device_id).status == "revoked"


def test_staff_and_viewer_phones_are_never_guarded(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    from test_visa_pair import approve
    staff, r = pair(http, visa, "staff", "user0staff0000000001", name="Team phone")
    assert r.status_code == 201, r.text
    assert approve(http, ayanda, staff.device_id).json()["status"] == "active"
    r = http.delete(f"/api/plugins/hq/devices/{staff.device_id}", headers=bearer(staff.device_token()))
    assert r.status_code == 200, r.text
