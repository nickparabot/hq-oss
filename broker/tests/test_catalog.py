"""The classification table and reviewed schemas (spec §3.4, BR-8b, SR-C11, SR-C19, AC-17).

These run on the shipped catalogue AND on mutated copies, so every load-time rule is proven to bite:
an unclassified slug, a vanished slug, an upstream schema change, an exposed H2 or *_WATCH tool, and
a reviewed schema that names an upstream-unknown field each stop the catalogue from loading.
"""

from __future__ import annotations

import json
import shutil

import pytest

from hq_broker.catalog import (
    CATALOG_DIR,
    ArgumentError,
    CatalogError,
    load_catalog,
    validate_arguments,
)

from .test_cli import M1_READS

PIN = ("googlecalendar", "20261101_00")


def test_shipped_catalogue_exposes_exactly_the_m1_read_set():
    cat = load_catalog()
    assert cat.pins == {"googlecalendar": "20261101_00"}
    exposed = cat.exposed("googlecalendar")
    assert {t.slug for t in exposed} == M1_READS
    assert all(t.cls == "R" and t.read_only and t.version == "20261101_00" for t in exposed)
    for t in exposed:
        m = t.mcp()
        assert m["name"] == t.slug and m["annotations"]["readOnlyHint"] is True
        assert m["inputSchema"]["additionalProperties"] is False
        assert "composio" not in (m["description"] + m["title"]).lower()


def test_every_listed_slug_is_classified_and_every_other_slug_is_unexposed():
    cat = load_catalog()
    listing = json.loads((CATALOG_DIR / "googlecalendar" / "20261101_00" / "listing.json").read_text())
    assert set(listing["tools"]) == {s for s, t in cat.tools.items() if t.toolkit == "googlecalendar"}
    assert listing["total_items"] == len(listing["tools"]) == 50
    for slug, t in cat.tools.items():
        if slug not in M1_READS:
            assert not t.exposed, slug
        if slug.endswith("_WATCH"):
            assert t.cls == "H2", slug
    # classes are ours, not Composio's hint tags (SR-C11): some readOnlyHint tools stay unexposed
    hinted_ro = {s for s, v in listing["tools"].items() if "readOnlyHint" in v["hint_tags"]}
    assert M1_READS < hinted_ro
    assert {"GOOGLECALENDAR_ACL_LIST", "GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS"} <= hinted_ro - M1_READS


def test_writes_are_classified_as_holds_and_admin_powers_as_never():
    cat = load_catalog()
    assert cat.tool("GOOGLECALENDAR_CREATE_EVENT").cls == "H1"
    assert cat.tool("GOOGLECALENDAR_DELETE_EVENT").cls == "H1"
    for slug in ("GOOGLECALENDAR_ACL_INSERT", "GOOGLECALENDAR_CLEAR_CALENDAR",
                 "GOOGLECALENDAR_CALENDARS_DELETE", "GOOGLECALENDAR_BATCH_EVENTS"):
        assert cat.tool(slug).cls == "H2", slug


@pytest.fixture
def cat_copy(tmp_path):
    dst = tmp_path / "catalog"
    shutil.copytree(CATALOG_DIR, dst)
    base = dst / PIN[0] / PIN[1]

    def edit(name, fn):
        path = base / f"{name}.json"
        doc = json.loads(path.read_text())
        fn(doc)
        path.write_text(json.dumps(doc))

    return dst, edit


def test_copy_loads(cat_copy):
    dst, _ = cat_copy
    assert {t.slug for t in load_catalog(dst).exposed()} == M1_READS


