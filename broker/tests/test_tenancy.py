"""Tenancy suite (SR-C25, AC-6, AC-45, BR-3, BR-40). Runs in bin/ci and as bin/tenancy-check.

Two tenants, A and B, each with two profiles and their own events. Every broker route that takes a
tenant credential is called with A's bearer and B's identifiers and must answer 404, byte-for-byte
the same as for an id that doesn't exist (no oracle). Identity fields in the request are ignored,
and `user_id` is refused (AC-2).

The route table (hq_broker.app.ROUTES) drives this file: a route with auth other than "none", or an
id parameter, that has no case below fails `test_every_route_and_id_param_has_a_tenancy_case`.
Later slices (E2 /mcp, E3 phone routes, E6 holds, E7 webhook) add their cases here.
"""

from __future__ import annotations

import re

import pytest

from hq_broker.app import ROUTES
from hq_broker.identity import new_id

# route path -> the id params its case covers
COVERED: dict[str, set[str]] = {
    "/v1/events": {"cursor"},
    "/v1/events/ack": {"event_id"},
    # /mcp takes no tenant ids; its cases are in tests/test_mcp.py (allow-list per bearer, B's
    # session/user_id never used with A's bearer, foreign decision ids are never inputs).
    "/mcp": set(),
    # E3 (cases at the end of this file; the full connect-flow abuse cases are test_connect.py)
    "/v1/devices/enrol": set(),
    "/v1/apps": set(),
    "/v1/connect/start": set(),
    "/v1/connections/{connection_id}/disconnect": {"connection_id"},
    "/c/{ticket}": {"ticket"},
    "/v/oauth": set(),
    "/v/visa": set(),
}

COMPOSIO_LEAK = re.compile(rb"trs_|ca_[A-Za-z0-9]|ac_[A-Za-z0-9]|x-api-key|ak_[A-Za-z0-9]|whsec_")


def test_every_route_and_id_param_has_a_tenancy_case():
    for r in ROUTES:
        if r.auth == "none":
            assert not r.id_params, f"{r.path}: an unauthenticated route must not take ids"
            continue
        assert r.path in COVERED, f"{r.path} ({r.auth}) has no tenancy case (AC-6)"
        assert {p.name for p in r.id_params} == COVERED[r.path], r.path


def assert_same_404(got, ref):
    (s1, b1, _, raw1), (s2, b2, _, raw2) = got, ref
    assert s1 == 404 and s2 == 404, (s1, b1, s2, b2)
    assert raw1 == raw2, "a foreign id must look exactly like an unknown id"


# -- /v1/events -------------------------------------------------------------------------------


def test_events_lists_only_own_profile(broker, two_tenants):
    a, b = two_tenants
    s, body, _, raw = broker.call("GET", "/v1/events", bearer=a.bearer)
    assert s == 200
    assert [e["event_id"] for e in body["events"]] == a.event_ids
    assert all(e["untrusted"] is True and e["data"]["slug"] == "salon-a" for e in body["events"])
    assert not COMPOSIO_LEAK.search(raw)
    # A's other profile sees none of frontdesk's events (per-profile scope, R5)
    s, body, _, _ = broker.call("GET", "/v1/events", bearer=a.other_profile_bearer)
    assert s == 200 and body["events"] == []


def test_events_cursor_from_other_tenant_is_404(broker, two_tenants):
    a, b = two_tenants
    unknown = broker.call("GET", "/v1/events", bearer=a.bearer, query={"cursor": new_id("ev")})
    for foreign in b.event_ids:
        got = broker.call("GET", "/v1/events", bearer=a.bearer, query={"cursor": foreign})
        assert_same_404(got, unknown)


def test_events_cursor_from_own_tenant_other_profile_is_404(broker, two_tenants, store):
    a, _ = two_tenants
    q = a.other_principal
    other_ev = store.add_event((q.tenant_id, q.profile_id), "gmail", "NEW", {"x": 1})
    unknown = broker.call("GET", "/v1/events", bearer=a.bearer, query={"cursor": new_id("ev")})
    got = broker.call("GET", "/v1/events", bearer=a.bearer, query={"cursor": other_ev})
    assert_same_404(got, unknown)


def test_events_identity_fields_in_query_are_ignored(broker, two_tenants):
    a, b = two_tenants
    for extra in ({"tenant": "salon-b"}, {"tenant_id": b.principal.tenant_id},
                  {"profile": "marketing"}, {"profile_id": b.principal.profile_id}):
        s, body, _, _ = broker.call("GET", "/v1/events", bearer=a.bearer, query=extra)
        assert s == 200 and [e["event_id"] for e in body["events"]] == a.event_ids, extra


