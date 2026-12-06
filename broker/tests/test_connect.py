"""HQ Connect E3: the connect flow, broker half (spike §5; SR-C5, SR-C6, SR-C13 option a; spec
AC-3, AC-4, AC-5, AC-9, AC-49, AC-51, BR-4, BR-6, BR-31).

Done-when (E3 card): each of these is refused, against the fake Composio and the fake issuer:
  forged callback ............ test_forged_callback_*
  replayed session_uri ....... test_replayed_session_uri_*
  missing cookie ............. test_missing_cookie_*
  staff account .............. test_staff_*
  another tenant's owner ..... test_other_tenants_owner_*
"""

from __future__ import annotations

import base64
import re
import time
from urllib.parse import parse_qs, urlencode, urlsplit

import pytest

from hq_broker.composio import AccountInfo
from hq_broker.visa import enrol_nonce

from .connectkit import APP_DONE, ORIGIN, Phone

# Ids are matched at a token start: random base64url (tickets) can contain "ca_f" mid-string.
LEAK = re.compile(rb"(?<![A-Za-z0-9_-])(trs_|ca_[A-Za-z0-9]|ac_[A-Za-z0-9]|lk_|ak_[A-Za-z0-9])"
                  rb"|composio\.dev|x-api-key")


def start(cw, phone, app="googlecalendar"):
    s, body, _, raw = phone.call("POST", "/v1/connect/start", {"app": app})
    assert not LEAK.search(raw), raw
    return s, body


def connected(cw, slug="salon-a", app="googlecalendar"):
    t = cw.store.tenant(slug)
    return cw.cs.active_connection(t.tenant_id, app)


def attempt_row(cw, attempt_id):
    return cw.cs.attempt(attempt_id)


def security_kinds(cw):
    return [k for _, _, _, k, _ in cw.store.activity(500) if k.startswith("security.")]


def owner_browser(cw, slug="salon-a"):
    b = cw.browser()
    cw.visa.browser_sub = f"owner-{slug}"  # Chrome still holds the owner's Visa session
    return b


# -- the happy path -----------------------------------------------------------------------------


def test_owner_connects_google_calendar_end_to_end(cw):
    phone = cw.owner_phone()
    s, body = start(cw, phone)
    assert s == 201, body
    assert set(body) == {"attempt_id", "start_url", "expires_at"}
    assert re.fullmatch(rf"{re.escape(ORIGIN)}/c/[A-Za-z0-9_-]{{43}}", body["start_url"])
    s, apps, _, raw = phone.call("GET", "/v1/apps")
    assert s == 200 and not LEAK.search(raw)
    assert {"app": "googlecalendar", "state": "connecting", "label": None,
            "connection_id": None} in apps["apps"]

    b = owner_browser(cw)
    status, final, _ = b.go(body["start_url"])
    assert final == f"{APP_DONE}?a={body['attempt_id']}"
    assert "__Host-hqc" not in b.cookies  # cleared at the end
    uid = cw.store.tenant("salon-a").user_id
    assert cw.composio.called("complete_auth") == [uid]
    assert cw.composio.called("link") == [(uid, "ac_gcalManaged1")]
    c = connected(cw)
    assert c is not None and c.status == "on"
    s, apps, _, raw = phone.call("GET", "/v1/apps")
    assert not LEAK.search(raw)
    row = next(a for a in apps["apps"] if a["app"] == "googlecalendar")
    assert row["state"] == "on" and row["connection_id"] == c.connection_id
    # the silent check was used: prompt=none, max_age=600, PKCE S256, broker resource NOT in the
    # authorize request (Logto issues org tokens from the refresh grant only)
    q = cw.visa.authorize_log[0]
    assert q["prompt"] == "none" and q["max_age"] == "600" and "resource" not in q
    assert q["redirect_uri"] == f"{ORIGIN}/v/visa"