@pytest.mark.parametrize("case, mutate, message", [
    ("new upstream slug (pin bump)", lambda l, r: l["tools"].__setitem__(
        "GOOGLECALENDAR_NEW_THING", {**l["tools"]["GOOGLECALENDAR_EVENTS_LIST"]}), "unclassified"),
    ("vanished slug", lambda l, r: l["tools"].pop("GOOGLECALENDAR_FIND_EVENT"), "not in the listing"),
    ("upstream schema changed", lambda l, r: l["tools"]["GOOGLECALENDAR_EVENTS_LIST"].__setitem__(
        "input_sha256", "0" * 64), "re-review"),
    ("H2 exposed", lambda l, r: r["tools"]["GOOGLECALENDAR_ACL_INSERT"].update(
        exposed=True, **{k: r["tools"]["GOOGLECALENDAR_GET_CALENDAR"][k] for k in
                         ("title", "description", "input_schema")}), "never exposed"),
    ("unknown field", lambda l, r: r["tools"]["GOOGLECALENDAR_GET_CALENDAR"]["input_schema"][
        "properties"].__setitem__("sendUpdates", {"type": "string", "maxLength": 8}), "upstream-unknown"),
    ("open object", lambda l, r: r["tools"]["GOOGLECALENDAR_GET_CALENDAR"]["input_schema"].__setitem__(
        "additionalProperties", True), "additionalProperties"),
    ("unbounded string", lambda l, r: r["tools"]["GOOGLECALENDAR_GET_CALENDAR"]["input_schema"][
        "properties"]["calendar_id"].pop("maxLength"), "maxLength"),
    ("dropped upstream required", lambda l, r: r["tools"]["GOOGLECALENDAR_FREE_BUSY_QUERY"][
        "input_schema"].__setitem__("required", ["items"]), "upstream-required"),
    ("bad class", lambda l, r: r["tools"]["GOOGLECALENDAR_COLORS_GET"].__setitem__("class", "X"),
     "class"),
    ("unpinned", None, "pinned"),
])
def test_catalogue_rules_bite(cat_copy, case, mutate, message):
    dst, edit = cat_copy
    if mutate is None:
        (dst / "pins.json").write_text(json.dumps({"googlecalendar": "latest"}))
    else:
        listing = json.loads((dst / PIN[0] / PIN[1] / "listing.json").read_text())
        reviewed = json.loads((dst / PIN[0] / PIN[1] / "reviewed.json").read_text())
        mutate(listing, reviewed)
        (dst / PIN[0] / PIN[1] / "listing.json").write_text(json.dumps(listing))
        (dst / PIN[0] / PIN[1] / "reviewed.json").write_text(json.dumps(reviewed))
    with pytest.raises(CatalogError, match=message):
        load_catalog(dst)


def test_argument_validation_uses_the_reviewed_schema():
    cat = load_catalog()
    ev = cat.tool("GOOGLECALENDAR_EVENTS_LIST")
    assert validate_arguments(ev, None) == {}
    ok = {"calendarId": "primary", "timeMin": "2026-11-04T00:00:00+02:00", "singleEvents": True,
          "orderBy": "startTime", "maxResults": 20}
    assert validate_arguments(ev, ok) == ok
    for bad, msg in [
        ({"user_id": "t_" + "0" * 40}, "unknown field"),
        ({"fields": "items(attendees)"}, "unknown field"),  # dropped by review
        ({"maxResults": 2500}, "at most 50"),
        ({"maxResults": True}, "integer"),
        ({"orderBy": "random"}, "one of"),
        ({"singleEvents": "yes"}, "true or false"),
        ({"query": "x" * 300}, "longer than"),
        ([], "object"),
    ]:
        with pytest.raises(ArgumentError, match=msg):
            validate_arguments(ev, bad)
    fb = cat.tool("GOOGLECALENDAR_FREE_BUSY_QUERY")
    with pytest.raises(ArgumentError, match="missing required"):
        validate_arguments(fb, {"items": ["primary"]})
    with pytest.raises(ArgumentError, match=r"items\[0\] must be a string"):
        validate_arguments(fb, {"items": [{"id": "primary"}], "timeMin": "a", "timeMax": "b"})
    # messages name fields, never values
    with pytest.raises(ArgumentError) as exc:
        validate_arguments(ev, {"query": "SECRET-VALUE" * 30})
    assert "SECRET-VALUE" not in str(exc.value)
