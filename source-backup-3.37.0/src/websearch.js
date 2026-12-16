'use strict';

/**
 * 简易联网检索：抓 Bing 网页结果（标题 / 链接 / 摘要）。
 * 只用 Node 内置 https，不依赖第三方库；失败返回空数组。
 */
const https = require('node:https');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';

function getText(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9', Accept: 'text/html,*/*' } },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return getText(new URL(res.headers.location, url).toString(), timeoutMs).then(resolve, reject);
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function stripTags(s) {
  return String(s || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);/g, (_, n) => {
      try { return String.fromCodePoint(Number(n)); } catch { return ''; }
    });
}

function parseBing(html) {
  const out = [];
  const blocks = String(html || '').split(/<li class="b_algo"/).slice(1);
  for (const block of blocks) {
    const linkMatch = block.match(/<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch) continue;
    const url = decodeEntities(linkMatch[1]);
    const title = stripTags(linkMatch[2]);
    const pMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = pMatch ? stripTags(pMatch[1]) : '';
    if (title || snippet) out.push({ title, url, snippet });
    if (out.length >= 8) break;
  }
  return out;
}

async function search(query, { limit = 5, timeoutMs = 8000 } = {}) {
  const q = String(query || '').trim().slice(0, 100);
  if (!q) return [];
  const url = 'https://cn.bing.com/search?q=' + encodeURIComponent(q) + '&setlang=zh-CN&count=10';
  try {
    const html = await getText(url, timeoutMs);
    return parseBing(html).slice(0, limit);
  } catch {
    return [];
  }
}

async function searchText(query, opts = {}) {
  const list = await search(query, opts);
  if (!list.length) return '';
  return list
    .map((r, i) => `${i + 1}. ${r.title || '（无标题）'}\n   ${r.snippet || ''}\n   ${r.url || ''}`)
    .join('\n');
}

/** 今日头条热榜（真实当前热点） */
async function hotNews(limit = 10, timeoutMs = 8000) {
  try {
    const raw = await getText('https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc', timeoutMs);
    const data = JSON.parse(raw);
    const list = Array.isArray(data.data) ? data.data : [];
    return list.slice(0, limit).map((item) => ({
      title: String(item.Title || '').trim(),
      url: String(item.Url || '').trim(),
      hot: Number(item.HotValue) || 0,
    })).filter((x) => x.title);
  } catch {
    return [];
  }
}

async function hotNewsText(limit = 8) {
  const list = await hotNews(limit);
  if (!list.length) return '';
  return list.map((x, i) => `${i + 1}. ${x.title}`).join('\n');
}

/* ────────────────────────── 图片搜索 / 下载 ────────────────────────── */

/**
 * 取一个 URL 的原始字节 + Content-Type。
 * 图片必须按二进制收，不能走 getText（那是按 utf8 解码的，二进制会被毁掉）。
 */
function getBuffer(url, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': UA,
          'Accept-Language': 'zh-CN,zh;q=0.9',
          // Bing 的图片直链有防盗链，不带 Referer 会 403
          Referer: 'https://cn.bing.com/',
          Accept: 'image/*,*/*',
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return getBuffer(new URL(res.headers.location, url).toString(), timeoutMs)
            .then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error('HTTP ' + res.statusCode));
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          // 单个文件最多 6MB，再大就不像是配图了，别把磁盘塞满
          if (size > 6 * 1024 * 1024) {
            req.destroy(new Error('too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () =>
          resolve({ body: Buffer.concat(chunks), contentType: String(res.headers['content-type'] || '') })
        );
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/**
 * 从 Bing 图片搜索的结果页里抠出原图直链。
 *
 * 坑：HTML 里引号是 &quot; 实体，直接 /"murl":"(.*?)"/ 一条都匹配不到。
 * 必须先还原实体再匹配。murl 是原图，turl 是缩略图（原图挂了可以退这个）。
 */
function parseBingImages(html) {
  const fixed = String(html || '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'");
  const out = [];
  const seen = new Set();
  // murl = 原图地址；这里顺带把 turl（缩略图）当兜底
  const re = /"murl":"(https?:\/\/[^"]+)"/g;
  let m;
  while ((m = re.exec(fixed)) !== null) {
    const u = m[1];
    if (!u || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * 搜配图：返回一批可下载的图片直链。
 *
 * @param {string} query 搜什么（中英文都行）
 * @param {object} opts limit=8 最多返回几条；timeoutMs
 * @returns {Promise<string[]>} 图片 URL 列表（失败返回空数组，绝不抛）
 */
async function imageSearch(query, { limit = 8, timeoutMs = 12000 } = {}) {
  const q = String(query || '').trim().slice(0, 80);
  if (!q) return [];
  const url =
    'https://cn.bing.com/images/search?q=' + encodeURIComponent(q) + '&form=IRFLTR&first=1';
  try {
    const html = await getText(url, timeoutMs);
    return parseBingImages(html).slice(0, Math.max(1, Math.min(20, limit)));
  } catch {
    return [];
  }
}

/** 看字节头判断是不是真图片（Content-Type 常常是骗人的） */
function sniffImage(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.slice(0, 8).toString('binary') === '\x89PNG\r\n\x1a\n') return 'png';
  if (buf.slice(0, 4).toString('binary') === 'GIF8') return 'gif';
  if (buf.slice(0, 4).toString('binary') === 'RIFF' && buf.slice(8, 12).toString('binary') === 'WEBP') return 'webp';
  if (buf.slice(0, 2).toString('binary') === 'BM') return 'bmp';
  return '';
}

/**
 * 下载一张图片到本地目录。
 *
 * 会验字节头（不是真图片就丢掉），文件名带时间戳随机串，避免撞名。
 *
 * @param {string} url
 * @param {string} dir 目标目录（不存在会建）
 * @param {object} opts timeoutMs / minBytes
 * @returns {Promise<{ok:boolean, file?:string, bytes?:number, kind?:string, error?:string}>}
 */
async function downloadImage(url, dir, { timeoutMs = 15000, minBytes = 3000 } = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  try {
    const { body } = await getBuffer(url, timeoutMs);
    if (!body || body.length < minBytes) {
      return { ok: false, error: `图太小（${body ? body.length : 0} 字节）` };
    }
    const kind = sniffImage(body);
    if (!kind) return { ok: false, error: '不是图片（字节头不对）' };
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // 微信发表面板只认常见图片格式；webp/bmp 有些版本不认，统一按 jpg 存但内容保持原样
    const name = `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.${kind === 'jpeg' ? 'jpg' : kind}`;
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return { ok: true, file, bytes: body.length, kind };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

/**
 * 搜一张能用的配图并下载下来：从搜索结果里挨个试，第一个成功就返回。
 *
 * 优先 jpg / png：微信朋友圈能贴图，但 gif 动图有些版本会当表情处理，
 * webp 更是常常打不开。所以把 gif/webp 排到后面当兜底，别让第一张正好是动图。
 *
 * @param {string} query
 * @param {string} dir 存到哪
 * @param {object} opts limit / timeoutMs / tries
 * @returns {Promise<{ok:boolean, file?:string, bytes?:number, url?:string, error?:string, tried?:number}>}
 */
async function fetchOneImage(query, dir, { limit = 8, timeoutMs = 12000, tries = 4 } = {}) {
  const urls = await imageSearch(query, { limit, timeoutMs });
  if (!urls.length) return { ok: false, error: '没搜到图' };
  // 按扩展名排个优先级：jpg/png 先试，gif/webp 垫底
  const rank = (u) => {
    const ext = (u.split('?')[0].match(/\.(jpe?g|png|gif|webp|bmp)$/i) || [])[1] || '';
    const e = ext.toLowerCase();
    if (e === 'jpg' || e === 'jpeg') return 0;
    if (e === 'png') return 1;
    if (!e) return 2;          // 没扩展名（CDN 直链）也值得一试
    if (e === 'gif') return 3;
    return 4;                  // webp / bmp
  };
  const ordered = urls.slice().sort((a, b) => rank(a) - rank(b));
  let tried = 0;
  let lastErr = '';
  for (const u of ordered) {
    if (tried >= tries) break;
    tried += 1;
    const got = await downloadImage(u, dir, { timeoutMs });
    if (got.ok) return { ...got, url: u, tried };
    lastErr = got.error || '';
  }
  return { ok: false, error: lastErr || '几张都没下下来', tried };
}

module.exports = {
  search, searchText, parseBing, hotNews, hotNewsText,
  imageSearch, parseBingImages, downloadImage, fetchOneImage, sniffImage,
};
