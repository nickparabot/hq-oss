"""Connector settings and start-up self-checks (B.2.7 item 7, SR-30, SA-13, threat model A.3).

Settings live in the root ``config.yaml`` under ``hq:``::

    hq:
      public_origin: https://hq.ourhost.example   # required; the device JWT ``aud`` and the QR ``b=``
      deployment: dogfood                      # dogfood (default) | selfhosted | managed
      require_confirmation: true               # B.2.3 step 4; always on for selfhosted and managed
      visa:                                    # HQ D11 sign-in with Muchiround Visa; off by default
        enabled: true
        issuer: https://visa.ourco.example/oidc
        client_id: <HQ Native app id>
        organization_id: <this tenant's Visa org id>
        jwks_path: hq/visa-jwks.json           # relative to the Hermes root; ops write it (tenant-visa-jwks)
        owner_auth_max_age_s: 300
        membership_recheck_s: 86400

``selfhosted`` is a bring-your-own Hermes (BYO baseline, security/deliverables/2026-11-03-hq-byo-
baseline.md section 5.1): confirmation forced (BYO-6, ``false`` is an error, not silently ignored),
the ``basic`` provider on a public bind is an error (BYO-7; a warning inside a container, BYO-S2)
and a warning otherwise (BYO-S1). ``dogfood`` is Muchiround's own server only (BYO-S12).

Findings with level ``error`` make the connector refuse to enable: the ``hq-device`` provider is
not registered (or, at runtime, stops admitting tokens) and ``hermes hq pair`` refuses to run.
"""
from __future__ import annotations

import ipaddress
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Optional
from urllib.parse import urlsplit

from .constants import HERMES_RANGE
from .store import hermes_root
from .orgs import LogtoSettings, load_logto_settings
from .visa import VisaSettings, load_visa_settings, visa_findings

_LOOPBACK_NAMES = {"localhost", "127.0.0.1", "::1"}
DEPLOYMENTS = ("dogfood", "managed", "selfhosted")
AGENTBOX_ORIGIN = "https://hq.ourhost.example"  # the one host dogfood is meant for (BYO-S12)


@dataclass(frozen=True)
class Finding:
    level: str  # "error" | "warn"
    code: str
    message: str

    def as_dict(self) -> dict:
        return {"level": self.level, "code": self.code, "message": self.message}


@dataclass(frozen=True)
class Settings:
    public_origin: str
    deployment: str = "dogfood"
    require_confirmation: bool = True
    raw_errors: tuple[Finding, ...] = field(default=())
    visa: VisaSettings = field(default_factory=VisaSettings)
    logto: LogtoSettings = field(default_factory=LogtoSettings)

    @property
    def managed(self) -> bool:
        return self.deployment == "managed"

    @property
    def selfhosted(self) -> bool:
        return self.deployment == "selfhosted"


def _load_yaml(path: Path) -> dict:
    if not path.is_file():
        return {}
    # Hermes' own safe YAML reader. PyYAML is NOT in the managed 0.23.x environment (only in the
    # legacy checkout venv), so ``import yaml`` would fail to load the plugin on a real install.
    from utils import fast_safe_load
    try:
        data = fast_safe_load(path.read_text(encoding="utf-8-sig")) or {}
    except Exception:
        return {"__unreadable__": True}
    return data if isinstance(data, dict) else {"__unreadable__": True}


def root_config() -> dict:
    return _load_yaml(hermes_root() / "config.yaml")


def profile_configs() -> dict[str, dict]:
    """``{profile name: parsed config}`` for every ``<root>/profiles/*/config.yaml``."""
    out: dict[str, dict] = {}
    pdir = hermes_root() / "profiles"
    if pdir.is_dir():
        for child in sorted(pdir.iterdir()):
            if child.is_dir() and not child.name.startswith("."):
                cfg = child / "config.yaml"
                if cfg.is_file():
                    out[child.name] = _load_yaml(cfg)
    return out


