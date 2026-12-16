'use strict';

/**
 * 对方刷屏时的「不理他」判定 —— 全项目只在这里判断「这条是不是在刷屏」。
 *
 * 为什么要单独一个文件：bot.js 已经 3000 行了，往里塞逻辑改一处就顶掉一片；
 * 而且刷屏判定是纯函数（输入最近几条消息 + 现在几点，输出理不理），
 * 抽出来才能写测试，也不用启动整个机器人。
 *
 * 三种刷屏形态（用户 2026-11-19 / 11-21 提的）：
 *   1. 一直重复发同一条 —— 「在吗」「在吗。」「在吗😭」（标点、空格、emoji 不算区别）
 *   2. 一直发纯标点 / 纯表情 —— 「。」「。」「，」「😭」
 *   3. 不管发什么，短时间连发一堆 —— 默认 60 秒内 12 条，内容完全不同也照样不理
 * 命中就闭嘴，不给「？？」「嗯？」这种回答，那正是她在陪对方复读。
 *
 * 设计上的两个克制：
 *   - 只在 windowMinutes 内算「连着发」，隔了半天再发一句同样的是正常聊天，不是刷屏。
 *   - 判定后安静 quietMinutes，不是永久黑名单 —— 对方换了话题照样能聊起来。
 */

/** 默认值：连续 3 次同样的 / 3 次纯标点就不理，安静 10 分钟；
 *  另外 60 秒内连发 12 条（内容不一样也算）同样按刷屏处理。 */
const DEFAULTS = {
  enabled: true,
  sameTimes: 3,
  punctTimes: 3,
  // 「不管发什么，短时间刷一堆」也算刷屏。
  // 为什么是 12 条 / 60 秒而不是更小：正常人说嗨了会连发三四条短句
  // （「在吗」「我跟你说」「今天那个事」），6 条就拦会把正常人当成刷屏。
  // 一分钟 12 条已经是一秒一条不停地发，才叫刷屏。
  burstTimes: 12,
  burstSeconds: 60,
  windowMinutes: 15,
  quietMinutes: 10,
};

/**
 * emoji / 表情符号 / 变体选择符 / 零宽连接符。
 * 单发一个 😭 和单发一个 。 一样是「没话说」，比较时一并去掉。
 * \p{Extended_Pictographic} 覆盖绝大多数 emoji（Node 22 支持属性转义）。
 */
const EMOJI_RE = /[\p{Extended_Pictographic}\uFE0F\u200D]/gu;

/**
 * 纯标点、符号、空白、空行 —— 没有任何一个字。
 * 用来识别「他一直发句号逗号」这种。
 *
 * 注意：空字符串不算纯标点（那走原本的「只 @ 不说话」分支），
 * 只有真的打了标点才算。
 */
