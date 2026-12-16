'use strict';

/**
 * 追问（followup）：刚聊到兴头上，对方突然没声了 —— 她隔一会儿再接一句。
 *
 * 和「主动搭话（care）」不一样的地方：
 *   - care 是「好久没说话了，我自己开个头」；
 *   - followup 是「话还没说完，对方人不见了」，所以要接着刚才那句话往下追，
 *     不能另起一个话题，更不能变成催命。
 *
 * 判据全部是纯函数，输入是这一会话最近的消息列表（role / text / ts），
 * 服务端只负责调用，桥接只负责定时轮询和发送。这样写测试不用起服务。
 *
 * 不追的几种情况（都是踩过的坑）：
 *   - 她最后一条不是在问对方（陈述句没人回很正常，追就是催）；
 *   - 对方刚刚才回过（那是没断，只是慢了）；
 *   - 太久没动静（两小时前的「在吗」现在补一句，像诈尸）；
 *   - 今天追问次数用完了，或者上一句追问对方还没回就已经追过一轮了。
 */

const QUESTION_TAIL_RE = /[？?]\s*$/;
// 「吗 / 呢 / 嘛」只在句尾才是在问（「知道了呢」这种结尾其实也少见，但宁可少追）
const QUESTION_TAIL_WORD_RE = /(吗|呢|嘛)\s*[。.!！~～]*\s*$/;
// 「要不要 / 好不好」这类可以在句子中间出现：「明天要不要一起去」
const QUESTION_INNER_RE = /(要不要|好不好|行不行|对不对|是不是|有没有|能不能)/;

/** 这句话像不像在问对方（她自己发出去的） */
function looksLikeQuestion(text) {
  // 历史里会带 `[表情包:开心]` / `[语音:…]` 这种附件记号（她自己发过什么），
  // 判「是不是在等人回答」之前先摘掉 —— 否则「在吗？[表情包:疑惑]」这种
  // 明明在追问的一句，会因为结尾不是问号被判成陈述句而不追。
  const t = String(text || '')
    .replace(/\[(?:表情包|语音)(?::[^\]\n]*)?\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return false;
  // 太长的一段话里塞个问号不算「在等对方回答」，只有短句追问才自然
  if (t.length > 60) return false;
  if (QUESTION_TAIL_RE.test(t)) return true;
  if (QUESTION_TAIL_WORD_RE.test(t)) return true;
  return QUESTION_INNER_RE.test(t);
}

/** 配置 → 规范化的 followup 设置 */
function normalizeFollowup(config) {
  const c = (config && config.followup) || {};
  const num = (v, fallback, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    enabled: c.enabled === undefined ? true : Boolean(c.enabled),
    // 对方多久没回才追（分钟）
    idleMinutes: num(c.idleMinutes, 12, 1, 240),
    // 正聊得起劲时（一来一回很快）等不了 12 分钟：用这个更短的间隔
    hotIdleMinutes: num(c.hotIdleMinutes, 4, 1, 240),
    // 「聊得热」的判据：最近几条的平均间隔不超过这么多分钟
    hotGapMinutes: num(c.hotGapMinutes, 2, 1, 60),
    // 超过这么久就别追了（分钟）：两小时前的问句现在补一句像诈尸
    expireMinutes: num(c.expireMinutes, 120, 5, 1440),
    // 同一个会话最多连着追几次
    maxChain: Math.round(num(c.maxChain, 2, 1, 5)),
    // 一天最多追几次（跨会话合计）
    maxPerDay: Math.round(num(c.maxPerDay, 3, 0, 20)),
    // 两次追问之间至少隔多久（分钟）
    minGapMinutes: num(c.minGapMinutes, 20, 1, 600),
  };
}

/**
 * 这段对话是不是「正聊得热」。
 *
 * 用户的原话是「聊天真聊得起劲的时候不要挂断，一段时间内没有答复进行追问」——
 * 12 分钟的 idleMinutes 对一场一来一回的对话来说太长了：人早走神了。
 * 判据只看时间：最近几条（至少 3 条，含她自己说的）相邻间隔的平均值，
 * 不超过 hotGapMinutes 就算热。间隔里夹着几十秒的也算热（真人也有停顿）。
 */
function conversationHeat(messages, cfg) {
  const list = (Array.isArray(messages) ? messages : []).filter((m) => m && Number(m.ts));
  if (list.length < 3) return { hot: false, avgGapMinutes: null };
  const tail = list.slice(-6);
  const gaps = [];
  for (let i = 1; i < tail.length; i += 1) {
    const gap = (Number(tail[i].ts) - Number(tail[i - 1].ts)) / 60000;
    if (gap >= 0 && gap < 24 * 60) gaps.push(gap);
  }
  if (!gaps.length) return { hot: false, avgGapMinutes: null };
  const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  const need = Number((cfg && cfg.hotGapMinutes) || 2);
  return { hot: avg <= need, avgGapMinutes: Math.round(avg * 10) / 10 };
}

function dayKeyOf(ts) {
  const d = new Date(Number(ts) || Date.now());
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/**
 * 尾部连续几条是她自己说的（用来判断追了几轮了）。
 * 一旦碰到对方的消息就停 —— 中间只要对方回过，这条链就断了。
 */
function tailChain(messages) {
  let n = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role !== 'assistant') break;
    n += 1;
  }
  return n;
}

