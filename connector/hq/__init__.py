"""hq-connector: Hermes user plugin serving the HQ mobile app (device pairing + hq-device auth).

Core lives in ``hq_connector/``; it is loaded under the fixed module name ``hermes_hq_connector``
so the dashboard's plugin API (``dashboard/plugin_api.py``) shares the same instance.
"""
from __future__ import annotations

import importlib.util
import logging
import sys
from pathlib import Path

_log = logging.getLogger("hq_connector")
_CORE = "hermes_hq_connector"
#: This plugin copy's core package. The shared module must be *this* one, or the process is running
#: a different hq-connector build than the directory Hermes mounted (see ``_foreign_core``).
_CORE_DIR = (Path(__file__).resolve().parent / "hq_connector").resolve()


def _foreign_core(mod) -> str:
    """The ``__file__`` of an already-imported ``hermes_hq_connector`` that did **not** come from this
    plugin copy, or ``""`` when it is ours (or has no origin to compare).

    Two hq-connector directories in one discovery root (a ``*.bak`` copy is enough) make the plugin
    registry and the dashboard mount pick *different* copies: ``resolve_manifest_winners`` takes the
    last dir, ``_discover_dashboard_plugins`` the first. The first ``register()`` owns the fixed
    module name for the whole process, so the second copy silently runs the first copy's build.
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
        # Greppable, one line, both paths: a restart that lands here is serving the wrong build.
        _log.error(
            "hq-connector: two hq connector copies are installed in this process -- the shared "
            "module %s was loaded from %s, but this plugin copy is %s; the plugin-discovery winner "
            "is not the mounted copy, so this process may be serving the wrong build.",
            _CORE, foreign, str(_CORE_DIR))
    return mod


def register(ctx) -> None:
    _core().register(ctx)
