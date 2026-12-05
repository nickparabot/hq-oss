"""BYO host checks (security/deliverables/2026-11-03-hq-byo-baseline.md, sections 1.2-1.3).

MUST checks (fail closed, level ``error``) that need only the filesystem run in
``config.config_findings`` under ``hq.deployment: selfhosted``, so start-up, ``doctor`` and
``pair`` all refuse on them:

- BYO-9   no dev-token plugin (``plugins/hq-a1-devtoken``, its ``plugins.enabled`` entry, the
          ``hq-a1`` state dir).
- BYO-10  modes and owners: ``<root>/hq`` 0700 and its state files 0600, owned by this uid; every
          ``plugins/hq`` tree (root and each profile) and the dirs above it not group/other
          writable (group-write allowed only for this user's private group), owned by this uid
          or root, and free of symlinks.

The pairing gates (``pair``, ``devices confirm``) also apply under ``selfhosted`` only:

- BYO-12  stdin and stdout must be terminals, and not inside a Kanban worker.
- BYO-14  a passing ``doctor --edge`` for the current ``hq.public_origin``, connector version and
          allowlist, less than 7 days old (``<root>/hq/edge-check.json``, 0600).

SHOULD checks (``warn``, exit 0) run in ``hermes hq doctor``: BYO-S3..S7, S9, S10, plus plugin
enablement per profile and the dashboard bind. BYO-13 (``doctor --edge-file``) compares an
installed allowlist with the kit's.

Nothing here prints a config value (BYO-11): key names, booleans, counts, modes and hashes only.
"""
from __future__ import annotations

import hashlib
import ipaddress
import json
import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Optional

from .config import Finding, _is_loopback_host, profile_configs, root_config
from .constants import CONFIRM_WINDOW_S, CONNECTOR_VERSION, PLUGIN_NAME
from .store import hermes_root

DEVTOKEN_PLUGIN = "hq-a1-devtoken"
DEVTOKEN_STATE = "hq-a1"
EDGE_RECORD = "edge-check.json"
EDGE_RECORD_MAX_AGE_S = 7 * 24 * 3600
STATE_FILES = ("hq.db", "hq.db-wal", "hq.db-shm", "audit.log", "relay.json", EDGE_RECORD)
CADDY_VERIFIED = (2, 11, 2)
RELAY_KEY_MAX_AGE_S = 365 * 24 * 3600
DEVICE_IDLE_S = 30 * 24 * 3600
MAX_ACTIVE_DEVICES = 5
_PRIV_GROUPS = ("docker", "sudo", "wheel", "adm", "admin", "root", "lxd", "libvirt")


# ---- BYO-9 / BYO-10 (MUST, start-up) -------------------------------------------------------------

def _homes(root: Path) -> list[tuple[str, Path]]:
    out = [("(root)", root)]
    pdir = root / "profiles"
    if pdir.is_dir():
        for child in sorted(pdir.iterdir()):
            if child.is_dir() and not child.name.startswith("."):
                out.append((child.name, child))
    return out


def _enabled(cfg: dict) -> list[str]:
    plugins = cfg.get("plugins")
    enabled = plugins.get("enabled") if isinstance(plugins, dict) else None
    return [str(p) for p in enabled] if isinstance(enabled, list) else []


def devtoken_findings(root: Optional[Path] = None, cfg: Optional[dict] = None,
                      profiles: Optional[dict[str, dict]] = None) -> list[Finding]:
    """BYO-9: the A1 dev-token provider mints tokens without pairing (C-3). It must not exist here."""
    root = root or hermes_root()
    cfg = root_config() if cfg is None else cfg
    profiles = profile_configs() if profiles is None else profiles
    where: list[str] = []
    for label, home in _homes(root):
        if os.path.lexists(home / "plugins" / DEVTOKEN_PLUGIN):
            where.append(f"{label}: plugins/{DEVTOKEN_PLUGIN}")
    for label, c in [("(root)", cfg), *profiles.items()]:
        if DEVTOKEN_PLUGIN in _enabled(c):
            where.append(f"{label}: plugins.enabled lists {DEVTOKEN_PLUGIN}")
    if os.path.lexists(root / DEVTOKEN_STATE):
        where.append(f"(root): {DEVTOKEN_STATE}/ state directory")
    if not where:
        return []
    return [Finding("error", "devtoken_present",
                    "the HQ development token plugin is installed, which issues tokens without pairing: "
                    + "; ".join(where) + f". Remove plugins/{DEVTOKEN_PLUGIN}, its plugins.enabled entry and "
                    f"{DEVTOKEN_STATE}/; connector/install.sh never copies it (BYO-9).")]


