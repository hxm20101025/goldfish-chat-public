'use strict';

/**
 * 主动推广 / 主动分享（share）：她自己主动往外发东西——视频、表情、文案、关心。
 *
 * 和「主动搭话 care」同一套思路，但内容更「分享向」：不是单纯问句，而是把
 * 她喜欢的东西推给对方。设计要点：
 *
 *   - 「该不该发」是纯函数（shareDue），时间窗 / 频率 / 每日上限都在这里算，
 *     方便测试，服务端只负责调用、桥接只负责定时轮询和发送。
 *     （唯一的例外是 quietAfterMinutes：它按会话判断「这个私聊刚聊过没」，纯函数拿不到
 *      会话消息，所以由桥接在挑目标时过滤，见 share_watch。）
 *   - 发什么、对谁发，看「好感度 / 信任值」：好感高才主动分享亲昵内容，
 *     好感低的不主动打扰（sharePolicyFor）。
 *   - 分享形式可配置（kinds）：视频 / 表情 / 文案 / 关心，可多选，随机挑。
 */

// 复用 care.js 的时间窗解析，别重复造轮子
const care = require('./care');

const DEFAULT_WINDOW = '09:00-23:00';

/** 分享形式（kinds）的取值与说明 */
const SHARE_KINDS = ['video', 'sticker', 'text', 'care'];

/**
 * 分享形式 → 中文名（调试台展示用）
 */
const KIND_LABEL = {
  video: '视频',
  sticker: '表情包',
  text: '文案',
  care: '关心',
};

/**
 * 主动分享的兜底文案（模型挂了 / 没 Key 时用），按形式分类。
 * 文案都写得像「她随手转发」的感觉，不端着。
 */
const SHARE_TEMPLATES = {
  text: [
    '刚看到一个好玩的，发你',
    '你之前说过的这个，我又刷到了',
    '这个你别错过，真的',
    '顺手分享一个，不谢',
    '刷到了，觉得你会喜欢',
    '给你看个东西',
  ],
  care: [
    '在干啥呢',
    '忙完了没，累不累',
    '今天累不累啊',
    '闲下来没，陪我说句话',
  ],
};

function pickTemplate(kind, rng = Math.random) {
  const list = SHARE_TEMPLATES[kind] || SHARE_TEMPLATES.text;
  const i = Math.floor(rng() * list.length);
  return list[Math.min(list.length - 1, Math.max(0, i))];
}

/**
 * 挑这一轮用哪种分享形式。
 *
 * 「关心」（care）那种贴脸的话只适合一对一：群里发「忙完了没，累不累」，
 * 别人会以为她在跟某个人说话，也容易被当成对全群撒娇。所以群聊直接从候选里
 * 去掉 care，视频 / 表情 / 文案照常。如果配置里只剩 care 又被群聊排除，
 * 退回 text（纯文案），不至于没东西可发。
 *
 * @param {string[]} kinds 配置里的候选（已规范化）
 * @param {{group?:boolean, rng?:() => number}} opts group=是不是群聊
 * @returns {string} video | sticker | text | care
 */
function pickKind(kinds, { group = false, rng = Math.random } = {}) {
  const all = Array.isArray(kinds) ? kinds.filter((k) => SHARE_KINDS.includes(k)) : [];
  const pool = group ? all.filter((k) => k !== 'care') : all;
  const usable = pool.length ? pool : (group ? ['text'] : SHARE_KINDS.slice());
  const i = Math.floor(rng() * usable.length);
  return usable[Math.min(usable.length - 1, Math.max(0, i))];
}

/**
 * 配置 → 规范化的 share 设置（缺省值都在这里）。
 * 和 care 对齐：时间窗 / 频率 / 每日上限 / 静默期都一个套路。
 */
