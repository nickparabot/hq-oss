"""The production Composio client, against a fake transport (no network): request shape, key
handling, result mapping, and error messages that never carry a body, a header or the key."""

from __future__ import annotations

import io
import json
import urllib.error

import pytest

from hq_broker.composio import (
    ApprovalRequested,
    ComposioError,
    SessionGone,
    SessionSpec,
    ToolBlocked,
    ToolFailed,
    ToolkitPolicy,
    canonical_sha256,
)
from hq_broker.composio_http import HttpComposio
from hq_broker.identity import derive_user_id
from hq_broker.secretfile import Secret

from .conftest import USER_ID_KEY

KEY = b"ak_TESTKEY_never_printed"


class Resp:
    def __init__(self, status, body):
        self.status, self._body = status, json.dumps(body).encode()

    def read(self, n=-1):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class Opener:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    def open(self, req, timeout=None):
        self.requests.append(req)
        status, body = self.responses.pop(0)
        if status >= 400:
            raise urllib.error.HTTPError(req.full_url, status, "x", {},
                                         io.BytesIO(json.dumps(body).encode()))
        return Resp(status, body)


def client(*responses):
    c = HttpComposio(Secret("composio_api_key", KEY))
    c._opener = Opener(*responses)
    return c


SPEC = SessionSpec(derive_user_id(USER_ID_KEY, "orgA"),
                   {"googlecalendar": ToolkitPolicy("20261101_00", ("GOOGLECALENDAR_EVENTS_LIST",))})


def test_https_only_and_repr_hides_the_key():
    with pytest.raises(ValueError):
        HttpComposio(Secret("k", KEY), base="http://backend.composio.dev")
    assert KEY.decode() not in repr(client())


def test_create_session_sends_the_spec_with_the_key_in_a_header_only():
    c = client((201, {"session_id": "trs_abc123", "config": {"user_id": SPEC.user_id}}))
    info = c.create_session(SPEC)
    req = c._opener.requests[0]
    assert req.full_url == "https://backend.composio.dev/api/v3.1/tool_router/session"
    assert req.get_method() == "POST"
    assert req.get_header("X-api-key") == KEY.decode()
    assert json.loads(req.data) == SPEC.payload()
    assert KEY not in req.data
    assert info.session_id == "trs_abc123"


def test_list_session_tools_hashes_the_schema_like_catalog_regen():
    schema = {"properties": {"calendarId": {"type": "string"}}, "type": "object"}
    c = client((200, {"items": [{"slug": "GOOGLECALENDAR_EVENTS_LIST", "version": "20261101_00",
                                 "input_parameters": schema}], "total_pages": 1}))
    (t,) = c.list_session_tools("trs_abc123")
    assert (t.slug, t.version, t.input_sha256) == ("GOOGLECALENDAR_EVENTS_LIST", "20261101_00",
                                                   canonical_sha256(schema))
    assert c._opener.requests[0].full_url.endswith("/session/trs_abc123/tools?limit=1000")


def test_execute_maps_result_types():
    ok = client((200, {"result_type": "completed", "data": {"items": []}, "log_id": "log_1"}))
    assert ok.execute("trs_abc123", "GOOGLECALENDAR_EVENTS_LIST", {"maxResults": 5}) == {"items": []}
    assert json.loads(ok._opener.requests[0].data) == {
        "tool_slug": "GOOGLECALENDAR_EVENTS_LIST", "arguments": {"maxResults": 5}}
    with pytest.raises(ToolFailed) as exc:
        client((200, {"result_type": "failed", "error": "Not Found: calendar"})).execute(
            "trs_abc123", "X_Y", {})
    assert exc.value.provider_message == "Not Found: calendar"
    assert "Not Found" not in str(exc.value)  # provider text never in the message (logs)
    with pytest.raises(ApprovalRequested):
        client((200, {"result_type": "input_required"})).execute("trs_abc123", "X_Y", {})
    with pytest.raises(ToolBlocked):
        client((200, {"result_type": "blocked"})).execute("trs_abc123", "X_Y", {})
    with pytest.raises(SessionGone):
        client((404, {"error": {"slug": "ToolRouterV2_SessionNotFound"}})).execute(
            "trs_abc123", "X_Y", {})


