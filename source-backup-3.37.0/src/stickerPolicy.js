'use strict';
/**
 * 表情包「发送管理」：管的是「什么时候可以发」，不是「发哪一张」。
 *
 * src/stickers.js 负责挑图，这里负责在发之前过一道闸：
 *   - 冷却：刚发过一张，隔多少秒内不再发
 *   - 配额：每小时 / 每天最多几张
 *   - 场合：群聊里允不允许发
 *   - 时段：免打扰时间（比如 23:30-08:00）里不发
 *   - 静音：这几个标签一律不发（比如「生气」不想让她在群里甩脸子）
 *   - 群聊标签：可给指定群单独禁用标签（groupMutedTags：{ 群id: [标签] }），
 *     被禁标签下的所有表情都不在该群里发；控制台支持按标签批量点选
 *
 * 被拦下来的时候要给出**人话原因**，控制台的「表情包发送管理」直接显示它，
 * 免得用户以为「表情包坏了」，其实是「今天发满了」。
 *
 * 状态存在 data/sticker-state.json（最近发过的记录），只保留最近 MAX_EVENTS 条。
 */

const fs = require('node:fs');
const path = require('node:path');

const STATE_NAME = 'sticker-state.json';
const MAX_EVENTS = 300;

/** 发送策略的默认值；config.sticker.policy 里没写的字段用这里的 */
const DEFAULT_POLICY = {
  enabled: true,      // 关掉 = 不限流（老行为）
  cooldownSec: 15,    // 两张表情之间至少隔多少秒
  maxPerHour: 20,     // 每小时上限，0 = 不限
  maxPerDay: 60,      // 每天上限，0 = 不限
  groupEnabled: true, // 群聊里允不允许发表情包
  quietHours: [],     // ["23:30-08:00"]，跨零点也认
  mutedTags: [],      // ["生气"]，这些标签不发
  groupMutedTags: {}, // { "群id": ["生气","嫌弃"] }，指定群禁用的标签
  // 群聊不发「亲密图」：对象全是 恋人/伴侣/暧昧对象/喜欢的人 的图，群里不选
  //（群里大家都看得到，按发图对象关系挑出来的亲密图不适合公开场合）。
  // 对象里同时有 朋友/群友 的混合图不受影响。微信选图时生效，关掉 = 旧行为。
  groupBlockIntimate: true,
};

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(/[,，、;；\n]+/).map((x) => x.trim()).filter(Boolean);
  return [];
}

function toInt(v, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * 概率统一成 0~1。
 * 用户经常把「100」当百分数写进 config.json（历史数据里真出现过），
 * 老代码 `rng() < 100` 等于每条都发 —— 这里按百分数理解，并标一个 odd=true
 * 让控制台提示「你填的是 100，按 100% 处理」。
 * 注意：仓库里现在的 config.json 是 sticker.chance=0.75（不是 100），
 * 这段兼容逻辑留着是为了老配置能平滑升级。
 */
function normalizeChance(raw, fallback = 0) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return { value: fallback, percent: Math.round(fallback * 100), raw: n, odd: false };
  if (n > 1) return { value: Math.min(1, n / 100), percent: Math.min(100, Math.round(n)), raw: n, odd: true };
  return { value: n, percent: Math.round(n * 100), raw: n, odd: false };
}

/** "23:30-08:00" / "9:00-12:00" → [{from,to}]（分钟数） */
function parseQuietHours(list) {
  const out = [];
  for (const item of toList(list)) {
    const m = String(item).match(/^(\d{1,2})[:：](\d{2})\s*[-~—]\s*(\d{1,2})[:：](\d{2})$/);
    if (!m) continue;
    const from = Number(m[1]) * 60 + Number(m[2]);
    const to = Number(m[3]) * 60 + Number(m[4]);
    if (from === to) continue;             // 一样长 = 全天，太危险，当没写
    if (from < 0 || to < 0 || from > 1440 || to > 1440) continue;
    out.push({ from, to });
  }
  return out;
}

/** 现在是不是在免打扰时段里（支持跨零点，比如 23:30-08:00） */
function inQuietHours(list, now = new Date()) {
  const ranges = parseQuietHours(list);
  if (!ranges.length) return false;
  const minutes = now.getHours() * 60 + now.getMinutes();
  return ranges.some((r) => (r.from < r.to ? minutes >= r.from && minutes < r.to : minutes >= r.from || minutes < r.to));
}