function normalizeShare(config) {
  const c = (config && config.share) || {};
  const every = Number(c.everyMinutes);
  const jitter = Number(c.jitterMinutes);
  const maxPerDay = Number(c.maxPerDay);
  const quiet = Number(c.quietAfterMinutes);
  // kinds：可选 'video' | 'sticker' | 'text' | 'care'，写错的丢掉
  let kinds = Array.isArray(c.kinds)
    ? c.kinds.filter((k) => SHARE_KINDS.includes(k))
    : SHARE_KINDS.slice();
  if (!kinds.length) kinds = SHARE_KINDS.slice();
  return {
    enabled: c.enabled === undefined ? true : Boolean(c.enabled),
    windows: care.parseWindows(c.windows),
    everyMinutes: Number.isFinite(every) && every > 0 ? every : 120,
    jitterMinutes: Number.isFinite(jitter) && jitter >= 0 ? jitter : 20,
    maxPerDay: Number.isFinite(maxPerDay) && maxPerDay >= 0 ? maxPerDay : 8,
    // 注意：这一项不参与下面的 shareDue 计算。它按「会话」判断（这个私聊刚聊过就跳过），
    // 而 shareDue 是全局的「现在这一轮该不该发」，拿不到会话消息，所以判断放在桥接里
    // （examples/wechatauto_bridge.py 的 share_watch：用 recent_chats 把最近有消息的会话排除掉，
    // 全都刚聊过就整轮跳过）。这里只是把值规范化后原样留给桥接/调试台读。
    quietAfterMinutes: Number.isFinite(quiet) && quiet >= 0 ? quiet : 30,
    kinds,
    sources: Array.isArray(c.sources) ? c.sources : ['bilibili'],
  };
}

/**
 * 现在该不该主动分享。
 *
 * @param {object} config 整份配置（读 share 段）
 * @param {object} opts
 *   - lastSentTs   上次主动分享的时间（毫秒），0 = 从没发过
 *   - sentToday    今天已经发了几次
 *   - now          当前时间（毫秒），测试用
 * @returns {{due:boolean, reason:string, ...}}
 */
function shareDue(config, { lastSentTs = 0, sentToday = 0, now = Date.now() } = {}) {
  const share = normalizeShare(config);
  if (!share.enabled) return { due: false, reason: 'disabled', share };

  const d = new Date(now);
  const minutesOfDay = d.getHours() * 60 + d.getMinutes();
  const windows = share.windows.length ? share.windows : care.parseWindows([DEFAULT_WINDOW]);
  if (!care.inWindows(minutesOfDay, windows)) {
    return {
      due: false,
      reason: 'out_of_window',
      now: care.formatMinutes(minutesOfDay),
      windows: windows.map((w) => w.raw),
    };
  }

  if (share.maxPerDay > 0 && Number(sentToday) >= share.maxPerDay) {
    return { due: false, reason: 'daily_cap', sentToday: Number(sentToday), maxPerDay: share.maxPerDay };
  }

  // 抖动只打散节奏，不盖过用户明确设的间隔（同 care）
  const jitterCap = Math.max(0, Math.floor(share.everyMinutes / 2));
  const jitter = care.stableJitter(lastSentTs, Math.min(share.jitterMinutes, jitterCap));
  const gapMinutes = Math.max(1, share.everyMinutes + jitter);
  const gapMs = gapMinutes * 60 * 1000;
  const elapsed = lastSentTs ? now - Number(lastSentTs) : Infinity;
  if (lastSentTs && elapsed < gapMs) {
    return {
      due: false,
      reason: 'too_soon',
      waitMinutes: Math.max(1, Math.ceil((gapMs - elapsed) / 60000)),
      gapMinutes,
    };
  }

  return { due: true, reason: 'ok', gapMinutes, now: care.formatMinutes(minutesOfDay) };
}

/**
 * 根据这个人「好感度 / 信任值」决定：该不该主动分享、分享什么风格。
 *
 * 原则（和表情包 / 人设里的行为要求一致）：
 *   - 好感高（>=50）：可以主动分享，亲昵、多分享；
 *   - 好感一般：可以分享，但平淡一点、别太热络；
 *   - 好感低（<=-40）：不主动打扰，这次先不发；
 *   - 信任低（<=-30）：设防，分享也偏中性、不发私人向内容。
 *
 * 除了开关（should）和语气（tone），还把「具体的好感度 / 信任值」带出来，
 * 让推送内容生成时能按关系深浅微调（不是一刀切的冷/热）。
 *
 * @param {{affinity?:number, trust?:number, name?:string}|null} person
 * @returns {{should:boolean, tone:string, reason:string, affinity:number, trust:number, closeness:string}}
 */
