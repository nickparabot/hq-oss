"""The container packaging (R-BROKER-1, AC-44): static checks on broker/Dockerfile,
broker/docker-compose.yml, broker/.dockerignore and broker/requirements.txt. They run in bin/ci (the
broker pytest step) and fail if the image could run as root, carry a secret, or lose a containment
condition. The built image is exercised by broker/bin/container-smoke (needs Docker).
"""

from __future__ import annotations

import re
import shlex
from pathlib import Path

import pytest
import yaml

BROKER = Path(__file__).resolve().parents[1]
SECRETISH = re.compile(r"(?i)(key|secret|token|passw|credential|private|cert)")
KEY_MATERIAL = re.compile(
    r"(?i)(BEGIN [A-Z ]*PRIVATE KEY|ak_[A-Za-z0-9]{8}|whsec_[A-Za-z0-9]{8}|hqcb_[A-Za-z0-9_-]{8}|"
    r"uak_[A-Za-z0-9]{8})"
)
ALLOWED_COPY_SOURCES = {"requirements.txt", "hq_broker"}
SECRET_TARGETS = {
    "/run/secrets/hqc-user-id-key",
    "/run/secrets/composio-api-key",
    "/run/secrets/composio-webhook-secret",
}


def dockerfile_instructions(text: str) -> list[tuple[str, str]]:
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
    return dockerfile_instructions((BROKER / "Dockerfile").read_text())


@pytest.fixture(scope="module")
def compose() -> dict:
    return yaml.safe_load((BROKER / "docker-compose.yml").read_text())


@pytest.fixture(scope="module")
def service(compose) -> dict:
    assert list(compose["services"]) == ["hq-connect"], "one service only (condition 1)"
    return compose["services"]["hq-connect"]


def test_parser_sees_users_and_continuations():
    ins = dockerfile_instructions("FROM a@sha256:x\n# c\nRUN a \\\n  b\nUSER root\n")
    assert ins == [("FROM", "a@sha256:x"), ("RUN", "a  b"), ("USER", "root")]


def test_bases_are_slim_and_pinned_by_digest(dockerfile):
    froms = [rest.split()[0] for ins, rest in dockerfile if ins == "FROM"]
    assert froms
    for image in froms:
        assert re.fullmatch(r"[a-z0-9./-]+:[0-9][\w.-]*slim[\w.-]*@sha256:[0-9a-f]{64}", image), image
    assert len(set(froms)) == 1


def test_final_stage_runs_as_a_non_root_user_distinct_from_the_relay(dockerfile):
    _, final = stages(dockerfile)[-1]
    users = [rest for ins, rest in final if ins == "USER"]
    assert users
    uid, _, gid = users[-1].partition(":")
    assert uid.isdigit() and int(uid) != 0 and gid.isdigit() and int(gid) != 0
    assert uid != "10001", "not the relay's uid: host-side secret files stay unreadable across apps"
    after = final[[i for i, (ins, _) in enumerate(final) if ins == "USER"][-1] + 1:]
    assert all(ins != "RUN" for ins, _ in after)


def test_no_secret_reaches_the_build(dockerfile):
    for ins, rest in dockerfile:
        assert ins != "ADD"
        assert ins != "ARG", f"no build args: ARG {rest}"
        assert "type=secret" not in rest and "type=ssh" not in rest
        if ins == "COPY":
            parts = shlex.split(rest)
            if any(p.startswith("--from=") for p in parts):
                continue
            for src in [p for p in parts if not p.startswith("--")][:-1]:
                assert src.rstrip("/") in ALLOWED_COPY_SOURCES, f"COPY of {src!r}"
        if ins == "ENV":
            for name, value in re.findall(r"([A-Z_][A-Z0-9_]*)=(\S+)", rest):
                if SECRETISH.search(name):
                    assert name.endswith("_FILE") and value in SECRET_TARGETS, name


def test_secret_env_defaults_match_the_code(dockerfile):
    from hq_broker.config import SECRET_FILES

    env = dict(re.findall(r"([A-Z_][A-Z0-9_]*)=(\S+)",
                          " ".join(rest for ins, rest in dockerfile if ins == "ENV")))
    for var, default in SECRET_FILES.values():
        assert env[var] == default
    assert {d for _, d in SECRET_FILES.values()} == SECRET_TARGETS


def test_healthcheck_uses_the_no_data_route(dockerfile):
    checks = [rest for ins, rest in dockerfile if ins == "HEALTHCHECK"]
    assert len(checks) == 1 and "hq_broker.healthcheck" in checks[0]
    src = (BROKER / "hq_broker" / "healthcheck.py").read_text()
    assert "/healthz" in src and "127.0.0.1" in src


