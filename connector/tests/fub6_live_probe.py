"""FU-B6 live probe — the bypass, in-process, against the REAL ``tui_gateway.server`` registry.

Run as a child process (``tests/test_contract_fub6_guard.py`` spawns it) because importing
``tui_gateway.server`` redirects ``sys.stdout`` to stderr and builds the whole gateway namespace.

It is deliberately tolerant: if ``hq_connector.method_guard`` does not exist (the pre-guard
commit), it records that and still runs every probe, so the *tests* fail with "expected a refusal,
got resolved: 1" instead of dying on an ImportError. That is the failing-first evidence.

Usage:  python fub6_live_probe.py <out.json>
Env:    HERMES_HOME must point at a throwaway dir (the probe writes the connector audit log there).
"""
from __future__ import annotations

import json
import os
import sys
import threading
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN_DIR = os.path.join(os.path.dirname(HERE), "hq")
sys.path.insert(0, PLUGIN_DIR)

report: dict = {"probes": {}, "errors": []}


def _record(name: str, **fields) -> None:
    report["probes"][name] = fields


def main(out_path: str) -> int:
    from tui_gateway import server as gw
    from tui_gateway import transport as tp
    from tools import approval
    from tools.approval_gateway_wait import _ApprovalEntry

    # ---- install the guard exactly as the dashboard does --------------------------------
    guard = None
    try:
        from hq_connector import method_guard as guard  # noqa: PLC0415
        report["guard_module"] = True
        report["installed"] = bool(guard.install_method_guard())
        # idempotent: a second install must not re-wrap (no double audit)
        before = gw._methods.get("approval.respond")
        report["installed_again"] = bool(guard.install_method_guard())
        report["same_object_after_second_install"] = gw._methods.get("approval.respond") is before
        report["guard_status"] = guard.guard_status()
    except Exception:
        report["guard_module"] = False
        report["install_error"] = traceback.format_exc(limit=3)

    methods = gw._methods
    report["registered_approval_handler"] = getattr(
        methods.get("approval.respond"), "__qualname__", None)
    report["approval_guarded"] = getattr(methods.get("approval.respond"), "_hq_guarded", False) is True
    report["blocked_guarded"] = {n: getattr(methods.get(n), "_hq_guarded", False) is True
                                 for n in (guard.BLOCKED_METHODS if guard else ())}
    report["allowed_not_guarded"] = {n: getattr(methods.get(n), "_hq_guarded", False) is True
                                     for n in ("groups.create", "groups.disband")}

    # ---- fixtures: a room member session and a plain session --------------------------
    room_sid, room_key = "sess-room-member-1", "room-key-1"
    plain_sid, plain_key = "sess-plain-1", "plain-key-1"
    for sid, key, source in ((room_sid, room_key, "bot_room"), (plain_sid, plain_key, "desktop")):
        gw._sessions[sid] = {"session_key": key, "source": source, "history": [],
                             "history_lock": threading.Lock()}

    class FakeTransport:
        def __init__(self, provider):
            self.auth_identity = {"user_id": "hq-device:d_probe" if provider == "hq-device" else "kuda",
                                  "provider": provider}

        def write(self, obj):
            return True

        def close(self):
            pass

    def fresh_pending(key):
        entry = _ApprovalEntry({
            "command": "git push --force origin master",
            "description": "force push",
            "pattern_key": "shell_git_force",
            "pattern_keys": ["shell_git_force"],
            "session_key": key,
        })
        approval._gateway_queues[key] = [entry]
        return entry

    def call(provider, rid, params):
        entry = fresh_pending(room_key if params.get("session_id") == room_sid else plain_key)
        token = tp.bind_transport(FakeTransport(provider))
        try:
            response = methods["approval.respond"](rid, params)
        finally:
            tp.reset_transport(token)
        key = room_key if params.get("session_id") == room_sid else plain_key
        return {"response": response, "queue_after": len(approval._gateway_queues.get(key, [])),
                "committed_choice": entry.result}

    def probe(name, provider, rid, params):
        try:
            _record(name, **call(provider, rid, params))
        except Exception:
            _record(name, error=traceback.format_exc(limit=4))

    # A/B: the bypass on a bot_room session, by session_id and by request_id only.
    probe("A_room_always_by_session_id", "hq-device", "rid-a",
          {"session_id": room_sid, "choice": "always"})
    entry = fresh_pending(room_key)
    rid_only = entry.data["request_id"]
    token = tp.bind_transport(FakeTransport("hq-device"))
    try:
        response = methods["approval.respond"]("rid-b", {"session_id": "stale-or-other",
                                                         "request_id": rid_only,
                                                         "choice": "always", "all": True})
    finally:
        tp.reset_transport(token)
    _record("B_room_always_by_request_id_only", response=response,
            queue_after=len(approval._gateway_queues.get(room_key, [])),
            committed_choice=entry.result)

    # C: a non-hq-device caller is untouched (P5) — today's behaviour, verbatim.
    probe("C_control_local_always_on_room", "local", "rid-c",
          {"session_id": room_sid, "choice": "always"})
    # D/E: the two field checks, isolated on a plain session.
    probe("D_plain_always", "hq-device", "rid-d", {"session_id": plain_sid, "choice": "always"})
    probe("E_plain_all_true", "hq-device", "rid-e",
          {"session_id": plain_sid, "choice": "once", "all": True})
    # F: the legitimate path still works for hq-device (once, no all).
    probe("F_plain_once", "hq-device", "rid-f", {"session_id": plain_sid, "choice": "once"})
    # G/H: P3 regardless of choice, on both lookup paths.
    probe("G_room_once_by_session_id", "hq-device", "rid-g",
          {"session_id": room_sid, "choice": "once"})
    entry = fresh_pending(room_key)
    token = tp.bind_transport(FakeTransport("hq-device"))
    try:
        response = methods["approval.respond"]("rid-h", {"session_id": "stale-or-other",
                                                         "request_id": entry.data["request_id"],
                                                         "choice": "once"})
    finally:
        tp.reset_transport(token)
    _record("H_room_once_by_request_id_only", response=response,
            queue_after=len(approval._gateway_queues.get(room_key, [])),
            committed_choice=entry.result)

    # I: every blocked authority/peer method is refused before the handler runs.
    if guard:
        for i, name in enumerate(guard.BLOCKED_METHODS):
            token = tp.bind_transport(FakeTransport("hq-device"))
            try:
                response = methods[name](f"rid-i{i}", {"session_id": room_sid, "room_id": "r1"})
            except Exception:
                response = {"raised": traceback.format_exc(limit=3)}
            finally:
                tp.reset_transport(token)
            _record(f"I_blocked_{name}", response=response)
        # J: the same methods are NOT guarded for a non-hq-device caller (P5): the wrapper is in
        # place but must delegate. Proven by identity of the wrapped handler + a local-provider
        # call on a method whose real handler is a pure refusal we can predict.
        token = tp.bind_transport(FakeTransport("local"))
        try:
            local_response = methods["groups.promote"]("rid-j", {"session_id": room_sid})
        except Exception:
            local_response = {"raised": traceback.format_exc(limit=3)}
        finally:
            tp.reset_transport(token)
        _record("J_blocked_local_passthrough", response=local_response)

    # K: fail-closed (P6) — an exception in target resolution must refuse, not pass through.
    if guard:
        original = gw._approval_respond_session_fallback

        def boom(params):
            raise RuntimeError("injected resolution failure")

        gw._approval_respond_session_fallback = boom
        try:
            token = tp.bind_transport(FakeTransport("hq-device"))
            try:
                response = methods["approval.respond"](
                    "rid-k", {"session_id": "no-such-live-session", "choice": "once"})
            finally:
                tp.reset_transport(token)
        finally:
            gw._approval_respond_session_fallback = original
        _record("K_fail_closed", response=response)

    # ---- audit rows (P4) ---------------------------------------------------------------
    from hq_connector.audit import audit_path
    rows = []
    try:
        with open(audit_path(), encoding="utf-8") as fh:
            rows = [json.loads(line) for line in fh if line.strip()]
    except FileNotFoundError:
        pass
    report["audit_rows"] = [r for r in rows if r.get("event") == "gateway_method_refused"]
    report["audit_log_text"] = json.dumps(rows)

    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2, default=str)
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: fub6_live_probe.py <out.json>", file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(main(sys.argv[1]))
