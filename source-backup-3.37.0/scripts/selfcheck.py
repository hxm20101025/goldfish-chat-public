# -*- coding: utf-8 -*-
"""鲸鲸 · 一键自检（全套）：环境 + 语音合成 + 语音识别 + 看图 + 微信发送。

双击项目根目录的「一键修复并自检.bat」就会跑这个脚本。它把以前散在各处的
检查放到一起，跑完给一张汇总表：

  1. 环境        node server.js --doctor（Node、config、Key、表情包素材……）
  2. 语音合成    真合成一句 wav（不碰微信；引擎链 dashscope → edge-tts → Windows 离线）
  3. 语音识别    把刚合成的 wav 转回文字，闭环验证 ASR
  4. 看图        node scripts/vision-selftest.js（内置测试图真调一次视觉模型）
  5. 微信发送    examples/uia_selftest.py（需要微信登录着、桥接窗口先关掉）

用法：
    runtime\\python\\python.exe scripts\\selfcheck.py                # 全套
    runtime\\python\\python.exe scripts\\selfcheck.py --skip-wechat  # 不碰微信（无人值守时用）

第 5 步会真的给「文件传输助手」发一条测试消息，需要人坐在电脑前
（微信要登录、在最前面，屏幕不能锁）。无人值守请加 --skip-wechat。
"""

from __future__ import annotations

import io
import os
import shutil
import subprocess
import sys
import time
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, "examples"))
sys.stdout.reconfigure(encoding="utf-8", errors="replace")

RESULTS = []  # [(名称, 是否通过, 说明)]


def record(name, ok, note=""):
    RESULTS.append((name, bool(ok), note))
    print("%s %s%s" % ("✓" if ok else "✗", name, ("：" + note) if note else ""))


def banner(title):
    print()
    print("=" * 56)
    print(" " + title)
    print("=" * 56)


def find_node():
    exe = shutil.which("node")
    if exe:
        return exe
    bundled = os.path.join(ROOT, "runtime", "node.exe")
    return bundled if os.path.isfile(bundled) else None


def check_env():
    banner("第 1 步 · 环境检查（node server.js --doctor）")
    node = find_node()
    if not node:
        record("环境", False, "找不到 node（PATH 里没有，runtime\\node.exe 也不在）")
        return False
    try:
        code = subprocess.call([node, os.path.join(ROOT, "server.js"), "--doctor"])
    except Exception as e:                                     # noqa: BLE001
        record("环境", False, "跑不起来：%r" % (e,))
        return False
    record("环境", code == 0, "doctor 退出码 %d" % code)
    return code == 0


def check_tts_and_asr():
    banner("第 2~3 步 · 语音合成（TTS）+ 语音识别（ASR）闭环")
    try:
        import wechatauto_bridge as bridge                     # noqa: E402
    except Exception as e:                                     # noqa: BLE001
        record("语音合成", False, "桥接模块导入失败：%r" % (e,))
        record("语音识别", False, "同上（ASR 也在桥接模块里）")
        return

    # —— 语音合成：真调引擎链合成一句 ——
    wav_path = ""
    try:
        t0 = time.time()
        wav_path = bridge.tts_synth("主人你好，鲸鲸语音自检。")
        size = os.path.getsize(wav_path) if wav_path else 0
        record("语音合成", bool(wav_path and size > 200),
               "%.1fs 合成 %d 字节（%s）" % (time.time() - t0, size, os.path.basename(wav_path)))
    except Exception as e:                                     # noqa: BLE001
        record("语音合成", False, "%r" % (e,))

    # —— 语音识别：把刚合成的 wav 转回文字，闭环 ——
    if not wav_path:
        record("语音识别", False, "没合成出 wav，识别这步跳过")
        return
    try:
        with open(wav_path, "rb") as f:
            data = f.read()
        with wave.open(io.BytesIO(data)) as w:
            seconds = w.getnframes() / float(w.getframerate())
        if not bridge.VOICE_API_KEY:
            record("语音识别", False, "没有 Key（config.json 的 voice.apiKey 或网页设置里的 Key）")
            return
        t0 = time.time()
        text = bridge.asr_transcribe(
            data, bridge.VOICE_API_KEY, bridge.VOICE_MODEL,
            bridge.VOICE_BASE_URL, bridge.VOICE_TIMEOUT,
        )
        said = bridge.clean_transcript(text)
        record("语音识别", bool(said),
               "%.1fs 识别出「%s」（%.1fs 音频）" % (time.time() - t0, (said or "（空）")[:24], seconds))
    except Exception as e:                                     # noqa: BLE001
        record("语音识别", False, "%r" % (e,))


def check_vision():
    banner("第 4 步 · 看图检查（scripts/vision-selftest.js）")
    node = find_node()
    if not node:
        record("看图", False, "找不到 node，跑不了 vision-selftest.js")
        return
    script = os.path.join(ROOT, "scripts", "vision-selftest.js")
    if not os.path.isfile(script):
        record("看图", False, "缺少 " + script)
        return
    try:
        code = subprocess.call([node, script])
    except Exception as e:                                     # noqa: BLE001
        record("看图", False, "%r" % (e,))
        return
    record("看图", code == 0, "退出码 %d" % code)


def check_wechat():
    banner("第 5 步 · 微信发送检查（需要微信登录、桥接窗口已关）")
    script = os.path.join(ROOT, "examples", "uia_selftest.py")
    if not os.path.isfile(script):
        record("微信发送", False, "缺少 " + script)
        return
    env = dict(os.environ)
    env.setdefault("PYTHONUTF8", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    try:
        code = subprocess.call([sys.executable, "-u", script], env=env)
    except Exception as e:                                     # noqa: BLE001
        record("微信发送", False, "%r" % (e,))
        return
    record("微信发送", code == 0, "退出码 %d（日志 data\\uia-selftest.log）" % code)


def summary():
    banner("自检汇总")
    width = max(len(n) for n, _, _ in RESULTS) if RESULTS else 4
    all_ok = True
    for name, ok, note in RESULTS:
        all_ok = all_ok and ok
        print("  %s  %s%s" % ("✓" if ok else "✗", name.ljust(width + 2), ("：" + note) if note else ""))
    print()
    print("结论：" + ("全部正常，鲸鲸状态良好 🐋" if all_ok else "有上面打 ✗ 的项目，按提示修一下再跑一次"))
    return 0 if all_ok else 1


def main():
    print("🐋 鲸鲸 · 一键自检（全套）")
    print("   时间：%s   目录：%s" % (time.strftime("%Y-%m-%d %H:%M:%S"), ROOT))
    skip_wechat = "--skip-wechat" in sys.argv
    if skip_wechat:
        print("   （--skip-wechat：本次不碰微信，第 5 步跳过）")
    check_env()
    check_tts_and_asr()
    check_vision()
    if not skip_wechat:
        check_wechat()
    else:
        print()
        print("（已跳过微信发送检查：需要人坐在电脑前、微信登录且桥接已关）")
    return summary()


if __name__ == "__main__":
    sys.exit(main())
