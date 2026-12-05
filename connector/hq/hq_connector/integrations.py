"""Optional, read-only integrations (C3 / PRD S6, 8.4; R3, R6, SR-11).

Off until enabled in the root ``config.yaml``::

    hq:
      integrations:
        github:
          enabled: true
          repos: [example-org/hq, example-org/zim-platform]   # required allowlist (owner/name)
        deploy:
          enabled: true
          provider: coolify                                 # the only provider in v1
          base_url: https://coolify.example.com             # https only
          token_file: /home/user/.config/hq/coolify-token   # 0600, a READ-ONLY Coolify token
          apps:
            zim-platform: {uuid: abcd1234, environment: production}

Rules (enforced here and by ``tests/test_integrations_r6.py``):

* **Read only (R6).** GitHub is read through the backend's own ``gh`` login with exactly three
  argv shapes: ``gh pr view``, ``gh pr diff``, ``gh pr list``. Coolify is read with ``GET`` on two
  path shapes (``/api/v1/applications/<uuid>`` and ``/api/v1/deployments/applications/<uuid>``).
  Anything else raises :class:`ForbiddenCall` before a process or socket is opened. Coolify's
  deploy, start, restart and stop endpoints are GETs too, which is why the check is a path
  allowlist and not a method check.
* **Credentials stay on the backend (R2, SR-1).** The phone never receives a GitHub or Coolify
  token, the token file path, or the Coolify base URL. Responses are built from allowlisted fields.
* **Allowlists.** Only configured repos and apps can be read, so a device token can't turn the
  backend's ``gh`` login into a general GitHub reader.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import ssl
import stat
import subprocess
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

from .config import Finding

_log = logging.getLogger("hq_connector")

REPO_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$")
APP_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,63}$")
COOLIFY_UUID_RE = re.compile(r"^[A-Za-z0-9]{6,64}$")
SHA_RE = re.compile(r"^[0-9a-f]{7,40}$")
ENV_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
PR_URL_RE = re.compile(r"https://github\.com/([A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99})/pull/(\d{1,7})\b")

DIFF_LINES = 200  # AC-51: the first 200 lines of the diff
MAX_DIFF_BYTES = 512 * 1024  # read at most this much of `gh pr diff`
MAX_FILES = 300
GH_TIMEOUT_S = 20.0
HTTP_TIMEOUT_S = 10.0
CACHE_TTL_S = 30.0
MAX_TEXT = 400

# The ONLY gh invocations the connector may make (R6). The list is closed on purpose.
GH_ALLOWED: frozenset[tuple[str, str]] = frozenset({("pr", "view"), ("pr", "diff"), ("pr", "list")})
PR_VIEW_FIELDS = ("number,title,url,state,isDraft,author,headRefOid,headRefName,baseRefName,"
                  "reviewDecision,additions,deletions,changedFiles,mergeable,statusCheckRollup,files,updatedAt")
PR_LIST_FIELDS = "number,title,url,isDraft,author,headRefOid,reviewDecision,updatedAt"

# The ONLY Coolify paths the connector may read (R6). Deploy/start/restart/stop are GETs in
# Coolify's API: a method check alone would let them through.
COOLIFY_PATHS = (
    re.compile(r"^/api/v1/applications/[A-Za-z0-9]{6,64}$"),
    re.compile(r"^/api/v1/deployments/applications/[A-Za-z0-9]{6,64}$"),
)


class ForbiddenCall(Exception):
    """An integration call outside the read-only allowlist (a bug, never a user error)."""


class IntegrationError(Exception):
    def __init__(self, code: str, status: int = 502):
        super().__init__(code)
        self.code = code
        self.status = status


# ---- settings ------------------------------------------------------------------------------------

@dataclass(frozen=True)
class DeployApp:
    name: str
    uuid: str
    environment: str


@dataclass(frozen=True)
class IntegrationSettings:
    github_enabled: bool = False
    repos: tuple[str, ...] = ()
    gh_path: str = "gh"
    deploy_enabled: bool = False
    deploy_provider: str = "coolify"
    base_url: str = ""
    token_file: str = ""
    apps: tuple[DeployApp, ...] = ()
    findings: tuple[Finding, ...] = field(default=())

    def app(self, name: str) -> Optional[DeployApp]:
        return next((a for a in self.apps if a.name == name), None)

    def repo_allowed(self, repo: str) -> bool:
        return repo.lower() in {r.lower() for r in self.repos}


def _sect(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def load_integrations(cfg: Optional[dict] = None) -> IntegrationSettings:
    """Parse ``hq.integrations``. Problems turn the affected integration OFF (with a finding);
    they never stop the connector itself."""
    if cfg is None:
        from .config import root_config
        cfg = root_config()
    section = _sect(_sect(cfg.get("hq")).get("integrations"))
    findings: list[Finding] = []

    gh = _sect(section.get("github"))
    github_enabled = gh.get("enabled") is True
    repos: list[str] = []
    for r in gh.get("repos") or []:
        if isinstance(r, str) and REPO_RE.match(r.strip()) and ".." not in r:
            repos.append(r.strip())
        else:
            findings.append(Finding("warn", "github_repo_invalid", f"hq.integrations.github.repos: {str(r)[:80]!r} is not owner/name; ignored."))
    gh_path = str(gh.get("gh_path") or "gh")
    if github_enabled and not repos:
        findings.append(Finding("warn", "github_no_repos", "hq.integrations.github is enabled with no repos; it stays off."))
        github_enabled = False
    if github_enabled and not _which(gh_path):
        findings.append(Finding("warn", "github_gh_missing", f"hq.integrations.github: `{gh_path}` is not on PATH; it stays off."))
        github_enabled = False

    dep = _sect(section.get("deploy"))
    deploy_enabled = dep.get("enabled") is True
    provider = str(dep.get("provider") or "coolify")
    base_url = str(dep.get("base_url") or "").strip().rstrip("/")
    token_file = str(dep.get("token_file") or "").strip()
    apps: list[DeployApp] = []
    for name, spec in _sect(dep.get("apps")).items():
        spec = _sect(spec)
        uuid, env = str(spec.get("uuid") or ""), str(spec.get("environment") or "production")
        if APP_NAME_RE.match(str(name)) and COOLIFY_UUID_RE.match(uuid) and ENV_RE.match(env):
            apps.append(DeployApp(str(name), uuid, env))
        else:
            findings.append(Finding("warn", "deploy_app_invalid", f"hq.integrations.deploy.apps.{str(name)[:40]}: needs a name, uuid and environment; ignored."))
    if deploy_enabled:
        problem = None
        if provider != "coolify":
            problem = f"provider {provider!r} is not supported (coolify only)"
        elif not _https_origin(base_url):
            problem = "base_url must be an https origin"
        elif not apps:
            problem = "no apps are configured"
        else:
            problem = token_file_problem(token_file)
        if problem:
            findings.append(Finding("warn", "deploy_disabled", f"hq.integrations.deploy: {problem}; it stays off."))
            deploy_enabled = False
    return IntegrationSettings(
        github_enabled=github_enabled, repos=tuple(repos), gh_path=gh_path, deploy_enabled=deploy_enabled,
        deploy_provider=provider, base_url=base_url, token_file=token_file, apps=tuple(apps),
        findings=tuple(findings))


def _which(path: str) -> Optional[str]:
    return shutil.which(path)


def _https_origin(url: str) -> bool:
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    return parts.scheme == "https" and bool(parts.hostname) and not parts.username and parts.path in ("", "/") \
        and not parts.query and not parts.fragment


def token_file_problem(path: str) -> Optional[str]:
    """The Coolify token lives in a file owned by this user, mode 0600 or stricter, never in
    config.yaml. Returns a reason, or None when it is usable. The token itself is never read here."""
    if not path:
        return "token_file is not set (the token must not go in config.yaml)"
    p = Path(os.path.expanduser(path))
    try:
        st = p.stat()
    except OSError:
        return "token_file does not exist"
    if not stat.S_ISREG(st.st_mode):
        return "token_file is not a regular file"
    if st.st_mode & 0o077:
        return "token_file must be mode 0600 (no group or other access)"
    if hasattr(os, "getuid") and st.st_uid != os.getuid():
        return "token_file is not owned by the user running Hermes"
    return None


def public_summary(s: IntegrationSettings) -> dict:
    """What ``/capabilities`` may say about integrations: on/off, repo and app names. No URL, no
    token, no file path."""
    return {
        "github": {"enabled": s.github_enabled, "repos": list(s.repos) if s.github_enabled else []},
        "deploy": {"enabled": s.deploy_enabled, "provider": s.deploy_provider if s.deploy_enabled else None,
                   "apps": [{"name": a.name, "environment": a.environment} for a in s.apps] if s.deploy_enabled else []},
        "read_only": True,
    }


# ---- small TTL cache ------------------------------------------------------------------------------

class _Cache:
    def __init__(self, ttl: float = CACHE_TTL_S, clock: Callable[[], float] = time.monotonic):
        self.ttl, self.clock = ttl, clock
        self._data: dict[Any, tuple[float, Any]] = {}
        self._lock = threading.Lock()

    def get(self, key, loader: Callable[[], Any]):
        now = self.clock()
        with self._lock:
            hit = self._data.get(key)
            if hit and now - hit[0] < self.ttl:
                return hit[1]
        value = loader()
        with self._lock:
            self._data[key] = (now, value)
            if len(self._data) > 256:
                self._data.pop(next(iter(self._data)))
        return value

    def clear(self) -> None:
        with self._lock:
            self._data.clear()


cache = _Cache()


# ---- GitHub through the backend's own gh ------------------------------------------------------

Runner = Callable[[list[str], float, int], tuple[int, bytes]]


def _run(argv: list[str], timeout: float, max_bytes: int) -> tuple[int, bytes]:
    """Run gh with no shell and no stdin; keep at most ``max_bytes`` of stdout."""
    env = {k: v for k, v in os.environ.items() if k in (
        "HOME", "PATH", "LANG", "LC_ALL", "XDG_CONFIG_HOME", "GH_CONFIG_DIR", "GH_HOST", "GH_TOKEN",
        "GITHUB_TOKEN", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTPS_PROXY", "NO_PROXY")}
    env.update({"GH_PROMPT_DISABLED": "1", "GH_NO_UPDATE_NOTIFIER": "1", "NO_COLOR": "1", "GH_PAGER": "cat",
                "PAGER": "cat"})
    try:
        proc = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              timeout=timeout, env=env, check=False)
    except subprocess.TimeoutExpired:
        raise IntegrationError("github_timeout", 504)
    except OSError:
        raise IntegrationError("github_unavailable", 503)
    return proc.returncode, proc.stdout[:max_bytes]


def gh_argv(gh_path: str, args: list[str]) -> list[str]:
    """Build a gh argv, refusing anything but the read-only shapes in ``GH_ALLOWED`` (R6)."""
    if len(args) < 2 or (args[0], args[1]) not in GH_ALLOWED:
        raise ForbiddenCall(f"gh {' '.join(args[:2])} is not a read-only call")
    for a in args:
        if not isinstance(a, str) or "\n" in a or "\x00" in a:
            raise ForbiddenCall("bad gh argument")
    return [gh_path, *args]


def _clip(value: Any, n: int = MAX_TEXT) -> str:
    return value[:n] if isinstance(value, str) else ""


def _checks(rollup: Any) -> dict:
    """Summarise ``statusCheckRollup`` (CheckRun + StatusContext) into counts plus a short list."""
    items, counts = [], {"passed": 0, "failed": 0, "pending": 0, "skipped": 0}
    for c in rollup if isinstance(rollup, list) else []:
        if not isinstance(c, dict):
            continue
        name = _clip(c.get("name") or c.get("context"), 120)
        if c.get("__typename") == "StatusContext" or "state" in c and "conclusion" not in c:
            st = str(c.get("state") or "").upper()
            outcome = {"SUCCESS": "passed", "FAILURE": "failed", "ERROR": "failed"}.get(st, "pending")
        else:
            status, concl = str(c.get("status") or "").upper(), str(c.get("conclusion") or "").upper()
            if status and status != "COMPLETED":
                outcome = "pending"
            elif concl in ("SUCCESS", "NEUTRAL"):
                outcome = "passed"
            elif concl in ("SKIPPED", "STALE"):
                outcome = "skipped"
            elif concl:
                outcome = "failed"
            else:
                outcome = "pending"
        counts[outcome] += 1
        if len(items) < 50:
            items.append({"name": name, "outcome": outcome})
    state = "failed" if counts["failed"] else "pending" if counts["pending"] else "passed" if counts["passed"] else "none"
    return {"state": state, **counts, "items": items}


class GitHubReader:
    def __init__(self, settings: IntegrationSettings, runner: Optional[Runner] = None):
        self.s = settings
        self._runner = runner

    def runner(self, argv: list[str], timeout: float, max_bytes: int) -> tuple[int, bytes]:
        return (self._runner or _run)(argv, timeout, max_bytes)  # module-level _run: patchable in tests

    def _check(self, repo: str, number: Optional[int] = None) -> None:
        if not self.s.github_enabled:
            raise IntegrationError("github_disabled", 404)
        if not isinstance(repo, str) or not REPO_RE.match(repo) or not self.s.repo_allowed(repo):
            raise IntegrationError("repo_not_allowed", 404)
        if number is not None and not (isinstance(number, int) and 0 < number < 10_000_000):
            raise IntegrationError("bad_pr_number", 422)

    def _gh_json(self, args: list[str]) -> Any:
        code, out = self.runner(gh_argv(self.s.gh_path, args), GH_TIMEOUT_S, 4 * 1024 * 1024)
        if code != 0:
            raise IntegrationError("github_error", 502)
        try:
            return json.loads(out.decode("utf-8", "replace") or "null")
        except ValueError:
            raise IntegrationError("github_error", 502)

    def list_prs(self, repo: str, *, limit: int = 30) -> list[dict]:
        self._check(repo)
        limit = max(1, min(int(limit), 50))

        def load():
            data = self._gh_json(["pr", "list", "-R", repo, "--state", "open", "--limit", str(limit),
                                  "--json", PR_LIST_FIELDS])
            return [_pr_row(repo, p) for p in data if isinstance(p, dict)] if isinstance(data, list) else []
        return cache.get(("prs", repo.lower(), limit), load)

    def head_sha(self, repo: str, number: int) -> str:
        """The PR's current head, never cached: checked when a merge is approved (SR-11)."""
        self._check(repo, number)
        data = self._gh_json(["pr", "view", str(number), "-R", repo, "--json", "headRefOid,state"])
        head = data.get("headRefOid") if isinstance(data, dict) else None
        if not isinstance(head, str) or not SHA_RE.match(head):
            raise IntegrationError("github_error", 502)
        return head

    def pr(self, repo: str, number: int, *, with_diff: bool = True) -> dict:
        self._check(repo, number)

        def load():
            data = self._gh_json(["pr", "view", str(number), "-R", repo, "--json", PR_VIEW_FIELDS])
            if not isinstance(data, dict):
                raise IntegrationError("github_error", 502)
            files = [f for f in data.get("files") or [] if isinstance(f, dict)]
            detail = _pr_row(repo, data) | {
                "state": _clip(data.get("state"), 20), "base": _clip(data.get("baseRefName"), 200),
                "head": _clip(data.get("headRefName"), 200), "mergeable": _clip(data.get("mergeable"), 20),
                "checks": _checks(data.get("statusCheckRollup")),
                "diff_stat": {"additions": int(data.get("additions") or 0), "deletions": int(data.get("deletions") or 0),
                              "changed_files": int(data.get("changedFiles") or 0)},
                "files": [{"path": _clip(f.get("path"), 300), "additions": int(f.get("additions") or 0),
                           "deletions": int(f.get("deletions") or 0)} for f in files[:MAX_FILES]],
                "files_truncated": len(files) > MAX_FILES,
            }
            if with_diff:
                detail["diff"] = self._diff(repo, number)
            return detail
        return cache.get(("pr", repo.lower(), number, with_diff), load)

    def _diff(self, repo: str, number: int) -> dict:
        code, out = self.runner(gh_argv(self.s.gh_path, ["pr", "diff", str(number), "-R", repo, "--color", "never"]),
                                GH_TIMEOUT_S, MAX_DIFF_BYTES)
        if code != 0:
            return {"lines": [], "shown": 0, "truncated": False, "error": "diff_unavailable"}
        text = out.decode("utf-8", "replace")
        lines = text.split("\n")
        if lines and lines[-1] == "":
            lines.pop()
        shown = [ln[:1000] for ln in lines[:DIFF_LINES]]
        return {"lines": shown, "shown": len(shown), "truncated": len(lines) > DIFF_LINES or len(out) >= MAX_DIFF_BYTES,
                "full_url": f"https://github.com/{repo}/pull/{number}/files"}


