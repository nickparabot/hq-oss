"""The attribution spine (plan: ``docs/plans/hq-admin-console.md``, P0).

Every HQ request is already authenticated by a device that carries ``visa_org``; nothing wrote
that org onto the session it created, so usage per business was unknowable. This module is the
one place that fixes it:

* **write** — ``attribute_session`` puts exactly one ``session_org`` row on a conversation, from
  the authenticated device's ``visa_org``. The dashboard path is the ``session.create`` wrapper in
  ``method_guard`` (``attribute_created_session``): on Hermes v0.23.4 a dashboard login acts as the
  host owner, so ``sessions.user_id`` names no device and the transport identity at creation time
  is the only unspoofable source. The ``on_session_start`` hook covers every other process, and
  ``sweep`` backfills sessions that predate both.
* **never guess** — a device with no ``visa_org`` (a CLI/QR-paired phone) produces **no row**. The
  session is then *unattributed*, and every usage view says so out loud. Folding it into a total
  would make the numbers lie exactly when someone is over budget.
* **cache, not truth** — ``orgs`` / ``org_members`` are synced from Logto's Management API. A
  business that exists in one and not the other is an incident, so ``sync`` never deletes: it
  reports ``stale`` and leaves the row for a human.

Nothing here holds a credential: the M2M client secret is read from an environment variable named
in config (``hq.logto.secret_env``), never from ``config.yaml`` and never printed.
"""
from __future__ import annotations

import base64
import json
import logging
import os
import re
import sqlite3
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

from .store import Store, hermes_root

_log = logging.getLogger("hq_connector")

DAY = 86400
PROVIDER_NAME = "hq-device"
USER_ID_PREFIX = f"{PROVIDER_NAME}:"
# ``sessions.user_id`` is ``<provider>:<provider user id>`` and the provider's user id is itself
# ``hq-device:<device id>``, so a real row reads ``hq-device:hq-device:d_XXXXXXXXXXXX``.
_USER_ID_RE = re.compile(r"^(?:hq-device:)+(d_[A-Za-z0-9_-]{6,64})$")
ORG_ID_RE = re.compile(r"^[a-z0-9]{6,64}$")  # Logto organization ids: lowercase alphanumerics
# The same strict machine string the app parses (src/visa/businesses.ts): anything else is not an
# HQ business and must not become a host in the registry.
DESCRIPTION_RE = re.compile(
    r"^hq:v1 origin=(https://((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}))$")
ROLE_PREFIX = "hq-"
ROLES = ("owner", "staff", "viewer")
MAX_PAGES = 50
HTTP_TIMEOUT_S = 15


# ---- settings ---------------------------------------------------------------------------------

@dataclass(frozen=True)
class LogtoFinding:
    level: str  # "error" | "warn"
    code: str
    message: str


@dataclass(frozen=True)
class LogtoSettings:
    """``hq.logto``: how to reach Logto's Management API. Identifiers only — the secret is an env
    var (``secret_env``), so a config file can be copied around without leaking one."""
    endpoint: str = ""
    m2m_client_id: str = ""
    secret_env: str = "HQ_LOGTO_M2M_SECRET"
    resource: str = ""
    findings: tuple[LogtoFinding, ...] = field(default=())

    @property
    def configured(self) -> bool:
        return bool(self.endpoint and self.m2m_client_id and self.secret())

    def secret(self) -> str:
        return os.environ.get(self.secret_env, "").strip()

    @property
    def api(self) -> str:
        return self.resource or f"{self.endpoint.rstrip('/')}/api"


def _endpoint_ok(endpoint: str) -> bool:
    if endpoint.startswith("https://"):
        return True
    return bool(re.match(r"^http://(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$", endpoint))