/**
 * 这个会话的追问能不能真发出去。
 *
 * 追问是「桥接去微信/抖音里找到这个人、发一句话」——所以只有桥接负责的平台才行。
 * 网页（web:u:…）的会话没有微信/抖音账号可发，追了也是白跑 UIA 搜索。
 * 以后接新平台（QQ 之类）时，这里跟着加，别让 pickDue 又把它们当成默认可发。
 */
const FOLLOWUP_PLATFORMS = ['wechat', 'douyin'];

function canFollowupOn(key) {
  const k = String(key || '');
  for (const p of FOLLOWUP_PLATFORMS) {
    if (k.startsWith(p + ':u:') || k.startsWith(p + ':g:')) return true;
  }
  return false;
}

/**
 * 这一会话现在该不该追问。
 *
 * @param {object} cfg      normalizeFollowup() 的结果
 * @param {object} opts
 *   - messages  最近的消息（旧→新，每条至少 {role, text, ts}）
 *   - now       当前时间（毫秒）
 *   - sentToday 今天已经追问过几次
 *   - lastAskAt 上一次追问的时间（毫秒），0 = 没追过
 * @returns {{due:boolean, reason:string, chain?:number, idleMinutes?:number}}
 */
function followupDue(cfg, { messages = [], now = Date.now(), sentToday = 0, lastAskAt = 0 } = {}) {
  if (!cfg || !cfg.enabled) return { due: false, reason: 'disabled' };
  if (!Array.isArray(messages) || !messages.length) return { due: false, reason: 'empty' };
  if (cfg.maxPerDay > 0 && Number(sentToday) >= cfg.maxPerDay) {
    return { due: false, reason: 'daily_cap', sentToday: Number(sentToday), maxPerDay: cfg.maxPerDay };
  }
  if (lastAskAt && now - Number(lastAskAt) < cfg.minGapMinutes * 60000) {
    return { due: false, reason: 'too_soon', waitMinutes: Math.max(1, Math.ceil((cfg.minGapMinutes * 60000 - (now - lastAskAt)) / 60000)) };
  }

  const last = messages[messages.length - 1];
  if (!last || last.role !== 'assistant') {
    // 对方刚说完，等她回 —— 不是「我们没接上」，是「球在她那儿」
    return { due: false, reason: 'not_my_turn' };
  }
  if (!looksLikeQuestion(last.text)) {
    return { due: false, reason: 'not_a_question' };
  }
  const chain = tailChain(messages);
  // chain 是「她连着说了几句」，其中第一句是原来那个问句，
  // 所以已经追过的次数 = chain - 1。
  const pursued = Math.max(0, chain - 1);
  if (pursued >= cfg.maxChain) {
    return { due: false, reason: 'chain_full', chain, pursued, maxChain: cfg.maxChain };
  }
  const idleMs = now - (Number(last.ts) || 0);
  const idleMinutes = Math.floor(idleMs / 60000);
  // 正聊得热的时候不能等 12 分钟：那会儿人早走了。用更短的 hotIdleMinutes。
  // 用户原话「聊天真聊的兴起的时候不要挂断，一段时间内没有答复进行追问」。
  const heat = conversationHeat(messages, cfg);
  const needIdle = heat.hot ? Number(cfg.hotIdleMinutes || cfg.idleMinutes) : cfg.idleMinutes;
  if (idleMs < needIdle * 60000) {
    return {
      due: false,
      reason: 'too_soon',
      idleMinutes,
      idleMinutesNeed: needIdle,
      hot: heat.hot,
      avgGapMinutes: heat.avgGapMinutes,
    };
  }
  if (idleMs > cfg.expireMinutes * 60000) {
    return { due: false, reason: 'expired', idleMinutes, expireMinutes: cfg.expireMinutes };
  }
  return { due: true, reason: 'ok', chain, idleMinutes, hot: heat.hot, idleMinutesNeed: needIdle };
}

/**
 * 从一整个会话列表里挑出该追问的会话。
 *
 * @param {object} cfg
 * @param {Array<{key:string, chat:string, messages:Array}>} sessions
 * @param {object} opts  - now / state（{day, count, perChat:{key:lastAskAt}}）
 */
