#!/usr/bin/env node
/**
 * 抖音私信桥接（本地版）
 * ==========================================================================
 * 干什么：
 *   用一个**独立的 Edge 窗口**登录抖音网页版，读私信 → POST 给鲸鲸
 *   `/webhook/douyin` → 把鲸鲸的回复打进私信框发出去。
 *   登录态存在 data/douyin-profile 里，扫一次码后面都不用再扫。
 *
 * 为什么是浏览器而不是 API：
 *   抖音没有公开的「群聊机器人 / 私信机器人」接口。企业号私信要资质和服务商，
 *   直播互动要开放平台权限。所以这里走网页版：和真人一样在浏览器里收发私信。
 *   它不破解、不抓包、不伪造签名，风险等同于你自己开着网页聊天。
 *
 * 用法：
 *   启动抖音桥接.bat                   登录（首次扫码）+ 开始监听
 *   node examples/douyin_bridge.mjs --login     只打开窗口让你扫码，登好了就退出
 *   node examples/douyin_bridge.mjs --list      打印当前的私信会话列表（诊断选择器）
 *   node examples/douyin_bridge.mjs --watch 1234  只盯某一个人的私信
 *   node examples/douyin_bridge.mjs --once      只跑一轮（自检）
 *   加 --dry-run：只打印「本来要回什么」，不真的发出去
 *
 * 说明：会话列表的解析靠页面结构 + React 内部数据，抖音改版可能失效。
 *       失效时先跑 --list 看能不能读到会话；读不到就把窗口留在前台截图反馈。
 */
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const CONFIG_PATH = join(ROOT, 'config.json');
const LOG_FILE = join(ROOT, 'data', 'douyin-bridge.log');
const STATE_FILE = join(ROOT, 'data', 'douyin-state.json');
const HOME = 'https://www.douyin.com/';
const CHAT = `${HOME}chat?isPopup=1`;

/* ------------------------------------------------------------------ 日志 */
function log(...args) {
  const line = `[${new Date().toTimeString().slice(0, 8)}] ${args.join(' ')}`;
  console.log(line);
  try {
    mkdirSync(dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch { /* 日志写不了不影响主流程 */ }
}

/* ------------------------------------------------------------------ 配置 */
function readConfig() {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '')) || {};
  } catch (error) {
    return {};
  }
}

const cfg = readConfig();
const dc = cfg.douyin || {};
const gw = (cfg.gateway || {}).douyin || {};
const PORT = Number((cfg.server || {}).port || 8787);
// 2026-11-27：优先环境变量 / token 文件，口令不再明文写在 config.json。
function readToken() {
  const fromEnv = String(process.env.GATEWAY_DOUYIN_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  const ref = String(gw.inboundTokenRef || '').trim();
  if (ref.startsWith('file:')) {
    try {
      const file = resolve(ROOT, ref.slice(5).trim());
      return String(readFileSync(file, 'utf8') || '').trim();
    } catch { /* 文件还没生成就退回旧配置 */ }
  }
  const legacy = String(gw.inboundToken || '').trim();
  return /^change-me/i.test(legacy) ? '' : legacy;
}
const TOKEN = readToken();
const WEBHOOK = `http://127.0.0.1:${PORT}/webhook/douyin${TOKEN ? `?token=${encodeURIComponent(TOKEN)}` : ''}`;
const PROFILE_DIR = resolve(ROOT, String(dc.profileDir || 'data/douyin-profile'));
const POLL_SEC = Math.max(8, Number(dc.pollSeconds || 20));
const QUIET = Array.isArray(dc.quietHours) ? dc.quietHours : [];
const MAX_CHARS = Math.max(20, Number(dc.maxReplyChars || 300));
const ONLY_FROM = Array.isArray(dc.onlyFrom) ? dc.onlyFrom.map(String) : [];
const DRY = process.argv.includes('--dry-run');

/* --------------------------------------------------------------- 状态存储 */
function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}
function saveState(state) {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
  } catch (error) {
    log('状态写盘失败：', error.message);
  }
}

/* ------------------------------------------------------------- 浏览器定位 */
const CANDIDATES = [
  process.env.EDGE_PATH,
  process.env.CHROME_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);

