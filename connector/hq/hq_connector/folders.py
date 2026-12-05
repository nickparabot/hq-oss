"""D9b linked folders for HQ Projects (spec Part C v1.4, C.5 and C.9: HQ-RS-8, RC-C4, A-2, A-6, A-7).

A linked folder becomes ``session.create.cwd`` for a new chat in the project, so the agent loads
that tree's AGENTS.md / ``.hermes.md`` into its prompt. The folder is therefore an OPERATOR
decision: Nick lists roots in the ROOT ``config.yaml``::

    hq:
      projects:
        folder_roots:            # default: none, so no folder can be linked (A-2)
          - ~/work/hq
          - ~/work/zim-platform

The phone only ever picks from :func:`scan`. ONE function decides what is linkable (A-7):

- ``GET projects/folders`` returns :func:`scan`;
- a write (``POST projects`` / ``PATCH projects/prj_<22>`` with ``folder_path``) is accepted only
  when ``realpath(folder_path)`` is a path :func:`scan` lists at that moment (:func:`check_write`);
- every read of a stored folder (``GET projects`` and every project body we return) re-checks it
  against a fresh :func:`scan` (:func:`state`, RC-C4): ``allowed`` false gives ``path: ""``.

What :func:`scan` lists (HQ-RS-8): for each configured root that is an absolute, existing,
non-symlink directory outside every Hermes home, the root itself when it is a git work tree (and
nothing below it), otherwise each git work tree 1 or 2 levels below it whose every component is
a real (non-symlink) directory whose name doesn't start with ``.``. A work tree's own
subdirectories are never listed. Each listed path is re-checked with :func:`folder_problem` after
``realpath``, so a symlink or a ``..`` can't carry it out of its root.

No ``git`` process is ever run on a listed tree (a repo's own config can run commands, for
example ``core.fsmonitor``). A work tree is a ``.git`` directory holding ``HEAD``, or a ``.git``
file starting ``gitdir:``. ``last_commit_at`` is read from the HEAD reflog's last ``commit``
entry, else the reflog's or ``HEAD``'s mtime.

Audit (A-6): refusals carry a fixed reason code only (``folder_*`` below), never the submitted
path. Paths are validated for shape (string, absolute, no NUL, no ``.``/``..`` component, bounded
length) before any filesystem call (HQ-RS-14).
"""
from __future__ import annotations

import os
import re
import stat
from dataclasses import dataclass
from typing import Any, Iterable, Optional

from .store import hermes_root

MAX_ROOTS = 32
MAX_FOLDERS = 200          # entries returned by GET projects/folders
MAX_ENTRIES_PER_DIR = 500  # directory entries looked at per scanned directory
MAX_DEPTH = 2              # C.5: "up to 2 levels below it"
PATH_MAX = 1024  # far below the 4 KB body cap; real repo paths are short
_REFLOG_TAIL = 64 * 1024
_REFLOG_LINE = re.compile(r"[0-9a-f]{40,64} [0-9a-f]{40,64} [^\t]*? ([0-9]{1,12}) [+-][0-9]{4}\t(.*)")


@dataclass(frozen=True)
class Folder:
    path: str            # realpath
    label: str           # the folder name
    last_commit_at: int  # unix seconds, 0 when unknown

    def as_dict(self) -> dict:
        return {"path": self.path, "label": self.label, "last_commit_at": self.last_commit_at}


@dataclass(frozen=True)
class Scan:
    roots: tuple[str, ...]      # usable roots (realpaths), in config order
    folders: tuple[Folder, ...]

    @property
    def paths(self) -> frozenset[str]:
        return frozenset(f.path for f in self.folders)

    def as_dict(self) -> dict:
        return {"roots": [os.path.basename(r) or r for r in self.roots], "folders": [f.as_dict() for f in self.folders]}