def _pr_row(repo: str, p: dict) -> dict:
    author = p.get("author") if isinstance(p.get("author"), dict) else {}
    head = p.get("headRefOid")
    return {"repo": repo, "number": int(p.get("number") or 0), "title": _clip(p.get("title")),
            "url": f"https://github.com/{repo}/pull/{int(p.get('number') or 0)}",
            "draft": bool(p.get("isDraft")), "author": _clip(author.get("login"), 100),
            "head_sha": head if isinstance(head, str) and SHA_RE.match(head) else "",
            "review_state": _clip(p.get("reviewDecision"), 40) or "NONE", "updated_at": _clip(p.get("updatedAt"), 40)}


# ---- deploy status (Coolify, read-only) -----------------------------------------------------

HttpGet = Callable[[str, dict, float], tuple[int, bytes]]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Security B-1: never follow a 3xx. urllib's default handler replays ``Authorization: Bearer``
    to any Location (a write path such as Coolify's deploy trigger, another host, or https -> http). With
    this handler a 3xx surfaces as ``HTTPError`` and ``DeployReader`` maps it to ``deploy_error``."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        return None


def _http_get(url: str, headers: dict, timeout: float) -> tuple[int, bytes]:
    req = urllib.request.Request(url, headers=headers, method="GET")
    ctx = ssl.create_default_context()
    opener = urllib.request.build_opener(_NoRedirect, urllib.request.HTTPSHandler(context=ctx))
    try:
        with opener.open(req, timeout=timeout) as resp:  # noqa: S310 - https enforced, redirects refused
            return resp.status, resp.read(1024 * 1024)
    except urllib.error.HTTPError as exc:
        return exc.code, b""
    except (urllib.error.URLError, OSError, TimeoutError):
        raise IntegrationError("deploy_unreachable", 502)


def coolify_url(base_url: str, path: str) -> str:
    """Refuse every path outside ``COOLIFY_PATHS`` (R6) before any socket opens."""
    if not any(p.match(path) for p in COOLIFY_PATHS):
        raise ForbiddenCall(f"Coolify path {path!r} is not a read-only status call")
    return base_url.rstrip("/") + path


def _read_token(path: str) -> str:
    problem = token_file_problem(path)
    if problem:
        raise IntegrationError("deploy_misconfigured", 503)
    token = Path(os.path.expanduser(path)).read_text(encoding="utf-8").strip()
    if not token or any(c.isspace() for c in token):
        raise IntegrationError("deploy_misconfigured", 503)
    return token


_COOLIFY_STATUS = re.compile(r"^[a-z_]+(:[a-z_]+)?$")


class DeployReader:
    def __init__(self, settings: IntegrationSettings, http_get: Optional[HttpGet] = None):
        self.s = settings
        self._http_get = http_get

    def http_get(self, url: str, headers: dict, timeout: float) -> tuple[int, bytes]:
        return (self._http_get or _http_get)(url, headers, timeout)

    def _get(self, path: str, query: str = "") -> Any:
        url = coolify_url(self.s.base_url, path) + (f"?{query}" if query else "")
        headers = {"Authorization": "Bearer " + _read_token(self.s.token_file), "Accept": "application/json"}
        status, body = self.http_get(url, headers, HTTP_TIMEOUT_S)
        if status in (401, 403):
            raise IntegrationError("deploy_unauthorized", 502)
        if status == 404:
            raise IntegrationError("deploy_app_unknown", 502)
        if status != 200:
            raise IntegrationError("deploy_error", 502)
        try:
            return json.loads(body.decode("utf-8", "replace") or "null")
        except ValueError:
            raise IntegrationError("deploy_error", 502)

    def _app(self, name: str) -> DeployApp:
        if not self.s.deploy_enabled:
            raise IntegrationError("deploy_disabled", 404)
        app = self.s.app(name) if isinstance(name, str) else None
        if app is None:
            raise IntegrationError("app_not_allowed", 404)
        return app

    def status(self, name: str, *, deployments: int = 5) -> dict:
        app = self._app(name)

        def load():
            data = self._get(f"/api/v1/applications/{app.uuid}")
            data = data if isinstance(data, dict) else {}
            raw = str(data.get("status") or "")
            state, _, health = (raw if _COOLIFY_STATUS.match(raw) else "unknown").partition(":")
            sha = data.get("git_commit_sha")
            out = {"app": app.name, "environment": app.environment, "provider": "coolify",
                   "state": state or "unknown", "health": health or None,
                   "commit": sha if isinstance(sha, str) and SHA_RE.match(sha) else None,
                   "branch": _clip(data.get("git_branch"), 100) or None, "deployments": []}
            try:
                rows = self._get(f"/api/v1/deployments/applications/{app.uuid}", f"skip=0&take={int(deployments)}")
            except IntegrationError:
                rows = None
            if isinstance(rows, dict):  # some Coolify versions wrap the list
                rows = rows.get("deployments")
            for d in rows if isinstance(rows, list) else []:
                if isinstance(d, dict) and len(out["deployments"]) < deployments:
                    c = d.get("commit") or d.get("git_commit_sha")
                    out["deployments"].append({
                        "status": _clip(d.get("status"), 40) or "unknown",
                        "commit": c if isinstance(c, str) and SHA_RE.match(c) else None,
                        "created_at": _clip(d.get("created_at"), 40) or None,
                        "finished_at": _clip(d.get("finished_at") or d.get("updated_at"), 40) or None,
                    })
            return out
        return cache.get(("deploy", app.name, deployments), load)

    def list(self) -> list[dict]:
        if not self.s.deploy_enabled:
            raise IntegrationError("deploy_disabled", 404)
        out = []
        for a in self.s.apps:
            try:
                out.append(self.status(a.name, deployments=1))
            except IntegrationError as exc:
                out.append({"app": a.name, "environment": a.environment, "provider": "coolify", "error": exc.code})
        return out


def find_pr_links(text: str) -> list[tuple[str, int]]:
    """``(owner/name, number)`` for every GitHub PR URL in ``text``, in order, deduplicated."""
    seen: list[tuple[str, int]] = []
    for m in PR_URL_RE.finditer(text or ""):
        key = (m.group(1), int(m.group(2)))
        if key not in seen:
            seen.append(key)
    return seen
