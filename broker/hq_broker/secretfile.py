"""File-mounted secrets (R-BROKER-1 condition 4, SR-C1, BR-2).

Production: Coolify bind-mounts each secret read-only at /run/secrets/<name>, owner 10001 (the
broker user), mode 0400. We refuse a file that group or others can read, a symlink, a non-regular
file, an empty file, a file owned by someone other than root or the broker user, and a broker-owned
file with a write bit. Errors name the setting, never the content.

`Secret` never prints its value: repr/str are redacted and there is no __format__ path to the bytes.
Callers use `.reveal()` at the single point of use (an HTTP header to Composio, an HMAC key).
"""

from __future__ import annotations

import os
import stat

from .config import ConfigError

MAX_SECRET_BYTES = 8 * 1024


class Secret:
    __slots__ = ("_value", "name")

    def __init__(self, name: str, value: bytes) -> None:
        self.name = name
        self._value = value

    def reveal(self) -> bytes:
        return self._value

    def __len__(self) -> int:
        return len(self._value)

    def __repr__(self) -> str:
        return f"Secret({self.name!r}, <redacted {len(self._value)} bytes>)"

    __str__ = __repr__

    def __format__(self, spec: str) -> str:
        return repr(self)

    def __reduce__(self):  # never pickled into anything
        raise TypeError("Secret is not serialisable")

    def __eq__(self, other: object) -> bool:  # pragma: no cover - identity only
        return self is other

    __hash__ = object.__hash__


def load_secret(name: str, path: str, min_len: int = 1) -> Secret:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0))
    except OSError as exc:
        raise ConfigError(f"cannot open the {name} file ({exc.strerror})") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ConfigError(f"the {name} path is not a regular file")
        mode = stat.S_IMODE(st.st_mode)
        if mode & 0o077:
            raise ConfigError(
                f"the {name} file is readable by group or others (mode {mode:04o}); it must be 0400"
            )
        if st.st_uid == 0:
            pass
        elif st.st_uid == os.geteuid():
            if mode & 0o200:
                raise ConfigError(
                    f"the {name} file is owned by the broker user and writable "
                    f"(mode {mode:04o}); it must be 0400"
                )
        else:
            raise ConfigError(f"the {name} file must be owned by root or by the broker user")
        if st.st_size > MAX_SECRET_BYTES:
            raise ConfigError(f"the {name} file is too large")
        with os.fdopen(fd, "rb", closefd=True) as fh:
            fd = -1
            raw = fh.read(MAX_SECRET_BYTES + 1)
    finally:
        if fd >= 0:
            os.close(fd)
    value = raw.strip()
    if len(value) < min_len:
        raise ConfigError(f"the {name} file is empty or too short (need {min_len}+ bytes)")
    if b"\n" in value or b"\r" in value:
        raise ConfigError(f"the {name} file must hold a single line")
    return Secret(name, value)
