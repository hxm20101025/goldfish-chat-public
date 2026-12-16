'use strict';

/**
 * 她常去的场景 —— 一组场景照片，画图时当参考图用。
 *
 * 2026-11-22 用户要求（原话）：「她常在的地方（可添加或删除：她的房间/厨房/客厅/画室/厕所
 * 等常去场景，图片生成时参考她在干什么或命令她去干什么参考生成）」，
 * 随后澄清：「导入的是图片图片要列出来参考的，导入图片的」—— 所以这里存的是一张张图，
 * 不是一串房间名。
 *
 * 为什么要存图：光有「厨房」两个字，模型每次画出来的厨房都不一样；
 * 有一张实拍/参考图，她「在自己厨房做饭」的每一张就都是同一个厨房。
 *
 * 文件放在 data/persona/scenes/，元数据 scenes.json：
 *   { "items": [ { "id": "厨房", "name": "厨房", "file": "厨房.png",
 *                  "desc": "暖色橱柜、白色台面、窗台上一盆绿萝", "ts": 1763… }, … ] }
 *
 * desc 是「这个场景长什么样」，两种来源：
 *   1. 网页上点「让她认一下」——视觉模型看图写的（推荐，图生图以外的模型靠它）
 *   2. 手填
 *
 * 为什么需要 desc：通义万相 i2i 只吃一张底图（人物参考照），塞不进第二张场景图，
 * 所以走万相时只能把 desc 拼进提示词；火山方舟 Seedream 支持多图参考，
 * 直接把场景图 data URI 一起传过去（见 refsFor()）。
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_ITEMS = 24;
const NAME_MAX = 20;

function scenesDir(config) {
  const dataDir = (config && config.paths && config.paths.dataDir) || path.join(__dirname, '..', 'data');
  return path.join(dataDir, 'persona', 'scenes');
}

function metaFile(config) {
  return path.join(scenesDir(config), 'scenes.json');
}

function readMeta(config) {
  try {
    const raw = fs.readFileSync(metaFile(config), 'utf8').replace(/^\uFEFF/, '');
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return { items: [] };
    // 老格式容错：万一是裸数组
    const items = Array.isArray(obj) ? obj : obj.items;
    return { items: Array.isArray(items) ? items.filter((x) => x && typeof x === 'object') : [] };
  } catch {
    return { items: [] };
  }
}

function writeMeta(config, obj) {
  const dir = scenesDir(config);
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

/**
 * 场景名（= id）：去掉会破坏文件名的字符。
 * 名字就是身份——同一个名字再传一次算「换图」，不新增一条。
 */
function cleanName(raw) {
  const s = String(raw || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')   // 文件名非法字符
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX);
  return s;
}

function absOf(config, file) {
  const name = path.basename(String(file || ''));
  if (!name) return '';
  return path.join(scenesDir(config), name);
}

/** 列表（给网页用）。url 带 ts 打散缓存，换了图浏览器不会还显示旧图 */
function list(config) {
  const { items } = readMeta(config);
  return items.map((it) => {
    const file = path.basename(String(it.file || ''));
    const abs = file ? absOf(config, file) : '';
    let exists = false;
    try { exists = Boolean(abs && fs.statSync(abs).isFile()); } catch { exists = false; }
    const id = String(it.id || it.name || '');
    return {
      id,
      name: String(it.name || id),
      desc: String(it.desc || ''),
      ts: Number(it.ts) || 0,
      bytes: Number(it.bytes) || 0,
      exists,
      url: exists ? `/api/persona/scenes/file?id=${encodeURIComponent(id)}&v=${Number(it.ts) || 0}` : '',
    };
  }).filter((x) => x.id);
}

/**
 * 存一张场景图。同名覆盖（旧文件删掉，避免目录里堆没人用的图）。
 * @returns {{ok:boolean, item?:object, error?:string}}
 */
