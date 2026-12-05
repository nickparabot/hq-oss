"""M1 agent media: files the agent delivered in a session, by opaque id (R-MEDIA-1).

Binding spec: ``security/deliverables/2026-11-hq-media-delivery.md`` (Anton, company repo). The
requirement codes in comments (SR-M-n) are from that document.

Flow:

1. **Delivered** (section 2.3, SR-M-8). The session's messages are read read-only from that
   profile's ``state.db`` (SR-M-15). Only two sources produce items: ``MEDIA:`` tags in
   ``assistant`` messages, found with the gateway's own ``BasePlatformAdapter.extract_media``
   (which masks code, quotes and JSON values), and results of the gateway's producer tools
   (``text_to_speech``, ``text_to_speech_tool``, ``image_generate``), read the way
   ``gateway/run.py`` reads them, each paired with its call inside its own turn (``TurnPairing``). Nothing else: no user message, no other tool, no URL, no
   Desktop artifact key.
2. **Mint** (section 2.5). Only the manifest mints. A delivered path must resolve
   (``realpath(strict)``) inside a confinement root (section 2.4, SR-M-2/3), pass the denylist
   (SR-M-6), open through an ``O_NOFOLLOW`` walk from that root, be a regular file with one link
   (SR-M-4/5), sniff to an allowlisted type that its extension agrees with (SR-M-9) and fit its cap
   (SR-M-10). The row stores the root's key and the path under it, never sent to the client.
3. **Fetch.** The id is looked up for THIS device only (SR-M-7); the file is opened again by the
   same walk and its ``fstat`` must equal the minted fingerprint (SR-M-4, with ctime: N-2), and
   its message must still be active (N-3). Bytes come only from that fd.

No decoder, no subprocess (SR-M-14): this module reads bytes and copies them. No path or file name
is ever logged (SR-M-13); log lines carry exception type names only.
"""
from __future__ import annotations

import fnmatch
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import sqlite3
import stat
import threading
import time
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

from .constants import (
    MEDIA_ID_RE_SRC, MEDIA_ID_TTL_S, MEDIA_MANIFEST_SCAN_MESSAGES, MEDIA_MAX_LIVE_IDS_PER_DEVICE,
    MEDIA_PROFILE_RE_SRC, MEDIA_SESSION_ID_RE_SRC)
from .media_sniff import EXT_KIND, Refused, Sniffed, sniff
from .names import media_display_name
from .store import Store, hermes_root

_log = logging.getLogger("hq_connector")

MEDIA_ID_RE = re.compile(MEDIA_ID_RE_SRC)
SESSION_ID_RE = re.compile(MEDIA_SESSION_ID_RE_SRC)
PROFILE_RE = re.compile(MEDIA_PROFILE_RE_SRC)

# ---- vendored from Hermes v0.23.2 gateway/run.py (pinned by test_media.py) ----------------------
# :1384 _AUTO_APPEND_MEDIA_TOOL_NAMES, :1414 _JSON_MEDIA_TOOL_PATH_FIELDS, :1418 _TOOL_MEDIA_RE
PRODUCER_TOOLS = frozenset({"text_to_speech", "text_to_speech_tool", "image_generate"})
JSON_MEDIA_TOOL_PATH_FIELDS = ("host_image", "image", "agent_visible_image")
TOOL_MEDIA_RE = re.compile(
    r'MEDIA:((?:[A-Za-z]:[/\\]|/|~\/)\S+\.(?:png|jpe?g|gif|webp|'
    r'mp4|mov|avi|mkv|webm|ogg|opus|mp3|wav|m4a|'
    r'flac|epub|pdf|zip|rar|7z|docx?|xlsx?|pptx?|'
    r'txt|csv|apk|ipa))',
    re.IGNORECASE)
# gateway/platforms/base.py:814 _MEDIA_DELIVERY_CACHE_SUBDIRS (GENERATED_SUBDIR == "generated")
CACHE_SUBDIRS = ("images", "audio", "videos", "documents", "screenshots", "generated")
# gateway/platforms/base.py:816 MEDIA_DELIVERY_SAFE_ROOTS, the legacy *_cache dirs
LEGACY_DIRS = ("image_cache", "audio_cache", "video_cache", "document_cache", "browser_screenshots")

