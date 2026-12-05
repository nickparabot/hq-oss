"""The container packaging (R-RELAY-1): static checks on relay/Dockerfile, relay/docker-compose.yml,
relay/.dockerignore and relay/requirements.txt. They run in bin/ci (relay pytest step) and fail if
the image would run as root, could carry a key, or loses a containment condition.

The image itself is exercised by relay/bin/container-smoke (needs Docker; not part of bin/ci).
"""

from __future__ import annotations

import re
import shlex
from pathlib import Path

import pytest
import yaml

RELAY = Path(__file__).resolve().parents[1]
SECRETISH = re.compile(r"(?i)(key|secret|token|passw|credential|private|cert)")
KEY_MATERIAL = re.compile(
    r"(?i)(BEGIN [A-Z ]*PRIVATE KEY|\"private_key\"|\"type\"\s*:\s*\"service_account\"|"
    r"hqrk_[A-Za-z0-9_-]{8}|hqre_[A-Za-z0-9_-]{8}|AIza[0-9A-Za-z_-]{20})"
)
ALLOWED_COPY_SOURCES = {"requirements.txt", "hq_relay"}


def dockerfile_instructions(text: str) -> list[tuple[str, str]]:
    """(INSTRUCTION, args) with comments dropped and line continuations joined."""
    out: list[tuple[str, str]] = []
    buf = ""
    for raw in text.splitlines():
        line = raw.strip()
        if not buf and (not line or line.startswith("#")):
            continue
        if buf and line.startswith("#"):
            continue
        if line.endswith("\\"):
            buf += line[:-1] + " "
            continue
        buf += line
        if buf.strip():
            ins, _, rest = buf.strip().partition(" ")
            out.append((ins.upper(), rest.strip()))
        buf = ""
    return out


def stages(instructions):
    current: list[tuple[str, str]] = []
    result = []
    for ins, rest in instructions:
        if ins == "FROM":
            current = []
            result.append((rest, current))
        else:
            current.append((ins, rest))
    return result


@pytest.fixture(scope="module")
def dockerfile() -> list[tuple[str, str]]:
    return dockerfile_instructions((RELAY / "Dockerfile").read_text())


@pytest.fixture(scope="module")
def compose() -> dict:
    return yaml.safe_load((RELAY / "docker-compose.yml").read_text())


@pytest.fixture(scope="module")
def service(compose) -> dict:
    assert list(compose["services"]) == ["hq-relay"], "one service only (condition 1)"
    return compose["services"]["hq-relay"]


# -- the parser itself, so a broken parser can't make the checks vacuous ---------------------------


def test_parser_sees_users_and_continuations():
    ins = dockerfile_instructions("FROM a@sha256:x\n# c\nRUN a \\\n  b\nUSER root\n")
    assert ins == [("FROM", "a@sha256:x"), ("RUN", "a  b"), ("USER", "root")]


# -- Dockerfile ------------------------------------------------------------------------------------


def test_bases_are_slim_and_pinned_by_digest(dockerfile):
    froms = [rest.split()[0] for ins, rest in dockerfile if ins == "FROM"]
    assert froms, "no FROM"
    for image in froms:
        assert re.fullmatch(r"[a-z0-9./-]+:[0-9][\w.-]*slim[\w.-]*@sha256:[0-9a-f]{64}", image), image
    assert len(set(froms)) == 1, "build and runtime stages use the same pinned base"


def test_final_stage_runs_as_a_non_root_user(dockerfile):
    _, final = stages(dockerfile)[-1]
    users = [rest for ins, rest in final if ins == "USER"]
    assert users, "the runtime stage must set USER"
    user = users[-1]
    uid, _, gid = user.partition(":")
    assert uid.isdigit() and int(uid) != 0, f"USER must be a numeric non-root uid, got {user!r}"
    assert not gid or (gid.isdigit() and int(gid) != 0), user
    # Nothing after USER may switch back or run as root.
    after = final[[i for i, (ins, _) in enumerate(final) if ins == "USER"][-1] + 1 :]
    assert all(ins != "RUN" for ins, _ in after), "no RUN after the final USER"


def test_no_secret_reaches_the_build(dockerfile):
    for ins, rest in dockerfile:
        assert ins != "ADD", "use COPY (ADD can fetch URLs and unpack archives)"
        assert ins != "ARG", f"no build args (a secret must never be a build arg): ARG {rest}"
        assert "type=secret" not in rest and "type=ssh" not in rest, f"{ins} {rest}"
        if ins == "COPY":
            parts = shlex.split(rest)
            if any(p.startswith("--from=") for p in parts):
                continue
            sources = [p for p in parts if not p.startswith("--")][:-1]
            for src in sources:
                assert src.rstrip("/") in ALLOWED_COPY_SOURCES, f"COPY of {src!r} into the image"
        if ins == "ENV":
            for name, value in re.findall(r"([A-Z_][A-Z0-9_]*)=(\S+)", rest):
                if SECRETISH.search(name):
                    assert value.startswith("/run/secrets/"), (
                        f"ENV {name} must be a runtime mount path, not a value"
                    )