def load_logto_settings(section: Any) -> LogtoSettings:
    """``hq.logto`` block. Absent is fine (``orgs sync`` then refuses with a clear message); a
    present-but-broken block is an error, because a half-configured sync would write half a
    registry."""
    if not isinstance(section, dict):
        return LogtoSettings()
    findings: list[LogtoFinding] = []
    endpoint = str(section.get("endpoint", "") or "").strip().rstrip("/")
    if endpoint and not _endpoint_ok(endpoint):
        findings.append(LogtoFinding("error", "logto_endpoint_invalid",
                                     "hq.logto.endpoint must be the https origin of the Logto tenant "
                                     "(http is accepted only for a loopback test server)."))
        endpoint = ""
    client_id = str(section.get("m2m_client_id", "") or "").strip()
    secret_env = str(section.get("secret_env", "") or "HQ_LOGTO_M2M_SECRET").strip()
    if not re.fullmatch(r"[A-Z][A-Z0-9_]{2,63}", secret_env):
        findings.append(LogtoFinding("error", "logto_secret_env_invalid",
                                     "hq.logto.secret_env must be an environment variable name."))
        secret_env = "HQ_LOGTO_M2M_SECRET"
    resource = str(section.get("resource", "") or "").strip()
    for key in section:
        if re.search(r"(?i)(secret|password|token|credential)", str(key)) and key != "secret_env":
            findings.append(LogtoFinding(
                "error", "logto_secret_in_config",
                f"hq.logto.{key} looks like a credential; put it in the environment variable named "
                "by hq.logto.secret_env instead."))
    return LogtoSettings(endpoint=endpoint, m2m_client_id=client_id, secret_env=secret_env,
                         resource=resource, findings=tuple(findings))


# ---- pure helpers -----------------------------------------------------------------------------

def parse_org_host(description: Any) -> Optional[str]:
    """``hq:v1 origin=https://host`` -> ``https://host``; anything else -> None."""
    if not isinstance(description, str):
        return None
    m = DESCRIPTION_RE.match(description)
    return m.group(1) if m else None


def slugify(name: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (name or "").strip().lower()).strip("-")
    return s[:64]


def device_id_from_user_id(user_id: Any) -> Optional[str]:
    """``hq-device:hq-device:d_abc`` -> ``d_abc``. None for any other login (a CLI session, a
    Telegram session, a pre-D11 row with no user id)."""
    if not isinstance(user_id, str):
        return None
    m = _USER_ID_RE.match(user_id.strip())
    return m.group(1) if m else None


def role_from_logto(name: Any) -> str:
    """``hq-owner`` -> ``owner``; an unknown role is kept verbatim (lower-cased) so the console can
    show what Visa actually said instead of silently dropping it."""
    raw = str(name or "").strip().lower()
    if raw.startswith(ROLE_PREFIX):
        raw = raw[len(ROLE_PREFIX):]
    return raw[:32]


# ---- state.db (read-only) ---------------------------------------------------------------------

def state_db(profile: str) -> Optional[Path]:
    """The ``state.db`` of ``profile`` (``default`` = the root home), or None when absent."""
    root = hermes_root()
    path = root / "state.db" if profile in ("", "default") else root / "profiles" / profile / "state.db"
    return path if path.is_file() else None


def profile_dbs() -> list[tuple[str, Path]]:
    """Every profile's ``state.db`` on this backend, root first. Read-only callers only."""
    root = hermes_root()
    out: list[tuple[str, Path]] = []
    if (root / "state.db").is_file():
        out.append(("default", root / "state.db"))
    profiles = root / "profiles"
    if profiles.is_dir():
        for child in sorted(profiles.iterdir()):
            db = child / "state.db"
            if db.is_file():
                out.append((child.name, db))
    return out


def _ro(db: Path) -> Optional[sqlite3.Connection]:
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=5.0)
    except sqlite3.Error:
        return None
    conn.row_factory = sqlite3.Row
    return conn


