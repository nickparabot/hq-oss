"""Agent tools of the ``hq`` toolset that write to the phone's surfaces.

``hq_brief_publish`` (A8 / PRD S9, AC-53): the same feed as ``hermes hq brief publish``, for an
agent that writes the brief in its own turn.

Anton A8 N-7:

* **Opt-in per profile.** The tool is offered only to a profile whose own ``config.yaml`` says::

      hq:
        brief_tool: true

  (the default profile reads the root ``config.yaml``). Every other profile never sees it: the
  registry's ``check_fn`` hides it, and the handler refuses again (``hq_tool_disabled``) in case a
  stale tool list still names it.
* **Rate limited.** At most ``TOOL_LIMIT_PER_HOUR`` (10) publishes per profile per rolling hour,
  counted in ``hq.db`` so it holds across processes and restarts (``rate_limited``).

``hq_chart`` (chat artifacts v1, ``docs/protocol/chat-artifacts.md``): the typed ``chart`` block in
a chat reply. Not gated and not rate limited, because it writes nothing anywhere: it validates the
spec (``chart.py``) and returns its text rendering, which is also what an app that does not know
the block shows. The phone renders the block from the tool's arguments.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Callable, Optional

from . import chart
from .briefs import KINDS, MAX_BODY_BYTES, TOOL_LIMIT_PER_HOUR, BriefError, BriefLog
from .chart import LIMITS
from .hooks import current_profile

TOOLSET = "hq"
OPT_IN_KEY = "brief_tool"

BRIEF_PUBLISH_SCHEMA = {
    "name": "hq_brief_publish",
    "description": (
        "Publish a daily or weekly brief to the HQ mobile app's Briefs feed. The brief is Markdown "
        "(headings, lists, tables, links). To ask the human to decide something, put "
        "hq-decision:<item_ref> on its own line, where item_ref is an open inbox item (for example "
        "kanban:<board>:<task_id> for a blocked card); the app shows it as a decision chip that "
        "opens the normal approval flow. A brief never answers or approves anything itself. "
        f"At most {TOOL_LIMIT_PER_HOUR} briefs per hour."),
    "parameters": {
        "type": "object",
        "properties": {
            "title": {"type": "string", "description": "Short title, at most 120 characters."},
            "kind": {"type": "string", "enum": list(KINDS)},
            "markdown": {"type": "string", "description": f"The brief, Markdown, at most {MAX_BODY_BYTES // 1024} KiB."},
        },
        "required": ["title", "kind", "markdown"],
    },
}


def profile_config_path(profile: Optional[str] = None) -> Path:
    from .store import hermes_root
    name = profile or current_profile()
    root = hermes_root()
    return root / "config.yaml" if name == "default" else root / "profiles" / name / "config.yaml"


def tool_enabled(profile: Optional[str] = None) -> bool:
    """True only when the profile's own config sets ``hq.brief_tool: true`` (exactly ``true``)."""
    from .config import _load_yaml
    try:
        cfg = _load_yaml(profile_config_path(profile))
    except Exception:
        return False
    section = cfg.get("hq") if isinstance(cfg, dict) else None
    return isinstance(section, dict) and section.get(OPT_IN_KEY) is True


def make_brief_publish(store_factory: Callable[[], Any],
                       enabled: Callable[[], bool] = tool_enabled) -> Callable[..., str]:
    def handle(args: dict, **_kw) -> str:
        args = args or {}
        if not enabled():
            return json.dumps({"ok": False, "error": "hq_tool_disabled"})
        try:
            b = BriefLog(store_factory()).publish(kind=str(args.get("kind") or ""), title=str(args.get("title") or ""),
                                                  body=args.get("markdown"),
                                                  profile=current_profile(),
                                                  hourly_limit=TOOL_LIMIT_PER_HOUR)
        except BriefError as exc:
            out: dict = {"ok": False, "error": exc.code}
            if exc.code == "rate_limited":
                out["limit_per_hour"] = TOOL_LIMIT_PER_HOUR
            return json.dumps(out)
        return json.dumps({"ok": True, "brief": b.summary()})
    return handle


CHART_SCHEMA = {
    "name": "hq_chart",
    "description": (
        "Show a chart in the HQ mobile chat, in the reply where you call it. The phone draws the bars "
        "natively from these arguments; every client that does not know the chart gets the same "
        "numbers as text, which is also what you get back from this tool. Use it for a small, "
        f"already-aggregated comparison: 1 to {LIMITS['x_labels']} categories on the x axis, 1 to "
        f"{LIMITS['series']} series, one value per category per series. No HTML, no images, no URLs. "
        "Say what the chart shows in one sentence of your reply as well."),
    "parameters": {
        "type": "object",
        "properties": {
            "title": {"type": "string", "description": f"The chart's title, at most {LIMITS['title']} characters."},
            "subtitle": {"type": "string", "description": f"One line under the title, e.g. the sample (at most {LIMITS['subtitle']} characters)."},
            "unit": {"type": "string", "description": "Appended to every value, e.g. \"%\" or \" orders\"."},
            "yLabel": {"type": "string", "description": "What the bars measure, shown above the plot, e.g. \"% of respondents\"."},
            "x": {"type": "array", "items": {"type": "string"},
                  "description": f"The categories, 1 to {LIMITS['x_labels']}, each at most {LIMITS['x_label']} characters, shortest first if they are words."},
            "series": {
                "type": "array",
                "description": f"1 to {LIMITS['series']} series. Each has a label and exactly one value per x category.",
                "items": {
                    "type": "object",
                    "properties": {
                        "label": {"type": "string", "description": f"Series name, at most {LIMITS['series_label']} characters."},
                        "values": {"type": "array", "items": {"type": "number"},
                                   "description": f"One number per x category, 0 to {LIMITS['value']}."},
                    },
                    "required": ["label", "values"],
                },
            },
            "annotations": {
                "type": "array",
                "description": f"At most {LIMITS['annotations']} notes, each on one category.",
                "items": {
                    "type": "object",
                    "properties": {
                        "x": {"type": "integer", "description": "Index into x, starting at 0."},
                        "text": {"type": "string", "description": f"At most {LIMITS['annotation_text']} characters."},
                    },
                    "required": ["x", "text"],
                },
            },
        },
        "required": ["title", "x", "series"],
    },
}


def make_chart() -> Callable[..., str]:
    """The chart block's box side: validate the spec, return its text rendering.

    The result is the fallback an app without chart support shows (and the "numbers" panel in an
    app with it), so it is plain text, not JSON. A refused spec comes back as JSON with a code and
    the limit it broke, and nothing is drawn on the phone.
    """
    def handle(args: dict, **_kw) -> str:
        try:
            return chart.fallback(chart.parse_spec(args or {}))
        except chart.ChartError as exc:
            return json.dumps({"ok": False, "error": exc.code, "detail": exc.detail})
        except Exception:  # an observer-style guard: a tool must never break the turn
            return json.dumps({"ok": False, "error": "bad_chart"})
    return handle


def register(ctx, provider: Optional[Any]) -> None:
    from .store import Store
    factory = (lambda: provider.store) if provider is not None else Store
    ctx.register_tool(name="hq_brief_publish", toolset=TOOLSET, schema=BRIEF_PUBLISH_SCHEMA,
                      handler=make_brief_publish(factory), check_fn=tool_enabled,
                      description=BRIEF_PUBLISH_SCHEMA["description"], emoji="📰")
    ctx.register_tool(name=chart.TOOL_NAME, toolset=TOOLSET, schema=CHART_SCHEMA,
                      handler=make_chart(), description=CHART_SCHEMA["description"], emoji="📊")