def _section(cfg: dict, key: str) -> dict:
    value = cfg.get(key)
    return value if isinstance(value, dict) else {}


def normalise_origin(value: Any) -> Optional[str]:
    """``https://host[:port]`` with no path/query/fragment/userinfo, lower-cased; else None."""
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parts = urlsplit(value.strip())
        port = parts.port
    except ValueError:
        return None
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        return None
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        return None
    host = parts.hostname.lower()
    if ":" in host:
        host = f"[{host}]"
    return f"https://{host}" + (f":{port}" if port and port != 443 else "")


def load_settings(cfg: Optional[dict] = None) -> Settings:
    cfg = root_config() if cfg is None else cfg
    section = _section(cfg, "hq")
    errors: list[Finding] = []
    origin = normalise_origin(section.get("public_origin"))
    if origin is None:
        errors.append(Finding(
            "error", "public_origin_invalid",
            "hq.public_origin must be set to the https origin the app connects to "
            "(for example https://hq.ourhost.example), with no path."))
    elif _is_loopback_host(urlsplit(origin).hostname or ""):
        errors.append(Finding("error", "public_origin_loopback", "hq.public_origin must not be a loopback host."))
    deployment = str(section.get("deployment", "dogfood") or "dogfood").strip().lower()
    if deployment not in DEPLOYMENTS:
        errors.append(Finding("error", "deployment_invalid", f"hq.deployment must be one of {DEPLOYMENTS}."))
        deployment = "managed"  # fail towards the strict posture
    if deployment == "selfhosted" and section.get("require_confirmation", True) is False:
        errors.append(Finding(
            "error", "require_confirmation_off",
            "hq.require_confirmation is false, but with hq.deployment: selfhosted every new phone must be "
            "confirmed at your terminal (BYO-6). Remove the key or set it to true."))
    require_confirmation = (section.get("require_confirmation", True) is not False
                            or deployment in ("managed", "selfhosted"))
    return Settings(public_origin=origin or "", deployment=deployment,
                    require_confirmation=require_confirmation, raw_errors=tuple(errors),
                    visa=load_visa_settings(section.get("visa")),
                    logto=load_logto_settings(section.get("logto")))


def _is_loopback_host(host: str) -> bool:
    host = (host or "").strip("[]").lower()
    if host in _LOOPBACK_NAMES:
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _client_direct(cfg: dict) -> bool:
    voice = _section(cfg, "voice")
    # Core default is True (tools/voice_client_config.py), so a missing key is unsafe.
    return voice.get("client_direct", True) is not False


def resolve_public_url(cfg: dict) -> str:
    env = os.environ.get("HERMES_DASHBOARD_PUBLIC_URL", "").strip()
    if env:
        return env
    dash = _section(cfg, "dashboard")
    return str(dash.get("public_url", "") or "").strip()


def _basic_configured(cfg: dict) -> bool:
    if os.environ.get("HERMES_DASHBOARD_BASIC_AUTH_USERNAME", "").strip():
        return True
    dash = _section(cfg, "dashboard")
    basic = _section(dash, "basic_auth")
    return bool(str(basic.get("username", "") or "").strip())


def hermes_version() -> str:
    try:
        from hermes_cli.plugins_manifest import running_hermes_version
        return running_hermes_version()
    except Exception:
        return "unknown"


