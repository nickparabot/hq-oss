"""Chat artifacts v1, box side: the ``chart`` block's spec, its limits and its text rendering.

The block is carried by the ``hq_chart`` agent tool (``tools.py``): the tool's arguments are the
spec, and its result is :func:`fallback` — the same text an app that does not know the block shows.
So the numbers a human reads are produced by the box, not by the model, and cannot disagree with
the bars.

Rules, mirrored in ``src/chat/artifact.ts`` and pinned on both sides by
``src/chat/fixtures/chart-golden.json``:

* Nothing executes, nothing is fetched (SR-25): a spec is data.
* Every string is stripped of control/format characters (bidi overrides, zero-width, BOM, C0/C1)
  and capped; a spec that breaks any limit is refused whole, with a code the agent can act on.
* Numbers are non-negative, at most ``LIMITS["value"]``, and quantized to one decimal the same way
  on both sides (``floor(v * 10 + 0.5) / 10``), because Python's ``round()`` is banker's rounding.

Contract doc: ``docs/protocol/chat-artifacts.md``.
"""
from __future__ import annotations

import math
import re
from typing import Any, Optional

KIND = "chart"
VERSION = 1
TOOL_NAME = "hq_chart"

# Mirrored in src/chat/artifact.ts (LIMITS). A phone-width chart holds this much; more is a table.
LIMITS = {
    "title": 120,
    "subtitle": 160,
    "unit": 8,
    "y_label": 60,
    "x_labels": 12,
    "x_label": 24,
    "series": 4,
    "series_label": 40,
    "annotations": 2,
    "annotation_text": 80,
    "value": 1_000_000,
}

# C0/C1 controls (tab, newline and their friends aside: those collapse to a space), bidi overrides,
# zero-width joiners, line/paragraph separators, BOM.
UNSAFE = re.compile("[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]")


class ChartError(ValueError):
    """A spec the box refuses. ``code`` is what the agent is told; ``detail`` says the limit."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.code = code
        self.detail = detail


def clean(value: Any, limit: int) -> str:
    """One line of plain text: unsafe characters gone, whitespace collapsed, capped.

    Same three steps, in the same order, as ``clean`` in ``src/chat/artifact.ts``.
    """
    if not isinstance(value, str):
        return ""
    return " ".join(UNSAFE.sub("", value).split())[:limit]


def quantize(value: float) -> float:
    """One decimal, rounded half up (not Python's round(), which is banker's rounding)."""
    return math.floor(value * 10 + 0.5) / 10


def format_value(value: float) -> str:
    """"62", "62.5", "0.3": no trailing zeros, no exponent, no locale."""
    q = quantize(value)
    return str(int(q)) if q == int(q) else repr(q)


def _number(value: Any) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    v = float(value)
    if not math.isfinite(v) or v < 0 or v > LIMITS["value"]:
        return None
    return quantize(v)


def _strings(value: Any, limit: int, chars: int) -> list[str]:
    if not isinstance(value, list) or not 1 <= len(value) <= limit:
        raise ChartError("bad_x", f"x must be a list of 1 to {limit} labels")
    out = []
    for v in value:
        s = clean(v, chars)
        if not s:
            raise ChartError("bad_x", f"every x label must be 1 to {chars} characters")
        out.append(s)
    return out


def _series(value: Any, count: int) -> list[dict]:
    if not isinstance(value, list) or not 1 <= len(value) <= LIMITS["series"]:
        raise ChartError("bad_series", f"series must be a list of 1 to {LIMITS['series']} entries")
    out = []
    for raw in value:
        if not isinstance(raw, dict):
            raise ChartError("bad_series", "every series is an object with label and values")
        label = clean(raw.get("label"), LIMITS["series_label"])
        values = raw.get("values")
        if not isinstance(values, list) or len(values) != count:
            raise ChartError("bad_series", f"every series needs exactly {count} values, one per x label")
        numbers = []
        for v in values:
            n = _number(v)
            if n is None:
                raise ChartError("bad_value", f"values must be numbers from 0 to {LIMITS['value']}")
            numbers.append(n)
        out.append({"label": label, "values": numbers})
    return out


def _annotations(value: Any, count: int) -> list[dict]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > LIMITS["annotations"]:
        raise ChartError("bad_annotation", f"at most {LIMITS['annotations']} annotations")
    out = []
    for raw in value:
        if not isinstance(raw, dict):
            raise ChartError("bad_annotation", "every annotation is an object with x and text")
        text = clean(raw.get("text"), LIMITS["annotation_text"])
        at = raw.get("x")
        if not isinstance(at, int) or isinstance(at, bool) or not 0 <= at < count:
            raise ChartError("bad_annotation", f"an annotation's x must be an index from 0 to {count - 1}")
        if not text:
            raise ChartError("bad_annotation", f"every annotation needs 1 to {LIMITS['annotation_text']} characters")
        out.append({"x": at, "text": text})
    return out


def parse_spec(raw: Any) -> dict:
    """The spec, cleaned and checked, or :class:`ChartError`. The whole spec or nothing."""
    if not isinstance(raw, dict):
        raise ChartError("bad_chart", "a chart is an object")
    title = clean(raw.get("title"), LIMITS["title"])
    if not title:
        raise ChartError("title_required", f"title must be 1 to {LIMITS['title']} characters")
    x = _strings(raw.get("x"), LIMITS["x_labels"], LIMITS["x_label"])
    series = _series(raw.get("series"), len(x))
    annotations = _annotations(raw.get("annotations"), len(x))
    spec: dict = {"title": title, "x": x, "series": series}
    subtitle = clean(raw.get("subtitle"), LIMITS["subtitle"])
    if subtitle:
        spec["subtitle"] = subtitle
    unit = clean(raw.get("unit"), LIMITS["unit"])
    if unit:
        spec["unit"] = unit
    y_label = clean(raw.get("yLabel") or raw.get("y_label"), LIMITS["y_label"])
    if y_label:
        spec["yLabel"] = y_label
    if annotations:
        spec["annotations"] = annotations
    return spec


def fallback(spec: dict) -> str:
    """The text rendering: title line, one line per series, one line per note.

    Pinned by ``src/chat/fixtures/chart-golden.json`` against ``chartFallback`` in
    ``src/chat/artifact.ts``; both sides must produce these exact bytes.
    """
    unit = spec.get("unit") or ""
    lines = [f"{spec['title']} — {spec['subtitle']}" if spec.get("subtitle") else spec["title"]]
    for s in spec["series"]:
        pairs = " · ".join(f"{spec['x'][i]} {format_value(v)}{unit}" for i, v in enumerate(s["values"]))
        label = s.get("label") or ""
        lines.append(f"{label}: {pairs}" if label else pairs)
    for note in spec.get("annotations") or []:
        lines.append(f"Note: {note['text']}")
    return "\n".join(lines)


def block(raw: Any) -> dict:
    """The whole ``artifact`` block: ``{v, kind, spec, fallback}``."""
    spec = parse_spec(raw)
    return {"v": VERSION, "kind": KIND, "spec": spec, "fallback": fallback(spec)}