def _owner_ok(st: os.stat_result, uid: int, *, root_ok: bool) -> bool:
    return st.st_uid == uid or (root_ok and st.st_uid == 0)


def mode_findings(root: Optional[Path] = None, uid: Optional[int] = None) -> list[Finding]:
    """BYO-10. A missing path is not a finding (nothing to protect yet); an unreadable one is."""
    root = root or hermes_root()
    uid = os.geteuid() if uid is None else uid
    state: list[str] = []
    data = root / "hq"
    try:
        st = os.lstat(data)
    except FileNotFoundError:
        st = None
    except OSError:
        state.append("hq/ (cannot stat)")
        st = None
    if st is not None:
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            state.append("hq/ is not a plain directory")
        else:
            if st.st_mode & 0o077:
                state.append(f"hq/ is {stat.S_IMODE(st.st_mode):04o}, want 0700")
            if not _owner_ok(st, uid, root_ok=False):
                state.append("hq/ is owned by another user")
            for name in STATE_FILES:
                p = data / name
                try:
                    fst = os.lstat(p)
                except FileNotFoundError:
                    continue
                except OSError:
                    state.append(f"hq/{name} (cannot stat)")
                    continue
                if stat.S_ISLNK(fst.st_mode):
                    state.append(f"hq/{name} is a symlink")
                    continue
                if fst.st_mode & 0o077:
                    state.append(f"hq/{name} is {stat.S_IMODE(fst.st_mode):04o}, want 0600")
                if not _owner_ok(fst, uid, root_ok=False):
                    state.append(f"hq/{name} is owned by another user")
    plugin: list[str] = []
    for label, home in _homes(root):
        plugin += [f"{label}: {m}" for m in _plugin_tree_problems(home, uid)]
    out: list[Finding] = []
    if state:
        out.append(Finding("error", "state_modes",
                           "HQ state is readable or owned by someone else: " + "; ".join(state)
                           + ". Fix with `chmod 700 <HERMES_HOME>/hq && chmod 600 <HERMES_HOME>/hq/*` as the "
                           "user that runs Hermes (BYO-10)."))
    if plugin:
        out.append(Finding("error", "plugin_modes",
                           "someone other than you could replace the HQ plugin (and so the phone auth "
                           "provider): " + "; ".join(plugin[:10]) + ("; ..." if len(plugin) > 10 else "")
                           + ". Re-run connector/install.sh, or `chmod -R go-w` the paths named (BYO-10)."))
    return out


def _plugin_tree_problems(home: Path, uid: int) -> list[str]:
    top = home / "plugins" / PLUGIN_NAME
    if not os.path.lexists(top):
        return []
    problems: list[str] = []
    # The directories above it: whoever can write them can swap the plugin directory itself.
    # Group-writable is fine there only for this user's private group (umask 002 setups).
    for p in (home, home / "plugins"):
        try:
            st = os.lstat(p)
        except OSError:
            continue
        if _writable_by_others(st, uid) and not (st.st_mode & stat.S_ISVTX):
            problems.append(f"{_rel(home, p)} is group/other writable")
        if not _owner_ok(st, uid, root_ok=True):
            problems.append(f"{_rel(home, p)} is owned by another user")
    try:
        st = os.lstat(top)
    except OSError:
        return problems + [f"plugins/{PLUGIN_NAME} (cannot stat)"]
    if stat.S_ISLNK(st.st_mode):
        return problems + [f"plugins/{PLUGIN_NAME} is a symlink (install.sh copies it)"]
    for dirpath, dirnames, filenames in os.walk(top, followlinks=False):
        for name in [*dirnames, *filenames, ""]:
            p = Path(dirpath) / name if name else Path(dirpath)
            try:
                fst = os.lstat(p)
            except OSError:
                problems.append(f"{_rel(home, p)} (cannot stat)")
                continue
            if stat.S_ISLNK(fst.st_mode):
                problems.append(f"{_rel(home, p)} is a symlink")
                continue
            if _writable_by_others(fst, uid):
                problems.append(f"{_rel(home, p)} is group/other writable")
            if not _owner_ok(fst, uid, root_ok=True):
                problems.append(f"{_rel(home, p)} is owned by another user")
    return problems


