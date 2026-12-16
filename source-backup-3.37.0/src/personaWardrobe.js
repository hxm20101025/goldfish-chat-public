'use strict';

/**
 * 她常穿的衣服 —— 一组服装照片，画图时当「服装参考图」用，也可以一句话指定今天穿哪套。
 *
 * 2026-12-11 用户原话（拍板需求）：
 *   「图片生成加入她常穿的衣服选项（导入图片生成图片场景加常穿的衣服）」
 *   —— 和「她常去的场景」完全对称：场景解决「环境每次不一样」，
 *      衣服解决「衣服每次不一样 / 只会画默认那套女仆装」。
 *
 * 为什么必须是图而不是一句文字：
 *   光写「蓝色毛衣」，模型每次画的毛衣版型都不同（领口、花纹、长度全随机）；
 *   而「她常穿的衣服」需要的是**同一件衣服**反复出现在不同画面里 —— 只能靠参考图。
 *
 * 文件放在 data/persona/wardrobe/，元数据 wardrobe.json：
 *   {
 *     "current": "蓝色毛衣",              ← 今天穿这套（画图默认套用，空 = 不强制）
 *     "items": [ { "id": "蓝色毛衣", "name": "蓝色毛衣", "file": "蓝色毛衣.png",
 *                  "desc": "奶蓝色粗针织圆领毛衣，袖口卷起，配白色百褶裙",
 *                  "tags": ["毛衣", "蓝色"], "ts": 1763… }, … ]
 *   }
 *
 * 与场景的差别：
 *   - 衣服有「今天穿这套」的概念（current），场景没有；
 *   - 衣服支持 tags 别名匹配 —— 「穿那件毛衣」也能命中「蓝色毛衣」。
 *
 * 服装照怎么用：万相 i2i 单次最多 3 张图 —— 人物三视图 + 场景图 + 衣服图正好 3 张；
 * 方舟 / OpenAI 支持更多张。传不了第 3 张时靠 desc 把衣服讲清楚。
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_ITEMS = 24;
const NAME_MAX = 20;
const DESC_MAX = 300;

function dataDirOf(config) {
  return (config && config.paths && config.paths.dataDir) || path.join(__dirname, '..', 'data');
}

function wardrobeDir(config) {
  return path.join(dataDirOf(config), 'persona', 'wardrobe');
}

function metaFile(config) {
  return path.join(wardrobeDir(config), 'wardrobe.json');
}

function readMeta(config) {
  try {
    const raw = fs.readFileSync(metaFile(config), 'utf8').replace(/^\uFEFF/, '');
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return { current: '', items: [] };
    // 老格式容错：万一是裸数组
    const items = Array.isArray(obj) ? obj : obj.items;
    return {
      current: typeof obj.current === 'string' ? obj.current : '',
      items: Array.isArray(items) ? items.filter((x) => x && typeof x === 'object') : [],
    };
  } catch {
    return { current: '', items: [] };
  }
}

function writeMeta(config, obj) {
  const dir = wardrobeDir(config);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(metaFile(config), JSON.stringify(obj, null, 2), 'utf8');
}

function extOf(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  return 'jpg';
}

function mimeOfFile(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

/** 解析 data:image/png;base64,xxx（也接受纯 base64，按 jpg 处理） */
function parseDataUrl(dataUrl) {
  const s = String(dataUrl || '').trim();
  const m = s.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/i);
  if (m) {
    return { mime: m[1] || 'image/jpeg', base64: String(m[3] || '').replace(/\s+/g, '') };
  }
  return { mime: 'image/jpeg', base64: s.replace(/\s+/g, '') };
}

/** 衣服名（= id）：去掉会破坏文件名的字符。同一个名字再传一次算「换图」，不新增一条。 */
function cleanName(raw) {
  const s = String(raw || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX);
  return s;
}

function absOf(config, file) {
  const name = path.basename(String(file || ''));
  if (!name) return '';
  return path.join(wardrobeDir(config), name);
}

/** 列表（给网页用）。url 带 ts 打散缓存，换了图浏览器不会还显示旧图 */
function list(config) {
  const { current, items } = readMeta(config);
  return {
    current,
    items: items.map((it) => {
      const file = path.basename(String(it.file || ''));
      const abs = file ? absOf(config, file) : '';
      let exists = false;
      try { exists = Boolean(abs && fs.statSync(abs).isFile()); } catch { exists = false; }
      const id = String(it.id || it.name || '');
      return {
        id,
        name: String(it.name || id),
        desc: String(it.desc || ''),
        tags: Array.isArray(it.tags) ? it.tags.filter((x) => typeof x === 'string') : [],
        ts: Number(it.ts) || 0,
        bytes: Number(it.bytes) || 0,
        current: Boolean(current) && current === id,
        exists,
        url: exists ? `/api/persona/wardrobe/file?id=${encodeURIComponent(id)}&v=${Number(it.ts) || 0}` : '',
      };
    }).filter((x) => x.id),
  };
}

