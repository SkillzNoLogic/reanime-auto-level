#!/usr/bin/env python3
"""Generate the extension icons: amber rounded square, black upward chevrons.

Context: build tool, pure Python 3, writes icons/icon{16,48,128}.png.
Usage: python3 tools/make-icons.py
"""

from __future__ import annotations

import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "icons"
SIZES = (16, 48, 128)
SAMPLES = 4

AMBER = (251, 191, 36)
INK = (9, 9, 11)


def in_rounded_square(x: float, y: float, radius: float) -> bool:
    if x < radius and y < radius:
        return (x - radius) ** 2 + (y - radius) ** 2 <= radius**2
    if x > 1 - radius and y < radius:
        return (x - (1 - radius)) ** 2 + (y - radius) ** 2 <= radius**2
    if x < radius and y > 1 - radius:
        return (x - radius) ** 2 + (y - (1 - radius)) ** 2 <= radius**2
    if x > 1 - radius and y > 1 - radius:
        return (x - (1 - radius)) ** 2 + (y - (1 - radius)) ** 2 <= radius**2
    return True


def dist_to_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    dx = bx - ax
    dy = by - ay
    length_sq = dx * dx + dy * dy
    if length_sq == 0:
        return ((px - ax) ** 2 + (py - ay) ** 2) ** 0.5
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / length_sq))
    qx = ax + t * dx
    qy = ay + t * dy
    return ((px - qx) ** 2 + (py - qy) ** 2) ** 0.5


def in_chevron(x: float, y: float, apex_y: float, thickness: float) -> bool:
    half = thickness / 2
    left = dist_to_segment(x, y, 0.20, apex_y + 0.22, 0.50, apex_y) <= half
    right = dist_to_segment(x, y, 0.50, apex_y, 0.80, apex_y + 0.22) <= half
    return left or right


def in_mark(x: float, y: float) -> bool:
    if in_chevron(x, y, 0.18, 0.11):
        return True
    if in_chevron(x, y, 0.44, 0.11):
        return True
    # pedestal
    if 0.22 <= x <= 0.78 and 0.79 <= y <= 0.87:
        return True
    return False


def sample_rgba(x: float, y: float) -> tuple[int, int, int, int]:
    if not in_rounded_square(x, y, 0.23):
        return (0, 0, 0, 0)
    if in_mark(x, y):
        return (*INK, 255)
    return (*AMBER, 255)


def render(size: int) -> list[list[tuple[int, int, int, int]]]:
    rows: list[list[tuple[int, int, int, int]]] = []
    for py in range(size):
        row: list[tuple[int, int, int, int]] = []
        for px in range(size):
            r = g = b = a = 0
            for sy in range(SAMPLES):
                for sx in range(SAMPLES):
                    x = (px + (sx + 0.5) / SAMPLES) / size
                    y = (py + (sy + 0.5) / SAMPLES) / size
                    sr, sg, sb, sa = sample_rgba(x, y)
                    r += sr * sa
                    g += sg * sa
                    b += sb * sa
                    a += sa
            total = SAMPLES * SAMPLES
            if a == 0:
                row.append((0, 0, 0, 0))
            else:
                row.append((round(r / a), round(g / a), round(b / a), round(a / total)))
        rows.append(row)
    return rows


def chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def write_png(path: Path, rows: list[list[tuple[int, int, int, int]]]) -> None:
    height = len(rows)
    width = len(rows[0])
    raw = bytearray()
    for row in rows:
        raw.append(0)
        for r, g, b, a in row:
            raw.extend((r, g, b, a))
    data = b"\x89PNG\r\n\x1a\n"
    data += chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
    data += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    data += chunk(b"IEND", b"")
    path.write_bytes(data)


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for size in SIZES:
        write_png(OUT_DIR / f"icon{size}.png", render(size))
        print(f"wrote icons/icon{size}.png")


if __name__ == "__main__":
    main()