def test_attempt_cookie_attributes(cw):
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    path = body["start_url"][len(ORIGIN):]
    s, _, h, _ = cw.client.call("GET", path)
    assert s == 302 and h["location"].startswith("https://visa.test/oidc/auth?")
    [cookie] = h["_set_cookie"]
    attrs = [a.strip() for a in cookie.split(";")]
    assert attrs[0].startswith("__Host-hqc=")
    assert {"Path=/", "Secure", "HttpOnly", "SameSite=Lax"} <= set(attrs)
    assert not any(a.lower().startswith("domain") for a in attrs)
    max_age = int(next(a for a in attrs if a.startswith("Max-Age="))[8:])
    assert 0 < max_age <= 600
    assert h["referrer-policy"] == "no-referrer" and h["cache-control"] == "no-store"


def test_silent_check_falls_back_to_one_sign_in(cw):
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = cw.browser()
    cw.visa.browser_sub = None  # the Auth Tab did not share Chrome's Visa cookies
    cw.visa.sign_in_as = "owner-salon-a"
    _, final, _ = b.go(body["start_url"])
    assert final.startswith(APP_DONE)
    assert [q["prompt"] for q in cw.visa.authorize_log] == ["none", "login"]
    assert connected(cw) is not None


def test_custom_auth_config_connects_the_same_way(cw):
    """D4/D13/D16: GBP and WhatsApp use custom auth configs; link() is the same call."""
    phone = cw.owner_phone()
    s, body = start(cw, phone, "google_my_business")
    assert s == 201
    _, final, _ = owner_browser(cw).go(body["start_url"])
    assert final.startswith(APP_DONE)
    assert cw.composio.called("link")[-1][1] == "ac_gbpCustom01"
    assert connected(cw, app="google_my_business") is not None


def test_ops_connect_link_finishes_on_a_broker_page(cw):
    """AC-51: `hqc connect-link` mints the same attempt without a device; the person who opens
    it still passes the Visa owner check (AC-49)."""
    r = cw.svc.start(cw.store.tenant("salon-a"), "googlecalendar", origin="ops")
    status, final, raw = owner_browser(cw).go(r["start_url"])
    assert status == 200 and final.startswith(f"{ORIGIN}/v/oauth") and b"Connected" in raw
    assert connected(cw) is not None


# -- start checks (AC-3) ------------------------------------------------------------------------


def test_start_checks_catalogue_allow_list_and_one_live_attempt(cw):
    phone = cw.owner_phone()
    assert start(cw, phone, "gmail") == (404, {"error": "unknown_app"})  # not in the catalogue
    cw.cs.catalogue_set("gmail", "ac_gmailManaged", "managed")
    assert start(cw, phone, "gmail") == (404, {"error": "unknown_app"})  # in no allow-list
    assert start(cw, phone, "../etc")[0] == 404
    s, body = start(cw, phone)
    assert s == 201
    assert start(cw, phone) == (409, {"error": "attempt_live"})
    owner_browser(cw).go(body["start_url"])
    assert start(cw, phone) == (409, {"error": "already_connected"})


def test_start_refuses_user_id_and_ignores_identity_fields(cw):
    phone = cw.owner_phone()
    s, body, _, _ = phone.call("POST", "/v1/connect/start", {"app": "googlecalendar",
                                                               "user_id": "t_" + "0" * 40})
    assert (s, body) == (400, {"error": "user_id_not_accepted"})
    s, body, _, _ = phone.call("POST", "/v1/connect/start",
                               {"app": "googlecalendar", "tenant": "salon-b"})
    assert s == 201
    assert cw.cs.attempt(body["attempt_id"]).tenant_id == cw.store.tenant("salon-a").tenant_id


def test_phone_routes_refuse_the_tenant_container(cw):
    """AC-9: a request from the tenant container (it holds a bearer, never a device key)."""
    a = cw.tenants["salon-a"]
    for method, path in (("GET", "/v1/apps"), ("POST", "/v1/connect/start")):
        s, body, _, _ = cw.client.call(method, path, bearer=a.bearer, body={"app": "googlecalendar"}
                                       if method == "POST" else None)
        assert (s, body) == (401, {"error": "unauthorized"})
    phone = cw.owner_phone()
    s, _, _, _ = phone.call("GET", "/v1/apps", bearer=a.bearer)  # bearer instead of the JWS
    assert s == 401


