'use strict';

/**
 * 生成图片的档案库：所有画出来的图都永久保留，并按「大致场景」打上情绪标签。
 *
 * 用途（2026-11-21 用户要求）：
 *   1. 保留 —— data/persona/generated/ 里每张图 + gallery.json 索引，永不清理；
 *   2. 匹配表情包规则 —— 每张图带 tags（从画面描述里猜的情绪档），
 *      她要发表情包时，同档情绪有机会直接用「她自己那张生成图」代替素材库表情；
 *   3. 双用途 —— 同一张图既可以当表情包发（贴情绪），也可以当日常图片发
 *      （[[照片:…]] / 主人点单 / 朋友圈配图），发送链路完全一致（都是图片消息）。
 *
 * 索引只存元数据（文件本体一直在磁盘上）；索引损坏最多丢标签，不影响图片本身。
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_INDEX_ITEMS = 500;   // 索引上限：只影响「能被表情位选中」的范围，文件永不删

function galleryDir(config) {
  const dataDir = (config && config.paths && config.paths.dataDir) || path.join(__dirname, '..', 'data');
  return path.join(dataDir, 'persona', 'generated');
}

function indexFile(config) {
  return path.join(galleryDir(config), 'gallery.json');
}

function loadIndex(config) {
  try {
    const raw = fs.readFileSync(indexFile(config), 'utf8').replace(/^\uFEFF/, '');
    const obj = JSON.parse(raw);
    return obj && Array.isArray(obj.items) ? obj : { items: [] };
  } catch {
    return { items: [] };
  }
}

function saveIndex(config, obj) {
  try {
    fs.mkdirSync(galleryDir(config), { recursive: true });
    fs.writeFileSync(indexFile(config), JSON.stringify(obj, null, 2), 'utf8');
  } catch { /* 索引写不上不影响图片本体 */ }
}

function absFile(config, name) {
  return path.join(galleryDir(config), path.basename(String(name || '')));
}

/**
 * 记录一张生成图。任何失败都静默（打标失败不能影响「发图」这个主流程）。
 * @param {object} opts
 *   - file      生成图的绝对路径（必须在 galleryDir 里）
 *   - scene     画面描述（打标签的来源）
 *   - stage     child / teen / adult
 *   - provider  dashscope / dashscope-edit / ark
 *   - source    chat（聊天里发） / web（网页试画） / moments（朋友圈配图）
 *   - chatId    哪个会话要的（可空）
 */
