# -*- coding: utf-8 -*-
"""给贴图库做一份「这张图是不是鲸鲸本人」的离线标记。

判据只用颜色：鲸鲸是深蓝长卷发，所以「蓝像素够多」+「蓝像素聚成一块」
（头发是一整片，背景蓝往往是散的/大面积的）两个条件一起用。

输出 data/sticker-self.json：
  { "文件名": {"self": true|false, "blue": 0.42, "cluster": 1.0}, "_说明": "..." }
"""
import json
import os
import sys

import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STICKER_DIR = os.path.join(ROOT, "data", "stickers")
OUT = os.path.join(ROOT, "data", "sticker-self.json")

# 蓝头发大致落在这个色相区间（度）；紫的那端收在 275 内，别把紫背景算进来
HUE_LO, HUE_HI = 195.0, 275.0
SAT_MIN, VAL_MIN = 0.30, 0.15

# 判成「她自己」的门槛：蓝像素占比 + 最蓝的那一格有多蓝
SELF_BLUE_MIN = 0.30
SELF_CLUSTER_MIN = 0.90

GRID = 8


def blue_mask(arr):
    """arr: HxWx3 uint8 -> bool mask of 「蓝」。"""
    a = arr.astype(np.float32) / 255.0
    r, g, b = a[:, :, 0], a[:, :, 1], a[:, :, 2]
    maxc = np.maximum(np.maximum(r, g), b)
    minc = np.minimum(np.minimum(r, g), b)
    delta = maxc - minc
    v = maxc
    s = np.where(maxc > 1e-6, delta / np.maximum(maxc, 1e-6), 0.0)
    h = np.zeros_like(maxc)
    d = np.where(delta == 0, 1.0, delta)
    nz = delta > 1e-6
    with np.errstate(divide="ignore", invalid="ignore"):
        h = np.where(nz & (maxc == r), ((g - b) / d) % 6.0, h)
        h = np.where(nz & (maxc == g), (b - r) / d + 2.0, h)
        h = np.where(nz & (maxc == b), (r - g) / d + 4.0, h)
    h = h * 60.0
    return (h >= HUE_LO) & (h <= HUE_HI) & (s >= SAT_MIN) & (v >= VAL_MIN)


def measure(path, size=48):
    with Image.open(path) as im:
        im = im.convert("RGB")
        im.thumbnail((size, size))
        arr = np.asarray(im)
    m = blue_mask(arr)
    total = float(m.size) or 1.0
    blue = float(m.sum()) / total
    # 局部聚集度：网格里最蓝的一格占比（头发会占满一整格，散落的背景蓝不会）
    h, w = m.shape
    gh, gw = max(1, h // GRID), max(1, w // GRID)
    cluster = 0.0
    for i in range(GRID):
        for j in range(GRID):
            cell = m[i * gh:(i + 1) * gh, j * gw:(j + 1) * gw]
            if cell.size:
                cluster = max(cluster, float(cell.sum()) / float(cell.size))
    return blue, cluster


def main():
    names = sorted(
        f for f in os.listdir(STICKER_DIR)
        if os.path.splitext(f)[1].lower() in (".png", ".gif", ".jpg", ".jpeg", ".webp", ".apng")
    )
    out = {
        "_说明": (
            "这张贴图里有没有蓝发小姑娘（也就是鲸鲸自己）。self=true 只在高置信时才给："
            f"蓝像素占比 ≥ {SELF_BLUE_MIN} 且最蓝的那一格 ≥ {SELF_CLUSTER_MIN}。"
            "由 tools/scan_sticker_self.py 离线生成，换素材库后重跑即可。"
        )
    }
    n_self = 0
    bad = []
    for i, name in enumerate(names):
        try:
            blue, cluster = measure(os.path.join(STICKER_DIR, name))
        except Exception as exc:  # noqa: BLE001
            bad.append([name, str(exc)[:80]])
            continue
        is_self = bool(blue >= SELF_BLUE_MIN and cluster >= SELF_CLUSTER_MIN)
        if is_self:
            n_self += 1
        out[name] = {"self": is_self, "blue": round(blue, 3), "cluster": round(cluster, 3)}
        if (i + 1) % 400 == 0:
            print("...%d/%d" % (i + 1, len(names)), file=sys.stderr, flush=True)

    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=0)
    print("done: %d 张，判成她自己 %d 张（%.1f%%），失败 %d 张"
          % (len(out) - 1, n_self, 100.0 * n_self / max(1, len(out) - 1), len(bad)))
    if bad:
        print(json.dumps(bad[:10], ensure_ascii=False))


if __name__ == "__main__":
    main()