def session_row(profile: str, session_id: str) -> Optional[dict]:
    db = state_db(profile)
    if db is None or not session_id:
        return None
    conn = _ro(db)
    if conn is None:
        return None
    try:
        row = conn.execute(
            "SELECT id, source, user_id, started_at FROM sessions WHERE id = ?", (session_id,)).fetchone()
        return dict(row) if row is not None else None
    except sqlite3.Error:
        return None
    finally:
        conn.close()


# ---- the spine --------------------------------------------------------------------------------

def attribute_session(store: Store, *, session_id: str, device_id: str, org_id: str,
                      started_at: Optional[int] = None) -> bool:
    """Write the one ``session_org`` row for a conversation. Returns True when this call created
    it, False when it already existed (or the inputs cannot name an org — never guess)."""
    if not session_id or not device_id or not ORG_ID_RE.match(org_id or ""):
        return False
    with store._conn(write=True) as conn:
        cur = conn.execute(
            "INSERT OR IGNORE INTO session_org (session_id, org_id, device_id, started_at)"
            " VALUES (?, ?, ?, ?)",
            (session_id, org_id, device_id, int(started_at if started_at is not None else time.time())))
        return cur.rowcount == 1


def attribute_created_session(store: Store, *, session_id: str, device_id: str,
                              started_at: Optional[int] = None) -> bool:
    """Attribute a session the moment the gateway creates it, from the **server-stamped transport
    identity** (never from RPC params): the authenticated device names the org.

    This is the write path for the dashboard process. Since Hermes v0.23.4 every dashboard login
    acts as the host owner (``sessions.user_id`` is the owner's OS subject, ``gateway/owner_identity.py``),
    so the device can only be resolved while the connection that created the session is the caller.
    ``method_guard`` wraps ``session.create`` for exactly that reason, and the ``on_session_start``
    hook stays as the path for every other process (and for the backfill).
    """
    if not session_id or not device_id:
        return False
    device = store.get_device(device_id) if hasattr(store, "get_device") else None
    if device is None:
        return False
    org_id = (getattr(device, "visa_org", "") or "").strip()
    if not ORG_ID_RE.match(org_id):
        return False
    return attribute_session(store, session_id=session_id, device_id=device_id, org_id=org_id,
                             started_at=started_at)


def attribute_from_state(store: Store, *, profile: str, session_id: str) -> Optional[str]:
    """Attribute one session from its own ``state.db`` row: the login names the device, the device
    names the org. Returns the org id written, or None (unknown session, a login that names no HQ
    device, a device with no ``visa_org``, or a row that already exists).

    The client-chosen ``source`` is deliberately NOT consulted: it is a label the caller writes
    (Hermes stores it verbatim), so requiring ``source == "hq"`` let a phone that sent
    ``source: "cli"`` escape attribution on a known hq-device. The login is what the transport
    authenticated, and a non-HQ login (the host owner's subject, a CLI user) resolves to no device.
    """
    row = session_row(profile, session_id)
    if row is None:
        return None
    device_id = device_id_from_user_id(row.get("user_id"))
    if device_id is None:
        return None
    device = store.get_device(device_id) if hasattr(store, "get_device") else None
    if device is None:
        return None
    org_id = (getattr(device, "visa_org", "") or "").strip()
    if not ORG_ID_RE.match(org_id):
        return None
    started = int(row.get("started_at") or time.time())
    return org_id if attribute_session(store, session_id=session_id, device_id=device_id,
                                       org_id=org_id, started_at=started) else None


