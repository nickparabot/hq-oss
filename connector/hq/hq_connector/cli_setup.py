"""``hermes hq setup``: configure a bring-your-own Hermes for the HQ app (BYO kit, step 2).

    hermes hq setup --host HOST [--dashboard-url URL] [--profiles all|a,b] [--upstream ADDR]
                    [--edge-dir DIR] [--apply]

Dry-run by default: prints, per config file, the keys it would set and their new values. It never
prints an existing value (any key might hold a secret); an existing value is described only as
``unset``, ``already set`` or ``differs``. One exception: the HOST of an existing
``dashboard.public_url`` is printed on the site-block line, because it goes into that file (the
``Host`` Caddy sends upstream). ``normalise_origin`` has already refused userinfo, path and query,
and ``DASHBOARD_HOST_RE`` a non-hostname, so it carries no credential. A dry-run writes no config
or edge file; Hermes core may still append to its own logs. Bytecode: run by install.sh (which
exports ``PYTHONDONTWRITEBYTECODE``) a dry-run writes none. Run directly as ``hermes hq setup``,
Hermes has already imported this package, and may have written its ``__pycache__``, before setup
starts; only modules first imported during the dry-run are covered (``sys.dont_write_bytecode``).
For no bytecode at all, run ``PYTHONDONTWRITEBYTECODE=1 hermes hq setup ...``. ``--apply`` makes
the changes:

- a timestamped backup (``config.yaml.bak-hq-<UTC>``, mode 0600) of every config.yaml it changes;
- root config: ``hq.public_origin``, ``hq.deployment: selfhosted`` (BYO-5; ``managed`` is kept:
  never loosened), ``hq.require_confirmation: true`` (BYO-6), ``voice.client_direct: false``,
  ``dashboard.public_url`` only if unset, ``plugins.enabled += hq`` (and out of
  ``plugins.disabled``);
- every profile config: ``voice.client_direct: false`` (BYO-2: the self-check needs it everywhere);
  ``plugins.enabled += hq`` only for the profiles chosen with ``--profiles``;
- the edge config for Caddy in ``--edge-dir`` (default: the current directory):
  ``00-hq-allowlist.caddy`` copied byte for byte from the kit (BYO-13, sha256 printed), and ``hq-<host>.caddy``, the site
  block. Nothing is installed into the proxy and nothing is reloaded.

Writes go through Hermes' own config API (``require_readable_config_before_write`` +
``atomic_config_write``: comment-preserving, refuses to clobber an unreadable file, never deletes
keys). Output names keys and new values only, never an existing value (BYO-11; the one exception
is the dashboard host above). Setup never pairs a phone and never prints a pairing code: pairing is a human act at a real
terminal (Security C-1/C-3, BYO-12), so the printed next steps end by telling the operator to do it.
Running it again with the same flags changes nothing and writes no new backups.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional, TextIO
from urllib.parse import urlsplit

from .config import _is_loopback_host, hermes_version, normalise_origin
from .constants import HERMES_RANGE, PLUGIN_NAME
from .store import hermes_root

ALLOWLIST_NAME = "00-hq-allowlist.caddy"
DEFAULT_UPSTREAM = "127.0.0.1:9119"
HOST_RE = re.compile(r"^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
_PROFILE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
# The Host Caddy sends upstream, as the last `import hq_allowlist` argument (Anton N3): a DNS name or
# IPv4 address with an optional port, lower case, nothing a Caddyfile could read as syntax
# (no space, brace, quote, newline or bracket). Checked with fullmatch; IPv6 literals are refused.
_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
DASHBOARD_HOST_RE = re.compile(rf"(?P<name>{_LABEL}(?:\.{_LABEL})*)(?::(?P<port>[0-9]{{1,5}}))?")
_UPSTREAM_RE = re.compile(r"^[A-Za-z0-9.\-]{1,253}:\d{1,5}$|^\[[0-9A-Fa-f:.]+\]:\d{1,5}$")
_PLUGIN_DIR = Path(__file__).resolve().parent.parent
PAIR_LAST_LINE = "run `hermes hq pair` yourself at a real terminal"


class SetupError(Exception):
    """A plain-language refusal; nothing has been written when it is raised."""


def setup(sub) -> None:
    p = sub.add_parser(
        "setup", help="Configure this Hermes for the HQ app (dry-run; --apply to write)",
        description="Configure a self-hosted Hermes for the HQ app. Dry-run unless --apply. Never pairs.")
    p.add_argument("--host", required=True, help="The HQ hostname the app connects to, e.g. hq.example.com")
    p.add_argument("--dashboard-url", dest="dashboard_url", default=None,
                   help="dashboard.public_url if it is unset (default: https://<host>)")
    p.add_argument("--profiles", default="all",
                   help="Profiles to enable the hq plugin in: all (default), none, or a,b,c. "
                        "voice.client_direct is set to false in every profile regardless")
    p.add_argument("--upstream", default=DEFAULT_UPSTREAM,
                   help=f"Address Caddy dials for the dashboard (default {DEFAULT_UPSTREAM})")
    p.add_argument("--edge-dir", dest="edge_dir", default=".",
                   help="Directory the Caddy files are written to (default: current directory)")
    p.add_argument("--apply", action="store_true", help="Write the changes (default: dry-run, writes nothing)")


# ---- plan --------------------------------------------------------------------------------------

@dataclass
class Change:
    key: str
    new: Any
    state: str  # "unset" | "differs" | "already" | "kept"
    note: str = ""

    @property
    def pending(self) -> bool:
        return self.state in ("unset", "differs")


@dataclass
class FilePlan:
    label: str
    path: Path
    exists: bool
    data: dict
    changes: list[Change] = field(default_factory=list)

    @property
    def pending(self) -> bool:
        return any(c.pending for c in self.changes)


def _get(cfg: dict, dotted: str) -> tuple[bool, Any]:
    cur: Any = cfg
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return False, None
        cur = cur[part]
    return True, cur


def _same(a: Any, b: Any) -> bool:
    return a == b and isinstance(a, bool) is isinstance(b, bool)


def _set(plan: FilePlan, dotted: str, value: Any, note: str = "") -> None:
    present, current = _get(plan.data, dotted)
    state = "unset" if not present else ("already" if _same(current, value) else "differs")
    plan.changes.append(Change(dotted, value, state, note))
    if state == "already":
        return
    parts = dotted.split(".")
    cur = plan.data
    for part in parts[:-1]:
        nxt = cur.get(part)
        if not isinstance(nxt, dict):
            nxt = {}
            cur[part] = nxt
        cur = nxt
    cur[parts[-1]] = value


def _enable_plugin(plan: FilePlan) -> None:
    plugins = plan.data.get("plugins")
    if plugins is not None and not isinstance(plugins, dict):
        raise SetupError(f"{plan.label}: `plugins` is not a mapping; fix it by hand, then re-run.")
    plugins = plugins if isinstance(plugins, dict) else {}
    enabled = plugins.get("enabled")
    enabled = list(enabled) if isinstance(enabled, list) else []
    disabled = plugins.get("disabled")
    disabled = list(disabled) if isinstance(disabled, list) else None
    on = PLUGIN_NAME in enabled
    off = bool(disabled) and PLUGIN_NAME in disabled
    if on and not off:
        plan.changes.append(Change("plugins.enabled", f"+= {PLUGIN_NAME}", "already"))
        return
    if not on:
        enabled.append(PLUGIN_NAME)
        plan.changes.append(Change("plugins.enabled", f"+= {PLUGIN_NAME}", "unset"))
    if off and disabled is not None:
        disabled = [p for p in disabled if p != PLUGIN_NAME]
        plan.changes.append(Change("plugins.disabled", f"-= {PLUGIN_NAME}", "differs"))
    plugins["enabled"] = enabled
    if disabled is not None:
        plugins["disabled"] = disabled
    plan.data["plugins"] = plugins


def _read(path: Path) -> tuple[bool, dict]:
    # Hermes' raw reader for write-back round trips: side-effect free (the write-time guard,
    # require_readable_config_before_write, saves a copy of a broken file, which a dry-run must not do).
    from hermes_cli.config import read_user_config_raw
    exists = path.is_file()
    try:
        if exists:
            from utils import fast_safe_load
            with open(path, encoding="utf-8-sig") as f:
                loaded = fast_safe_load(f)
            if loaded is not None and not isinstance(loaded, dict):
                raise ValueError("top level is not a mapping")
        data = read_user_config_raw(path) if exists else {}
    except Exception:
        # The Hermes error text can quote the offending YAML line, which may hold a secret.
        raise SetupError(f"{path} cannot be read or parsed. Fix it (or restore a backup), then re-run. "
                         "Nothing was changed.") from None
    return exists, dict(data)


def _homes(root: Path) -> list[tuple[str, Path]]:
    out = [("(root)", root)]
    pdir = root / "profiles"
    if pdir.is_dir():
        for child in sorted(pdir.iterdir()):
            if child.is_dir() and not child.name.startswith(".") and (child / "config.yaml").is_file():
                out.append((child.name, child))
    return out


def _chosen_profiles(raw: str, names: list[str]) -> list[str]:
    raw = (raw or "").strip().lower()
    if raw in ("", "all"):
        return list(names)
    if raw == "none":
        return []
    wanted = [p.strip() for p in raw.split(",") if p.strip()]
    bad = [p for p in wanted if not _PROFILE_RE.match(p)]
    if bad:
        raise SetupError("--profiles has invalid names: " + ", ".join(bad))
    unknown = [p for p in wanted if p not in names]
    if unknown:
        raise SetupError("--profiles names profiles that do not exist (or have no config.yaml): "
                         + ", ".join(unknown) + ". Known: " + (", ".join(names) or "none"))
    return wanted


@dataclass
class Plan:
    host: str
    origin: str
    dashboard_host: str
    upstream: str
    files: list[FilePlan]
    edge_dir: Path
    allowlist: bytes
    site: bytes
    notes: list[str]


def _validate_host(raw: str) -> str:
    host = (raw or "").strip().lower().rstrip(".")
    if not HOST_RE.match(host):
        raise SetupError("--host must be a plain public hostname such as hq.example.com "
                         "(no scheme, port, path or IP address).")
    return host


def validate_dashboard_host(netloc: str) -> str:
    """``netloc`` if it is safe as a Caddyfile argument (N3); SetupError otherwise. Never echoes it."""
    m = DASHBOARD_HOST_RE.fullmatch(netloc or "")
    port = m.group("port") if m else None
    if m is None or len(m.group("name")) > 253 or (port is not None and not 1 <= int(port) <= 65535):
        raise SetupError("the dashboard hostname (from dashboard.public_url or --dashboard-url) is not a plain "
                         "hostname: use letters, digits, dots and hyphens, with an optional :port (no spaces, "
                         "braces, brackets or IPv6 literals). Fix it, then re-run. Nothing was changed.")
    return netloc


def allowlist_source() -> Path:
    """The kit's allowlist: ``<plugin>/edge/`` (placed by install.sh) or the repo's dev-backend copy."""
    for cand in (_PLUGIN_DIR / "edge" / ALLOWLIST_NAME,
                 _PLUGIN_DIR.parent.parent / "dev-backend" / ALLOWLIST_NAME):
        if cand.is_file():
            return cand
    raise SetupError(f"cannot find {ALLOWLIST_NAME} next to the connector. Re-run connector/install.sh "
                     "from a full checkout of the HQ repo.")


def site_block(host: str, upstream: str, dashboard_host: str) -> bytes:
    validate_dashboard_host(dashboard_host)  # never emit a Caddyfile argument that is not a hostname
    return (
        f"# {host}: HQ app hostname, written by `hermes hq setup`. Install it unmodified next to\n"
        f"# {ALLOWLIST_NAME} (which must load first) and reload Caddy.\n"
        "# Default-deny: only the routes the app uses are proxied; everything else is a bare 404.\n"
        "# Never add basic_auth, extra routes or log_credentials here.\n"
        "\n"
        f"{host} {{\n"
        f"\timport hq_log hq-{host}-access.log\n"
        "\timport hq_headers\n"
        f"\timport hq_allowlist {upstream} {dashboard_host}\n"
        "}\n"
    ).encode("utf-8")


def build_plan(args) -> Plan:
    from hermes_cli.plugins_manifest import version_satisfies
    version = hermes_version()
    if version == "unknown" or not version_satisfies(HERMES_RANGE, version):
        raise SetupError(f"this Hermes is version {version}; the HQ connector supports Hermes {HERMES_RANGE} "
                         "only. Install a Hermes release in that range, then re-run. Nothing was changed.")
    host = _validate_host(args.host)
    origin = f"https://{host}"
    upstream = (args.upstream or "").strip()
    if not _UPSTREAM_RE.match(upstream):
        raise SetupError("--upstream must be host:port, e.g. 127.0.0.1:9119.")
    dash_arg = None
    if args.dashboard_url:
        dash_arg = normalise_origin(args.dashboard_url)
        if dash_arg is None or _is_loopback_host(urlsplit(dash_arg).hostname or ""):
            raise SetupError("--dashboard-url must be an https origin that is not a loopback host, "
                             "e.g. https://dash.example.com.")

    root = hermes_root()
    homes = _homes(root)
    chosen = set(_chosen_profiles(args.profiles, [n for n, _ in homes[1:]]))
    notes: list[str] = []
    files: list[FilePlan] = []
    dashboard_origin = dash_arg or origin
    for label, home in homes:
        path = home / "config.yaml"
        exists, data = _read(path)
        fp = FilePlan(label, path, exists, data)
        if label == "(root)":
            _set(fp, "hq.public_origin", origin)
            present, dep = _get(data, "hq.deployment")
            if present and str(dep).strip().lower() == "managed":
                fp.changes.append(Change("hq.deployment", "managed", "kept",
                                         "managed is never loosened; left as is"))
            else:
                _set(fp, "hq.deployment", "selfhosted")  # BYO-5
            _set(fp, "hq.require_confirmation", True)
            _set(fp, "voice.client_direct", False)
            present, pub = _get(data, "dashboard.public_url")
            pub = str(pub or "").strip() if present else ""
            if pub:
                norm = normalise_origin(pub)
                if norm is None or _is_loopback_host(urlsplit(norm).hostname or ""):
                    raise SetupError(
                        "dashboard.public_url is set but is not a usable https origin (or is a loopback "
                        "host). Fix it first, e.g. `hermes config set dashboard.public_url "
                        "https://dash.example.com`, then re-run. Nothing was changed.")
                fp.changes.append(Change("dashboard.public_url", "(existing value)", "kept",
                                         "already set; left as is" + (
                                             " (--dashboard-url ignored)" if dash_arg and dash_arg != norm else "")))
                dashboard_origin = norm
            else:
                dashboard_origin = dash_arg or origin
                _set(fp, "dashboard.public_url", dashboard_origin)
            if os.environ.get("HERMES_DASHBOARD_PUBLIC_URL", "").strip():
                notes.append("HERMES_DASHBOARD_PUBLIC_URL is set in the environment and overrides "
                             "dashboard.public_url; make sure it is the same origin.")
            _enable_plugin(fp)
        else:
            _set(fp, "voice.client_direct", False)
            if label in chosen:
                _enable_plugin(fp)
        if label != "(root)" and label in chosen and not (home / "plugins" / PLUGIN_NAME).is_dir():
            notes.append(f"profile {label} has no plugins/{PLUGIN_NAME} copy; re-run connector/install.sh "
                         "so the profile can load it.")
        files.append(fp)

    dashboard_host = validate_dashboard_host(urlsplit(dashboard_origin).netloc)
    allowlist = allowlist_source().read_bytes()
    return Plan(host=host, origin=origin, dashboard_host=dashboard_host, upstream=upstream, files=files,
                edge_dir=Path(args.edge_dir).expanduser().resolve(), allowlist=allowlist,
                site=site_block(host, upstream, dashboard_host), notes=notes)


# ---- output ------------------------------------------------------------------------------------

def _fmt(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value)


def _describe(c: Change) -> str:
    new = _fmt(c.new)
    if c.key.startswith("plugins.") and c.pending:
        line = f"{c.key} {new}"
    elif c.state == "unset":
        line = f"{c.key}: unset -> {new}"
    elif c.state == "differs":
        line = f"{c.key}: (current value differs) -> {new}"
    elif c.state == "already":
        line = f"{c.key}: already {new}"
    elif c.key == "dashboard.public_url":
        line = f"{c.key}: already set"
    else:
        line = f"{c.key}: {new}"
    return line + (f"  ({c.note})" if c.note else "")


def _stamp() -> str:
    return time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())


def _backup(path: Path, stamp: str) -> Path:
    dst = path.with_name(f"{path.name}.bak-hq-{stamp}")
    n = 1
    while dst.exists():
        dst = path.with_name(f"{path.name}.bak-hq-{stamp}.{n}")
        n += 1
    shutil.copy2(path, dst)
    os.chmod(dst, 0o600)
    return dst


def _edge_files(plan: Plan) -> list[tuple[Path, bytes]]:
    return [(plan.edge_dir / ALLOWLIST_NAME, plan.allowlist),
            (plan.edge_dir / f"hq-{plan.host}.caddy", plan.site)]


def _edge_state(path: Path, body: bytes) -> str:
    if not path.exists():
        return "new"
    try:
        return "already" if path.read_bytes() == body else "differs"
    except OSError:
        return "differs"


def _apply(plan: Plan, out: TextIO) -> None:
    from hermes_cli.config import atomic_config_write
    stamp = _stamp()
    for fp in plan.files:
        if not fp.pending:
            continue
        if fp.exists:
            bak = _backup(fp.path, stamp)
            print(f"  backup: {bak}", file=out)
        try:
            atomic_config_write(fp.path, fp.data)
        except Exception:
            raise SetupError(f"could not write {fp.path}; it was not changed. Earlier files in this run "
                             "were written (backups listed above).") from None
        if not fp.exists:
            os.chmod(fp.path, 0o600)
        print(f"  wrote:  {fp.path}", file=out)
    plan.edge_dir.mkdir(parents=True, exist_ok=True)
    for path, body in _edge_files(plan):
        state = _edge_state(path, body)
        if state == "already":
            continue
        if state == "differs":
            print(f"  backup: {_backup(path, stamp)}", file=out)
        tmp = path.with_name(f".{path.name}.hq-tmp")
        tmp.write_bytes(body)
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
        print(f"  wrote:  {path}", file=out)


def _next_steps(plan: Plan, out: TextIO) -> None:
    edge = plan.edge_dir.resolve()
    site = f"hq-{plan.host}.caddy"
    steps = [
        f"DNS: point an A (and AAAA, if this server has IPv6) record for {plan.host} at this server.",
        "Caddy (the only proxy supported for now): copy both files, unmodified, into a directory your "
        "Caddyfile imports, with the allowlist loading first, then validate and reload:\n"
        f"       sudo install -m 0644 {edge / ALLOWLIST_NAME} {edge / site} /etc/caddy/sites.d/\n"
        "       # the Caddyfile needs:  import /etc/caddy/sites.d/*.caddy\n"
        "       sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile\n"
        "       sudo systemctl reload caddy",
        "Restart the Hermes dashboard so it loads the connector (systemd: restart your dashboard "
        "unit; Docker: docker restart <container>).",
        f"Check it on this server: hermes hq doctor   then   hermes hq doctor --edge {plan.origin}\n"
        "       Pairing stays locked until that edge check passes here (it is recorded for 7 days).\n"
        "       Then once from another machine, for the open-port rows: the same command, or\n"
        f"       python3 edge_probe.py {plan.origin}   (connector/hq/hq_connector/edge_probe.py, stdlib only)",
        "Push notifications (optional): hermes hq relay enrol",
        "Pair your phone. Never from an agent, a script, cron or a shared terminal pane: the QR code "
        "and the manual code are one-time secrets.\n"
        f"       Finally, {PAIR_LAST_LINE}",
    ]
    print("\nNext steps (setup does not do these for you):", file=out)
    for i, s in enumerate(steps, 1):
        print(f"  {i}. {s}", file=out)


def handle(args, out: TextIO) -> int:
    # N6: a dry-run writes no bytecode for anything imported from here on. Hermes imported this
    # package (and may have cached it) before we run, so a direct `hermes hq setup` can still leave
    # __pycache__; install.sh exports PYTHONDONTWRITEBYTECODE, which covers everything.
    import sys
    saved = sys.dont_write_bytecode
    if not args.apply:
        sys.dont_write_bytecode = True
    try:
        return _handle(args, out)
    finally:
        sys.dont_write_bytecode = saved


def _handle(args, out: TextIO) -> int:
    try:
        plan = build_plan(args)
    except SetupError as exc:
        print(f"hq setup: {exc}", file=out)
        return 2
    mode = "APPLY" if args.apply else "DRY-RUN (nothing is written; re-run with --apply)"
    print(f"hq setup for {plan.origin}: {mode}", file=out)
    print(f"Hermes home: {hermes_root()}", file=out)
    for fp in plan.files:
        what = "changes" if fp.pending else "no changes"
        print(f"\n{fp.label}: {fp.path}{'' if fp.exists else ' (new file)'}: {what}", file=out)
        for c in fp.changes:
            print(f"  {'*' if c.pending else ' '} {_describe(c)}", file=out)
    print(f"\nEdge (Caddy) files in {plan.edge_dir.resolve()}:", file=out)
    sha = hashlib.sha256(plan.allowlist).hexdigest()
    for path, body in _edge_files(plan):
        state = {"new": "new file", "already": "already up to date", "differs": "replaced (backup kept)"}[
            _edge_state(path, body)]
        # The one existing-config value setup prints (BYO-11 exception, see the module docstring).
        extra = f", sha256 {sha}, byte-identical to the kit" if path.name == ALLOWLIST_NAME else (
            f", proxies to {plan.upstream} with Host {plan.dashboard_host}")
        print(f"  {path.name}: {state}{extra}", file=out)
    for n in plan.notes:
        print(f"\nNote: {n}", file=out)
    if args.apply:
        print("", file=out)
        try:
            _apply(plan, out)
        except SetupError as exc:
            print(f"hq setup: {exc}", file=out)
            return 1
        print("Applied.", file=out)
    _next_steps(plan, out)
    return 0