function findBrowser(explicit) {
  if (explicit) return existsSync(explicit) ? explicit : '';
  return CANDIDATES.find((p) => existsSync(p)) || '';
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.unref();
    s.on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

async function getJson(url, ms = 5000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${url} → ${r.status}`);
  return r.json();
}

/* ---------------------------------------------------------------- CDP 连接 */
function connectCdp(wsUrl) {
  if (!globalThis.WebSocket) throw new Error('当前 Node 没有 WebSocket（需要 Node 22 以上）');
  const sock = new globalThis.WebSocket(wsUrl);
  let nextId = 1;
  let closed = false;
  const pending = new Map();
  const listeners = new Map();

  sock.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
    } catch {
      return;
    }
    if (msg.id != null && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'CDP 出错'));
      else p.resolve(msg.result || {});
    } else if (msg.method) {
      for (const fn of listeners.get(msg.method) || []) {
        try { fn(msg.params || {}); } catch { /* 监听器自己的错不该影响连接 */ }
      }
    }
  });
  sock.addEventListener('close', () => {
    closed = true;
    for (const p of pending.values()) p.reject(new Error('浏览器连接断了'));
    pending.clear();
  });

  const ready = new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('连不上浏览器调试端口')), 10000);
    sock.addEventListener('open', () => { clearTimeout(t); res(); });
    sock.addEventListener('error', () => { clearTimeout(t); rej(new Error('连不上浏览器调试端口')); });
  });

  return {
    ready,
    get closed() { return closed; },
    send(method, params = {}, ms = 30000) {
      if (closed) return Promise.reject(new Error('浏览器连接断了'));
      const id = nextId++;
      return new Promise((res, rej) => {
        const t = setTimeout(() => { pending.delete(id); rej(new Error(`浏览器没响应（${method}）`)); }, ms);
        pending.set(id, {
          resolve: (v) => { clearTimeout(t); res(v); },
          reject: (e) => { clearTimeout(t); rej(e); },
        });
        sock.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method).add(fn);
      return () => listeners.get(method)?.delete(fn);
    },
    close() { try { sock.close(); } catch { /* 已经断了 */ } },
  };
}

/* ---------------------------------------------------------------- 浏览器层 */
function createBrowser() {
  let cdp = null;
  let opening = null;
  let port = 0;

  const connected = () => Boolean(cdp && !cdp.closed);
  const need = () => {
    if (!connected()) throw new Error('浏览器没连上（先跑一次「启动抖音桥接.bat」）');
    return cdp;
  };

  async function attach(p) {
    const list = await getJson(`http://127.0.0.1:${p}/json/list`);
    const pages = (list || []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    const douyin = pages.filter((t) => /^https:\/\/[^/]*douyin\.com/.test(t.url || ''));
    const target = douyin[0] || pages[0]
      || await getJson(`http://127.0.0.1:${p}/json/new?about:blank`).catch(() => null);
    if (!target?.webSocketDebuggerUrl) throw new Error('浏览器里没有能控制的标签页');
    // 关掉没用的标签页：Edge 首次启动的「同步浏览数据」页、重复的抖音页。
    // 它们会挡在扫码弹窗前面，第一次用的时候很容易以为「没反应」。
    for (const t of pages) {
      if (t.id === target.id) continue;
      if (/^edge:\/\//.test(t.url || '') || /^https:\/\/[^/]*douyin\.com/.test(t.url || '')) {
        await fetch(`http://127.0.0.1:${p}/json/close/${t.id}`).catch(() => {});
      }
    }
    const c = connectCdp(target.webSocketDebuggerUrl);
    await c.ready;
    await c.send('Page.enable');
    await c.send('Runtime.enable');
    await c.send('Network.enable', { maxResourceBufferSize: 20e6, maxTotalBufferSize: 100e6 });
    await c.send('Page.setMuted', { muted: true }).catch(() => {});
    cdp = c;
    port = p;
  }

  async function launch() {
    const bin = findBrowser(String(dc.browserPath || ''));
    if (!bin) {
      return {
        ok: false,
        message: dc.browserPath
          ? `浏览器路径不对：${dc.browserPath}`
          : '找不到 Edge / Chrome。装一个 Edge（Windows 自带），或在 config.json 的 douyin.browserPath 里填路径',
      };
    }
    mkdirSync(PROFILE_DIR, { recursive: true });
    const p = await freePort();
    const child = spawn(bin, [
      `--user-data-dir=${PROFILE_DIR}`,
      `--remote-debugging-port=${p}`,
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=Translate,MediaRouter,CalculateNativeWinOcclusion',
      '--window-size=1280,860',
      'about:blank',
    ], { stdio: 'ignore', detached: true });
    child.on('error', (e) => log('浏览器启动失败：', e.message));
    child.unref();
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      if (await getJson(`http://127.0.0.1:${p}/json/version`, 1500).catch(() => null)) {
        try { writeFileSync(join(PROFILE_DIR, 'DevToolsActivePort'), `${p}\n`, 'utf8'); } catch { /* 写不了下次重新启动 */ }
        await attach(p);
        return { ok: true };
      }
    }
    return { ok: false, message: '浏览器没起来（这个资料目录可能被另一个 Edge 窗口占着）' };
  }

  async function open() {
    if (connected()) return { ok: true };
    if (opening) return opening;
    opening = (async () => {
      let saved = 0;
      try {
        saved = Number(String(readFileSync(join(PROFILE_DIR, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0]) || 0;
      } catch { saved = 0; }
      if (saved && await getJson(`http://127.0.0.1:${saved}/json/version`, 1500).catch(() => null)) {
        try {
          await attach(saved);
          return { ok: true };
        } catch (e) {
          log('接回已开的浏览器失败，重新启动：', e.message);
        }
      }
      return launch();
    })().catch((e) => ({ ok: false, message: e.message })).finally(() => { opening = null; });
    return opening;
  }

  async function evaluate(expression, ms = 30000) {
    const r = await need().send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, ms);
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0]
        || r.exceptionDetails.text || '页面脚本出错');
    }
    return r.result?.value;
  }

  async function goto(url, ms = 9000) {
    const c = need();
    const loaded = new Promise((res) => {
      const off = c.on('Page.loadEventFired', () => { off(); res(); });
      setTimeout(() => { off(); res(); }, ms);
    });
    await c.send('Page.navigate', { url });
    await loaded;
  }

  async function waitFor(selector, ms = 10000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const box = await evaluate(`(() => {
        const n = document.querySelector(${JSON.stringify(selector)})
        if (!n) return null
        n.scrollIntoView({ block: 'center', inline: 'center' })
        const r = n.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) return null
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })()`).catch(() => null);
      if (box) return box;
      await sleep(300);
    }
    return null;
  }

  async function click(x, y) {
    const c = need();
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await c.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      await sleep(40 + Math.random() * 60);
    }
  }

  /** 点一个元素：页面在前台用真鼠标，窗口被遮挡时退回页面内派发事件。 */
  async function press(selector) {
    const r = await evaluate(`(() => {
      const n = document.querySelector(${JSON.stringify(selector)})
      if (!n) return null
      n.scrollIntoView({ block: 'center', inline: 'center' })
      if (document.visibilityState !== 'visible') {
        for (const t of ['mouseover','mousedown','mouseup','click']) {
          n.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window, button: 0 }))
        }
        return { dom: true }
      }
      const b = n.getBoundingClientRect()
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
    })()`);
    if (!r) return false;
    if (!r.dom) await click(r.x, r.y);
    return true;
  }

  const type = (text) => need().send('Input.insertText', { text });

  async function clearFocused() {
    const c = need();
    const key = async (k, code, vk, modifiers = 0) => {
      await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers });
      await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers });
    };
    await key('a', 'KeyA', 65, process.platform === 'darwin' ? 4 : 2);
    await key('Backspace', 'Backspace', 8);
  }

  async function pressEnter() {
    const c = need();
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, text: '\r' });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  }

  function waitResponse(urlRe, ms = 10000) {
    const c = need();
    return new Promise((res) => {
      const ids = new Map();
      const done = (v) => { offA(); offB(); clearTimeout(t); res(v); };
      const offA = c.on('Network.responseReceived', (p) => {
        if (urlRe.test(p.response?.url || '')) ids.set(p.requestId, { status: p.response.status, headers: p.response.headers || {} });
      });
      const offB = c.on('Network.loadingFinished', async (p) => {
        if (!ids.has(p.requestId)) return;
        const b = await c.send('Network.getResponseBody', { requestId: p.requestId }).catch(() => null);
        let json = null;
        try { json = JSON.parse(b?.base64Encoded ? Buffer.from(b.body, 'base64').toString() : b?.body); } catch { /* 不是 JSON 就算了 */ }
        done({ ...ids.get(p.requestId), json });
      });
      const t = setTimeout(() => done(null), ms);
    });
  }

  async function shot() {
    const r = await need().send('Page.captureScreenshot', { format: 'png' });
    return r.data || '';
  }

  /** 把窗口挪到屏幕里给人看（扫码登录时要）或挪回屏幕外。 */
  async function show(visible) {
    const c = need();
    const { windowId } = await c.send('Browser.getWindowForTarget');
    await c.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => {});
    await c.send('Browser.setWindowBounds', {
      windowId,
      bounds: visible
        ? { left: 80, top: 60, width: 1280, height: 860 }
        : { left: -2400, top: -2400, width: 1280, height: 860 },
    });
    if (visible) await c.send('Page.bringToFront').catch(() => {});
  }

  return { open, connected, evaluate, goto, waitFor, press, type, clearFocused, pressEnter, waitResponse, shot, show };
}

