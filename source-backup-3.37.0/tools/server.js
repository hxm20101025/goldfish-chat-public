'use strict';
/**
 * 批量导入表情包 · 本地网页工具（零依赖）
 *
 * 为什么不用 src/stickerStore.js 的 add()：那个接口会把文件名截到 20 字，
 * 而关系规格文件名（信任X_好感Y_对象…_状态…_原名）远超过 20 字，会被截坏。
 * 这里按 src/stickers.js 的 META_RE 原样生成文件名，并原子更新 tags.json。
 *
 * 只监听 127.0.0.1（本机），不会把素材传到任何地方。
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { exec } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');

// 复用项目自带的看图模型（src/vision.js）：Key 从 config.json / data/settings.json 自动解析
let vision = null;
let visionConfig = null;
try {
  vision = require(path.join(ROOT, 'src', 'vision.js'));
  visionConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
} catch { /* 没有也能用手动模式 */ }
if (visionConfig) {
  visionConfig.paths = Object.assign({}, visionConfig.paths, {
    settingsFile: path.join(ROOT, 'data', 'settings.json'),
  });
}

/** 让看图模型按素材库规格输出结构化结果 */
const RECOGNIZE_PROMPT = [
  '你是表情包素材整理助手。仔细看这张图，判断它适合做成的表情包规格。',
  '只输出一个 JSON 对象，不要代码块、不要任何解释文字。字段如下：',
  '{',
  '  "desc": "一句话描述画面内容，20字以内",',
  '  "emotion": "核心情绪词，2-5个汉字，例如 开心/生气/委屈/卖萌/无语/害羞/得意/疑惑/累/哭/温柔/自信",',
  '  "affinity": 好感度整数，-100到100。开心撒娇爱心为正，嘲讽威胁敌意为负，普通中性给20到40,',
  '  "trust": 最低信任度整数，0到100。普通表情给0，亲密/限制级才给高值,',
  '  "objects": ["适合发给谁"],',
  '  "states": ["适合什么情境"],',
  '  "tags": ["标签", "标签"],',
  '}',
  'objects 只能从这个候选里选1到3个：朋友,好朋友,恋人,家人,同事,同学,闺蜜,群友,网友,死党,知心朋友,暧昧对象,喜欢的人,伴侣,对头,讨厌的人,敌人,上司,队友',
  'states 只能从这个候选里选1到3个：闲聊,打招呼时,刚上线时,群里冒泡,开心时,被逗笑,聊到高兴事,分享好消息,开玩笑,朋友斗嘴,互相吐槽,心情不好,半夜emo,压力大,加班累了,受委屈,被气到了,睡前私聊,深夜私聊,想对方了,独处时刻,约会愉快,到饭点了,求安慰,求解释,晒图,展示成果,装酷耍帅',
  'tags 给3到6个描述这张图的词，第一个必须和 emotion 完全相同。',
  '看不清就写「模糊」，绝对不要编造看不到的内容。严格输出 JSON。',
].join('\n');

const STICKER_DIR = path.resolve(process.env.STICKER_DIR || path.join(ROOT, 'data', 'stickers'));
const MANIFEST = path.join(STICKER_DIR, 'tags.json');
const HTML = path.join(__dirname, 'index.html');
const IMAGE_EXT = new Set(['.png', '.gif', '.jpg', '.jpeg', '.webp', '.apng']);
const MAX_OBJECTS = 12;
const MAX_STATES = 16;
const MAX_TAGS = 8;
const MAX_BODY = 256 * 1024 * 1024;

const DEFAULT_OBJECTS = ['朋友', '好朋友', '恋人', '家人', '同事', '同学', '闺蜜', '群友',
  '网友', '死党', '知心朋友', '暧昧对象', '喜欢的人', '伴侣', '对头', '讨厌的人', '敌人', '上司', '队友'];
const DEFAULT_STATES = ['闲聊', '打招呼时', '刚上线时', '群里冒泡', '开心时', '被逗笑',
  '聊到高兴事', '分享好消息', '开玩笑', '朋友斗嘴', '互相吐槽', '心情不好', '半夜emo',
  '压力大', '加班累了', '受委屈', '被气到了', '睡前私聊', '深夜私聊', '想对方了',
  '独处时刻', '约会愉快', '到饭点了', '求安慰', '求解释', '晒图', '展示成果', '装酷耍帅'];

