"""D9 HQ Projects (spec ``2026-11-hq-v2-chats-spec.md`` Part C, C.3 to C.7).

A project is our own object: a named group of chats that spans every profile on this backend,
owned by ``devices.owner_id`` (HQ-RS-7), stored in ``hq.db`` (projects_schema.py). Membership is
explicit and keyed by ``(owner, kind, profile, lineage root id)``, so a chat is in at most one
project and a compressed chat stays where it was filed.

Security rules this module carries (Anton, cards t_d671c104 and t_a9b9366b):

- HQ-RS-7: every function takes the CALLER's ``owner_id``; a project of another owner is
  indistinguishable from an unknown id (``404 unknown_project``).
- HQ-RS-11: a membership can't reach a canonical Bot Chat, a ``bot_room`` member session or a row
  ``session.list`` hides; ``chats`` never returns one even if its id was stored by hand.
- HQ-RS-13: ``allowed_profile`` (the pinned device's profile) filters members, counts and rows.
- HQ-RS-14: inputs are validated BEFORE any path or database use (``validate_*`` below, called by
  the routes first). Every ``state.db`` read goes through ``media._ro_connect`` with one of the
  module-level ``_SQL_*`` constants and bound parameters only. ``test_projects.py`` asserts both
  statically.

Nothing here calls the gateway, archives or deletes a session, or writes any profile's files
(P-8, AC-P5). Titles and previews are read at request time and never stored (HQ-RS-10).
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import re
import secrets
import sqlite3
import time
import unicodedata
from contextlib import closing
from dataclasses import dataclass
from typing import Any, Iterable, Optional

from . import folders as _folders
from . import media as _media
from .constants import (
    PROJECT_CHATS_DEFAULT, PROJECT_CHATS_MAX, PROJECT_CLIENT_REF_RE_SRC, PROJECT_CLIENT_REF_TTL_S, PROJECT_COLORS,
    PROJECT_CURSOR_MAX, PROJECT_ID_PREFIX, PROJECT_ID_RE_SRC, PROJECT_MEMBERS_MAX, PROJECT_NAME_MAX,
    PROJECTS_MAX_ACTIVE, PROJECTS_MAX_TOTAL)
from .store import Store

_log = logging.getLogger("hq_connector")

PROJECT_ID_RE = re.compile(PROJECT_ID_RE_SRC)
CLIENT_REF_RE = re.compile(PROJECT_CLIENT_REF_RE_SRC)
LIMITS = {"active": PROJECTS_MAX_ACTIVE, "total": PROJECTS_MAX_TOTAL, "members": PROJECT_MEMBERS_MAX}

# session.list's deny list (hermes_state_sessions.INTERNAL_LISTING_SOURCES) plus room plumbing.
HIDDEN_SOURCES = frozenset({"kanban", "tool", "oneshot"})
ROOM_SOURCE = "bot_room"
CANONICAL_BOT_CHAT_TITLE = "Bot Chat"  # hermes_state.SessionDB.CANONICAL_BOT_CHAT_TITLE
_LINEAGE_MAX_STEPS = 64


class ProjectError(Exception):
    """A refusal. ``code`` is safe to return; ``reason`` is a fixed audit code (never input)."""

    def __init__(self, status: int, code: str, reason: str = ""):
        super().__init__(code)
        self.status = status
        self.code = code
        self.reason = reason or code


UNKNOWN_PROJECT = ProjectError(404, "unknown_project")


def _unknown(reason: str = "unknown_project") -> ProjectError:
    return ProjectError(404, "unknown_project", reason)


def _not_movable(reason: str) -> ProjectError:
    return ProjectError(422, "not_movable", reason)


# ---- input validation (HQ-RS-14): pure functions, no file or database is touched ---------------------

def validate_project_id(value: Any) -> str:
    if not isinstance(value, str) or not PROJECT_ID_RE.fullmatch(value):
        raise _unknown("bad_project_id")
    return value


def validate_member_id(value: Any) -> str:
    if not isinstance(value, str) or not _media.SESSION_ID_RE.fullmatch(value):
        raise _not_movable("bad_member_id")
    return value


def profile_is_well_formed(value: Any) -> bool:
    """Shape only (no filesystem): ``default`` or ``media.PROFILE_RE``."""
    return isinstance(value, str) and (value == "default" or bool(_media.PROFILE_RE.fullmatch(value)))


def validate_limit(value: Any) -> int:
    if value is None or value == "":
        return PROJECT_CHATS_DEFAULT
    if isinstance(value, bool):
        raise ProjectError(400, "bad_limit")
    try:
        n = int(str(value), 10) if isinstance(value, str) else int(value)
    except (TypeError, ValueError):
        raise ProjectError(400, "bad_limit") from None
    if isinstance(value, str) and not re.fullmatch(r"[0-9]{1,3}", value):
        raise ProjectError(400, "bad_limit")
    if not 1 <= n <= PROJECT_CHATS_MAX:
        raise ProjectError(400, "bad_limit")
    return n


def validate_client_ref(value: Any) -> str:
    if not isinstance(value, str) or not CLIENT_REF_RE.fullmatch(value):
        raise ProjectError(422, "bad_client_ref")
    return value


_STRIP_CATEGORIES = frozenset({"Cc", "Cf"})  # control, format (zero-width, bidi; Anton A-4)


def clean_name(value: Any) -> str:
    """C.3 Names: remove Cc and Cf characters (newlines are Cc), collapse whitespace, trim. The same
    cleaning runs before the uniqueness check, so names that differ only invisibly collide."""
    if not isinstance(value, str):
        raise ProjectError(422, "bad_name")
    kept = "".join(" " if ch in "\n\r\t" else ch for ch in value
                   if ch in "\n\r\t" or unicodedata.category(ch) not in _STRIP_CATEGORIES)
    name = " ".join(kept.split())
    if not 1 <= len(name) <= PROJECT_NAME_MAX:
        raise ProjectError(422, "bad_name")
    return name


def name_key(name: str) -> str:
    return name.casefold()


_ZWJ, _VS15, _VS16, _KEYCAP = "\u200d", "\ufe0e", "\ufe0f", "\u20e3"


def _is_ri(ch: str) -> bool:
    return 0x1F1E6 <= ord(ch) <= 0x1F1FF


def _is_modifier(ch: str) -> bool:
    return 0x1F3FB <= ord(ch) <= 0x1F3FF


def _is_tag(ch: str) -> bool:
    return 0xE0020 <= ord(ch) <= 0xE007F


def _is_pictographic(ch: str) -> bool:
    cp = ord(ch)
    return (unicodedata.category(ch) == "So" or 0x1F000 <= cp <= 0x1FAFF or 0x2600 <= cp <= 0x27BF
            or 0x2300 <= cp <= 0x23FF or 0x2B00 <= cp <= 0x2BFF or cp in (0x00A9, 0x00AE, 0x203C, 0x2049,
                                                                          0x2122, 0x2139, 0x3030, 0x303D))


def clean_emoji(value: Any) -> str:
    """P-1: one emoji grapheme, or ''. A small validator for the emoji grapheme shapes (single
    pictograph, variation selector, skin tone, ZWJ sequence, flag pair, keycap, tag sequence); it
    refuses text, several emoji and anything with a control character. No ``regex`` module on the
    box, so this is written out rather than ``\\X``."""
    if value is None or value == "":
        return ""
    if not isinstance(value, str) or len(value) > 16:
        raise ProjectError(422, "bad_emoji")
    s = value
    if len(s) == 2 and _is_ri(s[0]) and _is_ri(s[1]):
        return s  # flag
    if len(s) in (2, 3) and s[0] in "#*0123456789" and s[-1] == _KEYCAP and (len(s) == 2 or s[1] == _VS16):
        return s  # keycap
    i, n = 0, len(s)

    def element(j: int) -> int:
        if j >= n or not _is_pictographic(s[j]) or _is_ri(s[j]) or _is_modifier(s[j]):
            return -1
        j += 1
        if j < n and s[j] in (_VS15, _VS16):
            j += 1
        if j < n and _is_modifier(s[j]):
            j += 1
        return j

    i = element(0)
    if i < 0:
        raise ProjectError(422, "bad_emoji")
    while i < n and s[i] == _ZWJ:
        i = element(i + 1)
        if i < 0:
            raise ProjectError(422, "bad_emoji")
    if i < n and _is_tag(s[i]):  # subdivision flags: black flag + tags + cancel tag
        while i < n and _is_tag(s[i]):
            i += 1
        if s[i - 1] != "\U000E007F":
            raise ProjectError(422, "bad_emoji")
    if i != n:
        raise ProjectError(422, "bad_emoji")
    return s


def clean_color(value: Any) -> str:
    if value is None or value == "":
        return ""
    if not isinstance(value, str) or value not in PROJECT_COLORS:
        raise ProjectError(422, "bad_color")
    return value


def check_folder_path(value: Any) -> str:
    """D9b (HQ-RS-8, A-7): the realpath to store for a ``folder_path`` write, ``''`` to unlink, or
    ``422 folder_not_allowed`` with a fixed reason code (never the path, A-6). The list
    ``GET projects/folders`` returns and this check are the same function (``folders.scan``)."""
    try:
        return _folders.check_write(value)
    except _folders.FolderRefused as exc:
        raise ProjectError(422, "folder_not_allowed", exc.reason) from None


def new_project_id() -> str:
    return PROJECT_ID_PREFIX + secrets.token_urlsafe(16)[:22]


# ---- opaque cursor (HQ-RS-14): HMAC-signed, bound to the device and the project ----------------------

def _cursor_key(store: Store) -> bytes:
    with store._conn(write=True) as conn:
        row = conn.execute("SELECT value FROM meta WHERE key = 'projects_cursor_key'").fetchone()
        if row is not None:
            return bytes.fromhex(row["value"])
        key = secrets.token_bytes(32)
        conn.execute("INSERT INTO meta(key, value) VALUES ('projects_cursor_key', ?)", (key.hex(),))
        return key


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _sort_hash(profile: str, member_id: str) -> str:
    return hashlib.sha256(f"{profile}\0{member_id}".encode()).hexdigest()[:16]


def _cursor_mac(key: bytes, device_id: str, project_id: str, payload: str) -> str:
    msg = f"v1\0{device_id}\0{project_id}\0{payload}".encode()
    return _b64(hmac.new(key, msg, hashlib.sha256).digest()[:16])


def mint_cursor(key: bytes, *, device_id: str, project_id: str, last_active: float, sort_hash: str) -> str:
    payload = _b64(json.dumps([1, last_active, sort_hash], separators=(",", ":")).encode())
    return f"{payload}.{_cursor_mac(key, device_id, project_id, payload)}"


def parse_cursor(key: bytes, raw: Any, *, device_id: str, project_id: str) -> tuple[float, str]:
    """A ``next`` this server minted for this device and project, or ``400 bad_cursor``."""
    bad = ProjectError(400, "bad_cursor")
    if not isinstance(raw, str) or not 1 <= len(raw) <= PROJECT_CURSOR_MAX or raw.count(".") != 1:
        raise bad
    payload, mac = raw.split(".")
    if not re.fullmatch(r"[A-Za-z0-9_-]+", payload) or not re.fullmatch(r"[A-Za-z0-9_-]+", mac):
        raise bad
    if not hmac.compare_digest(mac, _cursor_mac(key, device_id, project_id, payload)):
        raise bad
    try:
        v, last_active, sort_hash = json.loads(_unb64(payload))
    except Exception:
        raise bad from None
    if v != 1 or not isinstance(last_active, (int, float)) or not isinstance(sort_hash, str):
        raise bad
    return float(last_active), sort_hash


# ---- state.db reads (read-only, bound parameters, module constants only) -----------------------------

_SESSION_COLS = ("id, source, title, hidden, archived, parent_session_id, end_reason, started_at, message_count,"
                 " last_activity_at, ended_at")
_NOT_BRANCH = ("(CASE WHEN json_valid(model_config) THEN json_extract(model_config, '$._branched_from') END) IS NULL"
               " AND (CASE WHEN json_valid(model_config) THEN json_extract(model_config, '$._delegate_from') END)"
               " IS NULL")
_SQL_SESSION = f"SELECT {_SESSION_COLS}, model_config FROM sessions WHERE id = ?"
_SQL_CHILD = (f"SELECT {_SESSION_COLS}, model_config FROM sessions WHERE parent_session_id = ?"
              f" AND COALESCE(source, '') != 'tool' AND {_NOT_BRANCH} ORDER BY started_at DESC, id DESC LIMIT 1")
try:  # Hermes' own preview projection, so a project row reads exactly like a session.list row
    from hermes_state_common import _shape_preview, _sql_preview_raw
    _SQL_PREVIEW = f"SELECT {_sql_preview_raw('s.id')} FROM sessions s WHERE s.id = ?"
except Exception:  # pragma: no cover - pinned Hermes has both
    _SQL_PREVIEW = ("SELECT COALESCE((SELECT content FROM messages m WHERE m.session_id = s.id AND m.role = 'user'"
                    " AND m.content IS NOT NULL ORDER BY m.timestamp, m.id LIMIT 1), '') AS _preview_raw"
                    " FROM sessions s WHERE s.id = ?")

    def _shape_preview(raw: Any) -> str:
        text = " ".join(str(raw or "").split())
        return text[:60] + "..." if len(text) > 60 else text


def _is_branch(row: sqlite3.Row) -> bool:
    raw = row["model_config"]
    if not raw:
        return False
    try:
        cfg = json.loads(raw)
    except (TypeError, ValueError):
        return False
    return isinstance(cfg, dict) and (cfg.get("_branched_from") is not None or cfg.get("_delegate_from") is not None)


def _lineage_root(conn: sqlite3.Connection, row: sqlite3.Row) -> sqlite3.Row:
    """Walk compression edges up to the root (the id ``session.list`` reports as
    ``_lineage_root_id``). A /branch or delegate child is its own root."""
    for _ in range(_LINEAGE_MAX_STEPS):
        parent_id = row["parent_session_id"]
        if not parent_id or _is_branch(row) or (row["source"] or "") == "tool":
            return row
        parent = conn.execute(_SQL_SESSION, (parent_id,)).fetchone()
        if parent is None or parent["end_reason"] != "compression":
            return row
        row = parent
    return row


def _lineage_chain(conn: sqlite3.Connection, root: sqlite3.Row) -> list[sqlite3.Row]:
    chain = [root]
    cur = root
    for _ in range(_LINEAGE_MAX_STEPS):
        if cur["end_reason"] != "compression":
            break
        child = conn.execute(_SQL_CHILD, (cur["id"],)).fetchone()
        if child is None or any(c["id"] == child["id"] for c in chain):
            break
        chain.append(child)
        cur = child
    return chain


def _listable(row: sqlite3.Row) -> bool:
    """What ``session.list`` would show (HQ-RS-11): not hidden, not a deny-listed source, not room
    plumbing, not a canonical Bot Chat."""
    source = (row["source"] or "").strip().lower()
    # A canonical Bot Chat is hidden by definition, so the hidden check covers it.
    return not row["hidden"] and source not in HIDDEN_SOURCES and source != ROOM_SOURCE


def resolve_movable(profile: str, member_id: str) -> str:
    """The lineage root id to store for ``(profile, member_id)``, looked up only in that profile's
    own ``state.db`` (HQ-RS-13), or ``422 not_movable`` (AC-P6). Callers validate both inputs first
    (HQ-RS-14); this re-checks so a direct call can't skip it."""
    if not profile_is_well_formed(profile):
        raise _not_movable("bad_profile")
    validate_member_id(member_id)
    db = _media.state_db(profile)
    if db is None:
        raise _not_movable("unknown_profile")
    try:
        with closing(_media._ro_connect(db)) as conn:
            row = conn.execute(_SQL_SESSION, (member_id,)).fetchone()
            if row is None:
                raise _not_movable("unknown_session")
            root = _lineage_root(conn, row)
            for r in (row, root):
                if (r["source"] or "").strip().lower() == ROOM_SOURCE:
                    raise _not_movable("room_session")
                if r["hidden"] and (r["title"] or "") == CANONICAL_BOT_CHAT_TITLE:
                    raise _not_movable("bot_chat")
                if not _listable(r):
                    raise _not_movable("hidden_session")
            return str(root["id"])
    except sqlite3.Error as exc:
        _log.warning("hq-connector: projects: state.db unreadable: %s", type(exc).__name__)
        raise ProjectError(503, "state_unavailable") from None