function save(config, { name = '', dataUrl = '' } = {}) {
  const key = cleanName(name);
  if (!key) return { ok: false, error: '给这个场景起个名字吧（比如「她的房间」「厨房」）' };
  const parsed = parseDataUrl(dataUrl);
  if (!parsed.base64) return { ok: false, error: '没有收到图片数据' };
  let buf;
  try {
    buf = Buffer.from(parsed.base64, 'base64');
  } catch {
    return { ok: false, error: '图片数据不是合法的 base64' };
  }
  if (!buf.length) return { ok: false, error: '图片是空的' };
  if (buf.length > MAX_BYTES) return { ok: false, error: '图片太大（超过 10MB），先压小一点' };
  // 只认图片头，防止把随便什么文件传进来
  const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50;
  const isWebp = buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP';
  const isGif = buf.slice(0, 3).toString() === 'GIF';
  if (!isJpg && !isPng && !isWebp && !isGif) return { ok: false, error: '这不是 jpg/png/webp/gif 图片' };

  const meta = readMeta(config);
  const idx = meta.items.findIndex((x) => String(x.id || x.name || '') === key);
  if (idx < 0 && meta.items.length >= MAX_ITEMS) {
    return { ok: false, error: `场景最多 ${MAX_ITEMS} 个，先删掉几个不用的` };
  }
  const dir = scenesDir(config);
  fs.mkdirSync(dir, { recursive: true });
  // 旧文件先删（同名换图 / 换扩展名都要清掉旧的）
  if (idx >= 0 && meta.items[idx].file) {
    try { fs.unlinkSync(path.join(dir, path.basename(String(meta.items[idx].file)))); } catch { /* 旧文件没了就算了 */ }
  }
  const file = key + '.' + extOf(parsed.mime);
  fs.writeFileSync(path.join(dir, file), buf);
  const rec = {
    id: key,
    name: key,
    file,
    // 换了图，desc 就过期了（房间可能变了），清掉让人重新认
    desc: '',
    ts: Date.now(),
    bytes: buf.length,
  };
  if (idx >= 0) meta.items[idx] = rec; else meta.items.push(rec);
  writeMeta(config, meta);
  return { ok: true, item: { ...rec, url: '' } };
}

function remove(config, id) {
  const key = String(id || '').trim();
  if (!key) return { ok: false, error: '要删哪个场景？' };
  const meta = readMeta(config);
  const idx = meta.items.findIndex((x) => String(x.id || x.name || '') === key);
  if (idx < 0) return { ok: false, error: '没有这个场景：' + key };
  const file = meta.items[idx].file;
  if (file) {
    try { fs.unlinkSync(path.join(scenesDir(config), path.basename(String(file)))); } catch { /* ignore */ }
  }
  meta.items.splice(idx, 1);
  writeMeta(config, meta);
  return { ok: true, id: key };
}

/**
 * 清空全部场景参考图（2026-11-26 复查修复 R3 E100/P1）。
 * 以前网页上的「只留默认名字」只把内存数组清空、连 DELETE 都没发 —— 刷新一下图全回来了，
 * 是假操作。现在真的逐张删文件 + 清元数据。
 */
function removeAll(config) {
  const meta = readMeta(config);
  let removed = 0;
  for (const it of meta.items) {
    const file = it && it.file;
    if (!file) continue;
    try {
      fs.unlinkSync(path.join(scenesDir(config), path.basename(String(file))));
      removed += 1;
    } catch { /* 文件可能早就没了，继续删下一张 */ }
  }
  meta.items = [];
  writeMeta(config, meta);
  return { ok: true, removed };
}

function setDesc(config, id, desc) {
  const key = String(id || '').trim();
  const meta = readMeta(config);
  const idx = meta.items.findIndex((x) => String(x.id || x.name || '') === key);
  if (idx < 0) return { ok: false, error: '没有这个场景：' + key };
  meta.items[idx] = { ...meta.items[idx], desc: String(desc || '').slice(0, 600) };
  writeMeta(config, meta);
  return { ok: true };
}

function fileOf(config, id) {
  const key = String(id || '').trim();
  const it = readMeta(config).items.find((x) => String(x.id || x.name || '') === key);
  if (!it || !it.file) return '';
  const abs = absOf(config, it.file);
  try { return fs.statSync(abs).isFile() ? abs : ''; } catch { return ''; }
}

/** 有哪几个可用场景（带 file/mime/desc），给画图用 */
function existing(config) {
  const { items } = readMeta(config);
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
    });
  }
  return out;
}

/**
 * 从一句话里认出「她的哪个场景」，返回命中的那一条（不是字符串）。
 * 规则：名字出现在原文里就算命中；多个命中取最长的名字（「她的房间」优先于「房间」）。
 */
function matchIn(texts, items = []) {
  const hay = (Array.isArray(texts) ? texts : [texts]).map((x) => String(x || '')).join(' ');
  if (!hay.trim()) return null;
  let best = null;
  for (const it of items) {
    const name = String((it && (it.name || it.id)) || '').trim();
    if (!name) continue;
    if (!hay.includes(name)) continue;
    if (!best || name.length > String(best.name || best.id || '').length) best = it;
  }
  return best;
}

/**
 * 场景的「长相描述」串起来，供提示词用（万相单底图时只能靠这个）。
 * 没写 desc 的就退回名字本身（「地点是她的厨房」也总比没有强）。
 */
function placeTextOf(item) {
  if (!item) return '';
  const name = String(item.name || item.id || '').trim();
  const desc = String(item.desc || '').trim();
  return desc ? `${name}（${desc}）` : name;
}

module.exports = {
  MAX_ITEMS, scenesDir, metaFile, cleanName, list, save, remove, removeAll, setDesc,
  fileOf, existing, matchIn, placeTextOf, readMeta, mimeOfFile, parseDataUrl,
};