/* ------------------------------------------------------------------ 抖音站 */
function createSite(browser) {
  // 自己的 uid，用来从「0:1:uidA:uidB」里认出对方是谁（登录后由 whoami() 填）
  let myUid = '';

  async function ensure() {
    const r = await browser.open();
    if (!r.ok) return r;
    const href = String(await browser.evaluate('location.href').catch(() => ''));
    if (!/^https:\/\/www\.douyin\.com\//.test(href)) {
      await browser.goto(HOME);
      await sleep(1500);
    }
    return { ok: true };
  }

  async function api(path, params = {}) {
    const u = new URL(path, HOME);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
    const r = await browser.evaluate(
      `fetch(${JSON.stringify(u.toString())}, { credentials: 'include' }).then(async (r) => ({ status: r.status, text: await r.text() }))`
    );
    if (!r || r.status !== 200) throw Object.assign(new Error(`抖音接口返回 ${r?.status || '空'}`), { code: r?.status });
    if (!r.text) throw Object.assign(new Error('抖音接口返回空内容（可能被风控了）'), { code: 'empty' });
    let json;
    try { json = JSON.parse(r.text); } catch { throw Object.assign(new Error('抖音接口返回的不是 JSON'), { code: 'bad' }); }
    const code = Number(json.status_code || 0);
    if ([8, 2154, 10008].includes(code)) throw Object.assign(new Error('抖音还没登录'), { code: 'login' });
    if (code) throw Object.assign(new Error(json.status_msg || `抖音接口出错（${code}）`), { code });
    return json;
  }

  /** 当前登录的号；没登录返回 null。 */
  async function self() {
    try {
      // 刚启动时页面还停在 about:blank，直接在那种页面上 fetch 会「Failed to fetch」
      // （跨源 / opaque origin），所以先确保停在抖音域名下。
      const ready = await ensure().catch(() => ({ ok: false }));
      if (!ready.ok) return null;
      const j = await api('/aweme/v1/web/user/profile/self/', {
        publish_video_strategy_type: 2, source: 'channel_pc_web', personal_center_strategy: 1,
      });
      const u = j.user || {};
      return u.sec_uid
        ? { secUid: String(u.sec_uid), uid: String(u.uid || ''), nickname: String(u.nickname || '抖音号') }
        : null;
    } catch (error) {
      if (error.code === 'login') return null;
      throw error;
    }
  }

  /** 打开登录弹窗（二维码）。已登录直接返回。 */
  async function loginStart() {
    const ok = await ensure();
    if (!ok.ok) return ok;
    const me = await self();
    if (me) return { ok: true, loggedIn: true, me };
    await browser.goto(HOME);
    await sleep(1200);
    const marked = await browser.evaluate(`(() => {
      const all = [...document.querySelectorAll('button,div,span,a,p')]
        .filter((n) => (n.innerText || '').trim() === '登录')
        .filter((n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.top < 140 })
      const n = all.sort((a, c) => a.getBoundingClientRect().width - c.getBoundingClientRect().width)[0]
      if (n) n.setAttribute('data-whale', 'login')
      return Boolean(n)
    })()`).catch(() => false);
    if (marked) await browser.press('[data-whale="login"]');
    await browser.waitFor('#douyin_login_comp_scan_code img, #douyin_login_comp_scan_code canvas', 12000);
    return { ok: true, loggedIn: false };
  }

  /**
   * 会话列表：每一行 = 一个私信会话。
   * 会话 id 形如 `0:1:<uidA>:<uidB>`；「对方」就是里面不是我的那个 uid。
   * 行文本一般是「昵称 / 最后一条 / 时间 / 未读数」，所以按行拆分再取。
   */
  async function readList() {
    const raw = await browser.evaluate(`(() => {
      const out = []
      const seen = new Set()
      for (const n of document.querySelectorAll('div')) {
        const r = n.getBoundingClientRect()
        if (!(r.height > 40 && r.height < 130 && r.x < 520 && r.width > 140)) continue
        const k = Object.keys(n).find((x) => x.startsWith('__reactFiber$'))
        if (!k) continue
        let convId = ''
        let unread = 0
        for (let f = n[k], j = 0; f && j < 4; f = f.return, j++) {
          for (const v of Object.values(f.memoizedProps || {})) {
            if (!v || typeof v !== 'object') continue
            let id = ''
            try { id = String(v.conversationId || v.id || '') } catch (e) {}
            if (/^0:1:/.test(id) && !convId) convId = id
            for (const key of ['unreadCount', 'unread', 'unreadCnt']) {
              const num = Number(v[key])
              if (Number.isFinite(num) && num > unread) unread = num
            }
          }
        }
        if (!convId || seen.has(convId)) continue
        seen.add(convId)
        const lines = (n.innerText || '').split('\\n').map((s) => s.trim()).filter(Boolean)
        out.push({ convId, lines: lines.slice(0, 6), unread })
      }
      return out
    })()`).catch(() => []);
    if (!Array.isArray(raw)) return [];

    return raw.map((r) => {
      const parts = r.convId.split(':').filter((x) => x && x !== '0' && x !== '1');
      const other = parts.find((x) => x !== myUid) || parts[0] || '';
      const name = r.lines[0] || '抖音好友';
      const rest = r.lines.slice(1);
      const badge = rest.find((s) => /^\d{1,3}$/.test(s));
      const preview = rest.find((s) => s !== badge && !/^\d{1,2}:\d{2}$/.test(s) && !/^(昨天|前天|星期)/.test(s)) || '';
      return {
        convId: r.convId,
        uid: other,
        name,
        preview,
        unread: Math.max(Number(r.unread) || 0, badge ? Number(badge) : 0),
        lines: r.lines,
      };
    }).filter((x) => x.uid);
  }

  /** 打开某个会话（列表里点它）。 */
  async function openChat(uid) {
    const href = String(await browser.evaluate('location.href').catch(() => ''));
    if (!href.startsWith(CHAT)) await browser.goto(CHAT);
    let found = false;
    for (let i = 0; i < 30 && !found; i++) {
      found = await browser.evaluate(`(() => {
        const want = ${JSON.stringify(String(uid))}
        let hit = null
        for (const n of document.querySelectorAll('div')) {
          const r = n.getBoundingClientRect()
          if (!(r.height > 40 && r.height < 130 && r.x < 520)) continue
          const k = Object.keys(n).find((x) => x.startsWith('__reactFiber$'))
          if (!k) continue
          let match = false
          for (let f = n[k], j = 0; f && j < 4 && !match; f = f.return, j++) {
            for (const v of Object.values(f.memoizedProps || {})) {
              if (!v || typeof v !== 'object') continue
              let id = ''
              try { id = String(v.conversationId || v.id || '') } catch (e) {}
              if (/^0:1:/.test(id) && id.split(':').includes(want)) { match = true; break }
            }
          }
          if (match && (!hit || hit.contains(n))) hit = n
        }
        if (!hit) return false
        document.querySelectorAll('[data-whale="conv"]').forEach((x) => x.removeAttribute('data-whale'))
        hit.setAttribute('data-whale', 'conv')
        return true
      })()`).catch(() => false);
      if (!found) await sleep(1000);
    }
    if (!found) throw Object.assign(new Error('私信列表里没找到这个人'), { code: 'dm' });
    await browser.press('[data-whale="conv"]');
    await sleep(1500);
  }

  /** 当前会话里的消息（从旧到新）。 */
  async function readChat() {
    const list = await browser.evaluate(`(() => {
      const out = [], seen = new Set()
      for (const n of document.querySelectorAll('div')) {
        const k = Object.keys(n).find((x) => x.startsWith('__reactFiber$'))
        if (!k) continue
        let m = null
        for (let f = n[k], j = 0; f && j < 3 && !m; f = f.return, j++) {
          const v = f.memoizedProps && f.memoizedProps.message
          if (v && typeof v === 'object' && 'isMyMessage' in v) m = v
        }
        if (!m) continue
        const id = String(m.serverId ?? '')
        if (!id || seen.has(id)) continue
        seen.add(id)
        const p = m.parsedContent || {}
        const at = m.createdAt instanceof Date ? m.createdAt.getTime() : Number(m.createdAt) || 0
        out.push({
          id,
          mine: m.isMyMessage === true,
          text: String(p.text || '').slice(0, 1000),
          at,
        })
      }
      return out.sort((a, c) => a.at - c.at)
    })()`).catch(() => []);
    return Array.isArray(list) ? list : [];
  }

  /** 在当前打开的会话里发一条私信：打字 → 回车 → 用接口回执确认。 */
  async function sendDm(text) {
    const ok = await browser.evaluate(`(() => {
      const e = document.querySelector('.editor-kit-container[contenteditable="true"]')
        || [...document.querySelectorAll('[contenteditable="true"]')].find((x) => /发送消息/.test(x.getAttribute('data-placeholder') || x.getAttribute('placeholder') || ''))
      if (!e) return false
      e.setAttribute('data-whale', 'dm-edit')
      e.focus()
      return document.activeElement === e
    })()`).catch(() => false);
    if (!ok) throw new Error('私信输入框点不进去（会话可能没真的打开）');

    const inBox = () => browser.evaluate(`(() => { const e = document.querySelector('[data-whale="dm-edit"]'); return e ? e.innerText : '' })()`).catch(() => '');
    const same = (a, b) => String(a || '').replace(/\s+/g, '').trim() === String(b || '').replace(/\s+/g, '').trim();

    for (let tries = 0; ; tries++) {
      await browser.clearFocused();
      await browser.type(text);
      await sleep(400 + Math.random() * 500);
      if (same(await inBox(), text)) break;
      if (tries >= 1) { await browser.clearFocused().catch(() => {}); throw new Error('输入框里的字对不上，没发'); }
    }

    const startedAt = Date.now();
    const re = /\/v1\/message\/send/;
    let resp = browser.waitResponse(re, 8000);
    await browser.pressEnter();
    let r = await resp;
    if (!r) {
      await sleep(1500);
      const mine = (await readChat()).some((m) => m.mine && m.at >= startedAt - 2000 && same(m.text, text));
      if (mine) return { ok: true };
      const remaining = await inBox();
      if (same(remaining, text)) {
        const marked = await browser.evaluate(`(() => { const s = document.querySelector('[class*="publishBtn"]'); if (!s) return false; s.setAttribute('data-whale', 'dm-send'); return true })()`).catch(() => false);
        if (marked) {
          const again = browser.waitResponse(re, 8000);
          await browser.press('[data-whale="dm-send"]');
          r = await again;
          if (!r) {
            await sleep(1500);
            const confirmed = (await readChat()).some((m) => m.mine && m.at >= startedAt - 2000 && same(m.text, text));
            if (confirmed) return { ok: true };
          }
        }
      }
      if (!r) throw Object.assign(new Error('私信发送状态不确定，先不重试（避免重复发）'), { code: 'dm_uncertain' });
    }
    if (r.status !== 200) {
      await browser.clearFocused().catch(() => {});
      throw new Error(`私信没发出去（HTTP ${r.status}）`);
    }
    return { ok: true };
  }

  async function whoami() {
    const me = await self();
    if (me) myUid = me.uid;
    return me;
  }

  return { ensure, self, whoami, loginStart, readList, openChat, readChat, sendDm };
}

