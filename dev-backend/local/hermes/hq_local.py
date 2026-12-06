#!/usr/bin/env python3
"""Boot hook for the personal dev backend (dev-backend/local). Runs as container-root on EVERY start.

1. Refuses to start (exit 1) when HQ_HOST is not a plain hostname, when dashboard basic auth is set,
   or when the model mode needs a key that is missing.
2. Installs the baked connector (/opt/hq/connector/hq) into the root home and every profile home.
3. Writes the keys HQ owns into each config.yaml (everything else is left alone):
     dashboard.public_url = hq.public_origin = https://$HQ_HOST
     hq.deployment = managed (confirmation always on, no basic auth), voice.client_direct = false
     plugins.enabled += hq, and the model block for HQ_MODEL_MODE.
4. Mirrors the provider key for the chosen mode into $HERMES_HOME/.env (0600, hermes-owned), and
   removes the keys this hook manages when they are no longer wanted. Never prints a value.

Env (from compose.yaml, which reads dev-backend/local/.env):
  HQ_HOST          tunnel hostname, e.g. abc-def.trycloudflare.com (set by bin/dev-backend)
  HQ_MODEL_MODE    stub (default) | openrouter | anthropic
  HQ_MODEL         model id for openrouter/anthropic (defaults below)
  OPENROUTER_API_KEY / ANTHROPIC_API_KEY
"""
from __future__ import annotations

import os
import re
import shutil
import sys
from pathlib import Path

try:  # inside the image: Hermes's own YAML wrapper (ruamel round-trip)
    import hermes_yaml as yaml  # type: ignore
except ImportError:  # pragma: no cover - host fallback
    import yaml  # type: ignore

HOME = Path(os.environ.get("HERMES_HOME", "/opt/data"))
CONNECTOR_SRC = Path("/opt/hq/connector/hq")
HOST_RE = re.compile(r"^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$")
MODES = {
    # mode: (provider, key env, default model)
    "stub": ("custom", None, "stub-model"),
    "openrouter": ("openrouter", "OPENROUTER_API_KEY", "anthropic/claude-sonnet-4.5"),
    "anthropic": ("anthropic", "ANTHROPIC_API_KEY", "claude-sonnet-4-5"),
}
MANAGED_KEYS = ("OPENROUTER_API_KEY", "ANTHROPIC_API_KEY")
BASIC_AUTH_ENV = ("HERMES_DASHBOARD_BASIC_AUTH_USERNAME", "HERMES_DASHBOARD_BASIC_AUTH_PASSWORD")


class Refuse(Exception):
    pass


def settings(env: dict[str, str]) -> dict:
    host = (env.get("HQ_HOST") or "").strip().lower()
    if not HOST_RE.match(host):
        raise Refuse("HQ_HOST must be a plain hostname (no scheme, port or path). Start with bin/dev-backend up.")
    for k in BASIC_AUTH_ENV:
        if env.get(k):
            raise Refuse(f"{k} is set: dashboard basic auth is not allowed with hq.deployment=managed")
    mode = (env.get("HQ_MODEL_MODE") or "stub").strip().lower()
    if mode not in MODES:
        raise Refuse(f"HQ_MODEL_MODE must be one of {', '.join(MODES)}")
    provider, key_env, default_model = MODES[mode]
    if key_env and not env.get(key_env):
        raise Refuse(f"HQ_MODEL_MODE={mode} needs {key_env} in dev-backend/local/.env")
    model = (env.get("HQ_MODEL") or "").strip() or default_model
    return {"host": host, "mode": mode, "provider": provider, "key_env": key_env, "model": model,
            "stub_url": env.get("HQ_STUB_URL", "http://stub-llm:8080/v1")}


def deep_set(cfg: dict, patch: dict) -> dict:
    for k, v in patch.items():
        if isinstance(v, dict):
            cur = cfg.get(k)
            cfg[k] = deep_set(cur if isinstance(cur, dict) else {}, v)
        else:
            cfg[k] = v
    return cfg


def apply_config(path: Path, s: dict) -> None:
    cfg: dict = {}
    if path.exists():
        loaded = yaml.safe_load(path.read_text())
        cfg = loaded if isinstance(loaded, dict) else {}
    origin = f"https://{s['host']}"
    deep_set(cfg, {
        "voice": {"client_direct": False},
        "dashboard": {"public_url": origin},
        "hq": {"public_origin": origin, "deployment": "managed", "require_confirmation": True},
    })
    if s["mode"] == "stub":
        cfg["model"] = {"provider": "custom", "base_url": s["stub_url"], "api_key": "",
                        "default": s["model"], "context_length": 131072}
    else:
        cfg["model"] = {"provider": s["provider"], "default": s["model"]}
    plugins: dict = cfg["plugins"] if isinstance(cfg.get("plugins"), dict) else {}
    enabled = [p for p in (plugins.get("enabled") or []) if isinstance(p, str)]
    if "hq" not in enabled:
        enabled.append("hq")
    plugins["enabled"] = enabled
    plugins["disabled"] = [p for p in (plugins.get("disabled") or []) if p != "hq"]
    cfg["plugins"] = plugins
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".yaml.hq-tmp")
    tmp.write_text(yaml.safe_dump(cfg, sort_keys=False))
    os.replace(tmp, path)


def write_env(path: Path, s: dict, env: dict[str, str]) -> list[str]:
    """Keep every line of .env except the keys this hook manages; add the one the mode needs."""
    keep = []
    if path.exists():
        for line in path.read_text().splitlines():
            name = line.split("=", 1)[0].strip()
            if name not in MANAGED_KEYS:
                keep.append(line)
    want = [s["key_env"]] if s["key_env"] else []
    lines = keep + [f"{k}={env[k]}" for k in want]
    fd = os.open(path.with_suffix(".hq-tmp"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write("".join(f"{line}\n" for line in lines))
    os.replace(path.with_suffix(".hq-tmp"), path)
    return want


def homes(base: Path) -> list[Path]:
    out = [base]
    prof = base / "profiles"
    if prof.is_dir():
        out += [p for p in sorted(prof.iterdir()) if p.is_dir() and not p.name.startswith(".")]
    return out


def install_connector(home: Path) -> None:
    dst = home / "plugins" / "hq"
    if dst.is_symlink() or dst.is_file():
        dst.unlink()
    elif dst.exists():
        shutil.rmtree(dst)
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(CONNECTOR_SRC, dst, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))


def chown_tree(path: Path, uid: int, gid: int) -> None:
    os.chown(path, uid, gid, follow_symlinks=False)
    for root, dirs, files in os.walk(path):
        for n in dirs + files:
            os.chown(os.path.join(root, n), uid, gid, follow_symlinks=False)


def main() -> int:
    env = dict(os.environ)
    try:
        s = settings(env)
    except Refuse as e:
        print(f"[03-hq-local] REFUSING to start: {e}", file=sys.stderr)
        return 1
    import pwd
    pw = pwd.getpwnam("hermes")
    uid, gid = pw.pw_uid, pw.pw_gid
    for home in homes(HOME):
        install_connector(home)
        apply_config(home / "config.yaml", s)
        chown_tree(home / "plugins", uid, gid)
        os.chown(home / "config.yaml", uid, gid)
        hq = home / "hq"
        if hq.is_dir():
            os.chmod(hq, 0o700)
    keys = write_env(HOME / ".env", s, env)
    os.chown(HOME / ".env", uid, gid)
    print(f"[03-hq-local] config applied to {len(homes(HOME))} home(s); host={s['host']} "
          f"mode={s['mode']} model={s['model']} env-keys={keys}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
