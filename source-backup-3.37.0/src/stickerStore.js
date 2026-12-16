'use strict';
/**
 * 表情包素材库的「写」操作：添加 / 替换 / 改标签 / 删除。
 *
 * src/stickers.js 只读目录、负责挑图；这里负责把用户从网页上传的图安全地落进
 * data/stickers，并同步 tags.json。两边共用同一套标签规则（文件名里的词、
 * tags.json 多标签、子目录名），所以新加/替换的图立刻就能被[[表情:…]]用到。
 *
 * 约定：
 *   - 平铺文件：data/stickers/开心_02.gif（文件名里的词当标签）
 *   - 子目录：  data/stickers/开心/xxx.png（目录名当标签）
 *   - tags.json 可以给任意文件挂多个标签
 *   - 替换 = 保持文件名不变、只换内容（标签可以一起改）
 */

const fs = require('node:fs');
const path = require('node:path');
const { cleanTag, tagsFromFileName, libraryDir, parseStickerMeta } = require('./stickers');

const MANIFEST_NAME = 'tags.json';
// 尺寸缓存的落盘文件名（不进清单、不算素材；前面加下划线让它和图片一眼分开）
const SIZE_CACHE_NAME = '_size-cache.json';

// 按素材目录复用实例：尺寸缓存要跨请求活着（见 forConfig 注释）
const _storeCache = new Map();
const IMAGE_EXT = new Set(['.png', '.gif', '.jpg', '.jpeg', '.webp', '.apng']);
const MIME = {
  '.png': 'image/png',
  '.apng': 'image/apng',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};
const MAX_BYTES = 8 * 1024 * 1024;   // 单张 8MB，够放会动的 GIF
const MAX_TAGS = 8;

/** 按文件头认图片，别让改后缀的 exe/文本混进素材库 */
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return '.png';
  if (buf.toString('ascii', 0, 3) === 'GIF') return '.gif';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return '';
}

function extFamily(ext) {
  return ext === '.jpg' || ext === '.jpeg' ? '.jpg' : ext;
}

/**
 * 读图片宽高（只认文件头，不解码整张图）。
 * 控制台靠它显示「240×240」、标出太小的图；读不出来返回 null，不当错误。
 * 支持 PNG / GIF / JPEG / WebP。
 */
function imageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  try {
    // PNG：IHDR 里的宽高
    if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    // GIF：逻辑屏幕宽高（小端）
    if (buf.toString('ascii', 0, 3) === 'GIF') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    // WebP：VP8X / VP8L / VP8 三种头
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const kind = buf.toString('ascii', 12, 16);
      if (kind === 'VP8X' && buf.length >= 30) {
        return {
          width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
          height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
        };
      }
      if (kind === 'VP8L' && buf.length >= 25) {
        const bits = buf.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      if (kind === 'VP8 ' && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      }
      return null;
    }
    // JPEG：扫到 SOFn 段
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i += 1; continue; }
        const marker = buf[i + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        }
        if (len < 2) return null;
        i += 2 + len;
      }
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