def test_writable_paths_are_only_the_data_dir(dockerfile):
    env = " ".join(rest for ins, rest in dockerfile if ins == "ENV")
    assert "PYTHONDONTWRITEBYTECODE=1" in env and "HQC_DB=/data/broker.db" in env
    assert [rest for ins, rest in dockerfile if ins == "VOLUME"] == ['["/data"]']


def test_dockerignore_is_an_allowlist():
    lines = [l.strip() for l in (BROKER / ".dockerignore").read_text().splitlines()]
    lines = [l for l in lines if l and not l.startswith("#")]
    assert lines[0] == "*"
    assert {l[1:].split("/")[0] for l in lines if l.startswith("!")} == ALLOWED_COPY_SOURCES


def test_requirements_are_hash_pinned_and_match_the_in_file():
    text = (BROKER / "requirements.txt").read_text()
    reqs = dict(re.findall(r"^([A-Za-z0-9_.-]+)==([^ \\]+)", text, flags=re.M))
    pinned = dict(re.findall(r"^([A-Za-z0-9_.-]+)==(\S+)",
                             (BROKER / "requirements.in").read_text(), flags=re.M))
    for name, version in pinned.items():
        assert reqs.get(name) == version, name
    for block in re.split(r"\n(?=[A-Za-z])", text.strip()):
        if not block.startswith("#"):
            assert "--hash=sha256:" in block, block.splitlines()[0]


def test_no_key_material_in_packaging_files():
    for name in ("Dockerfile", "docker-compose.yml", ".dockerignore", "requirements.txt",
                 "requirements.in"):
        assert not KEY_MATERIAL.search((BROKER / name).read_text()), name


def test_compose_isolation_and_privileges(service, compose):
    for forbidden in ("networks", "network_mode", "ports", "links", "external_links", "extra_hosts",
                      "pid", "ipc", "userns_mode", "devices", "cap_add", "volumes_from", "env_file"):
        assert forbidden not in service, forbidden
    assert "networks" not in compose
    assert service["expose"] == ["8790"]
    uid, _, gid = str(service["user"]).partition(":")
    assert uid.isdigit() and int(uid) != 0 and gid.isdigit() and int(gid) != 0
    assert service["read_only"] is True
    assert service["cap_drop"] == ["ALL"]
    assert "no-new-privileges:true" in service["security_opt"]
    assert service.get("privileged", False) is False
    assert all(t.startswith("/tmp:") and "noexec" in t for t in service["tmpfs"])


def test_compose_mounts_are_the_data_volume_and_read_only_secret_files(service, compose):
    vols = service["volumes"]
    assert all(isinstance(v, dict) for v in vols), "long syntax only"
    by_target = {v["target"]: v for v in vols}
    assert set(by_target) == {"/data"} | SECRET_TARGETS
    data = by_target["/data"]
    assert data["type"] == "volume" and data["source"] in compose["volumes"]
    for target in SECRET_TARGETS:
        m = by_target[target]
        assert m["type"] == "bind" and m["read_only"] is True
        assert m["bind"]["create_host_path"] is False
        assert m["source"].startswith("/data/hq-connect/secrets/")
        assert not m["source"].startswith("/data/hq-relay/")
    for v in vols:
        assert "docker.sock" not in str(v.get("source", ""))
        assert "content" not in v


def test_compose_limits(service):
    assert service["mem_limit"] == "256m" and service["memswap_limit"] == "256m"
    assert 0 < float(service["cpus"]) <= 1
    assert 0 < int(service["pids_limit"]) <= 128


def test_compose_env_carries_no_secret_values(service):
    env = service["environment"]
    assert isinstance(env, dict)
    for name, value in env.items():
        if SECRETISH.search(name):
            assert name.endswith("_FILE") and str(value) in SECRET_TARGETS, name
    assert "args" not in service["build"]


def test_compose_healthcheck(service):
    assert service["healthcheck"]["test"] == ["CMD", "python", "-m", "hq_broker.healthcheck"]


def test_bin_test_ignores_an_inherited_pythonpath():
    script = (BROKER / "bin" / "test").read_text()
    runs = [ln.strip() for ln in script.splitlines()
            if not ln.strip().startswith("#") and ("-m pip " in ln or "-m pytest" in ln)]
    assert len(runs) == 3, runs
    for ln in runs:
        assert "env -u PYTHONPATH " in ln, ln