const PUNCT_RE = /[\s\u3000。，、；：？！…‥·~～,.!?;:'"“”‘’（）【】\[\]{}<>《》〈〉「」『』\-—_+*/\\|@#$%^&*=`′″§¶•※→←↑↓★☆♪]/gu;

function isPunctuationOnly(text) {
  const s = String(text == null ? '' : text).normalize('NFKC');
  if (!s.trim()) return false;
  return s.replace(EMOJI_RE, '').replace(PUNCT_RE, '').trim() === '';
}

/**
 * 比较用的归一化：去掉所有空白、标点和 emoji，只留字面内容。
 * 「在吗」和「在吗？」「在 吗」「在吗😭」都算同一条；
 * NFKC 会把全角字母数字折成半角（「ＡＢＣ」=「abc」）。
 */
function normalize(text) {
  const s = String(text == null ? '' : text);
  return s
    .normalize('NFKC')
    .replace(EMOJI_RE, '')
    .replace(PUNCT_RE, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/** 配置兜底：没写 repeat 段也能正常工作 */
function normalizeRepeat(config) {
  const c = (config && config.repeat) || {};
  const num = (v, def, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  return {
    enabled: c.enabled === undefined ? DEFAULTS.enabled : Boolean(c.enabled),
    // 至少要 2 次才算「重复」，设 1 等于谁都被当刷屏，没意义
    sameTimes: num(c.sameTimes, DEFAULTS.sameTimes, 2, 20),
    punctTimes: num(c.punctTimes, DEFAULTS.punctTimes, 2, 20),
    // 连发：2 条就拦太敏感（正常对话也会连发两句），最少 3
    burstTimes: num(c.burstTimes, DEFAULTS.burstTimes, 3, 50),
    burstSeconds: num(c.burstSeconds, DEFAULTS.burstSeconds, 5, 600),
    windowMinutes: num(c.windowMinutes, DEFAULTS.windowMinutes, 1, 1440),
    quietMinutes: num(c.quietMinutes, DEFAULTS.quietMinutes, 0, 1440),
  };
}

/**
 * 看最近几条，判断是不是在刷屏。
 *
 * @param {Array<{text:string, ts:number}>} entries 最近的用户消息（老的在前，新的在后）
 * @param {{nowMs:number, config:object}} opts
 * @returns {{spam:boolean, kind:'same'|'punct'|'', streak:number, quietMs:number}}
 *   kind='same' 一直发同一条 / 'punct' 一直在发纯标点 / '' 正常
 */
function checkSpam(entries, { nowMs = Date.now(), config = {} } = {}) {
  const cfg = normalizeRepeat(config);
  if (!cfg.enabled) return { spam: false, kind: '', streak: 0, quietMs: 0 };

  const windowMs = cfg.windowMinutes * 60000;
  const list = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && String(e.text == null ? '' : e.text).trim())
    .filter((e) => nowMs - Number(e.ts || 0) <= windowMs);
  if (!list.length) return { spam: false, kind: '', streak: 0, quietMs: 0 };

  // 从最后一条往前数：连续多少条纯标点 / 连续多少条一模一样
  let punctStreak = 0;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (!isPunctuationOnly(list[i].text)) break;
    punctStreak += 1;
  }
  const last = normalize(list[list.length - 1].text);
  let sameStreak = 0;
  if (last) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (normalize(list[i].text) !== last) break;
      sameStreak += 1;
    }
  }
  // 不管内容是什么，短时间连发一堆也算刷屏（比如连发 6 条不一样的表情/短句）
  const burstSince = nowMs - cfg.burstSeconds * 1000;
  const burstCount = list.filter((e) => Number(e.ts || 0) >= burstSince).length;

  if (punctStreak >= cfg.punctTimes) {
    return { spam: true, kind: 'punct', streak: punctStreak, quietMs: cfg.quietMinutes * 60000 };
  }
  if (sameStreak >= cfg.sameTimes) {
    return { spam: true, kind: 'same', streak: sameStreak, quietMs: cfg.quietMinutes * 60000 };
  }
  if (burstCount >= cfg.burstTimes) {
    return { spam: true, kind: 'burst', streak: burstCount, quietMs: cfg.quietMinutes * 60000 };
  }
  return { spam: false, kind: '', streak: Math.max(punctStreak, sameStreak, burstCount), quietMs: 0 };
}

/**
 * 刷屏之后要安静多久（0 = 不安静，只是这一条不回）。
 * 连续刷得越狠，安静得越久，最多翻三倍 —— 不然对方换个话题她还在生闷气。
 */
function quietUntilOf(result, nowMs) {
  if (!result || !result.spam) return 0;
  const base = Number(result.quietMs) || 0;
  if (!base) return 0;
  const times = Math.min(3, Math.max(1, Math.floor((Number(result.streak) || 0) / 3)));
  return nowMs + base * times;
}

/** 给日志 / 调试台看的一句话 */
function describe(result) {
  if (!result || !result.spam) return '';
  if (result.kind === 'quiet') return '刷屏后的安静期还没过';
  if (result.kind === 'burst') return `一口气连发了 ${result.streak} 条消息`;
  return result.kind === 'punct'
    ? `连着发了 ${result.streak} 次纯标点`
    : `连着发了 ${result.streak} 次同一条消息`;
}

module.exports = {
  DEFAULTS,
  PUNCT_RE,
  isPunctuationOnly,
  normalize,
  normalizeRepeat,
  checkSpam,
  quietUntilOf,
  describe,
};