function record(config, { file = '', scene = '', stage = '', provider = '', source = 'chat', chatId = '', copy = false } = {}) {
  try {
    if (!file) return { ok: false };
    const dir = galleryDir(config);
    let abs = path.resolve(file);
    // copy=true：文件在别的目录（如朋友圈配图 data/moments-img）→ 拷一份进档案库再记录
    if (copy) {
      fs.mkdirSync(dir, { recursive: true });
      const name = 'gen' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) +
        (path.extname(abs) || '.png');
      const dest = path.join(dir, name);
      fs.copyFileSync(abs, dest);
      abs = dest;
    }
    if (!abs.startsWith(path.resolve(dir))) return { ok: false, error: '不在生成目录里' };
    let st = null;
    try { st = fs.statSync(abs); } catch { return { ok: false, error: '文件不存在' }; }

    // 情绪标签：从画面描述里猜（复用表情包的近义词 + 语气兜底表）
    let tags = [];
    try {
      const stickers = require('./stickers');   // 懒加载：避免与 stickers 的循环依赖
      tags = stickers.moodTagsFor(String(scene || ''));
    } catch { tags = []; }

    const obj = loadIndex(config);
    const name = path.basename(abs);
    // 同名文件（不太可能：文件名带时间戳+随机后缀）去重
    const items = obj.items.filter((it) => it.name !== name);
    items.unshift({
      name,
      ts: Date.now(),
      scene: String(scene || '').slice(0, 200),
      stage: String(stage || ''),
      tags,
      provider: String(provider || ''),
      source: String(source || 'chat'),
      chatId: String(chatId || '').slice(0, 120),
      bytes: st.size,
    });
    saveIndex(config, { items: items.slice(0, MAX_INDEX_ITEMS) });
    return { ok: true, name, tags };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

/** 列出最近的生成图（给网页画廊用） */
function list(config, { limit = 60 } = {}) {
  const obj = loadIndex(config);
  const out = [];
  for (const it of obj.items.slice(0, Math.max(1, Math.min(500, Number(limit) || 60)))) {
    const abs = absFile(config, it.name);
    let exists = false;
    try { exists = fs.statSync(abs).isFile(); } catch { exists = false; }
    out.push({
      name: it.name,
      ts: Number(it.ts) || 0,
      scene: String(it.scene || ''),
      stage: String(it.stage || ''),
      tags: Array.isArray(it.tags) ? it.tags : [],
      provider: String(it.provider || ''),
      source: String(it.source || ''),
      url: exists ? '/api/image/file?f=' + encodeURIComponent(it.name) : '',
      exists,
    });
  }
  return out;
}

/**
 * 按情绪挑一张生成图（表情包位用）。
 * @param {object} opts
 *   - tag     目标情绪档（表情包规则选出来的那个）
 *   - isGroup 群聊场合：跳过「亲密场景」的图（情趣时刻/深夜私聊这类）
 *   - rng     随机源
 *   - avoid   最近发过的文件名（避免连发同一张）
 * @returns {{name, file, scene, stage, tags}|null}
 */
function pick(config, { tag = '', isGroup = false, rng = Math.random, avoid = [] } = {}) {
  const want = String(tag || '').trim();
  if (!want) return null;
  const obj = loadIndex(config);
  const seen = new Set((Array.isArray(avoid) ? avoid : []).map((n) => path.basename(String(n))));
  const INTIMATE_RE = /情趣时刻|深夜私聊|睡前私聊|想对方了|独处时刻/;
  const candidates = obj.items.filter((it) => {
    if (!Array.isArray(it.tags) || !it.tags.includes(want)) return false;
    if (seen.has(it.name)) return false;
    if (isGroup && INTIMATE_RE.test(String(it.scene || ''))) return false;
    try { return fs.statSync(absFile(config, it.name)).isFile(); } catch { return false; }
  });
  if (!candidates.length) return null;
  const chosen = candidates[Math.min(candidates.length - 1, Math.floor(Number(rng()) * candidates.length))];
  return {
    name: chosen.name,
    file: absFile(config, chosen.name),
    scene: chosen.scene,
    stage: chosen.stage,
    tags: chosen.tags,
  };
}

/** 发送后记一笔「最近用过」，避免表情位连发同一张 */
const _recent = [];
function noteSent(name) {
  const k = path.basename(String(name || ''));
  if (!k) return;
  const at = _recent.indexOf(k);
  if (at >= 0) _recent.splice(at, 1);
  _recent.unshift(k);
  if (_recent.length > 6) _recent.length = 6;
}

function recentNames() {
  return [..._recent];
}

/**
 * 最近一次「真的画了张照片」的时间（毫秒时间戳，0 表示从没画过）。
 *
 * 为什么要这个（2026-11-22 用户反馈「为什么连发了两张图片」）：
 * 「表情位」会用画廊里的旧图顶替素材库表情包（见 stickers.js 的 addSticker），
 * 本意是让她发自己那张，但用户看到的是一次回复里连着两张「她的照片」——
 * 15:16 刚发过一张真照片，15:25 表情位又挑了上午那张吃泡面的旧图当表情，
 * 肉眼看就是「怎么连发两张」。所以画图之后要静默一段时间，别再用旧图凑表情。
 */
function lastPhotoAt(config) {
  let t = 0;
  try {
    for (const it of loadIndex(config).items) {
      // 只算「聊天里真发出去的照片」：朋友圈配图、网页试画不算，
      // 不然她发条朋友圈之后 20 分钟不能发表情，那是副作用不是需求。
      if (String(it.source || '') !== 'chat') continue;
      const ts = Number(it.ts) || 0;
      if (ts > t) t = ts;
    }
  } catch { /* 索引坏了就当没画过 */ }
  return t;
}

/** 记一笔「刚画完一张照片」（record 里已经自动记进索引，这里留给外部显式标记） */
function notePhoto(name) {
  if (name) noteSent(name);
}

/** 允许的图片扩展名（改名时保留原扩展名，防止改成 .exe 之类的怪文件） */
const IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/i;

/**
 * 把用户输入的名字洗干净：只接受「纯文件名 + 图片扩展名」。
 *
 * 这里故意「拒绝」而不是「取 basename」：删图/改名是不可撤销的破坏性操作，
 * 传进来 `../secret.png` 这种明显不是档案库文件名的输入，应该直接报错，
 * 而不是悄悄当成同一个目录下的 `secret.png` 去删。
 */
function safeBaseName(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (s.includes('/') || s.includes('\\')) return '';
  if (s === '.' || s === '..') return '';
  const base = path.basename(s);
  if (!base || base !== s) return '';
  if (!IMAGE_EXT_RE.test(base)) return '';
  return base;
}

/**
 * 删掉一张生成图（文件 + 索引条目）。
 * 以前这里只有 record/list/pick，图一旦画出来就永远删不掉（2026-11-22 检查报告 P1-02）。
 * @returns {{ok:boolean, name?:string, error?:string}}
 */
function remove(config, name) {
  const base = safeBaseName(name);
  if (!base) return { ok: false, error: '文件名不合法' };
  const dir = path.resolve(galleryDir(config));
  const abs = path.resolve(absFile(config, base));
  // 目录逃逸检查（和 record 一致）：只允许动档案库里的文件
  if (abs !== path.join(dir, base)) return { ok: false, error: '不在生成目录里' };
  let fileGone = false;
  try {
    fs.unlinkSync(abs);
    fileGone = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return { ok: false, error: String((err && err.message) || err) };
    fileGone = true;   // 文件本来就不在：索引条目照样清掉
  }
  const obj = loadIndex(config);
  const before = obj.items.length;
  obj.items = obj.items.filter((it) => it.name !== base);
  if (obj.items.length !== before) saveIndex(config, obj);
  // 「最近发过」列表里也去掉，免得表情位挑到一张已经删掉的图
  const at = _recent.indexOf(base);
  if (at >= 0) _recent.splice(at, 1);
  return { ok: true, name: base, fileGone, indexHit: before - obj.items.length };
}

/**
 * 给一张生成图改名（文件 + 索引条目一起改，扩展名沿用原来的）。
 * 遇到重名不覆盖，直接报错 —— 删错图没法撤销。
 */
function rename(config, name, nextName) {
  const from = safeBaseName(name);
  if (!from) return { ok: false, error: '原文件名不合法' };
  let to = safeBaseName(nextName);
  if (!to) {
    // 只给了主名（没带扩展名）时沿用原扩展名；带路径/非法字符的直接拒绝
    const stemRaw = String(nextName == null ? '' : nextName).trim();
    if (!stemRaw || stemRaw.includes('/') || stemRaw.includes('\\')) {
      return { ok: false, error: '新名字不能带路径' };
    }
    const stem = stemRaw.replace(/[\\/:*?"<>|\s]+/g, '').slice(0, 60);
    const ext = path.extname(from) || '.png';
    if (!stem) return { ok: false, error: '新名字不能为空' };
    to = stem + ext;
  }
  if (to === from) return { ok: true, name: to, unchanged: true };
  const dir = path.resolve(galleryDir(config));
  const absFrom = path.resolve(absFile(config, from));
  const absTo = path.resolve(absFile(config, to));
  if (absFrom !== path.join(dir, from) || absTo !== path.join(dir, to)) {
    return { ok: false, error: '不在生成目录里' };
  }
  if (fs.existsSync(absTo)) return { ok: false, error: '已经有同名的图了，换个名字' };
  try {
    fs.renameSync(absFrom, absTo);
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
  const obj = loadIndex(config);
  const hit = obj.items.find((it) => it.name === from);
  if (hit) {
    hit.name = to;
    saveIndex(config, obj);
  }
  const at = _recent.indexOf(from);
  if (at >= 0) _recent[at] = to;
  return { ok: true, name: to, from };
}

module.exports = {
  galleryDir,
  record,
  list,
  pick,
  noteSent,
  recentNames,
  lastPhotoAt,
  notePhoto,
  loadIndex,
  saveIndex,
  absFile,
  safeBaseName,
  remove,
  rename,
  MAX_INDEX_ITEMS,
};