def test_device_signature_is_single_use_and_bound_to_the_request(cw):
    phone = cw.owner_phone()
    raw = b'{"app":"googlecalendar"}'
    token = phone.sign("POST", "/v1/connect/start", raw)
    hdr = {"Authorization": f"HQC-Device {token}", "Content-Type": "application/json"}
    assert cw.client.call("POST", "/v1/connect/start", raw=raw, headers=hdr)[0] == 201
    # replay of the same signed request: the challenge is burned
    assert cw.client.call("POST", "/v1/connect/start", raw=raw, headers=hdr)[0] == 401
    # body swapped after signing
    token = phone.sign("POST", "/v1/connect/start", raw)
    other = b'{"app":"google_my_business"}'
    hdr = {"Authorization": f"HQC-Device {token}", "Content-Type": "application/json"}
    assert cw.client.call("POST", "/v1/connect/start", raw=other, headers=hdr)[0] == 401
    # signed for another path
    token = phone.sign("GET", "/v1/apps?x=1", b"")
    assert cw.client.call("GET", "/v1/apps", headers={"Authorization": f"HQC-Device {token}"})[0] == 401
    # unknown challenge, wrong audience
    assert phone.call("GET", "/v1/apps", chal="A" * 43)[0] == 401
    assert phone.call("GET", "/v1/apps", overrides={"aud": "https://evil.test"})[0] == 401
    # a revoked device
    cw.cs.revoke_device("salon-a", phone.dk)
    assert phone.call("GET", "/v1/apps")[0] == 401


# -- enrolment (BR-6, AC-9, SR-C13 option a) ------------------------------------------------------


def test_owner_enrols_and_staff_cannot(cw):
    owner = Phone(cw.client)
    s, body, _, raw = owner.enrol(cw.visa, "owner-salon-a", "orgAAAA1111")
    assert s == 201 and re.fullmatch(r"dk_[A-Za-z0-9]{22}", body["device_key_id"])
    assert cw.cs.device(body["device_key_id"]).tenant_id == cw.store.tenant("salon-a").tenant_id
    staff = Phone(cw.client)
    s, body, _, _ = staff.enrol(cw.visa, "staff-salon-a", "orgAAAA1111")
    assert (s, body) == (403, {"error": "not_owner"})
    # staff can't borrow the owner scope by asking for it: the token's scope is Visa's
    s, body, _, _ = Phone(cw.client).enrol(cw.visa, "staff-salon-a", "orgAAAA1111",
                                           visa_token=cw.visa.org_token("staff-salon-a", "orgAAAA1111",
                                                                        scope="hqc:connect"))
    assert (s, body) == (403, {"error": "not_owner"})


@pytest.mark.parametrize("case,expect", [
    ("generic_org_token", "aud_generic_org_token"),
    ("no_org", "org_missing"),
    ("other_audience", "aud"),
    ("web_client_token", "client_id"),
    ("stale_sign_in", "auth_stale"),
    ("id_token_for_another_key", "nonce"),
    ("id_token_other_user", "sub_mismatch"),
    ("unknown_org", "org"),
])
def test_enrolment_refuses_bad_visa_tokens(cw, case, expect):
    p = Phone(cw.client)
    sub, org = "owner-salon-a", "orgAAAA1111"
    chal = p.challenge()
    good_nonce = enrol_nonce(base64.urlsafe_b64decode(chal + "="), p.jkt)
    kw = {}
    v = cw.visa
    if case == "generic_org_token":
        kw["visa_token"] = v.org_token(sub, org, aud="urn:logto:resource:organizations")
    elif case == "no_org":
        kw["visa_token"] = v.org_token(sub, None, scope="hqc:connect hqc:approve")
    elif case == "other_audience":
        kw["visa_token"] = v.org_token(sub, org, aud="https://hq-test.ourco.example")
    elif case == "web_client_token":
        kw["visa_token"] = v.org_token(sub, org, client_id="hqcbrokerweb01")
    elif case == "stale_sign_in":
        kw["id_token"] = v.id_token(sub, good_nonce, auth_time=int(time.time()) - 3600)
    elif case == "id_token_for_another_key":
        kw["id_token"] = v.id_token(sub, enrol_nonce(base64.urlsafe_b64decode(chal + "="),
                                                     Phone(cw.client).jkt))
    elif case == "id_token_other_user":
        kw["id_token"] = v.id_token("owner-salon-b", good_nonce)
    elif case == "unknown_org":
        v.add_member(sub, "orgZZZZ9999", "owner")
        kw["visa_token"] = v.org_token(sub, "orgZZZZ9999")
    s, body, _, _ = p.enrol(v, sub, org, chal=chal, **kw)
    assert s == 401 and body == {"error": "visa_token", "reason": expect}, body
    assert p.dk is None