def _chat_rows(profile: str, member_ids: Iterable[str], *, include_archived: bool) -> list[dict]:
    db = _media.state_db(profile)
    if db is None:
        return []
    out: list[dict] = []
    try:
        with closing(_media._ro_connect(db)) as conn:
            for member_id in member_ids:
                if not _media.SESSION_ID_RE.fullmatch(member_id):
                    continue
                root = conn.execute(_SQL_SESSION, (member_id,)).fetchone()
                if root is None or not _listable(root):
                    continue
                chain = _lineage_chain(conn, root)
                tip = chain[-1]
                if not _listable(tip):
                    continue
                archived = bool(root["archived"] or tip["archived"])
                if archived and not include_archived:
                    continue
                prev = conn.execute(_SQL_PREVIEW, (tip["id"],)).fetchone()
                last_active = max(float(r["last_activity_at"] or r["ended_at"] or r["started_at"] or 0) for r in chain)
                out.append({
                    "id": tip["id"], "title": tip["title"] or root["title"] or "",
                    "preview": _shape_preview(prev[0] if prev else ""),
                    "started_at": root["started_at"] or 0, "message_count": tip["message_count"] or 0,
                    "source": root["source"] or "", "_lineage_root_id": root["id"],
                    "profile": profile, "last_active": last_active, "archived": archived,
                })
    except sqlite3.Error as exc:
        _log.warning("hq-connector: projects: state.db unreadable: %s", type(exc).__name__)
        raise ProjectError(503, "state_unavailable") from None
    return out


