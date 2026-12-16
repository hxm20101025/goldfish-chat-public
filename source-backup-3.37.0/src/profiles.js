'use strict';

/**
 * 人物档案（她心里对每个人的判断）。
 *
 * 和 src/memory.js 里的 profiles 不同：那边是「这个会话里谁说过几句话」的统计，
 * 这里是跨会话、长期有效的人物卡——好感度、信任值、称呼、外号、档案简写、
 * 对他的看法、见到他时该用什么眼光。前几任、老朋友、仇人都能手动建档，
 * 不要求对方现在还在聊天。
 *
 * 存 data/profiles.json：
 *   { "version": 1, "people": { "<platform>:<uid>": { ... } } }
 *
 * 好感度 / 信任值范围 -100 ~ 100：
 *   100 = 可以为他做任何事 / 完全交底
 *     0 = 没感觉 / 谈不上信不信
 *  -100 = 恨透了 / 一个字都不信
 */
const fs = require('node:fs');
const path = require('node:path');

const SAVE_DEBOUNCE_MS = 800;
const MIN_SCORE = -100;
const MAX_SCORE = 100;

const RELATIONS = [
  { key: 'master', label: '主人', hint: '把你养大、给你家的人，你听 TA 的话' },
  { key: 'former_master', label: '前主人', hint: '曾经是你的主人，后来分开了；亲近里有隔阂，不再叫主人' },
  { key: 'family', label: '家人', hint: '像家人一样的存在，会惦记、会护着' },
  { key: 'friend', label: '朋友', hint: '聊得来的人，可以开玩笑、可以说真心话' },
  { key: 'acquaintance', label: '熟人', hint: '认识，但没到交心的程度' },
  { key: 'stranger', label: '陌生人', hint: '不熟，保持礼貌和距离' },
  { key: 'rival', label: '对头', hint: '互相看不顺眼，说话带刺但不主动挑事' },
  { key: 'enemy', label: '仇人', hint: '有过节，能不搭理就不搭理' },
];
const RELATION_KEYS = RELATIONS.map((r) => r.key);
const RELATION_LABEL = Object.fromEntries(RELATIONS.map((r) => [r.key, r.label]));
const RELATION_HINT = Object.fromEntries(RELATIONS.map((r) => [r.key, r.hint]));

/** 见到他时的眼光。label 直接存中文，hint 会写进提示词，决定她怎么演。 */
const GAZES = [
  { label: '感激', hint: '看到 TA 会想起 TA 帮过你的事，语气会软一点，愿意回报，不摆架子' },
  { label: '亲近', hint: '看到 TA 会放松，愿意主动搭话、开玩笑，像见到熟人一样自然' },
  { label: '依赖', hint: '看到 TA 会想靠过去，遇事第一个想到 TA，会撒娇也会示弱' },
  { label: '欣赏', hint: '觉得 TA 挺厉害的，愿意听 TA 说，但不会盲目附和' },
  { label: '心疼', hint: '看到 TA 会先注意 TA 累不累，语气放轻，不忍心说重话' },
  { label: '愧疚', hint: '看到 TA 会想起自己没做好的地方，语气低一点，不躲但也不主动贴近' },
  { label: '平淡', hint: '没什么特别的感觉，正常说话，不冷不热' },
  { label: '审视', hint: '会先观察 TA 想干什么，不急着表态，话留三分' },
  { label: '戒备', hint: '看到 TA 会绷一下，不主动交底，问什么都先想一遍再答' },
  { label: '失望', hint: '看到 TA 会有点提不起劲，语气淡，不想多聊，但也不会翻脸' },
  { label: '生气', hint: '一看到 TA 就来气，说话带刺、爱答不理，但不主动挑事' },
  { label: '敌意', hint: '看到 TA 就没好脸，冷嘲热讽，能不接话就不接' },
  { label: '复杂', hint: '说不清是什么感觉，亲近和隔阂都有，说话会绕一下' },
];
const GAZE_LABELS = GAZES.map((g) => g.label);
const GAZE_HINT = Object.fromEntries(GAZES.map((g) => [g.label, g.hint]));

/* ---------------- 随时间恢复（气会消，好感会自己回升） ----------------
 * 规则按「关系」分，而且**好感是好感、信任是信任**，两条线分开算：
 *   - 好感是情绪：气会消、时间会冲淡，恢复得快（affinityPerHour / affinityCap）
 *   - 信任是对「这个人靠不靠谱」的判断：只能靠行动和时间慢慢赢回来，
 *     所以默认恢复速率是好感的一半、负分淡得更慢（trustPerHour / trustCap）
 *   - 主人：好感每小时 +1（98 封顶），信任每小时 +0.5（98 封顶）
 *   - 家人 / 朋友 / 熟人 / 前主人：速率递减，上限递减
 *   - 陌生人 / 对头 / 仇人：0（不恢复，保持距离和敌意）
 * 负分（吵过架、被伤过）不按身份，统一慢慢淡：好感每 2 小时 +0.01，
 * 信任每 4 小时 +0.005 —— 信任碎了更难修。都只往 0 靠，不会变成正分。
 * 正分只往各自的上限回升，已经高于上限的不动。
 * 老配置只写了 perHour/cap 的，好感照旧、信任自动减半，不用改文件。
 */
const DEFAULT_RECOVERY = {
  enabled: true,
  rules: {
    master: { affinityPerHour: 1, affinityCap: 98, trustPerHour: 0.5, trustCap: 98 },
    former_master: { affinityPerHour: 0.2, affinityCap: 85, trustPerHour: 0.1, trustCap: 85 },
    family: { affinityPerHour: 0.5, affinityCap: 90, trustPerHour: 0.25, trustCap: 90 },
    friend: { affinityPerHour: 0.3, affinityCap: 85, trustPerHour: 0.15, trustCap: 85 },
    acquaintance: { affinityPerHour: 0.15, affinityCap: 80, trustPerHour: 0.075, trustCap: 80 },
    stranger: { affinityPerHour: 0, affinityCap: 0, trustPerHour: 0, trustCap: 0 },
    rival: { affinityPerHour: 0, affinityCap: 0, trustPerHour: 0, trustCap: 0 },
    enemy: { affinityPerHour: 0, affinityCap: 0, trustPerHour: 0, trustCap: 0 },
  },
  negative: {
    affinityEveryHours: 2, affinityPerStep: 0.01, affinityCap: 0,
    trustEveryHours: 4, trustPerStep: 0.005, trustCap: 0,
  },
};

/** 读一个「老格式（perHour/cap）或新格式（affinityPerHour/trustPerHour…）」的恢复规则 */
function recoveryRuleOf(raw, dft) {
  const src = raw && typeof raw === 'object' ? raw : {};
  // 好感：新键优先，老 perHour 兜底
  const aPer = src.affinityPerHour == null ? src.perHour : src.affinityPerHour;
  const aCap = src.affinityCap == null ? src.cap : src.affinityCap;
  const affinityPerHour = clamp(aPer == null ? dft.affinityPerHour : aPer, 0, 100);
  // 信任：没写就取好感的一半（信任回升比好感慢），cap 跟好感一致
  const tPer = src.trustPerHour == null
    ? Math.round(affinityPerHour * 50) / 100
    : src.trustPerHour;
  const tCap = src.trustCap == null ? (aCap == null ? dft.trustCap : aCap) : src.trustCap;
  return {
    affinityPerHour,
    affinityCap: clamp(aCap == null ? dft.affinityCap : aCap, 0, MAX_SCORE),
    trustPerHour: clamp(tPer, 0, 100),
    trustCap: clamp(tCap == null ? dft.trustCap : tCap, 0, MAX_SCORE),
  };
}

function normalizeRecovery(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rules = {};
  for (const key of RELATION_KEYS) {
    rules[key] = recoveryRuleOf(src.rules && src.rules[key], DEFAULT_RECOVERY.rules[key]);
  }
  const neg = src.negative && typeof src.negative === 'object' ? src.negative : {};
  const nd = DEFAULT_RECOVERY.negative;
  const aHours = neg.everyHours == null
    ? (neg.affinityEveryHours == null ? nd.affinityEveryHours : neg.affinityEveryHours)
    : neg.everyHours;
  const aStep = neg.perStep == null
    ? (neg.affinityPerStep == null ? nd.affinityPerStep : neg.affinityPerStep)
    : neg.perStep;
  const aCap = neg.cap == null
    ? (neg.affinityCap == null ? nd.affinityCap : neg.affinityCap)
    : neg.cap;
  return {
    enabled: src.enabled !== false,
    rules,
    negative: {
      // 好感（老键 everyHours/perStep/cap 也认）
      affinityEveryHours: clamp(aHours, 0.01, 24 * 365),
      affinityPerStep: clamp(aStep, 0, 100),
      affinityCap: clamp(aCap, MIN_SCORE, MAX_SCORE),
      // 信任：没写就默认「时间翻倍、步子减半」——信任碎了更难修
      trustEveryHours: clamp(neg.trustEveryHours == null ? Number(aHours) * 2 : neg.trustEveryHours, 0.01, 24 * 365),
      trustPerStep: clamp(neg.trustPerStep == null ? Number(aStep) * 0.5 : neg.trustPerStep, 0, 100),
      trustCap: clamp(neg.trustCap == null ? clamp(aCap, MIN_SCORE, MAX_SCORE) : neg.trustCap, MIN_SCORE, MAX_SCORE),
    },
  };
}

/** 自动打分用的词表：只做「印象加减」，不改变人设底线 */
const POS_AFFINITY_RE = /(谢谢|多谢|感谢|辛苦了|麻烦你了|喜欢你|爱你|想你|抱抱|贴贴|可爱|好看|好听|厉害|真棒|靠谱|牛啊|牛哇|赞|乖|陪你|请你吃|给你买|生日快乐|别太累|早点睡)/g;
const NEG_AFFINITY_RE = /(滚|滚蛋|闭嘴|烦死|烦人|讨厌你|蠢|笨死|垃圾|废物|骗我|忽悠我|放我鸽子|失约|不要你了|把你送人|去死|傻逼|傻比|脑残|智障|恶心|下头|欠揍)/g;
const POS_TRUST_RE = /(答应你|我保证|说到做到|不会骗你|相信我|只告诉你|跟你说实话|坦白说|我错了|对不起|抱歉|我来处理|交给我)/g;
const NEG_TRUST_RE = /(骗你|骗我|撒谎|瞒着你|瞒着我|忽悠|放鸽子|失约|不信你|怀疑你|你懂什么|别问|少管)/g;

/** wechatauto 库读到的 UIA 元素文本 / 库内部前缀，别当成人名（「人物档案和对话不匹配」的根因之一） */
const GARBAGE_NAME_RE = /wechatu|wechatauto|mmui|klicken|den\s*text/i;

/** 是不是「看着就不像人名」的垃圾（UIA 元素文案 / 库内部前缀 / 空串） */
function isGarbageName(name) {
  const s = String(name || '').trim();
  if (!s) return true;
  return GARBAGE_NAME_RE.test(s);
}

function clamp(n, min, max) {
  const v = Number(n);
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

/**
 * 好感 / 信任统一精确到 0.01：每次写入都过一遍，避免浮点误差
 * （0.1 + 0.2 = 0.30000000000000004 这种）越加越脏。
 */
function round2(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round((v + Number.EPSILON) * 100) / 100;
}

/**
 * 负分淡化用 4 位精度：信任默认每 4 小时才 +0.005， round2 会把半步
 * （-9.9975 → -10）直接抹掉，信任就永远冻在原地不动了。
 */
function round4(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round((v + Number.EPSILON) * 10000) / 10000;
}

function trimText(text, max = 120) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * 外号统一成数组：网页表单传的是「顿号分隔的字符串」，接口 / 自动归纳传的是数组，两个都收。
 * 两个方向各存一份：nicknames = 她叫 TA 的外号，myNicknames = TA 叫她的外号。
 */
function normalizeNameList(raw, max = 6) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw == null ? '' : raw).split(/[、,，\s]+/);
  return list.map((x) => trimText(x, 20)).filter(Boolean).slice(0, max);
}

/** 不同关系能记的「小事」条数上限：主人记得多（120 条），其他人 40 条 */
const NOTE_LIMIT_BY_RELATION = { master: 120 };
const NOTE_LIMIT_DEFAULT = 40;
function noteLimitOf(relation) {
  const r = String(relation || '').trim();
  return NOTE_LIMIT_BY_RELATION[r] || NOTE_LIMIT_DEFAULT;
}

function countMatches(text, re) {
  const s = String(text || '');
  if (!s) return 0;
  const m = s.match(re);
  return m ? m.length : 0;
}

/* ---------------- 生日 ---------------- */

/**
 * 生日统一成「MM-DD」（不带年份：大多数人只说月日，说了年份也没地用）。
 *
 * 认这些写法：`3-14`、`3/14`、`3.14`、`03-14`、`3月14日`、`3 月 14 号`、
 * `3月14`。认不出来返回空串（宁可空着，也不要写个歪的进去）。
 */