def test_enrolment_binding_and_replay(cw):
    v, sub, org = cw.visa, "owner-salon-a", "orgAAAA1111"
    p = Phone(cw.client)
    # ath must bind the Visa token: another owner token in the body than the one signed over
    chal = p.challenge()
    s, body, _, _ = p.enrol(v, sub, org, chal=chal, jws_overrides={"ath": "B" * 43})
    assert (s, body) == (401, {"error": "visa_token", "reason": "ath"})
    # the challenge was burned by that attempt
    s, body, _, _ = p.enrol(v, sub, org, chal=chal)
    assert s in (401, 410)
    # a good enrolment, then the same Visa tokens with a fresh challenge and a new key: replay
    chal = p.challenge()
    vt, it = p.enrol_tokens(v, sub, org, chal)
    assert p.enrol(v, sub, org, chal=chal, visa_token=vt, id_token=it)[0] == 201
    q = Phone(cw.client)
    s, body, _, _ = q.enrol(v, sub, org, visa_token=vt)
    assert s == 401
    # the same key can't enrol twice
    s, body, _, _ = p.enrol(v, sub, org)
    assert (s, body) == (409, {"error": "key_already_enrolled"})
    # enrolment JWS for another audience, an unknown challenge, extra body fields, user_id
    assert Phone(cw.client).enrol(v, sub, org, jws_overrides={"aud": "https://evil.test"})[0] == 401
    assert Phone(cw.client).enrol(v, sub, org, chal="C" * 43)[0] == 410
    r = Phone(cw.client)
    assert r.enrol(v, sub, org, body={"visa_token": "x", "id_token": "y", "extra": 1})[0] == 400
    s, body, _, _ = Phone(cw.client).enrol(v, sub, org, body={"visa_token": "x", "user_id": "t_x"})
    assert (s, body) == (400, {"error": "user_id_not_accepted"})


def test_enrolment_needs_the_device_key_jws(cw):
    v = cw.visa
    vt = v.org_token("owner-salon-a", "orgAAAA1111")
    s, body, _, _ = cw.client.call("POST", "/v1/devices/enrol",
                                   body={"visa_token": vt, "id_token": "x"})
    assert (s, body) == (401, {"error": "unauthorized"})
    a = cw.tenants["salon-a"]
    s, _, _, _ = cw.client.call("POST", "/v1/devices/enrol", bearer=a.bearer,
                                body={"visa_token": vt, "id_token": "x"})
    assert s == 401


# -- the tab: refusals (SR-C5, SR-C6, AC-4, AC-49) ----------------------------------------------


def _go_to_composio(cw, browser, start_url):
    """Run the tab up to Composio's hosted link (Visa check passed). Returns the pending ca."""
    status, url, _ = browser.go(start_url, stop_at_composio=True)
    assert url.startswith("https://connect.composio.dev/link/lk_"), (status, url)
    return url.split("/lk_", 1)[1]


def _assert_refused(cw, attempt_id, *, ca=None, reason=None):
    a = attempt_row(cw, attempt_id)
    assert a.status == "failed", a
    if reason:
        row = cw.store._db.execute("SELECT reason FROM connect_attempts WHERE attempt_id = ?",
                                   (attempt_id,)).fetchone()
        assert row[0] == reason, row
    if ca:
        assert ca not in cw.composio.accounts, "the pending account must be deleted (AC-4)"
    assert connected(cw) is None


def test_forged_callback_with_ids_in_the_query_is_refused(cw):
    """T-5: callback parameters are never proof."""
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = owner_browser(cw)
    ca = _go_to_composio(cw, b, body["start_url"])
    status, _, raw = b.go(f"{ORIGIN}/v/oauth?" + urlencode(
        {"status": "success", "connected_account_id": ca}))
    assert status == 400 and b"can't be used" in raw
    assert cw.composio.called("complete_auth") == []
    _assert_refused(cw, body["attempt_id"], ca=ca, reason="verifier_no_session_uri")


