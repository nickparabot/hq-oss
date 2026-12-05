"""D9 routes: HQ Projects under ``/api/plugins/hq/projects`` (spec Part C, C.7; AC-P2 to AC-P10, AC-P24).

    GET    projects                    ?include_archived=0|1
    POST   projects                    {client_ref, name, emoji?, color?, folder_path?}
    PATCH  projects/prj_<22>           {if_rev, name?, emoji?, color?, folder_path?, archived?}
    DELETE projects/prj_<22>
    POST   projects/membership         {kind: "session", profile, member_id, project_id | null}
    GET    projects/prj_<22>/chats     ?limit=1..200&before=<next>&include_archived=0|1
    GET    projects/folders            (D9b) {roots: [label], folders: [{path, label, last_commit_at}]}

Linked folders (D9b, HQ-RS-8): ``folders.scan`` builds the picker list AND gates every
``folder_path`` write (A-7); every project body re-checks its stored folder (RC-C4). Device sessions only: the owner comes
from the CALLER's ``devices.owner_id`` (HQ-RS-7), so an operator session has no owner and gets
``403 device_scope``, as does a device with an empty owner (audited, fails closed). A pinned device
(``Device.profile``) sees and files only its own profile's chats and manages nothing (HQ-RS-13).

Every input is validated before any path or database use (HQ-RS-14). Every write is audited with
device id, route, project id and result only: never a name, a path, or a profile string the client
sent (A-6, AC-P10). New edge rows: spec C.7 "Edge" (Anton, AC-P11).
"""
from __future__ import annotations

import json
from typing import Any, Callable, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from . import audit as _audit
from . import folders as _folders
from . import projects as _p
from .constants import PROJECT_WRITES_PER_WINDOW, PROJECT_WRITES_WINDOW_S
from .ratelimit import SlidingWindowLimiter

write_limiter = SlidingWindowLimiter(PROJECT_WRITES_PER_WINDOW, PROJECT_WRITES_WINDOW_S)  # per device
_MAX_BODY = 4096  # the edge caps bodies at 4 KB (C.7); the connector refuses more on its own too


def reset_limits() -> None:
    write_limiter.reset()


def _err(status: int, code: str, headers: Optional[dict] = None) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status, headers={"Cache-Control": "no-store", **(headers or {})})


def _ok(content: Any, status: int = 200) -> JSONResponse:
    return JSONResponse(content, status_code=status, headers={"Cache-Control": "no-store"})


def _flag(value: Optional[str]) -> bool:
    return value in ("1", "true")


class _Refused(Exception):
    def __init__(self, response: JSONResponse):
        super().__init__("refused")
        self.response = response