function normalizeBirthday(value) {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const m = s.match(/^(\d{1,2})\s*[月\-/.．]\s*(\d{1,2})\s*[日号]?$/);
  if (!m) return '';
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (!(month >= 1 && month <= 12)) return '';
  const maxDay = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (!(day >= 1 && day <= maxDay)) return '';
  return `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** 「MM-DD」→「3 月 14 日」（提示词 / 网页展示用） */
function birthdayText(value) {
  const b = normalizeBirthday(value);
  if (!b) return '';
  const [m, d] = b.split('-');
  return `${Number(m)} 月 ${Number(d)} 日`;
}

/** 今天是不是 TA 的生日（month/day 按本地时区） */
function isBirthdayToday(person, at = Date.now()) {
  const b = normalizeBirthday(person && person.birthday);
  if (!b) return false;
  const d = new Date(Number(at) || Date.now());
  const today = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return b === today;
}

/* ---------------- 经常在线时段 ---------------- */

/** 样本太少就不下结论（避免「刚聊两句就给 TA 定性」） */
const MIN_ONLINE_SAMPLES = 8;

/** 24 个小时格的计数，统一成「长度 24 的非负整数数组」 */
function normalizeHourStats(raw) {
  const arr = new Array(24).fill(0);
  if (Array.isArray(raw)) {
    for (let i = 0; i < 24; i += 1) arr[i] = Math.max(0, Math.round(Number(raw[i]) || 0));
    return arr;
  }
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      const h = Number(k);
      if (Number.isInteger(h) && h >= 0 && h < 24) arr[h] = Math.max(0, Math.round(Number(v) || 0));
    }
  }
  return arr;
}

/** 记一条消息落在哪个小时（TA 自己说的话才算） */
function bumpHour(person, at = Date.now()) {
  if (!person) return person;
  if (!Array.isArray(person.hourStats) || person.hourStats.length !== 24) {
    person.hourStats = normalizeHourStats(person.hourStats);
  }
  const h = new Date(Number(at) || Date.now()).getHours();
  person.hourStats[h] = Math.min(1e6, (Number(person.hourStats[h]) || 0) + 1);
  return person;
}

const DAY_PART = (h) => (h < 6 ? '凌晨' : h < 9 ? '早上' : h < 12 ? '上午' : h < 14 ? '中午' : h < 18 ? '下午' : h < 23 ? '晚上' : '深夜');

/**
 * 「TA 一般什么时候在线」——取消息最密的一段连续小时。
 * 样本不够 / 没有数据时返回空字符串（提示词里就不写这行，别瞎猜）。
 */
function onlineHoursText(person) {
  const hs = normalizeHourStats(person && person.hourStats);
  const total = hs.reduce((a, b) => a + b, 0);
  if (total < MIN_ONLINE_SAMPLES) return '';
  const peak = Math.max(...hs);
  if (peak <= 0) return '';
  const thr = Math.max(2, Math.round(peak * 0.34));
  let best = null;
  for (let start = 0; start < 24; start += 1) {
    if (hs[start] < thr) continue;
    let len = 0;
    let sum = 0;
    while (len < 24 && hs[(start + len) % 24] >= thr) {
      sum += hs[(start + len) % 24];
      len += 1;
    }
    const cand = { start, len, sum };
    if (!best || cand.len > best.len || (cand.len === best.len && cand.sum > best.sum)) best = cand;
  }
  if (!best || !best.len) return '';
  const from = best.start;
  const to = (best.start + best.len - 1) % 24;
  const span = `${String(from).padStart(2, '0')}:00-${String(to + 1).padStart(2, '0')}:00`;
  return `${DAY_PART(from)}（${span}）`;
}

/**
 * 现在这个点，TA 大概率在不在线。
 * 返回 null = 样本不够，说不好（调用方不要因此拦发）。
 */
function isOnlineNow(person, at = Date.now()) {
  const hs = normalizeHourStats(person && person.hourStats);
  const total = hs.reduce((a, b) => a + b, 0);
  if (total < MIN_ONLINE_SAMPLES) return null;
  const peak = Math.max(...hs);
  if (peak <= 0) return null;
  const h = new Date(Number(at) || Date.now()).getHours();
  const near = Math.max(hs[(h + 23) % 24], hs[h], hs[(h + 1) % 24]);
  return near >= Math.max(2, Math.round(peak * 0.25));
}

/* ---------------- 外观（性别 / 身高 / 住在哪 / 长什么样子） ---------------- */

const GENDER_ALIAS = {
  男: '男', 男生: '男', 男的: '男', 男性: '男', 男孩: '男', 男娃: '男', male: '男', boy: '男', man: '男',
  女: '女', 女生: '女', 女的: '女', 女性: '女', 女孩: '女', 女娃: '女', female: '女', girl: '女', woman: '女',
};

/**
 * 性别只认「男 / 女」，认不出来就空着。
 * 宁可空着也不要猜错——写错性别比不写更糟。
 */
function normalizeGender(value) {
  const s = String(value == null ? '' : value).replace(/\s+/g, '').trim();
  if (!s) return '';
  return GENDER_ALIAS[s] || GENDER_ALIAS[s.toLowerCase()] || '';
}

const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/**
 * 身高统一成厘米整数；80~250 之外一律当没写（返回 0）。
 *
 * 认这些说法：`175`、`175cm`、`175厘米`、`1.75m`、`1.75米`、`1米75`、`一米七五`、`一米七`、`两米`。
 */
function normalizeHeight(value) {
  const s = String(value == null ? '' : value).replace(/\s+/g, '').trim().toLowerCase();
  if (!s) return 0;
  const cm = (n) => {
    const v = Math.round(Number(n));
    return Number.isFinite(v) && v >= 80 && v <= 250 ? v : 0;
  };
  // 1.75m / 1.75米 / 1.75公尺
  let m = s.match(/^(\d(?:\.\d{1,2})?)(?:m|米|公尺)$/);
  if (m) return cm(Number(m[1]) * 100);
  // 1米75 / 1米7
  m = s.match(/^(\d)\s*米\s*(\d{1,2})$/);
  if (m) return cm(Number(m[1]) * 100 + Number(m[2]));
  // 175cm / 175厘米 / 175公分 / 175
  m = s.match(/^(\d{2,3})\s*(?:cm|厘米|公分)?$/);
  if (m) return cm(Number(m[1]));
  // 一米七五 / 一米七 / 两米
  m = s.match(/^([零一二两三四五六七八九])米([零一二两三四五六七八九]?)([零一二两三四五六七八九]?)$/);
  if (m) {
    const meter = CN_DIGIT[m[1]] || 0;
    if (!meter) return 0;
    const jiao = m[2] ? CN_DIGIT[m[2]] : 0;
    const fen = m[3] ? CN_DIGIT[m[3]] : 0;
    return cm(meter * 100 + jiao * 10 + fen);
  }
  return 0;
}

/** 住在哪里：去掉「住在/家在/在」这种前缀，只留地名（≤60 字，支持完整住址） */
function normalizePlace(value) {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const cut = s
    .replace(/^(我|他|她|TA|ta)?(现在)?(住在|家住在|家住|家在|在)/, '')
    .replace(/(这边|那边|这里|那里|附近|工作|上班|上学|读书)$/, '')
    .trim();
  return trimText(cut || s, 60);
}

/** 「长什么样子」：一句话，照片里看到的、自己说的都往这儿放 */
const LOOK_MAX = 300;
/** 外观的分隔符：一句一条，合并/剔除都按它切 */
const LOOK_SEP = '；';
function normalizeLook(value) {
  return trimText(value, LOOK_MAX);
}

/** 头像文件名：只允许 \w.- 且带图片扩展名，挡住路径穿越 */
function normalizeAvatarFile(value) {
  const s = String(value == null ? '' : value).trim();
  return /^[\w-]{1,80}\.(png|jpg|jpeg|webp)$/i.test(s) ? s : '';
}

/** 结构化长相分析：视觉模型给的要点，限制条数与长度，避免长提示词塞爆档案 */
function normalizeLookAnalysis(value) {
  if (Array.isArray(value)) {
    return value
      .map((x) => trimText(typeof x === 'string' ? x : (x && x.text) || '', 40))
      .filter(Boolean)
      .slice(0, 12);
  }
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}：${trimText(String(v), 30)}`)
      .slice(0, 12);
  }
  return [];
}

/* ---------------- 2026-11-29 人与人关系连线 ---------------- */
// 关系图的主语是「人和人」：Rttttttttte 和 <已脱敏-姓名> 是朋友、初中认识。
// 一条边存 {id, a, b, type, since, how, note, at}：a/b 是档案 id（有序但语义无向，
// 内部统一字典序存，保证 A→B 和 B→A 是同一条边）。
const EDGE_TYPES = ['朋友', '同学', '同事', '家人', '恋人', '前任', '室友', '邻居', '对手', '陌生人', '其他'];
function edgeIdOf(a, b) {
  const x = String(a || ''), y = String(b || '');
  return [x, y].sort().join('::');
}
function normalizeEdge(value) {
  if (!value || typeof value !== 'object') return null;
  const a = trimText(String(value.a || value.personA || ''), 120);
  const b = trimText(String(value.b || value.personB || ''), 120);
  if (!a || !b || a === b) return null;
  const rawType = trimText(String(value.type || ''), 16);
  const type = EDGE_TYPES.includes(rawType) ? rawType : (rawType ? rawType.slice(0, 16) : '其他');
  return {
    id: edgeIdOf(a, b),
    a, b, type,
    since: trimText(String(value.since || ''), 40),          // 「初中」「2023年」「大学室友」——什么时候认识
    how: trimText(String(value.how || ''), 120),             // 怎么认识的
    note: trimText(String(value.note || ''), 160),           // 连线详情页的自由备注
    at: Number(value.at) || Date.now(),
  };
}

/**
 * 两条档案小事是不是讲的同一件事。
 *
 * 只判「互相包含」不够：模型每次归纳都换个说法，
 * 「聊天常连发各种表情包」「爱用连发流泪表情刷屏」「连发爱心和流泪表情刷屏」
 * 在字符串上互不包含，实际上是同一个特点。十二条小事里五条在说表情包，
 * 真正的新内容就被挤掉了（真实档案里就是这样）。
 *
 * 三层判断，从严到松：
 *   ① 去标点后相等，或互相包含（老规矩）；
 *   ② 2-gram 重合度过半；
 *   ③ 落在同一个话题上（表情包 / 背诗 / 打游戏…）并且有 2 个字以上重合。
 * 第 ③ 条要同时满足「同话题」和「有字面重合」，是为了不把
 * 「养了只猫」和「猫叫小白」这种同话题但实际上是两件事的条目并掉。
 */
const NOTE_THEMES = [
  { key: '表情', re: /表情包|表情|贴图|emoji/i },
  { key: '背诗', re: /背诗|古诗|诗句|诗人|诗句/i },
  { key: '游戏', re: /射击|对枪|上分|打游戏|开黑|游戏/i },
  { key: '哭', re: /流泪|哭|掉眼泪/ },
  { key: '吃', re: /奶茶|咖啡|夜宵|好吃|吃饭|零食/ },
];
function noteThemes(text) {
  const s = String(text || '');
  return NOTE_THEMES.filter((t) => t.re.test(s)).map((t) => t.key);
}

/** 2-gram Jaccard：两条小事的整体用词重合度 */
function noteJaccard(x, y) {
  const grams = (s) => {
    const out = new Set();
    for (let i = 0; i + 1 < s.length; i += 1) out.add(s.slice(i, i + 2));
    return out;
  };
  const gx = grams(String(x || ''));
  const gy = grams(String(y || ''));
  if (!gx.size || !gy.size) return 0;
  let shared = 0;
  for (const g of gx) if (gy.has(g)) shared += 1;
  const union = gx.size + gy.size - shared;
  return union > 0 ? shared / union : 0;
}

/**
 * 两条档案小事是不是讲的同一件事（判据的最终版）。
 *
 * 老版只要 2-gram 重合度过半、或者「同话题且有两个字重合」就算同一件事，
 * 实测太松：真实档案里 137 条小事一跑就砍掉 29 条，其中
 * 「喜欢猫 / 喜欢狗」「杭州 / 成都」「考研 / 考公」「打游戏凶 / 菜」全被并了——
 * 一字之差的两件事被当成重复，真实信息直接蒸发了。
 *
 * 现在的判据全部基于「去掉标记、套话、日期括号、方向词之后的核」：
 *   ① 一条是另一条的扩写（互相包含且长度差 ≤ 8）——「爬山」和「爬山（11 月 10 日 至 11 月 13 日）」
 *   ② 有 10 个字以上连续一模一样
 *   ③ 8 个字一样、整体用词也像（Jaccard ≥ 0.45）
 *   ④ 同话题（表情包 / 背诗 / 游戏 / 哭 / 吃）且连续 6 字一样整体也像，或连续 5 字一样、
 *      Jaccard ≥ 0.5（「爱连发流泪表情刷屏」和「连发爱心和流泪表情刷屏」）
 *   ⑤ 短句反复说同一句话：连续 5 字一样且 Jaccard ≥ 0.7
 * 四条反例（喜欢猫狗 / 杭州成都 / 考研考公 / 凶菜）在新的判据下一条都不会被并，
 * 同时「钟山陵爬山」「眭儒恩自称改回」「说过多次收到」这些真重复能并上。
 */