function sharePolicyFor(person) {
  const a = Number(person && person.affinity) || 0;
  const t = Number(person && person.trust) || 0;
  if (a <= -40) {
    return { should: false, tone: 'cold', reason: '好感太低，不主动打扰', affinity: a, trust: t, closeness: closenessOf(a, t) };
  }
  if (t <= -30) {
    return { should: true, tone: 'neutral', reason: '信任低，只发中性内容', affinity: a, trust: t, closeness: closenessOf(a, t) };
  }
  if (a >= 50) {
    return { should: true, tone: 'warm', reason: '好感高，可以主动多分享', affinity: a, trust: t, closeness: closenessOf(a, t) };
  }
  return { should: true, tone: 'casual', reason: '好感一般，正常分享', affinity: a, trust: t, closeness: closenessOf(a, t) };
}

/**
 * 把好感度 + 信任值合成一句「关系亲疏」的描述，喂给模型用。
 * 比 tone（warm/casual/neutral）更细，能区分「关系好但还没交底」这种中间态。
 */
function closenessOf(affinity, trust) {
  const a = Number(affinity) || 0;
  const t = Number(trust) || 0;
  if (a >= 70 && t >= 65) return '很亲近、什么都愿意跟 TA 说';
  if (a >= 50) return '挺亲近，愿意跟 TA 多分享、开开玩笑';
  if (a >= 15) return '印象不错，可以自然地分享';
  if (a > -20) return '关系一般，正常来往';
  if (a > -40) return '有点疏远，分享点到为止';
  return '很疏远，别套近乎';
}

/**
 * 生成「主动分享」用的提示词（有 Key 时让模型写得更自然）。
 * 根据 tone 微调语气要求；同时把对方的好感度/信任值（关系亲疏）写进去，
 * 让模型能按关系的远近微调亲昵程度。
 *
 * @param {object} opts
 *   - persona  人设
 *   - kind     分享形式（video/sticker/text/care）
 *   - tone     语气（warm/casual/neutral/cold）
 *   - affinity 对方好感度（-100~100，可选）
 *   - trust    对方信任值（-100~100，可选）
 *   - closeness 关系亲疏描述（可选，没有就按 affinity/trust 现算）
 *   - item     分享的视频信息（video 形式用）
 *   - topic    话题词
 */
function buildSharePrompt({
  persona = {},
  kind = 'video',
  tone = 'casual',
  affinity = null,
  trust = null,
  closeness = null,
  item = {},
  topic = '',
} = {}) {
  const who = String(persona.name || '鲸鲸');
  const toneHint =
    tone === 'warm'
      ? '语气亲昵一点，像跟关系好的人分享'
      : tone === 'neutral'
        ? '语气中性、别太热络，点到为止'
        : tone === 'cold'
          ? '语气淡淡的，别套近乎'
          : '语气随意自然，像随手转发';
  const closenessText =
    closeness != null
      ? String(closeness)
      : (affinity != null || trust != null) ? closenessOf(affinity, trust) : '';
  const lines = [
    `你叫${who}，现在是你自己主动把喜欢的东西分享给对方（对方没先开口）。`,
    toneHint + '。',
  ];
  if (closenessText) {
    lines.push(`你心里跟 TA 的关系：${closenessText}。按这个亲疏程度拿捏语气，别越过关系瞎套近乎，也别刻意冷淡。`);
  }
  lines.push(
    '',
    '要求：',
    '- 一句话，10~24 个字，像真人随手发的一条消息。',
    '- 是「分享」不是「汇报」：可以说感受、吐槽，别写标题、别复述内容。',
    '- 不要自我介绍，不要说「我是 AI / 模型」，不要解释为什么发。',
    '- 不要用颜文字堆砌，最多一个；不要用「~」。',
    '- 只输出这一句话本身。',
  );
  if (kind === 'video' && item.title) lines.push(`你正在分享的是：${String(item.title).slice(0, 60)}`);
  if (topic) lines.push(`相关话题：${topic}`);
  return { system: lines.join('\n'), user: '写一句分享的话：' };
}

/** 清理模型输出：先取第一行，再去引号/波浪号 */
function cleanShareText(raw) {
  let t = String(raw == null ? '' : raw).trim();
  const firstLine = t.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] || '';
  t = firstLine || t;
  t = t.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, '').trim();
  t = t.replace(/[~～]+\s*$/g, '').trim();
  return t.slice(0, 50).trim();
}

module.exports = {
  SHARE_KINDS,
  KIND_LABEL,
  SHARE_TEMPLATES,
  pickTemplate,
  pickKind,
  normalizeShare,
  shareDue,
  sharePolicyFor,
  closenessOf,
  buildSharePrompt,
  cleanShareText,
  DEFAULT_WINDOW,
};
