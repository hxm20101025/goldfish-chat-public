'use strict';

/**
 * 艾宾浩斯遗忘曲线记忆（Ebbinghaus forgetting curve）。
 *
 * 这里管的是「长期记忆」：她说记住的事、对方自报的事实、你手动记的笔记。
 * 每条记忆都有独立的记忆强度（stability）和复习时间，规则严格按艾宾浩斯：
 *
 *   保留率  R = k / ((log10(t / S))^c + k)      t = 距上次复习的分钟数，S = 记忆强度
 *   参数    c = 1.25，k = 1.84（艾宾浩斯 1885 年无意义音节实验的拟合值）
 *
 * 这个公式在 S=1 时给出的保留率：20 分钟 57%、1 小时 47%、1 天 30%、6 天 25%、31 天 21%，
 * 和原实验（58 / 44 / 33 / 25 / 21）基本对得上。
 *
 * 复习会拉高强度：S *= 1 + 2.4 * (1 - R)，也就是「快忘的时候复习，记得最牢」；
 * 下一次复习时间由公式反解（保留率掉到 reviewTarget 需要多久），所以间隔会一次次变长。
 * 保留率跌破 forgetThreshold 就归档遗忘（写进 forgotten，可手动恢复），同时通知
 * onForget 把 store.json 里对应的旧笔记删掉，避免「嘴上说忘了、小本本还留着」。
 */
const fs = require('node:fs');
const path = require('node:path');
// topic.js 不 require 任何本地模块，这里引它不会造成循环依赖。
// 只借它的 isDescriptiveNoise：判断一句「记忆」其实是系统的图片/表情包白描。
const { isDescriptiveNoise } = require('./topic');
// profiles.js 也只 require 了 node 内置模块，同样不会成环。
// 借它的 notesTooSimilar：档案小事和长期记忆是同一批内容，去重规则要一致。
const { notesTooSimilar } = require('./profiles');

const MINUTE = 60000;
const DAY = 86400000;

/** 艾宾浩斯公式参数 */
const EBB_C = 1.25;
const EBB_K = 1.84;
/** 复习一次，记忆强度最多涨多少（快忘时接近这个值） */
const REVIEW_GAIN = 2.4;
/** 记忆强度的上下限，防止数值失控（下限压到 0.02，让「小事」能在 1 天内跌破遗忘线） */
const MIN_STABILITY = 0.02;
const MAX_STABILITY = 5000;
/** 参考复习点（分钟）：界面上用来解释「什么时候该复习」 */
const REVIEW_STEPS_MIN = [5, 30, 12 * 60, 24 * 60, 2 * 24 * 60, 4 * 24 * 60, 7 * 24 * 60, 15 * 24 * 60, 30 * 24 * 60, 60 * 24 * 60, 120 * 24 * 60, 240 * 24 * 60];

const SAVE_DEBOUNCE_MS = 800;

function clamp(n, min, max) {
  const v = Number(n);
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

function trimText(text, max = 180) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
}

