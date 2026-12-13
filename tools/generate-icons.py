#!/usr/bin/env python3
"""Generate launcher icons (stdlib only, no PIL needed).

Flagship-style mark: a white flowing loop whose stroke resolves into
a check, on a vibrant blue-to-purple-to-pink-to-orange gradient tile.
Rendered with supersampling for smooth anti-aliased edges.

Outputs:
  - Legacy launcher PNGs (rounded-square tile) at mipmap densities
  - Adaptive-icon background/foreground PNGs (108dp layers) at the
    same densities; the XML lives in res/mipmap-anydpi-v26/
  - Optional large preview:  generate-icons.py --preview <path.png>

Run automatically by build.sh when icons are missing, so a fresh
clone can build without binary files in the repo.
"""
import math
import os
import struct
import sys
import zlib

LEGACY_SIZES = {
    "mipmap-mdpi": 48,
    "mipmap-hdpi": 72,
    "mipmap-xhdpi": 96,
    "mipmap-xxhdpi": 144,
    "mipmap-xxxhdpi": 192,
}
ADAPTIVE_SIZES = {  # 108dp layers
    "mipmap-mdpi": 108,
    "mipmap-hdpi": 162,
    "mipmap-xhdpi": 216,
    "mipmap-xxhdpi": 324,
    "mipmap-xxxhdpi": 432,
}

# Palette: signature blue -> purple -> pink -> orange gradient,
# white glyph. Diagonal runs blue (bottom-left) to orange (top-right).
BG_STOPS = [
    (0.0, (0, 100, 224)),     # blue
    (0.38, (124, 58, 237)),   # purple
    (0.68, (225, 48, 108)),   # pink
    (1.0, (245, 133, 41)),    # orange
]
WHITE = (255, 255, 255)
TRANSPARENT = (0, 0, 0, 0)


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def gradient(stops, t):
    t = max(0.0, min(1.0, t))
    for i in range(len(stops) - 1):
        t0, c0 = stops[i]
        t1, c1 = stops[i + 1]
        if t <= t1:
            return lerp(c0, c1, (t - t0) / (t1 - t0) if t1 > t0 else 0.0)
    return stops[-1][1]


def over(base, rgb, alpha):
    """Alpha-composite rgb (0..1 alpha) over an RGBA base tuple."""
    if alpha <= 0:
        return base
    ba = base[3] / 255.0
    out_a = alpha + ba * (1 - alpha)
    if out_a <= 0:
        return TRANSPARENT
    out = tuple(
        round((rgb[i] * alpha + base[i] * ba * (1 - alpha)) / out_a)
        for i in range(3)
    )
    return out + (round(out_a * 255),)


def dist_segment(px, py, x1, y1, x2, y2):
    dx, dy = x2 - x1, y2 - y1
    t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)))
    cx, cy = x1 + t * dx, y1 + t * dy
    return ((px - cx) ** 2 + (py - cy) ** 2) ** 0.5


def in_rounded_rect(x, y, x0, y0, x1, y1, r):
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def background(u, v, rounded):
    """Vibrant gradient tile with a soft top-left sheen."""
    if rounded and not in_rounded_rect(u, v, 0, 0, 1, 1, 0.225):
        return TRANSPARENT
    # Diagonal: blue bottom-left -> orange top-right.
    col = gradient(BG_STOPS, (u + (1.0 - v)) / 2.0)
    px = col + (255,)
    # Soft sheen, top-left.
    d = ((u - 0.12) ** 2 + (v - 0.02) ** 2) ** 0.5
    px = over(px, WHITE, max(0.0, 0.16 * (1 - d / 0.85)))
    # Gentle depth, bottom-right.
    d2 = ((u - 1.05) ** 2 + (v - 1.05) ** 2) ** 0.5
    px = over(px, (30, 0, 60), max(0.0, 0.14 * (1 - d2 / 1.0)))
    if rounded:
        inset = 0.038
        inside = in_rounded_rect(u, v, inset, inset, 1 - inset, 1 - inset, 0.19)
        inner = in_rounded_rect(u, v, inset + 0.007, inset + 0.007,
                                1 - inset - 0.007, 1 - inset - 0.007, 0.185)
        if inside and not inner:
            px = over(px, WHITE, 0.20)
    return px


