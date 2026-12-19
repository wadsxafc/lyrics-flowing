#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Generate the demo album cover, application icon and tray icon.

Run with the bundled Python (Pillow available):
  python tools/make-assets.py
"""
from __future__ import annotations

import math
import os
import random
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEMO_DIR = os.path.join(ROOT, "assets", "demo")
os.makedirs(DEMO_DIR, exist_ok=True)
FONT_DIR = r"C:\Windows\Fonts"
SERIF = os.path.join(FONT_DIR, "NotoSerifSC-VF.ttf")
SANS_BOLD = os.path.join(FONT_DIR, "msyhbd.ttc")
KAI = os.path.join(FONT_DIR, "STKAITI.TTF")
XING = os.path.join(FONT_DIR, "STXINGKA.TTF")


def font(path: str, size: int) -> ImageFont.FreeTypeFont:
    for candidate in (path, SANS_BOLD, r"C:\Windows\Fonts\msyh.ttc"):
        try:
            return ImageFont.truetype(candidate, size)
        except Exception:
            continue
    return ImageFont.load_default()


def vertical_gradient(size, top, bottom):
    w, h = size
    img = Image.new("RGB", size)
    d = ImageDraw.Draw(img)
    for y in range(h):
        t = y / max(1, h - 1)
        c = tuple(int(top[i] * (1 - t) + bottom[i] * t) for i in range(3))
        d.line([(0, y), (w, y)], fill=c)
    return img


def add_glow(img, xy, radius, color, blur=60, alpha=170):
    glow = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(glow)
    x, y = xy
    d.ellipse((x - radius, y - radius, x + radius, y + radius), fill=color + (alpha,))
    glow = glow.filter(ImageFilter.GaussianBlur(blur))
    img.alpha_composite(glow)


def make_cover():
    W = H = 1080
    img = vertical_gradient((W, H), (7, 16, 31), (17, 32, 43)).convert("RGBA")

    # Distant sky haze.
    haze = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    dh = ImageDraw.Draw(haze)
    dh.polygon([(0, 470), (W, 330), (W, 700), (0, 760)], fill=(28, 78, 94, 55))
    dh.polygon([(0, 600), (W, 430), (W, 680), (0, 830)], fill=(13, 38, 58, 80))
    haze = haze.filter(ImageFilter.GaussianBlur(45))
    img.alpha_composite(haze)

    # Moon and its aura.
    add_glow(img, (762, 262), 212, (247, 183, 98), blur=95, alpha=115)
    add_glow(img, (762, 262), 132, (255, 210, 143), blur=35, alpha=120)
    moon = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    dm = ImageDraw.Draw(moon)
    dm.ellipse((646, 146, 878, 378), fill=(249, 203, 133, 235))
    # A soft shadow on the moon's lower-right rim.
    dm.ellipse((690, 190, 900, 405), fill=(235, 173, 102, 130))
    moon = moon.filter(ImageFilter.GaussianBlur(1.2))
    img.alpha_composite(moon)

    # Sea, built from overlapping wave bands.
    sea = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ds = ImageDraw.Draw(sea)
    bands = [
        ((0, 720), (255, 112, 65), 70),
        ((0, 790), (26, 57, 77), 140),
        ((0, 860), (10, 31, 48), 170),
        ((0, 930), (6, 21, 34), 220),
    ]
    for (x0, y0), top_col, alpha in bands:
        pts = [(x0, H)]
        for x in range(0, W + 24, 24):
            y = y0 + math.sin(x / 95.0 + y0 * 0.05) * 18 + math.sin(x / 37.0 + y0) * 9
            pts.append((x, y))
        pts.append((W, H))
        col = tuple(top_col) + (alpha,)
        ds.polygon(pts, fill=col)
    sea = sea.filter(ImageFilter.GaussianBlur(2.0))
    img.alpha_composite(sea)

    # Moon reflection on the water.
    reflection = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    dr = ImageDraw.Draw(reflection)
    rng = random.Random(11)
    for i in range(17):
        y = 770 + i * 15 + rng.uniform(-4, 4)
        half = 38 + i * 8.5 + rng.uniform(-15, 16)
        x = 762 + math.sin(i * 1.1) * 24
        dr.rounded_rectangle(
            (x - half, y - 2.5, x + half, y + 2.5),
            radius=3,
            fill=(255, 184, 102, max(20, 125 - i * 6)),
        )
    reflection = reflection.filter(ImageFilter.GaussianBlur(3.0))
    img.alpha_composite(reflection)

    # Small ferry / boat silhouette in the foreground.
    boat = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    db = ImageDraw.Draw(boat)
    bx, by = 270, 915
    db.ellipse((bx - 4, by - 96, bx + 4, by + 62), fill=(6, 13, 21, 235))
    db.polygon([(bx - 96, by), (bx + 118, by), (bx + 79, by + 44), (bx - 65, by + 44)], fill=(5, 11, 18, 245))
    db.rectangle((bx - 18, by - 44, bx + 34, by + 8), fill=(8, 17, 25, 245))
    db.rectangle((bx + 38, by - 13, bx + 54, by + 7), fill=(220, 146, 78, 180))
    db.line([(bx + 72, by), (bx + 72, by - 47)], fill=(5, 11, 18, 230), width=4)
    boat = boat.filter(ImageFilter.GaussianBlur(0.8))
    img.alpha_composite(boat)

    # A few distant birds over the left-hand sky. The cover stays mostly
    # pictorial so lyric typography laid over it in the app stays legible.
    birds = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    dbirds = ImageDraw.Draw(birds)
    for bx, by, scale in [(185, 322, 1.0), (246, 288, 0.72), (309, 336, 0.55)]:
        dbirds.arc((bx - 20 * scale, by - 9 * scale, bx, by + 6 * scale), 200, 340, fill=(225, 207, 180, 80), width=max(2, int(3 * scale)))
        dbirds.arc((bx, by - 9 * scale, bx + 20 * scale, by + 6 * scale), 200, 340, fill=(225, 207, 180, 80), width=max(2, int(3 * scale)))
    img.alpha_composite(birds)

    # Very small imprint near the bottom edge (mostly cropped by the app's
    # landscape framing, but it makes the artwork feel like a real sleeve).
    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    dt = ImageDraw.Draw(layer)
    f_small = font(SANS_BOLD, 18)
    dt.text((64, 1020), "N I G H T   F E R R Y   ·   浮 词", font=f_small, fill=(248, 233, 210, 96))
    img.alpha_composite(layer)

    # Vignette.
    vig = Image.new("L", (W, H), 0)
    dv = ImageDraw.Draw(vig)
    dv.ellipse((-260, -320, W + 260, H + 250), fill=200)
    vig = vig.filter(ImageFilter.GaussianBlur(140))
    dark = Image.new("RGBA", (W, H), (0, 0, 0, 255))
    dark.putalpha(vig.point(lambda p: int((255 - p) * 0.68)))
    img.alpha_composite(dark)

    # Fine grain.
    noise = Image.effect_noise((W, H), 18).convert("L")
    grain = Image.merge("RGBA", (noise, noise, noise, Image.new("L", (W, H), 16)))
    img.alpha_composite(grain)

    out = os.path.join(DEMO_DIR, "cover.jpg")
    img.convert("RGB").save(out, "JPEG", quality=92, subsampling=1)
    print("cover", out)


def rounded_mask(size, radius):
    m = Image.new("L", size, 0)
    d = ImageDraw.Draw(m)
    d.rounded_rectangle((0, 0, size[0] - 1, size[1] - 1), radius=radius, fill=255)
    return m


def make_icon(size=1024):
    S = size
    # Transparent canvas with a soft shadow.
    base = vertical_gradient((S, S), (18, 32, 55), (7, 12, 22)).convert("RGBA")
    # Warm moon glow behind the glyph.
    add_glow(base, (int(S * 0.69), int(S * 0.31)), int(S * 0.30), (247, 181, 96), blur=int(S * 0.11), alpha=125)
    draw = ImageDraw.Draw(base)
    draw.ellipse(
        (int(S * 0.60), int(S * 0.20), int(S * 0.79), int(S * 0.39)),
        fill=(249, 203, 133, 230),
    )
    # A few floating notes/dots.
    for cx, cy, r, col in [
        (0.22, 0.20, 0.014, (255, 214, 107, 205)),
        (0.84, 0.74, 0.012, (255, 214, 107, 170)),
        (0.17, 0.66, 0.008, (247, 242, 231, 150)),
    ]:
        draw.ellipse(
            (int(S * cx - S * r), int(S * cy - S * r), int(S * cx + S * r), int(S * cy + S * r)),
            fill=col,
        )
    # Main glyph.
    f = font(SERIF, int(S * 0.55))
    text = "词"
    box = draw.textbbox((0, 0), text, font=f)
    tw, th = box[2] - box[0], box[3] - box[1]
    tx = int(S * 0.49 - tw / 2 - box[0])
    ty = int(S * 0.54 - th / 2 - box[1])
    draw.text((tx, ty), text, font=f, fill=(249, 243, 231, 246))

    mask = rounded_mask((S, S), int(S * 0.225))
    icon = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    icon.paste(base, (0, 0), mask)
    # Subtle inner border.
    border = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    db = ImageDraw.Draw(border)
    db.rounded_rectangle(
        (2, 2, S - 3, S - 3), radius=int(S * 0.225), outline=(255, 243, 222, 26), width=max(2, S // 256)
    )
    icon.alpha_composite(border)
    return icon


def make_tray_icon():
    S = 64
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    # Transparent tray glyph: cream character + warm note dot.
    f = font(SANS_BOLD, 49)
    text = "词"
    box = d.textbbox((0, 0), text, font=f)
    tw, th = box[2] - box[0], box[3] - box[1]
    d.text(((S - tw) / 2 - box[0] - 1, (S - th) / 2 - box[1] - 1), text, font=f, fill=(249, 243, 231, 255))
    d.ellipse((S - 18, 7, S - 7, 18), fill=(255, 214, 107, 255))
    return img


def main():
    make_cover()
    icon = make_icon(1024)
    icon.save(os.path.join(ROOT, "assets", "icon.png"))
    icon.resize((256, 256), Image.LANCZOS).save(
        os.path.join(ROOT, "assets", "icon-256.png")
    )
    icon.save(
        os.path.join(ROOT, "assets", "icon.ico"),
        format="ICO",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )
    tray = make_tray_icon()
    tray.save(os.path.join(ROOT, "assets", "tray.png"))
    tray.resize((32, 32), Image.LANCZOS).save(os.path.join(ROOT, "assets", "tray-32.png"))
    print("icons written")


if __name__ == "__main__":
    main()