def _writable_by_others(st: os.stat_result, uid: int) -> bool:
    """World-writable, or group-writable for a group other than this user's private one. Under
    umask 002 Python itself writes ``__pycache__`` 0775 into the plugin dir; with a user-private
    group (named like the user, no other members) that grants nobody else anything."""
    return bool(st.st_mode & 0o002 or (st.st_mode & 0o020 and not _private_group(st.st_gid, uid)))


def _private_group(gid: int, uid: int) -> bool:
    """True for a user-private group: named like the user, no other members."""
    try:
        import grp
        import pwd
        g = grp.getgrgid(gid)
        name = pwd.getpwuid(uid).pw_name
    except (ImportError, KeyError, OSError):
        return False
    return g.gr_name == name and all(m == name for m in g.gr_mem)


def _rel(home: Path, p: Path) -> str:
    try:
        r = p.relative_to(home)
        return str(r) if str(r) != "." else "HERMES_HOME"
    except ValueError:
        return str(p)


def startup_findings(root: Optional[Path] = None, cfg: Optional[dict] = None,
                     profiles: Optional[dict[str, dict]] = None) -> list[Finding]:
    """The filesystem MUSTs that start-up enforces under selfhosted (BYO-9, BYO-10)."""
    return devtoken_findings(root, cfg, profiles) + mode_findings(root)


# ---- BYO-12: a human at a real terminal ----------------------------------------------------------

def _isatty(stream: Any) -> bool:
    try:
        return bool(stream.isatty())
    except Exception:
        return False


def terminal_refusal(command: str, *, stdin: Any = None, stdout: Any = None,
                     env: Optional[Mapping[str, str]] = None) -> Optional[str]:
    """None when a human could be at a real terminal, else the refusal (BYO-12).

    Stops ordinary scripts and agent tools. It does not stop a program running as this user that
    opens a pseudo-terminal; the guide says so (baseline 3.2 item 5)."""
    environ: Mapping[str, str] = os.environ if env is None else env
    if (environ.get("HERMES_KANBAN_TASK") or "").strip():
        return (f"`hermes hq {command}` refuses to run inside a Kanban worker. Pairing is done by you, at your own "
                "terminal (BYO-12).")
    if not (_isatty(sys.stdin if stdin is None else stdin) and _isatty(sys.stdout if stdout is None else stdout)):
        return (f"`hermes hq {command}` needs a real terminal for input and output (not a pipe, a script or an "
                "agent's tool). Run it yourself, e.g. over `ssh -t` (BYO-12).")
    return None


# ---- BYO-13: installed allowlist byte-identical --------------------------------------------------

def kit_allowlist_sha() -> str:
    from .cli_setup import SetupError, allowlist_source
    try:
        return hashlib.sha256(allowlist_source().read_bytes()).hexdigest()
    except (SetupError, OSError):
        return "unknown"