function normalizePolicy(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    enabled: src.enabled !== false,
    cooldownSec: toInt(src.cooldownSec, DEFAULT_POLICY.cooldownSec, { min: 0, max: 3600 }),
    maxPerHour: toInt(src.maxPerHour, DEFAULT_POLICY.maxPerHour, { min: 0, max: 1000 }),
    maxPerDay: toInt(src.maxPerDay, DEFAULT_POLICY.maxPerDay, { min: 0, max: 10000 }),
    groupEnabled: src.groupEnabled !== false,
    // 只留能解析的时段：写错的直接丢掉，别让它悄悄把「免打扰」变成「全天不发」
    quietHours: toList(src.quietHours).filter((s) => parseQuietHours([s]).length > 0).slice(0, 12),
    mutedTags: toList(src.mutedTags).slice(0, 60),
    groupMutedTags: normalizeGroupMutedTags(src.groupMutedTags),
    groupBlockIntimate: src.groupBlockIntimate !== false,
  };
}

/**
 * 归一化「按群禁标签」映射：{ 群id: [标签] }。
 * 群 id 只认数字/字母/-/_，标签走 toList。空数组的群从映射里删掉。
 */
function normalizeGroupMutedTags(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [gid, tags] of Object.entries(raw)) {
    const key = String(gid || '').trim().slice(0, 120);
    if (!key || !/^[\w@.-]+$/.test(key)) continue;
    const list = toList(tags).slice(0, 60);
    if (list.length) out[key] = list;
  }
  return out;
}

