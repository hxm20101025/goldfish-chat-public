'use strict';

/**
 * 视频理解（「看得懂视频」）：把一个视频链接 / 本地文件变成一段可以直接喂给聊天模型的中文材料。
 *
 * 交给鲸鲸的东西 = 标题 + UP 主 + 时长 + 简介 + 分P/章节 + 字幕或语音转写 + 关键帧画面描述，
 * 拼成 summary。她照着 summary 说话就不会瞎编视频内容。
 *
 * 数据来源（能取到哪个用哪个，取不到就老实说，绝不编）：
 *   1) 元信息：B 站 x/web-interface/view；YouTube oembed；直链/本地用 ffmpeg 读时长。
 *   2) 字幕：B 站 player/wbi/v2（wbi 签名）→ 退化 x/player/v2 公开字段 → 仍没有就抽音频走语音识别。
 *   3) 转写：runtime\ffmpeg 抽 16k 单声道 wav → 走仓库现有 voice ASR（阿里云百炼 qwen3-asr-flash）。
 *   4) 关键帧：ffmpeg 等间隔抽 JPG → src/vision.js 的 describe() 逐帧描述 → 合成时间线。
 *
 * 只用 Node 内置模块。网络失败 / 没 Key / 没 ffmpeg 一律优雅降级，返回 {ok:false|true, error, notes}，不抛崩。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { URL } = require('node:url');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';

const VIDEO_EXT = ['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.flv', '.avi', '.ts', '.wmv', '.mpg', '.mpeg'];
const AUDIO_EXT = ['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus'];

const DEFAULTS = {
  frames: 6,            // 默认抽 6 帧
  maxFrames: 12,        // 上限 12 帧
  timeoutMs: 12000,     // 单次网络请求
  frameTimeoutMs: 45000,
  audioTimeoutMs: 180000,
  asrMaxSeconds: 120,   // 只转写前 2 分钟（省时间也省额度），会在 notes 里写明
  maxTranscriptChars: 4000,
  maxSummaryTranscriptChars: 2600,
  subtitleMaxBytes: 2 * 1024 * 1024,
  asrMaxBytes: 8 * 1024 * 1024,
  apiBase: 'https://api.bilibili.com',
  framePrompt:
    '这是视频里的一帧截图。用中文说清：画面里有谁或什么、在做什么、场景在哪里；' +
    '如果有清晰可读的字幕/标题也照抄下来。看不清就写「看不清」，绝对不要编造。80 字以内。',
};

const KIND_LABEL = {
  bilibili: 'B 站',
  youtube: 'YouTube',
  direct: '直链视频',
  file: '本地文件',
  unknown: '未知来源',
};

/* ------------------------------------------------------------------ */
/* 一、工具：网络 / ffmpeg / 小函数                                     */
/* ------------------------------------------------------------------ */

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function clip(s, n) {
  const t = String(s == null ? '' : s).trim();
  if (!t) return '';
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function mmss(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const two = (x) => String(x).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(r)}` : `${m}:${two(r)}`;
}

function isVideoPath(p) {
  const ext = path.extname(String(p || '')).toLowerCase();
  return VIDEO_EXT.includes(ext);
}

function isAudioPath(p) {
  const ext = path.extname(String(p || '')).toLowerCase();
  return AUDIO_EXT.includes(ext);
}

/** 音视频白名单：本机文件只有这些扩展名才允许读（评审 C-4） */
function isMediaPath(p) {
  const ext = path.extname(String(p || '')).toLowerCase();
  return VIDEO_EXT.includes(ext) || AUDIO_EXT.includes(ext);
}

/**
 * 私网 / 回环 / 链路本地 / 云元数据 / .internal 判定（评审 C-4，SSRF 防护）。
 * 只做字符串级判断，不联网（DNS rebinding 之类在这里管不了，但足以挡住
 * 127.0.0.1 / localhost / 169.254.169.254 / 10.x / 172.16-31.x / 192.168.x / ::1 这些真实入口）。
 */
function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || h === '0.0.0.0') return true;
  // IPv6 唯一本地地址 fc00::/7 与链路本地 fe80::/10
  if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;          // 链路本地（含 169.254.169.254 云元数据）
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a >= 224) return true;                         // 组播 / 保留
  return false;
}

/**
 * 工作区围栏：本机文件必须落在调用方给的 allowedRoot 之内。
 * 刻意不在这里 path.resolve(项目根) —— video.js 拿不到项目根，围栏由调用方决定，
 * 这样单测/别的部署也能塞自己的目录，而「随便读 C:\Windows」天然被挡。
 */
function fenceError(abs, allowedRoot) {
  if (!allowedRoot) return '没配置允许访问的目录，本机文件一律不读（把文件放到视频目录或发公网链接）';
  const roots = (Array.isArray(allowedRoot) ? allowedRoot : [allowedRoot]).map((r) => String(r || '').trim()).filter(Boolean);
  if (!roots.length) return '没配置允许访问的目录，本机文件一律不读';
  const target = path.resolve(abs);
  const ok = roots.some((r) => {
    const root = path.resolve(r);
    const rel = path.relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
  if (!ok) return '这个文件不在允许的目录里（只读视频目录下的文件）';
  return '';
}

/** notes 脱敏：把任何绝对路径换掉，别让她把 C:\Users\... 复述给主人（评审 C-4） */
function scrubPaths(text) {
  return String(text == null ? '' : text)
    .replace(/[A-Za-z]:[\\/][^\s"'<>|，。；、）)]*/g, '<路径已隐藏>')
    .replace(/\\\\[^\s"'<>|，。；、）)]+/g, '<路径已隐藏>')
    .replace(/\/(?:Users|home|etc|var|opt|tmp|root)\/[^\s"'<>|，。；、）)]*/g, '<路径已隐藏>');
}

/** 找 ffmpeg：显式配置 → 环境变量 → PATH → 仓库 runtime\ffmpeg\bin\ffmpeg.exe（和 voiceprint.js 同一套习惯） */
function findFfmpeg(config) {
  const cfg = (config && config.video) || {};
  const explicit = String(cfg.ffmpegPath || '').trim();
  if (explicit) {
    try { if (fs.statSync(explicit).isFile()) return explicit; } catch { /* 继续找 */ }
  }
  const env = String(process.env.FFMPEG_PATH || '').trim();
  if (env) {
    try { if (fs.statSync(env).isFile()) return env; } catch { /* 继续找 */ }
  }
  const names = process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg'];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const p = path.join(dir, n);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
    }
  }
  const cands = [
    path.join(__dirname, '..', 'runtime', 'ffmpeg', 'bin', 'ffmpeg.exe'),
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'D:\\ffmpeg\\bin\\ffmpeg.exe',
  ];
  for (const p of cands) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return '';
}

/** 一次 HTTP 请求（自动跟随最多 5 次跳转，永不 reject） */
function request(urlString, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    timeoutMs = DEFAULTS.timeoutMs,
    maxBytes = 4 * 1024 * 1024,
    body = null,
    redirects = 5,
  } = opts;

  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch {
      return resolve({ ok: false, status: 0, error: '地址不对：' + String(urlString).slice(0, 120) });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return resolve({ ok: false, status: 0, error: '只支持 http/https 地址' });
    }
    const mod = parsed.protocol === 'http:' ? http : https;
    const payload = body ? Buffer.from(body) : null;
    const req = mod.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: parsed.pathname + parsed.search,
        method,
        headers: Object.assign(
          { 'User-Agent': UA, Accept: '*/*' },
          payload ? { 'Content-Length': payload.length } : {},
          headers
        ),
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
          res.resume();
          let next;
          try {
            next = new URL(res.headers.location, urlString).toString();
          } catch {
            return resolve({ ok: false, status, error: '跳转地址看不懂' });
          }
          return resolve(
            request(next, Object.assign({}, opts, { redirects: redirects - 1 }))
          );
        }
        const chunks = [];
        let size = 0;
        let aborted = false;
        res.on('data', (c) => {
          size += c.length;
          if (size > maxBytes) {
            aborted = true;
            res.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: res.headers,
            body: decodeBody(Buffer.concat(chunks), res.headers),
          });
        });
        res.on('error', (e) => resolve({ ok: false, status, error: '读响应失败：' + e.message }));
        res.on('close', () => {
          if (aborted) resolve({ ok: false, status, error: `内容太大（超过 ${Math.round(maxBytes / 1024)}KB）` });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('__timeout__')));
    req.on('error', (e) => {
      const msg = String((e && e.message) || e);
      // 超时要给中文，不能把 'timeout' 这种英文原文丢给用户
      resolve({
        ok: false,
        status: 0,
        error: msg === '__timeout__' || /timed? ?out|ETIMEDOUT/i.test(msg)
          ? `请求超时（${Math.round(timeoutMs / 1000)} 秒没响应）`
          : '连不上：' + msg,
      });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * 按 Content-Encoding 解压。
 * 2026-12-07 实测：b23.tv 短链不是 302，而是 200 + gzip 的 HTML 跳转页 ——
 * 不解压就只能读到一堆乱码，短链永远打不开。
 * Node 自己不会替我们解压（除非用 fetch），所以这里手动来。
 */
function decodeBody(buf, headers) {
  const enc = String((headers && headers['content-encoding']) || '').toLowerCase();
  if (!buf || !buf.length || !enc) return buf;
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('deflate')) return zlib.inflateSync(buf);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
  } catch {
    // 解不开就原样返回，让上层按文本/JSON 解析失败去报错，不在这里炸
  }
  return buf;
}

async function getJson(urlString, opts = {}) {
  const r = await request(urlString, opts);
  if (!r.ok) {
    return { ok: false, status: r.status, error: r.error || `HTTP ${r.status}` };
  }
  try {
    return { ok: true, status: r.status, json: JSON.parse(r.body.toString('utf8')) };
  } catch {
    return { ok: false, status: r.status, error: '返回的不是 JSON（可能被风控或需要登录）' };
  }
}

/** 跑 ffmpeg。ffmpegPath 以 .js 结尾时用当前 node 跑（测试里的假 ffmpeg 就是这么注入的）
 *
 * 2026-12-10 修复（队长实测 P1）：原来是 **spawnSync** —— 同步阻塞事件循环。
 * 实测证据（_audit/team/lead/video_blocks.log）：解析 BV1vHCMzGE8P 期间每 120ms 打一次
 * /api/status，631 个采样里出现 2244ms 和 5987ms 两次完全卡死，其余都在 5-14ms，
 * 而空闲基线最大 30ms。用户感受就是「发了视频链接之后整个网页没反应、微信也不回」。
 * 单帧超时 45 秒、6 帧最坏能卡 4 分多钟。
 * 现在改成异步 spawn + Promise；调用方相应改成 await（extractFrames / analyze）。
 */
function runFfmpeg(ffmpegPath, args, opts = {}) {
  const timeout = opts.timeoutMs || DEFAULTS.frameTimeoutMs;
  const isJs = /\.(c|m)?js$/i.test(String(ffmpegPath || ''));
  const exe = isJs ? process.execPath : ffmpegPath;
  const argv = isJs ? [ffmpegPath].concat(args) : args;
  return new Promise((resolve) => {
    let done = false;
    let stderr = '';
    let child;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => {
      try { child && child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({
        ok: false, status: -1, stderr,
        error: `ffmpeg 超时（${Math.round(timeout / 1000)} 秒没跑完）`,
      });
    }, timeout);
    try {
      child = spawn(exe, argv, { windowsHide: true });
    } catch (e) {
      clearTimeout(timer);
      return resolve({ ok: false, status: -1, stderr: '', error: 'ffmpeg 跑不起来：' + String((e && e.message) || e) });
    }
    child.stdout && child.stdout.on('data', () => {});
    child.stderr && child.stderr.on('data', (d) => {
      // 只留尾部，避免长片把内存吃满（stderr 主要用来读时长/报错）
      stderr += d.toString('utf8');
      if (stderr.length > 200000) stderr = stderr.slice(-120000);
    });
    child.on('error', (e) => finish({
      ok: false, status: -1, stderr,
      error: 'ffmpeg 跑不起来：' + String((e && e.message) || e),
    }));
    child.on('close', (code) => {
      const err = code === 0 ? '' : String(stderr).trim().slice(0, 200);
      finish({ ok: code === 0, status: code, stderr, error: err });
    });
  });
}

/** ffmpeg 的 stderr 里读时长（不装 ffprobe 也能读） */
function parseDurationFromStderr(stderr) {
  const m = String(stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return 0;
  return Math.round(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
}

/* ------------------------------------------------------------------ */
/* 二、输入识别                                                        */
/* ------------------------------------------------------------------ */

/**
 * 认出这是什么：B 站（BV / av / b23.tv 短链）、YouTube、直链视频、本地文件。
 * 同步函数，只看字符串；b23.tv 短链标 needsResolve，真正展开在 resolveInput()。
 *
 * 2026-12-10 修复（评审 C-4，P1 · SSRF / 任意文件读取）：
 *   以前这里对 `http://127.0.0.1:8787/api/config`、`http://169.254.169.254/latest/meta-data/`、
 *   `C:\\Windows\\win.ini`、`config.json` 一律放行 —— 下游 ffmpeg 真的会去 `-i <那个地址>`，
 *   等于给了聊天窗口一个「读任意 URL / 读任意本机文件」的原语，还会把 stderr 里的绝对路径
 *   写进 notes → summary → 被她复述给主人。
 *   现在两道闸：
 *     1) 网络入口：私网 / 回环 / 链路本地（含云元数据 169.254.169.254）/ .internal 一律 unknown；
 *     2) 本机文件：必须落在调用方给的 allowedRoot 里（video.js 自己**不**推导项目根），
 *        而且扩展名必须是音视频白名单（win.ini / config.json / bot.js 这类直接挡掉）。
 */
