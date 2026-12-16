'use strict';

/**
 * 她的三张照片：童年 / 少女 / 现在。
 *
 * 为什么要存这三张：图片模型本身不认识「鲸鲸」，每次只靠文字描述长相，
 * 生成出来一张一个样。把三张参考照交给支持多图参考的模型（火山方舟 Seedream 4.0），
 * 才能在「小时候」「现在」这些不同场景里保持同一张脸。
 *
 * 文件放在 data/persona/refs/，元数据 refs.json：
 *   { "child": { "file": "child.jpg", "desc": "六岁，圆脸…", "ts": 1763… }, … }
 *
 * desc 是「长相描述」，可以用视觉模型从照片里读出来（网页上点「让她认一下」），
 * 也可以手填。不支持参考图的模型（通义万相）就靠这段描述保持一致性。
 */

const fs = require('node:fs');
const path = require('node:path');

const SLOTS = ['child', 'teen', 'adult'];
const SLOT_LABEL = { child: '小时候', teen: '少女时期', adult: '现在' };
const MAX_BYTES = 10 * 1024 * 1024;

function refsDir(config) {
  const dataDir = (config && config.paths && config.paths.dataDir) || path.join(__dirname, '..', 'data');
  return path.join(dataDir, 'persona', 'refs');
}

function metaFile(config) {
  return path.join(refsDir(config), 'refs.json');
}

function readMeta(config) {
  try {
    const raw = fs.readFileSync(metaFile(config), 'utf8').replace(/^\uFEFF/, '');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function writeMeta(config, obj) {
  const dir = refsDir(config);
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
    const b64 = String(m[3] || '').replace(/\s+/g, '');
    return { mime: m[1] || 'image/jpeg', base64: b64 };
  }
  return { mime: 'image/jpeg', base64: s.replace(/\s+/g, '') };
}

/**
 * 三张照片的现状（给网页用）。
 * url 带 ts 做缓存打散：换了一张照片，浏览器不会还显示旧图。
 */
function list(config) {
  const meta = readMeta(config);
  const out = {};
  for (const slot of SLOTS) {
    const rec = meta[slot] || {};
    const file = String(rec.file || '');
    const abs = file ? path.join(refsDir(config), file) : '';
    let exists = false;
    try { exists = Boolean(abs && fs.statSync(abs).isFile()); } catch { exists = false; }
    out[slot] = {
      label: SLOT_LABEL[slot],
      exists,
      desc: String(rec.desc || ''),
      ts: Number(rec.ts) || 0,
      url: exists ? `/api/persona/refs/file?slot=${slot}&v=${Number(rec.ts) || 0}` : '',
    };
  }
  return out;
}

/**
 * 存一张照片。slot 必须是 child/teen/adult。
 * 同一槽位换图时把旧文件删掉，避免 data/persona/refs 里堆一堆没人用的图。
 */
function save(config, slot, dataUrl) {
  const key = String(slot || '').trim();
  if (!SLOTS.includes(key)) return { ok: false, error: 'slot 只能是 child / teen / adult' };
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

  const dir = refsDir(config);
  fs.mkdirSync(dir, { recursive: true });
  const meta = readMeta(config);
  const old = meta[key] && meta[key].file;
  if (old) {
    try { fs.unlinkSync(path.join(dir, old)); } catch { /* 旧文件没了就算了 */ }
  }
  const file = key + '.' + extOf(parsed.mime);
  fs.writeFileSync(path.join(dir, file), buf);
  meta[key] = {
    file,
    desc: String((meta[key] && meta[key].desc) || ''),
    ts: Date.now(),
  };
  writeMeta(config, meta);
  return { ok: true, slot: key, file, bytes: buf.length };
}

function remove(config, slot) {
  const key = String(slot || '').trim();
  if (!SLOTS.includes(key)) return { ok: false, error: 'slot 只能是 child / teen / adult' };
  const meta = readMeta(config);
  const rec = meta[key] || {};
  if (rec.file) {
    try { fs.unlinkSync(path.join(refsDir(config), rec.file)); } catch { /* ignore */ }
  }
  delete meta[key];
  writeMeta(config, meta);
  return { ok: true };
}

function setDesc(config, slot, desc) {
  const key = String(slot || '').trim();
  if (!SLOTS.includes(key)) return { ok: false, error: 'slot 只能是 child / teen / adult' };
  const meta = readMeta(config);
  meta[key] = { ...(meta[key] || {}), desc: String(desc || '').slice(0, 600) };
  writeMeta(config, meta);
  return { ok: true };
}

function fileOf(config, slot) {
  const rec = readMeta(config)[String(slot || '')] || {};
  if (!rec.file) return '';
  const abs = path.join(refsDir(config), rec.file);
  try { return fs.statSync(abs).isFile() ? abs : ''; } catch { return ''; }
}

/** 有哪几张（按 童年 → 少女 → 现在 的顺序，给参考图用） */
function existing(config) {
  return SLOTS.map((slot) => {
    const file = fileOf(config, slot);
    if (!file) return null;
    return {
      slot,
      label: SLOT_LABEL[slot],
      file,
      mime: mimeOfFile(file),
      desc: String((readMeta(config)[slot] || {}).desc || ''),
    };
  }).filter(Boolean);
}

/**
 * 生成用的「长相描述」：现在 → 少女 → 童年，最多取两段。
 * 只用一句「她就是这个人」把三张照片串起来，避免 prompt 太长模型反而抓不住重点。
 */
function appearanceOf(config) {
  const meta = readMeta(config);
  const parts = [];
  for (const slot of ['adult', 'teen', 'child']) {
    const d = String((meta[slot] || {}).desc || '').trim();
    if (d) parts.push(`${SLOT_LABEL[slot]}：${d}`);
    if (parts.length >= 2) break;
  }
  return parts.join('；');
}

module.exports = {
  SLOTS, SLOT_LABEL, refsDir, list, save, remove, setDesc,
  fileOf, existing, appearanceOf, readMeta, mimeOfFile,
};