def config_findings(settings: Settings, cfg: Optional[dict] = None,
                    profiles: Optional[dict[str, dict]] = None) -> list[Finding]:
    """Checks that need only configuration (run at plugin registration and by the CLI)."""
    cfg = root_config() if cfg is None else cfg
    profiles = profile_configs() if profiles is None else profiles
    findings: list[Finding] = list(settings.raw_errors)

    try:
        from hermes_cli.plugins_manifest import version_satisfies
        version = hermes_version()
        # BYO-1: Hermes outside the supported range is an error at start-up and in doctor.
        if not version_satisfies(HERMES_RANGE, version):
            findings.append(Finding("error", "hermes_version", f"Hermes {version} is outside {HERMES_RANGE}."))
    except Exception:
        findings.append(Finding("error", "hermes_version", "cannot determine the running Hermes version."))

    if cfg.get("__unreadable__"):
        findings.append(Finding("error", "config_unreadable", "config.yaml could not be parsed."))
    # BYO-2: root and every profile.
    # SR-30 / A.4 d: every profile the dashboard can serve must have client_direct false.
    unsafe = [name for name, c in [("(root)", cfg), *profiles.items()] if _client_direct(c)]
    if unsafe:
        findings.append(Finding(
            "error", "voice_client_direct",
            "voice.client_direct is true (or unset, which defaults to true) in: "
            + ", ".join(unsafe) + ". Set `voice.client_direct: false` in each config (SR-30)."))

    # BYO-3: dashboard.public_url set, https, not loopback.
    # Threat model A.3: without a non-loopback public_url, a loopback bind runs UNGATED.
    public_url = resolve_public_url(cfg)
    pu = normalise_origin(public_url) if public_url else None
    if not public_url:
        findings.append(Finding(
            "error", "public_url_unset",
            "dashboard.public_url is unset. A loopback bind would then run the dashboard without "
            "the auth gate (threat model A.3). Set it to the dashboard's https origin."))
    elif pu is None:
        findings.append(Finding("error", "public_url_invalid", "dashboard.public_url must be an https origin."))
    elif _is_loopback_host(urlsplit(pu).hostname or ""):
        findings.append(Finding(
            "error", "public_url_loopback",
            "dashboard.public_url is a loopback host, which leaves a loopback bind ungated (A.3)."))

    if _basic_configured(cfg):
        findings.append(_basic_finding(settings, "dashboard.basic_auth is configured"))

    if settings.deployment == "dogfood" and settings.public_origin and settings.public_origin != AGENTBOX_ORIGIN:
        findings.append(Finding(
            "warn", "deployment_dogfood",
            "hq.deployment is dogfood (also the default when unset), which is meant only for Muchiround's "
            "own server. On your own server set `hq.deployment: selfhosted` (`hermes hq setup` does) (BYO-S12)."))

    # BYO baseline 1.2: on a self-hosted box nobody checks by hand that the dev-token plugin is
    # absent (BYO-9) or that the plugin and state files are only ours (BYO-10), so start-up does.
    if settings.selfhosted:
        try:
            from .byo import startup_findings
            findings += startup_findings(cfg=cfg, profiles=profiles)
        except Exception as exc:  # fail closed: a check that can't run is an error (baseline 1.1)
            findings.append(Finding("error", "byo_check_failed", f"the BYO host checks could not run "
                                    f"({type(exc).__name__}); refusing until they can (BYO-9, BYO-10)."))

    # M1 media (design section 2.4): an operator extra root may not be /, $HOME or above it, a
    # Hermes home, a symlink, world-writable, under /tmp, or under or containing a denied path. Entries are named by
    # position, never by path (SR-M-13).
    try:
        from .media import extra_root_findings
        bad = extra_root_findings(cfg)
    except Exception as exc:
        bad = [("*", f"check_failed:{type(exc).__name__}")]
    missing = [b for b in bad if b[1] == "missing"]
    bad = [b for b in bad if b[1] != "missing"]
    if missing:
        findings.append(Finding(
            "warn", "media_extra_root_missing",
            "hq.media.extra_roots entries do not exist (skipped): " + ", ".join(pos for pos, _ in missing) + "."))
    if bad:
        findings.append(Finding(
            "error", "media_extra_root_unsafe",
            "hq.media.extra_roots has entries the phone may not read from: "
            + ", ".join(f"{pos} ({why})" for pos, why in bad)
            + ". Remove them; a root must be a dedicated deliverables directory."))

    # D9b linked folders (HQ-RS-8): a skipped hq.projects.folder_roots entry is a warning, named by
    # position, never by path. Empty (the default) links nothing and is not a finding (A-2).
    try:
        from .folders import root_findings
        skipped = root_findings(cfg)
    except Exception as exc:
        skipped = [("*", f"check_failed:{type(exc).__name__}")]
    if skipped:
        findings.append(Finding(
            "warn", "projects_folder_root_skipped",
            "hq.projects.folder_roots entries are skipped (no folder under them can be linked): "
            + ", ".join(f"{pos} ({why})" for pos, why in skipped) + "."))
    # HQ D11 / SR-39: hq.visa errors (a credential in the block, a bad id) stop the connector;
    # a missing or stale key file only disables Visa sign-in (warn), CLI pairing stays available.
    findings.extend(Finding(f.level, f.code, f.message) for f in visa_findings(settings.visa))
    # P0 attribution spine: a half-configured hq.logto block would write half a registry, so its
    # findings are errors. An absent block is not a finding — `hermes hq orgs sync` says so itself.
    findings.extend(Finding(f.level, f.code, f.message) for f in settings.logto.findings)
    return findings