class FolderRefused(Exception):
    """``reason`` is a fixed code, safe to audit (never the path)."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


# ---- config --------------------------------------------------------------------------------------

def configured_roots(cfg: Optional[dict] = None) -> list[str]:
    """``hq.projects.folder_roots`` from the ROOT config.yaml only: absolute paths (``~`` allowed),
    as written (not resolved). Empty by default (A-2)."""
    if cfg is None:
        from .config import root_config
        cfg = root_config()
    hq = cfg.get("hq") if isinstance(cfg, dict) else None
    projects = hq.get("projects") if isinstance(hq, dict) else None
    raw = projects.get("folder_roots") if isinstance(projects, dict) else None
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for item in raw[:MAX_ROOTS]:
        if isinstance(item, str) and item.strip() and "\x00" not in item:
            p = os.path.expanduser(item.strip())
            if os.path.isabs(p):
                out.append(os.path.normpath(p))
    return out


def _hermes_homes() -> list[str]:
    root = hermes_root()
    homes = [str(root)]
    try:
        homes += [str(p) for p in (root / "profiles").iterdir()]
    except OSError:
        pass
    out = []
    for h in homes:
        out.append(os.path.normpath(os.path.abspath(h)))
        try:
            out.append(os.path.realpath(h))
        except (OSError, ValueError):
            pass
    return list(dict.fromkeys(out))


def _within(path: str, root: str) -> bool:
    try:
        return os.path.commonpath([path, root]) == root
    except ValueError:
        return False


_TMP_PREFIXES = ("/tmp", "/var/tmp", "/dev/shm")  # same set hq.media.extra_roots refuses (media.py)


def _world_writable(path: str) -> Optional[str]:
    """``"world_writable"``/``"unreadable"`` walking ``path`` and its parents, else ``""``."""
    p = path
    while True:
        try:
            if os.stat(p).st_mode & stat.S_IWOTH:
                return "world_writable"
        except OSError:
            return "unreadable"
        parent = os.path.dirname(p)
        if parent == p:
            return ""
        p = parent


def root_problem(root: str, homes: Optional[list[str]] = None) -> str:
    """Why a configured root can't be used ('' when it can). Named by position in doctor output."""
    homes = _hermes_homes() if homes is None else homes
    try:
        st = os.lstat(root)
    except OSError:
        return "missing"
    if stat.S_ISLNK(st.st_mode):
        return "symlink"          # HQ-RS-8: a root that is itself a symlink is not a root
    if not stat.S_ISDIR(st.st_mode):
        return "not_a_directory"
    real = os.path.realpath(root)
    if real == os.sep:
        return "filesystem_root"
    if any(_within(real, h) for h in homes):
        return "hermes_home"
    # F2 (t_edc83025): a root must not be $HOME or an ancestor of it, a shared temp directory or
    # world-writable — the same shapes `hq.media.extra_roots` already refuses (media.root_problem,
    # N-1), with the same reason codes so the two allowlists never drift.
    try:
        home = os.path.realpath(os.path.expanduser("~"))
    except (OSError, ValueError):
        home = ""
    if home:
        if real == home:
            return "home"
        if _within(home, real):
            return "contains_home"
    if any(_within(real, t) for t in _TMP_PREFIXES):
        return "tmp"
    why = _world_writable(real)
    if why:
        return why
    return ""  # the dot-directory rule applies BELOW a root (HQ-RS-8); the root is the operator's pick


def root_findings(cfg: dict) -> list[tuple[str, str]]:
    """``[(position, reason)]`` for each configured root that is skipped (``hermes hq doctor``)."""
    homes = _hermes_homes()
    out = []
    for i, r in enumerate(configured_roots(cfg)):
        why = root_problem(r, homes)
        if why:
            out.append((f"#{i + 1}", why))
    return out


# ---- git work trees (no git process) ------------------------------------------------------------

def is_work_tree(path: str) -> bool:
    dot = os.path.join(path, ".git")
    try:
        st = os.lstat(dot)
    except OSError:
        return False
    if stat.S_ISDIR(st.st_mode):
        return os.path.isfile(os.path.join(dot, "HEAD"))
    if stat.S_ISREG(st.st_mode) and st.st_size <= 4096:
        try:
            with open(dot, "rb") as fh:
                return fh.read(8) == b"gitdir: "
        except OSError:
            return False
    return False


def _git_dir(path: str) -> Optional[str]:
    dot = os.path.join(path, ".git")
    if os.path.isdir(dot) and not os.path.islink(dot):
        return dot
    try:
        with open(dot, "rb") as fh:
            line = fh.read(4096).split(b"\n", 1)[0].decode("utf-8", "replace")
    except OSError:
        return None
    if not line.startswith("gitdir: "):
        return None
    target = line[len("gitdir: "):].strip()
    target = target if os.path.isabs(target) else os.path.join(path, target)
    return target if os.path.isdir(target) else None


def last_commit_at(path: str) -> int:
    gdir = _git_dir(path)
    if gdir is None:
        return 0
    reflog = os.path.join(gdir, "logs", "HEAD")
    try:
        with open(reflog, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - _REFLOG_TAIL))
            tail = fh.read().decode("utf-8", "replace").splitlines()
        for line in reversed(tail):
            m = _REFLOG_LINE.fullmatch(line)
            if m and m.group(2).startswith("commit"):
                return int(m.group(1))
        return int(os.stat(reflog).st_mtime)
    except OSError:
        pass
    try:
        return int(os.stat(os.path.join(gdir, "HEAD")).st_mtime)
    except OSError:
        return 0


# ---- the one check (A-7) ------------------------------------------------------------------------

def folder_problem(real: str, roots: Iterable[str], homes: list[str]) -> str:
    """HQ-RS-8 for an already-resolved path against usable root realpaths ('' when allowed)."""
    if any(_within(real, h) or _within(h, real) for h in homes):  # under it, or containing it
        return "folder_hermes_root"
    owner = next((r for r in roots if _within(real, r)), None)
    if owner is None:
        return "folder_outside_roots"
    rel = os.path.relpath(real, owner)
    parts = [] if rel == "." else rel.split(os.sep)
    if any(p.startswith(".") for p in parts):
        return "folder_dot_directory"
    if not os.path.isdir(real):
        return "folder_missing"
    if not is_work_tree(real):
        return "folder_not_git" if parts else "folder_root_not_git"
    if parts and is_work_tree(owner):
        return "folder_inside_root_repo"
    if len(parts) > MAX_DEPTH:
        return "folder_too_deep"
    return ""