function parseInput(raw, opts = {}) {
  const s = String(raw == null ? '' : raw).trim().replace(/^[<「【"']+/, '').replace(/[>」】"']+$/, '');
  if (!s) return { kind: 'unknown', error: '没给视频地址或文件路径' };

  const isUrl = /^https?:\/\//i.test(s);
  if (!isUrl) {
    // 光发一个 BV 号 / av 号（聊天里最常见），当成 B 站视频
    const bareBv = s.match(/^(?:BV|bv)([0-9A-Za-z]{10})$/);
    if (bareBv) {
      return { kind: 'bilibili', platform: 'bilibili', bvid: 'BV' + bareBv[1], page: 1, bare: true };
    }
    const bareAv = s.match(/^(?:av|AV)(\d+)$/);
    if (bareAv) {
      return { kind: 'bilibili', platform: 'bilibili', aid: Number(bareAv[1]), page: 1, bare: true };
    }
    // 本地路径：Windows 盘符 / UNC / 相对路径 / 普通文件名
    const looksPath = /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\') || s.startsWith('/') || /[\\/]/.test(s) || isVideoPath(s);
    if (!looksPath) return { kind: 'unknown', error: '看不出这是链接还是文件路径：' + clip(s, 80) };
    const abs = path.resolve(s);
    // 闸 2a：扩展名白名单（媒体文件才允许读）
    if (!isMediaPath(abs)) {
      return { kind: 'unknown', error: '只认得音频/视频文件（mp4、mkv、mov、mp3、wav 这些）：' + clip(path.basename(abs), 60) };
    }
    // 闸 2b：只允许读调用方圈定的目录里的文件（没传 allowedRoot 时只做扩展名白名单，
    // 兼容「只要认一下这是什么」的纯字符串调用；真正的 analyze 一定会带上围栏）
    if (opts.allowedRoot) {
      const fence = fenceError(abs, opts.allowedRoot);
      if (fence) return { kind: 'unknown', error: fence };
    }
    let exists = false;
    try { exists = fs.statSync(abs).isFile(); } catch { exists = false; }
    if (!exists) {
      return {
        kind: 'file',
        platform: 'file',
        file: abs,
        exists: false,
        error: '本机找不到这个文件：' + path.basename(abs),
      };
    }
    return {
      kind: 'file',
      platform: 'file',
      file: abs,
      exists: true,
      audioOnly: isAudioPath(abs) && !isVideoPath(abs),
    };
  }

  let u;
  try {
    u = new URL(s);
  } catch {
    return { kind: 'unknown', error: '链接格式不对：' + clip(s, 120) };
  }
  const host = u.hostname.toLowerCase();

  // 闸 1：私网 / 回环 / 链路本地 / 云元数据 / .internal —— 绝不替用户去访问内网
  if (isPrivateHost(host)) {
    return { kind: 'unknown', error: '这个地址指向本机或内网，为了安全我不去访问（只认公网视频链接）' };
  }

  // b23.tv 短链：需要网络展开
  if (host === 'b23.tv' || host === 'www.b23.tv' || host === 'b23.tv.') {
    return { kind: 'bilibili', platform: 'bilibili', url: s, shortLink: true, needsResolve: true };
  }

  if (/(^|\.)bilibili\.com$/.test(host) || host === 'm.bilibili.com') {
    const bv = u.pathname.match(/\/video\/(BV[0-9A-Za-z]{10})/);
    const av = u.pathname.match(/\/video\/av(\d+)/i);
    const page = Number(u.searchParams.get('p')) || 1;
    if (bv) return { kind: 'bilibili', platform: 'bilibili', url: s, bvid: bv[1], page };
    if (av) return { kind: 'bilibili', platform: 'bilibili', url: s, aid: Number(av[1]), page };
    return { kind: 'bilibili', platform: 'bilibili', url: s, unresolved: true, error: '这个 B 站链接里没有 BV 号 / av 号' };
  }

  if (/(^|\.)youtube\.com$/.test(host) || host === 'youtu.be' || host === 'm.youtube.com') {
    let id = '';
    if (host === 'youtu.be') id = (u.pathname.split('/')[1] || '').trim();
    else if (u.searchParams.get('v')) id = String(u.searchParams.get('v')).trim();
    else {
      const m = u.pathname.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{6,})/);
      if (m) id = m[1];
    }
    return {
      kind: 'youtube',
      platform: 'youtube',
      url: s,
      videoId: id,
      error: id ? '' : '没从这个 YouTube 链接里认出视频 ID',
    };
  }

  const ext = path.extname(u.pathname).toLowerCase();
  return {
    kind: 'direct',
    platform: 'direct',
    url: s,
    audioOnly: AUDIO_EXT.includes(ext) && !VIDEO_EXT.includes(ext),
    videoExt: VIDEO_EXT.includes(ext),
  };
}

