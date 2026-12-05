"""Dashboard API for hq-connector, mounted by Hermes at ``/api/plugins/hq/``.

The core is shared with the plugin entry under the fixed module name ``hermes_hq_connector`` so the
dashboard process holds one copy of its state. That share is a hazard when two hq-connector
directories are installed in one discovery root: the plugin registry and the dashboard mount can
pick different copies, and the mounted api file then builds its router from the *other* copy's
``build_router()`` -- which, if that copy predates FU-B6, never installs the method guard. See
:func:`_install_guard_from_this_copy`.
"""
from __future__ import annotations

import importlib.util
import logging
import sys
from pathlib import Path

_log = logging.getLogger("hq_connector")
_CORE = "hermes_hq_connector"
#: A private second name for loading *this* copy's package without touching the shared module: the
#: router's provider lives in whichever copy ``register()`` ran first, so this copy must never take
#: over ``hermes_hq_connector``.
_LOCAL_CORE = "hermes_hq_connector__local"
_CORE_DIR = (Path(__file__).resolve().parent.parent / "hq_connector").resolve()


def _foreign_core(mod) -> str:
    """The ``__file__`` of the shared ``hermes_hq_connector`` when it is **not** this plugin copy.

    ``resolve_manifest_winners`` (plugin registry) takes the last directory with ``name: hq`` while
    ``_discover_dashboard_plugins`` takes the first, so a second copy -- a ``*.bak`` left in the
    plugins root is enough -- makes the registry load one copy and the dashboard mount the other.
    Empty string means the shared module is ours (or has no origin to compare).
    """
    origin = getattr(mod, "__file__", None)
    if not origin:
        return ""
    try:
        if Path(origin).resolve().parent == _CORE_DIR:
            return ""
    except OSError:  # pragma: no cover - unreadable path: treat as foreign, the safe reading
        pass
    return str(origin)


def _load_local_core():
    """This copy's ``hq_connector`` package, loaded under :data:`_LOCAL_CORE` (never the fixed name)."""
    mod = sys.modules.get(_LOCAL_CORE)
    if mod is not None:
        return mod
    spec = importlib.util.spec_from_file_location(
        _LOCAL_CORE, _CORE_DIR / "__init__.py", submodule_search_locations=[str(_CORE_DIR)])
    if spec is None or spec.loader is None:  # pragma: no cover
        raise ImportError(f"cannot load {_CORE_DIR}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[_LOCAL_CORE] = mod
    try:
        spec.loader.exec_module(mod)
    except BaseException:
        sys.modules.pop(_LOCAL_CORE, None)
        raise
    return mod


def _install_guard_from_this_copy() -> bool:
    """FU-B6 hardening: install the method guard from the *mounted* copy, even when the shared
    ``hermes_hq_connector`` came from a different (possibly pre-FU-B6) copy.

    The registry the guard patches (``tui_gateway.server._methods``) is process-global, so the
    wrapper this copy installs is the one dispatch calls. Idempotent: the wrapper carries
    ``_hq_guarded``, so an install that already happened (here or from the shared copy) is a no-op.
    """
    try:
        _load_local_core()._ensure_method_guard()
        return True
    except Exception as exc:  # never break the dashboard mount over a guard that could not install
        _log.error("hq-connector: could not install the FU-B6 method guard from the mounted copy: %s",
                   type(exc).__name__)
        return False


def _core():
    mod = sys.modules.get(_CORE)
    if mod is None:
        pkg = _CORE_DIR
        spec = importlib.util.spec_from_file_location(
            _CORE, pkg / "__init__.py", submodule_search_locations=[str(pkg)])
        if spec is None or spec.loader is None:  # pragma: no cover
            raise ImportError(f"cannot load {pkg}")
        mod = importlib.util.module_from_spec(spec)
        sys.modules[_CORE] = mod
        try:
            spec.loader.exec_module(mod)
        except BaseException:
            sys.modules.pop(_CORE, None)
            raise
        return mod
    foreign = _foreign_core(mod)
    if foreign:
        # Greppable, one line, both paths. The shared copy's build_router() may not install the
        # guard, so install it here from this copy before that router is built.
        _log.error(
            "hq-connector: two hq connector copies are installed in this process -- the shared "
            "module %s was loaded from %s, but this mounted plugin copy is %s; the plugin-discovery "
            "winner is not the mounted copy, so this process may be serving the wrong build. "
            "Installing the FU-B6 method guard from the mounted copy.",
            _CORE, foreign, str(_CORE_DIR))
        _install_guard_from_this_copy()
    return mod


router = _core().build_router()
