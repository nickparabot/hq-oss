"""Chat artifacts v1, box side: the ``chart`` block's spec, its limits, its text rendering, and the
``hq_chart`` tool that carries it.

The golden fixture is the app's own file (``src/chat/fixtures/chart-golden.json``), read here as
well: an app that does not know the block and the box that emitted it must produce the same bytes.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from hermes_hq_connector import chart, tools

REPO = Path(__file__).resolve().parents[2]
GOLDEN = json.loads((REPO / "src" / "chat" / "fixtures" / "chart-golden.json").read_text(encoding="utf-8"))

SPEC = {
    "title": "Tester feedback",
    "subtitle": "80 respondents, 3 attributes",
    "unit": "%",
    "yLabel": "% of respondents",
    "x": ["Speed", "Reliability", "Support"],
    "series": [{"label": "Matters most", "values": [62, 24, 14]}],
    "annotations": [{"x": 0, "text": "Speed is the top answer"}],
}
TEXT = ("Tester feedback — 80 respondents, 3 attributes\n"
        "Matters most: Speed 62% · Reliability 24% · Support 14%\n"
        "Note: Speed is the top answer")


# ---- the contract both sides are held to ---------------------------------------------------------

def test_golden_rendered_cases_match_the_app():
    assert len(GOLDEN["rendered"]) >= 3
    for case in GOLDEN["rendered"]:
        assert chart.fallback(chart.parse_spec(case["spec"])) == case["fallback"], case["name"]


def test_golden_refused_cases_are_refused():
    for spec in GOLDEN["refused"]:
        with pytest.raises(chart.ChartError):
            chart.parse_spec(spec)


def test_the_film_shape_renders_as_the_card_describes():
    spec = chart.parse_spec(SPEC)
    assert chart.fallback(spec) == TEXT
    assert chart.block(SPEC) == {"v": 1, "kind": "chart", "spec": spec, "fallback": TEXT}


# ---- limits --------------------------------------------------------------------------------------

def test_clean_strips_controls_bidi_and_zero_width_and_caps():
    assert chart.clean("  a\x00b\u202ec\u200bd\n\te  ", 40) == "abcd e"
    assert len(chart.clean("x" * 300, chart.LIMITS["title"])) == chart.LIMITS["title"]
    assert chart.clean(None, 10) == "" and chart.clean(42, 10) == ""


def test_values_are_formatted_the_same_way_as_the_app():
    assert [chart.format_value(v) for v in (62, 62.5, 0.25, 0, 1_000_000)] == ["62", "62.5", "0.3", "0", "1000000"]
    assert chart.quantize(0.25) == 0.3 and chart.quantize(12.34) == 12.3


@pytest.mark.parametrize("bad,code", [
    ({"title": "  "}, "title_required"),
    ({"x": []}, "bad_x"),
    ({"x": ["A"] + ["b"] * 12}, "bad_x"),
    ({"series": []}, "bad_series"),
    ({"series": [{"label": "s", "values": [1]}]}, "bad_series"),
    ({"series": [{"label": "s", "values": [1, 1, 1, 1, 1]}]}, "bad_series"),
    ({"series": [{"label": "s", "values": [1, -1, 1]}]}, "bad_value"),
    ({"series": [{"label": "s", "values": [1, 1_000_001, 1]}]}, "bad_value"),
    ({"series": [{"label": "s", "values": [1, True, 1]}]}, "bad_value"),
    ({"annotations": [{"x": 3, "text": "out of range"}]}, "bad_annotation"),
    ({"annotations": [{"x": 0, "text": "a"}, {"x": 0, "text": "b"}, {"x": 0, "text": "c"}]}, "bad_annotation"),
])
def test_a_spec_that_breaks_a_limit_is_refused_whole(bad, code):
    args = {**SPEC, **bad}
    with pytest.raises(chart.ChartError) as err:
        chart.parse_spec(args)
    assert err.value.code == code and err.value.detail


def test_long_strings_are_cut_not_refused():
    spec = chart.parse_spec({**SPEC, "title": "T" * 300, "subtitle": "S" * 300, "unit": "u" * 40})
    assert len(spec["title"]) == chart.LIMITS["title"]
    assert len(spec["subtitle"]) == chart.LIMITS["subtitle"]
    assert len(spec["unit"]) == chart.LIMITS["unit"]


def test_optional_parts_are_left_out_rather_than_emptied():
    spec = chart.parse_spec({"title": "t", "x": ["a"], "series": [{"label": "s", "values": [1]}], "subtitle": "  ", "annotations": []})
    assert spec == {"title": "t", "x": ["a"], "series": [{"label": "s", "values": [1.0]}]}


# ---- the tool ------------------------------------------------------------------------------------

def test_the_tool_returns_the_text_an_old_client_shows():
    handle = tools.make_chart()
    assert handle(SPEC) == TEXT
    assert handle({}).startswith("{") and json.loads(handle({}))["error"] == "title_required"


def test_the_tool_answers_a_refusal_with_a_code_and_never_raises():
    handle = tools.make_chart()
    out = json.loads(handle({"title": "t", "x": ["a"], "series": [{"label": "s", "values": [-1]}]}))
    assert out["ok"] is False and out["error"] == "bad_value" and "0 to" in out["detail"]
    assert json.loads(handle(None))["error"] == "title_required"
    # A hostile shape is a refusal, not a traceback.
    assert json.loads(handle({"title": "t", "x": "nope", "series": object()}))["ok"] is False


def test_the_tool_is_registered_in_the_hq_toolset_with_its_schema():
    class Ctx:
        def __init__(self):
            self.tools = {}

        def register_tool(self, **kw):
            self.tools[kw["name"]] = kw

    ctx = Ctx()
    tools.register(ctx, None)
    assert set(ctx.tools) == {"hq_brief_publish", "hq_chart"}
    reg = ctx.tools["hq_chart"]
    assert reg["toolset"] == "hq" and reg["handler"](SPEC) == TEXT
    assert reg["schema"]["parameters"]["required"] == ["title", "x", "series"]
    assert "check_fn" not in reg  # display-only: nothing to opt into, nothing written anywhere
    assert reg["emoji"] and reg["description"]