def test_forged_callback_with_an_attackers_session_uri_is_refused(cw):
    """T-6 login CSRF: an attacker completes their OWN pending connection (their tenant's
    user_id) and delivers the session_uri to the owner's browser, which holds a live attempt.
    complete_auth with the owner's user_id is 404 at Composio; the broker refuses and deletes."""
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = owner_browser(cw)
    ca = _go_to_composio(cw, b, body["start_url"])
    attacker = cw.composio.link(cw.store.tenant("salon-b").user_id, "ac_gcalManaged1")
    evil_uri = cw.composio.consent(attacker.connected_account_id)
    status, _, _ = b.go(f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": evil_uri}))
    assert status == 400
    _assert_refused(cw, body["attempt_id"], ca=ca, reason="session_uri_rejected")
    assert cw.composio.accounts[attacker.connected_account_id].status == "INITIATED"
    assert "security.connect.session_uri_rejected" in security_kinds(cw)


def test_forged_callback_for_another_pending_account_of_the_same_tenant_is_refused(cw):
    """Composio completes a pending account of the right user_id that is NOT the one this tab
    started (a stale or planted link): the ids differ, both accounts are deleted (AC-4)."""
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = owner_browser(cw)
    ca = _go_to_composio(cw, b, body["start_url"])
    other = cw.composio.link(cw.store.tenant("salon-a").user_id, "ac_gcalManaged1")
    uri = cw.composio.consent(other.connected_account_id)
    status, _, _ = b.go(f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": uri}))
    assert status == 400
    _assert_refused(cw, body["attempt_id"], ca=ca, reason="account_mismatch")
    assert other.connected_account_id not in cw.composio.accounts


def test_toolkit_mismatch_is_refused(cw):
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = owner_browser(cw)
    ca = _go_to_composio(cw, b, body["start_url"])
    cw.composio.complete_returns[ca] = (ca, "gmail")
    status, _, _ = b.go(f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": cw.composio.consent(ca)}))
    assert status == 400
    _assert_refused(cw, body["attempt_id"], ca=ca, reason="account_mismatch")


@pytest.mark.parametrize("status,account_type,owner", [
    ("INITIATED", "PRIVATE", True), ("ACTIVE", "SHARED", True), ("ACTIVE", "PRIVATE", False)])
def test_account_must_be_active_private_and_listed_for_the_tenant(cw, monkeypatch, status,
                                                                  account_type, owner):
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = owner_browser(cw)
    ca = _go_to_composio(cw, b, body["start_url"])
    real = cw.composio.find_account

    def find(user_id, conn):
        info = real(user_id, conn)
        if info is None:
            return None
        if not owner:
            return None
        return AccountInfo(info.connected_account_id, info.user_id, info.toolkit_slug, status,
                           account_type)

    monkeypatch.setattr(cw.composio, "find_account", find)
    s, _, _ = b.go(f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": cw.composio.consent(ca)}))
    assert s == 400
    _assert_refused(cw, body["attempt_id"], ca=ca, reason="account_not_active_private")


def test_replayed_session_uri_after_success_is_refused(cw):
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = owner_browser(cw)
    ca = _go_to_composio(cw, b, body["start_url"])
    uri = cw.composio.consent(ca)
    assert b.go(f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": uri}))[1].startswith(APP_DONE)
    before = len(cw.composio.called("complete_auth"))
    # same browser: the attempt is done and its cookie cleared -> refused, Composio not called
    status, _, _ = b.go(f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": uri}))
    assert status == 400 and len(cw.composio.called("complete_auth")) == before
    assert connected(cw).status == "on"  # the real connection is untouched


def test_replayed_session_uri_into_a_new_attempt_is_refused(cw):
    """A captured session_uri replayed into a fresh, owner-checked attempt: Composio's
    single-use rule answers 404, the broker refuses and deletes the new pending account."""
    phone = cw.owner_phone()
    _, body = start(cw, phone, "google_my_business")
    b = owner_browser(cw)
    ca1 = _go_to_composio(cw, b, body["start_url"])
    uri = cw.composio.consent(ca1)
    b.go(f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": uri}))
    assert connected(cw, app="google_my_business") is not None
    _, body2 = start(cw, phone)
    b2 = owner_browser(cw)
    ca2 = _go_to_composio(cw, b2, body2["start_url"])
    status, _, _ = b2.go(f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": uri}))
    assert status == 400
    _assert_refused(cw, body2["attempt_id"], ca=ca2, reason="session_uri_rejected")


def test_missing_cookie_at_the_verifier_is_refused_without_calling_composio(cw):
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = owner_browser(cw)
    ca = _go_to_composio(cw, b, body["start_url"])
    b.send_cookies = False  # e.g. the link was finished in another browser
    status, _, _ = b.go(f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": cw.composio.consent(ca)}))
    assert status == 400
    assert cw.composio.called("complete_auth") == []
    assert connected(cw) is None
    assert "security.verifier.missing_cookie" in security_kinds(cw)


def test_missing_cookie_at_the_visa_callback_is_refused(cw):
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = owner_browser(cw)
    b.send_cookies = False
    status, url, _ = b.go(body["start_url"])
    assert status == 400 and url.startswith(f"{ORIGIN}/v/visa")
    assert connected(cw) is None and cw.composio.called("complete_auth") == []


def test_reopening_the_composio_link_after_the_ticket_was_used_is_refused(cw):
    """Spike §12.3: Composio's link is reusable for 10 minutes. A second person who gets hold of
    it consents in their own browser (no attempt cookie): never completed."""
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = owner_browser(cw)
    ca = _go_to_composio(cw, b, body["start_url"])
    other = cw.browser()
    status, _, _ = other.go(f"https://connect.composio.dev/link/lk_{ca}")
    assert status == 400 and cw.composio.called("complete_auth") == []
    # and the one-time ticket itself
    status, _, _ = cw.browser().go(body["start_url"])
    assert status == 400


def test_skipping_the_visa_check_is_refused(cw):
    """Ticket opened (cookie set), Visa never answered, straight to the verifier."""
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = cw.browser()
    s, h, _ = b.get(body["start_url"])
    assert s == 302 and "__Host-hqc" in b.cookies
    ca = cw.cs.attempt(body["attempt_id"]).composio_account_id
    status, _, _ = b.go(f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": cw.composio.consent(ca)}))
    assert status == 400 and cw.composio.called("complete_auth") == []
    _assert_refused(cw, body["attempt_id"], ca=ca)


def test_staff_account_in_the_tab_is_refused(cw):
    """SR-C6: a staff member opens the link (an ops link, or the owner's forwarded one)."""
    r = cw.svc.start(cw.store.tenant("salon-a"), "googlecalendar", origin="ops")
    b = cw.browser()
    cw.visa.browser_sub = "staff-salon-a"
    status, url, raw = b.go(r["start_url"])
    assert status == 400 and url.startswith(f"{ORIGIN}/v/visa")
    _assert_refused(cw, r["attempt_id"], reason="visa_not_owner")
    assert cw.composio.called("complete_auth") == []
    ca = cw.composio.called("link")[0]
    assert not cw.composio.accounts, ca


def test_other_tenants_owner_in_the_tab_is_refused(cw):
    """SR-C6: salon-b's owner opens salon-a's link. Visa refuses an org token for an org they
    are not a member of; the broker refuses and deletes the pending account."""
    r = cw.svc.start(cw.store.tenant("salon-a"), "googlecalendar", origin="ops")
    b = cw.browser()
    cw.visa.browser_sub = "owner-salon-b"
    status, _, _ = b.go(r["start_url"])
    assert status == 400
    _assert_refused(cw, r["attempt_id"], reason="visa_not_member")
    assert not cw.composio.accounts


def test_other_tenants_owner_with_a_token_for_their_own_org_is_refused(cw, monkeypatch):
    """Belt and braces: even if Visa handed back an owner token for ANOTHER org, the broker pins
    the tenant's own org id (F-3)."""
    r = cw.svc.start(cw.store.tenant("salon-a"), "googlecalendar", origin="ops")
    v = cw.visa
    v.browser_sub = "owner-salon-b"
    monkeypatch.setattr(v, "org_token_grant", lambda **kw: v.org_token(
        "owner-salon-b", "orgBBBB2222", client_id="hqcbrokerweb01"))
    status, _, _ = cw.browser().go(r["start_url"])
    assert status == 400
    _assert_refused(cw, r["attempt_id"], reason="visa_org")


def test_other_tenants_owner_device_sees_and_touches_nothing(cw):
    pa = cw.owner_phone("salon-a")
    _, body = start(cw, pa)
    owner_browser(cw).go(body["start_url"])
    cn = connected(cw).connection_id
    pb = cw.owner_phone("salon-b")
    s, apps, _, _ = pb.call("GET", "/v1/apps")
    assert all(a["connection_id"] is None for a in apps["apps"])
    unknown = pb.call("POST", "/v1/connections/cn_AAAAAAAAAAAAAAAAAAAAAA/disconnect", {})
    foreign = pb.call("POST", f"/v1/connections/{cn}/disconnect", {})
    assert foreign[0] == 404 and foreign[3] == unknown[3]
    assert connected(cw).status == "on"


def test_state_mismatch_and_visa_errors_are_refused(cw):
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = cw.browser()
    s, h, _ = b.get(body["start_url"])
    assert "state" in parse_qs(urlsplit(h["location"]).query)
    status, _, _ = b.go(f"{ORIGIN}/v/visa?" + urlencode({"code": "x", "state": "forged"}))
    assert status == 400
    _assert_refused(cw, body["attempt_id"], reason="state_mismatch")
    # Visa says access_denied after the interactive try
    _, body = start(cw, phone)
    b = cw.browser()
    cw.visa.browser_sub, cw.visa.sign_in_as = None, None
    status, _, _ = b.go(body["start_url"])
    assert status == 400
    _assert_refused(cw, body["attempt_id"], reason="visa_error")


def test_expired_attempt_is_refused_and_cleaned_up(cw):
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    b = owner_browser(cw)
    ca = _go_to_composio(cw, b, body["start_url"])
    cw.store._db.execute("UPDATE connect_attempts SET expires_at = 1 WHERE attempt_id = ?",
                         (body["attempt_id"],))
    status, _, _ = b.go(f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": cw.composio.consent(ca)}))
    assert status == 400 and cw.composio.called("complete_auth") == []
    assert connected(cw) is None
    assert ca not in cw.composio.accounts


# -- disconnect (BR-31, AC-63) ------------------------------------------------------------------


def test_disconnect_revokes_then_deletes(cw):
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    owner_browser(cw).go(body["start_url"])
    c = connected(cw)
    s, out, _, raw = phone.call("POST", f"/v1/connections/{c.connection_id}/disconnect", {})
    assert s == 200 and not LEAK.search(raw)
    assert out["state"] == "disconnected" and out["revoked"] is True
    assert any("myaccount.google.com/permissions" in x for x in out["provider_checklist"])
    order = [n for n, _ in cw.composio.calls if n in ("revoke_account", "delete_account")]
    assert order == ["revoke_account", "delete_account"]
    assert c.composio_account_id not in cw.composio.accounts
    s, apps, _, _ = phone.call("GET", "/v1/apps")
    assert next(a for a in apps["apps"] if a["app"] == "googlecalendar")["state"] == "not_connected"
    kinds = [k for _, _, _, k, _ in cw.store.activity(200)]
    assert {"connection.paused", "connection.revoke", "connection.disconnected"} <= set(kinds)
    # and it can be connected again
    assert start(cw, phone)[0] == 201


def test_disconnect_when_composio_cannot_delete_leaves_it_broken_not_on(cw):
    phone = cw.owner_phone()
    _, body = start(cw, phone)
    owner_browser(cw).go(body["start_url"])
    c = connected(cw)
    cw.composio.fail_delete = True
    cw.composio.revocable = False
    s, out, _, _ = phone.call("POST", f"/v1/connections/{c.connection_id}/disconnect", {})
    assert (s, out) == (502, {"error": "composio_unavailable"})
    assert connected(cw).status == "broken"