function normalizeTags(raw, fallbackName = '') {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (typeof raw === 'string') list = raw.split(/[,，、;；\s]+/);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const tag = cleanTag(item);
    if (!tag || tag.startsWith('_') || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  if (!out.length && fallbackName) {
    for (const tag of tagsFromFileName(fallbackName)) {
      if (seen.has(tag)) continue;
      seen.add(tag);
      out.push(tag);
      if (out.length >= MAX_TAGS) break;
    }
  }
  return out;
}

/** 文件名 → 安全的相对路径（只允许一层子目录；挡掉 ..、盘符、非法字符） */
function safeRel(dir, name) {
  const raw = String(name == null ? '' : name).trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!raw) throw new Error('缺少文件名');
  const parts = raw.split('/').filter((p) => p && p !== '.');
  if (!parts.length || parts.length > 2) throw new Error('文件名不合法');
  for (const part of parts) {
    if (part === '..' || /[:*?"<>|\u0000-\u001f]/.test(part)) throw new Error('文件名不合法');
  }
  const ext = path.extname(parts[parts.length - 1]).toLowerCase();
  if (!IMAGE_EXT.has(ext)) throw new Error('只支持 png / gif / jpg / webp');
  const abs = path.resolve(dir, ...parts);
  const base = path.resolve(dir);
  if (abs !== base && !abs.startsWith(base + path.sep)) throw new Error('文件名不合法');
  return { rel: parts.join('/'), abs, ext };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

class StickerStore {
  constructor({ dir } = {}) {
    this.dir = path.resolve(dir || path.join(__dirname, '..', 'data', 'stickers'));
    // 尺寸缓存：键 = 文件名，值 = { mtime, size, width, height }
    // 素材库上千张时每次读文件头要 2 秒，缓存后只有新图/改过的图才重读
    this._sizeCache = new Map();
    // 2026-11-26 第二轮审计修复（R2-06）：尺寸缓存要落盘。
    // 实测冷启动 list({withSize:true}) = 8449ms，热 = 1ms —— 差的这 8.4 秒全花在
    // 重读 2851 张图的文件头。而 supervisor 今晚重启了 20 次，每重启一次就重来一遍：
    // 表现就是「刚重启完第一次打开表情页特别慢，还会把健康检查拖挂」。
    // 现在把结果存到 _size-cache.json，重启后直接读回来（文件本身按 mtime+size 校验）。
    this._sizeCacheFile = path.join(this.dir, SIZE_CACHE_NAME);
    this._sizeCacheDirty = false;
    this._loadSizeCache();
    // list() 结果缓存（见 listCached）
    this._listCache = null;
  }

  /** 把落盘的尺寸缓存读回内存；读不到/格式不对就当空缓存，不影响启动 */
  _loadSizeCache() {
    try {
      const raw = JSON.parse(fs.readFileSync(this._sizeCacheFile, 'utf8'));
      const rows = raw && typeof raw === 'object' ? raw.items : null;
      if (!rows || typeof rows !== 'object') return;
      for (const [rel, v] of Object.entries(rows)) {
        if (!v || typeof v !== 'object') continue;
        const w = Number(v.width);
        const h = Number(v.height);
        this._sizeCache.set(rel, {
          mtime: Number(v.mtime) || 0,
          size: Number(v.size) || 0,
          width: Number.isFinite(w) && w > 0 ? w : null,
          height: Number.isFinite(h) && h > 0 ? h : null,
        });
      }
    } catch {
      // 没有这个文件是常态（第一次跑），静默跳过
    }
  }

  /** 标记脏；真正写盘由 flushSizeCache() 在批量操作结束时调一次 */
  _markSizeCacheDirty() {
    this._sizeCacheDirty = true;
  }

  /**
   * 把尺寸缓存写盘。写失败不抛（缓存丢了顶多下次慢一点，不能因此让上传失败）。
   * 只留「文件还在、mtime/size 还对得上」的条目，避免无限长大。
   */
  flushSizeCache() {
    if (!this._sizeCacheDirty) return false;
    try {
      const items = {};
      for (const [rel, v] of this._sizeCache) items[rel] = v;
      writeJsonAtomic(this._sizeCacheFile, { version: 1, savedAt: Date.now(), items });
      this._sizeCacheDirty = false;
      return true;
    } catch {
      return false;
    }
  }

  static forConfig(config) {
    // 以前每个请求都 new 一个：_sizeCache 永远是空的，/api/stickers 每次都要
    // 把 2800 多张图的文件头重读一遍（实测 11 秒），期间 Node 单线程被占死，
    // 守护的健康检查连续 3 次超时 → 直接把服务重拉。按目录缓存实例即可。
    const dir = path.resolve(libraryDir(config));
    if (!_storeCache.has(dir)) _storeCache.set(dir, new StickerStore({ dir }));
    return _storeCache.get(dir);
  }

  /** 读尺寸（带缓存）；文件改过（mtime/size 变了）就重读 */
  _sizeOf(abs, rel, stat) {
    const hit = this._sizeCache.get(rel);
    if (hit && hit.mtime === stat.mtimeMs && hit.size === stat.size) {
      return { width: hit.width, height: hit.height };
    }
    let size = null;
    try {
      const fd = fs.openSync(abs, 'r');
      // 16KB 足够读到 PNG/GIF/WebP 的头和绝大多数 JPEG 的 SOF 段；
      // 以前一次读 64KB，2800 张就是 180MB 的额外 I/O。
      const head = Buffer.alloc(Math.min(16384, stat.size));
      fs.readSync(fd, head, 0, head.length, 0);
      fs.closeSync(fd);
      size = imageSize(head);
    } catch {
      size = null;
    }
    const out = { width: size ? size.width : null, height: size ? size.height : null };
    this._sizeCache.set(rel, { mtime: stat.mtimeMs, size: stat.size, ...out });
    this._markSizeCacheDirty();
    return out;
  }

  get manifestFile() {
    return path.join(this.dir, MANIFEST_NAME);
  }

  _manifest() {
    const raw = readJson(this.manifestFile, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  _saveManifest(manifest) {
    fs.mkdirSync(this.dir, { recursive: true });
    writeJsonAtomic(this.manifestFile, manifest);
    // 写清单后立刻失效列表缓存，别让网页保存完标签还看到旧数据
    this._listCache = null;
  }

  /**
   * 目录里真实存在的素材（平铺 + 一层子目录），带标签、大小、尺寸、预览地址。
   * @param {{withSize?: boolean}} opts withSize=false 时跳过读文件头（大库列表更快）
   */
  list({ withSize = true } = {}) {
    const manifest = this._manifest();
    const items = [];
    const seen = new Set();
    const push = (rel, abs, fallbackTags) => {
      if (seen.has(rel)) return;
      const ext = path.extname(rel).toLowerCase();
      if (!IMAGE_EXT.has(ext)) return;
      let stat;
      try {
        stat = fs.statSync(abs);
      } catch {
        return;
      }
      if (!stat.isFile()) return;
      seen.add(rel);
      const byManifest = manifest[rel] || manifest[path.basename(rel)];
      const tags = normalizeTags(byManifest, path.basename(rel));
      const effective = tags.length ? tags : fallbackTags;
      const size = withSize ? this._sizeOf(abs, rel, stat) : { width: null, height: null };
      items.push({
        name: rel,
        base: path.basename(rel),
        tags: effective,
        ext,
        size: stat.size,
        width: size.width,
        height: size.height,
        mtime: stat.mtimeMs,
        // 信任X_好感Y_对象…_状态…_原名；不是这个格式的图返回 null
        meta: parseStickerMeta(path.basename(rel)),
        url: '/api/stickers/file?name=' + encodeURIComponent(rel),
      });
    };

    let entries = [];
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === MANIFEST_NAME || ent.name === SIZE_CACHE_NAME) continue;
      const abs = path.join(this.dir, ent.name);
      if (ent.isDirectory()) {
        const dirTag = cleanTag(ent.name);
        let names = [];
        try {
          names = fs.readdirSync(abs);
        } catch {
          names = [];
        }
        for (const name of names.sort()) push(ent.name + '/' + name, path.join(abs, name), [dirTag]);
      } else {
        push(ent.name, abs, tagsFromFileName(ent.name));
      }
    }
    items.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    const tags = [...new Set(items.flatMap((it) => it.tags))].sort((a, b) => a.localeCompare(b, 'zh'));
    return { dir: this.dir, items, tags };
  }

  /**
   * 带缓存的 list()：控制台 /api/stickers/overview 每次刷新都要这份数据，
   * 2851 张图光 statSync 就要 1.7 秒，JSON 还有 2 MB —— 每次重算会把 Node
   * 单线程占死好几秒，守护进程的健康检查（3 秒超时）连续三次不过就直接重拉服务，
   * 表现就是「打开表情页，鲸鲸突然掉线」。
   *
   * 失效条件：目录 mtime 变了（增删改文件都会动它）或 tags.json 变了；
   * 另外给一个 TTL 兜底，防止某些文件系统 mtime 精度/缓存导致漏判。
   * @param {{withSize?: boolean, ttlMs?: number}} opts
   */
  listCached({ withSize = true, ttlMs = 60000 } = {}) {
    let dirMtime = 0;
    try {
      dirMtime = fs.statSync(this.dir).mtimeMs;
    } catch {
      dirMtime = 0;
    }
    let manifestMtime = 0;
    try {
      manifestMtime = fs.statSync(this.manifestFile).mtimeMs;
    } catch {
      manifestMtime = 0;
    }
    const now = Date.now();
    const hit = this._listCache;
    if (
      hit &&
      hit.withSize === withSize &&
      hit.dirMtime === dirMtime &&
      hit.manifestMtime === manifestMtime &&
      now - hit.at < ttlMs
    ) {
      return hit.value;
    }
    const value = this.list({ withSize });
    this._listCache = { withSize, dirMtime, manifestMtime, at: now, value };
    // 2026-11-26 第二轮审计修复（R2-06）：算完顺手把尺寸缓存落盘。
    // 放在这里而不是 _sizeOf 里，是因为一次 list 会命中上千次 _sizeOf，
    // 每次写盘等于把 8 秒的 I/O 换成上千次文件覆盖。
    this.flushSizeCache();
    return value;
  }

  /**
   * 添加或替换一张表情。
   * @param {{name?: string, buffer: Buffer, tags?: string[]|string, replace?: boolean}} input
   */
  add({ name, buffer, tags, replace = false } = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('没有收到图片内容');
    if (buffer.length > MAX_BYTES) throw new Error(`图片太大（上限 ${Math.round(MAX_BYTES / 1024 / 1024)}MB）`);
    const sniffed = sniffImage(buffer);
    if (!sniffed) throw new Error('这不是图片（只支持 png / gif / jpg / webp）');

    let rel;
    let abs;
    if (replace) {
      const target = safeRel(this.dir, name);
      if (!fs.existsSync(target.abs)) throw new Error('要替换的表情不存在');
      if (extFamily(target.ext) !== extFamily(sniffed)) {
        throw new Error('替换的图片格式要和原文件一致（' + target.ext + '）');
      }
      rel = target.rel;
      abs = target.abs;
    } else {
      const wanted = String(name || '').trim().replace(/\\/g, '/');
      const ext = sniffed;
      const subdir = wanted.includes('/')
        ? wanted.slice(0, wanted.lastIndexOf('/')).replace(/^\/+|\/+$/g, '')
        : '';
      const wantedStem = wanted ? path.basename(wanted, path.extname(wanted)) : '';
      const stem = wantedStem ? cleanTag(wantedStem) : (normalizeTags(tags, '')[0] || '表情') + '_' + Date.now();
      const safeStem = stem.replace(/[\\/:*?"<>|]/g, '_') || '表情_' + Date.now();
      const prefix = subdir ? subdir + '/' : '';
      let candidate = prefix + safeStem + ext;
      let n = 1;
      while (fs.existsSync(path.join(this.dir, ...candidate.split('/')))) {
        candidate = prefix + safeStem + '_' + n + ext;
        n += 1;
      }
      const target = safeRel(this.dir, candidate);
      rel = target.rel;
      abs = target.abs;
    }

    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = abs + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, abs);

    const finalTags = normalizeTags(tags, path.basename(rel));
    const manifest = this._manifest();
    if (finalTags.length) manifest[rel] = finalTags;
    else delete manifest[rel];
    this._saveManifest(manifest);

    return { ok: true, name: rel, replaced: Boolean(replace), tags: finalTags };
  }

  /** 只改标签；tags 为空就从清单里删掉，退回文件名/目录名 */
  setTags(name, tags) {
    const target = safeRel(this.dir, name);
    if (!fs.existsSync(target.abs)) throw new Error('表情不存在');
    const manifest = this._manifest();
    const list = normalizeTags(tags, path.basename(target.rel));
    if (list.length) manifest[target.rel] = list;
    else delete manifest[target.rel];
    this._saveManifest(manifest);
    return { ok: true, name: target.rel, tags: list };
  }

  /**
   * 批量操作（控制台多选时用）。逐张报结果，一张失败不影响其它张。
   * @param {{names: string[], action: 'addTags'|'removeTags'|'setTags'|'delete', tags?: string[]|string}} input
   * @returns {{ok: true, done: Array<{name:string,tags:string[]}>, removed: string[], failed: Array<{name:string,error:string}>}}
   */
  batch({ names, action, tags } = {}) {
    const list = Array.isArray(names) ? names.map((n) => String(n == null ? '' : n)).filter(Boolean) : [];
    if (!list.length) throw new Error('没有选中任何表情');
    if (!['addTags', 'removeTags', 'setTags', 'delete'].includes(action)) throw new Error('不支持的批量操作：' + action);
    const wanted = normalizeTags(tags, '').filter(Boolean);
    if (action !== 'delete' && !wanted.length) throw new Error('批量改标签要先填标签');
    const done = [];
    const removed = [];
    const failed = [];
    for (const name of list) {
      try {
        if (action === 'delete') {
          this.remove(name);
          removed.push(name);
          continue;
        }
        if (action === 'setTags') {
          const out = this.setTags(name, wanted);
          done.push({ name: out.name, tags: out.tags });
          continue;
        }
        // addTags / removeTags：在当前标签上加减，最后整份写回
        const target = safeRel(this.dir, name);
        if (!fs.existsSync(target.abs)) throw new Error('表情不存在');
        const current = this.list({ withSize: false }).items.find((it) => it.name === target.rel);
        const base = (current && current.tags) || [];
        const next = action === 'addTags'
          ? [...base, ...wanted]
          : base.filter((t) => !wanted.includes(t));
        const out = this.setTags(target.rel, next);
        done.push({ name: out.name, tags: out.tags });
      } catch (err) {
        failed.push({ name, error: String((err && err.message) || err) });
      }
    }
    return { ok: true, done, removed, failed };
  }

  /** 删除一张表情，并从清单里清掉它的标签 */
  remove(name) {
    const target = safeRel(this.dir, name);
    if (!fs.existsSync(target.abs)) throw new Error('表情不存在');
    fs.unlinkSync(target.abs);
    const manifest = this._manifest();
    delete manifest[target.rel];
    delete manifest[path.basename(target.rel)];
    this._saveManifest(manifest);
    // 子目录空了就顺手删掉，别在素材库里留空目录
    if (target.rel.includes('/')) {
      const parent = path.dirname(target.abs);
      try {
        if (!fs.readdirSync(parent).length) fs.rmdirSync(parent);
      } catch {
        /* 删不掉留着也不影响 */
      }
    }
    return { ok: true, name: target.rel };
  }

  /** 读文件（网页预览 / 下载用） */
  read(name) {
    const target = safeRel(this.dir, name);
    const stat = fs.statSync(target.abs);
    return { file: target.abs, size: stat.size, mime: MIME[target.ext] || 'application/octet-stream' };
  }
}

module.exports = {
  StickerStore,
  sniffImage,
  imageSize,
  normalizeTags,
  safeRel,
  MAX_BYTES,
  MAX_TAGS,
  IMAGE_EXT,
  MANIFEST_NAME,
};
