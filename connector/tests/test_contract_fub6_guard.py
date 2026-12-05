"""FU-B6 contract tests — the four AC-RM5a refusals, AC-RM5b per-method, and the install check.

Everything here runs against the REAL ``tui_gateway.server`` registry in a child process
(``tests/fub6_live_probe.py``): importing the gateway into pytest would redirect ``sys.stdout``
and build the whole server namespace. One child run produces a report; the tests assert on it.

Pinned with ``requires_hermes`` (see ``pytest.ini`` + ``conftest.pytest_collection_modifyitems``):
these are assertions about Hermes v0.22.2's registry, transport identity and target resolution.

Written to fail first: on the pre-guard commit the probe reports ``resolved: 1`` for A and B
instead of a refusal, and ``guard_module: false``.
"""
from __future__ import annotations

import glob
import json
import os
import subprocess
import sys
import threading
import types
from pathlib import Path

import pytest

from conftest import PLUGIN_DIR

pytestmark = pytest.mark.requires_hermes

PROBE = Path(__file__).resolve().parent / "fub6_live_probe.py"
REFUSED = 4403
#: Every probe that must be refused, and the field the audit row must name.
EXPECTED_REFUSALS = {
    "A_room_always_by_session_id": "source",
    "B_room_always_by_request_id_only": "source",
    "D_plain_always": "choice",
    "E_plain_all_true": "all",
    "G_room_once_by_session_id": "source",
    "H_room_once_by_request_id_only": "source",
    "K_fail_closed": "guard_error",
}


def _hermes_python() -> str:
    """The managed interpreter the connector runs on (same resolution as ``connector/bin/test``).

    A plain ``.venv`` python re-launches itself through ``hermes_cli.venv_sync`` (isolated mode),
    which loses the connector venv's ``.pth``; the managed interpreter needs no relaunch.
    """
    env = os.environ.get("HERMES_PYTHON")
    if env and os.access(env, os.X_OK):
        return env
    for facts in sorted(glob.glob(os.path.expanduser("~/.hermes/installs/*/facts.json"))):
        try:
            data = json.loads(Path(facts).read_text(encoding="utf-8"))
            python = Path(data["packages"]["venv"]["environment"]) / "bin" / "python"
        except Exception:  # pragma: no cover - malformed facts.json
            continue
        if os.access(python, os.X_OK):
            return str(python)
    return sys.executable  # pragma: no cover - no managed install


@pytest.fixture(scope="module")
def live(tmp_path_factory):
    """One real-gateway child process; returns its report."""
    home = tmp_path_factory.mktemp("fub6-home")
    out = home / "report.json"
    env = {k: v for k, v in os.environ.items() if not k.startswith(("HERMES_KANBAN", "HERMES_DELEGATED"))}
    env.update(HERMES_HOME=str(home), HERMES_SKIP_ONBOARD="1", PYTHONDONTWRITEBYTECODE="1")
    proc = subprocess.run([_hermes_python(), str(PROBE), str(out)], env=env, cwd=str(PLUGIN_DIR.parent),
                          capture_output=True, text=True, timeout=300)
    assert out.exists(), f"probe wrote no report (rc={proc.returncode})\n{proc.stderr[-4000:]}"
    report = json.loads(out.read_text(encoding="utf-8"))
    report["_stderr"] = proc.stderr[-4000:]
    return report


def _probe(live, name):
    assert name in live["probes"], f"{name} missing from the probe report: {live.get('errors')}"
    return live["probes"][name]


def _assert_refused(live, name, field, check_queue=True):
    probe = _probe(live, name)
    assert "error" not in probe, probe["error"]
    response = probe["response"]
    assert "error" in response, f"{name} was NOT refused: {response}"
    assert response["error"]["code"] == REFUSED, response
    assert response["error"]["data"]["refused"] == field, response
    assert response["error"]["data"]["method"] == "approval.respond", response
    if check_queue:
        # P1-P3: the human's decision is still pending — a refusal must not consume the approval.
        assert probe["queue_after"] == 1, probe
        assert probe["committed_choice"] is None, probe
    # P4: exactly one audit row for this refusal, and it names the field + target session.
    rows = [r for r in live["audit_rows"] if r.get("field") == field and r.get("method") == "approval.respond"]
    assert rows, live["audit_rows"]
    assert all(r["event"] == "gateway_method_refused" for r in rows)
    assert all(r.get("device_id") == "d_probe" for r in rows), rows
    assert all(r.get("session_id") for r in rows), rows


