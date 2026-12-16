#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""不点鼠标，只量坐标：把桥接里 find_toolbar_icons 的结果画到截图上。

用法：
    runtime\\python\\python.exe examples\\_probe_toolbar.py
输出：
    data/logs/probe-toolbar.png  —— 十个预测点击点都画了十字线
    stdout                       —— y 行、图标簇、预测坐标

为什么要有这个脚本：语音条/表情包发不出去时，最常见的是「坐标量歪了」，
但桥接日志只能说「点了没反应」。这里直接把十字线画在图上，一眼就能看出
语音按钮的预测点到底压没压在图标上。
"""
import ctypes
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def _dpi():
    try:
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    except Exception:
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
        except Exception:
            pass


def find_render_window():
    """渲染子窗口是**子窗口**，EnumWindows（只列顶层）找不到，得从微信主窗往下走。"""
    import win32gui
    tops = []

    def top_cb(h, _):
        if not win32gui.IsWindowVisible(h):
            return
        cls = win32gui.GetClassName(h)
        if cls.startswith("Qt5") and cls.endswith("QWindowIcon"):
            tops.append(h)

    win32gui.EnumWindows(top_cb, None)
    for t in tops:
        hit = {}

        def child_cb(c, _):
            # 微信不同小版本的类名不一样：4.1.9 是 MMUIRenderSubWindow，
            # 4.2.x 改成了 MMUIRenderSubWindowHW，按前缀认。
            if win32gui.GetClassName(c).startswith("MMUIRenderSubWindow"):
                hit["h"] = c

        try:
            win32gui.EnumChildWindows(t, child_cb, None)
        except Exception:
            continue
        if "h" in hit:
            return hit["h"]
    return None


def merge_clusters(clusters, gap=10):
    out = []
    for c in clusters:
        if out and c[0] - out[-1][1] <= gap:
            out[-1][1] = c[1]
        else:
            out.append([c[0], c[1]])
    return [c for c in out if 8 <= c[1] - c[0] <= 60]


def find_toolbar_icons(img, debug=None):
    px = img.load()
    W, H = img.size
    x_lo, x_hi = int(W * 0.30), int(W * 0.94)
    best = None
    for y in range(max(1, H - 110), max(H - 8, 2)):
        clusters = []
        for x in range(x_lo, x_hi):
            if px[x, y] < 200:
                if clusters and x - clusters[-1][1] <= 4:
                    clusters[-1][1] = x
                else:
                    clusters.append([x, x])
        icons = merge_clusters(clusters)
        if not icons:
            continue
        if best is None or len(icons) > best[0]:
            best = (len(icons), y, clusters)
    if not best:
        return None, []
    score, y, clusters = best
    if debug is not None:
        debug.update({"w": W, "h": H, "row": y, "icons": score,
                      "clusters": len(clusters)})
    if score < 3:
        return None, []
    return y, merge_clusters(clusters)


def main():
    _dpi()
    from PIL import ImageDraw, ImageGrab
    h = find_render_window()
    if not h:
        print("没找到 MMUIRenderSubWindow：微信没开或不是 4.x 渲染窗口")
        return 1
    import win32gui
    r = win32gui.GetWindowRect(h)
    W, H = r[2] - r[0], r[3] - r[1]
    print("渲染窗口 rect=%s  size=%dx%d" % (r, W, H))
    img = ImageGrab.grab(bbox=r).convert("RGB")
    gray = img.convert("L")
    dbg = {}
    y, clusters = find_toolbar_icons(gray, dbg)
    print("工具栏行 y=%s  debug=%s" % (y, dbg))
    print("图标簇：", clusters)
    if y is None:
        print("工具栏没认出来，语音/表情按钮都无从下手")
        return 2

    voice = (int(W * 0.888), y)
    send = (int(W * 0.954), y)
    print("预测 语音按钮=(%d,%d)  发送按钮=(%d,%d)（窗口内坐标）" % (voice + send))
    print("屏幕坐标 语音=(%d,%d) 发送=(%d,%d)"
          % (r[0] + voice[0], r[1] + voice[1], r[0] + send[0], r[1] + send[1]))

    d = ImageDraw.Draw(img)
    for (cx, cy), color in ((voice, (255, 0, 0)), (send, (0, 128, 255))):
        d.line([(cx - 16, cy), (cx + 16, cy)], fill=color, width=2)
        d.line([(cx, cy - 16), (cx, cy + 16)], fill=color, width=2)
        d.ellipse([cx - 19, cy - 19, cx + 19, cy + 19], outline=color, width=2)
    # 把这一行放大 4 倍另存一张，方便肉眼核对
    band = (0, max(0, y - 40), W, min(H, y + 40))
    img.crop(band).resize(((band[2] - band[0]) * 2, (band[3] - band[1]) * 4)).save(
        os.path.join(ROOT, "data", "logs", "probe-toolbar-band.png"))

    out = os.path.join(ROOT, "data", "logs", "probe-toolbar.png")
    img.save(out)
    print("已存：", out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
