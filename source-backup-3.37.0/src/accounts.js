'use strict';

/**
 * 账号（人物）切换 —— 不是换一套「性格预设」，是像切换账号一样换一个人。
 *
 * 每个账号有自己独立的一整套数据：
 *   data/accounts/<id>/persona.json        她是谁（名字 / 外形 / 性格 / 说话方式 / 怎么称呼主人）
 *   data/accounts/<id>/store.json          聊天记录、群成员、笔记
 *   data/accounts/<id>/profiles.json       她心里对每个人的好感 / 信任 / 看法 / 眼光
 *   data/accounts/<id>/memory-curve.json   长期记忆和遗忘进度
 *
 * 默认账号（id=default）直接用 data 根目录下原来那套文件，老数据一行不用搬：
 *   data/persona.json / data/store.json / data/profiles.json / data/memory-curve.json
 *
 * 注册表存 data/accounts.json，只记 id、显示名、备注、创建时间和 active。
 * 不内置任何人物：第一次启动只有一个「默认账号」，就是你现在这个鲸鲸。
 */
const fs = require('node:fs');
const path = require('node:path');
const personaStore = require('./personaStore');
// 2026-12-07 P0：原子写（断电会把人设文件写成全 0，启动时就只能静默回默认人设）
const safeFile = require('./safeFile');

const DEFAULT_ID = 'default';
const DELETE_DIR = '_deleted';
const MAX_ACCOUNTS = 50;

function trimText(text, max = 200) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function splitList(value) {
  const arr = Array.isArray(value) ? value : String(value || '').split(/[、,，\s]+/);
  return [...new Set(arr.map((x) => trimText(x, 20)).filter(Boolean))].slice(0, 12);
}

function newId(exists) {
  let id = '';
  do {
    id = 'acc' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  } while (exists(id));
  return id;
}

/** 账号身份字段（写进 persona.json；不包含聊天长度这类运营设置） */
const IDENTITY_FIELDS = [
  'name', 'age', 'job', 'appearance', 'personality', 'background',
  'text', 'aliases', 'emoji', 'ownerCall', 'masterRelation',
];

/* ---------------- 自定义头像 ----------------
 * 头像不进 persona.json（它是纯文本人设），单独存成账号目录下的 avatar.<ext>。
 * 默认账号（data 根目录）也一样：data/avatar.png —— 存在就用它，不存在回退
 * web/assets/avatar.jpg（默认鲸鲸）或名字首字渐变圆（自建账号）。
 */
const AVATAR_EXTS = ['.png', '.jpg', '.webp', '.gif'];
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

/** 魔数校验：扩展名和 data:image 声明都可以伪造，文件头不会 */
function sniffAvatarExt(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return '.gif';
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return '.webp';
  return null;
}

class Accounts {
  constructor({ file, dir, config, logger = null, now = () => Date.now() } = {}) {
    this.file = file || '';
    this.dir = dir || '';
    this.config = config;
    this.logger = logger;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.active = DEFAULT_ID;
    this.entries = new Map();
    this.load();
  }

  /* ---------------- 注册表 ---------------- */

  load() {
    const raw = this.file ? readJson(this.file, null) : null;
    if (raw && raw.accounts && typeof raw.accounts === 'object' && Object.keys(raw.accounts).length) {
      for (const [id, entry] of Object.entries(raw.accounts)) {
        const e = this.normalizeEntry(id, entry);
        if (e) this.entries.set(e.id, e);
      }
      this.active = String(raw.active || DEFAULT_ID);
    }
    if (!this.entries.size) {
      // 第一次启动：只建一个默认账号，沿用现有 data 根目录里的那套文件
      const name = trimText((this.config.persona && this.config.persona.name) || '默认', 40) || '默认';
      const now = this.now();
      this.entries.set(DEFAULT_ID, {
        id: DEFAULT_ID,
        name,
        label: name,
        note: '原账号：现有的聊天记录、记忆和人物档案都在这里',
        flavor: 'whale',
        createdAt: now,
        updatedAt: now,
        lastUsedAt: now,
      });
      this.active = DEFAULT_ID;
      this.save();
    }
    if (!this.entries.has(this.active)) {
      this.active = this.entries.has(DEFAULT_ID) ? DEFAULT_ID : [...this.entries.keys()][0];
    }
  }

