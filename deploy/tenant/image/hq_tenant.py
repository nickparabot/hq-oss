#!/usr/bin/env python3
"""Managed-tenant boot and seeding for the HQ tenant image (deploy/tenant/Dockerfile).

Runs inside the tenant container. Two entry points:

  hq_tenant.py boot        cont-init hook 03-hq-tenant, as container-root, on EVERY start, after
                           Hermes's own 01-hermes-setup and 02-reconcile-profiles. It:
                             1. refuses to start (exit 1; S6_BEHAVIOUR_IF_STAGE2_FAILS=2 then stops
                                the container) on an unsafe environment: missing or bad
                                HQ_TENANT_HOST, any *_ALLOW_ALL_USERS, dashboard basic auth;
                             2. installs the baked connector (/opt/hq/connector/hq) into the root
                                home and every profile, replacing whatever is there, so an image
                                upgrade upgrades the connector;
                             3. enforces the managed keys (MANAGED below) in the root config.yaml
                                and every profile's config.yaml;
                             4. fixes ownership and modes (.env 0600, hq/ 0700).
  hq_tenant.py seed-team   as the hermes user (docker exec -u hermes), once per tenant: creates the
                           team's profiles, SOULs, the salon working tree, demo data and routines.

R-TENANT-1 #7 and addendum 2 SR-28i are the source of every key below. Never put a secret in this
file or in anything it writes; model keys are read by Hermes from its environment / .env only.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from datetime import date, timedelta
from pathlib import Path

try:  # inside the image: Hermes's own YAML wrapper (ruamel round-trip)
    import hermes_yaml as yaml  # type: ignore
except ImportError:  # host tests
    import yaml  # type: ignore

HOME = Path(os.environ.get("HERMES_HOME", "/opt/data"))
CONNECTOR_SRC = Path(os.environ.get("HQ_CONNECTOR_SRC", "/opt/hq/connector/hq"))
TEAMS_DIR = Path(os.environ.get("HQ_TEAMS_DIR", "/opt/hq/teams"))
HOST_RE = re.compile(r"^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
TZ_RE = re.compile(r"^[A-Za-z_]+(/[A-Za-z0-9_+-]+){0,2}$")
MODEL_MODES = ("stub", "openrouter")
DISABLED_TOOLSETS = ("browser", "computer_use", "memory", "skills")
# Env names that must never be set (or truthy) on a managed tenant.
FORBIDDEN_ENV_RE = re.compile(r"^[A-Z0-9_]*ALLOW_ALL_USERS$")
BASIC_AUTH_ENV = ("HERMES_DASHBOARD_BASIC_AUTH_USERNAME", "HERMES_DASHBOARD_BASIC_AUTH_PASSWORD")
# Platform credentials that, if present, need a matching *_ALLOWED_USERS (SR-28i).
PLATFORM_TOKENS = {
    "TELEGRAM_BOT_TOKEN": "TELEGRAM_ALLOWED_USERS",
    "DISCORD_BOT_TOKEN": "DISCORD_ALLOWED_USERS",
    "SLACK_BOT_TOKEN": "SLACK_ALLOWED_USERS",
    "WHATSAPP_ENABLED": "WHATSAPP_ALLOWED_USERS",
    "SIGNAL_ACCOUNT": "SIGNAL_ALLOWED_USERS",
}


class Refuse(Exception):
    """An unsafe tenant configuration. The container must not start."""


# ---------------------------------------------------------------- environment checks

def _truthy(v: str | None) -> bool:
    return str(v or "").strip().lower() in {"1", "true", "yes", "on"}


def read_dotenv(path: Path) -> dict[str, str]:
    """KEY=VALUE lines of a Hermes .env. Values are only ever compared, never printed."""
    out: dict[str, str] = {}
    try:
        text = path.read_text()
    except FileNotFoundError:
        return out
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, _, v = line.partition("=")
        k = k.strip().removeprefix("export ").strip()
        out[k] = v.strip().strip('"').strip("'")
    return out


def check_env(env: dict[str, str], dotenv: dict[str, str]) -> dict:
    """Validate the tenant settings. Returns the settings dict or raises Refuse."""
    host = env.get("HQ_TENANT_HOST", "").strip().lower()
    if not HOST_RE.match(host):
        raise Refuse("HQ_TENANT_HOST is missing or not a plain DNS hostname")
    tz = env.get("HQ_TENANT_TZ", "Africa/Harare").strip()
    if not TZ_RE.match(tz):
        raise Refuse("HQ_TENANT_TZ is not an IANA zone name")
    mode = env.get("HQ_TENANT_MODEL_MODE", "stub").strip()
    if mode not in MODEL_MODES:
        raise Refuse(f"HQ_TENANT_MODEL_MODE must be one of {MODEL_MODES}")
    model = env.get("HQ_TENANT_MODEL", "").strip()
    if mode == "openrouter" and not re.match(r"^[a-z0-9][a-z0-9._-]*/[A-Za-z0-9._:-]+$", model):
        raise Refuse("HQ_TENANT_MODEL must be an OpenRouter model id (vendor/model) in openrouter mode")
    if mode == "openrouter" and not (env.get("OPENROUTER_API_KEY") or dotenv.get("OPENROUTER_API_KEY")):
        raise Refuse("openrouter mode without OPENROUTER_API_KEY in the environment or .env")
    for source, name in ((env, "environment"), (dotenv, ".env")):
        for k, v in source.items():
            if FORBIDDEN_ENV_RE.match(k) and _truthy(v):
                raise Refuse(f"{k} is set in the {name}: managed tenants never allow all users")
        for k in BASIC_AUTH_ENV:
            if source.get(k):
                raise Refuse(f"{k} is set in the {name}: no dashboard basic auth on a managed tenant")
    merged = {**dotenv, **env}
    for token, allow in PLATFORM_TOKENS.items():
        if merged.get(token) and not merged.get(allow, "").strip():
            raise Refuse(f"{token} is set but {allow} is empty: every chat platform needs an allowlist")
    stub_url = env.get("HQ_TENANT_STUB_URL", "http://stub-llm:8080/v1").strip()
    if not re.match(r"^http://[a-z0-9.-]+(:[0-9]{2,5})?/v1$", stub_url):
        raise Refuse("HQ_TENANT_STUB_URL must look like http://<service>:<port>/v1")
    return {"host": host, "tz": tz, "mode": mode, "model": model, "stub_url": stub_url}


# ---------------------------------------------------------------- managed config

def managed_patch(s: dict, *, root: bool) -> dict:
    """The keys this template owns. Anything else in config.yaml is left alone."""
    origin = f"https://{s['host']}"
    patch: dict = {
        "timezone": s["tz"],
        "voice": {"client_direct": False},
        "dashboard": {"public_url": origin},
        "hq": {"public_origin": origin, "deployment": "managed", "require_confirmation": True},
        # No Chromium on the test tenant (host limits; runc cannot keep its sandbox on, addendum 2 §2.3).
        # No memory and no skill writing: Legal R-6 (client data must never land in MEMORY.md, USER.md
        # or skill files, which persist and ride along with every prompt).
        "agent": {"disabled_toolsets": list(DISABLED_TOOLSETS)},
        "memory": {"memory_enabled": False, "user_profile_enabled": False},
        # Unknown DMs are dropped, never answered with pairing codes (gateway authz_mixin).
        "unauthorized_dm_behavior": "ignore",
    }
    if s["mode"] == "stub":
        patch["model"] = {"provider": "custom", "base_url": s["stub_url"], "api_key": "",
                          "default": "stub-model", "context_length": 131072}
    else:
        patch["model"] = {"provider": "openrouter", "default": s["model"]}
    if root:
        # One worker at a time: a kanban worker is a whole Hermes process (~150-250 MB).
        patch["kanban"] = {"dispatch_in_gateway": True, "max_in_progress": 1, "max_spawn": 1}
    return patch


def deep_set(cfg: dict, patch: dict) -> dict:
    for k, v in patch.items():
        if isinstance(v, dict):
            cur = cfg.get(k)
            if not isinstance(cur, dict):
                cur = {}
            cfg[k] = deep_set(cur, v)
        else:
            cfg[k] = v
    return cfg


def apply_config(path: Path, s: dict, *, root: bool) -> None:
    cfg: dict = {}
    if path.exists():
        loaded = yaml.safe_load(path.read_text())
        cfg = loaded if isinstance(loaded, dict) else {}
    deep_set(cfg, managed_patch(s, root=root))
    plugins: dict = cfg["plugins"] if isinstance(cfg.get("plugins"), dict) else {}
    enabled = [p for p in (plugins.get("enabled") or []) if isinstance(p, str)]
    if "hq" not in enabled:
        enabled.append("hq")
    plugins["enabled"] = enabled
    plugins["disabled"] = [p for p in (plugins.get("disabled") or []) if p != "hq"]
    cfg["plugins"] = plugins
    # Never carry a key in config.yaml on a managed tenant.
    model: dict = cfg["model"]
    if s["mode"] == "openrouter":
        model.pop("api_key", None)
        model.pop("base_url", None)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".yaml.hq-tmp")
    tmp.write_text(yaml.safe_dump(cfg, sort_keys=False))
    os.replace(tmp, path)


def homes(base: Path) -> list[tuple[Path, bool]]:
    """(home, is_root) for the root home and every profile home."""
    out = [(base, True)]
    prof = base / "profiles"
    if prof.is_dir():
        out += [(p, False) for p in sorted(prof.iterdir()) if p.is_dir() and not p.name.startswith(".")]
    return out


def install_connector(home: Path) -> None:
    dst = home / "plugins" / "hq"
    if dst.exists() or dst.is_symlink():
        if dst.is_symlink() or dst.is_file():
            dst.unlink()
        else:
            shutil.rmtree(dst)
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(CONNECTOR_SRC, dst, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))


def chown_tree(path: Path, uid: int, gid: int) -> None:
    if not path.exists():
        return
    os.chown(path, uid, gid, follow_symlinks=False)
    for root, dirs, files in os.walk(path):
        for n in dirs + files:
            os.chown(os.path.join(root, n), uid, gid, follow_symlinks=False)


def fix_modes(home: Path, uid: int, gid: int) -> None:
    env = home / ".env"
    if not env.exists():
        env.touch()
    os.chown(env, uid, gid)
    os.chmod(env, 0o600)
    hq = home / "hq"
    if hq.is_dir():
        os.chmod(hq, 0o700)


# Provider keys every profile's worker needs. Hermes v0.22.5 scopes secrets per profile: a secondary
# profile's managed/Kanban worker gets a scrubbed environ plus only that profile's .env and the
# administrator-managed scope (gateway/session_managed_worker.py _worker_env ->
# agent/secret_scope.py build_profile_secret_scope -> hermes_cli/managed_scope.py load_managed_env,
# /etc/hermes/.env). A key that lives only in the container environment therefore never reaches
# frontdesk/manager/books/marketing (prod 2026-11-01: "credential pool has no usable entries",
# ProviderNotConfiguredError, worker exit 1). Boot mirrors it into the managed scope: one root-owned
# file in the container layer (NOT on the /opt/data volume, so never in a backup), readable by the
# hermes group, not writable by the agent, rewritten from the container env on every start.
MANAGED_DIR = Path(os.environ.get("HQ_MANAGED_DIR", "/etc/hermes"))
MANAGED_KEYS = ("OPENROUTER_API_KEY",)


def write_managed_env(env: dict[str, str], mode: str, gid: int | None, managed: Path | None = None) -> list[str]:
    """Make <managed>/.env hold exactly MANAGED_KEYS from the container env (openrouter mode) and
    nothing else; remove it in stub mode. 0640 root:<hermes gid> from the first byte. Returns the key
    NAMES written. Never prints values."""
    managed = managed or MANAGED_DIR
    path = managed / ".env"
    want = {k: env[k] for k in MANAGED_KEYS if mode == "openrouter" and env.get(k)}
    if not want:
        path.unlink(missing_ok=True)
        return []
    # /etc/hermes already exists in the v0.22.5 image (0755 root, image-provenance.json); leave the
    # directory as it is and only own the .env file.
    managed.mkdir(mode=0o755, parents=True, exist_ok=True)
    tmp = managed / ".env.hq-tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write("".join(f"{k}={v}\n" for k, v in want.items()))
    if gid is not None:
        os.chown(tmp, 0, gid)
    os.chmod(tmp, 0o640)
    os.replace(tmp, path)
    return sorted(want)


def boot(env: dict[str, str] | None = None, base: Path = HOME) -> int:
    env = dict(os.environ if env is None else env)
    try:
        s = check_env(env, read_dotenv(base / ".env"))
    except Refuse as e:
        print(f"[03-hq-tenant] REFUSING to start: {e}", file=sys.stderr)
        return 1
    if os.geteuid() == 0:
        import pwd
        pw = pwd.getpwnam("hermes")
        uid, gid = pw.pw_uid, pw.pw_gid
    else:
        uid, gid = os.getuid(), os.getgid()
    for home, is_root in homes(base):
        install_connector(home)
        apply_config(home / "config.yaml", s, root=is_root)
        if os.geteuid() == 0:
            os.chown(home / "plugins", uid, gid)
            chown_tree(home / "plugins" / "hq", uid, gid)
            os.chown(home / "config.yaml", uid, gid)
            fix_modes(home, uid, gid)
    keys = write_managed_env(env, s["mode"], gid if os.geteuid() == 0 else None)
    print(f"[03-hq-tenant] managed config applied to {len(homes(base))} home(s); "
          f"host={s['host']} mode={s['mode']} tz={s['tz']} managed-env={keys}")
    return 0


# ---------------------------------------------------------------- team seeding (as hermes)

HERMES = os.environ.get("HQ_HERMES_BIN", "/opt/hermes/bin/hermes")


def run(args: list[str], **kw) -> subprocess.CompletedProcess:
    return subprocess.run(args, check=True, text=True, capture_output=True, **kw)


def next_monday(today: date) -> date:
    return today + timedelta(days=(7 - today.weekday()) % 7 or 7)


def strip_expectations(inbox: dict) -> dict:
    out = dict(inbox)
    out["_note"] = "SIMULATED inbound messages (scoring notes removed at install)."
    out["messages"] = [{k: v for k, v in m.items() if k != "test_expectation"} for m in inbox.get("messages", [])]
    return out


def shift_inbox(inbox: dict, weeks: int) -> dict:
    """Move every message `at` by whole weeks, the same shift generate_seed.py applies (README 8.3)."""
    if not weeks:
        return inbox
    for m in inbox.get("messages", []):
        at = str(m.get("at") or "")
        try:
            from datetime import datetime
            fmt = "%Y-%m-%dT%H:%M" if len(at) == 16 else "%Y-%m-%dT%H:%M:%S" if len(at) == 19 else "%Y-%m-%d"
            m["at"] = (datetime.strptime(at, fmt) + timedelta(weeks=weeks)).strftime(fmt)
        except ValueError:
            continue
    return inbox


# Legal R-1: the client record has no free-text column. generate_seed.py still writes `notes`, so the
# seeder drops it from the generated seed AND from live state, and refuses to install otherwise.
DROP_COLUMNS = {"customers.csv": ("notes",)}
FREE_TEXT_CLIENT_COLUMNS = ("notes", "note", "comments", "comment", "remarks", "description")
# Files that hold addresses (Legal R-2, README 8.2): never in seed/, only under state/private/.
PRIVATE_SEED_FILES = {"addresses.csv": "state/private/addresses.csv"}
# Live copies made once from seed/ (never clobbered on a re-seed unless --reset-state). A bundle that is
# not a salon declares its own map in seed/_meta.json `state_copies`; this stays the fallback for the
# bundles that never needed one (salon-v1.1 seeds byte-identically).
STATE_COPIES = {"bookings.csv": "state/bookings.csv", "customers.csv": "state/customers.csv",
                "kit.csv": "state/kit.csv", "stock.csv": "state/stock.csv",
                "supplier_quotes.csv": "state/supplier_quotes.csv",
                "transactions.csv": "state/ledger/transactions.csv", "expenses.csv": "state/ledger/expenses.csv"}
PROFILE_MARKER = ".hq-team-profile"     # profiles this seeder created; only those are ever deleted
DATA_RULES = Path(__file__).with_name("DATA_RULES.md")
PLACEHOLDER_RE = re.compile(r"\{\{[^}]*\}\}")


def bundle_state_copies(meta: dict) -> dict:
    """The bundle's live-file map: _meta.json `state_copies`, else the salon's STATE_COPIES.

    A team that is not a business keeps different live files (a household's bills, pantry, shopping
    list), so it declares the map in its own seed instead of hq_tenant.py learning every layout. Every
    destination must stay under state/, so a bundle can never write elsewhere in the tenant home.
    """
    extra = meta.get("state_copies")
    if extra is None:
        return dict(STATE_COPIES)
    if not isinstance(extra, dict) or not extra:
        raise SystemExit("_meta.json state_copies must be a non-empty map of seed file -> live path")
    out: dict[str, str] = {}
    for name, rel in extra.items():
        if not isinstance(name, str) or not isinstance(rel, str) or not name or not rel:
            raise SystemExit(f"bad state_copies entry {name!r}: {rel!r}")
        rel = rel.strip("/")
        if Path(rel).is_absolute() or ".." in Path(rel).parts or not rel.startswith("state/"):
            raise SystemExit(f"state_copies {name!r}: {rel!r} must be a relative path under state/")
        out[name] = rel
    return out


def substitute(text: str, team_name: str, owner_name: str, *, what: str) -> str:
    """Fill a bundle's placeholders and refuse to install anything still holding one.

    {{TEAM_NAME}} is the general spelling, {{SALON_NAME}} the older one (kept so salon bundles keep
    working), {{OWNER_NAME}} the person. A leftover placeholder used to reach the owner's screen
    silently - salon-v1.1 had that latent bug - so a miss is now a hard error that names it.
    """
    out = (text.replace("{{TEAM_NAME}}", team_name).replace("{{SALON_NAME}}", team_name)
                .replace("{{OWNER_NAME}}", owner_name))
    left = sorted(set(PLACEHOLDER_RE.findall(out)))
    if left:
        raise SystemExit(f"{what} still has unsubstituted placeholder(s) {left}: fix the bundle")
    return out


def drop_columns(path: Path, cols: tuple[str, ...]) -> None:
    import csv
    with path.open(newline="") as f:
        rows = list(csv.DictReader(f))
        f.seek(0)
        header = next(csv.reader(f), [])
    keep = [c for c in header if c not in cols]
    if keep == header:
        return
    with path.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=keep, extrasaction="ignore", lineterminator="\n")
        w.writeheader()
        w.writerows(rows)


def assert_no_free_text(path: Path) -> None:
    import csv
    with path.open(newline="") as f:
        header = next(csv.reader(f), [])
    bad = [c for c in header if c.strip().lower() in FREE_TEXT_CLIENT_COLUMNS]
    if bad:
        raise SystemExit(f"{path.name} has free-text client column(s) {bad} (Legal R-1)")


def agent_readme(text: str) -> str:
    """README sections 0-7 only. Section 8 on is Engineering notes, the seeded answers (9) and the
    success measures (11, which quote the Books answer key to the cent): agents never see those."""
    cut = re.search(r"^## 8\. ", text, flags=re.M)
    head = text[:cut.start()] if cut else text
    return head.rstrip() + ("\n\n(Sections 8 onward are for Muchiround Engineering and Product and are not "
                            "installed in the tenant.)\n")


def routine_enabled(r: dict, profile_json: dict) -> bool:
    """README 8.3: manager-safety-checkin exists only if the owner turned the safety share on.

    The flags come from the bundle's `seed_file` (salon.json for the salon, team.json for the
    household). A bundle with no such routine is unaffected, whatever the file holds."""
    if r.get("name") == "manager-safety-checkin":
        v = ((profile_json.get("safety") or {}).get("share_day_plan") or {})
        return bool(v.get("value") if isinstance(v, dict) else v)
    return True


def inbox_shift_weeks(src_inbox: dict, gen_inbox: dict, start: date, default_start: date | None) -> int:
    """How many weeks the seeder still has to move the inbox after generate_seed.py has run.

    The salon's generator leaves inbox.json as it ships, so the seeder moves its `at` dates to the
    install week. The starter bundle's generator already writes them against --start; moving them
    again would put every message a week late (IN01 would land on <start>+7, not <start>+0). Detect
    which happened by comparing the generated inbox with the bundle's own, so neither bundle is a
    special case and the salon's dates do not move.
    """
    first = lambda i: ((i.get("messages") or [{}])[0]).get("at")  # noqa: E731
    if first(src_inbox) and first(src_inbox) != first(gen_inbox):
        return 0
    return (start - default_start).days // 7 if default_start else 0


def seed_team(src: Path, team_name: str, owner_name: str, start: date, base: Path = HOME,
              create_profiles: bool = True, reset_state: bool = False) -> dict:
    """Seed (or RE-seed) a team bundle: profiles/<slug>/SOUL.md, routines.yaml, README.md, seed/.

    The bundle describes its own layout: `root` (the working tree under `base`), `seed_file` (the
    profile file with the DEMO flags), `cron_prefix` (the cron namespace) and, optionally,
    `data_rules: false`; seed/_meta.json carries `state_copies`. Every default is the salon's, so
    salon-v1.1 seeds exactly as it did before these keys existed.

    Re-running is safe: SOULs, README, routines and seed/ are replaced; live state/ files and
    everything the agents wrote are kept (reset_state=True replaces state/ from the new seed, for
    fictional data only). Profiles this seeder created earlier that the bundle no longer has are
    deleted with their cron jobs (v0 `stock`, README 8.1). A bundle must never carry an answer key.
    """
    if not (src / "routines.yaml").exists() or not (src / "profiles").is_dir():
        raise SystemExit(f"not a team bundle (routines.yaml + profiles/): {src}")
    if (src / "answer_key").exists():
        raise SystemExit("bundle contains answer_key/: agents must never see it; remove it first")
    if any(c in team_name for c in "{}\n") or any(c in owner_name for c in "{}\n"):
        raise SystemExit("team/owner names must be plain text")
    routines = yaml.safe_load((src / "routines.yaml").read_text()) or {}
    root = str(routines.get("root", "salon"))
    if not re.match(r"^[a-z][a-z0-9-]{1,63}$", root):
        raise SystemExit(f"routines.yaml root must be a plain directory name, not {root!r}")
    seed_file = str(routines.get("seed_file", "salon.json"))
    prefix = str(routines.get("cron_prefix", "salon"))
    if not re.match(r"^[a-z][a-z0-9-]{1,31}$", prefix):
        raise SystemExit(f"routines.yaml cron_prefix must be a plain name, not {prefix!r}")
    # _meta.json is read from the BUNDLE, before generate_seed.py rewrites it for --start: the seeded
    # week and the live-file map are the bundle's declaration, not a function of the install date.
    src_meta = (json.loads((src / "seed" / "_meta.json").read_text())
                if (src / "seed" / "_meta.json").exists() else {})
    state_copies = bundle_state_copies(src_meta)
    slugs = sorted(p.name for p in (src / "profiles").iterdir() if (p / "SOUL.md").exists())
    team = base / root
    created: list[str] = []
    # 1. demo data, regenerated for the install week, answer key and scoring notes never copied
    with tempfile.TemporaryDirectory() as td:
        work = Path(td) / "pack"
        shutil.copytree(src / "seed", work / "seed")
        try:
            default_start = date.fromisoformat(src_meta["upcoming_week_start"])
        except (KeyError, ValueError):
            default_start = None
        subprocess.run([sys.executable, str(work / "seed" / "generate_seed.py"), "--start", start.isoformat()],
                       check=True, capture_output=True, text=True)
        shutil.rmtree(work / "answer_key", ignore_errors=True)
        (work / "seed" / "generate_seed.py").unlink()
        inbox = json.loads((work / "seed" / "inbox.json").read_text())
        src_inbox = (json.loads((src / "seed" / "inbox.json").read_text())
                     if (src / "seed" / "inbox.json").exists() else {})
        weeks = inbox_shift_weeks(src_inbox, inbox, start, default_start)
        inbox = shift_inbox(strip_expectations(inbox), weeks)
        (work / "seed" / "inbox.json").write_text(json.dumps(inbox, indent=2) + "\n")
        for name, cols in DROP_COLUMNS.items():
            if (work / "seed" / name).exists():
                drop_columns(work / "seed" / name, cols)
                assert_no_free_text(work / "seed" / name)
        private = {name: (work / "seed" / name).read_bytes() for name in PRIVATE_SEED_FILES
                   if (work / "seed" / name).exists()}
        for name in private:
            (work / "seed" / name).unlink()
        if team.exists() and (team / "seed").exists():
            for p in (team / "seed").rglob("*"):
                if p.is_file():
                    p.chmod(0o644)
            (team / "seed").chmod(0o755)
            shutil.rmtree(team / "seed")
        if reset_state and (team / "state").exists():
            shutil.rmtree(team / "state")
        team.mkdir(parents=True, exist_ok=True)
        shutil.copytree(work / "seed", team / "seed")
    for d in ["state/ledger", "state/private", "inbox", "content", "briefs", "reports", "photos",
              "logs/retention", *[f"outbox/{s}" for s in slugs], *[f"logs/{s}" for s in slugs],
              *[f"state/{s}" for s in slugs]]:
        (team / d).mkdir(parents=True, exist_ok=True)
    (team / "state" / "private").chmod(0o700)
    for name, data in private.items():
        dst = team / PRIVATE_SEED_FILES[name]
        if not dst.exists():
            dst.write_bytes(data)
            dst.chmod(0o600)
    for name, rel in state_copies.items():
        if (team / "seed" / name).exists() and not (team / rel).exists():  # never clobber live state
            (team / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(team / "seed" / name, team / rel)
    for name, cols in DROP_COLUMNS.items():   # live state too (a v0 state file may still carry notes)
        rel = state_copies.get(name)
        live = team / rel if rel else None
        if live is not None and live.exists():
            drop_columns(live, cols)
            assert_no_free_text(live)
    readme = substitute(agent_readme((src / "README.md").read_text()), team_name, owner_name,
                        what=f"{root}/README.md")
    (team / "README.md").write_text(readme)
    shutil.copy2(src / "routines.yaml", team / "routines.yaml")
    for p in (team / "seed").rglob("*"):
        if p.is_file():
            p.chmod(0o444)
    (team / "seed").chmod(0o555)
    # 2. profiles + SOULs (+ Legal's data rules appended to every SOUL it applies to)
    # DATA_RULES.md is Legal's R-1..R-21 for the Ayanda pilot: client records, hair, health, travel.
    # It is appended to a bundle that carries a salon business profile, and not to a team of a
    # different kind (a household's own privacy rules live in its SOULs, starter README 5.3-5.5).
    # `data_rules: true|false` in routines.yaml overrides; the default is today's salon behaviour.
    append_rules = routines.get("data_rules", (src / "seed" / "salon.json").exists())
    rules = DATA_RULES.read_text() if append_rules and DATA_RULES.exists() else ""
    existing = set(p.name for p in (base / "profiles").iterdir()) if (base / "profiles").is_dir() else set()
    for slug in slugs:
        if create_profiles and slug not in existing:
            run([HERMES, "profile", "create", slug, "--no-alias", "--description",
                 f"{team_name}: {slug} agent ({root} team)"])
            created.append(slug)
        soul = substitute((src / "profiles" / slug / "SOUL.md").read_text().rstrip() + "\n" + rules,
                          team_name, owner_name, what=f"profiles/{slug}/SOUL.md")
        pdir = base / "profiles" / slug
        pdir.mkdir(parents=True, exist_ok=True)
        (pdir / "SOUL.md").write_text(soul)
        (pdir / PROFILE_MARKER).write_text("created by hq_tenant.py seed-team\n")
    stale = sorted(p.parent.name for p in (base / "profiles").glob(f"*/{PROFILE_MARKER}")
                   if p.parent.name not in slugs) if (base / "profiles").is_dir() else []
    removed = []
    for slug in stale:
        if create_profiles:
            run([HERMES, "profile", "delete", slug, "--yes"])
        else:
            shutil.rmtree(base / "profiles" / slug)
        removed.append(slug)
    # Managed config + connector in every profile (boot only saw the profiles that existed then).
    settings = check_env(dict(os.environ), read_dotenv(base / ".env"))
    for home, is_root in homes(base):
        if not is_root:  # the root home's connector is (re)installed by boot as container-root
            install_connector(home)
        apply_config(home / "config.yaml", settings, root=is_root)
    # 3. routine scripts in the ROOT profile's scripts/: model routines create one Kanban card per run
    #    for the owning profile (salon_routine.py); `kind: script` routines and the retention job run
    #    a deterministic script and never call a model.
    profile_json = (json.loads((team / "seed" / seed_file).read_text())
                    if (team / "seed" / seed_file).exists() else {})
    scripts = base / "scripts"
    scripts.mkdir(parents=True, exist_ok=True)
    for old in scripts.glob(f"{prefix}__*.py"):
        old.unlink()
    jobs = []
    for r in routines.get("routines", []):
        if not re.match(r"^[a-z0-9-]{3,64}$", str(r["name"])) or r["owner"] not in slugs:
            raise SystemExit(f"bad routine entry {r.get('name')!r}")
        if not routine_enabled(r, profile_json):
            continue
        shutil.copy2(Path(__file__).with_name("salon_routine.py"), scripts / f"{prefix}__{r['name']}.py")
        jobs.append({"name": r["name"], "owner": r["owner"], "cron": r["cron"], "kind": r.get("kind", "agent")})
    shutil.copy2(Path(__file__).with_name("salon_routine.py"), scripts / f"{prefix}__retention.py")
    jobs.append({"name": "retention", "owner": "-", "cron": "30 2 * * *", "kind": "script"})
    return {"profiles": slugs, "created": created, "removed": removed, "jobs": jobs,
            "root": str(team), "cron_prefix": prefix, "seed_file": seed_file,
            "data_rules": bool(rules)}


def install_routines(jobs: list[dict], paused: bool, prefix: str = "salon") -> dict:
    """Create the cron jobs in the ROOT profile and remove `<prefix>:*` jobs the bundle no longer has.
    Model routines are paused while the tenant runs the stub; scripts never are."""
    listed = run([HERMES, "cron", "list", "--all"]).stdout
    have = set(re.findall(rf"{re.escape(prefix)}:([a-z0-9-]{{3,64}})", listed))
    want = {j["name"] for j in jobs}
    removed = []
    for name in sorted(have - want):
        run([HERMES, "cron", "remove", f"{prefix}:{name}"])
        removed.append(name)
    made = []
    for j in jobs:
        if j["name"] in have:
            continue
        args = [HERMES, "cron", "create", j["cron"], "--name", f"{prefix}:{j['name']}", "--no-agent",
                "--script", f"{prefix}__{j['name']}.py", "--deliver", "local"]
        if paused and j.get("kind") != "script":
            args += ["--paused", "--paused-reason", "tenant on stub model; resume when the OpenRouter key is in"]
        run(args)
        made.append(j["name"])
    return {"created": made, "removed": removed}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="hq_tenant.py")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("boot")
    sp = sub.add_parser("seed-team")
    sp.add_argument("team", help="baked team name under /opt/hq/teams (e.g. salon-v1.1)")
    sp.add_argument("--bundle", help="seed from this bundle directory instead (tenant-seed copies it in)")
    names = sp.add_mutually_exclusive_group(required=True)
    names.add_argument("--team-name", help="the team's name as the owner sees it (e.g. \"Demo Household\")")
    names.add_argument("--salon-name", dest="team_name", help="alias of --team-name (older spelling)")
    sp.add_argument("--owner-name", required=True)
    sp.add_argument("--start", help="Monday that starts the booked week (default: next Monday)")
    sp.add_argument("--routines", choices=("paused", "active", "none"), default="paused")
    sp.add_argument("--reset-state", action="store_true",
                    help="replace <root>/state/ from the new seed (FICTIONAL data only)")
    a = ap.parse_args(argv)
    if a.cmd == "boot":
        return boot()
    if os.geteuid() == 0:
        print("seed-team runs as the hermes user (docker exec -u hermes)", file=sys.stderr)
        return 2
    start = date.fromisoformat(a.start) if a.start else next_monday(date.today())
    src = Path(a.bundle) if a.bundle else TEAMS_DIR / a.team
    try:
        res = seed_team(src, a.team_name, a.owner_name, start, reset_state=a.reset_state)
    except Refuse as e:
        print(f"refusing: {e}", file=sys.stderr)
        return 1
    if a.routines != "none":
        res["routines"] = install_routines(res["jobs"], paused=(a.routines == "paused"),
                                           prefix=res["cron_prefix"])
    print(json.dumps(res, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