def test_errors_carry_route_status_and_code_only():
    secret_body = {"error": {"slug": "Auth_Invalid", "message": "key ak_TESTKEY_never_printed bad"}}
    with pytest.raises(ComposioError) as exc:
        client((401, secret_body)).create_session(SPEC)
    msg = str(exc.value)
    assert msg == "Composio POST /api/v3.1/tool_router/session: HTTP 401 Auth_Invalid"
    with pytest.raises(ComposioError) as exc:
        client((500, {"error": {"slug": "x" * 200}})).execute("trs_abc123", "X_Y", {})
    assert "xxxx" not in str(exc.value)
    with pytest.raises(ComposioError):
        client().execute("../../etc", "X_Y", {})  # never a path from outside


def test_link_sends_only_the_opaque_ids_and_maps_the_result():
    from hq_broker.composio import LinkResult

    c = client((201, {"connected_account_id": "ca_abc12345", "redirect_url": "https://auth.example/x",
                      "expires_at": "2026-12-01T00:00:00Z", "experimental": {"account_type": "PRIVATE"}}))
    got = c.link(SPEC.user_id, "ac_gcalManaged1")
    req = c._opener.requests[0]
    assert req.full_url == "https://backend.composio.dev/api/v3.1/connected_accounts/link"
    assert json.loads(req.data) == {"user_id": SPEC.user_id, "auth_config_id": "ac_gcalManaged1"}
    assert b"alias" not in req.data and b"SHARED" not in req.data
    assert got == LinkResult("ca_abc12345", "https://auth.example/x", "2026-12-01T00:00:00Z")
    with pytest.raises(ValueError):
        client().link("not-an-opaque-id", "ac_gcalManaged1")
    with pytest.raises(ValueError):
        client().link(SPEC.user_id, "not-an-auth-config")
    with pytest.raises(ComposioError):
        client((201, {"connected_account_id": "ca_abc12345", "redirect_url": "https://a/x",
                      "expires_at": "2026-12-01T00:00:00Z",
                      "experimental": {"account_type": "SHARED"}})).link(SPEC.user_id, "ac_gcalManaged1")


def test_complete_auth_keeps_the_status_for_the_caller():
    from hq_broker.composio import ComposioHttpError

    with pytest.raises(ComposioHttpError) as exc:
        client((404, {"error": {"slug": "auth_session_not_found"}})).complete_auth(
            SPEC.user_id, "https://backend.composio.dev/api/v3.1/session/x")
    assert exc.value.status == 404
    c = client((200, {"connected_account_id": "ca_abc12345", "toolkit_slug": "googlecalendar"}))
    assert c.complete_auth(SPEC.user_id, "https://backend.composio.dev/api/v3.1/session/x") == \
        ("ca_abc12345", "googlecalendar")


def test_find_account_is_the_ownership_proof():
    q = {"user_ids": SPEC.user_id, "connected_account_ids": "ca_abc12345", "limit": "2"}
    hit = {"id": "ca_abc12345", "status": "ACTIVE", "toolkit": {"slug": "googlecalendar"},
           "experimental": {"account_type": "PRIVATE"}}
    c = client((200, {"items": [hit]}))
    info = c.find_account(SPEC.user_id, "ca_abc12345")
    assert (info.connected_account_id, info.user_id, info.toolkit_slug, info.status) == \
        ("ca_abc12345", SPEC.user_id, "googlecalendar", "ACTIVE")
    assert c._opener.requests[0].full_url.endswith(
        "/api/v3.1/connected_accounts?user_ids=" + SPEC.user_id
        + "&connected_account_ids=ca_abc12345&limit=2")
    assert q["limit"] == "2"
    assert client((200, {"items": []})).find_account(SPEC.user_id, "ca_abc12345") is None


def test_revoke_and_delete_are_best_effort():
    assert client((200, {})).revoke_account("ca_abc12345") is True
    assert client((400, {"error": {"slug": "Toolkit_NoRevoke"}})).revoke_account("ca_abc12345") is False
    assert client((409, {})).revoke_account("ca_abc12345") is False
    with pytest.raises(ComposioError):
        client((500, {})).revoke_account("ca_abc12345")
    client((404, {})).delete_account("ca_abc12345")  # already gone is fine
    with pytest.raises(ComposioError):
        client((500, {})).delete_account("ca_abc12345")
