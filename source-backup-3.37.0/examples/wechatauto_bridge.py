#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
鲸鲸 · 微信 4.x 桥接（不注入、不修改微信）

原理：
  - 读消息：解密微信 4.x 本地 SQLite 数据库（只读，需要微信处于登录状态）
  - 发消息：驱动微信窗口（UI 自动化 + 剪贴板），相当于有人替你打字发送

前置：
  1. WeChat 4.x 已登录（建议用小号）
  2. 已装依赖：pip install wechatauto-replica requests
  3. 鲸鲸服务已启动（双击 启动鲸鱼娘.bat）
  4. config.json 里 gateway.wechat.enabled = true（脚本会读 token）

用法：
  python examples/wechatauto_bridge.py

注意：
  - 发送消息会抢微信窗口焦点，这是 4.x 自动化的正常表现。
  - 微信必须保持登录；退出登录后数据库密钥会失效。
  - 自动化不是微信官方接口，仍有账号风险，只用小号 + 测试群。
"""

import json
import random
import urllib.parse
import os
# 关掉 wechatauto 的「拟人节流」（默认 natural：120 秒内 6 次写就冷却 30~75 秒）
os.environ.setdefault("WECHATAUTO_RHYTHM", "off")
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
import sys
import subprocess
import threading
import queue
from concurrent.futures import ThreadPoolExecutor
import logging
import time
import re
import ctypes

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_PATH = os.path.join(ROOT, "config.json")
LOG_FILE = os.path.join(ROOT, "data", "wechat-bridge-4x.log")

# 只回复这些会话（留空 = 全部会话都交给鲸鲸判断）
# 例如 ["文件传输助手", "深海鱼塘"]
ONLY_CHATS = []

# 距离启动多久之前的消息不处理（秒）
SKIP_OLDER_THAN = 10
# 群里/私聊安静满这么久，才把错过的消息合并成一条发给主人（不再是固定间隔发）
DIGEST_MINUTES = 10
# 攒下的消息不满这么多条就不发汇总（先攒着，攒够再一次性发）
DIGEST_MIN_COUNT = 40
MASTER_WXID = ''
# 夜间静默 / 每分钟上限的默认值：配置读不到时也得有（否则后面会 NameError）
NIGHT_QUIET_RAW = "01:30-07:00"
MAX_REPLIES_PER_MIN = 4
# 看图/听音/认表情最终失败时，要不要换一句「没看清/没听清」照常回（默认开）。
# 关掉就回到老行为：认不出来就不说话，整条消息默默丢掉。
MEDIA_FAIL_FALLBACK = True
# 超过这么多秒的旧消息直接不回，避免“回上一条”
STALE_AFTER = float(os.environ.get("WHALE_STALE_AFTER", "4"))
try:
    _cfg_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "config.json")
    with open(_cfg_path, "r", encoding="utf-8-sig") as _f:
        _cfg = json.load(_f)
    _stale = (_cfg.get("wechat") or {}).get("staleAfterSec")
    if isinstance(_stale, (int, float)) and _stale > 0:
        STALE_AFTER = float(_stale)
    _wechat = _cfg.get("wechat") or {}
    GAME_TOKENS = [str(x).lower() for x in (_wechat.get("gameWhitelist") or []) if str(x).strip()]
    AWAY_NOTICE = bool(_wechat.get("awayNotice", True))
    RETURN_NOTICE = bool(_wechat.get("returnNotice", True))
    QUEUED_MAX_AGE = float(_wechat.get("queuedMaxAgeSec", 300))
    QUEUED_MAX_CHATS = int(_wechat.get("queuedMaxChats", 2))
    QUOTE_REPLY = bool(_wechat.get("quoteReply", True))
    # 看图/听音/认表情失败时改用「没看清/没听清」的白描照常回（缺省开）。
    # 关掉 = 旧行为：识别不出来就不说话。
    MEDIA_FAIL_FALLBACK = bool(_wechat.get("mediaFailFallback", True))
    # UIA 彻底发不出去时，退到「Ctrl+F 搜索会话 → 粘贴 → 回车」的键盘通道（会抢前台）
    KEYBOARD_FALLBACK = bool(_wechat.get("keyboardFallback", True))
    # OCR 兜底（截屏找发送按钮）：这台机器上 PIL 截屏会卡死，卡满 40 秒会被看门狗
    # os._exit(2) 重启，等于「好好的桥接自己断一次」。默认关掉，只留 UIA + 键盘。
    OCR_FALLBACK = bool(_wechat.get("ocrFallback", False))
    LOW_BATTERY_PCT = float(_wechat.get("lowBatteryPercent", 5))
    GOODNIGHT_TEXT = str(_wechat.get("goodnightText", "晚安，电量快没了，我先睡啦，明天见～"))
    # 发送节奏档位（wechatauto.rhythm）：natural / calm / fast / off。
    # natural 是库默认：两次「写动作」之间强制 2.5~6 秒 —— 防风控，但聊天里显得很慢。
    # fast 仍是非恒定节奏（0.6~1.4 秒 + 突发上限 20 条/2 分钟），只是不再一等好几秒。
    RHYTHM_PROFILE = str(_wechat.get("rhythmProfile", "")).strip().lower()
    # 一条回复拆成多条气泡后，两条之间的间隔（秒）。库的 gate 已经管了节奏，这里只是补充停顿。
    _bg = _wechat.get("bubbleGapSec", 0.6)
    BUBBLE_GAP = min(5.0, max(0.0, float(_bg) if isinstance(_bg, (int, float)) else 0.6))
    # 主动分享 / 主动搭话 / 朋友圈 / 好友这几类「定时动作」的开关和参数，
    # 全部在各自的 watch 循环里用 live_cfg() 每轮重读 —— 网页上保存后 1~2 分钟内生效，
    # 不用再重启桥接（2026-11-21 之前这里读死一次，用户开了朋友圈一直不发，查了半天就是它）。
    # 像真人一点：打字有快慢、发之前先愣一下、气泡之间不等固定秒数。
    # 死板的地方更容易被风控盯上，也更像脚本：
    #   - 以前每条消息都是「剪贴板瞬间出现 + 立刻回车」，间隔固定 BUBBLE_GAP 秒；
    #   - 现在按字数算一段「打字时间」（先删草稿再粘贴，看起来像在敲），
    #     间隔上下抖 30%，偶尔还会「先打一半停一下」。
    # humanPace 关掉就退回老行为（纯固定间隔），排障时用。
    HUMAN_PACE = bool(_wechat.get("humanPace", True))
    _tpc = _wechat.get("typeMsPerChar", 55)
    TYPE_MS_PER_CHAR = min(400.0, max(0.0, float(_tpc) if isinstance(_tpc, (int, float)) else 55.0))
    _tj = _wechat.get("typeJitter", 0.4)
    TYPE_JITTER = min(0.9, max(0.0, float(_tj) if isinstance(_tj, (int, float)) else 0.4))
    _bt = _wechat.get("beforeTypeSec", 0.5)
    BEFORE_TYPE = min(5.0, max(0.0, float(_bt) if isinstance(_bt, (int, float)) else 0.5))
    # 单条「打字时间」的上限（秒）。以前写死 4.5：一条 80 字的长回复光打字就 4.5 秒，
    # 加上节流和附件前摇，「回了但半天不出来」。收到 3.2，长句照样看得出在打字。
    _tm = _wechat.get("typeMaxSec", 3.2)
    TYPE_MAX_SEC = min(10.0, max(0.5, float(_tm) if isinstance(_tm, (int, float)) else 3.2))
    # 文字发完到附件（表情包/语音）之间的前摇基准（秒）。
    # 以前写死 1.2+U(0,1.4)、还有 25% 概率再 +0.8~2.5 —— 这段和 rhythm 的写动作间隔是
    # 串联的，两段加起来一条「文字+表情包」能拖五秒以上。收到 0.6+U(0,0.8)。
    _ag = _wechat.get("attachGapSec", 0.6)
    ATTACH_BASE = min(5.0, max(0.0, float(_ag) if isinstance(_ag, (int, float)) else 0.6))
    _bj = _wechat.get("bubbleJitter", 0.35)
    BUBBLE_JITTER = min(0.9, max(0.0, float(_bj) if isinstance(_bj, (int, float)) else 0.35))
    # 夜间静默：这段时间她「在睡觉」，除了主人的私聊，谁的消息都先不发。
    # 为什么要有：一个微信号 24 小时都在秒回，是最明显的机器人特征之一
    # （微信风控看的是「写动作的时间分布」，凌晨三点的点击尤其扎眼）。
    # 写成 "01:30-07:00"；写空串 / off 就是不启用。
    NIGHT_QUIET_RAW = str(_wechat.get("nightQuiet", "01:30-07:00") or "").strip().lower()
    # 每分钟最多回几条（1~8）。以前写死 4，机器一快就变成「三条消息 1.2 秒发完」。
    _mr = _wechat.get("maxRepliesPerMin", 4)
    MAX_REPLIES_PER_MIN = int(min(8, max(1, _mr if isinstance(_mr, (int, float)) else 4)))
    # 同一会话两次回复之间的最小间隔（秒）。真人不会隔 0.4 秒连发两条，但 3~8 秒也太慢：
    # 一条回复拆成「文字 + 表情包 + 语音」时，光这一项就能拖十几秒。
    # 默认收到 1.2~3.0 秒，比 rhythm 的写动作间隔略短 —— 两者是串联的，别叠加成十秒。
    _mg = _wechat.get("minReplyGapSec", 1.2)
    MIN_REPLY_GAP = min(8.0, max(0.5, float(_mg) if isinstance(_mg, (int, float)) else 1.2))
    _mg2 = _wechat.get("maxReplyGapSec", 3.0)
    MAX_REPLY_GAP = min(15.0, max(MIN_REPLY_GAP, float(_mg2) if isinstance(_mg2, (int, float)) else 3.0))
    # 写动作节流（wechatauto/rhythm.py）：两次「对外可见的写动作」之间至少隔多久。
    # 以前档位写死在 rhythm 里（natural 2.5~6 秒、每 120 秒最多 6 次），
    # 群里一热闹就撞上限，第 7 个动作要冷却 30~75 秒 —— 用户看到的是「她半天不回」。
    # 这里允许用 config 覆盖，默认比 natural 松一点：间隔 1.6~3.6 秒、每 120 秒最多 10 次，
    # 冷却 8~20 秒。仍然是随机的、非等距的，不像脚本；但不会再因为刷屏被冻住一分钟。
    _gap = _wechat.get("writeGapSec", 1.6)
    WRITE_GAP = min(10.0, max(0.4, float(_gap) if isinstance(_gap, (int, float)) else 1.6))
    _burst = _wechat.get("writeBurst", 10)
    WRITE_BURST = int(min(60, max(2, _burst if isinstance(_burst, (int, float)) else 10)))
    _cool = _wechat.get("writeCooloffSec", 14.0)
    WRITE_COOLOFF = min(90.0, max(1.0, float(_cool) if isinstance(_cool, (int, float)) else 14.0))
    _digest = _wechat.get("digestMinutes", 10)
    DIGEST_MINUTES = float(_digest) if isinstance(_digest, (int, float)) else 10.0
    _digest_min = _wechat.get("digestMinCount", 40)
    DIGEST_MIN_COUNT = int(_digest_min) if isinstance(_digest_min, (int, float)) else 40
    # 消息洪峰：一条紧接一条来的时候，别一条一句地追着回。
    # 收下第一条后先等 BURST_WINDOW 秒，把紧跟着进来的几条合成一批，只生成一次回复。
    # 0 = 关掉合批，回到「一条一回」的老行为。
    # 配置写在 chat.burstWindowSec / burstMaxMessages（config.js 与 README 都是这么写的）；
    # 老版本从 wechat 段读，为了兼容两处都认，chat 优先。
    _chat = _cfg.get("chat") or {}
    _bw = _chat.get("burstWindowSec", _wechat.get("burstWindowSec", 1.6))
    BURST_WINDOW = min(6.0, max(0.0, float(_bw) if isinstance(_bw, (int, float)) else 1.6))
    _bm = _chat.get("burstMaxMessages", _wechat.get("burstMaxMessages", 6))
    BURST_MAX = int(min(20, max(1, _bm if isinstance(_bm, (int, float)) else 6)))
    MASTER_WXID = (((_cfg.get("persona") or {}).get("master") or {}).get("wxids") or [''])[0]
except Exception:
    pass

START_TS = time.time()

# 最近一次「别人发来消息」的时间戳：消息汇总靠它判断「群里是不是安静了」。
# 无聊天活动满 DIGEST_MINUTES 分钟，才把这段期间错过的消息合并成一条发给主人。
LAST_CHAT_ACTIVITY_TS = time.time()

# 系统 / 公众号通知：只用来记录，不接话（否则会跟「微信团队」吵起来）
SYSTEM_SENDER_NAMES = {
    "微信团队", "微信支付", "服务通知", "订阅号消息", "文件传输助手",
    "微信运动", "微信公众平台", "腾讯客服", "微信安全中心", "微信广告",
}
try:
    SYSTEM_SENDER_NAMES |= {str(x).strip() for x in (_wechat.get("ignoreSenders") or []) if str(x).strip()}
except Exception:
    pass
_SYSTEM_TEXT_RE = __import__("re").compile(r"<a\s+href=|weixin://|&lt;a\s+href=", __import__("re").I)
# 同一会话同一句话的重复回复保护（秒）
DUP_REPLY_WINDOW = 45
# 每分钟回复上限见配置 wechat.maxRepliesPerMin（默认 4，范围 1~8）。
# 为什么要有上限：一分钟 8 条对一个人来说不像真人打字 ——
# 微信风控看的正是「写动作的时间分布」（见 wechatauto/rhythm.py 开头的说明：
# 每次都相同的间隔、永远命中同一个像素、几秒内连发多条，都是人手做不出来的签名）。
# 单实例锁端口：被占用就说明已经有桥接在跑，直接退出
BRIDGE_LOCK_PORT = 47821

# —— 语音识别（语音消息 → 文字）——
# 默认用阿里云百炼的 qwen3-asr-flash；Key 依次取 voice.apiKey → data/settings.json → deepseek.apiKey
VOICE_ENABLED = True
VOICE_BASE_URL = "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"
VOICE_MODEL = "qwen3-asr-flash"
VOICE_API_KEY = ""
VOICE_TIMEOUT = 90
VOICE_MAX_SECONDS = 120
VOICE_SAMPLE_RATE = 16000
try:
    _voice_cfg = (_cfg.get("voice") or {})
    VOICE_ENABLED = bool(_voice_cfg.get("enabled", True))
    VOICE_BASE_URL = str(_voice_cfg.get("baseUrl") or VOICE_BASE_URL)
    VOICE_MODEL = str(_voice_cfg.get("model") or VOICE_MODEL)
    VOICE_API_KEY = str(_voice_cfg.get("apiKey") or "")
    VOICE_TIMEOUT = float(_voice_cfg.get("timeoutMs", 90000)) / 1000.0
    VOICE_MAX_SECONDS = float(_voice_cfg.get("maxSeconds", 120))
    if not VOICE_API_KEY:
        try:
            _settings_path = os.path.join(ROOT, "data", "settings.json")
            with open(_settings_path, "r", encoding="utf-8-sig") as _sf:
                _st = json.load(_sf)
            VOICE_API_KEY = str(_st.get("apiKey") or "")
        except Exception:
            VOICE_API_KEY = ""
except Exception:
    pass


# —— 发表情包 / 发语音条 ——
# 表情包：她回复里写 [[表情:开心]]，就从 data/stickers/开心/ 里挑一张当图片发出去。
# 语音条：微信 4.1.9+ 的聊天框「发送」旁边有语音按钮，点一下就开始录音，
#         录完点绿色 ↑ 发送；所以先用 TTS 把文字合成为 wav，再灌进虚拟声卡
#         （模拟麦克风）或外放给麦克风听；录不成不发音频文件（详细说明见 README）。
STICKER_ENABLED = True
STICKER_DIR = os.path.join(ROOT, "data", "stickers")
STICKER_FAVORITE = True        # 允许 [[表情:收藏]]：从微信表情面板的 ❤ 收藏栏里挑一个发
VOICE_SEND = "mic"             # mic=只录音（默认，绝不发文件）/ file=只发音频文件 / off=不发语音
VOICE_AUTO = False             # voiceSend=auto：mic 失败自动退成音频文件
VOICE_FALLBACK_FILE = False    # 录不成时也不发音频文件（只有显式改 true 才退化成文件）
TTS_MODEL = "qwen3-tts-flash"
TTS_VOICE = "Cherry"
TTS_VOICES = []                # 配了多个音色时，rotate / random 模式从这里挑
# 音色怎么挑（`tts.voiceMode`）：
#   fixed   固定用 tts.voice —— 一个人的声音应该是稳定的，默认这个
#   rotate  按 tts.voices 顺序轮换（连着几条不重样，但不随机乱跳）
#   random  每条随机挑一个（老行为，最「多变」）
TTS_VOICE_MODE = "fixed"
# 语气 → 音色：`{"撒娇": "Cherry", "困": "Serena"}`。
# 写了就在这个语气下换音色（优先级高于 voiceMode），没写就按 voiceMode 来。
TTS_STYLE_VOICES = {}
# 全局音色微调（叠加在每个语气自己的数值上）：
#   pitch  半音，正数更尖更幼、负数更低沉；speed 语速倍率；volume 音量倍率
TTS_PITCH = 0.0
TTS_SPEED = 1.0
TTS_VOLUME = 1.0
TTS_SAPI_VOICE = ""            # Windows 离线语音的音色名，留空=自动挑中文女声
TTS_BASE_URL = "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation"
TTS_API_KEY = ""
# 自定义 TTS API（接别的服务商 / 自己搭的服务都行）：
#   POST JSON {"text","voice","speed","volume","pitch","model","format"} →
#   返回音频字节，或 JSON 里带音频地址（url/audio_url…）或 base64（audio/data…）
TTS_CUSTOM_URL = ""            # 留空 = 不用；配了之后 auto 链最优先走它
TTS_CUSTOM_API_KEY = ""        # 可选，会以 Authorization: Bearer <key> 发过去
TTS_CUSTOM_VOICE = ""          # 自定义 API 的音色名（留空 = 把 tts.voice 原样传过去，名字随便起）
TTS_MAX_CHARS = 60
# 长回复自动转语音时的字数上限（服务端 tts.longTextChars 触发的那条）。
# 服务端会把整段回复塞进 att["text"]，如果这里还按 60 字截，用户听到的就只有开头一句。
# 300 字约 60~80 秒，微信语音条上限 60 秒，所以 300 差不多是安全上限。
TTS_LONG_MAX_CHARS = 300
TTS_TIMEOUT = 30.0
# 合成引擎链：
#   auto      dashscope（qwen3-tts-flash，有 Key 时）→ edge-tts（装了才有）→ Windows 自带语音（离线兜底）
#   dashscope 只走 qwen3-tts-flash；edge 只走 edge-tts；sapi 只走 Windows 离线语音；off 不合成
TTS_ENGINE = "auto"
TTS_EDGE_VOICE = "zh-CN-XiaoyiNeural"   # edge-tts 的默认音色（Cherry/Serena 会自动映射过去）
# 语气：[[语音:话|撒娇]]，合成后用 ffmpeg 变调/变速（pitch 单位是半音，speed 是语速倍数）
TTS_STYLES = {
    "撒娇": {"pitch": 3.0, "speed": 0.98, "volume": 1.0, "label": "撒娇"},
    "开心": {"pitch": 2.0, "speed": 1.06, "volume": 1.05, "label": "开心"},
    "生气": {"pitch": 1.0, "speed": 1.12, "volume": 1.3, "label": "生气"},
    "委屈": {"pitch": -1.5, "speed": 0.9, "volume": 0.95, "label": "委屈"},
    "困": {"pitch": -2.0, "speed": 0.86, "volume": 0.9, "label": "困"},
    "正经": {"pitch": 0.0, "speed": 1.0, "volume": 1.0, "label": "正经"},
}
# qwen3-tts 的官方音色（阿里云百炼）。写错大小写（serena）也能自动纠正；
# 不在列表里的名字 dashscope 会拒合成，--list-tts 和自检都会提醒
TTS_KNOWN_VOICES = {
    "cherry": "Cherry",
    "serena": "Serena",
    "chelsie": "Chelsie",
    "ethan": "Ethan",
}


def normalize_tts_voice(name):
    """音色名归一：`serena` → `Serena`；zh-* 开头的是 edge-tts 音色，原样返回。"""
    s = str(name or "").strip()
    if not s:
        return s
    if s.lower().startswith("zh-"):
        return s
    return TTS_KNOWN_VOICES.get(s.lower(), s)
# 语音怎么进微信的麦克风（语音条是点语音按钮录出来的真语音气泡，不靠发文件）：
#   auto    有虚拟声卡（VB-CABLE 之类）就灌进去（模拟麦克风），没有才外放给真麦克风
#   virtual 只走模拟麦克风：没装虚拟声卡就这条不发，也不外放、不发文件
#   speaker 只用外放 + 真麦克风拾音（老办法，音量小、容易录到环境噪音）
#   file    不录音，直接把音频文件发过去（只在你明确想要文件时才用）
MIC_MODE = "auto"
MIC_PLAY_NAME = "CABLE Input"      # 虚拟声卡的「播放」端：TTS 灌进这里
MIC_REC_NAME = "CABLE Output"      # 虚拟声卡的「录音」端：微信里要选它当麦克风


def _as_float(value, default):
    """配置里的数字可能是字符串/None，转不动就用默认值。"""
    try:
        return float(value)
    except Exception:
        return float(default)


try:
    _sticker_cfg = _cfg.get("sticker") or {}
    STICKER_ENABLED = bool(_sticker_cfg.get("enabled", True))
    STICKER_FAVORITE = bool(_sticker_cfg.get("favorite", True))
    # 表情包怎么认：
    #   cdn        （默认）从消息里的 cdnurl 直接下明文图交给视觉模型——不碰 UIA、不截屏、不抢焦点
    #   screenshot 老办法：切会话 + 截屏。慢（每次 20 秒起）而且微信不在最前会截错窗口，不再默认开
    #   off        不认，表情包直接当「认不出来」处理
    STICKER_VISION = str(_sticker_cfg.get("vision") or "cdn").strip().lower()
    if STICKER_VISION not in ("cdn", "screenshot", "off"):
        STICKER_VISION = "cdn"
    # 同一张表情包只让视觉模型看一次（按 md5 缓存描述）
    STICKER_DESC_CACHE = os.path.join(ROOT, "data", "sticker-desc.json")
    _sdir = str(_sticker_cfg.get("dir") or "").strip()
    if _sdir:
        STICKER_DIR = _sdir if os.path.isabs(_sdir) else os.path.join(ROOT, _sdir)
    _tts_cfg = _cfg.get("tts") or {}
    TTS_MODEL = str(_tts_cfg.get("model") or TTS_MODEL)
    TTS_VOICE = normalize_tts_voice(str(_tts_cfg.get("voice") or TTS_VOICE))
    _voices = _tts_cfg.get("voices") or []
    if isinstance(_voices, str):
        _voices = [v.strip() for v in _voices.split(",") if v.strip()]
    TTS_VOICES = [normalize_tts_voice(v) for v in _voices if str(v).strip()]
    # 音色策略（fixed / rotate / random）+ 语气专属音色 + 全局音调语速
    TTS_VOICE_MODE = str(_tts_cfg.get("voiceMode") or TTS_VOICE_MODE).strip().lower() or TTS_VOICE_MODE
    if TTS_VOICE_MODE not in ("fixed", "rotate", "random"):
        TTS_VOICE_MODE = "fixed"
    _style_voices = _tts_cfg.get("styleVoices")
    if isinstance(_style_voices, dict):
        TTS_STYLE_VOICES = {
            str(k): normalize_tts_voice(v)
            for k, v in _style_voices.items()
            if str(k).strip() and not str(k).startswith("_") and str(v or "").strip()
        }
    TTS_PITCH = _as_float(_tts_cfg.get("pitch", TTS_PITCH), TTS_PITCH)
    TTS_SPEED = _as_float(_tts_cfg.get("speed", TTS_SPEED), TTS_SPEED)
    TTS_VOLUME = _as_float(_tts_cfg.get("volume", TTS_VOLUME), TTS_VOLUME)
    TTS_SAPI_VOICE = str(_tts_cfg.get("sapiVoice") or "").strip()
    TTS_BASE_URL = str(_tts_cfg.get("baseUrl") or VOICE_BASE_URL or TTS_BASE_URL)
    TTS_API_KEY = str(_tts_cfg.get("apiKey") or "")
    try:
        TTS_MAX_CHARS = int(_tts_cfg.get("maxChars", TTS_MAX_CHARS) or TTS_MAX_CHARS)
    except Exception:
        pass
    try:
        TTS_LONG_MAX_CHARS = int(_tts_cfg.get("longMaxChars", 0) or TTS_LONG_MAX_CHARS)
    except Exception:
        pass
    try:
        TTS_TIMEOUT = float(_tts_cfg.get("timeoutMs", 30000) or 30000) / 1000.0
    except Exception:
        pass
    TTS_ENGINE = str(_tts_cfg.get("engine") or TTS_ENGINE).strip().lower() or "auto"
    TTS_EDGE_VOICE = str(_tts_cfg.get("edgeVoice") or TTS_EDGE_VOICE).strip() or TTS_EDGE_VOICE
    TTS_CUSTOM_URL = str(_tts_cfg.get("customUrl") or TTS_CUSTOM_URL).strip()
    TTS_CUSTOM_API_KEY = str(_tts_cfg.get("customApiKey") or TTS_CUSTOM_API_KEY).strip()
    TTS_CUSTOM_VOICE = str(_tts_cfg.get("customVoice") or TTS_CUSTOM_VOICE).strip()
    _styles = _tts_cfg.get("styles")
    if isinstance(_styles, dict):
        for _name, _st in _styles.items():
            if str(_name).startswith("_") or not isinstance(_st, dict):
                continue
            _old = TTS_STYLES.get(str(_name)) or {}
            TTS_STYLES[str(_name)] = {
                "pitch": _as_float(_st.get("pitch", _old.get("pitch", 0.0)), 0.0),
                "speed": _as_float(_st.get("speed", _old.get("speed", 1.0)), 1.0),
                "volume": _as_float(_st.get("volume", _old.get("volume", 1.0)), 1.0),
                "label": str(_st.get("label") or _old.get("label") or _name),
            }
    _wsc_cfg = _cfg.get("wechat") or {}
    VOICE_SEND = str(_wsc_cfg.get("voiceSend") or "mic").strip().lower() or "mic"
    # 2026-11-20：默认不再「语音失败就改发一个 mp3 文件」。
    # 那条路在这台机器上会卡 150 秒（UIA 假死），语音没发成还把整条回复堵死；
    # 对方收到的还是个音频文件，不是语音条。要文件兜底得显式写 voiceFallbackFile=true。
    if VOICE_SEND == "auto":
        VOICE_SEND = "mic"
        VOICE_AUTO = False
    VOICE_FALLBACK_FILE = bool(_wsc_cfg.get("voiceFallbackFile", False))
    MIC_MODE = str(_wsc_cfg.get("micMode") or "auto").strip().lower() or "auto"
    MIC_PLAY_NAME = str(_wsc_cfg.get("micPlayName") or MIC_PLAY_NAME).strip() or MIC_PLAY_NAME
    MIC_REC_NAME = str(_wsc_cfg.get("micRecName") or MIC_REC_NAME).strip() or MIC_REC_NAME
except Exception:
    pass

# 自检（--test-sticker / --test-voice）时忽略「前台在游戏/全屏就不抢焦点」这条：
# 用户是主动要求现在发一次，而且自检常常是在满是最大化的浏览器前面跑的。
SELFTEST_ATTACH = {"on": False}


def asr_transcribe(wav_bytes, api_key, model, base_url, timeout=90):
    """把 wav 字节交给语音识别接口，返回文字；失败抛异常或返回空串。"""
    import base64
    import urllib.request

    if not api_key:
        raise RuntimeError("没有可用的语音识别 Key")
    payload = {
        "model": model,
        "input": {
            "messages": [{
                "role": "user",
                "content": [{"audio": "data:audio/wav;base64," + base64.b64encode(wav_bytes).decode()}],
            }]
        },
    }
    req = urllib.request.Request(
        base_url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8", "replace"))
    try:
        text = data["output"]["choices"][0]["message"]["content"][0]["text"]
    except Exception:
        text = ""
    return str(text or "").strip()


def clean_transcript(text):
    """去掉只剩标点的转写结果。"""
    t = str(text or "").strip()
    t = t.strip("，,。.！!？?…~～、 ")
    return t if len(t) >= 1 else ""


def find_ffmpeg_exe():
    """找一个能用的 ffmpeg（合成出来的音频要重编码，微信才收得住）。"""
    import shutil as _sh
    exe = _sh.which("ffmpeg")
    if exe:
        return exe
    for d in (os.path.join(ROOT, "runtime", "ffmpeg", "bin"),
              os.path.join(ROOT, "tools", "ffmpeg", "bin"),
              r"C:\ffmpeg\bin", r"D:\ffmpeg\bin", r"E:\ffmpeg\bin"):
        p = os.path.join(d, "ffmpeg.exe")
        if os.path.isfile(p):
            return p
    return None


def wav_seconds(path):
    """读 wav 时长（秒）；读不出来就按 2 秒算（录音时长够用就行）。

    2026-11-20：不能只信文件头。流式写盘 / 被中断的 wav 常常把 nframes 写成占位值，
    实测有个样本头里写着 44739 秒 —— 于是「按住 Alt 录音」会按 59 秒去录，
    对方收到一条 59 秒的空白语音。这里再用文件大小反算一遍，两个差太多就取小的。
    """
    try:
        import wave
        with wave.open(path, "rb") as w:
            rate = float(w.getframerate() or 1)
            ch = int(w.getnchannels() or 1)
            sw = int(w.getsampwidth() or 2)
            by_header = float(w.getnframes()) / rate
        try:
            by_size = max(0.0, (os.path.getsize(path) - 44)) / float(max(1, rate * ch * sw))
            if by_size > 0.2 and abs(by_size - by_header) > 1.0:
                return by_size
        except Exception:
            pass
        return by_header
    except Exception:
        return 2.0


def key_alt(down):
    """模拟「按住 / 松开 右 Alt」—— 微信 4.1.9+ 的语音条就是这个快捷键。

    必须用 VK_MENU(0x12) + 扫描码 0x38 + KEYEVENTF_EXTENDEDKEY：
      · 写 VK_RMENU(0xA5)：微信收不到，按下去毫无反应；
      · 用 SendInput：本机 cbSize 对不上会直接返回 0（一个事件都没投进去），
        表现同样是「按了没反应」，而且不报错。
    松手时再加 KEYEVENTF_KEYUP(0x0002)，微信就在这一刻把语音发出去。
    """
    flags = 0x0001 | (0 if down else 0x0002)
    ctypes.windll.user32.keybd_event(0x12, 0x38, flags, 0)


def _winmm():
    """Windows 波形音频接口（winmm）。纯 ctypes，不用装 sounddevice。"""
    import ctypes as _ct
    from ctypes import wintypes as _wt

    mm = _ct.WinDLL("winmm.dll")

    class WAVEFORMATEX(_ct.Structure):
        _fields_ = [
            ("wFormatTag", _wt.WORD),
            ("nChannels", _wt.WORD),
            ("nSamplesPerSec", _wt.DWORD),
            ("nAvgBytesPerSec", _wt.DWORD),
            ("nBlockAlign", _wt.WORD),
            ("wBitsPerSample", _wt.WORD),
            ("cbSize", _wt.WORD),
        ]

    class WAVEHDR(_ct.Structure):
        _fields_ = [
            ("lpData", _ct.c_char_p),
            ("dwBufferLength", _wt.DWORD),
            ("dwBytesRecorded", _wt.DWORD),
            ("dwUser", _ct.c_size_t),
            ("dwFlags", _wt.DWORD),
            ("dwLoops", _wt.DWORD),
            ("lpNext", _ct.c_void_p),
            ("reserved", _ct.c_size_t),
        ]

    mm.waveOutGetNumDevs.restype = _wt.UINT
    for fn in ("waveOutGetDevCapsW", "waveInGetDevCapsW"):
        getattr(mm, fn).argtypes = [_ct.c_size_t, _ct.c_void_p, _wt.UINT]
        getattr(mm, fn).restype = _wt.UINT
    mm.waveOutOpen.argtypes = [_ct.POINTER(_ct.c_void_p), _wt.UINT, _ct.c_void_p,
                               _ct.c_size_t, _ct.c_size_t, _wt.DWORD]
    mm.waveOutOpen.restype = _wt.UINT
    mm.waveOutPrepareHeader.argtypes = [_ct.c_void_p, _ct.POINTER(WAVEHDR), _wt.UINT]
    mm.waveOutWrite.argtypes = [_ct.c_void_p, _ct.POINTER(WAVEHDR), _wt.UINT]
    mm.waveOutUnprepareHeader.argtypes = [_ct.c_void_p, _ct.POINTER(WAVEHDR), _wt.UINT]
    mm.waveOutReset.argtypes = [_ct.c_void_p]
    mm.waveOutClose.argtypes = [_ct.c_void_p]
    return mm, WAVEFORMATEX, WAVEHDR


def list_audio_devices():
    """枚举播放/录音设备，返回 {"out": [(id, 名称)], "in": [(id, 名称)]}。

    设备 id 就是 winmm 的 uDeviceID，灌声音到虚拟声卡时要它。
    注意这里必须用 **A（ANSI）** 版本的 waveOutGetDevCapsA：本机 winmm 的
    ...CapsW 一律返回 MMSYSERR_INVALPARAM(11)，A 版本正常（中文名按 mbcs 解回）。
    """
    import ctypes as _ct
    from ctypes import wintypes as _wt

    class CAPSA(_ct.Structure):
        _fields_ = [
            ("wMid", _wt.WORD),
            ("wPid", _wt.WORD),
            ("vDriverVersion", _wt.UINT),
            ("szPname", _ct.c_char * 32),
            ("dwFormats", _wt.DWORD),
            ("wChannels", _wt.WORD),
            ("wReserved1", _wt.WORD),
        ]

    def _name(raw):
        for enc in ("mbcs", "gbk", "utf-8"):
            try:
                return raw.split(b"\0")[0].decode(enc).strip()
            except Exception:
                continue
        return ""

    out, inn = [], []
    try:
        mm = _ct.WinDLL("winmm.dll")
        mm.waveOutGetNumDevs.restype = _wt.UINT
        mm.waveInGetNumDevs.restype = _wt.UINT
        for fn in ("waveOutGetDevCapsA", "waveInGetDevCapsA"):
            getattr(mm, fn).restype = _wt.UINT
        n_out = int(mm.waveOutGetNumDevs())
        for i in range(n_out):
            c = CAPSA()
            if mm.waveOutGetDevCapsA(_ct.c_void_p(i), _ct.byref(c), _ct.sizeof(c)) == 0:
                out.append((i, _name(c.szPname)))
        n_in = int(mm.waveInGetNumDevs())
        for i in range(n_in):
            c = CAPSA()
            if mm.waveInGetDevCapsA(_ct.c_void_p(i), _ct.byref(c), _ct.sizeof(c)) == 0:
                inn.append((i, _name(c.szPname)))
    except Exception as e:                     # noqa: BLE001
        log("枚举音频设备失败：", repr(e))
    return {"out": out, "in": inn}


def find_audio_device(name, kind="out"):
    """按名字（不区分大小写，子串匹配）找设备 id；找不到返回 None。"""
    want = str(name or "").strip().lower()
    if not want:
        return None
    for dev_id, dev_name in list_audio_devices().get(kind, []):
        if want in dev_name.lower():
            return dev_id
    return None


def play_wav_to_device(wav_path, device_id, timeout=None):
    """把 wav 播到指定播放设备（虚拟声卡就靠这个把 TTS 灌成「麦克风输入」）。"""
    import wave
    import ctypes as _ct
    try:
        mm, WAVEFORMATEX, WAVEHDR = _winmm()
        with wave.open(wav_path, "rb") as w:
            ch, width, rate, frames = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
            data = w.readframes(frames)
        fmt = WAVEFORMATEX()
        fmt.wFormatTag = 1                      # PCM
        fmt.nChannels = ch
        fmt.nSamplesPerSec = rate
        fmt.wBitsPerSample = width * 8
        fmt.nBlockAlign = ch * width
        fmt.nAvgBytesPerSec = rate * fmt.nBlockAlign
        fmt.cbSize = 0
        handle = _ct.c_void_p()
        rc = mm.waveOutOpen(_ct.byref(handle), int(device_id), _ct.byref(fmt), 0, 0, 0)
        if rc != 0:
            log("打开音频设备失败（code=%d）" % rc)
            return False
        hdr = WAVEHDR()
        hdr.lpData = data
        hdr.dwBufferLength = len(data)
        try:
            mm.waveOutPrepareHeader(handle, _ct.byref(hdr), _ct.sizeof(hdr))
            if mm.waveOutWrite(handle, _ct.byref(hdr), _ct.sizeof(hdr)) != 0:
                log("写入音频设备失败")
                return False
            limit = float(timeout or (len(data) / float(fmt.nAvgBytesPerSec or 1) + 5.0))
            waited = 0.0
            while not (hdr.dwFlags & 0x00000001):      # WHDR_DONE
                if waited > limit:
                    log("音频还没播完就超时了")
                    break
                time.sleep(0.05)
                waited += 0.05
            return True
        finally:
            try:
                mm.waveOutReset(handle)
                mm.waveOutUnprepareHeader(handle, _ct.byref(hdr), _ct.sizeof(hdr))
            finally:
                mm.waveOutClose(handle)
    except Exception as e:                     # noqa: BLE001
        log("播放到指定设备失败：", repr(e))
        return False


# —— 切换 Windows 默认录音设备 ——
# 2026-11-15 实测出来的根因：微信没有「选哪个麦克风」的选项，它永远用**系统默认录音设备**。
# 本机默认录音设备是笔记本自带的「麦克风 (Synaptics SmartAudio HD)」，所以
# play_wav_to_device(wav, CABLE Input) 灌进虚拟声卡的声音，微信一个字节都没收到
# —— 它录的是真麦克风。这就是「语音合成 52 次、真发出去 1 条」的真正原因。
#
# 解法：只在真正要录音的那几秒里，把默认录音设备临时切到「CABLE Output」，录完切回。
# 只在录音窗口里切，是为了不让用户自己说话时也被灌进虚拟线（那样对方就听不到他）。
DEFAULT_MIC = {"saved": False, "id": "", "name": "", "role_ids": []}
_MIC_SWITCH_LOCK = threading.Lock()


class _GUID(ctypes.Structure):
    _fields_ = [("Data1", ctypes.c_ulong), ("Data2", ctypes.c_ushort),
                ("Data3", ctypes.c_ushort), ("Data4", ctypes.c_ubyte * 8)]


class _PROPERTYKEY(ctypes.Structure):
    _fields_ = [("fmtid", _GUID), ("pid", ctypes.c_ulong)]


class _PROPVARIANT(ctypes.Structure):
    _fields_ = [("vt", ctypes.c_ushort), ("r1", ctypes.c_ushort),
                ("r2", ctypes.c_ushort), ("r3", ctypes.c_ushort),
                ("pad", ctypes.c_void_p * 4)]


_PKEY_FRIENDLY_NAME = _PROPERTYKEY(_GUID(0xA45C254E, 0xDF1C, 0x4EFD,
                                         (ctypes.c_ubyte * 8)(0x80, 0x20, 0x67, 0xD1,
                                                              0x46, 0xA8, 0x50, 0xE0)), 14)


def _ole32():
    ole = ctypes.WinDLL("ole32")
    # 同一线程重复 CoInitialize 会返回 S_FALSE 或 RPC_E_CHANGED_MODE，都无所谓，
    # 桥接的 UI 线程本来就已经初始化过 COM（UIA 要用）。
    try:
        ole.CoInitializeEx(None, 2)
    except Exception:                          # noqa: BLE001
        pass
    return ole


def _guid_of(text):
    ole = _ole32()
    g = _GUID()
    ole.CLSIDFromString(ctypes.c_wchar_p(text), ctypes.byref(g))
    return g


def _vtable(obj):
    return ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))[0]


def _prop_name(dev):
    """IMMDevice -> 友好名（PKEY_Device_FriendlyName）。"""
    fn = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.c_ulong,
                            ctypes.POINTER(ctypes.c_void_p))(_vtable(dev)[4])
    store = ctypes.c_void_p()
    if fn(dev, 0, ctypes.byref(store)) != 0:
        return None
    get = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p,
                             ctypes.POINTER(_PROPERTYKEY),
                             ctypes.POINTER(_PROPVARIANT))(_vtable(store)[5])
    pv = _PROPVARIANT()
    hr = get(store, ctypes.byref(_PKEY_FRIENDLY_NAME), ctypes.byref(pv))
    ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(_vtable(store)[2])(store)
    if hr != 0 or pv.vt != 31:                 # 31 = VT_LPWSTR
        return None
    return ctypes.cast(pv.pad[0], ctypes.c_wchar_p).value


def _dev_id(dev):
    fn = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p,
                            ctypes.POINTER(ctypes.c_wchar_p))(_vtable(dev)[5])
    out = ctypes.c_wchar_p()
    if fn(dev, ctypes.byref(out)) != 0:
        return None
    return out.value


def _enum_devices(flow):
    """flow: 0=播放（render），1=录音（capture）。返回 [(名字, 端点id)]。"""
    ole = _ole32()
    enum = ctypes.c_void_p()
    clsid = _guid_of("{BCDE0395-E52F-467C-8E3D-C4579291692E}")
    iid = _guid_of("{A95664D2-9614-4F35-A746-DE8DB63617E6}")
    if ole.CoCreateInstance(ctypes.byref(clsid), None, 1, ctypes.byref(iid),
                            ctypes.byref(enum)) != 0:
        return []
    fn = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                            ctypes.POINTER(ctypes.c_void_p))(_vtable(enum)[3])
    coll = ctypes.c_void_p()
    if fn(enum, flow, 1, ctypes.byref(coll)) != 0:      # DEVICE_STATE_ACTIVE = 1
        return []
    count = ctypes.c_ulong(0)
    ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p,
                       ctypes.POINTER(ctypes.c_ulong))(_vtable(coll)[3])(coll, ctypes.byref(count))
    item = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.c_ulong,
                              ctypes.POINTER(ctypes.c_void_p))(_vtable(coll)[4])
    out = []
    for i in range(int(count.value)):
        dev = ctypes.c_void_p()
        if item(coll, i, ctypes.byref(dev)) == 0:
            out.append((_prop_name(dev) or "", _dev_id(dev) or ""))
    return out


def _default_device(flow):
    """flow: 0=播放，1=录音。返回 (名字, 端点id)。"""
    ole = _ole32()
    enum = ctypes.c_void_p()
    clsid = _guid_of("{BCDE0395-E52F-467C-8E3D-C4579291692E}")
    iid = _guid_of("{A95664D2-9614-4F35-A746-DE8DB63617E6}")
    if ole.CoCreateInstance(ctypes.byref(clsid), None, 1, ctypes.byref(iid),
                            ctypes.byref(enum)) != 0:
        return None, None
    fn = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.c_int, ctypes.c_int,
                            ctypes.POINTER(ctypes.c_void_p))(_vtable(enum)[4])
    dev = ctypes.c_void_p()
    if fn(enum, flow, 0, ctypes.byref(dev)) != 0:        # eConsole
        return None, None
    return _prop_name(dev), _dev_id(dev)


def _set_default_device(device_id):
    """IPolicyConfig::SetDefaultEndpoint —— 把三种角色（console/multimedia/comms）都切过去。"""
    ole = _ole32()
    clsid = _guid_of("{870AF99C-171D-4F9E-AF0D-E63DF40C2BC9}")
    iid = _guid_of("{F8679F50-850A-41CF-9C72-430F290290C8}")
    obj = ctypes.c_void_p()
    if ole.CoCreateInstance(ctypes.byref(clsid), None, 1, ctypes.byref(iid),
                            ctypes.byref(obj)) != 0:
        return False
    fn = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, ctypes.c_wchar_p,
                            ctypes.c_int)(_vtable(obj)[13])   # 13 = SetDefaultEndpoint
    ok_all = True
    for role in (0, 1, 2):
        if fn(obj, device_id, role) != 0:
            ok_all = False
    return ok_all


def switch_default_mic(rec_name=None):
    """把默认**录音**设备临时切到虚拟声卡；返回是否切成功。

    切之前先把原来的默认设备记下来，restore_default_mic() 负责切回。
    找不到那块声卡 / 已经是它 —— 都返回 True（不用切）。
    """
    want = str(rec_name or MIC_REC_NAME or "").strip().lower()
    if not want:
        return False
    with _MIC_SWITCH_LOCK:
        try:
            cur_name, cur_id = _default_device(1)
            if cur_name and want in str(cur_name).lower():
                return True                        # 已经是虚拟声卡，不用动
            hit = None
            for name, dev_id in _enum_devices(1):
                if want in str(name).lower():
                    hit = (name, dev_id)
                    break
            if not hit:
                log("[!] 没找到录音设备「%s」，语音条录不到 TTS" % rec_name)
                return False
            if cur_id and not DEFAULT_MIC["saved"]:
                DEFAULT_MIC["saved"] = True
                DEFAULT_MIC["id"] = cur_id
                DEFAULT_MIC["name"] = cur_name or ""
            if _set_default_device(hit[1]):
                log("默认录音设备 → %s（原来 %s），发完会切回" % (hit[0], cur_name or "未知"))
                return True
            log("[!] 切换默认录音设备失败（IPolicyConfig 不认这个端点）")
            return False
        except Exception as e:                # noqa: BLE001
            log("[!] 切换默认录音设备异常：", repr(e))
            return False


def restore_default_mic():
    """把默认录音设备切回切换之前的那个。失败不抛，只记日志。"""
    with _MIC_SWITCH_LOCK:
        if not DEFAULT_MIC["saved"]:
            return True
        try:
            ok = _set_default_device(DEFAULT_MIC["id"])
            if ok:
                log("默认录音设备已切回：%s" % (DEFAULT_MIC["name"] or DEFAULT_MIC["id"]))
            else:
                log("[!] 默认录音设备没能切回（%s），请手动切一下" % (DEFAULT_MIC["name"] or ""))
            return bool(ok)
        except Exception as e:                # noqa: BLE001
            log("[!] 切回默认录音设备异常：", repr(e))
            return False
        finally:
            DEFAULT_MIC["saved"] = False
            DEFAULT_MIC["id"] = ""
            DEFAULT_MIC["name"] = ""


def _download_bytes(url, timeout=30.0, tries=4):
    """下载一段二进制（先 requests，再退回 urllib）。DNS 偶尔抖一下，多试几次。"""
    import urllib.request
    last = None
    for attempt in range(max(1, tries)):
        try:
            import requests as _rq
            r = _rq.get(url, timeout=timeout, stream=True)
            if r.status_code == 200:
                buf = bytearray()
                for chunk in r.iter_content(65536):
                    if chunk:
                        buf.extend(chunk)
                if buf:
                    return bytes(buf)
                last = RuntimeError("HTTP 200 但内容为空")
            else:
                last = RuntimeError("HTTP %s" % r.status_code)
        except Exception as e:                     # noqa: BLE001
            last = e
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "whale-girl/3.3"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = resp.read()
            if data:
                return data
            last = RuntimeError("urllib 拿到空内容")
        except Exception as e:                     # noqa: BLE001
            last = e
        if attempt < tries - 1:
            time.sleep(1.0 * (attempt + 1))
    if last:
        log("[!] 下载失败：", repr(last))
    return b""


def _tts_new_stem():
    """data/tts 下每段语音一个唯一前缀。"""
    outdir = os.path.join(ROOT, "data", "tts")
    os.makedirs(outdir, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S") + "-%03d" % (int(time.time() * 1000) % 1000)
    return os.path.join(outdir, stamp)


# edge-tts 和 dashscope 的音色名不是一套，按「听起来像谁」做个映射。
# 注意：edge 免费版的中文女声只有 Xiaoxiao / Xiaoyi 两个，所以 Cherry 和 Chelsie
# 都会落到 Xiaoxiao —— 这不是 bug，是 edge 那边的音色就这么多；想要真正区分音色，
# 用 dashscope（Cherry/Serena/Chelsie/Ethan）或直接把 tts.edgeVoice 写成
# zh-TW-HsiaoChenNeural、zh-HK-HiuMaanNeural 这类别的中文音色。
_EDGE_VOICE_MAP = {
    "cherry": "zh-CN-XiaoxiaoNeural",     # 明亮、甜
    "serena": "zh-CN-XiaoyiNeural",       # 柔、年轻
    "chelsie": "zh-CN-XiaoxiaoNeural",    # 端庄一点（edge 没有第三个中文女声）
    "ethan": "zh-CN-YunxiNeural",         # 男声、年轻
    "aiden": "zh-CN-YunjianNeural",       # 男声、低沉
    "dylan": "zh-CN-YunyangNeural",       # 男声、播音腔
    "jada": "zh-TW-HsiaoChenNeural",      # 台湾腔女声（彩蛋）
}


def _edge_voice_for(voice):
    name = str(voice or "").strip()
    if name.lower().startswith("zh-"):
        return name
    if name.lower() in _EDGE_VOICE_MAP:
        return _EDGE_VOICE_MAP[name.lower()]
    return TTS_EDGE_VOICE


def tts_style_of(value):
    """把 `|撒娇` 归一成 TTS_STYLES 的键；不是语气就返回空串。"""
    name = str(value or "").strip()
    if not name:
        return ""
    if name in TTS_STYLES:
        return name
    alias = {
        "娇": "撒娇", "嗲": "撒娇", "软": "撒娇", "卖萌": "撒娇", "撒娇卖萌": "撒娇",
        "高兴": "开心", "元气": "开心", "兴奋": "开心", "欢快": "开心", "大笑": "开心",
        "凶": "生气", "气": "生气", "吼": "生气", "暴躁": "生气", "火大": "生气",
        "哭": "委屈", "难过": "委屈", "伤心": "委屈", "可怜": "委屈", "呜呜": "委屈",
        "累": "困", "困倦": "困", "懒": "困", "想睡": "困", "晚安": "困",
        "温柔": "正经", "平静": "正经", "正常": "正经", "认真": "正经",
    }
    hit = alias.get(name)
    return hit if hit in TTS_STYLES else ""


def resolve_voice_spec(spec):
    """`|Serena` / `|撒娇` → (音色, 语气)；都不是就返回 ("", "")。"""
    import re as _re
    name = str(spec or "").strip()
    if not name:
        return "", ""
    style = tts_style_of(name)
    if style:
        return "", style
    if _re.match(r"^[A-Za-z][A-Za-z0-9_.-]{1,19}$", name):
        return name, ""
    return "", ""


def _style_filter(style):
    """语气 → ffmpeg 滤镜串。

    输入必须是 24k 单声道（_tts_encode 先统一转好）。
    全局的 tts.pitch / tts.speed / tts.volume 会叠加在语气自己的数值上 ——
    想整体「幼一点」「慢一点」改一处就够，不用逐条改语气表。

    2026-11-20 改：变调不再用 asetrate+atempo，改用 rubberband。
    老做法是把采样率抬高再拉回语速，**共振峰跟着一起升高** —— 声音会变成
    卡通娃娃音（又尖又薄），这就是用户说的「音色不好听」。
    rubberband 带 formant=preserved：只改音高、保住原本的共振峰，
    听起来才是「同一个人用高一点的声音说话」，而不是被吸了氦气。
    机器上没有 rubberband 滤镜时自动退回老做法，不会因此发不出声。
    """
    st = TTS_STYLES.get(style or "") or {}
    pitch = _as_float(st.get("pitch", 0.0), 0.0) + _as_float(TTS_PITCH, 0.0)
    speed = _as_float(st.get("speed", 1.0), 1.0) * _as_float(TTS_SPEED, 1.0)
    volume = _as_float(st.get("volume", 1.0), 1.0) * _as_float(TTS_VOLUME, 1.0)
    chain = []
    if abs(pitch) >= 0.05 or abs(speed - 1.0) >= 0.005:
        k = 2.0 ** (pitch / 12.0)
        if _has_rubberband():
            chain.append("rubberband=pitch=%.5f:tempo=%.5f:formant=preserved:pitchq=quality"
                         % (min(4.0, max(0.25, k)), min(4.0, max(0.25, speed))))
        else:
            chain.append("asetrate=%d" % int(round(24000 * k)))
            chain.append("aresample=24000")
            tempo = speed / k
            chain.append("atempo=%.4f" % min(2.0, max(0.5, tempo)))
    if abs(volume - 1.0) >= 0.005:
        chain.append("volume=%.4f" % min(4.0, max(0.05, volume)))
    return ",".join(chain)


_RUBBERBAND = {"known": False, "ok": False}


def _has_rubberband():
    """ffmpeg 有没有 rubberband 滤镜（只探一次，结果缓存）。"""
    if _RUBBERBAND["known"]:
        return _RUBBERBAND["ok"]
    _RUBBERBAND["known"] = True
    try:
        exe = find_ffmpeg_exe()
        if not exe:
            return False
        out = subprocess.run([exe, "-hide_banner", "-filters"],
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15).stdout
        _RUBBERBAND["ok"] = b"rubberband" in (out or b"")
    except Exception:                          # noqa: BLE001
        _RUBBERBAND["ok"] = False
    return _RUBBERBAND["ok"]


def _tts_encode(raw, style="", stem=None):
    """任意音频字节 → 24k 单声道 wav，再按语气变调/变速。"""
    stem = stem or _tts_new_stem()
    src = stem + ".src"
    base = stem + ".base.wav"
    dst = stem + ".wav"
    with open(src, "wb") as f:
        f.write(raw)
    try:
        exe = find_ffmpeg_exe()
        if not exe:
            raise RuntimeError("没找到 ffmpeg，合成结果转不成可播放的 wav")
        subprocess.run(
            [exe, "-y", "-i", src, "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le", base],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60, check=True,
        )
        af = _style_filter(style)
        if af:
            subprocess.run(
                [exe, "-y", "-i", base, "-af", af, "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le", dst],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60, check=True,
            )
        else:
            os.replace(base, dst)
    finally:
        for p in (src, base):
            try:
                os.remove(p)
            except OSError:
                pass
    if not os.path.isfile(dst) or os.path.getsize(dst) < 200:
        raise RuntimeError("ffmpeg 没产出可用的 wav")
    return dst


def _tts_dashscope(say, voice, timeout):
    """阿里云百炼 qwen3-tts-flash：返回音频字节（OSS 上的 wav）。"""
    import urllib.request
    key = TTS_API_KEY or VOICE_API_KEY
    if not key:
        raise RuntimeError("没有可用的语音合成 Key（config.json 的 tts.apiKey 或 voice.apiKey）")
    body = {"model": TTS_MODEL, "input": {"text": say, "voice": normalize_tts_voice(voice or TTS_VOICE)}}
    payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
    to = max(10.0, float(timeout or TTS_TIMEOUT))
    data = None
    last = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(
                TTS_BASE_URL,
                data=payload,
                headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=to) as resp:
                data = json.loads(resp.read().decode("utf-8", "replace"))
            break
        except Exception as e:                     # noqa: BLE001  网络/DNS 偶尔抖
            last = e
            if attempt < 2:
                time.sleep(1.0 * (attempt + 1))
    if data is None:
        raise RuntimeError("语音合成请求失败：" + repr(last))
    audio = ((data.get("output") or {}).get("audio") or {})
    url = str(audio.get("url") or "")
    if not url:
        raise RuntimeError("语音合成没返回音频地址：" + json.dumps(data, ensure_ascii=False)[:200])
    # OSS 偶尔首连很慢（DNS/TLS 抖动），多试几次，别因为下载超时白合成一段
    raw = _download_bytes(url, max(20.0, to), tries=4)
    if not raw and url.startswith("http://"):
        # 2026-11-21 23:10 实测：DashScope 返回的 http:// OSS 地址偶发 403，
        # 几秒后用同一把签名换 https:// 就能拿到（自检退到了 Windows 离线音色）。
        https_url = "https://" + url[len("http://"):]
        log("[!] 语音音频 http 下载失败，换 https 再试一次")
        raw = _download_bytes(https_url, max(20.0, to), tries=4)
    if not raw:
        raise RuntimeError("语音合成音频下载失败：" + url[:120])
    return raw


def _tts_edge(say, voice, timeout):
    """edge-tts：免费的微软在线语音（装了 edge_tts 才能走）。"""
    try:
        import edge_tts
    except Exception as e:                         # noqa: BLE001
        raise RuntimeError("没装 edge-tts（runtime\\python\\python.exe -m pip install edge-tts）：" + repr(e))
    import asyncio
    name = _edge_voice_for(voice)

    async def _run():
        chunks = []
        com = edge_tts.Communicate(say, name)
        async for chunk in com.stream():
            if chunk.get("type") == "audio" and chunk.get("data"):
                chunks.append(chunk["data"])
        return b"".join(chunks)

    raw = asyncio.run(_run())
    if not raw:
        raise RuntimeError("edge-tts 没有返回音频")
    return raw


_SAPI_SCRIPT = r'''
param([string]$TextFile, [string]$OutFile, [string]$Voice)
Add-Type -AssemblyName System.Speech
$text = [System.IO.File]::ReadAllText($TextFile, [System.Text.Encoding]::UTF8)
$syn = New-Object System.Speech.Synthesis.SpeechSynthesizer
$picked = ""
if ($Voice) { try { $syn.SelectVoice($Voice); $picked = $Voice } catch { $picked = "" } }
if (-not $picked) {
  foreach ($v in $syn.GetInstalledVoices()) {
    if ($v.Enabled -and $v.VoiceInfo.Culture.Name -like "zh*") { $syn.SelectVoice($v.VoiceInfo.Name); $picked = $v.VoiceInfo.Name; break }
  }
}
if (-not $picked) {
  foreach ($v in $syn.GetInstalledVoices()) { if ($v.Enabled) { $syn.SelectVoice($v.VoiceInfo.Name); break } }
}
$syn.SetOutputToWaveFile($OutFile)
$syn.Speak($text)
$syn.Dispose()
Write-Output ("VOICE=" + $picked)
'''


def _tts_sapi(say, voice, timeout):
    """Windows 自带语音（System.Speech）离线合成，中文机子上是「Microsoft Huihui Desktop」。"""
    if os.name != "nt":
        raise RuntimeError("Windows 离线语音只在 Windows 上能用")
    import shutil
    ps = shutil.which("powershell")
    if not ps:
        sys_root = os.environ.get("SystemRoot") or r"C:\Windows"
        ps = os.path.join(sys_root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    if not os.path.isfile(ps):
        raise RuntimeError("没找到 powershell.exe，用不了 Windows 离线语音")
    stem = _tts_new_stem()
    txt = stem + ".txt"
    wav = stem + ".raw.wav"
    with open(txt, "w", encoding="utf-8") as f:
        f.write(say)
    want = str(TTS_SAPI_VOICE or voice or "").strip()
    # 只认本机装了的 SAPI 语音名；Cherry/Serena 这类 dashscope 音色名传进去会抛异常，
    # 这时交给脚本自己挑「第一个中文女声」（中文机子上是 Microsoft Huihui Desktop）。
    if want and not any(word in want.lower() for word in
                        ("huihui", "yaoyao", "kangkang", "hanhan", "lili",
                         "microsoft", "desktop", "voice")):
        want = ""
    script = os.path.join(ROOT, "data", "tts", "_sapi_tts.ps1")
    try:
        with open(script, "w", encoding="utf-8-sig") as f:
            f.write(_SAPI_SCRIPT)
        subprocess.run(
            [ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
             "-TextFile", txt, "-OutFile", wav, "-Voice", want],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=max(20.0, float(timeout or TTS_TIMEOUT)), check=True,
        )
    finally:
        try:
            os.remove(txt)
        except OSError:
            pass
    try:
        if not os.path.isfile(wav) or os.path.getsize(wav) < 1000:
            raise RuntimeError("Windows 离线语音没生成音频")
        with open(wav, "rb") as f:
            return f.read()
    finally:
        try:
            os.remove(wav)
        except OSError:
            pass


def _tts_custom(say, voice, timeout):
    """自定义 TTS API：接别的服务商 / 自己搭的服务都行。

    POST JSON {"text","voice","speed","volume","pitch","model","format"} →
    返回可以是：原始音频字节；或 JSON 里带音频地址（url / audio_url…，会下载）；
    或 JSON 里带 base64 音频（audio / data…）。音色名原样传（自己 API 自己认）。
    """
    import urllib.request
    import base64
    if not TTS_CUSTOM_URL:
        raise RuntimeError("没配自定义语音 API（config.json 的 tts.customUrl）")
    v = str(TTS_CUSTOM_VOICE or voice or TTS_VOICE or "").strip()
    body = {
        "text": say, "input": say, "voice": v,
        "speed": _as_float(TTS_SPEED, 1.0), "volume": _as_float(TTS_VOLUME, 1.0),
        "pitch": _as_float(TTS_PITCH, 0.0),
        "model": TTS_MODEL, "format": "wav",
    }
    payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if TTS_CUSTOM_API_KEY:
        headers["Authorization"] = "Bearer " + TTS_CUSTOM_API_KEY
    to = max(10.0, float(timeout or TTS_TIMEOUT))
    data = None
    ctype = ""
    last = None
    for attempt in range(2):
        try:
            req = urllib.request.Request(TTS_CUSTOM_URL, data=payload, headers=headers)
            with urllib.request.urlopen(req, timeout=to) as resp:
                ctype = str(resp.headers.get("Content-Type") or "")
                data = resp.read()
            break
        except Exception as e:                     # noqa: BLE001  网络抖动重试一次
            last = e
            if attempt < 1:
                time.sleep(1.0)
    if data is None:
        raise RuntimeError("自定义语音 API 请求失败：" + repr(last))
    if not data:
        raise RuntimeError("自定义语音 API 没返回内容")
    if "json" in ctype.lower() or data[:1] in (b"{", b"["):
        try:
            obj = json.loads(data.decode("utf-8", "replace"))
        except Exception:
            raise RuntimeError("自定义语音 API 返回的不是音频也不是 JSON：" + data[:120].decode("utf-8", "replace"))
        url = ""
        candidates = [obj] if isinstance(obj, dict) else []
        if isinstance(obj, dict) and isinstance(obj.get("data"), dict):
            candidates.append(obj["data"])
        for o in candidates:
            for k in ("url", "audio_url", "audioUrl", "link", "wav_url"):
                vv = o.get(k)
                if isinstance(vv, str) and vv.startswith("http"):
                    url = vv
                    break
            if url:
                break
        if url:
            raw = _download_bytes(url, to, tries=4)
            if raw:
                return raw
            raise RuntimeError("自定义语音 API 的音频下载失败：" + url[:120])
        b64 = ""
        if isinstance(obj, dict):
            for k in ("audio", "audio_data", "base64", "result", "data"):
                vv = obj.get(k)
                if isinstance(vv, str) and len(vv) > 200 and not vv.startswith("http"):
                    b64 = vv
                    break
        if b64:
            try:
                return base64.b64decode(b64)
            except Exception:
                raise RuntimeError("自定义语音 API 的 base64 音频解不开")
        raise RuntimeError("自定义语音 API 的 JSON 里没找到音频（要给 url 或 base64）：" +
                           json.dumps(obj, ensure_ascii=False)[:200])
    return data  # 原始音频字节（wav/mp3 都行，后面 ffmpeg 统一转）


def _tts_trim():
    """只留最近 30 段音频，别把 data 目录塞满。"""
    outdir = os.path.join(ROOT, "data", "tts")
    try:
        olds = sorted((os.path.join(outdir, f) for f in os.listdir(outdir)), key=os.path.getmtime)
        for p in olds[:-30]:
            try:
                os.remove(p)
            except OSError:
                pass
    except Exception:
        pass


_TTS_ENGINE_NAMES = {"custom": "自定义 API", "dashscope": "qwen3-tts-flash", "edge": "edge-tts", "sapi": "Windows 离线语音"}
# 2026-11-26 复查修复（R3 C54）：上一次合成到底用了哪个引擎。
# 引擎链会静默降级（dashscope 挂了就退 edge/sapi），网页试听以前一律显示「合成成功」，
# 用户以为自定义音色生效了。现在把实际引擎记下来，试听入口打印给服务端看。
_TTS_LAST_ENGINE = {"name": "", "label": ""}


def tts_engine_order():
    """当前引擎链。auto = 自定义 API（配了才上）→ dashscope → edge-tts → Windows 离线语音。"""
    want = str(TTS_ENGINE or "auto").strip().lower()
    if want in ("off", "none", "0", "false"):
        return []
    if want in ("custom", "dashscope", "edge", "sapi"):
        return [want]
    order = []
    if TTS_CUSTOM_URL:
        order.append("custom")
    order += ["dashscope", "edge", "sapi"]
    return order


def tts_engine_status():
    """[(引擎, 是否可用, 说明)]，给 --list-tts 用。"""
    key = TTS_API_KEY or VOICE_API_KEY
    out = [("custom", bool(TTS_CUSTOM_URL), "自定义 API " +
            (TTS_CUSTOM_URL[:60] if TTS_CUSTOM_URL else "没配（tts.customUrl），会跳过"))]
    out.append(("dashscope", bool(key), "Key " + ("已配置" if key else "没配置，会跳过")))
    try:
        import importlib.util
        has_edge = importlib.util.find_spec("edge_tts") is not None
    except Exception:
        has_edge = False
    out.append(("edge", has_edge, "edge-tts " + ("已安装" if has_edge else "没装（pip install edge-tts）")))
    out.append(("sapi", os.name == "nt", "Windows 自带语音" + ("" if os.name == "nt" else "（仅 Windows）")))
    return out


_SAPI_LIST_SCRIPT = r"""
Add-Type -AssemblyName System.Speech
$syn = New-Object System.Speech.Synthesis.SpeechSynthesizer
foreach ($v in $syn.GetInstalledVoices()) {
  if ($v.Enabled) { Write-Output ($v.VoiceInfo.Name + "|" + $v.VoiceInfo.Culture.Name + "|" + $v.VoiceInfo.Gender) }
}
$syn.Dispose()
"""
_SAPI_LIST_CACHE = {"done": False, "list": []}


def sapi_voices(force=False):
    """本机装了哪些 Windows 离线语音：[(名字, 语言, 性别)]（只读，给 --list-tts 用）。"""
    if _SAPI_LIST_CACHE["done"] and not force:
        return _SAPI_LIST_CACHE["list"]
    _SAPI_LIST_CACHE["done"] = True
    out = []
    if os.name == "nt":
        try:
            import shutil
            ps = shutil.which("powershell") or os.path.join(
                os.environ.get("SystemRoot") or r"C:\Windows",
                "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
            script = os.path.join(ROOT, "data", "tts", "_sapi_list.ps1")
            os.makedirs(os.path.dirname(script), exist_ok=True)
            with open(script, "w", encoding="utf-8-sig") as f:
                f.write(_SAPI_LIST_SCRIPT)
            r = subprocess.run(
                [ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script],
                capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=25)
            for line in (r.stdout or "").splitlines():
                parts = line.strip().split("|")
                if len(parts) >= 3 and parts[0]:
                    out.append((parts[0], parts[1], parts[2]))
        except Exception as e:                     # noqa: BLE001
            log("读 Windows 离线语音列表失败：", repr(e))
    _SAPI_LIST_CACHE["list"] = out
    return out


def tts_report():
    """`--list-tts`：打印引擎链、音色策略、语气表、本机可用的音色（只读）。"""
    order = tts_engine_order()
    log("语音合成引擎（tts.engine=%s）：%s" % (TTS_ENGINE, " → ".join(order) if order else "不合成（off）"))
    for engine, ok, note in tts_engine_status():
        log("  [%s] %s：%s" % ("✓" if ok else "×", _TTS_ENGINE_NAMES.get(engine, engine), note))
    log("音色策略（tts.voiceMode=%s）：%s" % (
        TTS_VOICE_MODE,
        {"fixed": "固定用一个音色（最像真人）",
         "rotate": "按 tts.voices 顺序轮换（连着几条不重样）",
         "random": "每条随机挑（老行为，最跳）"}.get(TTS_VOICE_MODE, TTS_VOICE_MODE)))
    log("默认音色：%s；tts.voices：%s" % (TTS_VOICE, "、".join(TTS_VOICES) or "（没配）"))
    if TTS_STYLE_VOICES:
        log("语气专属音色（tts.styleVoices）：")
        for k, v in TTS_STYLE_VOICES.items():
            log("  %s → %s" % (k, v))
    if any(abs(x - d) > 1e-9 for x, d in ((TTS_PITCH, 0.0), (TTS_SPEED, 1.0), (TTS_VOLUME, 1.0))):
        log("全局音色微调：变调 %+.1f 半音，语速 x%.2f，音量 x%.2f（叠加在语气上）"
            % (TTS_PITCH, TTS_SPEED, TTS_VOLUME))
    log("语气（[[语音:话|撒娇]] 这样点名）：")
    for name, st in TTS_STYLES.items():
        _p = _as_float(st.get("pitch", 0.0), 0.0) + TTS_PITCH
        _s = _as_float(st.get("speed", 1.0), 1.0) * TTS_SPEED
        _v = _as_float(st.get("volume", 1.0), 1.0) * TTS_VOLUME
        log("  %s：变调 %+.1f 半音，语速 x%.2f，音量 x%.2f" % (
            st.get("label") or name, _p, _s, _v))
    log("可用音色（qwen3-tts）：%s；回复里写 [[语音:话|Serena]] 可点名"
        % "、".join(sorted(set(TTS_KNOWN_VOICES.values()))))
    if TTS_CUSTOM_URL:
        log("自定义语音 API（tts.customUrl）：%s%s" % (
            TTS_CUSTOM_URL,
            ("，音色「%s」" % TTS_CUSTOM_VOICE) if TTS_CUSTOM_VOICE else "（音色用 tts.voice 原样传过去）"))
    _known = set(TTS_KNOWN_VOICES.values())
    _bad = [v for v in ([TTS_VOICE] + TTS_VOICES)
            if v and v not in _known and not str(v).lower().startswith("zh-")
            and not (TTS_CUSTOM_URL and TTS_CUSTOM_VOICE and v == TTS_CUSTOM_VOICE)]
    if _bad:
        log("注意：这些音色不在 qwen3-tts 官方列表里，dashscope 可能拒合成（自定义 API 不管这条）：%s" % "、".join(_bad))
    if TTS_ENGINE in ("auto", "edge"):
        log("edge-tts 对应关系：%s" % "、".join(
            "%s→%s" % (k, v) for k, v in _EDGE_VOICE_MAP.items()))
    if TTS_ENGINE in ("auto", "sapi") and os.name == "nt":
        vs = sapi_voices()
        if vs:
            log("Windows 离线语音（tts.sapiVoice 可以填这里的名字）：")
            for name, culture, gender in vs:
                mark = " ← 正在用" if TTS_SAPI_VOICE and TTS_SAPI_VOICE == name else ""
                log("  %s（%s / %s）%s" % (name, culture, gender, mark))
        else:
            log("Windows 离线语音：读不到列表（中文系统一般自带 Microsoft Huihui Desktop）")
    return 0


def refresh_tts_cfg():
    """2026-11-25 审计修复（report_imgtts F-01）：TTS 配置以前只在启动时读一次，
    网页上改了音色/语气/Key 之后，试听（--test-tts 每次起新进程，读到新配置）
    和实际发送（长驻桥接进程，一直用旧配置）用的不是同一套 —— 「试听是这个声音，
    发出去变成另一个声音」。现在每次合成前重读一遍 config.json 的 tts 段，
    和 live_cfg() 的「改动 1 分钟内生效」保持同一节奏。读失败沿用旧值。"""
    try:
        cfg = read_config() or {}
        _tts_cfg = cfg.get("tts") or {}
        if not isinstance(_tts_cfg, dict):
            return
        global TTS_MODEL, TTS_VOICE, TTS_VOICES, TTS_VOICE_MODE, TTS_STYLE_VOICES
        global TTS_PITCH, TTS_SPEED, TTS_VOLUME, TTS_SAPI_VOICE, TTS_BASE_URL, TTS_API_KEY
        global TTS_MAX_CHARS, TTS_LONG_MAX_CHARS, TTS_TIMEOUT, TTS_ENGINE, TTS_EDGE_VOICE
        global TTS_CUSTOM_URL, TTS_CUSTOM_API_KEY, TTS_CUSTOM_VOICE, TTS_STYLES
        # 2026-11-26 复查修复（R3 C46/P1）：语音识别（听语音消息）那组 Key 以前只在
        # 进程启动时读一次。网页上把 voice.apiKey 填好、试听正常，实际收语音消息时
        # 还在用启动时的空 Key —— 表现就是「试听能用、她听不见我说话」。
        # 现在跟着 TTS 一起热更新。
        global VOICE_API_KEY, VOICE_BASE_URL, VOICE_MODEL, VOICE_ENABLED
        TTS_MODEL = str(_tts_cfg.get("model") or TTS_MODEL)
        TTS_VOICE = normalize_tts_voice(str(_tts_cfg.get("voice") or TTS_VOICE))
        _voices = _tts_cfg.get("voices") or []
        if isinstance(_voices, str):
            _voices = [v.strip() for v in _voices.split(",") if v.strip()]
        if isinstance(_voices, list):
            TTS_VOICES = [normalize_tts_voice(v) for v in _voices if str(v).strip()]
        TTS_VOICE_MODE = str(_tts_cfg.get("voiceMode") or TTS_VOICE_MODE).strip().lower() or TTS_VOICE_MODE
        if TTS_VOICE_MODE not in ("fixed", "rotate", "random"):
            TTS_VOICE_MODE = "fixed"
        _style_voices = _tts_cfg.get("styleVoices")
        if isinstance(_style_voices, dict):
            TTS_STYLE_VOICES = {
                str(k): normalize_tts_voice(v)
                for k, v in _style_voices.items()
                if str(k).strip() and not str(k).startswith("_") and str(v or "").strip()
            }
        TTS_PITCH = _as_float(_tts_cfg.get("pitch", TTS_PITCH), TTS_PITCH)
        TTS_SPEED = _as_float(_tts_cfg.get("speed", TTS_SPEED), TTS_SPEED)
        TTS_VOLUME = _as_float(_tts_cfg.get("volume", TTS_VOLUME), TTS_VOLUME)
        TTS_SAPI_VOICE = str(_tts_cfg.get("sapiVoice") or "").strip() or TTS_SAPI_VOICE
        TTS_BASE_URL = str(_tts_cfg.get("baseUrl") or TTS_BASE_URL)
        TTS_API_KEY = str(_tts_cfg.get("apiKey") or TTS_API_KEY)
        try:
            TTS_MAX_CHARS = int(_tts_cfg.get("maxChars", TTS_MAX_CHARS) or TTS_MAX_CHARS)
        except Exception:
            pass
        try:
            TTS_LONG_MAX_CHARS = int(_tts_cfg.get("longMaxChars", 0) or TTS_LONG_MAX_CHARS)
        except Exception:
            pass
        # 2026-11-26 复查修复（R3 C47/P1）：服务端网页/配置里这一项叫 longTextChars，
        # 桥接读的是 longMaxChars —— 两套键名对不上，网页上改「多长转语音」对实际
        # 念多少字完全没影响。现在两个键都认（新键优先，旧键兼容）。
        try:
            _long_chars = _tts_cfg.get("longTextChars", None)
            if _long_chars is not None and str(_long_chars).strip() != "":
                _v = int(_long_chars)
                # 服务端填的是「超过多少字就转语音」的阈值（40 这种量级），
                # 不是「念多长」；只有它明显大于普通上限时才当作念的上限用，避免把 40 当字数上限。
                if _v > TTS_MAX_CHARS:
                    TTS_LONG_MAX_CHARS = _v
        except Exception:
            pass
        try:
            TTS_TIMEOUT = float(_tts_cfg.get("timeoutMs", TTS_TIMEOUT * 1000.0) or TTS_TIMEOUT * 1000.0) / 1000.0
        except Exception:
            pass
        TTS_ENGINE = str(_tts_cfg.get("engine") or TTS_ENGINE).strip().lower() or TTS_ENGINE
        TTS_EDGE_VOICE = str(_tts_cfg.get("edgeVoice") or TTS_EDGE_VOICE).strip() or TTS_EDGE_VOICE
        TTS_CUSTOM_URL = str(_tts_cfg.get("customUrl") or TTS_CUSTOM_URL).strip()
        TTS_CUSTOM_API_KEY = str(_tts_cfg.get("customApiKey") or TTS_CUSTOM_API_KEY).strip()
        TTS_CUSTOM_VOICE = str(_tts_cfg.get("customVoice") or TTS_CUSTOM_VOICE).strip()
        _styles = _tts_cfg.get("styles")
        if isinstance(_styles, dict):
            merged = dict(TTS_STYLES)
            for _name, _st in _styles.items():
                if str(_name).startswith("_") or not isinstance(_st, dict):
                    continue
                _old = merged.get(str(_name)) or {}
                merged[str(_name)] = {
                    "pitch": _as_float(_st.get("pitch", _old.get("pitch", 0.0)), 0.0),
                    "speed": _as_float(_st.get("speed", _old.get("speed", 1.0)), 1.0),
                    "volume": _as_float(_st.get("volume", _old.get("volume", 1.0)), 1.0),
                    "label": str(_st.get("label") or _old.get("label") or _name),
                }
            TTS_STYLES = merged
    except Exception as e:                         # noqa: BLE001  配置读不动就沿用旧值
        log("[!] TTS 配置热更新失败（沿用旧值）：", repr(e))


def tts_synth(text, voice=None, timeout=None, style=None, max_chars=None):
    """文字 → 本地 wav 路径（24k 单声道，已按语气变调/变速）。

    引擎顺序见 TTS_ENGINE：dashscope 的 qwen3-tts-flash 最像真人，失败就退到
    edge-tts（装了才走），再不行用 Windows 自带语音离线兜底。
    dashscope 返回的 wav 头长度字段是坏的（0x7FFFFFFF），所以一律过一遍 ffmpeg。
    max_chars：这条最多念多少字。不传就用 TTS_MAX_CHARS（默认 60）；
    长回复自动转语音时服务端会传一个更大的值，否则整段话只念开头一句。
    """
    limit = max(1, int(max_chars or TTS_MAX_CHARS))
    say = str(text or "").strip()[:limit]
    if not say:
        raise RuntimeError("没有要合成的文字")
    refresh_tts_cfg()   # 2026-11-25 修复：每次合成前热重读 TTS 配置（试听/发送同源）
    style_key = tts_style_of(style)
    to = max(10.0, float(timeout or TTS_TIMEOUT))
    order = tts_engine_order()
    if not order:
        raise RuntimeError("配置里关了语音合成（tts.engine=off）")
    errors = []
    for engine in order:
        try:
            if engine == "custom":
                raw = _tts_custom(say, voice, to)
            elif engine == "dashscope":
                raw = _tts_dashscope(say, voice, to)
            elif engine == "edge":
                raw = _tts_edge(say, voice, to)
            else:
                raw = _tts_sapi(say, voice, to)
            wav = _tts_encode(raw, style_key)
            _tts_trim()
            _TTS_LAST_ENGINE["name"] = engine
            _TTS_LAST_ENGINE["label"] = _TTS_ENGINE_NAMES.get(engine, engine)
            log("语音合成：%s%s" % (
                _TTS_ENGINE_NAMES.get(engine, engine),
                "，语气「%s」" % style_key if style_key else "",
            ))
            log("合成引擎：%s" % _TTS_LAST_ENGINE["label"])
            return wav
        except Exception as e:                     # noqa: BLE001  换下一个引擎
            errors.append("%s：%r" % (_TTS_ENGINE_NAMES.get(engine, engine), e))
            log("语音合成 %s 失败，换下一个：%r" % (_TTS_ENGINE_NAMES.get(engine, engine), e))
    raise RuntimeError("所有语音合成引擎都失败了：" + " | ".join(errors))


def split_voice_spec(text):
    """`[[语音:要说的话|Serena]]` → ("要说的话", "Serena")；不指定音色时返回 ("话", "")。"""
    raw = str(text or "").strip()
    if "|" in raw:
        say, _, voice = raw.rpartition("|")
        say, voice = say.strip(), voice.strip()
        if say and voice and len(voice) <= 20 and " " not in voice:
            return say, voice
    return raw, ""


_VOICE_ROTATE = {"i": 0}


def pick_voice(explicit=None, style=""):
    """选音色。优先级：标记点名 > 语气专属音色 > voiceMode。

    1) 标记点名（`[[语音:话|Serena]]`）：认识就用；不认识的（模型爱写「温柔少御音」
       这种描述）退回默认，别让 dashscope 404 → 一路退到 Windows 机械音。
    2) `tts.styleVoices`：给某个语气配专属音色（撒娇→Cherry 更甜，困→Serena 更软）。
    3) `tts.voiceMode`：
       fixed  永远 tts.voice（默认，一个人的声音稳定）
       rotate 按 tts.voices 顺序轮换（连着几条不重样，但不随机乱跳）
       random 每条随机（老行为）
    """
    if explicit:
        v = normalize_tts_voice(explicit)
        known = set(TTS_KNOWN_VOICES.values())
        if v in known or v.lower().startswith("zh-"):
            return normalize_tts_voice(explicit)
        # 接了自定义 API：音色名由你的 API 自己认，别拿 qwen3-tts 的名单把它退回默认
        if TTS_CUSTOM_URL and v:
            log("音色「%s」不在 qwen3-tts 官方列表，但配了自定义 API，原样传过去" % v[:24])
            return v
        log("[!] 音色「%s」不在 qwen3-tts 官方列表（%s）里，改用默认音色 %s"
            % (explicit[:24], "、".join(sorted(known)), TTS_VOICE))
        return TTS_VOICE
    key = tts_style_of(style or "") or str(style or "").strip()
    if key and TTS_STYLE_VOICES.get(key):
        return normalize_tts_voice(TTS_STYLE_VOICES[key])
    pool = [normalize_tts_voice(v) for v in TTS_VOICES if str(v).strip()]
    if TTS_VOICE_MODE == "rotate" and pool:
        i = _VOICE_ROTATE["i"] % len(pool)
        _VOICE_ROTATE["i"] = (i + 1) % max(1, len(pool))
        return pool[i]
    if TTS_VOICE_MODE == "random" and pool:
        try:
            return random.choice(pool)
        except Exception:
            return pool[0]
    return normalize_tts_voice(TTS_VOICE)


def plan_voice_route():
    """决定这次语音条把声音送哪儿。

    返回 (mode, play_device, note)：
      * ("virtual", 设备id, 说明)  —— 模拟麦克风：把音频灌进虚拟声卡，并且**录音那几秒**
                                      把系统默认录音设备临时切到它的输出端（微信只用默认设备）
      * ("speaker", None, 说明)    —— 没装虚拟声卡：外放，让真麦克风拾音（不是模拟麦克风）
      * ("file",    None, 说明)    —— 只在显式配置 micMode=file 时直接发音频文件
      * ("none",    None, 说明)    —— micMode=virtual 但没装虚拟声卡：这条不发，也不退化成文件
    """
    want = str(MIC_MODE or "auto").strip().lower()
    if want == "file":
        return "file", None, "配置 micMode=file，直接发音频文件"
    if want in ("virtual", "auto", "mic"):
        dev = find_audio_device(MIC_PLAY_NAME, "out")
        if dev is not None:
            return "virtual", dev, ("模拟麦克风：音频灌进「%s」，录音时临时把系统默认录音设备"
                                    "切到「%s」（发完切回）" % (MIC_PLAY_NAME, MIC_REC_NAME))
        if want == "virtual":
            return "none", None, "没找到虚拟声卡「%s」，这条不发语音（不会改发音频文件）" % MIC_PLAY_NAME
        _warn_no_virtual_mic()
    return "speaker", None, "没装虚拟声卡：外放给真麦克风（不是模拟麦克风）"


_VIRTUAL_MIC_WARNED = {"done": False}


def _warn_no_virtual_mic():
    """没装虚拟声卡时只提醒一次，别每条语音都刷屏。"""
    if _VIRTUAL_MIC_WARNED["done"]:
        return
    _VIRTUAL_MIC_WARNED["done"] = True
    log("[!] 没找到虚拟声卡「%s」：语音条会外放给真麦克风（有环境噪音、戴耳机还会录成静音）。" % MIC_PLAY_NAME)
    log("[!] 想真正「模拟麦克风输入」：运行 scripts\\setup-virtual-mic.ps1 装 VB-CABLE，"
        "再把 wechat.micMode 设成 virtual（程序会自己在录音前切默认设备并切回）。")


def _audio_report():
    """`--list-audio`：把声卡名字、默认录音设备和语音路线打出来（只读，不碰微信）。"""
    devs = list_audio_devices()
    log("播放设备：")
    for dev_id, dev_name in devs.get("out", []):
        log("  [%s] %s" % (dev_id, dev_name))
    log("录音设备：")
    for dev_id, dev_name in devs.get("in", []):
        log("  [%s] %s" % (dev_id, dev_name))
    try:
        cur_name, cur_id = _default_device(1)
        log("系统默认录音设备：%s" % (cur_name or "读不到"))
        log("        %s" % (cur_id or ""))
        hit = find_audio_device(MIC_REC_NAME, "in")
        if hit is None:
            log("虚拟声卡的「%s」在录音设备里找不到 —— 语音条录不到 TTS" % MIC_REC_NAME)
        elif cur_name and MIC_REC_NAME.lower() in str(cur_name).lower():
            log("默认录音设备已经是虚拟声卡（不用临时切换）")
        else:
            log("发语音条时会临时把默认录音设备切到「%s」，松手后切回「%s」" % (MIC_REC_NAME, cur_name))
    except Exception as e:                     # noqa: BLE001
        log("读默认录音设备失败：", repr(e))
    route, _dev, note = plan_voice_route()
    log("语音路线会走：%s（%s）" % (route, note))
    return 0


_recent_dup = {}
_reply_stamps = {}
# rate_guard 拒绝这次写动作的原因，调用方拿它写日志（不然只会说「回太多了」）
_RATE_WHY = {}
_seen_msg = {}
_guard_lock = threading.Lock()
# 「演示模式」提示只喊一次，别每条都刷
MOCK_NOTICED = {"done": False}


def is_system_notice(username, nickname, content):
    """系统号 / 通知类消息：带 weixin:// 链接、HTML 链接、或已知系统号名字。"""
    if _SYSTEM_TEXT_RE.search(str(content or "")):
        return True
    name = str(nickname or "").strip()
    if name in SYSTEM_SENDER_NAMES:
        return True
    uid = str(username or "")
    if uid.startswith("gh_"):
        return True
    return False


_QUOTE_TAG_RE = re.compile(r"<[^>]+>")


def _xml_text(raw):
    """微信 XML 碎片里粗提纯文本：去 CDATA、去标签、还原常见实体。"""
    s = str(raw or "")
    s = re.sub(r"<!\[CDATA\[(.*?)\]\]>", r"\1", s, flags=re.S)
    s = _QUOTE_TAG_RE.sub("", s)
    for ent, ch in (("&lt;", "<"), ("&gt;", ">"), ("&quot;", '"'),
                    ("&apos;", "'"), ("&#39;", "'"), ("&nbsp;", " "), ("&amp;", "&")):
        s = s.replace(ent, ch)
    return s.strip()


def parse_quote_msg(content):
    """微信「引用回复」消息：type 49 的 appmsg（type="57"，带 <refermsg>）→ 一句人话。

    成功解析返回普通文本（不再以 < 开头，后面流程当普通消息处理）；
    不是引用返回 None，让调用方走别的分支。
    <refermsg> 里 displayname = 被引用的人，content = 被引用的原文，
    外层 <title> = 回复正文。
    """
    xml = str(content or "")
    if "<refermsg>" not in xml and 'type="57"' not in xml:
        return None
    m = re.search(r"<refermsg>(.*?)</refermsg>", xml, re.S)
    if not m:
        return None
    ref = m.group(1)
    mn = re.search(r"<displayname>(.*?)</displayname>", ref, re.S)
    who = _xml_text(mn.group(1)) if mn else ""
    mc = re.search(r"<content>(.*?)</content>", ref, re.S)
    quoted = _xml_text(mc.group(1))[:80] if mc else ""
    if not quoted:
        mt2 = re.search(r"<title>(.*?)</title>", ref, re.S)
        quoted = _xml_text(mt2.group(1))[:80] if mt2 else ""
    mt = re.search(r"<title>(.*?)</title>", xml, re.S)
    reply = _xml_text(mt.group(1)) if mt else ""
    if not reply and not quoted:
        return None
    head = ('回复 %s的「%s」' % (who or "对方", quoted)) if quoted else ("回复 %s的消息" % (who or "对方"))
    return head + ("：" + reply if reply else "")


_GARBAGE_NAME_RE = re.compile(r"wechatu|wechatauto|mmui|klicken|den\s*text", re.IGNORECASE)


def title_is_garbage(title):
    """UIA 读到的会话标题是不是 Qt 的无障碍占位符（不是真标题）。

    2026-11-22 定位：微信主窗卡顿 / 没画完时，Qt 会把输入框控件的 Name 填成
    「Klicken sie den text」（德语「点击文本」，Qt 的无障碍默认占位文案）。
    库的 ``uia_driver.py:841`` current_chat() 返回的就是这个 Name，于是
    桥接把它当成「真正打开的会话标题」，判出「开错会话」→ 整条消息直接
    放弃、连兜底都不走：

        [!] 打开的是「Klicken sie den text」，不是要发的「KSLVDurin、…」，这条不发
        会话「…」在微信里对不上（真正打开的是「Klicken sie den text」），
        不再重试、不再兜底，这条直接放弃

    可它根本不是「开错了会话」——是**读不到标题**。这两件事的处理完全不同：
    开错会话必须放弃（可能回错人），读不到标题则应该改用数据库旁证 / 走键盘通道。

    同一天的消息日志里还出现过发送者名字直接显示成这个串
    （``收到 群 … ← Klicken sie den text``），说明它污染的不止会话标题。
    """
    s = str(title or "").strip()
    if not s:
        return False
    return bool(_GARBAGE_NAME_RE.search(s))


def clean_nickname(raw, sender=""):
    """过滤 wechatauto 库读到的 UIA 元素文本 / 库内部前缀，别让垃圾当成人名。

    之前 db.get_nickname() 偶尔返回德语 UIA 文案（如 "Klicken sie den text"）
    或库内部前缀（如 "wechatu:wxid xxx"），这些不是昵称，会让人物档案里的名字
    和对话里真实的人对不上。
    """
    n = str(raw or "").strip()
    if not n:
        return ""
    sid = str(sender or "").strip()
    if sid and n == sid:
        return ""
    if _GARBAGE_NAME_RE.search(n):
        return ""
    return n


def resolve_contact_name(db, wxid):
    """取这个人最好认的名字：备注 → 昵称 → 微信号(alias)，逐个过滤垃圾。

    get_nickname() 只返回「备注 or 昵称」，而且备注可能被写成 UIA 垃圾
    （如 "wechatu:wxid xxx"），昵称也可能被写成 "Klicken sie den text"——
    光靠它会把好名字漏掉。这里直接读 contact.db 的 remark / nick_name / alias，
    取第一个干净能认的。
    """
    uid = str(wxid or "").strip()
    if not uid:
        return ""
    try:
        for rel, path, _ in (getattr(db, "_db_files", None) or []):
            if os.path.basename(path) != "contact.db":
                continue
            conn = db._open(rel)
            try:
                row = conn.execute(
                    "SELECT remark, nick_name, alias FROM contact WHERE username=? LIMIT 1",
                    (uid,),
                ).fetchone()
            finally:
                conn.close()
            if not row:
                break
            for cand in (row[0], row[1], row[2]):
                name = clean_nickname(cand, uid)
                if name:
                    return name
            break
    except Exception:
        pass
    return ""


def duplicate_guard(chat_username, sender, content):
    """同一人 45 秒内重复同一句 → 不再回（微信重投/通知刷屏）。"""
    now = time.time()
    key = (str(chat_username or ""), str(sender or ""), str(content or "").strip())
    with _guard_lock:
        last = _recent_dup.get(key, 0)
        _recent_dup[key] = now
        if len(_recent_dup) > 500:
            for k, v in list(_recent_dup.items()):
                if now - v > 600:
                    _recent_dup.pop(k, None)
        return now - last < DUP_REPLY_WINDOW


def message_seen_once(msg):
    """同一条微信消息（chat + local_id）只处理一次。

    这条判断以前排在媒体识别之后，所以微信重投一条图片/表情时，
    会先白跑一次视觉识别（60~120 秒）再被 duplicate_guard 丢掉。
    """
    try:
        lid = str(msg.get("local_id") or msg.get("msg_id") or "").strip()
        if not lid:
            return True
        chat = str(msg.get("username") or "")
        key = (chat, lid)
        now = time.time()
        with _guard_lock:
            last = _seen_msg.get(key, 0)
            _seen_msg[key] = now
            if len(_seen_msg) > 2000:
                for k, v in list(_seen_msg.items()):
                    if now - v > 600:
                        _seen_msg.pop(k, None)
            return now - last > 5
    except Exception:
        return True


def human_spread(base, jitter=0.35):
    """在 base 上下抖一个随机量（±jitter 比例），下限 0。

    为什么要抖：真人发消息的间隔从来不是固定的 —— 同一句「在吗」这次 0.4 秒、
    下次 1.3 秒。固定间隔是最好认的脚本特征之一。
    """
    try:
        b = max(0.0, float(base))
    except Exception:
        return 0.0
    if b <= 0:
        return 0.0
    j = min(0.9, max(0.0, float(jitter)))
    lo = b * (1.0 - j)
    hi = b * (1.0 + j)
    try:
        return max(0.0, random.uniform(lo, hi))
    except Exception:
        return b


def human_pause(kind="think"):
    """停顿一下，让自己看起来像在想事情，而不是收到就秒回。

    kind:
      - "think"   开聊前先愣一下（默认 0.25~1.1 秒）
      - "bubble"  两条气泡之间（默认 BUBBLE_GAP ± BUBBLE_JITTER）
      - "attach"  文字发完到附件之间（默认 1.2~2.6 秒，比气泡长一点）
      - "typing"  按字数算的「打字时间」（见 type_delay）
    """
    if not globals().get("HUMAN_PACE", True):
        if kind == "bubble":
            return float(globals().get("BUBBLE_GAP", 0.6) or 0)
        return 0.0
    try:
        if kind == "bubble":
            return human_spread(float(globals().get("BUBBLE_GAP", 0.6) or 0),
                                float(globals().get("BUBBLE_JITTER", 0.35) or 0))
        if kind == "attach":
            # 发附件前的前摇：以前是固定的 1.2±35%，每条回复都一模一样的节奏。
            # 真人翻表情库、挑语音是要时间的，而且经常比打字还久 —— 给一个更宽的范围，
            # 再偶尔多停一下（挑了半天没挑到顺眼的）。
            # 2026-11-15：起点收到 ATTACH_BASE（默认 0.6）+ 抖动区间也收窄，
            # 因为这条路径前面已经过了 rhythm 的写动作间隔，两段叠加起来太长。
            base = float(globals().get("ATTACH_BASE", 0.6) or 0) + random.uniform(0.0, 0.8)
            if random.random() < 0.25:
                base += random.uniform(0.5, 1.6)
            return human_spread(base, 0.35)
        if kind == "think":
            # 开聊前的「愣一下」：刚看完一条长消息要想，短消息就随口回。
            # 以前固定 0.5±60%，几轮下来节奏一模一样 —— 现在偶尔会真的走神一小会儿。
            # 2026-11-15：「走神」的触发概率和时长都收一收（12%/1.5~4.0 → 6%/1.0~2.5）：
            # 一次走神 4 秒 + 打字 4.5 秒，用户眼里就是「隔了快十秒才理我」。
            base = float(globals().get("BEFORE_TYPE", 0.5) or 0)
            if random.random() < 0.06:
                base += random.uniform(1.0, 2.5)
            return human_spread(base, 0.75)
        return 0.0
    except Exception:
        return 0.0


def type_delay(text):
    """按字数算一段「打字时间」，发之前先等一下。

    真人敲字有快慢：短句一两秒，长句几秒。以前是剪贴板瞬间出现 + 立刻回车，
    一秒钟丢出四五十个字，一眼就不是人在打字。
    这里只在「发出来之前」等这么久，等的时候界面是空的（不是真逐字敲，
    逐字敲太慢而且容易出错被风控），目的是把「秒发」变成「像人在打」。
    """
    if not globals().get("HUMAN_PACE", True):
        return 0.0
    try:
        n = len(str(text or ""))
    except Exception:
        return 0.0
    if n <= 0:
        return 0.0
    per = float(globals().get("TYPE_MS_PER_CHAR", 55.0) or 0) / 1000.0
    jit = float(globals().get("TYPE_JITTER", 0.4) or 0)
    # 上限按 config 的 TYPE_MAX_SEC（默认 3.2，原 4.5）：长句也不能傻等。这条路径前面
    # 还有 rhythm 的写动作间隔，两段叠加起来，「愣一下 + 打字 + 节流」曾能把第一句拖到七八秒。
    cap = float(globals().get("TYPE_MAX_SEC", 3.2) or 3.2)
    total = min(cap, human_spread(n * per, jit))
    # 「打一半停一下」：真人敲到一半会回看、会想下一个词，尤其句子长的时候。
    # 一次性睡完是均匀的，加这一段之后，同长度句子的耗时就不再是固定值了。
    try:
        if n >= 10 and random.random() < 0.22:
            total += random.uniform(0.3, 1.1)
        elif n >= 4 and random.random() < 0.14:
            total += random.uniform(0.15, 0.6)
    except Exception:
        pass
    return total


def rate_guard(chat_username, allow_wait=True):
    """同一会话一分钟内已经回了 MAX_REPLIES_PER_MIN 条 → 先停下，避免越聊越乱。

    除了「每分钟条数」还有一道「同会话最小间隔」：真人不会在 0.4 秒内连发两条，
    而桥接里「发文字 → 发表情包 → 发语音」是一条回复拆成的好几个写动作，
    它们以前是紧挨着的。微信风控看的正是这种写动作的时间分布，
    所以同一会话两次回复之间至少隔 3~8 秒随机（见 wechatauto/rhythm.py）。

    2026-11-15 改：差得不多的时候**等够再发**，不再直接丢掉这条。
    以前「上一条才发出去 2.4 秒」就把整条回复吞掉，表现是「她明明回了，微信里没有」，
    用户只会觉得漏消息；而等 2~6 秒再发，既符合真人的节奏，也不会丢内容。
    只有「这一分钟配额已经用完」（要等几十秒）才放弃。

    被挡时把原因写进 _RATE_WHY，调用方照着它说人话 —— 否则只回了一条却说
    「这一分钟回太多了」，排障会看错方向。
    """
    now = time.time()
    key = str(chat_username or "")
    wait = 0.0
    with _guard_lock:
        stamps = [t for t in _reply_stamps.get(key, []) if now - t < 60]
        if len(stamps) >= MAX_REPLIES_PER_MIN:
            _reply_stamps[key] = stamps
            _RATE_WHY[key] = "这一分钟已经回了 %d 条（上限 %d 条）" % (len(stamps), MAX_REPLIES_PER_MIN)
            return False
        # 同一个会话刚回过没多久 → 等够 MIN_REPLY_GAP~MAX_REPLY_GAP 秒再说。
        # 2026-11-15：以前写死 3~8 秒。可「文字 + 表情包 + 语音」是一条回复拆成的三个写动作，
        # 光这一项就叠出十几秒延迟；写动作本身已经由 rhythm.gate 隔开了（非等距），
        # 这里没必要再等第二轮长间隔。默认收到 1.2~3.0 秒。
        if stamps:
            need = random.uniform(MIN_REPLY_GAP, MAX_REPLY_GAP)
            gap = now - stamps[-1]
            if gap < need:
                if not allow_wait or (need - gap) > 6.0:
                    _reply_stamps[key] = stamps
                    _RATE_WHY[key] = "上一条才发出去 %.1f 秒（这次要求间隔 %.1f 秒）" % (gap, need)
                    return False
                wait = need - gap
        _RATE_WHY.pop(key, None)
        # 记「预计发出去的时刻」，等完再发时下一条也能算对间隔
        stamps.append(now + wait)
        _reply_stamps[key] = stamps
    if wait > 0:
        time.sleep(wait)
    return True


def parse_night_quiet(raw):
    """'01:30-07:00' → (90, 420)；空串 / off / 写错 → None（不启用）。"""
    s = str(raw or "").strip().lower()
    if not s or s in ("off", "no", "0", "false"):
        return None
    m = re.match(r"^(\d{1,2}):(\d{2})\s*[-~～到至]\s*(\d{1,2}):(\d{2})$", s)
    if not m:
        return None
    h1, m1, h2, m2 = (int(x) for x in m.groups())
    if not (0 <= h1 <= 24 and 0 <= h2 <= 24 and 0 <= m1 < 60 and 0 <= m2 < 60):
        return None
    start = h1 * 60 + m1
    end = h2 * 60 + m2
    if start == end:
        return None
    return (start, end)


_NIGHT_QUIET = parse_night_quiet(globals().get("NIGHT_QUIET_RAW", ""))


def in_night_quiet(now=None):
    """现在是不是她「在睡觉」的时段（默认 01:30-07:00，跨零点也认）。"""
    win = _NIGHT_QUIET
    if not win:
        return False
    d = now or time.localtime()
    minutes = d.tm_hour * 60 + d.tm_min
    start, end = win
    if start <= end:
        return start <= minutes < end
    return minutes >= start or minutes < end


def is_master_username(username):
    """这个会话是不是主人本人（按 wxid 精确比，不按昵称猜）。"""
    if not MASTER_WXID:
        return False
    u = str(username or "").strip()
    return bool(u) and u == str(MASTER_WXID).strip()


BOOT_LOG = os.path.join(ROOT, "data", "bridge-boot.log")


def boot(msg):
    """启动诊断：只写文件，不依赖控制台（控制台被选中时 print 会卡住）"""
    try:
        os.makedirs(os.path.dirname(BOOT_LOG), exist_ok=True)
        with open(BOOT_LOG, "a", encoding="utf-8") as f:
            f.write("%s [pid %s] %s\n" % (time.strftime("%H:%M:%S"), os.getpid(), msg))
    except Exception:
        pass


boot("脚本开始执行")


def log(*args):
    line = time.strftime("[%H:%M:%S] ") + " ".join(str(a) for a in args)
    # 先写文件，再打印：这样即使控制台卡住，日志也不会丢
    try:
        os.makedirs(os.path.dirname(LOG_FILE), exist_ok=True)
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass
    try:
        print(line, flush=True)
    except Exception:
        pass


def rotate_log_if_needed(path, max_bytes=8 * 1024 * 1024):
    """启动时把超过 8MB 的日志留一份 .1，别让它无限长。

    桥接日志只追加不轮转：这份从 3.2.0 起就没清过，一天几千行，
    真出事时想找「今天早上那两行」要滚半天。只在启动时做一次，
    不碰正在写的句柄，也不影响 supervisor 那边的日志。
    """
    try:
        if not os.path.exists(path):
            return
        if os.path.getsize(path) <= max_bytes:
            return
        backup = path + ".1"
        try:
            os.remove(backup)
        except OSError:
            pass
        os.replace(path, backup)
    except Exception:
        pass


_LIB_LOG_SEEN = {}
_LIB_LOG_MUTED = {}


class _LibLogShim(logging.Handler):
    """把 wechatauto 库自己的 WARNING/ERROR 转发进桥接日志。

    库的日志默认只走 stderr（控制台），桥接日志里一个字都看不到。
    最典型的盲区：点击落点被别的窗口压住时，库只发一条
    「落点窗口不属于微信…已跳过这次投递」的 warning，然后静默吞掉这次点击——
    表现就是「语音按钮点了没反应」，日志却一片空白，根本没法查。

    为什么要节流：库有几条已知的「降级路径」warning 会成串刷 ——
    「会话列表：主窗里找不到 session_list 锚点」一天 2374 条、
    「热激活 UIA 失败：1 个候选均未使 mmui 树物化」每天上百条。
    它们不代表这次发送失败（桥接接着会走键盘/UIA 兜底），
    但会把真正有用的两行淹掉（实测日志 5 万行里一半是这些）。
    同一条文案 5 分钟内只留一条，并在下一条上标「已省略 N 条」，诊断价值不丢。
    """

    def emit(self, record):
        try:
            msg = record.getMessage()
            key = (record.levelname, msg[:60])
            now = time.time()
            last = _LIB_LOG_SEEN.get(key, 0.0)
            muted = _LIB_LOG_MUTED.get(key, 0)
            if now - last < 300:
                _LIB_LOG_MUTED[key] = muted + 1
                return
            _LIB_LOG_SEEN[key] = now
            _LIB_LOG_MUTED[key] = 0
            tail = ("（过去 5 分钟同类 %d 条已省略）" % muted) if muted else ""
            log("[库] %s %s%s" % (record.levelname, msg, tail))
        except Exception:
            pass


def install_lib_log_shim():
    """在 import wechatauto 之后调用（它初始化时会清空 root handlers）。"""
    try:
        root = logging.getLogger()
        for h in root.handlers:
            if isinstance(h, _LibLogShim):
                return
        root.addHandler(_LibLogShim(level=logging.WARNING))
    except Exception as e:                # noqa: BLE001
        log("接库日志失败（不影响发送）：", repr(e))


_win_problem_ts = {}


def log_window_problem(where, err):
    """窗口操作失败两分钟内只报一次。

    挪不动/置顶不了窗口不该让整条发送失败（UIA 还能把字打进去），
    更不该让看门狗以为“发送卡住”把桥接反复重启——那会一直弹「拒绝访问」。
    """
    now = time.time()
    if now - _win_problem_ts.get(where, 0) < 120:
        return
    _win_problem_ts[where] = now
    log(where + "：", repr(err))


def read_config():
    cfg = {}
    if os.path.exists(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8-sig") as f:
                cfg = json.load(f)
        except Exception as e:
            log("读取 config.json 失败：", e)
    return cfg


def live_cfg():
    """每轮重读一次 config.json：网页上改的设置 1 分钟内生效，不用重启桥接。

    为什么不再用启动时读死的 SHARE_ENABLED / CARE_ENABLED / MOMENTS_ENABLED：
    网页「保存」只改了 config.json，桥接进程里那份还是启动时的旧值 ——
    用户看到「已保存」，实际什么都不发生。
    2026-11-21 实测：朋友圈在网页上开了之后一直不发，根因就是这一下
    （桥接 11:42 启动时 enabled=false，11:51 网页才改成 true，桥接永远看不到）。
    每次循环读一个小 JSON 开销可以忽略；读失败就当「维持原状」，别让保存失败拖垮发送。
    """
    try:
        return read_config() or {}
    except Exception:
        return {}


def build_bot_url(cfg):
    port = (cfg.get("server") or {}).get("port", 8787)
    return os.environ.get("WHALE_BOT_URL", "http://127.0.0.1:%s/webhook/wechat" % port)


def act_headers():
    """动作队列接口（/api/act/take、/api/act/done）的身份头。

    2026-11-25 服务端给这两个接口加了鉴权（审计发现 1/2/H-03：以前本机任意
    进程都能抢任务、伪造「完成」回执虚增加好友计数）。桥接必须带
    X-Whale-Bridge: 1 + X-Whale-Token: <data/api-token 里那串>，否则一律 403，
    表现就是「网页点拍一拍/加好友/发朋友圈全都没反应」。

    token 每轮现读（文件很小），这样服务端重新生成 token 后不用重启桥接。
    读不到就只带 X-Whale-Bridge —— 服务端对回环直连还留着兼容窗口。
    """
    headers = {"X-Whale-Bridge": "1"}
    try:
        with open(os.path.join(ROOT, "data", "api-token"), "r", encoding="utf-8") as f:
            token = (f.read() or "").strip()
        if token:
            headers["X-Whale-Token"] = token
    except Exception:
        pass
    return headers


def ensure_ffmpeg_env():
    """微信 4.x 的普通图片是 HEVC(wxgf) 容器，要 ffmpeg 才能转成 jpg。

    media 库用 shutil.which("ffmpeg") 找，很多机器装了 ffmpeg 但没加进 PATH，
    结果图片一直转不出来、看图全是「图片输入格式/解析错误」。
    这里先自己找一遍常见位置，找到就塞进 PATH。
    """
    import shutil
    if shutil.which("ffmpeg"):
        return True
    cands = [
        os.path.join(ROOT, "runtime", "ffmpeg", "bin"),
        os.path.join(ROOT, "tools", "ffmpeg", "bin"),
        r"C:\ffmpeg\bin", r"D:\ffmpeg\bin", r"E:\ffmpeg\bin", r"F:\ffmpeg\bin",
        os.path.expanduser(r"~\ffmpeg\bin"),
        os.path.expandvars(r"%LOCALAPPDATA%\Programs\ffmpeg\bin"),
        r"C:\Program Files\ffmpeg\bin", r"D:\Program Files\ffmpeg\bin",
    ]
    for d in cands:
        exe = os.path.join(d, "ffmpeg.exe")
        if os.path.isfile(exe):
            os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")
            log("找到 ffmpeg：", exe, "（微信图片是 wxgf/HEVC，靠它转 jpg）")
            return True
    log("[!] 没找到 ffmpeg：微信 4.x 的图片多是 wxgf/HEVC，没有它就看不了图。")
    log("    装一个（解压到 C:\\ffmpeg 即可）或把 ffmpeg.exe 放进 runtime\\ffmpeg\\bin")
    return False


# —— 微信窗口健康检查：掉登录 / 弹出「安全访问·环境异常」验证的通用闸门 ——————
# 掉登录时微信主窗会缩成 300×390 左右的小方块（登录正常时至少 864×608），
# 弹安全验证时主窗也会变形/被验证窗盖住。
#
# 为什么必须在这几处入口拦：窗口不正常时 with_window_on_top 会把那个验证窗口
# 拉到前台并置顶，然后代码继续往弹窗里粘贴会话名、按回车 —— 这是很高风险的动作
# （等于对验证流程乱打字），而日志只会写一句「UIA 发送未成功」，
# 把风控伪装成 UIA 故障，人根本看不出发生了什么。
#
# 判断结果只有三种：
#   True  = 窗口尺寸正常（或者读不到信息 —— 读不到就不该误拦，宁可放过）
#   False = 明显异常（掉登录/验证弹窗），这一轮不要有任何写动作
#
# 主窗句柄的挑选逻辑（find_weixin_hwnd 的打分）在 main() 里，是个闭包，
# 模块级函数拿不到；这里留一个注册位，main() 里定义完就填进来。
# 必须复用那一套打分：微信的托盘提示窗比主窗还大（1320×900 > 896×776），
# 自己随便枚举会把托盘窗当主窗，于是这个判断永远为 True（等于没有）。
_WIN_PROBE = {"hwnd_fn": None, "why": ""}

# 掉登录时主窗会缩成 ~300×390，而正常微信窗最窄也在 800 往上。
# 门槛取 700×500：既能挡住 300×390 那种残窗，又不会在小屏机器上误杀 ——
# normalize_window 的目标宽是 min(1320, 屏宽-160)，1024 宽的屏只有 864，
# 原来写死 900 的话这台机器会一条消息都发不出去。
MIN_WIN_W = 700
MIN_WIN_H = 500


def wx_window_healthy():
    """微信主窗尺寸正常返回 True；明显异常（掉登录/弹安全验证）返回 False。

    读不到窗口信息时返回 True —— 不能因为「读不到」就把所有发送都停掉。
    原因会记在 _WIN_PROBE["why"] 里，供调用方写日志时说明到底是怎么了。
    """
    _WIN_PROBE["why"] = ""
    try:
        fn = _WIN_PROBE.get("hwnd_fn")
        if not fn:
            return True
        hwnd = fn() or 0
        if not hwnd:
            return True
        import win32gui as _wg
        # 最小化 / 收在托盘：主窗会缩成 160x28 这种尺寸，看起来像「掉登录残窗」，
        # 但它是**可恢复**的——发送前 with_window_on_top 会 ShowWindow/ SW_RESTORE 把它拉出来。
        # 以前这里直接判死，结果「微信最小化时图片永远发不出去」（文字能发，因为文字不查这个）。
        try:
            if _wg.IsIconic(hwnd) or not _wg.IsWindowVisible(hwnd):
                # 2026-11-27：最小化（IsIconic）也要走「可恢复」这条路 —— 以前只判
                # IsWindowVisible，而最小化的窗口 Visible 仍是 True，于是既不判死
                # 也不还原，后面的 UIA 调用直接假死 150 秒（用户报「图片生成失败」）。
                _WIN_PROBE["why"] = "微信窗口最小化/在托盘，发送前会自动拉出来"
                return True
        except Exception:
            pass
        r = _wg.GetWindowRect(hwnd)
        w, h = r[2] - r[0], r[3] - r[1]
        # 残窗（掉登录/验证弹窗）在这个尺寸下根本没有正常的会话列表和输入框，
        # 后面所有像素定位和点击都是白算，甚至点到验证弹窗上。
        if 0 < w < MIN_WIN_W or 0 < h < MIN_WIN_H:
            _WIN_PROBE["why"] = "主窗只剩 %dx%d（正常应 ≥ %dx%d）" % (w, h, MIN_WIN_W, MIN_WIN_H)
            return False
        return True
    except Exception:                     # noqa: BLE001
        return True


# 窗口异常时三个入口都会早退，每条消息都打一遍日志会把真正要看的东西刷没。
# 只在「刚从正常变成异常」和「恢复正常后又一次异常」时打一次，中间每 10 分钟补一句。
_WX_GATE_LOG = {"last_ts": 0.0}


def wx_gate_skip_log(where=""):
    """窗口不正常导致的这一轮跳过：节流打日志，5 分钟内只喊一次。"""
    import time as _t
    now = _t.time()
    if now - float(_WX_GATE_LOG.get("last_ts") or 0) < 300:
        return
    _WX_GATE_LOG["last_ts"] = now
    why = str(_WIN_PROBE.get("why") or "")
    log("[!] 微信窗口状态异常（可能掉登录或被弹安全验证），这一轮不发，等窗口恢复正常%s%s"
        % (("：" + why) if why else "", ("（%s）" % where) if where else ""))


def main():
    rotate_log_if_needed(LOG_FILE)
    boot("进入 main()")
    ensure_ffmpeg_env()
    # 微信的 Qt accessibility 只在「纯英文路径」下能热激活成功；路径里带中文时，
    # UIA 认不出主窗（ensure_window 超时 37s），之后每次发送都退到 OCR 并报
    # error(5, 'SetWindowPos', '拒绝访问')，日志刷屏、消息发不出去。
    if any(ord(ch) > 127 for ch in ROOT):
        log("[!] 路径里有中文/非英文字符：", ROOT)
        log("    微信 UI 自动化在这种路径下会失败（发送一直报「拒绝访问」）。")
        log("    请把整个文件夹移到纯英文路径再启动，例如 D:\\whale-girl-3.0")
    # 单实例锁：多个桥接连同一份微信数据库会导致同一条消息被回好几遍
    # （下面这些只读 / 只合成的自检不碰微信，允许和正在跑的桥接共存）
    _lock_sock = None

    def _early_arg(flag, default=""):
        if flag in sys.argv:
            i = sys.argv.index(flag)
            if i + 1 < len(sys.argv):
                return str(sys.argv[i + 1])
        return default

    if "--list-audio" in sys.argv:
        return _audio_report()
    # 换合成引擎只影响本次进程，不写回 config.json（自检常用）
    if "--tts-engine" in sys.argv:
        _want_engine = _early_arg("--tts-engine", "").strip().lower()
        if _want_engine:
            globals()["TTS_ENGINE"] = _want_engine
            log("语音合成引擎临时改成：", _want_engine)
    if "--list-tts" in sys.argv:
        return tts_report()
    if "--test-tts" in sys.argv:
        _say = _early_arg("--test-tts", "")
        _style = _early_arg("--style", "")
        _voice = _early_arg("--voice", "")
        if not _say:
            log('--test-tts 后面要跟一句话，比如 --test-tts "主人晚安" --style 撒娇 --voice Cherry')
            return 2
        # 2026-11-26 复查修复（R3 C49/P1）：网页试听会把三个滑杆一起传下来，
        # 以前这里完全不认，试听永远是配置文件里那套变调。现在临时套用（只影响本次进程）。
        _pitch_arg = _early_arg("--pitch", "")
        _speed_arg = _early_arg("--speed", "")
        _volume_arg = _early_arg("--volume", "")
        if str(_pitch_arg).strip() != "":
            globals()["TTS_PITCH"] = _as_float(_pitch_arg, TTS_PITCH)
        if str(_speed_arg).strip() != "":
            globals()["TTS_SPEED"] = _as_float(_speed_arg, TTS_SPEED)
        if str(_volume_arg).strip() != "":
            globals()["TTS_VOLUME"] = _as_float(_volume_arg, TTS_VOLUME)
        _picked = pick_voice(_voice or None, _style)
        _filt = _style_filter(tts_style_of(_style) or _style) or "（不变调）"
        log("试听：音色=%s 语气=%s 滤镜=%s 微调 pitch=%+.1f speed=%.2fx volume=%.2fx" % (
            _picked, _style or "无", _filt, TTS_PITCH, TTS_SPEED, TTS_VOLUME))
        try:
            _wav = tts_synth(_say, voice=_picked, style=_style)
        except Exception as e:                # noqa: BLE001
            log("合成失败：", repr(e))
            return 1
        # 明确告诉服务端「实际用的是哪个引擎」，降级时网页才说得清
        log("合成成功：%s（%d KB）" % (_wav, os.path.getsize(_wav) // 1024))
        log("合成引擎：%s" % (_TTS_LAST_ENGINE["label"] or "未知"))
        if "--play" in sys.argv:
            try:
                import winsound
                log("播放一下（Ctrl+C 可中断）…")
                winsound.PlaySound(_wav, winsound.SND_FILENAME)
            except Exception as e:            # noqa: BLE001
                log("播放失败（音频还在，可以自己点开听）：", repr(e))
        else:
            log("想直接听就加 --play（或自己打开这个 wav）")
        return 0
    # 手动动作自检（--act-poke / --act-moments / --act-list-friends …）是一次性的
    # 单个动作，主人从命令行点一下就要能看到结果；被单实例锁拦住就永远测不了。
    # 跑的时候如果正有桥接在监听，两边会抢同一个微信窗口，所以只放行、并提示一句。
    _act_flags = ("--act-poke", "--act-moments", "--act-compose", "--act-list-friends", "--act-accept", "--act-addfriend", "--act-read-moments", "--act-comment", "--test-image")
    _act_only = any(f in sys.argv for f in _act_flags)
    if _act_only:
        boot("手动动作自检模式：跳过单实例锁（同一时刻只有一个进程能操作微信）")
    if _act_only:
        # 手动自检是一次性的单个动作，不需要常驻：干脆不抢锁（锁本来是怕两个
        # 常驻桥接同时连微信库、同一条消息被回好几遍）
        boot("手动动作自检：跳过单实例锁")
    else:
        try:
            import socket as _socket
            _lock_sock = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
            _lock_sock.setsockopt(_socket.SOL_SOCKET, _socket.SO_REUSEADDR, 0)
            _lock_sock.bind(("127.0.0.1", BRIDGE_LOCK_PORT))
            _lock_sock.listen(1)
            boot("单实例锁已获取（端口 %d）" % BRIDGE_LOCK_PORT)
        except OSError as e:
            log("已经有一个桥接在跑了（端口 %d 被占用），本进程退出：%r" % (BRIDGE_LOCK_PORT, e))
            try:
                if _lock_sock:
                    _lock_sock.close()
            except Exception:
                pass
            return 0
        except Exception:
            _lock_sock = None
    try:
        import faulthandler

        # 崩溃现场：原生访问违例（0xC0000005）发生时，faulthandler 会把「崩在哪一行」
        # 的 Python 栈写进 bridge-crash.log —— 这次定位 0xC0000005 全靠事件查看器里
        # 那一个偏移量，有它就能直接指到具体代码行。必须用行缓冲，进程被瞬间干掉时
        # 缓冲里的内容还在。
        try:
            _crash_file = open(os.path.join(ROOT, "data", "bridge-crash.log"),
                               "a", encoding="utf-8", buffering=1)
            faulthandler.enable(file=_crash_file, all_threads=True)
            boot("已开启崩溃堆栈记录（data/bridge-crash.log）")
        except Exception:
            pass
        # 老的「每 40 秒无条件 dump 一次」只在水位排查时有用（平时只会把
        # bridge-hang.log 撑大，而且它 dump 的是「当时没事」的栈，容易误导）。
        try:
            if os.environ.get("WHALE_HANGDUMP") == "1":
                _hang_file = open(os.path.join(ROOT, "data", "bridge-hang.log"), "a", encoding="utf-8")
                faulthandler.dump_traceback_later(40, repeat=True, file=_hang_file)
                boot("已开启卡死堆栈转储（40s，WHALE_HANGDUMP=1）")
        except Exception:
            pass

        boot("开始 import requests")
        import requests

        boot("开始 import wechatauto（可能较慢，10~20 秒）")
        from wechatauto import MediaDownloader, WeChatDB, WeChatGUI
        from wechatauto.db import Listener
        install_lib_log_shim()      # 库里被判掉的点击/降级告警，现在能在日志里看见

        # 发送节奏档位：natural（默认）/ fast / calm / off。
        # 2026-11-15：光换档位不够 —— natural 的写动作间隔 2.5~6 秒、每 120 秒最多 6 次，
        # 群里一热闹就撞上限，第 7 个动作要冷却 30~75 秒，用户看到的是「她半天不回」。
        # 现在档位照旧可切，但间隔/突发/冷却按 config 覆盖成更松弛的一组（见 WRITE_GAP 等）。
        _rhythm_profile = str(globals().get("RHYTHM_PROFILE", "") or "").strip().lower()
        if _rhythm_profile:
            try:
                from wechatauto import rhythm as _rhythm
                _applied = _rhythm.set_profile(_rhythm_profile)
                # 覆盖写动作节奏：档位只决定「光标怎么动」，间隔按这里的值来。
                # 下限固定 1.0（nap 只加长不缩短），所以 off 档仍是最快的。
                _applied = _rhythm.configure(
                    gap=(WRITE_GAP, WRITE_GAP * 2.2),
                    burst=WRITE_BURST,
                    cooloff=(WRITE_COOLOFF * 0.6, WRITE_COOLOFF * 1.4),
                )
                log("发送节奏档位：%s（写动作间隔 %.1f~%.1f 秒，每 %d 次冷却 %.0f~%.0f 秒）"
                    % (_applied.name, WRITE_GAP, WRITE_GAP * 2.2, WRITE_BURST,
                       WRITE_COOLOFF * 0.6, WRITE_COOLOFF * 1.4))
            except Exception as _rhythm_err:            # noqa: BLE001
                log("[!] 节奏档位 %s 没设上，按库默认 natural 跑：%r"
                    % (_rhythm_profile, _rhythm_err))

        # 像真人一点的开关打一行日志，排障时一眼能看出是开着还是关了
        if HUMAN_PACE:
            log("拟人节奏：开（打字 %.0f 毫秒/字，抖动 %d%%，气泡间隔 %.2f±%d%%）"
                % (TYPE_MS_PER_CHAR, int(TYPE_JITTER * 100),
                   BUBBLE_GAP, int(BUBBLE_JITTER * 100)))
        else:
            log("拟人节奏：关（wechat.humanPace=false，按固定间隔发）")

        # 小版本兼容补丁：本机微信上 UIA 控件树其实已经物化，但顶层窗口类名不是
        # mmui::MainWindow，wechatauto 自带的判断会把它当成「没物化」，于是每次
        # 发送都跳过 UIA、掉进会卡死在截屏里的 OCR 兜底。补丁见 uia_compat.py。
        # 包里自带的 Python 开了 safe_path（sys.flags.safe_path=True，sys.path[0]
        # 是 python312.zip 而不是脚本目录），所以同目录的 uia_compat 直接 import 会
        # ModuleNotFoundError。这里显式把 examples 目录塞进 sys.path；再不行就按
        # 文件路径加载（双保险）。
        _here = os.path.dirname(os.path.abspath(__file__))
        if _here not in sys.path:
            sys.path.insert(0, _here)
        # 打开每一步的耗时日志（uia step xxx -> X.XXs），下次卡住能直接看出停在哪步
        os.environ.setdefault("WHALE_STEPLOG", "1")
        boot("应用 uia_compat 补丁")
        try:
            import uia_compat
            boot("uia_compat.apply() = %r" % (uia_compat.apply(),))
        except Exception as _compat_err:
            try:
                import importlib.util as _ilu
                _spec = _ilu.spec_from_file_location(
                    "uia_compat", os.path.join(_here, "uia_compat.py"))
                _mod = _ilu.module_from_spec(_spec)
                sys.modules["uia_compat"] = _mod
                _spec.loader.exec_module(_mod)
                _mod.apply()
                boot("uia_compat 已按文件路径加载并生效")
            except Exception:                # noqa: BLE001
                boot("uia_compat 未生效: %r" % (_compat_err,))

        boot("import 完成")
    except Exception as e:
        boot("导入失败: %r" % (e,))
        log("缺少依赖或导入失败：", e)
        log("请先运行：\"%LOCALAPPDATA%\\Programs\\Python\\Python312\\python.exe\" -m pip install wechatauto-replica requests")
        return 1

    cfg = read_config()
    gw = (cfg.get("gateway") or {}).get("wechat") or {}
    # 2026-11-27：优先读环境变量 / token 文件，避免 webhook 口令明文留在 config.json。
    # 老配置里的 change-me-* 只在服务端轮换窗口内兼容，读到也不再写进日志。
    token = os.environ.get("GATEWAY_WECHAT_TOKEN", "").strip()
    if not token:
        token_ref = str(gw.get("inboundTokenRef", "") or "").strip()
        token_file = ""
        if token_ref.startswith("file:"):
            token_file = token_ref[5:].strip()
        elif token_ref.startswith("${FILE:"):
            token_file = token_ref[7:].rstrip("}").strip()
        if token_file:
            if not os.path.isabs(token_file):
                token_file = os.path.join(ROOT, token_file)
            try:
                with open(token_file, "r", encoding="utf-8") as _tf:
                    token = (_tf.read() or "").strip()
            except Exception:
                token = ""
        # 2026-11-27 修复：服务端首次启动会自己生成 data/secrets/gateway-<平台>.token，
        # 但**不会**把 inboundTokenRef 写回 config.json —— 桥接照 config 找引用永远是空，
        # 退到 change-me-* 又被判弱口令跳过 → token 空 → 所有入站 401「webhook token 校验失败」。
        # 这里补一条默认路径回退：服务端就是这个约定，直接读同一个文件。
        if not token:
            _default_token_file = os.path.join(ROOT, "data", "secrets", "gateway-wechat.token")
            try:
                with open(_default_token_file, "r", encoding="utf-8") as _tf:
                    token = (_tf.read() or "").strip()
                if token:
                    log("webhook token：按默认约定从 data/secrets/gateway-wechat.token 读到")
            except Exception:
                token = ""
    if not token:
        legacy_token = str(gw.get("inboundToken", "") or "").strip()
        if not legacy_token.lower().startswith("change-me"):
            token = legacy_token
    bot_url = build_bot_url(cfg)
    aliases = ((cfg.get("persona") or {}).get("aliases") or []) + [
        ((cfg.get("persona") or {}).get("name") or "鲸鲸")
    ]

    log("连接微信 4.x 数据库（只读）…")
    # token 一定要读到：读不到就是「她不理人」最隐蔽的原因（服务端会直接 401）
    if token:
        log("webhook token：已读取（****%s）" % token[-4:])
    else:
        log("⚠️ webhook token 是空的！检查 gateway.wechat.inboundTokenRef 指向的 data/secrets/gateway-wechat.token 或环境变量 GATEWAY_WECHAT_TOKEN")
    db = WeChatDB()
    _media_box = {"downloader": None}

    def _get_media():
        """按需创建媒体下载器；图片和表情识别共用一个实例。"""
        if _media_box["downloader"] is None:
            save_dir = os.path.join(ROOT, "data", "media-cache")
            os.makedirs(save_dir, exist_ok=True)
            _media_box["downloader"] = MediaDownloader(db, save_dir=save_dir)
        return _media_box["downloader"]

    me = db.wxid
    try:
        info = db.get_self_info() or {}
        log("当前登录账号：", info.get("nick_name") or info.get("remark") or me)
    except Exception:
        log("当前登录账号 wxid：", me)
    log("数据库目录：", db.db_dir)

    sessions = {}
    try:
        for s in db.get_sessions(limit=800):
            sessions[s["username"]] = s
    except Exception as e:
        log("读取会话列表失败：", e)

    name_cache = {}

    def display_name(username):
        if username in name_cache:
            return name_cache[username]
        name = ""
        try:
            if username.endswith("@chatroom"):
                name = db.group_id_to_name(username) or ""
                if not name:
                    s = sessions.get(username) or {}
                    name = s.get("last_sender") or ""
            else:
                name = db.get_nickname(username) or ""
        except Exception:
            name = ""
        name = name or username
        # 群名查不到时 db.group_id_to_name 会回退成 username 本身（xxx@chatroom），
        # 拿这串去微信搜索框里搜「49573521571@chatroom」永远搜不到 ——
        # 结果就是「打开的是「Deepseek」，不是要发的「49573521571@chatroom」」，
        # UIA 白失败两轮（每轮十几秒）、键盘通道再失败一次，最后整条消息丢掉。
        # 这种情况按 aliases_for 的思路用成员名拼一个能搜到的名字。
        if str(name).endswith("@chatroom") or _GARBAGE_NAME_RE.search(str(name) or ""):
            # 微信里没起名的群，会话列表那一行显示的是「成员名用、连起来」
            # （日志实证：「南梁结局是北朝、冉某、echo、应意然、*死李俊一、L.、
            #   你从未离去、KSLVDurin」）。按这个拼出来才能和列表行对上；
            # 只取第一个成员名是搜不到的。
            alt = ""
            if str(username).endswith("@chatroom"):
                try:
                    nicks = []
                    for m in (db.get_group_members(username) or []):
                        if m.get("username") == me:
                            continue
                        nm = (m.get("remark") or "").strip() or (m.get("nick_name") or "").strip()
                        if nm and not _GARBAGE_NAME_RE.search(nm):
                            nicks.append(nm)
                    if nicks:
                        alt = "、".join(nicks)
                except Exception:
                    alt = ""
            else:
                # 私聊也会读到垃圾名：备注被写成 "wechatu:wxid xxx" 这种时，
                # get_nickname 直接返回备注，而它的昵称其实是好的。原来这里不分
                # 群聊私聊一律去拼成员名，私聊拿不到成员列表 → alt 为空 →
                # 垃圾名原样留下（实测日志里出现过「主动搭话 → wechatu:wxid ...」，
                # 然后拿这串去搜索框里搜，必然搜不到，白等两轮 20 秒）。
                # 私聊改走 contact.db 的 备注→昵称→微信号 逐个挑干净的。
                try:
                    alt = resolve_contact_name(db, username) or ""
                except Exception:
                    alt = ""
            if alt:
                name = alt
        name_cache[username] = name
        return name

    alias_cache = {}
    # 上次把这个会话切到哪一行名字（微信里没命名的群，行名是成员名）
    open_cache = {}

    def aliases_for(username, shown=""):
        """会话列表里那一行可能叫什么（微信里没命名的群，显示的是成员名）。

        实测：群 45063658812@chatroom 在数据库里 nick_name 是空的，会话列表里显示
        「宇火之于、云白『世一区』」—— 按群名/open_chat 都匹配不上，所以这里把
        「成员名用、连起来」也当候选名。
        """
        key = (username or "", shown or "")
        if key in alias_cache:
            return alias_cache[key]
        out = []
        if shown and shown != username and not str(shown).endswith("@chatroom"):
            out.append(shown)
        if username and str(username).endswith("@chatroom"):
            try:
                nm = db.group_id_to_name(username) or ""
            except Exception:
                nm = ""
            if nm and nm != username:
                out.append(nm)
            try:
                nicks = []
                for m in (db.get_group_members(username) or []):
                    if m.get("username") == me:
                        continue
                    n = (m.get("remark") or "").strip() or (m.get("nick_name") or "").strip()
                    if n:
                        nicks.append(n)
                if nicks:
                    out.append("、".join(nicks))
            except Exception:
                pass
        if not out:
            out.append(shown or username)
        out = [x for x in dict.fromkeys(out) if x]
        alias_cache[key] = out
        return out

    def chat_latest_seq(username):
        try:
            rows = db.get_messages(username, limit=1)
            return rows[0].get("sort_seq") or 0 if rows else 0
        except Exception:
            return 0

    gui = None
    gui_lock = threading.Lock()
    send_lock = threading.Lock()

    # ── 动作闸门：发朋友圈 / 加好友 / 同意申请 进行中，聊天只收不回 ──
    # 原因有两个：
    #   1) 这些动作要独占微信窗口（发现页、通讯录、发表面板），回复插进去会把
    #      动作顶掉 —— 实测就是「第 1~4 次打开『眭儒恩』没成功」那一串失败。
    #   2) 动作做到一半突然往别人聊天里发一句，看着就像人格分裂。
    # 处理方式是「消息照常交给服务端」（历史 / 记忆 / 人物档案都照记），
    # 只是把「写出去」这一步跳过 —— 也就是只收不回。
    _action_busy = {"n": 0}
    _action_guard = threading.Lock()

    def action_busy():
        with _action_guard:
            return _action_busy["n"] > 0

    def action_enter():
        with _action_guard:
            _action_busy["n"] += 1

    def action_leave():
        with _action_guard:
            _action_busy["n"] = max(0, _action_busy["n"] - 1)

    # ══════════════════════════════════════════════════════════════════════
    # 单线程 UI 公寓（COM / UIA 只能在一个线程里用）—— 0xC0000005 的根治
    # ══════════════════════════════════════════════════════════════════════
    # 症状：桥接跑几分钟到几十分钟就整个进程消失，退出码 -1073741819
    # （0xC0000005），事件查看器里错误模块是 python312.dll，偏移几乎每次一样
    # （0x27e990）。Python 层一个异常都没有，supervisor 只能反复重拉。
    #
    # 根因：uiautomation 的官方文档写得很直白 ——「不能把在一个线程里创建的
    # Control / Pattern 拿到另一个线程里用」。它的 _AutomationClient 是进程级
    # 单例，IUIAutomation 指针创建在「第一个碰到它的线程」的 COM 单间公寓里。
    # 本进程却有四个线程在碰同一个引擎：
    #   ① warmup 线程：建 WeChatGUI + 首次 _get_uia()（公寓就定在这里）
    #   ② 收消息线程：发文字/表情包/语音，_get_uia() 拿到的是 ① 的指针
    #   ③ 心跳线程：每 20 秒 _get_uia() → is_materialized() 走 UIA 树
    #   ④ _timebox：每次开一个临时线程跑 gui.send_image/open_chat
    # 跨公寓使用同一个接口指针 = 引用计数在错误的公寓里减，堆被写坏，
    # 最后在 python312.dll 里访问违例。④ 尤其致命：它连 CoInitializeEx 都没调。
    #
    # 修法：只留一个 UI 线程，所有摸 COM/UIA/窗口/鼠标/截屏的活都投给它串行执行，
    # 每个入口用 ui_call(..., timeout=) 包一层。这样既不再跨公寓，也顺手解决了
    # 「两个线程同时遍历 UIA 树 → 互相假死 12 秒」的老问题。
    UI_THREAD = {"th": None}
    _UI_Q = queue.Queue()
    # 卡死记录：谁、从什么时候开始。看门狗据此决定要不要整进程重启。
    UI_STUCK = {"since": 0.0, "label": ""}
    # 发送/附件类操作的总超时（秒）。超时只影响这一条消息，不杀进程。
    #
    # 2026-11-14 收紧文字发送：原来是 120 秒。实测发送耗时中位数 3.5s、
    # P90 10.7s，而卡到 20 秒以上的样本（71 条）最后全部是「发送最终失败」——
    # 也就是说超过 20 秒基本等于这一条已经废了，继续等只是在占着 send_lock
    # 和这个会话的队列，后面的消息全被堵住（用户感知就是「整卡住」）。
    # 正常路径最快一次 UIA 约 2 秒，给到 45 秒足够覆盖偶发的慢会话。
    UI_TIMEOUT_TEXT = 45.0
    # 附件保持宽松：语音条是按真实时长录的（tts.maxChars 默认 60 字 ≈ 40~60 秒），
    # 一刀切收紧会把正常的语音条也砍掉。
    UI_TIMEOUT_ATTACH = 150.0
    UI_TIMEOUT_SHORT = 20.0
    # 2026-12-13：动作（发朋友圈/加好友/同意申请）进行中，聊天回复最多等多久再发。
    # 正常动作十几秒就完了；300 秒只作兜底（动作链路最坏 compose 180 + publish 180）。
    # 等待在专用延迟线程 _deferred_worker 里做，不占 executor 的 worker。
    # 超时就照常按正常 UI 链路发送并记一条真实日志；不承诺「绝不丢消息」——
    # UITimeout（45s）仍可能让某条发送静默失败，ui_call 会记日志。
    # 旧逻辑「只收不回」直接丢弃已被废弃。
    ACTION_REPLY_WAIT_MAX = 300.0
    # 长按录音期间暂存的窗口扩展样式 / 是否还按着（退出兜底要松）
    _WX_MOUSE = {}

    def release_mouse_stuck(*_a):
        """兜底：不管怎么退出，都把鼠标左键松开一次。

        2026-11-01 真出过一次「整个桌面像卡死」：桥接正按着鼠标（录音/点击），进程被
        强行结束，`finally` 没跑到，左键一直处于按下状态，用户点哪都没反应。
        退出前无条件补一次 LEFTUP（正常情况下是空操作），再顺手清掉可能残留的录制态。
        """
        try:
            import ctypes as _ct
            _ct.windll.user32.mouse_event(0x0004, 0, 0, 0, 0)   # LEFTUP
            _ct.windll.user32.keybd_event(0x1B, 0, 0, 0)
            _ct.windll.user32.keybd_event(0x1B, 0, 2, 0)
        except Exception:
            pass

    try:
        import atexit as _atexit
        import signal as _signal
        _atexit.register(release_mouse_stuck)

        def _on_term(_sig, _frm):
            release_mouse_stuck()
            os._exit(0)
        for _sig_name in ("SIGTERM", "SIGINT", "SIGBREAK"):
            _sig = getattr(_signal, _sig_name, None)
            if _sig is not None:
                try:
                    _signal.signal(_sig, _on_term)
                except Exception:
                    pass
    except Exception:
        pass

    class UITimeout(RuntimeError):
        """UI 线程超过约定时间没把活干完（多半是 UIA 假死）。"""

    def on_ui_thread():
        return threading.current_thread() is UI_THREAD.get("th")

    def _ui_loop():
        """UI 线程本体：先把 COM 初始化在这个线程，然后一条一条干活。"""
        try:
            import uiautomation as _auto
            _auto.InitializeUIAutomationInCurrentThread()
        except Exception as e:                 # noqa: BLE001
            log("[!] UI 线程初始化 COM 失败（UIA 可能不可用）：", repr(e))
        while True:
            job = _UI_Q.get()
            if job is None:
                break
            fn, box, done = job
            try:
                box["r"] = fn()
            except BaseException as e:         # noqa: BLE001  任务里的异常原样带回调用方
                box["e"] = e
            finally:
                done.set()

    _UI_START_LOCK = threading.Lock()

    def start_ui_thread():
        # 加锁：自检模式下可能有两个线程同时第一次调 ui_call，别一不小心起两个 UI 线程
        with _UI_START_LOCK:
            if UI_THREAD.get("th") is not None and UI_THREAD["th"].is_alive():
                return
            th = threading.Thread(target=_ui_loop, name="whale-ui", daemon=True)
            th.start()
            UI_THREAD["th"] = th

    def ui_call(fn, timeout=None, label=""):
        """把一段会碰 COM/UIA/窗口的代码放到 UI 线程里执行并等结果。

        已经在 UI 线程里就直接执行（嵌套调用不会自己把自己堵死）。
        超时抛 UITimeout：调用方放弃这一条消息即可，进程继续活着。
        """
        if on_ui_thread():
            return fn()
        th = UI_THREAD.get("th")
        if th is None or not th.is_alive():
            # 自检模式（--test-voice / --test-sticker）以前没提前起线程。
            # 这里必须懒启动再投递，绝不能「直接在当前线程执行」—— 那样又会变成
            # 「谁先摸 COM 谁定公寓」，等于把这个 bug 原样放回来。
            start_ui_thread()
            th = UI_THREAD.get("th")
        if th is None or not th.is_alive():
            return fn()                        # 线程真的起不来，只能就地执行
        to = float(timeout if timeout is not None else UI_TIMEOUT_ATTACH)
        box, done = {}, threading.Event()
        _UI_Q.put((fn, box, done))
        end = time.time() + to
        while not done.is_set():
            if time.time() > end:
                # 只在「还没在卡」时才开始计时。以前每次超时都把 since 重置成「现在」，
                # 连环重试（@ 成员 45s → 发文字 45s → 表情包 150s …）永远凑不满 180 秒的
                # 自杀线，UI 线程一卡就是几十分钟（2026-11-21 19:35~20:48 实测卡了 73 分钟）。
                # since 只由「真正恢复」（下面 done 的分支）清零。
                if not float(UI_STUCK["since"] or 0.0):
                    UI_STUCK.update(since=time.time(), label=label or "UI 操作")
                raise UITimeout("%s 超过 %.0f 秒没返回（UIA 假死？）" % (label or "UI 操作", to))
            done.wait(0.5)
            send_beat()                        # 长录音/长发送期间给看门狗打点
        if UI_STUCK["since"] and done.is_set():
            # 之前排队的那条终于回来了：说明只是慢，不是死了
            if time.time() - UI_STUCK["since"] > 1.0:
                log("UI 线程恢复响应（%s 之前卡了 %.0f 秒）"
                    % (UI_STUCK["label"] or "?", time.time() - UI_STUCK["since"]))
            UI_STUCK.update(since=0.0, label="")
        if "e" in box:
            raise box["e"]
        return box.get("r")

    def wake_weixin_window():
        """把缩在托盘里 / 最小化的微信主窗拉出来（返回 hwnd，失败返回 0）。

        WeChatGUI() 找不到主窗时只会甩一句「未找到微信主窗口」。实测微信点了 ×
        之后窗口还在，只是 IsWindowVisible=False —— 以前这种状态下桥接彻底初始化
        不了，只能等人手动点开微信。这里先 ShowWindow 再重试一次。

        2026-11-27 补：也要处理 **最小化**（IsWindowVisible 仍为 True、IsIconic 为 True，
        rect 退化成 160x28 @(-32000,-32000)）。这种状态下 UIA 会永久阻塞，
        附件发送卡满 150 秒 —— 用户看到的就是「图片生成失败」。
        """
        try:
            import win32gui
            import win32con
            hwnd = find_weixin_hwnd()
            if not hwnd:
                return 0
            iconic = bool(win32gui.IsIconic(hwnd))
            win32gui.ShowWindow(hwnd, win32con.SW_SHOW)
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
            time.sleep(0.6)
            if iconic:
                log("微信是最小化状态（UIA 会假死），已还原主窗口（hwnd=%s）" % hwnd)
            else:
                log("微信缩在托盘里，已把主窗口拉出来（hwnd=%s）" % hwnd)
            return hwnd
        except Exception as e:              # noqa: BLE001
            log("拉出微信主窗失败：", repr(e))
            return 0

    def make_gui():
        """构造 WeChatGUI，并且**强制**把主窗句柄钉死成 find_weixin_hwnd() 的结果。

        为什么必须钉：库里的 WeChatGUI._find_main_window 是「标题/类名/进程名/尺寸」
        打分制，只要有一个标题里带「微信」、尺寸又够大的窗口（典型就是浏览器里
        开着「微信群发…」这种页面），它的得分就能压过真正的微信主窗 —— 于是整套
        坐标都按浏览器窗口的矩形算，点麦克风/发送全落在空处。
        实测踩过：rect 变成 (-7,3,1029,776) 的 Chrome 窗口，日志里连「热激活 UIA
        失败：PID 4804 未找到 Weixin.dll」都是拿浏览器的 pid 去加载微信的 DLL。
        """
        hwnd = find_weixin_hwnd()
        if not hwnd:
            # 一定不要退回到 WeChatGUI(hwnd=None)：那会走库里的打分找窗，
            # 很可能直接把浏览器窗口当成微信（然后把所有坐标算到浏览器上）。
            raise RuntimeError('没找到微信主窗口，请确认微信已登录并在运行')
        g = WeChatGUI(hwnd=hwnd)
        # 复核：库可能仍然给了别的窗口，发现不对就再钉一次
        if int(getattr(g, "main_hwnd", 0) or 0) != int(hwnd):
            log("[!] 微信窗口驱动抓错了窗口（拿到 %s，应该是 %s），强制改回来"
                % (getattr(g, "main_hwnd", 0), hwnd))
            g.main_hwnd = hwnd
            g.render_hwnd = g._find_render_window(hwnd) or hwnd
            g._update_render_rect()
            g.pid = g._get_pid(hwnd)
        _patch_gui_selfheal(g)
        _patch_gui_input_box(g)      # 先统一坐标口径，focus/draft 都依赖它
        _patch_gui_focus_input(g)
        _patch_gui_draft_probe(g)
        return g

    def _patch_gui_selfheal(gui_obj):
        """把 gui.is_alive 换成「句柄没了就自己找主窗」的版本。

        2026-11-22 定位（用户「侨联不发图片了」）：
        ``guia.py:927`` 的 ``is_alive()`` 只有一句 ``IsWindow(self.main_hwnd)``，
        而 ``main_hwnd`` 会被 ``guia.py:1510`` 的 ``use_window(sub)`` 换成
        **搜索打开的独立聊天小窗**。那个小窗关掉以后句柄就废了，于是
        ``ensure_visible()``（``guia.py:1096`` → ``is_alive()``）永远返回 False，
        所有附件发送都报「微信窗口不可见（可能锁屏/会话断开）」——
        可主窗明明好好的（实测 hwnd=3802470 visible=1 1320x900）。
        文字发送不走 is_alive，所以只有图片/表情包/语音文件发不出去。

        只在附件发送前调 ``_restore_main_window`` 是治标：``ensure_chat_open``
        内部会走 ``open_chat()``，侧栏点不到就再 ``use_window(sub)`` 一次，
        把刚拉回来的又换掉。所以这里直接兜住 ``is_alive`` 本身 ——
        句柄失效就地找主窗换回去，让库自己的 ``ensure_visible`` 也能活下去。
        """
        if getattr(gui_obj, "_whale_selfheal", False):
            return
        orig = gui_obj.is_alive

        def is_alive():
            if orig():
                return True
            try:
                main = find_weixin_hwnd()
            except Exception:
                main = 0
            if not main:
                return False
            try:
                if int(getattr(gui_obj, "main_hwnd", 0) or 0) == int(main):
                    return False          # 指着的就是主窗，那就是真没了
                log("[!] 微信操作目标指向的窗口已失效（hwnd=%s），自动拉回主窗 %s"
                    % (getattr(gui_obj, "main_hwnd", 0), main))
                if not gui_obj.use_window(main):
                    return False
            except Exception:
                return False
            return bool(orig())

        try:
            gui_obj.is_alive = is_alive
            gui_obj._whale_selfheal = True
        except Exception:
            pass

    def _uia_input_rect(gui_obj):
        """UIA 控件树里聊天输入框的**真实**矩形（屏幕坐标）；拿不到返回 None。

        2026-11-28 定位（用户第三次报「生成图片发不出去」，这才是真正的病根，
        前两次的「数据库正向确认」「多重试几次」都只是把谎报成功变成了如实报失败，
        图依然一张都没发出去）：

        库的 ``get_input_box()``（guia.py:1676）是靠**像素探针**猜输入框位置的，
        实测本机给出屏幕 (334,722,1352,839)；而 UIA 树里真正的聊天输入框
        ``ClassName=mmui::ChatInputField / AutomationId=chat_input_field``
        矩形是 (368,769,1332,856) —— 上沿差 **47px**、左沿差 **34px**。
        ``focus_input``（guia.py:1759）点的是「box 上沿往下 1/4」，即 y≈742，
        正好落在真实输入框**上方的消息区**里，于是那一下点击根本没把焦点给输入框。

        后果链条：Ctrl+V 什么都没粘上 → 但 ``_input_box_has_color_draft``
        （guia.py:2290 ``scan_y0 = max(100, y0-150)`` 往上多吃 150px 进消息区，
        群头像/历史图全是彩色，实测彩色点 965>30）照样判「草稿已就绪」→
        按回车发了个空 → ``_paste_attachment_and_send`` 无条件 ``return True``
        → 日志「已发照片」，微信里一条都没有。
        文字消息一直正常，因为它走 ``uia.send_text``（UIA 直写，不点像素坐标）。

        探针实测（data/_probe_coord.py）：点像素探针坐标再粘文字 → 输入框仍空；
        点 UIA 真实坐标再粘文字 → ``'UIA坐标测试ABC'``；点 UIA 真实坐标粘
        CF_HDROP 图片 → 出现 ``'\ufffc'`` 图片占位符，粘贴成功。
        """
        try:
            u = gui_obj._get_uia()
            if u is None:
                return None
            e = u._chat_input()
            if e is None:
                return None
            r = e.BoundingRectangle
            if not r or r.right <= r.left or r.bottom <= r.top:
                return None
            if (r.right - r.left) < 200 or (r.bottom - r.top) < 30:
                return None
            return (int(r.left), int(r.top), int(r.right), int(r.bottom))
        except Exception:                    # noqa: BLE001
            return None

    def _patch_gui_focus_input(gui_obj):
        """把 gui.focus_input 换成「优先点 UIA 真实输入框矩形」的版本。

        UIA 拿不到时原样退回库的像素探针实现（OCR 降级路径也能用）。
        这条补丁同时修好图片、表情包、文件、语音文件所有走「粘贴」的发送 ——
        它们全都要先点一下输入框拿焦点，点偏了就集体哑火。
        """
        if getattr(gui_obj, "_whale_focus_uia", False):
            return
        orig = gui_obj.focus_input

        def focus_input(box=None):
            rect = _uia_input_rect(gui_obj)
            if rect:
                left, top, right, bottom = rect
                cx = (left + right) // 2
                # 点靠上沿的文本行（别点到底部工具条），和库里 focus_input 的用意一致
                cy = top + max(8, min(28, (bottom - top) // 4))
                try:
                    gui_obj.wx_click(cx, cy)
                    time.sleep(0.6)
                    return True
                except Exception:            # noqa: BLE001
                    pass
            return orig(box)

        try:
            gui_obj.focus_input = focus_input
            gui_obj._whale_focus_uia = True
        except Exception:                    # noqa: BLE001
            pass

    def _patch_gui_input_box(gui_obj):
        """把 gui.get_input_box 也换成 UIA 真实矩形（转回「渲染相对」坐标）。

        2026-11-28 实测（``data/_probe_calib.py``，**加载 uia_compat 之后**再量）：

            get_input_box(屏幕)  = (432,722,1796,839)
            UIA 真实输入框(屏幕) = (368,769,1332,856)
            偏差 top=47px  left=-64px  bottom=17px
            点 get_input_box 内部 (1114,750) 再粘文字 → 输入框 ''（没焦点）

        uia_compat 自带的「工具栏锚点」算法在微信 4.1.x 上也只修对了宽度，
        上沿仍然偏 47px。只改 ``focus_input`` 够修发送，但 ``_input_box_has_text``
        等还用 ``get_input_box`` 的部分会继续在错框上判断（草稿清没清、文字在不在）。
        所以两个入口统一口径：都以 UIA 控件矩形为准，拿不到才退回原实现。
        """
        if getattr(gui_obj, "_whale_input_box", False):
            return
        orig = gui_obj.get_input_box

        def get_input_box():
            rect = _uia_input_rect(gui_obj)
            if rect:
                left, top, right, bottom = rect
                # UIA 给屏幕坐标，库这边要渲染相对坐标（origin_x/origin_y 是渲染窗左上）
                return (int(left - gui_obj.origin_x), int(top - gui_obj.origin_y),
                        int(right - gui_obj.origin_x), int(bottom - gui_obj.origin_y))
            return orig()

        try:
            gui_obj.get_input_box = get_input_box
            gui_obj._whale_input_box = True
        except Exception:                    # noqa: BLE001
            pass

    def _patch_gui_draft_probe(gui_obj):
        """把 gui._input_box_has_color_draft 换成「只扫输入框内部」的版本。

        库的原版（guia.py:2278）为了不漏掉「拖上来贴着输入框的缩略图」，把扫描区
        上沿设成 ``scan_y0 = max(100, y0 - 150)`` —— 往上多吃 150px 直接进消息区。
        群聊每条消息都有彩色头像、刚发出去的图片也躺在那里，实测空输入框的
        扫描区彩色点 965（严格内部只有 315），阈值 ``colored > 30`` 必然命中 →
        **永远是 True**。于是 ``_paste_attachment_and_send`` 的
        ``for attempt in range(3)`` 每次都在第一次「检测通过」，粘贴失败也照样回车。

        改成严格内部之后，粘贴没成功就会老老实实重试 3 次，而不是骗自己一次就发。

        UIA 拿不到输入框矩形时退回库的 ``box``（像素探针），至少不越过 y0。
        """
        if getattr(gui_obj, "_whale_draft_probe", False):
            return
        orig = gui_obj._input_box_has_color_draft

        def _input_box_has_color_draft(box=None, wait=8.0):
            rect = _uia_input_rect(gui_obj)
            if rect:
                x0, y0, x1, y1 = rect
            else:
                if box is None:
                    try:
                        box = gui_obj.get_input_box()
                    except Exception:        # noqa: BLE001
                        box = None
                if not box:
                    return False
                x0, y0, x1, y1 = box
                x0, y0 = x0 + gui_obj.origin_x, y0 + gui_obj.origin_y
                x1, y1 = x1 + gui_obj.origin_x, y1 + gui_obj.origin_y
            if x1 - x0 < 60 or y1 - y0 < 30:
                return False
            # 严格框内：上沿往下 8px、下沿往上 8px，**绝不**向上多扫进消息区
            screen_rect = (x0 + 10, y0 + 8, x1 - 10, y1 - 8)
            deadline = time.time() + wait
            last_colored = 0
            while time.time() < deadline:
                try:
                    img = gui_obj._grab_screen(screen_rect)
                    px = img.load()
                    colored = 0
                    for yy in range(0, img.size[1], 4):
                        for xx in range(0, img.size[0], 4):
                            r, g, b = px[xx, yy][:3]
                            if abs(r - g) > 20 or abs(g - b) > 20 or abs(r - b) > 20:
                                colored += 1
                    last_colored = colored
                    if colored > 30:
                        return True
                except Exception:            # noqa: BLE001
                    pass
                time.sleep(0.3)
            log("[!] 草稿检测（严格框内）超时，colored=%d —— 这次粘贴没落进输入框"
                % last_colored)
            return False

        try:
            gui_obj._input_box_has_color_draft = _input_box_has_color_draft
            gui_obj._whale_draft_probe = True
        except Exception:                    # noqa: BLE001
            pass

    def ensure_gui():
        """拿 gui（没有就在 UI 线程里造一个）。构造函数会碰窗口和 COM，只能进 UI 线程。"""
        nonlocal gui
        if on_ui_thread():
            if gui is None:
                log("初始化微信窗口驱动…（会抢一下焦点，约 5~10 秒）")
                if not find_weixin_hwnd():
                    log("没找到微信主窗口，先把托盘里的拉出来")
                    wake_weixin_window()
                try:
                    gui = make_gui()
                except RuntimeError:
                    # 微信被最小化到托盘 / 刚启动还没建好窗口：拉出来再来一次
                    if not wake_weixin_window():
                        raise
                    time.sleep(0.8)
                    gui = make_gui()
            return gui
        return ui_call(ensure_gui, timeout=90.0, label="初始化微信驱动")

    def ui_watchdog():
        """UI 线程真的吊死了才整进程重启（supervisor 会马上拉起来）。

        以前 send_watchdog 只看「40 秒没进展」就 os._exit(2)，长语音正在正常录音
        也可能被误杀；现在卡死由 ui_call 的超时 + 这里的兜底判断，阈值放到 3 分钟。
        """
        while True:
            time.sleep(15)
            since = float(UI_STUCK["since"] or 0.0)
            if not since:
                continue
            if time.time() - since < 180:
                continue
            log("[!] UI 线程已经卡死 %.0f 秒（%s），整进程重启一次（消息不会丢，supervisor 会重拉）"
                % (time.time() - since, UI_STUCK["label"] or "?"))
            try:
                sys.stdout.flush()
                sys.stderr.flush()
            except Exception:
                pass
            os._exit(3)
    # 会话名可能重名（两个同昵称好友、两个同名群），而微信的搜索/按名字开会话是按名字找的，
    # 点错一个就会「回复错人」。这里的规矩：不能确认是同一个会话，就不发。
    SKIP_AMBIGUOUS = bool(_wechat.get("skipAmbiguousChat", True))
    VERIFY_SEND = bool(_wechat.get("verifySend", True))
    # 发完回读数据库确认的窗口（秒）。正常时 db 第一次读就命中、窗口大小无关；
    # 只有 db 落盘滞后时才拖满这个窗口。以前硬编码 6 秒，db 一滞后整条回复就多等 6 秒，
    # 现在可配，默认 3 秒（够 db 落盘，又不至于让「发送成功」的耗时被无谓拖长）。
    _vto = _wechat.get("verifyTimeoutSec", 3.0)
    VERIFY_TIMEOUT_SEC = max(1.0, float(_vto) if isinstance(_vto, (int, float)) else 3.0)
    # 键盘通道在 UIA 读不到当前会话时，默认不发（没法确认发给谁，宁可不说）
    ALLOW_UNVERIFIED_KEYBOARD = bool(_wechat.get("allowUnverifiedKeyboard", False))
    dead_chats_until = {}       # username -> 什么时候可以再试（秒）
    dead_logged = set()         # 这一轮冷却已经提示过：一条回复拆成几个气泡时不重复刷屏
    DEAD_TTL = max(60.0, float(_wechat.get("deadChatMinutes", 10)) * 60)
    # 「这个会话本身没了」才值得停很久（被移出群、连续两次查不到）。
    # 「UIA 自己抽风 / 名字一时对不上」跟对方没关系，停 15 分钟等于这段时间
    # 完全不回她 —— 用户感受就是「她怎么不理我了」。
    # 所以抽风只停 45 秒（可配 wechat.deadChatTransientSec）。
    DEAD_TTL_TRANSIENT = max(20.0, min(120.0, float(_wechat.get("deadChatTransientSec", 45))))

    def chat_dead(username):
        until = dead_chats_until.get(username)
        if not until:
            return False
        if time.time() >= until:
            dead_chats_until.pop(username, None)
            dead_logged.discard(username)
            return False
        return True

    def mark_dead(username, reason="", transient=False):
        if not username:
            return
        ttl = DEAD_TTL_TRANSIENT if transient else DEAD_TTL
        # 已经因为真问题被拉黑就别被一次小抽风缩短
        prev = dead_chats_until.get(username, 0.0)
        dead_chats_until[username] = max(prev, time.time() + ttl)
        dead_logged.discard(username)
        log("这个会话先停 %d 秒再试：%s%s"
            % (int(ttl), display_name(username), ("（" + reason + "）") if reason else ""))

    def _member_roster(username):
        """这个群在数据库里的成员名集合（用于识别「没起名的群」）。"""
        try:
            out = set()
            for m in (db.get_group_members(username) or []):
                if m.get("username") == me:
                    continue
                n = (m.get("remark") or "").strip() or (m.get("nick_name") or "").strip()
                if n:
                    out.add(n)
            return out
        except Exception:
            return set()

    def _looks_like_same_group(got, username):
        """got 这一串看起来是不是 username 这个群。

        微信里没起名的群，会话列表那一行显示的是「成员名用、连起来」，
        而这份名单会随成员进出/改名天天变。数据库里查到的名单和当时那行
        永远对不上，于是「目标群其实打开对了」也被判成开错人（实测 54 次，
        每次都白费两轮 UIA + 一次键盘兜底，20~40 秒）。
        这里改成看重合度：两边的成员名有 ≥2 个或 >=50% 相同，就认为是同一个群。
        """
        if not got or not username or not str(username).endswith("@chatroom"):
            return False
        roster = _member_roster(username)
        if len(roster) < 2:
            return False
        parts = [p.strip() for p in str(got).split("、") if p.strip()]
        if len(parts) < 2:
            return False
        same = sum(1 for p in parts if p in roster)
        if same < 2:
            return False
        return same >= 0.5 * min(len(parts), len(roster))

    def title_matches(got, want):
        """打开的会话标题是不是目标。

        微信群标题经常带成员数后缀「群名(5)」，只容忍这一种差异；
        其余任何差异（Deepseek vs Deepseek_4PRO 这种）都当作串台，绝不输入正文。
        """
        if not got or not want:
            return False
        g = str(got).strip()
        w = str(want).strip()
        if g == w:
            return True
        if not g.startswith(w):
            return False
        rest = g[len(w):].strip()
        if rest[:1] in ('(', '（') and rest[-1:] in (')', '）'):
            inner = rest[1:-1].strip()
            if inner.isdigit():
                return True
        return False

    name_seen = {}

    def sessions_by_name(name, ttl=60.0):
        """显示名等于 name 的所有会话 username（用来判断重名）。结果缓存 60 秒。"""
        hit = name_seen.get(name)
        if hit and (time.time() - hit[0]) < ttl:
            return hit[1]
        out = []
        try:
            rows = db.get_sessions(limit=300) or []
        except Exception:
            rows = []
        for s in rows:
            u = str(s.get("username") or "")
            if not u:
                continue
            try:
                if display_name(u) == name:
                    out.append(u)
            except Exception:
                continue
        name_seen[name] = (time.time(), out)
        return out

    def _session_sort_ts(username):
        """直接读 SessionTable.sort_timestamp（微信把会话置顶用的那个字段）。

        为什么要绕开 db.get_sessions()：它只返回 last_timestamp（最后一条**消息**
        的时间），而「刚打开过这个会话」刷新的是 sort_timestamp —— 这两个完全不是
        一回事。2026-11-22 之前 `_keyboard_target_confident` 拿 last_timestamp
        当「刚打开」的证据，于是**只要对方最近发过消息，任何一次搜错都会判成
        「已切到目标会话」**，接着 send_text 往当时真正开着的会话里发 —— 回错人的
        风险，而不只是慢一点。读 sort_timestamp 才是真的「刚被激活」。

        读不到返回 0.0（调用方按「无法确认」处理）。
        """
        uid = str(username or "").strip()
        if not uid:
            return 0.0
        try:
            for rel, path, _ in (getattr(db, "_db_files", None) or []):
                if os.path.basename(path) != "session.db":
                    continue
                conn = db._open(rel)
                try:
                    row = conn.execute(
                        "SELECT sort_timestamp FROM SessionTable "
                        "WHERE username=? LIMIT 1",
                        (uid,),
                    ).fetchone()
                finally:
                    conn.close()
                if row and row[0]:
                    return float(row[0])
                break
        except Exception:
            pass
        return 0.0

    def _keyboard_target_confident(chat_display_name, chat_username=""):
        """UIA 哑了的时候，判断「搜索框刚打开的是不是目标会话」。

        为什么需要它：键盘通道是「UIA 坏了」时才启用的，可它原来又要
        「UIA 读得到当前会话标题」才肯发 —— 实测 409 次进兜底，375 次
        就是这么自杀的（日志：UIA 读不到当前会话，无法确认发给谁）；
        真正因为开错会话才该放弃的只有 8 次。

        判据（全部不依赖 accessibility）：
          ① 该会话的 sort_timestamp 就是刚才 —— 微信打开会话会刷新它。
             **不能用 last_timestamp**：那是「最后一条消息的时间」，对方
             刚发过言就一直满足，等于没验（见 _session_sort_ts 的注释）。
          ② 该会话的 draft 里有内容（刚粘贴过名字/正文，草稿会落库）。
          ③ 或者 wechat.allowUnverifiedKeyboard 明确打开了。

        保守原则不变：一条都不满足就返回 False（不发），绝不猜。
        """
        key = chat_username or ""
        if not key:
            return bool(ALLOW_UNVERIFIED_KEYBOARD)
        # ① 真的刚被激活（sort_timestamp 刷新）才算，给 20 秒窗口：
        #    搜索框→回车→切会话本身要花几秒，窗口太小会一直落空。
        ts = _session_sort_ts(key)
        if ts and (time.time() - ts) < 20.0:
            return True
        try:
            rows = db.get_sessions(limit=300) or []
        except Exception:
            return bool(ALLOW_UNVERIFIED_KEYBOARD)
        hit = None
        for s in rows:
            if str(s.get("username") or "") == key:
                hit = s
                break
        if hit is None:
            # 会话表里根本没有这个 wxid —— 说明刚才搜到的是别的会话，不能发
            return False
        # ② 草稿里有内容（刚粘贴过东西，说明这个会话确实被操作过）
        if str(hit.get("draft") or "").strip():
            return True
        return bool(ALLOW_UNVERIFIED_KEYBOARD)

    def verify_sent_locally(chat_username, chat_display_name, text, seconds=2.0):
        """发完回读数据库：这条到底有没有出现在目标会话里。

        返回值三态，别把「读不到数据库」当成「发错人」：
          True  = 在目标会话里读到了
          False = 数据库能读，但这段文字不在里面（真的可疑：串台了）
          None  = 数据库这几次都没读成功（结论不可用，只记一条日志，不罚会话）
        """
        key = chat_username or chat_display_name
        head = str(text).strip()[:12]
        if not key or not head:
            return True
        deadline = time.time() + seconds
        reads = 0
        while time.time() < deadline:
            try:
                rows = db.get_messages(chat_username or chat_display_name, limit=5) or []
                reads += 1
                for m in rows:
                    if str(m.get("content") or "").strip()[:12] != head:
                        continue
                    # 2026-11-06 改：只比前 12 个字太松了 —— 她连着说「哈哈」两次、
                    # 或者把同一句话又问了一遍，就会把上一条当成「已经发出去了」。
                    # 这里再要：是本人发的、且是刚发出来的（2 分钟内）。
                    sender = str(m.get("sender_username") or "")
                    if sender and me and sender != me:
                        continue
                    try:
                        ct = float(m.get("create_time") or 0)
                    except Exception:
                        ct = 0.0
                    if ct and abs(time.time() - ct) > 120:
                        continue
                    return True
            except Exception:
                pass
            time.sleep(0.25)
        return False if reads else None

    def uia_cur():
        # 所有 COM/UIA/窗口动作都串行进 UI 线程，禁止跨线程（见 ui_call 的注释）
        try:
            return ui_call(lambda: _uia_cur_impl(), timeout=UI_TIMEOUT_SHORT, label='读当前会话')
        except UITimeout as e:
            log("[!] %s" % e)
            return ""

    def _uia_cur_impl():
        """当前会话标题（读不到就返回空串，调用方按「无法确认」处理）。"""
        try:
            u = UIA_CACHE.get("u")
            if u is None:
                with gui_lock:
                    u = gui._get_uia() if gui is not None else None
            if u is None:
                return ""
            return str(u.current_chat() or "")
        except Exception:
            return ""

    fail_streak = {}
    verify_misses = {}          # 发完在目标会话里读不到的次数（连续两次就停这个会话）
    self_wxid = db.wxid
    pending_replies = {}
    # start = 这次发送开始时刻，beat = 最近一次「还在动」的时刻。
    # 看门狗按 beat 判卡死，不按 start —— 否则一条 59 秒的语音条录到 40 秒
    # 就被当成卡死杀掉，正是「虚拟语音发不出去」最隐蔽的一条路径。
    SEND_STATE = {"active": False, "start": 0.0, "beat": 0.0}

    def send_beat():
        """长耗时发送（录音最长 59 秒）中间打个点，告诉看门狗「我还活着」。"""
        SEND_STATE["beat"] = time.time()
    pending_lock = threading.Lock()
    AWAY = {"on": False}
    NOTIFIED = []

    def away_active():
        """主人在微信里发了「我去玩了」→ 写 data/away.json，这里据此静默排队。"""
        try:
            p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "away.json")
            with open(p, "r", encoding="utf-8") as f:
                d = json.load(f)
            return float(d.get("until") or 0) > time.time()
        except Exception:
            return False

    def game_running():
        if not GAME_TOKENS:
            return False
        try:
            import psutil
            for p in psutil.process_iter(["name"]):
                n = (p.info.get("name") or "").lower()
                if any(t in n for t in GAME_TOKENS):
                    return True
        except Exception:
            pass
        return False

    def foreground_is_fullscreen():
        """前台是不是**真全屏**程序（独占全屏游戏）——这时别抢焦点，回复先排队。

        2026-11-06 修：旧判断只看「窗口矩形是否铺满屏幕」，于是任何最大化的
        浏览器/终端都算全屏 —— 实测有 16 条回复被静默排进队列、却对上层报成功，
        只要浏览器一直最大化就永远发不出去。现在要求：
          · 不是浏览器/终端/资源管理器/本程序；
          · 窗口没有标题栏和边框（最大化的普通窗口仍然有 WS_CAPTION）。
        """
        try:
            import win32gui, win32api, win32process, psutil
            h = win32gui.GetForegroundWindow()
            if not h:
                return False
            _, pid = win32process.GetWindowThreadProcessId(h)
            name = psutil.Process(pid).name().lower()
            if name.startswith("weixin"):
                return False
            for token in ("python", "node", "explorer", "cmd", "powershell", "windowsterminal",
                          "conhost", "chrome", "msedge", "firefox", "brave", "opera",
                          "code", "notepad", "sublime", "idea", "pycharm", "wechatdevtools"):
                if token in name:
                    return False
            GWL_STYLE = -16
            WS_CAPTION = 0x00C00000
            WS_THICKFRAME = 0x00040000
            style = win32gui.GetWindowLong(h, GWL_STYLE)
            if style & WS_CAPTION or style & WS_THICKFRAME:
                return False        # 有标题栏/边框 = 只是最大化，不是全屏
            r = win32gui.GetWindowRect(h)
            sw, sh = win32api.GetSystemMetrics(0), win32api.GetSystemMetrics(1)
            return r[0] <= 0 and r[1] <= 0 and r[2] >= sw - 2 and r[3] >= sh - 2
        except Exception:
            return False

    def ui_input_ok():
        """当前能不能真的「点到」微信：远程桌面断开 / 锁屏时不行。

        2026-11-01 实测过：RDP 会话一断开，鼠标和键盘的合成输入会被系统直接
        丢弃 —— 光标能移过去、窗口也在前台，微信就是没反应，日志只能猜
        「窗口没置前」。这里提前判掉，日志说人话。

        2026-11-15 改成**先实测再采信 WTS 状态**：原来只看
        `WTSQuerySessionInformationW(…, 4, …)` 是不是 4（Disconnected），
        结果在「人就在机器前、截屏正常、鼠标能动」的本地会话上它照样回 4，
        于是每次都被判成「收不到点击」，语音条一条都发不出去（实测见日志）。
        WTS 这个状态在多会话/换过登录的机器上不可靠，真话只有一条：
        **合成输入到底有没有生效**。所以先挪一下光标再读回来，挪得动就是能用。
        """
        try:
            import ctypes
            from ctypes import wintypes
            u = ctypes.windll.user32

            class _PT(ctypes.Structure):
                _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

            # —— 实测：SetCursorPos 之后能不能读回新位置 ——
            p0 = _PT()
            if u.GetCursorPos(ctypes.byref(p0)):
                tx, ty = int(p0.x) + 7, int(p0.y) + 5
                u.SetCursorPos(tx, ty)
                ctypes.windll.kernel32.Sleep(25)
                p1 = _PT()
                if u.GetCursorPos(ctypes.byref(p1)):
                    moved = abs(int(p1.x) - tx) <= 2 and abs(int(p1.y) - ty) <= 2
                    # 挪回去，别把用户的鼠标扔在别处
                    try:
                        u.SetCursorPos(int(p0.x), int(p0.y))
                    except Exception:
                        pass
                    if moved:
                        return True          # 合成输入真的生效了
                    return False             # 挪不动 = 真的收不到点击

            # —— 连光标都读不到，才退回 WTS 判断 ——
            k32 = ctypes.windll.kernel32
            sid = wintypes.DWORD()
            k32.ProcessIdToSessionId(k32.GetCurrentProcessId(), ctypes.byref(sid))
            wts = ctypes.windll.wtsapi32
            buf = ctypes.c_void_p()
            n = wintypes.DWORD()
            if wts.WTSQuerySessionInformationW(None, sid.value, 4,
                                               ctypes.byref(buf), ctypes.byref(n)):
                state = ctypes.cast(buf, ctypes.POINTER(ctypes.c_int))[0]
                wts.WTSFreeMemory(buf)
                if state == 4:            # Disconnected：输入进不来
                    return False
            hdesk = u.OpenInputDesktop(0, False, 0x0001)
            if hdesk:
                u.CloseDesktop(hdesk)
                return True
            return False
        except Exception:
            return True                   # 判断不了就别拦着，按老样子试

    def group_is_alive(chat_username):
        """被踢出群后，群会话还在，但发不出去；先查成员列表。"""
        if not str(chat_username).endswith("@chatroom"):
            return True
        try:
            members = db.get_group_members(chat_username) or []
            ids = {str(m.get("wxid") or m.get("username")) for m in members}
            return self_wxid in ids
        except Exception:
            return True

    # ---------- 微信窗口置顶（关键：别的窗口挡在微信上面会导致打字落空） ----------
    def find_weixin_hwnd():
        try:
            import win32gui
            import win32con
            import win32process
            import psutil
        except Exception:
            return 0
        found = []
        # 微信（4.x / Qt）会额外建一个「托盘图标隐藏消息窗」：它算可见窗口，
        # 而且 GetWindowRect 出来的面积常常比主窗还大（实测 1320x900 > 主窗 896x776）。
        # 以前按「面积最大」挑，就会挑中它 —— 对它 SetWindowPos 直接 error(5) 拒绝访问，
        # 于是每次发送都失败、走 OCR 兜底、再被看门狗重启，一直循环报「拒绝访问」。
        BAD_CLASS = ("trayicon", "messagewindow", "msctf", "sopy", "sogou", "hintwnd", "default ime", "notifyicon")

        def cb(h, _):
            try:
                title = win32gui.GetWindowText(h) or ""
                _, pid = win32process.GetWindowThreadProcessId(h)
                if pid <= 0:
                    return
                cls = win32gui.GetClassName(h) or ""
                low = cls.lower()
                if any(bad in low for bad in BAD_CLASS):
                    return
                rect = win32gui.GetWindowRect(h)
                area = max(0, rect[2] - rect[0]) * max(0, rect[3] - rect[1])
                if win32gui.IsIconic(h):
                    # 最小化后 GetWindowRect 是 (-16000,-16000,…) 的退化矩形，
                    # 换算成「还原后」的尺寸再判大小
                    try:
                        rc = win32gui.GetWindowPlacement(h)[4]
                        area = max(0, rc[2] - rc[0]) * max(0, rc[3] - rc[1]) or area
                    except Exception:
                        pass
                # 不再要求 IsWindowVisible：微信缩在托盘里时主窗 visible=0，以前这里
                # 直接 return，于是整条「置顶 + 调窗口」都被跳过。主窗至少 300x250，
                # 托盘提示窗（260x85）和辅助窗（173x196）顺手被排除。
                if area < 300 * 250 and title.strip() != "微信":
                    return
                try:
                    name = psutil.Process(pid).name().lower()
                except Exception:
                    return
                if not name.startswith("weixin"):
                    return
                if "发送" in title or "助手" in title:
                    return
                try:
                    style = win32gui.GetWindowLong(h, win32con.GWL_STYLE)
                    has_min_box = bool(style & win32con.WS_MINIMIZEBOX)
                except Exception:
                    has_min_box = False
                is_main_title = title.strip() == "微信"
                looks_main_class = ("qwindowicon" in low) or ("mmui::mainwindow" in low)
                # 真主窗的三条特征都各加一个大权重，面积只在同类里起作用，
                # 这样托盘消息窗再“大”也排不到前面
                score = area
                if is_main_title:
                    score += 10 ** 9
                if looks_main_class:
                    score += 10 ** 8
                if has_min_box:
                    score += 10 ** 7
                found.append((score, 1 if is_main_title else 0, h))
            except Exception:
                pass

        try:
            win32gui.EnumWindows(cb, None)
        except Exception:
            return 0
        if not found:
            return 0
        found.sort(reverse=True)
        return found[0][2]

    # 把主窗挑选逻辑交给模块级的 wx_window_healthy()：它要在 send_text /
    # send_sticker / keyboard_send 这几个入口当闸门用，而那些地方不在 main() 里。
    # 一填上，掉登录（主窗缩成 ~300×390）时所有写动作都会在动手之前退出。
    _WIN_PROBE["hwnd_fn"] = find_weixin_hwnd

    # 上次调整过的尺寸：已经调到目标尺寸就别每发一条都再 SetWindowPos 一次。
    # 历史：need 用的是硬编码的 1080x760，而目标尺寸是 min(1320, sw-160)。
    # 屏幕不够大时（sw=1024 → 目标 864）两者永远矛盾：864 < 1080 恒为真 →
    # 每次发送都「864x608 @(40,20) → 864x608」调一遍再 time.sleep(0.8)。
    # 用户感知到的「发一条要卡一秒」有相当一部分是这里白等的，而且
    # SetWindowPos 本身会打断微信重绘、让 UIA 树短暂失效，反过来喂给失败重试链。
    _WIN_FIXED = {"hwnd": 0, "w": 0, "h": 0, "x": 0, "y": 0, "ts": 0.0}

    def fill_render_child(hwnd=None):
        """把微信的渲染子窗贴回客户区左上角、尺寸撑满客户区。

        2026-11-15 的关键发现（这是「语音条一条都发不出去」的真正病根）：
        微信 4.x 的界面画在子窗 `MMUIRenderSubWindowHW` 上，它是个**子窗**，
        坐标相对父窗口客户区。主窗被 SetWindowPos 拉大之后，这个子窗的尺寸
        经常还留在旧值上，Qt 于是只画它那么大一块，右下一个大 L 形全是黑的。
        实测：窗口 1320x902、客户区 1320x902，却只画出 1060x682。
        工具栏（笑脸/方块/文件/剪刀/麦克风/发送）贴着**客户区**底边排版，
        正好落在那片黑区里 —— 于是 find_toolbar_icons 怎么扫都扫不到，
        语音条永远报「工具栏里找不到输入区」。
        把它 SetWindowPos 到 (0,0,客户区宽,客户区高) 之后立刻画满，
        实测 three 次都是 FULL。

        坑：子窗坐标是**相对父客户区**的。传屏幕坐标会让整个界面偏出去
        （第一次排查时就把微信界面推到右下角、还被裁掉一半）。
        所以这里一律用 (0,0) + 客户区尺寸，绝对不碰屏幕坐标。
        """
        try:
            import win32gui
            import win32con
            import ctypes as _ct

            class _RECT(_ct.Structure):
                _fields_ = [("left", _ct.c_long), ("top", _ct.c_long),
                            ("right", _ct.c_long), ("bottom", _ct.c_long)]

            h = hwnd or find_weixin_hwnd()
            if not h:
                return False
            rc = _RECT()
            _ct.windll.user32.GetClientRect(h, _ct.byref(rc))
            cw, ch = rc.right - rc.left, rc.bottom - rc.top
            if cw < 200 or ch < 200:
                return False
            kids = []
            win32gui.EnumChildWindows(h, lambda w, _: kids.append(w), None)
            for k in kids:
                try:
                    if win32gui.GetWindowRect(k)[2] - win32gui.GetWindowRect(k)[0] == cw and \
                            win32gui.GetWindowRect(k)[3] - win32gui.GetWindowRect(k)[1] == ch and \
                            win32gui.GetWindowRect(k)[0] == 0 and win32gui.GetWindowRect(k)[1] == 0:
                        continue
                except Exception:
                    pass
                try:
                    win32gui.SetWindowPos(k, None, 0, 0, cw, ch,
                                          win32con.SWP_NOZORDER | win32con.SWP_SHOWWINDOW)
                except Exception:
                    pass
            return True
        except Exception:
            return False

    def window_paint_extent(hwnd=None):
        """量微信窗口「真正画出来」的尺寸（返回 (画到宽, 画到高)；量不到返回 (0, 0)）。

        2026-11-15 实测：微信 4.x（Qt 自绘）窗口被拉大之后，**绘制面不会跟着长**，
        而且不只是底部缺，**右边也会缺**：
          窗口 1320x900（客户区 1304x892）→ 实际只画出 1184x692
          窗口 1300x760                → 画出 1300x692
          窗口 1320x762                → 画出 1320x762（画满）
        工具栏上的发送按钮、输入框右端的波形图标都落在右边那 120 列的空白里，
        麦克风/发送按钮整块在底部那 200 行的空白里 —— 所以只修一边没用。
        判据用「这一行/列亮像素占比 >= 4%」，零星残留像素不算画出来
        （第一版按「有没有亮像素」判，黑区边上的一两个噪点就让它误判成画满）。
        """
        try:
            import win32gui
            from PIL import ImageGrab
            h = hwnd or find_weixin_hwnd()
            if not h:
                return 0, 0
            l, t, r, b = win32gui.GetWindowRect(h)
            w, ht = r - l - 16, b - t - 8
            if w < 200 or ht < 200:
                return 0, 0
            ox, oy = l + 8, t
            if ox < 0 or oy < 0 or ox + w > 4096 or oy + ht > 4096:
                return 0, 0
            img = ImageGrab.grab(bbox=(ox, oy, ox + w, oy + ht)).convert("L")
            px = img.load()
            W, Hh = img.size
            step, min_gray, margin = 5, 8, 20
            # 底部：从下往上找第一行「亮像素够多」的
            xs = list(range(margin, max(margin + 1, W - margin), step))
            need_x = max(3, int(len(xs) * 0.04))
            cb = -1
            for y in range(Hh - 1, -1, -1):
                n = 0
                for x in xs:
                    if px[x, y] > min_gray:
                        n += 1
                        if n >= need_x:
                            cb = y
                            break
                if cb >= 0:
                    break
            # 右边：从右往左找第一列「亮像素够多」的
            ys = list(range(margin, max(margin + 1, Hh - margin), step))
            need_y = max(3, int(len(ys) * 0.04))
            cr = -1
            for x in range(W - 1, -1, -1):
                n = 0
                for y in ys:
                    if px[x, y] > min_gray:
                        n += 1
                        if n >= need_y:
                            cr = x
                            break
                if cr >= 0:
                    break
            return (cr + 1 if cr >= 0 else 0), (cb + 1 if cb >= 0 else 0)
        except Exception:
            pass
        return 0, 0

    def window_paint_origin(hwnd=None):
        """量微信窗口「真正从哪儿开始画」：(left, top) 像素偏移；量不到返回 (0, 0)。

        2026-11-15 新发现的第四种坏法（只查右下边界查不出来）：
        微信界面整体往右下**偏移**了 —— 实测客户区 1320x914，可内容起点是
        (160,140)：左边一整条会话列表被切掉、顶部搜索栏也没了、底部工具栏
        完全不在画面里。右边界和底部却都「够」，于是旧体检判它「画满了」，
        接下来所有按比例算出来的坐标全点在空气上（日志里就是
        `语音按钮 (628,634) 第 1..7 次点击无反应（diff=0.00）`）。
        这个偏移是微信自己的渲染状态坏了，重排窗口、最小化/还原、最大化、
        显式重绘全都叫不醒 —— 只能重启微信进程。所以这里只负责**认出来**，
        然后在日志里说清「要重启微信」，不要再白试七次点击。
        """
        try:
            import win32gui
            from PIL import ImageGrab
            h = hwnd or find_weixin_hwnd()
            if not h:
                return 0, 0
            l, t, r, b = win32gui.GetWindowRect(h)
            w, ht = r - l - 16, b - t - 8
            if w < 200 or ht < 200:
                return 0, 0
            ox, oy = l + 8, t
            img = ImageGrab.grab(bbox=(ox, oy, ox + w, oy + ht)).convert("L")
            px = img.load()
            W, Hh = img.size
            step, min_gray, margin = 5, 8, 20
            xrow = list(range(margin, max(margin + 1, W - margin), step))
            ycol = list(range(margin, max(margin + 1, Hh - margin), step))
            need_x = max(3, int(len(xrow) * 0.04))
            need_y = max(3, int(len(ycol) * 0.04))
            left = -1
            for x in range(W):
                n = 0
                for y in ycol:
                    if px[x, y] > min_gray:
                        n += 1
                        if n >= need_y:
                            left = x
                            break
                if left >= 0:
                    break
            top = -1
            for y in range(Hh):
                n = 0
                for x in xrow:
                    if px[x, y] > min_gray:
                        n += 1
                        if n >= need_x:
                            top = y
                            break
                if top >= 0:
                    break
            return (left if left > 0 else 0), (top if top > 0 else 0)
        except Exception:
            return 0, 0

    def window_content_bottom(hwnd=None):
        """量微信窗口「真正画出来」的最下面一行（屏幕坐标）；量不到返回 0。

        2026-11-15 实测：微信 4.x（Qt 自绘）在窗口被拉大之后，**绘制面不会跟着长**。
        1320x900 的窗口，客户区 892 高，可是从 y≈691 往下全黑，工具栏
        （笑脸/方块/文件/剪刀/麦克风/发送）正好躺在那条黑带里。
        于是 find_toolbar_icons 在底部怎么扫都只有一个黑块，语音条 100% 报
        「工具栏里找不到输入区」。缩到 760 高反而正常（clip=0）。
        这个函数就是用来判断「现在这一版绘制是不是缺了一截」的。
        """
        return window_paint_extent(hwnd)[1]

    def _window_digest(hwnd=None):
        """抓一张微信窗口的缩略指纹，用来判断「画面是不是根本没在动」。

        2026-11-15 实测：微信 Qt 窗口会进入一种**画面彻底冻住**的状态 ——
        隔 2.5 秒抓两次、点一下抓一次、滚轮滚四下再抓一次，四张图的 sha256
        完全一样（b5c69c545082c30e）。此时：
          · 点击是发得出去、但界面不重绘（表现就是「点麦克风没反应」）；
          · 底部工具栏压根没画出来，像素扫描永远找不到；
          · 而拿缩略指纹一比对，2 秒就能确诊。
        返回 16 位十六进制串；抓不到返回 ""。
        """
        try:
            import win32gui
            from PIL import ImageGrab
            h = hwnd or find_weixin_hwnd()
            if not h:
                return ""
            l, t, r, b = win32gui.GetWindowRect(h)
            w, ht = r - l - 16, b - t - 8
            if w < 200 or ht < 200:
                return ""
            ox, oy = l + 8, t
            if ox < 0 or oy < 0 or ox + w > 4096 or oy + ht > 4096:
                return ""
            img = ImageGrab.grab(bbox=(ox, oy, ox + w, oy + ht)).convert("L")
            img = img.resize((max(1, w // 8), max(1, ht // 8)))
            import hashlib
            return hashlib.sha256(img.tobytes()).hexdigest()[:16]
        except Exception:
            return ""

    def window_layout_sane(hwnd=None, check_motion=True):
        """窗口「画满了」且「画面还在动」才算正常；返回 (ok, 原因)。

        三条判据缺一不可：
          ① 绘制高度够：画到底的行距客户区底部不超过 24px，否则工具栏
             （含麦克风、发送）躺在没画出来的黑带里，语音条必失败；
          ② 绘制宽度够：画到的列距客户区右边不超过 24px。这一条是看用户
             截图才补上的 —— 之前只查底部，可实测窗口右边也会缺 120 列，
             发送按钮、输入框右端的波形图标都在那一截空白里；
          ③ 画面在动：隔 0.9 秒抓两次指纹不同。冻住的窗口点击不生效
             （用户看到的就是「点了没反应」），只能靠重排窗口解冻。
             `check_motion=False` 时跳过这一条 —— 「缩到刚好画满」那一步只关心
             覆盖面积，静止的窗口（没人发新消息）本身不是问题，误判成「冻住」
             会把明明修好的窗口判成失败（实测踩过：缩到 1076x690 已经画满，
             却因为三次指纹相同被否决）。
        """
        try:
            import win32gui
            h = hwnd or find_weixin_hwnd()
            if not h:
                return False, "找不到微信窗口"
            l, t, r, b = win32gui.GetWindowRect(h)
            cw, chh = r - l, b - t
            if cw < 900 or chh < 600:
                return False, "窗口太小（%dx%d）" % (cw, chh)
            drawn_w, drawn_h = window_paint_extent(h)
            if drawn_w <= 0 or drawn_h <= 0:
                return False, "抓不到画面"
            # ④ 内容起点不能偏移：界面整体往右下漂了的话，右边和底部都「够」，
            # 上面三条全过，但按比例算出来的坐标会全部点空。
            off_l, off_t = window_paint_origin(h)
            if off_l > 24 or off_t > 24:
                return False, ("界面整体偏移了（内容从 (%d,%d) 才开始画，左边和顶上被切掉）；"
                               "这是微信自己的渲染状态坏了，重排窗口救不回来，得重启微信"
                               % (off_l, off_t))
            clip_h = (chh - 16) - drawn_h
            clip_w = (cw - 16) - drawn_w
            if clip_h > 24 or clip_w > 24:
                return False, "绘制缺了一截（画出 %dx%d，客户区 %dx%d）" % (
                    drawn_w, drawn_h, cw - 16, chh - 16)
            if not check_motion:
                return True, "正常"
            h1 = _window_digest(h)
            time.sleep(0.9)
            h2 = _window_digest(h)
            if h1 and h2 and h1 == h2:
                # 画面完全一样 → 可能真冻住了，但也可能这 0.9 秒本来就没人动。
                # 所以再等一次，并在中间挪一下鼠标制造重绘机会。
                try:
                    import win32gui as _wg
                    _p = _wg.GetCursorPos()
                    _wg.SetCursorPos(_p[0] + 3, _p[1] + 2)
                    time.sleep(0.25)
                    _wg.SetCursorPos(_p[0], _p[1])
                except Exception:
                    pass
                time.sleep(0.9)
                h3 = _window_digest(h)
                if h1 == h3:
                    # 画面静止**不算故障**：没人发新消息时界面本来就不动，
                    # 把它当失败会把明明画满的窗口判成「还没修好」，然后
                    # 白白继续重排、最后退到一个更小的尺寸（实测踩过）。
                    # 覆盖面积（①②）才是硬判据，静止只当提示带出去。
                    return True, "画满了（画面静止，可能没人发新消息）"
            return True, "正常"
        except Exception as e:
            return False, "体检出错：%r" % (e,)

    def heal_window_paint(hwnd=None, tries=3):
        """绘制不全 / 画面冻住时，反复「缩小 → 再拉回来」把它救活。

        用户 m05044 的原话就是这个方向：「窗口拉出来重新拉出窗口大小或者缩小放大
        直到正常为止」。实测：缩到 770 再拉回 910 之后，绘制从 1184x692 变成
        1320x902（画满），说明这一招对微信的 Qt 渲染确实有效。
        只在真的不正常时才动窗口，正常状态下零开销。
        """
        try:
            import win32gui
            import win32con
            import win32api
            h = hwnd or find_weixin_hwnd()
            if not h:
                return False
            # 先确保窗口真的在屏幕上：窗口收进托盘时 GetWindowRect 仍然是漂亮的
            # (40,10,1360,910)，可 grab 到的是**别的程序**的画面 —— 这样体检会
            # 假装「画满 / 画缺」，白改窗口尺寸。hiding 一次就把这条堵掉。
            try:
                _ensure_wechat_front(h)
            except Exception:
                pass
            ok, why = window_layout_sane(h)
            if ok:
                return True                      # 画满了、画面也在动，不用管
            log("微信窗口要修：%s" % why)
            l, t, r, b = win32gui.GetWindowRect(h)
            cur_w, cur_h = r - l, b - t
            sw, sh = win32api.GetSystemMetrics(0), win32api.GetSystemMetrics(1)
            tw, th = min(1320, sw - 160), min(900, sh - 160)

            def _fill_render_child():
                """调主窗尺寸之后必须跟着调渲染子窗，否则界面只画旧的那一块。"""
                try:
                    fill_render_child(h)
                except Exception:
                    pass

            # 冻住 / 缺一截，都按「缩小 → 拉回」来救；每轮都重新体检。
            for attempt in range(max(1, int(tries))):
                try:
                    win32gui.SetWindowPos(h, win32con.HWND_TOP, 40, 10,
                                          tw, 760, win32con.SWP_SHOWWINDOW)
                    time.sleep(0.45)
                    _fill_render_child()
                    time.sleep(0.35)
                    win32gui.SetWindowPos(h, win32con.HWND_TOP, 40, 10,
                                          tw, th, win32con.SWP_SHOWWINDOW)
                    time.sleep(0.5)
                    _fill_render_child()
                    time.sleep(0.7)
                except Exception:
                    continue
                ok2, why2 = window_layout_sane(h)
                if ok2:
                    log("窗口第 %d 轮重排后恢复正常（%dx%d）" % (attempt + 1, tw, th))
                    _WIN_FIXED.update(hwnd=h, w=tw, h=th, x=40, y=10, ts=time.time())
                    return True
                log("第 %d 轮重排后仍不正常：%s" % (attempt + 1, why2))
            # ★ 最后手段（2026-11-15 实测有效，而且是唯一 100% 有效的）：
            # 这台机器上微信的 Qt 绘制面会卡在一个固定的上限（实测 1060x682），
            # 不管外框拉多大都只画那么大 —— 外框 1076x690 / 1100x700 / 1080x700
            # 全部 FULL，一旦到 1200x780 立刻退回 CLIP。原因是绘制面被"最小尺寸
            # 约束"之外的东西钉住了，重排也叫不醒它。
            # 既然叫不醒，就顺着它：把窗口缩到「刚好等于已画出的那块」，界面就
            # 画满了，工具栏也就落在真正有像素、收得到点击的地方（黑区里的点击
            # 微信是不响应的 —— 这是「点了没反应 diff=0.00」的另一半原因）。
            try:
                dw, dh = window_paint_extent(h)
                if dw > 320 and dh > 320:
                    # 外框 ≈ 客户区 + 边框（横向 16、纵向 8，实测 1320x900 外框 ↔
                    # 1304x892 客户区）
                    ow, oh = int(dw) + 16, int(dh) + 8
                    if ow < 640:
                        ow = 640
                    if oh < 560:
                        oh = 560
                    if ow < sw - 40 and oh < sh - 80:
                        win32gui.SetWindowPos(h, win32con.HWND_TOP, 40, 10,
                                              ow, oh, win32con.SWP_SHOWWINDOW)
                        time.sleep(0.5)
                        _fill_render_child()
                        time.sleep(0.8)
                        ok3, why3 = window_layout_sane(h, check_motion=False)
                        if ok3:
                            log("窗口缩到 %dx%d（等于它真正会画的那块）后正常" % (ow, oh))
                            _WIN_FIXED.update(hwnd=h, w=ow, h=oh, x=40, y=10, ts=time.time())
                            return True
                        log("缩到 %dx%d 后仍不正常：%s" % (ow, oh, why3))
            except Exception:
                pass
            log("窗口还是不正常（不影响文字发送，语音条会受影响）")
        except Exception as e:
            log_window_problem("重排微信窗口失败（继续）", e)
        return False

    def normalize_window(hwnd):
        """微信窗口太小 / 超出屏幕 / 被挪走都会让 UI 自动化点空，统一调成稳定尺寸。"""
        try:
            import win32gui
            import win32con
            import win32api
            sw, sh = win32api.GetSystemMetrics(0), win32api.GetSystemMetrics(1)
            rect = win32gui.GetWindowRect(hwnd)
            x, y, w, h = rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]
            # 目标尺寸不能超过屏幕可用区域；两个阈值必须都由目标尺寸推导，
            # 否则小屏幕上「怎么调都不达标」，每条消息都白调一次。
            tw, th = min(1320, sw - 160), min(900, sh - 160)
            # 已经达到目标尺寸（允许 8px 误差）且完整在屏幕内 → 什么都不做
            at_target = abs(w - tw) <= 8 and abs(h - th) <= 8
            inside = (x >= -20 and y >= -20
                      and x + w <= sw + 20 and y + h <= sh + 20)
            if at_target and inside:
                return
            # 兜底：就算没到目标尺寸，只要窗口已经够大（>= 最小可用尺寸）
            # 且位置正常，也不该再动它 —— 重新排版比保持现状更伤 UIA
            min_w, min_h = min(1080, tw), min(760, th)
            if w >= min_w and h >= min_h and inside:
                return
            # 同一次运行里，同一尺寸同一位置刚调过就别重复调（桥接刚抢完前台
            # 窗口还没落位时会连调两次，第二次是纯粹的抖动）
            last = _WIN_FIXED
            if (last["hwnd"] == hwnd and abs(last["w"] - w) <= 2 and abs(last["h"] - h) <= 2
                    and abs(last["x"] - x) <= 2 and abs(last["y"] - y) <= 2
                    and (time.time() - last["ts"]) < 5.0):
                return
            win32gui.SetWindowPos(hwnd, win32con.HWND_TOP, 40, 20, tw, th, win32con.SWP_SHOWWINDOW)
            # ★ 改完主窗尺寸必须把渲染子窗一起撑满，否则微信只画旧的那一块，
            # 工具栏落在黑区里 —— 这就是「语音条永远发不出去」的成因。
            try:
                fill_render_child(hwnd)
            except Exception:
                pass
            last.update(hwnd=hwnd, w=tw, h=th, x=40, y=20, ts=time.time())
            log("微信窗口调整：%dx%d @(%d,%d) → %dx%d（保证自动发送稳定）" % (w, h, x, y, tw, th))
            time.sleep(0.8)
        except Exception as e:
            log_window_problem("调整微信窗口失败（继续发送）", e)

    def with_window_on_top(fn):
        """发送前确保微信在前台；游戏/全屏时不碰窗口。"""
        if game_running():
            return False
        hwnd = find_weixin_hwnd()
        was_topmost = False
        touched = False
        SEND_STATE["active"] = True
        SEND_STATE["start"] = time.time()
        SEND_STATE["beat"] = SEND_STATE["start"]
        try:
            import win32gui
            import win32con
            if hwnd:
                try:
                    # 2026-11-27（用户报「图片生成失败」，这里是真正的病根）：
                    #   以前只判 IsWindowVisible。可微信**最小化**时
                    #   IsWindowVisible 仍然是 True（实测 vis=1 / iconic=1，
                    #   rect 退化成 160x28 @(-32000,-32000)）——于是这里一次都不还原，
                    #   UIA/点击全作用在那个退化的最小化窗口上，附件发送永久阻塞：
                    #   日志表现为「发照片 超过 150 秒没返回（UIA 假死？）」，
                    #   而文字走 UIA 直写文本框，照样发得出去 —— 完全对得上用户看到的现象。
                    #   所以必须连 IsIconic 一起判：只要不可见**或**最小化，就还原。
                    if (not win32gui.IsWindowVisible(hwnd)) or win32gui.IsIconic(hwnd):
                        was_iconic = bool(win32gui.IsIconic(hwnd))
                        win32gui.ShowWindow(hwnd, win32con.SW_SHOW)
                        win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
                        log("微信在托盘里或最小化了，已把主窗口拉出来再发送"
                            + ("（最小化状态，UIA 会假死，必须先还原）" if was_iconic else ""))
                        time.sleep(0.4)
                except Exception as e:
                    log("拉出微信窗口失败：", repr(e))
                normalize_window(hwnd)
                try:
                    fg = win32gui.GetForegroundWindow()
                except Exception:
                    fg = 0
                if fg != hwnd:
                    touched = True
                    if not force_foreground(hwnd):
                        # 抢不到前台就别装作没事：后面的点击/按键会打到别的窗口上，
                        # 日志要能一眼看出是「焦点问题」而不是「微信不响应」
                        log("微信没能抢到前台（有别的窗口一直占着焦点），这条大概率发不出去")
                    ex = win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
                    was_topmost = bool(ex & win32con.WS_EX_TOPMOST)
                    # 置顶失败不该让整条发送失败（比如挑到了不能定位的窗口），
                    # 顶多是“可能被别的窗口挡住”，打字还有 UIA 兜着
                    try:
                        win32gui.SetWindowPos(
                            hwnd, win32con.HWND_TOPMOST, 0, 0, 0, 0,
                            win32con.SWP_NOMOVE | win32con.SWP_NOSIZE,
                        )
                    except Exception as e:
                        log_window_problem("窗口置顶失败（继续发送）", e)
                    win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
                    time.sleep(0.2)
            return fn()
        finally:
            SEND_STATE["active"] = False
            try:
                if touched and hwnd and not was_topmost:
                    import win32gui
                    import win32con
                    win32gui.SetWindowPos(
                        hwnd, win32con.HWND_NOTOPMOST, 0, 0, 0, 0,
                        win32con.SWP_NOMOVE | win32con.SWP_NOSIZE,
                    )
            except Exception:
                pass

    def force_foreground(hwnd):
        """把微信强制拉到前台（SetForegroundWindow 单用会被系统拒绝）。"""
        try:
            import ctypes
            user32 = ctypes.windll.user32
            if user32.GetForegroundWindow() == hwnd:
                return True
            # SetForegroundWindow 有条规则：只有「最近一次输入来自本进程」才允许抢前台。
            # 桥接是后台进程，按一下 ALT 就能把自己算成「刚有输入」，这是最省事的合法办法
            # （不这么做，很多机器上 SetForegroundWindow 只是返回成功，前台其实没变，
            #  后面所有点击都会打到原来那个窗口上 —— 表现就是「点了没反应」）。
            try:
                user32.keybd_event(0x12, 0, 0, 0)          # ALT down
                user32.keybd_event(0x12, 0, 0x0002, 0)     # ALT up
                time.sleep(0.03)
            except Exception:
                pass
            fg = user32.GetForegroundWindow()
            tid_fg = user32.GetWindowThreadProcessId(fg, None)
            tid = user32.GetWindowThreadProcessId(hwnd, None)
            try:
                user32.AttachThreadInput(tid_fg, tid, True)
                user32.ShowWindow(hwnd, 9)  # SW_RESTORE
                user32.SetForegroundWindow(hwnd)
                user32.BringWindowToTop(hwnd)
            finally:
                try:
                    user32.AttachThreadInput(tid_fg, tid, False)
                except Exception:
                    pass
            time.sleep(0.15)
            return user32.GetForegroundWindow() == hwnd
        except Exception:
            return False

    UIA_CACHE = {"u": None}
    # 最近一次发送失败的真实原因。'' / 'uia' = UIA 本身不灵（值得重试、值得兜底）；
    # 'wrong-chat' = 名字对不上（重试同一个名字只会再错一次，直接放弃省十几秒）。
    _SEND_FAIL = {"why": "", "got": ""}
    # _SEND_FAIL 的「只增不删」快照：每轮尝试开头都会把 _SEND_FAIL 清空，
    # 而 done() 里要报告「最近一次失败原因」时那已经是空串了，
    # 所以单独存一份不会被清掉的。
    _LAST_FAIL = {"why": "", "got": ""}
    # 「连续几次发送都落到错误会话」的计数。为什么需要它：微信弹出「安全访问 /
    # 环境异常」验证、或者掉了登录时，会话列表和搜索结果会整体错位，
    # 表现就是每一条都「打开的是错的会话」。以前这种情况下日志只写
    # 「UIA 发送未成功」，看起来像 UIA 坏了 —— 风控被伪装成了技术故障。
    # 连续 3 次就当成「疑似风控」喊人来看窗口。
    _WRONG_CHAT_STREAK = {"n": 0, "ts": 0.0}

    def _input_value(u):
        """尽量读出输入框当前文字；读不到返回空串。"""
        try:
            e = u._chat_input()
            if e is None:
                return ''
            for name in ('get_value', 'value'):
                try:
                    v = getattr(e, name)
                    v = v() if callable(v) else v
                    if v is not None:
                        return str(v)
                except Exception:
                    pass
            try:
                return str(e.iface_value.Value)
            except Exception:
                pass
        except Exception:
            pass
        return ''

    def _wx_mouse(gui_obj, x, y, down=True):
        """只按下 / 只松开（长按输入框录音必须按住不放，不能是一条完整点击）。

        渲染子窗口带 WS_EX_TRANSPARENT，按下前先摘掉这层样式，否则按住的是下层主窗。
        松手那一下也要摘（保持与按下时一致），否则中途样式变化会打断「按住」状态。
        进程若在按住期间被杀，由 release_mouse_stuck() 兜底松键。
        """
        try:
            import ctypes as _ct
            u = _ct.windll.user32
            GWL_EXSTYLE, WS_EX_TRANSPARENT = -20, 0x20
            hwnd = getattr(gui_obj, "render_hwnd", None)
            old = u.GetWindowLongW(hwnd, GWL_EXSTYLE) if hwnd else 0
            if down:
                if hwnd and (old & WS_EX_TRANSPARENT):
                    u.SetWindowLongW(hwnd, GWL_EXSTYLE, old & ~WS_EX_TRANSPARENT)
                    _WX_MOUSE["old"] = old
                    time.sleep(0.05)
                u.SetCursorPos(int(x), int(y))
                time.sleep(0.08)
                u.mouse_event(0x0002, 0, 0, 0, 0)      # LEFTDOWN
                _WX_MOUSE["held"] = True
            else:
                u.mouse_event(0x0004, 0, 0, 0, 0)      # LEFTUP
                _WX_MOUSE.pop("held", None)
                restored = _WX_MOUSE.pop("old", 0)
                if hwnd and restored:
                    u.SetWindowLongW(hwnd, GWL_EXSTYLE, restored)
        except Exception as e:                 # noqa: BLE001
            log("鼠标按下/松开失败：", repr(e))

    def click_wechat(gui_obj, x, y, sendinput=False):
        """点微信里的一个点（屏幕坐标）。三种注入方式，按需要切换：

        - 默认：库的 wx_click（SetCursorPos + mouse_event），最像真人
        - sendinput=True：SendInput 绝对坐标（自绘控件有时只认这个）
        - sendinput="post"：直接把 WM_LBUTTONDOWN/UP **投递**给渲染窗口。
          这条路不依赖前台、也不怕被别的窗口挡住 —— 用鼠标注入时如果一直抢不到
          前台，点击会落到挡住微信的那个窗口上（现象就是 diff=0.00、怎么点都没反应）。
        """
        if sendinput == "post":
            try:
                import win32gui
                import win32api
                import win32con
                hwnd = getattr(gui_obj, "render_hwnd", None)
                if not hwnd:
                    return
                cx, cy = win32gui.ScreenToClient(hwnd, (int(x), int(y)))
                lp = win32api.MAKELONG(cx, cy)
                win32gui.PostMessage(hwnd, win32con.WM_MOUSEMOVE, 0, lp)
                time.sleep(0.05)
                win32gui.PostMessage(hwnd, win32con.WM_LBUTTONDOWN, win32con.MK_LBUTTON, lp)
                time.sleep(0.06)
                win32gui.PostMessage(hwnd, win32con.WM_LBUTTONUP, 0, lp)
            except Exception as e:                 # noqa: BLE001
                log("投递点击失败：", repr(e))
            return
        if not sendinput:
            gui_obj.wx_click(x, y)
            return
        try:
            import ctypes as _ct
            u = _ct.windll.user32
            GWL_EXSTYLE, WS_EX_TRANSPARENT = -20, 0x20
            hwnd = getattr(gui_obj, "render_hwnd", None)
            old = u.GetWindowLongW(hwnd, GWL_EXSTYLE) if hwnd else 0
            try:
                if hwnd and (old & WS_EX_TRANSPARENT):
                    u.SetWindowLongW(hwnd, GWL_EXSTYLE, old & ~WS_EX_TRANSPARENT)
                    time.sleep(0.05)
                gui_obj._input.send_input_click(int(x), int(y))
            finally:
                if hwnd and (old & WS_EX_TRANSPARENT):
                    u.SetWindowLongW(hwnd, GWL_EXSTYLE, old)
        except Exception as e:                 # noqa: BLE001
            log("SendInput 点击失败：", repr(e))

    def press_enter(with_ctrl=False):
        """用底层按键补发 Enter（UIA 的 SendKeys 有时不触发发送）。

        2026-11-07 收紧：只会在「输入框里还有字」的兜底路径里被调到（uia_send
        里已经先读输入框确认），不再是每次发送都连按 4 次，等待可以短一点。
        """
        try:
            import win32api
            import win32con
            hwnd = find_weixin_hwnd()
            if hwnd:
                force_foreground(hwnd)
            time.sleep(0.06)
            if with_ctrl:
                win32api.keybd_event(0x11, 0, 0, 0)
            win32api.keybd_event(0x0D, 0, 0, 0)
            win32api.keybd_event(0x0D, 0, win32con.KEYEVENTF_KEYUP, 0)
            if with_ctrl:
                win32api.keybd_event(0x11, 0, win32con.KEYEVENTF_KEYUP, 0)
            time.sleep(0.12)
            return True
        except Exception as e:
            log("手动回车失败：", repr(e))
            return False

    def uia_send(text, who, username=""):
        """优先用 UIA 发送：不依赖 OCR 找发送按钮，成功后返回 True。"""
        u = UIA_CACHE["u"]
        # 每次发送都问一次库里的引擎（它内部 30 秒节流、会自己检测「子控件不可见」并重新热激活）。
        # 以前只在缓存为空时才问，结果微信把 accessibility gate byte 归零后，缓存的引擎变成
        # 「假死」：能收消息、但一条也发不出去，挂着挂着就不理人了，只能重启桥接才好。
        try:
            with gui_lock:
                fresh = gui._get_uia() if gui is not None else None
            if fresh is not None:
                u = fresh
            UIA_CACHE["u"] = u
        except Exception:
            u = UIA_CACHE["u"]
        if u is None:
            return False
        keys = aliases_for(username, who) if username else [who]
        try:
            cur = None
            try:
                cur = u.current_chat()
            except Exception:
                pass
            # 2026-11-22：读到的标题可能是 Qt 的德语占位符「Klicken sie den text」
            # （主窗卡顿/没画完时 Qt 填进去的无障碍默认文案），那不是「开错了会话」，
            # 而是「读不到标题」。原来它被当成有效标题去比对，必然不等 →
            # 判成 wrong-chat → 放弃且不兜底（日志里 [16:53]~[16:55] 连错 3 次、
            # 每条白白丢掉一次正常回复）。这里当成空串，让下面的「读不到标题」
            # 分支去用数据库旁证兜住。
            if title_is_garbage(cur):
                cur = ""
            # 群标题带成员数（「群名(5)」）也算同一个会话；其余必须一模一样。
            # 没起名的群，标题就是成员名单串且会天天变，用成员重合度兜住。
            hit_cur = (title_matches(cur, who)
                       or any(title_matches(cur, k) for k in keys if k)
                       or _looks_like_same_group(cur, username))
            # 2026-11-06 删掉了「open_cache 里记着就是对的」这条捷径：
            # open_cache 只能由校验通过的路径写入，但历史上它被「没校验就写」污染过，
            # 一旦记住错的会话，附件/文字都会跳过复核直接发过去。
            if not hit_cur:
                # 首选：Ctrl+F 搜索框 + 回车打开（不点结果 cell）。
                # UIA 的 open_chat 靠鼠标点搜索结果 cell，在自绘控件上老是点不中
                # （用户反馈「还不如直接搜索」），所以先走键盘搜索路径，失败再退 UIA。
                if _open_chat_by_search(who, keys, username):
                    hit_cur = True
                else:
                    # open_chat 的 UIA 树遍历在引擎假死时会永久阻塞（bridge-hang.log
                    # 里有整排栈），必须上闹钟。只给「切会话」上闹钟是安全的——
                    # 切会话可重入，超时重试不会把同一句话发两遍；
                    # 真正的 send_text 反而不加闹钟，避免超时后后台线程又补一枪。
                    if not _timebox("UIA 切会话", 12, lambda: u.open_chat(keys)):
                        try:
                            u.back_to_chat_tab()
                        except Exception:
                            pass
                        if not _timebox("UIA 切会话(重试)", 12, lambda: u.open_chat(keys)):
                            return False
            if not hit_cur:
                # 打开之后必须再确认一次：微信的搜索是模糊匹配，
                # 找「Deepseek」很可能第一条是「Deepseek_4PRO」，点错就回错人。
                opened = ""
                try:
                    opened = str(u.current_chat() or "")
                except Exception:
                    opened = ""
                # 同上：Qt 占位符不算标题。当空串处理 → 不判 wrong-chat，
                # 而是继续往下走（send_text 前还会再用数据库确认一次）。
                if title_is_garbage(opened):
                    opened = ""
                if opened and not (title_matches(opened, who)
                                   or any(title_matches(opened, k) for k in keys if k)
                                   or _looks_like_same_group(opened, username)):
                    log("[!] 打开的是「%s」，不是要发的「%s」，这条不发（避免回错人）" % (opened, who))
                    # 这是「名字对不上」，不是「UIA 坏了」：重试同一个名字还会开错同一个人，
                    # 键盘通道也会用同一个名字再错一次。把原因传给上层，
                    # 让它跳过剩下两轮重试和兜底（每轮十几秒，全都注定失败）。
                    _SEND_FAIL["why"] = "wrong-chat"
                    _SEND_FAIL["got"] = opened
                    # 同时存进不清空的快照：done() 里报告「最近一次失败原因」要用
                    _LAST_FAIL["why"] = "wrong-chat"
                    _LAST_FAIL["got"] = opened
                    try:
                        u.back_to_chat_tab()
                    except Exception:
                        pass
                    return False
                if username:
                    open_cache[username] = opened or who
                    log("UIA 已切到会话：", opened or who)
            t_open = time.time()
            sent_ok = False
            try:
                sent_ok = bool(u.send_text(text))
            except Exception:
                sent_ok = False
            if not sent_ok:
                try:
                    u.back_to_chat_tab()
                    sent_ok = bool(u.send_text(text))
                except Exception:
                    sent_ok = False
            log("UIA 发送耗时 %.1fs（打开会话+输入）" % (time.time() - t_open))
            if sent_ok:
                # 库的 send_text 粘贴完会自己按一次 Enter（uia_driver.send_text 末尾的
                # SendKeys("{Enter}")）。以前不管发没发出去都再盲按 4 次回车（Enter×2 +
                # Ctrl+Enter×2），一次 ~0.4 秒，一条消息白等 1.5 秒上下，连续气泡慢得很
                # 明显。现在先读输入框：空 = 那次 Enter 已经把话发出去了，直接收工；
                # 还有字 = Enter 没触发发送（SendKeys 偶发不生效的老问题），再补按。
                leftover = _input_value(u)
                if not leftover.strip():
                    return True
                log("输入框还有内容，库的 Enter 没触发发送，补发回车：%r" % leftover[:20])
                press_enter(False)
                if _input_value(u).strip():
                    # 还在：可能是微信设了「按 Ctrl+Enter 发送」，换组合键再试一次
                    press_enter(True)
                    if _input_value(u).strip():
                        log("[!] 补发回车后输入框仍有内容，这条按失败处理（避免重复发送）")
                        return False
                return True
        except Exception as e:
            log("UIA 发送异常：", repr(e))
        return False

    def recover_uia(reason=""):
        # 所有 COM/UIA/窗口动作都串行进 UI 线程，禁止跨线程（见 ui_call 的注释）
        try:
            return ui_call(lambda: _recover_uia_impl(reason), timeout=90.0, label='UIA 重激活')
        except UITimeout as e:
            log("[!] %s" % e)
            return False

    def _recover_uia_impl(reason=""):
        """强制重新热激活 UIA（rewrite gate byte + 校验），成功返回 True。

        微信跑久了会把 accessibility gate byte 归零，UIA 引擎就变成「假死」：
        能读消息、发不出去。以前只能重启桥接；这里让它自己救回来。
        """
        try:
            with gui_lock:
                if gui is None:
                    return False
                u = gui._get_uia(refresh=True)
            UIA_CACHE["u"] = u
            if u is not None:
                log("UIA 已重新热激活%s" % (("（" + reason + "）") if reason else ""))
                return True
            log("UIA 重新热激活失败%s" % (("（" + reason + "）") if reason else ""))
        except Exception as e:                     # noqa: BLE001
            log("UIA 重新热激活异常：", repr(e))
        return False

    # 搜索框这一层怎么做才对（2026-11-15 的教训，来自一次真实事故）
    # ------------------------------------------------------------------
    # 老代码的键盘通道是「Ctrl+F → 粘贴名字 → 回车」，注释里写着「走微信自己的
    # 搜索框，稳得多」。**但在这台机器的微信 4.x 上，Ctrl+F 根本不打开搜索框。**
    # 实测：按 Ctrl+F 前后整屏截图 sha256 完全一致（8704663ac42f77bb）；
    # 于是后面两步全落在聊天输入框里 —— 粘贴把会话名贴进输入框，回车把它发出去。
    # 事故现场：2026-11-15 02:11:35，「文件传输助手」五个字被发进了<已脱敏-姓名>的私聊
    # （sender 是鲸鲸自己）。翻 filehelper 的历史，同样的泄漏在过去发过 17 条
    # （wechatu:wxid ... 和成员名串都被当成正文发出去过）。
    #
    # 所以现在不许再盲按：每一步都截图确认。看不到搜索下拉就退回点搜索框，
    # 两次都不成就**放弃这条**，绝不回车。宁可晚一点，也不能再往别人那边发垃圾。
    SEARCH_OPEN = {"how": ""}

    def _wechat_on_screen(hwnd):
        """微信主窗此刻是不是真的画在屏幕上（可见、没最小化、没被别的窗口整个盖住）。

        2026-11-15 踩到的坑：主窗 IsWindowVisible()==0（用户切到浏览器后微信收进了
        托盘），但 GetWindowRect 仍然是 (40,20,1360,920) 这个漂亮数字。
        拿它去截图，截到的是**浏览器**；算出来的「像素差异」全是浏览器的变化，
        于是「搜索框打开了」「名字贴进搜索框了」这些判定全变成假的。
        更糟的是点击会落到浏览器上。所以任何基于像素的判断之前必须先问这一句。
        """
        try:
            import ctypes
            import win32gui
            if not hwnd or not win32gui.IsWindow(hwnd):
                return False
            if not win32gui.IsWindowVisible(hwnd) or win32gui.IsIconic(hwnd):
                return False
            l, t, r, b = win32gui.GetWindowRect(hwnd)
            if r - l < 240 or b - t < 240:
                return False
            # 完全在屏幕外（拖到副屏之外等）也算看不见
            u = ctypes.windll.user32
            sw = u.GetSystemMetrics(0)
            sh = u.GetSystemMetrics(1)
            if r <= 0 or b <= 0 or l >= sw or t >= sh:
                return False
            return True
        except Exception:
            return False

    def _ensure_wechat_front(hwnd):
        """把微信弄到前台并确认它真的可见。返回 True 才开始做像素/点击动作。"""
        if not hwnd:
            return False
        try:
            import ctypes
            import win32con
            user32 = ctypes.windll.user32
            if not _wechat_on_screen(hwnd):
                # 收在托盘里：先 ShowWindow 还原，再抢前台
                try:
                    win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)   # noqa: F821
                    time.sleep(0.35)
                except Exception:
                    pass
            if user32.GetForegroundWindow() != hwnd:
                user32.keybd_event(win32con.VK_MENU, 0, 0, 0)
                time.sleep(0.05)
                user32.SetForegroundWindow(hwnd)
                time.sleep(0.25)
                user32.keybd_event(win32con.VK_MENU, 0, 2, 0)
                time.sleep(0.25)
            return _wechat_on_screen(hwnd)
        except Exception:
            return False


    def _win_client_rect(hwnd):
        """微信渲染区的屏幕原点和尺寸（客户区，不是窗口外框）。

        实测主窗 GetWindowRect 是 (40,20,1360,920)，而客户区原点是 (48,20)、
        尺寸 1304x892 —— 左边框占了 8 像素。按窗口外框算比例就会整体左移 8px，
        点在搜索框边框上，表现为「点了没反应」。
        """
        try:
            import ctypes
            from ctypes import wintypes
            u = ctypes.windll.user32
            pt = wintypes.POINT(0, 0)
            u.ClientToScreen(hwnd, ctypes.byref(pt))
            r = wintypes.RECT()
            u.GetClientRect(hwnd, ctypes.byref(r))
            w, h = r.right - r.left, r.bottom - r.top
            if w > 240 and h > 240:
                return pt.x, pt.y, w, h
        except Exception:
            pass
        try:
            import win32gui
            l, t, r2, b = win32gui.GetWindowRect(hwnd)
            return l, t, r2 - l, b - t
        except Exception:
            return 0, 0, 0, 0

    def _shot_region(ox, oy, w, h):
        from PIL import ImageGrab
        return ImageGrab.grab(bbox=(ox, oy, ox + w, oy + h)).convert("L")

    def _region_diff(a, b, box, step=2):
        """两块图在 box 区域里的平均灰度差（box 用图内坐标）。"""
        try:
            ca = list(a.crop(box).getdata())[::step]
            cb = list(b.crop(box).getdata())[::step]
        except Exception:
            return 0.0
        n = min(len(ca), len(cb))
        if n <= 0:
            return 0.0
        return sum(abs(ca[i] - cb[i]) for i in range(n)) / n

    def _search_dropdown_band(W, H):
        """搜索下拉展开后会覆盖的那块区域（只取侧栏，不碰聊天区）。"""
        return (0, int(H * 0.05), min(int(W * 0.32), 420), int(H * 0.55))

    def _chat_input_band(W, H):
        """聊天输入框那一块。字要是落进这里，回车就会把它发出去。"""
        return (int(W * 0.26), int(H * 0.80), W - 2, H - 2)

    def _open_search_box(hwnd):
        """打开微信搜索框，返回 True = **截图确认下拉真的展开了**。

        Ctrl+F 先试一次（有些版本管用），不行就点搜索框。
        实测点 (客户区 120,64) 侧栏顶部灰度差 26.09，而 Ctrl+F 是 0.00。
        """
        try:
            import ctypes
            import win32con
            user32 = ctypes.windll.user32
        except Exception as e:      # noqa: BLE001
            log("键盘开会话：缺少 win32 模块（%s）" % repr(e))
            return False
        ox, oy, W, H = _win_client_rect(hwnd)
        if not (W and H):
            return False
        # 像素判断的前提：微信此刻真的画在屏幕上。收在托盘里时截到的是别的窗口，
        # 算出来的差异全是假的（2026-11-15 实测：主窗 IsWindowVisible=0，前台是 Chrome）。
        if not _ensure_wechat_front(hwnd):
            log("键盘开会话：微信窗口现在是隐藏/最小化的（可能收进托盘了），"
                "像素和点击都不可信，这条不发")
            return False
        band = _search_dropdown_band(W, H)
        try:
            base = _shot_region(ox, oy, W, H)
        except Exception as e:      # noqa: BLE001
            log("键盘开会话：截不到微信窗口（%s），这条不发" % repr(e))
            return False

        def opened_after(fn, wait):
            fn()
            time.sleep(wait)
            try:
                now = _shot_region(ox, oy, W, H)
            except Exception:
                return False
            return _region_diff(base, now, band) >= 5.0

        def ctrl_f():
            user32.keybd_event(win32con.VK_CONTROL, 0, 0, 0)
            user32.keybd_event(ord("F"), 0, 0, 0)
            user32.keybd_event(ord("F"), 0, 2, 0)
            user32.keybd_event(win32con.VK_CONTROL, 0, 2, 0)

        if opened_after(ctrl_f, 0.9):
            SEARCH_OPEN["how"] = "ctrl+f"
            return True

        # Ctrl+F 不管用（这台机器就是），改点搜索框。几个候选点都用比例算，
        # 窗口尺寸变了也不用改数字。
        #
        # 2026-11-15：候选点的**顺序每次随机**。以前固定按「最好用的那个」先点，
        # 于是同一台机器上每一次都会命中同一组像素 —— 这正是 rhythm.py 点名的
        # 「永远命中同一个像素」的脚本签名。顺序打乱之后，成功路径不再恒定。
        pts = list(((0.115, 0.072), (0.092, 0.060), (0.145, 0.060), (0.115, 0.090)))
        random.shuffle(pts)
        for rx, ry in pts:
            cx, cy = ox + int(W * rx), oy + int(H * ry)

            def click_pt(cx=cx, cy=cy):
                # 落点再抖 ±3 像素：光标不瞬移到同一个坐标、也不会每次都精确命中中心。
                # 3 像素对搜索框这种目标没影响（框高 30 像素以上），但足以打散像素签名。
                user32.SetCursorPos(cx + random.randint(-3, 3), cy + random.randint(-3, 3))
                time.sleep(0.2)
                user32.mouse_event(0x0002, 0, 0, 0, 0)
                time.sleep(0.05)
                user32.mouse_event(0x0004, 0, 0, 0, 0)

            if opened_after(click_pt, 0.9):
                SEARCH_OPEN["how"] = "click(%d,%d)" % (int(W * rx), int(H * ry))
                return True
        SEARCH_OPEN["how"] = ""
        return False

    def _keyboard_search_open(name, username=""):
        """打开搜索框 → 粘贴名字 → 回车，打开第一个结果，返回当前会话标题（空串=失败）。

        微信搜索结果 cell 的鼠标点击（UIA 的 _click_ctrl）在自绘控件上老是点不中，
        「搜索框粘贴 + 回车」走微信自己的键盘路径，稳得多。这里只打开会话、不发送。
        返回空串表示失败或读不到标题，由调用方决定是否退回 UIA open_chat。

        ``username`` 用来在「读不到标题」时做一次不依赖 accessibility 的确认：
        UIA 假死时 uia_cur() 必然返回空串，但会话其实可能已经开对了。原来一律
        当失败 → 退回去走 u.open_chat 那条慢路径，实测一次要多花 20~45 秒，
        最后发的还是同一个会话（日志里「点了 X 但读不到当前会话（无障碍树没物化）」
        → 19.9 秒失败 → 重试 1.7 秒成功，就是这条）。
        """
        try:
            import ctypes
            import win32api          # noqa: F401
            import win32clipboard
            import win32con
            user32 = ctypes.windll.user32
        except Exception as e:       # noqa: BLE001
            log("键盘开会话不可用（缺少 win32 模块）：", repr(e))
            return ""
        if not name:
            return ""
        hwnd = find_weixin_hwnd()
        if not hwnd:
            return ""

        # 抢前台（和 keyboard_send 同一套：先按 ALT 解锁前台锁）
        if user32.GetForegroundWindow() != hwnd:
            user32.keybd_event(win32con.VK_MENU, 0, 0, 0)
            time.sleep(0.05)
            user32.SetForegroundWindow(hwnd)
            time.sleep(0.2)
            user32.keybd_event(win32con.VK_MENU, 0, 2, 0)
            time.sleep(0.2)
        if user32.GetForegroundWindow() != hwnd:
            try:
                user32.SwitchToThisWindow(hwnd, True)
                time.sleep(0.3)
            except Exception:
                pass
        if user32.GetForegroundWindow() != hwnd:
            log("键盘开会话：抢不到前台，交给 UIA 切会话")
            return ""

        def set_clip(t):
            for _ in range(5):
                try:
                    win32clipboard.OpenClipboard()
                    break
                except Exception:    # noqa: BLE001
                    time.sleep(0.1)
            try:
                win32clipboard.EmptyClipboard()
                win32clipboard.SetClipboardData(win32clipboard.CF_UNICODETEXT, t)
            finally:
                win32clipboard.CloseClipboard()

        def tap(vk, mods=()):
            for m in mods:
                user32.keybd_event(m, 0, 0, 0)
            user32.keybd_event(vk, 0, 0, 0)
            user32.keybd_event(vk, 0, 2, 0)
            for m in reversed(mods):
                user32.keybd_event(m, 0, 2, 0)
            # 按键后的固定 0.12 秒是最典型的脚本签名（每次都一样长）。
            # 抖 60%：短的按键间隔本来就有大有小，这里只要求「别每次都精确相同」。
            time.sleep(human_spread(0.12, 0.6))

        ox, oy, W, H = _win_client_rect(hwnd)
        if not (W and H):
            return ""
        try:
            # ① 打开搜索框 —— 必须截图确认真的开了，不能盲按 Ctrl+F
            if not _open_search_box(hwnd):
                log("键盘开会话：搜索框打不开（Ctrl+F 和点搜索框都不行），这条不发；"
                    "宁可慢一点，也不能把会话名当消息发出去")
                return ""
            log("键盘开会话：搜索框已打开（%s）" % (SEARCH_OPEN.get("how") or "?"))
            try:
                before = _shot_region(ox, oy, W, H)
            except Exception:
                before = None
            set_clip(name)
            tap(ord("V"), (win32con.VK_CONTROL,))   # ② 粘贴名字
            # 等搜索下拉渲染出来的固定 1.0 秒改成 0.75~1.25 秒：
            # 这里只是给微信留出重绘时间，抖一点不影响正确性。
            time.sleep(human_spread(1.0, 0.25))
            # ②.5 粘进去的字必须落在搜索区，不能落进聊天输入框。
            #      真发生就立刻 Esc 收掉并放弃 —— 这一条正是 2026-11-15 那次
            #      「文件传输助手」被发进私聊的直接防线。
            if before is not None:
                try:
                    after = _shot_region(ox, oy, W, H)
                    into_chat = _region_diff(before, after, _chat_input_band(W, H))
                    into_search = _region_diff(before, after, _search_dropdown_band(W, H))
                    if into_chat >= 3.0 and into_chat >= into_search:
                        tap(win32con.VK_ESCAPE)
                        log("键盘开会话：名字被贴进了聊天输入框（聊天区 %.1f > 搜索区 %.1f），"
                            "已收掉，这条不发" % (into_chat, into_search))
                        return ""
                except Exception:
                    pass
            tap(win32con.VK_RETURN)                 # ③ 打开第一个结果
            # 回车到会话真正打开之间的固定 0.9 秒也抖一下（0.68~1.13 秒）
            time.sleep(human_spread(0.9, 0.25))
        except Exception as e:       # noqa: BLE001
            log("键盘开会话按键失败：", repr(e))
            return ""
        title = uia_cur()
        if title and title_is_garbage(title):
            # 同 uia_send：Qt 卡顿时会把输入框 Name 填成「Klicken sie den text」，
            # 那不是真标题。当空串处理 → 走下面的数据库旁证，而不是拿它当成功。
            title = ""
        if not title and username:
            # UIA 假死时读不到标题，但会话可能真的开对了。用数据库旁证确认一次：
            # 目标会话刚被打开 → SessionTable 里的 sort_timestamp 会被刷新
            # （**不是 last_timestamp**：那是最后一条消息的时间，对方刚发过言就
            # 一直满足，等于没验，详见 _session_sort_ts 的注释）。
            # 确认不了才返回空串（交给上层走慢路径），确认得到就当成功。
            # 这样「无障碍树没物化」不再必然把一条 3 秒的发送拖成 40 秒
            # （日志实证：19.9 秒失败 → 重试只花 1.7 秒就发出去了，同一个会话）。
            if _keyboard_target_confident(name, username):
                log("键盘开会话：读不到标题，但数据库确认已切到目标会话，继续")
                return name
        return title

    def _open_chat_by_search(who, keys, username=""):
        """首选切会话：搜索框 + 回车（不点 cell）。成功且标题校验通过返回 True。

        逐个候选名试（who 优先，再 keys 里的别名），打开后立刻用 title_matches
        校验，开错就按 Esc 收掉换下一个。全程不碰 UIA 的鼠标点击。
        """
        candidates = []
        if who:
            candidates.append(who)
        for k in (keys or []):
            if k and k not in candidates:
                candidates.append(k)
        for name in candidates:
            opened = _keyboard_search_open(name, username)
            if not opened:
                continue
            if (title_matches(opened, who)
                    or any(title_matches(opened, k) for k in (keys or []) if k)
                    or _looks_like_same_group(opened, username)):
                return True
            # 打开的不是目标（模糊匹配命中别家），Esc 关掉下拉，试下一个候选
            try:
                import ctypes
                import win32con
                ctypes.windll.user32.keybd_event(win32con.VK_ESCAPE, 0, 0, 0)
                ctypes.windll.user32.keybd_event(win32con.VK_ESCAPE, 0, 2, 0)
            except Exception:
                pass
            time.sleep(0.2)
        return False

    def keyboard_send(text, chat_display_name, chat_username=""):
        """完全不依赖 UIA 的发送通道：Ctrl+F 搜索会话 → 粘贴 → 回车 → 回读数据库确认。

        为什么需要它：UIA 依赖微信的 accessibility gate，微信跑久了/窗口状态怪的时候
        整条路都会挂（见 recover_uia 的注释）。键盘通道只用 Win32 按键 + 剪贴板，
        走的是微信自己的搜索框，不碰 accessibility。
        代价：会抢前台、慢一些，所以只在 UIA 真的发不出去时用。
        """
        try:
            import ctypes
            import win32api          # noqa: F401
            import win32clipboard
            import win32con
            import win32gui
            user32 = ctypes.windll.user32
        except Exception as e:                     # noqa: BLE001
            log("键盘通道不可用（缺少 win32 模块）：", repr(e))
            return False

        # 函数开头先看一眼窗口：键盘通道会抢前台、盲发按键，窗口不正常时
        # 这些按键会直接打进「安全访问·环境异常」的验证弹窗里。
        if not wx_window_healthy():
            wx_gate_skip_log("键盘发送")
            return False

        hwnd = find_weixin_hwnd()
        if not hwnd:
            log("键盘通道：找不到微信主窗")
            return False

        def fg():
            return user32.GetForegroundWindow()

        # 抢前台：单独 SetForegroundWindow 会被前台锁拒绝，先按一下 ALT 解锁
        if fg() != hwnd:
            user32.keybd_event(win32con.VK_MENU, 0, 0, 0)
            time.sleep(0.05)
            user32.SetForegroundWindow(hwnd)
            time.sleep(0.2)
            user32.keybd_event(win32con.VK_MENU, 0, 2, 0)
            time.sleep(0.2)
        if fg() != hwnd:
            try:
                user32.SwitchToThisWindow(hwnd, True)
                time.sleep(0.3)
            except Exception:
                pass
        if fg() != hwnd:
            log("键盘通道：抢不到前台，放弃这次（UIA 也不可用时这条就发不出去了）")
            return False

        def set_clip(t):
            for _ in range(5):
                try:
                    win32clipboard.OpenClipboard()
                    break
                except Exception:                  # noqa: BLE001
                    time.sleep(0.1)
            try:
                win32clipboard.EmptyClipboard()
                win32clipboard.SetClipboardData(win32clipboard.CF_UNICODETEXT, t)
            finally:
                win32clipboard.CloseClipboard()

        def tap(vk, mods=()):
            for m in mods:
                user32.keybd_event(m, 0, 0, 0)
            user32.keybd_event(vk, 0, 0, 0)
            user32.keybd_event(vk, 0, 2, 0)
            for m in reversed(mods):
                user32.keybd_event(m, 0, 2, 0)
            # 同上：固定 0.12 秒改成带抖动的间隔，别让按键节奏成为可识别的签名。
            time.sleep(human_spread(0.12, 0.6))

        ox, oy, W, H = _win_client_rect(find_weixin_hwnd() or 0)
        try:
            # ① 打开搜索框（截图确认；Ctrl+F 在这台机器上不管用，见 _open_search_box）
            if not _open_search_box(find_weixin_hwnd() or 0):
                log("键盘通道：搜索框打不开（Ctrl+F 和点搜索框都不行），这条不发；"
                    "宁可慢一点，也不能把会话名当消息发出去")
                return False
            try:
                before = _shot_region(ox, oy, W, H) if (W and H) else None
            except Exception:
                before = None
            set_clip(chat_display_name)
            tap(ord("V"), (win32con.VK_CONTROL,))
            # 粘贴会话名到搜索框后的等待：固定 1.0 秒 → 0.75~1.25 秒
            time.sleep(human_spread(1.0, 0.25))
            # ②.4 贴进去的名字必须在搜索区，不能在聊天输入框里 ——
            #      那正是 2026-11-15 02:11 把「文件传输助手」发进私聊的机制。
            if before is not None:
                try:
                    mid = _shot_region(ox, oy, W, H)
                    into_chat = _region_diff(before, mid, _chat_input_band(W, H))
                    into_search = _region_diff(before, mid, _search_dropdown_band(W, H))
                    if into_chat >= 3.0 and into_chat >= into_search:
                        tap(win32con.VK_ESCAPE)
                        log("键盘通道：会话名被贴进了聊天输入框（聊天区 %.1f > 搜索区 %.1f），"
                            "已收掉，这条不发（避免把会话名当消息发出去）" % (into_chat, into_search))
                        return False
                except Exception:
                    pass
            tap(win32con.VK_RETURN)          # ② 打开会话
            # 回车到会话打开的固定 0.9 秒 → 0.68~1.13 秒
            time.sleep(human_spread(0.9, 0.25))
            # ②.5 先确认打开的是不是目标会话，再粘贴正文。
            #      微信搜索是模糊匹配：「Deepseek」第一条很可能是「Deepseek_4PRO」，
            #      不确认就直接粘贴+回车 = 回错人（2026-10-25 20:05 那次就是这条路径）。
            cur_title = uia_cur()
            if cur_title:
                if not (title_matches(cur_title, chat_display_name)
                        or _looks_like_same_group(cur_title, chat_username)):
                    tap(win32con.VK_ESCAPE)
                    log("[!] 键盘通道：打开的是「%s」，不是「%s」，这条不发（避免回错人）"
                        % (cur_title, chat_display_name))
                    return False
            elif not ALLOW_UNVERIFIED_KEYBOARD:
                # UIA 读不到标题时，以前直接放弃 —— 而键盘通道正是「UIA 坏了」才启用的，
                # 于是这条兜底必然自杀（实测 409 次进兜底只有 23 次成功）。
                # 这里改用一个不依赖 accessibility 的旁证：微信搜索框打开的第一个会话
                # 如果就是目标会话，它的 draft（会话预览）会立刻变成「[草稿]」。
                # 仍不能确认时，退回原来的保守做法（不发），但把原因说清楚。
                if not _keyboard_target_confident(chat_display_name, chat_username):
                    tap(win32con.VK_ESCAPE)
                    log("键盘通道：UIA 读不到当前会话，改用数据库也确认不了发给谁，这条不发"
                        "（确实要强行发：wechat.allowUnverifiedKeyboard = true）")
                    return False
            set_clip(text)                    # ③ 粘贴正文
            tap(ord("V"), (win32con.VK_CONTROL,))
            # 「粘贴完到按回车」原来是固定 0.4 秒 —— 这一步最像机器人
            # （字瞬间出现、固定等 0.4 秒、立刻回车）。抖 40% 打散它。
            time.sleep(human_spread(0.4, 0.4))
            tap(win32con.VK_RETURN)          # ④ 发送
        except Exception as e:                 # noqa: BLE001
            log("键盘通道按键失败：", repr(e))
            return False

        # ⑤ 回读数据库确认这条真的发出去了（搜错会话时能立刻发现）
        for _ in range(8):
            # 回读轮询的固定 0.5 秒也抖一下：定时器节拍完全均匀同样是脚本特征。
            time.sleep(human_spread(0.5, 0.4))
            try:
                msgs = db.get_messages(chat_username or chat_display_name, limit=3) or []
            except Exception:
                msgs = []
            for m in msgs:
                if str(m.get("content") or "").strip()[:12] == str(text).strip()[:12]:
                    return True
        log("键盘通道：按键发了，但数据库里没确认到（可能发到了别的会话），这条按失败处理")
        return False

    def send_text(text, chat_display_name, chat_username="", force=False, quote_text=None):
        # 所有 COM/UIA/窗口动作都串行进 UI 线程，禁止跨线程（见 ui_call 的注释）
        try:
            return ui_call(lambda: _send_text_impl(text, chat_display_name, chat_username, force, quote_text), timeout=UI_TIMEOUT_TEXT, label='发送文字')
        except UITimeout as e:
            log("[!] %s" % e)
            return False
        except Exception as e:                 # noqa: BLE001
            # ui_call 会把 UI 线程里的异常原样抛回来（`raise box["e"]`）。
            # 发送链路上任何没预料到的异常（库改版、控件树变了、DB 读失败）
            # 都不该把调用它的后台线程一起带走 —— 那些线程是 while True，
            # 一死就永久失效（主动搭话/分享/追问从此不动作，进程却还活着）。
            # 这里统一降级成「这条失败」，让上层照常走下一轮。
            log("[!] 发送异常，这条按失败处理：", repr(e))
            _LAST_FAIL["why"] = "exception"
            _LAST_FAIL["error"] = repr(e)
            return False

    def _send_text_impl(text, chat_display_name, chat_username="", force=False, quote_text=None):
        nonlocal gui
        if chat_username and chat_dead(chat_username):
            left = int(max(0, dead_chats_until.get(chat_username, 0) - time.time()))
            # 一条回复常常拆成 2~4 个气泡，每个气泡都会走到这里。
            # 以前每个气泡打一行「跳过」，一轮失败能刷十几行一样的字；
            # 现在一轮冷却只提示一次，写清还要等多久。
            if chat_username not in dead_logged:
                dead_logged.add(chat_username)
                log("这个会话刚发失败，接下来 %d 秒先不发（这期间的回复会被跳过）：%s"
                    % (left, chat_display_name))
            return False
        if chat_username and not group_is_alive(chat_username):
            mark_dead(chat_username, "群里已经没有我了")
            return False
        # 重名检查：微信的搜索/开会话是按名字匹配的，两个同昵称好友（或两个同名群）会点错。
        # 不能确认是哪一个，就这条不发 —— 宁可不说，也不要说到别人那里。
        if SKIP_AMBIGUOUS and chat_display_name:
            dup = sessions_by_name(chat_display_name)
            if len(dup) > 1:
                log("[!] 会话名「%s」不唯一（%d 个同名会话：%s），这条不发，避免回错人"
                    % (chat_display_name, len(dup), "、".join(dup[:3])))
                return False
        if not force and (AWAY["on"] or away_active() or game_running() or foreground_is_fullscreen()):
            with pending_lock:
                pending_replies[chat_username or chat_display_name] = (text, chat_display_name, chat_username, time.time())
            log("你在游戏/全屏程序里，回复先排队，等你退出再发：", chat_display_name)
            return True
        # 动手之前先看微信窗口正常不正常：掉登录 / 弹「安全访问·环境异常」验证时
        # with_window_on_top 会把验证窗拉到前台置顶，然后继续往弹窗里粘贴会话名、
        # 按回车（等于对验证流程乱打字），而日志只会写「UIA 发送未成功」，
        # 把风控伪装成 UIA 故障。这里早退，别碰窗口。
        if not wx_window_healthy():
            wx_gate_skip_log("UIA 发送")
            return False
        with send_lock:
            if not force and (AWAY["on"] or away_active() or game_running() or foreground_is_fullscreen()):
                with pending_lock:
                    pending_replies[chat_username or chat_display_name] = (text, chat_display_name, chat_username, time.time())
                log("游戏/全屏中，先排队：", chat_display_name)
                return True
            ensure_gui()
            # ⓪ 引用回复（引用对方那条消息）——比普通发送慢，失败自动回退
            if quote_text and QUOTE_REPLY:
                try:
                    if with_window_on_top(lambda: gui.quote_msg(text, who=chat_display_name, target_text=quote_text, verify=False)):
                        log("引用回复成功 →", chat_display_name)
                        return True
                except Exception as e:
                    log("引用回复失败，回退普通发送：", repr(e))
            # ① 首选 UIA：稳定、快，不依赖 OCR 找发送按钮
            t_start = time.time()

            def done(how):
                """统一收尾：回读数据库，确认这句话真落在目标会话里。

                串台时这里读不到 —— 撤不回来，但能立刻在日志里喊出来，
                连续两次就把这个会话停一会儿，别继续往错的人那里发。
                返回 True 表示「这条已经处理过」，不让上层重试（避免同一句话发两遍）。
                """
                # 记下「这个会话刚被成功打开过」：后面的表情包/语音条附件
                # 就能跳过 open_chat，不碰会挂死的 UIA 树遍历（见 _chat_already_open）
                res = True
                if VERIFY_SEND:
                    res = verify_sent_locally(chat_username, chat_display_name, text, seconds=VERIFY_TIMEOUT_SEC)
                if res is not False:
                    # 只有真在目标会话里落到库（或明确读不到库）才敢说「会话开着」；
                    # 回读失败 = 可能串台，这时候跳过 open_chat 会让附件发错人
                    LAST_TEXT_OK.update(who=chat_display_name, user=chat_username or "",
                                        ts=time.time())
                    # 发成功了就把「连续落到错误会话」的计数清掉
                    _WRONG_CHAT_STREAK["n"] = 0
                if res is False:
                    n = verify_misses.get(chat_username, 0) + 1
                    verify_misses[chat_username] = n
                    # 尾部带上「最近一次真实失败原因」。为什么要用 _LAST_FAIL 这个快照：
                    # 走到这里说明 uia_send 返回了 True（消息「看起来发了」），
                    # 而 _SEND_FAIL 在每轮尝试开始时就清空了，此刻恒为空串。
                    # 真正有用的信息是「上一条为什么失败」——是 UIA 抽风，
                    # 还是「打开的就是错的会话」（风控/掉登录）。
                    _why_now = str(_LAST_FAIL.get("why") or "")
                    log("[!] 按「%s」发了，但在目标会话「%s」里没读到这条（第 %d 次）—— 可能回错人了%s"
                        % (how, chat_display_name, n,
                           ("（最近一次失败原因：%s）" % _why_now) if _why_now else ""))
                    if n >= 2:
                        mark_dead(chat_username, "连续两次发完在目标会话里查不到")
                else:
                    if res is None:
                        log("发送成功（%s，%.1fs）→ %s（没读到数据库，没做二次确认）"
                            % (how, time.time() - t_start, chat_display_name))
                    else:
                        verify_misses.pop(chat_username, None)
                        log("发送成功（%s，%.1fs）→ %s" % (how, time.time() - t_start, chat_display_name))
                fail_streak.pop(chat_username, None)
                return True
            uia_available = False
            try:
                uia_available = gui._get_uia() is not None
            except Exception:
                uia_available = False
            for attempt in (1, 2):
                t_att = time.time()
                _SEND_FAIL["why"] = ""
                _SEND_FAIL["got"] = ""
                try:
                    if with_window_on_top(lambda: uia_send(text, chat_display_name, chat_username)):
                        return done("UIA")
                    log("UIA 发送未成功（第 %d 次，%.1fs），准备重试" % (attempt, time.time() - t_att))
                except Exception as e:
                    log("UIA 发送异常（第 %d 次，%.1fs）：%r" % (attempt, time.time() - t_att, e))
                # 名字对不上：重试、重激活、键盘兜底都只会用同一个名字再错一次。
                # 实测这类重试每轮 10~13 秒（UIA 搜到错的人 + 树遍历），
                # 连兜底一共白花 20~40 秒，最后这条还是发不出去。
                if _SEND_FAIL.get("why") == "wrong-chat":
                    log("会话「%s」在微信里对不上（真正打开的是「%s」），"
                        "不再重试、不再兜底，这条直接放弃（省掉后面约 20 秒的空转）"
                        % (chat_display_name, _SEND_FAIL.get("got") or "?"))
                    # 「疑似风控」可观测化（2026-11-15 加）。
                    # 为什么放在这里：wrong-chat 是 uia_send 判出来的，它 return False
                    # 之后这条消息直接放弃、根本不会再进 done()，所以只能在这里计数。
                    # 单条落到错误会话可能只是名字重了/搜错了；但短时间内连续 3 次
                    # 全都是 wrong-chat，基本不可能是巧合 —— 微信弹了「安全访问 /
                    # 环境异常」验证、或者掉了登录时，会话列表和搜索结果会整体错位，
                    # 表现就是「每一条都打开错的会话」。以前这种情况日志只写
                    # 「UIA 发送未成功」，看着像 UIA 坏了，风控被伪装成技术故障。
                    _now_risk = time.time()
                    # 超过 10 分钟就重新计数：早上那 3 次跟现在无关
                    if _now_risk - float(_WRONG_CHAT_STREAK.get("ts") or 0.0) > 600:
                        _WRONG_CHAT_STREAK["n"] = 0
                    _WRONG_CHAT_STREAK["n"] = int(_WRONG_CHAT_STREAK.get("n") or 0) + 1
                    _WRONG_CHAT_STREAK["ts"] = _now_risk
                    # 只在刚好第 3 次时喊一次：之后每错一次都喊会把日志刷满，
                    # 真要人工介入的时候反而找不到。10 分钟窗口过了会重新计数，
                    # 那时再连错 3 次会重新告警。
                    if _WRONG_CHAT_STREAK["n"] == 3:
                        log("[!] 连续 3 次发送都落到错误会话 —— 疑似微信弹出安全验证/掉登录，建议立刻人工看一眼窗口，先别再发")
                    if chat_username:
                        fail_streak[chat_username] = fail_streak.get(chat_username, 0) + 1
                    return False
                # 两次尝试之间的固定 0.5 秒 → 0.3~0.7 秒（连重试节拍也不该是等距的）
                time.sleep(human_spread(0.5, 0.4))
            # 不论刚才「看起来」能不能用，都强制重激活一次再试。
            # gate byte 被归零时 _get_uia() 常常还回一个假活引擎，而它直接返回 None 时
            # 更需要这一步；旧逻辑只在 uia_available 为真时才重激活，正好把最需要它的场景跳过
            # （2026-10-25 20:05 就是这样：UIA 两次 0.4 秒失败 → 直接掉进会卡死的 OCR）。
            if recover_uia("发送失败" if uia_available else "UIA 不可用"):
                try:
                    if with_window_on_top(lambda: uia_send(text, chat_display_name, chat_username)):
                        return done("重激活 UIA")
                except Exception as e:            # noqa: BLE001
                    log("重新激活后仍失败：", repr(e))
            log("UIA 发不出去，走键盘兜底（不走 OCR：它在这台机器会卡在截屏）：", chat_display_name)
            # 2026-11-06 修：UIA 那一枪可能已经发出去了，只是数据库回读没跟上
            # （回车按了、界面发了、库里还没落盘）。这时再走键盘通道 = 同一句话发两遍。
            # 掉进兜底之前先再确认一次。
            if VERIFY_SEND:
                try:
                    if verify_sent_locally(chat_username, chat_display_name, text, seconds=2.0) is True:
                        return done("UIA（补确认）")
                except Exception:
                    pass
            # ①.5 键盘兜底：完全不碰 accessibility（Ctrl+F 搜索会话 → 粘贴 → 回车），
            #      并用数据库回读确认。OCR 这条路会卡在截屏，所以先试它。
            if KEYBOARD_FALLBACK:
                if keyboard_send(text, chat_display_name, chat_username):
                    return done("键盘通道")
            # ② 兜底：仅当 UIA 不可用、且明确打开了 wechat.ocrFallback 时才走 OCR。
            #    注意：OCR 这条路在这台机器上会卡死在 PIL.ImageGrab.grab 截屏里
            #    （data/bridge-hang.log 有栈），以前直接拖到 40 秒看门狗把整个桥接
            #    os._exit(2) 重启；这里给它 25 秒，超时就放弃这一条。
            if OCR_FALLBACK and not uia_available:
                try:
                    try:
                        ensure_gui()
                    except Exception as e:
                        log("重建窗口驱动失败：", repr(e))
                    # OCR 走 send_msg：也是窗口 + 截屏，必须进 UI 线程；
                    # 超时由 ui_call 兜着，卡住也不会拖死整个进程。
                    resp = ui_call(
                        lambda: with_window_on_top(
                            lambda: gui.send_msg(text, chat_display_name, True)),
                        timeout=25.0, label="OCR 兜底发送")
                    if bool(resp):
                        return done("OCR")
                    log("兜底发送失败：%s" % resp)
                except UITimeout as e:
                    log("OCR 兜底超时（卡在截屏），放弃这条，等下次消息：%s" % e)
                except Exception as e:
                    log("兜底发送异常：%r" % e)
            if chat_username:
                fail_streak[chat_username] = fail_streak.get(chat_username, 0) + 1
                if fail_streak[chat_username] >= 2:
                    # 短停而不是 15 分钟：走到这里绝大多数是 UIA 自己抽风
                    # （引擎假死、可访问性被关），跟这个会话有没有问题无关。
                    # 真会话问题（被移出群、发完查不到）另有三处专门的长停。
                    fail_streak[chat_username] = 0
                    mark_dead(chat_username, "连续发送失败", transient=True)
            log("发送最终失败，请把微信窗口保持在桌面、别最小化；内容：", text[:30])
            return False

    def send_at(member, text, chat_display_name, chat_username=""):
        # 所有 COM/UIA/窗口动作都串行进 UI 线程，禁止跨线程（见 ui_call 的注释）
        try:
            return ui_call(lambda: _send_at_impl(member, text, chat_display_name, chat_username), timeout=UI_TIMEOUT_TEXT, label='@ 成员')
        except UITimeout as e:
            log("[!] %s" % e)
            return False

    def send_at_many(members, text, chat_display_name, chat_username=""):
        """一条消息里 @ 多个人（2026-11-27 用户要求「一个文本中可以@多个人」）。

        实现：在同一个输入框里依次键入「@」→ 在成员弹层里点人 → 再键入下一个「@」。
        微信的输入框会把每个选中的人都变成一个真正的 @ 提醒，最后统一发出去。
        如果第一个都选不中就直接返回 False，让调用方退回普通文本发送。
        """
        names = [str(m or "").strip() for m in (members or []) if str(m or "").strip()]
        if not names:
            return False
        if len(names) == 1:
            return send_at(names[0], text, chat_display_name, chat_username)
        try:
            return ui_call(lambda: _send_at_many_impl(names, text, chat_display_name, chat_username),
                           timeout=UI_TIMEOUT_TEXT * 2, label='@ 多人')
        except UITimeout as e:
            log("[!] %s" % e)
            return False

    def _send_at_many_impl(members, text, chat_display_name, chat_username=""):
        """@ 多人的真正实现（必须在 UI 线程里跑）。

        流程（和 guia.at_member 一样的原语，只是重复选人）：
          打开会话 → 聚焦输入框 → 键入「@」→ OCR 成员弹层点人 → 再输入「@」选下一个 → 打正文 → 发送。
        guia.at_member 只会选一个人，这里用它暴露的原语自己拼，不改第三方库。
        """
        nonlocal gui
        if not members or not text:
            return False
        if chat_username and (chat_dead(chat_username) or not group_is_alive(chat_username)):
            return False
        if AWAY["on"] or away_active() or game_running() or foreground_is_fullscreen():
            with pending_lock:
                pending_replies[chat_username or chat_display_name] = (text, chat_display_name, chat_username, time.time())
            log("你在游戏/全屏程序里，@ 回复先排队：", chat_display_name)
            return True
        if SKIP_AMBIGUOUS and chat_display_name and len(sessions_by_name(chat_display_name)) > 1:
            log("会话名「%s」不唯一，先不 @，退回普通发送" % chat_display_name)
            return False
        cur_now = uia_cur()
        if cur_now and not (title_matches(cur_now, chat_display_name)
                            or _looks_like_same_group(cur_now, chat_username)):
            log("[!] 当前会话是「%s」，不是「%s」，先不 @，退回普通发送" % (cur_now, chat_display_name))
            return False
        def _run_many():
            ensure_gui()
            try:
                if not gui.ensure_visible():
                    log("[!] 微信窗口不可见（可能锁屏/会话断开）")
                    return False
                if chat_display_name:
                    gui.open_chat(chat_display_name)
                    time.sleep(0.8)
                if not gui.focus_input():
                    log("[!] 输入框不可用")
                    return False
                picked = []
                for idx, member in enumerate(members):
                    if idx > 0:
                        time.sleep(0.5)
                    gui._input.type_unicode('@')
                    time.sleep(0.9)
                    box = gui.get_input_box()
                    popup = (gui.right_pane_left,
                             max(80, (box[1] if box else int(gui.render_h * 0.49)) - 500),
                             gui.render_w,
                             (box[1] if box else int(gui.render_h * 0.77)))
                    items = gui.ocr(popup)
                    pt = None
                    for t, x, yy, w, h in items:
                        if member in t or t.startswith(member):
                            # 和 guia.at_member 一样，用 rhythm.point 在框内取一个不太居中的点
                            try:
                                from wechatauto import rhythm as _r
                                pt = _r.point((x, yy, x + w, yy + h))
                            except Exception:
                                pt = ((x + w) // 2, (yy + h) // 2)
                            break
                    if not pt:
                        log("没在成员列表里找到：%s" % member)
                        break
                    gui.wx_click(gui.origin_x + pt[0], gui.origin_y + pt[1])
                    time.sleep(0.6)
                    picked.append(member)
                if not picked:
                    return False
                if not gui.input_text(text):
                    log("[!] 输入消息正文失败")
                    return False
                gui.click_send()
                log("已 @ %s → %s" % ("、".join(picked), chat_display_name))
                LAST_TEXT_OK.update(who=chat_display_name, user=chat_username or "", ts=time.time())
                return bool(picked)
            except Exception as e:
                log("@ 多人异常：", repr(e))
                return False

        # 2026-11-27 补齐：单人 @ 走 with_window_on_top + _timebox，
        # 多人这条以前漏了 —— 窗口没在前台/被别的窗口挡住时，点击会打到别处；
        # UIA 假死时也没有闹钟兜住。这里补上同样的保护。
        with send_lock:
            return bool(with_window_on_top(lambda: _timebox("@ 多人", 40, _run_many)))

    def _send_at_impl(member, text, chat_display_name, chat_username=""):
        """在群里真 @ 某个成员（UI 选人），失败返回 False 让调用方退回普通发送。"""
        nonlocal gui
        if not member or not text:
            return False
        if chat_username and (chat_dead(chat_username) or not group_is_alive(chat_username)):
            return False
        if AWAY["on"] or away_active() or game_running() or foreground_is_fullscreen():
            with pending_lock:
                pending_replies[chat_username or chat_display_name] = (text, chat_display_name, chat_username, time.time())
            log("你在游戏/全屏程序里，@ 回复先排队：", chat_display_name)
            return True
        # 只在「已经确认是目标会话」的群里 @：名字不唯一、或当前会话不对，就退回普通发送
        # （普通发送那条路自己会做重名检查和标题校验）。
        if SKIP_AMBIGUOUS and chat_display_name and len(sessions_by_name(chat_display_name)) > 1:
            log("会话名「%s」不唯一，先不 @，退回普通发送" % chat_display_name)
            return False
        cur_now = uia_cur()
        if cur_now and not (title_matches(cur_now, chat_display_name)
                            or _looks_like_same_group(cur_now, chat_username)):
            log("[!] 当前会话是「%s」，不是「%s」，先不 @，退回普通发送" % (cur_now, chat_display_name))
            return False
        with send_lock:
            ensure_gui()
            try:
                ok = bool(with_window_on_top(lambda: _timebox(
                    "@ 成员", 25,
                    lambda: gui.at_member(member, text, who=chat_display_name, verify=False))))
                if ok:
                    log("已 @ %s → %s" % (member, chat_display_name))
                    LAST_TEXT_OK.update(who=chat_display_name, user=chat_username or "",
                                         ts=time.time())
                    return True
                log("@ 成员失败（%s），改用普通发送" % member)
            except Exception as e:
                log("@ 成员异常：", repr(e))
        return False

    def ensure_chat_open(who, username=""):
        # 所有 COM/UIA/窗口动作都串行进 UI 线程，禁止跨线程（见 ui_call 的注释）
        try:
            return ui_call(lambda: _ensure_chat_open_impl(who, username), timeout=60.0, label='切会话')
        except UITimeout as e:
            log("[!] %s" % e)
            return False

    def _ensure_chat_open_impl(who, username=""):
        """把微信切到目标会话（只切会话，不发送任何东西），成功返回 True。

        语音条必须先把会话打开：输入面板和工具栏只属于当前聊天，
        没打开会话时截出来的画面是空白页，量不到麦克风。
        注意 wechatauto 的 UIA 驱动 open_chat() 只吃**字符串**（传列表会
        AttributeError: 'list' object has no attribute 'strip'），所以这里挑一个名字传。
        """
        u = UIA_CACHE["u"]
        try:
            with gui_lock:
                fresh = gui._get_uia() if gui is not None else None
            if fresh is not None:
                u = fresh
            UIA_CACHE["u"] = u
        except Exception:
            u = UIA_CACHE["u"]
        if u is None:
            return False
        target = str(who or username or "").strip()
        if not target:
            return False
        for attempt in range(2):
            t_hit = _TIMEBOX_HIT["ts"]
            try:
                try:
                    u.back_to_chat_tab()       # 先收掉可能开着的搜索下拉，免得匹配到搜索结果
                except Exception:
                    pass
                # 首选：搜索框 + 回车（不点结果 cell），点 cell 在自绘控件上老点不中
                if _open_chat_by_search(who, aliases_for(username, who), username):
                    ok = True
                else:
                    # open_chat 里的 UIA 树遍历在引擎假死时会永久阻塞：
                    # 上 15 秒闹钟，超时就放弃这条（不重启整个桥接），异步把引擎救回来
                    ok = bool(_timebox("切会话(%s)" % target[:12], 15,
                                       lambda: u.open_chat(target)))
            except Exception as e:            # noqa: BLE001
                log("切会话失败：", repr(e))
                ok = False
            if ok:
                time.sleep(0.5)
                # 先确认真的切过去了，再写 open_cache。
                # 2026-11-06 修：以前不问结果就写 `open_cache[username] = cur or who`，
                # 只要 open_chat 返回 True 就当成「已经在目标会话里」；而 uia_send 会拿
                # 这条缓存跳过复核，于是「记错了会话」会被一路当成正确身份，附件发错人。
                cur = ""
                try:
                    cur = str(_timebox("读当前会话", 8, lambda: u.current_chat()) or "")
                except Exception:
                    cur = ""
                if cur and not (title_matches(cur, who)
                                or _looks_like_same_group(cur, username)):
                    log("[!] 切会话后读到的当前会话是「%s」，不是「%s」，不当成成功" % (cur[:24], who[:24]))
                    return False
                if username and cur:
                    open_cache[username] = cur
                return True
            # 闹钟刚超时过 → 引擎还在假死，重试也是白等 15 秒，直接放弃
            if _TIMEBOX_HIT["ts"] != t_hit:
                return False
            # 切会话重试间隔：固定 0.6 秒 → 0.36~0.84 秒
            time.sleep(human_spread(0.6, 0.4))
        return False

    def attachment_ok(chat_username):
        """发附件前的公共检查：会话还活着、你现在没在游戏/全屏。

        注意这里**不**拿 ui_input_ok() 一票否决：远程桌面断开时点击会被系统丢掉，
        但图片/文件靠「输入框已有焦点 + 粘贴 + 回车」还能发出去（实测 07:21 成功过），
        一刀切会把本来能发的表情包也拦掉。语音条必须点按钮，单独在录音前判。
        """
        if chat_username and (chat_dead(chat_username) or not group_is_alive(chat_username)):
            return False
        if SELFTEST_ATTACH["on"]:
            return True
        if AWAY["on"] or away_active() or game_running() or foreground_is_fullscreen():
            return False
        return True

    def sticker_path(name):
        """情绪名 / 文件名 → 一张表情包的路径；找不到返回 None。"""
        raw = str(name or "").strip().strip("[]【】").strip()
        if not raw:
            return None
        if os.path.isfile(raw):
            return raw
        if not os.path.isdir(STICKER_DIR):
            return None
        exts = (".png", ".gif", ".jpg", ".jpeg", ".webp")
        try:
            entries = sorted(os.listdir(STICKER_DIR))
        except Exception:
            return None
        exact, fuzzy = [], []
        for name2 in entries:
            full = os.path.join(STICKER_DIR, name2)
            if os.path.isdir(full):
                files = [os.path.join(full, f) for f in sorted(os.listdir(full)) if f.lower().endswith(exts)]
                if not files:
                    continue
                if name2 == raw:
                    exact = files
                elif raw in name2 or name2 in raw:
                    fuzzy = fuzzy or files
            elif name2.lower().endswith(exts):
                stem = os.path.splitext(name2)[0]
                if stem == raw:
                    exact = exact or [full]
                elif raw in stem:
                    fuzzy = fuzzy or [full]
        pool = exact or fuzzy
        return random.choice(pool) if pool else None

    def refresh_geometry(gui_obj):
        """点附件前把窗口位置重读一遍。

        库只在初始化时记一次 origin_x/origin_y/render_w/render_h；窗口一旦被拖过、
        最大化过或被我自己的 normalize_window 挪过，后面所有 wx_click 和截图都会整体
        错位十几像素——表现就是「点了没反应」「工具栏里找不到麦克风」。发附件前重读一次
        GetWindowRect(render_hwnd) 成本极低，能避免这种鬼打墙。
        """
        try:
            import ctypes as _ct
            from ctypes import wintypes as _wt
            u = _ct.windll.user32
            hwnd = getattr(gui_obj, "render_hwnd", None) or getattr(gui_obj, "main_hwnd", None)
            if not hwnd:
                return
            r = _wt.RECT()
            u.GetWindowRect(hwnd, _ct.byref(r))
            w, h = r.right - r.left, r.bottom - r.top
            if w > 240 and h > 240:      # 只接受像窗口的矩形，别把 0 值写进去
                gui_obj.origin_x, gui_obj.origin_y = r.left, r.top
                gui_obj.render_w, gui_obj.render_h = w, h
        except Exception as e:            # noqa: BLE001
            log("重读窗口位置失败（沿用旧值）：", repr(e))

    # —— 附件（表情包/语音条）防卡死的核心：会话复用 + 闹钟 ——————————————————
    # 根因（BUGS #24）：微信把 accessibility gate byte 归零后，open_chat 里的 UIA
    # 树遍历（Exists/AutomationId）会**永久阻塞**。文字发送有「重激活 + 键盘兜底」
    # 两层保险，附件没有——以前一旦卡住，40 秒看门狗只能 os._exit(2) 重启整个桥接，
    # 表情包丢了、监听也断一次。现在两层防护：
    #   ① 会话复用：文字刚发成功的会话，UI 里一定还开着。把 gui._current_chat 指过去，
    #      库的 send_image/send_file 就会跳过 open_chat（剩下的探测/粘贴全是像素 +
    #      剪贴板路线，不碰 COM）；
    #   ② 闹钟：真要走 open_chat 的场合（自检、收藏表情、冷启动），放进守护线程里
    #      跑，15~30 秒不回来就放弃这一条附件并异步重激活 UIA，绝不拖到看门狗杀进程。
    LAST_TEXT_OK = {"who": "", "user": "", "ts": 0.0}
    _TIMEBOX_HIT = {"ts": 0.0}     # 最近一次闹钟超时的时刻（调用方据此放弃重试）

    def _chat_already_open(target, max_age=90.0):
        """最近 max_age 秒内刚成功发过文字/真@ 的会话，微信里一定还开着。"""
        who = str(target or "").strip()
        if not who:
            return False
        return (LAST_TEXT_OK["who"] == who
                and (time.time() - float(LAST_TEXT_OK["ts"] or 0.0)) <= max_age)

    def _timebox(label, seconds, fn):
        """给可能挂死的 UI 调用上闹钟。

        历史：这里以前每次 new 一个 `whale-timebox` 守护线程去跑
        `gui.send_image` / `open_chat`，超时就把它丢在后台再开一个线程
        `recover_uia`。那正是 0xC0000005 最直接的一条路 —— 临时线程连
        CoInitializeEx 都没调，却拿着 warmup 线程公寓里创建的 IUIAutomation
        指针去遍历树；超时丢在后台之后，那个线程还卡在 COM 调用里，而
        recover_uia 又在另一个线程去换引擎，接口指针被两边同时减引用。

        现在：已经是 UI 线程就直接跑（超时由外层 ui_call 管，见各入口的
        timeout=），不在 UI 线程就投递过去并等。单线程 = 不再有跨公寓问题。
        """
        if on_ui_thread():
            return fn()
        try:
            return ui_call(fn, timeout=seconds, label=label)
        except UITimeout:
            _TIMEBOX_HIT["ts"] = time.time()
            log("%s 卡了 %.0f 秒没回来（UIA 假死？），放弃这一条附件" % (label, seconds))
            # 重激活要排在 UI 线程的队列里：卡死的那条没回来之前它不会再执行，
            # 但一旦回来就会立刻把引擎救活，不会像以前那样在别的线程乱动引擎。
            try:
                ui_call(lambda: recover_uia("附件发送卡死"), timeout=5.0, label="排队重激活")
            except Exception:
                pass
            return False

    def send_sticker(name, chat_display_name, chat_username=""):
        # 所有 COM/UIA/窗口动作都串行进 UI 线程，禁止跨线程（见 ui_call 的注释）
        try:
            return ui_call(lambda: _send_sticker_impl(name, chat_display_name, chat_username), timeout=UI_TIMEOUT_ATTACH, label='发表情包')
        except UITimeout as e:
            log("[!] %s" % e)
            return False

    def _input_box_pixels(gui_obj):
        """统计输入框**内部**的 (彩色点, 深色点)；认不出返回 (-1, -1)。

        只扫输入框内部（y0+8 → y1-8），**不**向上多扫——库的
        `_input_box_has_color_draft`（guia.py:2278）会 `scan_y0 = max(100, y0-150)`
        往上多吃 150px，本机 H=890 实测输入框上沿 y=734、它的扫描区到 584，
        那 150px 是**消息区**：刚发出去的图片就在那儿，一判就是「草稿还在」，
        于是多按一次回车——输入框里若有残留文字，那一下就把文字发出去了。
        消息区也常有彩色头像/表情包，同样会污染判断。

        彩色点用来认图片缩略图（彩色），深色点用来认文件卡片
        （文件名/图标是深色，卡片本身是灰的）。
        """
        try:
            box = None
            # 2026-11-28：优先用 UIA 真实输入框矩形。库的 get_input_box() 是像素探针
            # 猜的，实测上沿偏 47px、左沿偏 34px（详见 _uia_input_rect 的注释），
            # 拿它当扫描区会把上方消息区算进来 —— 刚发出去的图片就在那儿，
            # 一判就是「草稿还在」，于是多按一次回车（输入框里若有残留文字就发出去了）。
            rect = _uia_input_rect(gui_obj)
            if rect:
                left, top, right, bottom = rect
                if (right - left) >= 60 and (bottom - top) >= 30:
                    x0, y0, x1, y1 = left, top, right, bottom
                    # UIA 给的是**屏幕**坐标，_grab_screen 正好也吃屏幕坐标
                    img = gui_obj._grab_screen((x0 + 12, y0 + 8, x1 - 12, y1 - 8))
                    px = img.load()
                    colored = 0
                    dark = 0
                    for yy in range(0, img.size[1], 4):
                        for xx in range(0, img.size[0], 4):
                            r, g, b = px[xx, yy][:3]
                            if abs(r - g) > 20 or abs(g - b) > 20 or abs(r - b) > 20:
                                colored += 1
                            # 空输入框是浅灰（约 200,200,200 → sum 600），文字/图标才更暗
                            if r + g + b < 450:
                                dark += 1
                    return (colored, dark)
            try:
                box = gui_obj.get_input_box()
            except Exception:
                box = None
            if not box:
                return (-1, -1)
            x0, y0, x1, y1 = box
            if x1 - x0 < 60 or y1 - y0 < 30:
                return (-1, -1)
            rel = (x0 + 12, y0 + 8, x1 - 12, y1 - 8)
            img = gui_obj._grab_screen(gui_obj._rel_to_screen(rel))
            px = img.load()
            colored = 0
            dark = 0
            for yy in range(0, img.size[1], 4):
                for xx in range(0, img.size[0], 4):
                    r, g, b = px[xx, yy][:3]
                    if abs(r - g) > 20 or abs(g - b) > 20 or abs(r - b) > 20:
                        colored += 1
                    # 空输入框是浅灰（约 200,200,200 → sum 600），文字/图标才更暗
                    if r + g + b < 450:
                        dark += 1
            return (colored, dark)
        except Exception:                      # noqa: BLE001
            return (-1, -1)

    def _has_image_draft(gui_obj, baseline=None):
        """输入框里是否还挂着「粘进去但没发出去」的图片草稿。

        为什么需要：2026-11-22 用户报「图片在聊天框里一直粘贴发不出来【不点enter】」。
        根因在库的 `_paste_attachment_and_send`（guia.py:2238）——它按完回车就
        `return True`，**从不确认图片真的发走了**；而「粘进草稿」和「回车发出」
        是两件事，回车被吞（SendInput 偶发丢失、焦点没就位）时图片就静静躺在
        输入框里，调用方还以为成功。文字发送早有读输入框的兜底（uia_send 里
        `_input_value(u)`），图片这边一直没有。

        判据：输入框内部彩色像素数，和发送前的基线比。
        baseline 传发送前测到的值 → 相对判断（明显比基线多才算有草稿）；
        传 None → 绝对判断，阈值放到 150（实测空框就有 47，不能卡太低），
        只在明确要补救时用。

        认不出（拿不到 box / 截图失败）一律当「没有草稿」：
        宁可少补一次回车，也不能因为读不到就重复发送。
        """
        colored, _dark = _input_box_pixels(gui_obj)
        if colored < 0:
            return False
        if baseline is not None and baseline >= 0:
            # 实测空输入框彩色点就有 47（边框抗锯齿/占位符），所以相对判断要留足余量
            return colored > baseline + 60
        return colored > 150

    def _has_attachment_draft(gui_obj, baseline=None):
        """输入框里是否还挂着附件草稿——图片或文件卡片都认。

        图片看彩色点；文件卡片是灰的，看深色点（文件名/图标）。

        传了 baseline 就必须**两种点都按相对基线**判，不能用绝对阈值：
        实测空输入框（1928x1088 窗口）彩色点就有 47、深色点 61 个
        （边框/占位符/圆角抗锯齿都算），绝对阈值 30 会把空框判成「有草稿」，
        于是每次发送都多按一次回车——正是要避免的误伤。
        baseline=None 时只在明确要补救的路径里用，阈值放到 120 兜底。
        """
        colored, dark = _input_box_pixels(gui_obj)
        if colored < 0:
            return False
        if baseline is not None and baseline >= 0:
            # 相对判断：明显比发送前多，才算「还挂着」
            return (colored > baseline + 60) or (dark > baseline + 60)
        return (colored > 120) or (dark > 160)

    def _clear_image_draft(gui_obj):
        """把粘在输入框里的残留附件草稿清掉，避免它挂在那里被后面某次回车带走。

        只按 Ctrl+A + Delete；万一清不掉也不抛异常——宁可留一张草稿在界面上，
        也不能因为清理动作本身把别的东西发出去。
        """
        try:
            inp = getattr(gui_obj, "_input", None)
            if inp is None:
                return False
            inp.key(0x41, ctrl=True)     # VK_A
            inp.key(0x2E)                # VK_DELETE
            return True
        except Exception:                    # noqa: BLE001
            return False

    def _restore_main_window(gui_obj):
        """把 GUI 的操作目标拉回微信**主窗**。

        2026-11-22 定位（用户报「图片里一直粘贴发不出来」的另一半原因）：
        库的 ``guia.py:1510`` 在「侧栏点不到 → 走搜索」时会 ``use_window(sub)``，
        把 ``main_hwnd`` 换成搜索出来的**独立聊天小窗**（标题形如「昵称与X的聊天记录」）。
        那个小窗一旦被关掉 / 被收起，``is_alive()``（``guia.py:927`` 就一句
        ``IsWindow(main_hwnd)``）立刻变 False，于是**之后所有附件发送都报**
        「微信窗口不可见（可能锁屏/会话断开）」—— 日志里 17:15:57、17:16:08、
        17:17:16 三条表情包/照片全挂在这上面，而文字发送完全正常（它不走 is_alive）。

        所以每发一个附件之前都先确认一次：主窗还在、且当前指向的不是主窗，就换回去。
        换回后 ``_find_render_window`` 会按主窗重新算渲染子窗口，
        ``_update_render_rect`` 跟着更新坐标，后续 click/paste 才落在主窗里。
        """
        try:
            main = find_weixin_hwnd()
        except Exception:
            main = 0
        if not main:
            return False
        try:
            usr = gui_obj._input._user32
            if not usr.IsWindow(main):
                return False
            cur = int(getattr(gui_obj, "main_hwnd", 0) or 0)
            if cur == main:
                return True
            if not gui_obj.use_window(main):
                return False
            log("附件发送前把操作目标拉回微信主窗（原来指向 hwnd=%s）" % cur)
            return True
        except Exception:
            return False

    def _conversation_seq(chat_username):
        """目标会话当前最大 sort_seq，作为「发完以后有没有真的多一条」的水位。"""
        if not chat_username:
            return 0
        try:
            rows = db.get_messages(chat_username, limit=1)
            return int(rows[0]["sort_seq"]) if rows else 0
        except Exception:
            return 0

    def _is_sent_image(m):
        """一条消息是不是「发出去的图片」，用于正向确认。

        2026-11-28 19:04 事故：gif 表情包发出去后，微信数据库并不把它存成
        ``type=='图片'``，而是 ``type=='文件/链接/卡片'``（内容是 appmsg，
        ``<type>8</type>`` + ``<fileext>gif</fileext>`` + ``<emoticonmd5>``）。
        原来的确认只认「图片」，于是 gif 表情**其实发出去了却恒判失败**，
        唤醒重发 3 次 → 群里收到 4 张一模一样的表情（实测 19:04:24/04:58/
        05:32/06:06 四条都是同一张 gif）。

        分类规则：
        - type=='图片'：静态图片（jpg/png），她拍的照片、表情包图片版；
        - type in ('文件/链接/卡片','文件','卡片') 且内容是 gif 动图：动图表情包；
          这里要求内容里有 ``emoticonmd5`` 或 ``fileext>gif`` 或 appmsg type=8，
          避免把「转发的文件/网页链接/视频号」误当成图片。
        - type=='动画表情'：别人发的动图也算图片消息（确认自己发时不用）。
        """
        t = str(m.get("type") or "")
        if t in ("图片", "动画表情"):
            return True
        if t in ("文件/链接/卡片", "文件", "卡片"):
            c = str(m.get("content") or "")
            if ("emoticonmd5" in c or "<fileext>gif</fileext>" in c
                    or "<type>8</type>" in c or "动画表情" in c):
                return True
        return False

    def _image_landed_in_db(chat_username, since_seq, timeout=12.0):
        """**正向确认**：数据库里出现了一条新的、自己发的图片消息。

        2026-11-28 实测事故（用户报「生成图片无法发送」）：图生成了、桥接也打了
        「已发照片」，但微信数据库里根本没有那条图片。原因是库 guia.py 的
        _paste_attachment_and_send 按完回车就无条件 return True —— 即使粘贴
        从没成功（窗口最小化到托盘时 Ctrl+V 落在隐藏窗口上，什么都没发生）；
        桥接这边又只用「输入框里没有彩色草稿」当成功，而「压根没粘进去」
        和「已经发出去了」两种情况输入框都是空的 → 必然误判成功。

        所以不能再靠「输入框空了」这种反向猜测，必须去数据库确认真的多了
        一条自己发的图片消息。chat_username 用的是真实会话 id（@chatroom 群号），
        不是显示名 —— search_contact(显示名) 对长群名返回 0 hits，会把水位
        算成 0、把历史图片当成新的，等于没验（库自带 verify=True 就是这个坑）。
        """
        if not chat_username:
            return False
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                for m in db.get_new_messages(chat_username, since_seq=since_seq, limit=10):
                    if not _is_sent_image(m):
                        continue
                    # 自己发的：sender_username 是本机 wxid，或 sender_id==2（库自标记）
                    if m.get("sender_username") == me or m.get("sender_id") == 2:
                        return True
            except Exception:
                pass
            time.sleep(0.5)
        return False

    def _image_landed_anywhere(since_ts, timeout=12.0):
        """**兜底正向确认**：不管发到哪个会话，只要数据库里出现了「我发的图片」就算。

        为什么需要它：``_username_by_display`` 反查真实会话 id 有时会失手 ——
        微信里没起名的群，显示名是「成员名用、连起来」（实测
        「南梁结局是北朝、冉某、应意然、*死李俊一、L.、你从未离去、KSLVDurin、
        <已脱敏-姓名>、沈赵维、于秋雨」），而群成员会进进出出、顺序也会变，今天拼出来
        已经是「Klicken sie den text、KSLVDurin、你从未离去、于秋雨、<已脱敏-姓名>、
        乐乐、H.M、L.、应意然、A、冉某、沈赵维」—— 对不上，反查返回空。

        没有真实 id 时 ``_image_landed_in_db`` 只能返回 False，于是「其实已经
        发成功」被当成失败，重试 3 次 → 群里收到 **4 张一样的图**。
        2026-11-28 16:06 自检实测就是这么连发 4 张的（库里
        1795853172/180/190/200 四条自己发的图片）。

        所以拿不到会话 id 时改用时间水位：扫描会话列表，找 create_time >= since_ts
        的、自己发的图片消息。宁可多扫几次数据库，也不能重复发图。
        """
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                for s in (db.get_sessions() or []):
                    u = s.get("username") or ""
                    if not u:
                        continue
                    try:
                        rows = db.get_messages(u, limit=3) or []
                    except Exception:
                        continue
                    for m in rows:
                        if not _is_sent_image(m):
                            continue
                        if not (m.get("sender_username") == me or m.get("sender_id") == 2):
                            continue
                        try:
                            if int(m.get("create_time") or 0) >= int(since_ts):
                                return True
                        except Exception:
                            continue
            except Exception:
                pass
            time.sleep(0.8)
        return False

    def _username_by_display(display):
        """从显示名反查真实会话 id（@chatroom 群号 / wxid），给数据库确认用。

        除了精确相等，还要接受「前缀对得上」：微信里没起名的群的显示名是
        成员名拼起来的，成员一变就对不上（见 ``_image_landed_anywhere`` 的注释）。
        这里用前 6 个字做粗匹配，够把同一个群认出来，又不会把两个群搞混
        （群名开头几乎不可能撞）。
        """
        if not display:
            return ""
        if display in sessions:
            return display
        for u in list(sessions.keys()):
            try:
                if display_name(u) == display:
                    return u
            except Exception:
                continue
        for u, n in list(name_cache.items()):
            if n == display:
                return u
        # 粗匹配：成员进出会让「成员名拼接」这种群显示名整个变样
        head = str(display)[:6]
        if len(head) >= 4:
            cands = []
            for u in list(sessions.keys()):
                try:
                    n = display_name(u) or ""
                except Exception:
                    continue
                if n[:6] == head:
                    cands.append((len(n), u))
            if len(cands) == 1:
                return cands[0][1]
            # 多个候选时优先群（@chatroom），群才是长拼接名
            groups = [c for c in cands if c[1].endswith("@chatroom")]
            if len(groups) == 1:
                return groups[0][1]
        return ""

    def _send_image_file_impl(path, label, chat_display_name, chat_username=""):
        """把本地图片当图片消息发出去（表情包、她自己生成的照片都走这里）。

        为什么抽出来：两条链路要完全一样的保护 —— 先确认微信窗口健康、再确认
        这个会话还能发、然后把会话切准（重名的群/人不能靠库的模糊匹配）、
        最后才是 send_image。以前表情包那份是复制粘贴的，新加一条链路很容易漏掉其中一步。
        """
        nonlocal gui
        if not wx_window_healthy():
            wx_gate_skip_log(label)
            return False
        if not path or not os.path.isfile(path):
            log("要发的图片不存在：%s" % (path or "(空)"))
            return False
        if not attachment_ok(chat_username):
            log("现在不方便发%s（你在游戏/全屏，或这个会话已经不能发了）" % label)
            return False
        with send_lock:
            ensure_gui()
            # 2026-11-22：库里搜索打开会话会把 main_hwnd 换成独立聊天小窗，
            # 小窗一关 is_alive() 就假死 → 附件全报「微信窗口不可见」。
            # 发之前先把它拉回主窗（详见 _restore_main_window 的注释）。
            _restore_main_window(gui)
            # 先确保微信窗口是「看得见、在前台」的：最小化 / 收在托盘时，
            # 切会话靠的是键盘 ctrl+f，作用在一个隐藏窗口上会直接卡死（实测卡满 60 秒）。
            # 文字发送一直有这层保护（with_window_on_top），图片这条以前只包了最后的 send_image。
            with_window_on_top(lambda: None)
            if not _chat_already_open(chat_display_name):
                if not ensure_chat_open(chat_display_name, chat_username):
                    log("[!] %s：切不到「%s」，这条不发（避免发错人）" % (label, chat_display_name[:20]))
                    return False
                # 2026-11-27（用户报「图片生成失败」，这是第二个真正的病根）：
                #   以前只有「最近刚发过文字」才把 gui._current_chat 指过去（见下面那块），
                #   走 ensure_chat_open 切过去的会话**没有人写这个字段**。于是紧接着
                #   库里的 send_image() 看到 who != _current_chat，就自己又调了一遍
                #   guia.py 的 _open_chat_and_settle() → open_chat() → UIA 树遍历，
                #   而那条路径没有闹钟，实测在这里永久阻塞（探针：>60 秒不返回，
                #   外层 ui_call 150 秒超时 →「发照片 超过 150 秒没返回（UIA 假死？）」
                #   → 整张图丢掉）。会话明明已经切好了，再开一遍纯属白送一次死锁。
                #   所以切成功就立刻记账，让 send_image 走「复用当前会话」的快路。
                try:
                    gui._current_chat = chat_display_name
                    log("%s：会话已切到「%s」，跳过库里的重复 open_chat"
                        % (label, chat_display_name[:20]))
                except Exception:
                    pass
                # 切完会话到真正发图之间的固定 0.5 秒 → 0.3~0.7 秒：
                # 固定节拍是最明显的脚本签名。
                time.sleep(human_spread(0.5, 0.4))
            try:
                refresh_geometry(gui)
                # 文字刚发成功 → 会话还开着：让库跳过 open_chat（UIA 假死时就挂在那一步）
                if _chat_already_open(chat_display_name):
                    try:
                        gui._current_chat = chat_display_name
                    except Exception:
                        pass
                # 库返回 True 只说明「粘贴+回车都执行了」，不代表图真的发出去了。
                # 2026-11-22 用户报「图片在聊天框里一直粘贴发不出来【不点enter】」，
                # 就是回车那一下被吞掉、图片留在草稿里，而库（guia.py:2238）按完回车
                # 无条件 return True，调用方永远不知道。文字发送早有读输入框的兜底
                # （uia_send 里 `_input_value(u)`），图片这边一直没有 —— 这里补上。
                #
                # 判据用「输入框内部彩色像素」而不是库的 verify=True：
                # ① verify 走 db.search_contact(显示名)，长群名实测 0 hits（本机
                #    「KSLVDurin、你从未离去…」返回 0），于是 before_seq=0、
                #    get_new_messages(since_seq=0) 把历史图片全当新消息 → 永远成功，
                #    等于没验，还要白等最多 6 秒；
                # ② 像素法只在输入框内部扫，不受消息区污染。
                base_px = _input_box_pixels(gui)[0]   # 发送前基线（彩色点数），用于补回车
                # 真实会话 id（@chatroom / wxid）—— 数据库确认必须用这个，
                # 不能用显示名（search_contact(显示名) 对长群名 0 hits）。
                _real_chat = chat_username or _username_by_display(chat_display_name)
                # 水位：发送前该会话最大 sort_seq。发完必须出现更大的、自己发的图片消息才算成功。
                _seq0 = _conversation_seq(_real_chat)
                # 时间水位（秒）：拿不到真实会话 id 时用它兜底确认，避免「其实发成功了
                # 却被判失败 → 重试 3 次 → 群里收到 4 张重复图」。
                _ts0 = int(time.time()) - 5
                # 2026-11-22 补丁：上面的 _restore_main_window 会被 ensure_chat_open 抵消。
                # ensure_chat_open → u.open_chat() → 侧栏点不到时走搜索 → guia.py:1510
                # use_window(sub) 又把 main_hwnd 换成独立聊天小窗。小窗一关 is_alive()
                # 就假死、send_image 立刻报「微信窗口不可见」。所以发送前再拉一次。
                _restore_main_window(gui)

                def _do_send(_tag):
                    # 唯一的发送落点：正常发送、句柄重发、静默失败重发都走这里。
                    return with_window_on_top(lambda: _timebox(
                        label + _tag, 45,
                        lambda: gui.send_image(path, who=chat_display_name, verify=False)))

                def _wake_and_refocus(_tag):
                    """把最小化/托盘里的微信主窗拉回前台并重新指向主窗。"""
                    try:
                        wake_weixin_window()
                    except Exception:
                        pass
                    time.sleep(0.8)
                    try:
                        _main = find_weixin_hwnd()
                        if _main and gui.use_window(_main):
                            refresh_geometry(gui)
                            gui._current_chat = chat_display_name
                            with_window_on_top(lambda: None)
                            return True
                    except Exception:
                        pass
                    return False

                res = _do_send("发送")
                # 2026-11-27：库 send_image 的 ensure_visible 可能报「窗口不可见/IsWindow」
                # （ensure_chat_open 把 main_hwnd 换成随后失效的小窗）。就地重钉主窗重发。
                if not bool(res) and ("窗口不可见" in str(res) or "IsWindow" in str(res)):
                    log("[!] %s 发送时窗口句柄已失效（%s），重新指向主窗后重试一次"
                        % (label, str(res)[:60]))
                    if _wake_and_refocus("重发"):
                        res = _do_send("重发")
                        log("%s重发结果：%s" % (label, str(res)[:90]))
                    else:
                        log("[!] %s 重发失败：找不到微信主窗或切不回去" % label)

                # 2026-11-28 事故核心：库按完回车就无条件 return True，即使粘贴
                # 从没成功（窗口最小化到托盘时 Ctrl+V 落在隐藏窗口上什么都没发生）。
                # 所以不能只看库返回值 / 输入框空没空 —— 必须去数据库**正向确认**
                # 真的多了一条自己发的图片消息。没确认就唤醒窗口重发。
                #
                # 图片走「剪贴板 + Ctrl+V」，依赖微信真正拿到前台焦点；文字走 UIA
                # 直写、不抢焦点，所以经常「文字发出去了、图片却落空」。语音通话
                # 弹窗、浏览器一直占着焦点、窗口缩在托盘都会让 Ctrl+V 打空。
                # 2026-11-28 15:20 实测：只重发 1 次不够（表情包也要重发才成功，
                # 那张 2.3MB 的照片两次都落空）。改成最多重试 3 次，每次都把主窗
                # 拉出来 + 强制抢前台 + 给窗口稳定时间，再确认一次数据库。
                def _confirm():
                    """正向确认：优先按会话 seq，拿不到会话 id 就用时间水位兜底。"""
                    if _real_chat:
                        if _image_landed_in_db(_real_chat, _seq0):
                            return True
                    # 会话 id 反查失败（未命名的群，成员进出让显示名整个变样）
                    # 也必须能确认，否则「其实发成功了」会被判失败 → 重发 3 次 → 重复 4 张图。
                    return _image_landed_anywhere(_ts0)

                confirmed = _confirm()
                _retry = 0
                while not confirmed and _retry < 3:
                    _retry += 1
                    log("[!] %s 数据库还没确认图片落库，唤醒微信重发（%d/3）"
                        % (label, _retry))
                    if _wake_and_refocus("自愈重发%d" % _retry):
                        time.sleep(0.5 + _retry * 0.5)   # 给窗口/剪贴板稳定时间
                        res = _do_send("自愈重发%d" % _retry)
                        confirmed = _confirm()
                        log("%s自愈重发(%d/3)结果：%s，数据库确认=%s"
                            % (label, _retry, str(res)[:60], confirmed))
                    else:
                        log("[!] %s 重发失败：找不到微信主窗或切不回去" % label)
                        break
                if confirmed:
                    # 补一道草稿检查：图已落库但输入框还挂着草稿，清掉（Ctrl+Enter 设置）。
                    if _has_image_draft(gui, baseline=base_px):
                        _clear_image_draft(gui)
                    log("已发%s" % label, os.path.basename(path), "→", chat_display_name)
                    return True
                # 没确认落库 = 没发出去。清掉可能残留的草稿，别再谎报成功。
                log("[!] %s没发出去（数据库未确认图片落库）：%s，清草稿并返回失败"
                    % (label, os.path.basename(path)))
                try:
                    _clear_image_draft(gui)
                except Exception:
                    pass
                return False
            except Exception as e:
                log("发%s异常：" % label, repr(e))
        return False

    def _send_sticker_impl(name, chat_display_name, chat_username=""):
        """把 data/stickers 里的图当图片消息发出去（微信会自动当表情包显示）。"""
        if not STICKER_ENABLED:
            return False
        path = sticker_path(name)
        if not path:
            log("没有这张表情包：%s（看看 data/stickers 目录）" % (name or "(空)"))
            return False
        return _send_image_file_impl(path, "表情包", chat_display_name, chat_username)

    def send_image_file(path, chat_display_name, chat_username=""):
        """发她自己生成的照片（服务端产出，落在 data/persona/generated）。"""
        try:
            return ui_call(lambda: _send_image_file_impl(path, "照片", chat_display_name, chat_username),
                           timeout=UI_TIMEOUT_ATTACH, label='发照片')
        except UITimeout as e:
            log("[!] %s" % e)
            return False

    def send_voice_file(wav_path, chat_display_name, chat_username=""):
        # 所有 COM/UIA/窗口动作都串行进 UI 线程，禁止跨线程（见 ui_call 的注释）
        try:
            return ui_call(lambda: _send_voice_file_impl(wav_path, chat_display_name, chat_username), timeout=UI_TIMEOUT_ATTACH, label='发语音文件')
        except UITimeout as e:
            log("[!] %s" % e)
            return False

    def _voice_file_path(wav_path):
        """把合成的 wav 转成 mp3 再发。

        为什么：微信的「文件」消息对 wav 有时不给播放条（只能下载），
        mp3 点开就能听；体积也从 5MB 降到 100KB 左右，发得快、也不容易被当成大文件拦。
        ffmpeg 不在就原样发 wav，不影响「有话听」这件事。
        """
        try:
            import shutil
            import subprocess
            src = str(wav_path or "")
            if not src or not os.path.isfile(src):
                return wav_path
            if src.lower().endswith(".mp3"):
                return src
            exe = shutil.which("ffmpeg")
            if not exe:
                return wav_path
            out = os.path.splitext(src)[0] + ".mp3"
            if os.path.isfile(out) and os.path.getsize(out) > 0:
                return out
            subprocess.run(
                [exe, "-y", "-loglevel", "error", "-i", src, "-codec:a", "libmp3lame", "-q:a", "5", out],
                check=True, timeout=30,
            )
            if os.path.isfile(out) and os.path.getsize(out) > 0:
                log("语音文件已转 mp3：", os.path.basename(out))
                return out
        except Exception as e:                 # noqa: BLE001
            log("wav 转 mp3 失败（改发原始文件）：", repr(e))
        return wav_path

    def _send_voice_file_impl(wav_path, chat_display_name, chat_username=""):
        """退化方案：把合成的语音当音频文件发给对方（不是语音条，但能听）。"""
        nonlocal gui
        if not attachment_ok(chat_username):
            return False
        with send_lock:
            ensure_gui()
            # 2026-11-22：和图片同一条坑 —— main_hwnd 可能还指着独立聊天小窗，
            # 小窗关了 is_alive() 就假死、附件全报「微信窗口不可见」。
            _restore_main_window(gui)
            # 2026-11-06 改：同表情包那条 —— 库的 send_file(who=显示名, verify=False)
            # 走的是按名模糊匹配，重名时会发错人。先自己切会话，切不到就不发。
            if not _chat_already_open(chat_display_name):
                if not ensure_chat_open(chat_display_name, chat_username):
                    log("[!] 语音文件：切不到「%s」，这条不发（避免发错人）" % chat_display_name[:20])
                    return False
                time.sleep(0.5)
            try:
                refresh_geometry(gui)
                if _chat_already_open(chat_display_name):
                    try:
                        gui._current_chat = chat_display_name
                    except Exception:
                        pass
                send_path = _voice_file_path(wav_path)
                # 和图片同一条教训：库的 _paste_attachment_and_send 回车后无条件返回 True。
                # 但文件卡片是**灰色**的，彩色像素检测认不出来（gray → r≈g≈b），
                # 而拿库的 verify=True 也靠不住：它用 db.search_contact(显示名) 定位会话，
                # 长群名实测 0 hits，于是 before_seq=0 把历史消息全当新的、永远报成功。
                # 所以文件这条路只能事后兜：发完看输入框里还有没有东西（文件卡片上有
                # 深色文件名/图标），有就补一次回车。
                base_dark = _input_box_pixels(gui)[1]   # 发送前基线（深色点数）
                # 和图片同样的补丁：ensure_chat_open 可能把 main_hwnd 换成独立聊天小窗
                _restore_main_window(gui)
                res = with_window_on_top(lambda: _timebox(
                    "语音文件发送", 45,
                    lambda: gui.send_file(send_path, who=chat_display_name, verify=False)))
                if bool(res):
                    if _has_attachment_draft(gui, baseline=base_dark):
                        log("语音文件按了回车但草稿还在，补发回车")
                        with_window_on_top(lambda: press_enter(False))
                        time.sleep(human_spread(0.6, 0.4))
                        if _has_attachment_draft(gui, baseline=base_dark):
                            log("[!] 语音文件补按回车后仍没发出去，清掉草稿")
                            _clear_image_draft(gui)
                            return False
                    log("已发语音文件", os.path.basename(send_path), "→", chat_display_name)
                    return True
                log("语音文件没发出去：", str(res)[:120])
            except Exception as e:
                log("发语音文件异常：", repr(e))
        return False

    def panel_shot(gui_obj):
        """截整个微信窗口的灰度图（渲染区域），量工具栏、判断界面变化都靠它。

        **每次截图前都重读一次窗口位置**。这是 2026-11-01 找到的一个隐蔽 bug：
        窗口在 1320x900 和 880x601 之间变过（normalize_window 会拉到 1320x900，
        之后又可能被改回去），而 gui.origin_x/render_w 是初始化时记下来的老值 ——
        于是按老尺寸截出来的图是错的，按老尺寸算出来的点击坐标直接落到窗口外面，
        日志只表现为「语音按钮点了没反应（diff=0.00）」，看着像微信不响应。
        GetWindowRect 是一次极廉价的系统调用，每次重读完全划算。

        **2026-11-15 又改：必须用 PrintWindow，不能直接抓屏。**
        实测这台机器上微信的 Qt 渲染只画到客户区底部 y=811（客户区高 892），
        底下 81 像素是纯黑。工具栏（表情/文件/麦克风/发送）正好落在这条黑带里，
        于是 find_toolbar_icons 扫「底部 110 行」永远只能看到 1 个黑块 →
        「工具栏里找不到输入区（微信界面可能改版了）」→ 语音条一次都没发出去。
        PrintWindow(PW_RENDERFULLCONTENT) 拿到的是窗口自己渲染的完整内容
        （实测与真实窗口一致、而且下面那 81 像素是有内容的），所以走它。
        抓屏那条留作兜底（某些系统上 PrintWindow 会返回全黑）。
        """
        refresh_geometry(gui_obj)
        return gui_obj._grab_screen((
            gui_obj.origin_x, gui_obj.origin_y,
            gui_obj.origin_x + gui_obj.render_w, gui_obj.origin_y + gui_obj.render_h,
        )).convert("L")

    def _print_window_image(hwnd):
        """用 PrintWindow(PW_RENDERFULLCONTENT) 把窗口内容截成 PIL 图；失败返回 None。

        为什么要它：这台机器上微信渲染子窗（MMUIRenderSubWindowHW）自己渲染出来的
        内容只有 1184x811，客户区却是 1304x892 —— 屏幕上右下角那 81 像素是纯黑，
        工具栏（表情/文件/麦克风/发送）整个藏在黑带里，于是 find_toolbar_icons
        扫「底部 110 行」永远只能看到 1 个黑块 → 「工具栏里找不到输入区（微信界面
        可能改版了）」→ 语音条一次都没发出去。

        而 **对主窗** 调 PrintWindow 拿到的就是完整的 1304x892 内容（实测
        content_bottom=892，即一直画到最底）。所以这里固定用 main_hwnd，
        再把窗口边框裁掉、对齐到客户区，返回值与 gui.origin_x/origin_y 同一套坐标。
        """
        try:
            import ctypes as _ct
            from ctypes import wintypes as _wt
            import win32gui
            import win32ui
            from PIL import Image
            u = _ct.windll.user32
            l, t, r, b = win32gui.GetWindowRect(hwnd)
            w, h = r - l, b - t
            if w < 240 or h < 240:
                return None
            hdc = win32gui.GetWindowDC(hwnd)
            src = win32ui.CreateDCFromHandle(hdc)
            mem = src.CreateCompatibleDC()
            bmp = win32ui.CreateBitmap()
            bmp.CreateCompatibleBitmap(src, w, h)
            mem.SelectObject(bmp)
            try:
                u.PrintWindow(hwnd, mem.GetSafeHdc(), 2)   # PW_RENDERFULLCONTENT
                info = bmp.GetInfo()
                bits = bmp.GetBitmapBits(True)
                img = Image.frombuffer("RGB", (info["bmWidth"], info["bmHeight"]),
                                       bits, "raw", "BGRX", 0, 1).copy()
            finally:
                try:
                    win32gui.DeleteObject(bmp.GetHandle())
                except Exception:
                    pass
                try:
                    mem.DeleteDC()
                    src.DeleteDC()
                except Exception:
                    pass
                try:
                    win32gui.ReleaseDC(hwnd, hdc)
                except Exception:
                    pass
            # 裁掉窗口边框，让 (0,0) 对齐客户区原点（= gui.origin_x/origin_y）
            try:
                pt = _wt.POINT(0, 0)
                u.ClientToScreen(hwnd, _ct.byref(pt))
                cl = _wt.RECT()
                u.GetClientRect(hwnd, _ct.byref(cl))
                ox, oy = pt.x - l, pt.y - t
                cw, ch = cl.right - cl.left, cl.bottom - cl.top
                if cw > 240 and ch > 240 and ox >= 0 and oy >= 0:
                    img = img.crop((ox, oy, ox + cw, oy + ch))
            except Exception:
                pass
            # PrintWindow 在某些环境下给全黑图：那种情况退回抓屏
            if _dark_ratio(img, (0, 0, img.size[0], img.size[1])) > 0.98:
                return None
            return img
        except Exception as e:                # noqa: BLE001
            log("PrintWindow 截图失败（退回抓屏）：", repr(e))
            return None

    def toolbar_buttons(clusters, W):
        """从工具栏图标里认出「麦克风」和「发送」的 x（客户区坐标）。

        2026-11-20：麦克风 = **左边那组图标的最后一个**。
        老版本取「0.20W~0.70W 里最右的小图标」，一旦输入框右下角多出图标
        （右侧开了搜一搜面板、或微信新版布局），取到的就不是麦克风。
        注意：这排图标里的麦克风是「语音输入」，不是语音条 —— 语音条走 key_alt()。
        这个函数现在主要给表情按钮（toolbar_emoji_x）和诊断用。
        """
        cs = sorted(clusters or [], key=lambda c: c[0])
        ctr = lambda c: (c[0] + c[1]) // 2          # noqa: E731
        left = [c for c in cs if 0.12 * W <= ctr(c) <= 0.60 * W]
        groups, cur = [], []
        for c in left:
            if cur and c[0] - cur[-1][1] > 70:      # 跨过一大片空白 = 换组
                groups.append(cur)
                cur = []
            cur.append(c)
        if cur:
            groups.append(cur)
        groups = [g for g in groups if len(g) >= 2]
        groups.sort(key=lambda g: (-len(g), g[0][0]))
        voice = ctr(groups[0][-1]) if groups else int(W * 0.30)
        right = [c for c in cs if ctr(c) > voice + 60]
        send = ctr(right[-1]) if right else int(W * 0.90)
        return voice, send

    def icon_center_y(img, x, row, span=16):
        """在 x 附近竖着找这个图标的真实中心行（找不到就退回扫描行）。

        扫描行只保证「穿过」图标；点在图标边缘外 1~2 像素，微信就当点空了。
        """
        try:
            px = img.load()
            W, H = img.size
            x0, x1 = max(0, int(x) - 6), min(W - 1, int(x) + 6)
            ys = []
            for y in range(max(0, int(row) - span), min(H, int(row) + span + 1)):
                for xx in range(x0, x1 + 1):
                    if px[xx, y] < 200:
                        ys.append(y)
                        break
            if len(ys) >= 4:
                return (min(ys) + max(ys)) // 2
        except Exception:
            pass
        return int(row)

    def toolbar_emoji_x(clusters, W):
        """工具栏第一个图标（表情按钮）的 x。

        2026-11-13：以前调用点直接用 `icons[0]`，但扫描下界是 0.30W，把真正的
        笑脸(329)裁掉了，于是 `icons[0]` 拿到的是「文件」图标 —— 点下去打开的是
        文件选择器，日志里表现为「点了表情按钮但界面没反应」，收藏表情一直发不出去。

        现在从麦克风往回数：和麦克风相邻间距 ≤90px 的那一串图标就是工具栏，
        取其中最靠左的 = 表情按钮。左边的会话列表文字离得远，串不进来。
        """
        ctr = lambda c: (c[0] + c[1]) // 2          # noqa: E731
        cs = sorted(clusters or [], key=ctr)
        voice = None
        left = [c for c in cs if W * 0.20 < ctr(c) < W * 0.70 and (c[1] - c[0]) <= 22]
        if left:
            voice = left[-1]
        if voice is None:
            return int(W * 0.30)
        chain = [voice]
        i = cs.index(voice)
        while i > 0:
            prev = cs[i - 1]
            if chain[0][0] - prev[1] > 90:          # 离得太远，不是同一排图标
                break
            chain.insert(0, prev)
            i -= 1
        return ctr(chain[0])

    def _merge_clusters(clusters, gap=10):
        """把同一个图标的碎片并成一个块（笑脸是圆圈，一圈线在扫描行上会断成好几段）。"""
        out = []
        for c in clusters:
            if out and c[0] - out[-1][1] <= gap:
                out[-1][1] = c[1]
            else:
                out.append([c[0], c[1]])
        return [c for c in out if 8 <= c[1] - c[0] <= 60]

    def find_toolbar_icons(img, debug=None):
        """量出输入区工具栏那一行，返回 (row_y, [(x0, x1), …])；找不到返回 (None, [])。

        微信 4.x 的工具栏是 Qt 自绘的，UIA 里没有这些按钮，只能量像素。
        这里按「像图标的短簇有几个」打分：窗口底部 130 行内逐行数 8~60px 宽的暗块。

        2026-11-20 重写（老版本在有右侧面板时必然失败）：
        老代码要求「这一行最右必须有块 > 0.86W」，把它当成「发送按钮」的证据。
        可右侧一开搜一搜 / 小程序 / 聊天信息面板，发送按钮就被挤到 0.70W，
        这条硬条件把**真工具栏行**排除掉，扫出来的反而是消息区的文字行 ——
        表情包和语音就都发不出去了（日志里「工具栏里找不到输入区」）。

        新判据只看左半边，和右侧面板无关：
          · 0.12W~0.55W 之间至少 3 个图标块，且彼此间距 ≤70px（微信输入框下面那排就是这形状）；
          · 整行至少 4 个块，取满足条件的**最靠下**那一行（工具栏永远贴着输入框底）。
        消息区文字行的间距远大于 70px，右边也凑不够块数，自然被排除。
        """
        px = img.load()
        W, H = img.size
        cb = content_bottom(img)
        bottom = cb if cb > 0 else H
        x_lo, x_hi = int(W * 0.10), W - 2
        best = None
        for thresh in (200, 246):
            for y in range(max(1, bottom - 130), bottom):
                clusters = []
                for x in range(x_lo, x_hi):
                    if px[x, y] < thresh:
                        if clusters and x - clusters[-1][1] <= 4:
                            clusters[-1][1] = x
                        else:
                            clusters.append([x, x])
                icons = _merge_clusters(clusters)
                if len(icons) < 4:
                    continue
                left = [c for c in icons if 0.12 * W <= (c[0] + c[1]) / 2.0 <= 0.55 * W]
                left.sort()
                if len(left) < 3:
                    continue
                gaps = [left[i + 1][0] - left[i][1] for i in range(len(left) - 1)]
                if max(gaps) > 70:
                    continue
                key = (len(left), len(icons), y)
                if best is None or key > best[0]:
                    best = (key, y, clusters)
            if best is not None:
                break
        if not best:
            return None, []
        _key, y, clusters = best
        icons = _merge_clusters(clusters)
        if debug is not None:
            debug.update({"w": W, "h": H, "row": y, "icons": len(icons),
                          "left": len([c for c in icons if 0.12 * W <= (c[0] + c[1]) / 2.0 <= 0.55 * W]),
                          "content_bottom": cb})
        return y, icons

    def panel_pixels(img, box, step=6):
        """从灰度图里切一块（step 抽样），用来判断界面有没有真的变。"""
        crop = img.crop(box)
        return list(crop.tobytes()[::step])

    def _changed_box(img_a, img_b, thresh=14, step=3):
        """两张同尺寸灰度图的变化区域 bbox；没变返回 None。"""
        pa, pb = img_a.load(), img_b.load()
        W, H = img_a.size
        x0 = y0 = None
        x1 = y1 = -1
        for y in range(0, H, step):
            for x in range(0, W, step):
                if abs(pa[x, y] - pb[x, y]) > thresh:
                    if x0 is None or x < x0:
                        x0 = x
                    if y0 is None or y < y0:
                        y0 = y
                    if x > x1:
                        x1 = x
                    if y > y1:
                        y1 = y
        if x0 is None:
            return None
        return (x0, y0, x1, y1)

    def content_bottom(img, min_gray=8, step=5, margin=20, need_ratio=0.04):
        """量化一张图里「真正画了东西」的最下面一行（返回 y；整张全黑返回 -1）。

        2026-11-15 实测：微信 4.x 的 Qt 窗口会进入一种「绘制面比客户区小」的状态 ——
        窗口 1320x900 时客户区 1304x892，可实际只画出左上角 1184x692，
        **右边 120 列、下边 200 行全是黑的**，工具栏（笑脸/方块/文件/剪刀/麦克风/发送）
        恰好落在没画出来的黑区里。于是 find_toolbar_icons 怎么扫都只有一个黑块，
        报「工具栏里找不到输入区」，语音条永远发不出去。

        判据为什么不是「有一个亮像素」：第一版就是这么写的，结果黑区边缘的
        一两个残留像素就让它误判成「画满了」，自愈函数于是认为不用修 ——
        语音条照旧发不出去。现在要求这一行亮像素占抽样数 >= need_ratio（4%），
        也就是「真的有内容铺开」，而不是零星噪点。
        """
        px = img.load()
        W, H = img.size
        x0, x1 = margin, max(margin + 1, W - margin)
        samples = len(range(x0, x1, step)) or 1
        need = max(3, int(samples * need_ratio))
        for y in range(H - 1, -1, -1):
            n = 0
            for x in range(x0, x1, step):
                if px[x, y] > min_gray:
                    n += 1
                    if n >= need:
                        return y
        return -1

    def content_right(img, min_gray=8, step=5, margin=20, need_ratio=0.04):
        """量化「真正画了东西」的最右一列（返回 x；整张全黑返回 -1）。

        和 content_bottom 是一对：微信 4.x 的 Qt 渲染不只是**底部**缺一截，
        实测还会**右边**缺一截（1184 / 1304）。工具栏右端的发送按钮、
        输入框右端的波形图标都在那一截里 —— 只修底部不修右边，
        点麦克风照样会落到黑区。判据同样按「亮像素占比」而不是「有没有亮像素」。
        """
        px = img.load()
        W, H = img.size
        y0, y1 = margin, max(margin + 1, H - margin)
        samples = len(range(y0, y1, step)) or 1
        need = max(3, int(samples * need_ratio))
        for x in range(W - 1, -1, -1):
            n = 0
            for y in range(y0, y1, step):
                if px[x, y] > min_gray:
                    n += 1
                    if n >= need:
                        return x
        return -1

    def _dark_ratio(img, box):
        """一块区域里暗像素的比例，用来判断表情格子是不是空的。"""
        crop = img.crop(box)
        data = crop.tobytes()
        if not data:
            return 0.0
        return sum(1 for v in data if v < 200) / float(len(data))

    def open_emoji_panel(gui_obj):
        """点工具栏第一个图标（表情），返回表情面板矩形（渲染坐标）；打不开返回 None。"""
        before = panel_shot(gui_obj)
        W, H = before.size
        row, icons = find_toolbar_icons(before)
        if row is None or len(icons) < 3:
            log("工具栏没找到，打不开表情面板")
            return None
        cx = toolbar_emoji_x(icons, W)
        gui_obj.wx_click(gui_obj.origin_x + cx, gui_obj.origin_y + row)
        time.sleep(0.9)
        after = panel_shot(gui_obj)
        box = _changed_box(before, after)
        if box is None:
            log("点了表情按钮但界面没反应")
            return None
        x0, y0, x1, y1 = box
        if (x1 - x0) * (y1 - y0) < W * H * 0.06:      # 面板至少占窗口这么大
            log("表情面板没打开（只变了 %dx%d 一小块）" % (x1 - x0, y1 - y0))
            return None
        return (max(0, x0 - 8), max(0, y0 - 8), min(W, x1 + 8), min(H, y1 + 8))

    def close_emoji_panel(gui_obj):
        """再点一下表情图标，把面板收起来（点别处也行，但这个位置最稳）。"""
        try:
            img = panel_shot(gui_obj)
            row, icons = find_toolbar_icons(img)
            if row is None or not icons:
                return
            cx = toolbar_emoji_x(icons, img.size[0])
            if _dark_ratio(panel_shot(gui_obj), (0, 0, img.size[0], 60)) >= 0:
                gui_obj.wx_click(gui_obj.origin_x + cx, gui_obj.origin_y + row)
                time.sleep(0.4)
        except Exception:
            pass

    def send_favorite_sticker(chat_display_name, chat_username=""):
        # 所有 COM/UIA/窗口动作都串行进 UI 线程，禁止跨线程（见 ui_call 的注释）
        try:
            return ui_call(lambda: _send_favorite_sticker_impl(chat_display_name, chat_username), timeout=UI_TIMEOUT_ATTACH, label='发收藏表情')
        except UITimeout as e:
            log("[!] %s" % e)
            return False

    def _send_favorite_sticker_impl(chat_display_name, chat_username=""):
        """发微信表情面板 ❤ 收藏栏里的一个表情（点一下就发出去，是真·表情不是图片）。"""
        nonlocal gui
        if not STICKER_FAVORITE:
            log("配置里关了 sticker.favorite，不发收藏表情")
            return False
        if not attachment_ok(chat_username):
            log("现在不方便发表情（你在游戏/全屏，或这个会话已经不能发了）")
            return False
        if not chat_username:
            try:
                hits = sessions_by_name(chat_display_name, ttl=0)
                if len(hits) == 1:
                    chat_username = str(hits[0])
            except Exception:
                pass
        with send_lock:
            ensure_gui()
            try:
                # 2026-11-06 修：以前这里完全不切会话，直接对「当前窗口」点 ❤ 和格子，
                # 谁停在前面就发到谁的聊天里；chat_username 为空时上游还会再补发一张
                # 普通表情，一次能往错误的会话里塞 2~4 张。
                if chat_display_name:
                    try:
                        if not _ensure_chat_open_impl(chat_display_name, chat_username):
                            log("[!] 收藏表情：切不到「%s」，这条不发（避免发错人）" % chat_display_name[:20])
                            return False
                    except Exception as e:      # noqa: BLE001
                        log("收藏表情：切会话失败：", repr(e))
                        return False
                refresh_geometry(gui)
                return bool(with_window_on_top(
                    lambda: _send_favorite_now(gui, chat_display_name, chat_username)))
            except Exception as e:            # noqa: BLE001
                log("发收藏表情异常：", repr(e))
                return False

    def _send_favorite_now(gui_obj, chat_display_name, chat_username=""):
        """（真正干活的那段，调用方已经置前 + 拿到锁）"""
        import random
        panel = open_emoji_panel(gui_obj)
        if not panel:
            return False
        x0, y0, x1, y1 = panel
        try:
            # 面板底部标签栏：❤ 收藏在宽度 27.6% 处，距底边 33 像素
            hx = int(x0 + (x1 - x0) * 0.276)
            hy = int(y1 - 33)
            gui_obj.wx_click(gui_obj.origin_x + hx, gui_obj.origin_y + hy)
            time.sleep(0.9)
            img = panel_shot(gui_obj)
            grid = (x0 + 40, y0 + 78, x1 - 40, y1 - 70)
            if grid[2] - grid[0] < 80 or grid[3] - grid[1] < 80:
                log("表情面板尺寸不对（%dx%d），放弃" % (x1 - x0, y1 - y0))
                close_emoji_panel(gui_obj)
                return False
            if _dark_ratio(img, grid) < 0.003:
                log("❤ 收藏栏里没有表情（面板是空的），这次不发表情")
                close_emoji_panel(gui_obj)
                return False
            # 表情格子大约 62 像素一格
            pitch = 62
            cols = max(1, (grid[2] - grid[0]) // pitch)
            rows = max(1, (grid[3] - grid[1]) // pitch)
            order = [(random.randrange(rows), random.randrange(cols)) for _ in range(3)]
            before = set()
            try:
                for m in (db.get_messages(chat_username, limit=5) if chat_username else []):
                    before.add((m.get("shard"), m.get("local_id")))
            except Exception:
                before = set()
            for r, c in order:
                cx = grid[0] + 20 + c * pitch + random.randrange(6, 26)
                cy = grid[1] + 20 + r * pitch + random.randrange(6, 26)
                gui_obj.wx_click(gui_obj.origin_x + cx, gui_obj.origin_y + cy)
                for _ in range(8):
                    time.sleep(0.4)
                    try:
                        now = db.get_messages(chat_username, limit=5) if chat_username else []
                    except Exception:
                        now = []
                    fresh = [m for m in now
                             if (m.get("shard"), m.get("local_id")) not in before]
                    if fresh:
                        kinds = {m.get("type") for m in fresh}
                        if "图片" in kinds or "表情" in kinds:
                            log("已发表情（收藏栏）→", chat_display_name)
                            return True
                        log("点表情后落库的是 %s，不像表情"
                            % (",".join(sorted(str(k) for k in kinds)) or "?"))
                        break
            log("点了收藏栏但数据库里没看到新表情")
            return False
        finally:
            try:
                close_emoji_panel(gui_obj)
            except Exception:
                pass

    def record_voice(wav_path, chat_display_name, chat_username="", play_device=None):
        # 所有 COM/UIA/窗口动作都串行进 UI 线程，禁止跨线程（见 ui_call 的注释）
        try:
            return ui_call(lambda: _record_voice_impl(wav_path, chat_display_name, chat_username, play_device), timeout=UI_TIMEOUT_ATTACH, label='录语音条')
        except UITimeout as e:
            log("[!] %s" % e)
            return False

    def _record_voice_impl(wav_path, chat_display_name, chat_username="", play_device=None):
        """真·语音条：切到语音模式 → 按住输入框录音（同时把 TTS 灌进虚拟线）→ 松手发出。"""
        nonlocal gui
        if not ui_input_ok():
            # 远程桌面断开 / 锁屏：系统会把合成点击直接丢掉，光标能移过去、
            # 窗口也在前台，但微信一点反应都没有（日志只能说「点了没反应」）。
            # 语音条没有第二条路（必须点按钮），这种时候提前说清楚，别盲点 6 次。
            log("当前屏幕收不到点击（远程桌面已断开或锁屏），语音条发不出去；"
                "连回桌面后会自动恢复")
            return False
        # 2026-11-15 加：先确认微信在正常状态。掉登录时主窗会缩成 300x390 左右，
        # 那上面根本没有工具栏，后面所有像素定位都是白算（实测就是这么失败的）。
        # 2026-11-20 补：缩到托盘 / 最小化时 GetWindowRect 是 (-32000,-32000,160,28)，
        # 以前会被当成「掉登录」直接放弃 —— 其实拉出来就好了，先restore再量。
        try:
            import win32gui as _wg2
            _h = find_weixin_hwnd()
            if _h:
                def _try_restore(hwnd):
                    try:
                        if _wg2.IsIconic(hwnd):
                            _wg2.ShowWindow(hwnd, 9)      # SW_RESTORE
                            time.sleep(0.8)
                            return True
                        _r0 = _wg2.GetWindowRect(hwnd)
                        if _r0[0] <= -30000 or _r0[1] <= -30000:   # 缩进托盘的坐标
                            _wg2.ShowWindow(hwnd, 9)
                            time.sleep(0.8)
                            return True
                    except Exception:                      # noqa: BLE001
                        pass
                    return False

                if _try_restore(_h):
                    log("微信在托盘/最小化，已拉出来再发语音")
                _r = _wg2.GetWindowRect(_h)
                _w, _h2 = _r[2] - _r[0], _r[3] - _r[1]
                if 0 < _w < 900 or 0 < _h2 < 600:
                    log("[!] 微信窗口只有 %dx%d（可能掉登录了），语音条这次不发；"
                        "把微信登录态和窗口恢复正常再试" % (_w, _h2))
                    return False
        except Exception:                     # noqa: BLE001
            pass
        with send_lock:
            ensure_gui()
            try:
                refresh_geometry(gui)
                return bool(with_window_on_top(
                    lambda: _record_voice_now(gui, wav_path, chat_display_name, chat_username,
                                              play_device)))
            except Exception as e:
                log("语音录制异常：", repr(e))
                return False

    def _record_voice_now(gui_obj, wav_path, chat_display_name, chat_username="", play_device=None):
        """发语音条：按住**右 Alt** 录音 → 把 TTS 灌进虚拟声卡 → 松手微信自己发。

        2026-11-20 重写（这一版才是真的能发出去）。实测微信 4.2.0.13：
          · 左边那排图标里的麦克风是「语音输入」：按住只会把声音**转成文字**塞进输入框，
            从来不会生成语音条 —— 以前一直点它，所以「语音合成 52 次、真发出去 1 条」；
          · 真正的语音条入口是**按住右 Alt**（或按住「发送」左边那个圆形话筒）：
            按住时右下角会浮出「松开 发送 / 按下退格键取消」的录音条，松手才发；
          · 合成按键必须 VK_MENU(0x12) + 扫描码 0x38 + EXTENDED（见 key_alt），
            用 VK_RMENU 或 SendInput 都会静默失败；
          · 微信永远只录**系统默认录音设备**，所以录音那几秒临时切到「CABLE Output」。
        """
        if not wav_path or not os.path.exists(wav_path):
            log("语音文件不存在：", wav_path)
            return False
        if not chat_username:            # 自检只给了显示名，数据库要 username 才能查
            try:
                hits = sessions_by_name(chat_display_name, ttl=0)
                if len(hits) == 1:
                    chat_username = str(hits[0])
            except Exception:
                pass
        # 主路径也要确认会话：窗口停在别人聊天上时，语音会录进那个会话
        try:
            if chat_display_name and not _chat_already_open(chat_display_name):
                if not ensure_chat_open(chat_display_name, chat_username):
                    log("[!] 语音条：切不到「%s」，这条不发（避免发错人）" % chat_display_name[:20])
                    return False
                time.sleep(0.6)
        except Exception as e:                # noqa: BLE001
            log("语音条：确认会话失败：", repr(e))

        # 记录发送前的最后几条，事后用它判断「到底发出去没有」
        before = set()
        try:
            for m in (db.get_messages(chat_username, limit=5) if chat_username else []):
                before.add((m.get("shard"), m.get("local_id")))
        except Exception:
            before = set()

        seconds = max(1.2, min(59.0, wav_seconds(wav_path) + 0.35))
        send_beat()
        log("按住右 Alt 录音 %.1f 秒（TTS 走虚拟声卡）…松手发送" % seconds)
        mic_switched = switch_default_mic(MIC_REC_NAME)
        if not mic_switched:
            log("[!] 没能切到虚拟麦克风「%s」：这条录到的会是环境音" % MIC_REC_NAME)
        played = {"ok": False}

        def _play():
            try:
                if play_device is not None:
                    played["ok"] = bool(play_wav_to_device(wav_path, play_device, timeout=seconds + 8))
                else:
                    # 没有虚拟声卡：外放，让真麦克风拾音（能听个响，音质差）
                    import winsound
                    winsound.PlaySound(wav_path, winsound.SND_FILENAME)
                    played["ok"] = True
            except Exception as e:            # noqa: BLE001
                log("播放语音失败：", repr(e))

        try:
            key_alt(True)
            time.sleep(0.35)                  # 等录音条浮出来再灌音，不然开头会被吞
            th = threading.Thread(target=_play, daemon=True)
            th.start()
            th.join(seconds + 6)
            time.sleep(0.3)                   # 尾巴留一点，别让最后一个字被切
        finally:
            key_alt(False)                    # 松手 = 发送
            if mic_switched:
                time.sleep(0.25)              # 给微信把录音缓冲读完
                restore_default_mic()
        if not played["ok"]:
            log("[!] 音频没灌进去，这条语音很可能录到的是静音")

        for _ in range(25):                   # 最多等 10 秒让语音条落库
            time.sleep(0.4)
            try:
                ms = db.get_messages(chat_username, limit=5)
            except Exception:
                ms = []
            fresh = [m for m in ms if (m.get("shard"), m.get("local_id")) not in before]
            if fresh:
                if "语音" in {m.get("type") for m in fresh}:
                    log("已发语音条（右 Alt 录音 %.1f 秒）→ %s" % (seconds, chat_display_name))
                    return True
                log("右 Alt 之后没等到语音条（新消息是「%s」）" % (fresh[0].get("type") or "?"))
                return False
        log("按住右 Alt 没录到语音条（微信没发出来）：可能前台被抢 / 输入框没聚焦")
        return False

    def emoji_panel_shot(chat_display_name):
        # 所有 COM/UIA/窗口动作都串行进 UI 线程，禁止跨线程（见 ui_call 的注释）
        try:
            return ui_call(lambda: _emoji_panel_shot_impl(chat_display_name), timeout=UI_TIMEOUT_ATTACH, label='表情面板截图')
        except UITimeout as e:
            log("[!] %s" % e)
            return False

    def _emoji_panel_shot_impl(chat_display_name):
        """诊断用：打开表情面板截一张图，存到 data\\logs\\emoji-panel.png。

        微信改版后「收藏 / 添加表情」按钮的位置会变；出问题先跑这个，
        对着截图调坐标，比盲猜快。
        """
        nonlocal gui
        with send_lock:
            ensure_gui()
            try:
                refresh_geometry(gui)

                def _do():
                    if not ensure_chat_open(chat_display_name, ""):
                        log("打不开会话「%s」" % chat_display_name)
                        return False
                    time.sleep(1.0)
                    panel = open_emoji_panel(gui)
                    if not panel:
                        return False
                    time.sleep(0.6)
                    img = panel_shot(gui)
                    out_dir = os.path.join(ROOT, "data", "logs")
                    os.makedirs(out_dir, exist_ok=True)
                    out = os.path.join(out_dir, "emoji-panel.png")
                    img.save(out)
                    log("表情面板截图：%s（矩形 %s）" % (out, panel))
                    close_emoji_panel(gui)
                    return True

                return bool(with_window_on_top(_do))
            except Exception as e:            # noqa: BLE001
                log("截表情面板异常：", repr(e))
                return False

    def send_voice(text, chat_display_name, chat_username="", style="", voice="", long=False):
        """发语音条：合成 → 点语音按钮录音（模拟麦克风 / 外放），绝不自动发音频文件。

        text 里可以带 `|音色` 或 `|语气`（`[[语音:主人晚安|撒娇]]`），
        服务端也会直接带 style/voice 参数，优先级：参数 > 文字里的标记。
        只有显式配置 wechat.voiceSend=file 时才会发 .wav 文件。
        long=True 表示这是「长回复自动转语音」，字数上限放宽到 TTS_LONG_MAX_CHARS，
        不然用户听到的只有整段里的开头 60 字。
        """
        say, spec = split_voice_spec(text)
        spec_voice, spec_style = resolve_voice_spec(spec) if spec else ("", "")
        style_key = tts_style_of(style) or spec_style
        want_voice = str(voice or "").strip() or spec_voice
        if not say or VOICE_SEND == "off":
            return False
        say_limit = max(TTS_MAX_CHARS, TTS_LONG_MAX_CHARS) if long else TTS_MAX_CHARS
        if len(say) > say_limit:
            say = say[:say_limit]
        if not attachment_ok(chat_username):
            log("现在不方便发语音（你在游戏/全屏，或这个会话已经不能发了）")
            return False
        picked = pick_voice(want_voice or None, style_key)
        route, play_dev, note = plan_voice_route()
        if VOICE_SEND == "file":
            # 显式要文件时以 voiceSend 为准，别被 micMode=auto 抢回录音路线
            route, play_dev, note = "file", None, "配置 voiceSend=file，直接发音频文件"
        if route == "none":
            log(note)
            return False
        log("语音路线：%s（音色 %s%s）" % (
            note, picked, "，语气「%s」" % style_key if style_key else "",
        ))
        try:
            # 必须把这条自己的上限传进去：tts_synth 内部还会按 TTS_MAX_CHARS 再截一次，
            # 长回复不传就会在合成阶段又被砍回 60 字，前面那句放宽等于白做。
            wav = tts_synth(say, voice=picked, style=style_key, max_chars=say_limit)
        except Exception as e:                # noqa: BLE001
            log("语音合成失败：", repr(e))
            return False
        if route == "file":
            return send_voice_file(wav, chat_display_name, chat_username)
        if record_voice(wav, chat_display_name, chat_username, play_device=play_dev):
            log("已发语音条 →", chat_display_name, "：", say[:20])
            return True
        # 语音条没发成：长回复整段话就靠这条语音承载，改打字发出去，别让对方那边一片安静
        if long and say:
            log("语音条没发成，改把这句打成文字发出去（%d 字）" % len(say))
            try:
                if send_text(say, chat_display_name, chat_username):
                    return True
            except Exception as e:            # noqa: BLE001
                log("文字兜底也失败：", repr(e))
        if VOICE_AUTO or VOICE_FALLBACK_FILE:
            log("语音条没发成，退成发音频文件（voiceSend=%s%s）"
                % (VOICE_SEND, "，auto" if VOICE_AUTO else ""))
            return send_voice_file(wav, chat_display_name, chat_username)
        log("语音条没发成；按当前配置（voiceSend=%s，voiceFallbackFile=false）不会退化成音频文件"
            % VOICE_SEND)
        return False

    def _media_fail_fallback():
        """看图/听音/认表情最终失败时，要不要换一句「没看清/没听清」照常回。

        读法跟其它 watch 循环一致（live_cfg 每轮重读 config.json）：
        网页上改完 wechat.mediaFailFallback，1~2 分钟内生效，不用重启桥接。
        读不到就退回启动时那份（模块级 MEDIA_FAIL_FALLBACK，缺省 True）。
        """
        try:
            wechat = (live_cfg() or {}).get("wechat") or {}
            return bool(wechat.get("mediaFailFallback", MEDIA_FAIL_FALLBACK))
        except Exception:                     # noqa: BLE001
            return MEDIA_FAIL_FALLBACK

    def describe_image(msg):
        """图片 → 文字描述；失败返回空串（不抛异常）。

        空结果要隔 0.8 秒再试一次：刚收到的图片文件可能还没落盘、
        视觉接口偶尔也会回一次空，一次就放弃等于把整条消息丢掉。
        第二次还空才把空串交回去（由 _prepare_payload 决定要不要兜底白描）。
        """
        for attempt in (1, 2):
            try:
                text = _describe_image_once(msg)
            except Exception as e:            # noqa: BLE001
                log("图片识别失败（第 %d 次）：%r" % (attempt, e))
                text = ""
            text = str(text or "").strip()
            if text:
                return text
            if attempt == 1:
                log("图片没认出来，0.8 秒后重试一次")
                time.sleep(0.8)
        return ""

    def _describe_image_once(msg):
        try:
            import base64
            user = msg.get("username") or ""
            lid = msg.get("local_id")
            shard = msg.get("shard")
            if not user or lid is None:
                return ""
            # 先用完整图（原图 > 压缩版），别拿缩略图去识别；两档都没有才退回 best
            path = None
            for _tier in ("full", "best"):
                try:
                    path = _get_media().download_image(user, int(lid), tier=_tier, shard=shard)
                except Exception as _e:
                    log("图片下载失败（tier=%s）：%r" % (_tier, _e))
                    path = None
                if path:
                    log("图片档位：%s → %d KB" % (_tier, os.path.getsize(path) // 1024))
                    break
            if not path:
                log("图片取不到本地文件")
                return ""
            with open(path, "rb") as f:
                raw = f.read()
            if len(raw) > 8 * 1024 * 1024:
                log("图片太大，跳过")
                return ""
            # 关键：按文件头判断真实格式。微信 4.x 的普通图片是 wxgf(HEVC) 容器，
            # 老代码只看扩展名，于是把 wxgf 原样当 image/jpeg 发出去，
            # 视觉接口就回「图片输入格式/解析错误」——表现就是「有时能认、有时不能」。
            if raw[:4] == b"wxgf":
                try:
                    conv = _get_media()._wxgf_to_jpg(raw)
                except Exception as _e:
                    conv = None
                    log("wxgf 转码异常：", repr(_e))
                if not conv:
                    log("这张图是 wxgf/HEVC，本机 ffmpeg 没能转出来，跳过（装 ffmpeg 到 C:\\ffmpeg 即可）")
                    return ""
                raw = conv
                ext = ".jpg"
            elif raw[:8] == b"\x89PNG\r\n\x1a\n":
                ext = ".png"
            elif raw[:3] == b"\xff\xd8\xff":
                ext = ".jpg"
            elif raw[:3] == b"GIF":
                ext = ".gif"
            else:
                ext = os.path.splitext(path)[1].lower()
                if ext not in (".jpg", ".jpeg", ".png", ".gif"):
                    log("图片格式不认识（%s），跳过" % raw[:4])
                    return ""
            mime = "image/png" if ext == ".png" else ("image/gif" if ext == ".gif" else "image/jpeg")
            base = bot_url.rsplit("/webhook", 1)[0]

            # 长截图（竖着很长）整张丢给模型，字会被缩糊；切成 2~3 段分别识别再拼起来
            parts = [raw]
            try:
                from PIL import Image
                import io as _io
                img = Image.open(_io.BytesIO(raw))
                img.load()
                w, h = img.size
                if w > 0 and h / float(w) > 2.2 and h > 1200:
                    n = 3 if h / float(w) > 4.0 else 2
                    overlap = int(h * 0.08)
                    parts = []
                    for i in range(n):
                        top = max(0, int(i * h / n) - (overlap if i else 0))
                        bottom = min(h, int((i + 1) * h / n) + overlap)
                        seg = img.crop((0, top, w, bottom)).convert("RGB")
                        buf = _io.BytesIO()
                        seg.save(buf, format="JPEG", quality=88)
                        parts.append(buf.getvalue())
                    log("长截图 %dx%d，切成 %d 段分别识别" % (w, h, len(parts)))
                else:
                    # 普通图：统一转 RGB JPEG 再发，规避 webp/heic 之类的格式坑
                    img2 = img.convert("RGB")
                    buf = _io.BytesIO()
                    img2.save(buf, format="JPEG", quality=88)
                    parts = [buf.getvalue()]
                    mime = "image/jpeg"
            except Exception as _e:
                log("图片预处理跳过（用原图）：", repr(_e))
                parts = [raw]

            texts = []
            for idx, part in enumerate(parts):
                prompt = ""
                if len(parts) > 1:
                    prompt = "这是一张长截图从上往下的第 %d/%d 段。逐条转写这一段里的文字（分清左边对方/右边本人），不要省略。" % (idx + 1, len(parts))
                r = requests.post(
                    base + "/api/vision",
                    json={"image": base64.b64encode(part).decode(), "mime": mime, "prompt": prompt},
                    timeout=120,
                )
                data = r.json()
                piece = str(data.get("text") or "").strip()
                if piece:
                    texts.append(piece)
                if not data.get("ok", True):
                    log("第 %d 段识别失败：%s" % (idx + 1, data.get("error")))
            text = "\n".join(texts).strip()
            if len(text) > 1200:
                text = text[:1200] + "…"
            log("图片识别：", text[:80])
            return text
        except Exception as e:
            log("图片识别失败：", repr(e))
            return ""

    def transcribe_voice(msg):
        """语音消息 → 文字；失败返回空串（不抛异常）。

        和 describe_image 一样：空结果隔 0.8 秒再试一次。
        语音这条尤其值得重试 —— 微信「这条没缓存到本地」有时只是落盘慢半拍。
        """
        if not VOICE_ENABLED:
            log("语音识别已关闭（voice.enabled=false）")
            return ""
        for attempt in (1, 2):
            try:
                said = _transcribe_voice_once(msg)
            except Exception as e:            # noqa: BLE001
                log("语音识别失败（第 %d 次）：%r" % (attempt, e))
                said = ""
            said = str(said or "").strip()
            if said:
                return said
            if attempt == 1:
                log("语音没听出来，0.8 秒后重试一次")
                time.sleep(0.8)
        return ""

    def _transcribe_voice_once(msg):
        try:
            import io
            import wave
            user = msg.get("username") or ""
            lid = msg.get("local_id")
            shard = msg.get("shard")
            if not user or lid is None:
                return ""
            path = _get_media().download_voice(user, int(lid), shard=shard)
            if not path:
                log("语音没落盘（这条微信没缓存到本地），跳过")
                return ""
            try:
                import pysilk
            except Exception:
                log("缺少 pysilk，装一下：pip install silk-python")
                return ""
            pcm = io.BytesIO()
            with open(path, "rb") as f:
                pysilk.decode(f, pcm, VOICE_SAMPLE_RATE)
            raw = pcm.getvalue()
            seconds = len(raw) / float(VOICE_SAMPLE_RATE * 2)
            if seconds < 0.3:
                log("语音太短（%.1fs），跳过" % seconds)
                return ""
            if seconds > VOICE_MAX_SECONDS:
                log("语音太长（%.0fs > %.0fs），跳过" % (seconds, VOICE_MAX_SECONDS))
                return ""
            wav_path = os.path.splitext(path)[0] + ".wav"
            with wave.open(wav_path, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(VOICE_SAMPLE_RATE)
                w.writeframes(raw)
            with open(wav_path, "rb") as f:
                text = asr_transcribe(f.read(), VOICE_API_KEY, VOICE_MODEL, VOICE_BASE_URL, VOICE_TIMEOUT)
            text = clean_transcript(text)
            log("语音识别（%.1fs）：%s" % (seconds, text[:60] or "（空）"))
            return text
        except Exception as e:
            log("语音识别失败：", repr(e))
            return ""

    def _account_root():
        try:
            for rel, path, _ in db._db_files:
                if os.path.basename(path).startswith("message_"):
                    p = os.path.dirname(path)
                    while p and not os.path.basename(p).startswith(("wxid", "all_users")):
                        parent = os.path.dirname(p)
                        if parent == p:
                            break
                        p = parent
                    return p
        except Exception:
            pass
        return ""

    def _find_sticker_file(md5):
        # 注意：本机 cache 里的表情文件是加密块（实测文件头各不相同，用消息里的 aeskey 解不开），
        # 所以这条路只用来「确认文件在不在」，不再拿它当识别输入。
        root = _account_root()
        if not root or not md5:
            return ""
        roots = [os.path.join(root, "cache"), os.path.join(root, "msg", "attach")]
        for base in roots:
            for dirpath, _dirs, files in os.walk(base):
                for name in files:
                    if md5 in name:
                        return os.path.join(dirpath, name)
        return ""

    def _sticker_label(content):
        """从表情 XML 的 desc（base64 protobuf）里提取表情名，比如「鲸鱼娘」"""
        try:
            import base64
            import re
            m = re.search(r'desc\s*=\s*"([^"]*)"', content or "")
            if not m:
                return ""
            raw = base64.b64decode(m.group(1))
            txt = raw.decode("utf-8", "ignore")
            parts = [x for x in re.findall(r"[\u4e00-\u9fa5A-Za-z0-9_]{2,}", txt) if x.lower() != "default"]
            return " ".join(parts[:3])
        except Exception:
            return ""

    def screenshot_sticker(who):
        # 所有 COM/UIA/窗口动作都串行进 UI 线程，禁止跨线程（见 ui_call 的注释）
        try:
            return ui_call(lambda: _screenshot_sticker_impl(who), timeout=UI_TIMEOUT_ATTACH, label='截图识别表情')
        except UITimeout as e:
            log("[!] %s" % e)
            return ""

    def _screenshot_sticker_impl(who):
        """截图当前聊天窗口，让视觉模型找最新那条表情包（缓存解不开时的兜底）"""
        try:
            import io
            import base64
            import win32gui
            from PIL import ImageGrab
            hwnd = find_weixin_hwnd()
            if not hwnd:
                return ""
            try:
                u = UIA_CACHE.get("u") or (gui._get_uia() if gui is not None else None)
                if u is not None and who:
                    if not _open_chat_by_search(who, [who]):
                        u.open_chat(who)
                    time.sleep(0.8)
            except Exception:
                pass
            force_foreground(hwnd)
            time.sleep(0.4)
            r = win32gui.GetWindowRect(hwnd)
            # 只截聊天区最底部一条消息，避免看到上面的旧表情包
            box = (int(r[0] + (r[2] - r[0]) * 0.30), int(r[1] + (r[3] - r[1]) * 0.45), r[2] - 8, r[3] - 120)
            img = ImageGrab.grab(bbox=box)
            # 放大一点，避免小表情包被视觉模型看糊
            img = img.resize((int(img.width * 1.3), int(img.height * 1.3)), 1)
            buf = io.BytesIO()
            img.save(buf, "JPEG", quality=90)
            base = bot_url.rsplit("/webhook", 1)[0]
            resp = requests.post(base + "/api/vision", json={
                "image": base64.b64encode(buf.getvalue()).decode(),
                "mime": "image/jpeg",
                "prompt": "这是微信聊天窗口下半部分截图，最新消息在最底部、紧贴输入框。只看最底部那一条消息：如果它是表情包/图片，描述画面内容（人物/动物/文字梗）；如果最底部不是表情包，回答「看不清」。不要描述它上面的任何历史消息。",
            }, timeout=60)
            text = str(resp.json().get("text") or "").strip()
            log("表情包截图识别：", text[:40])
            if "看不清" in text or "模糊" in text:
                return ""
            return text
        except Exception as e:
            log("表情包截图识别失败：", repr(e))
            return ""

    _STICKER_CACHE = {"loaded": False, "data": {}, "dirty": 0}

    def _sticker_cache_load():
        if _STICKER_CACHE["loaded"]:
            return _STICKER_CACHE["data"]
        _STICKER_CACHE["loaded"] = True
        try:
            with open(STICKER_DESC_CACHE, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                _STICKER_CACHE["data"] = {str(k): str(v) for k, v in data.items() if v}
        except (OSError, ValueError):
            pass
        return _STICKER_CACHE["data"]

    def _sticker_cache_put(key, text):
        if not key or not text:
            return
        data = _sticker_cache_load()
        data[key] = text[:200]
        _STICKER_CACHE["dirty"] = _STICKER_CACHE.get("dirty", 0) + 1
        if _STICKER_CACHE["dirty"] % 8 and len(data) > 2000:
            return
        try:
            if len(data) > 2000:                    # 只留最近的 2000 条
                keys = list(data.keys())[-2000:]
                data = {k: data[k] for k in keys}
                _STICKER_CACHE["data"] = data
            os.makedirs(os.path.dirname(STICKER_DESC_CACHE), exist_ok=True)
            tmp = STICKER_DESC_CACHE + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
            os.replace(tmp, STICKER_DESC_CACHE)
        except Exception:
            # 缓存只是省一次视觉请求，写不进去也绝不能把这条消息带崩
            pass

    def _sticker_cdn_url(content):
        """表情 XML 里的 cdnurl 是 http 直链，下下来就是明文 jpg（实测 65066 字节 JPEG）。"""
        try:
            import re
            for key in ("cdnurl", "thumburl", "cdnthumburl"):
                m = re.search(key + r'\s*=\s*"([^"]+)"', content or "")
                if not m:
                    continue
                url = m.group(1).replace("&amp;", "&").strip()
                if url.startswith("http"):
                    return url
        except Exception:
            pass
        return ""

    def _sticker_fetch(url):
        try:
            r = requests.get(url, timeout=8, headers={"User-Agent": "Mozilla/5.0"})
            if r.status_code != 200:
                return b""
            raw = r.content or b""
            if not raw or len(raw) > 4 * 1024 * 1024:
                return b""
            return raw
        except Exception as e:
            log("表情包下载失败：", repr(e))
            return b""

    def _sticker_as_jpeg(raw):
        """返回 (bytes, mime)；动图只取第一帧，视觉模型只吃静态图。"""
        if not raw:
            return b"", ""
        if raw[:3] == b"\xff\xd8\xff":
            return raw, "image/jpeg"
        if raw[:8] == b"\x89PNG\r\n\x1a\n":
            return raw, "image/png"
        try:
            import io
            from PIL import Image
            img = Image.open(io.BytesIO(raw))
            img.seek(0)                             # 动图第一帧
            img = img.convert("RGB")
            if img.width > 900:                     # 太大就缩一下，省 token
                img = img.resize((900, int(img.height * 900 / img.width)))
            buf = io.BytesIO()
            img.save(buf, "JPEG", quality=88)
            return buf.getvalue(), "image/jpeg"
        except Exception:
            return b"", ""

    def _sticker_ask_vision(jpg, mime):
        try:
            import base64
            base = bot_url.rsplit("/webhook", 1)[0]
            # 提示词为什么这么写：以前要「用一句话说清画面内容」，
            # 模型拿到的就是「图上画了什么」，于是回话只会复述画面（「你发了个
            # 一个人举着牌子的图」），还爱数「这是第几张」。
            # 改成「先主体动作、再单独给情绪」，她拿到的就是「这图想说什么」，
            # 能直接接情绪，而不是对着画面解说明。
            r = requests.post(base + "/api/vision", json={
                "image": base64.b64encode(jpg).decode(),
                "mime": mime,
                "prompt": "这是微信聊天里别人发来的一张表情包。先用不超过 8 个字说清画面主体在做什么，再用一个词给出这张图想传达的情绪（比如 开心/无语/委屈/得意/敷衍）。不要描述界面，不要编造看不见的内容。",
            }, timeout=25)
            text = str(r.json().get("text") or "").strip()
            # 太长的白描会把她的注意力带回画面细节，直接截断
            return text[:80]
        except Exception as e:
            log("表情包识别请求失败：", repr(e))
            return ""

    def describe_sticker(msg):
        """表情包：CDN 直链下明文图 → 视觉模型（零 UIA、零截屏、零抢焦点）。

        以前是「找本地 cache → 解不开 → 切会话截图 → 抢前台 → 视觉」，
        一张表情包要 20 秒以上，而且微信不在最前时会把自己桌面的截图当成表情包内容。
        认不出来（空串）时隔 0.8 秒再试一次：CDN 偶尔抽风、视觉模型也偶尔回空。
        """
        for attempt in (1, 2):
            try:
                text = _describe_sticker_once(msg)
            except Exception as e:            # noqa: BLE001
                log("表情包识别失败（第 %d 次）：%r" % (attempt, e))
                text = ""
            text = str(text or "").strip()
            if text:
                return text
            if attempt == 1:
                log("表情包没认出来，0.8 秒后重试一次")
                time.sleep(0.8)
        return ""

    def _describe_sticker_once(msg):
        import re
        content = str(msg.get("content") or "")
        label = _sticker_label(content)
        m = re.search(r'md5="([0-9a-fA-F]{32})"', content)
        md5 = m.group(1).lower() if m else ""
        url = _sticker_cdn_url(content)
        key = md5 or ("url:" + url[-48:] if url else "")
        cache = _sticker_cache_load()
        if key and cache.get(key):
            return cache[key]
        if STICKER_VISION == "off":
            return label
        jpg, mime = b"", ""
        if url:
            jpg, mime = _sticker_as_jpeg(_sticker_fetch(url))
        if jpg:
            text = _sticker_ask_vision(jpg, mime)
            log("表情包识别（CDN）：", (text or "空")[:40])
            if text and "看不清" not in text:
                if key:
                    try:
                        _sticker_cache_put(key, text)
                    except Exception:
                        pass
                return text
        elif url:
            log("表情包没法识别（CDN 取不到图），跳过")
        # 只有显式配置 vision=screenshot 才走老路（会抢前台，默认关闭）
        if STICKER_VISION == "screenshot":
            shot = screenshot_sticker(display_name(msg.get("username") or ""))
            if shot:
                return shot
        return label

    def on_message_inner(msg, listener, batch_payloads=None, prepared=None):
        """收到一条消息：过门槛 → 组装 → 发请求 → 把回复发出去。

        batch_payloads 非空表示这是「消息洪峰」合成的一批：前面的几条已经各自过了门槛，
        一起塞进这次请求 —— 模型一次性看完，只回一次（不再一条一句地追着回）。
        prepared 是合批时已经组装好的 payload；给了就直接用，别再过一遍门槛
        （过两遍会被 message_seen_once 当成重投，整批就白收了）。
        """
        global LAST_CHAT_ACTIVITY_TS
        try:
            username = msg.get("username") or ""
            if not username:
                return
            # ── 先做便宜的门槛判断，再谈媒体识别 ──
            # 以前这些判断排在图片/表情识别之后，于是一条自己发的、过期的、重投的消息
            # 也要先烧 20~120 秒下载/截图/调视觉模型，白白堵住唯一的处理线程。
            _sender = msg.get("sender_username") or ""
            if _sender == me:
                return
            # 别人真发来一条消息：记下时间，消息汇总的「安静满 X 分钟才发」靠它计时
            LAST_CHAT_ACTIVITY_TS = time.time()
            item = prepared if prepared is not None else _prepare_payload(msg)
            if not item:
                return
            _deliver(item, listener, batch_payloads)
        except Exception as e:
            log("处理消息异常：", repr(e))

    def _prepare_payload(msg):
        """门槛判断 + 媒体识别 + 组装单条 payload；这条该跳过时返回 None。"""
        try:
            username = msg.get("username") or ""
            if not username:
                return None
            mtype = msg.get("type") or ""
            # 对方这条是语音 → 告诉服务端，让她也倾向于用语音回（bot.js 的 preferVoice）
            is_voice = mtype == "语音"
            content = (msg.get("content") or "").strip()
            # 自己发的、太旧的、重投的，一律在烧钱做媒体识别之前就丢掉
            _sender = msg.get("sender_username") or ""
            if _sender == me:
                return None
            _ctime = float(msg.get("create_time") or 0)
            if _ctime and _ctime < START_TS - SKIP_OLDER_THAN:
                return None
            if _ctime and (time.time() - _ctime) > STALE_AFTER:
                log("跳过过期消息（%.0fs 前）：%s" % (time.time() - _ctime, content[:20]))
                return None
            if not message_seen_once(msg):
                log("跳过重复投递（同一条消息又来了）")
                return None
            if mtype == "图片":
                desc = describe_image(msg)
                if desc:
                    content = "（对方发了一张图片，图里是：%s）" % desc
                elif _media_fail_fallback():
                    # 认不出来也别把整条消息吞掉：给一句明确的白描，她可以自然地说
                    # 「没看清，再说一遍」。绝不能写成「图片识别失败」这种机器话。
                    content = "（对方发了一张图片，但没看清图里是什么）"
                    log("图片没认出来，改发兜底白描（wechat.mediaFailFallback=true）")
                else:
                    log("图片没认出来，按配置（mediaFailFallback=false）不说话")
                    return None
            if mtype == "语音":
                said = transcribe_voice(msg)
                if said:
                    content = "（对方发了一条语音，说的是：%s）" % said
                elif _media_fail_fallback():
                    content = "（对方发了一条语音，但没听清说了什么）"
                    log("语音没听出来，改发兜底白描（wechat.mediaFailFallback=true）")
                else:
                    log("语音没识别出内容，先不说话（mediaFailFallback=false）")
                    return None
            if mtype in ("表情", "动画表情"):
                desc = describe_sticker(msg)
                if not desc:
                    if not _media_fail_fallback():
                        log("表情包没认出来，按配置（mediaFailFallback=false）不说话")
                        return None
                    # 认不出来也给一句白描：表情包猜不到意思时，她回个「没看懂」也
                    # 比整条消息静默消失更像人。
                    content = "（对方发来一张表情包，但没认出是什么表情）"
                    log("表情包没认出来，改发兜底白描（wechat.mediaFailFallback=true）")
                else:
                    # 措辞有意避开「刚刚又发了一个」：这种描述会诱导模型回
                    # 「你这都第几张了」。现在只陈述「TA 发来一张表情包，意思大概是…」，
                    # 让她接情绪，而不是对着发送次数做统计。
                    content = "（对方发来一张表情包，意思大概是：%s）" % desc
            if mtype not in ("文本", "语音", "图片", "表情", "动画表情"):
                # 微信「引用回复」：type 49 的 appmsg（type="57" 带 <refermsg>）。
                # 不处理的话 content 以 < 开头，会在这里被当成废 XML 整条丢掉。
                parsed_quote = parse_quote_msg(content)
                if parsed_quote:
                    content = parsed_quote  # 引用 → 一句人话，直接往下当普通消息处理
                elif "<refermsg>" in content or 'type="57"' in content:
                    return None  # 是引用但解析不出来，别再往下走
                elif "移出群聊" in content or "移出" in content:
                    mark_dead(username, "被移出群聊")
                    return None
                else:
                    # 链接卡片 / 分享卡片：从 XML 里把 url 和 title 抠出来，当成一句带链接的话
                    import re as _re
                    mu = _re.search(r"<url>(.*?)</url>", content, _re.S)
                    mt = _re.search(r"<title>(.*?)</title>", content, _re.S)
                    if mu:
                        title = (mt.group(1).strip() if mt else "")[:60]
                        content = "分享了一个链接：%s %s" % (title, mu.group(1).strip())
                    else:
                        return None
            if ONLY_CHATS:
                try:
                    if display_name(username) not in ONLY_CHATS:
                        return None
                except Exception:
                    return None
            # 图片/语音/表情的 content 已经被上面替换成描述，别再重置回原始 XML
            if mtype == "文本":
                content = (msg.get("content") or "").strip()
            if not content or content.startswith("<"):
                return None
            sender = msg.get("sender_username") or ""
            if sender == me:
                return None  # 自己发的
            create_time = float(msg.get("create_time") or 0)
            if create_time and create_time < START_TS - SKIP_OLDER_THAN:
                return None
            # 已经放了太久的消息（比如前面堵着几条），不再回
            if create_time and (time.time() - create_time) > STALE_AFTER:
                log("跳过过期消息（%.0fs 前）：%s" % (time.time() - create_time, content[:20]))
                return None

            is_group = username.endswith("@chatroom")
            nickname = ""
            try:
                nickname = resolve_contact_name(db, sender)
            except Exception:
                nickname = ""
            if not nickname:
                nickname = "群友" if is_group else "微信好友"

            # 系统号 / 通知不接话：之前会跟「微信团队」对骂，还把通知当成人来问
            if is_system_notice(username, nickname, content):
                if ONLY_CHATS:
                    return None
                log("跳过系统通知：", nickname, "：", content[:24])
                return None
            # 同一人短时间内重复同一句 → 不再回（防刷屏 / 防通知重投）
            if duplicate_guard(username, sender, content):
                log("跳过重复消息：", nickname, "：", content[:20])
                return None


            # 「拍了拍」这类系统提示不是人在说话，别接
            if "拍了拍" in content and "<url>" not in content:
                log("跳过拍一拍提示：", content[:24])
                return None
            # 只把真正的 @ 当作 at_me；普通句子里提到「鲸鲸」不能误触发。
            # WeChat 会在 @昵称 后插入 U+2005，先换成普通空格再判定。
            import re as _mention_re
            _at_text = content.replace("\u2005", " ")
            addressed = any(
                a and _mention_re.search(
                    r"@\s*" + _mention_re.escape(str(a)) + r"(?=$|[\s，,：:！!~～…?？。\-—])",
                    _at_text,
                )
                for a in aliases
            )
            _at_remainder = _mention_re.sub(r"^[A-Za-z0-9_\-]{4,}:\s*", "", _at_text).strip()
            for _alias in aliases:
                if _alias:
                    _at_remainder = _mention_re.sub(r"@\s*" + _mention_re.escape(str(_alias)), " ", _at_remainder)
            _bare_mention = not _at_remainder.strip(" \t\r\n，,。.!！?？…~～")
            # 群里先说话、再单独发一个 @ → 把上一条问题补回来
            if username.endswith("@chatroom") and addressed and _bare_mention:
                try:
                    # get_messages 按新到旧返回；直接遍历，拿离这个裸 @ 最近的上一条。
                    for m in db.get_messages(username, limit=12):
                        if m.get("type") != "文本":
                            continue
                        if (m.get("sender_username") or "") != sender:
                            continue
                        prev = (m.get("content") or "").strip()
                        prev = __import__("re").sub(r"^[A-Za-z0-9_\-]{4,}:\s*", "", prev).strip()
                        if prev and not any(a in prev for a in aliases):
                            content = prev
                            log("补上一条问题：", prev[:20])
                            break
                except Exception as e:
                    log("补问题失败：", repr(e))
            # 把群消息里的其他 @ 对象一并交给服务端，帮助模型分清“你”是在说谁。
            _mentioned_names = []
            if is_group:
                for _hit in _mention_re.findall(r"@\s*([^\s@，,：:！!~～…?？。—]+)", _at_text):
                    _name = str(_hit).strip()
                    if _name and _name not in aliases and _name not in _mentioned_names:
                        _mentioned_names.append(_name)
            log("收到", ("群" if is_group else "私聊"), display_name(username), "←", nickname, "：", content[:30])
            payload = {
                "chat_id": username,
                "chat_type": "group" if is_group else "private",
                "user_id": sender or "unknown",
                "senderId": sender or "unknown",
                "sender_id": sender or "unknown",
                "senderName": nickname,
                "nickname": nickname,
                "text": content,
                "msg_id": "%s:%s:%s" % (username, msg.get("shard") or "", msg.get("local_id")),
                "at_me": addressed,
                "mentioned_names": _mentioned_names,
                "chat_title": display_name(username) if is_group else "",
                "voice": is_voice,
            }
            return payload
        except Exception as e:
            log("准备消息失败：", repr(e))
            return None

    def _emit_reply(ctx, force=False):
        """把服务端已经生成的一条回复真正写进微信。

        2026-12-13 返工：动作（发朋友圈/加好友/同意申请）进行中时，本函数**不**
        原地等待 —— 直接把 ctx 投递到专用延迟队列 DEFERRED_Q 后立即返回，
        当场释放 executor 的 worker。等待由独立的 _deferred_worker 守护线程负责，
        不占 executor(max_workers=4) 的槽位，4 群并发不会因此耗尽线程池。

        竞态说明：action_busy 检查放在本函数最开头、紧邻实际发送前，替代旧版
        _deliver 里的一次性检查。HUMAN_PACE 的睡眠窗口里别的动作仍可能启动；
        但 UI 单线程公寓串行化所有 UIA 操作，动作只作为一次性 ui_call job 排队，
        不会与聊天发送在 UIA 层并发 —— 不声称两者绝对互斥。
        """
        data = ctx["data"]
        username = ctx.get("username") or ""
        target = ctx.get("target") or display_name(username)
        nickname = ctx.get("nickname") or ""
        content = ctx.get("content") or ""
        is_group = bool(ctx.get("is_group"))

        # 动作闸门：忙则投递到专用延迟线程，立刻释放 executor worker。
        # force=True 由 _deferred_worker 在等待结束后传入，避免无限重新入队。
        if not force and action_busy():
            log("正在做别的动作，回复投递到延迟队列（不占发送线程）：",
                target, "→", nickname, "：", (content or "")[:20])
            DEFERRED_Q.put(ctx)
            return
        # 注意：旧版在这里 `while action_busy(): time.sleep` 原地等，会长期占用
        # executor 的一个 worker（最长 ACTION_REPLY_WAIT_MAX 秒），已废弃。

        try:
            attachments = [a for a in (data.get("attachments") or []) if isinstance(a, dict)]
            # 注意：不能用 `or` 兜底 —— 服务端明确给空数组（bubbles=[]）的意思是
            # 「这条只发语音/表情，不要再打文字」。空数组是 falsy，用 or 会又拿 reply
            # 补发一条，造成「语音念一遍、文字再重复一遍」（2026-11-21 用户实测）。
            # 只有字段缺失（None）时才退回 reply。
            bubbles = data.get("bubbles")
            if bubbles is None:
                bubbles = [data["reply"]] if data.get("reply") else []
            bubbles = [b for b in bubbles if str(b or "").strip()]
            mention = str(data.get("mention") or "").strip()
            # 2026-11-27：一条文本可以 @ 多个人 —— mention_list 是完整名单；
            # 老服务端只给 mention 字符串，这里也兼容（合成单元素列表）。
            _mlist = data.get("mention_list")
            if isinstance(_mlist, list):
                mention_list = [str(x or "").strip() for x in _mlist if str(x or "").strip()]
            else:
                mention_list = []
            if not mention_list and mention:
                mention_list = [mention]
            # 生成期间又来了新消息 → 这条旧回复就不发了（避免回上一句）
            # 不再因为"有新消息"丢掉旧回复：宁可晚一点，也要回
            if not rate_guard(username):
                log("这条先压一下（%s）：%s" % (_RATE_WHY.get(str(username), "发送频率限制"), target))
                return
            preview = (bubbles[0] if bubbles else "") or ""
            if attachments:
                preview = preview or ("[%s]" % str(attachments[0].get("type") or "附件"))
            log("回复", ("群" if is_group else "私聊"), target, "→", nickname, "：", preview[:40])

            first = True
            for line in bubbles:
                if not line:
                    continue
                # 先「愣一下」再「打字」：真人不会收到就秒回，也不会瞬间丢出几十个字。
                # 第一句多想一点（刚看完消息），后面的气泡只等打字时间。
                if HUMAN_PACE:
                    if first:
                        _pause = human_pause("think")
                    else:
                        # 后续气泡：真人一口气拆成几条时快得很，但也常常中途停手改字。
                        # 以前固定 0.2±80%，改成按内容长度给一点差别 + 偶发停手。
                        _pause = human_spread(0.25 + min(0.9, len(line) * 0.02), 0.75)
                        if random.random() < 0.15:
                            _pause += random.uniform(0.5, 1.8)
                    _pause += type_delay(line)
                    if _pause > 0:
                        time.sleep(_pause)
                # 第一条如果是骂人/点名，用真 @（UI 里选成员），而不是纯文本 @名字
                # 2026-11-27 用户要求「不要老是 @ 人，一条可以 @ 多个人」：
                #   服务端只在混乱场景才给 mention_list（以前每条群回复都强行 @）。
                #   这里按列表逐个在 UI 里选人 —— 先键入第一个 @ 选出第一个人，后面的人
                #   继续在同一个输入框里追加「@名字」，一次发出去就是「@A @B 正文」。
                if first and mention_list and is_group:
                    body = line
                    # 正文里可能已经带了「@名字 」，先按 mention_list 全剥掉，避免 @ 两遍
                    for _m in mention_list:
                        for _prefix in ("@%s" % _m, "@ %s" % _m):
                            if body.startswith(_prefix):
                                body = body[len(_prefix):].lstrip(" ，,：:")
                                break
                    _ok = send_at_many(mention_list, body, target, username)
                    if _ok:
                        first = False
                        time.sleep(human_pause("bubble"))
                        continue
                    log("真 @ 失败，退回普通文本：", "、".join(mention_list))
                    if not line.startswith("@"):
                        line = "%s %s" % (" ".join("@%s" % m for m in mention_list), line)
                elif first and mention and is_group:
                    # 老桥接/老调用方只给 mention 字符串
                    body = line
                    for prefix in ("@%s" % mention, "@ %s" % mention):
                        if body.startswith(prefix):
                            body = body[len(prefix):].lstrip(" ，,：:")
                            break
                    if send_at(mention, body, target, username):
                        first = False
                        time.sleep(human_pause("bubble"))
                        continue
                    log("真 @ 失败，退回普通文本：", mention)
                    if not line.startswith("@"):
                        line = "@%s %s" % (mention, line)
                send_text(line, target, username, quote_text=(content if first and QUOTE_REPLY else None))
                first = False
                # 两条气泡之间的停顿：库的 rhythm gate 已经保证了两条消息不会贴着发，
                # 这里只是让「一句话拆几条」看起来自然一点，可配（wechat.bubbleGapSec）。
                # human_pause("bubble") 会在这个基础上抖 35%——固定间隔最好认。
                time.sleep(human_pause("bubble"))

            # 表情包 / 语音条：文字说完再发附件
            for att in attachments:
                kind = str(att.get("type") or "").strip().lower()
                try:
                    if kind == "sticker":
                        if att.get("favorite"):
                            # 收藏栏发不出去（面板没打开 / 收藏是空的）就退一张自己的表情包，别让这条回复空着
                            if not send_favorite_sticker(target, username):
                                log("收藏表情没发成，改发一张自己的表情包")
                                send_sticker(att.get("file") or att.get("tag") or "", target, username)
                        else:
                            # 服务端给的是具体文件路径（能精确重放同一张），tag 只是兜底
                            name = att.get("file") or att.get("tag") or ""
                            if not send_sticker(name, target, username) and att.get("file") and att.get("tag"):
                                send_sticker(att.get("tag"), target, username)
                    elif kind == "voice":
                        send_voice(
                            att.get("text") or "", target, username,
                            style=att.get("style") or "", voice=att.get("voice") or "",
                            long=bool(att.get("long")),
                        )
                    elif kind == "image":
                        # 她自己画的照片（服务端生成、落在 data/persona/generated）。
                        # path 是绝对路径：服务端和桥接同一台机器，直接发。
                        if not send_image_file(att.get("file") or "", target, username):
                            log("照片没发出去，这条只留文字：", os.path.basename(att.get("file") or ""))
                    else:
                        log("不认识的附件类型，跳过：", kind)
                except Exception as e:
                    log("发附件异常（%s）：" % kind, repr(e))
                # 文字到附件、附件到附件之间也别用固定 0.6 秒
                time.sleep(human_pause("attach"))
        except Exception as e:
            log("发送异常：", repr(e))

    def _deliver(payload, listener, batch_payloads=None):
        """把（可能已合批的）payload 发给服务端，再把回复投递给发送链路。"""
        try:
            username = payload.get("chat_id") or ""
            is_group = payload.get("chat_type") == "group"
            nickname = payload.get("senderName") or ""
            content = payload.get("text") or ""
            addressed = bool(payload.get("at_me"))
            # 消息洪峰：把前面几条已经准备好的 payload 塞进 batch（服务端只看这个数组，
            # 主消息仍然是 payload 自己 —— 也就是最新那句话）。
            if batch_payloads:
                payload = dict(payload)
                payload["batch"] = batch_payloads + [{
                    "sender_id": payload.get("sender_id") or "",
                    "senderName": nickname,
                    "text": content,
                    "at_me": addressed,
                    "msg_id": payload.get("msg_id") or "",
                    "kind": "text",
                    "ts": int(time.time() * 1000),
                }]
                log("消息洪峰：%d 条合成一批，只回一次" % len(payload["batch"]))


            # 服务端可能正好在重启（改配置、崩溃后被守护进程拉起），
            # 一次 connection refused 就把这条消息丢掉，用户看到的就是「又断了」。
            # 这里重试到 ~25 秒，覆盖服务端重启窗口；真起不来才放弃。
            data = None
            last_err = None
            _t_send = time.time()
            for _try in range(8):
                try:
                    headers = {"x-whale-bridge": "1"}
                    if token:
                        headers["x-bot-token"] = token
                    r = requests.post(
                        bot_url,
                        json=payload,
                        headers=headers,
                        timeout=150,   # 图生图（wan2.5-i2i-preview）约 60~90 秒，75 不够，放宽到 150
                    )
                    data = r.json()
                    last_err = None
                    if _try:
                        log("鲸鲸服务已恢复（第 %d 次重试成功）" % _try)
                    break
                except Exception as e:
                    last_err = e
                    if _try == 0:
                        log("鲸鲸服务连不上，先重试（服务可能在重启）：", repr(e))
                    if time.time() - _t_send > 30:      # 最多等 30 秒，别把唯一线程卡死
                        break
                    time.sleep(min(1.5 * (2 ** _try), 4.0))
            if data is None:
                log("请求鲸鲸失败（等了 %.0f 秒仍连不上，服务没起来）：%r"
                    % (time.time() - _t_send, last_err))
                return

            attachments = [a for a in (data.get("attachments") or []) if isinstance(a, dict)]
            # 附件的实际发送已随整段「写回复」逻辑抽到 _emit_reply(ctx)：
            # kind == "image" 走 send_image_file(...) 通用发图链路，sticker/voice 各有分支。
            # 这里只保留「有没有可发内容」的前置判断，真正的发送由延迟线程执行。
            if data.get("action") != "reply":
                if is_group and addressed:
                    log("鲸鲸没接话：", nickname, "→", content[:20], "|", data.get("reason"))
                return
            if not data.get("reply") and not attachments:
                if is_group and addressed:
                    log("鲸鲸没接话：", nickname, "→", content[:20], "|", data.get("reason"))
                return

            # 演示模式（服务端没配 Key，说的是内置台词）：提醒一次，别让人以为「没 Key 也能真聊」
            if data.get("mock") and not MOCK_NOTICED["done"]:
                MOCK_NOTICED["done"] = True
                log("[!] 服务端现在是「演示模式」：没配置 API Key，她回的是内置台词，不是真模型。")
                log("    去网页右上角「设置」填一把 Key（DeepSeek / 智谱 都行）就会切成真模型。")

            # 夜间静默：这个点她在睡觉，除了主人的私聊，谁的消息都先不回。
            # 消息本身已经进服务端历史了（她醒了能接上），这里只是不发出写动作 ——
            # 「凌晨三点还在秒回」是最容易被判定成脚本的行为之一。
            if is_group or not is_master_username(username):
                if in_night_quiet():
                    log("夜里静默（%s），这条先不发：%s" % (NIGHT_QUIET_RAW, display_name(username)))
                    return

            target = display_name(username)
            # 2026-12-13 返工：把整段「往微信里写回复」的逻辑抽到 _emit_reply(ctx)，
            # 并以 ctx 承载这里已经算好的全部局部变量。动作闸门（action_busy）检查
            # 已移到 _emit_reply 最开头、紧邻实际发送前；忙时不在这里原地等待，
            # 而是由 _emit_reply 投递到专用延迟队列 DEFERRED_Q，立刻释放 executor worker。
            ctx = {
                "data": data,
                "payload": payload,
                "listener": listener,
                "batch_payloads": batch_payloads,
                "username": username,
                "target": target,
                "nickname": nickname,
                "content": content,
                "is_group": is_group,
                "addressed": addressed,
            }
            _emit_reply(ctx)
        except Exception as e:
            log("投递回复异常：", repr(e))

    # —— 自检入口：只测「发表情包 / 收藏表情 / 发语音条」，不启动监听 ——
    # 用法（先把正常的桥接停掉，否则单实例锁会拦住）：
    #   runtime\python\python.exe examples\wechatauto_bridge.py --test-chat 文件传输助手 --test-sticker 开心
    #   runtime\python\python.exe examples\wechatauto_bridge.py --test-chat 文件传输助手 --test-favorite
    #   runtime\python\python.exe examples\wechatauto_bridge.py --test-chat 文件传输助手 --test-voice "主人我来啦"
    #   runtime\python\python.exe examples\wechatauto_bridge.py --list-audio
    #   runtime\python\python.exe examples\wechatauto_bridge.py --list-tts
    #   runtime\python\python.exe examples\wechatauto_bridge.py --test-tts "主人晚安" --style 撒娇
    def _arg_of(flag, default=""):
        if flag in sys.argv:
            i = sys.argv.index(flag)
            if i + 1 < len(sys.argv):
                return str(sys.argv[i + 1])
        return default

    if "--check-window" in sys.argv or "--fix-window" in sys.argv:
        # 诊断 / 修复微信窗口的绘制：用户 m05044 反馈「点麦克风没反应」，
        # 实测根因是窗口画面冻住 / 底部没画出来（工具栏落在黑带里）。
        _h = find_weixin_hwnd()
        if not _h:
            log("找不到微信主窗（没开微信？）")
            return 2
        import win32gui as _wg
        log("微信主窗 hwnd=%d rect=%s" % (_h, _wg.GetWindowRect(_h)))
        _ol, _ot = window_paint_origin(_h)
        if _ol > 24 or _ot > 24:
            log("内容起点偏移：(%d,%d) —— 左边和顶上被切掉了，得重启微信才能恢复" % (_ol, _ot))
        else:
            log("内容起点：(%d,%d)" % (_ol, _ot))
        _ok, _why = window_layout_sane(_h)
        log("窗口体检：%s（%s）" % ("正常" if _ok else "不正常", _why))
        log("绘制底边=%d，指纹=%s" % (window_content_bottom(_h), _window_digest(_h)))
        if "--fix-window" in sys.argv:
            _fixed = heal_window_paint(_h)
            _ok2, _why2 = window_layout_sane(_h)
            log("修复%s：%s（%s）" % ("成功" if _fixed and _ok2 else "未成功",
                                      "正常" if _ok2 else "仍不正常", _why2))
            return 0 if _ok2 else 1
        return 0 if _ok else 1

    if "--emoji-panel-shot" in sys.argv:
        SELFTEST_ATTACH["on"] = True
        _shot_chat = _arg_of("--test-chat", "文件传输助手")
        log("诊断：打开「%s」的表情面板并截图" % _shot_chat)
        return 0 if emoji_panel_shot(_shot_chat) else 1

    if "--add-favorite" in sys.argv:
        SELFTEST_ATTACH["on"] = True
        _fav_path = _arg_of("--add-favorite", "").strip().strip('"')
        _fav_chat = _arg_of("--test-chat", "文件传输助手")
        if not _fav_path or not os.path.isfile(_fav_path):
            log("--add-favorite 后面要跟一张图片的完整路径")
            return 2
        log("把「%s」发到「%s」，准备加进微信表情收藏…" % (os.path.basename(_fav_path), _fav_chat))
        if send_sticker(_fav_path, _fav_chat, ""):
            log("已发送。现在在微信里右键这张图 →「添加表情」，它就会进 ❤ 收藏栏；")
            log("之后她写 [[表情:收藏]] 就能直接发它（真·表情，不是图片）。")
            return 0
        return 1

    if ("--test-sticker" in sys.argv or "--test-voice" in sys.argv
            or "--test-favorite" in sys.argv or "--test-image" in sys.argv):
        SELFTEST_ATTACH["on"] = True
        test_chat = _arg_of("--test-chat", "文件传输助手")
        all_ok = True
        # 发她自己画的照片（附件里 type=image 走的就是这条链路，以前从没单独测过）
        img = _arg_of("--test-image", "").strip().strip('"')
        if img:
            if not os.path.isfile(img):
                log("--test-image 后面要跟一张图片的完整路径：%s" % img)
                all_ok = False
            else:
                log("自检：在「%s」里发照片「%s」" % (test_chat, os.path.basename(img)))
                all_ok = send_image_file(img, test_chat, "") and all_ok
        tag = _arg_of("--test-sticker", "")
        if tag:
            log("自检：在「%s」里发表情包「%s」" % (test_chat, tag))
            all_ok = send_sticker(tag, test_chat, "") and all_ok
        if "--test-favorite" in sys.argv:
            log("自检：在「%s」里发一个收藏表情" % test_chat)
            all_ok = send_favorite_sticker(test_chat, "") and all_ok
        say = _arg_of("--test-voice", "")
        if say:
            log("自检：在「%s」里发语音条「%s」" % (test_chat, say))
            all_ok = send_voice(say, test_chat, "") and all_ok
        log("自检结束：", "成功" if all_ok else "有失败（看上面的日志）")
        return 0 if all_ok else 1

    log("开始监听新消息…（Ctrl+C 退出）")
    # 以前是 max_workers=1：一条消息从收下到发出要等模型生成（正常 2~3 秒，
    # 慢的时候十几秒），这期间**所有群**的消息全排队，群里一刷屏就跟不上话题。
    # 现在几个群可以并行处理，但同一个群内严格按顺序（下面按 chat 排队），
    # 否则同一句话会被重复回、回复顺序也会乱。
    executor = ThreadPoolExecutor(max_workers=4)
    _chat_q = {}
    _chat_busy = set()
    _chat_guard = threading.Lock()

    # 2026-12-13 返工：动作期间受阻的回复，投递到这个专用队列，由独立守护线程
    # 慢慢等动作结束再发。绝不占 executor(max_workers=4) 的槽位 —— 旧版在
    # _deliver 里 while action_busy(): sleep，4 个群同时撞上动作就把线程池耗尽，
    # 跨群并行直接失效。这里单独一个线程就够（等待不耗 UIA 资源）。
    DEFERRED_Q = queue.Queue()

    def _deferred_worker():
        """专用延迟发送线程：等动作结束 → 走正常 UI 链路把回复发出去。

        超时（ACTION_REPLY_WAIT_MAX）不再假装「绝不丢消息」，而是如实记一条日志
        后按正常的 ui_call 链路发送；UITimeout 仍可能让这条发送失败，由 ui_call
        记录真实结果。force=True 只为避免已等待完毕的 ctx 再次入队。
        """
        while True:
            ctx = DEFERRED_Q.get()
            try:
                if ctx is None:
                    return
                waited = 0.0
                # 0.5s 轮询：动作一般十几秒就完；这个线程不占 executor，不会影响并行。
                while action_busy() and waited < ACTION_REPLY_WAIT_MAX:
                    time.sleep(0.5)
                    waited += 0.5
                if action_busy():
                    log("延迟回复等动作 %.0fs 仍忙，按正常 UI 链路发送（可能失败，看 ui_call 日志）："
                        % waited, ctx.get("target") or "", "：", (ctx.get("content") or "")[:20])
                else:
                    log("动作结束，发延迟回复（等了 %.1fs）：" % waited,
                        ctx.get("target") or "", "：", (ctx.get("content") or "")[:20])
                _emit_reply(ctx, force=True)
            finally:
                DEFERRED_Q.task_done()

    threading.Thread(target=_deferred_worker, name="whale-deferred-reply", daemon=True).start()

    def _drain_chat(key):
        """把某个群排队的消息处理完；处理期间别的群不受影响。

        消息洪峰（BURST_WINDOW > 0）：收到一条之后先等一小会儿，把紧跟着进来的
        几条一起收下、合成一批只请一次模型 —— 否则群里一刷屏，她就一条一句地追着回，
        看着像在挨个打卡，而不是在同一个人聊。
        """
        while True:
            with _chat_guard:
                q = _chat_q.get(key)
                if q is None or q.empty():
                    _chat_busy.discard(key)
                    # 空的队列别留着，群多了会一直攒
                    if q is not None:
                        _chat_q.pop(key, None)
                    return
            item = q.get()
            try:
                if BURST_WINDOW > 0:
                    _drain_burst(key, q, item)
                else:
                    on_message_inner(item[0], item[1])
            except Exception as e:
                log("处理消息出错：", repr(e))

    def _drain_burst(key, q, first):
        """收下第一条后等 BURST_WINDOW 秒，把紧跟来的几条合成一批只回一次。

        批里每条仍然各自过门槛（太旧的、重投的、自己发的照样丢），
        主消息用批里最后一条（最新的那句话），其余塞进 batch 交给服务端。
        """
        batch = [first]
        deadline = time.time() + BURST_WINDOW
        while len(batch) < BURST_MAX:
            left = deadline - time.time()
            if left <= 0:
                break
            try:
                nxt = q.get(timeout=left)
            except queue.Empty:
                break
            batch.append(nxt)
        # 逐条准备；批里每一条都要过门槛（太旧/重投/自己发的照样丢）
        prepared = []
        for it in batch:
            item = _prepare_payload(it[0])
            if not item:
                continue
            prepared.append((it[0], item, it[1]))
        if not prepared:
            return
        # 主消息 = 最后一条（最新那句话）；前面几条作为 batch 一起交上去
        prior = [
            {
                "sender_id": p[1].get("sender_id") or "",
                "senderName": p[1].get("senderName") or "",
                "text": p[1].get("text") or "",
                "at_me": bool(p[1].get("at_me")),
                "msg_id": p[1].get("msg_id") or "",
                "kind": "text",
                "ts": 0,
            }
            for p in prepared[:-1]
        ]
        main_msg, main_payload, main_listener = prepared[-1]
        on_message_inner(main_msg, main_listener, prior or None, main_payload)

    def on_message(msg, listener):
        # 每条消息按会话排队：同群保序，跨群并行，发送慢不再阻塞后面消息
        key = msg.get("username") or ""
        try:
            with _chat_guard:
                q = _chat_q.get(key)
                if q is None:
                    q = queue.Queue()
                    _chat_q[key] = q
                q.put((msg, listener))
                if key in _chat_busy:
                    return
                _chat_busy.add(key)
            executor.submit(_drain_chat, key)
        except Exception as e:
            log("提交消息处理失败：", repr(e))

    listener = Listener(db, interval=0.4)
    listener.add_all(on_message)
    listener.start()
    def recent_chats(limit=2, within=1800):
        out = []
        # 以前这里写死只扫 20 个会话，于是 care/share 传 limit=50 也只可能拿到 20 个，
        # 「最近 7 天活跃的群/私聊」实际上被截成「最近 20 个会话里的活跃者」。
        # 按调用方要的数量扫，但封顶 200，别为了凑数把整个库翻一遍。
        scan = max(20, min(200, int(limit or 20)))
        try:
            for s in db.get_sessions(limit=scan):
                u = s.get("username") or ""
                if not u or u == "filehelper":
                    continue
                try:
                    ms = db.get_messages(u, limit=1)
                except Exception:
                    continue
                if not ms:
                    continue
                t = float(ms[0].get("create_time") or 0)
                if t and (time.time() - t) > within:
                    continue
                out.append((u, display_name(u)))
                if len(out) >= limit:
                    break
        except Exception:
            pass
        return out

    def notify_away():
        for u, name in recent_chats():
            send_text("我先去休息一下，晚点回你～", name, u, force=True)
            NOTIFIED.append((u, name))
            time.sleep(0.3)
        if NOTIFIED:
            log("已通知最近的聊天：", "、".join(n for _, n in NOTIFIED))

    def share_watch():
        """每隔一段时间自己刷 B 站热门，挑一个没分享过的发到最近活跃的群/私聊。

        和主动搭话同一套节奏：该不该发交给服务端 /api/share/due 判断（时间窗 / 频率 /
        每日上限都在 src/share.js 里算，改配置不用改脚本）。这里只管三件事：到点问一次、
        挑一个不是正在聊的会话、把生成的内容发出去。分享形式（视频 / 文案 / 关心 / 表情）
        由服务端决定，视频形式带链接，其它形式直接发文字。
        """
        state_file = os.path.join(ROOT, "data", "share-state.json")

        def load_state():
            try:
                with open(state_file, "r", encoding="utf-8") as f:
                    return json.load(f) or {}
            except Exception:
                return {}

        def save_state(st):
            try:
                os.makedirs(os.path.dirname(state_file), exist_ok=True)
                with open(state_file, "w", encoding="utf-8") as f:
                    json.dump(st, f, ensure_ascii=False)
            except Exception:
                pass

        while True:
            time.sleep(30)
            share_cfg = live_cfg().get("share") or {}
            if not bool(share_cfg.get("enabled", True)):
                continue
            if game_running() or away_active() or foreground_is_fullscreen():
                continue
            st = load_state()
            last_ts = float(st.get("lastTs") or 0)
            today = time.strftime("%Y-%m-%d")
            sent = int(st.get("count") or 0) if st.get("day") == today else 0
            base = bot_url.rsplit("/webhook", 1)[0]
            # 该不该发，问服务端（时间窗 / 频率 / 每日上限）
            try:
                r = requests.get(
                    base + "/api/share/due",
                    params={"last": int(last_ts * 1000), "sentToday": sent},
                    timeout=15,
                )
                due = r.json() or {}
            except Exception:
                continue
            if not due.get("due"):
                continue
            # 正在聊的会话先别打扰：连续 quietAfterMinutes 分钟内有过消息就跳过（每轮读最新值）
            share_quiet = float(share_cfg.get("quietAfterMinutes", 30) or 0)
            active = set()
            if share_quiet > 0:
                try:
                    active = set(u for u, _n in recent_chats(limit=50, within=int(share_quiet * 60)))
                except Exception:
                    active = set()
            targets = []
            try:
                for u, name in recent_chats(limit=12, within=7 * 86400):
                    if u not in active:
                        targets.append((u, name))
                    if len(targets) >= 3:
                        break
            except Exception:
                targets = []
            if not targets:
                log("主动分享：最近都在聊，这次先不打扰")
                # 没目标就往后推，别卡在这疯狂重试
                save_state({"lastTs": time.time(), "day": today, "count": sent})
                continue
            # 记录本次尝试时间（无论成不成，都算一次节奏）
            save_state({"lastTs": time.time(), "day": today, "count": sent})
            for u, name in targets:
                try:
                    # 分享要先搜 B 站再让模型写一句，40 秒会撞线（同 care）
                    r2 = requests.get(base + "/api/share", params={"chat": u}, timeout=90)
                    data = r2.json()
                except Exception as e:
                    log("拉取分享内容失败：", repr(e))
                    continue
                # 好感度太低 / 硬性不回 / 这个点对方明显不在线 → 换下一个人，别按头打扰
                if data.get("should") is False:
                    log("主动分享 → %s 这次跳过（%s）" % (name, data.get("reason") or "不该发"))
                    continue
                kind = str(data.get("kind") or "video")
                # 「关心」只发私聊：群里一句「累不累」会像在跟某个人说话，也容易被当成对全群撒娇。
                # 服务端已经按群聊过滤掉了 care，这里再挡一道（服务端还没重启时兜底）。
                if kind == "care" and str(u).endswith("@chatroom"):
                    log("主动分享 → %s 跳过（关心类不发群）" % name)
                    continue
                video = data.get("video")
                if kind == "video" and video:
                    title = str(video.get("title") or "")[:60]
                    link = str(video.get("url") or "")
                    comment = str(data.get("comment") or "").strip()
                    if not comment:
                        comment = random.choice([
                            "这个看着还行，评论区比视频有意思",
                            "刚刷到，你们看看",
                            "有点意思，我接着刷了",
                        ])
                    text = "%s\n%s" % (link, comment)
                    log("主动分享视频 →", name, title[:30])
                else:
                    text = str(data.get("text") or "").strip()
                    if not text:
                        continue
                    log("主动分享%s →" % ("文案" if kind != "care" else "关心"), name, text[:30])
                ok = send_text(text, name, u)
                # 「表情」形式：文案后面再补一张真的表情包（以前只发文案，等于没实现）
                if kind == "sticker":
                    st = data.get("sticker") if isinstance(data.get("sticker"), dict) else {}
                    st_file = str(st.get("file") or "")
                    if st_file:
                        if not send_sticker(st_file, name, u):
                            log("分享表情没发出去（文案已发）：", os.path.basename(st_file))
                    else:
                        log("分享表情：服务端没给图片文件，这条只发了文案")
                if ok is not False:
                    save_state({"lastTs": time.time(), "day": today, "count": sent + 1})
                break

    def care_watch():
        """主动搭话：没事的时候她自己来问一句「在干啥 / 累不累」。

        和主动分享同一套节奏，但「该不该发」交给服务端判断（时间窗 / 频率 / 每日上限都在
        src/care.js 里，改配置不用改脚本）。这里只管三件事：到点问一次、挑一个不是正在聊的
        会话、把生成的话发出去。
        """
        state_file = os.path.join(ROOT, "data", "care-state.json")

        def load_state():
            try:
                with open(state_file, "r", encoding="utf-8") as f:
                    return json.load(f) or {}
            except Exception:
                return {}

        def save_state(st):
            try:
                os.makedirs(os.path.dirname(state_file), exist_ok=True)
                with open(state_file, "w", encoding="utf-8") as f:
                    json.dump(st, f, ensure_ascii=False)
            except Exception:
                pass

        # 主动搭话发失败的人先冷却一段时间，别每分钟重新切会话再失败一次。
        # 2026-11-22 用户报「桥联坏了，一直在选聊天」：日志里 17:36~17:50 对同一个人
        # 试了 5 次，每次都重新切会话、重新调模型、每次都失败。挑人逻辑只看
        # 「最近 7 天聊过、且不在 active 里」，跟「上一轮刚发失败」完全无关 ——
        # 于是失败一次就变成每分钟一次的无谓重试。
        def _fail_cooldown_sec():
            try:
                v = float((live_cfg().get("care") or {}).get("failCooldownSec", 1800) or 1800)
            except Exception:
                v = 1800.0
            return max(600.0, v)          # 至少 10 分钟：<10 分钟等于没冷却

        def _cool_down_care_targets(uids):
            if not uids:
                return
            try:
                st = load_state()
                cool = dict(st.get("careCool") or {})
                until = time.time() + _fail_cooldown_sec()
                for uid in uids:
                    cool[str(uid)] = until
                # 顺手清掉已过期的，免得文件越写越大
                now_ts = time.time()
                cool = {k: v for k, v in cool.items() if float(v or 0) > now_ts}
                st["careCool"] = cool
                save_state(st)
            except Exception:
                pass

        def _care_cooling(uids):
            """这些 uid 里哪些还在冷却期。读不到状态就返回空集合（不影响正常挑选）。"""
            try:
                cool = (load_state().get("careCool") or {})
                now_ts = time.time()
                return set(str(u) for u in uids
                           if float(cool.get(str(u)) or 0) > now_ts)
            except Exception:
                return set()

        while True:
            time.sleep(60)
            care_cfg = live_cfg().get("care") or {}
            if not bool(care_cfg.get("enabled", True)):
                continue
            if game_running() or away_active() or foreground_is_fullscreen():
                continue
            st = load_state()
            last_ts = float(st.get("lastTs") or 0)
            today = time.strftime("%Y-%m-%d")
            sent = int(st.get("count") or 0) if st.get("day") == today else 0
            base = bot_url.rsplit("/webhook", 1)[0]
            try:
                r = requests.get(
                    base + "/api/care/due",
                    params={"last": int(last_ts * 1000), "sentToday": sent},
                    timeout=15,
                )
                due = r.json() or {}
            except Exception:
                continue
            if not due.get("due"):
                continue
            # 正在聊的会话先别打扰：连续 quietAfterMinutes 分钟内有过消息就跳过（每轮读最新值）
            care_quiet = float(care_cfg.get("quietAfterMinutes", 20) or 0)
            active = set()
            if care_quiet > 0:
                try:
                    active = set(u for u, _n in recent_chats(limit=50, within=int(care_quiet * 60)))
                except Exception:
                    active = set()
            targets = []
            try:
                cand = list(recent_chats(limit=12, within=7 * 86400))
            except Exception:
                cand = []
            # 刚发失败过的人先排除（见 _cool_down_care_targets）
            cooling = _care_cooling([u for u, _n in cand])
            if cooling:
                log("主动搭话：%d 个人刚发失败过，这次先跳过（冷却 %d 秒）"
                    % (len(cooling), int(_fail_cooldown_sec())))
            for u, name in cand:
                # 主动搭话是「一对一找你说句话」：群里 @ 全体问「在干啥」很怪，
                # 而且服务端拿不到群成员，会把她对主人的称呼按到整个群头上。
                if str(u).endswith("@chatroom"):
                    continue
                if u in active or str(u) in cooling:
                    continue
                targets.append((u, name))
                if len(targets) >= 3:
                    break
            if not targets:
                log("主动搭话：最近都在聊，这次先不打扰")
                # 没目标也算走过一轮节奏，别每分钟重算、反复调模型
                save_state({"lastTs": time.time(), "day": today, "count": sent})
                continue
            # 记录本次尝试时间（无论成不成，都算一次节奏）。
            # 以前只在发送成功时写，UIA 一发不出去就每 60 秒重试一次：
            # 2026-11-20 22:39~23:00 实测同一句话生成了 20 多次，模型白烧、日志刷屏。
            save_state({"lastTs": time.time(), "day": today, "count": sent})
            tried = []
            for u, name in targets:
                try:
                    # 40 秒不够：这句要调模型，慢的时候 40~60 秒（日志里 4 次
                    # ReadTimeout 全是 40s 撞线，模型已经算完、话却丢了，白烧 token）。
                    # 90 秒仍超时就当这条跳过，反正 lastTs 已经推进，不会卡住节奏。
                    r2 = requests.get(base + "/api/care", params={"chat": u}, timeout=90)
                    data = r2.json() or {}
                except Exception as e:
                    log("生成搭话失败：", repr(e))
                    continue
                text = str(data.get("text") or "").strip()
                # 这个点对方明显不在线 / 硬性不回 → 换下一个人，别按头打扰
                if not text:
                    reason = str(data.get("reason") or "")
                    if reason:
                        log("主动搭话 → %s 这次跳过（%s）" % (name, reason))
                    continue
                log("主动搭话 →", name, text[:30])
                ok = send_text(text, name, u)
                if ok is not False:
                    save_state({"lastTs": time.time(), "day": today, "count": sent + 1})
                    break
                # 2026-11-22：发送失败时这里原来也是 break（等于只试一个人就放弃），
                # 但**同一个 target 会在下一分钟被重新挑中** —— 因为挑人只看
                # 「最近 7 天聊过 + 不在 active 里」，跟「上一轮刚发失败」无关。
                # 用户原话「桥联坏了，一直在选聊天」：日志里 17:13:00 之后
                # 每分钟都重新切会话、重新调模型、每次失败，就是这条循环。
                # 现在：这一轮已经试过的人记进 state，冷却期内不再选他。
                tried.append(u)
                log("主动搭话 → %s 发送失败，先记下，等会儿不再找他（避免反复切会话）" % name)
            if tried:
                _cool_down_care_targets(tried)


    def followup_watch():
        """追问：刚聊得起劲，对方突然没声了，她隔一会儿再接一句。

        和 care_watch 的区别：care 是「好久没说话了，我自己开个头」，这里是
        「话还没说完人不见了」，所以只接着刚才那句问，不另开话题。

        「该不该追」全交给服务端（src/followup.js：是不是问句、隔了多久、
        追过几次、今天还有没有额度），这里只管轮询、生成、发送、回报。
        """
        base = bot_url.rsplit("/webhook", 1)[0]
        while True:
            time.sleep(90)
            if game_running() or away_active() or foreground_is_fullscreen():
                continue
            try:
                r = requests.get(base + "/api/followup/due", timeout=15)
                due = (r.json() or {}).get("due") or []
            except Exception:
                continue
            if not due:
                continue
            # 一次只追一个会话，避免几条私聊同时被她催
            for item in due[:1]:
                key = str(item.get("key") or "")
                u = str(item.get("chat") or "")
                if not key or not u:
                    continue
                name = ""
                try:
                    name = display_name(u)
                except Exception:
                    name = ""
                try:
                    r2 = requests.get(base + "/api/followup", params={"chat": key}, timeout=40)
                    data = r2.json() or {}
                except Exception as e:
                    log("生成追问失败：", repr(e))
                    continue
                text = str(data.get("text") or "").strip()
                if not text:
                    reason = str(data.get("reason") or "")
                    if reason:
                        log("追问 → %s 这次跳过（%s）" % (name or u, reason))
                    continue
                log("追问 →", name or u, "（静了 %s 分钟）" % item.get("idleMinutes"), text[:30])
                # 先记账再发：这句话她已经「说出口」了。
                # 以前只有发送成功才回报，UIA 一发不出去（窗口被占 / 搜不到人），
                # 90 秒后 /api/followup/due 又说「该追」，同一个人能被追出几十条：
                # 2026-11-20 08:39~10:33 实测对 wxid_selftest_a 连着追了 76 次，每次都是一次模型调用。
                try:
                    requests.post(base + "/api/followup/sent", json={"chat": key}, timeout=10)
                except Exception:
                    pass
                if send_text(text, name, u) is False:
                    log("追问没发出去 →", name or u, "（已算追过一次，不会马上重试）")

    def birthday_watch():
        """生日祝福：查到今天有人过生日，就主动说一句。

        「今天谁过生日 / 祝福过没有」都由服务端判断（档案里记的生日，一天只发一次，
        配置 profile.birthdayGreet 关掉就什么都不发）。这里只管查、生成、发送、回报。
        """
        base = bot_url.rsplit("/webhook", 1)[0]
        birthday_tries = {}          # "YYYY-MM-DD|uid" -> 试了几次
        while True:
            time.sleep(300)
            if game_running() or away_active() or foreground_is_fullscreen():
                continue
            try:
                r = requests.get(base + "/api/birthday/due", timeout=15)
                due = (r.json() or {}).get("due") or []
            except Exception:
                continue
            if not due:
                continue
            for item in due[:1]:
                u = str(item.get("chat") or "")
                name = str(item.get("name") or "")
                if not u:
                    continue
                try:
                    r2 = requests.get(base + "/api/birthday", params={"chat": u}, timeout=40)
                    data = r2.json() or {}
                except Exception as e:
                    log("生成生日祝福失败：", repr(e))
                    continue
                text = str(data.get("text") or "").strip()
                if not text:
                    continue
                log("生日祝福 →", name, text[:30])
                ok = send_text(text, name, u)
                today_key = time.strftime("%Y-%m-%d") + "|" + u
                if ok is False:
                    # 发不出去别一整天每 5 分钟重来一遍（一天 288 次模型调用，还会反复抢微信窗口）。
                    # 同一个人当天最多试 3 次，每次失败退避 30 分钟；3 次都不行就记成「祝过了」，明年再说。
                    birthday_tries[today_key] = birthday_tries.get(today_key, 0) + 1
                    if birthday_tries[today_key] < 3:
                        log("生日祝福没发出去 →", name or u, "（30 分钟后再试）")
                        time.sleep(1800)
                        continue
                    log("生日祝福三次都没发出去 →", name or u, "（今天不再试）")
                try:
                    requests.post(base + "/api/birthday/done", json={"chat": u}, timeout=15)
                except Exception:
                    pass

    # ---------------- 主动动作：拍一拍 / 发朋友圈 / 加好友 / 同意好友申请 ----------------
    # 这几件事和「发消息」不一样：它们要真的去点微信的界面。控件名都在本机微信 4.1.x 上
    # 逐个实测过（产物在 data/probe-*.txt），所以这里尽量按 Name / ClassName 找，
    # 少用写死坐标；真找不到才退到坐标点击。
    #
    #   拍一拍     右键对方头像 → 菜单『拍一拍』
    #   发朋友圈   发现 → 朋友圈 → 右键『发表』→『发表文字』→ 填正文 → 点『发表』
    #   加好友     全局搜索 →『网络查找手机/QQ号：』→ 添加朋友窗 → 填账号 → 搜索 → 添加到通讯录
    #   同意申请   通讯录 → 新的朋友 → 点开待验证的行 →『前往验证』→ 确认
    #
    # 全部必须跑在 UI 线程里（碰 COM / UIA / 鼠标），所以外面统一包 ui_call。

    def _fix_gbk(s):
        """微信有些菜单项的 Name 是 GBK 被当成 UTF-8 解的乱码（如 '鍙戣〃鏂囧瓧'），能还原就还原。"""
        try:
            t = str(s or "")
            return t.encode("gbk").decode("utf-8")
        except Exception:
            return str(s or "")

    def _name_has(ctrl, *words):
        """控件的 Name 里有没有这些词（原文或还原乱码后）。"""
        try:
            nm = str(ctrl.Name or "")
        except Exception:
            return False
        if not nm:
            return False
        fixed = _fix_gbk(nm)
        for w in words:
            if w in nm or w in fixed:
                return True
        return False

    def _cls_is(ctrl, *suffixes):
        try:
            cn = str(ctrl.ClassName or "")
        except Exception:
            return False
        return any(cn.endswith(sfx) for sfx in suffixes)

    def _children(ctrl):
        try:
            return list(ctrl.GetChildren())
        except Exception:
            return []

    def _get_uia():
        g = ensure_gui()
        u = g._get_uia()
        if u is None:
            raise RuntimeError("UIA 不可用（微信窗口没物化）")
        return u

    def _tree_alive(win, min_nodes=6, max_depth=4):
        """主窗 UIA 树是不是活的：只看前几层，够快。

        微信的 Qt accessibility 会自己「掉」——实测一次探测之后主窗只剩一个
        MMUIRenderSubWindow，mmui:: 控件一个都不剩，所有靠 UIA 的功能全废。
        掉成这样时节点数会是个位数（1~2）。
        """
        if win is None:
            return False
        n = 0
        queue = [(win, 0)]
        while queue and n < min_nodes:
            node, d = queue.pop(0)
            for ch in _children(node):
                n += 1
                cls = str(getattr(ch, "ClassName", "") or "")
                if cls.startswith("mmui::"):
                    return True
                if d + 1 < max_depth:
                    queue.append((ch, d + 1))
        return n >= min_nodes

    def _heal_tree(uia, tries=3):
        """把掉了的 UIA 树救回来：Ctrl+Alt+W 隐藏再显示一次（微信自带热键）。

        实测这是唯一不重启微信就能让 mmui:: 控件重新长出来的办法：
        树掉的时候（只有 MMUIRenderSubWindow）按一下，节点数立刻回到 40+。
        返回 True 表示树回来了。
        """
        import ctypes
        import time as _t
        import win32api
        import win32con
        import win32gui

        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        VK_CONTROL, VK_MENU, VK_W = 0x11, 0x12, 0x57

        def _press():
            win32api.keybd_event(VK_CONTROL, 0, 0, 0)
            win32api.keybd_event(VK_MENU, 0, 0, 0)
            win32api.keybd_event(VK_W, 0, 0, 0)
            _t.sleep(0.1)
            win32api.keybd_event(VK_W, 0, win32con.KEYEVENTF_KEYUP, 0)
            win32api.keybd_event(VK_MENU, 0, win32con.KEYEVENTF_KEYUP, 0)
            win32api.keybd_event(VK_CONTROL, 0, win32con.KEYEVENTF_KEYUP, 0)

        win = None
        try:
            win = uia._find_main()
        except Exception:
            win = None
        if _tree_alive(win):
            return True

        # 先把微信抢到前台，热键才吃得到
        hwnd = 0
        for h, _t0, cls, _r in _top_windows():
            if cls.startswith("Qt51514QWindowIcon") and win32gui.GetWindowText(h):
                hwnd = h
                break
        if not hwnd:
            log("救树：找不到微信主窗")
            return False
        try:
            f = user32.GetForegroundWindow()
            ft = user32.GetWindowThreadProcessId(f, None)
            mt = kernel32.GetCurrentThreadId()
            att = False
            if ft and ft != mt:
                att = bool(user32.AttachThreadInput(ft, mt, True))
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
            win32gui.SetForegroundWindow(hwnd)
            _t.sleep(0.5)
            if att:
                user32.AttachThreadInput(ft, mt, False)
        except Exception as e:  # noqa: BLE001
            log("救树：抢前台失败", repr(e))

        for i in range(tries):
            try:
                _press()                 # 隐藏
                _t.sleep(1.2)
                _press()                 # 显示
                _t.sleep(2.2)
            except Exception as e:  # noqa: BLE001
                log("救树：按热键失败", repr(e))
                return False
            try:
                win = uia._find_main()
            except Exception:
                win = None
            if _tree_alive(win):
                log("UIA 树掉了，按一次 Ctrl+Alt+W 救回来了（第 %d 次）" % (i + 1))
                return True
        log("UIA 树掉了，连续 %d 次隐藏/显示都没救回来" % tries)
        return False

    def _escape_overlay(uia, win=None, tries=2):
        """把挡路的浮层收掉（搜索下拉 / 各种 popover）。

        为什么必须有这一步：左侧搜索框展开后会盖出 mmui::SearchContentPopover，
        它是一颗独立顶层窗（Qt51514QWindowToolSaveBits），把主窗 MainView 挡在后面。
        back_to_chat_tab() 只点「微信」tab，关不掉它 —— 于是「从朋友圈返回聊天」
        就会一直卡在那里，日志看着像 UIA 假死，其实是浮层没退。

        顺序（先温和后强硬）：
          1. 按 ESC 一次（最像人，绝大多数浮层吃这个）
          2. 还不行就对那颗顶层浮层发 WM_CLOSE
          3. 再不行才动用主窗隐藏/显示（Ctrl+Alt+W），这个重一点放最后
        """
        import win32gui
        import win32api
        import win32con

        def _popover_alive(w):
            if w is None:
                return False
            try:
                return _find_desc(w, lambda c: "SearchContentPopover" in (c.ClassName or ""), 6) is not None
            except Exception:
                return False

        if win is None:
            try:
                win = uia._find_main()
            except Exception:
                win = None
        if not _popover_alive(win):
            return True

        def _focus_main():
            import win32gui as g
            import win32con as c
            try:
                h = getattr(getattr(uia, "gui", None), "main_hwnd", None)
                if not h:
                    return
                g.ShowWindow(h, c.SW_RESTORE)
                g.SetForegroundWindow(h)
            except Exception:
                pass

        for i in range(max(1, tries)):
            # 1) ESC
            try:
                _focus_main()
                time.sleep(0.4)
                win32api.keybd_event(0x1B, 0, 0, 0)
                time.sleep(0.08)
                win32api.keybd_event(0x1B, 0, win32con.KEYEVENTF_KEYUP, 0)
                time.sleep(1.0)
            except Exception:
                pass
            try:
                win = uia._find_main()
            except Exception:
                win = None
            if not _popover_alive(win):
                log("浮层收掉了（ESC，第 %d 次）" % (i + 1))
                return True

            # 2) 对浮层窗直接发 WM_CLOSE
            try:
                for h, title, cls, rect in _top_windows():
                    if not cls.startswith("Qt51514"):
                        continue
                    if title == "微信":
                        continue
                    try:
                        win32gui.PostMessage(h, 0x0010, 0, 0)   # WM_CLOSE
                    except Exception:
                        pass
                time.sleep(1.2)
            except Exception:
                pass
            try:
                win = uia._find_main()
            except Exception:
                win = None
            if not _popover_alive(win):
                log("浮层收掉了（关掉了浮层窗，第 %d 次）" % (i + 1))
                return True

            # 3) 最后才用隐藏/显示（会闪一下，但比卡死强）
            try:
                _heal_tree(uia)
                time.sleep(1.0)
            except Exception:
                pass
            try:
                win = uia._find_main()
            except Exception:
                win = None
            if not _popover_alive(win):
                log("浮层收掉了（隐藏/显示，第 %d 次）" % (i + 1))
                return True

        log("浮层还在，先继续试（不影响判定）")
        return not _popover_alive(win)

    def _ensure_tree(uia):
        """动手前的固定动作：确保窗口在、树活着、没有浮层挡路。返回 win 或 None。"""
        uia.ensure_window()
        try:
            uia.ensure_materialized(timeout=8.0)
        except Exception:
            pass
        win = uia._find_main()
        if not _tree_alive(win):
            if not _heal_tree(uia):
                return None
            try:
                uia.ensure_window()
                uia.ensure_materialized(timeout=8.0)
            except Exception:
                pass
            win = uia._find_main()
        if not _tree_alive(win):
            return None
        # 树活着也可能被浮层盖着（朋友圈返回不了就是这么卡的），顺手收掉
        try:
            _escape_overlay(uia, win)
            win = uia._find_main()
        except Exception as e:
            log("收浮层时出错（继续）：", repr(e))
        return win if _tree_alive(win) else None

    def _ui_call_clean(fn, timeout=None, label=""):
        """跑一个界面动作，收尾时一定把浮层收干净。

        为什么每个动作都要挂这道保险：任何一个动作只要中途 return False，
        它自己打开的搜索浮层 / 弹出面板就留在最前面。用户看到的现象是
        「点了朋友圈之后微信就动不了了，返回不了」—— 其实是被自己的浮层挡住了。
        收尾不放在各函数里（容易漏），统一挂在 ui_call 外面，一个都不落下。
        """
        try:
            return ui_call(fn, timeout=timeout, label=label)
        finally:
            try:
                uia2 = _get_uia()
                _escape_overlay(uia2)
            except Exception:
                pass
            try:
                close_stray_windows()
            except Exception:
                pass

    def _find_desc(root, pred, max_depth=16):
        """在子树里找第一个满足 pred 的控件（广度优先，浅的优先）。"""
        if root is None:
            return None
        queue = [(root, 0)]
        while queue:
            node, d = queue.pop(0)
            for ch in _children(node):
                try:
                    if pred(ch):
                        return ch
                except Exception:
                    pass
                if d + 1 < max_depth:
                    queue.append((ch, d + 1))
        return None

    def _top_windows():
        """当前所有可见顶层窗：[(hwnd, title, cls, rect)]"""
        import win32gui
        out = []

        def _cb(h, _):
            try:
                if win32gui.IsWindowVisible(h):
                    out.append((h, win32gui.GetWindowText(h),
                                win32gui.GetClassName(h), win32gui.GetWindowRect(h)))
            except Exception:
                pass
            return True

        win32gui.EnumWindows(_cb, 0)
        return out

    def _new_windows(before_hwnds):
        return [w for w in _top_windows() if w[0] not in before_hwnds]

    def _find_menu_item(words, before_hwnds, classes=("XMenuView",)):
        """在右键后新冒出来的菜单窗里找菜单项，返回控件或 None。

        classes 默认只认 XMenuView（聊天页右键菜单）。
        朋友圈那条的浮动菜单是 mmui::TimelineFloatMenu 里的 mmui::XButton，
        所以要能换类名 —— 不换的话评论永远找不到入口。
        """
        import uiautomation as auto
        for h, _t, cls, _r in _new_windows(before_hwnds):
            if not cls.startswith("Qt51514"):
                continue
            ctl = auto.ControlFromHandle(h)
            if ctl is None:
                continue
            for w in words:
                for cc in classes:
                    item = _find_desc(
                        ctl, lambda c, w=w, cc=cc: _cls_is(c, cc) and _name_has(c, w), 8
                    )
                    if item is not None:
                        return item
        return None

    def _click_ctrl(uia, ctrl):
        """优先 UIA Click（不挪鼠标也能点），失败退回物理点击。"""
        try:
            rc = ctrl.BoundingRectangle
            cx, cy = (rc.left + rc.right) // 2, (rc.top + rc.bottom) // 2
        except Exception:
            return False
        try:
            ctrl.Click(simulateMove=False)
            return True
        except Exception:
            pass
        try:
            uia._click_at(cx, cy)
            return True
        except Exception:
            return False

    def _open_chat_hard(uia, who, tries=4):
        """把会话切到 who 并确认真的切过去了。

        uia.open_chat() 有间歇性失败（日志「点了 xx 但读不到当前会话」），
        实测规律是第一次常失败，back_to_chat_tab 后重试就成，所以固定重试几轮。
        """
        for i in range(tries):
            try:
                uia.back_to_chat_tab()
            except Exception:
                pass
            time.sleep(0.8 + i * 0.6)
            try:
                ok = bool(uia.open_chat(who))
            except Exception as e:
                log("打开会话异常：", repr(e))
                ok = False
            try:
                cur = uia.current_chat()
            except Exception:
                cur = None
            if cur and (cur == who or who in str(cur)):
                return True
            log("第 %d 次打开『%s』没成功（open_chat=%r current=%r），重试" % (i + 1, who, ok, cur))
            time.sleep(1.5)
        return False

    def _message_rows(uia):
        """当前会话里每条消息行的控件列表（用于发完回读确认）。"""
        rows = []
        lst = uia._message_list()
        if lst is None:
            return rows
        for ch in _children(lst):
            rows.append(ch)
        return rows

    def _row_texts(uia):
        out = []
        for ch in _message_rows(uia):
            try:
                out.append(str(ch.Name or ""))
            except Exception:
                out.append("")
        return out

    # ---- 拍一拍 ----
    def _poke_rows(uia):
        """列出可以点右键头像的消息行（新的在前）。

        不用库里 _find_friend_row()：它靠「行内内容重心偏左」判断是对方发的
        消息，可只要对方没在最近几条里说过话（整屏都是自己发的），就一条都
        挑不出来 → 拍一拍随机失败。点自己是没意义的，但拍别人的头像是拍别人，
        所以这里只要求「是一行消息、高度够、在可视区内」，宁可多试几行。
        """
        lst = uia._message_list()
        if lst is None:
            return []
        try:
            lr = lst.BoundingRectangle
        except Exception:
            return []
        skip = ("mmui::ChatItemView", "mmui::ChatSystemInfoItemView",
                "mmui::ChatBubbleReferItemView")
        out = []
        for ch in _children(lst):
            cls = str(getattr(ch, "ClassName", "") or "")
            if not cls.startswith("mmui::Chat") or cls in skip:
                continue
            try:
                r = ch.BoundingRectangle
            except Exception:
                continue
            if r.bottom - r.top < 40:
                continue
            if r.top >= lr.bottom or r.bottom <= lr.top:
                continue
            # 头像只露半边时（行被列表上沿裁掉）也别点，容易点到旁边的控件
            if r.top < lr.top + 4 or r.bottom > lr.bottom - 4:
                continue
            out.append(ch)
        out.reverse()
        return out

    def _row_fully_visible(row, lr, margin=6):
        """行是不是整条都在消息列表可视区里面。

        坑：库里 _find_friend_row() 只要行与可视区有一点点重叠就算命中
        （r.top >= vis_bottom or r.bottom <= vis_top 才排除）。实测遇到过
        行 rect 是 (348,54,1348,110)、而列表可视区从 y=101 开始 —— 行被标题栏
        压掉大半，按行高算出来的「头像中心」落在标题栏上，右键自然什么都没有，
        于是拍一拍报「没弹出『拍一拍』菜单」。所以这里要求行完整可见。
        """
        try:
            r = row.BoundingRectangle
        except Exception:
            return False
        return (r.top >= lr.top + margin) and (r.bottom <= lr.bottom - margin) \
            and (r.bottom - r.top >= 40)

    def _scroll_to_friend_row(uia, max_steps=8):
        """翻动消息列表，拿到一条「完整可见的对方消息行」。

        为什么必须翻：_find_friend_row() 靠「行内内容重心偏左」判断是对方发的，
        可会话刚打开时屏幕里往往全是自己最近发的几条（重心偏右）→ 一条都挑不出来，
        拍一拍就会随「最近谁在说话」随机失败。对方的历史消息翻进可视区后它才认得出。
        翻到顶还找不到（对方真的没说过话）就返回 None，由上层给明确说法。
        """
        lst = uia._message_list()
        if lst is None:
            return None
        try:
            lr = lst.BoundingRectangle
        except Exception:
            return None
        cx = int((lr.left + lr.right) / 2)
        cy = int((lr.top + lr.bottom) / 2)

        def _try():
            try:
                row = uia._find_friend_row()
            except Exception:
                return None, None
            if row is None:
                return None, None
            return row, row.BoundingRectangle

        row, rr = _try()
        if row is not None and _row_fully_visible(row, lr):
            return row
        if row is not None and rr is not None:
            # 有行但被裁了一半：先把它往下滚一点，让整行露出来
            try:
                uia._click_at(cx, cy)
                time.sleep(0.25)
                uia._wheel_at(cx, cy, 160)
            except Exception:
                pass
            time.sleep(1.0)
            row, _ = _try()
            if row is not None and _row_fully_visible(row, lr):
                return row
            row = None

        for _ in range(max_steps):
            try:
                uia._click_at(cx, cy)
                time.sleep(0.25)
                uia._wheel_at(cx, cy, 300)
            except Exception:
                return None
            time.sleep(1.2)
            row, _ = _try()
            if row is not None and _row_fully_visible(row, lr):
                return row
        return None

    def _read_poke_receipt(uia, tries=8):
        """点完『拍一拍』后回读那条「你拍了拍 XXX」系统消息。

        _scroll_to_friend_row 为了找到对方头像，会把会话往上翻；拍完产生的
        系统消息落在视口下面，不滚回底部永远读不到（实测要往下滚 4 次）。
        这里往下滚并反复回读，读到就返回那条文本，读不到返回 ""。
        """
        def _hit():
            for t in _row_texts(uia):
                if "拍了拍" in t:
                    return t
            return ""

        got = _hit()
        if got:
            return got
        lst = uia._message_list()
        if lst is None:
            return ""
        try:
            lr = lst.BoundingRectangle
        except Exception:
            return ""
        cx = int((lr.left + lr.right) / 2)
        cy = int((lr.top + lr.bottom) / 2)
        for _ in range(tries):
            try:
                uia._click_at(cx, cy)
                time.sleep(0.2)
                uia._wheel_at(cx, cy, -600)
            except Exception:
                return ""
            time.sleep(0.9)
            got = _hit()
            if got:
                return got
        return ""

    def _close_transient_windows(before_hwnds):
        """上一次右键没弹出菜单时，顺手清掉可能残留的浮层，别挡住下一行。"""
        for hwnd, title, cls, _rect in _top_windows():
            if hwnd in before_hwnds:
                continue
            if not cls.startswith("Qt51514"):
                continue
            try:
                win32gui.PostMessage(hwnd, 0x10, 0, 0)
            except Exception:
                pass

    def poke_friend(who, timeout=150.0):
        """对 who 拍一拍：右键对方头像 → 点菜单『拍一拍』→ 回读确认。

        不能直接用库里的 WeChatUIA.poke()：它有两处实测错误
          - 头像水平位置猜成「行内 +62~80」，实测头像是行内 +20~+50（+35 正中）；
          - 用裸 _right_click()，不带摘掉 WS_EX_TRANSPARENT，点击会被渲染层吞掉，
            菜单根本弹不出来。这里改用 _click_at（会临时摘掉那层）。
        菜单项也走 UIA（mmui::XMenuView Name='拍一拍'），不依赖 OCR。
        """
        def _do():
            uia = _get_uia()
            if _ensure_tree(uia) is None:
                return False, "微信的 UIA 树没救回来（试过 Ctrl+Alt+W 隐藏/显示）"
            if not _open_chat_hard(uia, who):
                return False, "打不开会话『%s』" % who
            time.sleep(1.2)
            before_texts = _row_texts(uia)
            row = _scroll_to_friend_row(uia)
            if row is None:
                return False, "这个会话里翻不到对方的消息行（对方可能一条都没发过）"
            try:
                r = row.BoundingRectangle
            except Exception:
                return False, "读不到消息行的位置"
            ax = int(r.left + 35)
            ay = int(r.top + r.height() * 0.5)
            log("拍一拍：右键头像 (%d,%d)，行 %s" % (ax, ay, (r.left, r.top, r.right, r.bottom)))
            before = set(h for h, *_ in _top_windows())
            uia._click_at(ax, ay, right=True)
            time.sleep(1.4)
            item = _find_menu_item(["拍一拍", "拍一"], before)
            if item is None:
                _close_transient_windows(before)
                time.sleep(0.4)
                # 再加一次保险：换个纵向位置重试（头像可能被行内元素挡住）
                for _dy in (-0.22, 0.22):
                    before = set(h for h, *_ in _top_windows())
                    uia._click_at(ax, int(ay + r.height() * _dy), right=True)
                    time.sleep(1.4)
                    item = _find_menu_item(["拍一拍", "拍一"], before)
                    if item is not None:
                        break
                    _close_transient_windows(before)
                    time.sleep(0.4)
            if item is None:
                return False, "右键头像后没弹出『拍一拍』菜单"
            if not _click_ctrl(uia, item):
                return False, "点不动『拍一拍』菜单项"
            time.sleep(1.5)
            hit = _read_poke_receipt(uia)
            if hit:
                return True, hit[:40]
            # 没读到回执也别急着判死刑：微信有时不把这条系统消息放进 UIA 树
            after_texts = _row_texts(uia)
            if len(after_texts) > len(before_texts):
                return True, "已点『拍一拍』（对方那边会收到提示）"
            return False, "点了『拍一拍』但没看到回执"

        return _ui_call_clean(_do, timeout=timeout, label="拍一拍 %s" % who)

    # ---- 发朋友圈 ----
    def _pick_image_in_dialog(img_path, timeout=25.0):
        """在『选择文件』对话框里填路径并点『打开』。成功返回 True。

        链路（实测）：#32770 '选择文件' → DUIViewWndClassName 里的
        ComboBoxEx32[1148] → ComboBox[1148] → Edit[1148] 文件名输入框，
        点『打开(O)』Button[1]。
        """
        import uiautomation as auto
        deadline = time.time() + timeout
        dlg = None
        while time.time() < deadline:
            for h, t, cls, _r in _top_windows():
                if cls == "#32770" and ("选择文件" in t or "打开" in t):
                    try:
                        dlg = auto.ControlFromHandle(h)
                    except Exception:
                        dlg = None
                    if dlg is not None:
                        break
            if dlg is not None:
                break
            time.sleep(0.5)
        if dlg is None:
            return False
        edit = _find_desc(
            dlg,
            lambda c: _cls_is(c, "Edit") and str(getattr(c, "AutomationId", "") or "") == "1148",
            10,
        )
        if edit is None:
            edit = _find_desc(dlg, lambda c: _cls_is(c, "Edit"), 12)
        if edit is None:
            return False
        try:
            edit.Click(simulateMove=False)
            time.sleep(0.3)
            auto.SetClipboardText(img_path)
            edit.SendKeys("{Ctrl}a")
            time.sleep(0.15)
            edit.SendKeys("{Ctrl}v")
            time.sleep(0.4)
        except Exception:
            return False
        btn = _find_desc(
            dlg,
            lambda c: _cls_is(c, "Button") and _name_has(c, "打开"),
            10,
        )
        if btn is None:
            return False
        try:
            btn.Click(simulateMove=False)
        except Exception:
            try:
                rc = btn.BoundingRectangle
                _get_uia()._click_at((rc.left + rc.right) // 2, (rc.top + rc.bottom) // 2)
            except Exception:
                return False
        time.sleep(2.0)
        return True

    def publish_moment(text, timeout=180.0, image=""):
        """发一条朋友圈（纯文字，或带一张图）。返回 (ok, 说明)。

        纯文字链路（全部实测过）：
          左侧『发现』tab → 发现页『朋友圈』入口 → 工具栏『发表』右键
          → 菜单『发表文字』→ 弹出 SnsPublishPanel → 正文框粘贴
          → 点『发表』。面板关掉 = 发成功。

        带图链路（同样实测过）：
          …… → 工具栏『发表』**左键** → 弹系统『选择文件』对话框
          → 填图片绝对路径 → 点『打开(O)』→ 进编辑页
          → 正文框粘贴 → 点『发表』。
        注意带图时面板布局是另一套（正文框在图片下方），
        所以正文框不能靠固定层级找，还是按类名搜最稳。
        """
        body = str(text or "").strip()
        if not body:
            return False, "正文是空的"
        img = str(image or "").strip()
        if img and not os.path.isfile(img):
            log("配图文件不见了，改成发纯文字：", img)
            img = ""

        def _do():
            uia = _get_uia()
            if _ensure_tree(uia) is None:
                return False, "微信的 UIA 树没救回来（试过 Ctrl+Alt+W 隐藏/显示）"
            uia.back_to_chat_tab()
            time.sleep(0.8)
            win = uia._find_main()
            if win is None:
                return False, "没找到微信主窗"
            # 1) 左侧导航栏『发现』
            bar = _find_desc(win, lambda c: _cls_is(c, "MainTabBar"), 14)
            if bar is None:
                return False, "没找到左侧导航栏"
            tab = None
            for ch in _children(bar):
                if _cls_is(ch, "XTabBarItem") and _name_has(ch, "发现"):
                    tab = ch
                    break
            if tab is None:
                return False, "导航栏里没有『发现』"
            if not _click_ctrl(uia, tab):
                return False, "点不动『发现』"
            time.sleep(1.3)
            # 2) 发现页里的『朋友圈』入口
            entry = _find_desc(
                win,
                lambda c: _cls_is(c, "ExtensionDiscoverContentCell") and _name_has(c, "朋友圈"),
                18,
            )
            if entry is None:
                return False, "发现页里没找到『朋友圈』入口"
            if not _click_ctrl(uia, entry):
                return False, "点不动『朋友圈』入口"
            time.sleep(2.0)
            # 3) 工具栏『发表』右键 → 菜单『发表文字』
            tb = _find_desc(
                win,
                lambda c: (_cls_is(c, "SNSWindowToolBar")
                           or "sns_window_tool_bar" in str(getattr(c, "AutomationId", "") or "")),
                18,
            )
            target = None
            if tb is not None:
                for ch in _children(tb):
                    if _cls_is(ch, "XTabBarItem") and _name_has(ch, "发表"):
                        target = ch
                        break
            if target is None:
                return False, "没找到朋友圈的『发表』按钮"
            try:
                rc = target.BoundingRectangle
                cx, cy = (rc.left + rc.right) // 2, (rc.top + rc.bottom) // 2
            except Exception:
                return False, "读不到『发表』按钮的位置"
            before = set(h for h, *_ in _top_windows())
            if img:
                # 带图：左键点『发表』直接弹系统「选择文件」
                uia._click_at(cx, cy)
            else:
                uia._click_at(cx, cy, right=True)
            time.sleep(1.3)
            if img:
                if not _pick_image_in_dialog(img):
                    return False, "『选择文件』对话框里没填进图片路径"
                log("配图已选好，等编辑页出来")
                time.sleep(1.5)
            else:
                item = _find_menu_item(["发表文字"], before)
                if item is None:
                    return False, "右键『发表』后没弹出『发表文字』菜单"
                if not _click_ctrl(uia, item):
                    return False, "点不动『发表文字』"
                time.sleep(2.0)
            # 4) 发表面板：找到正文框，粘贴正文
            import uiautomation as auto
            panel = None
            for h, _t, cls, _r in _top_windows():
                if not cls.startswith("Qt51514"):
                    continue
                ctl = auto.ControlFromHandle(h)
                if ctl is None:
                    continue
                if _find_desc(ctl, lambda c: _cls_is(c, "SnsPublishPanel"), 6) is not None:
                    panel = ctl
                    break
            if panel is None:
                return False, "没等到『发表文字』面板"
            edit = _find_desc(panel, lambda c: _cls_is(c, "XValidatorTextEdit"), 24)
            if edit is None:
                return False, "面板里没找到正文输入框"
            try:
                edit.Click(simulateMove=False)
                time.sleep(0.3)
                auto.SetClipboardText(body)
                edit.SendKeys("{Ctrl}a")
                time.sleep(0.15)
                edit.SendKeys("{Ctrl}v")
            except Exception as e:
                return False, "往正文框里写字失败：%r" % (e,)
            time.sleep(0.8)
            # 5) 点『发表』
            send_btn = _find_desc(
                panel,
                lambda c: _cls_is(c, "XOutlineButton") and _name_has(c, "发表"),
                24,
            )
            if send_btn is None:
                return False, "面板里没找到『发表』按钮"
            if not _click_ctrl(uia, send_btn):
                return False, "点不动『发表』"
            time.sleep(2.5)
            # 面板关掉 = 发出去了（面板还在就是没成功）
            still = None
            for h, _t, cls, _r in _top_windows():
                if not cls.startswith("Qt51514"):
                    continue
                ctl = auto.ControlFromHandle(h)
                if ctl is None:
                    continue
                if _find_desc(ctl, lambda c: _cls_is(c, "SnsPublishPanel"), 6) is not None:
                    still = ctl
                    break
            if still is not None:
                return False, "点了『发表』但面板没关（正文可能没写进去）"
            return True, body[:40]

        return _ui_call_clean(_do, timeout=timeout, label="发朋友圈")

    # ---- 朋友圈：读 / 评论（微信把朋友圈存在本地 sns.db 里，评论也序列化在里面）----
    def _paste_keys():
        """按一次 Ctrl+V（走 win32，不依赖 uiautomation 的 SendKeys）。"""
        import win32api
        import win32con
        win32api.keybd_event(0x11, 0, 0, 0)
        time.sleep(0.05)
        win32api.keybd_event(0x56, 0, 0, 0)
        time.sleep(0.05)
        win32api.keybd_event(0x56, 0, win32con.KEYEVENTF_KEYUP, 0)
        time.sleep(0.05)
        win32api.keybd_event(0x11, 0, win32con.KEYEVENTF_KEYUP, 0)

    def _sns_db(retries=3):
        """拿到解密后的 sns.db 连接。拿不到返回 None。

        微信 4.x 的 sns.db 是 SQLCipher 加密的，明文读会报「file is not a database」；
        库自己的 WeChatDB 已经算好了每个库的密钥，直接借它的 _open() 就行。
        注意 rel 要用 Windows 的反斜杠写法 'sns\\sns.db'，用正斜杠会 KeyError。

        偶发 PermissionError：微信正在写库的瞬间会独占文件。
        这不是错误状态，隔一下再试就行 —— 重试几次都失败才算真打不开。
        """
        last = None
        for i in range(max(1, int(retries))):
            try:
                from wechatauto.db import WeChatDB
                return WeChatDB()._open("sns\\sns.db")
            except PermissionError as e:
                # 微信正在写，等一下再试（不写日志刷屏）
                last = e
                time.sleep(0.8 * (i + 1))
            except Exception as e:
                last = e
                break
        log("打不开朋友圈数据库：", repr(last))
        return None

    def _sns_text(xml, tag):
        """从朋友圈 XML 里取一个标签的文本。"""
        if not xml:
            return ""
        m = re.search(r"<%s>(.*?)</%s>" % (tag, tag), xml, re.S)
        if not m:
            return ""
        s = m.group(1)
        s = (s.replace("<![CDATA[", "").replace("]]>", "").strip())
        try:
            import html as _html
            s = _html.unescape(s)
        except Exception:
            pass
        return s

    def _sns_nickname(conn, username, xml=""):
        """昵称：朋友圈 XML 的 LocalExtraInfo 里带 nickname（发布时那一刻的），最准。
        没有就查联系人（备注优先），再没有就退回微信号。"""
        m = re.search(r"<nickname>(.*?)</nickname>", xml or "", re.S)
        if m:
            s = m.group(1).replace("<![CDATA[", "").replace("]]>", "").strip()
            try:
                import html as _html
                s = _html.unescape(s)
            except Exception:
                pass
            if s:
                return s
        try:
            cur = conn.cursor()
            cur.execute(
                "select remark, nick_name from contact where username=? limit 1", (username,)
            )
            row = cur.fetchone()
            if row:
                return str(row[0] or row[1] or username)
        except Exception:
            pass
        return username

    def read_moments(limit=20, timeout=60.0):
        """读朋友圈列表（含评论）。返回 (ok, err, items)。

        每条 item：
          {tid, username, nickname, text, createTime, ts, mediaCount, isMine,
           comments:[{id, username, nickname, text, ts, isMine}], likes:n}
        直接读 sns.db，不点界面 —— 快、稳、不抢微信焦点。
        """
        def _do():
            conn = _sns_db()
            if conn is None:
                return False, "打不开朋友圈数据库（sns.db）", []
            try:
                cur = conn.cursor()
                cur.execute(
                    "select tid, user_name, content from SnsTimeLine "
                    "order by tid desc limit ?",
                    (int(max(1, min(200, limit))),),
                )
                rows = cur.fetchall()
            except Exception as e:
                return False, "读朋友圈表失败：%r" % (e,), []
            me = ""
            try:
                me = str(getattr(WeChatDB(), "account", "") or "")
                # account 形如 wxid_xxx_ada3，真实微信号在第一个下划线前
                if me.count("_") >= 2:
                    me = me.split("_")[0]
            except Exception:
                me = ""
            out = []
            for tid, uname, xml in rows:
                text = _sns_text(xml, "contentDesc")
                ct = _sns_text(xml, "createTime")
                ts = int(ct) if ct.isdigit() else 0
                nick = _sns_nickname(conn, uname, xml) if uname else ""
                # mediaList 里有几个 <media> 就是几张图
                media = xml.count("<media>") if xml else 0
                comments = []
                for cm in re.findall(r"<user_comment>(.*?)</user_comment>", xml or "", re.S):
                    try:
                        cid = _sns_text(cm, "comment_id")
                        cuser = _sns_text(cm, "username")
                        cnick = _sns_text(cm, "nickname")
                        ctext = _sns_text(cm, "content")
                        ctime = _sns_text(cm, "create_time")
                        cref = _sns_text(cm, "ref_comment_id")
                        if _sns_text(cm, "b_deleted") == "1":
                            continue
                        comments.append({
                            "id": cid,
                            "username": cuser,
                            "nickname": cnick,
                            "text": ctext,
                            "ts": int(ctime) if ctime.isdigit() else 0,
                            "refCommentId": cref if cref else "0",
                            "isMine": bool(me and cuser == me),
                        })
                    except Exception:
                        continue
                # 补一层：谁在回谁。ref_comment_id 指向上面某条，
                # 朋友圈评论区不显示这个信息，但写回复时得知道对方在跟谁说话。
                by_id = {str(c["id"]): c for c in comments if c.get("id")}
                for c in comments:
                    ref = str(c.get("refCommentId") or "0")
                    if ref and ref != "0" and ref in by_id:
                        c["refNickname"] = by_id[ref].get("nickname") or ""
                        c["refText"] = by_id[ref].get("text") or ""
                likes = 0
                for lm in re.findall(r"<like_user>(.*?)</like_user>", xml or "", re.S):
                    if _sns_text(lm, "username"):
                        likes += 1
                out.append({
                    "tid": str(tid),
                    "username": uname,
                    "nickname": nick,
                    "text": text,
                    "createTime": ts,
                    "ts": ts,
                    "mediaCount": media,
                    "isMine": bool(me and uname == me),
                    "comments": comments,
                    "likes": likes,
                })
            return True, "", out

        # 这个动作一行界面都不碰（纯读 sns.db），所以不进 UI 线程：
        # 走 ui_call 反而会被「界面线程正忙着发消息」堵住，60 秒直接超时。
        # 也就没有浮层要收尾——它根本没开过任何浮层。
        return _do()

    def comment_moment(text, tid="", index=0, timeout=180.0, reply_to=""):
        """给朋友圈发一条评论。返回 (ok, 说明)。

        text     要评论什么
        tid      朋友圈的 tid（读回来的那个）。给了就按 tid 定位；
        index    没给 tid 时按「屏幕上第几条」定位（0 = 最上面那条）
        reply_to 要回复的那个人（评论者的昵称）。给了就走「点 TA 的评论」
                 这条链路 —— 微信会弹出写着「回复 XXX」的输入框，
                 发出去的评论带 ref_comment_id，界面上显示「鲸鲸 回复 XXX：…」。
                 不给就发一条普通的评论（对整个朋友圈说）。

        两条链路（都实测过）：
          A 普通评论：悬停 → 点「…」→ 浮菜单点『评论』→ 粘贴 → 点绿「发送」
          B 回复某人：悬停 → 点 TA 那条评论的文字 → 底部弹「回复 XXX」框
                     → 粘贴 → 点绿「发送」
        B 的好处是「明确对谁发的」：别人看到的是「鲸鲸 回复 L.：…」，
        而不是在朋友圈下面公开喊话。
        """
        body = str(text or "").strip()
        if not body:
            return False, "评论内容是空的"
        who = str(reply_to or "").strip()

        def _do():
            uia = _get_uia()
            if _ensure_tree(uia) is None:
                return False, "微信的 UIA 树没救回来（试过 Ctrl+Alt+W 隐藏/显示）"
            uia.back_to_chat_tab()
            time.sleep(0.8)

            def _open_timeline():
                """点『发现』→『朋友圈』，返回 (win, 时间线控件)。失败返回 (None, None)。

                这几步里任何一步拿不到控件都会整段重试：
                UIA 树刚救回来时句柄还可能是失效的，隔一秒再取就正常了。
                """
                win0 = uia._find_main()
                if win0 is None:
                    return None, None
                bar0 = _find_desc(win0, lambda c: _cls_is(c, "MainTabBar"), 14)
                if bar0 is None:
                    return win0, None
                tab0 = None
                for ch in _children(bar0):
                    if _cls_is(ch, "XTabBarItem") and _name_has(ch, "发现"):
                        tab0 = ch
                        break
                if tab0 is None or not _click_ctrl(uia, tab0):
                    return win0, None
                time.sleep(1.4)
                entry0 = _find_desc(
                    win0,
                    lambda c: _cls_is(c, "ExtensionDiscoverContentCell") and _name_has(c, "朋友圈"),
                    18,
                )
                if entry0 is None or not _click_ctrl(uia, entry0):
                    return win0, None
                time.sleep(2.6)
                # 等时间线出现（最多 6 秒，每 0.8 秒看一眼）
                for _ in range(8):
                    lst0 = _find_desc(win0, lambda c: _cls_is(c, "TimeLineListView"), 18)
                    if lst0 is not None:
                        return win0, lst0
                    time.sleep(0.8)
                return win0, None

            win, lst = _open_timeline()
            for attempt in range(1, 4):
                if lst is not None:
                    break
                log("进朋友圈没成功，第 %d 次重试（重新救树）" % attempt)
                try:
                    _heal_tree(uia, tries=2)
                except Exception:
                    pass
                time.sleep(1.5)
                win, lst = _open_timeline()
            if win is None:
                return False, "没找到微信主窗"
            if lst is None:
                return False, "没找到朋友圈时间线（3 次都进不去）"
            cells = [c for c in _children(lst) if _cls_is(c, "TimelineContentCell")]
            if not cells:
                return False, "时间线上一条朋友圈都没有"
            # 2) 挑目标：给了 tid 就按 tid 前缀匹配（格子 Name 里没有 tid，只能按顺序）
            target = None
            if tid:
                # 读数据库拿 tid 对应的正文，再在屏幕上按正文找
                ok_m, _err_m, items = read_moments(limit=30, timeout=45.0)
                want = ""
                if ok_m:
                    for it in items:
                        if str(it.get("tid")) == str(tid):
                            want = str(it.get("text") or "")
                            break
                if want:
                    for c in cells:
                        if want[:12] and want[:12] in (_fix_gbk(c.Name or "")):
                            target = c
                            break
            if target is None:
                idx = max(0, min(len(cells) - 1, int(index or 0)))
                target = cells[idx]
            r = target.BoundingRectangle
            # 3) 悬停让底部图标浮出来（两条链路都要先悬停）
            cx_mid = int(r.left + (r.right - r.left) * 0.60)
            cy_mid = int(r.bottom - 20)
            uia._set_cursor(cx_mid, cy_mid)
            time.sleep(1.5)

            if who:
                # ── 链路 B：点某个人的评论 → 弹「回复 XXX」框 ──
                err = _reply_to_comment(uia, win, lst, target, who)
                if err:
                    return False, err
            else:
                # ── 链路 A：点「…」→ 浮菜单『评论』 ──
                more_x = int(r.right - 263)
                more_y = int(r.bottom - 12)
                uia._set_cursor(more_x, more_y)
                time.sleep(0.35)
                # 快照必须在点之前拍 —— 点完再拍的话浮菜单已经在里面，_new_windows 永远是空的
                before = set(h for h, *_ in _top_windows())
                uia._left_click()
                time.sleep(1.6)
                # 浮菜单里点『评论』（朋友圈这个浮层是 TimelineFloatMenu 里的 XButton，
                # 不是聊天页那种 XMenuView）
                item = _find_menu_item(["评论"], before, classes=("XButton", "XMenuView"))
                if item is None:
                    return False, "点『…』后没弹出『评论』菜单"
                if not _click_ctrl(uia, item):
                    return False, "点不动『评论』"
                time.sleep(2.2)

            # 4) 评论框已获焦，直接粘贴
            try:
                import uiautomation as auto
                auto.SetClipboardText(body)
                time.sleep(0.3)
                _paste_keys()
            except Exception as e:
                return False, "往评论框里写字失败：%r" % (e,)
            time.sleep(1.2)
            # 5) 点绿色「发送」（RGB 约 0,195,117），位置在评论框右下角
            if not _click_comment_send(uia, r):
                return False, "没找到评论框的『发送』按钮"
            time.sleep(2.5)
            # 6) 复核：重新读库看这条下面有没有刚发的那句话
            ok_m, _err_m, items = read_moments(limit=10, timeout=45.0)
            if ok_m:
                for it in items:
                    for cm in it.get("comments") or []:
                        if body and body[:10] in str(cm.get("text") or "") and cm.get("isMine"):
                            extra = ""
                            ref = str(cm.get("refNickname") or "")
                            if ref:
                                extra = "（回复 %s）" % ref
                            return True, body[:40] + extra
            # 库还没同步也当成成功（微信写库有延迟），但说明里讲清楚
            tail = "（回复 %s）" % who if who else ""
            return True, body[:40] + tail + "（界面已发出，库尚未同步）"

        return _ui_call_clean(_do, timeout=timeout, label="评论朋友圈")

    def _reply_to_comment(uia, win, lst, content_cell, who):
        """点「who」这个人在这条朋友圈下面的评论，让微信弹出写着「回复 XXX」的输入框。

        为什么不能走「点 … → 评论」：那样发出去的是普通评论，在别人的视角里
        看不出在跟谁说话。点了某人的评论之后，微信自己会把这条评论渲染成
        「鲸鲸 回复 XXX：…」，ref_comment_id 也会指过去 —— 这才是「明确对谁发」。

        难点：评论区整块是 canvas 画的，UIA 里 TimelineCommentCell 是个空壳，
        没有行控件、没有文字。只能靠截图量像素，把文字行找出来：
          ① 截评论 cell 那块
          ② 逐行统计「比背景暗」的像素，连续有墨迹的聚成一行
          ③ 一行里再取墨迹的 x 范围，点它的中心（不能按 cell.left+固定偏移点，
             实测 cell 比灰底评论框宽，固定偏移会点在左边的空白上，微信毫无反应）

        返回 None 表示成功（框已弹出），返回字符串表示失败原因。
        """
        try:
            import numpy as np
            import pyautogui
        except Exception:
            return "缺少 numpy / pyautogui，没法定评论位置"

        # 评论 cell 一般紧跟在内容 cell 后面
        # 用位置对齐找到内容 cell 的下标（UIA 每次 GetChildren() 都返回新包装对象，
        # 不能拿对象比较，只能比 rect）
        kids = list(lst.GetChildren())
        ccell = None
        try:
            cr0 = content_cell.BoundingRectangle
            start_idx = None
            for i, k in enumerate(kids):
                rr = k.BoundingRectangle
                if int(rr.top) == int(cr0.top) and int(rr.left) == int(cr0.left):
                    start_idx = i
                    break
            if start_idx is not None:
                for k in kids[start_idx + 1:]:
                    if _cls_is(k, "TimelineCommentCell"):
                        ccell = k
                        break
        except Exception:
            ccell = None
        if ccell is None:
            # 退一步：整条时间线里的第一个评论 cell（朋友圈一条接一条排，通常就是这条的）
            for k in kids:
                if _cls_is(k, "TimelineCommentCell"):
                    ccell = k
                    break
        if ccell is None:
            return "这条朋友圈下面还没有评论（找不到评论框）"

        cr = ccell.BoundingRectangle
        crect = (int(cr.left), int(cr.top), int(cr.right), int(cr.bottom))
        if crect[3] - crect[1] < 20:
            return "评论框太矮，可能还没渲染出来"

        # 这一条朋友圈的全部评论（用来把屏幕行对上人）
        want_rows = []
        try:
            ok_m, _e, items = read_moments(limit=12, timeout=45.0)
            if ok_m:
                want_text = str(_fix_gbk(content_cell.Name or ""))[:12]
                for it in items or []:
                    if it.get("isMine") and want_text and want_text in str(it.get("text") or ""):
                        want_rows = list(it.get("comments") or [])
                        break
        except Exception:
            want_rows = []

        # 截图 + 找行
        region = (crect[0], crect[1], crect[2] - crect[0], crect[3] - crect[1])
        try:
            img = pyautogui.screenshot(region=region)
        except Exception as e:
            return "截评论框失败：%r" % (e,)
        arr = np.array(img.convert("RGB"))
        rows = _comment_rows(arr)
        if not rows:
            return "评论框里没看出文字（可能全是表情）"

        # 挑行：优先按「评论列表里的顺序」对，行不够就退回第一条
        pick = None
        idx = None
        if want_rows:
            for i, cm in enumerate(want_rows):
                if str(cm.get("nickname") or "").strip() == who:
                    idx = i
                    break
        if idx is not None and idx < len(rows):
            pick = rows[idx]
        elif idx is not None and rows:
            # 数量对不上（有长评论占两行）→ 退回从上往下数第 idx 行
            pick = rows[min(idx, len(rows) - 1)]
        if pick is None:
            pick = rows[0]

        a, b, x0, x1 = pick
        tx = crect[0] + (x0 + x1) // 2
        ty = crect[1] + (a + b) // 2
        log("评论回复：点 %s 的评论 (%d,%d)，共 %d 行" % (who, tx, ty, len(rows)))
        uia._set_cursor(tx, ty)
        time.sleep(0.55)
        uia._left_click()
        time.sleep(2.4)

        # 复核：输入框是不是真的弹出来了。它是 canvas 画的，UIA 里没有，
        # 只能看窗口底部有没有出现一块浅色输入区 —— 用「底部亮度」粗判。
        try:
            wr = win.BoundingRectangle
            wrect = (int(wr.left), int(wr.top), int(wr.right - wr.left), int(wr.bottom - wr.top))
            shot = pyautogui.screenshot(region=wrect)
            tail = np.array(shot.convert("RGB"))[int(wrect[3] * 0.86):, :, :]
            bright = float((tail.mean(axis=2) > 235).mean())
            log("评论回复：底部亮区占比 %.2f" % bright)
            if bright < 0.10:
                return "点了 %s 的评论但没弹出回复框" % who
        except Exception:
            pass
        return None

    def _comment_rows(arr, ink_thresh=45, min_h=8):
        """从评论框截图的像素里找出每条评论的视觉行。

        评论区是 canvas，没有控件可抓，只能这么量。
        返回 [(y0, y1, x0, x1)]，坐标相对截图左上角。
        """
        import numpy as np

        gray = arr.mean(axis=2)
        bg = float(np.median(gray))
        mask = gray < bg - ink_thresh
        thin = mask.sum(axis=1) > 3
        spans = []
        start = None
        for i, v in enumerate(thin):
            if v and start is None:
                start = i
            elif not v and start is not None:
                if i - start >= min_h:
                    spans.append((start, i))
                start = None
        if start is not None and len(thin) - start >= min_h:
            spans.append((start, len(thin)))
        # 同一行文字上下会有抗锯齿碎点，挨得近的合并
        merged = []
        for a, b in spans:
            if merged and a - merged[-1][1] <= 6:
                merged[-1] = (merged[-1][0], b)
            else:
                merged.append((a, b))
        out = []
        for a, b in merged:
            xs = np.where(mask[a:b, :].sum(axis=0) > 0)[0]
            if not len(xs):
                continue
            out.append((a, b, int(xs.min()), int(xs.max())))
        return out

    def _click_comment_send(uia, content_rect):
        """点评论框上的绿色「发送」。按钮是 canvas 画的，靠颜色找。

        实测：发送按钮底色 RGB(0,195,117)，躺在评论框右下角。
        在内容 cell 下方 300px 范围内扫这个绿色，取面积最大那块的中心。
        """
        try:
            import pyautogui
            import numpy as np
        except Exception:
            return False
        top = max(0, int(content_rect.bottom) - 40)
        height = 340
        region = (int(content_rect.left), top, int(content_rect.right - content_rect.left), height)
        try:
            shot = pyautogui.screenshot(region=region)
        except Exception:
            return False
        # 裁掉超过屏幕的部分，pyautogui 在超界时会给黑边
        arr = np.array(shot.convert("RGB"))
        # 微信绿的容差：R<40, G 170~220, B 90~150
        mask = (
            (arr[:, :, 0] < 45)
            & (arr[:, :, 1] > 165)
            & (arr[:, :, 1] < 225)
            & (arr[:, :, 2] > 85)
            & (arr[:, :, 2] < 155)
        )
        if not mask.any():
            return False
        ys, xs = np.nonzero(mask)
        # 一大片绿色才可能是按钮（图标也会带绿，但面积小）
        if len(xs) < 300:
            return False
        cx = int(region[0] + np.median(xs))
        cy = int(region[1] + np.median(ys))
        uia._set_cursor(cx, cy)
        time.sleep(0.25)
        uia._left_click()
        return True

    # ---- 好友申请 ----
    def _open_new_friends(uia):
        """切到「通讯录 → 新的朋友」，返回那一页的列表控件（失败返回 None）。

        坑：「新的朋友」是**展开/收起开关**，不是跳转页。第一次点击展开，
        申请行（ContactsCellNewFriendView）会出现；再点一次又收起来。
        所以这里点完必须确认申请行真的出来了，没出来就再点一次（最多 3 次）。
        """
        win = uia._find_main()
        if win is None:
            return None
        bar = _find_desc(win, lambda c: _cls_is(c, "MainTabBar"), 14)
        if bar is None:
            return None
        tab = None
        for ch in _children(bar):
            if _cls_is(ch, "XTabBarItem") and _name_has(ch, "通讯录"):
                tab = ch
                break
        if tab is None:
            return None
        if not _click_ctrl(uia, tab):
            return None
        time.sleep(1.3)

        def _list():
            return _find_desc(
                win,
                lambda c: "primary_table_.contact_list" in str(getattr(c, "AutomationId", "") or ""),
                18,
            )

        def _rows(lst):
            if lst is None:
                return []
            return [c for c in _children(lst) if _cls_is(c, "ContactsCellNewFriendView")]

        lst = _list()
        if lst is not None and _rows(lst):
            return lst
        for _ in range(3):
            entry = None
            for node in _all_nodes(win, 20):
                if _cls_is(node, "ContactsCellGroupView") and _name_has(node, "新的朋友"):
                    entry = node
                    break
            if entry is None:
                return None
            # 点行左端的箭头区：点整行中部在某些布局下会被右侧详情抢走
            try:
                r = entry.BoundingRectangle
                uia._click_at(int(r.left) + 16, int((r.top + r.bottom) / 2))
            except Exception:
                if not _click_ctrl(uia, entry):
                    return None
            time.sleep(2.0)
            lst = _list()
            if lst is not None and _rows(lst):
                return lst
        # 展开过了但还是没有申请行：也算正常（真的没人加她），把列表交回去
        return _list()

    def _all_nodes(root, max_depth=16):
        """子树里所有控件（扁平列表，方便按类名/名字扫）。"""
        out = []
        queue = [(root, 0)]
        while queue:
            node, d = queue.pop(0)
            for ch in _children(node):
                out.append(ch)
                if d + 1 < max_depth:
                    queue.append((ch, d + 1))
        return out

    def _resolve_request_rows(want, row_names):
        """把「主人说的名字」对上「新的朋友」里那一整行 Name。

        微信那一行的 Name 是「昵称 + 验证语 + 状态」拼起来的一整串
        （例：'小明我是小明'、'L.我是L.已添加'、'程天乐我是程天乐已过期'），
        而主人只会说「小明」。所以不能拿 '小明' 去跟整串做 == 比较 ——
        以前 accept_friend_requests 里就是 == 比较，点名通过永远报
        「列表里没有这一行」，等于这条命令点不了名。

        匹配顺序（越靠前越优先）：
          1. 完全相等（调用方直接给了整行 Name，比如服务端 pickAcceptable 回来的 raw）
          2. 去掉空白后完全相等
          3. 行名以它开头（'小明…'）
          4. 行名包含它（'我是小明…'）

        第 3/4 步命中多行时全部返回：宁可多试几条、每条结果如实报回去，
        也不要因为怕歧义就一条都不做（那又变成假失败了）。

        返回 (matched, unresolved)：matched 是列表里的**真实 Name**（去重保序），
        unresolved 是没对上的原始输入，由调用方如实报失败。
        """
        names = [str(x) for x in (want or []) if str(x).strip()]
        rows = [str(x) for x in (row_names or []) if str(x)]
        if not rows:
            return [], names
        matched, used, unresolved = [], set(), []
        for w in names:
            key = w.strip()
            hit = [r for r in rows if r == key]
            if not hit:
                hit = [r for r in rows if r.strip() == key]
            if not hit:
                hit = [r for r in rows if r.strip().startswith(key)]
            if not hit:
                hit = [r for r in rows if key in r]
            if not hit:
                unresolved.append(w)
                continue
            for r in hit:
                if r not in used:
                    used.add(r)
                    matched.append(r)
        return matched, unresolved

    def list_friend_requests(timeout=150.0):
        """读「新的朋友」里每一行的 Name（微信把『昵称+验证语+状态』拼成一整串）。"""
        def _do():
            uia = _get_uia()
            if _ensure_tree(uia) is None:
                return False, "微信的 UIA 树没救回来（试过 Ctrl+Alt+W 隐藏/显示）", []
            uia.back_to_chat_tab()
            time.sleep(0.8)
            lst = _open_new_friends(uia)
            if lst is None:
                return False, "打不开『通讯录 → 新的朋友』", []
            rows = []
            for ch in _all_nodes(lst, 12):
                if _cls_is(ch, "ContactsCellNewFriendView"):
                    rows.append(str(ch.Name or ""))
            return True, "", rows

        return _ui_call_clean(_do, timeout=timeout, label="读好友申请")

    def _click_verify_ok(uia, before_wins):
        """在『通过朋友验证』弹窗里点『确定』。点到了返回 True。

        这一步是真正「同意」的动作：微信 4.1.x 点『前往验证』后会弹一个
        **独立顶层窗** title='通过朋友验证'（Qt51514QWindowIcon），
        窗底两个 XOutlineButton：『确定』(左) 与『取消』(右)。
        不点这个『确定』申请不会通过。
        """
        import uiautomation as auto
        # 优先看新冒出来的窗口；没有新窗时兜底扫所有 Qt 窗（hwnd 有时会复用）
        cands = []
        for h, title, cls, _r in _top_windows():
            if not cls.startswith("Qt51514"):
                continue
            if h not in before_wins or "验证" in title:
                cands.append((h, title))
        for h, _title in cands:
            root = auto.ControlFromHandle(h)
            if root is None:
                continue
            for node in _all_nodes(root, 18):
                if _cls_is(node, "XOutlineButton") and _fix_gbk(str(node.Name or "")) == "确定":
                    if _click_ctrl(uia, node):
                        return True
        return False

    def _row_status_after_accept(uia, raw):
        """同意之后再读一遍那行：返回 'added'（变已添加/消失）或 'still'（没变）。

        实测：点『确定』后这一行的 Name 会从「A我是A」变成「A我是A已添加」，
        或者整行从列表里消失。原样不变说明这次点击没生效（比如申请早就过期了）。
        """
        try:
            win = uia._find_main()
            lst = _find_desc(
                win,
                lambda c: "primary_table_.contact_list" in str(getattr(c, "AutomationId", "") or ""),
                18,
            )
            if lst is None:
                return "added"      # 列表都不在了，多半已经离开这一页
            names = [str(c.Name or "") for c in _children(lst)
                     if _cls_is(c, "ContactsCellNewFriendView")]
            if raw not in names:
                return "added"      # 行没了 = 已经处理掉
            return "still" if raw in names else "added"
        except Exception:
            return "added"          # 复核失败不阻塞（已经点过『确定』了）

    def accept_friend_requests(names, timeout=240.0):
        """同意指定的几个申请：逐个点开行 → 点『前往验证』→ 点弹窗里的『确定』。

        链路（全部实测过）：
          1. 通讯录 → 展开『新的朋友』→ 找到目标行（Name 是「昵称+验证语+状态」整串）
          2. 点这一行 → 右侧详情页底部出现 mmui::XOutlineButton name='前往验证'
             （已过期/已添加的行没有这个按钮）
          3. 点『前往验证』→ **弹出独立窗口 title='通过朋友验证'**
          4. 在那个窗口里点『确定』← 这一步才是真正同意
        第 3 步很容易漏掉：那个弹窗不在主窗树里，必须按顶层窗遍历。
        """
        want = [str(x) for x in (names or []) if str(x).strip()]

        def _do():
            uia = _get_uia()
            if _ensure_tree(uia) is None:
                return False, "微信的 UIA 树没救回来（试过 Ctrl+Alt+W 隐藏/显示）", []
            uia.back_to_chat_tab()
            time.sleep(0.8)
            lst = _open_new_friends(uia)
            if lst is None:
                return False, "打不开『通讯录 → 新的朋友』", []
            # 主人只会说「通过好友 小明」，而列表里那一行的 Name 是
            # 「小明我是小明…」一整串。先做一次名称解析，把口语名对到真实行名；
            # 对不上的如实报失败，绝不静默跳过（以前 == 比较导致点名永远失败）。
            row_names = [str(ch.Name or "") for ch in _all_nodes(lst, 12)
                         if _cls_is(ch, "ContactsCellNewFriendView")]
            want_rows, unresolved = _resolve_request_rows(want, row_names)
            done, failed = [], []
            for miss in unresolved:
                failed.append({"name": miss, "why": "列表里没有这一行（可能已经处理过了）"})
            for raw in want_rows:
                # 先看这行的状态尾词：已过期 / 已添加 的点了也白点（实测点了『确定』
                # 列表里还是『已过期』），直接如实报回去，不要制造假成功。
                if raw.endswith("已过期"):
                    failed.append({"name": raw, "why": "这条申请已经过期了，同意不了"})
                    continue
                if raw.endswith("已添加"):
                    failed.append({"name": raw, "why": "这条已经是好友了"})
                    continue
                row = None
                for ch in _all_nodes(lst, 12):
                    if _cls_is(ch, "ContactsCellNewFriendView") and str(ch.Name or "") == raw:
                        row = ch
                        break
                if row is None:
                    failed.append({"name": raw, "why": "列表里没有这一行"})
                    continue
                if not _click_ctrl(uia, row):
                    failed.append({"name": raw, "why": "点不动这一行"})
                    continue
                time.sleep(1.8)
                win = uia._find_main()
                btn = None
                for node in _all_nodes(win, 22):
                    if _cls_is(node, "XOutlineButton") and _name_has(
                            node, "前往验证", "通过", "接受", "同意"):
                        btn = node
                        break
                if btn is None:
                    failed.append({"name": raw, "why": "详情页里没有『前往验证』（可能已过期）"})
                    continue
                before_wins = set(h for h, *_ in _top_windows())
                if not _click_ctrl(uia, btn):
                    failed.append({"name": raw, "why": "点不动『前往验证』"})
                    continue
                time.sleep(2.2)
                if not _click_verify_ok(uia, before_wins):
                    failed.append({"name": raw,
                                   "why": "点了『前往验证』但『通过朋友验证』弹窗里没找到『确定』"})
                    continue
                time.sleep(2.5)
                # 复核：这一行在列表里应该变成『已添加』或直接消失，否则就是没成
                if _row_status_after_accept(uia, raw) == "still":
                    failed.append({"name": raw, "why": "点了『确定』但申请状态没变"})
                    continue
                done.append(raw)
                log("已同意好友申请：", raw)
            return True, "", {"done": done, "failed": failed}

        return _ui_call_clean(_do, timeout=timeout, label="同意好友申请")

    def add_friend_by_account(account, greeting="", timeout=210.0):
        """按手机号 / QQ 号 / 微信号主动加好友。

        链路：微信页搜索框 → 搜这个号 → 弹出浮层 → 点『网络查找手机/QQ号：』那一行
              → 出现『添加朋友』窗 → 在窗里填号 → 点『搜索』
              → 结果区出现用户卡片 → 找『添加到通讯录』→ 填招呼语 → 发送。

        注意：最后「结果卡片 + 添加到通讯录 + 验证框」这一段没法在本机验证
        （手上没有未加好友的真实号），所以按 Name 模糊匹配，找不到就明确报错，
        绝不瞎点。
        """
        acc = str(account or "").strip()
        if not acc:
            return False, "要加谁？给我一个手机号 / QQ 号 / 微信号"

        def _do():
            import uiautomation as auto
            uia = _get_uia()
            if _ensure_tree(uia) is None:
                return False, "微信的 UIA 树没救回来（试过 Ctrl+Alt+W 隐藏/显示）"
            # 这个动作只要失败就会把搜索浮层留在最前面（SearchContentPopover 盖住 MainView），
            # 之后不管是发朋友圈还是回聊天都退不出来 —— 用户看到的就是「朋友圈动不了了」。
            # 所以不管中间怎么返回，离开时都必须把浮层收掉。
            try:
                return _do_inner(uia, auto)
            finally:
                try:
                    _escape_overlay(uia)
                except Exception as e:
                    log("收搜索浮层失败（继续）：", repr(e))
                try:
                    close_stray_windows()
                except Exception:
                    pass

        def _do_inner(uia, auto):
            uia.back_to_chat_tab()
            time.sleep(0.8)
            win = uia._find_main()
            box = uia._search_box(win, expand=True)
            if box is None:
                return False, "没找到搜索框"
            uia._set_text(box, acc)
            time.sleep(2.0)
            # 搜索结果是独立浮层窗，不在主窗树里
            popup = None
            for h, _t, cls, _r in _top_windows():
                if not cls.startswith("Qt51514"):
                    continue
                ctl = auto.ControlFromHandle(h)
                if ctl is None:
                    continue
                if _find_desc(ctl, lambda c: _cls_is(c, "SearchContentPopover"), 6) is not None:
                    popup = ctl
                    break
            if popup is None:
                uia._set_cursor(*[int(v) for v in (0, 0)])
                return False, "搜索没有弹出结果浮层"
            # 点『网络查找手机/QQ号：』那一行（Name 是 GBK 乱码，靠 fix 还原）
            row = _find_desc(
                popup,
                lambda c: "网络查找" in _fix_gbk(str(getattr(c, "Name", "") or ""))
                           or "网络查找" in str(getattr(c, "Name", "") or ""),
                14,
            )
            if row is None:
                return False, "搜索结果里没有『网络查找手机/QQ号』入口（这个号可能已经是好友）"
            if not _click_ctrl(uia, row):
                return False, "点不动『网络查找』"
            time.sleep(2.2)
            # 『添加朋友』窗
            addwin = None
            for h, t, cls, _r in _top_windows():
                if t == "添加朋友" or not cls.startswith("Qt51514"):
                    continue
                ctl = auto.ControlFromHandle(h)
                if ctl is None:
                    continue
                if _find_desc(ctl, lambda c: _cls_is(c, "AddFriendWindow"), 6) is not None:
                    addwin = ctl
                    break
                if t == "添加朋友":
                    addwin = ctl
                    break
            if addwin is None:
                for h, t, cls, _r in _top_windows():
                    if t == "添加朋友":
                        addwin = auto.ControlFromHandle(h)
                        break
            if addwin is None:
                return False, "没等到『添加朋友』窗口"
            edit = _find_desc(addwin, lambda c: _cls_is(c, "XValidatorTextEdit"), 20)
            if edit is None:
                return False, "『添加朋友』窗里没找到输入框"
            try:
                edit.Click(simulateMove=False)
                time.sleep(0.3)
                auto.SetClipboardText(acc)
                edit.SendKeys("{Ctrl}a")
                time.sleep(0.15)
                edit.SendKeys("{Ctrl}v")
            except Exception as e:
                return False, "往搜索框里写字失败：%r" % (e,)
            time.sleep(0.5)
            sbtn = _find_desc(
                addwin,
                lambda c: _cls_is(c, "XButton") and _name_has(c, "搜索") and "清空" not in _fix_gbk(str(getattr(c, "Name", "") or "")),
                20,
            )
            if sbtn is None:
                return False, "『添加朋友』窗里没找到『搜索』按钮"
            if not _click_ctrl(uia, sbtn):
                return False, "点不动『搜索』"
            time.sleep(3.0)
            # 结果区：能加就找『添加到通讯录』，不能加就把提示文字带回去
            addbtn = None
            for node in _all_nodes(addwin, 22):
                if _cls_is(node, "XOutlineButton", "XButton") and _name_has(node, "添加到通讯录"):
                    addbtn = node
                    break
            if addbtn is None:
                hint = ""
                for node in _all_nodes(addwin, 20):
                    try:
                        nm = str(node.Name or "")
                    except Exception:
                        continue
                    if nm and ("无法找到" in _fix_gbk(nm) or "找不到" in _fix_gbk(nm)
                               or "不存在" in _fix_gbk(nm) or "无法找到" in nm):
                        hint = _fix_gbk(nm)
                        break
                return False, hint or "搜到了但结果里没有『添加到通讯录』（这个号可能已经是好友）"
            if not _click_ctrl(uia, addbtn):
                return False, "点不动『添加到通讯录』"
            time.sleep(2.0)
            # 验证申请框：填招呼语 → 发送
            greet = str(greeting or "").strip()
            if greet:
                box2 = _find_desc(addwin, lambda c: _cls_is(c, "XValidatorTextEdit"), 24)
                if box2 is not None:
                    try:
                        box2.Click(simulateMove=False)
                        time.sleep(0.2)
                        auto.SetClipboardText(greet)
                        box2.SendKeys("{Ctrl}a")
                        time.sleep(0.15)
                        box2.SendKeys("{Ctrl}v")
                    except Exception:
                        pass
            time.sleep(0.5)  # 等输入框把粘贴的招呼语吃进光标状态
            send = None
            for node in _all_nodes(addwin, 24):
                if _cls_is(node, "XButton", "XOutlineButton") and _name_has(node, "发送", "确定", "完成"):
                    send = node
                    break
            if send is None:
                return False, "没找到『发送』（申请框没弹出来？）"
            if not _click_ctrl(uia, send):
                return False, "点不动『发送』"
            time.sleep(2.0)
            return True, "已发送好友申请：%s" % acc

        return _ui_call_clean(_do, timeout=timeout, label="加好友 %s" % acc)

    def close_stray_windows():
        """把桥接自己开出来的『添加朋友』『通过朋友验证』这类窗口关掉，别挡着后面的活。"""
        try:
            import win32gui
            for h, t, _c, _r in _top_windows():
                if t in ("添加朋友", "通过朋友验证"):
                    try:
                        win32gui.PostMessage(h, 0x10, 0, 0)
                    except Exception:
                        pass
        except Exception:
            pass

    # ---------------- 执行一条排队动作 ----------------
    # 网页按下按钮 → 服务端 /api/act 排队 → 这里取出来真的去点微信 → 回报结果。
    def run_action(item):
        """执行一条动作，返回 (ok, skipped, note)。异常一律算失败，不让循环挂掉。"""
        kind = str(item.get("kind") or "")
        pay = item.get("payload") or {}
        try:
            if kind == "poke":
                ok, err = poke_friend(str(pay.get("who") or ""))
                return ok, False, err or ("拍了拍 %s" % pay.get("who"))
            if kind == "moments":
                text = str(pay.get("text") or "").strip()
                image = str(pay.get("image") or "").strip()
                if not text:
                    # 顺手把配图也一起要来（服务端会去网上搜一张并下载到本地）
                    r = requests.get(bot_url.rsplit("/webhook", 1)[0] + "/api/moments/compose",
                                     params={"withImage": 1}, timeout=180)
                    d = r.json() or {}
                    text = str(d.get("text") or "").strip()
                    image = str(d.get("image") or "").strip()
                if not text:
                    return False, True, "没生成出正文"
                ok, err = publish_moment(text, image=image)
                if ok:
                    try:
                        requests.post(bot_url.rsplit("/webhook", 1)[0] + "/api/moments/done",
                                      json={"text": text, "image": image}, timeout=15)
                    except Exception:
                        pass
                return ok, False, err or text[:30]
            if kind == "friend":
                ok, err = add_friend_by_account(str(pay.get("account") or ""),
                                                str(pay.get("greeting") or ""))
                return ok, False, err or ("加了 %s" % pay.get("account"))
            if kind == "accept":
                # 主人说「通过好友」但没点名时，服务端只给一个空 names（外加 auto=true），
                # 要桥接自己把「新的朋友」读一遍再挑。以前这里直接 accept_friend_requests([])，
                # 一条都不点、回执却写「能通过的都通过」—— 假回执。空列表绝不能走到下面。
                names = [str(x) for x in (pay.get("names") or []) if str(x).strip()]
                if not names or pay.get("auto"):
                    ok, err, rows = list_friend_requests()
                    if not ok:
                        return False, False, "读好友申请失败：" + str(err or "未知原因")
                    if not rows:
                        return True, True, "没有待处理的好友申请"
                    # 交给服务端按规则判（跟 auto_accept_watch 走同一条接口，判据一致）
                    try:
                        r = requests.post(bot_url.rsplit("/webhook", 1)[0] + "/api/friends/requests",
                                          json={"rows": rows, "manual": True}, timeout=20)
                        picked = r.json() or {}
                    except Exception as e:
                        log("判断好友申请失败（手动通过）：", repr(e))
                        return False, False, "判断好友申请失败：" + repr(e)
                    if not isinstance(picked, dict):
                        picked = {}
                    accept = picked.get("accept") or []
                    names = [str(a.get("raw") or a.get("name") or "")
                             for a in accept if (a or {}).get("raw") or (a or {}).get("name")]
                    if not names:
                        return True, True, "有 %d 条申请，但按规则一条都不该同意" % len(rows)
                if not names:
                    # 再兜一次：空列表进 accept_friend_requests 等于「什么都没做却报成功」
                    return True, True, "没有要同意的好友申请"
                ok, err, detail = accept_friend_requests(names)
                done = list((detail or {}).get("done") or [])
                failed = list((detail or {}).get("failed") or [])
                if err:
                    note = err
                elif done:
                    note = "同意 %d 个" % len(done) + ("，%d 个没成" % len(failed) if failed else "")
                else:
                    note = "一条都没同意成：" + "；".join(
                        "%s %s" % (f.get("name"), f.get("why")) for f in failed[:3])
                return bool(ok and done), False, note
            if kind == "read-moments":
                # 服务端要展示朋友圈（网页上看评论、手动回一条）时排这个。
                # 读出来写到 data/moments-cache.json，服务端下次请求就拿得到。
                limit = int(pay.get("limit") or 10)
                ok, err, items = read_moments(limit=limit, timeout=60.0)
                if not ok:
                    return False, False, err or "读朋友圈失败"
                try:
                    cache = os.path.join(ROOT, "data", "moments-cache.json")
                    os.makedirs(os.path.dirname(cache), exist_ok=True)
                    with open(cache, "w", encoding="utf-8") as f:
                        json.dump({"ts": int(time.time() * 1000), "items": items}, f, ensure_ascii=False)
                except Exception as e:
                    log("写朋友圈缓存失败：", repr(e))
                return True, False, "读到 %d 条" % len(items)
            if kind == "comment":
                # 回一条朋友圈评论（点那个人自己的评论 → 微信显示「回复 XXX：…」）
                text = str(pay.get("text") or "").strip()
                tid = str(pay.get("tid") or "").strip()
                idx = int(pay.get("index") or 0)
                reply_to = str(pay.get("to") or "").strip()
                if not text:
                    return False, True, "没有要回的评论内容"
                ok, err = comment_moment(text, tid=tid, index=idx, reply_to=reply_to)
                if ok:
                    try:
                        requests.post(bot_url.rsplit("/webhook", 1)[0] + "/api/moments/replied",
                                      json={"key": str(pay.get("key") or ""), "text": text}, timeout=15)
                    except Exception:
                        pass
                return ok, False, err or text[:30]
            return False, True, "不认识的动作：" + kind
        except UITimeout as e:
            return False, False, "UI 超时：" + str(e)
        except Exception as e:
            return False, False, repr(e)
        finally:
            try:
                close_stray_windows()
            except Exception:
                pass

    def action_watch():
        """网页上的手动动作（拍一拍 / 发朋友圈 / 加好友 / 同意申请）。

        每 5 秒问一次有没有活；有就趁她不在打游戏、不在忙的时候做掉。
        """
        base = bot_url.rsplit("/webhook", 1)[0]
        # 2026-11-26：服务端已开严格鉴权（server.strictBridgeAuth=true）。
        # 如果 data/api-token 丢了/换了、而这里还拿着旧的，就会每 5 秒 403 一次 ——
        # 以前是静默 continue，用户只看到「点了没反应」。这里限频告警，别再让它无声无息。
        _last_authwarn = 0.0
        _last_errwarn = 0.0
        while True:
            time.sleep(5)
            try:
                # 2026-11-25：服务端给 /api/act/take 加了鉴权，必须带身份头，
                # 否则一律 403 → 网页上的拍一拍/加好友/发朋友圈全都没反应
                r = requests.get(base + "/api/act/take", headers=act_headers(), timeout=15)
                if r.status_code == 403:
                    _now = time.time()
                    if _now - _last_authwarn > 60:
                        _last_authwarn = _now
                        log("⚠️ 取动作任务被拒（403）：动作队列要鉴权。"
                            "检查 data/api-token 是否与桥接读到的一致；"
                            "若服务端刚重新生成过 token，重启一次桥接即可。")
                    continue
                payload = r.json() or {}
                task = payload.get("task")
                # 2026-12-07 t5 P0（假返还）：动作失败的中文通知，服务端存在 notices 里，
                # 这里顺路取走发给主人。以前「拍一拍<示例用户名>」失败只在服务端打一行日志，
                # 主人手机上永远收不到，等于假返还。
                for _n in (payload.get("notices") or []):
                    _txt = str((_n or {}).get("text") or "").strip()
                    if not _txt:
                        continue
                    try:
                        if MASTER_WXID:
                            send_text(_txt, display_name(MASTER_WXID) or "主人", MASTER_WXID, force=True)
                            log("动作失败已告诉主人：", _txt[:40])
                        else:
                            log("动作失败（没配主人 wxid，只能记日志）：", _txt[:60])
                    except Exception as _e:
                        log("发动作失败通知出错：", repr(_e))
            except Exception as e:
                _now = time.time()
                if _now - _last_errwarn > 60:
                    _last_errwarn = _now
                    log("取动作任务出错（60 秒内只报一次）：", repr(e))
                continue
            if not task:
                continue
            if game_running() or foreground_is_fullscreen():
                # 正在玩 / 全屏看片：点微信会打断，先不做，等下轮（5 分钟后服务端自动回收）
                time.sleep(20)
                continue
            kind = str(task.get("kind") or "")
            log("手动动作 →", kind, json.dumps(task.get("payload") or {}, ensure_ascii=False)[:60])
            # 2026-12-13 死锁修复：这里以前在【后台线程】先 send_lock.acquire(timeout=120)
            # 再 run_action → publish_moment → ui_call 投递到 UI 线程；而聊天 _send_text_impl
            # 在【UI 线程内】也 with send_lock。只要一条消息在 action_enter 之前溜过闸门、
            # 又赶上动作占着 send_lock，就互等死锁：
            #   UI 线程 = _send_text_impl 等 send_lock；动作线程 = 等 UI 线程跑 publish_moment
            # 实测就是「写朋友圈时聊天发消息卡住」，最长卡到 120~180 秒。
            # 单 UI 线程公寓本来就把所有 COM/UIA 操作串行了，send_lock 是历史遗留；
            # 动作与聊天改由 action_busy 闸门 + UI 线程队列协调，不再跨线程持锁。
            # 窗口独占仍由 action_busy 闸门保证：动作期间消息延后发（见 _deliver）。
            action_enter()
            try:
                ok, skipped, note = run_action(task)
            finally:
                action_leave()
            log("动作完成，等待中的聊天回复继续发送" if ok else "动作未成功，等待中的回复同样继续发送", kind, note)
            log("手动动作完成" if ok else "手动动作失败", kind, note)
            try:
                requests.post(base + "/api/act/done",
                              json={"id": task.get("id"), "ok": ok, "skipped": skipped, "note": note},
                              headers=act_headers(),
                              timeout=15)
            except Exception as e:
                log("回报动作结果失败：", repr(e))

    def moments_watch():
        """自动发朋友圈：服务端说该发了，就生成一条发出去。

        和 share_watch 一个套路：她不在玩游戏、不在忙的时候，按时间窗 + 每日上限慢慢发。
        """
        base = bot_url.rsplit("/webhook", 1)[0]
        quiet_logged_at = 0.0
        while True:
            time.sleep(60)
            # 每轮重读一次配置：网页上把「自动发朋友圈」打开/关掉，1 分钟内生效，不用重启桥接。
            # 以前只在启动时读一次 —— 用户开了开关、网页说「已保存」，这里却永远看不到，
            # 表现就是「怎么保存都不发」（2026-11-21 实测就是这个原因）。
            mom_cfg = live_cfg().get("moments") or {}
            if not bool(mom_cfg.get("enabled", False)):
                continue
            if game_running() or away_active() or foreground_is_fullscreen():
                continue
            try:
                r = requests.get(base + "/api/moments/due", timeout=15)
                due = (r.json() or {}).get("due")
            except Exception:
                continue
            if not due:
                continue
            # 刚跟人聊过就先别发：正聊着突然跑去发朋友圈很怪（moments.quietAfterMinutes）。
            # 这里读得到微信数据库，所以静默期放在桥接判断；服务端只算时间窗/频率/上限。
            moments_quiet = float(mom_cfg.get("quietAfterMinutes", 30) or 0)
            if moments_quiet > 0:
                try:
                    if recent_chats(limit=50, within=int(moments_quiet * 60)):
                        if time.time() - quiet_logged_at > 600:
                            quiet_logged_at = time.time()
                            log("朋友圈：刚跟人聊过，等安静 %d 分钟再发" % int(moments_quiet))
                        continue
                except Exception:
                    pass
            try:
                r2 = requests.get(base + "/api/moments/compose", params={"withImage": 1}, timeout=180)
                d2 = r2.json() or {}
                text = str(d2.get("text") or "").strip()
                image = str(d2.get("image") or "").strip()
            except Exception as e:
                log("生成朋友圈失败：", repr(e))
                continue
            if not text:
                continue
            log("发朋友圈 →", text[:30], ("（配图 %s）" % os.path.basename(image)) if image else "（纯文字）")
            action_enter()
            try:
                ok, err = publish_moment(text, image=image)
            finally:
                action_leave()
            if ok:
                try:
                    requests.post(base + "/api/moments/done",
                                  json={"text": text, "image": image}, timeout=15)
                except Exception:
                    pass
            else:
                # 发不出去就退避，别 60 秒重来一次：每试一次要烧一次模型（compose 最长 180 秒），
                # 还得一直占着微信窗口。30 分钟后再看，一天最多也就几十次。
                log("发朋友圈失败：", err, "（30 分钟后再试）")
                time.sleep(1800)

    def friend_watch():
        """好友申请：隔一阵读一次「新的朋友」，把服务端说该同意的同意掉。"""
        base = bot_url.rsplit("/webhook", 1)[0]
        while True:
            friend_cfg = live_cfg().get("friend") or {}
            time.sleep(max(60.0, float(friend_cfg.get("checkEveryMinutes", 20) or 20) * 60.0))
            # 开关 / 自动同意每轮重读：网页改完 1 分钟内生效
            if not bool(friend_cfg.get("enabled", True)):
                continue
            if game_running() or away_active() or foreground_is_fullscreen():
                continue
            try:
                r = requests.get(base + "/api/friends", timeout=15)
                cfg = (r.json() or {}).get("cfg") or {}
            except Exception:
                continue
            if not cfg.get("enabled", True):
                continue
            # 读列表 + 让服务端先判（同意开关关着就别白点一遍界面）
            action_enter()
            try:
                ok, err, rows = list_friend_requests()
            finally:
                action_leave()
            if not ok:
                if err:
                    log("读好友申请失败：", err)
                continue
            if not rows:
                continue
            try:
                r2 = requests.post(base + "/api/friends/requests", json={"rows": rows}, timeout=20)
                picked = r2.json() or {}
            except Exception as e:
                log("判断好友申请失败：", repr(e))
                continue
            accept = picked.get("accept") or []
            if not accept or not bool(friend_cfg.get("autoAccept", False)):
                continue
            names = [str(a.get("raw") or a.get("name") or "") for a in accept if (a or {}).get("raw") or a.get("name")]
            if not names:
                continue
            log("同意好友申请 →", "、".join(names)[:60])
            action_enter()
            try:
                ok2, err2, detail = accept_friend_requests(names)
            finally:
                action_leave()
            log("同意好友申请完成" if ok2 else "同意好友申请失败", err2 or detail)

    def comment_watch():
        """别人在她朋友圈下面评论 → 按概率回一句。

        只读库（sns.db），不点界面；只有真的要回的时候才去点微信评论框。
        这样大部分时间零打扰：没新评论就什么都不做。
        """
        base = bot_url.rsplit("/webhook", 1)[0]
        seen = {}          # tid -> 已见过的评论 id 集合，避免每轮都重复问服务端
        log("评论监视已启动：间隔跟网页设置走（moments.replyCheckMinutes，每轮重读）")
        while True:
            mom_cfg = live_cfg().get("moments") or {}
            time.sleep(max(120.0, float(mom_cfg.get("replyCheckMinutes", 20) or 20) * 60.0))
            # 开关/间隔每轮重读：网页改完 2 分钟内生效，不用重启桥接
            if not bool(mom_cfg.get("enabled", False)):
                continue
            if game_running() or away_active() or foreground_is_fullscreen():
                continue
            try:
                ok, _err, items = read_moments(limit=8)
            except Exception as e:
                log("读朋友圈失败（评论监视）：", repr(e))
                continue
            if not ok:
                continue
            for it in items:
                if not it.get("isMine"):
                    continue
                tid = str(it.get("tid") or "")
                cmts = it.get("comments") or []
                if not tid or not cmts:
                    continue
                # 有没有新评论？没有就跳过，别去打扰服务端
                cur_ids = set(str(c.get("id") or c.get("ts")) for c in cmts if not c.get("isMine"))
                if tid in seen and cur_ids <= seen.get(tid, set()):
                    continue
                try:
                    r = requests.post(base + "/api/moments/reply", json={"moment": it}, timeout=60)
                    decided = r.json() or {}
                except Exception as e:
                    # 没问到就先别记账：下一轮还要再问一次。
                    # 以前这里在请求之前就 seen[tid] = cur_ids，服务端一超时
                    # 这条评论就被永久当成「处理过了」，她再也不会回。
                    log("问要不要回评论失败：", repr(e))
                    continue
                seen[tid] = cur_ids
                if not decided.get("reply"):
                    continue
                action_enter()
                try:
                    for rep in decided.get("replies") or []:
                        text = str(rep.get("text") or "").strip()
                        if not text:
                            continue
                        log("回评论 →", rep.get("to"), ":", text[:30])
                        # 用 index 定位：这条朋友圈在时间线上的第几条
                        idx = 0
                        for i, x in enumerate(items):
                            if str(x.get("tid")) == tid:
                                idx = i
                                break
                        # reply_to：点「这个人」自己的评论再回，
                        # 微信会渲染成「鲸鲸 回复 XXX：…」，明确对的是谁。
                        ok2, err2 = comment_moment(text, tid=tid, index=idx,
                                                   reply_to=str(rep.get("to") or ""))
                        if ok2:
                            try:
                                requests.post(base + "/api/moments/replied",
                                              json={"key": rep.get("key"), "text": text}, timeout=15)
                            except Exception:
                                pass
                        else:
                            log("回评论失败：", err2)
                        time.sleep(3.0)
                finally:
                    action_leave()

    # ---- 手动动作的自检入口（不需要跑整套桥接，命令行点一下就能验证）----
    if "--act-poke" in sys.argv:
        SELFTEST_ATTACH["on"] = True
        who = _arg_of("--act-poke", "").strip()
        if not who:
            log("--act-poke 后面要跟对方的显示名")
            return 2
        log("拍一拍 →", who)
        ok, err = poke_friend(who)
        log("拍一拍成功" if ok else "拍一拍失败：" + str(err))
        return 0 if ok else 1

    if "--act-moments" in sys.argv:
        SELFTEST_ATTACH["on"] = True
        text = _arg_of("--act-moments", "").strip()
        if not text:
            log("--act-moments 后面要跟正文（想先让服务端生成就别带参数，走 --act-compose）")
            return 2
        # --act-image <本地图片路径>：带上就不发纯文字，改成图片 + 配文
        img = _arg_of("--act-image", "").strip()
        log("发朋友圈 →", text[:40], ("（配图 %s）" % os.path.basename(img)) if img else "")
        ok, err = publish_moment(text, image=img)
        log("发朋友圈成功" if ok else "发朋友圈失败：" + str(err))
        return 0 if ok else 1

    if "--act-compose" in sys.argv:
        # 只生成不发：确认服务端的文案链路通不通
        want_img = "--with-image" in sys.argv
        try:
            r = requests.get(bot_url.rsplit("/webhook", 1)[0] + "/api/moments/compose",
                             params={"withImage": 1} if want_img else None, timeout=180)
            data = r.json() or {}
        except Exception as e:
            log("生成失败：", repr(e))
            return 1
        log("生成结果：", str(data.get("text") or "(空)"), "（kind=%s）" % data.get("kind"))
        if want_img:
            log("配图：", data.get("image") or "（没找到）", "  搜词：", data.get("imageQuery") or "-")
        return 0 if data.get("text") else 1

    if "--act-read-moments" in sys.argv:
        SELFTEST_ATTACH["on"] = True
        n = int(_arg_of("--act-read-moments", "10") or "10") if _arg_of("--act-read-moments", "").strip().isdigit() else 10
        ok, err, items = read_moments(limit=n)
        if not ok:
            log("读朋友圈失败：", err)
            return 1
        log("读到 %d 条朋友圈：" % len(items))
        for it in items:
            tag = "[我]" if it.get("isMine") else ""
            log("  %s%s %s（%d 张图，%d 赞，%d 评论）" % (
                tag, it.get("nickname") or it.get("username"), str(it.get("text") or "")[:40],
                it.get("mediaCount") or 0, it.get("likes") or 0, len(it.get("comments") or [])))
            for cm in it.get("comments") or []:
                ref = str(cm.get("refNickname") or "")
                head = ("%s 回复 %s" % (cm.get("nickname"), ref)) if ref else str(cm.get("nickname"))
                log("       - %s: %s" % (head, str(cm.get("text") or "")[:40]))
        return 0

    if "--act-comment" in sys.argv:
        SELFTEST_ATTACH["on"] = True
        body = _arg_of("--act-comment", "").strip()
        if not body:
            log("--act-comment 后面要跟评论内容")
            return 2
        tid = _arg_of("--act-tid", "").strip()
        idx = _arg_of("--act-index", "0").strip()
        # --act-reply-to 某人：点 TA 的评论再回，界面上是「鲸鲸 回复 某人：…」
        to = _arg_of("--act-reply-to", "").strip()
        if to:
            log("回复评论 →", to)
        ok, err = comment_moment(body, tid=tid, index=int(idx) if idx.isdigit() else 0,
                                 reply_to=to)
        log("评论成功：" + str(err) if ok else "评论失败：" + str(err))
        return 0 if ok else 1

    if "--act-list-friends" in sys.argv:
        SELFTEST_ATTACH["on"] = True
        ok, err, rows = list_friend_requests()
        if not ok:
            log("读取失败：", err)
            return 1
        log("「新的朋友」里有 %d 条：" % len(rows))
        for n in rows:
            log("   ", n)
        return 0

    if "--act-accept" in sys.argv:
        SELFTEST_ATTACH["on"] = True
        raw = _arg_of("--act-accept", "").strip()
        if not raw:
            log("--act-accept 后面要跟申请行的名字（先用 --act-list-friends 看）")
            return 2
        names = [x for x in raw.split("|") if x]
        log("同意好友申请 →", "、".join(names)[:60])
        ok, err, detail = accept_friend_requests(names)
        done = list((detail or {}).get("done") or [])
        failed = list((detail or {}).get("failed") or [])
        log("结果：", "成功" if ok else "失败", err or detail)
        for f in failed:
            log("   没成：", f.get("name"), "→", f.get("why"))
        if not ok:
            return 1
        # 一条都没成（比如全是过期申请）不能算成功，否则网页那边会当成功记账
        return 0 if done else 1

    if "--act-addfriend" in sys.argv:
        SELFTEST_ATTACH["on"] = True
        account = _arg_of("--act-addfriend", "").strip()
        greeting = _arg_of("--act-greeting", "").strip()
        if not account:
            log("--act-addfriend 后面要跟手机号 / QQ 号 / 微信号")
            return 2
        log("加好友 →", account)
        ok, err = add_friend_by_account(account, greeting)
        log("加好友成功" if ok else "加好友失败：" + str(err))
        return 0 if ok else 1

    BATTERY_SENT = {"done": False}

    def battery_watch():
        while True:
            time.sleep(30)
            try:
                import psutil
                b = psutil.sensors_battery()
            except Exception:
                continue
            if not b or b.percent is None:
                continue
            pct = float(b.percent)
            # 台式机没有电池，psutil 经常报 0% / 不插电为 False；
            # 以前这里会当成「电量 0%，快没电了」，给最近 3 个会话群发晚安。
            if pct <= 0 or LOW_BATTERY_PCT <= 0:
                BATTERY_SENT["done"] = False
                continue
            if pct > 10:
                BATTERY_SENT["done"] = False
                continue
            if pct <= LOW_BATTERY_PCT and not BATTERY_SENT["done"]:
                BATTERY_SENT["done"] = True
                log("电量低（%.0f%%），给最近 3 个会话发晚安" % pct)
                try:
                    for u, name in recent_chats(limit=3, within=86400):
                        send_text(GOODNIGHT_TEXT, name, u, force=True)
                        time.sleep(0.4)
                except Exception as e:
                    log("发晚安失败：", repr(e))

    def notify_back():
        for u, name in list(NOTIFIED):
            send_text("我回来啦，刚在打游戏", name, u, force=True)
            time.sleep(0.3)
        NOTIFIED.clear()

    def game_watch():
        while True:
            time.sleep(4)
            running = game_running()
            if running and not AWAY["on"]:
                AWAY["on"] = True
                log("检测到游戏运行，进入休息模式（回复先排队）")
                if AWAY_NOTICE and not game_running():
                    try:
                        notify_away()
                    except Exception as e:
                        log("休息通知失败：", repr(e))
            elif not running and AWAY["on"]:
                AWAY["on"] = False
                log("游戏已退出，补发排队消息")
                with pending_lock:
                    items = list(pending_replies.values())
                    pending_replies.clear()
                now = time.time()
                fresh = [x for x in items if now - x[3] <= QUEUED_MAX_AGE]
                dropped = len(items) - len(fresh)
                fresh = fresh[-QUEUED_MAX_CHATS:]
                if dropped:
                    log("排队里有 %d 条已经太旧（>%ds），不补发" % (dropped, int(QUEUED_MAX_AGE)))
                for text, target, uname, _ts in fresh:
                    send_text(text, target, uname, force=True)
                if RETURN_NOTICE:
                    try:
                        notify_back()
                    except Exception as e:
                        log("回来通知失败：", repr(e))

    def digest_watch():
        """安静满 DIGEST_MINUTES 分钟，才把错过的消息合并成一条发给主人。

        以前是固定间隔发（到点就发，哪怕群里正聊得欢）；现在改成「无聊天活动后
        满 DIGEST_MINUTES 分钟再发」：有人说话就把计时清零，等真正安静下来才汇总。
        一轮「热闹 → 安静」只发一次，之后要等再来新消息、再安静，才发下一轮。
        """
        last_digest = time.time()   # 上次汇总的截止时间（since 用它，只发这之后的新消息）
        pending = False             # 这一轮安静期还没发过汇总
        while True:
            time.sleep(30)
            if DIGEST_MINUTES <= 0 or not MASTER_WXID:
                continue
            if AWAY["on"] or away_active() or game_running() or foreground_is_fullscreen():
                continue
            quiet_for = time.time() - LAST_CHAT_ACTIVITY_TS
            if quiet_for < DIGEST_MINUTES * 60:
                # 期间有人说过话：这轮又算「有东西要汇总」，等安静下来发
                pending = True
                continue
            if not pending:
                # 已经安静，且这轮安静期发过了（或启动以来还没人来消息），别再重复发
                continue
            try:
                base = bot_url.rsplit("/webhook", 1)[0]
                r = requests.get(base + "/api/digest", params={"since": int(last_digest * 1000)}, timeout=30)
                data = r.json()
            except Exception as e:
                log("拉取消息汇总失败：", repr(e))
                continue
            pending = False
            if data.get("count") and data.get("text"):
                # 攒下的消息不满 DIGEST_MIN_COUNT 条先不发：不动 last_digest（since 还用旧值，
                # 下一轮有人说话再安静后，会把这几条旧消息一起带上），pending 保持 False，
                # 省得安静期间每 30 秒重拉一遍同一批。攒够 40 条再一次性发。
                if data["count"] < DIGEST_MIN_COUNT:
                    log("安静 %.0f 分钟，攒了 %d 条（还没满 %d 条），先不发汇总" % (quiet_for / 60, data["count"], DIGEST_MIN_COUNT))
                    continue
                name = display_name(MASTER_WXID) or "主人"
                if send_text(data["text"], name, MASTER_WXID, force=True):
                    last_digest = time.time()
                    log("安静 %.0f 分钟，给主人发消息汇总：%d 条" % (quiet_for / 60, data["count"]))
                else:
                    # 没发出去：保留 pending，下一轮安静期再试，别把这轮汇总丢掉
                    pending = True
            else:
                last_digest = time.time()

    def explain_uia_failure():
        """UIA 拿不到时把原因说清楚。

        「热激活 UIA 失败」有三种完全不同的原因，光看那一句没法修：
          A. 主窗所在进程里枚举不到 Weixin.dll（挑到子进程 / 权限 / 微信刚重启）
          B. 这个微信版本库还不支持（特征扫描没命中、版本表里也没有）
          C. 补丁写进去了但 mmui 控件没出现（校验失败，已回滚）
        """
        try:
            import win32process
            from wechatauto.accessibility import AccessibilityGate, QACCESSIBLE_ACTIVE_RVA_BY_VERSION
        except Exception as e:
            log("UIA 诊断不可用：", repr(e))
            return
        hwnd = find_weixin_hwnd()
        if not hwnd:
            log("UIA 诊断：找不到标题为「微信」的主窗（微信缩在托盘？先点开它）")
            return
        try:
            _, pid = win32process.GetWindowThreadProcessId(hwnd)
            mods = list(AccessibilityGate._process_modules(pid) or [])
        except Exception as e:
            log("UIA 诊断：枚举模块失败：", repr(e))
            return
        dll = None
        for _b, _s, name, path in mods:
            if (name or "").lower() == "weixin.dll":
                dll = path
                break
        if not dll:
            log("UIA 诊断（原因A）：主窗进程 pid=%s 里只有 %d 个模块，枚举不到 Weixin.dll" % (pid, len(mods)))
            log("    → 多见于：微信刚重启、主窗属于子进程、或与微信权限不一致")
            return
        ver = os.path.basename(os.path.dirname(dll))
        try:
            cands = AccessibilityGate._qaccessible_candidate_rvas(dll)
        except Exception as e:
            log("UIA 诊断：取候选 RVA 失败：", repr(e))
            return
        known = QACCESSIBLE_ACTIVE_RVA_BY_VERSION.get(ver)
        if not cands:
            log("UIA 诊断（原因B）：微信 %s 没有任何可用 gate RVA，这个版本库还不支持" % ver)
            log("    → 升级 wechatauto-replica，或换回 4.1.13.65 / 4.1.15.53")
        else:
            log("UIA 诊断（原因C）：微信 %s，候选 RVA %d 个（%s），补丁写了但 mmui 没出现" % (
                ver, len(cands),
                "版本表命中" if known is not None else "靠特征扫描",
            ))
            log("    → 重启微信后立刻重试；仍失败说明该版本的保护变了，等库更新")

    def warmup():
        """启动后预热发送通道，避免第一条回复慢 5~10 秒。

        必须在 UI 线程里做：WeChatGUI() 和第一次 _get_uia() 会把
        IUIAutomation 指针创建在「当时这个线程」的 COM 公寓里。以前是预热线程
        抢先创建、收消息线程拿去用 —— 跨公寓使用，堆就坏在这里（0xC0000005）。
        """
        time.sleep(3)
        if game_running():
            log("游戏在运行，跳过发送通道预热")
            return

        def _warm():
            u = ensure_gui()._get_uia()
            UIA_CACHE["u"] = u
            if u is None:
                log("发送通道预热：UIA 不可用（只剩 OCR 兜底，先跑「一键修复并自检.bat」）")
                explain_uia_failure()
            else:
                win = getattr(u, "_win", None)
                try:
                    wcls = win.ClassName if win is not None else None
                    wname = win.Name if win is not None else None
                except Exception:                # noqa: BLE001
                    wcls, wname = None, None
                log("发送通道预热完成（UIA 可用，主窗类名=%r 名称=%r）" % (wcls, wname))

        try:
            ui_call(_warm, timeout=90.0, label="发送通道预热")
        except Exception as e:
            log("发送通道预热失败：", repr(e))

    def send_watchdog():
        """老的「40 秒没进展就 os._exit(2)」看门狗 —— 已退役。

        它只会看 SEND_STATE 的时间戳，不知道 UI 线程到底是「正在正常录音」
        还是「真的吊死在 COM 里」，所以长语音、冷启动 open_chat（实测 14 秒）
        都可能被误杀。现在卡死由两层机制接管：
          ① ui_call 的 timeout：某一条消息超时就放弃这一条，进程照常；
          ② ui_watchdog：UI 线程 3 分钟还没回来，才整进程重启。
        这里保留空壳只是为了老版本升级上来时不至于找不到符号；它已经不再启动
        （省一个永远在 sleep 的线程）。
        """
        while True:
            time.sleep(30)

    def flush_pending():
        while True:
            time.sleep(2)
            # 2026-11-06 改：以前漏了 game_running() —— 只判「离开」和「全屏」，
            # 于是正在打游戏（窗口无边框全屏但没被识别成全屏）时，排队的话照样插进去抢焦点。
            if AWAY["on"] or away_active() or game_running() or foreground_is_fullscreen():
                continue
            with pending_lock:
                if not pending_replies:
                    continue
                items = list(pending_replies.values())
                pending_replies.clear()
            now = time.time()
            # 「过期丢的」和「超会话数丢的」以前共用一个 dropped，日志里看着像
            # 「过期 3 条（超过 300 秒没发出去）」，其实其中两条是排队会话太多被砍的，
            # 完全没法据此排查。这里分开统计、分开打日志，并且带上会话名和正文前 20 字。
            alive = [x for x in items if now - x[3] <= QUEUED_MAX_AGE]
            expired = [x for x in items if now - x[3] > QUEUED_MAX_AGE]
            if expired:
                log("排队消息过期丢弃 %d 条（超过 %.0f 秒没发出去）：%s" % (
                    len(expired), QUEUED_MAX_AGE,
                    "、".join("%s「%s」" % (t, txt[:20]) for txt, t, _u, _ts in expired)))
            # 同一会话只补发最新那一条：对方早就换话题了，补发排队里的旧话最容易答非所问。
            # 以前是 [-QUEUED_MAX_CHATS:] 按插入顺序砍尾巴 —— 多会话一起排队时，
            # 先排进来的会话整条消息被静默丢掉，日志还把这种丢弃算进「过期」里。
            # 去重键跟 pending_replies 的键保持一致（chat_username 优先，退回显示名），
            # 免得两个显示名相同的不同会话被并成一条。
            by_chat = {}
            for it in alive:
                chat_key = it[2] or it[1]
                prev = by_chat.get(chat_key)
                if prev is None or it[3] >= prev[3]:
                    by_chat[chat_key] = it
            superseded = len(alive) - len(by_chat)
            if superseded > 0:
                log("排队里有 %d 条是同一会话的旧话，只补发最新一条" % superseded)
            # 会话数照样封顶：按「该会话最后一条消息的时间」从新到旧，留最近 QUEUED_MAX_CHATS 个会话
            keep = sorted(by_chat.values(), key=lambda x: x[3], reverse=True)
            if len(keep) > QUEUED_MAX_CHATS:
                cut = keep[QUEUED_MAX_CHATS:]
                keep = keep[:QUEUED_MAX_CHATS]
                log("排队会话超过 %d 个，多出来的不补发：%s" % (
                    QUEUED_MAX_CHATS,
                    "、".join("%s「%s」" % (t, txt[:20]) for txt, t, _u, _ts in cut)))
            # 发的时候按每条消息自己的时间升序（早的先发），不受上面的去重/截断影响
            keep.sort(key=lambda x: x[3])
            for text, target, uname, _ts in keep:
                log("补发排队消息 →", target)
                send_text(text, target, uname, force=True)

    def listener_alive():
        """收消息的轮询线程是否还活着。"""
        try:
            th = getattr(listener, "_thread", None)
            return bool(th is not None and th.is_alive())
        except Exception:
            return False

    def listener_watch():
        """轮询线程死了就把它拉起来。

        症状：桥接进程还在（心跳正常）、微信里发消息也进来了，但一条都不回复 ——
        因为读数据库的那个线程悄悄退出了。以前只能重启桥接。
        """
        misses = 0
        while True:
            time.sleep(15)
            if listener_alive():
                misses = 0
                continue
            misses += 1
            if misses < 2:
                continue
            log("[!] 收消息线程已经不在了，自动重启监听…")
            try:
                listener.start()
                if listener_alive():
                    log("监听已重启，继续收消息")
                else:
                    log("监听重启后仍未启动，建议重启桥接")
            except Exception as e:                 # noqa: BLE001
                log("监听重启失败：", repr(e))
            misses = 0

    def bridge_heartbeat():
        """每 20 秒告诉服务端「桥接还活着、UIA/ffmpeg 状态如何」。

        没有心跳时，服务端只知道「它收到了消息」，不知道回复到底有没有能力发出去；
        网页上也就没法提示「桥接离线」或「UIA 不可用」。
        """
        import shutil as _shutil

        base = bot_url.rsplit("/webhook", 1)[0]
        while True:
            try:
                # 游戏在跑时桥接会跳过预热、进休息模式，这时 UIA 还没初始化，
                # 不能当成「UIA 坏了」上报 —— 不然网页会误报「消息发不出去」。
                resting = bool(game_running())
                # 不用等消息才去唤醒引擎：心跳每 20 秒问一次（库内部 30 秒节流、
                # 会自动重新热激活），这样状态是真实的，也能顺手把假死的引擎救回来。
                uia_now = None
                if not resting:
                    try:
                        def _probe_uia():
                            # 只在 UI 线程里摸引擎：以前这里直接在心跳线程调
                            # _get_uia()，is_materialized() 会走 UIA 树，正是
                            # 跨公寓崩溃的第二个来源。没建过就只读缓存，别在心跳里抢建。
                            _g = gui
                            if _g is None:
                                return UIA_CACHE.get("u")
                            _u = _g._get_uia()
                            UIA_CACHE["u"] = _u
                            return _u
                        uia_now = ui_call(_probe_uia, timeout=UI_TIMEOUT_SHORT,
                                          label="心跳探测 UIA") is not None
                    except Exception:
                        uia_now = UIA_CACHE.get("u") is not None
                payload = {
                    "platform": "wechat",
                    "uia": uia_now,
                    "rest": resting,
                    # 收消息线程还活着吗：死了就是「能心跳、但一条消息都不进来」
                    "listener": listener_alive(),
                    "ffmpeg": bool(_shutil.which("ffmpeg")),
                }
                headers = {"x-whale-bridge": "1"}
                if token:
                    headers["x-bot-token"] = token
                requests.post(base + "/api/bridge/heartbeat", json=payload, headers=headers, timeout=8)
            except Exception:
                pass  # 服务没起来/重启中，下一轮再报
            time.sleep(20)

    def run_forever(name, fn, once=False):
        """后台线程的统一外壳：挂了就记日志、10 秒后重来。

        为什么需要：这些 watcher 各自是一个 while True，但循环体里只要有一次
        没被 catch 的异常（DB 读失败、库升级后抛的新错误、JSON 结构变了），
        线程就会悄悄退出 —— 进程还活着、心跳正常、消息照收，
        可是「主动搭话 / 主动分享 / 追问 / 生日 / 朋友圈 / 好友 / 动作」从此不动作，
        只能靠人发现「她怎么不主动了」再重启桥接。
        统一外壳把这件事变成日志里一行 `[!] 线程 X 挂了，10 秒后重启：…`。

        once=True 用于「跑一次就结束」的任务（预热）：正常返回就安静收工，
        不反复重启；只有真的抛异常才记一行。
        """
        while True:
            try:
                fn()
                if not once:
                    log("[!] 线程 %s 意外退出（没有抛异常），10 秒后重来" % name)
            except Exception as e:             # noqa: BLE001
                log("[!] 线程 %s 挂了：%r" % (name, e))
                if once:
                    return
                log("10 秒后重启 %s" % name)
            if once:
                return
            time.sleep(10)

    def start_bg(name, fn, once=False):
        threading.Thread(target=lambda: run_forever(name, fn, once), name="whale-" + name, daemon=True).start()

    # UI 线程必须最先起：后面每个线程都会把「碰微信窗口/COM」的活投给它
    start_ui_thread()
    log("UI 单线程公寓已启动（所有窗口/UIA 操作串行执行，避免跨线程 COM 崩溃）")
    start_bg("ui_watchdog", ui_watchdog)
    start_bg("flush_pending", flush_pending)
    start_bg("game_watch", game_watch)
    start_bg("digest_watch", digest_watch)
    start_bg("warmup", warmup, once=True)
    start_bg("battery_watch", battery_watch)
    start_bg("share_watch", share_watch)
    start_bg("care_watch", care_watch)
    start_bg("followup_watch", followup_watch)
    start_bg("birthday_watch", birthday_watch)
    start_bg("action_watch", action_watch)
    start_bg("moments_watch", moments_watch)
    start_bg("friend_watch", friend_watch)
    start_bg("comment_watch", comment_watch)
    start_bg("bridge_heartbeat", bridge_heartbeat)
    start_bg("listener_watch", listener_watch)
    log("已启动。鲸鲸地址：", bot_url)

    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        log("正在退出…")
        listener.stop()
    return 0


if __name__ == "__main__":
    # 2026-12-10 队长修复（P0·微信桥接「一直重拉」用户完全看不懂）：
    # 守护进程用 ProcessStartInfo.CreateNoWindow 起桥接，**stdout/stderr 全被丢掉**，
    # 所以 main() 里抛的任何异常对用户都是隐形的 —— 实测 15:55~16:12 十七分钟内
    # 退出了 10 次，守护日志只有「微信桥接退出了（code=1，跑了 5s）」，网页上就一直
    # 显示「桥接离线」，用户不知道该干什么。真因是微信没登录：
    #   RuntimeError: 未检测到 Weixin.exe，请先登录微信再运行
    # 这里把退出原因写进 data/bridge-last-error.json（服务端 /api/status 读它、
    # 网页原样显示），同时保证任何异常都带堆栈落盘，不再一声不响地消失。
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as _exc:                       # noqa: BLE001
        try:
            import traceback as _tb
            _detail = "".join(_tb.format_exception(type(_exc), _exc, _exc.__traceback__))
        except Exception:
            _detail = repr(_exc)
        try:
            _msg = str(_exc) or type(_exc).__name__
            # 「未检测到 Weixin.exe」是最常见的：说人话，别让用户去读 Python 栈
            _hint = ""
            _reason = "other"
            if "Weixin.exe" in _msg or "WeChat.exe" in _msg:
                _hint = "微信没登录。先把微信打开并登录，桥接会自己重连。"
                _reason = "weixin-not-running"
            elif "拒绝访问" in _msg or "Access is denied" in _msg:
                _hint = "权限不够：用管理员身份重开一次「启动微信桥接.bat」。"
                _reason = "access-denied"
            payload = {
                "at": time.strftime("%Y-%m-%dT%H:%M:%S"),
                # 2026-12-10：必须带平台。不加的话服务端会把「微信桥接起不来」
                # 原样显示到抖音那一行去（实测第一版就是这样，两个平台都写着
                # 「微信没登录」），用户会以为抖音也坏了。
                "platform": "wechat",
                "kind": type(_exc).__name__,
                # 2026-12-10：机器可读的原因，守护脚本靠它判断「要不要人来处理」。
                # 只按中文字面串匹配太脆（改一个字就失效）。
                "reason": _reason,
                "message": _msg[:800],
                "hint": _hint,
                "traceback": _detail[-4000:],
            }
            try:
                _tmp = os.path.join(ROOT, "data", "bridge-last-error.json.tmp")
                with open(_tmp, "w", encoding="utf-8") as _f:
                    _f.write(json.dumps(payload, ensure_ascii=False, indent=2))
                os.replace(_tmp, os.path.join(ROOT, "data", "bridge-last-error.json"))
            except Exception:
                pass
            try:
                log("启动失败：", _msg, ("→ " + _hint) if _hint else "")
            except Exception:
                pass
            try:
                with open(os.path.join(ROOT, "data", "bridge-crash.log"), "a", encoding="utf-8") as _cf:
                    _cf.write("\n=== %s ===\n%s\n" % (payload["at"], _detail))
            except Exception:
                pass
        except Exception:
            pass
        sys.exit(1)