def add_routes(router: APIRouter, provider: Callable[[], Any], session: Callable[[Request], Any],
               device_id_of: Callable[[Any], Optional[str]]) -> None:
    from .routes_briefs import read_limiter  # reads share the existing 240 / 10 min per device (C.7)

    def caller(request: Request, route: str, *, write: bool):
        sess = session(request)
        device_id = device_id_of(sess)
        if device_id is None:
            _audit.audit("projects", route=route, outcome="403", reason="not_device")
            raise _Refused(_err(403, "device_scope"))
        p = provider()
        device = p.store.get_device(device_id)
        if device is None or device.status != "active":  # the provider already refused these
            raise HTTPException(status_code=401, detail="Unauthorized")
        limiter = write_limiter if write else read_limiter
        if not limiter.allow(device.id):
            _audit.audit("projects_rate_limited", device_id=device.id, route=route, outcome="429")
            raise _Refused(_err(429, "rate_limited", {"Retry-After": "60"}))
        if not device.owner_id:
            _audit.audit("projects", device_id=device.id, route=route, outcome="403", reason="empty_owner")
            raise _Refused(_err(403, "device_scope"))
        return p, device

    def manage_only(device, route: str) -> None:
        if device.profile:
            _audit.audit("projects", device_id=device.id, route=route, outcome="403", reason="pinned_device")
            raise _Refused(_err(403, "device_scope"))

    async def body_of(request: Request) -> dict:
        raw = await request.body()
        if len(raw) > _MAX_BODY:
            raise _p.ProjectError(413, "body_too_large")
        try:
            body = json.loads(raw or b"{}")
        except ValueError:
            raise _p.ProjectError(400, "bad_json") from None
        if not isinstance(body, dict):
            raise _p.ProjectError(400, "bad_json")
        return body

    def refused(device, route: str, exc: _p.ProjectError, project_id: Optional[str] = None) -> JSONResponse:
        _audit.audit("projects", device_id=device.id, route=route, project_id=project_id, outcome=str(exc.status),
                     reason=exc.reason)
        return _err(exc.status, exc.code)

    # ---- reads --------------------------------------------------------------------------------------

    @router.get("/projects")
    async def projects_list(request: Request, include_archived: Optional[str] = None) -> Any:
        try:
            p, device = caller(request, "list", write=False)
        except _Refused as r:
            return r.response
        return _ok(_p.Projects(p.store).list(device.owner_id, include_archived=_flag(include_archived),
                                             allowed_profile=device.profile or None))

    @router.get("/projects/folders")
    async def project_folders(request: Request) -> Any:
        """D9b (C.7): what an unpinned device may link, from the operator's ``folder_roots``."""
        try:
            p, device = caller(request, "folders", write=False)
            manage_only(device, "folders")  # HQ-RS-13: pinned devices link nothing
        except _Refused as r:
            return r.response
        return _ok(_folders.scan().as_dict())

    @router.get("/projects/{project_id}/chats")
    async def project_chats(project_id: str, request: Request, limit: Optional[str] = None,
                            before: Optional[str] = None, include_archived: Optional[str] = None) -> Any:
        try:
            p, device = caller(request, "chats", write=False)
        except _Refused as r:
            return r.response
        try:  # HQ-RS-14: every input before any file or database
            _p.validate_project_id(project_id)
            n = _p.validate_limit(limit)
            return _ok(_p.Projects(p.store).chats(
                device.owner_id, project_id, device_id=device.id, allowed_profile=device.profile or None, limit=n,
                before=before or None, include_archived=_flag(include_archived)))
        except _p.ProjectError as exc:
            return _err(exc.status, exc.code)

    # ---- writes -------------------------------------------------------------------------------------

    @router.post("/projects")
    async def project_create(request: Request) -> Any:
        try:
            p, device = caller(request, "create", write=True)
            manage_only(device, "create")
        except _Refused as r:
            return r.response
        try:
            body = await body_of(request)
            client_ref = _p.validate_client_ref(body.get("client_ref"))
            name = _p.clean_name(body.get("name"))
            emoji = _p.clean_emoji(body.get("emoji"))
            color = _p.clean_color(body.get("color"))
            folder = _p.check_folder_path(body.get("folder_path"))
            project, created = _p.Projects(p.store).create(
                device.owner_id, device_id=device.id, client_ref=client_ref, name=name, emoji=emoji, color=color,
                folder_path=folder)
        except _p.ProjectError as exc:
            return refused(device, "create", exc)
        _audit.audit("projects", device_id=device.id, route="create", project_id=project.id, outcome="ok",
                     result="created" if created else "replayed",
                     folder="set" if folder else "none")
        return _ok(project.as_dict(0 if created else _member_count(p, device, project.id)), 201 if created else 200)

    @router.patch("/projects/{project_id}")
    async def project_update(project_id: str, request: Request) -> Any:
        try:
            p, device = caller(request, "update", write=True)
            manage_only(device, "update")
        except _Refused as r:
            return r.response
        shown = project_id if _p.PROJECT_ID_RE.fullmatch(project_id) else "invalid"
        try:
            _p.validate_project_id(project_id)
            body = await body_of(request)
            if_rev = body.get("if_rev")
            if not isinstance(if_rev, int) or isinstance(if_rev, bool) or if_rev < 1:
                raise _p.ProjectError(422, "bad_rev")
            changes: dict[str, Any] = {}
            if "name" in body:
                changes["name"] = _p.clean_name(body["name"])
            if "emoji" in body:
                changes["emoji"] = _p.clean_emoji(body["emoji"])
            if "color" in body:
                changes["color"] = _p.clean_color(body["color"])
            if "folder_path" in body:
                changes["folder_path"] = _p.check_folder_path(body["folder_path"])
            if "archived" in body:
                if not isinstance(body["archived"], bool):
                    raise _p.ProjectError(422, "bad_archived")
                changes["archived"] = body["archived"]
            project = _p.Projects(p.store).update(device.owner_id, project_id, if_rev=if_rev, changes=changes)
        except _p.ProjectError as exc:
            return refused(device, "update", exc, shown)
        _audit.audit("projects", device_id=device.id, route="update", project_id=project.id, outcome="ok",
                     folder=None if "folder_path" not in changes
                     else ("cleared" if not changes["folder_path"] else "set"))
        return _ok(project.as_dict(_member_count(p, device, project.id)))

    @router.delete("/projects/{project_id}")
    async def project_delete(project_id: str, request: Request) -> Any:
        try:
            p, device = caller(request, "delete", write=True)
            manage_only(device, "delete")
        except _Refused as r:
            return r.response
        shown = project_id if _p.PROJECT_ID_RE.fullmatch(project_id) else "invalid"
        try:
            _p.validate_project_id(project_id)
            removed = _p.Projects(p.store).delete(device.owner_id, project_id)
        except _p.ProjectError as exc:
            return refused(device, "delete", exc, shown)
        _audit.audit("projects", device_id=device.id, route="delete", project_id=project_id, outcome="ok",
                     count=removed)
        return _ok({"deleted": project_id, "members_removed": removed})

    @router.post("/projects/membership")
    async def project_membership(request: Request) -> Any:
        try:
            p, device = caller(request, "membership", write=True)
        except _Refused as r:
            return r.response
        shown: Optional[str] = None
        try:
            body = await body_of(request)
            if body.get("kind", "session") != "session":  # rooms (B2) later; the column exists now
                raise _p.ProjectError(422, "not_movable", "bad_kind")
            raw_project = body.get("project_id")
            project_id = None if raw_project is None else _p.validate_project_id(raw_project)
            shown = project_id
            profile = body.get("profile")
            if device.profile and profile != device.profile:
                # HQ-RS-13: the same answer as an unknown project, so a pinned device learns nothing
                # about other profiles (and an invalid profile is never echoed or audited).
                raise _p.ProjectError(404, "unknown_project", "other_profile")
            if not _p.profile_is_well_formed(profile):
                raise _p.ProjectError(422, "not_movable", "bad_profile")
            member_id = _p.validate_member_id(body.get("member_id"))
            root = _p.resolve_movable(profile, member_id)  # that profile's own state.db, read-only
            member, previous = _p.Projects(p.store).set_membership(
                device.owner_id, device_id=device.id, profile=profile, member_id=root, project_id=project_id)
        except _p.ProjectError as exc:
            return refused(device, "membership", exc, shown)
        _audit.audit("projects", device_id=device.id, route="membership", project_id=project_id or previous,
                     outcome="ok", result="removed" if member is None else "set")
        return _ok({"member": member, "previous_project_id": previous})


def _member_count(p, device, project_id: str) -> int:
    from .projects import _member_count as count
    with p.store._conn() as conn:
        return count(conn, device.owner_id, project_id, device.profile or None)


__all__ = ["add_routes", "reset_limits", "write_limiter"]