def test_healthcheck_uses_the_no_data_route(dockerfile):
    checks = [rest for ins, rest in dockerfile if ins == "HEALTHCHECK"]
    assert len(checks) == 1 and "hq_relay.healthcheck" in checks[0]
    src = (RELAY / "hq_relay" / "healthcheck.py").read_text()
    assert "/v1/health" in src and "127.0.0.1" in src


def test_writable_paths_are_only_the_data_dir(dockerfile):
    env = " ".join(rest for ins, rest in dockerfile if ins == "ENV")
    assert "PYTHONDONTWRITEBYTECODE=1" in env and "HQ_RELAY_DB=/data/relay.db" in env
    assert [rest for ins, rest in dockerfile if ins == "VOLUME"] == ['["/data"]']


def test_dockerignore_is_an_allowlist():
    lines = [l.strip() for l in (RELAY / ".dockerignore").read_text().splitlines()]
    lines = [l for l in lines if l and not l.startswith("#")]
    assert lines[0] == "*", "the context starts empty"
    reincluded = {l[1:].split("/")[0] for l in lines if l.startswith("!")}
    assert reincluded == ALLOWED_COPY_SOURCES, reincluded


def test_requirements_are_hash_pinned():
    text = (RELAY / "requirements.txt").read_text()
    reqs = re.findall(r"^([A-Za-z0-9_.-]+)==([^ \\]+)", text, flags=re.M)
    assert reqs and dict(reqs).get("cryptography") == "44.0.3", reqs
    for block in re.split(r"\n(?=[A-Za-z])", text.strip()):
        if block.startswith("#"):
            continue
        assert "--hash=sha256:" in block, block.splitlines()[0]


def test_no_key_material_in_packaging_files():
    for name in ("Dockerfile", "docker-compose.yml", ".dockerignore", "requirements.txt"):
        text = (RELAY / name).read_text()
        assert not KEY_MATERIAL.search(text), name


# -- docker-compose.yml (Coolify) -----------------------------------------------------------------


def test_compose_isolation_and_privileges(service, compose):
    # condition 1: its own network only, nothing published on the host
    for forbidden in ("networks", "network_mode", "ports", "links", "external_links", "extra_hosts",
                      "pid", "ipc", "userns_mode", "devices", "cap_add", "volumes_from"):
        assert forbidden not in service, forbidden
    assert "networks" not in compose, "no shared or external networks"
    assert service["expose"] == ["8787"]
    # condition 2
    uid, _, gid = str(service["user"]).partition(":")
    assert uid.isdigit() and int(uid) != 0 and gid.isdigit() and int(gid) != 0
    assert service["read_only"] is True
    assert service["cap_drop"] == ["ALL"]
    assert "no-new-privileges:true" in service["security_opt"]
    assert service.get("privileged", False) is False
    assert all(t.startswith("/tmp:") and "noexec" in t for t in service["tmpfs"])


def test_compose_mounts_are_the_data_volume_and_the_read_only_key(service, compose):
    vols = service["volumes"]
    assert all(isinstance(v, dict) for v in vols), "long syntax only (explicit read_only)"
    by_target = {v["target"]: v for v in vols}
    assert set(by_target) == {"/data", "/run/secrets/fcm-service-account.json"}
    data = by_target["/data"]
    assert data["type"] == "volume" and data["source"] in compose["volumes"]
    key = by_target["/run/secrets/fcm-service-account.json"]
    assert key["type"] == "bind" and key["read_only"] is True
    assert key["bind"]["create_host_path"] is False
    assert key["source"].startswith("/data/hq-relay/secrets/")
    for v in vols:
        assert "docker.sock" not in str(v.get("source", "")), v
        assert "content" not in v, "the key is never inline in the compose file"


def test_compose_limits(service):
    assert service["mem_limit"] == "256m" and service["memswap_limit"] == "256m"
    assert 0 < float(service["cpus"]) <= 1
    assert 0 < int(service["pids_limit"]) <= 128


def test_compose_env_carries_no_secret_values(service):
    env = service["environment"]
    assert isinstance(env, dict)
    for name, value in env.items():
        if SECRETISH.search(name):
            assert str(value).startswith("/run/secrets/"), name
    assert env["HQ_RELAY_FCM_CREDENTIALS"] == "/run/secrets/fcm-service-account.json"
    assert "env_file" not in service
    assert "args" not in service["build"], "no build args"


def test_compose_healthcheck(service):
    assert service["healthcheck"]["test"] == ["CMD", "python", "-m", "hq_relay.healthcheck"]


def test_bin_test_ignores_an_inherited_pythonpath():
    """Host fix (C3 review): an inherited PYTHONPATH made pip skip cffi in a fresh venv, so pip and
    pytest both run with ``env -u PYTHONPATH``."""
    script = (RELAY / "bin" / "test").read_text()
    runs = [ln.strip() for ln in script.splitlines()
            if not ln.strip().startswith("#") and ('-m pip ' in ln or '-m pytest' in ln)]
    assert len(runs) == 2, runs
    for ln in runs:
        assert "env -u PYTHONPATH " in ln, ln
