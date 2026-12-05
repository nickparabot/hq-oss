"""Broker configuration, from the environment only (broker/Dockerfile and docker-compose.yml set it).

Secrets are never values in the environment: each one is a `*_FILE` variable naming a read-only
file mount under /run/secrets/ (R-BROKER-1 condition 4, SR-C1). See secretfile.py.
"""

from __future__ import annotations

import os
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


@dataclass(frozen=True)
class Config:
    db_path: str
    host: str = "127.0.0.1"
    port: int = 8790
    secret_paths: Mapping[str, str] = field(default_factory=dict)
    limits: Limits = field(default_factory=Limits)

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
        )
