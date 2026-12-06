"""HTTP edge: contract-only routes, headers, limits, long-poll, metadata-only logs."""

from __future__ import annotations

import logging
import threading
import time

from hq_broker.identity import new_id

from .conftest import start_broker


def test_health_has_no_data_and_edge_headers(broker):
    s, body, h, _ = broker.call("GET", "/healthz")
    assert (s, body) == (200, {"ok": True})
    assert h["cache-control"] == "no-store"
    assert h["x-content-type-options"] == "nosniff"
    assert h["strict-transport-security"].startswith("max-age=")
    assert h["referrer-policy"] == "no-referrer"
    assert "server" not in h


def test_everything_outside_the_contract_is_404(broker, two_tenants):
    a, _ = two_tenants
    for path in ("/", "/v1", "/mcp/x", "/metrics", "/docs", "/openapi.json", "/healthz/x",
                 "/v1/events/x", "/composio/webhook", "/v1/apps"):
        for bearer in (None, a.bearer):
            s, body, h, _ = broker.call("GET", path, bearer=bearer)
            assert (s, body) == (404, {"error": "not_found"}), path
            assert h["x-content-type-options"] == "nosniff"


def test_connect_routes_are_404_while_the_connect_flow_is_off(broker, two_tenants):
    """E1-style broker (no HQC_PUBLIC_ORIGIN / Visa clients): every E3 route looks absent."""
    a, _ = two_tenants
    for method, path in (("POST", "/v1/challenge"), ("POST", "/v1/devices/enrol"),
                         ("GET", "/v1/apps"), ("POST", "/v1/connect/start"),
                         ("POST", "/v1/connections/cn_AAAAAAAAAAAAAAAAAAAAAA/disconnect"),
                         ("GET", "/c/" + "A" * 43), ("GET", "/v/visa"), ("GET", "/v/oauth")):
        for bearer in (None, a.bearer):
            s, body, _, _ = broker.call(method, path, bearer=bearer)
            assert (s, body) == (404, {"error": "not_found"}), path


def test_wrong_method_is_405(broker, two_tenants):
    a, _ = two_tenants
    assert broker.call("POST", "/healthz")[0] == 405
    assert broker.call("DELETE", "/v1/events", bearer=a.bearer)[0] == 405


def test_body_limits_and_bad_json(broker, two_tenants):
    a, _ = two_tenants
    s, body, _, _ = broker.call("POST", "/v1/events/ack", bearer=a.bearer, raw=b"x" * 20000,
                                headers={"Content-Type": "application/json"})
    assert (s, body) == (413, {"error": "too_large"})
    s, body, _, _ = broker.call("POST", "/v1/events/ack", bearer=a.bearer, raw=b"{not json",
                                headers={"Content-Type": "application/json"})
    assert (s, body) == (400, {"error": "invalid_request"})
    s, _, _, _ = broker.call("POST", "/v1/events/ack", bearer=a.bearer, body=["x"])
    assert s == 400
    s, _, _, _ = broker.call("POST", "/v1/events/ack", bearer=a.bearer, body={"event_id": 5})
    assert s == 404
    s, _, _, _ = broker.call("GET", "/v1/events", bearer=a.bearer, query={"wait": "abc"})
    assert s == 400


def test_long_poll_returns_when_an_event_arrives(broker, two_tenants, store):
    a, _ = two_tenants
    for ev in a.event_ids:
        store.ack_event(a.principal, ev)
    p = a.principal

    def later():
        time.sleep(0.6)
        store.add_event((p.tenant_id, p.profile_id), "googlecalendar", "X", {"late": True})

    threading.Thread(target=later, daemon=True).start()
    started = time.monotonic()
    s, body, _, _ = broker.call("GET", "/v1/events", bearer=a.bearer, query={"wait": "2"})
    assert s == 200 and [e["data"] for e in body["events"]] == [{"late": True}]
    assert time.monotonic() - started < 1.9
    # empty poll respects the (test) cap and keeps the cursor
    s, body, _, _ = broker.call("GET", "/v1/events", bearer=a.bearer,
                                query={"wait": "99", "cursor": body["cursor"]})
    assert s == 200 and body["events"] == [] and body["cursor"].startswith("ev_")


def test_cursor_pages_forward(broker, two_tenants):
    a, _ = two_tenants
    s, body, _, _ = broker.call("GET", "/v1/events", bearer=a.bearer,
                                query={"cursor": a.event_ids[0]})
    assert [e["event_id"] for e in body["events"]] == a.event_ids[1:]
    assert body["cursor"] == a.event_ids[-1]


def test_logs_are_metadata_only(store, two_tenants, caplog):
    a, b = two_tenants
    server, t, client = start_broker(store)
    try:
        with caplog.at_level(logging.INFO, logger="hq_broker"):
            client.call("GET", "/v1/events", bearer=a.bearer, query={"cursor": b.event_ids[0]})
            client.call("POST", "/v1/events/ack", bearer=a.bearer,
                        body={"event_id": a.event_ids[0], "note": "SECRET-BODY-TEXT"})
            client.call("GET", "/nope?q=SECRET-QUERY", bearer="hqcb_" + "Z" * 43)
    finally:
        server.should_exit = True
        t.join(timeout=5)
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert "GET /v1/events 404" in text and "POST /v1/events/ack 200" in text
    assert a.principal.tenant_id in text
    for leak in (a.bearer, "hqcb_", "SECRET-BODY-TEXT", "SECRET-QUERY", b.event_ids[0],
                 a.event_ids[0], "salon-b", a.principal.user_id):
        assert leak not in text, leak


def test_unknown_event_id_shapes_are_404_not_400(broker, two_tenants):
    a, _ = two_tenants
    for bad in ("x", "ev_short", new_id("tn"), "../../etc", "' OR 1=1 --"):
        assert broker.call("GET", "/v1/events", bearer=a.bearer, query={"cursor": bad})[0] == 404
        assert broker.call("POST", "/v1/events/ack", bearer=a.bearer,
                           body={"event_id": bad})[0] == 404