/** 比较两条记忆是不是同一件事（去掉标点空格，容忍几个字的差别） */
function normalizeMemory(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

/**
 * 老数据里群记忆的文本是写死的「他说：xxx」——不管是谁说的都是这三个字
 * （2026-11-13 之前的 bot.js 就是这么写的）。说话人现在单独存在 item.name 里，
 * 文本里这段前缀就成了噪音，读的时候统一摘掉。
 *
 * 顺带把长链接压成 `（链接 b23.tv）`：老条目里存着整串
 * `分享了一个链接：看到我你似乎很意外啊 https://b23.tv/ujtMmtk?share_medium=andro`，
 * 大半字的额度都给了用不上的参数。
 */
function stripSpeakerPrefix(text) {
  return String(text || '')
    .replace(/^(他说|她说|他讲|她讲|他说过|她说过)[:：]\s*/, '')
    .replace(/https?:\/\/([^\s/]+)\S*/gi, '（链接 $1）');
}

/**
 * 记忆里存的说话人名字可能是 UIA 抓下来的脏东西（`wxid_xxx`、`wechatu:xxx`），
 * 直接印在提示词里会让她把这一串当成人的昵称。认不出人话的一律退回「群友」。
 */
function cleanSpeakerName(name) {
  const raw = String(name || '').trim();
  if (!raw) return '群友';
  if (/wxid|^wechatu|^wechat:|^\d+$/.test(raw)) return '群友';
  return raw.slice(0, 20);
}

/**
 * 两条记忆讲的是不是同一回事（粗粒度）。
 *
 * 档案笔记会反复归纳同一件事，只是每次说法不同：
 * 「聊天常连发各种表情包」「爱用连发流泪表情刷屏」「连发爱心和流泪表情刷屏」
 * 「爱连发流泪表情刷屏」——四条其实是一个特点。真实数据里一个人 53 条记忆，
 * 有一半是这种换词重写。放进提示词只会把真正有用的内容挤掉。
 *
 * 用 2-gram 集合的重合度（Jaccard）粗判：重合过半就当成同一件事。
 */
function bigramsOf(text) {
  const s = normalizeMemory(text).slice(0, 80);
  const out = new Set();
  for (let i = 0; i + 1 < s.length; i += 1) out.add(s.slice(i, i + 2));
  return out;
}
function tooSimilar(a, b) {
  if (!a.size || !b.size) return false;
  let shared = 0;
  for (const g of a) if (b.has(g)) shared += 1;
  const union = a.size + b.size - shared;
  return union > 0 && shared / union >= 0.45;
}

function sameMemory(a, b) {
  const x = normalizeMemory(a);
  const y = normalizeMemory(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length >= 2 && long.includes(short) && long.length - short.length <= 4) return true;
  return false;
}

/** 印象越深，初始强度越高：普通 1，重要 2.2，刻骨铭心 4.6 */
function importanceToStability(importance) {
  const n = clamp(importance, 1, 3);
  return Math.pow(2.2, n - 1);
}

/**
 * 人物档案「小事」的初始强度，专门压低，让它们 1 天内忘掉。
 * 玩笑(1)→0.03（约 0.6 天忘）、小事(2)→0.045（约 1 天忘）、大事(3)→4.6（和普通记忆一样牢，约 3 个月）。
 * 保留率跌破 forgetThreshold(0.22) 才算忘，反解公式：忘掉所需分钟 ≈ 30425 × 强度。
 */
function noteStabilityOf(importance) {
  const n = clamp(importance, 1, 3);
  if (n === 3) return importanceToStability(3);
  if (n === 2) return 0.045;
  return 0.03;
}

/**
 * 保留率（0~1）。
 * @param {number} elapsedMs 距上次复习的毫秒数
 * @param {number} stability 记忆强度（1 = 普通人刚记住一件事）
 */
function retentionAt(elapsedMs, stability = 1) {
  const s = clamp(stability, MIN_STABILITY, MAX_STABILITY);
  const minutes = Math.max(0, Number(elapsedMs) || 0) / MINUTE / s;
  // 1 分钟以内按「还完全记得」处理，公式在 log(0) 附近没有意义
  if (minutes <= 1) return 1;
  const lg = Math.log10(minutes);
  const r = EBB_K / (Math.pow(lg, EBB_C) + EBB_K);
  return clamp(r, 0, 1);
}

/**
 * 反解公式：保留率掉到 target 需要多少分钟（再乘记忆强度）。
 * target=0.6、S=1 时约 15 分钟，和「20 分钟忘掉四成」的直觉一致。
 */
function minutesForRetention(target = 0.6, stability = 1) {
  const t = clamp(target, 0.05, 0.95);
  const s = clamp(stability, MIN_STABILITY, MAX_STABILITY);
  const x = EBB_K * (1 / t - 1);
  const log10Minutes = Math.pow(x, 1 / EBB_C);
  return Math.pow(10, log10Minutes) * s;
}

/** 下一次复习间隔（毫秒），限制在 5 分钟 ~ 240 天之间 */
function reviewIntervalMs(stability = 1, target = 0.6) {
  const minutes = minutesForRetention(target, stability);
  return clamp(minutes * MINUTE, 5 * MINUTE, 240 * DAY);
}

/** 按复习前的保留率涨记忆强度：越接近忘记时复习，涨得越多 */
function growStability(stability, retentionBefore) {
  const s = clamp(stability, MIN_STABILITY, MAX_STABILITY);
  const gain = 1 + REVIEW_GAIN * clamp(1 - clamp(retentionBefore, 0, 1), 0.05, 1);
  return clamp(s * gain, MIN_STABILITY, MAX_STABILITY);
}

/** 保留率 → 提示词里的说法（不给模型看百分比，只给「清楚 / 有点模糊 / 快忘了」） */
function clarityLabel(retention) {
  const r = clamp(retention, 0, 1);
  if (r >= 0.8) return '记得很清楚';
  if (r >= 0.55) return '记得';
  if (r >= 0.35) return '有点模糊，别说得太肯定';
  return '快忘了，只能说「好像」';
}

function statusOf(retention, threshold = 0.22) {
  const r = clamp(retention, 0, 1);
  if (r <= threshold) return 'would_forget';
  if (r >= 0.8) return 'clear';
  if (r >= 0.55) return 'fresh';
  if (r >= 0.35) return 'fading';
  return 'vague';
}

class MemoryCurve {
  constructor({ file, logger = null, config = {}, now = () => Date.now() } = {}) {
    this.file = file || '';
    this.logger = logger;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.cfg = {
      enabled: config.enabled !== false,
      forgetThreshold: clamp(config.forgetThreshold == null ? 0.22 : config.forgetThreshold, 0.05, 0.8),
      reviewTarget: clamp(config.reviewTarget == null ? 0.6 : config.reviewTarget, 0.3, 0.95),
      maxItems: clamp(config.maxItems == null ? 3000 : config.maxItems, 10, 20000),
      maxForgotten: clamp(config.maxForgotten == null ? 200 : config.maxForgotten, 0, 2000),
      // autoForget=false（新默认）：跌破遗忘线只做记号、不归档，记忆留着还能被读到；
      // true 则恢复老行为——真忘，档案里的小事跟着一起删。
      autoForget: config.autoForget === true,
      // 【2026-11-22 用户反馈「重要的事今早就遗忘」的三个成因，这里都能调】
      //
      // ① hitsBonusCap：这条记忆被「想起来」过多少次越多，排名越靠前，但加成要封顶。
      //    以前是 0.15 × log2(1+hits) 无上限，一条被想起来 1170 次的废话能加 1.53 分，
      //    而保留率满分才 1.0 分 —— 结果是几句口头禅永远霸榜，
      //    从没被想起过的【大事】排到第 35~124 名，永远进不了「想起 8 条」的配额。
      //    现在默认封顶 0.45（不到保留率的一半），老条目仍然优先，但压不死新事。
      hitsBonusCap: clamp(config.hitsBonusCap == null ? 0.45 : config.hitsBonusCap, 0, 3),
      // ② importanceWeight：以前【大事】和【玩笑】在回忆里完全平等（importance 根本不参与打分）。
      //    现在按 (importance - 2) × 权重 加减：大事 +0.25、小事 0、玩笑 -0.25。
      importanceWeight: clamp(config.importanceWeight == null ? 0.25 : config.importanceWeight, 0, 1),
      // ③ importantQuota：不管排名怎么算，先给 importance=3 的【大事】留几个固定名额。
      //    默认 2 条（回忆 8 条里至少 2 条是真正要紧的事）。
      //    设 0 = 关掉保底，完全按分数排。
      importantQuota: clamp(config.importantQuota == null ? 2 : config.importantQuota, 0, 10),
    };
    this.items = [];
    this.forgotten = [];
    this.imported = false;
    this.onForget = null;
    this.dirty = false;
    this.saveTimer = null;
    this.load();
  }

  /* ---------------- 读写盘 ---------------- */

  load() {
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
      this.items = (Array.isArray(raw.items) ? raw.items : []).map((it) => this.normalizeItem(it)).filter(Boolean);
      this.forgotten = (Array.isArray(raw.forgotten) ? raw.forgotten : []).map((it) => this.normalizeItem(it)).filter(Boolean);
      this.imported = Boolean(raw.imported);
      // 注意：raw.config 只作为存档参考，不覆盖当前 config.json 的值。
      // 否则用户在配置里改了遗忘线，存档里的旧值会一直把它盖住。
    } catch (err) {
      if (err.code !== 'ENOENT' && this.logger) this.logger.warn('记忆曲线文件读取失败，先用空记忆：' + err.message);
    }
  }

  normalizeItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    // 老数据把说话人写死在文本里（「他说：…」），读进来就摘掉，
    // 之后新写的都只存内容、说话人放 name 字段。
    const text = trimText(stripSpeakerPrefix(raw.text), 180);
    if (!text) return null;
    const now = this.now();
    const createdAt = Number(raw.createdAt) || now;
    const lastReviewAt = Number(raw.lastReviewAt) || createdAt;
    return {
      id: String(raw.id || this.newId()),
      text,
      // note = 人物档案里的「小事」：跟着人走、也按曲线衰减（2026-11-07）
      kind: ['fact', 'preference', 'promise', 'event', 'manual', 'import', 'note'].includes(raw.kind) ? raw.kind : 'fact',
      importance: clamp(raw.importance == null ? 2 : raw.importance, 1, 3),
      uid: String(raw.uid || '').slice(0, 120),
      name: String(raw.name || '').slice(0, 60),
      key: String(raw.key || '').slice(0, 200),
      source: String(raw.source || 'auto').slice(0, 20),
      // scope=person：这条记忆跟着「人」走，在群里听到的、私聊里听到的都能被想起来
      scope: raw.scope === 'person' ? 'person' : 'chat',
      // via：这条是从哪儿听来的（群名 / 私聊名），只在提示词里做说明，不参与规则
      via: String(raw.via || '').slice(0, 40),
      createdAt,
      updatedAt: Number(raw.updatedAt) || createdAt,
      lastReviewAt,
      nextReviewAt: Number(raw.nextReviewAt) || lastReviewAt + reviewIntervalMs(Number(raw.stability) || 1, this.cfg.reviewTarget),
      reps: clamp(raw.reps || 0, 0, 10000),
      lapses: clamp(raw.lapses || 0, 0, 10000),
      // hits = 这条记忆被「想起来」过几次：调用越多，人和事在她心里越重
      hits: clamp(raw.hits || 0, 0, 100000),
      lastHitAt: Number(raw.lastHitAt) || 0,
      // 群 → 私聊：这条记忆被哪些私聊「认领」过（同一份记忆，不复制）
      adoptedTo: Array.isArray(raw.adoptedTo) ? raw.adoptedTo.slice(-20).map((x) => String(x).slice(0, 200)) : [],
      stability: clamp(raw.stability == null ? 1 : raw.stability, MIN_STABILITY, MAX_STABILITY),
      // autoForget=false 时，跌破遗忘线只打这个记号，条目本身留着
      forgetDueAt: Number(raw.forgetDueAt) || 0,
      forgottenAt: Number(raw.forgottenAt) || 0,
      forgetReason: String(raw.forgetReason || '').slice(0, 40),
    };
  }

  newId() {
    return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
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
      const payload = {
        version: 1,
        savedAt: new Date(this.now()).toISOString(),
        config: this.cfg,
        imported: this.imported,
        items: this.items,
        forgotten: this.forgotten,
      };
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, this.file);
      this.dirty = false;
    } catch (err) {
      this.logger && this.logger.error('保存记忆曲线失败：' + err.message);
    }
  }

  close() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.flush();
  }

  /* ---------------- 查询 ---------------- */

  retentionOf(item, at = this.now()) {
    const last = Number(item.lastReviewAt) || Number(item.createdAt) || at;
    return retentionAt(Math.max(0, at - last), item.stability);
  }

  get(id) {
    return this.items.find((it) => it.id === String(id)) || this.forgotten.find((it) => it.id === String(id)) || null;
  }

  active(at = this.now()) {
    return this.items.slice().sort((a, b) => this.retentionOf(b, at) - this.retentionOf(a, at));
  }

  due(at = this.now()) {
    return this.items.filter((it) => Number(it.nextReviewAt) <= at);
  }

  stats(at = this.now()) {
    const list = this.items;
    let sum = 0;
    let hits = 0;
    for (const it of list) {
      sum += this.retentionOf(it, at);
      hits += Number(it.hits) || 0;
    }
    const due = list.filter((it) => Number(it.nextReviewAt) <= at).length;
    const nextAt = list.reduce((min, it) => {
      const t = Number(it.nextReviewAt) || Infinity;
      return t < min ? t : min;
    }, Infinity);
    return {
      enabled: this.cfg.enabled,
      total: list.length,
      active: list.length,
      forgotten: this.forgotten.length,
      due,
      avgRetention: list.length ? Math.round((sum / list.length) * 100) / 100 : 0,
      nextReviewInMs: Number.isFinite(nextAt) ? Math.max(0, nextAt - at) : null,
      forgetThreshold: this.cfg.forgetThreshold,
      reviewTarget: this.cfg.reviewTarget,
      totalHits: hits,
    };
  }

  /** 给界面/接口用：带保留率、状态、下次复习还有多久 */
  list({ at = this.now(), includeForgotten = false } = {}) {
    const decorate = (it, forgotten) => {
      const retention = this.retentionOf(it, at);
      return {
        ...it,
        retention: Math.round(retention * 1000) / 1000,
        clarity: clarityLabel(retention),
        status: forgotten ? 'forgotten' : statusOf(retention, this.cfg.forgetThreshold),
        ageMs: Math.max(0, at - Number(it.lastReviewAt || it.createdAt)),
        nextReviewInMs: Math.max(0, Number(it.nextReviewAt) - at),
        wouldForget: !forgotten && retention <= this.cfg.forgetThreshold,
        hits: Number(it.hits) || 0,
        via: it.via || '',
        scope: it.scope || 'chat',
      };
    };
    const active = this.items
      .slice()
      .sort((a, b) => this.retentionOf(b, at) - this.retentionOf(a, at))
      .map((it) => decorate(it, false));
    if (!includeForgotten) return active;
    const gone = this.forgotten.slice().reverse().map((it) => decorate(it, true));
    return active.concat(gone);
  }

  /* ---------------- 写入 ---------------- */

  /**
   * 记住一件事。同一件事重复说只算一次复习，不会堆一堆重复条目。
   * @param {object} opts scope:'chat'|'person' —— person 表示「跟着这个人走」，
   *        在群里听到的也存成 person，等他来私聊时能被想起来（群 → 私聊的记忆桥）
   * @param {string} opts.via 从哪儿听来的（群名 / 私聊名），写进提示词里做说明
   * @param {boolean} opts.natural 重复记住时算不算「自然复习」。
   *        true（默认）= 聊天里又提了一次，到复习点就拉高强度；
   *        false = 档案同步 / 批量导入这类「只是把已有的东西再写一遍」，不涨强度。
   * @returns {{item: object, duplicate: boolean}|null}
   */
  remember({ text, kind = 'fact', importance = 2, uid = '', name = '', key = '', source = 'auto', scope = 'chat', via = '', at = this.now(), natural = true } = {}) {
    const clean = trimText(text);
    if (!clean) return null;
    const now = Number(at) || this.now();
    const owner = String(uid || '').slice(0, 120);
    const existing = this.items.find((it) => (!owner || it.uid === owner) && sameMemory(it.text, clean));
    if (existing) {
      existing.updatedAt = now;
      if (!existing.name && name) existing.name = String(name).slice(0, 60);
      if (!existing.key && key) existing.key = String(key).slice(0, 200);
      if (!existing.via && via) existing.via = String(via).slice(0, 40);
      // 同一条只升不降：先按 chat 存过、后来发现有主，就升级成 person
      if (scope === 'person' && existing.scope !== 'person') existing.scope = 'person';
      // 又提了一次 = 一次自然复习；还没到复习点就不动强度，避免刷一句话就把记忆练满。
      //
      // 2026-11-22 用户问「为什么保存档案也会自动复习」：
      // 人物档案的同步（noteSync.syncNotesToCurve）也是走这个函数，它每保存一次档案
      // 就把全部小事重新 remember 一遍 —— 只要哪条过了复习点，就白拿一次复习。
      // 而小事的复习间隔公式算出来是 0.45~0.68 分钟，被 clamp 到 5 分钟下限，
      // 于是「过了复习点」永远成立：点一次「保存档案」= 上百条小事集体变牢一次。
      // 现在把「保存档案」这类同步标成 natural=false：只更新字段，不算复习。
      // 真正的自然复习（聊天里又提了一次）仍然 natural=true，行为不变。
      if (natural && Number(existing.nextReviewAt) <= now) this.review(existing, { at: now });
      else this.markDirty();
      return { item: existing, duplicate: true };
    }
    const stability = kind === 'note' ? noteStabilityOf(importance) : importanceToStability(importance);
    const item = this.normalizeItem({
      id: this.newId(),
      text: clean,
      kind,
      importance,
      uid: owner,
      name,
      key,
      source,
      scope,
      via,
      createdAt: now,
      updatedAt: now,
      lastReviewAt: now,
      nextReviewAt: now + reviewIntervalMs(stability, this.cfg.reviewTarget),
      reps: 0,
      lapses: 0,
      stability,
    });
    this.items.push(item);
    this.enforceLimit(now);
    this.markDirty();
    return { item, duplicate: false };
  }

  /** 复习：拉高强度、推远下一次复习时间 */
  review(itemOrId, { at = this.now() } = {}) {
    const item = typeof itemOrId === 'string' ? this.get(itemOrId) : itemOrId;
    if (!item) return null;
    const now = Number(at) || this.now();
    const before = this.retentionOf(item, now);
    item.stability = growStability(item.stability, before);
    item.reps += 1;
    item.lastReviewAt = now;
    item.updatedAt = now;
    item.nextReviewAt = now + reviewIntervalMs(item.stability, this.cfg.reviewTarget);
    // 从遗忘区捡回来的，放回活跃列表
    if (item.forgottenAt) {
      item.forgottenAt = 0;
      item.forgetReason = '';
      this.forgotten = this.forgotten.filter((x) => x.id !== item.id);
      if (!this.items.some((x) => x.id === item.id)) this.items.push(item);
    }
    this.markDirty();
    return item;
  }

  /** 遗忘：移出活跃列表，留在 forgotten 里可恢复 */
  forget(itemOrId, reason = 'curve') {
    const item = typeof itemOrId === 'string' ? this.get(itemOrId) : itemOrId;
    if (!item || item.forgottenAt) return null;
    const idx = this.items.findIndex((x) => x.id === item.id);
    if (idx >= 0) this.items.splice(idx, 1);
    item.forgottenAt = this.now();
    item.forgetReason = String(reason || 'curve').slice(0, 40);
    this.forgotten.push(item);
    if (this.forgotten.length > this.cfg.maxForgotten) {
      this.forgotten.splice(0, this.forgotten.length - this.cfg.maxForgotten);
    }
    this.markDirty();
    try {
      if (typeof this.onForget === 'function') this.onForget(item);
    } catch (err) {
      this.logger && this.logger.warn('遗忘回调失败：' + (err && err.message));
    }
    return item;
  }

  restore(id, { at = this.now() } = {}) {
    const item = this.forgotten.find((x) => x.id === String(id));
    if (!item) {
      // autoForget=false 时条目没被挪进 forgotten，只是在 items 里挂了个 forgetDueAt。
      // 这种情况「恢复」= 把记号清掉，让它重新算一遍。
      const live = this.items.find((x) => x.id === String(id));
      if (!live) return null;
      const now2 = Number(at) || this.now();
      live.forgetDueAt = 0;
      live.lastReviewAt = now2;
      live.stability = Math.max(live.stability, 1);
      this.markDirty();
      return live;
    }
    const now = Number(at) || this.now();
    this.forgotten = this.forgotten.filter((x) => x.id !== item.id);
    item.forgottenAt = 0;
    item.forgetReason = '';
    item.lastReviewAt = now;
    item.nextReviewAt = now + reviewIntervalMs(item.stability, this.cfg.reviewTarget);
    item.stability = Math.max(item.stability, 1);
    this.items.push(item);
    this.markDirty();
    return item;
  }

  /**
   * 扫描一遍，把跌破遗忘阈值的记忆归档。
   *
   * 2026-11-14 改（用户要求「不要自动复习」）：
   * 以前 tick 会真的归档，档案里的小事跟着一起删。但「自动复习」和「自动遗忘」
   * 是同一套钟摆的两头 —— 只要还在自动遗忘，就得靠自动复习来兜住，
   * 否则她昨天刚听你说的事今天就真的想不起来了，看起来像失忆。
   *
   * 现在默认只「标灰」不删：retention 跌破阈值时打一个 forgetDueAt 记号，
   * 记忆本身留着（还能读到、还能说「我记得好像」），只有主人手动清理
   * 或者条目超过 maxItems 时才会真的删。要恢复老的「真忘」行为，
   * 把 memoryCurve.autoForget 设成 true 即可。
   */
  tick(at = this.now()) {
    if (!this.cfg.enabled) return { checked: 0, forgotten: 0, marked: 0 };
    const now = Number(at) || this.now();
    let forgotten = 0;
    let marked = 0;
    for (const item of this.items.slice()) {
      if (this.retentionOf(item, now) > this.cfg.forgetThreshold) continue;
      if (!this.cfg.autoForget) {
        // 只做记号，不删。这样「说话时想不起来」和「东西没了」是两回事。
        marked += 1;
        if (!Number(item.forgetDueAt)) {
          item.forgetDueAt = now;
          this.markDirty();
        }
        continue;
      }
      this.forget(item, 'curve');
      forgotten += 1;
    }
    if (forgotten) this.logger && this.logger.info(`[记忆] 遗忘曲线归档了 ${forgotten} 条想不起来的记忆`);
    return { checked: this.items.length + forgotten, forgotten, marked };
  }

  /** 超出上限时丢掉最想不起来的那几条 */
  enforceLimit(at = this.now()) {
    if (this.items.length <= this.cfg.maxItems) return;
    const sorted = this.items.slice().sort((a, b) => this.retentionOf(a, at) - this.retentionOf(b, at));
    const overflow = this.items.length - this.cfg.maxItems;
    for (let i = 0; i < overflow; i += 1) this.forget(sorted[i], 'overflow');
  }

  /* ---------------- 给提示词 / 命令用 ---------------- */

  /**
   * 这条记忆属于当前这次对话吗。
   *
   * 规则（2026-11-13 复查）：
   *   · 同一个会话（key 相同）→ 一定算；
   *   · 没有归属人的公共记忆 → 一定算；
   *   · 私聊：关于这个人的记忆全部算 —— 他在群里说过的话，就在私聊里浮上来；
   *   · 群里：**只**算这个群自己的记忆（即同 key 那一批），
   *     既不会把私聊里的内容抖到群里，也不会把他在**别的群**说的话搬过来。
   *
   * 注意「同 key」这一条是群聊唯一入口：群里所有记忆都记在群 key 下（scope=person 只是让
   * 私聊也能认领），所以群聊的 pool 天然就是「这个群的人说过的话」，不需要再按 uid 过滤。
   */
  belongsTo(item, { uid = '', key = '', chatType = '' } = {}) {
    if (key && item.key && item.key === String(key)) return true;
    if (!item.uid) return true;
    const owner = String(uid || '');
    if (!owner || item.uid !== owner) return false;
    return chatType !== 'group';
  }

  /**
   * 回忆：挑出这次对话要想起来的几条，到复习点的顺手复习一次。
   *
   * 排序不只看「还记不记得住」，也看「被想起来过几次」：经常被调用的事排得更靠前，
   * 这既符合间隔复习的效果，也让「她在意谁」有据可依（见 personImportance）。
   * @returns {{items: object[], lines: string[], reviewed: number, hits: number}}
   */
  recall({ uid = '', key = '', name = '', limit = 8, at = this.now(), reinforce = false, chatType = '' } = {}) {
    const now = Number(at) || this.now();
    // 2026-11-14：上限从 30 放宽到 60。用户要求「当天的大小事都要能读到」，
    // 一天里能攒下的小事很容易超过 30 条，卡在 30 会出现「下午说的晚上就没了」。
    const max = clamp(limit || 8, 1, 60);
    const isGroup = chatType === 'group';
    const owner = String(uid || '');
    const pool = this.items
      .filter((it) => this.belongsTo(it, { uid, key, chatType }))
      // 系统白描（「（对方刚刚新发了一个表情包，内容是：…）」「图里是：这是一张空白图片」）
      // 不是谁说过的话。早期版本把它们当记忆存了进来，现在读的时候也挡掉，
      // 否则这些条目 retention 高、排名靠前，会把真正有内容的话挤出记忆位。
      .filter((it) => !isDescriptiveNoise(it.text))
      .map((it) => {
        const retention = this.retentionOf(it, now);
        // 0.85 的保留率 + 每次「想起」加成（log 收敛，不会让老条目永远霸榜）
        // 群里再加上一点「这次是跟谁在说话」的偏心：正在回的那个人的事优先浮上来，
        // 但不至于把别人说过的话全挤掉（只加 0.12，比记忆强度的影响小）。
        //
        // 2026-11-22 用户报「重要的事今早就遗忘」之后重排了打分：
        //   ① hits 加成封顶（默认 0.45）—— 以前无上限，1170 次的老口头禅能加 1.53 分，
        //      把从没被想起过的【大事】（第 35~124 名）永远挤在 8 条配额之外；
        //   ② importance 参与打分 —— 以前大事和玩笑完全平等，
        //      现在大事 +0.25 / 小事 0 / 玩笑 -0.25；
        //   ③ 保底名额在下面 picked 那一段单独处理。
        const own = isGroup && owner && it.uid === owner ? 0.12 : 0;
        const hits = Number(it.hits) || 0;
        const hitsBonus = Math.min(this.cfg.hitsBonusCap, 0.15 * Math.log2(1 + hits));
        const imp = Number(it.importance) || 2;
        const impBonus = (imp - 2) * this.cfg.importanceWeight;
        const score = retention + hitsBonus + own + impBonus;
        return { item: it, retention, score };
      })
      .sort((a, b) => b.score - a.score);

    // 最多两条「快忘了」的：全塞模糊记忆会让回答变得不可靠
    // 群里还限制「同一个人的记忆最多占几条」，否则一个人话多就把整块记忆位占了
    // 再挡一层：意思重复的只留排名最高的那条（档案反复归纳同一件事，说法不一样）
    const picked = [];
    let vague = 0;
    const perPerson = new Map();
    const perPersonMax = isGroup ? Math.max(2, Math.ceil(max / 2)) : max;
    const seenGrams = [];
    const tryPick = (row) => {
      if (row.retention < 0.55) {
        if (vague >= 2) return false;
        vague += 1;
      }
      if (isGroup) {
        const who = String(row.item.uid || '');
        const n = perPerson.get(who) || 0;
        if (n >= perPersonMax) return false;
        perPerson.set(who, n + 1);
      }
      const grams = bigramsOf(row.item.text);
      if (seenGrams.some((g) => tooSimilar(g, grams))) return false;
      // 同一件事换个说法的不重复出现（「连发爱心和流泪表情刷屏」 vs 「爱用连发流泪表情刷屏」）
      if (picked.some((r) => notesTooSimilar(r.item.text, row.item.text))) return false;
      seenGrams.push(grams);
      picked.push(row);
      return true;
    };

    // 【大事保底名额】2026-11-22 用户报「重要的事今早就遗忘」：
    // 分数排序是「谁常被想起来谁靠前」，而【大事】恰恰是「只发生过一两次、
    // 所以 hits=0」的那种 —— 越要紧越排不上，8 条配额里一条都进不去。
    // 所以先按分数给 importance=3 的条目留 importantQuota 个名额（默认 2 个），
    // 剩下的名额再按分数正常填。设 importantQuota=0 可关掉这个保底。
    const quota = Math.max(0, Math.min(this.cfg.importantQuota, max));
    if (quota > 0) {
      for (const row of pool) {
        if (picked.length >= quota) break;
        if ((Number(row.item.importance) || 2) < 3) continue;
        if (picked.some((r) => r.item.id === row.item.id)) continue;
        if (tryPick(row) && picked.length >= quota) break;
      }
    }
    for (const row of pool) {
      if (picked.length >= max) break;
      if (picked.some((r) => r.item.id === row.item.id)) continue;
      tryPick(row);
    }

    let reviewed = 0;
    for (const row of picked) {
      // 被想起来一次就记一次「调用」：这是「在不在意」的依据
      row.item.hits = clamp((Number(row.item.hits) || 0) + 1, 0, 100000);
      row.item.lastHitAt = now;
      if (reinforce && Number(row.item.nextReviewAt) <= now) {
        this.review(row.item, { at: now });
        reviewed += 1;
      }
    }
    if (picked.length) this.markDirty();

    const lines = picked.map((row) => {
      // 群聊里必须写清「谁说的」：一个群里七八个人说话，全都只写内容的话，
      // 模型根本分不清哪句是谁说的（更别说把数字、型号记到对的人头上）。
      // 私聊里只有对面一个人，就不用每条都贴名字，只在提到别人时才标。
      const otherSpeaker = Boolean(uid) && row.item.uid !== String(uid);
      const needWho = chatType === 'group' || otherSpeaker;
      const who = needWho ? `${cleanSpeakerName(row.item.name)}：` : '';
      const from = row.item.via ? `（在「${row.item.via}」里说过）` : '';
      const label = clarityLabel(row.retention);
      return `${who}${stripSpeakerPrefix(row.item.text)}${from}（${label}）`;
    });
    return {
      items: picked.map((row) => ({
        ...row.item,
        retention: Math.round(row.retention * 1000) / 1000,
        vague: row.retention < 0.55,
      })),
      lines,
      reviewed,
      hits: picked.length,
    };
  }

  /**
   * 这次回忆涉及的人：给「心中重要程度」提供依据。
   * @returns {Map<string, number>} uid -> 这次被想起来的条数
   */
  recallByPerson(items = []) {
    const out = new Map();
    for (const it of items || []) {
      if (!it || !it.uid) continue;
      out.set(it.uid, (out.get(it.uid) || 0) + 1);
    }
    return out;
  }

  /**
   * 一个人在她心里的「重要程度」0~100，由他的记忆被调用得多不多决定：
   *   · 每多被想起一次，权重按 log 增长（不会刷几次就爆表）；
   *   · 越久没被调用，权重越低（记忆本身也在按曲线衰减）；
   *   · 快忘掉的条目贡献很小。
   */
  personImportance(uid, at = this.now()) {
    const owner = String(uid || '');
    if (!owner) return { score: 0, hits: 0, items: 0, lastHitAt: 0 };
    let raw = 0;
    let hits = 0;
    let count = 0;
    let lastHitAt = 0;
    for (const it of this.items) {
      if (it.uid !== owner) continue;
      count += 1;
      const h = Number(it.hits) || 0;
      hits += h;
      if (Number(it.lastHitAt) > lastHitAt) lastHitAt = Number(it.lastHitAt);
      // 没被想起过的记忆只给一点点基础分（她确实记着这个人）
      const retention = this.retentionOf(it, at);
      raw += (0.35 + Math.log2(1 + h) * 0.55) * Math.pow(retention, 0.6) * (Number(it.importance) || 2) / 2;
    }
    // 3 条上下就到 50 分左右，10 条以上接近满分
    const score = Math.round(clamp(100 * (1 - Math.exp(-raw / 4.5)), 0, 100));
    return { score, hits, items: count, lastHitAt };
  }

  /**
   * 群 → 私聊：把这个人散落在群里、以及其它会话里的 person 记忆，登记成「这个私聊也认得」。
   *
   * 记忆本身不复制（避免同一条存两份、各自衰减），只把 key 补到这条私聊上；
   * uid 本来就一致，所以私聊的回忆会自然把这些带出来。
   * @returns {number} 新登记到这条私聊的记忆条数
   */
  adoptPersonMemories({ uid = '', key = '', via = '', at = this.now() } = {}) {
    const owner = String(uid || '');
    const target = String(key || '');
    if (!owner || !target) return 0;
    let n = 0;
    for (const it of this.items) {
      if (it.uid !== owner) continue;
      if (it.key === target) continue;
      // 群里说的那几条标成「跟着人走」，界面上能看出它们是跨会话带过来的
      if (/:(g|u):/.test(String(it.key || '')) && String(it.key).includes(':g:') && it.scope !== 'person') {
        it.scope = 'person';
      }
      if (!it.adoptedTo) it.adoptedTo = [];
      if (!it.adoptedTo.includes(target)) {
        it.adoptedTo.push(target);
        if (it.adoptedTo.length > 20) it.adoptedTo = it.adoptedTo.slice(-20);
        it.updatedAt = Number(at) || this.now();
        n += 1;
      }
    }
    if (n) this.markDirty();
    return n;
  }

  /** 提示词块：只给「记得什么」，不给百分比，避免她开口报分数 */
  promptBlock({ uid = '', key = '', name = '', limit = 8, at = this.now(), chatType = '' } = {}) {
    const { lines } = this.recall({ uid, key, name, limit, at, chatType });
    if (!lines.length) return '';
    return [
      '【你记得的事（长期记忆）】',
      ...lines.map((line) => '- ' + line),
      '- 模糊的就用「我记得好像…」这种口气，别说得比实际更肯定；不要提「记忆曲线」「保留率」「百分比」这些词。',
    ].join('\n');
  }

  /** 小本本命令用：带保留率 + 被想起过几次，方便主人自己看 */
  describeFor({ uid = '', key = '', limit = 6, at = this.now(), chatType = '' } = {}) {
    return this.items
      .filter((it) => this.belongsTo(it, { uid, key, chatType }))
      .map((it) => ({
        text: it.text,
        retention: Math.round(this.retentionOf(it, at) * 100),
        hits: Number(it.hits) || 0,
        via: it.via || '',
      }))
      .sort((a, b) => b.retention - a.retention)
      .slice(0, clamp(limit || 6, 1, 30));
  }

  /** 按关键字忘掉（「忘掉 xxx」命令） */
  forgetByText(needle, { uid = '', key = '' } = {}) {
    const raw = trimText(needle, 60);
    const targets = this.items.filter((it) => {
      if (uid && it.uid && it.uid !== String(uid)) return false;
      if (!raw) return true;
      return it.text.includes(raw) || raw.includes(it.text);
    });
    for (const it of targets) this.forget(it, 'user');
    return targets.length;
  }

  /**
   * 清掉某个会话的长期记忆（重置这个聊天时用）。
   * 只按会话 key 清；给了 key 就不动别的会话，哪怕 uid 相同。
   */
  clearFor({ uid = '', key = '' } = {}) {
    const k = String(key || '');
    const u = String(uid || '');
    const targets = this.items.filter((it) => {
      if (k) return it.key === k || (!it.key && u && it.uid === u);
      return Boolean(u) && it.uid === u;
    });
    for (const it of targets) this.forget(it, 'reset');
    return targets.length;
  }

  clearAll() {
    const count = this.items.length + this.forgotten.length;
    this.items = [];
    this.forgotten = [];
    this.markDirty();
    return count;
  }

  /** 清空「已遗忘」列表（只是不再展示，恢复不了了） */
  purgeForgotten() {
    const n = this.forgotten.length;
    this.forgotten = [];
    this.markDirty();
    return n;
  }

  /** 把 store.json 里已有的旧笔记导入曲线（只导一次，导入时算作刚复习过） */
  importNotes(store, { at = this.now() } = {}) {
    if (this.imported || !store || !store.sessions) return 0;
    let count = 0;
    for (const [key, sess] of store.sessions) {
      for (const [uid, person] of Object.entries((sess && sess.profiles) || {})) {
        for (const note of (person && person.notes) || []) {
          const out = this.remember({
            text: note,
            kind: 'import',
            importance: 2,
            uid,
            name: person.name || '',
            key,
            source: 'import',
            // 老笔记没有「上次复习时间」可考，导入这一刻算作刚复习，
            // 之后按曲线正常衰减；否则一条几周前的笔记一进来就被判成该忘了
            at,
          });
          if (out && !out.duplicate) count += 1;
        }
      }
    }
    this.imported = true;
    this.markDirty();
    if (count && this.logger) this.logger.info(`[记忆] 已把 ${count} 条旧笔记导入遗忘曲线`);
    return count;
  }

  /** 模拟「再放 N 天不管」的结果，不改数据（界面上用来看遗忘效果） */
  simulate(days = 0, { at = this.now() } = {}) {
    const future = Number(at) + clamp(days, 0, 3650) * DAY;
    const rows = this.list({ at: future });
    return {
      at: future,
      days: clamp(days, 0, 3650),
      wouldForget: rows.filter((r) => r.wouldForget).length,
      kept: rows.filter((r) => !r.wouldForget).length,
      rows,
    };
  }
}

module.exports = {
  MemoryCurve,
  retentionAt,
  minutesForRetention,
  reviewIntervalMs,
  growStability,
  importanceToStability,
  noteStabilityOf,
  clarityLabel,
  sameMemory,
  normalizeMemory,
  REVIEW_STEPS_MIN,
  EBB_C,
  EBB_K,
  MINUTE,
  DAY,
};