/**
 * 存一套衣服图。同名覆盖（旧文件删掉，避免目录里堆没人用的图）。
 * @returns {{ok:boolean, item?:object, error?:string}}
 */
function save(config, { name = '', dataUrl = '', desc = '', tags = null } = {}) {
  const id = cleanName(name);
  if (!id) return { ok: false, error: '先给这套衣服起个名字' };
  const parsed = parseDataUrl(dataUrl);
  if (!parsed.base64) return { ok: false, error: '图片是空的' };
  let buf;
  try { buf = Buffer.from(parsed.base64, 'base64'); } catch { return { ok: false, error: '图片格式不对' }; }
  if (!buf.length) return { ok: false, error: '图片是空的' };
  if (buf.length > MAX_BYTES) return { ok: false, error: '图片太大了（超过 10MB），换张小一点的' };
  // 用真实文件头判扩展名，不信 data:image 声明（声明可以随便写）
  const isJpg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isWebp = buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  const isGif = buf.length > 6 && buf.toString('ascii', 0, 3) === 'GIF';
  // 和场景图一致：只认真图片头，防止把随便什么文件传进来当衣服图
  if (!isJpg && !isPng && !isWebp && !isGif) return { ok: false, error: '这不是 jpg/png/webp/gif 图片' };
  const ext = isPng ? 'png' : isWebp ? 'webp' : isGif ? 'gif' : 'jpg';
  const meta = readMeta(config);
  const idx = meta.items.findIndex((x) => String(x.id || x.name || '') === id);
  if (idx < 0 && meta.items.length >= MAX_ITEMS) {
    return { ok: false, error: `最多存 ${MAX_ITEMS} 套衣服，先删掉几套再传` };
  }
  const dir = wardrobeDir(config);
  fs.mkdirSync(dir, { recursive: true });
  const file = `${id}.${ext}`;
  // 同名换图：先把旧扩展名的文件删掉，避免目录里留垃圾
  for (const oldExt of ['png', 'jpg', 'jpeg', 'webp', 'gif']) {
    const p = path.join(dir, `${id}.${oldExt}`);
    if (p !== path.join(dir, file)) { try { fs.unlinkSync(p); } catch { /* 不存在就算了 */ } }
  }
  fs.writeFileSync(path.join(dir, file), buf);
  const item = {
    id, name: id, file, desc: String(desc || '').slice(0, DESC_MAX),
    tags: Array.isArray(tags) ? tags.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8) : [],
    ts: Date.now(), bytes: buf.length,
  };
  if (idx >= 0) meta.items[idx] = item; else meta.items.push(item);
  // 同名换图时如果原先就是「今天穿这套」，保持 current 指向不变
  writeMeta(config, meta);
  return { ok: true, item };
}

function remove(config, id) {
  const key = String(id || '').trim();
  if (!key) return { ok: false, error: '要删哪套衣服？' };
  const meta = readMeta(config);
  const idx = meta.items.findIndex((x) => String(x.id || x.name || '') === key);
  if (idx < 0) return { ok: false, error: '没有这套衣服：' + key };
  const file = meta.items[idx].file;
  if (file) {
    try { fs.unlinkSync(path.join(wardrobeDir(config), path.basename(String(file)))); } catch { /* ignore */ }
  }
  meta.items.splice(idx, 1);
  if (meta.current === key) meta.current = '';
  writeMeta(config, meta);
  return { ok: true, id: key };
}

function removeAll(config) {
  const meta = readMeta(config);
  let removed = 0;
  for (const it of meta.items) {
    const file = it && it.file;
    if (!file) continue;
    try {
      fs.unlinkSync(path.join(wardrobeDir(config), path.basename(String(file))));
      removed += 1;
    } catch { /* 文件可能早就没了，继续删下一套 */ }
  }
  meta.items = [];
  meta.current = '';
  writeMeta(config, meta);
  return { ok: true, removed };
}

function setDesc(config, id, desc) {
  const key = String(id || '').trim();
  const meta = readMeta(config);
  const idx = meta.items.findIndex((x) => String(x.id || x.name || '') === key);
  if (idx < 0) return { ok: false, error: '没有这套衣服：' + key };
  meta.items[idx] = { ...meta.items[idx], desc: String(desc || '').slice(0, DESC_MAX) };
  writeMeta(config, meta);
  return { ok: true };
}