def test_user_id_in_request_is_refused(broker, two_tenants):
    a, b = two_tenants
    s, body, _, _ = broker.call("GET", "/v1/events", bearer=a.bearer,
                                query={"user_id": b.principal.user_id})
    assert (s, body) == (400, {"error": "user_id_not_accepted"})
    s, body, _, _ = broker.call("POST", "/v1/events/ack", bearer=a.bearer,
                                body={"event_id": a.event_ids[0], "user_id": b.principal.user_id})
    assert (s, body) == (400, {"error": "user_id_not_accepted"})


# -- /v1/events/ack ---------------------------------------------------------------------------


def test_ack_of_other_tenants_event_is_404_and_changes_nothing(broker, two_tenants, store):
    a, b = two_tenants
    unknown = broker.call("POST", "/v1/events/ack", bearer=a.bearer, body={"event_id": new_id("ev")})
    for foreign in b.event_ids:
        got = broker.call("POST", "/v1/events/ack", bearer=a.bearer, body={"event_id": foreign})
        assert_same_404(got, unknown)
        # identity fields naming B change nothing either
        got = broker.call("POST", "/v1/events/ack", bearer=a.bearer,
                          body={"event_id": foreign, "tenant_id": b.principal.tenant_id,
                                "tenant": "salon-b", "profile": "frontdesk"})
        assert_same_404(got, unknown)
    # B still has every event pending
    assert [e.event_id for e in store.pending_events(b.principal, None, 50)] == b.event_ids


def test_ack_own_event_then_it_is_gone(broker, two_tenants):
    a, _ = two_tenants
    s, body, _, _ = broker.call("POST", "/v1/events/ack", bearer=a.bearer,
                                body={"event_id": a.event_ids[0]})
    assert (s, body) == (200, {"ok": True})
    s, body, _, _ = broker.call("POST", "/v1/events/ack", bearer=a.bearer,
                                body={"event_id": a.event_ids[0]})
    assert s == 200  # idempotent (poller retries after a lost response)
    s, body, _, _ = broker.call("GET", "/v1/events", bearer=a.bearer)
    assert [e["event_id"] for e in body["events"]] == a.event_ids[1:]


# -- bearer lifecycle (AC-45, SR-C17, SR-C20) ---------------------------------------------------


@pytest.mark.parametrize("route", [r for r in ROUTES if r.auth == "bearer"], ids=lambda r: r.path)
def test_bearer_routes_refuse_missing_bad_and_foreign_shaped_bearers(broker, route):
    method = route.methods[0]
    body = {"event_id": new_id("ev")} if method == "POST" else None
    for hdr in (None, "Bearer", "Bearer hqcb_short", "Basic abc", "Bearer " + "hqcb_" + "A" * 43):
        headers = {"Authorization": hdr} if hdr else {}
        s, b, h, _ = broker.call(method, route.path, body=body, headers=headers)
        assert s == 401 and b == {"error": "unauthorized"}, (hdr, s, b)
        assert h.get("www-authenticate") == "Bearer"


def test_rotate_kills_the_old_bearer(broker, two_tenants, store):
    a, b = two_tenants
    new = store.rotate("salon-a", "frontdesk")
    assert broker.call("GET", "/v1/events", bearer=a.bearer)[0] == 401
    assert broker.call("GET", "/v1/events", bearer=new)[0] == 200
    assert broker.call("GET", "/v1/events", bearer=b.bearer)[0] == 200  # B untouched


def test_revoke_gives_401(broker, two_tenants, store):
    a, b = two_tenants
    assert store.revoke("salon-a", "frontdesk")
    assert broker.call("GET", "/v1/events", bearer=a.bearer)[0] == 401
    assert broker.call("GET", "/v1/events", bearer=a.other_profile_bearer)[0] == 200


def test_paused_tenant_gets_no_calls_and_others_are_unaffected(broker, two_tenants, store):
    a, b = two_tenants
    store.set_paused("salon-a", True)
    for bearer in (a.bearer, a.other_profile_bearer):
        s, body, _, _ = broker.call("GET", "/v1/events", bearer=bearer)
        assert (s, body) == (403, {"error": "tenant_paused"})
        s, _, _, _ = broker.call("POST", "/v1/events/ack", bearer=bearer,
                                 body={"event_id": a.event_ids[0]})
        assert s == 403
    assert broker.call("GET", "/v1/events", bearer=b.bearer)[0] == 200
    store.set_paused("salon-a", False)
    assert broker.call("GET", "/v1/events", bearer=a.bearer)[0] == 200