/** 跟 stickers.js 的 cleanTag 一致 */
function cleanTag(raw) {
  let s = String(raw == null ? '' : raw).trim();
  s = s.replace(/[\s"'“”`]+/g, '').replace(/[，。！？!?,.;:~～…]+$/g, '');
  return s.slice(0, 20);
}
function splitList(raw) {
  const seen = new Set();
  const out = [];
  for (const part of String(raw || '').split(/[,，、;；\s]+/)) {
    const t = cleanTag(part);
    if (t && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out;
}
function clampInt(v, fallback = 0) {
  const n = Number(String(v == null ? '' : v).trim());
  if (!Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(-100, Math.trunc(n)));
}
function sanitizePrefix(raw) {
  let s = String(raw || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^[_. ]+|[_. ]+$/g, '');
  s = s.replace(/[_\-\s]+\d+$/, '');
  return s || '表情';
}
function safeNamePart(s) {
  // 对象/状态字段里不能有下划线（META_RE 用 [^_]+ 匹配）
  return String(s || '').replace(/[_]+/g, '').replace(/[,，、]+/g, ',').slice(0, 200);
}

function loadManifest() {
  try {
    const raw = JSON.parse(fs.readFileSync(MANIFEST, 'utf8').replace(/^\uFEFF/, ''));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}
function saveManifest(data) {
  fs.mkdirSync(STICKER_DIR, { recursive: true });
  const tmp = MANIFEST + '.tmp-batch';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, MANIFEST);
}

function vocabulary() {
  const objs = new Set();
  const states = new Set();
  const tags = new Set();
  const manifest = loadManifest();
  const META_RE = /^信任(-?\d+)_好感(-?\d+)_对象([^_]+)_状态([^_]+)_(.+)$/;
  for (const [name, value] of Object.entries(manifest)) {
    if (String(name).startsWith('_')) continue;
    const m = String(name).match(META_RE);
    if (m) {
      splitList(m[3]).forEach((x) => objs.add(x));
      splitList(m[4]).forEach((x) => states.add(x));
    }
    const vals = Array.isArray(value) ? value.join(',') : String(value || '');
    splitList(vals).forEach((x) => tags.add(x));
  }
  try {
    for (const name of fs.readdirSync(STICKER_DIR)) {
      const m = name.match(META_RE);
      if (m) {
        splitList(m[3]).forEach((x) => objs.add(x));
        splitList(m[4]).forEach((x) => states.add(x));
      }
    }
  } catch { /* 目录不存在就算了 */ }
  DEFAULT_OBJECTS.forEach((x) => objs.add(x));
  DEFAULT_STATES.forEach((x) => states.add(x));
  return { objects: [...objs].sort(), states: [...states].sort(), tags: [...tags].sort() };
}

function uniqueDest(desired, reserved) {
  const candidate = path.join(STICKER_DIR, desired);
  if (!fs.existsSync(candidate) && !reserved.has(desired)) return desired;
  const ext = path.extname(desired);
  const stem = path.basename(desired, ext);
  const m = stem.match(/^(.*?)_(\d+)$/);
  const root = m ? m[1] : stem;
  let n = m ? Number(m[2]) : 0;
  for (;;) {
    n += 1;
    const name = `${root}_${String(n).padStart(2, '0')}${ext}`;
    if (!fs.existsSync(path.join(STICKER_DIR, name)) && !reserved.has(name)) return name;
  }
}

/** 只算名字，不写文件 */
function buildPlan(names, opts) {
  const objects = splitList(safeNamePart(opts.objects)).slice(0, MAX_OBJECTS);
  const states = splitList(safeNamePart(opts.states)).slice(0, MAX_STATES);
  const tags = splitList(opts.tags).slice(0, MAX_TAGS);
  if (!objects.length) objects.push('朋友');
  if (!states.length) states.push('闲聊');
  if (!tags.length) tags.push('开心');
  const head = `信任${clampInt(opts.trust)}_好感${clampInt(opts.affinity)}`
    + `_对象${objects.join(',')}_状态${states.join(',')}_${sanitizePrefix(opts.prefix)}`;
  const reserved = new Set();
  const plan = [];
  const skipped = [];
  for (const raw of names || []) {
    const name = path.basename(String(raw || ''));
    const ext = path.extname(name).toLowerCase();
    if (!IMAGE_EXT.has(ext)) {
      skipped.push({ name, error: `不支持的格式 ${ext || '(无)'}` });
      continue;
    }
    const dest = uniqueDest(`${head}_01${ext}`, reserved);
    reserved.add(dest);
    plan.push({ src: name, dest, tags });
  }
  return { plan, skipped, head };
}

/** 容错解析模型返回的 JSON：模型爱裹 ```json、爱加前后解释，都尽量抠出来 */
function parseModelJson(text) {
  let s = String(text == null ? '' : text).trim();
  if (!s) return null;
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try { return JSON.parse(s); } catch { /* 继续抠 */ }
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(s.slice(a, b + 1)); } catch { /* 放弃 */ }
  }
  return null;
}

/** 把模型给的对象/状态/标签收敛到词表内，避免造出 wild 词污染 tags.json */
function intersectAllowed(list, allowed) {
  const ok = new Set(allowed);
  const seen = new Set();
  const out = [];
  for (const x of list || []) {
    const t = cleanTag(x);
    if (t && ok.has(t) && !seen.has(t)) { seen.add(t); out.push(t); }
  }
  return out;
}

function normalizeRecognition(raw, vocab) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const emotion = cleanTag(obj.emotion || (Array.isArray(obj.tags) ? obj.tags[0] : '')) || '表情';
  let tags = splitList(Array.isArray(obj.tags) ? obj.tags.join(',') : obj.tags);
  tags = intersectAllowed(tags, vocab.tags);
  if (!tags.includes(emotion)) tags.unshift(emotion);
  tags = [...new Set(tags)].slice(0, MAX_TAGS);
  let objects = intersectAllowed(splitList(Array.isArray(obj.objects) ? obj.objects.join(',') : obj.objects), vocab.objects);
  if (!objects.length) objects = ['朋友'];
  let states = intersectAllowed(splitList(Array.isArray(obj.states) ? obj.states.join(',') : obj.states), vocab.states);
  if (!states.length) states = ['闲聊'];
  return {
    desc: String(obj.desc || '').slice(0, 80),
    emotion,
    trust: clampInt(obj.trust, 0),
    affinity: clampInt(obj.affinity, 30),
    objects: objects.slice(0, MAX_OBJECTS),
    states: states.slice(0, MAX_STATES),
    tags,
  };
}

/** 一张图一条规格（AI 识别后逐张可改）：按每张自己的元数据生成文件名 */
function buildItemsPlan(items) {
  const reserved = new Set();
  const plan = [];
  const skipped = [];
  for (const it of items || []) {
    const name = path.basename(String(it && it.name || ''));
    const ext = path.extname(name).toLowerCase();
    if (!IMAGE_EXT.has(ext)) {
      skipped.push({ name, error: `不支持的格式 ${ext || '(无)'}` });
      continue;
    }
    const objects = splitList(safeNamePart(it.objects)).slice(0, MAX_OBJECTS);
    const states = splitList(safeNamePart(it.states)).slice(0, MAX_STATES);
    const tags = splitList(it.tags).slice(0, MAX_TAGS);
    if (!objects.length) objects.push('朋友');
    if (!states.length) states.push('闲聊');
    if (!tags.length) tags.push('表情');
    const core = sanitizePrefix(it.core || tags[0]);
    const head = `信任${clampInt(it.trust)}_好感${clampInt(it.affinity)}`
      + `_对象${objects.join(',')}_状态${states.join(',')}_${core}`;
    const dest = uniqueDest(`${head}_01${ext}`, reserved);
    reserved.add(dest);
    plan.push({ src: name, dest, tags, objects, states, trust: clampInt(it.trust), affinity: clampInt(it.affinity), core });
  }
  return { plan, skipped };
}

function visionStatus() {
  if (!vision || !visionConfig) return { configured: false, reason: '找不到项目里的 src/vision.js' };
  try {
    const st = vision.status(visionConfig);
    return { configured: Boolean(st.configured), masked: st.keyMasked, model: st.model, hint: st.hint };
  } catch (err) {
    return { configured: false, reason: String(err && err.message || err) };
  }
}

function sniffImage(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return '.png';
  if (buf.toString('ascii', 0, 3) === 'GIF') return '.gif';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return '';
}

function json(res, code, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('上传内容太大')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      const body = fs.readFileSync(HTML);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/meta') {
      return json(res, 200, { ok: true, dir: STICKER_DIR, vision: visionStatus(), ...vocabulary() });
    }
    if (req.method === 'POST' && url.pathname === '/api/preview-items') {
      const data = JSON.parse(await readBody(req));
      return json(res, 200, { ok: true, ...buildItemsPlan(data.items || []) });
    }
    /** 逐张调用看图模型；并发 3 张，一张失败不影响其它 */
    if (req.method === 'POST' && url.pathname === '/api/recognize') {
      const data = JSON.parse(await readBody(req));
      const files = Array.isArray(data.files) ? data.files : [];
      if (!files.length) return json(res, 400, { ok: false, error: '没有图片' });
      const st = visionStatus();
      if (!st.configured) return json(res, 400, { ok: false, error: '看图模型没配 Key：' + (st.reason || st.hint) });
      const vocab = vocabulary();
      const results = new Array(files.length);
      let cursor = 0;
      async function worker() {
        for (;;) {
          const i = cursor++;
          if (i >= files.length) return;
          const f = files[i];
          try {
            const answer = await vision.describe(visionConfig, {
              imageBase64: (f && f.data) || '',
              mime: 'image/jpeg',
              prompt: RECOGNIZE_PROMPT,
            });
            const parsed = parseModelJson(answer);
            if (!parsed) throw new Error('模型没返回可解析的规格：' + String(answer || '').slice(0, 120));
            results[i] = { name: f.name, ok: true, ...normalizeRecognition(parsed, vocab) };
          } catch (err) {
            results[i] = { name: f.name, ok: false, error: String(err && err.message || err) };
          }
        }
      }
      await Promise.all([worker(), worker(), worker()]);
      return json(res, 200, { ok: results.every((r) => r && r.ok), results, model: st.model });
    }
    /** 逐张导入：用每张自己的 trust/affinity/objects/states/core/tags */
    if (req.method === 'POST' && url.pathname === '/api/import-items') {
      const data = JSON.parse(await readBody(req));
      const files = Array.isArray(data.files) ? data.files : [];
      const { plan, skipped } = buildItemsPlan(files.map((f) => ({
        name: f.name, trust: f.trust, affinity: f.affinity, objects: f.objects,
        states: f.states, core: f.core, tags: f.tags,
      })));
      const manifest = loadManifest();
      const done = [];
      const failed = [...skipped];
      fs.mkdirSync(STICKER_DIR, { recursive: true });
      for (const item of plan) {
        const source = files.find((f) => f.name === item.src);
        try {
          const buf = Buffer.from(String((source && source.data) || '').replace(/^data:[^,]+,/, ''), 'base64');
          const sniffed = sniffImage(buf);
          if (!sniffed) throw new Error('不是有效图片（只支持 png/gif/jpg/jpeg/webp）');
          if (buf.length > 8 * 1024 * 1024) throw new Error('单张超过 8MB');
          const destAbs = path.join(STICKER_DIR, item.dest);
          const tmp = destAbs + '.tmp-batch';
          fs.writeFileSync(tmp, buf);
          fs.renameSync(tmp, destAbs);
          manifest[item.dest] = item.tags.join(',');
          done.push({ name: item.dest, tags: item.tags, from: item.src });
        } catch (err) {
          failed.push({ name: item.src, error: String(err && err.message || err) });
        }
      }
      if (done.length) saveManifest(manifest);
      return json(res, 200, { ok: !failed.length, done, failed, dir: STICKER_DIR });
    }
    if (req.method === 'POST' && url.pathname === '/api/preview') {
      const data = JSON.parse(await readBody(req));
      return json(res, 200, { ok: true, ...buildPlan(data.names || [], data) });
    }
    if (req.method === 'POST' && url.pathname === '/api/import') {
      const data = JSON.parse(await readBody(req));
      const files = Array.isArray(data.files) ? data.files : [];
      const { plan, skipped } = buildPlan(files.map((f) => f.name), data);
      const manifest = loadManifest();
      const done = [];
      const failed = [...skipped];
      fs.mkdirSync(STICKER_DIR, { recursive: true });
      for (const item of plan) {
        const source = files.find((f) => f.name === item.src);
        try {
          const buf = Buffer.from(String((source && source.data) || '').replace(/^data:[^,]+,/, ''), 'base64');
          const sniffed = sniffImage(buf);
          if (!sniffed) throw new Error('不是有效图片（只支持 png/gif/jpg/jpeg/webp）');
          if (buf.length > 8 * 1024 * 1024) throw new Error('单张超过 8MB');
          const destAbs = path.join(STICKER_DIR, item.dest);
          const tmp = destAbs + '.tmp-batch';
          fs.writeFileSync(tmp, buf);
          fs.renameSync(tmp, destAbs);
          manifest[item.dest] = item.tags.join(',');
          done.push({ name: item.dest, tags: item.tags, from: item.src });
        } catch (err) {
          failed.push({ name: item.src, error: String(err && err.message || err) });
        }
      }
      if (done.length) saveManifest(manifest);
      return json(res, 200, { ok: !failed.length, done, failed, dir: STICKER_DIR });
    }
    return json(res, 404, { ok: false, error: 'not found' });
  } catch (err) {
    return json(res, 500, { ok: false, error: String(err && err.message || err) });
  }
});

const startPort = Number(process.env.STICKER_PORT) || 8765;
function listen(port, attempt = 0) {
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && attempt < 12) {
      listen(port + 1, attempt + 1);
    } else {
      console.error('启动失败：' + err.message);
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}/`;
    console.log('批量导入表情包已启动：' + url);
    console.log('素材目录：' + STICKER_DIR);
    console.log('关掉这个黑窗口即可退出。');
    if (!String(process.env.STICKER_NO_OPEN || '').match(/^(1|true)$/i)) {
      exec(`cmd /c start "" "${url}"`);
    }
  });
}
listen(startPort);