def sweep(store: Store, *, dry_run: bool = False) -> dict:
    """Backfill every HQ session on this backend that the hook did not see.

    HQ-ness is the login that names an HQ device, not the client-written ``source`` label (see
    :func:`attribute_from_state`), so a phone session stored as ``source: "cli"`` is backfilled
    too. Reports what it could attribute and, explicitly, what it could not — the unattributed
    count is the honest number, not a failure to hide."""
    attributed: list[dict] = []
    unattributed: list[dict] = []
    already = 0
    with store._conn() as conn:
        known = {r[0] for r in conn.execute("SELECT session_id FROM session_org")}
    for profile, db in profile_dbs():
        conn = _ro(db)
        if conn is None:
            continue
        try:
            rows = conn.execute(
                "SELECT id, user_id, started_at FROM sessions"
                " WHERE source = 'hq' OR user_id LIKE 'hq-device:%' ORDER BY started_at").fetchall()
        except sqlite3.Error:
            conn.close()
            continue
        conn.close()
        for row in rows:
            sid = row["id"]
            if sid in known:
                already += 1
                continue
            device_id = device_id_from_user_id(row["user_id"])
            device = store.get_device(device_id) if device_id else None
            org_id = (getattr(device, "visa_org", "") or "").strip() if device is not None else ""
            if device_id and ORG_ID_RE.match(org_id):
                if not dry_run:
                    attribute_session(store, session_id=sid, device_id=device_id, org_id=org_id,
                                      started_at=int(row["started_at"] or time.time()))
                attributed.append({"session_id": sid, "profile": profile, "device_id": device_id,
                                   "org_id": org_id})
            else:
                unattributed.append({"session_id": sid, "profile": profile,
                                     "device_id": device_id or "",
                                     "reason": "no device" if not device_id else
                                               ("unknown device" if device is None else "device has no visa_org")})
    return {"attributed": attributed, "unattributed": unattributed, "already": already,
            "dry_run": dry_run}


# ---- usage ------------------------------------------------------------------------------------

def _usage_rows(db: Path, since: float) -> list[dict]:
    conn = _ro(db)
    if conn is None:
        return []
    try:
        rows = conn.execute(
            "SELECT s.id, s.started_at, s.message_count,"
            " COALESCE(u.input_tokens, 0) AS input_tokens,"
            " COALESCE(u.output_tokens, 0) AS output_tokens,"
            " COALESCE(u.cache_read_tokens, 0) AS cache_read_tokens,"
            " COALESCE(u.estimated_cost_usd, 0.0) AS cost_usd"
            " FROM sessions s LEFT JOIN ("
            "   SELECT session_id, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,"
            "          SUM(cache_read_tokens) AS cache_read_tokens, SUM(estimated_cost_usd) AS estimated_cost_usd"
            "   FROM session_model_usage GROUP BY session_id) u ON u.session_id = s.id"
            " WHERE (s.source = 'hq' OR s.user_id LIKE 'hq-device:%') AND s.started_at >= ?", (since,)).fetchall()
        return [dict(r) for r in rows]
    except sqlite3.Error:
        return []
    finally:
        conn.close()


