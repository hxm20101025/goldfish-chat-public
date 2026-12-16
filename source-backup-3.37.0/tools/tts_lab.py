#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""音色试听台：同一句话，把所有音色 × 常用变调各合成一遍，摊在 data/tts_lab 里。

用法：
    runtime\\python\\python.exe tools\\tts_lab.py
    runtime\\python\\python.exe tools\\tts_lab.py --text "主人，我回来啦" --play

产出：
    data/tts_lab/<音色>_p<变调>_<新/旧>.wav
    data/tts_lab/清单.txt      每个文件的音色/变调/时长/基频（挑的时候照着看）

「旧」= 以前的 asetrate 变调（共振峰跟着升高，像娃娃音）；
「新」= rubberband formant=preserved（只改音高，保住原本音色）。
"""
import argparse
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "examples"))

import wechatauto_bridge as B  # noqa: E402

OUT_DIR = os.path.join(ROOT, "data", "tts_lab")

# 三个手调过的预设：(音色, 全局变调)。都是「保住共振峰」之后的自然听感，
# 想再改就自己 --apply，别在这张表里加一堆只差 0.5 半音的项。
PRESETS = {
    "gentle": ("Serena", 1.0),     # 温柔姐姐：偏低、慢一点，最像真人
    "genki": ("Cherry", 2.0),      # 元气少女：现在的默认，亮但不刺
    "cool": ("Chelsie", 0.0),      # 清冷御姐：低沉、不带甜味
}
DEFAULT_TEXT = "主人，今天也要好好吃饭呀，我在这儿等你回来"

# (音色, 全局变调半音, 说明)
COMBOS = [
    ("Cherry", 0.0, "甜美少女音·原调"),
    ("Cherry", 2.0, "甜美少女音·+2（现在用的）"),
    ("Cherry", 4.0, "甜美少女音·+4（更幼）"),
    ("Serena", 0.0, "温柔成熟女声·原调"),
    ("Serena", 2.0, "温柔成熟女声·+2"),
    ("Chelsie", 0.0, "知性偏低女声·原调"),
    ("Chelsie", 2.0, "知性偏低女声·+2"),
    ("Ethan", 0.0, "男声·原调（对照）"),
]


def analyze(path):
    """量一下时长/音量/基频，用来确认「真的变了调」而不是只改了个名字。"""
    try:
        import array
        import math
        import wave

        with wave.open(path, "rb") as w:
            rate = float(w.getframerate() or 24000)
            frames = w.getnframes()
            data = w.readframes(frames)
        a = array.array("h")
        a.frombytes(data)
        if not a:
            return 0.0, 0, 0
        secs = round(len(a) / rate, 2)
        rms = int(math.sqrt(sum(x * x for x in a[::7]) / max(1, len(a[::7]))))
        # 粗基频：取最响的 2048 点做自相关
        win = 2048
        best_i, best_e = 0, -1
        for i in range(0, max(1, len(a) - win), win * 4):
            e = sum(x * x for x in a[i:i + win])
            if e > best_e:
                best_e, best_i = e, i
        seg = a[best_i:best_i + win]
        lo, hi = int(rate / 400), int(rate / 70)
        best_lag, best_score = 0, 0.0
        for lag in range(lo, min(hi, len(seg) - 1)):
            s1 = sum(seg[j] * seg[j + lag] for j in range(0, len(seg) - lag, 3))
            if s1 > best_score:
                best_score, best_lag = s1, lag
        f0 = int(rate / best_lag) if best_lag else 0
        return secs, rms, f0
    except Exception:
        return 0.0, 0, 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--text", default=DEFAULT_TEXT)
    ap.add_argument("--play", action="store_true", help="合成完挨个放一遍（会出声）")
    ap.add_argument("--from-existing", action="store_true", help="只重新分析已有的 wav，不再合成")
    ap.add_argument("--apply", nargs=2, metavar=("VOICE", "PITCH"),
                    help="把选好的音色写进 config.json，例如 --apply Cherry 2")
    ap.add_argument("--preset", choices=sorted(PRESETS), help="一键套用预设（见 PRESETS）")
    args = ap.parse_args()
    os.makedirs(OUT_DIR, exist_ok=True)

    if args.preset:
        args.apply = PRESETS[args.preset]
    if args.apply:
        voice, pitch = args.apply[0], float(args.apply[1])
        cfg_path = os.path.join(ROOT, "config.json")
        import json
        cfg = json.load(open(cfg_path, encoding="utf-8"))
        cfg.setdefault("tts", {})["voice"] = voice
        cfg["tts"]["pitch"] = pitch
        with open(cfg_path, "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n")
        # 样本校准记录一并清掉，免得下次一看「已按样本校准」还以为没生效
        try:
            os.remove(os.path.join(ROOT, "data", "voice.json"))
        except OSError:
            pass
        print("已写入 config.json：tts.voice=%s，tts.pitch=%+.1f（重启桥接后生效）" % (voice, pitch))
        return

    rows = []
    if args.from_existing:
        for voice, pitch, note in COMBOS:
            for mode in ("new", "old"):
                dst = os.path.join(OUT_DIR, "%s_p%+.1f_%s.wav" % (voice, pitch, mode))
                if not os.path.exists(dst):
                    continue
                secs, rms, f0 = analyze(dst)
                rows.append((os.path.basename(dst), voice, pitch, mode, secs, rms, f0, note))
                print("[ok] %-24s %5.2fs RMS=%-6d F0=%sHz  %s" % (
                    os.path.basename(dst), secs, rms, f0 or "?", note))
    for voice, pitch, note in ([] if args.from_existing else COMBOS):
        B.TTS_PITCH = pitch
        for mode in ("new", "old"):
            if mode == "old":
                B._RUBBERBAND.update({"known": True, "ok": False})   # 临时退回老滤镜
            else:
                B._RUBBERBAND.update({"known": False, "ok": True})
            try:
                wav = B.tts_synth(args.text, voice=voice, style="", max_chars=120)
            except Exception as e:                                  # noqa: BLE001
                print("[!] %s p%+.1f %s 合成失败：%r" % (voice, pitch, mode, e))
                continue
            dst = os.path.join(OUT_DIR, "%s_p%+.1f_%s.wav" % (voice, pitch, mode))
            try:
                if os.path.exists(dst):
                    os.remove(dst)
                os.replace(wav, dst)
            except Exception:
                dst = wav
            secs, rms, f0 = analyze(dst)
            rows.append((os.path.basename(dst), voice, pitch, mode, secs, rms, f0, note))
            print("[ok] %-24s %5.2fs RMS=%-6d F0=%sHz  %s" % (
                os.path.basename(dst), secs, rms, f0 or "?", note))
            if args.play:
                try:
                    import winsound
                    winsound.PlaySound(dst, winsound.SND_FILENAME)
                except Exception:
                    pass
    B._RUBBERBAND.update({"known": False, "ok": True})

    manifest = os.path.join(OUT_DIR, "清单.txt")
    with open(manifest, "w", encoding="utf-8") as f:
        f.write("音色试听清单（同一句话：%s）\n" % args.text)
        f.write("文件名\t音色\t变调\t滤镜\t时长\t音量\t基频\t说明\n")
        for r in rows:
            f.write("%s\t%s\t%+.1f\t%s\t%.2f\t%d\t%s\t%s\n" % (
                r[0], r[1], r[2], "新(rubberband)" if r[3] == "new" else "旧(asetrate)", r[4], r[5], r[6], r[7]))
        f.write("\n挑好之后改 config.json 的 tts.voice / tts.pitch 即可；"
                "想全部重来就删掉 data/voice.json。\n")
    print("\n->", manifest)


if __name__ == "__main__":
    main()