def _ellipse_dist(u, v, cx, cy, a, b, angle_deg):
    """Approximate distance from (u, v) to a rotated ellipse outline."""
    th = math.radians(angle_deg)
    dx, dy = u - cx, v - cy
    x = dx * math.cos(th) + dy * math.sin(th)
    y = -dx * math.sin(th) + dy * math.cos(th)
    q = math.hypot(x / a, y / b)
    if q == 0:
        return min(a, b)
    # Gradient-scaled distance approximation.
    gx, gy = x / (a * a), y / (b * b)
    return abs(q - 1.0) / math.hypot(gx, gy) * q


def symbol(u, v):
    """White flowing loop resolving into a check. RGBA or transparent."""
    px = TRANSPARENT

    # Soft shadow under the whole mark.
    for dx, dy, rgb, alpha in ((0.010, 0.016, (40, 0, 80), 0.30),
                               (0.0, 0.0, WHITE, 1.0)):
        # Tilted loop (ellipse ribbon).
        d_loop = _ellipse_dist(u - dx, v - dy, 0.465, 0.525,
                               0.265, 0.185, -24)
        # Check stroke crossing the loop, tail rising top-right.
        pts = ((0.325, 0.545), (0.455, 0.670), (0.705, 0.320))
        d_check = min(
            dist_segment(u - dx, v - dy, pts[0][0], pts[0][1],
                         pts[1][0], pts[1][1]),
            dist_segment(u - dx, v - dy, pts[1][0], pts[1][1],
                         pts[2][0], pts[2][1]),
        )
        if d_loop <= 0.040 or d_check <= 0.047:
            px = over(px, rgb, alpha)
    return px


def render(size, mode):
    """mode: 'legacy' (tile+symbol), 'background', 'foreground'."""
    ss = 4 if size <= 216 else 2
    rows = []
    for y in range(size):
        row = bytearray()
        for x in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                v = (y + (sy + 0.5) / ss) / size
                for sx in range(ss):
                    u = (x + (sx + 0.5) / ss) / size
                    if mode == "background":
                        px = background(u, v, rounded=False)
                    elif mode == "foreground":
                        # Symbol inside the adaptive safe zone (~62%).
                        su = (u - 0.5) / 0.62 + 0.5
                        sv = (v - 0.5) / 0.62 + 0.5
                        px = symbol(su, sv) if 0 <= su <= 1 and 0 <= sv <= 1 \
                            else TRANSPARENT
                    else:  # legacy tile
                        px = background(u, v, rounded=True)
                        if px[3]:
                            su = (u - 0.5) / 0.94 + 0.5
                            sv = (v - 0.5) / 0.94 + 0.5
                            sym = symbol(su, sv)
                            if sym[3]:
                                px = over(px, sym[:3], sym[3] / 255.0)
                    for i in range(4):
                        acc[i] += px[i]
            n = ss * ss
            row += bytes(round(a / n) for a in acc)
        rows.append(bytes(row))
    return rows


def write_png(path, size, mode):
    raw = b"".join(b"\x00" + row for row in render(size, mode))

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 9))
    png += chunk(b"IEND", b"")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png)
    print("wrote", path, size)


def main(argv):
    root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
    res = os.path.join(root, "app", "src", "main", "res")
    for folder, size in LEGACY_SIZES.items():
        write_png(os.path.join(res, folder, "ic_launcher.png"), size, "legacy")
    for folder, size in ADAPTIVE_SIZES.items():
        write_png(os.path.join(res, folder, "ic_launcher_background.png"),
                  size, "background")
        write_png(os.path.join(res, folder, "ic_launcher_foreground.png"),
                  size, "foreground")
    if "--preview" in argv:
        write_png(argv[argv.index("--preview") + 1], 512, "legacy")


if __name__ == "__main__":
    main(sys.argv[1:])
