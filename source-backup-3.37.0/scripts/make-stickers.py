#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成鲸鱼娘的表情包素材（data/stickers/<情绪>/xxx.png）。

为什么自己画：网络上的表情包基本都有版权，随包发出去不合适。
这里用 PIL 现画一只简笔鲸鱼娘，每个情绪一张，够用也不惹麻烦。

用法（在仓库根目录）：
    runtime\\python\\python.exe scripts\\make-stickers.py
    runtime\\python\\python.exe scripts\\make-stickers.py --size 300 --force
    runtime\\python\\python.exe scripts\\make-stickers.py --out D:\\我的表情包

生成完重启「启动鲸鲸（全部）.bat」，她回复里写 [[表情:开心]] 就会真的发出去。
想换成自己的图：直接把 png/gif 丢进 data/stickers/<情绪>/ 就行，同名情绪会一起用。
"""

import argparse
import os
import sys

try:
    from PIL import Image, ImageDraw, ImageFont
except Exception as e:  # pragma: no cover
    print("缺少 Pillow：%s" % e)
    sys.exit(2)

BODY = (91, 141, 224, 255)      # 鲸鱼蓝
BODY_DARK = (63, 108, 188, 255)
BELLY = (232, 242, 255, 255)
INK = (38, 52, 92, 255)
BLUSH = (255, 150, 170, 150)
WHITE = (255, 255, 255, 255)
PILL = (43, 74, 140, 238)

FONT_CANDIDATES = [
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\simhei.ttf",
]


def load_font(size):
    for path in FONT_CANDIDATES:
        try:
            return ImageFont.truetype(path, size)
        except Exception:
            continue
    return ImageFont.load_default()


def rounded(draw, box, radius, fill):
    draw.rounded_rectangle(box, radius=radius, fill=fill)


def draw_whale(d, cx, cy, scale=1.0):
    """圆滚滚的鲸鱼身体（含尾巴、肚皮、背鳍）。cx/cy 是身体中心。"""
    w = int(210 * scale)
    h = int(150 * scale)
    body = [cx - w // 2, cy - h // 2, cx + w // 2, cy + h // 2]
    # 尾巴：两个小三角
    tail_y = cy + int(20 * scale)
    d.polygon(
        [
            (cx + w // 2 - int(18 * scale), tail_y - int(26 * scale)),
            (cx + w // 2 + int(34 * scale), tail_y - int(52 * scale)),
            (cx + w // 2 + int(26 * scale), tail_y + int(6 * scale)),
        ],
        fill=BODY_DARK,
    )
    d.polygon(
        [
            (cx + w // 2 - int(18 * scale), tail_y + int(6 * scale)),
            (cx + w // 2 + int(34 * scale), tail_y + int(44 * scale)),
            (cx + w // 2 + int(26 * scale), tail_y - int(6 * scale)),
        ],
        fill=BODY_DARK,
    )
    # 背鳍
    d.polygon(
        [
            (cx - int(20 * scale), cy - h // 2 + int(4 * scale)),
            (cx + int(16 * scale), cy - h // 2 - int(30 * scale)),
            (cx + int(34 * scale), cy - h // 2 + int(10 * scale)),
        ],
        fill=BODY_DARK,
    )
    d.ellipse(body, fill=BODY)
    # 肚皮
    d.ellipse(
        [cx - w // 2 + int(28 * scale), cy + int(6 * scale), cx + w // 2 - int(40 * scale), cy + h // 2 + int(2 * scale)],
        fill=BELLY,
    )
    return body


def draw_eyes(d, cx, cy, scale, kind, look=0):
    ex = int(46 * scale)
    ey = cy - int(16 * scale)
    r = int(15 * scale)
    for i, sx in enumerate((-1, 1)):
        x = cx + sx * ex
        if kind == "open":
            d.ellipse([x - r, ey - r, x + r, ey + r], fill=INK)
            hr = max(2, int(r * 0.32))
            hx = x - hr + look * int(4 * scale)
            d.ellipse([hx - hr, ey - hr - int(3 * scale), hx + hr, ey - hr + int(3 * scale)], fill=WHITE)
        elif kind == "happy":          # ^ ^
            d.arc([x - r, ey - r, x + r, ey + r], 200, 340, fill=INK, width=max(3, int(4 * scale)))
        elif kind == "closed":         # — —
            d.arc([x - r, ey - r // 2, x + r, ey + r], 200, 340, fill=INK, width=max(3, int(4 * scale)))
        elif kind == "angry":          # 眼角向下压
            d.arc([x - r, ey - r, x + r, ey + r], 20, 160, fill=INK, width=max(3, int(4 * scale)))
            d.line([x - r, ey - int(12 * scale), x + r, ey - int(4 * scale)], fill=INK, width=max(2, int(3 * scale)))
        elif kind == "flat":           # 一条直线
            d.line([x - r, ey, x + r, ey], fill=INK, width=max(3, int(4 * scale)))
        elif kind == "teary":
            d.ellipse([x - r, ey - r, x + r, ey + r], fill=WHITE)
            d.ellipse([x - r, ey - r, x + r, ey + r], outline=INK, width=max(2, int(3 * scale)))
            d.ellipse([x - int(r * 0.5), ey - int(r * 0.2), x + int(r * 0.3), ey + int(r * 0.6)], fill=INK)
        elif kind == "x":
            w = max(3, int(4 * scale))
            d.line([x - r, ey - r, x + r, ey + r], fill=INK, width=w)
            d.line([x - r, ey + r, x + r, ey - r], fill=INK, width=w)
        elif kind == "heart":
            s = int(r * 1.15)
            d.polygon(
                [
                    (x, ey + s),
                    (x - s, ey - int(s * 0.2)),
                    (x - int(s * 0.55), ey - int(s * 0.95)),
                    (x, ey - int(s * 0.3)),
                    (x + int(s * 0.55), ey - int(s * 0.95)),
                    (x + s, ey - int(s * 0.2)),
                ],
                fill=(232, 78, 120, 255),
            )


def draw_mouth(d, cx, cy, scale, kind):
    my = cy + int(30 * scale)
    w = int(18 * scale)
    lw = max(3, int(4 * scale))
    if kind == "smile":
        d.arc([cx - w, my - w, cx + w, my + w], 20, 160, fill=INK, width=lw)
    elif kind == "open":
        d.chord([cx - w, my - int(w * 0.9), cx + w, my + int(w * 1.2)], 0, 180, fill=INK)
        d.ellipse([cx - int(w * 0.5), my - int(w * 0.3), cx + int(w * 0.5), my + int(w * 0.25)], fill=(232, 108, 124, 255))
    elif kind == "flat":
        d.line([cx - w, my, cx + w, my], fill=INK, width=lw)
    elif kind == "small":
        d.ellipse([cx - int(w * 0.45), my - int(w * 0.3), cx + int(w * 0.45), my + int(w * 0.3)], fill=INK)
    elif kind == "frown":
        d.arc([cx - w, my + int(w * 0.2), cx + w, my + int(w * 1.6)], 200, 340, fill=INK, width=lw)
    elif kind == "smirk":
        d.arc([cx - w, my - int(w * 0.6), cx + w, my + int(w * 0.8)], 10, 120, fill=INK, width=lw)


def draw_blush(d, cx, cy, scale, strength=1.0):
    w = int(26 * scale)
    h = int(14 * scale)
    color = (255, 138, 160, int(120 * strength))
    for sx in (-1, 1):
        x = cx + sx * int(76 * scale)
        y = cy + int(16 * scale)
        d.ellipse([x - w, y - h, x + w, y + h], fill=color)


def draw_drops(d, cx, cy, scale, count=2, color=(120, 190, 255, 255)):
    for i in range(count):
        x = cx + int((i - 0.5) * 34 * scale)
        y = cy + int((10 + i * 12) * scale)
        r = int(9 * scale)
        d.ellipse([x - r, y - r * 2, x + r, y + r], fill=color)


def draw_caption(d, size, text):
    font = load_font(int(size * 0.115))
    pad_x = int(size * 0.05)
    pad_y = int(size * 0.022)
    try:
        l, t, r, b = d.textbbox((0, 0), text, font=font)
        tw, th = r - l, b - t
    except Exception:
        tw, th = len(text) * int(size * 0.1), int(size * 0.12)
    box_w = tw + pad_x * 2
    box_h = th + pad_y * 2
    x0 = (size - box_w) // 2
    y0 = size - box_h - int(size * 0.05)
    rounded(d, [x0, y0, x0 + box_w, y0 + box_h], box_h // 2, PILL)
    d.text((x0 + pad_x, y0 + pad_y - t), text, font=font, fill=WHITE)


EMOTIONS = {
    "开心": dict(eyes="happy", mouth="open", blush=1.0),
    "生气": dict(eyes="angry", mouth="frown", blush=0.8, anger=True),
    "无语": dict(eyes="flat", mouth="flat", dots=True),
    "害羞": dict(eyes="closed", mouth="small", blush=1.4),
    "委屈": dict(eyes="teary", mouth="frown", tears=True),
    "哭": dict(eyes="closed", mouth="frown", tears=True, heavy_tears=True),
    "得意": dict(eyes="half", mouth="smirk"),
    "疑惑": dict(eyes="open", mouth="small", look=1, question=True),
    "比心": dict(eyes="heart", mouth="smile", blush=1.0, heart=True),
    "饿": dict(eyes="open", mouth="open", drool=True),
    "累": dict(eyes="closed", mouth="small", sweat=True),
    "晚安": dict(eyes="closed", mouth="small", moon=True),
}


def render(emotion, size=360):
    conf = EMOTIONS[emotion]
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    scale = size / 360.0
    cx = size // 2
    cy = int(size * 0.44)

    # 地影
    d.ellipse(
        [cx - int(96 * scale), cy + int(74 * scale), cx + int(96 * scale), cy + int(96 * scale)],
        fill=(40, 60, 110, 26),
    )
    draw_whale(d, cx, cy, scale)

    if conf.get("moon"):
        m = int(22 * scale)
        mx, my = cx + int(104 * scale), cy - int(78 * scale)
        d.ellipse([mx - m, my - m, mx + m, my + m], fill=(255, 226, 140, 255))
        d.ellipse([mx - m + int(10 * scale), my - m - int(4 * scale), mx + m + int(10 * scale), my + m - int(4 * scale)], fill=(0, 0, 0, 0))
        f = load_font(int(26 * scale))
        d.text((cx + int(66 * scale), cy - int(104 * scale)), "Z", font=f, fill=(150, 190, 255, 255))
        d.text((cx + int(40 * scale), cy - int(128 * scale)), "z", font=f, fill=(150, 190, 255, 200))

    draw_eyes(d, cx, cy, scale, conf["eyes"], conf.get("look", 0))
    draw_mouth(d, cx, cy, scale, conf["mouth"])
    if conf.get("blush"):
        draw_blush(d, cx, cy, scale, conf["blush"])
    if conf.get("tears"):
        draw_drops(d, cx + int(58 * scale), cy - int(6 * scale), scale, 3 if conf.get("heavy_tears") else 2)
    if conf.get("anger"):
        s = int(20 * scale)
        x, y = cx + int(78 * scale), cy - int(64 * scale)
        for i in range(4):
            ang = i * 45
            import math

            dx = math.cos(math.radians(ang)) * s
            dy = math.sin(math.radians(ang)) * s
            d.line([x, y, x + dx, y + dy], fill=(232, 72, 90, 255), width=max(3, int(4 * scale)))
    if conf.get("question"):
        f = load_font(int(46 * scale))
        d.text((cx + int(74 * scale), cy - int(96 * scale)), "?", font=f, fill=(120, 170, 255, 255))
    if conf.get("dots"):
        f = load_font(int(40 * scale))
        for i, ch in enumerate("..."):
            d.text((cx + int(48 * scale) + i * int(16 * scale), cy - int(86 * scale)), ch, font=f, fill=(140, 175, 235, 255))
    if conf.get("heart"):
        s = int(18 * scale)
        x, y = cx + int(86 * scale), cy - int(72 * scale)
        d.polygon(
            [(x, y + s), (x - s, y - int(s * 0.2)), (x - int(s * 0.5), y - s), (x, y - int(s * 0.3)),
             (x + int(s * 0.5), y - s), (x + s, y - int(s * 0.2))],
            fill=(232, 78, 120, 255),
        )
    if conf.get("drool"):
        x, y = cx + int(12 * scale), cy + int(52 * scale)
        d.ellipse([x - int(5 * scale), y, x + int(5 * scale), y + int(16 * scale)], fill=(160, 210, 255, 220))
    if conf.get("sweat"):
        x, y = cx + int(80 * scale), cy - int(52 * scale)
        d.ellipse([x - int(9 * scale), y - int(14 * scale), x + int(9 * scale), y + int(6 * scale)], fill=(150, 205, 255, 235))

    draw_caption(d, size, emotion)
    return img


def main():
    ap = argparse.ArgumentParser(description="生成鲸鱼娘的表情包素材")
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    ap.add_argument("--out", default=os.path.join(here, "data", "stickers"), help="输出目录（默认 data/stickers）")
    ap.add_argument("--size", type=int, default=360, help="边长，默认 360")
    ap.add_argument("--force", action="store_true", help="覆盖已经存在的文件")
    ap.add_argument("--only", default="", help="只生成某个情绪，比如 开心")
    args = ap.parse_args()

    targets = [args.only] if args.only else list(EMOTIONS.keys())
    made = 0
    skipped = 0
    for emo in targets:
        if emo not in EMOTIONS:
            print("没有这个情绪：%s（可选：%s）" % (emo, "、".join(EMOTIONS)))
            return 2
        folder = os.path.join(args.out, emo)
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, "%s_01.png" % emo)
        if os.path.exists(path) and not args.force:
            skipped += 1
            continue
        render(emo, args.size).save(path, "PNG")
        made += 1
    print("生成 %d 张，跳过 %d 张（已存在），目录：%s" % (made, skipped, args.out))
    print("下一步：重启「启动鲸鲸（全部）.bat」，然后让她发表情包试试。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