# ---- section 2.4: denied even inside a root (on top of the gateway's and dashboard's lists) ----
_DENIED_COMPONENTS = frozenset({".git", ".hg", ".svn"})
_DENIED_BASENAMES = ("*.pem", "*.key", "*.p12", "*.pfx", "*.kdbx", "id_rsa*", "id_dsa*", "id_ecdsa*",
                     "id_ed25519*", ".netrc", ".npmrc", ".pypirc", "*.sqlite*", "*.db*")
_TMP_PREFIXES = ("/tmp", "/var/tmp", "/dev/shm")

from .media_schema import SCHEMA  # noqa: E402  (the media table; store.py creates it)

PUBLIC_REASONS = ("unavailable", "type_not_allowed", "too_large")


class Unavailable(Exception):
    """A delivered path that cannot be served. ``reason`` is internal (audit only)."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


class FetchError(Exception):
    def __init__(self, status: int, code: str, reason: str = ""):
        super().__init__(code)
        self.status = status
        self.code = code
        self.reason = reason or code


# ---- profiles and the read-only transcript (SR-M-15) ---------------------------------------------

def profile_home(profile: str) -> Optional[Path]:
    """The Hermes home of ``profile`` (``default`` is the root), or None when it is not a real
    profile. The name is matched exactly; nothing is normalised into a path."""
    if profile == "default":
        return hermes_root()
    if not isinstance(profile, str) or not PROFILE_RE.fullmatch(profile):
        return None
    home = hermes_root() / "profiles" / profile
    try:
        if home.is_dir() and not home.is_symlink():
            return home
    except OSError:
        pass
    return None


def _ro_connect(db: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(f"{db.resolve().as_uri()}?mode=ro", uri=True, timeout=2.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only=1")
    return conn


def state_db(profile: str) -> Optional[Path]:
    home = profile_home(profile)
    if home is None:
        return None
    db = home / "state.db"
    return db if db.is_file() else None


def session_exists(profile: str, session_id: str) -> bool:
    db = state_db(profile)
    if db is None or not SESSION_ID_RE.fullmatch(session_id or ""):
        return False
    try:
        with closing(_ro_connect(db)) as conn:
            return conn.execute("SELECT 1 FROM sessions WHERE id = ?", (session_id,)).fetchone() is not None
    except sqlite3.Error as exc:
        _log.warning("hq-connector: media: state.db unreadable: %s", type(exc).__name__)
        return False


def message_active(profile: str, session_id: str, row_id: int, uid: str = "") -> bool:
    """N-3: the message an id was minted from is still an active row of that session (a rewind,
    undo or delete deactivates or removes it). ``uid`` guards against a reused row id."""
    db = state_db(profile)
    if db is None or not SESSION_ID_RE.fullmatch(session_id or ""):
        return False
    try:
        with closing(_ro_connect(db)) as conn:
            row = conn.execute("SELECT message_uid FROM messages WHERE id = ? AND session_id = ? AND active = 1",
                               (int(row_id), session_id)).fetchone()
    except (sqlite3.Error, TypeError, ValueError) as exc:
        _log.warning("hq-connector: media: state.db unreadable: %s", type(exc).__name__)
        return False
    if row is None:
        return False
    return not uid or str(row["message_uid"] or "") == uid


# ---- section 2.3: what "delivered" means -----------------------------------------------------------

@dataclass(frozen=True)
class Delivery:
    row_id: int
    uid: str
    index: int
    created_at: int
    ordinal: int
    path: str


def _decode_content(raw: Any) -> Any:
    try:
        from hermes_state import SessionDB
        return SessionDB._decode_content(raw)
    except Exception:
        return raw


def _assistant_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(str(p.get("text") or "") for p in content
                         if isinstance(p, dict) and p.get("type") in (None, "text", "output_text"))
    return ""


def _tool_calls(raw: Any) -> list:
    if isinstance(raw, str) and raw:
        try:
            value = json.loads(raw)
        except ValueError:
            return []
        return value if isinstance(value, list) else []
    return raw if isinstance(raw, list) else []


def _call_names(tool_calls: list) -> dict[str, set[str]]:
    """``{call_id: {tool names}}`` for ONE assistant message (same id/name fields as upstream
    ``gateway/media_repair.py`` ``tool_name_by_call_id``). A set, because ids are not unique."""
    out: dict[str, set[str]] = {}
    for call in tool_calls or []:
        if not isinstance(call, dict):
            continue
        call_id = call.get("id") or call.get("call_id")
        name = str((call.get("function") or {}).get("name") or call.get("name") or "")
        if call_id and name:
            out.setdefault(str(call_id), set()).add(name)
    return out


class TurnPairing:
    """Pairs tool results with the call that produced them, inside one turn only (B-1).

    tool_call_id is not unique in a Hermes transcript (llama.cpp emits one constant id; upstream
    ``agent/agent_runtime_helpers.py``), so a session-wide id->name map lets a ``web_extract``
    result be read as a later ``text_to_speech`` call's output. The gateway avoids that by
    scanning the current turn only (``gateway/run.py`` ``_collect_auto_append_media_tags``,
    #34608). This does the same for a whole stored transcript:

    - a ``user`` row starts a new turn and forgets every call;
    - an ``assistant`` row with tool calls replaces the pairing for each id it names (so a result
      pairs with the NEAREST preceding call with its id);
    - a tool row is a producer delivery only when its own ``tool_name`` column (written by the
      executor, never by the model) is a producer tool AND the paired call names exactly that one
      tool. Missing column, no call this turn, a different name, or one id naming two different
      tools in the same message: not a delivery.
    """

    def __init__(self) -> None:
        self._calls: dict[str, set[str]] = {}

    def see(self, role: str, tool_calls: list) -> None:
        if role == "user":
            self._calls = {}
        elif role == "assistant":
            self._calls.update(_call_names(tool_calls))

    def producer(self, tool_call_id: Any, tool_name: Any) -> str:
        """The producer tool this result belongs to, or ``""``."""
        column = str(tool_name or "")
        if column not in PRODUCER_TOOLS:
            return ""
        paired = self._calls.get(str(tool_call_id or ""))
        return column if paired == {column} else ""


def assistant_media_paths(text: str) -> list[str]:
    """The gateway's own extractor (masks code blocks, inline code, quotes and JSON values)."""
    if "MEDIA:" not in text:
        return []
    from gateway.platforms.base import BasePlatformAdapter
    media, _cleaned = BasePlatformAdapter.extract_media(text)
    return [path for path, _is_voice in media]


def producer_media_paths(tool_name: str, content: str) -> list[str]:
    """``gateway/run.py`` ``_collect_auto_append_media_tags`` for one producer-tool result."""
    if tool_name not in PRODUCER_TOOLS:
        return []
    if tool_name == "image_generate" and "MEDIA:" not in content:
        try:
            payload = json.loads(content)
        except ValueError:
            payload = None
        if isinstance(payload, dict) and payload.get("success") is True:
            for field in JSON_MEDIA_TOOL_PATH_FIELDS:
                path = payload.get(field)
                if isinstance(path, str) and TOOL_MEDIA_RE.fullmatch(f"MEDIA:{path}"):
                    return [os.path.expanduser(path)]
        return []
    if "MEDIA:" not in content:
        return []
    out = []
    for match in TOOL_MEDIA_RE.finditer(content):
        path = match.group(1).strip().rstrip('",}')
        if path:
            out.append(os.path.expanduser(path))
    return out


def deliveries(profile: str, session_id: str, *, deadline: float,
               clock: Callable[[], float] = time.monotonic) -> tuple[Optional[list[Delivery]], bool]:
    """``(deliveries oldest first, partial)``; ``(None, False)`` when the session does not exist.
    Scans at most the last ``MEDIA_MANIFEST_SCAN_MESSAGES`` active messages, within ``deadline``."""
    db = state_db(profile)
    if db is None:
        return None, False
    with closing(_ro_connect(db)) as conn:
        if conn.execute("SELECT 1 FROM sessions WHERE id = ?", (session_id,)).fetchone() is None:
            return None, False
        total = conn.execute("SELECT COUNT(*) FROM messages WHERE session_id = ? AND active = 1",
                             (session_id,)).fetchone()[0]
        rows = conn.execute(
            "SELECT id, role, content, tool_calls, tool_call_id, tool_name, timestamp, message_uid FROM messages"
            " WHERE session_id = ? AND active = 1 ORDER BY id DESC LIMIT ?",
            (session_id, MEDIA_MANIFEST_SCAN_MESSAGES)).fetchall()
    rows.reverse()
    partial = total > len(rows)
    base = total - len(rows)
    pairing = TurnPairing()
    out: list[Delivery] = []
    for i, r in enumerate(rows):
        if clock() > deadline:
            partial = True
            break
        role = r["role"]
        paths: list[str] = []
        pairing.see(role, _tool_calls(r["tool_calls"]) if role == "assistant" else [])
        if role == "assistant":
            paths = assistant_media_paths(_assistant_text(_decode_content(r["content"])))
        elif role in ("tool", "function"):
            name = pairing.producer(r["tool_call_id"], r["tool_name"])
            if name:
                content = _decode_content(r["content"])
                paths = producer_media_paths(name, str(content or ""))
        seen: set[str] = set()
        ordinal = 0
        for p in paths:
            if p in seen:
                continue
            seen.add(p)
            try:
                ts = int(float(r["timestamp"] or 0))
            except (TypeError, ValueError):
                ts = 0
            out.append(Delivery(row_id=int(r["id"]), uid=str(r["message_uid"] or ""), index=base + i,
                                created_at=ts, ordinal=ordinal, path=p))
            ordinal += 1
    return out, partial


# ---- section 2.4: confinement roots and the denylist ---------------------------------------------

@dataclass(frozen=True)
class Root:
    key: str  # sha256 of the realpath, truncated; what a media row stores
    real: str


def _root_key(real: str) -> str:
    return hashlib.sha256(real.encode("utf-8", "surrogateescape")).hexdigest()[:24]


def _realdir(p: Any) -> Optional[str]:
    try:
        real = os.path.realpath(os.fspath(p), strict=True)
    except (OSError, ValueError, TypeError):
        return None
    return real if os.path.isdir(real) else None


def _within(path: str, root: str) -> bool:
    try:
        return os.path.commonpath([path, root]) == root
    except ValueError:
        return False


def _gateway_denied(real: str) -> bool:
    from gateway.platforms.base import _path_under_denied_prefix
    return bool(_path_under_denied_prefix(Path(real)))


def _gateway_denied_paths() -> list[str]:
    from gateway.platforms.base import _media_delivery_denied_paths
    out = []
    for p in _media_delivery_denied_paths():
        try:
            out.append(os.path.realpath(os.path.expanduser(os.fspath(p))))
        except (OSError, ValueError):
            continue
    return out


def _dashboard_sensitive(real: str) -> bool:
    from hermes_cli.web_routers.files import _is_sensitive_path
    return bool(_is_sensitive_path(Path(real)))


def denied(real: str) -> bool:
    """SR-M-6 on a resolved path. Fails closed: any error in the upstream checks denies."""
    try:
        if _gateway_denied(real) or _dashboard_sensitive(real):
            return True
    except Exception as exc:
        _log.warning("hq-connector: media denylist unavailable: %s", type(exc).__name__)
        return True
    parts = Path(real).parts
    if any(part in _DENIED_COMPONENTS or part.lower().startswith(".env") for part in parts):
        return True
    base = os.path.basename(real).lower()
    return any(fnmatch.fnmatchcase(base, pat) for pat in _DENIED_BASENAMES)


def _hermes_homes() -> list[str]:
    root = hermes_root()
    homes = [root]
    try:
        homes += [p for p in (root / "profiles").iterdir() if p.is_dir()]
    except OSError:
        pass
    return [r for r in (_realdir(h) for h in homes) if r]


def root_problem(real: str, *, extra: bool = False) -> str:
    """Why ``real`` (a resolved directory) must not be a media root; ``""`` when it may. The same
    rules hold for EVERY root, built-in, Kanban (including ``HERMES_KANBAN_ATTACHMENTS_ROOT``) and
    operator (N-1): a symlinked cache dir or an env override must not widen confinement to
    ``$HOME``. ``extra`` is kept for callers; ``hermes hq doctor`` reports the same reasons."""
    del extra
    if real == os.sep:
        return "filesystem_root"
    if any(_within(real, t) for t in _TMP_PREFIXES):
        return "tmp"
    p = real
    while True:
        try:
            if os.stat(p).st_mode & stat.S_IWOTH:
                return "world_writable"
        except OSError:
            return "unreadable"
        parent = os.path.dirname(p)
        if parent == p:
            break
        p = parent
    try:
        if _gateway_denied(real) or _dashboard_sensitive(real):
            return "denied"
    except Exception:
        return "denylist_unavailable"
    home = _realdir(os.path.expanduser("~"))
    if home and real == home:
        return "home"
    if home and _within(home, real):
        return "contains_home"
    if real in _hermes_homes():
        return "hermes_home"
    try:
        if any(_within(d, real) for d in _gateway_denied_paths()):
            return "contains_denied"
    except Exception:
        return "denylist_unavailable"
    if any(part in _DENIED_COMPONENTS for part in Path(real).parts):
        return "denied"
    return ""


def _is_symlink(p: Any) -> bool:
    try:
        return os.path.islink(os.fspath(p))
    except (OSError, ValueError, TypeError):
        return True  # fail closed


def extra_roots(cfg: Optional[dict] = None) -> list[str]:
    """``hq.media.extra_roots`` from the ROOT config.yaml only (R4): absolute paths (``~`` allowed)."""
    if cfg is None:
        from .config import root_config
        cfg = root_config()
    hq = cfg.get("hq") if isinstance(cfg, dict) else None
    media = hq.get("media") if isinstance(hq, dict) else None
    raw = media.get("extra_roots") if isinstance(media, dict) else None
    if not isinstance(raw, list):
        return []
    out = []
    for item in raw[:32]:
        if isinstance(item, str) and item.strip():
            p = os.path.expanduser(item.strip())
            if os.path.isabs(p):
                out.append(p)
    return out


def _kanban_roots() -> list[Path]:
    try:
        from gateway.platforms.base import _kanban_attachment_roots
        return list(_kanban_attachment_roots())
    except Exception as exc:
        _log.warning("hq-connector: media: kanban roots unavailable: %s", type(exc).__name__)
        return []


def media_roots(profile: str, cfg: Optional[dict] = None) -> list[Root]:
    """R1-R4 for a session of ``profile``: its own home and the root home only (never another
    profile's cache), kanban attachments, and the operator's extra roots. Resolved now."""
    home = profile_home(profile)
    if home is None:
        return []
    homes = list(dict.fromkeys([home, hermes_root()]))
    candidates: list[tuple[Any, bool]] = []
    for h in homes:
        candidates += [(h / "cache" / d, False) for d in CACHE_SUBDIRS]
        candidates += [(h / d, False) for d in LEGACY_DIRS]
    candidates += [(p, False) for p in _kanban_roots()]
    candidates += [(p, True) for p in extra_roots(cfg)]
    out: list[Root] = []
    seen: set[str] = set()
    for path, is_extra in candidates:
        if _is_symlink(path):  # N-1: a root that is itself a symlink is not a root
            continue
        real = _realdir(path)
        if real is None or real in seen:
            continue
        if root_problem(real, extra=is_extra):
            continue
        seen.add(real)
        out.append(Root(key=_root_key(real), real=real))
    return out


def extra_root_findings(cfg: dict) -> list[tuple[str, str]]:
    """``[(code, reason)]`` for each configured extra root that is refused (doctor errors)."""
    out = []
    for i, p in enumerate(extra_roots(cfg)):
        if _is_symlink(p):
            out.append((f"#{i + 1}", "symlink"))
            continue
        real = _realdir(p)
        if real is None:
            out.append((f"#{i + 1}", "missing"))
            continue
        problem = root_problem(real, extra=True)
        if problem:
            out.append((f"#{i + 1}", problem))
    return out


def locate(path: str, roots: Iterable[Root]) -> tuple[Root, str]:
    """``(root, relpath)`` for a delivered path, or raise Unavailable (SR-M-2/3/6)."""
    roots = list(roots)
    if not isinstance(path, str) or not path or "\x00" in path or not os.path.isabs(path):
        raise Unavailable("not_absolute")
    try:
        real = os.path.realpath(path, strict=True)
    except (OSError, ValueError):
        raise Unavailable("missing") from None
    if denied(real):
        raise Unavailable("denied")
    matches = [r for r in roots if real != r.real and _within(real, r.real)]
    if not matches:
        lexical = os.path.normpath(path)
        if any(_within(lexical, r.real) for r in roots):
            raise Unavailable("symlink_escape")
        raise Unavailable("outside_roots")
    root = max(matches, key=lambda r: len(r.real))  # the most specific root, deterministically
    return root, os.path.relpath(real, root.real)


_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_LEAF_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC


def open_under(root: Root, relpath: str) -> tuple[int, os.stat_result]:
    """SR-M-3/4/5: open ``relpath`` by walking from the root's fd with ``O_NOFOLLOW`` at every
    step, then ``fstat``. Returns ``(fd, st)`` for a regular file with one link; raises
    Unavailable otherwise (and closes everything)."""
    parts = relpath.split(os.sep)
    if not parts or any(p in ("", ".", "..") for p in parts):
        raise Unavailable("bad_relpath")
    try:
        dfd = os.open(root.real, _DIR_FLAGS)
    except OSError:
        raise Unavailable("root_open_failed") from None
    fd = -1
    try:
        for part in parts[:-1]:
            nfd = os.open(part, _DIR_FLAGS, dir_fd=dfd)
            os.close(dfd)
            dfd = nfd
        fd = os.open(parts[-1], _LEAF_FLAGS, dir_fd=dfd)
    except OSError:
        raise Unavailable("open_failed") from None  # ELOOP (symlink), ENOENT, ENOTDIR, ...
    finally:
        os.close(dfd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise Unavailable("special_file")
        if st.st_nlink != 1:
            raise Unavailable("hardlink")
    except BaseException:
        os.close(fd)
        raise
    return fd, st


# ---- section 2.5: ids, rows and the ETag ---------------------------------------------------------

def _etag_key(store: Store) -> bytes:
    value = store.get_meta("media_etag_key")
    if value is None:
        with store._conn(write=True) as conn:
            row = conn.execute("SELECT value FROM meta WHERE key = 'media_etag_key'").fetchone()
            if row is None:
                value = secrets.token_hex(32)
                conn.execute("INSERT INTO meta(key, value) VALUES ('media_etag_key', ?)", (value,))
            else:
                value = row["value"]
    return bytes.fromhex(value)


def fingerprint(st: os.stat_result) -> tuple[str, str, int, str, str]:
    """SR-M-4 + N-2: (dev, ino, size, mtime_ns, ctime_ns). ctime cannot be set from user space, so
    an in-place rewrite with the mtime put back still changes it."""
    return (str(st.st_dev), str(st.st_ino), st.st_size, str(st.st_mtime_ns), str(st.st_ctime_ns))


def etag_for(key: bytes, st: os.stat_result) -> str:
    msg = "|".join(map(str, fingerprint(st))).encode()
    return '"m1-' + hmac.new(key, msg, hashlib.sha256).hexdigest()[:32] + '"'


def new_media_id() -> str:
    return "med_" + secrets.token_urlsafe(16)


@dataclass(frozen=True)
class Minted:
    item: dict
    refused_reason: str = ""  # internal reason when the item is not available


def _ext(path: str) -> str:
    base = os.path.basename(path)
    return base.rsplit(".", 1)[1].lower() if "." in base.strip(".") else ""


def mint(store: Store, *, device_id: str, profile: str, session_id: str, delivery: Delivery,
         roots: list[Root], now: Optional[int] = None, etag_key: Optional[bytes] = None) -> Minted:
    now = int(time.time()) if now is None else now
    ext = _ext(delivery.path)
    common = {"created_at": delivery.created_at,
              "message": {"uid": delivery.uid, "row_id": delivery.row_id, "index": delivery.index},
              "ordinal": delivery.ordinal}

    def refused(public: str, reason: str) -> Minted:
        return Minted({"id": None, "available": False, "reason": public, "kind": EXT_KIND.get(ext, "file"),
                       "name": media_display_name(os.path.basename(delivery.path), ext), **common}, reason)

    try:
        root, relpath = locate(delivery.path, roots)
        fd, st = open_under(root, relpath)
        try:
            sniffed: Sniffed = sniff(fd, st.st_size, ext)
        finally:
            os.close(fd)
    except Unavailable as exc:
        return refused("unavailable", exc.reason)
    except Refused as exc:
        return refused(exc.public if exc.public in PUBLIC_REASONS else "type_not_allowed", exc.reason)
    except OSError as exc:
        return refused("unavailable", f"os_{type(exc).__name__}")
    etag = etag_for(etag_key if etag_key is not None else _etag_key(store), st)
    name = media_display_name(os.path.basename(delivery.path), sniffed.ext)
    with store._conn(write=True) as conn:
        row = conn.execute(
            "SELECT id, expires_at FROM media WHERE device_id = ? AND profile = ? AND session_id = ? AND msg_row = ?"
            " AND ordinal = ? AND root_key = ? AND relpath = ? AND etag = ? AND expires_at > ?"
            " ORDER BY expires_at DESC LIMIT 1",
            (device_id, profile, session_id, delivery.row_id, delivery.ordinal, root.key, relpath, etag,
             now)).fetchone()
        if row is not None:
            media_id, expires_at = row["id"], row["expires_at"]
        else:
            media_id, expires_at = new_media_id(), now + MEDIA_ID_TTL_S
            conn.execute(
                "INSERT INTO media (id, device_id, profile, session_id, msg_row, msg_uid, ordinal, root_key, relpath,"
                " st_dev, st_ino, size, mtime_ns, ctime_ns, mime, kind, name, etag, created_at, expires_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (media_id, device_id, profile, session_id, delivery.row_id, delivery.uid, delivery.ordinal,
                 root.key, relpath, *fingerprint(st), sniffed.mime, sniffed.kind, name, etag, now, expires_at))
            # At most MEDIA_MAX_LIVE_IDS_PER_DEVICE live ids per device; the oldest go first.
            conn.execute(
                "DELETE FROM media WHERE device_id = ? AND id IN (SELECT id FROM media WHERE device_id = ?"
                " ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)",
                (device_id, device_id, MEDIA_MAX_LIVE_IDS_PER_DEVICE))
    return Minted({"id": media_id, "available": True, "kind": sniffed.kind, "mime": sniffed.mime, "name": name,
                   "size": st.st_size, "etag": etag, **common, "expires_at": expires_at})


def purge_expired(store: Store, now: Optional[int] = None) -> int:
    now = int(time.time()) if now is None else now
    with store._conn(write=True) as conn:
        return conn.execute("DELETE FROM media WHERE expires_at <= ?", (now,)).rowcount


class MediaPurger:
    """N-8: deletes expired media rows every ``interval_s`` (hourly), on top of the purge on
    every manifest read. Expired rows are already inert (fetch filters on ``expires_at``); this
    only keeps ``hq.db`` small for devices that stop asking for manifests."""

    def __init__(self, store: Store, interval_s: float = 3600.0):
        self.store, self.interval_s = store, interval_s
        self._thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        self._lock = threading.Lock()

    def ensure_started(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = threading.Thread(target=self._run, name="hq-media-purger", daemon=True)
            self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _run(self) -> None:
        while not self._stop.wait(self.interval_s):
            try:
                purge_expired(self.store)
            except Exception as exc:  # keep the timer alive
                _log.warning("hq-connector: media purge failed: %s", type(exc).__name__)


def purge_device(store: Store, device_id: str) -> int:
    with store._conn(write=True) as conn:
        return conn.execute("DELETE FROM media WHERE device_id = ?", (device_id,)).rowcount


def live_count(store: Store, device_id: str) -> int:
    with store._conn() as conn:
        return conn.execute("SELECT COUNT(*) FROM media WHERE device_id = ?", (device_id,)).fetchone()[0]


# ---- fetch ---------------------------------------------------------------------------------------

@dataclass
class Opened:
    fd: int
    size: int
    mime: str
    kind: str
    name: str
    etag: str
    media_id: str


NOT_FOUND = FetchError(404, "not_found")


def open_for_fetch(store: Store, *, device_id: str, device_profile: str, media_id: str,
                   now: Optional[int] = None) -> Opened:
    """Raise FetchError(404) for every id this device cannot use (one body, no oracle; SR-M-7),
    FetchError(410) when the file changed since minting (SR-M-4)."""
    now = int(time.time()) if now is None else now
    if not isinstance(media_id, str) or not MEDIA_ID_RE.fullmatch(media_id):
        raise FetchError(404, "not_found", "malformed")
    with store._conn() as conn:
        row = conn.execute("SELECT * FROM media WHERE id = ? AND device_id = ? AND expires_at > ?",
                           (media_id, device_id, now)).fetchone()
    if row is None:
        raise FetchError(404, "not_found", "unknown")
    if device_profile and device_profile != row["profile"]:
        raise FetchError(404, "not_found", "profile")
    if not session_exists(row["profile"], row["session_id"]):
        raise FetchError(404, "not_found", "session_gone")
    if not message_active(row["profile"], row["session_id"], row["msg_row"], row["msg_uid"]):
        raise FetchError(404, "not_found", "message_gone")  # N-3
    root = next((r for r in media_roots(row["profile"]) if r.key == row["root_key"]), None)
    if root is None:
        raise FetchError(404, "not_found", "root_gone")
    if denied(os.path.join(root.real, row["relpath"])):
        raise FetchError(404, "not_found", "denied")
    try:
        fd, st = open_under(root, row["relpath"])
    except Unavailable as exc:
        raise FetchError(410, "changed", exc.reason) from None
    try:
        same = fingerprint(st) == (row["st_dev"], row["st_ino"], row["size"], row["mtime_ns"], row["ctime_ns"])
        if not same:
            raise FetchError(410, "changed", "fingerprint")
        try:
            again = sniff(fd, st.st_size, _ext(row["name"]) or "")
        except Refused:
            again = None
        if again is None or again.mime != row["mime"]:
            raise FetchError(410, "changed", "sniff")
    except BaseException:
        os.close(fd)
        raise
    return Opened(fd=fd, size=st.st_size, mime=row["mime"], kind=row["kind"], name=row["name"],
                  etag=row["etag"], media_id=media_id)


__all__ = [
    "CACHE_SUBDIRS", "Delivery", "FetchError", "JSON_MEDIA_TOOL_PATH_FIELDS", "LEGACY_DIRS", "MEDIA_ID_RE",
    "MediaPurger", "Minted", "Opened", "PRODUCER_TOOLS", "PROFILE_RE", "Root", "SCHEMA", "SESSION_ID_RE", "TOOL_MEDIA_RE",
    "Unavailable", "deliveries", "denied", "extra_root_findings", "extra_roots", "live_count", "locate",
    "media_roots", "message_active", "mint", "open_for_fetch", "open_under", "profile_home", "purge_device", "purge_expired",
    "root_problem", "session_exists",
]
