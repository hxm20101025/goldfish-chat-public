# -*- coding: utf-8 -*-
"""只读探测：量输入框位置，不点鼠标、不发消息。"""
import os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import uia_compat
print("uia_compat.apply =", uia_compat.apply())
from wechatauto import WeChatGUI

t0 = time.time()
g = WeChatGUI()
print("init %.1fs" % (time.time()-t0))
print("render", g.render_w, g.render_h, "origin", g.origin_x, g.origin_y)
print("right_pane_left", g.right_pane_left)
for i in range(3):
    t = time.time()
    try:
        box = g._probe_input_box()
    except Exception as e:
        box = "ERR %r" % (e,)
    print("probe#%d %.1fs -> %s" % (i+1, time.time()-t, box))
    if box:
        break
    time.sleep(0.5)
t = time.time()
print("get_input_box %.1fs -> %s" % (time.time()-t, g.get_input_box()))