function policyOf(config) {
  return normalizePolicy(config && config.sticker && config.sticker.policy);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = file + '.tmp-' + process.pid;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 状态文件位置：
 *   - 有 stickerStateDir（账号独立目录）就用它，让每个账号的冷却/计数分开算；
 *   - 否则有 dataDir 就用 data/sticker-state.json；
 *   - 都没有（单元测试里手搓的 config）返回空串 = 只记在内存里，
 *     免得跑一次测试就往用户的真实发送记录里塞一条、把冷却也带出来。
 */
function stateFileFor(config) {
  const accountDir = config && config.paths && config.paths.stickerStateDir;
  if (accountDir) return path.join(accountDir, STATE_NAME);
  const dir = config && config.paths && config.paths.dataDir;
  return dir ? path.join(dir, STATE_NAME) : '';
}

/** 「还剩 8 秒」这种人话 */
function humanDuration(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  if (sec < 60) return sec + ' 秒';
  const min = Math.round(sec / 60);
  if (min < 60) return min + ' 分钟';
  const hour = Math.floor(min / 60);
  const rest = min % 60;
  return rest ? hour + ' 小时 ' + rest + ' 分钟' : hour + ' 小时';
}

/**
 * 闸门：判断这一条能不能发表情包，并记下发出去的记录。
 * 一个 Bot 一个实例；config 是引用，热更新后自动读到新策略。
 */
class StickerGate {
  constructor({ config = {}, file = '', now = () => Date.now(), logger = null } = {}) {
    this.config = config;
    this.file = file || stateFileFor(config);
    this.now = now;
    this.logger = logger;
    this.data = readJson(this.file, { events: [] });
    if (!isPlainObject(this.data)) this.data = { events: [] };
    if (!Array.isArray(this.data.events)) this.data.events = [];
    this.lastBlocked = null;
  }

  /** 没有可写的状态文件时（单元测试）只记内存，不落盘 */
  get persist() {
    return Boolean(this.file);
  }

  get policy() {
    return policyOf(this.config);
  }

  /** 当前配置里的「自动补表情」概率（把 100 这种百分数写法也认了） */
  get chance() {
    const raw = this.config && this.config.sticker ? this.config.sticker.chance : 0;
    return normalizeChance(raw, 0);
  }

  _events(since = 0) {
    const now = this.now();
    return this.data.events.filter((e) => e && Number(e.ts) > since && Number(e.ts) <= now + 1000);
  }

  /**
   * 这条能不能发。
   * @param {{isGroup?: boolean, tag?: string, groupId?: string}} opts
   * @returns {{ok: boolean, code: string, reason: string, retryInMs?: number}}
   */
  check({ isGroup = false, tag = '', groupId = '' } = {}) {
    const p = this.policy;
    const now = this.now();
    if (!p.enabled) return { ok: true, code: 'off', reason: '策略已关闭（不限流）' };
    if (isGroup && !p.groupEnabled) return this._block('group_off', '群聊里不发表情包（可在发送管理里打开）');
    if (inQuietHours(p.quietHours, new Date(now))) {
      return this._block('quiet_hours', '现在是免打扰时段（' + p.quietHours.join('、') + '）');
    }
    const wanted = String(tag || '').trim();
    if (wanted && p.mutedTags.includes(wanted)) {
      return this._block('muted_tag', '标签「' + wanted + '」被静音了');
    }
    // 按群禁标签：这个群单独禁用的标签，即使全局没禁也不发
    const gid = String(groupId || '').trim();
    if (gid && wanted && isPlainObject(p.groupMutedTags)) {
      const banned = p.groupMutedTags[gid];
      if (Array.isArray(banned) && banned.includes(wanted)) {
        return this._block('group_muted_tag', '标签「' + wanted + '」在这个群被禁用了');
      }
    }
    const last = this._events().slice(-1)[0];
    if (p.cooldownSec > 0 && last) {
      const wait = Number(last.ts) + p.cooldownSec * 1000 - now;
      if (wait > 0) return this._block('cooldown', '刚发过一张，还要等 ' + humanDuration(wait), wait);
    }
    const hourCount = this._events(now - HOUR).length;
    if (p.maxPerHour > 0 && hourCount >= p.maxPerHour) {
      return this._block('hour_quota', '这一小时已经发满 ' + p.maxPerHour + ' 张了');
    }
    const dayCount = this._events(now - DAY).length;
    if (p.maxPerDay > 0 && dayCount >= p.maxPerDay) {
      return this._block('day_quota', '今天已经发满 ' + p.maxPerDay + ' 张了');
    }
    return { ok: true, code: 'ok', reason: '' };
  }

  _block(code, reason, retryInMs = 0) {
    this.lastBlocked = { code, reason, at: this.now() };
    return { ok: false, code, reason, retryInMs };
  }

  /** 记一张真发出去了 */
  note({ tag = '', file = '' } = {}) {
    const ts = this.now();
    this.data.events.push({ ts, tag: String(tag || ''), file: path.basename(String(file || '')) });
    if (this.data.events.length > MAX_EVENTS) this.data.events = this.data.events.slice(-MAX_EVENTS);
    this.lastBlocked = null;
    if (!this.persist) return;
    try {
      writeJsonAtomic(this.file, this.data);
    } catch (err) {
      if (this.logger && this.logger.warn) this.logger.warn('表情包发送记录没写进去：' + (err && err.message));
    }
  }

  /** 控制台顶部那排数字 */
  summary() {
    const now = this.now();
    const hour = this._events(now - HOUR);
    const day = this._events(now - DAY);
    const last = this.data.events.slice(-1)[0] || null;
    const p = this.policy;
    const chance = this.chance;
    return {
      policy: p,
      chance: { value: chance.value, percent: chance.percent, raw: chance.raw, odd: chance.odd },
      counts: { hour: hour.length, day: day.length, total: this.data.events.length },
      lastAt: last ? Number(last.ts) : 0,
      lastTag: last ? String(last.tag || '') : '',
      lastFile: last ? String(last.file || '') : '',
      blocked: this.lastBlocked,
      limits: {
        cooldownSec: p.cooldownSec,
        maxPerHour: p.maxPerHour,
        maxPerDay: p.maxPerDay,
        groupEnabled: p.groupEnabled,
        quietHours: p.quietHours,
        mutedTags: p.mutedTags,
        groupMutedTags: p.groupMutedTags,
      },
      nowInQuiet: inQuietHours(p.quietHours, new Date(now)),
      file: this.file,
    };
  }

  /** 控制台「清空发送记录」：配额重新从 0 开始算，不动策略 */
  resetCounters() {
    this.data.events = [];
    if (this.persist) {
      try {
        writeJsonAtomic(this.file, this.data);
      } catch {
        /* 写不了就只影响这一进程 */
      }
    }
    this.lastBlocked = null;
    return this.summary();
  }
}

module.exports = {
  StickerGate,
  DEFAULT_POLICY,
  STATE_NAME,
  MAX_EVENTS,
  normalizePolicy,
  normalizeGroupMutedTags,
  normalizeChance,
  parseQuietHours,
  inQuietHours,
  humanDuration,
  policyOf,
  stateFileFor,
};
