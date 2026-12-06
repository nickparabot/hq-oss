"""Connector audit trail (SR-6, SA-6a, SA-7).

JSON lines in ``<HERMES_HOME>/hq/audit.log`` (0600) plus the ``hq_connector.audit`` logger.
Allowed fields are a fixed set: a token, pairing secret, short code, MAC or QR payload can never
be written, because the writer drops any key that is not on the allowlist.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any, Optional

from .store import data_dir

_log = logging.getLogger("hq_connector.audit")
_lock = threading.Lock()
_MAX_BYTES = 10 * 1024 * 1024

ALLOWED_FIELDS = frozenset({
    "event", "outcome", "reason", "device_id", "label", "pairing_id", "profile", "ip", "route",
    "by", "status", "count", "decision_id", "kind", "result",
    # M1 media (SR-M-13): ids, kinds, bytes and offsets only. NEVER a path, a file name or a root.
    "media_id", "session_id", "bytes", "offset",
    # D9 projects (C.7, A-6): a server-minted or regex-checked project id only. NEVER a project
    # name, a path, or a profile string the client submitted.
    "project_id",
    # F3 (t_edc83025): whether a projects write set, cleared or left the linked folder. A fixed
    # vocabulary ("set"/"cleared"/"none"), NEVER the path (A-6) — the record only has to show that
    # the folder-link state changed, because it decides which AGENTS.md a new chat gets.
    "folder",
    # 1a blocking questions: ids only (a question's text is never audited, only its id).
    "question_id", "task_id", "board",
    # C-6 room links: opaque ids only. `request_id` is the wait's id (bounded, server-minted) and
    # `room_id` the room's; stamped when a wait ends so "which room was this approval in" survives
    # the link that carried it. Never room content, never a member, never a name.
    "request_id", "room_id",
    # FU-B6 method-dispatch guard: a gateway method NAME (a fixed set from the registry) and the
    # name of the field that was refused ("choice" / "all" / "source" / "method" / "guard_error").
    # Never a command, a description or room content.
    "method", "field",
    # HQ D11 C-V2 / SR-48: Visa registration and approval records. `sub` and `org` are opaque Visa
    # ids; no email, name or token is ever written.
    "sub", "org", "role", "client_id", "auth_time", "approver",
    # AC-104 owner recovery: the deadline of the 72 h window, epoch seconds (never a name, email
    # or token — it is a number the owner sees on their own screen as a countdown).
    "until",
})


def audit_path() -> Path:
    return data_dir() / "audit.log"


def audit(event: str, *, ts: Optional[int] = None, **fields: Any) -> dict:
    """Append one allowlisted record. ``ts`` lets a caller write the *store's* clock instead of the
    wall clock, so a record that must line up with a row written in the same transaction (SR-43:
    ``first_owner_adopted`` vs ``device_paired``) carries the identical timestamp."""
    record: dict[str, Any] = {"ts": int(time.time()) if ts is None else int(ts), "event": event}
    for key, value in fields.items():
        if key in ALLOWED_FIELDS and value is not None:
            record[key] = value if isinstance(value, (int, float, bool)) else str(value)[:200]
    line = json.dumps(record, separators=(",", ":"), sort_keys=True)
    _log.info("%s", line)
    try:
        _append(line)
    except OSError as exc:  # never break auth on an audit write failure
        _log.warning("hq-connector: audit write failed: %s", exc)
    return record


def _append(line: str) -> None:
    path = audit_path()
    with _lock:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)  # same mode Store sets (N6)
        try:
            if path.stat().st_size > _MAX_BYTES:
                os.replace(path, path.with_suffix(".log.1"))
        except FileNotFoundError:
            pass
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")


def client_ip(request: Optional[Any]) -> str:
    """Client IP as uvicorn resolved it (X-Forwarded-For is trusted only from loopback)."""
    try:
        return request.client.host if request is not None and request.client else ""
    except Exception:
        return ""
