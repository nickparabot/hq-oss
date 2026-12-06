"""Broker configuration, from the environment only (broker/Dockerfile and docker-compose.yml set it).

Secrets are never values in the environment: each one is a `*_FILE` variable naming a read-only
file mount under /run/secrets/ (R-BROKER-1 condition 4, SR-C1). See secretfile.py.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from typing import Mapping


class ConfigError(Exception):
    """Bad configuration. Messages never contain secret values."""


# (env var, default path). The defaults match the image and the compose file.
SECRET_FILES = {
    "user_id_key": ("HQC_USER_ID_KEY_FILE", "/run/secrets/hqc-user-id-key"),
    "composio_api_key": ("HQC_COMPOSIO_API_KEY_FILE", "/run/secrets/composio-api-key"),
    "composio_webhook_secret": (
        "HQC_COMPOSIO_WEBHOOK_SECRET_FILE",
        "/run/secrets/composio-webhook-secret",
    ),
}


@dataclass(frozen=True)
class Limits:
    max_body: int = 16 * 1024
    max_events_per_poll: int = 50
    max_wait_s: int = 25  # long-poll cap (spike §4.3)


_ORIGIN_RE = re.compile(r"https://[a-z0-9.-]+(:[0-9]{1,5})?")
_CLIENT_ID_RE = re.compile(r"[A-Za-z0-9_-]{6,64}")
DEFAULT_VISA_ISSUER = "https://visa.ourco.example/oidc"


@dataclass(frozen=True)
class ConnectSettings:
    """The connect flow (E3). Public identifiers only: the broker's own origin (also its Visa API
    resource indicator and token audience), the Visa issuer, two Visa client ids (the HQ Native
    app, which mints the enrolment token on the phone, and the broker's own PKCE web client for the
    owner check in the tab), the Visa JWKS file and where a phone-started connect lands when done.
    Unset origin or client ids = the connect routes answer the plain 404 (E1 images,
    container-smoke, and every host before G3/G5)."""

    public_origin: str = ""
    visa_issuer: str = DEFAULT_VISA_ISSUER
    native_client_id: str = ""
    web_client_id: str = ""
    jwks_path: str = "/data/visa-jwks.json"
    app_done_url: str = ""  # e.g. https://<app-link-host>/app/connect/done (verified App Link)
    composio_base_url: str = "https://backend.composio.dev"
    enrol_auth_max_age_s: int = 300  # Visa spike rule 10: fresh sign-in for owner enrolment
    tab_auth_max_age_s: int = 600  # spike §5 step 4: max_age=600 in the tab

    @property
    def enabled(self) -> bool:
        return bool(self.public_origin and self.native_client_id and self.web_client_id)

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> "ConnectSettings":
        origin = env.get("HQC_PUBLIC_ORIGIN", "").strip()
        if origin and not _ORIGIN_RE.fullmatch(origin):
            raise ConfigError("HQC_PUBLIC_ORIGIN must be https://host[:port] with no path or /")
        issuer = env.get("HQC_VISA_ISSUER", DEFAULT_VISA_ISSUER).strip()
        if not re.fullmatch(r"https://[a-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._-]+)*", issuer):
            raise ConfigError("HQC_VISA_ISSUER must be the https issuer URL without a trailing /")
        ids = {}
        for var in ("HQC_VISA_NATIVE_CLIENT_ID", "HQC_VISA_WEB_CLIENT_ID"):
            value = env.get(var, "").strip()
            if value and not _CLIENT_ID_RE.fullmatch(value):
                raise ConfigError(f"{var} is not a Visa client id")
            ids[var] = value
        done = env.get("HQC_APP_DONE_URL", "").strip()
        if done and not re.fullmatch(r"https://[a-z0-9.-]+(/[A-Za-z0-9._/-]*)?", done):
            raise ConfigError("HQC_APP_DONE_URL must be an https URL with no query")
        base = env.get("HQC_COMPOSIO_BASE_URL", "https://backend.composio.dev").strip()
        if not _ORIGIN_RE.fullmatch(base):
            raise ConfigError("HQC_COMPOSIO_BASE_URL must be https://host")
        jwks = env.get("HQC_VISA_JWKS_FILE", "/data/visa-jwks.json").strip()
        if not jwks.startswith("/"):
            raise ConfigError("HQC_VISA_JWKS_FILE must be an absolute path")
        return cls(public_origin=origin, visa_issuer=issuer,
                   native_client_id=ids["HQC_VISA_NATIVE_CLIENT_ID"],
                   web_client_id=ids["HQC_VISA_WEB_CLIENT_ID"], jwks_path=jwks,
                   app_done_url=done, composio_base_url=base)


@dataclass(frozen=True)
class Config:
    db_path: str
    host: str = "127.0.0.1"
    port: int = 8790
    secret_paths: Mapping[str, str] = field(default_factory=dict)
    limits: Limits = field(default_factory=Limits)
    connect: ConnectSettings = field(default_factory=ConnectSettings)

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "Config":
        env = os.environ if env is None else env
        db = env.get("HQC_DB", "").strip()
        if not db:
            raise ConfigError("HQC_DB is not set")
        port_s = env.get("HQC_PORT", "8790")
        try:
            port = int(port_s)
        except ValueError:
            raise ConfigError("HQC_PORT is not an integer") from None
        if not 0 <= port <= 65535:
            raise ConfigError("HQC_PORT is out of range")
        paths = {}
        for name, (var, default) in SECRET_FILES.items():
            value = env.get(var, default).strip()
            if not value:
                raise ConfigError(f"{var} is empty")
            paths[name] = value
        # A value in place of a path is the most likely way a key ends up in `docker inspect`.
        for var in env:
            if var.startswith("HQC_") and not var.endswith("_FILE") and any(
                s in var for s in ("KEY", "SECRET", "TOKEN", "PASSWORD")
            ):
                raise ConfigError(f"{var}: secrets are file mounts (*_FILE), never env values")
        return cls(
            db_path=db,
            host=env.get("HQC_HOST", "127.0.0.1"),
            port=port,
            secret_paths=paths,
            connect=ConnectSettings.from_env(env),
        )
