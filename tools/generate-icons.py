#!/usr/bin/env python3
"""Generate launcher icons (stdlib only, no PIL needed).

Draws a white check mark on a teal rounded square at the standard
mipmap densities. Run automatically by build.sh when icons are missing,
so a fresh clone can build without binary files in the repo.
"""
import os
import struct
import zlib

SIZES = {
    "mipmap-mdpi": 48,
    "mipmap-hdpi": 72,
    "mipmap-xhdpi": 96,
    "mipmap-xxhdpi": 144,
    "mipmap-xxxhdpi": 192,
}
BG = (13, 115, 119)       # teal
FG = (255, 255, 255)      # white check
TRANSPARENT = (0, 0, 0, 0)


def dist_to_segment(px, py, x1, y1, x2, y2):
    dx, dy = x2 - x1, y2 - y1
    t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)))
    cx, cy = x1 + t * dx, y1 + t * dy
    return ((px - cx) ** 2 + (py - cy) ** 2) ** 0.5


def pixel(x, y, size):
    # Rounded-square mask
    r = size * 0.22
    cx = min(max(x, r), size - r)
    cy = min(max(y, r), size - r)
    if (x - cx) ** 2 + (y - cy) ** 2 > r * r:
        return TRANSPARENT
    # Check mark: two segments, thick stroke
    thick = size * 0.075
    d = min(
        dist_to_segment(x, y, size * 0.26, size * 0.53, size * 0.43, size * 0.70),
        dist_to_segment(x, y, size * 0.43, size * 0.70, size * 0.76, size * 0.32),
    )
    if d <= thick:
        return FG + (255,)
    return BG + (255,)


def write_png(path, size):
    raw = b""
    for y in range(size):
        raw += b"\x00" + b"".join(bytes(pixel(x, y, size)) for x in range(size))

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw))
    png += chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def main():
    root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
    res = os.path.join(root, "app", "src", "main", "res")
    for folder, size in SIZES.items():
        out_dir = os.path.join(res, folder)
        os.makedirs(out_dir, exist_ok=True)
        write_png(os.path.join(out_dir, "ic_launcher.png"), size)
        print("wrote", os.path.join(folder, "ic_launcher.png"), size)


if __name__ == "__main__":
    main()