# ---- the four AC-RM5a contract tests (HQ-RS-2) -----------------------------------------------


def test_ac_rm5a_a_room_approval_always_by_session_id_is_refused(live):
    """(a) ``choice: "always"`` on a ``bot_room`` session, found by ``session_id``."""
    _assert_refused(live, "A_room_always_by_session_id", "source")
    assert _probe(live, "A_room_always_by_session_id")["response"]["error"]["data"]["reason"] == "hq_device_scope"


def test_ac_rm5a_b_room_approval_always_by_request_id_only_is_refused(live):
    """(b) the same by ``request_id`` only, with a deliberately stale ``session_id``, plus ``all``."""
    _assert_refused(live, "B_room_always_by_request_id_only", "source")
    # the audit names the RESOLVED session, not the stale id the client sent
    rows = [r for r in live["audit_rows"] if r.get("field") == "source"]
    assert {r["session_id"] for r in rows} == {"sess-room-member-1"}, rows


def test_ac_rm5a_c_truthy_all_is_refused(live):
    """(c) any truthy ``all`` — isolated on a plain session so the ``all`` check is what fires."""
    _assert_refused(live, "E_plain_all_true", "all")


def test_ac_rm5a_d_groups_approve_still_refuses_always_upstream(hermes_home, monkeypatch):
    """(d) the upstream room-approval rule is still there: ``groups.approve`` is once-or-deny.

    ``hosted_room_service.py::approve_room_task``. Called unbound with a fake coordinator: the
    refusal happens before any peer/local dispatch, so nothing is woken and no approval is
    resolved. The fake and the stubbed driver read satisfy every precondition the upstream checks
    touch — upstream grew a per-room Stop lock and a live-attempt read after 0.22.2, and a fake
    missing one of those fails with an AttributeError that masks the rule under test. The
    assertion therefore tracks the choice rule, not one release's attribute list.
    """
    from gateway import hosted_room_driver as driver
    from tui_gateway.hosted_room_service import HostedRoomService

    pending = {"request_id": "req-1", "task_id": "t1", "execution_generation": 3, "session_id": "s1"}
    # Shaped for ``hosted_room_service._approvable_attempts``: (member, task_id, generation).
    live_attempt = {
        "payload": {"target_member_id": "m1"},
        "identity": types.SimpleNamespace(task_id="t1", room_id="room-1"),
        "execution_generation": 3,
        "status": "running",
    }
    # v0.23.4 reads the room's tasks through the service's store and placement, not a db path.
    monkeypatch.setattr(driver, "list_tasks", lambda store, *, placement=None, room_id=None: [live_attempt])

    def _must_not_run(**_kwargs):
        raise AssertionError("an invalid choice reached the approval dispatch")

    # A REAL instance, not a SimpleNamespace: the upstream pre-checks call class methods
    # (``_room_approval_stop_lock`` grew after 0.22.2), and a namespace has none of them.
    # ``setattr`` because the real class annotates these as Path/RLock/WeakValueDictionary.
    fake = object.__new__(HostedRoomService)
    for name, value in {
        "peer_routes": {}, "peer_clients": {},
        "_policy_lock": threading.RLock(), "_state_lock": threading.RLock(),
        "_approval_stop_lock": None, "_approval_stop_locks": {},
        "db_path": Path("/nonexistent/rooms.db"),
        "store": object(), "placement": "shared",
        "_pending_actions": {("room-1", "m1"): pending},
        "rpc": types.SimpleNamespace(approve=_must_not_run),
        "runtime": types.SimpleNamespace(wakeup=lambda: _must_not_run()),
    }.items():
        setattr(fake, name, value)
    with pytest.raises(RuntimeError) as raised:
        HostedRoomService.approve_room_task(
            fake, "room-1", member_id="m1", task_id="t1", execution_generation=3,
            choice="always", request_id="req-1")
    assert "once or deny" in str(raised.value), raised.value
    # P1 tail: the refusal must not consume the pending approval.
    assert fake._pending_actions.get(("room-1", "m1")) is pending