def edge_file_findings(path: str) -> list[Finding]:
    want = kit_allowlist_sha()
    try:
        got = hashlib.sha256(Path(path).expanduser().read_bytes()).hexdigest()
    except OSError:
        return [Finding("error", "edge_file_unreadable",
                        "the --edge-file cannot be read; give the path of the installed 00-hq-allowlist.caddy "
                        "(BYO-13).")]
    if want == "unknown":
        return [Finding("error", "edge_file_unverifiable",
                        "the kit's own allowlist is missing next to the connector, so the installed one can't be "
                        "compared. Re-run connector/install.sh (BYO-13).")]
    if got != want:
        return [Finding("error", "edge_file_modified",
                        f"the installed allowlist (sha256 {got[:16]}...) is not the kit's (sha256 {want[:16]}...). "
                        "An edited allowlist is an unreviewed security change: replace it with the file "
                        "`hermes hq setup` wrote and reload Caddy (BYO-13).")]
    return [Finding("ok", "edge_file_identical", f"the installed allowlist is byte-identical to the kit's (sha256 "
                    f"{want[:16]}...) (BYO-13).")]


# ---- BYO-14: the edge-check pass record ----------------------------------------------------------

def record_path() -> Path:
    return hermes_root() / "hq" / EDGE_RECORD