def _basic_finding(settings: Settings, what: str) -> Finding:
    if settings.managed:
        return Finding("error", "basic_provider_present",
                       f"{what}; managed backends must run hq-device without the password provider (SA-13, SR-31).")
    if settings.selfhosted:
        return Finding("warn", "basic_provider_present",
                       f"{what}. HQ does not use the dashboard password. If you keep it, put the dashboard's own "
                       "hostname behind password auth at your proxy and never serve it on the HQ hostname (BYO-S1).")
    return Finding("warn", "basic_provider_present",
                   f"{what}; acceptable on agentbox only behind the SR-33a/b edge (addendum-1 section 7).")


def runtime_findings(settings: Settings, *, auth_required: Optional[bool], bound_host: Optional[str],
                     provider_names: Iterable[str]) -> list[Finding]:
    """Checks against the live dashboard process (bind, gate, registered providers)."""
    findings: list[Finding] = []
    names = set(provider_names)
    # BYO-8: the dashboard auth gate must be on at runtime.
    if auth_required is False:
        findings.append(Finding(
            "error", "gate_off",
            "the dashboard auth gate is off (loopback bind without a public_url); device tokens are "
            "refused until it is on."))
    if "basic" in names:
        findings.append(_basic_finding(settings, "the `basic` password provider is registered"))
        if bound_host and not _is_loopback_host(bound_host) and not _is_private_host(bound_host):
            if settings.selfhosted and in_container():
                # BYO-S2: 0.0.0.0 inside a container is normal; the port publish decides exposure.
                findings.append(Finding(
                    "warn", "basic_on_public_bind",
                    f"the dashboard binds {bound_host} inside a container with the password provider. Inside a "
                    "container this is normal; what matters is the port publish: publish 127.0.0.1:9119:9119, "
                    "not 9119:9119 (Docker-published ports bypass ufw). Run `hermes hq doctor --edge` from "
                    "outside to check (BYO-S2)."))
            else:
                findings.append(Finding(
                    "error" if settings.managed or settings.selfhosted else "warn", "basic_on_public_bind",
                    f"the dashboard binds {bound_host} with the password provider; bind 127.0.0.1 behind "
                    "the edge (threat model A.4 b/e" + (", BYO-7)." if settings.selfhosted else ").")))
    return findings


def in_container() -> bool:
    """Docker/OCI/Kubernetes, the way the BYO baseline asks (``/.dockerenv`` or a cgroup marker)."""
    if os.path.exists("/.dockerenv") or os.path.exists("/run/.containerenv"):
        return True
    try:
        with open("/proc/1/cgroup", encoding="utf-8", errors="replace") as f:
            text = f.read()
    except OSError:
        return False
    return any(m in text for m in ("docker", "containerd", "kubepods", "libpod"))


def _is_private_host(host: str) -> bool:
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
    except ValueError:
        return False
    return ip.is_private and not ip.is_unspecified


def has_errors(findings: Iterable[Finding]) -> bool:
    return any(f.level == "error" for f in findings)
