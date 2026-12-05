"""Session builder and the fake Composio client: the locked rules (E1 card, SR-C4/C9/C31)."""

from __future__ import annotations

import pytest

from hq_broker.composio import (
    ApprovalRequested,
    ComposioError,
    SessionConfigMismatch,
    SessionSpec,
    ToolkitPolicy,
    assert_no_require_approval,
    open_session,
    verify_session_config,
)
from hq_broker.identity import derive_user_id

from .conftest import USER_ID_KEY
from .fakes import FakeComposio, FakeComposioViolation, check_payload

CAL = ToolkitPolicy("20261101_00", ("GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_LIST_CALENDARS"))


def spec(**toolkits) -> SessionSpec:
    return SessionSpec(derive_user_id(USER_ID_KEY, "orgA"), toolkits or {"googlecalendar": CAL})


def test_payload_is_the_direct_tools_preset_with_instant_off():
    p = spec().payload()
    assert p["instant"] is False
    assert p["manage_connections"] == {"enable": False}
    assert p["workbench"] == {"enable": False}
    assert p["proxy_execute"] == {"enable": False}
    assert p["search"] == {"enable": False}
    assert p["execute"] == {"enable_multi_execute": False}
    assert p["multi_account"] == {"enable": False}
    assert p["toolkits"] == {"enable": ["googlecalendar"]}
    assert p["preload"]["tools"] == sorted(CAL.tools)
    assert "require_approval" not in repr(p)


def test_empty_allow_list_is_explicitly_empty():
    p = SessionSpec(derive_user_id(USER_ID_KEY, "orgA"), {}).payload()
    assert p["toolkits"] == {"enable": []} and p["preload"] == {"tools": []} and p["tools"] == {}


def test_versions_must_be_pinned_and_meta_tools_refused():
    for bad in ("latest", "", "2026-11-01", "20261101"):
        with pytest.raises(ValueError, match="pinned"):
            ToolkitPolicy(bad, ())
    with pytest.raises(ValueError, match="meta"):
        ToolkitPolicy("20261101_00", ("COMPOSIO_MANAGE_CONNECTIONS",))
    with pytest.raises(ValueError):
        ToolkitPolicy("20261101_00", ("lowercase",))


def test_config_hash_covers_version_pins():
    a = spec(googlecalendar=ToolkitPolicy("20261101_00", CAL.tools)).config_hash()
    b = spec(googlecalendar=ToolkitPolicy("20261201_00", CAL.tools)).config_hash()
    assert a != b and a.startswith("sha256:")


def test_user_id_must_be_opaque():
    for bad in ("ayanda@salon.example", "Ayanda's Salon", "+263771234567", "hqc-spike-test-tenant"):
        with pytest.raises(ValueError, match="opaque"):
            SessionSpec(bad, {})


def test_require_approval_is_refused_at_any_depth():
    with pytest.raises(ValueError):
        assert_no_require_approval({"tools": {"gmail": {"require_approval": ["X"]}}})
    with pytest.raises(ValueError):
        assert_no_require_approval({"toolkits": [{"require_approval": []}]})
    with pytest.raises(FakeComposioViolation):
        check_payload({"user_id": derive_user_id(USER_ID_KEY, "o"), "require_approval": ["X"]})


def test_fake_rejects_pii_anywhere_in_payloads():
    uid = derive_user_id(USER_ID_KEY, "o")
    for value in ("ayanda@example.com", "+263 77 123 4567", "Ayanda Salon"):
        with pytest.raises(FakeComposioViolation, match="PII"):
            check_payload({"user_id": uid, "label": value})
    fake = FakeComposio()
    with pytest.raises(FakeComposioViolation):
        fake.link("ayanda@example.com", "ac_x")


def test_open_session_reads_back_the_config():
    fake = FakeComposio()
    info = open_session(fake, spec())
    assert info.session_id.startswith("trs_")
    assert fake.calls[0][0] == "create_session"


@pytest.mark.parametrize("tamper", [
    {"instant": True},
    {"instant": None},
    {"workbench": {"enable": True}},
    {"manage_connections": {"enabled": True}},
    {"search": {"enable": True}},
    {"execute": {"enable_multi_execute": True}},
    {"multi_account": {"enable": True}},
    {"proxy_execute": {"enable": True}},
    {"toolkits": {"enabled": ["googlecalendar", "gmail"]}},
    {"tools": {"googlecalendar": {"enabled": ["GOOGLECALENDAR_EVENTS_LIST",
                                               "GOOGLECALENDAR_CREATE_EVENT"]}}},
    {"tools": {"googlecalendar": {"enabled": list(CAL.tools),
                                  "require_approval": ["GOOGLECALENDAR_EVENTS_LIST"]}}},
    {"user_id": "t_" + "0" * 40},
])
def test_read_back_mismatch_is_fatal(tamper):
    fake = FakeComposio(tamper=tamper)
    with pytest.raises(SessionConfigMismatch):
        open_session(fake, spec())


def test_verify_accepts_the_real_echo_shape():
    """Shape copied from the live session-direct.json (spike §12 evidence): `enable` -> `enabled`."""
    s = spec()
    real = {
        "user_id": s.user_id, "toolkits": {"enabled": ["googlecalendar"]}, "instant": False,
        "manage_connections": {"enabled": False, "enable_wait_for_connections": False},
        "tools": {"googlecalendar": {"enabled": list(CAL.tools)}},
        "workbench": {"enable": False, "tool_execution_enabled": True},
        "multi_account": {"enable": False}, "preload": {"tools": list(CAL.tools)},
        "search": {"enable": False}, "execute": {"enable_multi_execute": False},
    }
    verify_session_config(s, real)


def test_fake_execute_enforces_the_session_list_and_never_relays_approval():
    fake = FakeComposio(approval_tools={"GOOGLECALENDAR_LIST_CALENDARS"})
    info = open_session(fake, spec())
    assert fake.execute(info.session_id, "GOOGLECALENDAR_EVENTS_LIST", {}) == {"ok": True}
    with pytest.raises(ComposioError, match="404"):
        fake.execute(info.session_id, "GOOGLECALENDAR_CREATE_EVENT", {})
    with pytest.raises(ApprovalRequested):
        fake.execute(info.session_id, "GOOGLECALENDAR_LIST_CALENDARS", {})
