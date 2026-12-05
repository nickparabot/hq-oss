"""Type decision for agent media by magic bytes (SR-M-9). Stdlib only, no decoders (SR-M-14).

``sniff(fd, size, ext)`` reads at most the first 4 KiB of an already-opened file descriptor with
``os.pread`` (plus, for OOXML, the ZIP central directory, and for text, the whole file up to its
2 MiB cap) and returns a :class:`Sniffed` or raises :class:`Refused`. The result never comes from
the extension: the extension only has to AGREE with what the bytes say.

Allowlist (anything else is refused, including SVG, HTML, XML, JavaScript, anything whose first
non-whitespace byte is ``<``, APK/IPA/AAB/DEX/ELF/PE/Mach-O, shell scripts, archives, macro
formats, RTF, HEIC/AVIF, BMP, ICO and Matroska that is not WebM):

=========  =============================================================================
image      PNG, JPEG, GIF, WebP
video      MP4/MOV (``ftyp`` brand allowlist), WebM (EBML DocType ``webm``)
audio      MP3 (ID3 or an MPEG frame sync), M4A (``ftyp M4A``), Ogg/Opus, WAV, FLAC
pdf        ``%PDF-`` at offset 0
file       OOXML .docx/.xlsx/.pptx (central directory names only, never inflated), and
           UTF-8 text .txt/.md/.csv/.json with no NUL and no private key
=========  =============================================================================
"""
from __future__ import annotations

import os
import re
import struct
from dataclasses import dataclass

from .constants import MEDIA_CAPS, MEDIA_SNIFF_BYTES


class Refused(Exception):
    """The file is not servable. ``reason`` is an internal code (audit only); ``public`` is the
    coarse manifest reason (``type_not_allowed`` or ``too_large``)."""

    def __init__(self, reason: str, public: str = "type_not_allowed"):
        super().__init__(reason)
        self.reason = reason
        self.public = public


@dataclass(frozen=True)
class Sniffed:
    kind: str  # image | video | audio | pdf | file
    mime: str  # Content-Type, from the bytes
    family: str  # cap bucket: a MEDIA_CAPS key
    ext: str  # canonical extension for a fallback name


OOXML_MIME = {
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}
TEXT_MIME = {"txt": "text/plain; charset=utf-8", "md": "text/markdown; charset=utf-8",
             "csv": "text/csv; charset=utf-8", "json": "application/json"}

# extension -> the sniffed MIME types it agrees with
EXT_AGREES = {
    "png": {"image/png"}, "jpg": {"image/jpeg"}, "jpeg": {"image/jpeg"}, "gif": {"image/gif"},
    "webp": {"image/webp"},
    "mp4": {"video/mp4"}, "m4v": {"video/mp4"}, "mov": {"video/quicktime", "video/mp4"},
    "webm": {"video/webm"},
    "mp3": {"audio/mpeg"}, "m4a": {"audio/mp4"}, "ogg": {"audio/ogg"}, "oga": {"audio/ogg"},
    "opus": {"audio/ogg"}, "wav": {"audio/wav"}, "flac": {"audio/flac"},
    "pdf": {"application/pdf"},
    **{ext: {mime} for ext, mime in OOXML_MIME.items()},
    **{ext: {mime} for ext, mime in TEXT_MIME.items()},
}
# A best guess at the kind from the extension alone, ONLY for items listed as unavailable.
EXT_KIND = {**{e: "image" for e in ("png", "jpg", "jpeg", "gif", "webp")},
            **{e: "video" for e in ("mp4", "m4v", "mov", "webm")},
            **{e: "audio" for e in ("mp3", "m4a", "ogg", "oga", "opus", "wav", "flac")},
            "pdf": "pdf"}

_VIDEO_BRANDS = {b"isom", b"iso2", b"iso4", b"iso5", b"iso6", b"mp41", b"mp42", b"avc1", b"M4V ", b"qt  "}
_AUDIO_BRANDS = {b"M4A "}
_PRIVATE_KEY_RE = re.compile(rb"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|OPENSSH PRIVATE KEY")
_WS = b" \t\r\n\x0b\x0c"


def _pread(fd: int, n: int, offset: int) -> bytes:
    out = b""
    while len(out) < n:
        chunk = os.pread(fd, n - len(out), offset + len(out))
        if not chunk:
            break
        out += chunk
    return out


def _mp3_frame(h: bytes) -> bool:
    if len(h) < 4 or h[0] != 0xFF or (h[1] & 0xE0) != 0xE0:
        return False
    version, layer = (h[1] >> 3) & 0x3, (h[1] >> 1) & 0x3
    bitrate, rate = (h[2] >> 4) & 0xF, (h[2] >> 2) & 0x3
    return version != 1 and layer != 0 and bitrate not in (0, 0xF) and rate != 3


def _webm(h: bytes) -> bool:
    if not h.startswith(b"\x1a\x45\xdf\xa3"):
        return False
    i = h.find(b"\x42\x82", 4, 64)  # EBML DocType element
    if i < 0 or i + 3 > len(h):
        return False
    size_byte = h[i + 2]
    if not size_byte & 0x80:  # only the 1-byte vint form (what every muxer writes)
        return False
    n = size_byte & 0x7F
    return h[i + 3:i + 3 + n] == b"webm"