# ---- P1/P2/P3 extras, P5, P6, install check ---------------------------------------------------


def test_p1_p2_field_refusals_leave_the_legitimate_path_working(live):
    """``always`` and ``all`` are refused; the plain ``once`` answer still resolves (P1 tail)."""
    _assert_refused(live, "D_plain_always", "choice")
    once = _probe(live, "F_plain_once")
    assert once["response"].get("result", {}).get("resolved") == 1, once
    assert once["committed_choice"] == "once", once


def test_p3_bot_room_is_refused_regardless_of_choice_on_both_paths(live):
    """A room approval is refused even with ``choice: "once"`` — the phone uses ``groups.approve``."""
    _assert_refused(live, "G_room_once_by_session_id", "source")
    _assert_refused(live, "H_room_once_by_request_id_only", "source")


def test_p5_non_hq_device_callers_are_untouched(live):
    """A ``local`` transport keeps today's behaviour exactly: ``always`` on a room session resolves."""
    control = _probe(live, "C_control_local_always_on_room")
    assert control["response"].get("result", {}).get("resolved") == 1, control
    assert control["committed_choice"] == "always", control
    assert control["queue_after"] == 0, control
    # and a guarded-but-blocked method delegates for a non-hq-device caller (its own 4118, not 4403)
    passthrough = _probe(live, "J_blocked_local_passthrough")["response"]
    assert passthrough.get("error", {}).get("code") != REFUSED, passthrough


def test_p6_fail_closed_on_a_resolution_error(live):
    """An exception inside the guard refuses; it must never fall through to the handler."""
    _assert_refused(live, "K_fail_closed", "guard_error", check_queue=False)
    rows = [r for r in live["audit_rows"] if r.get("field") == "guard_error"]
    assert rows and rows[0]["method"] == "approval.respond" and rows[0]["device_id"] == "d_probe"


def test_install_check_the_live_registry_entry_is_ours(live):
    """Anton §4.4 step 1: the entry dispatch will actually call carries ``_hq_guarded``."""
    assert live.get("guard_module") is True, live.get("install_error")
    assert live["installed"] is True
    assert live["approval_guarded"] is True
    assert live["registered_approval_handler"].endswith("handler"), live["registered_approval_handler"]
    status = live["guard_status"]
    assert status["installed"] is True and status["missing"] == [], status


def test_p6_install_is_idempotent(live):
    """A second install must not re-wrap (which would double-audit every refusal)."""
    assert live["installed_again"] is True
    assert live["same_object_after_second_install"] is True


def test_audit_rows_carry_no_command_text(live):
    """P4: credential id, method, refused field, target session id — and nothing from the approval."""
    blob = live["audit_log_text"]
    assert blob, "the probe wrote no audit rows"
    for forbidden in ("git push --force", "force push", "shell_git_force", "origin master"):
        assert forbidden not in blob, f"audit log leaked {forbidden!r}"
    assert "gateway_method_refused" in blob


# ---- AC-RM5b: one contract test per blocked method --------------------------------------------


@pytest.mark.parametrize("method", [
    "groups.promote", "groups.demote", "groups.replicate", "groups.replica_state",
    "groups.peer.invite", "groups.peer.register", "groups.peer.revoke",
])
def test_ac_rm5b_authority_and_peer_methods_are_refused_for_hq_device(live, method):
    probe = _probe(live, f"I_blocked_{method}")
    assert "error" not in probe, probe.get("error")
    response = probe["response"]
    assert "error" in response, f"{method} was NOT refused: {response}"
    assert response["error"]["code"] == REFUSED, response
    assert response["error"]["data"] == {"refused": "method", "method": method,
                                         "reason": "hq_device_scope"}, response
    rows = [r for r in live["audit_rows"] if r.get("method") == method]
    assert rows, live["audit_rows"]
    assert rows[0]["event"] == "gateway_method_refused" and rows[0]["field"] == "method"
    assert rows[0].get("device_id") == "d_probe"


def test_ac_rm5b_room_create_and_disband_are_not_blocked(live):
    """Q-2 was answered 2a: the phone may create, rename and disband rooms."""
    assert live["allowed_not_guarded"] == {"groups.create": False, "groups.disband": False}