def usage(store: Store, *, days: int = 7, now: Optional[int] = None) -> dict:
    """Usage per business for the window, with **unattributed** as its own bucket.

    There is deliberately no grand total: a total that silently includes unattributed sessions is
    the exact lie this spine exists to prevent. ``attributed_total`` and ``unattributed`` are
    reported side by side and the caller decides what to do with them."""
    now = int(now if now is not None else time.time())
    since = now - max(1, int(days)) * DAY
    with store._conn() as conn:
        orgs = {r["id"]: dict(r) for r in conn.execute(
            "SELECT id, slug, name, host, plan, status FROM orgs")}
        attribution = {r["session_id"]: dict(r) for r in conn.execute(
            "SELECT session_id, org_id, device_id, started_at FROM session_org")}
    buckets: dict[str, dict] = {}
    unattributed = {"sessions": 0, "messages": 0, "input_tokens": 0, "output_tokens": 0,
                    "cache_read_tokens": 0, "cost_usd": 0.0, "session_ids": []}
    for profile, db in profile_dbs():
        for row in _usage_rows(db, since):
            sid = row["id"]
            org_id = (attribution.get(sid) or {}).get("org_id")
            target = None
            if org_id:
                target = buckets.setdefault(org_id, {
                    "org_id": org_id, "slug": (orgs.get(org_id) or {}).get("slug", ""),
                    "name": (orgs.get(org_id) or {}).get("name", ""),
                    "known": org_id in orgs, "sessions": 0, "messages": 0, "input_tokens": 0,
                    "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0, "session_ids": []})
            else:
                target = unattributed
            target["sessions"] += 1
            target["messages"] += int(row["message_count"] or 0)
            target["input_tokens"] += int(row["input_tokens"] or 0)
            target["output_tokens"] += int(row["output_tokens"] or 0)
            target["cache_read_tokens"] += int(row["cache_read_tokens"] or 0)
            target["cost_usd"] += float(row["cost_usd"] or 0.0)
            target["session_ids"].append(sid)
    for b in list(buckets.values()) + [unattributed]:
        b["cost_usd"] = round(b["cost_usd"], 4)
    attributed_total = {
        "sessions": sum(b["sessions"] for b in buckets.values()),
        "messages": sum(b["messages"] for b in buckets.values()),
        "input_tokens": sum(b["input_tokens"] for b in buckets.values()),
        "output_tokens": sum(b["output_tokens"] for b in buckets.values()),
        "cache_read_tokens": sum(b["cache_read_tokens"] for b in buckets.values()),
        "cost_usd": round(sum(b["cost_usd"] for b in buckets.values()), 4),
    }
    return {"window_days": max(1, int(days)), "generated_at": now,
            "orgs": sorted(buckets.values(), key=lambda b: (-b["input_tokens"], b["org_id"])),
            "attributed_total": attributed_total,
            "unattributed": unattributed}


# ---- the hook ---------------------------------------------------------------------------------

def current_profile() -> str:
    """Profile of this process: ``<root>/profiles/<name>`` -> name, else ``default``."""
    raw = os.environ.get("HERMES_HOME", "").strip()
    if raw:
        home = Path(os.path.expanduser(raw))
        if home.parent.name == "profiles":
            return home.name
    return "default"


class Attribution:
    """``on_session_start`` -> one ``session_org`` row.

    The hook fires in whichever process runs the turn (dashboard, gateway, CLI), so it keeps no
    state: it reads the session's own ``state.db`` row, resolves the device from the login, and
    writes one row. It never raises — an observer must not break a prompt — and it never guesses:
    a device with no ``visa_org`` leaves the session unattributed on purpose."""

    def __init__(self, store_factory, *, profile: Optional[Callable[[], str]] = None):
        self._store_factory = store_factory
        self._profile = profile or current_profile

    def on_session_start(self, session_id: str = "", **_: Any) -> None:
        sid = str(session_id or "")
        if not sid:
            return
        try:
            org_id = attribute_from_state(self._store_factory(), profile=self._profile(), session_id=sid)
        except Exception as exc:  # never break a prompt over attribution
            _log.warning("hq-connector: session attribution failed: %s", type(exc).__name__)
            return
        if org_id:
            try:
                from .audit import audit
                audit("session_attributed", session_id=sid, org=org_id, profile=self._profile(),
                      outcome="ok")
            except Exception:  # pragma: no cover - audit never breaks the caller
                pass

    def register(self, ctx) -> list[str]:
        ctx.register_hook("on_session_start", self.on_session_start)
        return ["on_session_start"]


# ---- Logto Management API ---------------------------------------------------------------------

class LogtoError(RuntimeError):
    """A Management API call failed. ``code`` is stable for tests and audit lines; the message
    never contains the client secret or a token."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class LogtoClient:
    """The three reads ``orgs sync`` needs, over stdlib urllib (no new dependency).

    ``GET /api/organizations``, ``GET /api/organizations/{id}/users`` and
    ``GET /api/organizations/{id}/users/{userId}/roles``. Paginated with ``page``/``page_size``;
    a page shorter than the size ends the walk."""

    PAGE_SIZE = 100

    def __init__(self, settings: LogtoSettings, *, opener=None, now=None):
        self.settings = settings
        self._opener = opener or urllib.request.urlopen
        self._now = now or time.time
        self._token: Optional[str] = None
        self._token_expires = 0.0

    # -- transport --
    def _request(self, method: str, url: str, *, body: Optional[bytes] = None,
                 headers: Optional[dict] = None) -> Any:
        req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
        try:
            with self._opener(req, timeout=HTTP_TIMEOUT_S) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as exc:
            raise LogtoError(f"http_{exc.code}", f"Logto returned HTTP {exc.code} for {method} {url}") from None
        except (urllib.error.URLError, OSError) as exc:
            raise LogtoError("unreachable", f"Logto is unreachable: {type(exc).__name__}") from None
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except ValueError:
            raise LogtoError("bad_json", f"Logto returned non-JSON for {method} {url}") from None

    def token(self) -> str:
        if self._token and self._now() < self._token_expires - 30:
            return self._token
        secret = self.settings.secret()
        if not secret:
            raise LogtoError("no_secret",
                             f"hq.logto.secret_env names {self.settings.secret_env}, which is not set")
        basic = base64.b64encode(f"{self.settings.m2m_client_id}:{secret}".encode()).decode()
        body = urllib.parse.urlencode({
            "grant_type": "client_credentials",
            "resource": self.settings.api,
            "scope": "all",
        }).encode()
        data = self._request("POST", f"{self.settings.endpoint}/oidc/token", body=body,
                             headers={"Authorization": f"Basic {basic}",
                                      "Content-Type": "application/x-www-form-urlencoded"})
        payload = data if isinstance(data, dict) else {}
        token = payload.get("access_token")
        if not isinstance(token, str) or not token:
            raise LogtoError("no_token", "Logto did not return an access token for the M2M client")
        self._token = token
        try:
            self._token_expires = self._now() + int(payload.get("expires_in") or 3600)
        except (TypeError, ValueError):
            self._token_expires = self._now() + 3600
        return token

    def _get(self, path: str, **params: Any) -> Any:
        query = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
        url = f"{self.settings.endpoint}/api{path}" + (f"?{query}" if query else "")
        return self._request("GET", url, headers={"Authorization": f"Bearer {self.token()}",
                                                  "Accept": "application/json"})

    def _paged(self, path: str) -> list[dict]:
        out: list[dict] = []
        for page in range(1, MAX_PAGES + 1):
            chunk = self._get(path, page=page, page_size=self.PAGE_SIZE)
            if not isinstance(chunk, list):
                raise LogtoError("bad_shape", f"Logto returned a non-list for {path}")
            out.extend([c for c in chunk if isinstance(c, dict)])
            if len(chunk) < self.PAGE_SIZE:
                break
        return out

    # -- reads --
    def organizations(self) -> list[dict]:
        return self._paged("/organizations")

    def organization_users(self, org_id: str) -> list[dict]:
        return self._paged(f"/organizations/{urllib.parse.quote(org_id)}/users")

    def user_roles(self, org_id: str, user_id: str) -> list[str]:
        rows = self._paged(f"/organizations/{urllib.parse.quote(org_id)}/users/"
                           f"{urllib.parse.quote(user_id)}/roles")
        return [str(r.get("name") or "") for r in rows if r.get("name")]


# ---- sync -------------------------------------------------------------------------------------

def _org_fields(org: dict) -> dict:
    """Logto organization -> the local row. ``host`` comes from the strict description string the
    app already parses; ``plan``/``status``/``slug`` may be overridden in ``customData`` and are
    otherwise left empty/active — never invented."""
    custom = org.get("customData") if isinstance(org.get("customData"), dict) else {}
    host = parse_org_host(org.get("description")) or ""
    slug = str(custom.get("slug") or "").strip() or (host.split("//", 1)[-1].split(".")[0] if host else "")
    return {
        "id": str(org.get("id") or ""),
        "slug": slugify(slug),
        "name": str(org.get("name") or "").strip(),
        "host": host,
        "plan": str(custom.get("plan") or "").strip(),
        "status": str(custom.get("status") or "active").strip() or "active",
    }


def sync(store: Store, client: LogtoClient, *, now: Optional[int] = None) -> dict:
    """Upsert every Logto organization and its members. Idempotent: a second run over unchanged
    data reports ``created=0 updated=0 unchanged=N``. Never deletes — a local org Logto no longer
    has is reported as ``stale`` for a human to look at."""
    now = int(now if now is not None else time.time())
    created = updated = unchanged = 0
    members_written = 0
    seen: set[str] = set()
    for org in client.organizations():
        fields = _org_fields(org)
        if not ORG_ID_RE.match(fields["id"]):
            continue
        seen.add(fields["id"])
        with store._conn(write=True) as conn:
            row = conn.execute("SELECT slug, name, host, plan, status FROM orgs WHERE id = ?",
                               (fields["id"],)).fetchone()
            if row is None:
                conn.execute(
                    "INSERT INTO orgs (id, slug, name, host, plan, status, owner_visa_sub, owner_email,"
                    " synced_at) VALUES (?, ?, ?, ?, ?, ?, '', '', ?)",
                    (fields["id"], fields["slug"], fields["name"], fields["host"], fields["plan"],
                     fields["status"], now))
                created += 1
            elif any((row[k] or "") != fields[k] for k in ("slug", "name", "host", "plan", "status")):
                conn.execute(
                    "UPDATE orgs SET slug = ?, name = ?, host = ?, plan = ?, status = ?, synced_at = ?"
                    " WHERE id = ?",
                    (fields["slug"], fields["name"], fields["host"], fields["plan"], fields["status"],
                     now, fields["id"]))
                updated += 1
            else:
                conn.execute("UPDATE orgs SET synced_at = ? WHERE id = ?", (now, fields["id"]))
                unchanged += 1
        members_written += _sync_members(store, client, fields["id"], now=now)
    with store._conn() as conn:
        local = {r[0] for r in conn.execute("SELECT id FROM orgs")}
    return {"created": created, "updated": updated, "unchanged": unchanged,
            "members": members_written, "stale": sorted(local - seen), "orgs": len(seen)}


def _sync_members(store: Store, client: LogtoClient, org_id: str, *, now: int) -> int:
    """Membership for one org, plus the owner columns on ``orgs``. A member whose roles cannot be
    read is still recorded (role ``''``) — dropping them would hide a real person."""
    written = 0
    owner_sub = owner_email = ""
    for user in client.organization_users(org_id):
        sub = str(user.get("id") or "").strip()
        if not sub:
            continue
        email = str(user.get("primaryEmail") or user.get("email") or "").strip()
        try:
            roles = client.user_roles(org_id, sub)
        except LogtoError:
            roles = []
        role = ""
        for name in roles:
            candidate = role_from_logto(name)
            if candidate in ROLES:
                role = candidate
                break
            role = role or candidate
        with store._conn(write=True) as conn:
            conn.execute(
                "INSERT INTO org_members (org_id, visa_sub, email, role, added_at, added_by)"
                " VALUES (?, ?, ?, ?, ?, 'logto-sync')"
                " ON CONFLICT(org_id, visa_sub) DO UPDATE SET email = excluded.email,"
                " role = excluded.role",
                (org_id, sub, email, role, now))
        written += 1
        if role == "owner" and not owner_sub:
            owner_sub, owner_email = sub, email
    with store._conn(write=True) as conn:
        conn.execute("UPDATE orgs SET owner_visa_sub = ?, owner_email = ? WHERE id = ?",
                     (owner_sub, owner_email, org_id))
    return written


__all__ = [
    "Attribution", "LogtoClient", "LogtoError", "LogtoSettings", "attribute_from_state", "attribute_session",
    "device_id_from_user_id", "load_logto_settings", "parse_org_host", "profile_dbs", "role_from_logto",
    "session_row", "slugify", "state_db", "sweep", "sync", "usage",
]