def _binary(h: bytes) -> tuple[str, str] | None:
    """``(kind, mime)`` from the magic bytes, or None."""
    if h.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image", "image/png"
    if h.startswith(b"\xff\xd8\xff"):
        return "image", "image/jpeg"
    if h.startswith((b"GIF87a", b"GIF89a")):
        return "image", "image/gif"
    if len(h) >= 12 and h[:4] == b"RIFF" and h[8:12] == b"WEBP":
        return "image", "image/webp"
    if len(h) >= 12 and h[:4] == b"RIFF" and h[8:12] == b"WAVE":
        return "audio", "audio/wav"
    if len(h) >= 12 and h[4:8] == b"ftyp":
        brand = h[8:12]
        if brand in _AUDIO_BRANDS:
            return "audio", "audio/mp4"
        if brand in _VIDEO_BRANDS:
            return "video", ("video/quicktime" if brand == b"qt  " else "video/mp4")
        return None
    if _webm(h):
        return "video", "video/webm"
    if h.startswith(b"ID3") or _mp3_frame(h):
        return "audio", "audio/mpeg"
    if h.startswith(b"OggS"):
        return "audio", "audio/ogg"
    if h.startswith(b"fLaC"):
        return "audio", "audio/flac"
    if h.startswith(b"%PDF-"):
        return "pdf", "application/pdf"
    return None


# N-6: the main part each OOXML extension must carry ([Content_Types].xml alone is not enough),
# and the names that mark an Android/Java package, which is refused whatever else it carries.
OOXML_MAIN_PART = {"docx": "word/document.xml", "xlsx": "xl/workbook.xml", "pptx": "ppt/presentation.xml"}
_PACKAGE_NAME_RE = re.compile(r"(?:^|/)(?:androidmanifest\.xml|classes\d*\.dex|[^/]*\.so)$|^meta-inf/manifest\.mf$")


def _ooxml(fd: int, size: int, ext: str) -> None:
    """Accept a ZIP whose central directory lists ``[Content_Types].xml`` and the main part for
    ``ext``, and no macro project or Android/Java package entry. Reads names only; nothing is
    inflated. Raises Refused."""
    tail_len = min(size, 22 + 65535)
    tail = _pread(fd, tail_len, size - tail_len)
    i = tail.rfind(b"PK\x05\x06")
    if i < 0 or i + 22 > len(tail):
        raise Refused("zip_no_eocd")
    (_sig, disk, cd_disk, _n_disk, n_total, cd_size, cd_off, _clen) = struct.unpack("<IHHHHIIH", tail[i:i + 22])
    if disk != 0 or cd_disk != 0 or n_total == 0xFFFF or cd_off == 0xFFFFFFFF:
        raise Refused("zip_multi_or_zip64")
    if n_total > 10000 or cd_size > 4 * 1024 * 1024 or cd_off + cd_size > size:
        raise Refused("zip_directory_bounds")
    cd = _pread(fd, cd_size, cd_off)
    names, p = [], 0
    for _ in range(n_total):
        if cd[p:p + 4] != b"PK\x01\x02" or p + 46 > len(cd):
            raise Refused("zip_directory_corrupt")
        n_len, x_len, c_len = struct.unpack("<HHH", cd[p + 28:p + 34])
        names.append(cd[p + 46:p + 46 + n_len].decode("utf-8", "replace"))
        p += 46 + n_len + x_len + c_len
    if "[Content_Types].xml" not in names:
        raise Refused("zip_not_ooxml")
    if OOXML_MAIN_PART.get(ext) not in names:
        raise Refused("ooxml_main_part_missing")
    if any(_PACKAGE_NAME_RE.search(n.lower()) for n in names):
        raise Refused("ooxml_package_payload")
    if any(n.lower().endswith("vbaproject.bin") for n in names):
        raise Refused("ooxml_macros")


def _text(fd: int, size: int, head: bytes) -> None:
    if size > MEDIA_CAPS["file_text"]:
        raise Refused("too_large", "too_large")
    data = _pread(fd, size, 0)
    if len(data) != size:
        raise Refused("short_read")
    if b"\x00" in data:
        raise Refused("text_nul")
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        raise Refused("text_not_utf8") from None
    if _PRIVATE_KEY_RE.search(data):
        raise Refused("text_private_key")
    if data.lstrip(b"\xef\xbb\xbf").startswith(b"#!"):
        raise Refused("script")


def sniff(fd: int, size: int, ext: str) -> Sniffed:
    """Decide the type of the open regular file ``fd`` (``size`` from fstat). ``ext`` is the
    lower-case extension of the delivered name, without the dot."""
    head = _pread(fd, MEDIA_SNIFF_BYTES, 0)
    body = head.lstrip(b"\xef\xbb\xbf").lstrip(_WS)
    if body.startswith(b"<"):
        raise Refused("markup")  # SVG, HTML, XML, polyglots
    agrees = EXT_AGREES.get(ext)
    if agrees is None:
        raise Refused("extension_not_allowed")
    found = _binary(head)
    if found is not None:
        kind, mime = found
        if mime not in agrees:
            raise Refused("mime_mismatch")
        family = kind
    elif head.startswith(b"PK\x03\x04"):
        if ext not in OOXML_MIME:
            raise Refused("archive")
        _ooxml(fd, size, ext)
        kind, mime, family = "file", OOXML_MIME[ext], "file_ooxml"
    elif ext in TEXT_MIME:
        _text(fd, size, head)
        kind, mime, family = "file", TEXT_MIME[ext], "file_text"
    else:
        raise Refused("unknown_magic")
    if size > MEDIA_CAPS[family]:
        raise Refused("too_large", "too_large")
    return Sniffed(kind=kind, mime=mime, family=family, ext=ext)


__all__ = ["EXT_AGREES", "EXT_KIND", "OOXML_MAIN_PART", "OOXML_MIME", "Refused", "Sniffed", "TEXT_MIME", "sniff"]