# ---- hq.db --------------------------------------------------------------------------------------------

@dataclass(frozen=True)
class Project:
    id: str
    name: str
    emoji: str
    color: str
    folder_path: str
    archived: bool
    rev: int
    created_at: int
    updated_at: int

    def as_dict(self, member_count: int, current: Optional[_folders.Scan] = None) -> dict:
        # RC-C4: the stored folder is re-checked against the CURRENT roots on every read; ``path``
        # is "" unless it passes, so a buggy client has nothing to send as a cwd.
        return {"id": self.id, "name": self.name, "emoji": self.emoji, "color": self.color,
                "folder": _folders.state(self.folder_path, current),
                "archived": self.archived, "rev": self.rev, "created_at": self.created_at,
                "updated_at": self.updated_at, "member_count": member_count}


def _row_project(row: sqlite3.Row) -> Project:
    return Project(id=row["id"], name=row["name"], emoji=row["emoji"], color=row["color"],
                   folder_path=row["folder_path"], archived=bool(row["archived"]), rev=int(row["rev"]),
                   created_at=int(row["created_at"]), updated_at=int(row["updated_at"]))


def _get(conn: sqlite3.Connection, owner_id: str, project_id: str) -> Optional[sqlite3.Row]:
    return conn.execute("SELECT * FROM projects WHERE id = ? AND owner_id = ?", (project_id, owner_id)).fetchone()