function setTags(config, id, tags) {
  const key = String(id || '').trim();
  const meta = readMeta(config);
  const idx = meta.items.findIndex((x) => String(x.id || x.name || '') === key);
  if (idx < 0) return { ok: false, error: '没有这套衣服：' + key };
  const list = (Array.isArray(tags) ? tags : String(tags || '').split(/[,，、\s]+/))
    .map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8);
  meta.items[idx] = { ...meta.items[idx], tags: list };
  writeMeta(config, meta);
  return { ok: true, tags: list };
}

/**
 * 设定 / 取消「今天穿这套」。传空 = 取消（回到「不强制服装」，画图照人物参考图那套默认衣服）。
 */
function setCurrent(config, id) {
  const key = String(id || '').trim();
  const meta = readMeta(config);
  if (!key) {
    meta.current = '';
    writeMeta(config, meta);
    return { ok: true, current: '' };
  }
  const idx = meta.items.findIndex((x) => String(x.id || x.name || '') === key);
  if (idx < 0) return { ok: false, error: '没有这套衣服：' + key + '（先在人设页传一张）' };
  meta.current = key;
  writeMeta(config, meta);
  return { ok: true, current: key };
}

function fileOf(config, id) {
  const key = String(id || '').trim();
  const it = readMeta(config).items.find((x) => String(x.id || x.name || '') === key);
  if (!it || !it.file) return '';
  const abs = absOf(config, it.file);
  try { return fs.statSync(abs).isFile() ? abs : ''; } catch { return ''; }
}

/** 有哪几套可用的衣服（带 file/mime/desc/tags/current），给画图用 */
function existing(config) {
  const { current, items } = readMeta(config);
  const out = [];
  for (const it of items) {
    const id = String(it.id || it.name || '');
    const file = fileOf(config, id);
    if (!file) continue;
    out.push({
      id,
      name: String(it.name || id),
      file,
      mime: mimeOfFile(file),
      desc: String(it.desc || ''),
      tags: Array.isArray(it.tags) ? it.tags.map((x) => String(x || '').trim()).filter(Boolean) : [],
      current: Boolean(current) && current === id,
    });
  }
  return out;
}

/**
 * 从一句话里认出「她今天该穿哪套」。
 * 匹配顺序：① 名字原样出现在原话里 → ② 标签命中（「那件毛衣」）。
 * 多个命中取名字/标签最长的。刻意不做模糊包含：宁可认不出退回 current/默认，也不要画错衣服。
 */
function matchIn(texts, items = []) {
  const hay = (Array.isArray(texts) ? texts : [texts]).map((x) => String(x || '')).join(' ');
  if (!hay.trim()) return null;
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return null;
  let best = null;
  let bestLen = 0;
  for (const it of list) {
    const name = String((it && (it.name || it.id)) || '').trim();
    if (!name || !hay.includes(name)) continue;
    if (name.length > bestLen) { best = it; bestLen = name.length; }
  }
  if (best) return best;
  for (const it of list) {
    for (const tag of (Array.isArray(it.tags) ? it.tags : [])) {
      const t = String(tag || '').trim();
      if (!t || t.length < 2 || !hay.includes(t)) continue;
      if (t.length > bestLen) { best = it; bestLen = t.length; }
    }
  }
  return best;
}

/** 有没有明确说「要换衣服 / 提了衣服这件事」——用于「提了但没匹配上」时如实回话，避免假确认 */
const OUTFIT_MENTION_RE = /衣服|穿搭|外套|裙子|连衣裙|毛衣|卫衣|衬衫|T恤|裤|裙|鞋|袜子|围裙|制服|校服|睡衣|泳装|和服|汉服|JK|西装|大衣|风衣|夹克|背心|吊带|换装|换件|穿上|穿着/;

function mentionOf(text) {
  return OUTFIT_MENTION_RE.test(String(text || ''));
}

/** 服装的「长相描述」串起来，供提示词用（传不了参考图时靠它） */
function outfitTextOf(item) {
  if (!item) return '';
  const name = String(item.name || item.id || '').trim();
  const desc = String(item.desc || '').trim();
  return desc ? `${name}（${desc}）` : name;
}

module.exports = {
  MAX_ITEMS, wardrobeDir, metaFile, cleanName, list, save, remove, removeAll,
  setDesc, setTags, setCurrent, fileOf, existing, matchIn, mentionOf,
  outfitTextOf, readMeta, mimeOfFile, parseDataUrl, OUTFIT_MENTION_RE,
};
