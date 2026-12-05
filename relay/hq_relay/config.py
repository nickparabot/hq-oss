"""Relay configuration, from the environment only (relay/Dockerfile and docker-compose.yml set it)."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Mapping
from urllib.parse import urlsplit

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


class ConfigError(Exception):
    """Bad configuration. Messages never contain secret values."""


@dataclass(frozen=True)
class Limits:
    """Contract §6. Windows are (count, seconds)."""

    events: tuple[tuple[int, int], ...] = ((60, 60), (600, 3600))
    registrations: tuple[tuple[int, int], ...] = ((30, 3600),)
    enrolments_per_addr: tuple[tuple[int, int], ...] = ((10, 3600),)
    rotations: tuple[tuple[int, int], ...] = ((5, 3600),)
    auth_failures_per_addr: tuple[int, int] = (20, 600)
    alerts: tuple[int, int] = (10, 3600)
    max_devices: int = 50
    max_body: int = 4096
    max_targets: int = 50


@dataclass(frozen=True)
class Config:
    db_path: str
    host: str = "127.0.0.1"
    port: int = 8787
    fcm_credentials: str | None = None
    fcm_endpoint: str = "https://fcm.googleapis.com"
    trust_proxy: bool = False
    limits: Limits = field(default_factory=Limits)

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "Config":
        env = os.environ if env is None else env
        db = env.get("HQ_RELAY_DB", "").strip()
        if not db:
            raise ConfigError("HQ_RELAY_DB is not set")
        port_s = env.get("HQ_RELAY_PORT", "8787")
        try:
            port = int(port_s)
        except ValueError:
            raise ConfigError("HQ_RELAY_PORT is not an integer") from None
        if not 0 <= port <= 65535:
            raise ConfigError("HQ_RELAY_PORT is out of range")
        endpoint = env.get("HQ_RELAY_FCM_ENDPOINT", "https://fcm.googleapis.com").rstrip("/")
        check_endpoint(endpoint, "HQ_RELAY_FCM_ENDPOINT")
        trust = env.get("HQ_RELAY_TRUST_PROXY", "0")
        if trust not in ("0", "1"):
            raise ConfigError("HQ_RELAY_TRUST_PROXY must be 0 or 1")
        return cls(
            db_path=db,
            host=env.get("HQ_RELAY_HOST", "127.0.0.1"),
            port=port,
            fcm_credentials=env.get("HQ_RELAY_FCM_CREDENTIALS") or None,
            fcm_endpoint=endpoint,
            trust_proxy=trust == "1",
        )


def check_endpoint(url: str, what: str) -> None:
    """https anywhere; plain http only to loopback (the tests' fake FCM and token endpoints)."""
    parts = urlsplit(url)
    if parts.scheme == "https" and parts.hostname:
        return
    if parts.scheme == "http" and parts.hostname in LOOPBACK_HOSTS:
        return
    raise ConfigError(f"{what} must be an https URL (http only for loopback)")
