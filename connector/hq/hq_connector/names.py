"""Display-name validation for device names and labels (B2, docs/protocol/pairing.md section 2).

The pairing ``name`` claim is MAC'd exactly as sent, so the server never transforms it: a name
that is not already canonical is rejected. The same rule covers operator-set labels, because
both are shown in the confirmation prompt (B.2.3 step 4) and in ``hermes hq devices``.

A name is valid when it:

* is a ``str`` of 1-64 code points and at most 128 UTF-8 bytes;
* equals its own ``str.strip()`` (no leading or trailing whitespace of any kind, NBSP included);
* is NFC;
* contains no character of Unicode category Cc (C0/C1 controls, DEL), Cf (bidi controls,
  zero-width characters, BOM, ...), Zl or Zp (line/paragraph separators), Cs (lone
  surrogates, which cannot be UTF-8 encoded), Co (private use) or Cn (unassigned);
* contains no Default_Ignorable_Code_Point (Hangul fillers, CGJ, variation selectors, ...) and
  no U+2800 BRAILLE PATTERN BLANK: they render as nothing and would let a name hide text
  (Security R-1, C1 re-verify). The app (src/pairing/protocol.ts) applies the same rule.
"""
from __future__ import annotations

import unicodedata
from typing import Any

NAME_MAX_CODEPOINTS = 64
NAME_MAX_UTF8_BYTES = 128
_FORBIDDEN_CATEGORIES = frozenset({"Cc", "Cf", "Zl", "Zp", "Cs", "Co", "Cn"})
# DerivedCoreProperties.txt Default_Ignorable_Code_Point (Unicode 16), minus code points already
# covered by Cf/Cn above, plus U+2800 (renders blank). Python's unicodedata has no DICP property.
_INVISIBLE_RANGES = (
    (0x00AD, 0x00AD), (0x034F, 0x034F), (0x061C, 0x061C), (0x115F, 0x1160), (0x17B4, 0x17B5),
    (0x180B, 0x180F), (0x200B, 0x200F), (0x202A, 0x202E), (0x2060, 0x206F), (0x2800, 0x2800),
    (0x3164, 0x3164), (0xFE00, 0xFE0F), (0xFEFF, 0xFEFF), (0xFFA0, 0xFFA0), (0xFFF0, 0xFFF8),
    (0x1BCA0, 0x1BCA3), (0x1D173, 0x1D17A), (0xE0000, 0xE0FFF),
)


def _invisible(c: str) -> bool:
    o = ord(c)
    return any(lo <= o <= hi for lo, hi in _INVISIBLE_RANGES)


def name_problem(value: Any) -> str:
    """Return ``""`` when ``value`` is a valid display name, else a short reason (safe to log)."""
    if not isinstance(value, str):
        return "not_a_string"
    if not 1 <= len(value) <= NAME_MAX_CODEPOINTS:
        return "length"
    if any(unicodedata.category(c) in _FORBIDDEN_CATEGORIES or _invisible(c) for c in value):
        return "control_or_format_char"
    if len(value.encode("utf-8")) > NAME_MAX_UTF8_BYTES:
        return "utf8_length"
    if value != value.strip():
        return "untrimmed"
    if not unicodedata.is_normalized("NFC", value):
        return "not_nfc"
    return ""


def is_valid_name(value: Any) -> bool:
    return name_problem(value) == ""


MEDIA_NAME_MAX_CODEPOINTS = 128
MEDIA_NAME_MAX_UTF8_BYTES = 255


def media_display_name(basename: Any, fallback_ext: str) -> str:
    """M1 manifest ``name`` (media design section 2.1): the delivered file's basename when it
    passes the same character rules as a device name (no control, bidi, zero-width or invisible
    characters; NFC; trimmed), is at most 128 code points and carries no path-like character
    (``/``, ``\\``, ``~``) and no leading dot. Otherwise ``file.<ext>``, with the extension from
    the sniffed type. Never transformed, so what the phone shows is what the agent wrote."""
    fallback = f"file.{fallback_ext}" if fallback_ext else "file"
    if not isinstance(basename, str) or not 1 <= len(basename) <= MEDIA_NAME_MAX_CODEPOINTS:
        return fallback
    if len(basename.encode("utf-8", "surrogatepass")) > MEDIA_NAME_MAX_UTF8_BYTES:
        return fallback
    if any(c in basename for c in "/\\~") or basename.startswith("."):
        return fallback
    if any(unicodedata.category(c) in _FORBIDDEN_CATEGORIES or _invisible(c) for c in basename):
        return fallback
    if basename != basename.strip() or not unicodedata.is_normalized("NFC", basename):
        return fallback
    return basename


__all__ = ["NAME_MAX_CODEPOINTS", "NAME_MAX_UTF8_BYTES", "is_valid_name", "media_display_name", "name_problem"]