function notesTooSimilar(a, b) {
  const x = noteCore(a);
  const y = noteCore(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const short = Math.min(x.length, y.length);
  const long = Math.max(x.length, y.length);
  // 「怕黑」这种两字小事：只有原话一模一样才算重复，别再靠字面重合去猜
  if (short < 3) return false;
  const l = longestCommonRun(x, y);
  const j = noteJaccard(x, y);
  const contains = x.includes(y) || y.includes(x);
  if (contains) {
    // 一条把另一条整段包住：「在钟山陵爬山」⊂「去钟山陵爬山，边爬边消息还不肯停」，
    // 说的就是同一件事。但「喜欢猫」⊂「我不喜欢猫」意思正好相反，
    // 所以只拦「否定词就贴在共同那段前面」的情况（差得远的是在补充别的细节）。
    const shortStr = x.length <= y.length ? x : y;
    const longStr = x.length <= y.length ? y : x;
    const at = longStr.indexOf(shortStr);
    const near = at >= 0 ? longStr.slice(Math.max(0, at - 2), at) : '';
    const flips = /[不没别]|讨厌|拒绝/.test(near) !== /[不没别]|讨厌|拒绝/.test(shortStr);
    if (!flips && long - short <= 12) return true;
  }
  if (l >= 10) return true;
  if (l >= 8 && j >= 0.45) return true;
  const ta = noteThemes(a);
  const tb = noteThemes(b);
  const sameTheme = ta.some((k) => tb.includes(k));
  if (sameTheme && l >= 6 && j >= 0.3) return true;
  if (sameTheme && l >= 5 && j >= 0.5) return true;
  if (l >= 5 && j >= 0.7) return true;
  return false;
}

/** 最长公共子串长度（只用来判「说的是不是同一件事」，不做别的） */
function longestCommonRun(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (!x || !y) return 0;
  let best = 0;
  const prev = new Array(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i += 1) {
    let diag = 0;
    for (let j = 1; j <= y.length; j += 1) {
      const tmp = prev[j];
      prev[j] = x[i - 1] === y[j - 1] ? diag + 1 : 0;
      if (prev[j] > best) best = prev[j];
      diag = tmp;
    }
  }
  return best;
}

/** 小事前面的类别标记、「TA 提到：」这类套话，比较前先去掉 */
function noteBare(text) {
  let s = String(text || '');
  // 「【小事】【事迹】…」这种连着两个标记的也要剥干净
  for (let i = 0; i < 3; i += 1) {
    const next = s.replace(/^【(大事|小事|玩笑|事迹|梗|糗事)】/, '');
    if (next === s) break;
    s = next;
  }
  return s
    .replace(/^(TA ?提到|提到)[：:]\s*/, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

/**
 * 小事里那些「哪天到哪天」的日期尾巴（归档行程时自动拼上去的）。
 * 「去钟山陵爬山，边爬边回消息」和「在钟山陵爬山（11 月 10 日 至 11 月 13 日）」
 * 说的是同一件事，可字符串上差了一大截，老规则判不出来。
 */
const NOTE_DATE_RANGE_RE = /[（(][^）)]*(?:\d+\s*月\s*\d+\s*日|今天|昨天|前天|上周|这周)[^）)]*[）)]/g;

/**
 * 一条小事「到底在说什么」：去掉标记、套话、日期括号、标点，
 * 再去掉开头的「去 / 在 / 到 / 又 / 还」这类方向词。
 * 只用来判重，不写进档案。
 */
function noteCore(text) {
  const s = String(text || '').replace(NOTE_DATE_RANGE_RE, '');
  return noteBare(s).replace(/^(?:去|到|在|正在|又|还|再)+/, '');
}

/**
 * 这条小事是不是「已经记过了」。
 *
 * 归档用的严格版：把「TA 提到：」这类套话去掉之后，
 *   ① 一条包含另一条（≥2 字），或者
 *   ② 有 5 个字以上的连续重合（「辰山植物园」「等家长来收手机」这种具体内容）
 * 才算同一件事。这样「明天要考试」和「明天要体检」不会被误并（只重合「明天要」）。
 */
function noteAlreadyKnown(person, text) {
  const notes = Array.isArray(person && person.notes) ? person.notes : [];
  const t = noteBare(text);
  if (!t) return false;
  return notes.some((n) => {
    if (notesTooSimilar(n, text)) return true;
    const x = noteBare(n);
    if (!x) return false;
    if (x === t) return true;
    if (x.length >= 2 && (x.includes(t) || t.includes(x))) return true;
    return longestCommonRun(x, t) >= 5;
  });
}

/**
 * 往档案里塞一条小事，满了丢**最老**的那条。
 *
 * 以前的写法是 push 完再 slice(0, limit)：小事已经攒满（主人 120 条）时，
 * 刚记下的那条会被自己切掉 —— 表现就是「刚发生的事她转头就忘了」，
 * 而半年前的旧条目一直占着位置。现在统一走这里：先判断重复，再插，
 * 插入之后才截断，新条目永远留得住。
 *
 * @param {object} person
 * @param {string} text  已经带好【大事】/【小事】/【玩笑】标记的整条
 * @param {{front?:boolean, strict?:boolean}} [opts]
 *   front  = 插到最前面（刚发生 / 刚归档的优先读到）
 *   strict = 用「同一件事」的严格判定（归档套话用它，省得同一件事记三遍）
 */
function pushNote(person, text, { front = false, strict = false } = {}) {
  if (!person) return false;
  const t = trimText(text, 80);
  if (!t) return false;
  const notes = Array.isArray(person.notes) ? person.notes.slice() : [];
  if (strict ? noteAlreadyKnown(person, t) : notes.some((n) => notesTooSimilar(n, t))) return false;
  if (front) notes.unshift(t); else notes.push(t);
  const limit = noteLimitOf(person.relation);

  // 【2026-11-22 用户报「重要的事今早就遗忘」】
  // 以前这里一律 slice(0, limit)：档案满了以后追加到末尾的新条目会被直接切掉 ——
  // 而 applyInsight（自动归纳）走的正是 front=false 这条路，
  // 于是「档案已满」= 「新归纳出来的事永远写不进去」，越重要越进不来。
  // 现在满了以后按可惜程度淘汰：先丢最旧的【玩笑】，再丢最旧的【小事】，
  // 【大事】一条都不丢；要写进来的又是【大事】时，宁可删掉两条旧的给它腾位置。
  if (notes.length > limit) {
    const isBig = (x) => String(x || '').startsWith('【大事】');
    const isJoke = (x) => String(x || '').startsWith('【玩笑】');
    // 刚插进来的这一条绝对不淘汰。用「值」而不是「下标」来标记它，
    // 因为下面一边删一边下标就在变（踩过一次：按固定下标跳过，删前面几条后就删错对象了）。
    const keepText = t;
    let overflow = notes.length - limit;
    // 淘汰顺序：玩笑（越老越先丢）→ 非大事（越老越先丢）→ 实在不行才动大事
    for (const match of [isJoke, (x) => !isBig(x), () => true]) {
      for (let i = 0; i < notes.length && overflow > 0; i += 1) {
        if (notes[i] === keepText) continue;
        if (!match(notes[i])) continue;
        notes.splice(i, 1);
        overflow -= 1;
        i -= 1;
      }
    }
    if (notes.length > limit) notes.length = limit;
  }
  person.notes = notes;
  return true;
}

/** 「你对 TA 的看法」最多留几版全文（给下一次归纳当上下文，不写进提示词正文） */
const OPINION_HISTORY_MAX = 3;

/**
 * 旧看法降级成一条小事。
 *
 * 用户的要求：看法一个月重写一次，「每次想一次，替换后写为小事」——
 * 换掉的那一版不能凭空消失，要变成一条【小事】留在记忆里，
 * 这样新看法是在前几个月的观察上接着长出来的，而不是把过去一笔抹掉。
 *
 * 两个地方都留：
 *   ① notes 里一条【小事】（档案页 / 提示词能直接读到，是「她记得的旧印象」）；
 *   ② opinionHistory 里留全文（笔记上限 80 字，长一点的看法会被截断，
 *     而下一版要「接着上个月写」，必须有完整原文可读）。
 * 同一条只留一次（连着重写也不会堆一堆）。
 */
function demoteOpinion(person) {
  if (!person) return false;
  const old = trimText(person.opinion, 220);
  if (!old) return false;
  const at = Number(person.opinionAt) || 0;
  const hist = Array.isArray(person.opinionHistory) ? person.opinionHistory.slice() : [];
  if (!hist.some((x) => String((x && x.text) || x) === old)) {
    hist.unshift({ text: old, at });
    person.opinionHistory = hist.slice(0, OPINION_HISTORY_MAX);
  }
  const when = at ? `${mdText(at)}那阵子觉得：` : '上次觉得：';
  return pushNote(person, `【小事】${when}${old}`, { front: true });
}

/**
 * 外观是「只补充、不全改」的字段。
 *
 * 以前 upsert / applyInsight 都是整串替换：一张糊照片的描述、或者模型一次模糊的概括，
 * 就能把之前记下的「短头发、戴黑框眼镜」整段抹掉。现在新看到的一点只往后追加，
 * 已经在描述里的不重复记。
 *
 * 返回合并后的整串（调用方拿它去 upsert），不做整段覆盖。
 */
function mergeLook(existing, incoming) {
  const base = normalizeLook(existing);
  const add = normalizeLook(incoming);
  if (!add) return base;
  if (!base) return add;
  if (base.includes(add) || add.includes(base)) {
    // 旧的已经盖住新的（或反过来）→ 留信息更全的那一条，不产生重复
    return add.length > base.length ? add : base;
  }
  const parts = base.split(LOOK_SEP).map((x) => x.trim()).filter(Boolean);
  for (const piece of add.split(LOOK_SEP).map((x) => x.trim()).filter(Boolean)) {
    if (!parts.some((x) => x.includes(piece) || piece.includes(x))) parts.push(piece);
  }
  return trimText(parts.join(LOOK_SEP), LOOK_MAX);
}

/**
 * 从外观描述里剔除一段（照片认错了人时用）。
 * 例如小A发了小B的照片，先记到了小A名下，后面说清是「小B」就把这段从小A那儿拿走。
 */
function removeLook(existing, fragment) {
  const base = normalizeLook(existing);
  const drop = normalizeLook(fragment);
  if (!base || !drop) return base;
  if (base === drop) return '';
  const parts = base.split(LOOK_SEP).map((x) => x.trim()).filter(Boolean);
  const kept = parts.filter((piece) => !(piece === drop || piece.includes(drop) || drop.includes(piece)));
  if (kept.length === parts.length) return base;
  return trimText(kept.join(LOOK_SEP), LOOK_MAX);
}

/**
 * 把外观拼成一句人话（提示词 / 档案页共用一个口径）。
 * 什么都没有就返回空串，调用方别写这行。
 */
function lookText(person) {
  if (!person) return '';
  const bits = [];
  if (person.gender) bits.push(person.gender);
  if (person.height) bits.push(`${person.height}cm`);
  if (person.appearance) bits.push(person.appearance);
  const look = bits.join('，');
  const where = person.location ? `住在${person.location}` : '';
  if (look && where) return `${look}；${where}`;
  return look || where;
}

/**
 * 该不该主动问问 TA 长什么样。
 *
 * 用户要的：「好感度抵达一定值时私聊问 TA 长什么样子」。
 * 但真人不会突然来一句「你长什么样」——那太像查户口。所以这里是**许可**不是指令：
 * 返回 true 时提示词里会出现一句「你还没见过 TA 的样子，合适的话可以顺口问一句」，
 * 由模型自己决定接不接、怎么接（可能就这一轮不提）。
 *
 * 三道闸：
 *   ① 关系到位才问（好感 >= ASK_LOOK_AFFINITY 且 信任 >= ASK_LOOK_TRUST）；
 *      陌生人一上来就问长相很吓人，所以门槛设在「亲近」那条线附近。
 *   ② 已经知道长相（appearance/gender/height 有任一）就不问，别重复问。
 *   ③ 问过一次就隔 ASK_LOOK_GAP_DAYS 天才再提（问过没答也不追问）。
 */
const ASK_LOOK_AFFINITY = 45;
const ASK_LOOK_TRUST = 35;
const ASK_LOOK_GAP_DAYS = 21;

function shouldAskLook(person, at = Date.now()) {
  if (!person) return false;
  const a = Number(person.affinity) || 0;
  const t = Number(person.trust) || 0;
  if (a < ASK_LOOK_AFFINITY || t < ASK_LOOK_TRUST) return false;
  // 已经知道长什么样了：别再问
  if (person.appearance || person.gender || person.height) return false;
  const last = Number(person.lookAskedAt) || 0;
  if (!last) return true;
  return Number(at) - last >= ASK_LOOK_GAP_DAYS * 86400000;
}

/* ---------------- 「TA 在干什么」+ 地点定时 ---------------- */

/** 行程默认记几天：说得出天数就按天数，说不出就默认 3 天，到点自动归档成小事 */
const ACTIVITY_DEFAULT_DAYS = 3;
const ACTIVITY_MAX_DAYS = 90;
/** 行程有效期上限（毫秒），防止模型给出离谱的长期值 */
const ACTIVITY_MAX_MS = ACTIVITY_MAX_DAYS * 86400000;

/**
 * 在干什么：一句话（≤80 字），如「在南京玩」「在成都出差」。
 *
 * 这里还要把模型/识别带出来的「废话尾巴」剪掉：像
 *   「在钟山陵爬山（说是''陵‧或‘凌’）」
 * 这种把语音转写时的含糊字、括号里的自我纠正、引号里的猜测都带进来的，
 * 只留主干「在钟山陵爬山」，否则档案页和提示词里会一直挂着一串脏字。
 */
function normalizeActivity(value) {
  let s = trimText(value, 80);
  if (!s) return '';
  // 1) 去掉成对的括号 / 引号里的补充说明（「（说是…）」「【…】」「〈…〉」）
  s = s.replace(/[（(【\[〈《][^）)】\]〉》]*[）)】\]〉》]/g, '');
  // 2) 去掉单独的引号包裹（'…' ‘…’ "…" “…” 「…」）
  s = s.replace(/[''‘’""“”「」『』]/g, '');
  // 3) 去掉「说是 / 好像是 / 叫什么来着 / 我忘了」这类含糊尾巴
  s = s.replace(/(?:说是|好像是|叫啥来着|叫什么来着|记不清(?:了)?|我忘了|忘了|大概是|大概是吧)+\s*/g, '');
  // 4) 去掉残留的「或/或者/还是」后面那个仅供猜测的片段（「陵‧或凌」→「陵」）
  s = s.replace(/[或/·](?:[或\/·]|[^\s，,。；;]{1,4})$/u, '');
  // 5) 收尾标点、多余空白
  s = s.replace(/[\s，,、；;：:·．.]+$/g, '').replace(/\s+/g, ' ').trim();
  return s.slice(0, 80);
}

/* ---------------- 「TA 现在在干什么」写不写 / 记多久 ----------------
 *
 * 用户的原话：「优化档案 ta 正在干什么——不要随便就写了，要切合实际内容和时间」，
 * 点名的是主人档案里那句「在帮帮你」被挂了三天的荒唐。
 * 真实档案里出现过的问题（data/profiles.json 实测）：
 *   - 「在帮帮你」            → 根本不是一个事件，是半句话；
 *   - 「下周三要去辰山植物园」→ 这是**计划**，不是「现在在干什么」；
 *   - 「刚下课」              → 一次性动作，却被写进了 3 天有效期，
 *                              三天之后她还以为对方在上课；
 *   - 「等家长来收手机…」     → 长期状态，按「行程 3 天」记同样是错的。
 *
 * 这个函数只回答两件事：**能不能写**、**该记多久**。
 * 文本清理仍然交给 normalizeActivity（它被 tests/activity.test.js 逐条断言，不能动）。
 */

/** 一次性动作（刚下课 / 正在洗澡）最多记这么久：过了就不是「在干什么」了 */
const ACTIVITY_MOMENT_HOURS = 4;

/** 未来计划：说的是「接下来要去」，不是「现在在做什么」 */
const ACTIVITY_FUTURE_RE = /(明天|后天|大后天|下周|下个?月|下下个|明年|待会|待会儿|等下|一会儿|一会|马上要|回头|改天|以后|将来|准备要|打算要|计划要|想去了?|要去了?|会去|准备去|打算去|计划去|周末要)/;

/** 一次性动作的时点词 */
const ACTIVITY_MOMENT_RE = /(刚|刚刚|刚才|才刚|正在|此刻|这会儿|现在就在)/;

/** 本身就「做完就过去」的动作：在洗澡 / 在吃饭 / 在路上 —— 记 4 小时就够 */
const ACTIVITY_SHORT_ACTION_RE = /^(?:在|正在|刚刚在|刚在)?(洗澡|洗头|吃饭|吃早饭|吃午饭|吃晚饭|吃夜宵|上课|下课|开会|跑步|睡觉|午睡|躺着|休息|看书|写作业|做作业|写论文|打游戏|上班|下班|路上|开车|骑车|买饭|做饭|洗碗|刷牙|洗脸|上厕所|等车|排队|加班中|摸鱼)$/;

/** 明显是「行程 / 事件」的词：有这些就算长期一点的活动 */
const ACTIVITY_TRIP_RE = /(出差|旅游|旅行|玩|探亲|回家|老家|比赛|实习|军训|露营|爬山|度假|参加|集训|出差中|打比赛|看展|演唱会|漫展|开学|放假|考试周)/;

/** 「这几天 / 最近 / 这段时间」这种说法：对方自己说了是一段时间，就别按「一天里的事」算 */
const ACTIVITY_LONGISH_RE = /(这几天|这两天|这些天|这一段|这段时间|最近|近期|一直在|连着几[天日])/;

/**
 * 动作动词：看得出「这会儿在做什么」的字。
 * 「在南京」这种只有地点的，是「人在哪儿」的一段行程；「在图书馆看书」有动词，
 * 是这一阵子在做的事——两者该记的时长不一样，就靠这里分。
 *
 * 单字要挑得准：「上」「下」「做」「打」「走」「坐」「玩」这类会跟地名撞
 * （「在上海」会被「上」骗过去，判成只记 8 小时），所以只留真正有动作含义的。
 */
const ACTIVITY_VERB_RE = /(看|读|写|吃|喝|睡|躺|跑|逛|聊|画|练|学|背|刷|赶|加|洗|买|卖|等|排|陪|修|装|搬|拍|唱|跳|游|骑|忙|准备|休息|工作|开会)/;

/**
 * 既没说几天、也不是出差旅行这类行程时的默认窗口（小时）。
 *
 * 用户点名的那句「不要随便就写，要切合实际内容时间」：像「在图书馆看书」
 * 「在写代码」这种，本来就是一天里的一阵子，记 8 小时就够了；以前统统按
 * 「行程 3 天」记，档案上会从周一挂到周四，看着就假。
 */
const ACTIVITY_SITUATION_HOURS = 8;

/**
 * 判断一条 activity 值该不该写进档案、该记多久。
 *
 * @param {string} value 模型/正则抽出来的「在干什么」
 * @param {{days?:number}} [opts] 调用方已经算出来的天数（profiler 的 activityDays）
 * @returns {{ok:boolean,kind:string,text:string,days:number,hours:number,because:string}}
 */