function pickDue(cfg, sessions = [], { now = Date.now(), state = null } = {}) {
  const today = dayKeyOf(now);
  const st = state && state.day === today ? state : { day: today, count: 0, perChat: {} };
  const out = [];
  for (const s of sessions) {
    if (!s || !s.key || !Array.isArray(s.messages) || !s.messages.length) continue;
    // 群聊里「没人接话」太正常了，别在群里追问
    if (!s.key.includes(':u:')) continue;
    // 2026-12-12 修复：光看 ':u:' 不够 —— 网页端的会话 key 是
    // `web:u:<sessionId>:private`，也含 ':u:'，于是被当成真微信私聊去追问。
    // 桥接拿着这个 chat 去微信里找「help-check-…:private」这个人，永远找不到，
    // 每 90 秒白跑一次 UIA 搜索（实测 app_20261212.log 里同一条找了 18 次），
    // 还把追问次数记进 maxPerDay 额度，把真微信私聊的追问挤掉。
    // 只有桥接真发得出去的平台才算。
    if (!canFollowupOn(s.key)) continue;
    const lastAskAt = Number((st.perChat || {})[s.key] || 0);
    const verdict = followupDue(cfg, { messages: s.messages, now, sentToday: st.count, lastAskAt });
    if (verdict.due) out.push({ ...s, chain: verdict.chain, idleMinutes: verdict.idleMinutes, hot: Boolean(verdict.hot) });
  }
  // 正聊得热的排前面（还没聊完就断了），同样热的按静得久的先追
  out.sort((a, b) => (Number(b.hot) - Number(a.hot)) || ((b.idleMinutes || 0) - (a.idleMinutes || 0)));
  return out;
}

/**
 * 生成追问那一句的提示词。
 * 关键约束：接着刚才那句问，不要另开话题，不要催，不要道歉式地刷存在感。
 */
function buildFollowupPrompt({
  persona = {},
  name = '',
  hour = null,
  lastText = '',
  recent = [],
  chain = 1,
  affinity = null,
  trust = null,
  hot = false,
  activity = '',
} = {}) {
  const who = String(persona.name || '鲸鲸');
  // 「热」的时候不能写得像在催：刚才还是几秒一条的快话，现在只是慢了半拍，
  // 那种时候最自然的是把话头自己往下接半句，而不是「你还在吗」。
  const hotLine = hot
    ? '刚才你们是几秒一条地聊着，对方只是慢了半拍、还没到「人不见了」的程度——所以这条要像聊天正热时自己往下顺一句，语气完全不用变客气，也不要出现「在吗」这类开场。'
    : '现在隔了一会儿还没回，你顺手再补一句。';
  const lines = [
    `你叫${who}。你刚才跟「${name || '对方'}」聊得正起劲，你问了一句，对方就没声了。`,
    chain > 1
      ? '你已经追过一次了，这是第二次——所以语气要更轻，甚至可以把话头自己接下去（说说你自己的猜测），别像在催。'
      : hotLine,
    '',
    '要求：',
    '- 一两句话，10~30 字，像真人随手又发了一条微信。',
    '- 接着你刚才那句往下说：可以是补一句自己的猜测、说说你自己这边的事，或者换个更轻松的问法。',
    '- 不要连发「在吗」「人呢」「怎么不回我」，不要质问，不要表达委屈和不满，也不要道歉。',
    '- 不要提「刚才没理我」「等了很久」这种时间感太强的话。',
    '- 对方可能只是在忙，你的语气要留台阶：回不回都行。',
    '- 不要自我介绍，不要说「我是 AI / 模型」。',
    '- 只输出这一句话本身，不要引号。',
  ];
  // 你现在在干什么：追问不能和自己的生活打架（在上课的人不会说「我刚睡醒」）。
  const selfAct = String(activity || '').trim();
  if (selfAct) {
    lines.push(`- 你这会儿${selfAct}，别说出跟这个对不上的事。`);
  }
  if (Number.isFinite(hour)) {
    const part = hour < 6 ? '凌晨' : hour < 11 ? '早上' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 23 ? '晚上' : '深夜';
    lines.push(`- 现在是${part}。`);
  }
  if (affinity != null || trust != null) {
    const a = Number(affinity) || 0;
    const t = Number(trust) || 0;
    const close = (a >= 70 && t >= 65) ? '很亲近，可以撒点小娇' : a >= 50 ? '挺亲近，随便聊' : a >= 15 ? '印象不错，正常语气' : '关系一般，别太热情';
    lines.push(`- 你跟 TA 的关系：${close}。`);
  }
  const ctx = [];
  const bare = (s) => String(s || '').replace(/\[(?:表情包|语音)(?::[^\]\n]*)?\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (lastText) ctx.push(`你（鲸鲸）：${bare(lastText).slice(0, 60)}`);
  for (const line of (recent || []).slice(-4)) ctx.push(bare(line).slice(0, 60));
  const user = ctx.length
    ? '刚才的对话（旧→新，只用来接话，别复述）：\n' + ctx.join('\n')
    : '刚才你问了一句，对方没回。';
  return { system: lines.join('\n'), user };
}

/** 清理模型输出：一行、去引号、别太长 */
function cleanFollowupText(raw) {
  let t = String(raw == null ? '' : raw).trim();
  const first = t.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] || '';
  t = first || t;
  t = t.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, '').trim();
  t = t.replace(/[~～]+\s*$/g, '').trim();
  return t.slice(0, 60).trim();
}

module.exports = {
  looksLikeQuestion,
  normalizeFollowup,
  conversationHeat,
  tailChain,
  followupDue,
  pickDue,
  canFollowupOn,
  FOLLOWUP_PLATFORMS,
  buildFollowupPrompt,
  cleanFollowupText,
  dayKeyOf,
};