  normalizeEntry(id, raw) {
    if (!raw || typeof raw !== 'object') return null;
    const safeId = String(id || raw.id || '').replace(/[^\w-]/g, '').slice(0, 40);
    if (!safeId) return null;
    const name = trimText(raw.name || raw.label || safeId, 40) || safeId;
    return {
      id: safeId,
      name,
      label: trimText(raw.label || name, 40) || name,
      note: trimText(raw.note || '', 160),
      flavor: raw.flavor === 'whale' ? 'whale' : 'custom',
      createdAt: Number(raw.createdAt) || this.now(),
      updatedAt: Number(raw.updatedAt) || this.now(),
      lastUsedAt: Number(raw.lastUsedAt) || 0,
    };
  }

  save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const accounts = {};
      for (const [id, e] of this.entries) accounts[id] = e;
      const payload = { version: 1, savedAt: new Date(this.now()).toISOString(), active: this.active, accounts };
      // 原子写（tmp + fsync + rename + .bak）：账号注册表丢了等于「所有账号凭空消失」
      safeFile.writeJsonAtomic(this.file, payload, { backup: true });
    } catch (err) {
      this.logger && this.logger.error('保存账号列表失败：' + err.message);
    }
  }

  /* ---------------- 查询 ---------------- */

  get(id) {
    return this.entries.get(String(id || '')) || null;
  }

  current() {
    return this.get(this.active);
  }

  /** 账号的数据目录 / 文件路径；默认账号用 data 根目录，兼容旧数据 */
  pathsFor(id) {
    const dataDir = (this.config.paths && this.config.paths.dataDir) || path.join(process.cwd(), 'data');
    if (String(id) === DEFAULT_ID) {
      return {
        dir: dataDir,
        personaFile: path.join(dataDir, 'persona.json'),
        storeFile: path.join(dataDir, 'store.json'),
        profilesFile: path.join(dataDir, 'profiles.json'),
        memoryCurveFile: path.join(dataDir, 'memory-curve.json'),
        // 默认账号用全局表情包库（data/stickers）
        stickersDir: path.join(dataDir, 'stickers'),
      };
    }
    const dir = path.join(this.dir || path.join(dataDir, 'accounts'), String(id));
    return {
      dir,
      personaFile: path.join(dir, 'persona.json'),
      storeFile: path.join(dir, 'store.json'),
      profilesFile: path.join(dir, 'profiles.json'),
      memoryCurveFile: path.join(dir, 'memory-curve.json'),
      // 其它账号优先用自己独立的表情包库（不存在时回退全局库）
      stickersDir: path.join(dir, 'stickers'),
    };
  }

  readPersona(id) {
    const paths = this.pathsFor(id);
    return readJson(paths.personaFile, {}) || {};
  }

  /** 页面编辑用：只取身份相关字段 */
  personaFor(id) {
    const raw = id === this.active ? personaStore.summary(this.config) : this.readPersona(id);
    const entry = this.get(id);
    return {
      name: trimText(raw.name || (entry && entry.name) || '', 40),
      age: Math.max(1, Math.min(120, Number(raw.age) || 23)),
      job: trimText(raw.job || '', 80),
      appearance: trimText(raw.appearance || '', 400),
      personality: trimText(raw.personality || '', 500),
      background: trimText(raw.background || '', 500),
      text: trimText(raw.text || '', 300),
      aliases: Array.isArray(raw.aliases) ? raw.aliases.slice(0, 12) : [],
      emoji: ['关', '少', '正常', '多'].includes(raw.emoji) ? raw.emoji : '正常',
      ownerCall: trimText(raw.ownerCall || '', 20),
      masterRelation: trimText(raw.masterRelation || '', 120),
    };
  }

  personaName(id) {
    const p = this.readPersona(id);
    const e = this.get(id);
    return trimText(p.name || (e && e.name) || '', 40) || '未命名';
  }

  /* ---------------- 自定义头像 ---------------- */

  /** 账号头像文件路径（存在才返回），默认账号在 data 根目录，其它在账号目录 */
  avatarFileOf(id) {
    const e = this.get(id);
    if (!e) return null;
    const dir = this.pathsFor(e.id).dir;
    for (const ext of AVATAR_EXTS) {
      const file = path.join(dir, 'avatar' + ext);
      try {
        if (fs.existsSync(file) && fs.statSync(file).size > 0) return file;
      } catch { /* 读不到就当没有 */ }
    }
    return null;
  }

  /** 页面用：有没有头像、头像地址（带版本号，换图后浏览器不会用旧缓存） */
  avatarInfo(id) {
    const file = this.avatarFileOf(id);
    const e = this.get(id);
    if (!file || !e) return { hasAvatar: false, avatarUrl: '' };
    return { hasAvatar: true, avatarUrl: '/api/avatar/' + e.id + '?v=' + (e.updatedAt || 0) };
  }

  /**
   * 设置头像。image 是 data URL（data:image/png;base64,…）；
   * 传空串 / null 表示恢复默认（删掉自定义头像）。
   */
  setAvatar(id, image) {
    const e = this.get(id);
    if (!e) throw new Error('没有这个账号');
    if (!image) return this.removeAvatar(id);
    const m = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(image).trim());
    if (!m) throw new Error('头像得是 PNG / JPG / WebP / GIF 图片');
    const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    if (!buf.length) throw new Error('图片是空的');
    if (buf.length > AVATAR_MAX_BYTES) throw new Error('图片太大了（超过 2MB），换张小一点的');
    const sniffed = sniffAvatarExt(buf);
    if (!sniffed) throw new Error('这张图的内容不像图片（文件头对不上），换个文件试试');
    // 扩展名以真实文件头为准（data:image 声明可以随便写），jpeg 归一成 .jpg
    const ext = sniffed === '.jpg' ? '.jpg' : sniffed;
    const dir = this.pathsFor(e.id).dir;
    try {
      fs.mkdirSync(dir, { recursive: true });
      // 先清掉别的扩展名的旧头像，避免 avatar.png 和 avatar.jpg 同时存在
      this._removeAvatarFiles(e.id);
      // 2026-12-07（t5 二）：头像二进制也走原子写（tmp + fsync + rename），
      // 断电不会留下半张图 / 0 字节文件。
      safeFile.writeFileAtomic(path.join(dir, 'avatar' + ext), buf);
    } catch (err) {
      throw new Error('头像保存失败：' + err.message);
    }
    e.updatedAt = this.now();
    this.save();
    this.logger && this.logger.info(`[账号] 「${e.name}」换了头像（${Math.round(buf.length / 1024)}KB ${ext}）`);
    return this.avatarInfo(e.id);
  }

  removeAvatar(id) {
    const e = this.get(id);
    if (!e) throw new Error('没有这个账号');
    const removed = this._removeAvatarFiles(id);
    e.updatedAt = this.now();
    this.save();
    return { hasAvatar: false, avatarUrl: '', removed };
  }

  _removeAvatarFiles(id) {
    const e = this.get(id);
    if (!e) return false;
    const dir = this.pathsFor(e.id).dir;
    let removed = false;
    for (const ext of AVATAR_EXTS) {
      const file = path.join(dir, 'avatar' + ext);
      try {
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
          removed = true;
        }
      } catch { /* 删不掉就算了，下次覆盖 */ }
    }
    return removed;
  }

  list() {
    const arr = [...this.entries.values()].sort((a, b) => {
      if (a.id === DEFAULT_ID) return -1;
      if (b.id === DEFAULT_ID) return 1;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
    return arr.map((e) => ({
      id: e.id,
      name: this.personaName(e.id) || e.name,
      label: e.label || e.name,
      note: e.note || '',
      flavor: e.flavor,
      current: e.id === this.active,
      default: e.id === DEFAULT_ID,
      createdAt: e.createdAt,
      lastUsedAt: e.lastUsedAt || 0,
      persona: this.personaFor(e.id),
      ...this.avatarInfo(e.id),
    }));
  }

  status() {
    const e = this.current() || { id: this.active, name: '默认', label: '默认', note: '', flavor: 'whale' };
    const name = this.personaName(e.id) || e.name;
    return {
      id: e.id,
      name,
      label: e.label || name,
      note: e.note || '',
      flavor: e.flavor || 'custom',
      default: e.id === DEFAULT_ID,
      total: this.entries.size,
      ...this.avatarInfo(e.id),
    };
  }

  /** 聊天记录 / 人物档案 / 记忆条数（页面展示用，读不到就返回 0） */
  stats(id) {
    const paths = this.pathsFor(id);
    const out = { sessions: 0, messages: 0, people: 0, memories: 0, forgotten: 0, notes: 0 };
    const store = readJson(paths.storeFile, null);
    for (const sess of Object.values((store && store.sessions) || {})) {
      out.sessions += 1;
      out.messages += Array.isArray(sess.messages) ? sess.messages.length : 0;
    }
    const profiles = readJson(paths.profilesFile, null);
    out.people = Object.keys((profiles && profiles.people) || {}).length;
    out.notes = Object.values((profiles && profiles.people) || {}).reduce(
      (sum, p) => sum + (Array.isArray(p && p.notes) ? p.notes.length : 0), 0,
    );
    const curve = readJson(paths.memoryCurveFile, null);
    out.memories = Array.isArray(curve && curve.items) ? curve.items.length : 0;
    out.forgotten = Array.isArray(curve && curve.forgotten) ? curve.forgotten.length : 0;
    return out;
  }

  /* ---------------- 切换 / 创建 / 修改 / 删除 ---------------- */

  setActive(id) {
    const e = this.get(id);
    if (!e) throw new Error('没有这个账号');
    this.active = e.id;
    e.lastUsedAt = this.now();
    e.updatedAt = e.lastUsedAt;
    this.save();
    return e;
  }

  /**
   * 把某个账号的人设读进 config：路径、名字、外形、性格、说话方式、主人称呼。
   * 必须在切换 store / profileBook / memoryCurve 之前调用。
   */
  applyPersona(id) {
    const e = this.get(id);
    if (!e) throw new Error('没有这个账号');
    const paths = this.pathsFor(e.id);
    if (!this.config.paths) this.config.paths = {};
    this.config.paths.personaFile = paths.personaFile;
    personaStore.apply(this.config, personaStore.load(this.config));
    // flavor 决定提示词走「鲸鲸那套」还是「纯自定义人物」；不写进 persona.json，跟账号走
    this.config.persona.flavor = e.flavor === 'whale' ? 'whale' : 'custom';
    return this.config;
  }

  create(patch = {}) {
    if (this.entries.size >= MAX_ACCOUNTS) throw new Error('账号太多了，先删一个再建');
    const name = trimText(patch.name, 40);
    if (!name) throw new Error('给这个账号起个名字');
    const id = newId((x) => this.entries.has(x));
    const now = this.now();
    const base = personaStore.summary(this.config);
    const aliases = splitList([name, ...(Array.isArray(patch.aliases) ? patch.aliases : splitList(patch.aliases))]);
    const persona = {
      // 聊天长度、开关这些沿用当前账号，免得新账号一上来就变短/变闷
      preset: '',
      text: trimText(patch.speech || patch.text || '', 300),
      emoji: ['关', '少', '正常', '多'].includes(patch.emoji) ? patch.emoji : '正常',
      privateMaxChars: base.privateMaxChars,
      groupMaxChars: base.groupMaxChars,
      links: base.links,
      freeChat: base.freeChat,
      mutedGroups: base.mutedGroups,
      historyTurns: base.historyTurns,
      groupHistoryTurns: base.groupHistoryTurns,
      emotions: base.emotions,
      proactive: base.proactive,
      opinions: base.opinions,
      masterRoast: base.masterRoast,
      name,
      age: Math.max(1, Math.min(120, Number(patch.age) || 23)),
      job: trimText(patch.job || '', 80) || '自由职业',
      appearance: trimText(patch.appearance || '', 400),
      personality: trimText(patch.personality || '', 500),
      background: trimText(patch.background || '', 500),
      aliases,
      ownerCall: trimText(patch.ownerCall || '', 20) || '主人',
      masterRelation: trimText(patch.masterRelation || '', 120),
      customPrompt: '',
    };
    const paths = this.pathsFor(id);
    try {
      fs.mkdirSync(paths.dir, { recursive: true });
      safeFile.writeJsonAtomic(paths.personaFile, persona, { backup: true });
    } catch (err) {
      throw new Error('建账号目录失败：' + err.message);    }
    const entry = {
      id,
      name,
      label: trimText(patch.label || '', 40) || name,
      note: trimText(patch.note || '', 160),
      flavor: 'custom',
      createdAt: now,
      updatedAt: now,
      lastUsedAt: 0,
    };
    this.entries.set(id, entry);
    this.save();
    this.logger && this.logger.info(`[账号] 新建账号「${name}」（${id}）`);
    return { ...entry, persona: this.personaFor(id) };
  }

  /** 改账号资料 / 人设。active 账号改完立刻生效。 */
  update(id, patch = {}) {
    const e = this.get(id);
    if (!e) throw new Error('没有这个账号');
    if (patch.label !== undefined) e.label = trimText(patch.label, 40) || e.label;
    if (patch.note !== undefined) e.note = trimText(patch.note, 160);
    const touchedIdentity = IDENTITY_FIELDS.some((k) => patch[k] !== undefined);
    let persona = null;
    if (touchedIdentity) {
      const cur = this.readPersona(id);
      const next = { ...cur };
      if (patch.name !== undefined) {
        const name = trimText(patch.name, 40);
        if (!name) throw new Error('名字不能空');
        next.name = name;
      }
      if (patch.age !== undefined) next.age = Math.max(1, Math.min(120, Number(patch.age) || 23));
      for (const k of ['job', 'appearance', 'personality', 'background', 'masterRelation']) {
        if (patch[k] !== undefined) next[k] = trimText(patch[k], k === 'job' ? 80 : 500);
      }
      if (patch.text !== undefined || patch.speech !== undefined) next.text = trimText(patch.text || patch.speech, 300);
      if (patch.emoji !== undefined) next.emoji = ['关', '少', '正常', '多'].includes(patch.emoji) ? patch.emoji : '正常';
      if (patch.ownerCall !== undefined) next.ownerCall = trimText(patch.ownerCall, 20) || '主人';
      if (patch.aliases !== undefined) {
        next.aliases = splitList([next.name, ...(Array.isArray(patch.aliases) ? patch.aliases : splitList(patch.aliases))]);
      } else if (next.name) {
        next.aliases = splitList([next.name, ...(Array.isArray(next.aliases) ? next.aliases : [])]);
      }
      const paths = this.pathsFor(id);
      try {
        fs.mkdirSync(paths.dir, { recursive: true });
        safeFile.writeJsonAtomic(paths.personaFile, next, { backup: true });
      } catch (err) {
        throw new Error('保存人设失败：' + err.message);
      }
      persona = this.personaFor(id);
      e.name = next.name || e.name;
      if (!e.label || e.label === cur.name || e.label === e.name) e.label = e.name;
    }
    e.updatedAt = this.now();
    this.save();
    if (this.active === id && touchedIdentity) this.applyPersona(id);
    return { ...e, persona: persona || this.personaFor(id) };
  }

  rename(id, name) {
    const e = this.get(id);
    if (!e) return;
    const clean = trimText(name, 40);
    if (!clean) return;
    e.name = clean;
    if (!e.label || e.label === e.name) e.label = clean;
    e.updatedAt = this.now();
    this.save();
  }

  /**
   * 删除账号：不硬删，把整个数据目录挪到 data/accounts/_deleted/ 下留底。
   * 默认账号不能删（它用的是 data 根目录里的老文件）。
   */
  remove(id) {
    const e = this.get(id);
    if (!e) return false;
    if (e.id === DEFAULT_ID) throw new Error('默认账号不能删，可以改名字');
    if (this.entries.size <= 1) throw new Error('至少留一个账号');
    const paths = this.pathsFor(id);
    try {
      if (fs.existsSync(paths.dir)) {
        const trash = path.join(this.dir || path.join((this.config.paths && this.config.paths.dataDir) || '', 'accounts'), DELETE_DIR);
        fs.mkdirSync(trash, { recursive: true });
        const target = path.join(trash, `${id}-${Date.now()}`);
        fs.renameSync(paths.dir, target);
        this.logger && this.logger.info(`[账号] 已删除「${e.name}」，数据留底在 ${target}`);
      }
    } catch (err) {
      this.logger && this.logger.warn(`[账号] 删除目录失败（只从列表移除）：${err.message}`);
    }
    this.entries.delete(id);
    if (this.active === id) {
      this.active = this.entries.has(DEFAULT_ID) ? DEFAULT_ID : [...this.entries.keys()][0];
    }
    this.save();
    return true;
  }
}

module.exports = { Accounts, DEFAULT_ID, IDENTITY_FIELDS };