function judgeActivity(value, opts = {}) {
  const text = normalizeActivity(value);
  if (!text) return { ok: false, kind: 'empty', text: '', days: 0, hours: 0, because: '空' };

  // ① 未来计划：能记成「TA 说过要去哪」，但不能挂在「正在忙」这一行上
  if (ACTIVITY_FUTURE_RE.test(text)) {
    return { ok: false, kind: 'future', text, days: 0, hours: 0, because: '这是接下来的计划，不是现在在干什么' };
  }

  // ② 半句话：带「你/我」又短得没法当成一件事（「在帮帮你」就是这种）
  if (text.length <= 6 && /[你我]/.test(text)) {
    return { ok: false, kind: 'vague', text, days: 0, hours: 0, because: '看着不像一件事' };
  }

  const daysGiven = Number(opts.days);
  const explicitMoment = Number.isFinite(daysGiven) && daysGiven <= 0;
  const wantDays = Number.isFinite(daysGiven) && daysGiven > 0 ? daysGiven : ACTIVITY_DEFAULT_DAYS;

  // ③ 一次性动作：允许写，但只记几个小时，别让「刚下课」挂三天
  const isMoment = explicitMoment
    || ACTIVITY_MOMENT_RE.test(text)
    || ACTIVITY_SHORT_ACTION_RE.test(text);
  if (isMoment) {
    const hours = ACTIVITY_MOMENT_HOURS;
    return {
      ok: true,
      kind: 'moment',
      text,
      days: Math.min(wantDays, hours / 24),
      hours,
      because: '一次性动作，只记几个小时',
    };
  }

  // ④ 长期状态写成一句长话（「等家长来收手机，期末考好了才能拿回来」）：
  //    这不是「这几天在干什么」，是这个人此刻的处境，记进 notes 比挂在行程上对。
  if (text.length >= 12 && !ACTIVITY_TRIP_RE.test(text)) {
    return { ok: false, kind: 'status', text, days: 0, hours: 0, because: '这更像长期状态，不是行程' };
  }

  // ⑤ 有明确天数的行程（出差/旅行/回老家）
  if (Number.isFinite(daysGiven) && daysGiven > 0) {
    return {
      ok: true,
      kind: 'trip',
      text,
      days: clamp(wantDays, 1, ACTIVITY_MAX_DAYS),
      hours: 0,
      because: '',
    };
  }

  // ⑥ 没给天数、也不是出差旅行：如果看得出具体动作（在图书馆看书 / 在写代码 /
  //    在陪客户吃饭），这是「这一阵子在做什么」，记 8 小时；
  //    只有地点没有动作的（「在南京」）仍然是行程。
  //    这一条就是为了治「档案上从周一挂到周四」——用户原话「不要随便就写，
  //    要切合实际内容时间」。
  if (ACTIVITY_TRIP_RE.test(text) || ACTIVITY_LONGISH_RE.test(text) || !ACTIVITY_VERB_RE.test(text)) {
    return {
      ok: true,
      kind: 'trip',
      text,
      days: clamp(wantDays, 1, ACTIVITY_MAX_DAYS),
      hours: 0,
      because: '',
    };
  }
  const hours = ACTIVITY_SITUATION_HOURS;
  return {
    ok: true,
    kind: 'moment',
    text,
    days: Math.min(wantDays, hours / 24),
    hours,
    because: '说的是这会儿在做什么，只记几个小时',
  };
}

/** 行程默认记多久（毫秒）；没给截止时间就按默认 3 天算 */
function activityDefaultUntil(start, days = ACTIVITY_DEFAULT_DAYS) {
  const s = Number(start) || Date.now();
  const d = clamp(days == null ? ACTIVITY_DEFAULT_DAYS : days, 1, ACTIVITY_MAX_DAYS);
  return s + Math.round(d) * 86400000;
}

