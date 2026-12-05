"""Pairing URI and terminal QR rendering (B.2.3 step 2)."""
from __future__ import annotations

from urllib.parse import quote

from ._vendor.qrcodegen import QrCode
from .store import NewPairing


def pairing_uri(public_origin: str, new: NewPairing) -> str:
    """``hq-pair:v1?b=<origin>&id=<pairing_id>&s=<secret>[&p=<profile>]``. No API key, no password."""
    uri = f"hq-pair:v1?b={quote(public_origin, safe='')}&id={new.pairing.id}&s={new.secret}"
    if new.pairing.profile:
        uri += f"&p={quote(new.pairing.profile, safe='')}"
    return uri


def qr_matrix(text: str) -> list[list[bool]]:
    qr = QrCode.encode_text(text, QrCode.Ecc.MEDIUM)
    return [[qr.get_module(x, y) for x in range(qr.get_size())] for y in range(qr.get_size())]


def render_qr_terminal(text: str, *, border: int = 2) -> str:
    """Two module rows per text line with half-block glyphs. Dark modules print as spaces on a
    light (inverted) background, which phone scanners read from any terminal theme."""
    grid = qr_matrix(text)
    size = len(grid)

    def dark(x: int, y: int) -> bool:
        return 0 <= x < size and 0 <= y < size and grid[y][x]

    lines = []
    for y in range(-border, size + border, 2):
        row = []
        for x in range(-border, size + border):
            top, bottom = dark(x, y), dark(x, y + 1)
            # light = printed block; dark = blank
            if not top and not bottom:
                row.append("\u2588")
            elif not top:
                row.append("\u2580")
            elif not bottom:
                row.append("\u2584")
            else:
                row.append(" ")
        lines.append("".join(row))
    return "\n".join(lines)