def write_record(report, *, origin_matches: bool, now: Optional[float] = None) -> Path:
    """Write ``edge-check.json`` (0600 in the 0700 hq dir). Origin, versions, timestamp and the
    pass/fail/skip of each E-row id: no responses, no headers, no IPs."""
    path = record_path()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    data = {
        "origin": report.origin,
        "connector_version": CONNECTOR_VERSION,
        "allowlist_sha256": kit_allowlist_sha(),
        "checked_at": int(now if now is not None else time.time()),
        "passed": bool(report.passed and origin_matches),
        "origin_matches_config": bool(origin_matches),
        "outside_ran": bool(report.outside_ran),
        "probe_mode": report.probe_mode,  # N4: dns | dns_loopback | connect_to | connect_to_loopback
        "rows": {r.id: r.status for r in report.rows},
    }
    tmp = path.with_name(f".{path.name}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2, sort_keys=True)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return path


def probe_mode_warning(mode: Any, public_origin: str) -> Optional[str]:
    """The WARN for a pass that did not come from a DNS run to a non-loopback address (Anton N4).
    Such a pass still unlocks pairing (the baseline's self-attested design); this only says so."""
    if mode == "dns":
        return None
    how = {"dns_loopback": "the hostname resolved to a loopback address on this host",
           "connect_to": "it ran with --connect-to, which bypasses DNS",
           "connect_to_loopback": "it ran with --connect-to a loopback address"}.get(
        mode, "the record does not say how the edge was reached (older connector)")
    return (f"the edge check that unlocked pairing did not go through the public edge: {how}, so it tested "
            "what this host sees, not necessarily what the internet reaches. Re-run `hermes hq doctor --edge "
            f"{public_origin}` without --connect-to, with DNS pointing at the public address, and once from "
            "another machine.")


def edge_gate(public_origin: str, *, now: Optional[float] = None) -> tuple[Optional[str], list[tuple[str, str]]]:
    """``(refusal or None, [(code, warning)])`` for ``hermes hq pair`` under selfhosted (BYO-14).
    Fail closed: an unreadable or malformed record refuses."""
    fix = f"Run `hermes hq doctor --edge {public_origin}` on this host first (and once from outside)."
    path = record_path()
    try:
        st = os.lstat(path)
        if stat.S_ISLNK(st.st_mode) or st.st_mode & 0o077 or st.st_uid != os.geteuid():
            return f"the edge-check record {path.name} has unsafe permissions. {fix}", []
        rec = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(rec, dict):
            raise ValueError
    except FileNotFoundError:
        return f"no passing edge check is recorded yet: pairing stays locked until it passes (BYO-14). {fix}", []
    except (OSError, ValueError):
        return f"the edge-check record {path.name} cannot be read. {fix}", []
    now = time.time() if now is None else now
    rows = rec.get("rows") if isinstance(rec.get("rows"), dict) else {}
    if rec.get("origin") != public_origin:
        return f"the last edge check was for a different hostname than hq.public_origin. {fix}", []
    if rec.get("connector_version") != CONNECTOR_VERSION or rec.get("allowlist_sha256") != kit_allowlist_sha():
        return f"the connector or its allowlist changed since the last edge check. {fix}", []
    checked = rec.get("checked_at")
    if not isinstance(checked, int) or checked > now + 300:
        return f"the edge-check record has no valid time. {fix}", []
    if now - checked > EDGE_RECORD_MAX_AGE_S:
        return f"the last edge check is more than 7 days old. {fix}", []
    core = [f"E-{i}" for i in range(1, 34)]
    if rec.get("passed") is not True or any(rows.get(r) != "pass" for r in core):
        return f"the last edge check did not pass. {fix}", []
    if any(rows.get(f"E-{i}") == "fail" for i in (34, 35, 36)):
        return f"the last edge check found ports open from outside (E-34..E-36). {fix}", []
    warnings: list[tuple[str, str]] = []
    mode_warn = probe_mode_warning(rec.get("probe_mode"), public_origin)
    if mode_warn:
        warnings.append(("edge_probe_mode", mode_warn))
    if any(rows.get(f"E-{i}") != "pass" for i in (34, 35, 36)):
        warnings.append(("edge_outside_not_run", "the outside-only edge rows (E-34..E-36) have not been run from another machine yet; "
                        "run `hermes hq doctor --edge` from outside once to check the ports (BYO-14)."))
    return None, warnings


# ---- SHOULD checks (doctor) ----------------------------------------------------------------------

def _listening(port: int) -> list[str]:
    """Local addresses listening on TCP ``port`` (from /proc/net/tcp{,6}); [] where unavailable."""
    out: list[str] = []
    for fname, v6 in (("/proc/net/tcp", False), ("/proc/net/tcp6", True)):
        try:
            with open(fname, encoding="ascii") as f:
                lines = f.read().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            if len(parts) < 4 or parts[3] != "0A":  # LISTEN
                continue
            addr_hex, port_hex = parts[1].rsplit(":", 1)
            if int(port_hex, 16) != port:
                continue
            raw = bytes.fromhex(addr_hex)
            if v6:
                ip = str(ipaddress.IPv6Address(b"".join(raw[i:i + 4][::-1] for i in range(0, 16, 4))))
            else:
                ip = str(ipaddress.IPv4Address(raw[::-1]))
            out.append(ip)
    return out


def _public_bind(addrs: Iterable[str]) -> list[str]:
    bad = []
    for a in addrs:
        try:
            ip = ipaddress.ip_address(a)
        except ValueError:
            continue
        if ip.is_unspecified or not (ip.is_loopback or ip.is_private or ip.is_link_local):
            bad.append(a)
    return bad


def _api_server(cfg: dict) -> tuple[bool, str]:
    """(enabled, host) of Hermes' API server, read the way gateway/config_loader merges it."""
    block: dict = {}
    for src in ((cfg.get("gateway") or {}).get("platforms") if isinstance(cfg.get("gateway"), dict) else None,
                cfg.get("platforms"), cfg.get("gateway")):
        if isinstance(src, dict) and isinstance(src.get("api_server"), dict):
            block = {**src["api_server"], **block}
    extra = block.get("extra") if isinstance(block.get("extra"), dict) else {}
    enabled = block.get("enabled") is True or str(os.environ.get("API_SERVER_ENABLED", "")).lower() in (
        "1", "true", "yes") or bool(os.environ.get("API_SERVER_KEY"))
    host = str(block.get("host") or extra.get("host") or os.environ.get("API_SERVER_HOST") or "127.0.0.1")
    return enabled, host


def _caddy_version() -> Optional[tuple[int, ...]]:
    exe = shutil.which("caddy")
    if not exe:
        return None
    try:
        out = subprocess.run([exe, "version"], capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    m = re.search(r"v(\d+)\.(\d+)\.(\d+)", out)
    return tuple(int(x) for x in m.groups()) if m else None


def _ntp_synced() -> Optional[bool]:
    exe = shutil.which("timedatectl")
    if not exe:
        return None
    try:
        out = subprocess.run([exe, "show", "-p", "NTPSynchronized"], capture_output=True, text=True,
                             timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    if out.endswith("=yes"):
        return True
    if out.endswith("=no"):
        return False
    return None


def privileged_user() -> list[str]:
    """BYO-S4: why a paired phone would be root-equivalent here ([] when it isn't, as far as we can tell).
    Reads uid and groups only; never runs sudo."""
    why: list[str] = []
    if os.geteuid() == 0:
        why.append("Hermes runs as root")
    try:
        import grp
        names = {grp.getgrgid(g).gr_name for g in os.getgroups()}
    except (ImportError, KeyError, OSError):
        names = set()
    hit = sorted(n for n in names if n in _PRIV_GROUPS)
    if hit:
        why.append("this user is in the " + ", ".join(hit) + " group(s)")
    return why


def _tcp_answers(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, port), timeout=1):
            return True
    except OSError:
        return False


def should_findings(*, dashboard_port: int = 9119, cfg: Optional[dict] = None,
                    profiles: Optional[dict[str, dict]] = None, now: Optional[float] = None,
                    in_container: Optional[Callable[[], bool]] = None,
                    listening: Callable[[int], list[str]] = _listening,
                    tcp_answers: Callable[[str, int], bool] = _tcp_answers) -> list[Finding]:
    from .config import in_container as _in_container
    cfg = root_config() if cfg is None else cfg
    profiles = profile_configs() if profiles is None else profiles
    container = (in_container or _in_container)()
    out: list[Finding] = []

    # Plugin enabled per profile (informational: each profile you want on the phone needs it).
    off = [name for name, c in profiles.items() if PLUGIN_NAME not in _enabled(c)]
    if PLUGIN_NAME not in _enabled(cfg):
        out.append(Finding("warn", "plugin_not_enabled",
                           f"the {PLUGIN_NAME} plugin is not in the root config's plugins.enabled. Run "
                           "`hermes hq setup --host <hostname> --apply`."))
    if off:
        out.append(Finding("warn", "plugin_not_enabled_profiles",
                           f"the {PLUGIN_NAME} plugin is not enabled in profile(s): " + ", ".join(off)
                           + ". Those profiles won't appear in the app; `hermes hq setup --profiles ...` enables "
                           "them."))

    # Dashboard bind.
    bound = listening(dashboard_port)
    public = _public_bind(bound)
    if public:
        if container:
            out.append(Finding("warn", "dashboard_bind_container",
                               f"the dashboard listens on {', '.join(sorted(set(public)))}:{dashboard_port} inside a "
                               "container. That is normal here; what matters is the port publish: use "
                               f"127.0.0.1:{dashboard_port}:{dashboard_port}, not {dashboard_port}:{dashboard_port} "
                               "(Docker-published ports bypass ufw). Check from outside with `doctor --edge` "
                               "(E-34) (BYO-S2)."))
        else:
            out.append(Finding("warn", "dashboard_bind_public",
                               f"the dashboard listens on {', '.join(sorted(set(public)))}:{dashboard_port}. Bind "
                               "it to 127.0.0.1 so only Caddy reaches it, or make sure a firewall blocks the port "
                               "from the internet; check from outside with `doctor --edge` (E-34)."))

    # BYO-S3: API server exposed.
    enabled, host = _api_server(cfg)
    if enabled and not _is_loopback_host(host):
        out.append(Finding("warn", "api_server_exposed",
                           "Hermes' API server is enabled on a non-loopback address. That is a second, key-"
                           "authenticated full-power API; with HQ the box's hostname is public. Bind it to "
                           "127.0.0.1 (API_SERVER_HOST / platforms.api_server.host) unless you need it (BYO-S3)."))

    # BYO-S4: root-equivalent user.
    why = privileged_user()
    if why:
        out.append(Finding("warn", "privileged_user",
                           f"{'; '.join(why)}. A paired phone can do anything this user can: here that is "
                           "root-equivalent (BYO-S4)."))

    # BYO-S5: Caddy admin API on TCP.
    if tcp_answers("127.0.0.1", 2019):
        out.append(Finding("warn", "caddy_admin_tcp",
                           "something answers on 127.0.0.1:2019 (Caddy's admin API by default). Any local process "
                           "can rewrite your edge through it. Use `admin unix//run/caddy/admin.sock` in the "
                           "Caddyfile's global options (BYO-S5)."))

    # BYO-S6: Caddy version.
    ver = _caddy_version()
    if ver is not None and ver < CADDY_VERIFIED:
        out.append(Finding("warn", "caddy_old",
                           f"caddy {'.'.join(map(str, ver))} is older than {'.'.join(map(str, CADDY_VERIFIED))}, the "
                           "version the allowlist was verified on. `doctor --edge` is the real test (BYO-S6)."))

    # BYO-S7: clock.
    if _ntp_synced() is False:
        out.append(Finding("warn", "clock_not_synced",
                           "the system clock is not NTP-synchronised. Phone tokens live 60 s; a drifting clock "
                           "locks the phone out or widens the replay window. Enable NTP "
                           "(`timedatectl set-ntp true`) (BYO-S7)."))

    # Relay enrolment state and BYO-S9.
    out += _relay_findings(now)
    # BYO-S10: devices.
    out += _device_findings(now)
    return out


def _relay_findings(now: Optional[float]) -> list[Finding]:
    from .relay_client import credentials_path, load_credentials
    now = time.time() if now is None else now
    if not credentials_path().exists():
        return [Finding("info", "relay_not_enrolled",
                        "push notifications are not set up (optional): `hermes hq relay enrol`.")]
    try:
        creds = load_credentials()
    except (PermissionError, ValueError, OSError) as exc:
        kind = "has unsafe permissions" if isinstance(exc, PermissionError) else "cannot be read"
        return [Finding("error", "relay_credentials", f"the relay credential file {kind} (BYO-10). Fix its mode "
                        "(chmod 600) or re-enrol: `hermes hq relay leave` then `hermes hq relay enrol`.")]
    if creds is None:
        return [Finding("info", "relay_not_enrolled",
                        "push notifications are not set up (optional): `hermes hq relay enrol`.")]
    if creds.enrolled_at and now - creds.enrolled_at > RELAY_KEY_MAX_AGE_S:
        return [Finding("warn", "relay_key_old",
                        "the relay key is more than a year old: `hermes hq relay rotate` (BYO-S9).")]
    return [Finding("info", "relay_enrolled", "push notifications: enrolled with the relay.")]


def _device_findings(now: Optional[float]) -> list[Finding]:
    from .store import Store, data_dir
    if not (data_dir() / "hq.db").exists():
        return []
    now = time.time() if now is None else now
    try:
        devices = Store().list_devices()
    except Exception:
        return [Finding("warn", "devices_unreadable", "the device table could not be read.")]
    out: list[Finding] = []
    stale_pending = [d for d in devices if d.status == "pending" and now - d.created_at > CONFIRM_WINDOW_S]
    active = [d for d in devices if d.status == "active"]
    idle = [d for d in active if now - (d.last_seen or d.created_at) > DEVICE_IDLE_S]
    if stale_pending:
        out.append(Finding("warn", "devices_pending",
                           f"{len(stale_pending)} device(s) were never confirmed: `hermes hq devices` then "
                           "`hermes hq devices revoke <id>` (BYO-S10)."))
    if idle:
        out.append(Finding("warn", "devices_idle",
                           f"{len(idle)} active device(s) unused for 30 days: revoke the ones you no longer use "
                           "(BYO-S10)."))
    if len(active) > MAX_ACTIVE_DEVICES:
        out.append(Finding("warn", "devices_many",
                           f"{len(active)} active devices (more than {MAX_ACTIVE_DEVICES}): each one has full "
                           "operator access; revoke any you don't recognise (BYO-S10)."))
    return out