def _usable_roots(cfg: Optional[dict], homes: list[str]) -> list[str]:
    out: list[str] = []
    for r in configured_roots(cfg):
        if root_problem(r, homes):
            continue
        real = os.path.realpath(r)
        if real not in out:
            out.append(real)
    return out


def _subdirs(path: str) -> list[str]:
    try:
        with os.scandir(path) as it:
            entries = []
            for i, e in enumerate(it):
                if i >= MAX_ENTRIES_PER_DIR:
                    break
                if e.name.startswith("."):
                    continue
                try:
                    if e.is_dir(follow_symlinks=False):  # a symlink is never followed by the scan
                        entries.append(e.path)
                except OSError:
                    continue
            return sorted(entries)
    except OSError:
        return []


def scan(cfg: Optional[dict] = None) -> Scan:
    """Every folder the phone may link right now. The same list gates every write (A-7)."""
    homes = _hermes_homes()
    roots = _usable_roots(cfg, homes)
    found: dict[str, Folder] = {}

    def offer(candidate: str) -> None:
        real = os.path.realpath(candidate)
        if real in found or folder_problem(real, roots, homes):
            return
        found[real] = Folder(path=real, label=os.path.basename(real) or real, last_commit_at=last_commit_at(real))

    for root in roots:
        if is_work_tree(root):
            offer(root)           # a root repo is offered as itself only
            continue
        for d1 in _subdirs(root):
            if is_work_tree(d1):
                offer(d1)
                continue
            for d2 in _subdirs(d1):
                if is_work_tree(d2):
                    offer(d2)
    folders = sorted(found.values(), key=lambda f: (-f.last_commit_at, f.path))[:MAX_FOLDERS]
    return Scan(roots=tuple(roots), folders=tuple(folders))


def _shape_ok(value: str) -> bool:
    if not 1 <= len(value) <= PATH_MAX or "\x00" in value or not value.startswith("/"):
        return False
    return all(part not in (".", "..") for part in value.split("/"))


def check_write(value: Any, cfg: Optional[dict] = None) -> str:
    """The realpath to store for a ``folder_path`` write ('' to unlink), or :class:`FolderRefused`.

    Shape first, before any filesystem call (HQ-RS-14); then ``realpath(value)`` must equal ``value``
    (a symlinked path is refused) and be one of the paths :func:`scan` returns at this moment (A-7).
    The reason code says which HQ-RS-8 rule failed; it is computed from the resolved path and never
    contains it (A-6)."""
    if value is None or value == "":
        return ""
    if not isinstance(value, str):
        raise FolderRefused("folder_bad_path")
    if not _shape_ok(value):
        raise FolderRefused("folder_traversal" if ".." in value.split("/") else "folder_bad_path")
    current = scan(cfg)
    if not current.roots:
        raise FolderRefused("folder_no_roots")
    try:
        real = os.path.realpath(value)
    except (OSError, ValueError):
        raise FolderRefused("folder_bad_path") from None
    # F1 (t_edc83025): the symlink test runs BEFORE the membership return. A submitted path that
    # does not resolve to itself (a symlinked leaf, or any symlinked component) is refused even when
    # the target is a listed folder: otherwise a work tree swapped for a symlink is silently stored
    # as the other tree, and the link a human thinks they made is not the one that took effect.
    # ``normpath`` only folds a trailing or repeated "/" (shape already refused "." and "..").
    why = folder_problem(real, current.roots, _hermes_homes())
    if not why and real != os.path.normpath(value):
        why = "folder_symlink"
    if why:
        raise FolderRefused(why)
    if real not in current.paths:
        raise FolderRefused("folder_not_listed")
    return real


def state(stored: str, current: Optional[Scan] = None) -> Optional[dict]:
    """RC-C4: ``{path, label, missing, allowed}`` for a stored link (None when there is none),
    re-checked against a fresh scan. ``path`` is ``""`` unless allowed. The stored value is kept."""
    if not stored:
        return None
    label = os.path.basename(stored.rstrip("/")) or stored
    missing = not os.path.lexists(stored) or not os.path.isdir(stored)
    allowed = False
    if not missing:
        current = scan() if current is None else current
        try:
            real = os.path.realpath(stored)
        except (OSError, ValueError):
            real = ""
        # The stored value is the realpath at link time: if it no longer resolves to itself, a
        # component was swapped for a symlink, which is refused even when it lands in a root.
        allowed = real == stored and real in current.paths
    return {"path": stored if allowed else "", "label": label, "missing": missing, "allowed": allowed}


__all__ = ["Folder", "FolderRefused", "MAX_DEPTH", "Scan", "check_write", "configured_roots", "folder_problem",
           "is_work_tree", "last_commit_at", "root_findings", "root_problem", "scan", "state"]