/**
 * 从跳转页 HTML 里抠出目标视频。
 * b23.tv 现在两种都见过：
 *   ① 传统 302 + Location: https://www.bilibili.com/video/BV...
 *   ② 200 + gzip 的 HTML 跳转页，真正的链接藏在页面里（2026-12-07 实测）
 * 所以两条路都要走。
 */
function extractVideoFromHtml(html) {
  const s = String(html || '');
  const full = s.match(/https?:\/\/[^"'<>\s\\]*bilibili\.com\/video\/(BV[0-9A-Za-z]{10})/);
  if (full) return { bvid: full[1] };
  const full2 = s.match(/https?:\/\/[^"'<>\s\\]*bilibili\.com\/video\/av(\d+)/i);
  if (full2) return { aid: Number(full2[1]) };
  // 兜底：页面里只要出现 BV 号就当目标（跳转页通常只有这一个）
  const bv = s.match(/\bBV[0-9A-Za-z]{10}\b/);
  if (bv) return { bvid: bv[0] };
  const av = s.match(/\bav(\d{5,})\b/i);
  if (av) return { aid: Number(av[1]) };
  return null;
}

/** 展开短链 / 补全 B 站 ID */
async function resolveInput(raw, opts = {}) {
  // 2026-12-10（评审 C-4）：把 opts 透传下去，否则短链展开时 allowedRoot 就丢了
  const parsed = parseInput(raw, opts);
  if (parsed.kind === 'unknown') return parsed;   // 已经被安全闸挡下，不再联网
  if (!parsed.needsResolve) return parsed;
  const r = await (opts.request || request)(parsed.url, {
    method: 'GET',
    headers: { Referer: 'https://www.bilibili.com/' },
    timeoutMs: opts.timeoutMs || DEFAULTS.timeoutMs,
    maxBytes: 1024 * 1024,
  });
  if (!r.ok) {
    return Object.assign({}, parsed, {
      error: '短链 b23.tv 打不开（' + (r.error || 'HTTP ' + r.status) + '），网络不通或链接失效',
    });
  }
  // ① 真的 302 了：Location 里就是目标页
  const finalUrl = (r.headers && r.headers.location) || '';
  const candidate = finalUrl && /bilibili\.com/.test(finalUrl) ? finalUrl : '';
  if (candidate) {
    const p2 = parseInput(candidate);
    if (p2.kind === 'bilibili' && (p2.bvid || p2.aid)) {
      return Object.assign({}, p2, { shortLink: false, url: parsed.url, resolvedFrom: parsed.url });
    }
  }
  // ② 200 + HTML 跳转页：从页面里抠
  // 自己再解一次压是故意的：request() 换成了注入实现（测试/别的模块）时也照样能读
  const rawBody = r.body || Buffer.alloc(0);
  const bodyText = decodeBody(rawBody, r.headers).toString('utf8');
  const hit = extractVideoFromHtml(bodyText);
  if (hit && (hit.bvid || hit.aid)) {
    return {
      kind: 'bilibili',
      platform: 'bilibili',
      url: parsed.url,
      bvid: hit.bvid,
      aid: hit.aid,
      page: 1,
      shortLink: false,
      resolvedFrom: parsed.url,
    };
  }
  return Object.assign({}, parsed, {
    error: 'b23.tv 短链没能跳到 B 站视频页（可能被风控），请直接发 BV 号',
  });
}

/* ------------------------------------------------------------------ */
/* 三、B 站：wbi 签名 / 元信息 / 字幕 / 播放流                          */
/* ------------------------------------------------------------------ */

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

let wbiCache = { key: '', at: 0 };

/** 取 wbi 的 img/sub 并混出 32 位 mixinKey（10 分钟内复用） */
async function getWbiMixinKey(opts = {}) {
  if (wbiCache.key && Date.now() - wbiCache.at < 10 * 60 * 1000) return wbiCache.key;
  const base = opts.apiBase || DEFAULTS.apiBase;
  const got = await (opts.getJson || getJson)(base + '/x/web-interface/nav', {
    headers: { Referer: 'https://www.bilibili.com/' },
    timeoutMs: opts.timeoutMs || DEFAULTS.timeoutMs,
  });
  // nav 未登录会返回 code -101，但 wbi_img 照样有
  const wbi = got.ok && got.json && got.json.data && got.json.data.wbi_img;
  if (!wbi || !wbi.img_url || !wbi.sub_url) return '';
  const pick = (u) => String(u).split('/').pop().split('.')[0];
  const raw = pick(wbi.img_url) + pick(wbi.sub_url);
  const key = MIXIN_KEY_ENC_TAB.map((i) => raw[i] || '').join('').slice(0, 32);
  wbiCache = { key, at: Date.now() };
  return key;
}

/** 给参数做 wbi 签名（wts + w_rid） */
function signWbi(params, mixinKey) {
  const query = Object.keys(params)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]).replace(/[!'()*]/g, ''))}`)
    .join('&');
  const w_rid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return { query, w_rid };
}

/** B 站元信息：标题 / UP 主 / 时长 / 简介 / 分P */
async function fetchBilibiliView(target, opts = {}) {
  const base = opts.apiBase || DEFAULTS.apiBase;
  const q = target.bvid
    ? 'bvid=' + encodeURIComponent(target.bvid)
    : 'aid=' + encodeURIComponent(String(target.aid || ''));
  const got = await (opts.getJson || getJson)(`${base}/x/web-interface/view?${q}`, {
    headers: { Referer: 'https://www.bilibili.com/' },
    timeoutMs: opts.timeoutMs || DEFAULTS.timeoutMs,
  });
  if (!got.ok) {
    return { ok: false, error: 'B 站接口没连上：' + (got.error || 'HTTP ' + got.status) };
  }
  const j = got.json || {};
  if (j.code !== 0 || !j.data) {
    return { ok: false, error: 'B 站返回：' + (j.message || 'code ' + j.code) + '（视频可能已删除或需要登录）' };
  }
  const d = j.data;
  const pages = Array.isArray(d.pages) ? d.pages : [];
  const pageNo = Math.min(Math.max(1, Number(target.page) || 1), Math.max(1, pages.length));
  const page = pages[pageNo - 1] || {};
  return {
    ok: true,
    bvid: d.bvid,
    aid: d.aid,
    cid: page.cid || d.cid,
    title: String(d.title || '').trim(),
    author: String((d.owner && d.owner.name) || d.author || '').trim(),
    desc: String(d.desc || d.description || '').trim(),
    durationSec: Number(page.duration || d.duration) || 0,
    pages: pages.map((p) => ({
      page: Number(p.page) || 0,
      title: String(p.part || '').trim(),
      durationSec: Number(p.duration) || 0,
      cid: p.cid,
    })),
    pageNo,
  };
}

/** 把 B 站字幕 JSON（{body:[{from,to,content}]}）转成带时间戳的纯文本 */
function parseBilibiliSubtitle(json) {
  const body = (json && json.body) || (json && json.data && json.data.body) || [];
  if (!Array.isArray(body) || !body.length) return { ok: false, text: '', lines: [] };
  const lines = [];
  for (const item of body) {
    const text = String((item && (item.content || item.text)) || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    lines.push({ tSec: Number(item.from != null ? item.from : item.start) || 0, text });
  }
  if (!lines.length) return { ok: false, text: '', lines: [] };
  const text = lines.map((l) => l.text).join('\n');
  return { ok: true, text, lines };
}

/**
 * 取平台字幕：先 wbi 签名版 player/wbi/v2，失败再退化公开的 x/player/v2。
 * 返回 {ok, lang, lines, text, needLogin, error}
 */
async function fetchBilibiliSubtitles(target, cid, opts = {}) {
  const base = opts.apiBase || DEFAULTS.apiBase;
  const getJ = opts.getJson || getJson;
  const q = target.bvid ? 'bvid=' + encodeURIComponent(target.bvid) : 'aid=' + encodeURIComponent(String(target.aid || ''));
  const candidates = [];

  // ① wbi 签名版（能拿到登录后才给的字幕列表）
  const mixin = await getWbiMixinKey(opts);
  if (mixin) {
    const params = { cid: String(cid || '') };
    if (target.bvid) params.bvid = target.bvid;
    else params.aid = String(target.aid || '');
    params.wts = String(Math.floor(Date.now() / 1000));
    const { query, w_rid } = signWbi(params, mixin);
    candidates.push(`${base}/x/player/wbi/v2?${query}&w_rid=${w_rid}`);
  }
  // ② 公开字段（不带签名）
  candidates.push(`${base}/x/player/v2?${q}&cid=${encodeURIComponent(String(cid || ''))}`);

  let needLogin = false;
  let lastError = '';
  let viewPoints = [];
  for (const url of candidates) {
    const got = await getJ(url, {
      headers: { Referer: 'https://www.bilibili.com/' },
      timeoutMs: opts.timeoutMs || DEFAULTS.timeoutMs,
    });
    if (!got.ok) {
      lastError = got.error || 'HTTP ' + got.status;
      continue;
    }
    const j = got.json || {};
    if (j.code !== 0) {
      lastError = j.message || 'code ' + j.code;
      continue;
    }
    const data = j.data || {};
    if (data.need_login_subtitle) needLogin = true;
    // 章节（view_points）和字幕在同一个接口里，顺手带走
    if (Array.isArray(data.view_points) && data.view_points.length && !viewPoints.length) {
      viewPoints = data.view_points;
    }
    const list = (data.subtitle && data.subtitle.subtitles) || [];
    if (!list.length) continue;

    // 优先中文人工字幕，其次中文 AI 字幕，再退第一个
    const zh = list.find((s) => /zh|ai-zh/i.test(String(s.lan || '')) && !/ai-zh/i.test(String(s.lan || '')))
      || list.find((s) => /zh|ai-zh/i.test(String(s.lan || '')))
      || list[0];
    let subUrl = String((zh && (zh.subtitle_url || zh.url)) || '');
    if (subUrl.startsWith('//')) {
      // B 站返回的是协议相对地址；协议跟着本次请求用的接口走（线上是 https，测试假服务器是 http）
      let proto = 'https:';
      try { proto = new URL(base).protocol; } catch { /* 用默认 https */ }
      subUrl = proto + subUrl;
    }
    if (!subUrl) continue;
    const sub = await getJ(subUrl, {
      headers: { Referer: 'https://www.bilibili.com/' },
      timeoutMs: opts.timeoutMs || DEFAULTS.timeoutMs,
      maxBytes: DEFAULTS.subtitleMaxBytes,
    });
    if (!sub.ok) {
      lastError = '字幕文件下载失败：' + (sub.error || 'HTTP ' + sub.status);
      continue;
    }
    const parsed = parseBilibiliSubtitle(sub.json);
    if (parsed.ok) {
      return {
        ok: true,
        lang: String(zh.lan || ''),
        langDoc: String(zh.lan_doc || zh.lan || ''),
        ai: /ai/i.test(String(zh.lan || '')),
        lines: parsed.lines,
        text: parsed.text,
        needLogin,
        viewPoints,
      };
    }
    lastError = '字幕文件是空的';
  }
  return { ok: false, needLogin, error: lastError, viewPoints };
}

/** 分P / 章节：优先 player 的 view_points，没就退回分P */
function buildChapters(view, playerData) {
  const out = [];
  const vp = (playerData && playerData.view_points) || [];
  if (Array.isArray(vp) && vp.length) {
    for (const p of vp) {
      const start = Number(p.from != null ? p.from : p.start);
      if (!Number.isFinite(start)) continue;
      out.push({ startSec: Math.max(0, Math.round(start)), title: String(p.content || p.title || '').trim() });
    }
  }
  if (!out.length && view && Array.isArray(view.pages) && view.pages.length > 1) {
    let acc = 0;
    for (const p of view.pages) {
      out.push({ startSec: acc, title: `P${p.page} ${p.title}`.trim() });
      acc += Number(p.durationSec) || 0;
    }
  }
  return out.filter((c) => c.title).slice(0, 50);
}

/** 从 playurl 里挑一条能直接给 ffmpeg 用的流（B 站要带 Referer 才允许下载） */
function pickPlayStream(playJson, want) {
  const data = (playJson && playJson.data) || {};
  if (want === 'audio') {
    const list = (data.dash && data.dash.audio) || [];
    if (list.length) {
      const best = list.slice().sort((a, b) => Number(a.bandwidth) - Number(b.bandwidth))[0];
      return String(best.baseUrl || best.base_url || '');
    }
    const durl = (data.durl || [])[0];
    return durl ? String(durl.url || '') : '';
  }
  const vlist = (data.dash && data.dash.video) || [];
  if (vlist.length) {
    // 只要 avc：HEVC 在部分机器/ffmpeg 上解不开
    const avc = vlist.filter((v) => /avc1/i.test(String(v.codecs || '')));
    const pool = avc.length ? avc : vlist;
    const pick = pool.slice().sort((a, b) => Number(a.bandwidth) - Number(b.bandwidth))[0];
    return String(pick.baseUrl || pick.base_url || '');
  }
  const durl = (data.durl || [])[0];
  return durl ? String(durl.url || '') : '';
}

async function fetchPlayUrls(target, cid, opts = {}) {
  const base = opts.apiBase || DEFAULTS.apiBase;
  const q = target.bvid ? 'bvid=' + encodeURIComponent(target.bvid) : 'aid=' + encodeURIComponent(String(target.aid || ''));
  const got = await (opts.getJson || getJson)(
    `${base}/x/player/playurl?${q}&cid=${encodeURIComponent(String(cid || ''))}&fnval=16&fourk=0`,
    { headers: { Referer: 'https://www.bilibili.com/' }, timeoutMs: opts.timeoutMs || DEFAULTS.timeoutMs }
  );
  if (!got.ok || !got.json) return { ok: false, error: '取播放地址失败' + (got.error ? '：' + got.error : '') };
  if (got.json.code !== 0) return { ok: false, error: '取播放地址失败：' + (got.json.message || 'code ' + got.json.code) };
  return {
    ok: true,
    video: pickPlayStream(got.json, 'video'),
    audio: pickPlayStream(got.json, 'audio'),
    playerData: null,
  };
}

/* ------------------------------------------------------------------ */
/* 四、字幕 / 转写                                                     */
/* ------------------------------------------------------------------ */

/** 读仓库现有的语音识别 Key（voice.apiKey → settings 里的 dashscope → tts.apiKey） */
function resolveAsrKey(config) {
  const voice = (config && config.voice) || {};
  const direct = String(voice.apiKey || '').trim();
  if (direct) return direct;
  try {
    const providers = require('./providers');
    const pool = providers.readProviderKeys(config) || {};
    const hit = pool.dashscope || pool.qwen || pool.aliyun || pool.bailian;
    if (hit) return String(hit).trim();
  } catch { /* providers 不在就用下面的兜底 */ }
  try {
    const file = config && config.paths && config.paths.settingsFile;
    if (file) {
      const st = JSON.parse(String(fs.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '')) || {};
      const hit =
        (st.providerKeys && (st.providerKeys.dashscope || st.providerKeys.qwen)) ||
        (st.keys && (st.keys.dashscope || st.keys.qwen));
      if (hit) return String(hit).trim();
    }
  } catch { /* ignore */ }
  return String(((config && config.tts) || {}).apiKey || '').trim();
}

function asrEndpoint(config) {
  const voice = (config && config.voice) || {};
  return {
    baseUrl: String(voice.baseUrl || '').trim()
      || 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
    model: String(voice.model || '').trim() || 'qwen3-asr-flash',
    timeoutMs: num(voice.timeoutMs, 90000),
    enabled: voice.enabled !== false,
    maxSeconds: num(voice.maxSeconds, DEFAULTS.asrMaxSeconds),
  };
}

/** wav Buffer → 文字。失败抛中文错误，由上层降级 */
async function transcribeWav(config, wavBuffer, opts = {}) {
  const ep = asrEndpoint(config);
  if (ep.enabled === false) throw new Error('语音识别在配置里被关掉了（voice.enabled=false）');
  const key = resolveAsrKey(config);
  if (!key) throw new Error('没有语音识别 Key（网页「设置」里填阿里云百炼的 Key，或 config.json 的 voice.apiKey）');
  const b64 = wavBuffer.toString('base64');
  if (b64.length > DEFAULTS.asrMaxBytes) {
    throw new Error(`音频太大（${Math.round(b64.length / 1024 / 1024)}MB），超过接口上限，跳过转写`);
  }
  const payload = JSON.stringify({
    model: ep.model,
    input: { messages: [{ role: 'user', content: [{ audio: 'data:audio/wav;base64,' + b64 }] }] },
  });
  const r = await (opts.request || request)(ep.baseUrl, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: payload,
    timeoutMs: ep.timeoutMs,
    maxBytes: 2 * 1024 * 1024,
  });
  if (!r.ok) {
    let detail = '';
    try { detail = JSON.parse(r.body.toString('utf8')).message || ''; } catch { /* ignore */ }
    throw new Error('语音识别接口报错：' + (detail || r.error || 'HTTP ' + r.status));
  }
  let j;
  try {
    j = JSON.parse(r.body.toString('utf8'));
  } catch {
    throw new Error('语音识别返回的不是 JSON');
  }
  const content =
    (((j.output || {}).choices || [])[0] || {}).message &&
    (((j.output || {}).choices || [])[0] || {}).message.content;
  let text = '';
  if (Array.isArray(content)) text = content.map((c) => (c && (c.text || '')) || '').join('').trim();
  else if (typeof content === 'string') text = content.trim();
  if (!text && j.text) text = String(j.text).trim();
  return { text, seconds: Number((j.usage && j.usage.seconds) || 0), model: ep.model };
}

/* ------------------------------------------------------------------ */
/* 五、关键帧                                                          */
/* ------------------------------------------------------------------ */

function frameDir(config, opts) {
  const dir =
    (opts && opts.tmpDir) ||
    ((config && config.video && config.video.framesDir) || '') ||
    path.join(config && config.paths && config.paths.dataDir ? config.paths.dataDir : os.tmpdir(), 'video-frames');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  return dir;
}

/** 等间隔取 N 个时间点（取每段中点，避开片头黑场） */
function frameTimes(durationSec, count) {
  const n = Math.max(1, Math.min(DEFAULTS.maxFrames, Math.round(Number(count) || DEFAULTS.frames)));
  const dur = Number(durationSec) || 0;
  if (dur <= 0) return [];
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const t = Math.round((dur * (i + 0.5)) / n);
    out.push(Math.min(Math.max(0, t), Math.max(0, dur - 1)));
  }
  return Array.from(new Set(out));
}

/**
 * 抽帧：source 可以是本地文件，也可以是 B 站直链（带 Referer 头）。
 * 返回 [{tSec, file}]，失败项带 error
 *
 * 2026-12-10：改成 async（runFfmpeg 现在返回 Promise，不再阻塞事件循环）。
 * 帧之间仍然串行 —— 并发跑 6 个 ffmpeg 会把 CPU 打满，反而更慢。
 */
async function extractFrames(ffmpegPath, source, times, opts = {}) {
  const dir = opts.outDir;
  const dur = Number(opts.durationSec) || 0;
  const isRemote = /^https?:\/\//i.test(String(source));
  const out = [];
  for (const t of times) {
    const name = `frame_${String(t).padStart(6, '0')}.jpg`;
    const file = path.join(dir, name);
    const args = ['-v', 'error'];
    if (t > 0) args.push('-ss', String(t));
    if (isRemote) {
      args.push('-headers', 'Referer: https://www.bilibili.com/\r\n', '-user_agent', UA);
    }
    args.push('-i', source, '-frames:v', '1', '-q:v', '3', '-y', file);
    const res = await runFfmpeg(ffmpegPath, args, { timeoutMs: opts.timeoutMs || DEFAULTS.frameTimeoutMs });
    let size = 0;
    try { size = fs.statSync(file).size; } catch { size = 0; }
    if (res.ok && size > 0) out.push({ tSec: t, file });
    else {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
      out.push({ tSec: t, file: '', error: res.error || '抽帧失败', durationSec: dur });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 六、summary                                                         */
/* ------------------------------------------------------------------ */

function buildSummary(d) {
  const lines = [];
  lines.push('【视频】' + (d.title || '（没有标题）'));
  const meta = [];
  if (d.author) meta.push('UP 主：' + d.author);
  if (d.durationSec) meta.push('时长：' + mmss(d.durationSec));
  if (d.provider) meta.push('来源：' + (KIND_LABEL[d.provider] || d.provider));
  if (meta.length) lines.push(meta.join(' ｜ '));
  if (d.desc) lines.push('简介：' + clip(d.desc, 220));

  if (d.chapters && d.chapters.length) {
    lines.push('分P / 章节：');
    for (const c of d.chapters.slice(0, 20)) {
      lines.push(`- ${mmss(c.startSec)} ${c.title}`);
    }
  }

  if (d.transcript) {
    const from = d.transcriptSource === 'subtitle'
      ? `平台字幕${d.transcriptLang ? '（' + d.transcriptLang + '）' : ''}`
      : '语音转写';
    lines.push(`字幕 / 转写（${from}）：`);
    lines.push(clip(d.transcript, DEFAULTS.maxSummaryTranscriptChars));
  } else {
    lines.push('字幕 / 转写：没有字幕，也没能转写出语音内容 —— 不要凭空编造视频里说了什么，只能按画面聊。');
  }

  const goodFrames = (d.frames || []).filter((f) => f && f.desc);
  if (goodFrames.length) {
    lines.push('画面时间线：');
    for (const f of goodFrames) lines.push(`- ${mmss(f.tSec)} ${clip(f.desc, 140)}`);
  } else if (d.frames && d.frames.length) {
    lines.push('画面时间线：（抽到帧了，但没配看图模型，画面内容未知）');
  }

  if (d.notes && d.notes.length) {
    lines.push('说明：');
    for (const n of d.notes.slice(0, 8)) lines.push('- ' + n);
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* 七、主流程                                                          */
/* ------------------------------------------------------------------ */

/**
 * 读 config.video 这一段的设置。
 *
 * 2026-12-07 事故教训（config.js 读到 {} 就静默用默认值，结果整站按空配置跑）：
 *   - config 可能是 null / 字符串 / 空对象（老用户升级上来根本没有 video 段，
 *     config.json 坏掉时更是整个 {}）；
 *   - 所以这里任何情况都不许抛，读不到就退回 DEFAULT_VIDEO_CFG；
 *   - 但**不许静默**：真的用了默认值就打一行 console.warn，让人能在日志里看见。
 */
const DEFAULT_VIDEO_CFG = Object.freeze({
  apiBase: DEFAULTS.apiBase,
  frames: DEFAULTS.frames,
  maxFrames: DEFAULTS.maxFrames,
  timeoutMs: DEFAULTS.timeoutMs,
  ffmpegPath: '',
  framePrompt: '',
  framesDir: '',
});

let warnedVideoCfg = false;

function videoConfig(config) {
  const raw = config && typeof config === 'object' ? config.video : undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    if (!warnedVideoCfg) {
      warnedVideoCfg = true;
      // 只在第一次提醒，别把日志刷满
      // eslint-disable-next-line no-console
      console.warn(
        '[video] 配置里没有 video 段（或它不是一个对象），按安全默认值运行：' +
        `抽 ${DEFAULTS.frames} 帧（上限 ${DEFAULTS.maxFrames}）、` +
        `超时 ${DEFAULTS.timeoutMs}ms、自动找 ffmpeg`
      );
    }
    return Object.assign({}, DEFAULT_VIDEO_CFG);
  }
  // 有 video 段但不完整（老用户只写了其中一两项）：缺的逐项补默认值，别留 undefined
  return Object.assign({}, DEFAULT_VIDEO_CFG, raw);
}

function emptyResult(extra) {
  return Object.assign(
    {
      ok: false,
      title: '',
      author: '',
      durationSec: 0,
      transcript: '',
      chapters: [],
      frames: [],
      summary: '',
      error: '',
      provider: '',
    },
    extra || {}
  );
}

/**
 * 看懂一个视频。
 *
 * @param {object} config 运行配置（会读 config.video / config.voice / config.vision / config.paths）
 * @param {string} input  链接或本地路径
 * @param {object} opts   注入点（测试用）：apiBase, ffmpegPath, request, getJson,
 *                        describe, asr, tmpDir, frames, maxFrames, skipFrames, skipTranscript, timeoutMs
 * @returns {Promise<object>} {ok,title,author,durationSec,transcript,chapters,frames,summary,error,provider,...}
 */
async function analyze(config, input, opts = {}) {
  const cfg = videoConfig(config);
  const notes = [];
  // 2026-12-10（评审 C-4）：本机文件的目录围栏由**调用方**给，analyze 自己不去猜项目根。
  //   理由：唯一不可信的入口是「聊天里主人（或任何人）发来的一段文字」→ src/bot.js 的
  //   case 'video'，那里显式传 allowedRoot=[data/videos, data/video-frames]；而 analyze()
  //   本身是被 bot.js 和单测直接调用的库函数，它如果强行只认某个目录，测试/离线分析
  //   传临时文件就会被误杀（实测 video.test.js 两条本地文件用例因此挂掉）。
  //   所以这里的规则是：**调用方说了算** —— 传了 allowedRoot 就严格围栏（不传就不过滤目录，
  //   但扩展名白名单仍然生效，见 parseInput 的闸 2a）。
  //   要在别处用（比如以后加一个 HTTP 上传接口），务必像 bot.js 那样传 allowedRoot，
  //   或直接调本文件导出的 fenceError()。
  const o = Object.assign({}, opts, {
    apiBase: opts.apiBase || cfg.apiBase || DEFAULTS.apiBase,
    timeoutMs: num(opts.timeoutMs, num(cfg.timeoutMs, DEFAULTS.timeoutMs)),
  });
  const maxFrames = Math.min(num(o.maxFrames, num(cfg.maxFrames, DEFAULTS.maxFrames)), DEFAULTS.maxFrames);
  const wantFrames = Math.min(num(o.frames, num(cfg.frames, DEFAULTS.frames)), maxFrames);
  const frameTimeoutMs = num(o.frameTimeoutMs, DEFAULTS.frameTimeoutMs);
  const ffmpegPath = o.ffmpegPath != null ? o.ffmpegPath : findFfmpeg(config);

  let target;
  try {
    target = await resolveInput(input, o);
  } catch (e) {
    return emptyResult({ error: '解析链接失败：' + String((e && e.message) || e) });
  }
  if (target.error && !(target.kind === 'bilibili' && (target.bvid || target.aid)) && !target.file && !target.videoId) {
    return emptyResult({ provider: target.platform || '', error: target.error });
  }

  const out = emptyResult({ ok: true, provider: target.platform || '' });
  out.kind = target.kind;
  out.url = target.url || target.file || '';

  try {
    /* ---------- 1) 元信息 ---------- */
    let playableSource = '';
    let videoSource = '';
    let audioSource = '';
    let cid = '';
    let view = null;

    if (target.kind === 'bilibili') {
      view = await fetchBilibiliView(target, o);
      if (!view.ok) {
        notes.push(view.error);
      } else {
        out.title = view.title;
        out.author = view.author;
        out.durationSec = view.durationSec;
        out.desc = view.desc;
        out.bvid = view.bvid;
        out.aid = view.aid;
        cid = view.cid;
        out.pageNo = view.pageNo;

        /* ---------- 2) 平台字幕 ---------- */
        let viewPoints = [];
        if (!o.skipTranscript) {
          const sub = await fetchBilibiliSubtitles(target, cid, o);
          viewPoints = (sub && sub.viewPoints) || [];
          if (sub.ok) {
            out.transcript = clip(sub.text, DEFAULTS.maxTranscriptChars);
            out.transcriptSource = 'subtitle';
            out.transcriptLang = sub.langDoc || sub.lang;
            out.transcriptIsAi = Boolean(sub.ai);
            out.subtitleLines = sub.lines.slice(0, 2000);
            notes.push(`字幕来自 B 站${sub.ai ? ' AI ' : ''}字幕（${sub.langDoc || sub.lang || '未知语言'}）`);
          } else if (sub.needLogin) {
            notes.push('B 站这个视频的字幕只有登录后才给（need_login_subtitle=true），匿名接口拿不到，改走语音转写');
          } else if (sub.error) {
            notes.push('B 站字幕接口没给字幕：' + clip(sub.error, 120));
          }
        }

        /* ---------- 3) 播放地址（抽帧要视频流，转写要音频流 —— 两者不能混） ---------- */
        if (view.ok) {
          const pu = await fetchPlayUrls(target, cid, o);
          if (pu.ok) {
            videoSource = pu.video || '';
            audioSource = pu.audio || '';
            // B 站 dash 的音视频是分开的两条流：拿纯视频流去抽 wav 会报
            // 「Output file does not contain any stream」（2026-12-07 实测踩到）
            if (!videoSource && !audioSource) notes.push('B 站没给可用的播放流');
            else if (!audioSource) notes.push('B 站只给了视频流，没有独立音轨，转写可能失败');
          } else {
            notes.push(pu.error);
          }
        }

        /* ---------- 章节：view_points（人工章节）优先，其次多P ---------- */
        out.chapters = buildChapters(view, { view_points: viewPoints });
      }
    } else if (target.kind === 'youtube') {
      const oembedUrl =
        'https://www.youtube.com/oembed?url=' +
        encodeURIComponent(target.url || 'https://www.youtube.com/watch?v=' + target.videoId) +
        '&format=json';
      const got = await (o.getJson || getJson)(oembedUrl, { timeoutMs: o.timeoutMs });
      if (got.ok && got.json) {
        out.title = String(got.json.title || '').trim();
        out.author = String(got.json.author_name || '').trim();
        out.desc = '';
      } else {
        notes.push('YouTube 元信息取不到（' + (got.error || 'HTTP ' + got.status) + '）：这台机器访问 YouTube 需要代理');
      }
      notes.push('YouTube 的视频流要 yt-dlp 之类工具才下得动，本机没有，所以只能给标题/UP 主，抽不了帧也转写不了');
    } else if (target.kind === 'file' || target.kind === 'direct') {
      const file = target.kind === 'file' ? target.file : target.url;
      const base = path.basename(String(target.file || new URL(target.url).pathname || 'video'));
      out.title = decodeURIComponent(base) || '（没有标题）';
      out.author = '';
      playableSource = file;
      videoSource = file;
      audioSource = file;
      if (!ffmpegPath) {
        notes.push('没找到 ffmpeg：抽不了帧，也读不出时长/音频（把 ffmpeg.exe 放到 runtime\\ffmpeg\\bin\\ 或设 FFMPEG_PATH）');
      } else {
        const probe = await runFfmpeg(ffmpegPath, ['-hide_banner', '-i', file], { timeoutMs: Math.min(60000, o.timeoutMs * 3) });
        const dur = parseDurationFromStderr(probe.stderr);
        if (dur > 0) out.durationSec = dur;
        else notes.push('ffmpeg 读不出这个文件的时长（文件可能不是视频，或者地址不允许直接读）');
      }
    }

    /* ---------- 4) 没有字幕 → 语音转写（必须用音频流，不能用纯视频流） ---------- */
    const asrSource = audioSource || playableSource;
    if (!out.transcript && !o.skipTranscript && asrSource && ffmpegPath) {
      const wav = path.join(frameDir(config, o), `audio_${Date.now()}.wav`);
      const ep = asrEndpoint(config);
      const seconds = Math.min(num(o.asrMaxSeconds, ep.maxSeconds), 600);
      const res = await runFfmpeg(
        ffmpegPath,
        [
          '-v', 'error',
          ...(/^https?:\/\//i.test(String(asrSource))
            ? ['-headers', 'Referer: https://www.bilibili.com/\r\n', '-user_agent', UA]
            : []),
          '-t', String(seconds),
          '-i', asrSource,
          '-vn', '-ac', '1', '-ar', '16000', '-acodec', 'pcm_s16le', '-y', wav,
        ],
        { timeoutMs: DEFAULTS.audioTimeoutMs }
      );
      let size = 0;
      try { size = fs.statSync(wav).size; } catch { size = 0; }
      if (!res.ok || size <= 44) {
        notes.push('抽音频失败：' + clip(res.error || 'ffmpeg 没产出音频', 120));
        try { fs.rmSync(wav, { force: true }); } catch { /* ignore */ }
      } else {
        try {
          const asrFn = o.asr || ((c, buf) => transcribeWav(c, buf, o));
          const got = await asrFn(config, fs.readFileSync(wav));
          const text = typeof got === 'string' ? got : (got && got.text) || '';
          if (text && text.replace(/[，。,.！!？?、~～\s]/g, '').length >= 2) {
            out.transcript = clip(text, DEFAULTS.maxTranscriptChars);
            out.transcriptSource = 'asr';
            out.transcriptModel = (got && got.model) || asrEndpoint(config).model;
            notes.push(`转写只做了前 ${seconds} 秒（省时间/额度），后面没转`);
          } else {
            notes.push('语音识别没认出有效内容（可能是纯音乐/没人说话）');
          }
        } catch (e) {
          notes.push('语音转写没成功：' + clip(String((e && e.message) || e), 160));
        } finally {
          try { fs.rmSync(wav, { force: true }); } catch { /* ignore */ }
        }
      }
    } else if (!out.transcript && !o.skipTranscript) {
      if (!asrSource) notes.push('拿不到可播放的音频流，所以没能转写');
      else if (!ffmpegPath) notes.push('没有 ffmpeg，抽不出音频，所以没能转写');
    }

    /* ---------- 5) 关键帧 + 看图（用视频流） ---------- */
    if (!o.skipFrames && ffmpegPath && videoSource && out.durationSec > 0) {
      const dir = frameDir(config, o);
      const times = frameTimes(out.durationSec, wantFrames);
      const raw = await extractFrames(ffmpegPath, videoSource, times, {
        outDir: dir,
        durationSec: out.durationSec,
        timeoutMs: frameTimeoutMs,
      });
      const okFrames = raw.filter((f) => f.file);
      if (!okFrames.length) {
        // 每个失败点都记下来：之前只贴第一帧的报错，真实原因（超时/风控）会被盖掉
        const reasons = Array.from(new Set(raw.map((f) => clip(f.error || '未知原因', 100)))).slice(0, 3);
        notes.push(`关键帧一帧都没抽出来（${raw.length} 个时间点全失败）：` + reasons.join('；'));
      } else {
        if (okFrames.length < raw.length) {
          const reasons = Array.from(new Set(raw.filter((f) => !f.file).map((f) => clip(f.error || '未知原因', 80)))).slice(0, 2);
          notes.push(`${raw.length} 个时间点里有 ${raw.length - okFrames.length} 个没抽出来：` + reasons.join('；'));
        }
        let describe = o.describe;
        if (!describe) {
          try {
            const vision = require('./vision');
            describe = (cfg2, args) => vision.describe(cfg2, args);
          } catch {
            describe = null;
          }
        }
        for (const f of okFrames) {
          let desc = '';
          if (describe) {
            try {
              const b64 = fs.readFileSync(f.file).toString('base64');
              desc = String(
                (await describe(config, {
                  imageBase64: b64,
                  mime: 'image/jpeg',
                  prompt: (cfg.framePrompt || DEFAULTS.framePrompt),
                })) || ''
              ).trim();
            } catch (e) {
              notes.push('第 ' + mmss(f.tSec) + ' 帧没看懂：' + clip(String((e && e.message) || e), 120));
            }
          }
          out.frames.push({ tSec: f.tSec, file: f.file, desc });
        }
        if (!describe) notes.push('没有看图模块，帧只存下来了，没有画面描述');
      }
    } else if (!o.skipFrames && videoSource && out.durationSec <= 0) {
      notes.push('不知道视频多长，没法按等间隔抽帧');
    }

    // 2026-12-10（评审 C-4）：notes 会进 summary，而 summary 会被她**原样复述给主人**。
    // ffmpeg 的 stderr 里常带完整绝对路径（C:\Users\...\secret.mp4），
    // 一律在这里脱敏，绝不让本机目录结构顺着聊天泄出去。
    out.notes = notes.map((n) => scrubPaths(n));
    out.summary = buildSummary(out);
    out.ok = Boolean(out.title || out.transcript || out.frames.length);
    if (!out.ok) out.error = '什么都没拿到：' + (out.notes[0] || '接口没返回内容');
    return out;
  } catch (e) {
    return Object.assign(out, {
      ok: false,
      error: '看懂这个视频时出错：' + clip(scrubPaths(String((e && e.message) || e)), 200),
      notes: notes.map((n) => scrubPaths(n)),
      summary: buildSummary(Object.assign({}, out, { notes: notes.map((n) => scrubPaths(n)) })),
    });
  }
}

/** 给网页/状态接口看的摘要（不联网） */
function status(config) {
  const ff = findFfmpeg(config);
  const key = resolveAsrKey(config);
  const ep = asrEndpoint(config);
  let visionOk = false;
  try {
    const vision = require('./vision');
    visionOk = Boolean(vision.resolveKey(config));
  } catch { visionOk = false; }
  const vcfg = videoConfig(config);
  return {
    ffmpeg: Boolean(ff),
    ffmpegPath: ff,
    ffmpegFound: ff,
    asrConfigured: Boolean(key),
    asrModel: ep.model,
    visionConfigured: visionOk,
    frames: num(vcfg.frames, DEFAULTS.frames),
    maxFrames: DEFAULTS.maxFrames,
    hasVideoSection: Boolean(config && typeof config === 'object' && config.video && typeof config.video === 'object'),
  };
}

module.exports = {
  analyze,
  request,
  getJson,
  videoConfig,
  DEFAULT_VIDEO_CFG,
  parseInput,
  resolveInput,
  extractVideoFromHtml,
  decodeBody,
  fetchBilibiliView,
  fetchBilibiliSubtitles,
  fetchPlayUrls,
  parseBilibiliSubtitle,
  buildChapters,
  buildSummary,
  extractFrames,
  frameTimes,
  transcribeWav,
  resolveAsrKey,
  findFfmpeg,
  status,
  DEFAULTS,
  KIND_LABEL,
  // 2026-12-10（评审 C-4）：三个防护函数也导出去，便于单测直接打靶
  isPrivateHost,
  isMediaPath,
  scrubPaths,
  fenceError,
};
