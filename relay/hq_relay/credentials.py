"""FCM service-account credentials (SR-18, B.4 key custody).

Production (R-RELAY-1, contract §9): the relay runs in its own container on the Coolify server and
the key is a read-only file mount owned by the relay user (uid 10001), mode 0400. We refuse a file
that group or others can read. Its owner must be root, or the relay's own (non-root) user with no
write bit (0400), or it must sit in systemd's `$CREDENTIALS_DIRECTORY` (`LoadCredential=`, the
pre-R-RELAY-1 VM variant). Errors never quote the file.
"""

from __future__ import annotations

import json
import os
import stat
from dataclasses import dataclass

from cryptography.hazmat.primitives.asymmetric.rsa import RSAPrivateKey
from cryptography.hazmat.primitives.serialization import load_pem_private_key

from .config import ConfigError, check_endpoint


@dataclass(frozen=True)
class ServiceAccount:
    project_id: str
    client_email: str
    private_key_id: str
    private_key: RSAPrivateKey
    token_uri: str

    def __repr__(self) -> str:  # never print the key
        return f"ServiceAccount(project_id={self.project_id!r})"


def _under(path: str, directory: str) -> bool:
    try:
        return os.path.commonpath([os.path.realpath(path), os.path.realpath(directory)]) == (
            os.path.realpath(directory)
        )
    except ValueError:
        return False


def load_service_account(path: str, credentials_dir: str | None = None) -> ServiceAccount:
    """Open, check permissions, parse. `credentials_dir` defaults to $CREDENTIALS_DIRECTORY."""
    if credentials_dir is None:
        credentials_dir = os.environ.get("CREDENTIALS_DIRECTORY") or None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0))
    except OSError as exc:
        raise ConfigError(f"cannot open the FCM credentials file ({exc.strerror})") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ConfigError("the FCM credentials path is not a regular file")
        if st.st_mode & 0o077:
            raise ConfigError(
                "the FCM credentials file is readable by group or others "
                f"(mode {stat.S_IMODE(st.st_mode):04o}); it must be 0600"
            )
        in_creds_dir = bool(credentials_dir) and _under(path, credentials_dir)  # type: ignore[arg-type]
        euid = os.geteuid()
        if st.st_uid == 0 or in_creds_dir:
            pass
        elif st.st_uid == euid:
            if st.st_mode & 0o200:
                raise ConfigError(
                    "the FCM credentials file is owned by the relay user and writable "
                    f"(mode {stat.S_IMODE(st.st_mode):04o}); it must be 0400"
                )
        else:
            raise ConfigError(
                "the FCM credentials file must be owned by root or by the relay user "
                "(or handed over by systemd LoadCredential=)"
            )
        with os.fdopen(fd, "rb", closefd=True) as fh:
            fd = -1
            raw = fh.read(64 * 1024)
    finally:
        if fd >= 0:
            os.close(fd)
    try:
        doc = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        raise ConfigError("the FCM credentials file is not valid JSON") from None
    if not isinstance(doc, dict) or doc.get("type") != "service_account":
        raise ConfigError("the FCM credentials file is not a service-account key")
    fields = {}
    for name in ("project_id", "client_email", "private_key", "private_key_id", "token_uri"):
        value = doc.get(name)
        if not isinstance(value, str) or not value:
            raise ConfigError(f"the FCM credentials file has no {name}")
        fields[name] = value
    check_endpoint(fields["token_uri"], "token_uri")
    try:
        key = load_pem_private_key(fields["private_key"].encode(), password=None)
    except (ValueError, TypeError):
        raise ConfigError("the FCM credentials private_key does not parse") from None
    if not isinstance(key, RSAPrivateKey):
        raise ConfigError("the FCM credentials private_key is not an RSA key")
    return ServiceAccount(
        project_id=fields["project_id"],
        client_email=fields["client_email"],
        private_key_id=fields["private_key_id"],
        private_key=key,
        token_uri=fields["token_uri"],
    )