def _member_count(conn: sqlite3.Connection, owner_id: str, project_id: str, allowed_profile: Optional[str]) -> int:
    if allowed_profile:
        row = conn.execute("SELECT COUNT(*) FROM project_members WHERE owner_id = ? AND project_id = ? AND profile = ?",
                           (owner_id, project_id, allowed_profile)).fetchone()
    else:
        row = conn.execute("SELECT COUNT(*) FROM project_members WHERE owner_id = ? AND project_id = ?",
                           (owner_id, project_id)).fetchone()
    return int(row[0])


def _require_owner(owner_id: str) -> None:
    if not owner_id:  # routes refuse first (403 device_scope); a direct call fails closed too
        raise ProjectError(403, "device_scope", "empty_owner")


class Projects:
    def __init__(self, store: Store, *, clock=time.time):
        self.store = store
        self._clock = clock

    def _now(self) -> int:
        return int(self._clock())

    # ---- reads ------------------------------------------------------------------------------------

    def list(self, owner_id: str, *, include_archived: bool, allowed_profile: Optional[str]) -> dict:
        _require_owner(owner_id)
        with self.store._conn() as conn:
            sql = "SELECT * FROM projects WHERE owner_id = ?" + ("" if include_archived else " AND archived = 0")
            rows = conn.execute(sql + " ORDER BY created_at, id", (owner_id,)).fetchall()
            ids = {r["id"] for r in rows}
            if allowed_profile:
                mrows = conn.execute(
                    "SELECT kind, profile, member_id, project_id FROM project_members WHERE owner_id = ? AND profile = ?"
                    " ORDER BY added_at, member_id", (owner_id, allowed_profile)).fetchall()
            else:
                mrows = conn.execute(
                    "SELECT kind, profile, member_id, project_id FROM project_members WHERE owner_id = ?"
                    " ORDER BY added_at, member_id", (owner_id,)).fetchall()
        members = [dict(m) for m in mrows if m["project_id"] in ids]
        counts: dict[str, int] = {}
        for m in members:
            counts[m["project_id"]] = counts.get(m["project_id"], 0) + 1
        current = _folders.scan() if any(r["folder_path"] for r in rows) else None  # one scan per call
        return {"projects": [_row_project(r).as_dict(counts.get(r["id"], 0), current) for r in rows], "members": members,
                "limits": dict(LIMITS)}

    def get(self, owner_id: str, project_id: str) -> Project:
        _require_owner(owner_id)
        with self.store._conn() as conn:
            row = _get(conn, owner_id, project_id)
        if row is None:
            raise UNKNOWN_PROJECT
        return _row_project(row)

    def chats(self, owner_id: str, project_id: str, *, device_id: str, allowed_profile: Optional[str], limit: int,
              before: Optional[str], include_archived: bool) -> dict:
        _require_owner(owner_id)
        key = _cursor_key(self.store)
        after = parse_cursor(key, before, device_id=device_id, project_id=project_id) if before else None
        with self.store._conn() as conn:
            if _get(conn, owner_id, project_id) is None:
                raise UNKNOWN_PROJECT
            if allowed_profile:
                mrows = conn.execute("SELECT profile, member_id FROM project_members WHERE owner_id = ? AND"
                                     " project_id = ? AND kind = 'session' AND profile = ?",
                                     (owner_id, project_id, allowed_profile)).fetchall()
            else:
                mrows = conn.execute("SELECT profile, member_id FROM project_members WHERE owner_id = ? AND"
                                     " project_id = ? AND kind = 'session'", (owner_id, project_id)).fetchall()
        by_profile: dict[str, list[str]] = {}
        for m in mrows:
            if profile_is_well_formed(m["profile"]):
                by_profile.setdefault(m["profile"], []).append(m["member_id"])
        rows: list[dict] = []
        for profile in sorted(by_profile):
            rows.extend(_chat_rows(profile, by_profile[profile], include_archived=include_archived))
        keyed = sorted(((-r["last_active"], _sort_hash(r["profile"], r["_lineage_root_id"])), r) for r in rows)
        if after is not None:
            mark = (-after[0], after[1])
            keyed = [kr for kr in keyed if kr[0] > mark]
        page = keyed[:limit]
        nxt = None
        if len(keyed) > limit and page:
            (neg_la, h), _ = page[-1]
            nxt = mint_cursor(key, device_id=device_id, project_id=project_id, last_active=-neg_la, sort_hash=h)
        return {"chats": [r for _, r in page], "next": nxt}

    # ---- writes -----------------------------------------------------------------------------------

    def create(self, owner_id: str, *, device_id: str, client_ref: str, name: str, emoji: str = "", color: str = "",
               folder_path: str = "") -> tuple[Project, bool]:
        """Returns ``(project, created)``. A retry from the SAME device of the SAME owner within 24 h
        returns the project it made (RC-C3); anything else is a new request."""
        _require_owner(owner_id)
        now = self._now()
        with self.store._conn(write=True) as conn:
            conn.execute("DELETE FROM project_client_refs WHERE created_at < ?", (now - PROJECT_CLIENT_REF_TTL_S,))
            ref = conn.execute("SELECT project_id FROM project_client_refs WHERE owner_id = ? AND device_id = ? AND"
                               " client_ref = ?", (owner_id, device_id, client_ref)).fetchone()
            if ref is not None:
                row = _get(conn, owner_id, ref["project_id"])
                if row is not None:
                    return _row_project(row), False
                conn.execute("DELETE FROM project_client_refs WHERE owner_id = ? AND device_id = ? AND client_ref = ?",
                             (owner_id, device_id, client_ref))
            key = name_key(name)
            if conn.execute("SELECT 1 FROM projects WHERE owner_id = ? AND name_key = ?", (owner_id, key)).fetchone():
                raise ProjectError(409, "name_taken")
            active, total = conn.execute(
                "SELECT COALESCE(SUM(archived = 0), 0), COUNT(*) FROM projects WHERE owner_id = ?", (owner_id,)).fetchone()
            if active >= PROJECTS_MAX_ACTIVE or total >= PROJECTS_MAX_TOTAL:
                raise ProjectError(409, "limit_projects")
            for _ in range(5):
                pid = new_project_id()
                if conn.execute("SELECT 1 FROM projects WHERE id = ?", (pid,)).fetchone() is None:
                    break
            else:  # pragma: no cover - 132-bit id space
                raise RuntimeError("could not allocate a project id")
            conn.execute(
                "INSERT INTO projects (id, owner_id, name, name_key, emoji, color, folder_path, archived, rev,"
                " created_at, updated_at, created_by_device) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?)",
                (pid, owner_id, name, key, emoji, color, folder_path, now, now, device_id))
            conn.execute("INSERT INTO project_client_refs (owner_id, device_id, client_ref, project_id, created_at)"
                         " VALUES (?, ?, ?, ?, ?)", (owner_id, device_id, client_ref, pid, now))
            created = _get(conn, owner_id, pid)
            assert created is not None
            return _row_project(created), True

    def update(self, owner_id: str, project_id: str, *, if_rev: int, changes: dict) -> Project:
        """``changes`` holds already-validated ``name``, ``emoji``, ``color``, ``folder_path`` and
        ``archived`` values (only the keys the client sent)."""
        _require_owner(owner_id)
        now = self._now()
        with self.store._conn(write=True) as conn:
            row = _get(conn, owner_id, project_id)
            if row is None:
                raise UNKNOWN_PROJECT
            if int(row["rev"]) != if_rev:
                raise ProjectError(409, "stale_rev")
            cols: dict[str, Any] = {}
            if "name" in changes and changes["name"] != row["name"]:
                key = name_key(changes["name"])
                if conn.execute("SELECT 1 FROM projects WHERE owner_id = ? AND name_key = ? AND id != ?",
                                (owner_id, key, project_id)).fetchone():
                    raise ProjectError(409, "name_taken")
                cols["name"], cols["name_key"] = changes["name"], key
            for field in ("emoji", "color", "folder_path"):
                if field in changes and changes[field] != row[field]:
                    cols[field] = changes[field]
            if "archived" in changes and bool(changes["archived"]) != bool(row["archived"]):
                if not changes["archived"]:
                    active = conn.execute("SELECT COUNT(*) FROM projects WHERE owner_id = ? AND archived = 0",
                                          (owner_id,)).fetchone()[0]
                    if active >= PROJECTS_MAX_ACTIVE:
                        raise ProjectError(409, "limit_projects")
                cols["archived"] = 1 if changes["archived"] else 0
            if cols:
                # Column names come from the fixed set above, never from the client.
                assignments = ", ".join(f"{c} = ?" for c in cols)
                conn.execute(f"UPDATE projects SET {assignments}, rev = rev + 1, updated_at = ? WHERE id = ? AND"
                             " owner_id = ?", (*cols.values(), now, project_id, owner_id))
            updated = _get(conn, owner_id, project_id)
            assert updated is not None
            return _row_project(updated)

    def delete(self, owner_id: str, project_id: str) -> int:
        """P-8: removes the grouping only. Every chat stays; nothing here touches a session."""
        _require_owner(owner_id)
        with self.store._conn(write=True) as conn:
            if _get(conn, owner_id, project_id) is None:
                raise UNKNOWN_PROJECT
            n = conn.execute("DELETE FROM project_members WHERE owner_id = ? AND project_id = ?",
                             (owner_id, project_id)).rowcount
            conn.execute("DELETE FROM project_client_refs WHERE owner_id = ? AND project_id = ?", (owner_id, project_id))
            conn.execute("DELETE FROM projects WHERE id = ? AND owner_id = ?", (project_id, owner_id))
            return int(n)

    def set_membership(self, owner_id: str, *, device_id: str, profile: str, member_id: str,
                       project_id: Optional[str]) -> tuple[Optional[dict], Optional[str]]:
        """Put ``(profile, member_id)`` in ``project_id`` (moving it out of any other) or, with None,
        in no project. Idempotent. ``member_id`` is the lineage root from ``resolve_movable``.
        Returns ``(member or None, previous_project_id)``."""
        _require_owner(owner_id)
        now = self._now()
        with self.store._conn(write=True) as conn:
            prev = conn.execute("SELECT project_id FROM project_members WHERE owner_id = ? AND kind = 'session' AND"
                                " profile = ? AND member_id = ?", (owner_id, profile, member_id)).fetchone()
            previous = prev["project_id"] if prev else None
            if project_id is None:
                if prev is not None:
                    conn.execute("DELETE FROM project_members WHERE owner_id = ? AND kind = 'session' AND profile = ?"
                                 " AND member_id = ?", (owner_id, profile, member_id))
                return None, previous
            row = _get(conn, owner_id, project_id)
            if row is None or row["archived"]:
                raise UNKNOWN_PROJECT if row is None else _unknown("archived_project")
            member = {"kind": "session", "profile": profile, "member_id": member_id, "project_id": project_id}
            if previous == project_id:
                return member, previous
            if prev is None:
                n = conn.execute("SELECT COUNT(*) FROM project_members WHERE owner_id = ?", (owner_id,)).fetchone()[0]
                if n >= PROJECT_MEMBERS_MAX:
                    raise ProjectError(409, "limit_members")
            conn.execute(
                "INSERT INTO project_members (owner_id, kind, profile, member_id, project_id, added_at, added_by_device)"
                " VALUES (?, 'session', ?, ?, ?, ?, ?) ON CONFLICT (owner_id, kind, profile, member_id) DO UPDATE SET"
                " project_id = excluded.project_id, added_at = excluded.added_at,"
                " added_by_device = excluded.added_by_device",
                (owner_id, profile, member_id, project_id, now, device_id))
            return member, previous

    # ---- operator -----------------------------------------------------------------------------------

    def counts(self) -> dict:
        with self.store._conn() as conn:
            return {"projects": conn.execute("SELECT COUNT(*) FROM projects").fetchone()[0],
                    "members": conn.execute("SELECT COUNT(*) FROM project_members").fetchone()[0],
                    "owners": conn.execute("SELECT COUNT(DISTINCT owner_id) FROM projects").fetchone()[0]}

    def purge(self, owner_id: Optional[str] = None) -> dict:
        """``hermes hq projects purge`` (C.7): drop every project, membership and retry reference
        (of one owner, or all). Sessions are untouched."""
        with self.store._conn(write=True) as conn:
            out = {}
            for table in ("project_members", "project_client_refs", "projects"):
                if owner_id is None:
                    out[table] = conn.execute(f"DELETE FROM {table}").rowcount
                else:
                    out[table] = conn.execute(f"DELETE FROM {table} WHERE owner_id = ?", (owner_id,)).rowcount
            return out


__all__ = ["CLIENT_REF_RE", "LIMITS", "PROJECT_ID_RE", "Project", "ProjectError", "Projects", "clean_color",
           "clean_emoji", "clean_name", "check_folder_path", "mint_cursor", "parse_cursor", "profile_is_well_formed",
           "resolve_movable", "validate_client_ref", "validate_limit", "validate_member_id", "validate_project_id"]