/** 时间戳 → 「M 月 D 日」（起始 / 截止时间共用一个口径） */
function mdText(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

/**
 * 把「TA 在干什么 + 起始时间 + 到哪天」拼成一句人话（提示词 / 档案页共用一个口径）。
 * 过了 activityUntil 就当没这回事（返回 null），免得一直围着旧地点聊。
 * 返回 { text, until, start }；没有或过期返回 null。
 */
function activityText(person, at = Date.now()) {
  if (!person || !person.activity) return null;
  const where = String(person.activity || '').trim();
  if (!where) return null;
  const start = Number(person.activityStart) || 0;
  // 没设截止时间的老记录：按默认 3 天算，从起始时间（没有就从现在）起算，到点一样会归档成小事
  const until = Number(person.activityUntil) || activityDefaultUntil(start || Number(at) || Date.now());
  if (Number(at) > until) return null;
  let text = where;
  if (start && until) text = `${where}（${mdText(start)} 起，到 ${mdText(until)}）`;
  else if (until) text = `${where}（到 ${mdText(until)}）`;
  else if (start) text = `${where}（${mdText(start)} 起）`;
  return { text, until, start };
}

/**
 * 把一条「TA 在干什么」写进档案 —— 唯一的写入入口。
 *
 * 用户的原话：「不要随便就写了，要切合实际内容和时间」。所以这里不是
 * 「填什么写什么」，而是先过 judgeActivity：
 *   - 现在正在做的事 / 有期限的行程 → 写进 activity（一次性动作只记几小时）；
 *   - 未来计划（「下周三要去植物园」）→ **不写进行程**，降级成一条【小事】；
 *      写了的话她会以为自己今天就该在植物园；
 *   - 长期状态（「等家长来收手机」）→ 同上，进 notes 才是它该待的地方；
 *   - 半句话（「在帮帮你」）→ 直接丢，记下来只会一直误导她。
 *
 * @param {object} person
 * @param {string} value 模型 / 旁听 / 表单给的原文
 * @param {{days?:number,start?:number,until?:number,at?:number,note?:boolean}} [opts]
 *   days  = 天数（0 = 一次性动作）；start/until = 调用方算好的时间戳（毫秒）；
 *   note  = 计划/长期状态要不要留一条【小事】（默认留，别把信息丢了）
 * @returns {{written:boolean, kind:string, text:string, until:number, because:string}}
 */
function applyActivity(person, value, opts = {}) {
  const out = { written: false, kind: 'empty', text: '', until: 0, because: '' };
  if (!person) return out;
  const clean = normalizeActivity(value);
  if (!clean) return out;
  const now = Number(opts.at) || Date.now();
  const verdict = judgeActivity(clean, { days: opts.days });
  out.kind = verdict.kind;
  out.text = verdict.text;
  out.because = verdict.because || '';
  if (!verdict.ok) {
    if (opts.note !== false && (verdict.kind === 'future' || verdict.kind === 'status')) {
      pushNote(person, `【小事】TA 提到：${verdict.text}`, { front: true, strict: true });
    }
    return out;
  }
  const start = Number(opts.start) || now;
  // 一次性动作：截止时间不能被外面传进来的「3 天后」盖掉
  const capHours = verdict.kind === 'moment' ? verdict.hours : 0;
  const hardCap = capHours ? start + capHours * 3600000 : start + ACTIVITY_MAX_MS;
  const want = Number(opts.until) > 0
    ? Number(opts.until)
    : (capHours ? hardCap : activityDefaultUntil(start, verdict.days));
  person.activity = verdict.text;
  person.activityStart = start;
  person.activityUntil = Math.min(want, hardCap);
  out.written = true;
  out.until = person.activityUntil;
  return out;
}

/** 过期行程归档成小事的文案（settleActivity / 启动清理共用一份口径） */
function activityNoteText(where, start, until) {
  if (start && until) return `【小事】${where}（${mdText(start)} 至 ${mdText(until)}）`;
  if (until) return `【小事】${where}（到 ${mdText(until)}）`;
  return `【小事】${where}`;
}

/* ---------------- 「下次见到 TA 可以说些什么」/「你对 TA 的看法」的更新节奏 ---------------- */

/**
 * 本地自然日的 key（YYYY-M-D）。
 * 档案简写（现在的语义是「下次见到 TA 可以说些什么」）**一天只写一次**：
 * 聊两句就把这句话刷掉的话，它就不再是「下次见面用的那句话」了。
 */
function dayKeyOf(ts) {
  const d = new Date(Number(ts) || 0);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** 「你对 TA 的看法」是长期判断：默认一个月（30 天）才重写一次 */
const OPINION_REFRESH_DAYS = 30;

/**
 * 「下次见到 TA 可以说些什么」多久能重写一次。
 *
 * 2026-11-14 改：原来是「跨自然日才能重写」，一天里聊得再多也只写一次。
 * 用户要求「每一轮对话后就总结」——这条本来就是「下次见面开口说什么」，
 * 它应该跟着最近这几句走，而不是跟着日历走。
 * 现在默认 0 分钟 = 每次归纳都能重写（归纳本身已经被「安静 X 分钟」节流过了，
 * 不会每说一句就烧一次模型）；想更省 token 就把 profile.taglineRefreshMinutes 调大。
 */
const TAGLINE_REFRESH_MINUTES = 0;

/** 现在能不能重写「下次见到 TA 可以说些什么」（默认每轮都能；从没写过也行） */
function canRefreshTagline(person, at = Date.now(), minMinutes = TAGLINE_REFRESH_MINUTES) {
  if (!person) return true;
  const last = Number(person.taglineAt) || 0;
  if (!last) return true;
  const gap = Math.max(0, Number(minMinutes) || 0) * 60000;
  if (!gap) return true;
  return Number(at) - last >= gap;
}

/** 现在能不能重写「你对 TA 的看法」（距上次满一个月才行；从没写过也行） */
function canRefreshOpinion(person, at = Date.now(), days = OPINION_REFRESH_DAYS) {
  if (!person) return true;
  const last = Number(person.opinionAt) || 0;
  if (!last) return true;
  const span = Math.max(1, Number(days) || OPINION_REFRESH_DAYS) * 86400000;
  return Number(at) - last >= span;
}

/** 分数 → 一句话描述（提示词用，不给模型看数字）。档位按 0.01 精度铺开，比旧版更细。 */
function scoreWord(score, kind = 'affinity') {
  const n = clamp(score, MIN_SCORE, MAX_SCORE);
  if (kind === 'trust') {
    if (n >= 90) return '完全信任，什么都能说';
    if (n >= 75) return '几乎完全信任';
    if (n >= 55) return '挺信任的，愿意交底';
    if (n >= 35) return '比较信任，会说真心话';
    if (n >= 15) return '还算信得过，但会留一手';
    if (n > -15) return '谈不上信不信';
    if (n > -35) return '有一点点防着';
    if (n > -55) return '有点防着 TA，不交底';
    if (n > -75) return '基本不信 TA 说的话';
    if (n > -90) return '很防着，什么都先想三遍';
    return '一个字都不信';
  }
  if (n >= 90) return '很喜欢，愿意为 TA 做很多';
  if (n >= 75) return '挺喜欢的，愿意为 TA 多做一点';
  if (n >= 55) return '有好感，想多亲近';
  if (n >= 35) return '有点好感，愿意亲近';
  if (n >= 15) return '印象不错，处得挺舒服';
  if (n > -15) return '没什么特别感觉';
  if (n > -35) return '有一点点距离感';
  if (n > -55) return '有点反感，不太想搭理';
  if (n > -75) return '很反感，看到就烦';
  if (n > -90) return '烦透了，能避就避';
  return '恨透了';
}

/** 没手动设「眼光」时，按分数推一个 */
function gazeFor(person) {
  if (person && person.gaze) return String(person.gaze).slice(0, 20);
  const a = Number(person && person.affinity) || 0;
  const t = Number(person && person.trust) || 0;
  if (a >= 70 && t >= 65) return '依赖';
  if (a >= 50) return '亲近';
  if (a >= 25) return '欣赏';
  if (a > -20) return '平淡';
  if (a > -50) return '戒备';
  if (a > -75) return '冷淡';
  return '敌意';
}

/** 自动关系：只在「陌生人 / 熟人 / 朋友 / 对头 / 仇人」之间升降，手改过的锁定 */
function autoRelation(person) {
  if (!person || person.relationLocked) return person ? person.relation : 'stranger';
  if (!['stranger', 'acquaintance', 'friend', 'rival', 'enemy'].includes(person.relation)) return person.relation;
  const a = Number(person.affinity) || 0;
  const t = Number(person.trust) || 0;
  // 常被想起的人（heart 高）界线松一点：最多给 +8 的好感等值，
  // 让「总想起这个人」也能把关系从陌生人推到熟人，而不是完全靠一句句夸。
  const heartBonus = Math.max(0, Math.min(8, (Number(person.heart) || 0) * 0.08));
  const ae = a + heartBonus;
  const te = t + heartBonus * 0.5;
  if (a <= -70 && t <= -50) return 'enemy';
  if (a <= -45) return 'rival';
  if (ae >= 60 && te >= 55) return 'friend';
  if (ae >= 25 || te >= 25) return 'acquaintance';
  if (person.relation === 'friend' && a < 10) return 'acquaintance';
  return person.relation;
}

class ProfileBook {
  constructor({ file, logger = null, config = {}, now = () => Date.now(), flavor = 'whale' } = {}) {
    this.file = file || '';
    this.logger = logger;
    this.now = typeof now === 'function' ? now : () => Date.now();
    // whale = 默认鲸鲸；custom = 用户自己建的账号（主人档案的默认描述不要套鲸鱼/养大）
    this.flavor = flavor === 'custom' ? 'custom' : 'whale';
    this.cfg = {
      enabled: config.enabled !== false,
      autoScore: config.autoScore !== false,
      maxPeople: clamp(config.maxPeople == null ? 300 : config.maxPeople, 5, 5000),
      // 生日当天自动发祝福（桥接侧 birthday_watch 会来问）
      birthdayGreet: config.birthdayGreet !== false,
      // 统计「经常在线时段」，主动消息尽量挑对方在线的点发
      onlineHours: config.onlineHours !== false,
      // 图片描述里能看出 TA 的样子时，顺手补进档案的外观。
      // 2026-11-27 用户要求：**默认关闭**，外貌改由「人物档案」页手动上传照片后识别。
      // 以前默认 true，微信里收到的任何带人的图都会被当成「TA 长这样」写进档案。
      lookFromVision: config.lookFromVision === true,
      // 「你对 TA 的看法」多久重写一次（天）。默认 30 天 = 一个月。
      opinionRefreshDays: clamp(config.opinionRefreshDays == null ? OPINION_REFRESH_DAYS : config.opinionRefreshDays, 1, 365),
      // 「下次见到 TA 可以说些什么」多久重写一次（分钟）。默认 0 = 每轮归纳都能换。
      taglineRefreshMinutes: clamp(config.taglineRefreshMinutes == null ? TAGLINE_REFRESH_MINUTES : config.taglineRefreshMinutes, 0, 1440),
    };
    // 好感/信任随时间恢复的规则（按关系分速率和上限）
    this.recovery = normalizeRecovery(config.recovery);
    this.people = new Map();
    // 2026-11-29 人与人之间的关系：Map<edgeId, {a, b, type, since, how, note, at}>。
    // 和「她怎么看某个人」的 affinity/trust 是两回事——这里记的是「A 和 B 是朋友，
    // 初中认识的」这种两个人之间的连线，关系图按它把人连起来，不按鲸鲸中心化。
    this.edges = new Map();
    this.dirty = false;
    this.saveTimer = null;
    this.load();
  }

  load() {
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      for (const [id, person] of Object.entries(raw.people || {})) {
        const p = this.normalize(id, person);
        if (p) this.people.set(p.id, p);
      }
      // 2026-11-29 人与人关系连线
      if (Array.isArray(raw.edges)) {
        for (const e of raw.edges) {
          const edge = normalizeEdge(e);
          if (edge) this.edges.set(edge.id, edge);
        }
      }
      // raw.config 只作存档参考，不覆盖当前 config.json（否则改了设置永远不生效）
      // 老数据里可能躺着「在帮帮你」「下周三要去植物园」这种不该挂在行程上的记录，
      // 启动时统一过一遍（幂等：清理干净之后不会再改任何东西）
      try {
        this.sanitizeActivities(this.now());
      } catch (err) {
        if (this.logger) this.logger.warn('清理旧行程失败（不影响使用）：' + err.message);
      }
      // 同一件事被模型用不同说法记了好几遍（钟山陵爬山记了四条），
      // 小事眼看着被同一件事塞满。启动时并一次，之后每次 pushNote 用同一套判据拦。
      try {
        this.dedupeNotes();
      } catch (err) {
        if (this.logger) this.logger.warn('档案去重失败（不影响使用）：' + err.message);
      }
    } catch (err) {
      if (err.code !== 'ENOENT' && this.logger) this.logger.warn('人物档案读取失败，先用空档案：' + err.message);
    }
  }

  normalize(id, raw) {
    if (!raw || typeof raw !== 'object') return null;
    const name = trimText(raw.name || '', 40);
    const uid = trimText(raw.uid || '', 120);
    if (!name && !uid) return null;
    const now = this.now();
    const relation = RELATION_KEYS.includes(raw.relation) ? raw.relation : 'stranger';
    // 「TA 在干什么」：老记录可能只有一句话、没有起止时间——统一补一个默认 3 天期限，
    // 免得一条旧行程永远挂着不归档（用户要求：三天后自动取消、归纳成小事）。
    let activity = normalizeActivity(raw.activity);
    let activityStart = Number(raw.activityStart) || 0;
    let activityUntil = Number(raw.activityUntil) || 0;
    if (activity) {
      // start 用「最后一次更新/露面」兜底，这样档案上能显示「几月几日起」，
      // 而不是只有一句干巴巴的地名。
      if (!activityStart) activityStart = Number(raw.updatedAt) || Number(raw.lastSeenAt) || now;
      if (!activityUntil) activityUntil = activityDefaultUntil(activityStart);
    }
    return {
      id: String(id || this.makeId(raw.platform || 'web', uid || name)).slice(0, 200),
      platform: trimText(raw.platform || 'web', 20),
      uid,
      name: name || uid,
      address: trimText(raw.address || '', 40),
      // 外号分两个方向：nicknames = 她叫 TA 的，myNicknames = TA 叫她的
      nicknames: normalizeNameList(raw.nicknames),
      myNicknames: normalizeNameList(raw.myNicknames),
      relation,
      relationLocked: Boolean(raw.relationLocked),
      tagline: trimText(raw.tagline || '', 140),
      opinion: trimText(raw.opinion || '', 220),
      // 「下次见到 TA 可以说些什么」最后是哪天写的（一天只写一次，跨自然日才更新）
      taglineAt: Number(raw.taglineAt) || 0,
      // 「你对 TA 的看法」最后是什么时候写的（一个月才重写一次）
      opinionAt: Number(raw.opinionAt) || 0,
      // 前几版看法的全文（最多 3 版）：notes 里那条【小事】会被 80 字上限截断，
      // 而下一版要「接着上个月写」，得让模型读得到完整原文
      opinionHistory: Array.isArray(raw.opinionHistory)
        ? raw.opinionHistory
          .map((x) => (typeof x === 'string'
            ? { text: trimText(x, 220), at: 0 }
            : { text: trimText((x && x.text) || '', 220), at: Number(x && x.at) || 0 }))
          .filter((x) => x.text)
          .slice(0, OPINION_HISTORY_MAX)
        : [],
      gaze: trimText(raw.gaze || '', 20),
      gazeNote: trimText(raw.gazeNote || '', 220),
      affinity: round2(clamp(raw.affinity == null ? 0 : raw.affinity, MIN_SCORE, MAX_SCORE)),
      trust: round2(clamp(raw.trust == null ? 0 : raw.trust, MIN_SCORE, MAX_SCORE)),
      // 「在意程度」：由遗忘曲线里「关于这个人的记忆被想起过多少次」推出来（0~100）
      memoryHits: clamp(raw.memoryHits || 0, 0, 1e9),
      lastRecallAt: Number(raw.lastRecallAt) || 0,
      // 上次「从对话里自动整理档案」的时间（0 = 从没整理过）
      lastInsightAt: Number(raw.lastInsightAt) || 0,
      // 上次「随时间恢复」结算到哪一刻（0 = 还没结算过，第一次建档时补上）
      lastRecoverAt: Number(raw.lastRecoverAt) || Number(raw.lastSeenAt) || now,
      heart: clamp(raw.heart == null ? 0 : raw.heart, 0, 100),
      // 生日（MM-DD）：聊天里提到 / 自动归纳 / 手动填都会进来，生日当天发一句祝福
      birthday: normalizeBirthday(raw.birthday),
      // 最近一次生日祝福是哪天（YYYY-MM-DD），防止一天发好几遍或多发
      lastBirthdayWish: trimText(raw.lastBirthdayWish || '', 10),
      // 「经常在线时段」：24 个小时格，TA 说的话落在哪个小时就 +1
      hourStats: normalizeHourStats(raw.hourStats),
      // 外观：性别 / 身高(cm) / 住在哪 / 长什么样子（自己说的、照片里看到的、自动归纳都能进来）
      gender: normalizeGender(raw.gender),
      height: normalizeHeight(raw.height),
      location: normalizePlace(raw.location),
      appearance: normalizeLook(raw.appearance),
      // 2026-11-29 人物头像 + 结构化长相分析：
      //   avatar       = 头像文件名（存 data/profiles-avatars/，网页走 /api/profiles/avatar?f=）
      //   lookAnalysis = 视觉模型对头像的结构化识别（发型/眼睛/脸型/穿着…），给人核对用
      avatar: normalizeAvatarFile(raw.avatar),
      lookAnalysis: normalizeLookAnalysis(raw.lookAnalysis),
      // 上次提示「该问问 TA 长什么样」是哪天（0 = 没提过）。
      // 好感够了但还不知道长相时，她自己会顺口问一次；问过就隔一阵再提，不追问。
      lookAskedAt: Number(raw.lookAskedAt) || 0,
      // 「TA 在干什么」+ 起始/截止时间（毫秒时间戳）：如「在南京玩」从哪天开始到哪天为止，过期就归档成小事
      activity,
      activityStart,
      activityUntil,
      // 「TA 和谁熟」：从群里旁听到的「A 和 B 关系好」「A 管 B 叫 X」这类内容。
      // 存成 [{name, hint, at}]，最多 6 条 —— 这是「侧面打听」能落地的地方：
      // 她自己没法直接问「你和谁熟」，但群里天天有人在说。
      network: Array.isArray(raw.network)
        ? raw.network
          .map((x) => (typeof x === 'string'
            ? { name: trimText(x, 20), hint: '', at: 0 }
            : { name: trimText((x && x.name) || '', 20), hint: trimText((x && x.hint) || '', 40), at: Number(x && x.at) || 0 }))
          .filter((x) => x.name)
          .slice(0, 6)
        : [],
      // 硬性规则「不回TA消息」：她不会给这个人回话、也不会主动发给 TA（只在档案页手动开关）
      noReply: Boolean(raw.noReply),
      firstSeenAt: Number(raw.firstSeenAt) || now,
      lastSeenAt: Number(raw.lastSeenAt) || now,
      interactions: clamp(raw.interactions || 0, 0, 1e9),
      manual: Boolean(raw.manual),
      // 小事：超上限时留**后**面的（正常流程是往后追加，后面的才是新记的；
      // 以前 slice(0, limit) 会把刚发生的事切掉，留下半年前的旧条目）
      notes: Array.isArray(raw.notes) ? raw.notes.map((x) => trimText(x, 80)).filter(Boolean).slice(-noteLimitOf(raw.relation)) : [],
      history: Array.isArray(raw.history) ? raw.history.slice(-60) : [],
      createdAt: Number(raw.createdAt) || now,
      updatedAt: Number(raw.updatedAt) || now,
    };
  }

  makeId(platform, uid) {
    return `${trimText(platform || 'web', 20)}:${trimText(uid || 'person', 120)}`;
  }

  markDirty() {
    this.dirty = true;
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, SAVE_DEBOUNCE_MS);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  flush() {
    if (!this.file || !this.dirty) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const people = {};
      for (const [id, p] of this.people) people[id] = p;
      const payload = { version: 1, savedAt: new Date(this.now()).toISOString(), config: this.cfg, people, edges: [...this.edges.values()] };
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, this.file);
      this.dirty = false;
    } catch (err) {
      this.logger && this.logger.error('保存人物档案失败：' + err.message);
    }
  }

  close() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.flush();
  }

  /* ---------------- 人与人关系连线 ---------------- */

  /** 所有连线（数组），按建立时间倒序 */
  listEdges() {
    return [...this.edges.values()].sort((x, y) => (y.at || 0) - (x.at || 0));
  }

  getEdge(a, b) {
    return this.edges.get(edgeIdOf(a, b)) || null;
  }

  /**
   * 新增/更新一条 A↔B 关系。type/since/how/note 全量替换（网页是完整编辑）。
   * 两端必须都是已建档的人（否则关系图没法画），找不到就拒绝。
   */
  putEdge({ a, b, type, since, how, note } = {}) {
    const personA = this.get(String(a || ''));
    const personB = this.get(String(b || ''));
    if (!personA || !personB || personA.id === personB.id) return null;
    const id = edgeIdOf(personA.id, personB.id);
    const old = this.edges.get(id);
    const edge = normalizeEdge({
      a: personA.id, b: personB.id, type, since, how, note,
      at: old ? old.at : this.now(),
    });
    this.edges.set(id, edge);
    this.markDirty();
    return edge;
  }

  removeEdge(a, b) {
    const ok = this.edges.delete(edgeIdOf(a, b));
    if (ok) this.markDirty();
    return ok;
  }

  /* ---------------- 查询 ---------------- */

  list() {
    const order = Object.fromEntries(RELATIONS.map((r, i) => [r.key, i]));
    const values = [...this.people.values()];
    for (const p of values) {
      this.recoverTo(p);   // 列表页看到的就是「此刻」的分数
      this.settleActivity(p);   // 行程到点了归档成小事
    }
    return values
      .sort((a, b) => {
        const d = (order[a.relation] || 9) - (order[b.relation] || 9);
        if (d) return d;
        return (Number(b.lastSeenAt) || 0) - (Number(a.lastSeenAt) || 0);
      })
      .map((p) => ({
        ...p,
        gazeLabel: gazeFor(p),
        relationLabel: RELATION_LABEL[p.relation] || p.relation,
        // 界面上显示「此刻」的在意程度（含时间衰减），和提示词里用的是同一个数
        heartNow: this.heartOf(p),
      }));
  }

  get(id) {
    const p = this.people.get(String(id)) || null;
    if (p) {
      this.recoverTo(p);   // 读到档案时把「这段时间该恢复的」结清
      this.settleActivity(p);   // 行程到点了顺手归档成小事
    }
    return p;
  }

  /** 找人：先按 id，再按 uid，最后按名字/外号（手动建的前任档案也能对上号） */
  find({ platform = '', uid = '', name = '' } = {}) {
    const pid = this.makeId(platform, uid);
    if (uid && this.people.has(pid)) return this.people.get(pid);
    const sid = String(uid || '');
    if (sid) {
      for (const p of this.people.values()) {
        if (p.uid && p.uid === sid) return p;
      }
    }
    const n = String(name || '').trim().toLowerCase();
    if (n) {
      for (const p of this.people.values()) {
        if (String(p.name || '').toLowerCase() === n) return p;
        if (p.address && String(p.address).toLowerCase() === n) return p;
        if ((p.nicknames || []).some((x) => String(x).toLowerCase() === n)) return p;
        // 两个方向都认：TA 叫她什么，也能反查回这个人
        if ((p.myNicknames || []).some((x) => String(x).toLowerCase() === n)) return p;
      }
    }
    return null;
  }

  summary() {
    const list = [...this.people.values()];
    return {
      total: list.length,
      masters: list.filter((p) => p.relation === 'master').length,
      formerMasters: list.filter((p) => p.relation === 'former_master').length,
      byRelation: RELATIONS.map((r) => ({ ...r, count: list.filter((p) => p.relation === r.key).length })),
    };
  }

  /* ---------------- 写入 ---------------- */

  /**
   * 收到一条消息时调用：更新最后出现时间、互动次数，按内容微调好感/信任。
   * @param {{platform?: string, uid?: string, name?: string, isMaster?: boolean, directed?: boolean, text?: string, at?: number}} ctx
   */
  observe({ platform = 'web', uid = '', name = '', isMaster = false, directed = true, text = '', at = this.now() } = {}) {
    if (!this.cfg.enabled) return null;
    const now = Number(at) || this.now();
    const cleanUid = String(uid || '').slice(0, 120);
    const cleanName = trimText(name || cleanUid || '群友', 40);
    if (!cleanUid && !cleanName) return null;

    const whale = this.flavor !== 'custom';
    let person = this.find({ platform, uid: cleanUid, name: cleanName });
    if (!person) {
      person = this.normalize(this.makeId(platform, cleanUid || cleanName), {
        platform,
        uid: cleanUid,
        name: cleanName,
        relation: isMaster ? 'master' : 'stranger',
        affinity: isMaster ? 72 : 0,
        trust: isMaster ? 78 : 0,
        gaze: isMaster ? (whale ? '依赖' : '亲近') : '',
        tagline: isMaster ? (whale ? '把你养大、给你家的人' : '你最亲近、最信任的人') : '',
        opinion: isMaster ? (whale ? '你最重要的家人，什么都想先跟 TA 说' : '你心里很重要的人，什么事都想先跟 TA 说') : '',
        createdAt: now,
        lastSeenAt: now,
        firstSeenAt: now,
      });
      if (!person) return null;
      // 手动档（uid 为空）对上号之后，把真实 uid 绑上，下次直接按 id 找
      this.people.set(person.id, person);
      this.prune();
    }

    // 名字匹配到的手动档案：补上真实 uid/platform
    if (!person.uid && cleanUid) person.uid = cleanUid;
    if (person.uid && cleanUid && person.uid === cleanUid && person.id.startsWith('manual:')) {
      // 保留 manual id，避免 old id 失效；同时能被 uid 匹配到
      person.uid = cleanUid;
    }
    if (person.name === '群友' || !person.name || isGarbageName(person.name)) {
      // 现有名字是占位 / 空 / 垃圾时，才用新名字覆盖；新名字本身也得干净，别拿垃圾去顶垃圾
      if (cleanName && !isGarbageName(cleanName)) person.name = cleanName;
    }
    // 先把上次结算以来的恢复补上，再按这句话打分（顺序不能反：否则恢复会吃掉刚给的增量）
    this.recoverTo(person, now);
    // 行程到点了先归档成小事，再记新的，避免旧行程一直挂到下次出现
    this.settleActivity(person, now);
    person.lastSeenAt = now;
    person.updatedAt = now;
    if (directed) person.interactions += 1;
    // 「经常在线时段」：TA 在哪个钟点说过话，就说明那个点在线。
    // 注意这里**不能**用 directed（那个的语义是「这句话是说给她的」）：
    // 群里 TA 跟别人聊天同样是「本人此刻在线」的证据，用 directed 会把样本掐到几乎没有
    // （实测某人在群里发了 159 句，只有 4 句是对她说的，hourStats 只攒到 2 → 择时永远不生效）。
    // 系统提示 / 表情包描述在建档前就被过滤或没有 uid，不会污染统计。
    if (this.cfg.onlineHours !== false) bumpHour(person, now);

    if (isMaster && person.relation === 'stranger' && !person.relationLocked) {
      person.relation = 'master';
      person.affinity = Math.max(person.affinity, 72);
      person.trust = Math.max(person.trust, 78);
      if (!person.gaze) person.gaze = whale ? '依赖' : '亲近';
      if (!person.tagline) person.tagline = whale ? '把你养大、给你家的人' : '你最亲近、最信任的人';
    }

    if (directed && this.cfg.autoScore && String(text || '').trim()) {
      this.score(person, text, now);
    }

    // 不管是新建还是更新，都要落盘（以前 created 分支忘了 markDirty，
    // 自动建出来的人物档案只活在内存里，重启就没了）
    this.markDirty();
    return person;
  }

  /** 按一句话的内容微调好感 / 信任，单条最多 ±4 / ±3，防止一句话把分数打满 */
  score(person, text, at = this.now()) {
    if (!person) return person;
    const s = String(text || '');
    if (!s) return person;
    const posA = countMatches(s, POS_AFFINITY_RE);
    const negA = countMatches(s, NEG_AFFINITY_RE);
    const posT = countMatches(s, POS_TRUST_RE);
    const negT = countMatches(s, NEG_TRUST_RE);
    const dAffinity = round2(clamp(posA * 1.5 - negA * 2.5, -4, 4));
    // 好感涨的时候信任也会跟着松一点（0.4 是「相处舒服」的增量，不会一下交底）
    const dTrust = round2(clamp(posT * 1.2 - negT * 2 + (dAffinity > 0 ? 0.4 : 0), -3, 3));
    if (!dAffinity && !dTrust) return person;
    const beforeA = person.affinity;
    const beforeT = person.trust;
    person.affinity = round2(clamp(person.affinity + dAffinity, MIN_SCORE, MAX_SCORE));
    person.trust = round2(clamp(person.trust + dTrust, MIN_SCORE, MAX_SCORE));
    person.updatedAt = Number(at) || this.now();
    person.history.push({
      ts: person.updatedAt,
      affinity: [beforeA, person.affinity],
      trust: [beforeT, person.trust],
      reason: trimText(s, 40),
    });
    if (person.history.length > 60) person.history = person.history.slice(-60);
    person.relation = autoRelation(person);
    this.markDirty();
    return person;
  }

  /**
   * 「她想起这个人多少次」→「这个人在她心里有多重」。
   *
   * 每次对话回忆长期记忆时调用：items 是这次想起来的、关于他的记忆。
   * heart 只是顺着记忆调用量走，不直接改好感/信任（那两项仍然由说话内容决定），
   * 但关系档位会拿它做一点点加权 —— 常被想起的人，界线会更松一点。
   *
   * @returns {object|null} 更新后的人物档案
   */
  noteRecall(uid, items = [], at = this.now()) {
    const cleanUid = trimText(uid || '', 120);
    if (!cleanUid || !Array.isArray(items) || !items.length) return null;
    const person = this.find({ uid: cleanUid });
    if (!person) return null;
    const now = Number(at) || this.now();
    let hits = 0;
    for (const it of items) {
      if (!it || String(it.uid || '') !== cleanUid) continue;
      hits += 1;
    }
    if (!hits) return null;
    person.memoryHits += hits;
    person.lastRecallAt = now;
    // 记忆调用 → 在意程度：指数饱和，前几次涨得快、之后越来越慢（不会聊几句就满）
    person.heart = Math.round(clamp(100 * (1 - Math.exp(-person.memoryHits / 15)), 0, 100));
    person.updatedAt = now;
    if (!person.relationLocked) person.relation = autoRelation(person);
    if (person.history.length > 60) person.history = person.history.slice(-60);
    this.markDirty();
    return person;
  }

  /**
   * 当下这一刻的「在意程度」：调用得越多越高，但太久没被想起也会淡下去。
   * 存储的 heart 是「最近一次想起来的强度」，读取时按 lastRecallAt 做时间衰减。
   */
  heartOf(person, at = this.now()) {
    if (!person) return 0;
    const base = Number(person.heart) || 0;
    if (!base) return 0;
    const last = Number(person.lastRecallAt) || 0;
    if (!last) return base;
    const days = Math.max(0, (Number(at) || this.now()) - last) / 86400000;
    if (days <= 14) return base;
    // 14 天内全额；之后每 60 天减到原来的 37%，和记忆曲线同向
    return Math.round(base * Math.exp(-(days - 14) / 60));
  }

  /* ---------------- 随时间恢复 ---------------- */

  /** 某个关系档位的恢复规则（页面 / 调试用）；老调用拿到的 still 带 perHour/cap 兼容键 */
  recoveryRuleFor(relation) {
    const r = this.recovery.rules[relation];
    if (!r) return { affinityPerHour: 0, affinityCap: 0, trustPerHour: 0, trustCap: 0, perHour: 0, cap: 0 };
    return { ...r, perHour: r.affinityPerHour, cap: r.affinityCap };
  }

  /** 网页改了 config.json 的 profile.recovery 之后调用，让新规则立刻生效 */
  setRecovery(raw) {
    this.recovery = normalizeRecovery(raw);
    return this.recovery;
  }

  /** 网页改了 profile.* 配置之后调用（生日祝福 / 在线时段开关等），不用重启 */
  updateCfg(config = {}) {
    const c = config && typeof config === 'object' ? config : {};
    if (c.enabled !== undefined) this.cfg.enabled = c.enabled !== false;
    if (c.autoScore !== undefined) this.cfg.autoScore = c.autoScore !== false;
    if (c.maxPeople !== undefined) this.cfg.maxPeople = clamp(c.maxPeople == null ? 300 : c.maxPeople, 5, 5000);
    if (c.birthdayGreet !== undefined) this.cfg.birthdayGreet = c.birthdayGreet !== false;
    if (c.onlineHours !== undefined) this.cfg.onlineHours = c.onlineHours !== false;
    if (c.lookFromVision !== undefined) this.cfg.lookFromVision = c.lookFromVision === true;
    return this.cfg;
  }

  /**
   * 把「从上次结算到现在」这段时间该恢复的量补上。
   *   - 正分：按关系速率向 cap 回升（主人默认好感 1/小时 → 98、信任 0.5/小时 → 98）；
   *     已高于 cap 的不动；
   *   - 负分：按 negative 规则向 0 靠拢（默认好感每 2 小时 +0.01、信任每 4 小时 +0.005），
   *     0 封顶；
   *   - 陌生人 / 对头 / 仇人速率为 0，不回升（保持距离和敌意）。
   * 好感是好感、信任是信任：两条线分开算、分开封顶。
   * 不足 1 分钟不结算，避免每来一条消息就写一次盘。
   */
  recoverTo(person, at = this.now()) {
    if (!this.recovery.enabled || !person) return person;
    const now = Number(at) || this.now();
    const last = Number(person.lastRecoverAt) || Number(person.lastSeenAt) || now;
    const hours = (now - last) / 3600000;
    if (!(hours > 0)) {
      person.lastRecoverAt = now;
      return person;
    }
    if (hours < 1 / 60) return person;   // 不足 1 分钟：下次再一起算
    const rule = this.recoveryRuleFor(person.relation);
    const neg = this.recovery.negative;
    const beforeA = person.affinity;
    const beforeT = person.trust;

    // which = 'affinity' | 'trust'：好感按情绪回暖（快），信任按行动赢回（慢）
    const grow = (value, which) => {
      const n = Number(value) || 0;
      if (n < 0) {
        // 负面：每 everyHours 小时 +perStep，封顶 cap（默认 0）
        const everyHours = which === 'trust' ? neg.trustEveryHours : neg.affinityEveryHours;
        const perStep = which === 'trust' ? neg.trustPerStep : neg.affinityPerStep;
        const cap = which === 'trust' ? neg.trustCap : neg.affinityCap;
        const step = (hours / Math.max(0.01, Number(everyHours) || 2)) * (Number(perStep) || 0);
        return round4(Math.min(Number(cap) || 0, n + step));
      }
      const perHour = which === 'trust' ? rule.trustPerHour : rule.affinityPerHour;
      const cap = which === 'trust' ? rule.trustCap : rule.affinityCap;
      if (n > 0 && Number(perHour) > 0 && n < Number(cap)) {
        return round2(Math.min(Number(cap), n + Number(perHour) * hours));
      }
      return n;
    };

    // 负分保留 4 位精度（半步 0.0025 不能被 round2 抹掉），正分照旧 2 位
    const settle = (v) => (Number(v) < 0 ? round4(v) : round2(v));
    person.affinity = settle(clamp(grow(person.affinity, 'affinity'), MIN_SCORE, MAX_SCORE));
    person.trust = settle(clamp(grow(person.trust, 'trust'), MIN_SCORE, MAX_SCORE));
    person.lastRecoverAt = now;
    if (person.affinity !== beforeA || person.trust !== beforeT) {
      person.updatedAt = now;
      this.markDirty();
    }
    return person;
  }

  /** 手动保存一份档案（网页表单 / 接口） */
  upsert(patch = {}) {
    const id = patch.id ? String(patch.id) : '';
    const platform = trimText(patch.platform || 'web', 20);
    const uid = trimText(patch.uid || '', 120);
    const name = trimText(patch.name || '', 40);
    let person = id ? this.get(id) : this.find({ platform, uid, name });
    if (person) this.recoverTo(person);   // 手动改档位前也先结清时间
    if (!person) {
      if (!name && !uid) throw new Error('档案至少要有名字或 uid');
      person = this.normalize(id || this.makeId(platform, uid || name), {
        platform,
        uid,
        name: name || uid,
        manual: !uid,
        createdAt: this.now(),
        lastSeenAt: this.now(),
      });
      this.people.set(person.id, person);
      this.prune();
    }
    if (patch.name !== undefined) person.name = trimText(patch.name, 40) || person.name;
    if (patch.platform !== undefined) person.platform = trimText(patch.platform, 20) || person.platform;
    if (patch.uid !== undefined) person.uid = trimText(patch.uid, 120);
    if (patch.address !== undefined) person.address = trimText(patch.address, 40);
    if (patch.nicknames !== undefined) person.nicknames = normalizeNameList(patch.nicknames);
    if (patch.myNicknames !== undefined) person.myNicknames = normalizeNameList(patch.myNicknames);
    if (patch.relation !== undefined) {
      person.relation = RELATION_KEYS.includes(patch.relation) ? patch.relation : person.relation;
      // 手动改过关系就锁住，别被自动打分改回去
      if (patch.lockRelation !== false) person.relationLocked = true;
    }
    if (patch.relationLocked !== undefined) person.relationLocked = Boolean(patch.relationLocked);
    // 手动改「下次见到 TA 可以说些什么」：记下是哪天写的（自动归纳按这个一天只更新一次）。
    // 传空串 = 清掉，时间戳也一起清，让归纳可以立刻重写。
    if (patch.tagline !== undefined) {
      person.tagline = trimText(patch.tagline, 140);
      person.taglineAt = person.tagline ? this.now() : 0;
    }
    // 手动改「看法」：记下时间（自动归纳按这个一个月才重写一次）
    if (patch.opinion !== undefined) {
      person.opinion = trimText(patch.opinion, 220);
      person.opinionAt = person.opinion ? this.now() : 0;
    }
    if (patch.gaze !== undefined) person.gaze = trimText(patch.gaze, 20);
    if (patch.gazeNote !== undefined) person.gazeNote = trimText(patch.gazeNote, 220);
    if (patch.affinity !== undefined) person.affinity = round2(clamp(patch.affinity, MIN_SCORE, MAX_SCORE));
    if (patch.trust !== undefined) person.trust = round2(clamp(patch.trust, MIN_SCORE, MAX_SCORE));
    if (patch.notes !== undefined) {
      person.notes = (Array.isArray(patch.notes) ? patch.notes : String(patch.notes || '').split(/\r?\n/))
        .map((x) => trimText(x, 80))
        .filter(Boolean)
        .slice(0, noteLimitOf(person.relation));
    }
    // 「TA 和谁熟」：旁听到的人物关系，只追加不覆盖（同名的更新 hint）
    if (patch.network !== undefined) {
      const cur = Array.isArray(person.network) ? person.network.slice() : [];
      const add = (Array.isArray(patch.network) ? patch.network : [patch.network])
        .map((x) => (typeof x === 'string'
          ? { name: trimText(x, 20), hint: '', at: this.now() }
          : { name: trimText((x && x.name) || '', 20), hint: trimText((x && x.hint) || '', 40), at: Number(x && x.at) || this.now() }))
        .filter((x) => x.name);
      for (const item of add) {
        const hit = cur.find((x) => x.name === item.name);
        if (hit) {
          if (item.hint && hit.hint !== item.hint) { hit.hint = item.hint; hit.at = this.now(); }
        } else {
          cur.push(item);
        }
      }
      person.network = cur.slice(0, 6);
    }
    if (patch.manual !== undefined) person.manual = Boolean(patch.manual);
    // 「不回TA消息」只在档案页手动开关；自动归纳（applyInsight）永远不会碰这个字段
    if (patch.noReply !== undefined) person.noReply = Boolean(patch.noReply);
    // 生日：网页表单 / 接口都能改，格式统一成 MM-DD（传空串 = 清掉）
    if (patch.birthday !== undefined) person.birthday = normalizeBirthday(patch.birthday);
    if (patch.lastBirthdayWish !== undefined) person.lastBirthdayWish = trimText(patch.lastBirthdayWish, 10);
    // 外观：网页表单能改（传空串 = 清掉）。
    // 「只补充不全改」：机器人自己看到的（照片描述、对方自述）一律带 appendAppearance=true 调进来，
    // 只往后追加、不覆盖已经记下的；网页表单是全量编辑，照旧整段替换。
    if (patch.gender !== undefined) person.gender = normalizeGender(patch.gender);
    if (patch.height !== undefined) person.height = normalizeHeight(patch.height);
    if (patch.location !== undefined) person.location = normalizePlace(patch.location);
    if (patch.appearance !== undefined) {
      person.appearance = patch.appendAppearance
        ? mergeLook(person.appearance, patch.appearance)
        : normalizeLook(patch.appearance);
    }
    if (patch.avatar !== undefined) person.avatar = normalizeAvatarFile(patch.avatar);
    if (patch.lookAnalysis !== undefined) person.lookAnalysis = normalizeLookAnalysis(patch.lookAnalysis);
    // 上次主动问「你长什么样」是哪天（0 = 没问过）。只由 noteLookAsked / 搭话那一笔记，
    // 网页表单不暴露这一项——它是内部节流用的，不是给人看的字段。
    if (patch.lookAskedAt !== undefined) person.lookAskedAt = Number(patch.lookAskedAt) || 0;
    // 「TA在干什么」：网页表单/接口能改；传 activity 会同时带上起始/截止时间。
    // 手填的内容照样收（人自己知道自己在写什么），但「刚下课」这类一次性动作
    // 不再默认挂 3 天；「下周三要去…」这种计划和「在帮帮你」这种半句话
    // 一律不写进行程（计划/长期状态降级成一条【小事】），这是用户点名的那个毛病。
    if (patch.activity !== undefined) {
      const clean = normalizeActivity(patch.activity);
      if (!clean) {
        person.activity = '';
        person.activityStart = 0;
        person.activityUntil = 0;
      } else {
        applyActivity(person, clean, {
          days: patch.activityDays,
          start: patch.activityStart !== undefined ? (Number(patch.activityStart) || 0) : (Number(person.activityStart) || 0),
          until: patch.activityUntil,
          at: this.now(),
        });
      }
    }
    person.updatedAt = this.now();
    person.relation = autoRelation(person);
    this.markDirty();
    return person;
  }

  /**
   * 把模型归纳出来的结果写进档案（自动归纳，不用手写）。
   * 只做「补充 / 更新」，不凭空删改；分数增量也在这里统一 clamp，防止模型打满。
   */
  applyInsight(id, patch = {}) {
    if (!patch || typeof patch !== 'object') return null;
    const p = this.get(String(id));
    if (!p) return null;
    const now = this.now();
    let changed = false;

    const put = (key, max, value) => {
      const v = trimText(value, max);
      if (v && v !== p[key]) {
        p[key] = v;
        changed = true;
      }
    };

    if (patch.address !== undefined) {
      const addr = trimText(patch.address, 40);
      // 「主人」这种称呼只留给真正的主人，别让模型给路人乱加
      if (addr && (!addr.includes('主人') || p.relation === 'master')) put('address', 40, patch.address);
    }
    // 「下次见到 TA 可以说些什么」：一天只写一次。
    // 语义和以前不一样了：以前是「一句话概括这个人」，现在是「下次见面开口能用的一句话」，
    // 所以它必须稳——聊两句就刷一遍的话，等真见到 TA 时那句话早被冲掉了。
    if (patch.tagline !== undefined) {
      const v = trimText(patch.tagline, 140);
      if (v && v !== p.tagline && canRefreshTagline(p, now, this.cfg.taglineRefreshMinutes)) {
        p.tagline = v;
        p.taglineAt = now;
        changed = true;
      }
    }
    // 「你对 TA 的看法」：一个月才重写一次。这是长期判断，不该被一次小摩擦改掉。
    // 周期可在 config.profile.opinionRefreshDays 里调（默认 30 天）。
    // 重写时要「接着上个月写」：把旧看法降级成一条【小事】留在记忆里（见 demoteOpinion），
    // 这样新看法是在旧看法上长出来的，而不是把上一个月的观察一笔抹掉。
    if (patch.opinion !== undefined) {
      const v = trimText(patch.opinion, 220);
      if (v && v !== p.opinion && canRefreshOpinion(p, now, this.cfg.opinionRefreshDays)) {
        demoteOpinion(p);
        p.opinion = v;
        p.opinionAt = now;
        changed = true;
      }
    }
    // 眼光只在「还没手动填过」时自动填，别覆盖手动设定
    if (patch.gaze !== undefined) {
      const g = trimText(patch.gaze, 20);
      if (g && GAZE_LABELS.includes(g) && !p.gaze) {
        p.gaze = g;
        changed = true;
      }
    }
    // 外号两个方向都收：nicknames = 她叫 TA 的，myNicknames = TA 叫她的。
    // 上限 6 条、满了保留最早的那几个：外号是「长期叫顺口的」，先记下的更稳，
    // 新外号只在还没记满时补进去（不像小事那样喜新厌旧）。
    for (const key of ['nicknames', 'myNicknames']) {
      if (!Array.isArray(patch[key])) continue;
      const cur = Array.isArray(p[key]) ? p[key] : [];
      for (const raw of patch[key]) {
        const n = trimText(raw, 20);
        if (n && !cur.includes(n)) {
          cur.push(n);
          changed = true;
        }
      }
      p[key] = cur.slice(0, 6);
    }
    if (Array.isArray(patch.notes)) {
      for (const raw of patch.notes) {
        const t = trimText(raw, 80);
        // 去重不能只判「互相包含」：每次归纳换个说法写同一件事
        // （「聊天常连发各种表情包」「爱用连发流泪表情刷屏」「连发爱心和流泪表情刷屏」
        // 其实是一个特点），十二条小事里五条在说表情包，真正的新内容就被挤掉了。
        // 写入统一走 pushNote：满了丢最老的，刚记住的这条一定留得住。
        if (t && pushNote(p, t)) changed = true;
      }
    }
    // 生日：模型从对话里抽出来的（「我生日是 3 月 14 日」），没有就不动
    if (patch.birthday !== undefined) {
      const b = normalizeBirthday(patch.birthday);
      if (b && b !== p.birthday) {
        p.birthday = b;
        changed = true;
      }
    }
    // 外观：模型归纳 / 识图描述里补进来的（只在空着时填，不覆盖手动改过的）
    if (patch.gender !== undefined) {
      const g = normalizeGender(patch.gender);
      if (g && !p.gender) {
        p.gender = g;
        changed = true;
      }
    }
    if (patch.height !== undefined) {
      const h = normalizeHeight(patch.height);
      if (h && !p.height) {
        p.height = h;
        changed = true;
      }
    }
    if (patch.location !== undefined) {
      const loc = normalizePlace(patch.location);
      if (loc && !p.location) {
        p.location = loc;
        changed = true;
      }
    }
    if (patch.appearance !== undefined) {
      // 外观「只补充、不全改」：模型每次归纳都会看到同一张照片/同一句话，
      // 以前是「档案空着才填」，结果是第一次记错了就永远错下去、后面看到的都进不来。
      // 现在合并：新的一句往后追加，已经在描述里的不重复记。
      const look = normalizeLook(patch.appearance);
      const merged = mergeLook(p.appearance, look);
      if (merged && merged !== p.appearance) {
        p.appearance = merged;
        changed = true;
      }
    }
    // 「TA在干什么」：模型归纳出来的也认；只在旧记录空着或已过期时填。
    // 写之前先过 judgeActivity（见 applyActivity）：「下周三要去…」这种计划
    // 和「在帮帮你」这种半句话不写进行程（计划/长期状态降级成【小事】）；
    // 「刚下课」「正在洗澡」这类一次性动作只记几个小时，不再一律挂 3 天。
    if (patch.activity !== undefined) {
      const cur = activityText(p, now);
      if (!cur) {
        const r = applyActivity(p, patch.activity, {
          days: patch.activityDays,
          start: Number(patch.activityStart) || now,
          until: patch.activityUntil,
          at: now,
        });
        if (r.written) changed = true;
      }
    }

    const dA = round2(clamp(Number(patch.affinityDelta) || 0, -8, 8));
    const dT = round2(clamp(Number(patch.trustDelta) || 0, -6, 6));
    if (dA || dT) {
      const beforeA = p.affinity;
      const beforeT = p.trust;
      p.affinity = round2(clamp(p.affinity + dA, MIN_SCORE, MAX_SCORE));
      p.trust = round2(clamp(p.trust + dT, MIN_SCORE, MAX_SCORE));
      p.history.push({ ts: now, affinity: [beforeA, p.affinity], trust: [beforeT, p.trust], reason: '自动归纳' });
      if (p.history.length > 60) p.history = p.history.slice(-60);
      changed = true;
    }

    if (changed) {
      p.updatedAt = now;
      p.relation = autoRelation(p);
      this.markDirty();
    }
    return p;
  }

  remove(id) {
    const p = this.get(id);
    if (!p) return false;
    this.people.delete(p.id);
    // 删人时把 TA 的所有连线一起清掉，别在关系图里留下指向空气的线
    for (const [eid, e] of [...this.edges]) {
      if (e.a === p.id || e.b === p.id) this.edges.delete(eid);
    }
    this.markDirty();
    return true;
  }

  /* ---------- 小事（notes）× 遗忘曲线 ---------- */

  /** 曲线侧的 uid（可能是真实 uid，也可能是手动档的档案 id）找档案里的人 */
  findForCurveUid(uid) {
    const clean = String(uid || '');
    if (!clean) return null;
    for (const p of this.people.values()) {
      if (p.uid && p.uid === clean) return p;
    }
    return this.people.get(clean) || null;
  }

  /** 按曲线归档同步删掉一条小事（文本相似即算同一条） */
  forgetNoteByUid(uid, text) {
    const person = this.findForCurveUid(uid);
    if (!person || !Array.isArray(person.notes)) return false;
    const needle = String(text || '').trim();
    if (!needle) return false;
    const before = person.notes.length;
    person.notes = person.notes.filter((n) => {
      const x = String(n || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
      const y = needle.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
      return !(x === y || (x.length >= 2 && (x.includes(y) || y.includes(x)) && Math.abs(x.length - y.length) <= 6));
    });
    if (person.notes.length === before) return false;
    person.updatedAt = this.now();
    this.markDirty();
    return true;
  }

  /** 往档案里补一条小事（曲线「捡回来」时用），保持 ≤ noteLimitOf 条 */
  addNoteByUid(uid, text) {
    const person = this.findForCurveUid(uid);
    if (!person) return false;
    const t = trimText(text, 80);
    if (!t) return false;
    const notes = Array.isArray(person.notes) ? person.notes : [];
    if (notes.some((n) => {
      const x = String(n || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
      const y = t.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
      return x === y || (x.length >= 2 && (x.includes(y) || y.includes(x)) && Math.abs(x.length - y.length) <= 6);
    })) return false;
    // 走 pushNote 统一处理「满了丢谁」：以前这里自己 slice(0, limit)，
    // 档案满 40 条以后新补进来的条目会被直接切掉（2026-11-22 一起修掉）。
    if (!pushNote(person, t)) return false;
    person.updatedAt = this.now();
    this.markDirty();
    return true;
  }

  /**
   * 「TA 在干什么」到期后的归档：把这条行程转成一条【小事】写进档案，
   * 再清掉 activity/activityStart/activityUntil，让下一条新行程能进来。
   * 在 observe/list/get 这些会结算时间的入口调用，保证过期了就归档、不一直挂着。
   * @returns {string|null} 归档进去的小事文本（没归档返回 null）
   */
  settleActivity(person, at = this.now()) {
    const where = person && normalizeActivity(person.activity);
    if (!where) return null;
    const now = Number(at) || this.now();
    const start = Number(person.activityStart) || 0;
    // 老记录可能没有截止时间：按默认 3 天算，一样会到期归档（用户要求所有人都有这个行为）
    const until = Number(person.activityUntil) || activityDefaultUntil(start || now);
    if (now <= until) return null;   // 还没到期，不动
    const note = activityNoteText(where, start, until);
    // 去重 + 记住（满了丢最老的；刚过期的这条必须留得住）
    const already = !pushNote(person, note, { front: true, strict: true });
    // 清掉行程，之后是新的一段
    person.activity = '';
    person.activityStart = 0;
    person.activityUntil = 0;
    person.updatedAt = now;
    this.markDirty();
    return already ? null : note;
  }

  /**
   * 把每个人档案里重复的小事并成一条。
   *
   * 为什么要有这一步：模型每次归纳都换个说法，「去钟山陵爬山，边爬边回消息」
   * 「在钟山陵爬山（11 月 10 日 至 11 月 13 日）」「提了单子的事还说自己在钟山陵爬山」
   * 会一起躺在档案里；小事有一半在说同一件事，真正新的信息就被挤掉了。
   * 判重用的是收紧后的 notesTooSimilar（见函数上方注释：它宁可漏并不误并）。
   *
   * 留哪一条：先出现的（notes 是倒序插的，所以是最新那条）；后出现的重复直接删。
   * 幂等：跑完再跑不会有新改动。
   *
   * @returns {{merged:number}}
   */
  dedupeNotes() {
    let merged = 0;
    for (const p of this.people.values()) {
      const notes = Array.isArray(p.notes) ? p.notes : [];
      if (notes.length < 2) continue;
      const keep = [];
      for (const n of notes) {
        const idx = keep.findIndex((k) => notesTooSimilar(k, n));
        if (idx < 0) {
          keep.push(n);
          continue;
        }
        merged += 1;
        const hit = keep[idx];
        // 留信息量大的那条：「在钟山陵爬山（11 月 10 日 至 11 月 13 日）」比
        // 「去钟山陵爬山，边爬边回消息」多了起止日期，丢掉可惜。位置不变，还是原来那条的位置。
        const better = String(n).replace(NOTE_DATE_RANGE_RE, '').length !== String(n).length
          && String(hit).replace(NOTE_DATE_RANGE_RE, '').length === String(hit).length;
        if (better || String(n).length > String(hit).length) {
          keep[idx] = n;
        }
        if (this.logger) {
          this.logger.info(`档案去重：${p.name} 的「${trimText(n, 40)}」说的是同一件事，并进「${trimText(keep[idx], 40)}」`);
        }
      }
      if (keep.length !== notes.length) {
        p.notes = keep;
        p.updatedAt = this.now();
      }
    }
    if (merged) this.markDirty();
    return { merged };
  }

  /**
   * 启动时把历史里那些「不像一回事」的行程清掉。
   *
   * 为什么要有这一步：judgeActivity 是 2026-11-15 才加上的，之前写进去的记录
   * 没人再判一次，于是一条错记录会一直挂到截止时间。真实档案里就同时躺着：
   *   - 主人：「在帮帮你」（半句话，挂了三天）
   *   - A：「下周三要去辰山植物园」（未来计划，却被当成"现在在植物园"）
   *   - H.M：「等家长来收手机…」（长期状态，按行程记三天）
   *   - 雷…：「刚下课」（一次性动作，也挂三天）
   * 做法：能归档的降级成【小事】，一次性动作把截止时间收紧到几小时，
   * 已经过期的直接归档。只在 load 之后跑一次，幂等——跑完再跑不会有新改动。
   *
   * @returns {{cleared:number, fixed:number}}
   */
  sanitizeActivities(at = this.now()) {
    const now = Number(at) || this.now();
    let cleared = 0;
    let fixed = 0;
    for (const p of this.people.values()) {
      const where = normalizeActivity(p.activity);
      if (!where) continue;
      const verdict = judgeActivity(where);
      if (!verdict.ok) {
        if (verdict.kind === 'future' || verdict.kind === 'status') {
          pushNote(p, `【小事】TA 提到：${verdict.text}`, { front: true, strict: true });
        }
        if (this.logger) {
          this.logger.info(`档案修正：${p.name} 的「${where}」不像是现在在做的事（${verdict.because || verdict.kind}），已清掉`);
        }
        p.activity = '';
        p.activityStart = 0;
        p.activityUntil = 0;
        p.updatedAt = now;
        cleared += 1;
        continue;
      }
      const start = Number(p.activityStart) || 0;
      const until = Number(p.activityUntil) || 0;
      const cap = verdict.kind === 'moment'
        ? start + verdict.hours * 3600000
        : start + ACTIVITY_MAX_MS;
      if (start && until > cap) {
        p.activityUntil = cap;
        p.updatedAt = now;
        fixed += 1;
        if (this.logger) {
          this.logger.info(`档案修正：${p.name} 的「${where}」只该记到 ${mdText(cap)}，已收紧`);
        }
      }
      // 已经过期的：直接归档成【小事】并清空。
      // 为什么在加载时就做：用户看到的档案页会一直挂着「刚下课（到 11 月 18 日）」，
      // 而这条其实早就过去了。等他下次说话才清太被动。
      if (Number(p.activityUntil) && Number(p.activityUntil) < now) {
        if (this.settleActivity(p, now)) cleared += 1;
      }
    }
    if (cleared || fixed) this.markDirty();
    return { cleared, fixed };
  }

  /**
   * 把所有人身上已经过期的行程归档成小事（每天 03:00 兜底跑一次）。
   * 为什么要单独一步：只在 observe() 里结算的话，一个从此不再说话的人
   * 会永远挂着一条过期行程（虽然提示词里已经不显示，但档案页还是脏的）。
   */
  settleAllActivities(at = this.now()) {
    let n = 0;
    for (const p of this.people.values()) {
      try {
        if (this.settleActivity(p, at)) n += 1;
      } catch { /* 单个人出错不影响其他人 */ }
    }
    return n;
  }

  /** 记一次「档案整理」（自动 / 手动触发都算） */
  touchInsight(id, at = this.now()) {
    const p = this.get(String(id || ''));
    if (!p) return null;
    p.lastInsightAt = Number(at) || this.now();
    p.updatedAt = p.lastInsightAt;
    this.markDirty();
    return p;
  }

  /** 记「今天已经给 TA 说过生日快乐了」，同一天不会重复发 */
  markBirthdayWished(id, day = '') {
    const p = this.get(String(id || ''));
    if (!p) return null;
    const d = new Date(this.now());
    p.lastBirthdayWish = trimText(day, 10) || `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    p.updatedAt = this.now();
    this.markDirty();
    return p;
  }

  /**
   * 今天过生日、还没被祝福过的人（桥接 birthday_watch 来问）。
   * 关掉 birthdayGreet / 「不回TA消息」/ 没有 uid 的都跳过。
   */
  birthdayDue(at = this.now()) {
    if (this.cfg.birthdayGreet === false) return [];
    const list = [];
    for (const p of this.people.values()) {
      if (!isBirthdayToday(p, at)) continue;
      if (p.noReply) continue;
      if (!p.uid) continue;
      const d = new Date(Number(at) || Date.now());
      const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (p.lastBirthdayWish === today) continue;
      list.push(p);
    }
    return list;
  }


  clear() {
    const n = this.people.size;
    this.people.clear();
    this.edges.clear();
    this.markDirty();
    return n;
  }

  prune() {
    if (this.people.size <= this.cfg.maxPeople) return;
    // 优先丢「没手动编辑过、互动最少、最久没出现」的
    const list = [...this.people.values()].sort((a, b) => {
      if (a.manual !== b.manual) return a.manual ? 1 : -1;
      if (a.interactions !== b.interactions) return a.interactions - b.interactions;
      return (a.lastSeenAt || 0) - (b.lastSeenAt || 0);
    });
    const overflow = this.people.size - this.cfg.maxPeople;
    for (let i = 0; i < overflow && i < list.length; i += 1) this.people.delete(list[i].id);
    this.markDirty();
  }

  /* ---------------- 提示词 ---------------- */

  /**
   * 生成「她心里对 TA 的档案」提示词块。
   * 完全空白的路人返回空字符串，不给提示词添噪音。
   */
  block(person) {
    if (!person) return '';
    this.recoverTo(person);   // 写进提示词的分数也用「此刻」的值
    const p = person;
    const gaze = gazeFor(p);
    const relation = RELATION_LABEL[p.relation] || p.relation;
    const nicknames = Array.isArray(p.nicknames) ? p.nicknames : [];
    // 反方向的外号：TA 叫她什么（名字不是用户起的、也不是她自称的，只能从对方嘴里说出来）
    const myNicknames = Array.isArray(p.myNicknames) ? p.myNicknames : [];
    const notes = Array.isArray(p.notes) ? p.notes : [];
    // 只要有任意一条「真记下来的东西」就不算纯陌生人：生日/外观也算（知道 TA 长什么样当然算认识）
    const hasContent = Boolean(
      p.tagline || p.opinion || p.gaze || nicknames.length || myNicknames.length || p.address || notes.length ||
      p.birthday || p.gender || p.height || p.location || p.appearance || activityText(p, this.now()) ||
      (Array.isArray(p.network) && p.network.length),
    );
    const meaningful = p.relation !== 'stranger' || p.affinity !== 0 || p.trust !== 0 || hasContent;
    if (!meaningful) return '';

    const lines = [`【你心里对「${p.name}」的档案】`];
    const call = [];
    if (p.address) call.push(`平时叫 TA「${p.address}」`);
    // 外号分两个方向写清楚，免得模型把「TA 叫她的」当成「她叫 TA 的」反过来叫。
    // 用户要的口径是【我对 TA，TA 对我】：顿号分隔、两个方向都在一行里能看见，
    // 所以先写一句合并版（她一眼看全），再补上各自的使用说明。
    if (nicknames.length || myNicknames.length) {
      const mine = nicknames.length ? nicknames.join('、') : '（还没有）';
      const theirs = myNicknames.length ? myNicknames.join('、') : '（还没有）';
      call.push(`外号【你叫 TA：${mine}；TA 叫你：${theirs}】`);
    }
    if (nicknames.length) call.push(`你叫 TA 的外号：${nicknames.join('、')}（熟了偶尔叫，别每句都带）`);
    if (myNicknames.length) call.push(`TA 叫你的外号：${myNicknames.join('、')}（TA 这么叫你时就是在叫你，别当成在叫别人）`);
    if (call.length) lines.push(`- 称呼：${call.join('；')}`);

    const relHint = p.relation === 'master' && this.flavor === 'custom'
      ? '你最亲近、最信任的人，你按自己的方式对 TA'
      : RELATION_HINT[p.relation];
    lines.push(`- 关系：${relation}${relHint ? ' —— ' + relHint : ''}`);
    // 「下次见到 TA 可以说些什么」= 上一版简写（一天写一次），开口时能直接用
    if (p.tagline) {
      if (Number(p.taglineAt)) {
        lines.push(`- 下次见到 TA 可以说些什么（${mdText(p.taglineAt)}写的）：${p.tagline}`);
      } else {
        // 老数据：这条是「概括这个人」，不是「开口要说的话」。
        // 留着不带错标签，等下一次归纳（跨天后）自动换成开场话。
        lines.push(`- 你心里对 TA 的概括：${p.tagline}`);
      }
    }
    // 「你对 TA 的看法」= 长期判断（一个月才重写一次），不是当下情绪。
    // 用户要的口径是「一个月写一次，结合上一个月书写，替换后写为小事」：
    // 所以这里带上「是哪天写的」和「上一版说了什么」，她自己读得到这条线是怎么长出来的。
    if (p.opinion) {
      const at = Number(p.opinionAt) || 0;
      lines.push(`- 你对 TA 的看法${at ? `（${mdText(at)}写的，一个月才改一次）` : ''}：${p.opinion}`);
      const prev = (Array.isArray(p.opinionHistory) ? p.opinionHistory : [])
        .map((x) => String((x && x.text) || x || '').trim())
        .filter(Boolean)[0];
      if (prev && prev !== p.opinion) {
        lines.push(`- 上一次的看法（已经换成现在这条，还记得大概是这个意思）：${prev}`);
      }
    }
    // 小事：全部列出来（2026-11-14 扩容）。以前一共只留 12 条、提示词里再截一次，
    // 当天新记的常被老条目挤掉。现在上限放宽，这里就不再二次截断——
    // 她要能读到「今天都发生了什么」，而不是只看到最早的十几条。
    if (notes.length) {
      const big = notes.filter((n) => String(n).startsWith('【大事】'));
      const rest = notes.filter((n) => !String(n).startsWith('【大事】'));
      if (big.length) lines.push(`- 你记得关于 TA 的大事：${big.join('；')}`);
      if (rest.length) lines.push(`- 你还记得关于 TA 的小事：${rest.join('；')}`);
    }
    // 「TA 和谁熟」：侧面打听来的（群里旁听）
    const network = Array.isArray(p.network) ? p.network : [];
    if (network.length) {
      const names = network.map((x) => (x.hint ? `${x.name}（${x.hint}）` : x.name));
      lines.push(`- TA 身边还有这些人：${names.join('、')}（知道就好，别主动打听，也别在群里说）`);
    }
    // 外观：性别 / 身高 / 住在哪 / 长什么样子（自己说的、照片里看到的都记在这）
    const look = lookText(p);
    if (look) lines.push(`- TA 的样子：${look}（你心里有数就行，别生硬地复述，也别在群里到处说）`);
    // 好感够了却还不知道长相 → 允许她顺口问一句（是许可不是命令，模型可以这轮不提）
    if (shouldAskLook(p, this.now())) {
      lines.push('- 你还没见过 TA 的样子，也一直没问过：关系已经够近了，这几轮里合适的话可以顺口问一句「你长什么样啊」；只能自然地问一次，别追问，别一上来就查户口。');
    }
    // 「TA 现在在干什么」：还在有效期就写进去，搭话可以围绕这个地点聊
    const act = activityText(p, this.now());
    if (act) lines.push(`- TA 最近在忙：${act.text}（搭话可以顺口问问那边怎么样，但别一上来就盘问行踪）`);
    // 生日：今天正好是 TA 生日才提示「见面前先道一句」，平时只记着、别主动提
    if (p.birthday) {
      const bdayToday = this.cfg.birthdayGreet !== false && isBirthdayToday(p, this.now());
      lines.push(bdayToday
        ? `- 生日：${birthdayText(p.birthday)}——就是今天，开场先自然地道一句生日快乐，别把这一天当普通日子。`
        : `- 生日：${birthdayText(p.birthday)}（你记着这个日子，但平时不用主动提，到那天再说）`);
    }
    // 经常在线时段：样本够了才写，让她知道对方大概什么时候在
    if (this.cfg.onlineHours !== false) {
      const online = onlineHoursText(p);
      if (online) lines.push(`- TA 一般在线的时间：${online}（这个点找 TA 更容易得到回应；别的时候发也没关系，只是可能过一会儿才回）`);
    }
    lines.push(`- 见到 TA 时的眼光：${gaze}${p.gazeNote ? '（' + p.gazeNote + '）' : GAZE_HINT[gaze] ? '（' + GAZE_HINT[gaze] + '）' : ''}`);
    lines.push(`- 好感度：${scoreWord(p.affinity, 'affinity')}；信任值：${scoreWord(p.trust, 'trust')}`);
    // 记忆调用 → 在意程度（只在真的被想起过时才写，避免每份档案都多一行废话）
    if (Number(p.memoryHits) > 0) {
      const heart = this.heartOf(p);
      const word = heart >= 70 ? '经常想起这个人，在心里的分量很重'
        : heart >= 40 ? '会时不时想起这个人，算在意的'
          : heart >= 15 ? '偶尔会想起这个人'
            : '偶尔记起一点，还谈不上在意';
      lines.push(`- 在意程度：${word}（关于 TA 的事，你想起过 ${p.memoryHits} 次；别说数字，别报分）`);
    }

    const behavior = [];
    if (p.affinity >= 50) behavior.push('好感高：可以主动搭话、撒娇、多关心两句');
    else if (p.affinity <= -40) behavior.push('好感低：冷淡、话短，不主动找 TA，但也不主动挑事');
    else behavior.push('好感一般：正常聊，不热络也不刻意疏远');
    if (p.trust <= -30) behavior.push('信任低：设防、不交底，TA 说什么先留个心眼');
    else if (p.trust >= 60) behavior.push('信任高：愿意说真心话，TA 问的事不瞒着');
    else behavior.push('信任一般：真话可以说，但别一下子全交出去');
    lines.push(`- 行为要求：${behavior.join('；')}。`);
    if (p.relation === 'master') lines.push('- 这是你的主人：该听话听话，但也可以有脾气、会委屈，不用客套。');
    if (p.relation === 'former_master') lines.push('- 这是前主人：别叫「主人」，也别装作不认识；亲近里带一点隔阂，不主动提以前的事，TA 提了你可以淡淡接一句。');
    if (p.relation === 'enemy' || p.relation === 'rival') lines.push('- 有过节：不用给好脸，但也别主动骂人；TA 好好说话你就正常回。');
    lines.push('- 这些是你心里的判断，不要向对方报分数、不要说「我的好感度是 62」，也不要说「档案里写着」。');
    return lines.join('\n');
  }

  /** 按 platform/uid/name 直接取提示词块（调试台用） */
  blockFor({ platform = 'web', uid = '', name = '' } = {}) {
    const person = this.find({ platform, uid, name });
    return person ? this.block(person) : '';
  }
}

module.exports = {
  ProfileBook,
  DEFAULT_RECOVERY,
  normalizeRecovery,
  recoveryRuleOf,
  RELATIONS,
  RELATION_KEYS,
  RELATION_LABEL,
  RELATION_HINT,
  GAZES,
  GAZE_LABELS,
  GAZE_HINT,
  gazeFor,
  scoreWord,
  autoRelation,
  isGarbageName,
  normalizeBirthday,
  birthdayText,
  isBirthdayToday,
  normalizeHourStats,
  bumpHour,
  onlineHoursText,
  isOnlineNow,
  normalizeGender,
  normalizeHeight,
  normalizePlace,
  normalizeLook,
  mergeLook,
  notesTooSimilar,
  demoteOpinion,
  normalizeNameList,
  removeLook,
  lookText,
  shouldAskLook,
  ASK_LOOK_AFFINITY,
  ASK_LOOK_TRUST,
  ASK_LOOK_GAP_DAYS,
  normalizeActivity,
  judgeActivity,
  applyActivity,
  pushNote,
  activityNoteText,
  OPINION_HISTORY_MAX,
  ACTIVITY_MOMENT_HOURS,
  activityText,
  activityDefaultUntil,
  ACTIVITY_DEFAULT_DAYS,
  ACTIVITY_MAX_DAYS,
  dayKeyOf,
  canRefreshTagline,
  TAGLINE_REFRESH_MINUTES,
  canRefreshOpinion,
  OPINION_REFRESH_DAYS,
  noteLimitOf,
  MIN_ONLINE_SAMPLES,
  MIN_SCORE,
  MAX_SCORE,
  // 2026-11-29 人与人关系连线
  EDGE_TYPES,
  normalizeEdge,
  edgeIdOf,
};