/* ------------------------------------------------------------------ 主流程 */
async function askBot(payload) {
  const r = await fetch(WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-whale-bridge': '1' },
    body: JSON.stringify({ ...payload, local: true }),
    signal: AbortSignal.timeout(120000),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 服务端偶尔会回纯文本 */ }
  if (!r.ok) throw new Error(`鲸鲸服务返回 ${r.status}：${text.slice(0, 200)}`);
  return json || { ok: false, error: text.slice(0, 200) };
}

function inQuietHours(now = new Date()) {
  if (!QUIET.length) return false;
  const mins = now.getHours() * 60 + now.getMinutes();
  return QUIET.some((range) => {
    const m = String(range).match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
    if (!m) return false;
    const a = Number(m[1]) * 60 + Number(m[2]);
    const b = Number(m[3]) * 60 + Number(m[4]);
    return a <= b ? (mins >= a && mins <= b) : (mins >= a || mins <= b);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const browser = createBrowser();
  const site = createSite(browser);

  log('════ 鲸鲸 · 抖音桥接 ════');
  log('浏览器资料目录：', PROFILE_DIR);
  log('鲸鲸地址：', WEBHOOK.replace(/token=[^&]+/, 'token=***'));

  const up = await browser.open();
  if (!up.ok) {
    log('[!] 打不开浏览器：', up.message);
    return 1;
  }

  // ---------- 登录 ----------
  await browser.show(true);
  let me = await site.whoami().catch((e) => {
    log('查登录状态失败：', e.message);
    return null;
  });
  if (!me) {
    log('还没登录抖音：窗口已经打开，请用手机抖音扫屏幕上的二维码');
    const r = await site.loginStart();
    if (!r.ok) {
      log('[!] 登录页打不开：', r.message);
      return 1;
    }
    if (r.loggedIn) {
      me = r.me;
    } else {
      log('等你扫码…（最多等 15 分钟；扫完不用管，这边会自动发现）');
      for (let i = 0; i < 300; i++) {
        await sleep(3000);
        const got = await site.whoami().catch(() => null);
        if (got) { me = got; break; }
        if (i % 10 === 9) log(`  还在等登录…（已等 ${(i + 1) * 3} 秒）`);
      }
    }
  }
  if (!me) {
    log('[!] 一直没等到登录。窗口先留着，扫码完成后再启动一次这个文件就行。');
    return 2;
  }
  log('已登录：', me.nickname, '（uid', me.uid, '）');
  await browser.show(false);

  if (argv.includes('--login')) {
    log('只登录模式：登录态已经存进资料目录，下次不用再扫。');
    return 0;
  }

  // ---------- 诊断：打印会话列表 ----------
  if (argv.includes('--list')) {
    await browser.goto(CHAT);
    await sleep(4000);
    const list = await site.readList();
    if (!list.length) {
      log('[!] 一条会话都没读到。可能：①私信页还没加载完 ②抖音改版了选择器');
      return 3;
    }
    log('读到 %d 个私信会话：', list.length);
    for (const c of list) {
      log('  - %s | uid=%s | 未读=%s | 最后：%s', c.name, c.uid, c.unread || 0, (c.preview || '').slice(0, 30));
    }
    return 0;
  }

  const state = loadState();
  const seen = state.seen && typeof state.seen === 'object' ? state.seen : {};
  const replied = state.replied && typeof state.replied === 'object' ? state.replied : {};
  const watchArg = argv.includes('--watch') ? String(argv[argv.indexOf('--watch') + 1] || '') : '';
  const once = argv.includes('--once');

  await browser.goto(CHAT);
  await sleep(3500);
  log('开始监听私信（每 %d 秒一轮）%s', POLL_SEC, DRY ? '【只演练不发送】' : '');

  let round = 0;
  for (;;) {
    round += 1;
    try {
      if (!browser.connected()) {
        log('浏览器断开了，重连…');
        const r = await browser.open();
        if (!r.ok) { log('[!] 重连失败：', r.message); }
        else { await browser.goto(CHAT); await sleep(3000); }
      }

      if (inQuietHours()) {
        if (round % 15 === 1) log('免打扰时段（douyin.quietHours），先不看新消息');
        await sleep(POLL_SEC * 1000);
        continue;
      }

      const list = await site.readList();
      const targets = list.filter((c) => {
        if (watchArg) return c.uid === watchArg || c.name === watchArg;
        if (ONLY_FROM.length) return ONLY_FROM.includes(c.uid) || ONLY_FROM.includes(c.name);
        return true;
      });
      if (!targets.length && round % 10 === 1) {
        log('这一轮列表是空的（页面可能还在加载，或选择器失效 —— 跑 --list 看看）');
      }

      for (const conv of targets) {
        // 预览没变过就跳过，不用打开会话，省得一直抢焦点
        const mark = `${conv.uid}|${conv.preview}`;
        if (seen[conv.uid] === mark && !conv.unread) continue;

        try {
          await site.openChat(conv.uid);
        } catch (e) {
          log('打开「%s」的会话失败：%s', conv.name, e.message);
          continue;
        }
        let msgs = [];
        for (let i = 0; i < 10 && !msgs.length; i++) {
          msgs = await site.readChat();
          if (!msgs.length) await sleep(800);
        }
        if (!msgs.length) {
          log('「%s」里读不到消息（可能还没加载出来）', conv.name);
          continue;
        }
        const last = msgs[msgs.length - 1];
        const lastKey = `${conv.uid}|${last.id}`;
        if (last.mine) {
          // 最后一条是我自己说的：说明已经回过，记一下别再翻
          seen[conv.uid] = mark;
          continue;
        }
        if (replied[conv.uid] === last.id) {
          seen[conv.uid] = mark;
          continue;
        }
        if (!String(last.text || '').trim()) {
          // 图片/视频/表情卡片：交给鲸鲸也没法理解，先跳过但要留个记录
          log('「%s」发来的不是文字（id %s），先不回', conv.name, last.id);
          replied[conv.uid] = last.id;
          seen[conv.uid] = mark;
          continue;
        }

        log('收到私信 ← %s：%s', conv.name, String(last.text).slice(0, 40));
        const payload = {
          chat_id: conv.uid,
          chat_type: 'private',
          user_id: conv.uid,
          nickname: conv.name,
          text: String(last.text).slice(0, 2000),
          msg_id: last.id,
          at_me: true,
          voice: false,
        };
        let result;
        try {
          result = await askBot(payload);
        } catch (e) {
          log('[!] 问鲸鲸失败：', e.message);
          continue;
        }
        replied[conv.uid] = last.id;
        seen[conv.uid] = mark;
        if (!result || result.action !== 'reply' || !String(result.reply || '').trim()) {
          log('鲸鲸这条不回（%s）', (result && (result.reason || result.action)) || '没有回复');
          continue;
        }
        const text = String(result.reply).slice(0, MAX_CHARS);
        if (DRY) {
          log('【演练】本来要发：%s', text.slice(0, 60));
          continue;
        }
        try {
          await site.sendDm(text);
          log('已回复 → %s：%s', conv.name, text.slice(0, 40));
        } catch (e) {
          log('[!] 回复「%s」失败：%s', conv.name, e.message);
          if (e.code === 'dm_uncertain') {
            log('  发送状态不确定，先把这条记成已回，避免重复刷屏');
          } else {
            delete replied[conv.uid];
          }
        }
        await sleep(800 + Math.random() * 1200);
      }

      saveState({ ...state, seen, replied, updatedAt: new Date().toISOString(), account: me.nickname });
    } catch (error) {
      log('[!] 这一轮出错（下一轮继续）：', error.message);
    }

    if (once) return 0;
    await sleep(POLL_SEC * 1000);
  }
}

main()
  .then((code) => {
    // 常驻监听那条死循环不会走到这里；--login / --list / --once 跑完就退出
    process.exit(code || 0);
  })
  .catch((error) => {
    log('[!] 抖音桥接崩了：', error && error.stack ? error.stack : error);
    process.exit(1);
  });
