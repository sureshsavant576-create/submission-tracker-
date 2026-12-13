#!/usr/bin/env python3
"""Generate launcher icons (stdlib only, no PIL needed).

Premium mark: a white document with a gold folded corner and a bold
gold check, on a deep ink-navy to teal gradient tile. Rendered with
supersampling for smooth anti-aliased edges.

Outputs:
  - Legacy launcher PNGs (rounded-square tile) at mipmap densities
  - Adaptive-icon background/foreground PNGs (108dp layers) at the
    same densities; the XML lives in res/mipmap-anydpi-v26/
  - Optional large preview:  generate-icons.py --preview <path.png>

Run automatically by build.sh when icons are missing, so a fresh
clone can build without binary files in the repo.
"""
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

# Palette: deep ink navy -> navy -> deep teal, gold accent.
BG_STOPS = [(0.0, (7, 11, 30)), (0.55, (18, 35, 77)), (1.0, (11, 79, 92))]
GOLD_A = (246, 196, 83)    # light gold
GOLD_B = (217, 119, 6)     # deep amber
PAGE_A = (255, 255, 255)
PAGE_B = (217, 228, 242)
LINE = (138, 163, 199)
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


def in_triangle(x, y, ax, ay, bx, by, cx, cy):
    d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
    if d == 0:
        return False
    a = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / d
    b = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / d
    c = 1 - a - b
    return a >= 0 and b >= 0 and c >= 0


def background(u, v, rounded):
    """Gradient tile with a soft teal glow and a hairline inner border."""
    if rounded and not in_rounded_rect(u, v, 0, 0, 1, 1, 0.225):
        return TRANSPARENT
    col = gradient(BG_STOPS, (u * 0.65 + v * 0.85) / 1.5)
    px = col + (255,)
    # Soft glow, top-right.
    d = ((u - 0.85) ** 2 + (v - 0.08) ** 2) ** 0.5
    px = over(px, (45, 212, 191), max(0.0, 0.28 * (1 - d / 0.75)))
    # Gentle vignette, bottom-left.
    d2 = ((u + 0.1) ** 2 + (v - 1.1) ** 2) ** 0.5
    px = over(px, (0, 0, 0), max(0.0, 0.22 * (1 - d2 / 1.1)))
    # Hairline inner border (legacy tile only; adaptive masks crop it).
    if rounded:
        inset = 0.038
        inside = in_rounded_rect(u, v, inset, inset, 1 - inset, 1 - inset, 0.19)
        inner = in_rounded_rect(u, v, inset + 0.007, inset + 0.007,
                                1 - inset - 0.007, 1 - inset - 0.007, 0.185)
        if inside and not inner:
            px = over(px, (255, 255, 255), 0.14)
    return px


def symbol(u, v):
    """Document + gold check, in symbol space (0..1). RGBA or transparent."""
    px = TRANSPARENT
    x0, x1, y0, y1, r, fold = 0.315, 0.685, 0.205, 0.795, 0.05, 0.115

    # Soft drop shadow under the page.
    if in_rounded_rect(u, v, x0 + 0.014, y0 + 0.02, x1 + 0.014, y1 + 0.02, r):
        px = over(px, (2, 6, 20), 0.45)

    # Page body, with the top-right corner cut for the fold.
    cut = in_triangle(u, v, x1 - fold, y0, x1, y0 + fold, x1, y0)
    if in_rounded_rect(u, v, x0, y0, x1, y1, r) and not cut:
        px = over(px, lerp(PAGE_A, PAGE_B, (v - y0) / (y1 - y0)), 1.0)

    # Folded corner flap (gold).
    if in_triangle(u, v, x1 - fold, y0, x1, y0 + fold, x1 - fold, y0 + fold):
        px = over(px, lerp(GOLD_A, GOLD_B, 0.35), 1.0)

    # Two quiet text lines on the page.
    for ly, lx1 in ((0.345, 0.545), (0.41, 0.50)):
        if in_rounded_rect(u, v, 0.385, ly, lx1, ly + 0.03, 0.015):
            px = over(px, LINE, 0.75)

    # Bold gold check (shadow first, then gradient stroke).
    pts = ((0.385, 0.575), (0.475, 0.665), (0.632, 0.408))
    for dx, dy, rgb, alpha in ((0.008, 0.012, (120, 70, 0), 0.35),
                               (0.0, 0.0, None, 1.0)):
        d = min(
            dist_segment(u, v, pts[0][0] + dx, pts[0][1] + dy,
                         pts[1][0] + dx, pts[1][1] + dy),
            dist_segment(u, v, pts[1][0] + dx, pts[1][1] + dy,
                         pts[2][0] + dx, pts[2][1] + dy),
        )
        if d <= 0.041:
            col = rgb if rgb else lerp(GOLD_A, GOLD_B, (u - 0.36) / 0.32)
            px = over(px, col, alpha)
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