def test_no_response_carries_composio_identifiers(broker, two_tenants):
    """AC-45: response bodies and headers are grepped for Composio ids and key material."""
    a, b = two_tenants
    calls = [
        ("GET", "/healthz", None, None, None),
        ("GET", "/v1/events", a.bearer, None, None),
        ("GET", "/v1/events", a.bearer, None, {"cursor": b.event_ids[0]}),
        ("POST", "/v1/events/ack", a.bearer, {"event_id": b.event_ids[0]}, None),
        ("POST", "/v1/events/ack", a.bearer, {"event_id": a.event_ids[0]}, None),
        ("GET", "/v1/nope", a.bearer, None, None),
        ("GET", "/v1/events", None, None, None),
    ]
    for method, path, bearer, body, query in calls:
        s, _, headers, raw = broker.call(method, path, body=body, bearer=bearer, query=query)
        blob = raw + repr(headers).encode()
        assert not COMPOSIO_LEAK.search(blob), (path, s)
        assert not re.search(rb"hqcb_", blob), "a bearer was echoed"


# -- E3 phone and tab routes (SR-C5, SR-C6, AC-6, AC-9) ------------------------------------------


def _connect_a(cw):
    from .connectkit import ORIGIN  # noqa: F401

    pa = cw.owner_phone("salon-a")
    s, body, _, _ = pa.call("POST", "/v1/connect/start", {"app": "googlecalendar"})
    assert s == 201
    cw.visa.browser_sub = "owner-salon-a"
    cw.browser().go(body["start_url"])
    t = cw.store.tenant("salon-a")
    c = cw.cs.active_connection(t.tenant_id, "googlecalendar")
    assert c is not None
    return pa, c


def test_e3_disconnect_of_other_tenants_connection_is_404_like_unknown(cw):
    _, c = _connect_a(cw)
    pb = cw.owner_phone("salon-b")
    unknown = pb.call("POST", f"/v1/connections/{new_id('cn')}/disconnect", {})
    got = pb.call("POST", f"/v1/connections/{c.connection_id}/disconnect", {})
    assert_same_404(got, unknown)
    # identity fields in the body change nothing
    got = pb.call("POST", f"/v1/connections/{c.connection_id}/disconnect",
                  {"tenant": "salon-a", "tenant_id": c.tenant_id})
    assert_same_404(got, unknown)
    assert cw.cs.active_connection(c.tenant_id, "googlecalendar").status == "on"
    assert cw.composio.called("delete_account") == []


def test_e3_apps_lists_only_the_callers_tenant(cw):
    _, c = _connect_a(cw)
    pb = cw.owner_phone("salon-b")
    s, body, _, raw = pb.call("GET", "/v1/apps")
    assert s == 200 and c.connection_id.encode() not in raw
    assert {a["state"] for a in body["apps"]} == {"not_connected"}
    assert not COMPOSIO_LEAK.search(raw)


def test_e3_start_identity_fields_are_ignored(cw):
    pb = cw.owner_phone("salon-b")
    a = cw.store.tenant("salon-a")
    s, body, _, _ = pb.call("POST", "/v1/connect/start",
                            {"app": "googlecalendar", "tenant": "salon-a", "tenant_id": a.tenant_id})
    assert s == 201
    assert cw.cs.attempt(body["attempt_id"]).tenant_id == cw.store.tenant("salon-b").tenant_id
    assert cw.composio.called("link") == [(cw.store.tenant("salon-b").user_id, "ac_gcalManaged1")]


def test_e3_enrolment_lands_in_the_token_org_only(cw):
    """An owner of B can only ever enrol into B: the tenant comes from the verified org token."""
    from .connectkit import Phone

    p = Phone(cw.client)
    s, body, _, _ = p.enrol(cw.visa, "owner-salon-b", "orgBBBB2222")
    assert s == 201
    assert cw.cs.device(body["device_key_id"]).tenant_id == cw.store.tenant("salon-b").tenant_id
    # B's owner presenting a token naming A's org: Visa would never mint it (not a member); a
    # forged one fails the signature, a scope-less one is not an owner
    q = Phone(cw.client)
    s, body, _, _ = q.enrol(cw.visa, "owner-salon-b", "orgAAAA1111")
    assert (s, body) == (403, {"error": "not_owner"})


def test_e3_tab_routes_with_a_foreign_or_unknown_ticket_look_the_same(cw):
    unknown = cw.client.call("GET", "/c/" + "A" * 43)
    used = cw.svc.start(cw.store.tenant("salon-b"), "googlecalendar", origin="ops")
    path = used["start_url"].split("/c/", 1)[1]
    assert cw.client.call("GET", f"/c/{path}")[0] == 302  # first use
    again = cw.client.call("GET", f"/c/{path}")
    assert (again[0], again[3]) == (unknown[0], unknown[3]) == (400, unknown[3])
