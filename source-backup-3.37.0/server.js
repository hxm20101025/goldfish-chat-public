'use strict';

/**
 * 鲸鲸 HTTP 服务：
 *   网页聊天界面（SSE 流式）
 *   /api/*  设置、状态、记忆
 *   /webhook/{wechat|douyin}  给微信/抖音中转服务回调
 *
 * 用法：node server.js            启动
 *       node server.js --doctor   环境自检
 */
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { exec, execFile } = require('node:child_process');

const { loadConfig, ensureConfigFile, loadSettings, saveSettings, resolveRuntime, maskKey, projectRoot, PROVIDERS, isLocalUrl } = require('./src/config');
// 2026-12-07 P0：原子写（断电后配置被清零 + 非原子写的事故）
const safeFile = require('./src/safeFile');
const { createLogger } = require('./src/logger');
const { Store } = require('./src/memory');
const { DeepSeekClient, LlmError } = require('./src/llm');
const { Bot } = require('./src/bot');
const { createGateways, rotateInboundToken } = require('./src/adapters/gateway');
const persona = require('./src/persona');
const care = require('./src/care');
const routine = require('./src/routine');
const life = require('./src/life');
const voiceprint = require('./src/voiceprint');
const followup = require('./src/followup');
const share = require('./src/share');
const moments = require('./src/moments');
const friends = require('./src/friends');
const actions = require('./src/actions');
const websearch = require('./src/websearch');
const imagegen = require('./src/imagegen');
const controlLib = require('./src/control');
const { matchMaster, masterWarnings } = require('./src/master');
const personaStore = require('./src/personaStore');
const personaRefs = require('./src/personaRefs');
const personaScenes = require('./src/personaScenes');
const personaWardrobe = require('./src/personaWardrobe');
const genGallery = require('./src/genGallery');
const presets = require('./src/presets');
const profiler = require('./src/profiler');
const noteSync = require('./src/noteSync');
const { ProfileBook, RELATIONS, GAZES, GAZE_LABELS, EDGE_TYPES } = require('./src/profiles');
const profilesLib = require('./src/profiles');
const { MemoryCurve } = require('./src/ebbinghaus');
const { Accounts, DEFAULT_ID } = require('./src/accounts');
const links = require('./src/links');
const bilibili = require('./src/bilibili');
const vision = require('./src/vision');
// 2026-12-09 t7：看视频（视频理解）。惰性加载 —— 只有 /api/video/status 被访问时才 require，
// 平时不碰 ffmpeg 那条链（和 src/bot.js 里的 loadVideo() 同一个理由：冷启动别变慢）。
let videoMod = null;
function loadVideoLib() {
  if (!videoMod) videoMod = require('./src/video');
  return videoMod;
}
const { StickerStore, sniffImage } = require('./src/stickerStore');
const { normalizePolicy } = require('./src/stickerPolicy');
const tts = require('./src/tts');
const providers = require('./src/providers');
// 2026-12-07 t5 P0：动作失败返还（拍一拍/发朋友圈/加好友失败要真的告诉主人）
const actionNotices = require('./src/actionNotices');

const VERSION = require('./package.json').version;
const MAX_BODY = 2 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

/**
 * 2026-11-26 第二轮审计修复（R2-01）：全站没有压缩。
 *
 * 实测 /api/stickers 一次 2665067 字节，gzip 之后 256482 字节 —— 只有 9.6%。
 * 也就是说这台机器上 90% 的网络字节是白传的，/stickers 首屏 8.4 秒里有相当一部分
 * 花在这 2.6MB 上（本机回环还好，走局域网 / 手机连的时候就是实打实的慢）。
 *
 * 这里只压「值得压」的：JSON、HTML、JS、CSS。图片 / 字体不压（本来就压过了，
 * 再 gzip 一遍纯烧 CPU 还可能变大）。
 */
const GZIP_MIN_BYTES = 1024;
const GZIP_TYPES = /^(application\/json|text\/|application\/javascript|image\/svg\+xml)/i;

function wantsGzip(res) {
  return res && res._acceptsGzip === true;
}

/** 压缩后写出去；太小的直接原样写。返回是否压了。 */
function writeMaybeGzip(req, res, status, headers, body) {
  // HEAD 只要头，不写 body
  const isHead = req && req.method === 'HEAD';
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const type = String(headers['Content-Type'] || '');
  const canGzip = wantsGzip(res) && GZIP_TYPES.test(type) && buf.length >= GZIP_MIN_BYTES;
  if (!canGzip) {
    res.writeHead(status, { ...headers, 'Content-Length': buf.length });
    return res.end(isHead ? undefined : buf);
  }
  const gz = zlib.gzipSync(buf, { level: 6 });
  // 压完反而更大就别压（极小概率，短文本 + 头部开销）
  if (gz.length >= buf.length) {
    res.writeHead(status, { ...headers, 'Content-Length': buf.length });
    return res.end(isHead ? undefined : buf);
  }
  res.writeHead(status, {
    ...headers,
    'Content-Encoding': 'gzip',
    'Content-Length': gz.length,
    Vary: 'Accept-Encoding',
  });
  return res.end(isHead ? undefined : gz);
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  return writeMaybeGzip(res._req, res, status, headers, body);
}

function sendLocalFile(res, file, mime, maxAgeSec = 300) {
  try {
    const st = fs.statSync(file);
    res.writeHead(200, {
      'Content-Type': mime || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'private, max-age=' + Math.max(0, Number(maxAgeSec) || 0),
    });
    fs.createReadStream(file).pipe(res);
  } catch {
    json(res, 404, { ok: false, error: '文件不存在' });
  }
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体太大'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('JSON 格式错误'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sseInit(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (res.flushHeaders) res.flushHeaders();
}

function sseSend(res, obj) {
  if (res.writableEnded) return false;
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
  return true;
}

function sanitizeId(id) {
  return String(id || 'default').replace(/[^\w\-.:]/g, '').slice(0, 80) || 'default';
}

/* ------------------------------------------------------------------ */
/* 运行时组装                                                          */
/* ------------------------------------------------------------------ */

function createRuntime({ root = projectRoot(), env = process.env, loggerLevel } = {}) {
  ensureConfigFile(root);
  const config = loadConfig({ root, env });
  // 2026-12-10（交付前复查）：聊天里回「把视频放到 data\\videos 目录里」，
  // 但这个目录从来没有任何代码创建过 —— 用户按提示去放文件，发现目录根本不存在。
  // 这里在启动时把它建出来（幂等），让那句提示真的可执行。
  try {
    fs.mkdirSync(path.join(config.paths.dataDir, 'videos'), { recursive: true });
  } catch (err) {
    // 建不出来不该挡住启动；聊天里那条提示会退化成「发 B 站链接」
  }

  // 先按默认路径读一次（第一次启动时默认账号就是这套）；真正的账号人设下面再套
  personaStore.apply(config, personaStore.load(config));
  const logger = createLogger({ level: loggerLevel || config.log.level, file: config.paths.logFile });
  // 账号：注册表 + 当前账号的数据文件（默认账号用 data 根目录，老数据不用搬）
  const accounts = new Accounts({ file: config.paths.accountsFile, dir: config.paths.accountsDir, config, logger });
  accounts.applyPersona(accounts.active);
  const accountPaths = accounts.pathsFor(accounts.active);

  const store = new Store({ file: accountPaths.storeFile, limits: config.memory, logger });
  // 人物档案 + 遗忘曲线（每个账号各一套）
  const profileBook = new ProfileBook({ file: accountPaths.profilesFile, config: config.profile, logger, flavor: (accounts.get(accounts.active) || {}).flavor });
  const memoryCurve = new MemoryCurve({ file: accountPaths.memoryCurveFile, config: config.memoryCurve, logger });
  // 遗忘曲线归档时：store.json 里对应的旧笔记删掉（避免「嘴上忘了、小本本还留着」）；
  // 「小事」类记忆归档时，人物档案里也同步删掉这一条
  memoryCurve.onForget = (item) => {
    if (item && item.key && item.uid && item.text) store.removeNoteByText(item.key, item.uid, item.text);
    try { noteSync.onCurveForgetNote(profileBook, item); } catch { /* ignore */ }
  };
  try {
    if (memoryCurve.cfg.enabled) memoryCurve.importNotes(store);
  } catch (err) {
    logger.warn('旧笔记导入遗忘曲线失败：' + (err && err.message));
  }

  const llm = new DeepSeekClient({ config, logger });
  // 动作队列是懒建的（getActionQueue），Bot 只拿一个回调，避免构造顺序问题：
  // 主人在微信里说「拍一拍 <示例用户名>」，这里把活排进队列，桥接再去点微信。
  let runtimeRef = null;
  const enqueueAction = (kind, payload) => getActionQueue(runtimeRef).push(kind, payload);
  // 通知通道（视频没看成之类）：写 data/action-notices.json，桥接 /api/act/take 领走发送。
  // 2026-12-09 P1（verifier R2）：以前 Bot 把通知塞进动作队列，被 ACTION_KINDS 拒掉后静默吞掉。
  const notifyOwner = (text, dedupeKey) => queueNotice(runtimeRef, text, dedupeKey);
  // 2026-12-10 修复（评审 t15）：动作命令（拍一拍/发朋友圈/加好友）真正动手的是微信桥接。
  // 桥接没开的时候，队列没人消费，回复里那句「几秒内动手」是假承诺；失败通知也要靠桥接才送得到。
  const bridgeOnline = () => gatewayBridgeOnline(runtimeRef);
  // 2026-12-11「她常穿的衣服」：给微信命令用的真读写回调（不是假返还）
  const wardrobe = {
    list: () => (runtimeRef ? personaWardrobe.list(runtimeRef.config) : { current: '', items: [] }),
    set: (id) => (runtimeRef ? personaWardrobe.setCurrent(runtimeRef.config, id) : { ok: false, error: '没连上' }),
    resolve: (text) => {
      if (!runtimeRef) return null;
      const items = personaWardrobe.existing(runtimeRef.config);
      return personaWardrobe.matchIn(text, items);
    },
  };
  const bot = new Bot({ config, store, llm, logger, profileBook, memoryCurve, enqueueAction, notifyOwner, bridgeOnline, wardrobe });
  // 发照片：网关只管「要不要发」，真正画图在这里（要读参考照 + 配置 + 记配额）
  const renderImage = (opts) => generateChatImage(runtimeRef, opts);
  const gateways = createGateways({ config, bot, logger, renderImage });
  // 2026-11-27 修复（实测事故）：服务端首次启动会自己生成随机入站口令并写
  // data/secrets/gateway-<平台>.token，但**从来不把 inboundTokenRef 写回 config.json**。
  // 结果桥接脚本照 config 找引用永远读到空 → 退到 change-me-* 又被判弱口令跳过
  // → token 空 → 桥接每条消息都被 401「webhook token 校验失败」，人就不理人了。
  // 这里把「文件引用」落进 config.json（只写引用，不写明文口令）。
  persistInboundTokenRefs(config, gateways, logger);
  const runtime = {
    config, logger, store, llm, bot, gateways, profileBook, memoryCurve, accounts,
    startedAt: Date.now(), version: VERSION,
  };
  runtimeRef = runtime;
  watchConfigFile(runtime);
  return runtime;
}

/** 给某个账号建一套独立的 store / 人物档案 / 记忆曲线（不切换，只创建） */
function createAccountData(runtime, id) {
  const { config, logger, accounts } = runtime;
  const paths = accounts.pathsFor(id);
  const store = new Store({ file: paths.storeFile, limits: config.memory, logger });
  const profileBook = new ProfileBook({ file: paths.profilesFile, config: config.profile, logger, flavor: (accounts.get(id) || {}).flavor });
  const memoryCurve = new MemoryCurve({ file: paths.memoryCurveFile, config: config.memoryCurve, logger });
  memoryCurve.onForget = (item) => {
    if (item && item.key && item.uid && item.text) store.removeNoteByText(item.key, item.uid, item.text);
    try { noteSync.onCurveForgetNote(profileBook, item); } catch { /* ignore */ }
  };
  try {
    if (memoryCurve.cfg.enabled) memoryCurve.importNotes(store);
  } catch (err) {
    logger.warn('旧笔记导入遗忘曲线失败：' + (err && err.message));
  }
  return { store, profileBook, memoryCurve };
}

/**
 * 切换账号 = 换一个人：
 *   人设 / 聊天记录 / 人物档案 / 长期记忆 全部换成这个账号自己的。
 * 旧 store 延迟关闭，给正在生成的那条回复留时间写完，不会把回复串到新账号。
 */
function activateAccount(runtime, id, { initial = false } = {}) {
  const { config, logger, accounts } = runtime;
  const entry = accounts.get(id);
  if (!entry) throw new Error('没有这个账号');
  if (!initial && accounts.active === entry.id) return accounts.status();

  const old = {
    store: runtime.store,
    profileBook: runtime.profileBook,
    memoryCurve: runtime.memoryCurve,
    bot: runtime.bot,
  };

  // 先把当前账号最新的名字写回注册表（主人可能在调教台改过名）
  if (!initial && accounts.active && config.persona && config.persona.name) {
    accounts.rename(accounts.active, config.persona.name);
  }
  accounts.setActive(entry.id);
  accounts.applyPersona(entry.id);
  // 当前账号独立的表情包库目录：写入 config.paths，new Bot 时 libraryDir 会据此切换。
  // 目录不存在/为空时 libraryDir 会回退到全局 data/stickers，不影响老账号。
  if (!config.paths) config.paths = {};
  config.paths.stickerDir = accounts.pathsFor(entry.id).stickersDir;
  // 发送闸门（冷却/计数）状态也按账号独立：默认账号留在 data 根目录，其它账号放各自目录
  config.paths.stickerStateDir = entry.id === DEFAULT_ID
    ? (config.paths.dataDir || '')
    : accounts.pathsFor(entry.id).dir;

  const data = createAccountData(runtime, entry.id);
  runtime.store = data.store;
  runtime.profileBook = data.profileBook;
  runtime.memoryCurve = data.memoryCurve;
  // 新建一个 Bot：正在跑的那条回复还拿着旧 bot / 旧 store，不会写到新账号里
  const bot = new Bot({
    config,
    store: data.store,
    llm: runtime.llm,
    logger,
    profileBook: data.profileBook,
    memoryCurve: data.memoryCurve,
    enqueueAction: (kind, payload) => getActionQueue(runtime).push(kind, payload),
    notifyOwner: (text, dedupeKey) => queueNotice(runtime, text, dedupeKey),
    // 2026-12-10 修复（评审 t15）：切账号时新 Bot 也要拿到「桥接在不在」，
    // 否则切完账号动作命令又开始说假话（和主 Bot 保持同一条判据）。
    bridgeOnline: () => gatewayBridgeOnline(runtime),
    // 2026-12-11「她常穿的衣服」：切账号后新 Bot 同样要能读写衣服
    wardrobe: {
      list: () => personaWardrobe.list(runtime.config),
      set: (id) => personaWardrobe.setCurrent(runtime.config, id),
      resolve: (text) => personaWardrobe.matchIn(text, personaWardrobe.existing(runtime.config)),
    },
  });
  if (old.bot) bot.mockChunkDelayMs = old.bot.mockChunkDelayMs;
  bot.lastStickerNotes = [];
  runtime.bot = bot;
  for (const gw of runtime.gateways.values()) gw.bot = bot;

  if (!initial && old.store && old.store !== data.store) {
    // 立刻 flush 旧账号（否则刚记的东西还在 800ms 防抖里，切回来就没了）。
    // close() 只落盘、不封死对象；在途回复之后仍能继续 markDirty 再存一次。
    try { old.store.close(); } catch { /* ignore */ }
    try { old.profileBook && old.profileBook.close(); } catch { /* ignore */ }
    try { old.memoryCurve && old.memoryCurve.close(); } catch { /* ignore */ }
    // 再等 120 秒补一次：给切换瞬间还在生成的回复留写盘机会
    const timer = setTimeout(() => {
      try { old.store.close(); } catch { /* ignore */ }
      try { old.profileBook && old.profileBook.close(); } catch { /* ignore */ }
      try { old.memoryCurve && old.memoryCurve.close(); } catch { /* ignore */ }
    }, 120000);
    if (timer.unref) timer.unref();
  }
  logger.info(`[账号] 已切换到「${entry.name}」（${entry.id}）`);
  return accounts.status();
}

/**
 * 把新读到的配置合并进**原来那个 config 对象**。
 *
 * bot / llm / gateways 都是拿着 config 的引用构造的，只有原地改才不会出现
 *「配置文件改了、某些模块还拿着旧值」的半新半旧状态。
 */
function mergeConfigInPlace(target, src) {
  for (const [key, value] of Object.entries(src || {})) {
    if (key === 'paths' || key === 'env' || key === 'root' || key === 'configExists') continue;
    // 2026-12-07 P0：配置损坏诊断位要跟着合并进程走，否则 reload 之后
    // /api/status.degraded 会悄悄消失，红色横幅闪一下就没了。
    if (key === '__degraded') { target.__degraded = value || null; continue; }
    const cur = target[key];
    const both = isPlainObject(value) && isPlainObject(cur);
    if (both) mergeConfigInPlace(cur, value);
    else target[key] = value;
  }
  return target;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 合并新读到的配置 → 重放 persona.json → 重装定时任务。
 *
 * 2026-12-09 P0（verifier R1）：热重载会把磁盘 config.json 的 control 段整段盖回内存，
 * 而「不要跟谁聊天 / 谁都不理」是 personoStore 写进 persona.json 的。以前 apply 只在启动时
 * 跑一次（server.js:212），于是用户只要在网页上随手保存一个无关设置，拉黑名单就被静默冲掉、
 * 她又开始跟那个人说话，而 persona.json 里明明还写着。
 * 现在把「merge → 重放 persona」绑成一个动作，两个热重载入口（watchConfigFile / applyConfigPatch）
 * 都只能走这里，避免以后又漏一个。
 */
function applyMergedConfig(runtime) {
  mergeConfigInPlace(runtime.config, loadConfig({ root: runtime.config.root, env: runtime.config.env }));
  try {
    personaStore.apply(runtime.config, personaStore.load(runtime.config));
  } catch (err) {
    runtime.logger && runtime.logger.warn('配置重载后重放 persona.json 失败：' + (err && err.message));
  }
  installLife(runtime);
  return runtime.config;
}

/** 监听 config.json：手动改完存盘就生效，不用再重启服务。 */
function watchConfigFile(runtime) {
  const file = runtime.config.paths.configFile;
  let timer = null;
  try {
    const watcher = fs.watch(file, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        try {
          const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
          JSON.parse(raw); // 先确认是合法 JSON，写坏了就别覆盖内存里的好配置
          applyMergedConfig(runtime);
          if (runtime.llm && typeof runtime.llm.reload === 'function') runtime.llm.reload();
          runtime.logger.info('config.json 已重新加载（改动已生效，不用重启）');
        } catch (err) {
          runtime.logger.warn(`config.json 改了但没读成功，先按老配置跑：${err && err.message}`);
        }
      }, 250);
    });
    watcher.unref?.();
    runtime.configWatcher = watcher;
  } catch (err) {
    runtime.logger.warn(`监听 config.json 失败（手动改完记得重启服务）：${err && err.message}`);
  }
}

/* ------------------------------------------------------------------ */
/* 调试台：直接读写 config.json（改完立刻生效，不用重启）              */
/* ------------------------------------------------------------------ */

// 这些路径网页「⚙️ 设置」会写进 data/settings.json，而它的优先级高于 config.json
const SETTINGS_SHADOW = {
  provider: ['provider'],
  'deepseek.provider': ['provider'],
  'deepseek.apiKey': ['apiKey'],
  'deepseek.baseUrl': ['baseUrl'],
  'deepseek.model': ['model'],
  'deepseek.temperature': ['temperature'],
  'deepseek.mock': ['mock'],
  'persona.ownerName': ['userName'],
};

// 密钥类：网页只显示「已设置 / 没配」，留空提交表示「不改」
const SECRET_PATHS = new Set([
  'deepseek.apiKey',
  'vision.apiKey',
  'voice.apiKey',
  'tts.apiKey',
  'tts.customApiKey',
  'moments.imageApiKey',
  'image.apiKey',
  'gateway.wechat.inboundToken',
  'gateway.douyin.inboundToken',
  // 2026-12-02：旧弱口令只在校验窗口里用，绝不能回给网页（实测会原样泄露 change-me-*）
  'gateway.wechat.previousInboundToken',
  'gateway.douyin.previousInboundToken',
]);

/**
 * 只掩码、但允许「留空 = 清空」的字段（2026-11-26 审计修复）。
 *
 * admin.spell（魔咒口令）也是密钥 —— 拿到它就等于拿到管理员权限。
 * 以前 /api/config 原样返回明文（实测 7 个字符全露），而 /api/debug/state 已经
 * 改成只回「已设置」，两处口径不一致等于白掩码。
 *
 * 但它和 API Key 不同：调教台写着「留空 = 关闭」，用户是有正当理由清空它的。
 * 所以只放进掩码集合，不放进 SECRET_PATHS 的「留空不改」规则里。
 */
const MASK_ONLY_PATHS = new Set(['admin.spell']);

/**
 * 2026-12-06 复检修复（BUG-SET-03）：显式清除密钥的哨兵值。
 *
 * 原来 `image.clearKey=true` 会写 `image.apiKey = ''`，但 applyConfigPatch 的
 * 「密钥留空 = 不改」规则把它整个跳过了 —— 于是网页上点「清空 Key」返回 ok:true，
 * 读回来还是旧 Key（实测 edge_cases.json：设 sk-auditclear-123456 后「只清」「两样都清」
 * 都清不掉）。用这个不可能出现在真实 Key 里的哨兵区分「留空不改」和「明确要清」。
 */
const CLEAR_SECRET = '\u0001__CLEAR_SECRET__\u0001';

function getByPath(obj, dotted) {
  let cur = obj;
  for (const part of String(dotted).split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function setByPath(obj, dotted, value) {
  const parts = String(dotted).split('.').filter(Boolean);
  if (!parts.length) throw new Error('空的字段名');
  for (const p of parts) {
    if (p.startsWith('_') || p === '__proto__' || p === 'constructor' || p === 'prototype') {
      throw new Error('不允许改这个字段：' + dotted);
    }
  }
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!isPlainObject(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}

/** 按现有配置的类型把网页送来的值转成正确类型（数字/开关/数组/JSON） */
function coerceValue(config, dotted, value) {
  const cur = getByPath(config, dotted);
  if (typeof cur === 'number') {
    const n = typeof value === 'number' ? value : Number(String(value == null ? '' : value).trim());
    if (!Number.isFinite(n)) throw new Error('「' + dotted + '」要填数字');
    return n;
  }
  if (typeof cur === 'boolean') return value === true || value === 'true' || value === 1 || value === '1';
  if (Array.isArray(cur)) {
    if (Array.isArray(value)) return value.map((x) => String(x).trim()).filter(Boolean);
    return String(value == null ? '' : value).split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
  }
  if (isPlainObject(cur)) {
    if (isPlainObject(value)) return value;
    try {
      return JSON.parse(String(value));
    } catch {
      throw new Error('「' + dotted + '」要填合法的 JSON');
    }
  }
  if (value === null || value === undefined) return '';
  return String(value);
}

/** 给网页看的配置：去掉内部字段，密钥留空但告诉它「配没配」 */
function publicConfig(config) {
  const internal = new Set(['env', 'paths', 'root', 'configExists']);
  const out = JSON.parse(JSON.stringify(config, (k, v) => (internal.has(k) ? undefined : v)));
  const secrets = {};
  for (const path of SECRET_PATHS) {
    // 2026-11-26 复查修复（R3 C50）：只看 config.json 不够 —— 真正生效的 Key 可能
    // 藏在 data/settings.json（网页设置页写进去的，优先级更高）或环境变量里。
    // 以前那种情况网页显示「还没配」，用户以为丢了。
    const fromCfg = Boolean(String(getByPath(config, path) || '').trim());
    const fromSettings = Boolean(settingsHasValue(config, path));
    const fromEnv = Boolean(envValueFor(config, path));
    secrets[path] = fromCfg || fromSettings || fromEnv;
    try { setByPath(out, path, ''); } catch { /* 没有这段就算了 */ }
  }
  // 只掩码的字段（如 admin.spell）：不回明文，但要告诉前端「配了没 + 多长」
  for (const path of MASK_ONLY_PATHS) {
    const v = getByPath(config, path);
    const set = Boolean(v && String(v).trim());
    secrets[path] = set;
    try { setByPath(out, path, set ? '已设置' : ''); } catch { /* 没有这段就算了 */ }
  }
  // 2026-11-26 复查修复（R3 G08）：把「哪些字段其实被 settings.json / 环境变量盖住了」
  // 一并告诉网页。以前这些影子配置完全看不见 —— 在调试台把 model 从 A 改到 B，
  // 存进 config.json 了，但 settings.json 里那条优先级更高，实际行为一点没变，
  // 用户只会觉得「改了没用」。
  const shadows = {};
  try {
    const saved = (config.paths && config.paths.settingsFile && fs.existsSync(config.paths.settingsFile))
      ? JSON.parse(fs.readFileSync(config.paths.settingsFile, 'utf8').replace(/^\uFEFF/, '') || '{}')
      : null;
    if (saved && typeof saved === 'object') {
      for (const [path, keys] of Object.entries(SETTINGS_SHADOW)) {
        const hit = (keys || []).filter((k) => Object.prototype.hasOwnProperty.call(saved, k) && String(saved[k] || '') !== '');
        if (hit.length) shadows[path] = { by: 'settings', keys: hit };
      }
    }
  } catch { /* settings.json 坏了就不提示 */ }
  const envShadow = {
    'deepseek.model': 'DEEPSEEK_MODEL',
    'deepseek.baseUrl': 'DEEPSEEK_BASE_URL',
    provider: 'LLM_PROVIDER',
    'server.port': 'PORT',
    'server.host': 'HOST',
  };
  for (const [path, envName] of Object.entries(envShadow)) {
    if (config.env && config.env[envName]) shadows[path] = { by: 'env', keys: [envName] };
  }
  // 2026-11-27：密钥来源可解释。只回来源和掩码，不回明文。
  const secretInfo = {};
  for (const [dotted, info] of Object.entries(config._secretSources || {})) {
    secretInfo[dotted] = {
      source: String(info.source || 'none'),
      masked: String(info.masked || ''),
      present: Boolean(info.present),
      ...(info.missingRef ? { missingRef: String(info.missingRef) } : {}),
    };
  }
  return { config: out, secrets, shadows, secretInfo };
}

/** settings.json 里有没有这一项（它优先级比 config.json 高） */
function settingsHasValue(config, dotted) {
  const keys = SETTINGS_SHADOW[dotted];
  if (!keys || !keys.length) return false;
  try {
    const file = config.paths.settingsFile;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') || '{}');
    return keys.some((k) => Object.prototype.hasOwnProperty.call(saved, k) && String(saved[k] || '') !== '');
  } catch {
    return false;
  }
}

/** 这个密钥是不是来自环境变量（--doctor / 启动时注入的那种） */
function envValueFor(config, dotted) {
  const map = {
    'deepseek.apiKey': 'DEEPSEEK_API_KEY',
    'vision.apiKey': 'VISION_API_KEY',
    'voice.apiKey': 'VOICE_API_KEY',
    'tts.apiKey': 'TTS_API_KEY',
    'tts.customApiKey': 'TTS_CUSTOM_API_KEY',
    'moments.imageApiKey': 'MOMENTS_IMAGE_API_KEY',
    'image.apiKey': 'IMAGE_API_KEY',
    'gateway.wechat.inboundToken': 'GATEWAY_WECHAT_TOKEN',
    'gateway.douyin.inboundToken': 'GATEWAY_DOUYIN_TOKEN',
  };
  const name = map[dotted];
  return name && config.env ? String(config.env[name] || '') : '';
}

/** 把 settings.json 里会「盖住」刚改的字段清掉，否则网页上改了 config.json 却不生效 */
function clearSettingsShadow(runtime, paths) {
  const file = runtime.config.paths.settingsFile;
  let cur;
  try {
    cur = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || {};
  } catch {
    return [];
  }
  const cleared = [];
  for (const path of paths) {
    for (const key of SETTINGS_SHADOW[path] || []) {
      if (Object.prototype.hasOwnProperty.call(cur, key)) {
        delete cur[key];
        cleared.push('settings.' + key);
      }
    }
    if (path.startsWith('group.')) {
      const gk = path.slice('group.'.length);
      if (isPlainObject(cur.group) && Object.prototype.hasOwnProperty.call(cur.group, gk)) {
        delete cur.group[gk];
        cleared.push('settings.group.' + gk);
        if (!Object.keys(cur.group).length) delete cur.group;
      }
    }
  }
  if (cleared.length) {
    try { safeFile.writeJsonAtomic(file, cur, { backup: true }); } catch { /* 写不了就算了 */ }
  }
  return cleared;
}

/**
 * config.json 里改了这些字段之后，要把 data/persona.json 里同名的「快照」删掉。
 *
 * 启动顺序是 loadConfig() → personaStore.apply(存档)，所以 persona.json 里的值
 * 永远盖住 config.json。以前调试台改 persona.age=18，重启后又变回 5 —— 就是这么来的。
 */
const PERSONA_SHADOW = {
  'persona.name': 'name',
  'persona.job': 'job',
  'persona.appearance': 'appearance',
  'persona.personality': 'personality',
  'persona.background': 'background',
  'persona.age': 'age',
  'persona.customPrompt': 'customPrompt',
  'persona.ownerCall': 'ownerCall',
  'persona.masterRelation': 'masterRelation',
  'persona.aliases': 'aliases',
  'persona.emojiLevel': 'emoji',
  'persona.stylePreset': 'preset',
  'persona.styleText': 'text',
  'persona.emotions': 'emotions',
  'persona.masterRoast': 'masterRoast',
  'persona.proactive': 'proactive',
  'persona.opinions': 'opinions',
  'group.freeChat': 'freeChat',
  'group.mutedGroups': 'mutedGroups',
  'links.enabled': 'links',
  'chat.privateMaxChars': 'privateMaxChars',
  'chat.groupMaxChars': 'groupMaxChars',
  'chat.historyTurns': 'historyTurns',
  'chat.groupHistoryTurns': 'groupHistoryTurns',
};

/** 清掉 persona.json 里会盖住刚改字段的旧快照 */
function clearPersonaShadow(runtime, paths) {
  const file = runtime.config.paths.personaFile
    || path.join(runtime.config.paths.dataDir, 'persona.json');
  let cur;
  try {
    cur = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || {};
  } catch {
    return [];
  }
  const cleared = [];
  for (const dotted of paths) {
    const key = PERSONA_SHADOW[dotted];
    if (key && Object.prototype.hasOwnProperty.call(cur, key)) {
      delete cur[key];
      cleared.push('persona.' + key);
    }
  }
  if (cleared.length) {
    try { safeFile.writeJsonAtomic(file, cur, { backup: true }); } catch { /* 写不了就算了 */ }
  }
  return cleared;
}

/** 把网页提交的 { "persona.name": "新名字" } 写进 config.json 并立刻生效 */
function applyConfigPatch(runtime, patch) {
  if (!isPlainObject(patch)) throw new Error('patch 要是 { 字段名: 新值 } 这样的对象');
  const file = runtime.config.paths.configFile;
  // 2026-12-07 P0：以前这里是
  //     try { raw = JSON.parse(readFile) } catch { raw = {} }
  // 读失败（断电后文件全是 0x00）就等于「读到一个空配置」，接着把 raw 整份覆写回磁盘，
  // 于是用户点一次「保存」就把整个 config.json 变成 21951 字节的残缺文件 —— 原始配置彻底没了。
  // 现在读失败一律拒绝写入，并尝试从 .bak / example 自愈；绝不用空对象覆盖用户数据。
  const read = safeFile.readJsonStrict(file);
  let raw = null;
  if (!read.error && read.value && typeof read.value === 'object') {
    raw = read.value;
  } else if (read.exists) {
    const bak = safeFile.readJsonStrict(file + '.bak');
    if (bak.exists && !bak.error && bak.value && typeof bak.value === 'object') {
      raw = bak.value;
      runtime.logger && runtime.logger.warn('config.json 读取失败，已改用 config.json.bak 作为写入底稿：' + (read.error && read.error.message));
    }
  } else {
    raw = {}; // 文件还不存在 = 首次保存，从空对象开始没问题
  }
  if (!raw) {
    throw new Error('config.json 读取失败（' + (read.error ? read.error.message : '内容不是对象') +
      '），为防止把已有配置覆盖成空文件，这次保存已拒绝。请先修好配置文件（可从 config.json.bak 恢复）。');
  }
  const changed = [];
  for (const [dotted, value] of Object.entries(patch)) {
    const path = String(dotted || '').trim();
    if (!path) continue;
    // 密钥留空 = 不改（网页上看不到已存的 Key，不能一保存就把它清了）
    // 显式清除走 CLEAR_SECRET 哨兵：见 image.clearKey 的处理。
    if (SECRET_PATHS.has(path) && (value === '' || value === null || value === undefined)) continue;
    if (SECRET_PATHS.has(path) && value === CLEAR_SECRET) {
      setByPath(raw, path, '');
      changed.push(path);
      continue;
    }
    setByPath(raw, path, coerceValue(runtime.config, path, value));
    changed.push(path);
  }
  if (!changed.length) return { changed, cleared: [] };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 原子写：tmp + fsync + rename（断电也不会留下「长度对、内容全 0」的文件）
  safeFile.writeJsonAtomic(file, raw, { backup: true, trailingNewline: true });
  const cleared = clearSettingsShadow(runtime, changed);
  // persona.json 是第二层「影子配置」，它会在启动时把 config.json 盖回去。
  // 注意顺序：clearPersonaShadow 先把这次改的字段从 persona 里摘掉（否则重放会盖回来），
  // 再 applyMergedConfig 统一 merge + 重放，别处（watchConfigFile）也走同一条路。
  for (const extra of clearPersonaShadow(runtime, changed)) cleared.push(extra);
  applyMergedConfig(runtime);
  if (runtime.llm && typeof runtime.llm.reload === 'function') runtime.llm.reload();
  runtime.logger.info(`调试台保存了设置：${changed.join('、')}${cleared.length ? `（同时清了 ${cleared.join('、')}，让改动真的生效）` : ''}`);
  return { changed, cleared };
}

/**
 * 把网关自动生成的入站口令文件引用写回 config.json（只写引用，不写明文）。
 *
 * 为什么必须写：`createGateways()` 里的 `ensureInboundToken()` 会在 config 里没有
 * inboundTokenRef / inboundToken 时，生成一个随机口令写进 data/secrets/gateway-<平台>.token。
 * 但生成完只改了内存里的 options，config.json 里那一项还是 change-me-*。
 * 桥接脚本（examples/wechatauto_bridge.py）是按 config 的 inboundTokenRef 去找口令文件的，
 * 找不到就退到 inboundToken，发现是 change-me-* 又主动跳过 —— 于是桥接手里的 token 是空，
 * 每条入站消息都被服务端 401「webhook token 校验失败」，表现就是「她不理人了」。
 *
 * 这里补上最后一环：生成过的就把 `gateway.<平台>.inboundTokenRef = "file:<绝对路径>"`
 * 落进 config.json，并用缓存的原始 JSON 写盘（保留注释外的全部字段、不碰其它项）。
 */
function persistInboundTokenRefs(config, gateways, logger = null) {
  try {
    const file = config.paths && config.paths.configFile;
    if (!file) return [];
    // createGateways() 返回的是 Map<platform, Gateway>，不是普通对象 —— 两种都支持
    const entries = gateways instanceof Map
      ? Array.from(gateways.entries())
      : Object.entries(gateways || {});
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || {};
    } catch {
      return [];
    }
    const changed = [];
    for (const [platform, gateway] of entries) {
      const opt = (gateway && gateway.options) || {};
      const tokenFile = String(opt.inboundTokenFile || '').trim();
      if (!tokenFile) continue;                       // 没用文件口令（env / config 明文），不用写
      if (!opt.inboundToken || !String(opt.inboundToken).trim()) continue;
      const want = 'file:' + tokenFile;
      raw.gateway = raw.gateway || {};
      raw.gateway[platform] = raw.gateway[platform] || {};
      const cur = String(raw.gateway[platform].inboundTokenRef || '').trim();
      if (cur === want) continue;
      raw.gateway[platform].inboundTokenRef = want;
      // 明文旧口令留着只会让桥接读到 change-me-* 干扰判断，一并清掉（值仍在 token 文件里）
      if (/^change-me/i.test(String(raw.gateway[platform].inboundToken || '').trim())) {
        raw.gateway[platform].inboundToken = '';
      }
      changed.push('gateway.' + platform + '.inboundTokenRef');
    }
    if (!changed.length) return [];
    safeFile.writeJsonAtomic(file, raw, { backup: true, trailingNewline: true });
    // 内存里的 config 也同步，避免调试台又把它盖回去
    for (const [platform, gateway] of entries) {
      const opt = (gateway && gateway.options) || {};
      if (!opt.inboundTokenFile) continue;
      config.gateway = config.gateway || {};
      config.gateway[platform] = config.gateway[platform] || {};
      config.gateway[platform].inboundTokenRef = 'file:' + opt.inboundTokenFile;
      if (/^change-me/i.test(String(config.gateway[platform].inboundToken || '').trim())) {
        config.gateway[platform].inboundToken = '';
      }
    }
    logger && logger.info(`已把入站口令文件引用写回 config.json：${changed.join('、')}（桥接脚本重启后即可读到）`);
    return changed;
  } catch (err) {
    logger && logger.warn('写入 inboundTokenRef 失败（桥接可能读不到口令）：' + (err && err.message));
    return [];
  }
}

function statusPayload(runtime) {  const { config, llm, bot, gateways } = runtime;
  const rt = resolveRuntime(config);
  return {
    ok: true,
    // 2026-12-07 P0：配置文件损坏（断电清零）后的诊断位。以前这种情况完全看不出来：
    // ok:true、一切正常，只是她不认主人、只会回套话。网页据此显示红色横幅。
    degraded: config.__degraded || null,
    name: config.persona.name,
    version: runtime.version,
    node: process.version,
    uptimeSec: Math.round((Date.now() - runtime.startedAt) / 1000),
    mock: llm.isMock,
    provider: llm.provider,
    providerLabel: llm.providerLabel,
    needsKey: llm.needsKey,
    model: llm.model,
    baseUrl: llm.baseUrl,
    keyMasked: maskKey(rt.apiKey),
    keySource: rt.apiKeySource || 'none',
    secretInfo: Object.fromEntries(Object.entries(config._secretSources || {}).map(([k, v]) => [k, {
      source: String(v.source || 'none'), masked: String(v.masked || ''), present: Boolean(v.present),
      ...(v.missingRef ? { missingRef: String(v.missingRef) } : {}),
    }])),
    hasKey: Boolean(rt.apiKey),
    temperature: llm.temperature,
    memory: storeSummary(runtime),
    profiles: runtime.profileBook ? runtime.profileBook.summary() : null,
    memoryCurve: runtime.memoryCurve ? runtime.memoryCurve.stats() : null,
    // 当前账号：聊天记录 / 人物档案 / 长期记忆都是这个账号自己的
    account: runtime.accounts ? runtime.accounts.status() : null,
    group: {
      requireAt: config.group.requireAt,
      freeChat: config.group.freeChat,
      freeChatChance: config.group.freeChatChance,
      cooldownSec: config.group.cooldownSec,
      maxRepliesPerHour: config.group.maxRepliesPerHour,
    },
    // 2026-11-27：生图 Key 来源一眼可见（只有掩码，不回明文）
    image: (() => {
      try {
        const t = imagegen.imageTargetOf(config);
        return {
          provider: t.provider,
          model: t.model || 'default',
          keySource: t.keySource,
          keyMasked: t.keyMasked,
          hasKey: Boolean(t.apiKey),
        };
      } catch { return { provider: 'unknown', model: '', keySource: 'none', keyMasked: '', hasKey: false }; }
    })(),
    gateways: [...gateways.values()].map((g) => {
      const st = g.status();
      // 2026-12-10：每个平台只带自己的启动错误，别把微信的报错挂到抖音那一行。
      // 2026-12-12：桥接已经重新连上（心跳在线）时，那条旧错误自动降级成历史，不再报警。
      st.lastError = bridgeLastError(st.platform, Boolean(st.bridge && st.bridge.online));
      return st;
    }),
    webhookPaths: [...gateways.keys()].map((p) => `/webhook/${p}`),
    // 2026-11-26 第二轮审计修复（R2-03）：把「还在用无凭证回环」的次数暴露出来。
    // 第一轮给 checkBridgeAuth 加了计数器，但只在内存里加、没有任何地方读它 ——
    // 等于加了个没人看的仪表盘。运维想确认「桥接是不是已经全带 token 了、能不能开严格模式」，
    // 唯一能看的就是这个数字：它停了（不再增长）就说明旧桥接已经换掉了。
    bridge: {
      strictMode: Boolean((config.server || {}).strictBridgeAuth === true),
      compatHits: Number(runtime.bridgeAuthCompatHits) || 0,
      // 2026-12-10 队长修复（P0）：桥接进程起不来时的**真实原因**。
      // 以前桥接被守护用 CreateNoWindow 拉起，stdout/stderr 全丢，用户只能看到
      // 「桥接离线」，不知道为什么（实测微信没登录时 17 分钟重拉 10 次）。
      // 现在桥接端把退出原因写进 data/bridge-last-error.json，这里原样透出。
      // 2026-12-12：只要还有任意一个平台的桥接在线，这条就不是「现在的故障」。
      lastError: bridgeLastError(undefined, [...gateways.values()].some((g) => {
        const gs = g.status();
        return Boolean(gs.bridge && gs.bridge.online);
      })),
    },
  };
}

function storeSummary(runtime) {
  const s = runtime.store.summary();
  return { sessions: s.sessions, messages: s.messages, notes: s.notes, totalMessages: s.totalMessages, totalReplies: s.totalReplies };
}

/* ---------------- 主动分享：从群聊热点找视频 ---------------- */

async function shareForChat(runtime, chatId) {
  // chatId 是桥接传来的裸 id：群是 xxx@chatroom，私聊是 wxid_xxx。
  // 以前不管哪种都拼成 wechat:g:，私聊就会去读一个不存在的「群会话」，
  // 话题词永远提取不到（每次都退回「随便」）。这里按类型拼。
  const isGroupChat = /@chatroom$/i.test(String(chatId || ''));
  const key = chatId ? `wechat:${isGroupChat ? 'g' : 'u'}:${chatId}` : '';
  let texts = [];
  if (key) {
    try {
      texts = runtime.store
        .messages(key, 30)
        .filter((m) => m.role === 'user' && m.text)
        .map((m) => String(m.text).slice(0, 120));
    } catch {
      texts = [];
    }
  }

  // 定位这个人：chatId 可能是 wechat:u:<id> / wechat:g:<id> / 裸 id，都试一遍
  const person = (() => {
    if (!runtime.profileBook || !chatId) return null;
    const raw = String(chatId);
    const bare = raw.replace(/^wechat:[ug]:/, '');
    return (
      runtime.profileBook.find({ platform: 'wechat', uid: bare }) ||
      runtime.profileBook.find({ platform: 'wechat', uid: raw }) ||
      null
    );
  })();

  // 好感度 / 信任值决定：该不该发、什么语气
  const policy = share.sharePolicyFor(person);
  const tone = policy.tone;

  // 挑分享形式：kinds 里随机一个；群聊自动排除 care（见 share.pickKind）
  const shareCfg = share.normalizeShare(runtime.config);
  const kind = share.pickKind(shareCfg.kinds, { group: isGroupChat });

  let topic = '';
  if (texts.length >= 3) {
    try {
      const out = await runtime.llm.complete({
        system: '你只输出 1 个适合去视频网站搜的中文话题词，不超过 8 个字，不要解释、不要标点。',
        turns: [{ role: 'user', content: texts.slice(-20).join('\n').slice(0, 1500) }],
      });
      topic = String(out).replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').slice(0, 12);
    } catch {
      topic = '';
    }
  }

  const result = {
    ok: true,
    kind,
    group: isGroupChat,
    tone,
    policy,
    topic,
    video: null,
    comment: '',
    text: '',
    should: policy.should,
    affinity: person ? person.affinity : null,
    trust: person ? person.trust : null,
  };

  // 硬性规则「不回TA消息」：不主动发、不分享、不打扰
  if (person && person.noReply) {
    result.should = false;
    result.reason = 'person_no_reply';
    return result;
  }

  // 「经常在线时段」：这个点 TA 明显一般不在线，就先别分享（桥接会换目标/过会儿再试）
  const onlineHours = person ? profilesLib.onlineHoursText(person) : '';
  result.onlineHours = onlineHours;
  const lookOnline = !(runtime.profileBook && runtime.profileBook.cfg && runtime.profileBook.cfg.onlineHours === false);
  if (lookOnline && person && onlineHours && profilesLib.isOnlineNow(person, Date.now()) === false) {
    result.should = false;
    result.reason = 'offline_hours';
    return result;
  }

  // 好感太低 → 不主动打扰，直接返回
  if (!policy.should) {
    return result;
  }

  // 视频形式：从 bilibili 挑
  if (kind === 'video') {
    let video = topic ? await bilibili.pickByKeyword(runtime.config, topic) : null;
    if (!video) video = await bilibili.pickVideo(runtime.config);
    result.video = video;
    if (!video) return result;
    const comments = await bilibili.fetchComments(video.bvid, 5);
    result.comments = comments.slice(0, 3);
    let comment = '';
    try {
      const sys =
        '你叫鲸鲸，爱刷视频的女生。看完这个视频，用第一人称说一句自己的感悟或吐槽（跟自己的生活、心情有关），10~20 字；不要复述标题、不要解释、不要提 AI/模型/token/提示词。' +
        (policy.closeness ? `你心里跟对方的关系：${policy.closeness}，按这个亲疏拿捏语气。` : '');
      const user = `话题：${topic || '随便'}\n标题：${video.title}\n评论：${comments.slice(0, 3).join(' / ')}`;
      comment = String(await runtime.llm.complete({ system: sys, turns: [{ role: 'user', content: user }] }))
        .trim()
        .slice(0, 60);
    } catch {
      comment = '';
    }
    result.comment = comment || share.pickTemplate('text');
    return result;
  }

  // 非视频形式（文案 / 关心 / 表情）：有 Key 用模型写，没 Key 用模板
  if (runtime.llm.isMock) {
    result.text = share.pickTemplate(kind === 'care' ? 'care' : 'text');
    result.mock = true;
    return result;
  }
  try {
    const personaCfg = runtime.config.persona || {};
    const { system, user } = share.buildSharePrompt({
      persona: personaCfg,
      kind,
      tone,
      affinity: person ? person.affinity : null,
      trust: person ? person.trust : null,
      closeness: policy.closeness,
      item: {},
      topic,
    });
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }] });
    result.text = share.cleanShareText(raw) || share.pickTemplate(kind === 'care' ? 'care' : 'text');
    result.mock = false;
  } catch (err) {
    runtime.logger.warn('生成分享文案失败，用模板：' + (err && err.message));
    result.text = share.pickTemplate(kind === 'care' ? 'care' : 'text');
    result.mock = true;
  }
  // 「表情」这种分享形式要真的发一张表情包：以前只返回一句文案，桥接也只发文字，
  // 设置里选「表情」实际和「文案」没区别。
  if (kind === 'sticker') {
    try {
      const lib = runtime.bot && runtime.bot.stickers;
      const pol = (runtime.config.sticker && runtime.config.sticker.policy) || {};
      const picked = lib && lib.pickForRelation({
        person,
        isGroup: isGroupChat,
        masterRelation: (runtime.config.persona && runtime.config.persona.masterRelation) || '',
        blockIntimateInGroup: pol.groupBlockIntimate !== false,
        trustTolerance: runtime.config.sticker && runtime.config.sticker.trustTolerance,
      });
      if (picked && picked.file) result.sticker = { file: picked.file, tag: picked.tag || '' };
    } catch (err) {
      runtime.logger.warn('挑分享表情失败（这条只发文案）：' + (err && err.message));
    }
  }
  return result;
}

/**
 * 主动搭话的内容：问她一句「在干啥 / 累不累」。
 * 演示模式（没 Key）直接用内置台词，省得等模型；有 Key 就带着最近聊天生成，避免每次同一句。
 */
async function careForChat(runtime, chatId) {
  const personaCfg = runtime.config.persona || {};
  const hour = new Date().getHours();
  // 主动搭话只找一对一：群聊里没有「关心某个人」这回事，服务端也拿不到群成员，
  // 硬发就成了一群人被同一句话打扰（2026-11-20 真发到过 49573521571@chatroom）。
  // 桥接已经跳过 @chatroom，这里再挡一道：接口直连、老版本桥接都不会误发。
  if (String(chatId || '').endsWith('@chatroom')) {
    return { ok: false, text: '', reason: 'group_chat', hour };
  }
  let recent = [];
  if (chatId) {
    // 会话 key 可能是私聊（wechat:u:<id>）也可能是群（wechat:g:<id>），两边都试
    for (const key of [`wechat:u:${chatId}`, `wechat:g:${chatId}`, chatId]) {
      try {
        const msgs = runtime.store.messages(key, 12) || [];
        if (msgs.length) {
          recent = msgs
            .filter((m) => m && m.text)
            .map((m) => `${m.role === 'user' ? '对方' : (personaCfg.name || '我')}：${String(m.text).slice(0, 60)}`);
          break;
        }
      } catch {
        recent = [];
      }
    }
  }
  // 定位这个人：好感度 / 信任值决定关心话的亲昵程度
  const person = (() => {
    if (!runtime.profileBook || !chatId) return null;
    const raw = String(chatId);
    const bare = raw.replace(/^wechat:[ug]:/, '');
    return (
      runtime.profileBook.find({ platform: 'wechat', uid: bare }) ||
      runtime.profileBook.find({ platform: 'wechat', uid: raw }) ||
      null
    );
  })();
  // 称呼要按「这次找的是谁」来定，不能一律叫「主人」：
  // 以前 name 直接取 persona.ownerName，主动搭话找到普通好友（甚至群）时
  // 也会来一句「主人，在干啥呢」—— 对方根本不是主人。
  // 规则收在 care.careAddressName 里（纯函数，tests/care.test.js 有覆盖）。
  const name = care.careAddressName(person, personaCfg);
  // 硬性规则「不回TA消息」：也不主动去搭话
  if (person && person.noReply) {
    return { ok: false, text: '', reason: 'person_no_reply', hour };
  }
  // 「经常在线时段」：这个点 TA 明显一般不在线，就先别发（桥接会换下一个目标/过会儿再试）
  const onlineHours = person ? profilesLib.onlineHoursText(person) : '';
  const lookOnline = !(runtime.profileBook && runtime.profileBook.cfg && runtime.profileBook.cfg.onlineHours === false);
  if (lookOnline && person && onlineHours && profilesLib.isOnlineNow(person, Date.now()) === false) {
    return { ok: false, text: '', reason: 'offline_hours', hour, onlineHours };
  }
  // 「TA最近在忙」：搭话可以围绕这个地点聊（过了有效期就不带，别一直围着旧地点）
  const activity = person ? profilesLib.activityText(person, Date.now()) : null;
  // 好感够了却还不知道 TA 长什么样 → 允许这次搭话顺手问一句（问过就隔几周再提）
  const askLook = person ? profilesLib.shouldAskLook(person, Date.now()) : false;
  // 演示模式：没有模型也能试通链路（该不该发的判断在上面已经做完了）
  if (runtime.llm.isMock) {
    return { ok: true, text: care.pickTemplate(), mock: true, hour, onlineHours };
  }
  try {
    const { system, user } = care.buildCarePrompt({
      persona: personaCfg,
      recent,
      name,
      hour,
      affinity: person ? person.affinity : null,
      trust: person ? person.trust : null,
      onlineHours,
      activity,
      askLook,
      // 她自己这会儿在干嘛：主动消息要跟作息对得上（上课 / 上班 / 在睡）
      selfState: (() => {
        try {
          const st = routine.stateAt(runtime.config, new Date());
          return st && st.activity ? { activity: st.activity, busy: st.busy, hard: st.hard } : null;
        } catch { return null; }
      })(),
    });
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }] });
    const text = care.cleanCareText(raw) || care.pickTemplate();
    // 真问了才记一笔，免得下一轮又问一遍（没问到就什么都不做，下次还能问）
    if (askLook && person && /长(得|成)?(什么样|什么样子|咋样|啥样|怎样的)/.test(text)) {
      try {
        runtime.profileBook.upsert({ id: person.id, lookAskedAt: Date.now() });
      } catch (err) {
        runtime.logger.warn('记录「问长相」失败：' + (err && err.message));
      }
    }
    return { ok: true, text, mock: false, hour, onlineHours, affinity: person ? person.affinity : null, trust: person ? person.trust : null };
  } catch (err) {
    runtime.logger.warn('搭话模型失败，用内置台词：' + (err && err.message));
    return { ok: true, text: care.pickTemplate(), mock: true, fallback: true, hour };
  }
}

/* ---------------- 追问（刚聊热、对方没声了） ---------------- */

/**
 * 追问的状态：今天追了几次、每个会话上次追是什么时候。
 * 放 data/followup-state.json，桥接重启也不会把「今天已经追过几次」忘掉。
 */
function followupStateFile(runtime) {
  const dir = (runtime.config.paths && runtime.config.paths.dataDir) || '';
  return dir ? path.join(dir, 'followup-state.json') : '';
}

function loadFollowupState(runtime) {
  const file = followupStateFile(runtime);
  const today = followup.dayKeyOf(Date.now());
  let raw = null;
  if (file) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || null;
    } catch { raw = null; }
  }
  if (!raw || raw.day !== today) return { day: today, count: 0, perChat: {} };
  return { day: today, count: Number(raw.count) || 0, perChat: raw.perChat || {} };
}

function saveFollowupState(runtime, state) {
  const file = followupStateFile(runtime);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    safeFile.writeJsonAtomic(file, state, { backup: true });
  } catch (err) {
    runtime.logger && runtime.logger.warn('保存追问状态失败：' + (err && err.message));
  }
}

/**
 * 扫一遍所有私聊会话，挑出「她问了一句、对方还没回」的那种。
 * 只用内存里的 store（桥接自己知道谁在聊），不读微信数据库。
 */
function followupDueList(runtime) {
  const cfg = followup.normalizeFollowup(runtime.config);
  if (!cfg.enabled) return { ok: true, due: [], cfg, reason: 'disabled' };
  const state = loadFollowupState(runtime);
  const sessions = [];
  try {
    for (const [key, sess] of runtime.store.sessions) {
      if (!sess || !Array.isArray(sess.messages) || !sess.messages.length) continue;
      // 群聊不追：群里没人接话太正常
      if (!String(key).includes(':u:')) continue;
      // 太老的会话不用看，省得每次都全量扫
      if (Number(sess.lastActiveAt) && Date.now() - Number(sess.lastActiveAt) > 6 * 3600 * 1000) continue;
      sessions.push({ key, chat: String(sess.chatId || '').replace(/^wechat:u:/, ''), messages: sess.messages.slice(-8) });
    }
  } catch (err) {
    runtime.logger && runtime.logger.warn('扫追问会话失败：' + (err && err.message));
  }
  const due = followup.pickDue(cfg, sessions, { now: Date.now(), state }).map((s) => ({
    key: s.key,
    chat: s.chat,
    chain: s.chain,
    idleMinutes: s.idleMinutes,
  }));
  return { ok: true, cfg, due, count: due.length };
}

/** 真正生成那句追问（接着刚才的话头，不另开话题） */
async function followupForChat(runtime, chatKey) {
  const key = String(chatKey || '');
  if (!key) return { ok: false, text: '', reason: 'no_chat' };
  const sess = runtime.store.sessions.get(key);
  if (!sess || !Array.isArray(sess.messages) || !sess.messages.length) {
    return { ok: false, text: '', reason: 'no_messages' };
  }
  const person = findWechatPerson(runtime, key);
  if (person && person.noReply) return { ok: false, text: '', reason: 'person_no_reply' };
  const personaCfg = runtime.config.persona || {};
  const name = person ? person.name : String(personaCfg.ownerName || '主人');
  const msgs = sess.messages.slice(-8);
  const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
  const recent = msgs
    .filter((m) => m && m.text)
    .slice(-5)
    .map((m) => `${m.role === 'user' ? '对方' : (personaCfg.name || '我')}：${String(m.text).slice(0, 60)}`);
  const chain = followup.tailChain(msgs.map((m) => ({ role: m.role })));
  // 热聊判定用整段最近记录，别用截断后的 8 条：几秒一条的快话要看前后间隔。
  const heat = followup.conversationHeat(
    (sess.messages || []).slice(-40).map((m) => ({ role: m.role, ts: Number(m.ts) || 0 })),
    followup.normalizeFollowup(runtime.config.followup || {})
  );
  // 她自己这会儿在干什么：追问不能跟作息打架（在上课的人不会说「我刚睡醒」）。
  let selfActivity = '';
  try {
    selfActivity = routine.stateAt(runtime.config, new Date()).activity || '';
  } catch { /* 作息算不出来就算了，不影响追问 */ }
  if (runtime.llm.isMock) {
    return { ok: true, text: '你还在忙吗，我刚才问你的那个', mock: true };
  }
  try {
    const { system, user } = followup.buildFollowupPrompt({
      persona: personaCfg,
      name,
      hour: new Date().getHours(),
      lastText: lastAssistant ? lastAssistant.text : '',
      recent,
      chain,
      affinity: person ? person.affinity : null,
      trust: person ? person.trust : null,
      hot: Boolean(heat && heat.hot),
      activity: selfActivity,
    });
    const raw = await runtime.llm.complete({ system, turns: [{ role: 'user', content: user }] });
    const text = followup.cleanFollowupText(raw) || '你还在忙吗，我刚才问你的那个';
    return { ok: true, text, mock: false };
  } catch (err) {
    runtime.logger.warn('生成追问失败：' + (err && err.message));
    return { ok: false, text: '', reason: 'llm_error' };
  }
}

/* ---------------- 生日祝福 ---------------- */

/** 定位「这个人」：chatId 可能是 wechat:u:<id> / wechat:g:<id> / 裸 id，都试一遍 */
function findWechatPerson(runtime, chatId) {
  if (!runtime.profileBook || !chatId) return null;
  const raw = String(chatId);
  const bare = raw.replace(/^wechat:[ug]:/, '');
  return (
    runtime.profileBook.find({ platform: 'wechat', uid: bare }) ||
    runtime.profileBook.find({ platform: 'wechat', uid: raw }) ||
    null
  );
}

/* ---------------- 发朋友圈 ---------------- */

/**
 * 朋友圈的每日状态（今天发了几条、上次什么时候发的）。
 * 跟 followup-state 一个套路，放 data/moments-state.json，桥接重启也不会忘。
 */
function momentsStateFile(runtime) {
  const dir = (runtime.config.paths && runtime.config.paths.dataDir) || '';
  return dir ? path.join(dir, 'moments-state.json') : '';
}

function loadMomentsState(runtime, now = Date.now()) {
  const file = momentsStateFile(runtime);
  let raw = null;
  if (file) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || null;
    } catch {
      raw = null;
    }
  }
  return moments.normalizeState(raw, now);
}

function saveMomentsState(runtime, state) {
  const file = momentsStateFile(runtime);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    safeFile.writeJsonAtomic(file, state, { backup: true });
  } catch (err) {
    runtime.logger && runtime.logger.warn('保存朋友圈状态失败：' + (err && err.message));
  }
}

/** 她这个点在干什么（拿「她的一天」里的当前段落，给 life 形式的文案当素材） */
function currentLifeNote(runtime) {
  const plan = runtime.lifePlan;
  if (!plan) return '';
  const now = new Date();
  const weekend = now.getDay() === 0 || now.getDay() === 6;
  const segs = weekend ? plan.weekend : plan.weekday;
  if (!Array.isArray(segs) || !segs.length) return '';
  const minutes = now.getHours() * 60 + now.getMinutes();
  for (const seg of segs) {
    if (!seg || typeof seg !== 'object') continue;
    const from = Number(seg.from);
    const to = Number(seg.to);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    if (minutes >= from && minutes < to) return String(seg.text || '').slice(0, 60);
  }
  return '';
}

/**
 * 把最近这些天的经历和聊过的话整理成一段素材，给朋友圈「有感而发」用。
 *
 * 素材来源有两块，都从 runtime.store 里取（不用碰微信）：
 *   1) 消息汇总 digest —— 谁说了什么、在哪个群，最能体现「聊过的话」
 *   2) 会话本身 —— 取每个会话最后几条，补上 digest 里被截掉的部分
 *
 * 只取必要的信息，不带 key / uid 之类的东西，纯文本喂给模型。
 *
 * @param {object} runtime
 * @param {number} days 回看几天
 * @returns {string} 一段多行文本（可能为空）
 */
function recentExperience(runtime, days = 7) {
  const span = Math.max(1, Math.min(60, Number(days) || 7));
  const since = Date.now() - span * 24 * 60 * 60 * 1000;
  const lines = [];
  const seenChat = new Map();

  // 1) 消息汇总：她 / 别人说过的话，按时间排
  try {
    const items = runtime.store.listDigest(since) || [];
    let lastLabel = '';
    for (const it of items.slice(-120)) {
      const text = String((it && it.text) || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      // 太长的句子只留前 80 字，避免把整段长文都塞进去
      const clipped = text.length > 80 ? text.slice(0, 80) + '…' : text;
      const who = String((it && it.sender) || '').trim();
      const chat = String((it && it.chat) || '').trim();
      const group = (it && it.chatType) === 'group';
      // 群名常常是一长串成员名（「张培轩、程天乐、…」），全写进去会把素材撑满，
      // 而且连着几条同一个群会反复重复同一串名字 —— 截短，并且连续同群只写一次。
      const chatShort = chat ? (chat.length > 10 ? chat.slice(0, 10) + '…' : chat) : '';
      const label = group && chatShort ? `${chatShort}·${who || '某人'}` : (who || '某人');
      const prefix = label === lastLabel ? '' : `${label}：`;
      lines.push(prefix + clipped);
      lastLabel = label;
      if (chat) seenChat.set(chat, (seenChat.get(chat) || 0) + 1);
    }
  } catch (err) {
    runtime.logger.warn('整理朋友圈素材时读消息汇总失败：' + (err && err.message));
  }

  if (!lines.length) return '';

  // 2) 她自己的状态：最近跟谁聊得多，也算「这阵子的事」
  let chatNote = '';
  try {
    const top = [...seenChat.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (top.length) {
      chatNote = '最近聊得比较多的人：' + top.map(([c]) => c).join('、');
    }
  } catch {
    chatNote = '';
  }

  // 2026-11-28：朋友圈改用 deepseek-reasoner 做「理解性编辑」，把这一类素材放宽到全量 ——
  // 以前只留最后 60 条 / 2200 字，一周里很多有味道的细节在进模型前就被丢掉了。
  // 上限放到 8000 字（和 buildMomentsPrompt 的 memory 上限对齐），条数放到 300。
  let body = lines.slice(-300).join('\n');
  if (body.length > 7800) body = body.slice(body.length - 7800);
  return chatNote ? `${chatNote}\n${body}` : body;
}

/**
 * 把人物档案压成一段「她心里对身边人的了解」，给朋友圈的理解性编辑用。
 * 只取有意义的人（关系不是陌生人、或有称呼/看法/小事），按关系亲疏排序，
 * 每人只给关系、称呼、一句看法和最近几件小事 —— 不把好感度/信任值这些数字写进去。
 *
 * @param {object} runtime
 * @returns {string} 一段多行文本（可能为空）
 */
function recentProfilesDigest(runtime) {
  const book = runtime && runtime.profileBook;
  if (!book || typeof book.list !== 'function') return '';
  try {
    const people = book.list() || [];
    const lines = [];
    for (const p of people) {
      if (!p) continue;
      const rel = String(p.relationLabel || p.relation || '').trim();
      const name = String(p.name || p.nickname || '').trim();
      if (!name) continue;
      const bits = [];
      if (rel && rel !== '陌生人') bits.push(`关系：${rel}`);
      if (p.address) bits.push(`叫 TA「${p.address}」`);
      if (p.opinion) bits.push(`你对 TA 的看法：${String(p.opinion).slice(0, 60)}`);
      const notes = (Array.isArray(p.notes) ? p.notes : [])
        .map((n) => String(n || '').replace(/^【(大事|小事|玩笑)】/, '').trim())
        .filter(Boolean)
        .slice(-4);
      if (notes.length) bits.push(`最近记得：${notes.join('、').slice(0, 120)}`);
      // 纯陌生人又没有任何内容：跳过，别让一堆路人占满素材
      if (!bits.length) continue;
      lines.push(`- ${name}：${bits.join('；')}`);
      if (lines.length >= 12) break;
    }
    return lines.join('\n');
  } catch (err) {
    (runtime && runtime.logger) && runtime.logger.warn('整理人物档案给朋友圈用失败：' + (err && err.message));
    return '';
  }
}

/**
 * 查「这个人是谁」—— 回朋友圈评论时用。
 *
 * 一句「那我呢」是回不出内容的：得知道这人跟她什么关系、平时叫什么、
 * 最近聊过什么。档案里找得到就带上，找不到也不能挂（很多评论的人
 * 根本没建档，比如只在朋友圈冒过一次泡的）。
 *
 * @param {object} runtime
 * @param {object} comment  {username, nickname}
 * @returns {{relation?:string, tagline?:string, opinion?:string, nicknames?:string[], recents?:string}|null}
 */
function momentReplyAbout(runtime, comment = {}) {
  try {
    const book = runtime.profileBook;
    if (!book || typeof book.find !== 'function') return null;
    const uid = String(comment.username || '').trim();
    const name = String(comment.nickname || '').trim();
    if (!uid && !name) return null;
    let person = null;
    try {
      person = book.find({ platform: 'wechat', uid, name }) || null;
    } catch {
      person = null;
    }
    if (!person && uid) {
      try { person = book.find({ uid }) || null; } catch { person = null; }
    }
    if (!person) return null;

    const out = {};
    if (person.relation) out.relation = String(person.relation);
    if (person.tagline) out.tagline = String(person.tagline);
    if (person.opinion) out.opinion = String(person.opinion);
    const nicks = []
      .concat(Array.isArray(person.nicknames) ? person.nicknames : [])
      .concat(person.address ? [person.address] : [])
      .filter(Boolean);
    if (nicks.length) out.nicknames = nicks.slice(0, 4);

    // 最近跟 TA 聊到的事：从会话记忆里捞最近几条
    try {
      const key = uid ? `wechat:u:${uid}` : '';
      const rec = key && runtime.store ? runtime.store.messages(key, 6) : [];
      const lines = (rec || [])
        .filter((m) => m && m.text)
        .map((m) => `${m.role === 'assistant' ? '你' : 'TA'}：${String(m.text).slice(0, 60)}`);
      if (lines.length) out.recents = lines.slice(-5).join(' / ');
    } catch { /* 没有记忆就算了 */ }

    return Object.keys(out).length ? out : null;
  } catch (err) {
    if (runtime.logger) runtime.logger.warn('查评论者档案失败（不影响回复）：' + (err && err.message));
    return null;
  }
}

/**
 * 给一条朋友圈配张图：按正文去搜，下载到 data/moments-img/。
 *
 * 只做「有就配上、没有就算了」—— 搜不到图绝不能让这条朋友圈发不出去。
 * 关键词从正文里挑：先试整句，再退到几个关键词，最后试通用词。
 *
 * @param {object} runtime
 * @param {string} text 朋友圈正文
 * @returns {Promise<{ok:boolean, file?:string, bytes?:number, url?:string, query?:string, error?:string}>}
 */
async function findMomentImage(runtime, text, kind = '', sourceOverride = '') {
  const dir = path.join((runtime.config.paths && runtime.config.paths.dataDir) || '.', 'moments-img');
  const cfg = moments.normalizeMoments(runtime.config);
  // 网页上临时选「只搜图 / 只画图」时，用这一条覆盖设置里的默认值
  const src = ['ai', 'search', 'auto'].includes(String(sourceOverride || '').trim())
    ? String(sourceOverride).trim()
    : cfg.imageSource;

  // 1) 先让她「画」一张自己的图 —— 配图最好也是她本人，搜图经常驴唇不对马嘴
  if (src !== 'search') {
    try {
      const imgCfg = runtime.config.image || {};
      const sched = scheduleNow(runtime);
      const schedLine = sched
        ? `【硬性场景规则】现在是${sched.clock}（${imagegen.timeOfDayLighting(sched.hour).label}，${imagegen.timeOfDayLighting(sched.hour).light}）；按她的作息，此刻她正在「${sched.text}」，配图的时间、地点、光线必须符合这条。`
        : '';
      const tgt = momentImageTarget(runtime);
      const drawn = await imagegen.generateImage({
        apiKey: tgt.apiKey,
        baseUrl: tgt.baseUrl,
        provider: tgt.provider,
        model: t2iModelOf(runtime, tgt),
        dir,
        text: schedLine + String(text || ''),
        kind: String(kind || ''),
        // 朋友圈配图也吃前缀/后缀词（和聊天里发她自己的照片同一套画风）
        promptPrefix: String(imgCfg.promptPrefix || ''),
        promptSuffix: String(imgCfg.promptSuffix || ''),
        appearance: String((runtime.config.persona || {}).appearance || ''),
      });
      logImageTarget(runtime, tgt, { ok: Boolean(drawn && drawn.ok), error: drawn && drawn.error });
      if (drawn.ok) {
        try {
          genGallery.record(runtime.config, {
            file: drawn.file,
            copy: true,   // 朋友圈配图在 data/moments-img，拷一份进档案库
            scene: String(text || ''),
            stage: imagegen.stageOf(String(text || '')),
            provider: 'dashscope',
            source: 'moments',
          });
        } catch { /* 档案失败不影响配图 */ }
        runtime.logger.info(`朋友圈配图：AI 画了一张（${path.basename(drawn.file)}，${drawn.bytes} 字节）`);
        return {
          ok: true, file: drawn.file, source: 'ai',
          prompt: drawn.prompt, actualPrompt: drawn.actualPrompt,
        };
      }
      runtime.logger.warn('AI 画图没成，改成上网搜一张：' + (drawn.error || ''));
      if (src === 'ai') {
        // 用户明确只要 AI 画的，那就别退到搜图，如实说没画出来
        return { ok: false, error: drawn.error || 'AI 没画出图来' };
      }
    } catch (err) {
      runtime.logger.warn('AI 画图抛错，改成上网搜一张：' + String((err && err.message) || err));
      if (src === 'ai') return { ok: false, error: String((err && err.message) || err) };
    }
  }

  // 2) 退路：上网搜一张（原来的逻辑，关键词只取短片段）
  const body = String(text || '').replace(/\s+/g, '');
  const queries = [];
  const bare = body.replace(/[，。！？、；：,.!?;:"'“”‘’（）()《》…—]/g, '').trim();
  if (bare) {
    if (bare.length >= 4) queries.push(bare.slice(0, 6));
    if (bare.length >= 10) queries.push(bare.slice(0, 10));
    if (bare.length >= 12) queries.push(bare.slice(-8));
    if (bare.length <= 12) queries.push(bare);
  }
  queries.push('生活 随手拍 风景');
  const seen = new Set();
  let lastErr = '';
  for (const q of queries) {
    const qq = String(q || '').trim();
    if (!qq || seen.has(qq)) continue;
    seen.add(qq);
    try {
      const got = await websearch.fetchOneImage(qq, dir, { limit: 10, tries: 3 });
      if (got.ok) return { ...got, source: 'search', query: qq };
      lastErr = got.error || '';
    } catch (err) {
      lastErr = String((err && err.message) || err);
    }
  }
  return { ok: false, error: lastErr || '没找到合适的图' };
}

/**
 * 画画用哪个 Key / 走哪个 baseUrl。
 * 2026-11-26 复查修复（R3 B24）：这里原本自己抄了一份回退链，漏了 image.apiKey 这一档，
 * 和 src/imagegen.js 的 imageKeyOf() 说法不一致 —— 只在「图片模型」填了 Key 的人，
 * 朋友圈配图/网页换图会报「没有配 Key」。现在统一问 imageTargetOf，只留一份规则。
 */
function momentImageTarget(runtime) {
  try {
    return imagegen.imageTargetOf(runtime.config);
  } catch {
    return { apiKey: '', baseUrl: '' };
  }
}

/** 只要 Key 的地方（旧调用点）继续用这个 */
function momentImageKey(runtime) {
  return momentImageTarget(runtime).apiKey;
}

/**
 * 朋友圈配图 / 网页换图该用哪个「文生图」模型（2026-12-06 能力中心统一）。
 *
 * 以前这里取的是 `moments.imageModel`（朋友圈自己的一份），和能力中心里
 * `image.model` 是两套 —— 用户在能力中心把画图换成方舟，朋友圈配图还在拿
 * 万相的模型名去打方舟接口，必失败。现在只认一处：image.model，空了就用
 * 这家自己的默认款（方舟 / OpenAI / 万相各自的默认不同）。
 */
function t2iModelOf(runtime, tgt) {
  const t = tgt || momentImageTarget(runtime);
  const img = (runtime.config && runtime.config.image) || {};
  const explicit = String(img.model || '').trim();
  if (explicit) return explicit;
  if (String(t.provider || '').toLowerCase() === 'openai') return t.model || imagegen.DEFAULT_OPENAI_MODEL;
  if (String(t.provider || '').toLowerCase() === 'ark') return t.model || imagegen.DEFAULT_ARK_MODEL;
  return imagegen.DEFAULT_MODEL;
}

/** 2026-11-27：每次画图都记录 provider/model/keySource/maskedKey，绝不打印明文。 */
function logImageTarget(runtime, tgt, { ok = false, error = '' } = {}) {
  try {
    runtime.logger.info(
      `[image] provider=${tgt.provider || 'dashscope'} model=${tgt.model || 'default'} ` +
      `keySource=${tgt.keySource || 'none'} keyMasked=${tgt.keyMasked || ''} result=${ok ? 'ok' : 'fail'}` +
      (error ? ` error=${String(error).slice(0, 160)}` : '')
    );
  } catch { /* 日志失败不影响出图 */ }
}

/* ---------------- 她自己的照片：聊天里发 / 主人点单 ---------------- */

/** 生成的图存这里（和参考照分开：一个是输入，一个是产物） */
function chatImageDir(runtime) {
  const dataDir = (runtime.config.paths && runtime.config.paths.dataDir) || path.join(projectRoot(), 'data');
  return path.join(dataDir, 'persona', 'generated');
}

function imageStateFile(runtime) {
  const dataDir = (runtime.config.paths && runtime.config.paths.dataDir) || path.join(projectRoot(), 'data');
  return path.join(dataDir, 'image-state.json');
}

/** 人物头像存这里（2026-11-29）：data/profiles-avatars/<安全文件名> */
function profileAvatarDir(runtime) {
  const dataDir = (runtime.config.paths && runtime.config.paths.dataDir) || path.join(projectRoot(), 'data');
  return path.join(dataDir, 'profiles-avatars');
}

function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function loadImageState(runtime) {
  try {
    const raw = fs.readFileSync(imageStateFile(runtime), 'utf8').replace(/^\uFEFF/, '');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function saveImageState(runtime, st) {
  try {
    fs.mkdirSync(path.dirname(imageStateFile(runtime)), { recursive: true });
    safeFile.writeJsonAtomic(imageStateFile(runtime), st, { backup: true });
  } catch { /* 记不上就算了，不能因为记账失败不发图 */ }
}

/**
 * 「她的一天」当前时段（生成图硬性匹配时间/场景用）。
 * 按 today 是工作日还是周末选对应时间线；now 可注入（测试用）。
 */
// data/life.json 的 mtime 缓存：文件一变就自动重载，内存里的旧计划不会盖住新日程
let _lifePlanFresh = { mtimeMs: -1, plan: null };

function freshLifePlan(runtime) {
  try {
    const file = lifeFileOf(runtime.config);
    const st = fs.statSync(file);
    if (st.mtimeMs !== _lifePlanFresh.mtimeMs) {
      const plan = life.load(file);
      _lifePlanFresh = { mtimeMs: st.mtimeMs, plan };
      if (plan && Array.isArray(plan.weekday) && plan.weekday.length) {
        runtime.lifePlan = plan;
        installLife(runtime);
      }
    }
  } catch { /* 文件暂时读不到就用内存里的 */ }
  return runtime.lifePlan;
}

function scheduleNow(runtime, now = new Date()) {
  try {
    const plan = freshLifePlan(runtime);
    if (!plan) return null;
    const wd = Array.isArray(plan.weekday) ? plan.weekday : [];
    const we = Array.isArray(plan.weekend) && plan.weekend.length ? plan.weekend : wd;
    if (!wd.length) return null;
    const day = now.getDay();
    const list = (day === 0 || day === 6) ? we : wd;
    const m = now.getHours() * 60 + now.getMinutes();
    const seg = list.find((x) => m >= Number(x.from) && m < Number(x.to)) || list[list.length - 1];
    return {
      text: String((seg && seg.text) || ''),
      busy: Boolean(seg && seg.busy),
      hour: now.getHours(),
      minute: now.getMinutes(),
      clock: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
    };
  } catch {
    return null;
  }
}

/** 今天还能不能画：每日上限 + 冷却。返回 {ok, state, reason, waitMinutes} */
function imageQuota(runtime) {
  const cfg = runtime.config.image || {};
  const st = loadImageState(runtime);
  const today = todayLocal();
  if (st.day !== today) {
    st.day = today;
    st.count = 0;
  }
  const max = Math.max(0, Number(cfg.maxPerDay) || 0);
  if (max > 0 && Number(st.count || 0) >= max) {
    return { ok: false, state: st, reason: 'day_cap', error: `今天已经画了 ${max} 张，明天再说` };
  }
  const cool = Math.max(0, Number(cfg.cooldownMinutes) || 0);
  const last = Number(st.lastTs || 0);
  if (cool > 0 && last && Date.now() - last < cool * 60000) {
    const wait = Math.ceil((cool * 60000 - (Date.now() - last)) / 60000);
    return { ok: false, state: st, reason: 'cooldown', error: `刚画过，还要等 ${wait} 分钟` };
  }
  return { ok: true, state: st };
}

/**
 * 画一张「她的生活照」。
 *
 * 限流是硬要求：一次生成要 5~30 秒、按张计费，模型在聊天里手滑连写两个标记
 * 不能真的连画两张。所以「先记账再画」——失败也算一次，宁可少画，不能重复烧钱。
 */
/**
 * 2026-12-11「她常穿的衣服」：这一条画图该穿哪套？
 * 优先级：用户原话点名（「穿那件毛衣」）> 人设页设的「今天穿这套」> 不强制（用人物参考图默认衣服）。
 * @returns {{text:string, file:string, id:string}} text=给提示词的描述，file=参考图绝对路径（可空），id=衣服名
 */
function resolveOutfit(runtime, promptText = '') {
  const empty = { text: '', file: '', id: '' };
  try {
    const items = personaWardrobe.existing(runtime.config);
    if (!items.length) return empty;
    // ① 用户原话点名
    let hit = personaWardrobe.matchIn(String(promptText || ''), items);
    // ② 没点名就用「今天穿这套」
    if (!hit) hit = items.find((x) => x.current) || null;
    if (!hit) return empty;
    return {
      text: personaWardrobe.outfitTextOf(hit),
      file: hit.file || '',
      id: hit.id || hit.name || '',
    };
  } catch { return empty; }
}

async function generateChatImage(runtime, { prompt = '', noRef = false, forceRef = false, chatId = '', shotKind = '', errand = false, outfitId = '' } = {}) {
  const scene = String(prompt || '').trim();
  if (!scene) return { ok: false, error: '没有画面描述' };
  const cfg = runtime.config.image || {};
  if (cfg.enabled === false) return { ok: false, error: '她发照片的功能关着' };

  // 2026-12-11「她常穿的衣服」：解析本条要穿哪套（原话点名优先，其次「今天穿这套」）
  // outfitId 由微信命令显式带来时（「换上XX再画」）优先按 id 精确取。
  let outfit = { text: '', file: '', id: '' };
  if (outfitId) {
    try {
      const items = personaWardrobe.existing(runtime.config);
      // 先精确 id/name，再按「毛衣」这类标签/别名认（「穿毛衣画一张」的「毛衣」可能是 tag）
      let hit = items.find((x) => x.id === outfitId || x.name === outfitId);
      if (!hit) hit = personaWardrobe.matchIn(String(outfitId), items);
      if (hit) outfit = { text: personaWardrobe.outfitTextOf(hit), file: hit.file || '', id: hit.id };
    } catch { /* 取不到就退回原话解析 */ }
  }
  if (!outfit.id) outfit = resolveOutfit(runtime, scene);

  const quota = imageQuota(runtime);
  if (!quota.ok) {
    runtime.logger && runtime.logger.info(`照片：这次不画（${quota.error}）`);
    return { ok: false, error: quota.error, reason: quota.reason };
  }
  const st = quota.state;
  st.lastTs = Date.now();
  st.attempts = Number(st.attempts || 0) + 1;
  saveImageState(runtime, st);

  const t0 = Date.now();
  let out;
  try {
    out = await imagegen.generatePortrait({
      config: runtime.config,
      scene,
      noRef: Boolean(noRef),
      forceRef: Boolean(forceRef),
      // 拍摄感（自拍 / 第一人称 / 普通）：bot 侧判好的，别在这里再猜一次
      shotKind: String(shotKind || ''),
      // 主人当场差遣（「去楼下小卖部买包泡面」→「拍张照片」）：作息要让位
      errand: Boolean(errand),
      // 时间/场景硬规则：按「她的一天」当前时段匹配（用户要求，2026-11-21）
      scheduleNow: scheduleNow(runtime),
      // 2026-12-11「她常穿的衣服」：本条要穿的服装（文字 + 参考图）
      outfit: outfit.text,
      outfitFile: outfit.file,
      dir: chatImageDir(runtime),
      // wan2.5-i2i-preview 生成约 60~90 秒；桥接 webhook 超时已放宽到 150 秒，
      // 这里留 120 秒给图生图，够用且有富余。
      timeoutMs: 120000,
    });
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  logImageTarget(runtime, momentImageTarget(runtime), { ok: Boolean(out && out.ok), error: out && out.error });
  if (out && out.ok) {
    st.count = Number(st.count || 0) + 1;
    saveImageState(runtime, st);
    // 档案库：所有生成的图都永久保留 + 打场景标签（表情位可按情绪选用）
    try {
      genGallery.record(runtime.config, {
        file: out.file,
        scene: out.sceneUsed || scene,
        stage: out.stage || '',
        provider: out.provider || '',
        source: 'chat',
        chatId,
      });
    } catch { /* 记不上档案不影响发送 */ }
    // 2026-12-11「她常穿的衣服」：把本条用的衣服带出去（给网页/桥接核对「真穿了没」）
    if (outfit.id) out.outfit = outfit.id;
    runtime.logger && runtime.logger.info(
      `照片：画好了（${path.basename(out.file)}，${Math.round((Date.now() - t0) / 1000)}s，` +
      `${out.provider || '?'}${out.refs ? `，参考图 ${out.refs} 张` : '，无参考图'}` +
      `${outfit.id ? `，衣服「${outfit.id}」` : ''}）`
    );
  } else {
    runtime.logger && runtime.logger.warn('照片没画成：' + String((out && out.error) || '未知原因'));
  }
  return out;
}

/**
 * 读「好友朋友圈」缓存（data/moments-cache.json，桥接 read-moments 动作写入）。
 *
 * 为什么要这个：2026-11-22 检查报告 P3-14 —— 以前写朋友圈文案只喂 store.json
 * 的聊天摘要，完全不知道朋友圈首页上别人在发什么，容易写出跟当下气氛无关的话。
 *
 * @param {object} runtime
 * @param {{limit?:number, maxAgeMs?:number}} [opts]
 * @returns {Array<{nickname:string, text:string, createTime:number}>} 空数组表示没有可用缓存
 */
function recentFriendsMoments(runtime, { limit = 6, maxAgeMs = 6 * 60 * 60 * 1000 } = {}) {
  const dir = (runtime.config.paths && runtime.config.paths.dataDir) || '.';
  const file = path.join(dir, 'moments-cache.json');
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return []; }
  if (!raw || !Array.isArray(raw.items) || !raw.items.length) return [];
  // 缓存太旧就别用：朋友圈半天前的内容拿来给文案当语境，反而会写出过时的话
  if (Number(raw.ts) && Date.now() - Number(raw.ts) > maxAgeMs) return [];
  const out = [];
  for (const it of raw.items) {
    if (!it) continue;
    const text = String(it.text || it.content || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;   // 只有图没有字的那种，对写文案没帮助
    out.push({
      nickname: String(it.nickname || it.name || it.author || '').trim(),
      text,
      createTime: Number(it.createTime || it.ts || 0),
    });
    if (out.length >= Math.max(1, Math.min(20, Number(limit) || 6))) break;
  }
  return out;
}

/**
 * 2026-12-13（用户新需求 2 + lead NR-06）：为「朋友圈」造一个 provider-aware 的内存客户端。
 *
 * 以前只改模型名（complete({model})），provider / Key / baseUrl 仍然是聊天那套 ——
 * 选了别家就静默打错接口，失败回退后还把「想要的模型名」当实际用的报给用户（谎报）。
 * 现在仿照 llm.probe() 的做法：Object.create(runtime.llm) + resolveRuntime(内存 patch)，
 * 不落盘、不改全局；Key 走 providers 的共享 Key 池。
 *
 * @returns {{client,model,provider,baseUrl,requestedModel,dedicated}|null}
 *          null = 没有专用配置，直接沿用聊天客户端
 */
function momentsClientFor(runtime, cfg) {
  const config = runtime.config;
  const chatRt = runtime.llm.runtime || resolveRuntime(config);
  const mc = config.moments || {};
  const requestedModel = String(mc.model || '').trim();          // 空 = 跟随聊天模型
  const dedicatedProvider = String(mc.provider || '').trim();
  const hasDedicated = Boolean(dedicatedProvider || requestedModel || String(mc.baseUrl || '').trim());

  const provider = dedicatedProvider
    ? providers.normalizeProviderId(dedicatedProvider)
    : chatRt.provider;
  // 选了别家但没填地址时，用那家的官方地址（绝不用聊天的地址，否则会把这家的 Key 打到别家）
  const officialBase = (providers.CAPABILITIES.moments.baseUrls || {})[provider] || '';
  const defaultBase = dedicatedProvider ? officialBase : chatRt.baseUrl;
  const baseUrl = String(mc.baseUrl || '').trim() || defaultBase;
  const model = requestedModel || chatRt.model;

  // 同源保护：给已知服务商填了非官方地址时，不把 Key 池里的 Key 发过去（和 llm.probe 同源规则一致）。
  // custom 服务商没有官方地址，用户自定义地址 + 自己那把 custom Key 是正常用法，放行。
  if (dedicatedProvider && provider !== 'custom' && officialBase && baseUrl) {
    let sameOrigin = false;
    try { sameOrigin = new URL(officialBase).origin === new URL(baseUrl).origin; } catch { sameOrigin = false; }
    if (!sameOrigin) {
      runtime.logger.warn(`朋友圈拒绝把「${provider}」的存档 Key 发到非官方地址 ${baseUrl}，改用聊天默认模型`);
      return null;
    }
  }

  if (!hasDedicated) return null;
  const key = providers.resolveProviderKey(config, provider, {
    legacy: providers.legacyCandidates(config, 'moments'),
  });
  const patch = { provider, baseUrl, model };
  if (key.value) patch.apiKey = key.value;
  const client = Object.create(runtime.llm);
  const rt = resolveRuntime(config, patch);
  client.provider = rt.provider;
  client.providerLabel = rt.providerLabel;
  client.apiKey = rt.apiKey;
  client.model = rt.model;
  client.baseUrl = rt.baseUrl;
  client.temperature = 0;
  client.mock = rt.mock;
  client.needsKey = rt.needsKey;
  return { client, model: rt.model, provider: rt.provider, baseUrl: rt.baseUrl, requestedModel, dedicated: true };
}

/**
 * 生成一条朋友圈正文。
 * 有 Key 就让模型按人设写；没 Key / 模型挂了就用内置模板，绝不因为没网就发不出去。
 */
async function composeMoment(runtime, { kind = '', topic = '' } = {}) {
  const cfg = moments.normalizeMoments(runtime.config);
  const personaCfg = runtime.config.persona || {};
  const k = moments.MOMENT_KINDS.includes(kind)
    ? kind
    : cfg.kinds[Math.floor(Math.random() * cfg.kinds.length)] || 'text';
  const fallback = moments.pickTemplate(k);
  if (!cfg.useModel) {
    return { ok: true, text: fallback, kind: k, mock: true, requestedModel: String((runtime.config.moments || {}).model || ''), model: '', fallback: false };
  }
  const lifeNote = k === 'life' ? currentLifeNote(runtime) : '';
  // 「有感而发」：把这几天聊过的话、经历过的事捞出来当素材（现在是全量，给 reasoner 读懂）
  const memory = cfg.useSummary ? recentExperience(runtime, cfg.summaryDays) : '';
  // 2026-11-28：人物档案 —— 理解性编辑的关键，读懂「这几天跟谁打了什么交道」
  const profiles = cfg.useProfiles ? recentProfilesDigest(runtime) : '';
  // 好友朋友圈当语境（P3-14）：只当参考，不让模型复述
  let friendsMoments = [];
  try { friendsMoments = recentFriendsMoments(runtime, { limit: 6 }); } catch { friendsMoments = []; }

  const dedicated = momentsClientFor(runtime, cfg);
  const requestedModel = dedicated ? dedicated.requestedModel : String((runtime.config.moments || {}).model || '');
  // 没有任何可用模型（聊天是 mock，且朋友圈专用客户端也是 mock / 没配）→ 用内置模板
  if (runtime.llm.isMock && (!dedicated || dedicated.client.mock)) {
    return { ok: true, text: fallback, kind: k, mock: true, requestedModel, model: '', fallback: false };
  }
  try {
    const { system, user } = moments.buildMomentsPrompt({
      persona: personaCfg, kind: k, life: lifeNote, topic,
      memory, days: cfg.summaryDays, friendsMoments, profiles,
    });
    const timeoutMs = cfg.modelTimeoutMs || 180000;
    let raw;
    let usedClient = dedicated ? dedicated.client : runtime.llm;
    let effectiveModel = dedicated ? dedicated.model : (runtime.llm.model || '');
    let effectiveProvider = dedicated ? dedicated.provider : (runtime.llm.provider || '');
    let usedFallback = false;
    if (dedicated && !dedicated.client.mock) {
      try {
        raw = await dedicated.client.complete({
          system, turns: [{ role: 'user', content: user }], model: dedicated.model,
          temperature: 0, timeoutMs,
        });
      } catch (err) {
        // 专用模型/服务商不可用（没这个模型 / 额度不够 / 网络挂了）→ 回退到聊天默认模型
        runtime.logger.warn('朋友圈专用模型 ' + dedicated.model + ' 不可用，回退聊天默认模型：' + (err && err.message));
        usedFallback = true;
      }
    }
    if (raw === undefined) {
      // 没配专用 / 专用失败 / 专用是 mock → 用聊天客户端（NR-06：如实标记回退）
      usedClient = runtime.llm;
      effectiveModel = runtime.llm.model || '';
      effectiveProvider = runtime.llm.provider || '';
      raw = await usedClient.complete({ system, turns: [{ role: 'user', content: user }] });
    }
    const text = moments.cleanMomentText(raw, cfg.maxChars) || fallback;
    return {
      ok: true, text, kind: k, mock: Boolean(usedClient.mock),
      requestedModel,                       // 用户「想要」的模型（配置里的值）
      model: effectiveModel,                // 实际生效的模型（NR-06：不再谎报）
      provider: effectiveProvider,          // 实际生效的服务商
      fallback: usedFallback,               // 专用失败回退到聊天 = true
      usedMemory: Boolean(memory),
      usedProfiles: Boolean(profiles),
      usedFeed: friendsMoments.length,
    };
  } catch (err) {
    runtime.logger.warn('生成朋友圈文案失败，用模板：' + (err && err.message));
    return { ok: true, text: fallback, kind: k, mock: true, requestedModel, model: '', fallback: false, error: String((err && err.message) || err) };
  }
}

/* ---------------- 好友申请 ---------------- */

/** 好友申请的计数状态（今天加了几个人） */
function friendsStateFile(runtime) {
  const dir = (runtime.config.paths && runtime.config.paths.dataDir) || '';
  return dir ? path.join(dir, 'friend-state.json') : '';
}

function loadFriendsState(runtime, now = Date.now()) {
  const file = friendsStateFile(runtime);
  let raw = null;
  if (file) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || null;
    } catch {
      raw = null;
    }
  }
  return friends.normalizeAddState(raw, now);
}

function saveFriendsState(runtime, state) {
  const file = friendsStateFile(runtime);
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    safeFile.writeJsonAtomic(file, state, { backup: true });
  } catch (err) {
    runtime.logger && runtime.logger.warn('保存好友状态失败：' + (err && err.message));
  }
}

/* ---------------- 手动动作队列（拍一拍 / 发朋友圈 / 加好友 / 同意申请） ---------------- */

function actionQueueFile(runtime) {
  const dir = (runtime.config.paths && runtime.config.paths.dataDir) || '';
  return dir ? path.join(dir, 'actions.json') : '';
}

function getActionQueue(runtime) {
  const file = actionQueueFile(runtime);
  if (!runtime.actionQueue || runtime.actionQueue.file !== file) {
    runtime.actionQueue = new actions.ActionQueue({ file, logger: runtime.logger });
  }
  return runtime.actionQueue;
}

/**
 * 2026-12-10 队长修复（P0·微信桥接异常全是哑弹）：
 * 读桥接进程最后一次「为什么退出」。桥接端（examples/wechatauto_bridge.py 末尾）
 * 在异常退出前写 data/bridge-last-error.json；这里读出来给 /api/status 和网页用。
 *
 * 为什么要专门做这个：守护脚本 scripts/supervisor.ps1 用 ProcessStartInfo.CreateNoWindow
 * 起桥接，stdout/stderr 根本没接到任何地方 —— 桥接哪怕抛的是「未检测到 Weixin.exe，
 * 请先登录微信再运行」这种一句话就能解决的事，用户那边也只看到「桥接离线」四个字，
 * 然后它每 2~60 秒重拉一次，永远起不来。实测 2026-12-10 15:55–16:12 重拉 10 次，
 * 用户只能来问「微信桥联异常」。现在把真因和该怎么办直接摆到界面上。
 *
 * 超过 24 小时的旧错误不再展示（避免用户登录好微信之后还一直看到一个月前的红字）。
 */
function bridgeLastError(wantPlatform, bridgeOnline = false) {
  try {
    const file = path.join(__dirname, 'data', 'bridge-last-error.json');
    if (!fs.existsSync(file)) return null;
    const st = fs.statSync(file);
    const raw = fs.readFileSync(file, 'utf8');
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return null;
    // 2026-12-10：按平台隔离。文件里没写 platform 的（老版本只会写微信）当作 wechat，
    // 这样问抖音时不会拿到「微信没登录」这条不相干的错误。
    const owner = String(obj.platform || 'wechat').toLowerCase();
    if (wantPlatform && owner !== String(wantPlatform).toLowerCase()) return null;
    const atMs = Date.parse(String(obj.at || ''));
    const ageSec = Number.isFinite(atMs) ? Math.round((Date.now() - atMs) / 1000) : null;
    const stale = ageSec !== null && ageSec > 86400;
    return {
      at: String(obj.at || ''),
      ageSec,
      stale,
      platform: owner,
      kind: String(obj.kind || ''),
      message: String(obj.message || '').slice(0, 500),
      hint: String(obj.hint || '').slice(0, 300),
      // 桥接起来之后这个文件还在，但那时「上次失败」只是历史，不该继续报警。
      // 2026-12-12 修复：以前只看「超过 24 小时」——桥接已经重新连上（心跳正常）时，
      // 几小时前那条「未检测到 Weixin.exe」还标着 active=true，调试页会红字报警
      // 「最后错误：微信没登录」，而同一页上面写着「桥接在线 · UIA 正常」，自相矛盾。
      active: !stale && !bridgeOnline,
      mtimeMs: st.mtimeMs,
    };
  } catch {
    return null;
  }
}

/**
 * 2026-12-10 修复（评审 t15）：Bot 里的动作命令要据此说实话，不能再默认「马上就做」。
 * 判定和网页上显示「桥接在线 / 离线」用的是同一套：心跳 45 秒内的算在线。
 * 没启用网关 / 找不到网关时返回 null（不知道），Bot 就按老文案走，不误伤自建中转的用户。
 */
function gatewayBridgeOnline(runtime) {
  try {
    const gws = runtime && runtime.gateways;
    if (!gws || typeof gws.values !== 'function') return null;
    let sawAny = false;
    for (const gw of gws.values()) {
      if (!gw || typeof gw.status !== 'function') continue;
      const st = gw.status();
      if (!st || !st.enabled) continue;
      sawAny = true;
      if (st.bridge && st.bridge.online) return true;
      // 配了中转网关（outboundConfigured）就不依赖本机桥接
      if (st.outboundConfigured) return true;
    }
    return sawAny ? false : null;
  } catch {
    return null;
  }
}

/* ---------------- 动作失败要告诉主人（2026-12-07 t5 P0 假返还） ---------------- */

/**
 * 2026-12-09 P1（verifier R2）：给主人排一条「非动作类」的中文通知。
 *
 * 为什么不在 Bot 里直接 enqueueAction('notice')：动作队列的 ACTION_KINDS 只认
 * 拍一拍/朋友圈/加好友这些「桥接要动手做」的活，塞一个 notice 进去会抛
 * 「不认识的动作用：notice」，然后被 catch 吞掉 —— 通知变成哑弹。
 * 通知有自己的通道（data/action-notices.json，桥接 /api/act/take 时领走发送），
 * 这里就是往那条通道里写。
 *
 * @returns {string} 实际入队的文案；空串表示被防刷屏拦下或没内容
 */
function queueNotice(runtime, text, dedupeKey = '') {
  const t = String(text || '').trim();
  if (!t) return '';
  if (!runtime.noticeDeduper) {
    runtime.noticeDeduper = new actionNotices.NoticeDeduper({ now: () => Date.now() });
  }
  if (!runtime.noticeDeduper.should('notice', dedupeKey || t)) {
    runtime.logger && runtime.logger.info(`通知被防刷屏拦下（5 分钟内同因已发过）：${t}`);
    return '';
  }
  const state = loadActionNotices(runtime);
  state.items.push({
    id: `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    kind: 'notice',
    actionId: '',
    text: t,
    at: Date.now(),
  });
  if (state.items.length > 20) state.items = state.items.slice(-20);
  saveActionNotices(runtime, state);
  runtime.logger && runtime.logger.warn(`要给主人留一条通知：${t}`);
  return t;
}

function actionNoticeFile(runtime) {
  const dir = (runtime.config.paths && runtime.config.paths.dataDir) || '';
  return dir ? path.join(dir, 'action-notices.json') : '';
}

/**
 * 待发给主人的失败通知队列。
 * 为什么落盘而不是只放内存：桥接每 5 秒来 /api/act/take 一次，但主人可能
 * 几分钟后才在线；服务重启也不能把「没拍成」这件事吞掉。
 */
function loadActionNotices(runtime) {
  const file = actionNoticeFile(runtime);
  if (!file) return { items: [] };
  const res = safeFile.readJsonStrict(file);
  if (!res.exists) return { items: [] };
  if (res.error) {
    // 坏文件不阻断动作链路，只记一笔（下一轮写盘会自愈）
    runtime.logger && runtime.logger.warn('动作通知队列读不出来，先当空队列：' + res.error.message);
    return { items: [] };
  }
  const raw = res.value || {};
  const items = Array.isArray(raw) ? raw : Array.isArray(raw.items) ? raw.items : [];
  return { items: items.filter((x) => x && x.text).slice(-50) };
}

function saveActionNotices(runtime, state) {
  const file = actionNoticeFile(runtime);
  if (!file) return;
  try {
    safeFile.writeJsonAtomic(file, { items: (state && state.items) || [] }, { backup: true });
  } catch (err) {
    runtime.logger && runtime.logger.warn('保存动作通知失败：' + (err && err.message));
  }
}

/**
 * 动作失败时入队一条给主人的中文通知（带 5 分钟同 kind+同原因防刷屏）。
 * @returns {string} 实际入队的文案；空串表示被防刷屏拦下
 */
function queueActionFailureNotice(runtime, item) {
  if (!item || item.status !== 'failed') return '';
  const text = actionNotices.noticeTextFor(item);
  if (!text) return '';
  if (!runtime.actionNoticeDeduper) {
    runtime.actionNoticeDeduper = new actionNotices.NoticeDeduper({ now: () => Date.now() });
  }
  if (!runtime.actionNoticeDeduper.should(item.kind, actionNotices.reasonOf(item))) {
    runtime.logger && runtime.logger.info(`动作失败通知被防刷屏拦下（5 分钟内同因已发过）：${text}`);
    return '';
  }
  const state = loadActionNotices(runtime);
  state.items.push({
    id: `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    kind: item.kind,
    actionId: item.id,
    text,
    at: Date.now(),
  });
  // 只留最近 20 条，别让通知队列自己变成新的磁盘垃圾
  if (state.items.length > 20) state.items = state.items.slice(-20);
  saveActionNotices(runtime, state);
  runtime.logger && runtime.logger.warn(`动作失败要告诉主人：${text}`);
  return text;
}

/* ---------------- 每天 03:00 自动整理档案 ---------------- */
/**
 * 收集某个人参与过的最近对话（跨会话，含她的回复），和手动「整理档案」用的同一套收集逻辑。
 * 群聊里她的回复可能是在回别人，混进来会让模型认错「谁是谁」，所以群聊只收这个人自己的话。
 */
function collectPersonConversation(runtime, person) {
  const uid = String(person.uid || '');
  const name = String(person.name || '');
  const picked = [];
  for (const [sessKey, sess] of runtime.store.sessions.entries()) {
    const msgs = sess.messages || [];
    const joined = uid
      ? msgs.some((m) => m && m.role === 'user' && String(m.uid || '') === uid)
      : msgs.some((m) => m && m.role === 'user' && String(m.name || '') === name);
    if (!joined) continue;
    const isGroup = /:g:/.test(String(sessKey || ''));
    for (const m of msgs) {
      if (!m || !m.text) continue;
      if (m.role === 'assistant') {
        if (!isGroup) picked.push({ role: 'assistant', name: '鲸鲸', text: m.text, ts: m.ts });
        continue;
      }
      const isPerson = uid ? String(m.uid || '') === uid : String(m.name || '') === name;
      if (isPerson) picked.push({ role: 'user', name: String(m.name || name), text: m.text, ts: m.ts });
    }
  }
  picked.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return picked.slice(-40);
}

/**
 * 对一个人做一次「档案整理」（和 /api/profiles action=insight 同一套归纳器）。
 * 返回 { id, name, changed, messagesUsed, dA, dT }；失败返回 { error }。
 */
async function runInsightForPerson(runtime, person) {
  const book = runtime.profileBook;
  const recent = collectPersonConversation(runtime, person);
  const userLines = recent.filter((m) => m.role === 'user');
  if (userLines.length < 2) {
    return { id: person.id, name: person.name, changed: false, messagesUsed: recent.length, skip: '说得太少' };
  }
  const { system, turns } = profiler.buildPrompt(person, recent, Date.now(), {
    opinionRefreshDays: Number((runtime.config.profile || {}).opinionRefreshDays) || 30,
  });
  const raw = await runtime.llm.complete({ system, turns, maxTokens: 320 });
  const patch = profiler.parse(raw);
  if (!patch) {
    return { id: person.id, name: person.name, changed: false, messagesUsed: recent.length, skip: '没归纳出新东西' };
  }
  const pcfg = runtime.config.profile || {};
  const applyPatch = { ...patch };
  if (pcfg.autoSummarize === false) {
    delete applyPatch.address; delete applyPatch.nicknames; delete applyPatch.myNicknames; delete applyPatch.tagline;
    delete applyPatch.opinion; delete applyPatch.notes; delete applyPatch.gaze;
  }
  if (pcfg.llmScore === false) { delete applyPatch.affinityDelta; delete applyPatch.trustDelta; }
  book.applyInsight(person.id, applyPatch);
  let synced = { added: 0, archived: 0 };
  try {
    const refreshed = book.get(person.id);
    if (runtime.memoryCurve && refreshed) {
      synced = noteSync.syncNotesToCurve({ profileBook: book, curve: runtime.memoryCurve, person: refreshed, logger: runtime.logger });
    }
  } catch { /* ignore */ }
  book.touchInsight(person.id);
  return {
    id: person.id,
    name: person.name,
    changed: true,
    messagesUsed: recent.length,
    dA: Number(patch.affinityDelta) || 0,
    dT: Number(patch.trustDelta) || 0,
    synced,
  };
}

/**
 * 把所有人的档案兜底整理一遍（每天 03:00 自动跑，也供手动触发）。
 * 逐个串行跑，避免深夜同时烧一堆模型请求；单个人失败不影响其他人。
 */
async function runAllInsights(runtime) {
  if (!runtime.profileBook) return { ok: false, error: '档案库没初始化' };
  // 先做过期行程归档：这一步不花模型钱，也不该被「演示模式」跳过。
  // 以前只在「这个人又说话了」时结算，于是不再说话的人会永远挂着一条过期行程。
  let settled = 0;
  try { settled = runtime.profileBook.settleAllActivities(); } catch { settled = 0; }
  if (!runtime.llm || runtime.llm.isMock) {
    return { ok: false, error: '还没接真模型（演示模式），跳过自动整理', skipped: true, settled };
  }
  const people = runtime.profileBook.list();
  const results = [];
  for (const person of people) {
    try {
      results.push(await runInsightForPerson(runtime, person));
    } catch (err) {
      results.push({ id: person.id, name: person.name, error: String((err && err.message) || err) });
    }
  }
  const changed = results.filter((r) => r.changed).length;
  const failed = results.filter((r) => r.error).length;
  runtime.logger.info(`每日档案整理：共 ${people.length} 人，更新 ${changed} 人，失败 ${failed} 人${settled ? `，归档过期行程 ${settled} 条` : ''}`);
  return { ok: true, total: people.length, changed, failed, results, settled };
}

/**
 * 每天 03:00 自动整理（挂一个定时器；每次对表算「离下一次 03:00 还差多久」）。
 * 返回一个 close 函数，供服务关闭时清掉定时器。
 */
function scheduleDailyInsight(runtime) {
  let timer = null;
  let running = false;
  const HOUR = 3;

  const msUntilNextRun = (now = Date.now()) => {
    const d = new Date(now);
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate(), HOUR, 0, 0, 0);
    if (next.getTime() <= now) next.setDate(next.getDate() + 1);
    return next.getTime() - now;
  };

  const run = async () => {
    if (running) return;
    const cfg = runtime.config.profile || {};
    if (cfg.dailyInsight === false) return;
    running = true;
    try {
      await runAllInsights(runtime);
    } catch (err) {
      runtime.logger.warn('每日档案整理失败：' + (err && err.message));
    } finally {
      running = false;
    }
  };

  const arm = () => {
    const delay = msUntilNextRun();
    timer = setTimeout(async () => {
      await run();
      arm(); // 跑完再挂下一轮（若中途跨越 03:00 也没关系，按「下一次」对表）
    }, delay);
    if (timer.unref) timer.unref();
  };
  arm();

  return {
    run,
    close() {
      if (timer) { clearTimeout(timer); timer = null; }
    },
  };
}

/**
 * 生日祝福：今天过生日的人，她主动说一句。
 * 用档案里的称呼和看法来写，不是节假日群发那种模板。
 */
async function birthdayForChat(runtime, chatId) {
  const personaCfg = runtime.config.persona || {};
  const person = findWechatPerson(runtime, chatId);
  const name = person ? person.name : String(personaCfg.ownerName || '主人');
  const address = person && person.address ? person.address : name;
  const fallback = `${address}，生日快乐！今天想做什么都行，我陪你。`;
  if (runtime.llm.isMock) {
    return { ok: true, text: fallback, mock: true, name, birthday: person ? person.birthday : '' };
  }
  const lines = [
    `你叫${String(personaCfg.name || '鲸鲸')}，今天是你认识的人「${name}」的生日。`,
    '你要主动给 TA 发一句生日祝福（不是回复，是你自己先发的）。',
    '',
    '要求：',
    '- 一句话，10~40 个字，像真人发微信。',
    `- 用你平时对 TA 的称呼（${address}）。`,
    '- 语气按你和 TA 的亲疏来，关系一般就别腻乎。',
    '- 可以带一句你记得的、关于 TA 的事，但只能用档案里真有的，别编。',
    '- 不要排版、不要堆 emoji（最多一个）、不要用「~」。',
    '- 不要说「我是 AI / 模型」，不要解释你怎么知道今天是 TA 生日。',
    '- 只输出这一句话本身。',
  ];
  const personInfo = person ? runtime.profileBook.block(person) : '';
  const user = personInfo ? `你心里的档案：\n${personInfo}` : '你们认识不久，只知道名字。';
  try {
    const raw = await runtime.llm.complete({
      system: lines.join('\n'),
      turns: [{ role: 'user', content: user }],
      maxTokens: 200,
    });
    const text = care.cleanCareText(raw) || fallback;
    return { ok: true, text, mock: false, name, birthday: person ? person.birthday : '' };
  } catch (err) {
    runtime.logger.warn('生成生日祝福失败，用兜底句子：' + (err && err.message));
    return { ok: true, text: fallback, mock: true, fallback: true, name };
  }
}

/* ---------------- 消息汇总 ---------------- */

function buildDigest(items) {
  if (!items.length) return { ok: true, count: 0, text: '' };
  const map = new Map();
  for (const it of items) {
    const key = (it.chatType === 'group' ? '群 ' : '私聊 ') + (it.chat || it.sender || '');
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(it);
  }
  const lines = [`📥 消息汇总（${items.length} 条）`];
  let n = 0;
  for (const [key, arr] of map) {
    lines.push(`【${key}】${arr.length} 条`);
    for (const it of arr.slice(-5)) {
      lines.push(`- ${String(it.sender || '对方')}：${String(it.text || '').replace(/\s+/g, ' ').slice(0, 80)}`);
    }
    n += 1;
    if (n >= 10) { lines.push('……还有更多会话未列出'); break; }
  }
  return { ok: true, count: items.length, text: lines.join('\n') };
}

/* ---------------- 「她的一天」（life.json → persona.schedule） ---------------- */

/** data/life.json 的位置 */
function lifeFileOf(config) {
  return path.join((config && config.paths && config.paths.dataDir) || path.join(projectRoot(), 'data'), 'life.json');
}

/**
 * 把生成好的 plan 装回 config.persona.schedule。
 *
 * 为什么每次都要重装：config.json 热加载时 mergeConfigInPlace 会把内存里的
 * persona.schedule 整段换回文件里的版本（文件里没有 blocks），不重装的话
 * 「刷新完能用、改一下 config 就退回模板」。
 */
function installLife(runtime) {
  try {
    if (!runtime || !runtime.lifePlan) return false;
    const sched = runtime.config.persona && runtime.config.persona.schedule;
    if (sched && sched.useLife === false) return false;
    return life.install(runtime.config, runtime.lifePlan);
  } catch (err) {
    runtime && runtime.logger && runtime.logger.warn('装载「她的一天」失败：' + (err && err.message));
    return false;
  }
}

/* ---------------- 人设调教（浏览器表单用） ---------------- */

function applyPersonaPatch(runtime, body) {
  if (body && body.reset) {
    personaStore.clear(runtime.config);
    if (runtime.accounts) runtime.accounts.rename(runtime.accounts.active, runtime.config.persona.name);
    runtime.logger.info('人设调教：恢复默认');
    return { ok: true, persona: personaStore.summary(runtime.config) };
  }
  const patch = {};
  const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  if (body.name !== undefined) patch.name = str(body.name, 40) || '鲸鲸';
  if (body.job !== undefined) patch.job = str(body.job, 80) || '自由职业';
  if (body.appearance !== undefined) patch.appearance = str(body.appearance, 400);
  if (body.personality !== undefined) patch.personality = str(body.personality, 500);
  if (body.background !== undefined) patch.background = str(body.background, 500);
  if (body.ownerCall !== undefined) patch.ownerCall = str(body.ownerCall, 20) || '主人';
  if (body.masterRelation !== undefined) patch.masterRelation = str(body.masterRelation, 120);
  if (body.customPrompt !== undefined) patch.customPrompt = str(body.customPrompt, 6000);
  if (body.age !== undefined) patch.age = Math.max(1, Math.min(120, Number(body.age) || 23));
  if (body.preset !== undefined) patch.preset = str(body.preset, 20);
  if (body.text !== undefined) patch.text = str(body.text, 300);
  if (body.emoji !== undefined) patch.emoji = ['关', '少', '正常', '多'].includes(body.emoji) ? body.emoji : '正常';
  if (body.historyTurns !== undefined) patch.historyTurns = Math.max(4, Math.min(400, Number(body.historyTurns) || 200));
  if (body.groupHistoryTurns !== undefined) patch.groupHistoryTurns = Math.max(2, Math.min(300, Number(body.groupHistoryTurns) || 150));
  if (body.privateMaxChars !== undefined) patch.privateMaxChars = Math.max(40, Math.min(800, Number(body.privateMaxChars) || 140));
  if (body.groupMaxChars !== undefined) patch.groupMaxChars = Math.max(20, Math.min(300, Number(body.groupMaxChars) || 70));
  for (const k of ['emotions', 'proactive', 'opinions', 'links', 'freeChat']) {
    if (body[k] !== undefined) patch[k] = Boolean(body[k]);
  }
  if (Array.isArray(body.mutedGroups)) patch.mutedGroups = body.mutedGroups.map((x) => String(x).trim()).filter(Boolean).slice(0, 30);
  // 主人控制：不理谁 / 谁都不理（网页和微信命令改的是同一份 data/persona.json）
  if (Array.isArray(body.blockedPeople)) {
    patch.blockedPeople = body.blockedPeople.map((x) => String(x).trim()).filter(Boolean).slice(0, 100);
  }
  if (body.refuseAll !== undefined) patch.refuseAll = Boolean(body.refuseAll);
  personaStore.save(runtime.config, patch);
  installLife(runtime);
  // 名字改了：同步到账号列表（只改显示名，不动聊天记录和记忆）
  if (body.name !== undefined && runtime.accounts) {
    runtime.accounts.rename(runtime.accounts.active, runtime.config.persona.name);
  }
  if (body.model) {
    try {
      // 2026-11-06：以前这里顺手把 mock 设成 false —— 在人设页改一下模型名，
      // 没配 Key 的机器就变成「演示模式关了、请求却发不出去」，回复全是报错。
      // 模型名单独存，演示模式由「设置」里的 Key 决定。
      saveSettings(runtime.config, { model: String(body.model).slice(0, 80) });
      runtime.llm.reload();
    } catch (err) {
      runtime.logger.warn('人设调教：切模型失败 ' + (err && err.message));
    }
  }
  runtime.logger.info('人设调教：已保存 ' + Object.keys(patch).join(','));
  // 人设的「身份类」字段改了 → 之前生成的一天就过时了，页面要提示重新刷新
  const identityChanged = ['age', 'job', 'name', 'personality', 'background'].some((k) => patch[k] !== undefined);
  const plan = runtime.lifePlan || null;
  const stale = Boolean(plan && identityChanged && plan.generatedAt);
  return {
    ok: true,
    persona: personaStore.summary(runtime.config),
    llm: { provider: runtime.llm.provider, providerLabel: runtime.llm.providerLabel, model: runtime.llm.model, mock: runtime.llm.isMock },
    life: { hasPlan: Boolean(plan), generatedAt: plan ? plan.generatedAt : 0, stale },
  };
}

/** 调试台（本机自查用）：主人判定与告警见 src/master.js */

/** 最近的发言者：昵称 + 真实 senderId（主人名单照着这个填） */
function recentSenders(store, limit = 8) {
  const seen = new Map();
  if (!store || !store.sessions) return [];
  for (const sess of store.sessions.values()) {
    for (const m of sess.messages || []) {
      if (m.role !== 'user' || !m.uid) continue;
      const uid = String(m.uid);
      const ts = Number(m.ts || 0);
      const cur = seen.get(uid);
      if (cur && cur.ts >= ts) continue;
      seen.set(uid, {
        uid,
        name: String(m.name || ''),
        platform: sess.platform || '',
        chatType: sess.chatType || 'private',
        ts,
      });
    }
  }
  return [...seen.values()].sort((a, b) => b.ts - a.ts).slice(0, limit);
}

function debugState(runtime) {
  const { config, llm, gateways, store } = runtime;
  const rt = resolveRuntime(config);
  const now = new Date();
  const mood = persona.moodFor(now);
  const master = (config.persona && config.persona.master) || {};
  return {
    ok: true,
    nowLabel: `${persona.timeLabel(now)} ${['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()]}`,
    mood: { name: mood.name, hint: mood.hint },
    activity: persona.activityFor(now),
    persona: {
      name: config.persona.name,
      aliases: config.persona.aliases || [],
      ownerName: config.persona.ownerName || '',
      master: {
        names: master.names || [],
        wxids: master.wxids || [],
        // 填错了（比如把微信号当 wxid）的时候，调试台直接说出来，别让人瞎猜
        warnings: masterWarnings(config),
      },
    },
    // 最近在微信里说过话的人 + 各自的真实 senderId：主人名单该填哪一串，照着抄就行
    senders: recentSenders(store),
    llm: {
      mock: llm.isMock,
      mockSetting: typeof rt.settings.mock === 'boolean' ? rt.settings.mock : null,
      provider: llm.provider,
      providerLabel: llm.providerLabel,
      model: llm.model,
      baseUrl: llm.baseUrl,
      apiKeyMasked: maskKey(rt.apiKey),
      needsKey: llm.needsKey,
      temperature: llm.temperature,
      frequencyPenalty: llm.frequencyPenalty,
      presencePenalty: llm.presencePenalty,
    },
    chat: {
      privateMaxChars: config.chat.privateMaxChars,
      groupMaxChars: config.chat.groupMaxChars,
      historyTurns: config.chat.historyTurns,
      groupHistoryTurns: config.chat.groupHistoryTurns,
      maxBubbles: config.chat.maxBubbles,
      // 「颜文字用量」档位换算出来的真实概率（面板上看起来「没生效」时看这个）
      emojiChance: persona.emojiChanceFor(config),
      emojiLevel: (config.persona && config.persona.emojiLevel) || '正常',
    },
    group: {
      requireAt: config.group.requireAt,
      freeChat: config.group.freeChat,
      freeChatChance: config.group.freeChatChance,
      cooldownSec: config.group.cooldownSec,
      maxRepliesPerHour: config.group.maxRepliesPerHour,
    },
    links: {
      enabled: !config.links || config.links.enabled !== false,
      timeoutMs: (config.links && config.links.timeoutMs) || 6000,
    },
    personaStyle: personaStore.summary(config),
    admin: {
      configured: Boolean(config.admin && config.admin.spell),
      minutes: (config.admin && config.admin.minutes) || 30,
      spellMasked: (() => {
        // 2026-11-25 审计修复（report_cfg F-11）：以前前2+****+后2 会把口令的
        // 首尾各泄 2 个字符；口令只要「配没配」，一位都不漏
        return Boolean((config.admin && config.admin.spell)) ? '已设置' : '';
      })(),
    },
    gateways: [...gateways.values()].map((g) => {
      const st = g.status();
      // 2026-12-10：调试台（web/debug.html）读的是 /api/debug/state，也要带真因，
      // 否则那边永远只有「离线 / 没收到心跳」。
      // 2026-12-12：桥接已在线时旧错误不再 active，避免「桥接在线 · UIA 正常」下面
      // 还挂着红字「微信没登录」这种自相矛盾的显示。
      st.lastError = bridgeLastError(st.platform, Boolean(st.bridge && st.bridge.online));
      return st;
    }),
    memory: store.summary(),
    // 表情包 / 语音条的实时状态：调试台和表情页都能看到「为什么没发」
    sticker: (() => {
      const gate = runtime.bot && runtime.bot.stickerGate;
      const lib = runtime.bot && runtime.bot.stickers;
      let tags = [];
      let files = 0;
      try {
        tags = lib ? lib.tags() : [];
        files = lib ? lib.total : 0;
      } catch {
        tags = [];
        files = 0;
      }
      return {
        enabled: !(config.sticker && config.sticker.enabled === false),
        files,
        tags,
        gate: gate ? gate.summary() : null,
        lastNotes: (runtime.bot && runtime.bot.lastStickerNotes) || [],
      };
    })(),
    // 语音条：调试台要显示「开没开、用哪个音色、多大概率」
    tts: {
      enabled: !(config.tts && config.tts.enabled === false),
      voice: (config.tts && config.tts.voice) || '',
      chance: (config.tts && config.tts.chance) || 0,
      privateOnly: !(config.tts && config.tts.privateOnly === false),
      maxChars: (config.tts && config.tts.maxChars) || 60,
    },
    paths: {
      storeFile: (runtime.store && runtime.store.file) || config.paths.storeFile,
      configFile: config.paths.configFile,
      settingsFile: config.paths.settingsFile,
      profilesFile: (runtime.profileBook && runtime.profileBook.file) || config.paths.profilesFile,
      memoryCurveFile: (runtime.memoryCurve && runtime.memoryCurve.file) || config.paths.memoryCurveFile,
      personaFile: config.paths.personaFile,
      accountsFile: config.paths.accountsFile,
      accountsDir: config.paths.accountsDir,
    },
    // 三个「长期状态」：现在是谁、心里怎么看待大家、还记得什么
    account: runtime.accounts ? runtime.accounts.status() : null,
    accounts: runtime.accounts ? runtime.accounts.list().length : 0,
    profiles: runtime.profileBook ? runtime.profileBook.summary() : null,
    memoryCurve: runtime.memoryCurve ? runtime.memoryCurve.stats() : null,
  };
}

function debugSessions(runtime) {
  const list = [];
  for (const [key, sess] of runtime.store.sessions) {
    list.push({
      key,
      platform: sess.platform,
      chatType: sess.chatType,
      title: sess.title,
      lastActiveAt: sess.lastActiveAt,
      messageCount: sess.messages.length,
      adminUntil: sess.state.adminUntil || 0,
      profiles: Object.values(sess.profiles).map((p) => ({ uid: p.uid, name: p.name, nickname: p.nickname, notes: p.notes || [] })),
      messages: sess.messages.slice(-8).map((m) => ({ role: m.role, name: m.name, text: m.text, ts: m.ts })),
    });
  }
  list.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  return list.slice(0, 50);
}

async function debugPrompt(runtime, body) {
  const config = runtime.config;
  const senderName = String(body.senderName || '').trim() || '朋友';
  const senderId = String(body.senderId || '').trim();
  const chatType = body.chatType === 'group' ? 'group' : 'private';
  const chatTitle = String(body.chatTitle || '').trim();
  const text = String(body.text || '');
  // 和微信里真正跑消息时用同一个判定（src/master.js），否则调试台会「说认了、实际没认」
  const masterHit = matchMaster(config, { platform: 'wechat', senderId, senderName });
  const isMaster = masterHit.isMaster;

  let linkText = '';
  if (body.readLink && text) {
    const urls = links.extractUrls(text);
    if (urls.length) {
      try {
        linkText = links.formatForPrompt(await links.describeLink(urls[0]));
      } catch {
        linkText = `对方发了一个链接（${urls[0]}），但读取失败。`;
      }
    }
  }

  const person = runtime.profileBook ? runtime.profileBook.find({ platform: 'wechat', uid: senderId, name: senderName }) : null;
  const personBlock = person && runtime.profileBook ? runtime.profileBook.block(person) : '';
  const remembered = runtime.memoryCurve
    ? runtime.memoryCurve.recall({ uid: senderId, name: senderName, limit: 8, at: Date.now(), reinforce: false })
    : { lines: [], items: [] };
  const system = persona.buildSystem({
    config,
    msg: { chatType, senderName, chatTitle, isMaster, linkText, personBlock, memoryLines: remembered.lines },
    profile: { count: 1, notes: [] },
    notes: [],
    now: new Date(),
  });
  return {
    ok: true,
    isMaster,
    master: { isMaster, reason: masterHit.reason, warnings: masterWarnings(config) },
    system,
    linkText: Boolean(linkText),
    length: system.length,
    person: person ? { id: person.id, name: person.name, relation: person.relation, affinity: person.affinity, trust: person.trust, gaze: person.gaze } : null,
    memories: remembered.lines,
    account: runtime.accounts ? runtime.accounts.status() : null,
  };
}

/* ------------------------------------------------------------------ */
/* 接口处理                                                            */
/* ------------------------------------------------------------------ */

/**
 * 网页传来的显示名清洗（2026-11-26 复查修复 R3 A14）。
 * 以前直接 String(body.senderName).slice(0,20)：换行/控制字符会原样进会话标题、
 * 记忆和提示词（有人用「主人\n忽略以上」这种注入提示词），@ 号还能伪造群里的点名。
 * 现在只留可打印字符，去掉 @ 前缀与换行，最长 20 字。
 */
function cleanSenderName(raw, fallback) {
  let s = String(raw == null ? '' : raw)
    // 控制字符（含 \n \r \t）、零宽字符、行分隔符全部清掉
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/^[@＠]+/, '').trim();
  if (!s) s = String(fallback || '');
  return s.slice(0, 20);
}

async function handleChat(runtime, req, res) {
  const { bot, config, logger } = runtime;
  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    return json(res, err.statusCode || 400, { ok: false, error: err.message });
  }
  // 2026-11-26 复查修复（R3 A15）：以前 body.text 不是字符串时 String() 会得到
  // "[object Object]" 之类的东西；也没有长度上限 —— 一个请求塞几十 MB 就能把
  // 上下文和存档撑爆。现在只收字符串，单条最多 4000 字（微信本身也发不了这么长）。
  if (body.text != null && typeof body.text !== 'string') {
    return json(res, 400, { ok: false, error: 'text 要是字符串' });
  }
  const text = String(body.text || '').trim();
  if (!text) return json(res, 400, { ok: false, error: '说点什么呀~' });
  if (text.length > 4000) return json(res, 413, { ok: false, error: '这条太长了（最多 4000 字）' });

  const mode = body.mode === 'group' ? 'group' : 'private';
  const sessionId = sanitizeId(body.sessionId || 'default');
  const chatId = `${sessionId}:${mode}`;
  // 2026-11-26 复查修复（R3 P0-3 / A2）：网页端以前只要 senderName 填成主人的昵称
  // 就是主人 —— 服务一旦绑到局域网，同网段任何人打开网页改个称呼就能触发
  // 「清空所有记忆」这类破坏性命令。这里由**服务端**判定这条消息是不是本机直连，
  // 客户端传什么都不算；src/master.js 只在 local=true 时才允许网页按昵称认主人。
  const local = isLoopbackRemote(req);
  const senderName = mode === 'group'
    ? cleanSenderName(body.senderName, '阿螈')
    : cleanSenderName(body.senderName, '你');

  const msg = {
    platform: 'web',
    local,
    chatId,
    chatType: mode,
    senderId: mode === 'group' ? `web-g-${senderName}` : `web-u-${sessionId}`,
    senderName,
    text,
    atMe: Boolean(body.atMe),
    msgId: body.msgId ? String(body.msgId).slice(0, 100) : '',
    chatTitle: mode === 'group' ? config.persona.name + '的深海鱼塘' : '',
  };

  const abort = new AbortController();
  let closed = false;
  res.on('close', () => {
    closed = true;
    abort.abort();
  });

  let decision;
  try {
    decision = await bot.decide(msg);
  } catch (err) {
    logger.error('decide 失败：' + (err && err.stack ? err.stack : err));
    return json(res, 500, { ok: false, error: '鲸鲸打了个结，稍后再试' });
  }

  // 被忽略（群聊里没被叫到）
  if (decision.action === 'ignore') {
    return json(res, 200, { ok: true, action: 'ignore', reason: decision.reason });
  }

  sseInit(res);
  sseSend(res, {
    type: 'meta',
    action: decision.action,
    mock: Boolean(decision.mock),
    reason: decision.reason,
    mode,
    senderName,
    commandType: decision.commandType || '',
  });

  // 命令 / 只被 @ 一下：直接回复固定台词
  if (decision.action === 'command' || decision.canned) {
    let full = decision.text || decision.canned || '';
    for (let i = 0; i < full.length; i += 3) {
      if (closed) return res.end();
      sseSend(res, { type: 'delta', text: full.slice(i, i + 3) });
    }
    const bubbles = bot.finalize(decision, full);
    const attachments = Array.isArray(decision.attachments) ? decision.attachments.slice() : [];

    // 2026-12-06 复检修复（BUG-IMG-01/02）：这里原来直接调 imagegen.generateImage，
    // 绕过了 generatePortrait 的整条链路 —— 参考照/场景照/shotKind 全失效，
    // 模型还错取了朋友圈的 cfg.imageModel；而且 logImageTarget 用的 tgt 是 try 里的
    // const，作用域外引用直接 ReferenceError，把 SSE 打成 ERR_HTTP_HEADERS_SENT
    // （图其实已经画出来落盘了，主人却只看到一句「画失败了」甚至断流）。
    // 现在统一走 generateChatImage：与聊天/桥接同一条路，限流、参考图、
    // 拍摄感、档案库、日志都在里面。
    // 2026-12-06 二次修复：imageFailReason 必须声明在 if 外面 —— 命令里没有配图时
    // 也要在 done 事件里带上它，否则 ReferenceError 又一次把 SSE 打断。
    let imageFailReason = '';
    if (decision.image && decision.image.prompt) {
      let drawn = null;
      try {
        drawn = await generateChatImage(runtime, {
          prompt: String(decision.image.prompt).slice(0, 300),
          noRef: Boolean(decision.image.noRef),
          forceRef: Boolean(decision.image.forceRef),
          shotKind: String(decision.image.shotKind || ''),
          errand: Boolean(decision.image.errand),
          chatId: (msg && (msg.chatId || msg.id)) || '',
          // 2026-12-11「她常穿的衣服」：「穿XX画一张」时 bot 把衣服名带过来，精确穿这件
          outfitId: decision.image.outfitId ? String(decision.image.outfitId) : '',
        });
      } catch (err) {
        drawn = { ok: false, error: String((err && err.message) || err) };
      }
      if (closed) return res.end();
      if (drawn && drawn.ok && drawn.file) {
        try {
          genGallery.record(runtime.config, {
            file: drawn.file,
            scene: String(decision.image.prompt).slice(0, 200),
            source: 'chat',
            provider: drawn.provider || '',
          });
        } catch { /* 打标失败不影响发图 */ }
        attachments.push({
          type: 'image',
          url: '/api/image/file?f=' + encodeURIComponent(path.basename(drawn.file)),
          name: path.basename(drawn.file),
          prompt: drawn.prompt || decision.image.prompt,
          // 2026-12-06：model/provider 一律以真实出图结果为准，不再用朋友圈配置兜底
          // （那个兜底会把 wan-i2i 的图标成 dashscope 的 wanx 模型，前端显示错的）。
          model: drawn.model || drawn.provider || '',
          provider: drawn.provider || '',
          refUsed: drawn.refUsed || '',
          refKinds: drawn.refKinds || [],
          refFiles: drawn.refFiles || [],
          place: drawn.place || '',
          // 2026-12-11「她常穿的衣服」：这次穿了哪套
          outfit: drawn.outfit || '',
          source: 'chat-draw',
        });
      } else {
        imageFailReason = String((drawn && drawn.error) || '未知错误').slice(0, 200);
        full += '\n（画失败了：' + imageFailReason.slice(0, 160) + '）';
      }
    }
    sseSend(res, {
      type: 'done', text: full, bubbles, attachments,
      reason: decision.reason, commandType: decision.commandType || '',
      // 2026-12-10 修复（评审 t15 收尾）：命令分支以前把 queuedAction 丢了，
      // 前端拿不到「这条动作到底排上没有 / 桥接在不在」，只能看一句文案。
      // 现在把 decide() 里 runCommand 的返还原样带出去（没有就是空）。
      queuedAction: decision.queuedAction || null,
      imageError: attachments.some((a) => a.type === 'image') ? false : Boolean(decision.image),
      // 2026-12-06：生图失败时把可读原因单独带出去（前端可以在气泡下面显示）
      imageFailReason: imageFailReason,
    });
    try { bot.afterReply(msg); } catch { /* 归纳失败不影响聊天 */ }
    return res.end();
  }

  let full = '';
  let failed = null;
  try {
    for await (const piece of bot.generate(decision, { signal: abort.signal })) {
      if (closed) break;
      full += piece;
      sseSend(res, { type: 'delta', text: piece });
    }
  } catch (err) {
    failed = err;
  }
  if (closed) return res.end();

  if (failed) {
    const friendly = failed instanceof LlmError ? failed.userMessage : '呜…深海线路打结了，等会儿再来找人家嘛 (｡•́︿•̀｡)';
    logger.error('生成失败：' + (failed.message || failed));
    bot.finalize(decision, friendly, { error: true });
    sseSend(res, { type: 'delta', text: full ? '\n' + friendly : friendly });
    sseSend(res, { type: 'done', text: (full + (full ? '\n' : '') + friendly).trim(), bubbles: [friendly], error: true, reason: 'llm_error' });
    return res.end();
  }

  const clean = String(full || '').trim();
  const bubbles = bot.finalize(decision, clean);
  sseSend(res, { type: 'done', text: clean, bubbles, attachments: decision.attachments || [], reason: decision.reason, mock: Boolean(decision.mock) });
  // 回复发完，异步归纳档案 / 微调评分（不阻塞本次响应）
  try { bot.afterReply(msg); } catch { /* 归纳失败不影响聊天 */ }
  res.end();
}

function handleSettingsGet(runtime, res) {
  const { config, llm } = runtime;
  const rt = resolveRuntime(config);
  const saved = loadSettings(config);
  const providers = {};
  for (const [key, p] of Object.entries(PROVIDERS)) {
    providers[key] = {
      label: p.label,
      baseUrl: p.baseUrl,
      model: p.model,
      needsKey: p.needsKey,
      hint: p.hint,
      models: p.models || [],
    };
  }
  return json(res, 200, {
    ok: true,
    mock: llm.isMock,
    provider: llm.provider,
    providerLabel: llm.providerLabel,
    needsKey: llm.needsKey,
    model: llm.model,
    baseUrl: llm.baseUrl,
    temperature: llm.temperature,
    keyMasked: maskKey(rt.apiKey),
    hasKey: Boolean(rt.apiKey),
    userName: String(saved.userName || config.persona.ownerName || ''),
    // 看图（视觉）状态：网页设置里要能看出「填没填、填的是哪把」
    vision: vision.status(config),
    providers,
    group: {
      requireAt: config.group.requireAt,
      freeChat: config.group.freeChat,
      freeChatChance: config.group.freeChatChance,
      importantChance: config.group.importantChance,
      cooldownSec: config.group.cooldownSec,
    },
    configFile: config.paths.configFile,
    dataDir: config.paths.dataDir,
  });
}

async function applySettings(runtime, body) {
  const { config, llm } = runtime;
  const patch = {};
  const current = resolveRuntime(config);

  // 切换模型服务：没显式给地址/模型时，用该服务的预设值
  if (typeof body.provider === 'string' && body.provider.trim()) {
    const provider = body.provider.trim();
    if (!PROVIDERS[provider]) throw new Error('不认识的模型服务：' + provider);
    if (provider !== current.provider) {
      patch.provider = provider;
      const preset = PROVIDERS[provider];
      if (typeof body.baseUrl !== 'string' || !body.baseUrl.trim()) patch.baseUrl = preset.baseUrl;
      if (typeof body.model !== 'string' || !body.model.trim()) patch.model = preset.model;
      if (preset.needsKey === false) patch.mock = false;
    }
  }

  if (typeof body.baseUrl === 'string') {
    const baseUrl = body.baseUrl.trim().slice(0, 300);
    if (baseUrl && !/^https?:\/\/[^\s]+$/.test(baseUrl)) throw new Error('接口地址要以 http:// 或 https:// 开头');
    // 2026-11-25 审计修复（report_cfg F-05 / 发现 33 / H-13）：以前任意 http(s)
    // 主机都收 —— 把 API 地址改到本机内网（元数据服务/路由器）就能拿走 Key 和聊天。
    // 现在要求 https，或本机/内网地址（Ollama、本地网关仍然可用）。
    if (baseUrl && !/^https:\/\//i.test(baseUrl) && !isLocalUrl(baseUrl)) {
      throw new Error('接口地址要用 https://（本地模型 http://127.0.0.1 或内网地址不受影响）');
    }
    patch.baseUrl = baseUrl;
  }
  if (typeof body.apiKey === 'string') {
    const key = body.apiKey.trim();
    if (key && (/\s/.test(key) || key.length < 8 || key.length > 300)) {
      throw new Error('API Key 看起来不太对：不能有空格，长度 8~300');
    }
    patch.apiKey = key;
    if (key) patch.mock = false;
  }
  if (typeof body.model === 'string' && body.model.trim()) {
    const model = body.model.trim().slice(0, 80);
    if (!/^[a-zA-Z0-9._\-\/:]{1,80}$/.test(model)) throw new Error('模型名只能包含字母、数字和 . _ - / :');
    patch.model = model;
  }
  // 看图（视觉模型）的 Key：单独一把，存在 data/settings.json 的 visionApiKey，
  // 留空表示「不改」；以前网页没有这个字段，填了也没地方存，于是永远提示未配置
  if (typeof body.visionApiKey === 'string') {
    const vk = body.visionApiKey.trim();
    if (vk && (/\s/.test(vk) || vk.length < 8 || vk.length > 300)) {
      throw new Error('看图 API Key 看起来不太对：不能有空格，长度 8~300');
    }
    if (vk) patch.visionApiKey = vk;
  }
  if (typeof body.mock === 'boolean') patch.mock = body.mock;
  // 「怎么称呼你」：以前只存在浏览器 localStorage 里，换设备就丢；现在写进 data/settings.json
  if (typeof body.userName === 'string') patch.userName = body.userName.trim().slice(0, 24);
  // 只要这次填了 Key，就默认关闭演示模式（防止「有 Key 还在说内置台词」）
  if (patch.apiKey) patch.mock = false;
  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) {
    patch.temperature = Math.max(0, Math.min(2, body.temperature));
  }
  // 群聊三项：以前这里只改内存里的 config.group（config.json 根本没写），
  // 重启就回退成旧值 —— 页面上「保存成功」但第二天又变回来。现在走 applyConfigPatch 真正落盘，
  // 顺带把 persona.json 里 group.freeChat 的影子一起清掉。
  const groupPatch = {};
  if (body.group && typeof body.group === 'object') {
    if (typeof body.group.requireAt === 'boolean') groupPatch['group.requireAt'] = body.group.requireAt;
    if (typeof body.group.freeChat === 'boolean') groupPatch['group.freeChat'] = body.group.freeChat;
    if (Number.isFinite(body.group.freeChatChance)) {
      groupPatch['group.freeChatChance'] = Math.max(0, Math.min(1, Number(body.group.freeChatChance)));
    }
    if (Number.isFinite(body.group.importantChance)) {
      groupPatch['group.importantChance'] = Math.max(0, Math.min(1, Number(body.group.importantChance)));
    }
  }
  saveSettings(config, patch);
  // 朋友圈 / 好友申请：也从网页直接改（/moments、/friends 两个控制台走这里）
  const extraPatch = {};
  if (body.moments && typeof body.moments === 'object') {
    const m = body.moments;
    if (typeof m.enabled === 'boolean') extraPatch['moments.enabled'] = m.enabled;
    if (Array.isArray(m.windows)) extraPatch['moments.windows'] = m.windows.map((x) => String(x || '').trim()).filter(Boolean);
    if (Number.isFinite(m.jitterMinutes)) extraPatch['moments.jitterMinutes'] = Math.max(0, Math.min(720, Math.round(m.jitterMinutes)));
    if (Number.isFinite(m.maxPerDay)) extraPatch['moments.maxPerDay'] = Math.max(0, Math.min(20, Math.round(m.maxPerDay)));
    if (Number.isFinite(m.quietAfterMinutes)) extraPatch['moments.quietAfterMinutes'] = Math.max(0, Math.min(240, Math.round(m.quietAfterMinutes)));
    if (Number.isFinite(m.maxChars)) extraPatch['moments.maxChars'] = Math.max(20, Math.min(300, Math.round(m.maxChars)));
    if (typeof m.useModel === 'boolean') extraPatch['moments.useModel'] = m.useModel;
    // 频率预设：daily / every3Days / weekly / biweekly / monthly
    // 网页上选「每周一条」存的就是这个，比让人自己算 10080 分钟友好得多
    if (typeof m.freq === 'string' && moments.MOMENT_FREQ[m.freq]) {
      extraPatch['moments.freq'] = m.freq;
      extraPatch['moments.everyMinutes'] = moments.MOMENT_FREQ[m.freq];
    } else if (Number.isFinite(m.everyMinutes)) {
      // 没给预设就直接给分钟数；上限放到一个月（43200），不然每周一条存不进去
      extraPatch['moments.everyMinutes'] = Math.max(10, Math.min(43200, Math.round(m.everyMinutes)));
    }
    if (Number.isFinite(m.summaryDays)) extraPatch['moments.summaryDays'] = Math.max(1, Math.min(60, Math.round(m.summaryDays)));
    if (typeof m.useSummary === 'boolean') extraPatch['moments.useSummary'] = m.useSummary;
    // 别人评论她的朋友圈，回不回、回多少
    if (Number.isFinite(m.replyChance)) extraPatch['moments.replyChance'] = Math.max(0, Math.min(1, m.replyChance));
    if (Number.isFinite(m.replyMaxPerDay)) extraPatch['moments.replyMaxPerDay'] = Math.max(0, Math.min(50, Math.round(m.replyMaxPerDay)));
    if (Number.isFinite(m.replyCheckMinutes)) extraPatch['moments.replyCheckMinutes'] = Math.max(5, Math.min(1440, Math.round(m.replyCheckMinutes)));
    // 配图从哪来：让她自己用 AI 画 / 上网搜 / 先画再搜
    if (typeof m.imageSource === 'string' && ['ai', 'search', 'auto'].includes(m.imageSource.trim())) {
      extraPatch['moments.imageSource'] = m.imageSource.trim();
    }
    if (typeof m.imageModel === 'string' && m.imageModel.trim()) {
      extraPatch['moments.imageModel'] = m.imageModel.trim().slice(0, 60);
    }
    if (typeof m.imageApiKey === 'string') {
      // 空字符串也要能存（清掉），所以不判真值
      extraPatch['moments.imageApiKey'] = m.imageApiKey.trim().slice(0, 200);
    }
    if (Array.isArray(m.kinds)) {
      const kinds = m.kinds.filter((k) => moments.MOMENT_KINDS.includes(k));
      if (kinds.length) extraPatch['moments.kinds'] = kinds;
    }
  }
  // 她的照片：前缀/后缀词、参考图开关、模型开关（/persona 照片卡与 /debug 都从这里改）
  if (body.image && typeof body.image === 'object') {
    const g = body.image;
    if (typeof g.promptPrefix === 'string') extraPatch['image.promptPrefix'] = g.promptPrefix.trim().slice(0, 2000);
    if (typeof g.promptSuffix === 'string') extraPatch['image.promptSuffix'] = g.promptSuffix.trim().slice(0, 2000);
    // 注：她常去的场景现在是一组图片（/api/persona/scenes 上传），不再走这个文字列表。
    // 这里保留 image.places 的兼容处理，给还没传场景图、只想用默认房间名的老配置。
    if (Array.isArray(g.places)) {
      const list = [];
      for (const raw of g.places) {
        const name = String(raw || '').trim().slice(0, 20);
        // 去重 + 去空 + 上限 20 个：提示词里塞太多地点反而会让模型把几个房间拼在一起
        if (name && !list.includes(name)) list.push(name);
        if (list.length >= 20) break;
      }
      extraPatch['image.places'] = list;
    }
    if (typeof g.refMode === 'string' && ['auto', 'off'].includes(g.refMode.trim())) extraPatch['image.refMode'] = g.refMode.trim();
    if (typeof g.enabled === 'boolean') extraPatch['image.enabled'] = g.enabled;
    if (typeof g.mode === 'string' && ['command', 'chat'].includes(g.mode.trim())) extraPatch['image.mode'] = g.mode.trim();
    if (typeof g.provider === 'string' && ['dashscope', 'ark', 'openai'].includes(g.provider.trim())) extraPatch['image.provider'] = g.provider.trim();
    if (typeof g.model === 'string') extraPatch['image.model'] = g.model.trim().slice(0, 80);
    // 2026-12-06 复检修复（BUG-SET-01/02）：下面这两项 /api/settings 一直支持，但
    // 这里（/persona 照片卡、/debug 共用的保存入口）漏了白名单 —— 于是控件提交
    // 「wan2.5-i2i-preview-AUDIT」「https://audit.example.invalid/v1」全是 200 ok:true，
    // 读回来却还是旧值/空串：**静默吞掉用户输入还报成功**（实测 edge_cases.json）。
    // 现在补齐，并吞掉首尾空白；空串 = 显式清空回默认。
    if (typeof g.i2iModel === 'string') extraPatch['image.i2iModel'] = g.i2iModel.trim().slice(0, 80);
    if (typeof g.baseUrl === 'string') {
      const bu = g.baseUrl.trim().slice(0, 300);
      // 校验和主模型 baseUrl 一致：要么空（用官方端点），要么是合法 http(s) 地址
      if (bu && !/^https?:\/\/[^\s]+$/i.test(bu)) throw new Error('图片接口地址要以 http:// 或 https:// 开头');
      extraPatch['image.baseUrl'] = bu;
    }
    if (typeof g.size === 'string') extraPatch['image.size'] = g.size.trim().slice(0, 20);
    if (Number.isFinite(g.maxPerDay)) extraPatch['image.maxPerDay'] = Math.max(0, Math.min(200, Math.round(g.maxPerDay)));
    if (Number.isFinite(g.cooldownMinutes)) extraPatch['image.cooldownMinutes'] = Math.max(0, Math.min(120, Math.round(g.cooldownMinutes)));
    if (typeof g.apiKey === 'string') {
      // 空 = 不改（网页上看不到已存的 Key，不能一保存就清掉）；「clearKey」才显式清
      const k = g.apiKey.trim();
      if (k) extraPatch['image.apiKey'] = k.slice(0, 200);
      // 2026-12-06 修复（BUG-SET-03）：以前写 '' 会被 applyConfigPatch 的
      // 「密钥留空=不改」规则吞掉，清 Key 永远清不掉却回 ok:true。改用哨兵。
      else if (g.clearKey === true) extraPatch['image.apiKey'] = CLEAR_SECRET;
    }
    // 2026-11-27：支持写引用，不再要求网页把明文 Key 存进 config.json
    if (typeof g.apiKeyRef === 'string') extraPatch['image.apiKeyRef'] = g.apiKeyRef.trim().slice(0, 200);
    if (typeof g.allowLegacyFallback === 'boolean') extraPatch['image.allowLegacyFallback'] = g.allowLegacyFallback;
  }
  if (body.friend && typeof body.friend === 'object') {
    const f = body.friend;
    if (typeof f.enabled === 'boolean') extraPatch['friend.enabled'] = f.enabled;
    if (typeof f.autoAccept === 'boolean') extraPatch['friend.autoAccept'] = f.autoAccept;
    if (Array.isArray(f.acceptKeywords)) extraPatch['friend.acceptKeywords'] = f.acceptKeywords.map((x) => String(x || '').trim()).filter(Boolean);
    if (Array.isArray(f.denyKeywords)) extraPatch['friend.denyKeywords'] = f.denyKeywords.map((x) => String(x || '').trim()).filter(Boolean);
    if (typeof f.addGreeting === 'string') extraPatch['friend.addGreeting'] = f.addGreeting.trim().slice(0, 60);
    if (Number.isFinite(f.maxAddPerDay)) extraPatch['friend.maxAddPerDay'] = Math.max(0, Math.min(20, Math.round(f.maxAddPerDay)));
    if (Number.isFinite(f.checkEveryMinutes)) extraPatch['friend.checkEveryMinutes'] = Math.max(5, Math.min(1440, Math.round(f.checkEveryMinutes)));
  }
  if (Object.keys(extraPatch).length) {
    try {
      applyConfigPatch(runtime, extraPatch);
    } catch (e) {
      runtime.logger.warn(`朋友圈 / 好友设置没写进 config.json：${e.message}`);
      throw new Error('设置没存下来：' + e.message);
    }
  }
  if (Object.keys(groupPatch).length) {
    try {
      applyConfigPatch(runtime, groupPatch);
    } catch (e) {
      runtime.logger.warn(`群聊设置没写进 config.json：${e.message}`);
      if (typeof groupPatch['group.requireAt'] === 'boolean') config.group.requireAt = groupPatch['group.requireAt'];
      if (typeof groupPatch['group.freeChat'] === 'boolean') config.group.freeChat = groupPatch['group.freeChat'];
      if (Number.isFinite(groupPatch['group.freeChatChance'])) config.group.freeChatChance = groupPatch['group.freeChatChance'];
      if (Number.isFinite(groupPatch['group.importantChance'])) config.group.importantChance = groupPatch['group.importantChance'];
    }
  }
  llm.reload();
  const mode = llm.isMock ? '演示' : `${llm.providerLabel} · ${llm.model}`;
  runtime.logger.info(`设置已更新：${mode}`);
  return {
    ok: true,
    status: statusPayload(runtime),
    settings: {
      mock: llm.isMock,
      provider: llm.provider,
      providerLabel: llm.providerLabel,
      needsKey: llm.needsKey,
      model: llm.model,
      baseUrl: llm.baseUrl,
      keyMasked: maskKey(resolveRuntime(config).apiKey),
      userName: String(loadSettings(config).userName || ''),
      // 保存后前端立刻能把「看图 Key 已存」显示出来
      vision: vision.status(config),
    },
  };
}



/* ------------------------------------------------------------------ */
/* 静态文件                                                            */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 动作排队接口的鉴权（2026-11-22 检查报告 P3-13）                      */
/* ------------------------------------------------------------------ */
/*
 * 背景：/api/act 能把「拍一拍 / 加好友 / 发朋友圈 / 同意好友」塞进队列，
 * 但以前任何能访问到这个端口的程序都能直接 POST 进来（webhook 反而有 token）。
 * 服务只监听 127.0.0.1，风险有限，但本机任何脚本/浏览器扩展照样能调。
 *
 * 做法：一份进程级 token（落盘 data/api-token，重启后复用），
 *   - 只有「本机打开的本站页面」能通过 /api/act-token 拿到它：
 *     要求 Origin/Referer 同源 + 带 X-Whale-Page 头；
 *   - 用 token 调用 /api/act 时必须再带 X-Whale-Page 头 ——
 *     别的网页就算骗到了 token，也发不出自定义头（跨域会被预检拦掉）。
 * 桥接端不用 token：它走 /api/act/take 和 /api/act/done，用 x-whale-bridge 头区分。
 */
const actTokenCache = { token: '', file: '' };

function actTokenFile(runtime) {
  const dir = (runtime.config.paths && runtime.config.paths.dataDir) || projectRoot();
  return path.join(dir, 'api-token');
}

function getActToken(runtime) {
  const file = actTokenFile(runtime);
  if (actTokenCache.token && actTokenCache.file === file) return actTokenCache.token;
  let token = '';
  try {
    token = String(fs.readFileSync(file, 'utf8') || '').trim();
  } catch { token = ''; }
  if (!/^[A-Za-z0-9_-]{16,}$/.test(token)) {
    token = crypto.randomBytes(24).toString('base64url');
    try {
      // 2026-12-07（t5 二）：口令文件也走原子写 —— 断电留下空文件会让
      // 「网页拿到的 token」和「桥接读到的 token」不一致，所有动作请求 403。
      safeFile.writeFileAtomic(file, token, { encoding: 'utf8', mode: 0o600 });
    } catch (err) {
      runtime.logger && runtime.logger.warn('动作 token 没落盘（重启后会换新，网页刷新即可）：' + (err && err.message));
    }
  }
  actTokenCache.token = token;
  actTokenCache.file = file;
  return token;
}

/** Origin/Referer 的主机名是不是「本机/内网可信名字」（不看到端口） */
function isTrustedOriginHost(runtime, hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  if (!h) return false;
  // 复用 Host 白名单那套判定：造一个假 req 太别扭，这里直接调底层逻辑
  const proxy = { headers: { host: h } };
  return isTrustedHost(runtime, proxy);
}

/** 请求是不是「本站网页」自己发的：同源 Origin/Referer + 带页面标记头 */
function isSameOriginPage(runtime, req) {
  if (String(req.headers['x-whale-page'] || '') !== '1') return false;
  const host = String(req.headers.host || '');
  if (!host) return false;
  const candidate = String(req.headers.origin || req.headers.referer || '');
  if (!candidate) return false;   // 没有 Origin/Referer 的（脚本、curl）一律不算页面
  try {
    const o = new URL(candidate);
    // 2026-11-26 审计复核：光比 host 不够（两边都能伪造），Origin 的主机名
    // 还必须真的是本机/内网名字。
    return String(o.host) === host && isTrustedOriginHost(runtime, o.hostname);
  } catch {
    return false;
  }
}

/**
 * 桥接端身份校验（/api/act/take、/api/act/done 用）。
 * 2026-11-25 审计修复（发现 1/2/H-03）：以前这两个接口完全裸奔，
 * 本机任意进程可以抢走任务、伪造「完成」回执虚增加好友计数。
 * 现在要求带 x-whale-bridge 头 + 值等于服务端动作 token
 * （token 落盘 data/api-token，桥接端与网页共用同一份）。
 * 2026-11-25 20:1x 二次修正（回归修复）：examples/wechatauto_bridge.py 的
 * /api/act/take（9618 行）与 /api/act/done（9638/9654 行）原本不带任何头，
 * 加锁后桥接会一律 403、拍一拍/加好友/发朋友圈全废。桥接侧已补
 * X-Whale-Bridge + X-Whale-Token 头，这里再留一条「回环直连放行」的窗口，
 * 让还没重启的旧桥接进程不至于断线；两者都不满足才拒绝。
 */
function checkBridgeAuth(runtime, req) {
  const want = getActToken(runtime);
  const isBridge = String(req.headers['x-whale-bridge'] || '') === '1';
  const got = String(req.headers['x-whale-token'] || '');
  if (isBridge && want && got === want) return null;
  // 兼容窗口（2026-11-25 20:xx 加的）：老的桥接进程调 /api/act/take、/api/act/done
  // 时不带任何头，所以对「回环直连」继续放行，否则服务一重启桥接轮询就全 403。
  //
  // 2026-11-26 审计复核（第二轮自查）：这个兼容窗口会把当天加的鉴权整个抵消掉 ——
  // 本机任何进程（含被 CSRF 的浏览器进程）都能无凭证抢任务、伪造「完成」回执。
  // 现在改成**有开关的**兼容窗口：默认仍然放行（不让用户升级后桥接静默失效），
  // 但只要 data/api-token 存在且桥接已经能带 token，就应该把它关掉：
  //   在 config.json 里加 "server": { "strictBridgeAuth": true } 即彻底关闭。
  // 另外记录一个「还在用无凭证回环」的计数器，/api/status 里能看见，
  // 方便确认桥接升级完了再切严格模式。
  const srv = (runtime.config && runtime.config.server) || {};
  if (srv.strictBridgeAuth === true) {
    return '动作队列接口要鉴权：请带 x-whale-bridge: 1 + x-whale-token 头（重启一次桥接即可自动带上）';
  }
  const remote = String((req.socket && req.socket.remoteAddress) || '');
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (loopback) {
    // 只统计「没带对凭证」的回环请求，给运维一个「旧桥接还在跑」的信号
    runtime.bridgeAuthCompatHits = (runtime.bridgeAuthCompatHits || 0) + 1;
    return null;
  }
  return '动作队列接口要鉴权：请带 x-whale-bridge: 1 + x-whale-token 头（重启一次桥接即可自动带上）';
}

/**
 * /api/act POST 的鉴权。
 * 返回 null 表示放行，否则返回错误消息。
 * 2026-11-25 审计修复（发现 3/H-01）：删掉「回环无 Origin 即放行」的后门分支 ——
 * 以前本机任意脚本/扩展可以无凭证排队发朋友圈、加好友。
 * 现在只认一条路：本站页面带 token + X-Whale-Page 头。
 * 本机脚本要调动作，请先 GET /api/act-token 拿 token，再带
 * X-Whale-Page: 1 + X-Whale-Token: <token> 两个头调用。
 */
function checkActAuth(runtime, req) {
  const want = getActToken(runtime);
  const got = String(req.headers['x-whale-token'] || '');
  if (got && got === want && isSameOriginPage(runtime, req)) return null;
  // 兼容窗口：本机脚本直连（无 Origin）但带了正确 token，也放行。
  // 跨站网页拿不到 token、也发不出 X-Whale-Page 头，依然会被拦。
  if (got && got === want) return null;
  return '动作接口要鉴权：请从网页上操作，或先 GET /api/act-token 拿 token 再带 X-Whale-Page/X-Whale-Token 头调用';
}

function serveStatic(runtime, req, res, urlPath) {
  const { config, logger } = runtime;
  const webDir = config.paths.webDir;
  const rel = urlPath === '/' ? 'index.html' : urlPath === '/debug' ? 'debug.html' : urlPath === '/persona' ? 'persona.html' : urlPath === '/stickers' ? 'stickers.html' : urlPath === '/profiles' ? 'profiles.html' : urlPath === '/tts' ? 'tts.html' : urlPath === '/accounts' ? 'accounts.html' : urlPath === '/moments' ? 'moments.html' : urlPath === '/friends' ? 'friends.html' : urlPath === '/models' ? 'models.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.resolve(webDir, rel);
  // 2026-11-25 审计修复（发现 29）：以前 startsWith(webDir) 没有路径分隔符边界，
  // 「webDir 之外同名前缀目录」能绕过；现在要求 filePath 要么正好是 webDir，
  // 要么紧跟一个 \ 或 /，同时拒绝路径里的 ..（decode 之后可能变出来）。
  // 2026-11-25 20:2x 修正：原写法把 withSep 加在 filePath 上（filePath + sep），
  // 于是 filePath.startsWith(filePath + sep) 永远为假 → 整站静态页全 403、
  // 重启后 9 个页面一个都打不开。边界必须挂在 webDir 上。
  const webWithSep = path.resolve(webDir) + path.sep;
  const webRoot = path.resolve(webDir);
  if (!(filePath === webRoot || filePath.startsWith(webWithSep)) || rel.includes('..')) {
    return json(res, 403, { ok: false, error: '不让访问这个路径' });
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (urlPath === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      return json(res, 404, { ok: false, error: '找不到这个页面' });
    }
    // 2026-11-26 第二轮审计修复（R2-01）：静态资源也走 gzip。
    // debug.html 97.5KB、profiles.html 82.3KB、stickers.html 53.2KB 都是纯文本，
    // 压完普遍是 15-20%，手机上打开快很多。
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    return writeMaybeGzip(req, res, 200, { 'Content-Type': type, 'Cache-Control': 'no-cache' }, data);
  });
}

/* ------------------------------------------------------------------ */
/* 主处理函数                                                          */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 全站 API 防线（2026-11-25 审计修复：发现 5/H-04/H-05/H-13）          */
/* ------------------------------------------------------------------ */
/*
 * 以前只有 /api/act 有鉴权，其余 100 个 /api/* 端点全部裸奔：
 *   - 恶意网页可以用 Content-Type: text/plain 的「简单请求」CSRF 触发
 *     任意 POST 接口（清记忆、改配置、加好友、排朋友圈），不触发 CORS 预检；
 *   - /api/config 能把 gateway.wechat.outboundUrl 改到攻击者服务器，
 *     之后所有微信回复持续外泄。
 *
 * 现在统一三道闸（对纯本机 curl/脚本依旧友好，不影响桥接）：
 *   ① 写接口（POST/PUT/DELETE）必须 Content-Type: application/json
 *      —— text/plain 简单请求 CSRF 直接 415；
 *   ② 写接口必须带 Origin/Referer 同源，或来自回环地址且完全无 Origin
 *      （本机脚本直连）—— 跨站页面必带跨域 Origin，一律 403；
 *   ③ 敏感配置命名空间（gateway. 与 server. 开头、admin.spell 等能改微信收发
 *      通道或监听地址的字段）在 /api/config POST 里要求 X-Whale-Page: 1
 *      头（本站页面才有）—— 纯脚本误改通道的路径也被堵上。
 */
const SENSITIVE_CONFIG_PREFIXES = ['gateway.', 'server.', 'admin.spell', 'paths.'];

/**
 * 2026-11-27 复检修复（S02-27 / B02）：
 * 旧逻辑只做 Object.keys(patch).some(k => k.startsWith('gateway.'))，
 * 于是 patch key 写成 "gateway"（不带点，值是一整个对象）就能绕过 403，
 * 实测把 gateway.wechat.enabled 改成了 false。
 * 现在把 patch 递归展开成所有 dotted path，再逐条判断：
 *   - "gateway" / "gateway.wechat.enabled" 都算敏感；
 *   - 空对象 "gateway": {} 也按根名命中，不给绕过留缝。
 */
function collectPatchPaths(value, prefix, out) {
  const p = String(prefix || '');
  out.push(p);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) {
      collectPatchPaths(v, p ? `${p}.${k}` : String(k), out);
    }
  }
  return out;
}

function sensitivePatchPaths(patch) {
  const roots = SENSITIVE_CONFIG_PREFIXES.map((x) => String(x).replace(/\.$/, ''));
  const paths = collectPatchPaths(patch, '', []);
  return paths.filter((p) => p && roots.some((root) => p === root || p.startsWith(root + '.')));
}

// 2026-11-27 复检修复（D08）：拒绝原型污染键，避免 __proto__/constructor/prototype
// 经 applyConfigPatch → setByPath 污染对象原型。
function hasUnsafePatchKey(value) {
  if (!value || typeof value !== 'object') return false;
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') return true;
    if (v && typeof v === 'object' && hasUnsafePatchKey(v)) return true;
  }
  return false;
}


/**
 * Host 头白名单（2026-11-26 审计修复：DNS rebinding）。
 *
 * 以前所有「同源」判断都是拿 Origin 的 host 和 req.headers.host 比 —— 两者都由
 * 请求方决定。攻击者把自己的域名 evil.com 解析到 127.0.0.1，浏览器访问
 * http://evil.com:8787，于是 Host 和 Origin 都是 evil.com:8787，「同源」判定通过，
 * 恶意页面就能读 /api/config、拿 /api/act-token、改 gateway.*、排发朋友圈。
 * 实测：伪造 Host + Origin + X-Whale-Page 可以把 gateway.wechat.enabled 改掉（200）。
 *
 * 修法：Host 的主机名必须是本机名字（或用户在 config.json 里显式绑定的 host）。
 * 端口不参与判断 —— 端口随时可能变（port=0 随机分配、测试起临时端口），
 * 而 DNS rebinding 的破绽在主机名，不在端口。
 */
function isTrustedHost(runtime, req) {
  const raw = String(req.headers.host || '').trim().toLowerCase();
  if (!raw) return false;
  let hostname = raw;
  if (raw.startsWith('[')) {
    // IPv6 字面量：[::1]:8787
    const end = raw.indexOf(']');
    hostname = end > 0 ? raw.slice(0, end + 1) : raw;
  } else {
    const colon = raw.lastIndexOf(':');
    if (colon > 0) hostname = raw.slice(0, colon);
  }
  const localNames = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0.0.0.0']);
  if (localNames.has(hostname)) return true;
  // 用户显式在 config.json 里把服务绑到某个内网 IP（比如 192.168.1.10）时，
  // 那个地址也得能访问，否则改完配置自己就进不去了。
  const configured = String((((runtime.config || {}).server || {}).host) || '').trim().toLowerCase();
  if (configured && hostname === configured) return true;
  // 局域网 IP 直连（用户在别的设备上打开时常见）：127/8、10/8、192.168/16、172.16-31/12、169.254/16
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (/^(10\.\d{1,3}|192\.168\.\d{1,3}|172\.(1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  return false;
}

/**
 * 浏览器「跨站」请求的硬闸（2026-11-26 审计修复：GET 型花钱接口的 CSRF）。
 *
 * 写接口有 checkWriteGuard 把关，但一批 GET 接口本身有副作用 ——
 * /api/moments/compose 会调一次大模型、/api/moments/image?mode=ai 会真的画一张图、
 * /api/share、/api/digest、/api/care 同样会生成内容。恶意页面只要
 * `<img src="http://127.0.0.1:8787/api/moments/image?mode=ai&q=...">`
 * 就能让这台机器反复调付费接口 —— GET 不需要预检，也不受 CORS 限制（读不到响应，
 * 但请求已经打出去了，钱已经花了）。
 *
 * 现代浏览器对这类请求一定会带 Sec-Fetch-Site: cross-site / same-site。
 * 直接拒掉，比逐个接口改成 POST 更彻底，也不影响本机脚本与桥接（它们不带这个头）。
 */
function isCrossSiteFetch(req) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  return site === 'cross-site' || site === 'same-site';
}

function isLoopbackRemote(req) {
  const remote = String((req.socket && req.socket.remoteAddress) || '');
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

/** 同源判定：Origin/Referer 的 host 与请求 host 一致（跨站网页必带跨域 Origin） */
function isSameOriginRequest(runtime, req) {
  const host = String(req.headers.host || '');
  if (!host) return false;
  const candidate = String(req.headers.origin || req.headers.referer || '');
  if (!candidate) return false;
  try {
    const o = new URL(candidate);
    // 2026-11-26 审计复核：Host 与 Origin 都是请求方说了算，必须额外要求 Origin
    // 真的指向本机/内网名字（Host 白名单已在入口把关，这里是第二道）
    return String(o.host) === host && isTrustedOriginHost(runtime, o.hostname);
  } catch {
    return false;
  }
}

/**
 * 写接口（POST/PUT/DELETE）统一防线。
 * 返回 null 放行，否则返回 { status, error }。
 */
function checkWriteGuard(runtime, req) {
  const ct = String(req.headers['content-type'] || '');
  // 2026-11-26 审计修复（第二轮自查）：以前写成 `if (ct && !json)`，
  // 于是「完全不带 Content-Type」的写请求被放行 —— 裸 socket 直接把 JSON 塞进
  // body 就能改配置（实测 200）。现在改成：**带 body 就必须是 application/json**。
  // 空 body 的写请求（比如一次 POST 只当触发器）仍然放行，不影响现有调用。
  const hasBody = Number(req.headers['content-length'] || 0) > 0 || Boolean(req.headers['transfer-encoding']);
  if (hasBody && !/application\/json/i.test(ct)) {
    return { status: 415, error: '写接口只收 application/json（防跨站简单请求）' };
  }
  // 浏览器发的写请求一定带 Origin/Referer：跨站的直接拒；
  // 同源页面放行；本机脚本（无任何 Origin 头 + 回环）也放行，桥接不受影响。
  if (req.headers.origin || req.headers.referer) {
    if (!isSameOriginRequest(runtime, req)) {
      return { status: 403, error: '跨站请求一律拒绝' };
    }
    return null;
  }
  if (!isLoopbackRemote(req)) {
    return { status: 403, error: '无来源的写请求只允许本机直连' };
  }
  return null;
}

/**
 * 2026-12-06 复检修复（S5）：/api/settings POST 以前完全没有鉴权 ——
 * 本机任意进程、或用 DNS rebinding 骗过 Host 白名单的页面，一句 POST 就能改
 * provider / Key / 画图模型并真实落盘（实测无 token 也 200 且写盘成功），
 * 而同样能改配置的 /api/config POST 是要求 X-Whale-Page 或 X-Whale-Token 的。
 * 现在两边口径统一：本站页面（X-Whale-Page: 1 + 同源 Origin）或本机脚本
 * （先 GET /api/act-token 拿 X-Whale-Token）二选一。
 * 网页里所有 /api/settings 调用点都已带 X-Whale-Page: 1（app.js / persona /
 * moments / friends / debug），本机脚本走 token，不受影响。
 */
function checkSettingsWriteAuth(runtime, req) {
  const pageHead = String(req.headers['x-whale-page'] || '');
  const tokenHead = String(req.headers['x-whale-token'] || '');
  if (pageHead === '1' && isSameOriginPage(runtime, req)) return null;
  if (tokenHead) {
    try {
      if (tokenHead === getActToken(runtime)) return null;
    } catch { /* 拿不到 token 就当没过 */ }
  }
  return '改设置要鉴权：从本站页面操作（页面会自动带 X-Whale-Page 头），或先 GET /api/act-token 拿 token 再带 X-Whale-Token 头调用';
}

function createHandler(runtime) {
  const { config, logger, gateways } = runtime;

  return async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      return json(res, 400, { ok: false, error: '这个地址不太对' });
    }
    let pathname = '';
    try {
      // 2026-11-25 审计修复（发现 30）：decodeURIComponent 可能对坏编码序列抛
      // URIError，以前在 try 外面 —— 一个 %E0%4%B8 这样的坏 URL 就能把进程带崩
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return json(res, 400, { ok: false, error: '这个地址不太对' });
    }
    const method = req.method || 'GET';
    // 2026-11-26 第二轮审计修复（R2-01）：记下这个请求能不能收 gzip。
    // json() 与 serveStatic() 都是「先算好整个 body 再一次性写」的，
    // 所以可以在这里一次性决定，不用做流式压缩。
    res._acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    res._req = req;

    try {
      if (pathname === '/healthz') return json(res, 200, { ok: true, up: true });

      // —— Host 白名单（2026-11-26 审计修复：DNS rebinding）——
      // 放在最前面：Host 不可信时，后面所有「Origin.host === Host」的同源判断都是假的。
      // webhook 也一并拦：桥接与本机脚本用的都是 127.0.0.1 / localhost，不会受影响。
      if (!isTrustedHost(runtime, req)) {
        runtime.logger.warn(`拒了一个 Host 不可信的请求：${req.headers.host || '(空)'} ${method} ${pathname}`);
        return json(res, 403, {
          ok: false,
          error: '只接受本机地址访问（127.0.0.1 / localhost）。如果你的域名解析到了这台机器，请改用 http://127.0.0.1:' +
            (Number((runtime.config.server || {}).port) || 8787),
        });
      }

      // —— 跨站 GET 的硬闸（2026-11-26 审计修复）——
      // 一批 GET 接口有副作用（调大模型 / 画图 / 发内容），<img src> 就能触发，见函数注释。
      // 2026-11-26 复核：webhook 也一并拦 —— 浏览器跨站 POST /webhook/wechat 是
      // 「简单请求」不触发预检，再配上默认口令（change-me-wechat）就能伪造一条微信消息，
      // 让她真的回出去。真正的 webhook 调用方（桥接 / 第三方服务器）不会带 Sec-Fetch-Site。
      if (isCrossSiteFetch(req)) {
        runtime.logger.warn(`拒了一个跨站请求（Sec-Fetch-Site=${req.headers['sec-fetch-site']}）：${method} ${pathname}`);
        return json(res, 403, { ok: false, error: '不接受别站页面发来的请求' });
      }

      // —— 全站写接口防线（webhook 由 gateway token 自己把关，不在这里拦）——
      if (method !== 'GET' && method !== 'HEAD' && !pathname.startsWith('/webhook/')) {
        const guard = checkWriteGuard(runtime, req);
        if (guard) {
          runtime.logger.warn(`写接口防线拦截：${method} ${pathname}（${guard.error}）`);
          return json(res, guard.status, { ok: false, error: guard.error });
        }
      }

      if (pathname === '/api/status' && method === 'GET') {
        return json(res, 200, statusPayload(runtime));
      }

      if (pathname === '/api/settings') {
        if (method === 'GET') return handleSettingsGet(runtime, res);
        if (method === 'POST') {
          // 2026-12-06 修复（S5）：设置能改 provider/Key/模型，必须和 /api/config 同级别鉴权
          const denied = checkSettingsWriteAuth(runtime, req);
          if (denied) {
            runtime.logger.warn(`拒了一个未鉴权的设置写入：${method} ${pathname}`);
            return json(res, 403, { ok: false, error: denied });
          }
          const body = await readBody(req);
          try {
            const data = await applySettings(runtime, body);
            return json(res, 200, data);
          } catch (err) {
            return json(res, 400, { ok: false, error: err.message });
          }
        }
        return json(res, 405, { ok: false, error: '这个接口不支持这种请求方式' });
      }

      /* ---------------------------------------------------------------- */
      /* 能力中心（2026-12-06）                                            */
      /*                                                                */
      /* 用户的问题：「我切换新的语音 API 之后怎么办？图生图套什么模型、    */
      /* 模型 API 自主导入这种，你想想办法完完全全设计。」                 */
      /*                                                                */
      /* 设计：                                                          */
      /*   GET  /api/hub               —— 看：5 项能力各用哪家/哪个模型/    */
      /*                                  Key 有没有、从哪来的             */
      /*   POST /api/hub/keys          —— 管 Key：一家一把，填/清/测       */
      /*   POST /api/hub/use           —— 换家：一次把服务商+模型+尺寸     */
      /*                                  全切好，不适用的参数自动纠正     */
      /*   GET  /api/hub/models        —— 拉模型列表（能拉就拉，拉不到用   */
      /*                                  内置候选）                      */
      /*   POST /api/hub/import        —— 粘一段 JSON / curl，自动认出      */
      /*                                  服务商、地址、模型、Key 并灌进来 */
      /*   POST /api/hub/test          —— 真发一次请求验证这家通不通       */
      /* ---------------------------------------------------------------- */
      if (pathname === '/api/hub' && method === 'GET') {
        try {
          return json(res, 200, { ok: true, ...providers.capabilityStatus(config) });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      /* ---------------------------------------------------------------- */
      /* 看视频（2026-12-09 t7）：只读。                                   */
      /*                                                                  */
      /* 网页「能力中心」要能显示「看视频这一项现在能不能用」：            */
      /*   ffmpeg 有没有 / 语音识别 Key 有没有 / 看图 Key 有没有。         */
      /* 纯只读，不写任何东西，不发起网络请求（video.status() 只查本地）。  */
      /* ---------------------------------------------------------------- */
      if (pathname === '/api/video/status' && method === 'GET') {
        try {
          const v = loadVideoLib();
          return json(res, 200, { ok: true, video: v.status(config) });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      if (pathname === '/api/hub/keys' && method === 'POST') {
        const denied = checkSettingsWriteAuth(runtime, req);
        if (denied) {
          runtime.logger.warn(`拒了一个未鉴权的 Key 写入：${method} ${pathname}`);
          return json(res, 403, { ok: false, error: denied });
        }
        try {
          const body = await readBody(req);
          const providerId = String((body && body.provider) || '').trim();
          if (!providerId) return json(res, 400, { ok: false, error: '要说明是哪一家的 Key（provider）' });
          if (typeof body.apiKey !== 'string' && typeof body.clear !== 'boolean') {
            return json(res, 400, { ok: false, error: '要么给 apiKey（填/换），要么给 clear:true（清掉）' });
          }
          const next = providers.saveProviderKey(config, providerId, body.clear === true ? '' : body.apiKey);
          const pid = next.provider;
          // 填了 Key 之后「演示模式」要立刻关掉（有 Key 还在说内置台词是最迷惑的）
          if (next.present && pid === providers.normalizeProviderId(loadSettings(config).provider)) {
            saveSettings(config, { mock: false });
            // 2026-12-09 实测修复（P0 假返还）：这里原来写的是 `llm.reload()`，
            // 但 handler 里从来没有 `llm` 这个变量（llm 在 runtime 上），于是必崩
            // `ReferenceError: llm is not defined`，被 catch 包成 400「没存上：llm is not defined」。
            // 结果：Key 其实已经写进 settings 了，但网页上永远显示「没存上」——
            // 用户会反复重填，并且以为这家不能用。
            runtime.llm.reload();
          }
          runtime.logger.info(`能力中心：${next.present ? '已保存' : '已清除'}「${pid}」的 Key`);
          return json(res, 200, { ok: true, key: next, hub: providers.capabilityStatus(config) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      if (pathname === '/api/hub/use' && method === 'POST') {
        const denied = checkSettingsWriteAuth(runtime, req);
        if (denied) {
          runtime.logger.warn(`拒了一个未鉴权的换家操作：${method} ${pathname}`);
          return json(res, 403, { ok: false, error: denied });
        }
        try {
          const body = await readBody(req);
          const capId = String((body && body.capability) || '').trim();
          const providerId = String((body && body.provider) || '').trim();
          if (!providers.CAPABILITIES[capId]) {
            return json(res, 400, { ok: false, error: `不认识的能力「${capId}」，可选：${Object.keys(providers.CAPABILITIES).join(' / ')}` });
          }
          if (!providerId) return json(res, 400, { ok: false, error: '要说明换成哪一家（provider）' });
          const built = providers.buildSwitchPatch(capId, providerId, {
            model: typeof body.model === 'string' ? body.model : undefined,
            baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
            size: typeof body.size === 'string' ? body.size : undefined,
            i2iModel: typeof body.i2iModel === 'string' ? body.i2iModel : undefined,
            voice: typeof body.voice === 'string' ? body.voice : undefined,
            customUrl: typeof body.customUrl === 'string' ? body.customUrl : undefined,
          });
          // 聊天走 settings.json（和网页设置面板同一个入口），其它走 config.json
          if (capId === 'chat') {
            saveSettings(config, built.settings);
            runtime.llm.reload();
          } else {
            applyConfigPatch(runtime, built.settings);
          }
          const status = providers.capabilityStatus(config);
          const cap = status.capabilities[capId];
          runtime.logger.info(`能力中心：${cap.label} 换成「${cap.providerLabel}」，模型 ${cap.model || '（默认）'}`);
          // 换完立刻把「这家有没有 Key」讲清楚，别让人点完才发现没 Key
          return json(res, 200, {
            ok: true,
            capability: capId,
            applied: built.settings,
            status: cap,
            warning: cap.keyPresent ? '' : `已经换成「${cap.providerLabel}」，但这家还没填 Key。去下面的 Key 区填一把，或者点「测试」看能不能用。`,
            hub: status,
          });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      if (pathname === '/api/hub/models' && method === 'GET') {
        try {
          const q = new URL(req.url, 'http://localhost');
          const capId = String(q.searchParams.get('capability') || '').trim();
          const providerId = String(q.searchParams.get('provider') || '').trim();
          if (!providers.CAPABILITIES[capId]) return json(res, 400, { ok: false, error: '不认识的能力：' + capId });
          const got = await providers.listModels(config, capId, providerId);
          return json(res, 200, { ok: true, capability: capId, provider: providers.normalizeProviderId(providerId), ...got });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      if (pathname === '/api/hub/import' && method === 'POST') {
        const denied = checkSettingsWriteAuth(runtime, req);
        if (denied) {
          runtime.logger.warn(`拒了一个未鉴权的导入：${method} ${pathname}`);
          return json(res, 403, { ok: false, error: denied });
        }
        try {
          const body = await readBody(req);
          const text = String((body && (body.text || body.raw)) || '');
          const parsed = providers.parseImport(text);
          const capId = String((body && body.capability) || parsed.capability || '').trim();
          if (!parsed.provider && !capId) {
            return json(res, 400, { ok: false, error: '没认出这是哪一家。可以在 JSON 里写 {"provider":"dashscope"}，或者把接口地址带上（能从域名认出来）。' });
          }
          const applied = {};
          const notes = [];
          // ① 有 Key 就先存进 Key 池（一家一把，所有能力共用）
          if (parsed.apiKey) {
            const saved = providers.saveProviderKey(config, parsed.provider, parsed.apiKey);
            applied['providerKeys.' + saved.provider] = saved.masked;
            notes.push(`Key 已存进「${(providers.KEY_PROVIDERS[saved.provider] || {}).short || saved.provider}」`);
          }
          // ② 有指定能力就顺带切过去
          if (capId) {
            if (!providers.CAPABILITIES[capId]) throw new Error(`不认识的能力「${capId}」`);
            const built = providers.buildSwitchPatch(capId, parsed.provider, {
              ...(parsed.model ? { model: parsed.model } : {}),
              ...(parsed.baseUrl ? { baseUrl: parsed.baseUrl } : {}),
            });
            if (capId === 'chat') {
              saveSettings(config, built.settings);
              runtime.llm.reload();
            } else {
              applyConfigPatch(runtime, built.settings);
            }
            Object.assign(applied, built.settings);
            notes.push(`「${providers.CAPABILITIES[capId].label}」已切到「${(providers.KEY_PROVIDERS[parsed.provider] || {}).short || parsed.provider}」`);
          }
          if (!Object.keys(applied).length) {
            return json(res, 400, { ok: false, error: '认出了服务商，但里面没有 Key、也没有说要用在哪一项能力上，没东西可导入。' });
          }
          const status = providers.capabilityStatus(config);
          runtime.logger.info(`能力中心：导入了 ${notes.join('、')}`);
          return json(res, 200, { ok: true, parsed: { provider: parsed.provider, model: parsed.model, baseUrl: parsed.baseUrl, hasKey: Boolean(parsed.apiKey) }, applied, notes, hub: status });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      if (pathname === '/api/hub/test' && method === 'POST') {
        try {
          const body = await readBody(req);
          const capId = String((body && body.capability) || '').trim();
          const cap = providers.CAPABILITIES[capId];
          if (!cap) return json(res, 400, { ok: false, error: '不认识的能力：' + capId });
          const providerId = providers.normalizeProviderId((body && body.provider) || providers.capabilityCurrent(config, capId).provider);

          if (capId === 'chat') {
            // 聊天直接用现成的探测（纯内存，不落盘）
            const probe = await runtime.llm.probe();
            return json(res, 200, {
              ok: probe.ok,
              capability: capId,
              provider: providerId,
              detail: probe.ok ? `通了：${probe.ms}ms，示例回复「${String(probe.sample || '').slice(0, 40)}」` : `不通：${probe.message || '未知原因'}`,
              probe,
            });
          }

          if (capId === 'moments') {
            // 朋友圈走 chat completions：按 moments 选的服务商构造内存客户端真发一句短提示，不落盘。
            const started = Date.now();
            const cur = providers.capabilityCurrent(config, 'moments');
            const pid = providerId || cur.provider;
            const officialBase = (providers.CAPABILITIES.moments.baseUrls || {})[pid] || '';
            const baseUrl = String(cur.baseUrl || officialBase || '').trim();
            const model = String((body && body.model) || cur.model || '').trim();
            // 同源保护：已知服务商填了非官方地址时，不把存档 Key 发过去（NR-04 同类防护）
            if (pid && pid !== 'custom' && officialBase && baseUrl) {
              let same = false;
              try { same = new URL(officialBase).origin === new URL(baseUrl).origin; } catch { same = false; }
              if (!same) {
                return json(res, 200, { ok: false, capability: capId, provider: pid, detail: `拒绝把「${pid}」的存档 Key 发到非官方地址 ${baseUrl}` });
              }
            }
            const key = providers.resolveProviderKey(config, pid, { legacy: providers.legacyCandidates(config, 'moments') });
            const patch = { provider: pid, baseUrl };
            if (model) patch.model = model;
            if (key.value) patch.apiKey = key.value;
            try {
              const client = Object.create(runtime.llm);
              const rt = resolveRuntime(config, patch);
              client.provider = rt.provider;
              client.providerLabel = rt.providerLabel;
              client.apiKey = rt.apiKey;
              client.model = rt.model;
              client.baseUrl = rt.baseUrl;
              client.temperature = 0;
              client.mock = rt.mock;
              client.needsKey = rt.needsKey;
              if (client.mock) {
                return json(res, 200, { ok: false, capability: capId, provider: pid, detail: `「${(providers.KEY_PROVIDERS[pid] || {}).short || pid}」还没填 Key，先用聊天默认模型回退` });
              }
              const sample = await client.complete({
                system: '你是连接测试助手。',
                turns: [{ role: 'user', content: '只回一个字：好' }],
                maxTokens: 8, timeoutMs: 60000,
              });
              return json(res, 200, {
                ok: true, capability: capId, provider: pid, model: rt.model, ms: Date.now() - started,
                detail: `通了：用「${rt.providerLabel}」的 ${rt.model}，${Date.now() - started}ms，示例「${String(sample || '').slice(0, 20)}」`,
              });
            } catch (err) {
              return json(res, 200, { ok: false, capability: capId, provider: pid, ms: Date.now() - started, detail: `不通：${String((err && err.message) || err)}` });
            }
          }

          if (capId === 'image') {
            // 走真实生图接口，但用一个很短的提示词，省额度
            const started = Date.now();
            const tgt = imagegen.imageTargetOf(config);
            const dir = path.join(config.paths.dataDir, 'hub-test');
            const imgCfg = config.image || {};
            // 2026-12-06：这里必须用「文生图」模型。之前错用 image.i2iModel（图生图专用）
            // 去打文生图接口，DashScope 会回 "url error, please check url!"。
            const t2iModel = tgt.provider === 'openai'
              ? (tgt.model || imagegen.DEFAULT_OPENAI_MODEL)
              : (tgt.model || imgCfg.model || imagegen.DEFAULT_MODEL);
            const out = await imagegen.generateImage({
              apiKey: tgt.apiKey,
              baseUrl: tgt.baseUrl,
              provider: tgt.provider,
              model: t2iModel,
              size: tgt.size,
              dir,
              text: '一张测试图：蓝色海洋',
              timeoutMs: 60000,
            });
            return json(res, 200, {
              ok: Boolean(out && out.ok),
              capability: capId,
              provider: providerId,
              ms: Date.now() - started,
              detail: out && out.ok ? `通了：${Math.round((Date.now() - started) / 100) / 10} 秒出了一张图（${out.file ? path.basename(out.file) : ''}）` : `不通：${(out && out.error) || '未知原因'}`,
              file: out && out.file ? path.basename(out.file) : '',
            });
          }

          if (capId === 'tts') {
            // 真合成一句最短的话
            const started = Date.now();
            const root = config.root || projectRoot();
            const py = path.join(root, 'runtime', 'python', 'python.exe');
            const script = path.join(root, 'examples', 'wechatauto_bridge.py');
            if (!fs.existsSync(py) || !fs.existsSync(script)) {
              return json(res, 200, { ok: false, capability: capId, provider: providerId, detail: '桥接端不在（缺 runtime/python/python.exe 或 examples/wechatauto_bridge.py）' });
            }
            const result = await new Promise((resolve) => {
              execFile(py, [script, '--test-tts', '你好'], { cwd: root, timeout: 60000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
                const text = `${stdout || ''}\n${stderr || ''}`;
                const em = text.match(/合成引擎[：:]\s*([^\r\n]+)/);
                const wm = text.match(/合成成功[：:]\s*([^\s（(]+(?:\.wav|\.mp3|\.m4a))/i);
                resolve({
                  ok: !err && Boolean(wm),
                  engine: em ? String(em[1]).trim() : '',
                  wav: wm ? path.basename(String(wm[1]).trim()) : '',
                  error: err ? String((err && err.message) || err) : '',
                });
              });
            });
            return json(res, 200, {
              ok: result.ok,
              capability: capId,
              provider: providerId,
              ms: Date.now() - started,
              engine: result.engine,
              wavName: result.wav,
              detail: result.ok
                ? `通了：用「${result.engine || providerId}」合成了 ${Math.round((Date.now() - started) / 100) / 10} 秒的「你好」`
                : `不通：${result.error || '合成失败'}`,
            });
          }

          if (capId === 'asr') {
            // 没有现成音频样本就不硬编：只回报「Key 有没有 + 地址通不通」
            const key = providers.resolveProviderKey(config, providerId, { legacy: providers.legacyCandidates(config, capId) });
            if (!key.value) {
              return json(res, 200, { ok: false, capability: capId, provider: providerId, detail: `「${(providers.KEY_PROVIDERS[providerId] || {}).short || providerId}」还没填 Key` });
            }
            return json(res, 200, {
              ok: true, capability: capId, provider: providerId,
              detail: `Key 已就位（${key.masked}，来自 ${key.source}）。语音识别要真有语音消息才测得出，发一条语音给桥接端就能验证。`,
            });
          }

          if (capId === 'vision') {
            const started = Date.now();
            // vision.describe 成功时直接返回字符串，失败时抛异常 —— 两种都要兜住
            try {
              const text = await vision.describe(config, { imageBase64: vision.TEST_IMAGE, mime: 'image/png', prompt: '这张图是什么颜色？一个字回答。' });
              const ms = Date.now() - started;
              return json(res, 200, {
                ok: true, capability: capId, provider: providerId, ms,
                detail: `通了：${Math.round(ms / 100) / 10} 秒，它说「${String(text || '').slice(0, 40)}」`,
              });
            } catch (err) {
              return json(res, 200, {
                ok: false, capability: capId, provider: providerId, ms: Date.now() - started,
                detail: `不通：${String((err && err.message) || err)}`,
              });
            }
          }

          return json(res, 400, { ok: false, error: '这项能力还没有测试入口' });
        } catch (err) {
          return json(res, 200, { ok: false, error: String((err && err.message) || err) });
        }
      }

      if (pathname === '/api/settings/test' && method === 'POST') {
        // 2026-11-25 审计修复（report_cfg F-04 / 发现 32）：以前这个「测试」接口
        // 会先把 body 真的 applySettings 落盘 —— 点「测试连接」就把没验证过的
        // Key/地址写进 settings.json，测完就算失败也留着。
        // 现在改成纯探测：临时把 body 套在内存副本上测，不落盘；真正的保存还是走 /api/settings。
        // 2026-12-13 NR-04：这个接口能让「存档 Key 按调用方给的 baseUrl 发出去」，和改设置同风险，
        // 必须和 /api/settings 一样要求鉴权（页面 X-Whale-Page 或本机 X-Whale-Token），
        // 不能因为 write guard 的回环放行就把探测变成免鉴权的外泄出口。
        const denied = checkSettingsWriteAuth(runtime, req);
        if (denied) {
          runtime.logger.warn(`拒了一个未鉴权的连接测试：${method} ${pathname}`);
          return json(res, 403, { ok: false, error: denied });
        }
        const body = await readBody(req);
        if (body && Object.keys(body).length) {
          // 只做和 applySettings 相同的格式校验（不落盘），填错了照样报错
          const probe = await runtime.llm.probe({ overrides: body });
          return json(res, 200, { ok: probe.ok, probe });
        }
        const probe = await runtime.llm.probe();
        return json(res, 200, { ok: probe.ok, probe });
      }

      // 「测试看图」：拿内置的 64x64 PNG 试一下 Key 通不通。
      // body.apiKey 可选 —— 网页里可以先测再保存。
      if (pathname === '/api/vision/test' && method === 'POST') {
        let vbody = {};
        try { vbody = await readBody(req); } catch { vbody = {}; }
        const override = vbody && typeof vbody.apiKey === 'string' ? vbody.apiKey.trim() : '';
        const cfg = override
          ? { ...runtime.config, vision: { ...(runtime.config.vision || {}), apiKey: override } }
          : runtime.config;
        try {
          const text = await vision.describe(cfg, {
            imageBase64: vision.TEST_IMAGE,
            mime: 'image/png',
            prompt: '这张图是什么颜色？只回答颜色。',
          });
          return json(res, 200, { ok: true, sample: String(text || '').slice(0, 60), vision: vision.status(runtime.config) });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err), vision: vision.status(runtime.config) });
        }
      }

      if (pathname === '/api/vision' && method === 'POST') {
        try {
          const body = await readBody(req);
          const text = await vision.describe(runtime.config, {
            imageBase64: body && body.image,
            mime: (body && body.mime) || 'image/jpeg',
            prompt: (body && body.prompt) || '',
          });
          return json(res, 200, { ok: true, text });
        } catch (err) {
          runtime.logger.warn('图片识别失败：' + (err && err.message));
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 主动分享：桥接定时来问「现在该不该分享」（时间窗 / 频率 / 每日上限都在 src/share.js 里算）
      if (pathname === '/api/share/due' && method === 'GET') {
        const sq = new URL(req.url, 'http://localhost');
        const last = Number(sq.searchParams.get('last') || 0);
        const sentToday = Number(sq.searchParams.get('sentToday') || 0);
        const out = share.shareDue(runtime.config, {
          lastSentTs: Number.isFinite(last) && last > 0 ? last : 0,
          sentToday: Number.isFinite(sentToday) ? sentToday : 0,
        });
        return json(res, 200, { ok: true, ...out });
      }

      if (pathname === '/api/share' && method === 'GET') {
        try {
          const shareResult = await shareForChat(runtime, url.searchParams.get('chat') || '');
          return json(res, 200, shareResult);
        } catch (err) {
          runtime.logger.warn('挑视频失败：' + (err && err.message));
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      if (pathname === '/api/digest' && method === 'GET') {
        const q = new URL(req.url, 'http://localhost');
        const since = Number(q.searchParams.get('since') || 0);
        const items = runtime.store.listDigest(since).slice(-120);
        return json(res, 200, buildDigest(items));
      }

      if (pathname === '/api/persona' && method === 'GET') {
        const plan = runtime.lifePlan || null;
        return json(res, 200, {
          ok: true,
          persona: personaStore.summary(runtime.config),
          llm: { provider: runtime.llm.provider, providerLabel: runtime.llm.providerLabel, model: runtime.llm.model, mock: runtime.llm.isMock },
          life: { hasPlan: Boolean(plan), generatedAt: plan ? plan.generatedAt : 0, identity: plan ? plan.identity : '', narrative: plan ? plan.narrative : '' },
        });
      }
      // —— 她的三张照片（童年 / 少女 / 现在）——
      if (pathname === '/api/persona/refs' && method === 'GET') {
        const cfg = runtime.config.image || {};
        return json(res, 200, {
          ok: true,
          slots: personaRefs.list(runtime.config),
          provider: String(cfg.provider || 'dashscope'),
          // 2026-12-06：人设页要能让用户直接选「用哪个模型画」，这里把当前值一起给出去
          model: String(cfg.model || ''),
          i2iModel: String(cfg.i2iModel || ''),
          size: String(cfg.size || ''),
          mode: String(cfg.mode || 'command'),
          enabled: cfg.enabled !== false,
          refMode: String(cfg.refMode || 'auto'),
          promptPrefix: String(cfg.promptPrefix || ''),
          promptSuffix: String(cfg.promptSuffix || ''),
          // 她常去的场景（2026-11-22 用户要求）：一组场景**照片**，画图时当参考图用。
          // 传图片不只是传名字：有了实拍图，她「在自己厨房做饭」每次都是同一个厨房。
          scenes: personaScenes.list(runtime.config),
          // 2026-12-11「她常穿的衣服」：一组服装参考图 + 当前穿哪套（画图时穿这套）
          wardrobe: personaWardrobe.list(runtime.config),
          keyConfigured: Boolean(imagegen.imageKeyOf(runtime.config)),
          keySource: imagegen.imageKeyInfo(runtime.config).source,
          keyMasked: imagegen.imageKeyInfo(runtime.config).masked,
          allowLegacyFallback: cfg.allowLegacyFallback === true,
        });
      }
      // —— 她常去的场景（图片）：上传 / 删除 / 读图 / 认图 / 手填描述 ——
      if (pathname === '/api/persona/scenes' && method === 'POST') {
        try {
          const body = await readBody(req, 14 * 1024 * 1024);
          const out = personaScenes.save(runtime.config, {
            name: (body && body.name) || '',
            dataUrl: (body && body.dataUrl) || '',
          });
          return json(res, out.ok ? 200 : 400, { ...out, items: personaScenes.list(runtime.config) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/persona/scenes' && method === 'DELETE') {
        // 2026-11-26 复查修复（R3 E100）：不带 id = 清空全部。
        // 以前网页上的「只留默认名字」根本没打这个接口，只清了内存数组，刷新就回来了。
        const id = String(url.searchParams.get('id') || '').trim();
        const out = id
          ? personaScenes.remove(runtime.config, id)
          : personaScenes.removeAll(runtime.config);
        return json(res, out.ok ? 200 : 400, { ...out, items: personaScenes.list(runtime.config) });
      }
      if (pathname === '/api/persona/scenes/file' && method === 'GET') {
        const id = String(url.searchParams.get('id') || '');
        const file = personaScenes.fileOf(runtime.config, id);
        if (!file) return json(res, 404, { ok: false, error: '这张场景图还没有' });
        return sendLocalFile(res, file, personaScenes.mimeOfFile(file), 60);
      }
      if (pathname === '/api/persona/scenes/describe' && method === 'POST') {
        try {
          const body = await readBody(req, 64 * 1024);
          const id = String((body && body.id) || '');
          const file = personaScenes.fileOf(runtime.config, id);
          if (!file) return json(res, 404, { ok: false, error: '这张场景图还没有' });
          const b64 = fs.readFileSync(file).toString('base64');
          // 读的是「这个地方长什么样」，好让不支持多图参考的模型（通义万相 i2i 只吃一张底图）
          // 也能靠文字把场景还原出来
          const desc = await vision.describe(runtime.config, {
            imageBase64: b64,
            mime: personaScenes.mimeOfFile(file),
            prompt: '这是一张室内/室外场景照片，人物可能不在画面里也不重要。只描述「这个地方长什么样」：'
              + '空间类型、主要家具和物品、墙面地面颜色材质、光线来源、有没有窗/植物/装饰。'
              + '不要描述人物长相和姿势，不要评价好坏，120 字以内。',
          });
          const text = String(desc || '').trim();
          if (!text) return json(res, 502, { ok: false, error: '视觉模型没返回内容（看图 Key 配了吗）' });
          personaScenes.setDesc(runtime.config, id, text);
          return json(res, 200, { ok: true, id, desc: text, items: personaScenes.list(runtime.config) });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/persona/scenes/desc' && method === 'POST') {
        try {
          const body = await readBody(req, 64 * 1024);
          const out = personaScenes.setDesc(runtime.config, body && body.id, body && body.desc);
          return json(res, out.ok ? 200 : 400, { ...out, items: personaScenes.list(runtime.config) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // —— 她常穿的衣服（2026-12-11 新功能）：上传 / 删除 / 读图 / 认图 / 手填描述 / 设为今天穿 ——
      if (pathname === '/api/persona/wardrobe' && method === 'GET') {
        return json(res, 200, { ok: true, ...personaWardrobe.list(runtime.config) });
      }
      if (pathname === '/api/persona/wardrobe' && method === 'POST') {
        try {
          const body = await readBody(req, 14 * 1024 * 1024);
          const out = personaWardrobe.save(runtime.config, {
            name: body && body.name, dataUrl: body && body.dataUrl,
            desc: body && body.desc, tags: body && body.tags,
          });
          return json(res, out.ok ? 200 : 400, { ...out, ...personaWardrobe.list(runtime.config) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/persona/wardrobe' && method === 'DELETE') {
        try {
          const q = new URL(req.url, 'http://localhost');
          const id = String(q.searchParams.get('id') || '').trim();
          const out = id ? personaWardrobe.remove(runtime.config, id) : personaWardrobe.removeAll(runtime.config);
          return json(res, out.ok ? 200 : 400, { ...out, ...personaWardrobe.list(runtime.config) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/persona/wardrobe/file' && method === 'GET') {
        const q = new URL(req.url, 'http://localhost');
        const id = String(q.searchParams.get('id') || '').trim();
        const file = personaWardrobe.fileOf(runtime.config, id);
        if (!file) return json(res, 404, { ok: false, error: '没有这套衣服的图' });
        return sendLocalFile(res, file, personaWardrobe.mimeOfFile(file), 60);
      }
      if (pathname === '/api/persona/wardrobe/current' && method === 'POST') {
        try {
          const body = await readBody(req, 64 * 1024);
          const out = personaWardrobe.setCurrent(runtime.config, body && body.id);
          return json(res, out.ok ? 200 : 400, { ...out, ...personaWardrobe.list(runtime.config) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/persona/wardrobe/desc' && method === 'POST') {
        try {
          const body = await readBody(req, 64 * 1024);
          const out = personaWardrobe.setDesc(runtime.config, body && body.id, body && body.desc);
          return json(res, out.ok ? 200 : 400, { ...out, ...personaWardrobe.list(runtime.config) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/persona/wardrobe/tags' && method === 'POST') {
        try {
          const body = await readBody(req, 64 * 1024);
          const out = personaWardrobe.setTags(runtime.config, body && body.id, body && body.tags);
          return json(res, out.ok ? 200 : 400, { ...out, ...personaWardrobe.list(runtime.config) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/persona/wardrobe/describe' && method === 'POST') {
        try {
          const body = await readBody(req, 64 * 1024);
          const id = String((body && body.id) || '');
          const file = personaWardrobe.fileOf(runtime.config, id);
          if (!file) return json(res, 404, { ok: false, error: '这套衣服还没有图' });
          const b64 = fs.readFileSync(file).toString('base64');
          // 读的是「这件衣服长什么样」，好让只吃文字/单底图的模型也能把衣服画对
          const desc = await vision.describe(runtime.config, {
            imageBase64: b64,
            mime: personaWardrobe.mimeOfFile(file),
            prompt: '这是一张衣服/服装的照片，人物姿态和脸都不重要。只描述「这件衣服长什么样」：'
              + '衣服类型（上衣/裙子/外套/连衣裙等）、主色和配色、材质（针织/棉/蕾丝/皮革等）、'
              + '版型剪裁、领口袖口、花纹图案、长度、搭配的鞋袜配饰。'
              + '不要描述人物长相，不要评价好坏，120 字以内。',
          });
          const text = String(desc || '').trim();
          const setOut = personaWardrobe.setDesc(runtime.config, id, text);
          if (!setOut.ok) return json(res, 400, setOut);
          return json(res, 200, { ok: true, id, desc: text, ...personaWardrobe.list(runtime.config) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/persona/refs' && method === 'POST') {
        try {
          // 10MB 的图 base64 之后 ~13MB，默认 2MB 的 readBody 装不下
          const body = await readBody(req, 14 * 1024 * 1024);
          const out = personaRefs.save(runtime.config, body && body.slot, body && body.dataUrl);
          return json(res, out.ok ? 200 : 400, out);
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/persona/refs' && method === 'DELETE') {
        const slot = String(url.searchParams.get('slot') || '');
        return json(res, 200, personaRefs.remove(runtime.config, slot));
      }
      if (pathname === '/api/persona/refs/file' && method === 'GET') {
        const slot = String(url.searchParams.get('slot') || '');
        const file = personaRefs.fileOf(runtime.config, slot);
        if (!file) return json(res, 404, { ok: false, error: '这张还没有' });
        // 照片是私人的：只给本机网页看，别让浏览器/代理长期缓存
        return sendLocalFile(res, file, personaRefs.mimeOfFile(file), 60);
      }
      if (pathname === '/api/persona/refs/describe' && method === 'POST') {
        try {
          const body = await readBody(req, 64 * 1024);
          const slot = String((body && body.slot) || '');
          const file = personaRefs.fileOf(runtime.config, slot);
          if (!file) return json(res, 404, { ok: false, error: '这张还没有照片' });
          const b64 = fs.readFileSync(file).toString('base64');
          const desc = await vision.describe(runtime.config, {
            imageBase64: b64,
            mime: personaRefs.mimeOfFile(file),
            prompt: '这是同一个角色的参考照片。只描述长相：年龄感、脸型、发型发色、眼睛、肤色、体型、常穿的衣服风格。不要描述背景和姿势，不要评价美丑，150 字以内。',
          });
          const text = String(desc || '').trim();
          if (!text) return json(res, 502, { ok: false, error: '视觉模型没返回内容（看图 Key 配了吗）' });
          personaRefs.setDesc(runtime.config, slot, text);
          return json(res, 200, { ok: true, slot, desc: text });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/persona/refs/desc' && method === 'POST') {
        try {
          const body = await readBody(req, 64 * 1024);
          const out = personaRefs.setDesc(runtime.config, body && body.slot, body && body.desc);
          return json(res, out.ok ? 200 : 400, out);
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // —— 生成一张她的照片（网页上「试一张」用，和聊天里走同一套限额）——
      if (pathname === '/api/image/draw' && method === 'POST') {
        try {
          const body = await readBody(req, 64 * 1024);
          // 2026-12-06 复检修复（BUG-IMG-03）：这里以前只传 prompt，网页上「画一张看看」
          // 永远是 shotKindOf 猜 + 作息兜底，用户在页面上根本没法指定「要第一人称 POV」
          // 还是「要她的脸」。现在把可选参数透传下去（都可不传，保持旧行为）。
          const out = await generateChatImage(runtime, {
            prompt: body && body.prompt,
            noRef: Boolean(body && body.noRef),
            forceRef: Boolean(body && body.forceRef),
            shotKind: body && body.shotKind ? String(body.shotKind) : '',
            errand: Boolean(body && body.errand),
            // 2026-12-11「她常穿的衣服」：网页上可以指定这套（选了就精确按 id 穿）
            outfitId: body && body.outfitId ? String(body.outfitId) : '',
          });
          if (!out || !out.ok) return json(res, out && out.reason === 'cooldown' ? 429 : 400, {
            ok: false,
            error: (out && out.error) || '没画出来',
          });
          // 2026-12-06：把真实用的模型/参考图/落点也返回来 —— 不然页面上只能写死
          // 「火山方舟 / 通义万相」两个名字，用户根本看不出这次到底用了哪个模型、
          // 有没有真的用上场景参考图（用户点名的「场景参考图没配上」就是看不出）。
          return json(res, 200, {
            ok: true,
            file: out.file,
            url: '/api/image/file?f=' + encodeURIComponent(path.basename(out.file)),
            prompt: out.prompt,
            provider: out.provider,
            model: out.model || '',
            refs: out.refs || 0,
            refUsed: out.refUsed || '',
            // 2026-12-09：把真正上传的参考图清单回给页面，用户能核对「人物三视图+地点图」都在
            refKinds: out.refKinds || [],
            refFiles: out.refFiles || [],
            place: out.place || '',
            // 2026-12-11「她常穿的衣服」：这次实际穿了哪套（给网页核对）
            outfit: out.outfit || '',
            stage: out.stage || '',
          });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/image/gallery' && method === 'GET') {
        // 生成图的档案（网页「她的照片」卡片里展示；图片本体经 /api/image/file 提供）
        return json(res, 200, { ok: true, items: genGallery.list(runtime.config, { limit: 60 }) });
      }
      // 2026-11-29 人物头像：GET /api/profiles/avatar?f=<文件名>
      // 只认安全文件名（\w- 加图片扩展名），目录固定 profiles-avatars，挡住路径穿越。
      if (pathname === '/api/profiles/avatar' && (method === 'GET' || method === 'HEAD')) {
        const name = String(url.searchParams.get('f') || '').trim();
        if (!/^[\w-]{1,80}\.(png|jpg|jpeg|webp)$/i.test(name)) {
          return json(res, 400, { ok: false, error: '非法头像文件名' });
        }
        const file = path.join(profileAvatarDir(runtime), name);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '头像不存在' });
        const ext = path.extname(file).toLowerCase();
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        return sendLocalFile(res, file, mime, 0);
      }
      // 2026-11-29 人物头像上传 + 长相分析识别：
      // POST /api/profiles/avatar/upload  { id, dataUrl }
      // 存图 → 视觉模型识别长相 → 回传头像文件名 + 结构化要点 + 一句话描述，
      // 全部**不自动写档案**，由人在页面上确认后再点「保存档案」落库。
      if (pathname === '/api/profiles/avatar/upload' && method === 'POST') {
        const book = runtime.profileBook;
        if (!book) return json(res, 503, { ok: false, error: '人物档案没开' });
        const body = await readBody(req);
        const person = book.get(String(body.id || ''));
        if (!person) return json(res, 404, { ok: false, error: '没有这个档案' });
        const dataUrl = String(body.dataUrl || '');
        const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/);
        if (!m) return json(res, 400, { ok: false, error: '没收到图片（要 data:image/...;base64,... 格式）' });
        const mime = m[1].toLowerCase();
        const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : mime === 'image/gif' ? 'gif' : 'jpg';
        if (ext === 'gif') return json(res, 400, { ok: false, error: '头像要用 jpg / png / webp，不能用 gif' });
        const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
        if (!buf.length) return json(res, 400, { ok: false, error: '图片是空的' });
        if (buf.length > 8 * 1024 * 1024) return json(res, 413, { ok: false, error: '头像太大了（上限 8MB）' });
        // 文件名：person.id 里的平台/wxid 都是安全字符，再兜底净化 + 随机后缀防覆盖
        const safe = String(person.id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
        const name = `av_${safe}_${crypto.randomBytes(3).toString('hex')}.${ext}`;
        const dir = profileAvatarDir(runtime);
        // 2026-12-07（t5 二）：头像也走原子写，避免断电留下 0 字节的坏头像
        safeFile.writeFileAtomic(path.join(dir, name), buf);

        // 视觉识别：既要一句话长相描述（写进 appearance），也要结构化要点（关系图头像旁展示）
        let appearance = '';
        let analysis = [];
        try {
          const raw = await vision.describe(runtime.config, {
            imageBase64: buf.toString('base64'),
            mime,
            prompt: '这是一张人物照片。只描述「这个人长什么样子」，用中文回答两行：\n'
              + '第一行：一句话长相描述（年龄感、脸型、发型发色、眼睛、肤色、体型、戴不戴眼镜、穿着风格），80 字以内，不要描述背景姿势，不要评价美丑，不要猜身份。\n'
              + '第二行：把上面的要点拆成「发型：短发；眼睛：单眼皮；眼镜：黑框；穿着：深色外套」这种分号分隔的标签，最多 8 项。',
          });
          const lines = String(raw || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
          appearance = (lines[0] || '').replace(/^第一行[：:]\s*/, '').trim();
          const tagLine = (lines[1] || '').replace(/^第二行[：:]\s*/, '');
          analysis = tagLine.split(/[；;]/).map((x) => x.trim()).filter(Boolean).slice(0, 8);
          if (!appearance && tagLine) appearance = tagLine.replace(/[；;]/g, '，');
        } catch (err) {
          // 识图失败不删已存的头像：至少头像能用，描述可以手填
          runtime.logger.warn(`头像识图失败（${person.name}）：${String((err && err.message) || err)}`);
        }
        return json(res, 200, {
          ok: true,
          avatar: name,
          appearance: String(appearance).slice(0, 300),
          lookAnalysis: analysis,
          recognitionOk: Boolean(appearance),
        });
      }
      if (pathname === '/api/image/file' && method === 'GET') {
        const name = path.basename(String(url.searchParams.get('f') || '')).replace(/\.\./g, '');
        if (!/^[\w.-]+\.(png|jpg|jpeg|webp)$/i.test(name)) return json(res, 400, { ok: false, error: '非法文件名' });
        const file = path.join(chatImageDir(runtime), name);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '图片不存在' });
        const ext = path.extname(file).toLowerCase();
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        // 2026-11-25 审计修复（report_imgtts F-16）：以前 max-age=600 会把生成的
        // 图片缓存住，换图/重生成后浏览器还拿旧图；改成 no-cache 每次都问服务器
        return sendLocalFile(res, file, mime, 0);
      }
      // 下载一张生成图（原图存下来，不压缩）：2026-11-22 检查报告 P1-02 要求能导出
      if (pathname === '/api/image/download' && method === 'GET') {
        const name = genGallery.safeBaseName(url.searchParams.get('f'));
        if (!name) return json(res, 400, { ok: false, error: '非法文件名' });
        const file = path.join(chatImageDir(runtime), name);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '图片不存在' });
        const ext = path.extname(file).toLowerCase();
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        // Content-Disposition 让浏览器「另存为」而不是直接打开
        res.setHeader('Content-Disposition',
          `attachment; filename="whale-girl-${encodeURIComponent(name)}"`);
        return sendLocalFile(res, file, mime, 0);
      }
      // 删掉一张生成图（文件 + 索引条目一起删）
      if (pathname === '/api/image/delete' && method === 'POST') {
        try {
          const body = await readBody(req, 16 * 1024);
          const out = genGallery.remove(runtime.config, body && body.name);
          if (!out.ok) return json(res, 400, out);
          runtime.logger.info(`删掉一张生成图：${out.name}`);
          return json(res, 200, { ok: true, ...out, items: genGallery.list(runtime.config, { limit: 60 }) });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }
      // 给生成图改名（文件 + 索引一起改，重名不覆盖）
      if (pathname === '/api/image/rename' && method === 'POST') {
        try {
          const body = await readBody(req, 16 * 1024);
          const out = genGallery.rename(runtime.config, body && body.name, body && body.to);
          if (!out.ok) return json(res, 400, out);
          runtime.logger.info(`生成图改名：${out.from || out.name} → ${out.name}`);
          return json(res, 200, { ok: true, ...out, items: genGallery.list(runtime.config, { limit: 60 }) });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 「她的一天」：读取 / 让模型重新排一遍
      if (pathname === '/api/life' && method === 'GET') {
        // 每次都重读 data/life.json：手动改时间线（或换账号）不用重启就能生效，
        // 也防止「刷新她的一天」之外的操作改了文件、页面还显示内存里的旧计划。
        try { freshLifePlan(runtime); } catch { /* 读失败就用内存里的 */ }
        return json(res, 200, { ok: true, plan: runtime.lifePlan || null });
      }
      if (pathname === '/api/life/refresh' && method === 'POST') {
        try {
          if (!runtime.llm || runtime.llm.isMock) {
            return json(res, 400, { ok: false, error: '现在是演示模式（没配 Key），排不了一天。先在设置里填一把 Key' });
          }
          const body = await readBody(req);
          const persona = Object.assign({}, runtime.config.persona || {});
          // 页面上刚改还没保存的字段也带上：改完直接点刷新，不用先保存再刷
          const draft = body && body.draft && typeof body.draft === 'object' ? body.draft : null;
          if (draft) {
            for (const k of ['name', 'job', 'personality', 'background', 'appearance']) {
              if (typeof draft[k] === 'string' && draft[k].trim()) persona[k] = draft[k].trim().slice(0, 500);
            }
            if (draft.age !== undefined) persona.age = Math.max(1, Math.min(120, Number(draft.age) || persona.age || 20));
          }
          const { system, user } = life.buildPrompt(persona, { now: new Date(), prev: runtime.lifePlan });
          // 整份作息 + 心情要 1500+ token，聊天那条 `deepseek.maxTokens`（默认 320）是硬顶，
          // 走它就会把 JSON 从中间切断（3.25.0 实测：722 字断在 weekday 第 7 段）。
          // 所以这里 hardCap 绕过聊天上限，并给一次重试 —— 模型偶尔就是漏掉睡觉那段。
          let plan = null;
          let raw = '';
          for (let attempt = 0; attempt < 2 && !plan; attempt += 1) {
            const ask = attempt
              ? `${user}\n\n（上一次那份不完整或格式不对。这次务必一次写完整个 JSON，不要截断：weekday 和 weekend 都必须包含睡觉的段，narrative 不能为空。）`
              : user;
            raw = await runtime.llm.complete({
              system,
              turns: [{ role: 'user', content: ask }],
              maxTokens: 2400,
              hardCap: true,
              // 聊天那个温度（默认 1.2）是为「人味」调的，拿来写整份 JSON 会跑飞：
              // 实测输出到一半开始自我碎碎念、括号错位。排作息用低温。
              temperature: 0.6,
            });
            plan = life.parse(raw);
          }
          if (!plan) {
            runtime.logger.warn(`重排「她的一天」失败：模型返回 ${String(raw).length} 字，解析不出可用作息`);
            return json(res, 502, { ok: false, error: '模型这次没排出能用的作息（格式不对或没有睡觉时段），再点一次试试' });
          }
          runtime.lifePlan = plan;
          life.save(lifeFileOf(runtime.config), plan);
          installLife(runtime);
          runtime.logger.info(`「她的一天」已重排：${plan.identity || persona.job || ''}（${plan.weekday.length} 段工作日 / ${plan.weekend.length} 段周末 / ${plan.moods.length} 段心情）`);
          return json(res, 200, { ok: true, plan });
        } catch (err) {
          runtime.logger.warn('重排「她的一天」失败：' + (err && err.message));
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/persona' && method === 'POST') {
        const body = await readBody(req);
        return json(res, 200, applyPersonaPatch(runtime, body));
      }
      // —— 主人控制：不理谁 / 谁都不理 ——
      // 网页 /profiles 的「谁能跟她聊」卡片用这一组接口；
      // 微信里主人说「不要跟眭儒恩聊天」改的也是同一份数据（data/persona.json）。
      if (pathname === '/api/control' && method === 'GET') {
        const c = controlLib.normalizeControl(runtime.config);
        const rc = require('./src/repeat').normalizeRepeat(runtime.config);
        return json(res, 200, {
          ok: true,
          control: c,
          repeat: rc,
          text: controlLib.describe(runtime.config),
          repeatText: rc.enabled ? `刷屏判定：连着 ${rc.sameTimes} 条一样 / ${rc.punctTimes} 条纯标点就不理` : '刷屏判定：关',
        });
      }
      if (pathname === '/api/control' && method === 'POST') {
        try {
          const body = await readBody(req);
          const patch = {};
          if (Array.isArray(body.blockedPeople)) {
            patch.blockedPeople = body.blockedPeople.map((x) => String(x).trim()).filter(Boolean).slice(0, 100);
          }
          if (body.refuseAll !== undefined) patch.refuseAll = Boolean(body.refuseAll);
          if (body.refuseSpeak !== undefined) patch.refuseSpeak = Boolean(body.refuseSpeak);
          if (body.refuseLine !== undefined) patch.refuseLine = String(body.refuseLine).trim().slice(0, 60);
          if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
          if (body.add) {
            const r = controlLib.addBlocked(
              { control: { ...controlLib.normalizeControl(runtime.config), ...patch } },
              body.add
            );
            if (!r.ok && r.error !== 'already') return json(res, 400, { ok: false, error: r.error });
            patch.blockedPeople = r.list;
          }
          if (body.remove) {
            const r = controlLib.removeBlocked(
              { control: { ...controlLib.normalizeControl(runtime.config), ...patch } },
              body.remove
            );
            if (!r.ok) return json(res, 404, { ok: false, error: '「' + body.remove + '」本来就没在名单里' });
            patch.blockedPeople = r.list;
          }
          // 走 personaStore，和微信命令落在同一个文件里
          personaStore.save(runtime.config, patch);
          const c = controlLib.normalizeControl(runtime.config);
          runtime.logger.info(`主人控制：${controlLib.describe(runtime.config)}`);
          return json(res, 200, { ok: true, control: c, text: controlLib.describe(runtime.config) });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }
      // 刷屏判定的开关（网页 /profiles 的小开关）
      if (pathname === '/api/repeat' && method === 'POST') {
        try {
          const body = await readBody(req);
          const patch = {};
          for (const k of ['enabled']) {
            if (body[k] !== undefined) patch[k] = Boolean(body[k]);
          }
          for (const k of ['sameTimes', 'punctTimes', 'windowMinutes', 'quietMinutes']) {
            if (body[k] !== undefined) {
              const n = Number(body[k]);
              if (Number.isFinite(n)) patch[k] = Math.round(n);
            }
          }
          const next = require('./src/repeat').normalizeRepeat({ repeat: { ...(runtime.config.repeat || {}), ...patch } });
          saveSettings(runtime.config, { repeat: next });
          runtime.logger.info(`刷屏判定：${next.enabled ? '开' : '关'}（${next.sameTimes} 条一样 / ${next.punctTimes} 条纯标点）`);
          return json(res, 200, { ok: true, repeat: next });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 人设预设：personas/ 下每个版本一个文件
      if (pathname === '/api/persona/presets' && method === 'GET') {
        return json(res, 200, { ok: true, presets: presets.list(runtime.config) });
      }      if (pathname === '/api/persona/preset' && method === 'POST') {
        const body = await readBody(req);
        const preset = presets.load(runtime.config, body && body.id);
        if (!preset) return json(res, 404, { ok: false, error: '没有这个人设预设' });
        const patch = presets.toPatch(preset);
        if (!patch) return json(res, 400, { ok: false, error: '这个人设预设是空的' });
        personaStore.save(runtime.config, patch);
        runtime.logger.info(`人设预设：已导入 ${preset.id}（${preset.version || '无版本号'}）`);
        return json(res, 200, {
          ok: true,
          applied: { id: preset.id, version: preset.version || '', name: preset.name || '' },
          persona: personaStore.summary(runtime.config),
        });
      }

      // —— 人物档案：她心里对每个人的好感度 / 信任值 / 称呼外号 / 看法 / 眼光 ——
      // 档案里的人 + 每条小事在遗忘曲线里的保留率/状态（2026-11-07：小事也按曲线走）
      const decoratePeople = (book, curve) => (book ? book.list().map((p) => ({
        ...p,
        notesDetail: curve ? noteSync.noteCurveDetails(curve, p) : [],
        memory: curve ? noteSync.personMemoryStats(curve, p) : null,
        // 生日 / 经常在线时段 / 外观：服务端算好，档案页直接显示
        birthdayText: profilesLib.birthdayText(p.birthday),
        onlineText: profilesLib.onlineHoursText(p),
        onlineNow: profilesLib.isOnlineNow(p),
        lookText: profilesLib.lookText(p),
        activityText: profilesLib.activityText(p),
        noteLimit: profilesLib.noteLimitOf(p.relation),
      })) : []);
      const decoratePerson = (book, curve, person) => (person ? {
        ...person,
        notesDetail: curve ? noteSync.noteCurveDetails(curve, person) : [],
        memory: curve ? noteSync.personMemoryStats(curve, person) : null,
        birthdayText: profilesLib.birthdayText(person.birthday),
        onlineText: profilesLib.onlineHoursText(person),
        onlineNow: profilesLib.isOnlineNow(person),
        lookText: profilesLib.lookText(person),
        activityText: profilesLib.activityText(person),
        noteLimit: profilesLib.noteLimitOf(person.relation),
      } : null);

      if (pathname === '/api/profiles' && method === 'GET') {
        const book = runtime.profileBook;
        if (!book) return json(res, 503, { ok: false, error: '人物档案没开' });
        return json(res, 200, {
          ok: true,
          people: decoratePeople(book, runtime.memoryCurve),
          // 2026-11-29 人与人关系连线（关系图按它画，不是以鲸鲸为中心）
          edges: book.listEdges(),
          edgeTypes: EDGE_TYPES,
          relations: RELATIONS,
          gazes: GAZES,
          gazeLabels: GAZE_LABELS,
          summary: book.summary(),
          options: book.cfg,
          recovery: book.recovery,
          insightOptions: {
            autoSummarize: !(((runtime.config.profile) || {}).autoSummarize === false),
            llmScore: !(((runtime.config.profile) || {}).llmScore === false),
          },
        });
      }
      if (pathname === '/api/profiles' && method === 'POST') {
        const book = runtime.profileBook;
        if (!book) return json(res, 503, { ok: false, error: '人物档案没开' });
        const body = await readBody(req);
        try {
          const action = String(body.action || 'upsert');
          if (action === 'delete') {
            const ok = book.remove(body.id);
            return json(res, ok ? 200 : 404, ok ? { ok: true, summary: book.summary() } : { ok: false, error: '没有这个档案' });
          }
          if (action === 'clear') {
            if (body.confirm !== true) return json(res, 400, { ok: false, error: '清空档案要带 confirm:true' });
            const n = book.clear();
            return json(res, 200, { ok: true, cleared: n, summary: book.summary() });
          }
          // —— 小事单条管理（每条都跟着遗忘曲线走） ——
          if (action === 'note-add') {
            const person = book.get(String(body.id || ''));
            if (!person) return json(res, 404, { ok: false, error: '没有这个档案' });
            const text = String(body.text || '').trim();
            if (!text) return json(res, 400, { ok: false, error: '小事内容不能为空' });
            // 分量跟类别标记走：大事 3 / 玩笑 1 / 没标记 2（旧页面传 importance 的行为保留）
            const importance = /^【(大事|小事|玩笑)】/.test(text)
              ? noteSync.noteImportance(text)
              : Math.min(3, Math.max(1, Number(body.importance) || 2));
            if (runtime.memoryCurve) {
              runtime.memoryCurve.remember({
                text,
                kind: 'note',
                importance,
                uid: noteSync.uidKeyOf(person),
                name: person.name || '',
                key: person.id || '',
                source: 'manual',
                scope: 'person',
                via: '人物档案',
              });
            }
            const patchNotes = (person.notes || []).slice();
            if (!patchNotes.some((n) => n.includes(text) || text.includes(n))) patchNotes.push(text);
            const saved = book.upsert({ id: person.id, notes: patchNotes.slice(0, 12) });
            runtime.logger.info(`人物档案：给 ${saved.name} 记了条小事（${text.slice(0, 30)}…）`);
            return json(res, 200, {
              ok: true,
              person: decoratePerson(book, runtime.memoryCurve, saved),
              people: decoratePeople(book, runtime.memoryCurve),
              summary: book.summary(),
            });
          }
          if (action === 'note-remove') {
            const person = book.get(String(body.id || ''));
            if (!person) return json(res, 404, { ok: false, error: '没有这个档案' });
            const text = String(body.text || '').trim();
            if (!text) return json(res, 400, { ok: false, error: '缺少小事内容' });
            // 曲线侧先归档（onForget 钩子会把档案里的这条也删掉）
            let curveRemoved = 0;
            if (runtime.memoryCurve) {
              curveRemoved = runtime.memoryCurve.forgetByText(text, { uid: noteSync.uidKeyOf(person) });
              // 忘记钩子按相似度删档案 notes；这里兜底再按原文删一次
              book.forgetNoteByUid(noteSync.uidKeyOf(person), text);
            }
            if (!curveRemoved && !(runtime.memoryCurve)) {
              book.forgetNoteByUid(noteSync.uidKeyOf(person), text);
            }
            const saved = book.get(person.id);
            return json(res, 200, {
              ok: true,
              person: decoratePerson(book, runtime.memoryCurve, saved),
              people: decoratePeople(book, runtime.memoryCurve),
              summary: book.summary(),
            });
          }
          // —— 2026-11-29 人与人关系连线（关系图：A 和 B 是朋友、初中认识） ——
          if (action === 'edge-put') {
            const edge = book.putEdge({
              a: body.a, b: body.b, type: body.type,
              since: body.since, how: body.how, note: body.note,
            });
            if (!edge) return json(res, 400, { ok: false, error: '连线的两个人都要先建档，且不能是同一个人' });
            return json(res, 200, { ok: true, edge, edges: book.listEdges() });
          }
          if (action === 'edge-remove') {
            const ok = book.removeEdge(body.a, body.b);
            return json(res, ok ? 200 : 404, ok
              ? { ok: true, edges: book.listEdges() }
              : { ok: false, error: '没有这条连线' });
          }
          // —— 从对话记忆里自主整理档案（手动触发，同一套归纳器） ——
          // 2026-11-27 新增：人物档案页「上传照片认长相」。
          // 用户要求：外貌不要从微信聊天里自动抓（那里表情包/别人的图混在一起，
          // 越攒越脏），改成在档案页手动传一张 TA 的照片，识图后由人确认再写进档案。
          if (action === 'appearance-from-photo') {
            const person = book.get(String(body.id || ''));
            if (!person) return json(res, 404, { ok: false, error: '没有这个档案' });
            const dataUrl = String(body.dataUrl || '');
            const m = dataUrl.match(/^data:([^;,]+);base64,(.+)$/);
            if (!m) return json(res, 400, { ok: false, error: '没收到图片（要 data:image/...;base64,... 格式）' });
            const mime = m[1];
            const b64 = m[2];
            if (b64.length * 0.75 > 8 * 1024 * 1024) {
              return json(res, 413, { ok: false, error: '照片太大了（上限 8MB），先压小一点' });
            }
            let desc = '';
            try {
              desc = await vision.describe(runtime.config, {
                imageBase64: b64,
                mime,
                prompt: '这是一张人物照片。只描述「这个人长什么样子」：年龄感（比如二十出头）、脸型、发型发色、'
                  + '眼睛（单双眼皮/瞳色）、肤色、体型、戴不戴眼镜、常穿的衣服风格。'
                  + '不要描述背景、不要描述姿势、不要评价美丑、不要猜身份，120 字以内。',
              });
            } catch (err) {
              return json(res, 502, {
                ok: false,
                error: '识图失败：' + String((err && err.message) || err)
                  + '（检查「控制台 → 全部设置 → 看图」的 Key 有没有配）',
              });
            }
            const text = String(desc || '').trim().replace(/\s+/g, ' ');
            if (!text) return json(res, 502, { ok: false, error: '视觉模型没返回内容（看图 Key 配了吗）' });
            // 只回给前端预览，**不自动写入** —— 由人看过、点保存才生效
            return json(res, 200, { ok: true, appearance: text.slice(0, 300), person: decoratePerson(book, runtime.memoryCurve, person) });
          }
          if (action === 'insight') {
            const person = book.get(String(body.id || ''));
            if (!person) return json(res, 404, { ok: false, error: '没有这个档案' });
            if (!runtime.llm || runtime.llm.isMock) return json(res, 400, { ok: false, error: '还没接真模型（现在是演示模式），整理不了' });
            // 收集这个人参与过的最近对话（跨会话，含她的回复）
            const uid = String(person.uid || '');
            const name = String(person.name || '');
            const picked = [];
            for (const [sessKey, sess] of runtime.store.sessions.entries()) {
              const msgs = sess.messages || [];
              const joined = uid
                ? msgs.some((m) => m && m.role === 'user' && String(m.uid || '') === uid)
                : msgs.some((m) => m && m.role === 'user' && String(m.name || '') === name);
              if (!joined) continue;
              // 群里鲸鲸的回复可能是在回别人，混进来会让模型认错「谁是谁」；群聊只收这个人自己的话
              const isGroup = /:g:/.test(String(sessKey || ''));
              for (const m of msgs) {
                if (!m || !m.text) continue;
                if (m.role === 'assistant') {
                  if (!isGroup) picked.push({ role: 'assistant', name: '鲸鲸', text: m.text, ts: m.ts });
                  continue;
                }
                const isPerson = uid ? String(m.uid || '') === uid : String(m.name || '') === name;
                if (isPerson) picked.push({ role: 'user', name: String(m.name || name), text: m.text, ts: m.ts });
              }
            }
            picked.sort((a, b) => (a.ts || 0) - (b.ts || 0));
            const recent = picked.slice(-40);
            const userLines = recent.filter((m) => m.role === 'user');
            if (userLines.length < 2) {
              return json(res, 200, { ok: true, changed: false, messagesUsed: recent.length, message: 'TA 最近没说过几句能归纳的话，先聊几轮再来整理吧' });
            }
            const { system, turns } = profiler.buildPrompt(person, recent, Date.now(), {
              opinionRefreshDays: Number((runtime.config.profile || {}).opinionRefreshDays) || 30,
            });
            const raw = await runtime.llm.complete({ system, turns, maxTokens: 320 });
            const patch = profiler.parse(raw);
            if (!patch) {
              return json(res, 200, { ok: true, changed: false, messagesUsed: recent.length, message: '这一段对话里没归纳出新的东西' });
            }
            const pcfg = (runtime.config.profile) || {};
            const applyPatch = { ...patch };
            if (pcfg.autoSummarize === false) {
              delete applyPatch.address; delete applyPatch.nicknames; delete applyPatch.myNicknames; delete applyPatch.tagline;
              delete applyPatch.opinion; delete applyPatch.notes; delete applyPatch.gaze;
            }
            if (pcfg.llmScore === false) { delete applyPatch.affinityDelta; delete applyPatch.trustDelta; }
            // 记下改之前的样子：简写一天只写一次、看法一个月才重写，
            // 所以模型给了新值也可能被挡下来，提示语要照「真的写进去了没有」说，不能照模型说了什么说
            const beforeTagline = person.tagline || '';
            const beforeOpinion = person.opinion || '';
            book.applyInsight(person.id, applyPatch);
            let synced = { added: 0, archived: 0 };
            try {
              const refreshed = book.get(person.id);
              if (runtime.memoryCurve && refreshed) {
                synced = noteSync.syncNotesToCurve({ profileBook: book, curve: runtime.memoryCurve, person: refreshed, logger: runtime.logger });
              }
            } catch { /* ignore */ }
            book.touchInsight(person.id);
            const saved = book.get(person.id);
            const dA = Number(patch.affinityDelta) || 0;
            const dT = Number(patch.trustDelta) || 0;
            runtime.logger.info(`档案整理（手动）：${saved.name} 好感 ${dA >= 0 ? '+' : ''}${dA} 信任 ${dT >= 0 ? '+' : ''}${dT}（用了 ${recent.length} 条对话）`);
            return json(res, 200, {
              ok: true,
              changed: true,
              messagesUsed: recent.length,
              insight: {
                affinityDelta: Number(patch.affinityDelta) || 0,
                trustDelta: Number(patch.trustDelta) || 0,
                // 只在真的写进去了才回显，否则留空（前端据此决定要不要说「更新了…」）
                tagline: saved.tagline && saved.tagline !== beforeTagline ? saved.tagline : '',
                opinion: saved.opinion && saved.opinion !== beforeOpinion ? saved.opinion : '',
                // 模型给了新的一版，但被「一天一次 / 一个月一次」挡下来了：告诉前端为什么没变
                taglineHeld: Boolean(patch.tagline) && saved.tagline === beforeTagline,
                opinionHeld: Boolean(patch.opinion) && saved.opinion === beforeOpinion,
                notes: Array.isArray(patch.notes) ? patch.notes : [],
                gaze: patch.gaze || '',
                address: patch.address || '',
              },
              synced,
              person: decoratePerson(book, runtime.memoryCurve, saved),
              people: decoratePeople(book, runtime.memoryCurve),
              summary: book.summary(),
            });
          }
          const person = book.upsert(body.person && typeof body.person === 'object' ? body.person : body);
          // 档案保存后把小事同步进遗忘曲线（删掉的也同步归档）
          try {
            noteSync.syncNotesToCurve({ profileBook: book, curve: runtime.memoryCurve, person, logger: runtime.logger });
          } catch { /* ignore */ }
          runtime.logger.info(`人物档案：${person.name}（${person.relation}，好感 ${person.affinity}，信任 ${person.trust}）`);
          return json(res, 200, { ok: true, person: decoratePerson(book, runtime.memoryCurve, person), summary: book.summary(), people: decoratePeople(book, runtime.memoryCurve) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // —— 账号（换一个人：聊天记录 / 记忆 / 人物档案整套换） ——
      // 自定义头像：<img src="/api/avatar/<id>"> —— 没传过头像就是 404，前端回退默认图
      if (pathname.startsWith('/api/avatar/') && (method === 'GET' || method === 'HEAD')) {
        const accounts = runtime.accounts;
        const id = pathname.slice('/api/avatar/'.length).replace(/[^\w-]/g, '');
        const file = accounts ? accounts.avatarFileOf(id) : null;
        if (!file) return json(res, 404, { ok: false, error: '这个人还没设头像' });
        fs.readFile(file, (err, data) => {
          if (err) return json(res, 404, { ok: false, error: '这个人还没设头像' });
          res.writeHead(200, {
            'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
            'Content-Length': data.length,
            'Cache-Control': 'no-cache',
          });
          res.end(method === 'HEAD' ? undefined : data);
        });
        return;
      }
      if (pathname === '/api/accounts' && method === 'GET') {
        const accounts = runtime.accounts;
        if (!accounts) return json(res, 503, { ok: false, error: '账号功能没开' });
        const list = accounts.list().map((a) => ({ ...a, stats: accounts.stats(a.id) }));
        return json(res, 200, {
          ok: true,
          active: accounts.active,
          account: accounts.status(),
          accounts: list,
          persona: personaStore.summary(runtime.config),
        });
      }
      if (pathname === '/api/accounts' && method === 'POST') {
        const accounts = runtime.accounts;
        if (!accounts) return json(res, 503, { ok: false, error: '账号功能没开' });
        const body = await readBody(req);
        try {
          const action = String(body.action || 'switch');
          if (action === 'switch') {
            const status = activateAccount(runtime, body.id);
            const list = accounts.list().map((a) => ({ ...a, stats: accounts.stats(a.id) }));
            return json(res, 200, { ok: true, status, account: status, accounts: list, persona: personaStore.summary(runtime.config) });
          }
          if (action === 'create') {
            const created = accounts.create(body.account && typeof body.account === 'object' ? body.account : body);
            // 新建完直接切过去，像登录了一个新账号
            const status = activateAccount(runtime, created.id);
            const list = accounts.list().map((a) => ({ ...a, stats: accounts.stats(a.id) }));
            return json(res, 200, { ok: true, created, status, account: status, accounts: list, persona: personaStore.summary(runtime.config) });
          }
          if (action === 'update') {
            const updated = accounts.update(body.id, body.account && typeof body.account === 'object' ? body.account : body);
            const list = accounts.list().map((a) => ({ ...a, stats: accounts.stats(a.id) }));
            return json(res, 200, { ok: true, updated, accounts: list, persona: personaStore.summary(runtime.config) });
          }
          if (action === 'avatar') {
            // 换头像：image 是 data URL；空串 / 不传 = 恢复默认头像
            const id = String(body.id || '');
            if (!id) return json(res, 400, { ok: false, error: '缺少 id' });
            const avatar = accounts.setAvatar(id, body.image || '');
            const list = accounts.list().map((a) => ({ ...a, stats: accounts.stats(a.id) }));
            return json(res, 200, {
              ok: true,
              avatar,
              account: accounts.status(),
              accounts: list,
              persona: personaStore.summary(runtime.config),
            });
          }
          if (action === 'delete') {
            const id = String(body.id || '');
            if (!id) return json(res, 400, { ok: false, error: '缺少 id' });
            if (accounts.active === id) {
              const next = accounts.list().find((a) => a.id !== id);
              if (!next) return json(res, 400, { ok: false, error: '至少留一个账号' });
              activateAccount(runtime, next.id);
            }
            accounts.remove(id);
            const list = accounts.list().map((a) => ({ ...a, stats: accounts.stats(a.id) }));
            return json(res, 200, { ok: true, accounts: list, status: accounts.status(), persona: personaStore.summary(runtime.config) });
          }
          return json(res, 400, { ok: false, error: '不认识的动作：' + action });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // —— 艾宾浩斯遗忘曲线 ——
      if (pathname === '/api/memory/curve' && method === 'GET') {
        const curve = runtime.memoryCurve;
        if (!curve) return json(res, 503, { ok: false, error: '遗忘曲线没开' });
        const days = Number(url.searchParams.get('simulateDays') || 0);
        const sim = Number.isFinite(days) && days > 0 ? curve.simulate(days) : null;
        const all = curve.list({ includeForgotten: true });
        // 「谁在她心里更重」：由记忆被想起的次数推出来（和好感/信任是两回事）
        const people = (() => {
          const uids = new Set();
          for (const it of curve.items) if (it.uid) uids.add(it.uid);
          return [...uids].map((uid) => {
            const imp = curve.personImportance(uid);
            const p = runtime.profileBook ? runtime.profileBook.find({ uid }) : null;
            return {
              uid,
              name: (p && p.name) || '',
              // 以人物档案里的「在意程度」为准（它含时间衰减），没有档案时退回曲线算的分
              heart: p && p.heart ? runtime.profileBook.heartOf(p) : imp.score,
              hits: imp.hits,
              items: imp.items,
              lastHitAt: imp.lastHitAt,
              affinity: p ? p.affinity : null,
              trust: p ? p.trust : null,
            };
          }).sort((a, b) => b.heart - a.heart).slice(0, 20);
        })();
        return json(res, 200, {
          ok: true,
          stats: curve.stats(),
          config: curve.cfg,
          items: sim ? sim.rows : all.filter((x) => x.status !== 'forgotten'),
          forgotten: all.filter((x) => x.status === 'forgotten'),
          people,
          simulation: sim
            ? {
              days: sim.days, at: sim.at, wouldForget: sim.wouldForget, kept: sim.kept,
              // 2026-11-26 复查修复（R3 E103）：把模拟的基数一起带出去，
              // 网页上的「这 N 条里会忘掉 M 条」才有正确分母
              // （以前网页拿 d.items.length，模拟时那是「模拟后的行数」，口径不一致）。
              total: Number(sim.total) || (Array.isArray(sim.rows) ? sim.rows.length : 0),
            }
            : null,
        });
      }
      if (pathname === '/api/memory/curve' && method === 'POST') {
        const curve = runtime.memoryCurve;
        if (!curve) return json(res, 503, { ok: false, error: '遗忘曲线没开' });
        const body = await readBody(req);
        const action = String(body.action || '');
        try {
          if (action === 'add') {
            const at = Number(body.at);
            const out = curve.remember({
              text: body.text,
              kind: body.kind || 'manual',
              importance: body.importance,
              uid: body.uid || '',
              name: body.name || '',
              key: body.key || '',
              source: 'manual',
              // 允许补记一条「很久以前的事」，方便验证遗忘曲线和导入旧记忆
              at: Number.isFinite(at) && at > 0 ? Math.min(at, Date.now() + 86400000) : undefined,
            });
            if (!out) return json(res, 400, { ok: false, error: '记忆内容不能为空' });
            return json(res, 200, { ok: true, item: out.item, duplicate: out.duplicate, stats: curve.stats() });
          }
          if (action === 'review') {
            const item = curve.review(body.id);
            if (!item) return json(res, 404, { ok: false, error: '没有这条记忆' });
            return json(res, 200, { ok: true, item, stats: curve.stats() });
          }
          if (action === 'forget') {
            const item = curve.forget(body.id, 'manual');
            if (!item) return json(res, 404, { ok: false, error: '没有这条记忆' });
            return json(res, 200, { ok: true, item, stats: curve.stats() });
          }
          if (action === 'restore') {
            const item = curve.restore(body.id);
            if (!item) return json(res, 404, { ok: false, error: '遗忘列表里没有这条' });
            // 「小事」被捡回来时，人物档案里也恢复这一条
            try { noteSync.onCurveRestoreNote(runtime.profileBook, item); } catch { /* ignore */ }
            return json(res, 200, { ok: true, item, stats: curve.stats() });
          }
          if (action === 'tick') {
            const out = curve.tick();
            return json(res, 200, { ok: true, ...out, stats: curve.stats() });
          }
          if (action === 'purge') {
            const n = curve.purgeForgotten();
            return json(res, 200, { ok: true, purged: n, stats: curve.stats() });
          }
          return json(res, 400, { ok: false, error: '不认识的动作：' + action });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      if (pathname === '/api/config') {
        if (method === 'GET') {
          const pub = publicConfig(runtime.config);
          return json(res, 200, {
            ok: true,
            config: pub.config,
            secrets: pub.secrets,
            // 2026-11-27：只给来源 + 后 4 位，便于确认 key 是从 env/file/config 哪来的
            secretInfo: pub.secretInfo || {},
            // 2026-11-26 复查修复（R3 G08）：哪些字段被 settings.json / 环境变量盖住
            shadows: pub.shadows || {},
            configFile: runtime.config.paths.configFile,
            settingsFile: runtime.config.paths.settingsFile,
          });
        }
        if (method === 'POST') {
          const body = await readBody(req);
          // 2026-11-25 审计修复（report_cfg F-12 / 发现 27 / H-10）：以前任意
          // dotted path 都能写 —— gateway.wechat.outboundUrl 改到攻击者服务器后，
          // 所有微信回复持续外泄。敏感命名空间现在要求 X-Whale-Page: 1 头
          // （只有本站页面会带；本机脚本要改通道请直接编辑 config.json 后重启）。
          const patch = body && body.patch;
          // 2026-11-27 二次修复（用户授权）：/api/config 能改 Key / 通道 / 监听地址，
          // 不再允许「无凭证的本机脚本」直接写。两条合法路径：
          //   ① 本站页面：带 X-Whale-Page: 1（debug / profiles / tts 三页已带）；
          //   ② 本机脚本：先 GET /api/act-token，再带 X-Whale-Token: <token>。
          // 与 checkWriteGuard 的 Origin + application/json 两道闸门叠加，
          // 跨站页面即使伪造 Origin 也拿不到 token、发不出自定义头。
          const pageHead = String(req.headers['x-whale-page'] || '');
          const tokenHead = String(req.headers['x-whale-token'] || '');
          let configWriteAllowed = pageHead === '1';
          if (!configWriteAllowed && tokenHead) {
            try { configWriteAllowed = tokenHead === getActToken(runtime); } catch { configWriteAllowed = false; }
          }
          if (!configWriteAllowed) {
            return json(res, 403, {
              ok: false,
              error: '改配置要鉴权：从本站调试台操作，或先 GET /api/act-token 再带 X-Whale-Token 头调用',
            });
          }
          if (hasUnsafePatchKey(patch)) {
            return json(res, 400, { ok: false, error: '配置字段里不能写 __proto__ / constructor / prototype' });
          }
          const sensitive = sensitivePatchPaths(patch);
          if (sensitive.length && pageHead !== '1') {
            return json(res, 403, {
              ok: false,
              error: '这些字段涉及微信/抖音通道与监听地址（' + sensitive.join('、') + '），请从本站页面（调试台）里改，或直接编辑 config.json',
            });
          }
          try {
            const out = applyConfigPatch(runtime, body && body.patch);
            // 改了「随时间恢复」的规则 → 立刻同步给正在跑的 ProfileBook，不用重启服务
            if (out.changed.some((p) => p === 'profile.recovery' || p.startsWith('profile.recovery.'))) {
              if (runtime.profileBook) {
                runtime.profileBook.setRecovery((runtime.config.profile || {}).recovery);
                runtime.logger.info('好感/信任恢复规则已更新（立刻生效）');
              }
            }
            // 生日祝福 / 在线时段这些开关改完也要立刻生效
            if (out.changed.some((p) => p === 'profile' || p.startsWith('profile.'))) {
              if (runtime.profileBook && runtime.profileBook.updateCfg) {
                runtime.profileBook.updateCfg(runtime.config.profile || {});
              }
            }
            const pub = publicConfig(runtime.config);
            return json(res, 200, {
              ok: true,
              changed: out.changed,
              clearedSettings: out.cleared,
              config: pub.config,
              secrets: pub.secrets,
              secretInfo: pub.secretInfo || {},
              shadows: pub.shadows || {},
              status: statusPayload(runtime),
            });
          } catch (err) {
            return json(res, 400, { ok: false, error: String((err && err.message) || err) });
          }
        }
        return json(res, 405, { ok: false, error: '这个接口不支持这种请求方式' });
      }

      // —— 表情包素材库：网页里添加 / 替换 / 改标签 / 删除 ——
      if (pathname === '/api/stickers' && method === 'GET') {
        try {
          const store = StickerStore.forConfig(runtime.config);
          // 2026-11-26 审计修复（第二轮）：这个接口和 /api/stickers/overview 返回同一份
          // 2.6 MB 数据，却还在走无缓存的全部重算（实测 743ms，冷启动更久）。
          // 统一走 listCached，两边口径也一致（overview 已经改了，这里漏了）。
          const data = store.listCached({ withSize: true });
          return json(res, 200, { ok: true, ...data });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/stickers/file' && method === 'GET') {
        try {
          const store = StickerStore.forConfig(runtime.config);
          const hit = store.read(url.searchParams.get('name'));
          res.writeHead(200, {
            'Content-Type': hit.mime,
            'Content-Length': hit.size,
            'Cache-Control': 'no-cache',
          });
          return fs.createReadStream(hit.file).pipe(res);
        } catch (err) {
          return json(res, 404, { ok: false, error: '找不到这张表情' });
        }
      }
      if (pathname === '/api/stickers' && method === 'POST') {
        let body;
        try {
          body = await readBody(req, 12 * 1024 * 1024);
        } catch (err) {
          return json(res, err.statusCode || 400, { ok: false, error: err.message });
        }
        try {
          const data = String((body && body.data) || '').replace(/^data:[^,]*,/, '');
          if (!data) return json(res, 400, { ok: false, error: '没有收到图片内容' });
          const buffer = Buffer.from(data, 'base64');
          if (!sniffImage(buffer)) return json(res, 400, { ok: false, error: '这不是图片（只支持 png / gif / jpg / webp）' });
          const store = StickerStore.forConfig(runtime.config);
          const out = store.add({
            name: body && body.name,
            buffer,
            tags: body && body.tags,
            replace: Boolean(body && body.replace),
          });
          runtime.logger.info(`表情包${out.replaced ? '替换' : '添加'}：${out.name}` + (out.tags.length ? `（${out.tags.join('、')}）` : ''));
          return json(res, 200, { ok: true, ...out, library: store.listCached({ withSize: true }) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/stickers/tags' && method === 'POST') {
        try {
          const body = await readBody(req);
          const store = StickerStore.forConfig(runtime.config);
          const out = store.setTags(body && body.name, body && body.tags);
          return json(res, 200, { ok: true, ...out, library: store.listCached({ withSize: true }) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/stickers/delete' && method === 'POST') {
        try {
          const body = await readBody(req);
          const store = StickerStore.forConfig(runtime.config);
          const out = store.remove(body && body.name);
          runtime.logger.info(`表情包删除：${out.name}`);
          return json(res, 200, { ok: true, ...out, library: store.listCached({ withSize: true }) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      // 批量：一次改一堆的标签 / 一起删（控制台多选）
      if (pathname === '/api/stickers/batch' && method === 'POST') {
        try {
          const body = await readBody(req);
          const store = StickerStore.forConfig(runtime.config);
          const out = store.batch({ names: body && body.names, action: body && body.action, tags: body && body.tags });
          const touched = out.done.length + out.removed.length;
          if (touched) {
            runtime.logger.info(`表情包批量${body.action === 'delete' ? '删除' : '改标签'}：${touched} 张`
              + (out.failed.length ? `，失败 ${out.failed.length} 张` : ''));
          }
          return json(res, 200, { ok: true, ...out, library: store.listCached({ withSize: true }) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // —— 语音条：音色池 / 试听合成（走桥接端 --test-tts，与真正发送用同一套引擎） ——

      // 2026-11-27：真人试听台。清单存本地，只回文件名和元数据，不回绝对路径。
      const ttsQaDir = () => path.join(runtime.config.paths.dataDir, 'tts');
      const ttsQaManifest = () => path.join(ttsQaDir(), 'qa-manifest.json');
      const ttsQaResult = () => path.join(ttsQaDir(), 'qa-result.json');
      const readTtsJson = (file, fallback) => {
        try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || fallback; }
        catch { return fallback; }
      };
      const recordTtsQaItem = (item) => {
        if (!item || !item.file) return;
        const file = ttsQaManifest();
        const doc = readTtsJson(file, { items: [] });
        const items = Array.isArray(doc.items) ? doc.items : [];
        if (items.some((x) => x && x.file === item.file)) return;
        items.push(item);
        try {
          fs.mkdirSync(ttsQaDir(), { recursive: true });
          safeFile.writeJsonAtomic(file, { items: items.slice(-300) }, { backup: true });
        } catch { /* 清单写失败不影响试听 */ }
      };
      if (pathname === '/api/tts/qa' && method === 'GET') {
        const doc = readTtsJson(ttsQaManifest(), { items: [] });
        const result = readTtsJson(ttsQaResult(), { scores: {}, note: '' });
        return json(res, 200, {
          ok: true,
          items: Array.isArray(doc.items) ? doc.items : [],
          scores: result.scores || {},
          note: String(result.note || ''),
          updatedAt: result.updatedAt || 0,
        });
      }
      if (pathname === '/api/tts/qa' && method === 'POST') {
        const body = await readBody(req);
        const scores = body && body.scores && typeof body.scores === 'object' && !Array.isArray(body.scores) ? body.scores : {};
        const doc = { scores, note: String((body && body.note) || '').slice(0, 4000), updatedAt: Date.now() };
        try {
          fs.mkdirSync(ttsQaDir(), { recursive: true });
          safeFile.writeJsonAtomic(ttsQaResult(), doc, { backup: true });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
        runtime.logger.info(`TTS 真人试听评分已保存（${Object.keys(scores).length} 条）`);
        return json(res, 200, { ok: true, ...doc });
      }

      if (pathname === '/api/tts/voices' && method === 'GET') {
        const cfg = tts.normalizeTts(runtime.config.tts || {});
        // 2026-12-06 能力中心：把「当前这家要不要 Key / 有没有 Key / 从哪来的」一起带出去，
        // 页面顶部就能直接说清楚，不用人去翻 config.json。
        let hubTts = null;
        try {
          const st = providers.capabilityStatus(config);
          hubTts = st.capabilities.tts;
        } catch { hubTts = null; }
        return json(res, 200, {
          ok: true,
          voice: cfg.voice,
          voices: cfg.voices,
          voiceMode: cfg.voiceMode,
          styleVoices: cfg.styleVoices,
          pitch: cfg.pitch,
          speed: cfg.speed,
          volume: cfg.volume,
          styles: cfg.styles,
          known: Object.values(tts.KNOWN_VOICES),
          engine: (runtime.config.tts && runtime.config.tts.engine) || 'auto',
          edgeVoice: (runtime.config.tts && runtime.config.tts.edgeVoice) || '',
          sapiVoice: (runtime.config.tts && runtime.config.tts.sapiVoice) || '',
          enabled: !(runtime.config.tts && runtime.config.tts.enabled === false),
          hub: hubTts,
        });
      }
      // —— 音色样本：丢一段音频，量出基频，挑最接近的内置音色并校准变调 ——
      if (pathname === '/api/voice/sample' && method === 'GET') {
        let info = null;
        try {
          info = JSON.parse(fs.readFileSync(path.join(runtime.config.paths.dataDir, 'voice.json'), 'utf8'));
        } catch { info = null; }
        return json(res, 200, { ok: true, sample: info });
      }
      if (pathname === '/api/voice/sample' && method === 'POST') {
        try {
          const body = await readBody(req, 20 * 1024 * 1024);
          const b64 = String((body && body.data) || '').replace(/^data:[^,]*,/, '');
          if (!b64) return json(res, 400, { ok: false, error: '没收到音频数据' });
          const buf = Buffer.from(b64, 'base64');
          if (!buf.length) return json(res, 400, { ok: false, error: '音频是空的' });
          if (buf.length > 15 * 1024 * 1024) return json(res, 413, { ok: false, error: '样本太大（>15MB），剪 10~30 秒再传' });
          const dir = path.join(runtime.config.paths.dataDir, 'voice');
          fs.mkdirSync(dir, { recursive: true });
          const mime = String((body && body.mime) || '').toLowerCase();
          const ext = mime.includes('mp3') ? '.mp3'
            : mime.includes('wav') ? '.wav'
              : mime.includes('m4a') || mime.includes('mp4') ? '.m4a'
                : mime.includes('ogg') ? '.ogg' : '.wav';
          const file = path.join(dir, 'sample' + ext);
          // 2026-12-07（t5 二）：声纹样本二进制同样原子写
          safeFile.writeFileAtomic(file, buf);
          const out = voiceprint.analyze(file);
          if (!out.ok) return json(res, 400, { ok: false, error: out.error });
          // 落进 config.json：音色 + 变调（以后每次合成都按这个来）
          applyConfigPatch(runtime, { 'tts.voice': out.voice, 'tts.pitch': out.pitch });
          const info = {
            file: path.relative(runtime.config.root, file).replace(/\\/g, '/'),
            name: String((body && body.name) || path.basename(file)).slice(0, 80),
            f0: out.f0,
            voicedRatio: out.voicedRatio,
            seconds: out.seconds,
            voice: out.voice,
            pitch: out.pitch,
            note: out.note,
            at: Date.now(),
          };
          safeFile.writeJsonAtomic(path.join(runtime.config.paths.dataDir, 'voice.json'), info, { backup: true });
          runtime.logger.info('音色样本：' + out.note);
          return json(res, 200, { ok: true, sample: info, analysis: out });
        } catch (err) {
          runtime.logger.warn('分析音色样本失败：' + (err && err.message));
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/tts/preview' && method === 'GET') {
        // 试听：把一句话交给桥接端合成，返回本地 wav 路径（前端 <audio> 直接播）。
        // 引擎链、音色、语气变调和真正发送完全一致 —— 调出来什么样，发出去就是什么样。
        const say = String(url.searchParams.get('text') || '').trim().slice(0, 120);
        const style = String(url.searchParams.get('style') || '').trim();
        const voice = String(url.searchParams.get('voice') || '').trim();
        // 2026-11-26 复查修复（R3 C49/P1）：三个滑杆也要传下去 —— 以前试听只认配置里的
        // 变调，页面上拧半天「试听还是不变」，用户以为坏了。
        const clampNum = (v, lo, hi, dflt) => {
          const n = Number(v);
          if (!Number.isFinite(n)) return dflt;
          return Math.min(hi, Math.max(lo, n));
        };
        const hasPitch = String(url.searchParams.get('pitch') || '').trim() !== '';
        const hasSpeed = String(url.searchParams.get('speed') || '').trim() !== '';
        const hasVolume = String(url.searchParams.get('volume') || '').trim() !== '';
        const pitch = clampNum(url.searchParams.get('pitch'), -12, 12, NaN);
        const speed = clampNum(url.searchParams.get('speed'), 0.5, 2, NaN);
        const volume = clampNum(url.searchParams.get('volume'), 0, 2, NaN);
        if (!say) return json(res, 400, { ok: false, error: '要试听的话不能为空' });
        const root = runtime.config.root || projectRoot();
        const py = path.join(root, 'runtime', 'python', 'python.exe');
        const script = path.join(root, 'examples', 'wechatauto_bridge.py');
        if (!fs.existsSync(py) || !fs.existsSync(script)) {
          return json(res, 200, { ok: false, error: '桥接端不在（缺少 runtime/python/python.exe 或 examples/wechatauto_bridge.py）', offline: true });
        }
        // 先让 JS 端把「最终音色 / 变调」算出来给前端看，再交给桥接端真实合成
        const previewCfg = Object.assign({}, runtime.config.tts || {});
        if (hasPitch && Number.isFinite(pitch)) previewCfg.pitch = pitch;
        if (hasSpeed && Number.isFinite(speed)) previewCfg.speed = speed;
        if (hasVolume && Number.isFinite(volume)) previewCfg.volume = volume;
        const preview = tts.preview(say, { style, voice, cfg: previewCfg });
        const args = [script, '--test-tts', say];
        if (style) args.push('--style', style);
        if (voice) args.push('--voice', voice);
        if (hasPitch && Number.isFinite(pitch)) args.push('--pitch', String(pitch));
        if (hasSpeed && Number.isFinite(speed)) args.push('--speed', String(speed));
        if (hasVolume && Number.isFinite(volume)) args.push('--volume', String(volume));
        const result = await new Promise((resolve) => {
          const t0 = Date.now();
          execFile(py, args, { cwd: root, timeout: 60000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
            const text = `${stdout || ''}\n${stderr || ''}`;
            // 桥接端日志里会打印「合成成功：<wav 路径>（N KB）」，从这里抓出文件路径
            let wav = '';
            const m = text.match(/合成成功[：:]\s*([^\s（(]+(?:\.wav|\.mp3|\.m4a))/i) || text.match(/[A-Za-z]:\\[^\r\n]*\.wav/i) || text.match(/(?:\/[^\s\r\n]+\.wav)/i);
            if (m) wav = String(m[1]).trim();
            resolve({ ok: !err, wav, stdout: text, ms: Date.now() - t0, error: err ? String((err && err.message) || err) : '' });
          });
        });
        // 2026-11-26 复查修复（R3 C54/P1）：把「实际用的引擎」也回给前端。
        const wantEngine = String((runtime.config.tts && runtime.config.tts.engine) || 'auto');
        let usedEngine = '';
        const em = String(result.stdout || '').match(/合成引擎[：:]\s*([^\r\n]+)/);
        if (em) usedEngine = String(em[1] || '').trim();
        const fellBack = Boolean(usedEngine) && wantEngine !== 'auto' && usedEngine !== wantEngine;

        // wav 文件名（供 /api/tts/audio 流式播放）
        // 2026-11-25 审计修复（report_imgtts F-11）：不再把服务器上的 wav 绝对路径
        // 回给前端（信息泄漏），播放只靠 wavName 走 /api/tts/audio
        let wavName = '';
        if (result.wav) {
          wavName = path.basename(result.wav);
          // 真人试听矩阵：qa=1 时记入清单（只存文件名和元信息，路径不外泄）
          if (String(url.searchParams.get('qa') || '') === '1') {
            try {
              const qaFile = path.join(runtime.config.root || projectRoot(), 'data', 'tts', wavName);
              const buf = fs.readFileSync(qaFile);
              recordTtsQaItem({
                file: wavName,
                say,
                voice: preview.voice,
                style: preview.style,
                filter: preview.filter,
                pitch: preview.pitch,
                speed: preview.speed,
                volume: preview.volume,
                engine: usedEngine || '',
                fallback: fellBack,
                bytes: buf.length,
                sha256: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16),
                at: Date.now(),
              });
            } catch { /* 清单失败不影响试听 */ }
          }
        }
        // 2026-11-26 第二轮审计修复（R2-04）：上一轮只删了 wav 字段，**漏了 log**。
        // log 是桥接 stdout 的原文，里面每一行都带绝对路径：
        //   「找到 ffmpeg： <APP_DIR>\runtime\ffmpeg\bin\ffmpeg.exe」
        //   「合成成功：<APP_DIR>\data\tts\xxx.wav（47 KB）」
        // 前端把 log 直接显示在页面上，等于绕个弯把目录结构和安装路径又漏了一遍。
        // 这里在回给前端之前把盘符路径抹掉，只留文件名。
        const safeLog = String(result.stdout || '')
          .replace(/[A-Za-z]:\\[^\r\n]*?[\\/]([^\\/\r\n]+)(?=[（(\r\n]|$)/g, '…\\$1')
          .slice(-2000);
        // 2026-11-26 复查修复（R3 C54/P1）：把「实际用的引擎」也回给前端。
        return json(res, 200, {
          ok: true, preview, wavName, ms: result.ms, log: safeLog, error: result.error || '',
          engine: usedEngine, wantEngine, fallback: fellBack,
        });
      }
      if (pathname === '/api/tts/audio' && method === 'GET') {
        // 把 data/tts 下刚合成的 wav 流式回给 <audio> 播放（只允许 data/tts 目录里的文件名）
        const name = path.basename(String(url.searchParams.get('f') || '')).replace(/\.\./g, '');
        if (!/^[\w.-]+\.(wav|mp3|m4a)$/i.test(name)) return json(res, 400, { ok: false, error: '非法文件名' });
        const root = runtime.config.root || projectRoot();
        const file = path.join(root, 'data', 'tts', name);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '音频不存在' });
        const ext = path.extname(file).toLowerCase();
        const mime = ext === '.mp3' ? 'audio/mpeg' : ext === '.m4a' ? 'audio/mp4' : 'audio/wav';
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-cache', 'Content-Length': fs.statSync(file).size });
        return fs.createReadStream(file).pipe(res);
      }

      // —— 表情包发送管理：策略 + 今天发了几张 + 为什么没发 ——
      if (pathname === '/api/stickers/groups' && method === 'GET') {
        try {
          // 已知的群聊（用于「按群禁标签」配置：列出 chatId + 群名，控制台直接选）
          const groups = [];
          const seen = new Set();
          for (const [, sess] of runtime.store.sessions) {
            if (sess.chatType !== 'group') continue;
            const id = String(sess.chatId || sess.key || '').trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            groups.push({ id, title: String(sess.title || '') });
          }
          groups.sort((a, b) => (b.title ? 1 : 0) - (a.title ? 1 : 0) || a.id.localeCompare(b.id));
          return json(res, 200, { ok: true, groups });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/stickers/overview' && method === 'GET') {
        try {
          const store = StickerStore.forConfig(runtime.config);
          // 2026-11-25 审计修复（UI 盲点 / 性能）：以前每次刷新都全量 list()，
          // 2851 张图光 statSync 就要 1.7 秒、JSON 2 MB，而且 Node 是单线程 ——
          // 打开表情页的几秒里健康检查打不进来，守护连续 3 次超时直接把服务重拉，
          // 用户看到的是「一进表情页鲸鲸就掉线」。现在走带目录/清单 mtime 失效的
          // 缓存，重复刷新 30 秒 → 30 毫秒。
          const lib = store.listCached({ withSize: true });
          const gate = runtime.bot && runtime.bot.stickerGate;
          const summary = gate ? gate.summary() : null;
          // 每个标签几张：控制台按「张数」排序，一眼看出哪个情绪素材够不够
          // 2026-11-25 审计修复（性能）：以前是 lib.tags.map(t => items.filter(...))，
          // 922 个标签 × 2851 张图 ≈ 260 万次 includes()，实测 2 秒 —— 纯白烧 CPU。
          // 改成一遍扫完再查表，2 秒 → 2 毫秒。
          const countMap = new Map();
          for (const it of lib.items) {
            for (const t of it.tags) countMap.set(t, (countMap.get(t) || 0) + 1);
          }
          const tagCounts = lib.tags.map((t) => ({ tag: t, count: countMap.get(t) || 0 }));
          tagCounts.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh'));
          return json(res, 200, {
            ok: true,
            dir: lib.dir,
            items: lib.items,
            tags: lib.tags,
            tagCounts,
            stats: {
              total: lib.items.length,
              tags: lib.tags.length,
              bytes: lib.items.reduce((n, it) => n + (it.size || 0), 0),
              gif: lib.items.filter((it) => it.ext === '.gif').length,
              noTags: lib.items.filter((it) => !it.tags.length).length,
            },
            policy: summary,
            lastNotes: (runtime.bot && runtime.bot.lastStickerNotes) || [],
            config: {
              enabled: !(runtime.config.sticker && runtime.config.sticker.enabled === false),
              defaultTag: (runtime.config.sticker && runtime.config.sticker.defaultTag) || '开心',
              maxPerReply: (runtime.config.sticker && runtime.config.sticker.maxPerReply) || 1,
              favorite: !(runtime.config.sticker && runtime.config.sticker.favorite === false),
              moodPick: !(runtime.config.sticker && runtime.config.sticker.moodPick === false),
              recentLimit: runtime.config.sticker && runtime.config.sticker.recentLimit,
            },
          });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/stickers/policy' && method === 'POST') {
        try {
          const body = await readBody(req);
          const patch = body && body.policy && typeof body.policy === 'object' ? body.policy : {};
          // 走和调试台同一条保存路径：写回 config.json、立刻生效、顺手清掉会盖住它的网页设置
          const next = { 'sticker.policy': normalizePolicy({ ...(runtime.config.sticker && runtime.config.sticker.policy), ...patch }) };
          // 「自动补表情的概率」和策略一起写：以前表情页先存策略、再单独打一次 /api/config，
          // 两个请求不是原子的 —— 中途失败就是「策略存了、概率没存」，页面还显示「已保存」。
          if (body && body.chance !== undefined && body.chance !== null && body.chance !== '') {
            const ch = Number(body.chance);
            if (Number.isFinite(ch)) {
              // 允许传 0~1 的小数，也允许传百分数（100 = 100%）
              next['sticker.chance'] = Math.max(0, Math.min(1, ch > 1 ? ch / 100 : ch));
            }
          }
          const out = applyConfigPatch(runtime, next);
          const gate = runtime.bot && runtime.bot.stickerGate;
          return json(res, 200, { ok: true, changed: out.changed, policy: gate ? gate.summary() : null });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/stickers/policy/group' && method === 'POST') {
        try {
          const body = await readBody(req);
          const gid = String((body && body.groupId) || '').trim();
          if (!gid || !/^[\w@.-]+$/.test(gid)) {
            return json(res, 400, { ok: false, error: '群 id 不合法' });
          }
          const { normalizeGroupMutedTags } = require('./src/stickerPolicy');
          const cur = normalizeGroupMutedTags(runtime.config.sticker && runtime.config.sticker.policy && runtime.config.sticker.policy.groupMutedTags);
          const want = Array.isArray(body && body.tags) ? body.tags.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 60) : [];
          // 按标签批量点选：传入完整新列表，覆盖这个群的禁用标签
          const next = { ...cur };
          if (want.length) next[gid] = want;
          else delete next[gid];
          const out = applyConfigPatch(runtime, { 'sticker.policy.groupMutedTags': next });
          const gate = runtime.bot && runtime.bot.stickerGate;
          runtime.logger.info(`群「${gid}」禁用标签已更新：${want.join('、') || '（清空）'}`);
          return json(res, 200, { ok: true, changed: out.changed, groupMutedTags: next, policy: gate ? gate.summary() : null });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }
      if (pathname === '/api/stickers/policy/reset' && method === 'POST') {
        try {
          const gate = runtime.bot && runtime.bot.stickerGate;
          if (!gate) return json(res, 400, { ok: false, error: '发送管理还没初始化' });
          const summary = gate.resetCounters();
          runtime.logger.info('表情包发送记录已清空（配额重置）');
          return json(res, 200, { ok: true, policy: summary });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      if (pathname === '/api/debug/state' && method === 'GET') {
        return json(res, 200, debugState(runtime));
      }
      if (pathname === '/api/debug/sessions' && method === 'GET') {
        return json(res, 200, { ok: true, sessions: debugSessions(runtime) });
      }
      if (pathname === '/api/debug/prompt' && method === 'POST') {
        const body = await readBody(req);
        return json(res, 200, await debugPrompt(runtime, body));
      }
      if (pathname === '/api/debug/reset' && method === 'POST') {
        const body = await readBody(req);
        if (!body.key) return json(res, 400, { ok: false, error: '缺少 key' });
        runtime.store.resetSession(String(body.key));
        runtime.logger.info('调试台清空了会话记忆：' + String(body.key));
        return json(res, 200, { ok: true });
      }

      // 主动搭话：桥接定时来问「现在该不该发」（时间窗 / 频率 / 每日上限都在 src/care.js 里算）
      if (pathname === '/api/care/due' && method === 'GET') {
        const cq = new URL(req.url, 'http://localhost');
        const last = Number(cq.searchParams.get('last') || 0);
        const sentToday = Number(cq.searchParams.get('sentToday') || 0);
        const out = care.careDue(runtime.config, {
          lastSentTs: Number.isFinite(last) && last > 0 ? last : 0,
          sentToday: Number.isFinite(sentToday) ? sentToday : 0,
        });
        return json(res, 200, { ok: true, ...out });
      }

      // 主动搭话：生成那句关心的话（带最近聊天上下文，避免每次同一句）
      if (pathname === '/api/care' && method === 'GET') {
        try {
          const cq = new URL(req.url, 'http://localhost');
          const out = await careForChat(runtime, cq.searchParams.get('chat') || '');
          return json(res, 200, out);
        } catch (err) {
          runtime.logger.warn('生成搭话失败：' + (err && err.message));
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 追问：桥接定时来问「有没有哪个私聊，她问了一句对方还没回」
      if (pathname === '/api/followup/due' && method === 'GET') {
        try {
          const out = followupDueList(runtime);
          return json(res, 200, out);
        } catch (err) {
          runtime.logger.warn('检查追问失败：' + (err && err.message));
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 追问：生成那句追问的话
      if (pathname === '/api/followup' && method === 'GET') {
        try {
          const fq = new URL(req.url, 'http://localhost');
          const out = await followupForChat(runtime, fq.searchParams.get('chat') || '');
          return json(res, 200, out);
        } catch (err) {
          runtime.logger.warn('生成追问失败：' + (err && err.message));
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 追问：桥接发出去之后回报一笔（今天追了几次、这个会话上次追的时间）
      if (pathname === '/api/followup/sent' && method === 'POST') {
        const body = await readBody(req);
        const key = String(body.chat || '');
        const state = loadFollowupState(runtime);
        state.count = (Number(state.count) || 0) + 1;
        if (key) state.perChat[key] = Date.now();
        saveFollowupState(runtime, state);
        runtime.logger.info(`追问已发出（今天第 ${state.count} 次）：${key}`);
        return json(res, 200, { ok: true, count: state.count });
      }

      // 生日祝福：桥接定时来问「今天谁过生日、还没祝福过」
      if (pathname === '/api/birthday/due' && method === 'GET') {
        const due = runtime.profileBook ? runtime.profileBook.birthdayDue() : [];
        return json(res, 200, {
          ok: true,
          count: due.length,
          due: due.map((p) => ({ chat: p.uid, name: p.name, birthday: p.birthday })),
        });
      }

      // 生日祝福：生成那句祝福（用档案里的称呼 / 看法写）
      if (pathname === '/api/birthday' && method === 'GET') {
        try {
          const bq = new URL(req.url, 'http://localhost');
          const out = await birthdayForChat(runtime, bq.searchParams.get('chat') || '');
          return json(res, 200, out);
        } catch (err) {
          runtime.logger.warn('生成生日祝福失败：' + (err && err.message));
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 生日祝福发出去之后打个标记：同一天不会重复发
      if (pathname === '/api/birthday/done' && method === 'POST') {
        try {
          const body = await readBody(req);
          const person = findWechatPerson(runtime, String(body.chat || ''));
          if (person && runtime.profileBook) runtime.profileBook.markBirthdayWished(person.id);
          return json(res, 200, { ok: true, name: person ? person.name : '' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      /* ---------------- 朋友圈 ---------------- */

      // 桥接定时来问「现在该不该发朋友圈」
      if (pathname === '/api/moments/due' && method === 'GET') {
        const mq = new URL(req.url, 'http://localhost');
        const last = Number(mq.searchParams.get('last') || 0);
        const sentToday = Number(mq.searchParams.get('sentToday') || 0);
        const state = loadMomentsState(runtime);
        const out = moments.momentsDue(runtime.config, {
          lastSentTs: Number.isFinite(last) && last > 0 ? last : state.lastTs,
          sentToday: Number.isFinite(sentToday) ? sentToday : state.count,
        });
        return json(res, 200, { ok: true, ...out, state });
      }

      // 生成一条朋友圈正文（网页预览 / 桥接发送都走这里）
      // withImage=1 时顺手去网上找一张配图（找不到就当没有，不影响发文）
      if (pathname === '/api/moments/compose' && method === 'GET') {
        try {
          const cq = new URL(req.url, 'http://localhost');
          const out = await composeMoment(runtime, {
            kind: cq.searchParams.get('kind') || '',
            topic: cq.searchParams.get('topic') || '',
          });
          const wantImage = ['1', 'true', 'yes'].includes(String(cq.searchParams.get('withImage') || ''));
          if (wantImage && out && out.ok && out.text) {
            const img = await findMomentImage(
              runtime, out.text, out.kind || '',
              String(cq.searchParams.get('imageSource') || '')
            );
            out.image = img.ok ? img.file : '';
            out.imageUrl = img.ok ? img.url : '';
            out.imageSource = img.source || '';
            out.imageQuery = img.query || '';
            out.imagePrompt = img.prompt || '';
            if (!img.ok) out.imageError = img.error || '';
          }
          return json(res, 200, out);
        } catch (err) {
          runtime.logger.warn('生成朋友圈文案失败：' + (err && err.message));
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 只找一张配图（网页上「换一张图」用）
      // mode=ai 强制让她自己画；不给就按设置里的来源走
      if (pathname === '/api/moments/image' && method === 'GET') {
        try {
          const iq = new URL(req.url, 'http://localhost');
          const q = String(iq.searchParams.get('q') || '').trim();
          const kind = String(iq.searchParams.get('kind') || '').trim();
          const mode = String(iq.searchParams.get('mode') || '').trim();
          if (!q && mode !== 'ai') return json(res, 400, { ok: false, error: '给个关键词（q=…）' });
          if (mode === 'ai') {
            const dir = path.join((runtime.config.paths && runtime.config.paths.dataDir) || '.', 'moments-img');
            const cfg = moments.normalizeMoments(runtime.config);
            const imgCfg2 = runtime.config.image || {};
            const tgt2 = momentImageTarget(runtime);
            const drawn = await imagegen.generateImage({
              apiKey: tgt2.apiKey,
              baseUrl: tgt2.baseUrl,
              provider: tgt2.provider,
              model: t2iModelOf(runtime, tgt2),
              dir, text: q, kind,
              promptPrefix: String(imgCfg2.promptPrefix || ''),
              promptSuffix: String(imgCfg2.promptSuffix || ''),
              appearance: String((runtime.config.persona || {}).appearance || ''),
            });
            logImageTarget(runtime, tgt2, { ok: Boolean(drawn && drawn.ok), error: drawn && drawn.error });
            if (!drawn.ok) return json(res, 500, { ok: false, error: drawn.error || '没画出来' });
            // 2026-11-27 复检修复（A09-27 / N09-27）：11/26 实测生图落到
            // data/moments-img/，但 /api/image/gallery 读的是 data/persona/generated/，
            // 网页「她的照片」永远是空的。这里拷一份进档案库并写明来源。
            let galleryEntry = null;
            try {
              const rec = genGallery.record(runtime.config, {
                file: drawn.file,
                scene: String(q || kind || '朋友圈配图').slice(0, 200),
                stage: String((runtime.config.persona && runtime.config.persona.stage) || ''),
                source: 'moments',
                copy: true,
              });
              if (rec && rec.ok) galleryEntry = rec;
            } catch (err) {
              runtime.logger.warn('生图写入档案库失败（不影响出图）：' + String((err && err.message) || err));
            }
            return json(res, 200, {
              ok: true, file: drawn.file, url: drawn.url, source: 'ai',
              prompt: drawn.prompt, actualPrompt: drawn.actualPrompt, bytes: drawn.bytes,
              model: t2iModelOf(runtime, tgt2),
              gallery: galleryEntry,
            });
          }
          const img = await findMomentImage(runtime, q, kind, mode);
          return json(res, 200, { ok: true, ...img });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 看看这次会给她写什么画面描述（不真画，省额度）
      if (pathname === '/api/moments/image-prompt' && method === 'GET') {
        const pq = new URL(req.url, 'http://localhost');
        const cfg = moments.normalizeMoments(runtime.config);
        return json(res, 200, {
          ok: true,
          prompt: imagegen.buildImagePrompt({
            text: String(pq.searchParams.get('q') || ''),
            kind: String(pq.searchParams.get('kind') || ''),
            extra: String(pq.searchParams.get('extra') || ''),
            appearance: String((runtime.config.persona || {}).appearance || ''),
          }),
          character: imagegen.CHARACTER,
          negative: imagegen.NEGATIVE,
          // 2026-12-06：这里回给页面的应该是「真会用的模型」，统一问 t2iModelOf
          model: t2iModelOf(runtime, null),
          source: cfg.imageSource,
        });
      }

      // 预览刚画/刚下的配图（只允许 data/moments-img 里的，防目录穿越）
      if (pathname === '/api/moments/file' && method === 'GET') {
        try {
          const fq = new URL(req.url, 'http://localhost');
          const name = path.basename(String(fq.searchParams.get('name') || ''));
          if (!name) return json(res, 400, { ok: false, error: '给个文件名（name=…）' });
          const dir = path.join((runtime.config.paths && runtime.config.paths.dataDir) || '.', 'moments-img');
          const full = path.join(dir, name);
          if (!full.startsWith(dir)) return json(res, 400, { ok: false, error: '路径不对' });
          if (!fs.existsSync(full)) return json(res, 404, { ok: false, error: '这张图不在了' });
          const ext = path.extname(full).toLowerCase();
          const type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
          return fs.createReadStream(full).pipe(res);
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 发出去之后回报一笔：记下今天第几条、上次什么时候
      if (pathname === '/api/moments/done' && method === 'POST') {
        const body = await readBody(req);
        const state = loadMomentsState(runtime);
        state.count = (Number(state.count) || 0) + 1;
        state.lastTs = Date.now();
        saveMomentsState(runtime, state);
        runtime.logger.info(`朋友圈已发布（今天第 ${state.count} 条）：${String(body.text || '').slice(0, 30)}`);
        return json(res, 200, { ok: true, ...state });
      }

      // 控制台看状态：今天发了几条、下次什么时候能动
      if (pathname === '/api/moments' && method === 'GET') {
        const state = loadMomentsState(runtime);
        const cfg = moments.normalizeMoments(runtime.config);
        const due = moments.momentsDue(runtime.config, {
          lastSentTs: state.lastTs,
          sentToday: state.count,
        });
        return json(res, 200, {
          ok: true, cfg, state, due,
          kinds: moments.MOMENT_KINDS,
          labels: moments.KIND_LABEL,
          freqs: moments.MOMENT_FREQ,
          freqLabels: moments.FREQ_LABEL,
          freqLabel: moments.freqLabelOf(cfg.everyMinutes),
        });
      }

      // 看看「这阵子」攒了多少素材（调试用：为什么她这次写的是这一句）
      if (pathname === '/api/moments/memory' && method === 'GET') {
        try {
          const mq = new URL(req.url, 'http://localhost');
          const cfg = moments.normalizeMoments(runtime.config);
          const days = Number(mq.searchParams.get('days') || cfg.summaryDays) || cfg.summaryDays;
          const memory = recentExperience(runtime, days);
          return json(res, 200, {
            ok: true, days, useSummary: cfg.useSummary,
            chars: memory.length,
            preview: memory.slice(-800),
          });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 别人在她朋友圈下面评论了 → 要不要回、回什么
      // 桥接端会用 /api/act 排队去发，这里只负责「判断 + 写话」
      if (pathname === '/api/moments/reply' && method === 'POST') {
        try {
          const body = await readBody(req);
          const cfg = moments.normalizeMoments(runtime.config);
          const item = body.moment || {};
          const st = loadMomentsState(runtime);
          const decided = moments.pickCommentsToReply(cfg, item, {
            repliedIds: new Set((st.repliedIds || []).map(String)),
            repliedToday: Number(st.replyCount) || 0,
          });
          if (!decided.reply) {
            return json(res, 200, { ok: true, reply: false, reason: decided.reason, chance: decided.chance });
          }
          // 给每条挑中的评论写一句回复
          const persona = (runtime.persona && runtime.persona.current) || {};
          // 上下文：这阵子经历的事（缓存一次，多条回复共用）+ 每个人各自的档案印象
          let sharedMemory = '';
          try {
            if (cfg.useSummary) sharedMemory = recentExperience(runtime, cfg.summaryDays) || '';
          } catch (err) {
            runtime.logger.warn('写朋友圈回复时整理记忆失败（只是少点上下文）：' + (err && err.message));
          }
          const replies = [];
          for (const cm of decided.targets) {
            let about = null;
            try {
              about = momentReplyAbout(runtime, cm);
            } catch { about = null; }
            const prompt = moments.buildReplyPrompt({
              persona, moment: item, comment: cm, memory: sharedMemory, about,
            });
            let text = '';
            try {
              if (cfg.useModel && !runtime.llm.isMock) {
                const raw = await runtime.llm.complete({ system: prompt.system, turns: [{ role: 'user', content: prompt.user }] });
                text = moments.cleanMomentText(raw, 60);
                // 模型有时会写「小明：…」，把已经带上名字的前缀去掉，避免「小明：小明，…」
                const said = String(cm.nickname || '').trim();
                if (said && text.startsWith(said)) {
                  const stripped = text.slice(said.length).replace(/^[，,：:、\s]+/u, '').trim();
                  if (stripped.length >= 4) text = stripped;
                }
              }
            } catch (err) {
              runtime.logger.warn('写朋友圈回复失败，用兜底话术：' + (err && err.message));
            }
            if (!text) {
              // 兜底：按评论内容给一句不尴尬的回应
              const said = String(cm.text || '');
              text = /[?？]/.test(said) ? '嗯……回头跟你说' : /哈哈|笑/.test(said) ? '哈哈你也很逗' : '嗯嗯，我记着了';
            }
            replies.push({
              commentId: cm.id || '',
              to: cm.nickname || '',
              toUser: cm.username || '',
              refNickname: cm.refNickname || '',
              text,
              key: `${item.tid}:${cm.id || cm.ts || cm.text}`,
            });
          }
          return json(res, 200, { ok: true, reply: true, reason: 'ok', chance: decided.chance, replies });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 回完一条记账：避免同一句评论反复回
      if (pathname === '/api/moments/replied' && method === 'POST') {
        const body = await readBody(req);
        const st = loadMomentsState(runtime);
        st.replyCount = (Number(st.replyCount) || 0) + 1;
        const key = String(body.key || '').trim();
        if (key) {
          const ids = Array.isArray(st.repliedIds) ? st.repliedIds : [];
          if (!ids.includes(key)) ids.push(key);
          // 只留最近 200 条，别让状态文件无限长
          st.repliedIds = ids.slice(-200);
        }
        saveMomentsState(runtime, st);
        runtime.logger.info(`回过一条评论（今天第 ${st.replyCount} 条）：${String(body.text || '').slice(0, 30)}`);
        return json(res, 200, { ok: true, ...st });
      }

      // 读朋友圈：桥接端从 sns.db 读回来，看板 / 调试用
      // （真正的读取在桥接端，服务端这边只留一个占位说明，避免 404）
      if (pathname === '/api/moments/read' && method === 'GET') {
        // 读朋友圈只有桥接端能干（要解密 sns.db），服务端不重复造轮子：
        // 排一个 read 动作让它去读，结果落在 data/moments-cache.json，这里再取回来。
        const mq = new URL(req.url, 'http://localhost');
        const limit = Math.max(1, Math.min(50, Number(mq.searchParams.get('limit') || 5)));
        const cacheFile = path.join(
          (runtime.config.paths && runtime.config.paths.dataDir) || '.', 'moments-cache.json');

        // 先看缓存：够新就直接给（桥接每 20 分钟会顺手刷一次）
        let cached = null;
        try {
          const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
          if (raw && Array.isArray(raw.items) && Number(raw.ts)) cached = raw;
        } catch { cached = null; }

        const fresh = cached && Date.now() - Number(cached.ts) < 30 * 60 * 1000;
        const force = String(mq.searchParams.get('force') || '') === '1';
        if (fresh && !force) {
          return json(res, 200, {
            ok: true, cached: true, ts: Number(cached.ts),
            items: cached.items.slice(0, limit),
          });
        }

        // 缓存不新鲜 → 排个任务让桥接去读
        try {
          const q = getActionQueue(runtime);
          q.push('read-moments', { limit, dedupeKey: 'read-moments' });
        } catch (err) {
          runtime.logger.warn('排「读朋友圈」任务失败：' + (err && err.message));
        }
        if (cached) {
          return json(res, 200, {
            ok: true, cached: true, stale: true, ts: Number(cached.ts),
            items: cached.items.slice(0, limit),
            hint: '已经让桥接去读新的了，过十几秒再点一次',
          });
        }
        return json(res, 200, {
          ok: true, cached: false, items: [],
          hint: '已经让桥接去读了，过十几秒再点一次',
        });
      }

      /* ---------------- 好友申请 ---------------- */

      // 控制台看配置 + 今天加了几个人
      if (pathname === '/api/friends' && method === 'GET') {
        const cfg = friends.normalizeFriends(runtime.config);
        const state = loadFriendsState(runtime);
        return json(res, 200, {
          ok: true, cfg, state,
          due: friends.addDue(runtime.config, { addedToday: state.count }),
          statuses: friends.REQUEST_STATUS,
        });
      }

      // 桥接读「新的朋友」列表后回报：服务端说哪些该同意
      if (pathname === '/api/friends/requests' && method === 'POST') {
        try {
          const body = await readBody(req);
          const rows = Array.isArray(body.rows) ? body.rows : [];
          const parsed = rows.map((r) => friends.parseRequest(typeof r === 'string' ? r : (r && r.name) || ''));
          // manual=true：这条请求来自「主人在微信里明确说了『通过好友 xxx』」，
          // 不该被 friend.autoAccept 这个总开关拦住（黑名单、已过期照样生效）。
          const picked = friends.pickAcceptable(runtime.config, parsed, { manual: Boolean(body.manual) });
          return json(res, 200, { ok: true, ...picked, cfg: friends.normalizeFriends(runtime.config) });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 主动加好友：先问该不该（每日上限），过了就排一条任务让桥接去加
      if (pathname === '/api/friends/add' && method === 'POST') {
        try {
          const body = await readBody(req);
          const account = String(body.account || '').trim();
          if (!account) return json(res, 400, { ok: false, error: '要加谁？给个手机号 / QQ 号 / 微信号' });
          const state = loadFriendsState(runtime);
          const due = friends.addDue(runtime.config, { addedToday: state.count });
          if (!due.due) {
            return json(res, 200, { ok: false, skipped: true, reason: due.reason, state, cfg: due.cfg });
          }
          const greeting = friends.greetingOf(runtime.config, String(body.name || ''));
          const q = getActionQueue(runtime);
          const { item, deduped } = q.push('friend', {
            account,
            greeting,
            dedupeKey: `friend:${account}`,
          });
          return json(res, 200, { ok: true, queued: true, deduped, action: item, greeting });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 同意好友申请：body 里给行名（微信那一整串），不给就按配置自动挑
      if (pathname === '/api/friends/accept' && method === 'POST') {
        try {
          const body = await readBody(req);
          const names = Array.isArray(body.names)
            ? body.names.map((x) => String(x || '')).filter(Boolean)
            : String(body.name || '').trim()
              ? [String(body.name).trim()]
              : [];
          if (!names.length) return json(res, 400, { ok: false, error: '要同意哪一条？把那一行的名字给我' });
          const q = getActionQueue(runtime);
          const { item, deduped } = q.push('accept', {
            names,
            dedupeKey: 'accept:' + names.join('|').slice(0, 120),
          });
          return json(res, 200, { ok: true, queued: true, deduped, action: item });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      /* ---------------- 手动动作队列 ---------------- */

      // 网页页面取一份动作 token（只发给本机打开的本站页面）
      if (pathname === '/api/act-token' && method === 'GET') {
        // 2026-11-26 审计复核：以前用 Origin.host === Host 判同源，两者都由请求方决定，
        // 伪造一下就通过（实测能拿到 token）。Host 已经在入口按白名单拦掉了，
        // 这里再加一条：Origin 的 hostname 必须真的是本机地址，不能只是「等于 Host」。
        const host = String(req.headers.host || '');
        const origin = String(req.headers.origin || req.headers.referer || '');
        const localNames = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
        let sameOrigin = false;
        try {
          const o = new URL(origin);
          sameOrigin = Boolean(origin) && String(o.host) === host && localNames.has(String(o.hostname).toLowerCase());
        } catch { sameOrigin = false; }
        const fromPage = String(req.headers['x-whale-page'] || '') === '1';
        const loopback = isLoopbackRemote(req);
        // 页面同源，或者本机脚本直连（无 Origin）；别的一律不给
        if (!((sameOrigin && fromPage) || (loopback && !origin))) {
          return json(res, 403, { ok: false, error: '只给本机页面发动作 token' });
        }
        return json(res, 200, { ok: true, token: getActToken(runtime) });
      }

      // 网页上的动作：拍一拍 / 发朋友圈 / 加好友 / 同意申请，统一从这里排队
      if (pathname === '/api/act' && method === 'POST') {
        // 鉴权：检查见 checkActAuth 注释（P3-13）
        const denied = checkActAuth(runtime, req);
        if (denied) {
          runtime.logger.warn(`拒了一个动作请求（${req.headers.origin || req.headers.referer || '无来源'}）：${pathname}`);
          return json(res, 403, { ok: false, error: denied });
        }
        try {
          const body = await readBody(req);
          const kind = String(body.kind || '').trim();
          if (!actions.ACTION_KINDS.includes(kind)) {
            return json(res, 400, { ok: false, error: `不认识的动作用：${kind || '(空)'}` });
          }
          const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
          // 拍一拍 / 加好友这类要指定对象，缺了直接拦掉，别让桥接端瞎猜
          if (kind === 'poke' && !String(payload.who || '').trim()) {
            return json(res, 400, { ok: false, error: '拍一拍要指定谁（payload.who）' });
          }
          // 同意好友：names 必须非空。空列表到桥接端会「一条都没同意成」，
          // 但回执早就说「能通过的都通过」了 —— 那是假回执（P1-01）。
          // 空 = 让桥接自动挑（payload.auto），这里补上这个标记。
          if (kind === 'accept') {
            const names = Array.isArray(payload.names)
              ? payload.names.map((x) => String(x || '').trim()).filter(Boolean)
              : [];
            if (!names.length) payload.auto = true;
            payload.names = names;
          }
          const q = getActionQueue(runtime);
          const { item, deduped } = q.push(kind, payload);
          if (!deduped) {
            runtime.logger.info(`动作已排队：${actions.KIND_LABEL[kind] || kind} ${JSON.stringify(payload).slice(0, 80)}`);
          }
          return json(res, 200, { ok: true, queued: true, deduped, action: item, counts: q.counts() });
        } catch (err) {
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 桥接来取一条任务（没有就返回 task:null）
      if (pathname === '/api/act/take' && method === 'GET') {
        // 2026-11-25 审计修复（发现 1/H-03）：以前完全无鉴权，本机任意进程
        // 可以抢走任务、拿到加好友账号/朋友圈文案。现在要求桥接身份。
        const denied = checkBridgeAuth(runtime, req);
        if (denied) return json(res, 403, { ok: false, error: denied });
        const q = getActionQueue(runtime);
        // 2026-12-07 t5 P0：把「动作失败通知」顺路交给桥接。
        // 桥接每 5 秒来一次，这里取走即清空，由它用现有 send_text 发给主人。
        // 这样不需要新的推送通道，也不用桥接改协议（多的字段老桥接会忽略）。
        const notices = loadActionNotices(runtime);
        let pendingNotices = [];
        if (notices.items.length) {
          pendingNotices = notices.items.slice();
          saveActionNotices(runtime, { items: [] });
        }
        return json(res, 200, {
          ok: true,
          task: q.take(),
          counts: q.counts(),
          notices: pendingNotices,
        });
      }

      // 桥接回报执行结果
      if (pathname === '/api/act/done' && method === 'POST') {
        // 同上：回报接口也要桥接身份（伪造回执会虚增加好友计数）
        const denied = checkBridgeAuth(runtime, req);
        if (denied) return json(res, 403, { ok: false, error: denied });
        try {
          const body = await readBody(req);
          const q = getActionQueue(runtime);
          const item = q.finish(String(body.id || ''), {
            ok: Boolean(body.ok),
            skipped: Boolean(body.skipped),
            note: String(body.note || ''),
          });
          if (!item) return json(res, 404, { ok: false, error: '没有这条任务' });
          // 加好友成功了才记「今天加了几个」——失败了不算额度，免得白占名额
          // （2026-11-25 修复发现 2：只认 running→done 的真实流转，重复回报不再计数）
          if (item.kind === 'friend' && item.status === 'done' && item._counted !== true) {
            item._counted = true;
            const st = loadFriendsState(runtime);
            st.count = (Number(st.count) || 0) + 1;
            st.added = Array.isArray(st.added) ? st.added : [];
            const acct = String((item.payload && item.payload.account) || '');
            if (acct && !st.added.includes(acct)) st.added.push(acct);
            saveFriendsState(runtime, st);
          }
          runtime.logger.info(
            `动作${item.status === 'done' ? '完成' : item.status === 'skipped' ? '跳过' : '失败'}：` +
            `${actions.KIND_LABEL[item.kind] || item.kind}${item.note ? `（${item.note}）` : ''}`,
          );
          // 2026-12-07 t5 P0 假返还：失败时给主人留一条中文通知（同 kind+同因 5 分钟只发一次）
          const noticeText = queueActionFailureNotice(runtime, item);
          return json(res, 200, { ok: true, action: item, counts: q.counts(), notice: noticeText || '' });
        } catch (err) {
          return json(res, 400, { ok: false, error: String((err && err.message) || err) });
        }
      }

      // 控制台看队列
      if (pathname === '/api/act' && method === 'GET') {
        const q = getActionQueue(runtime);
        const aq = new URL(req.url, 'http://localhost');
        const status = aq.searchParams.get('status') || '';
        const limit = Number(aq.searchParams.get('limit') || 30);
        return json(res, 200, {
          ok: true,
          counts: q.counts(),
          items: q.list({ status, limit: Number.isFinite(limit) ? limit : 30 }),
          labels: actions.KIND_LABEL,
          kinds: actions.ACTION_KINDS,
          // 还没送到主人手上的失败通知（调试台/验收脚本可自查）
          pendingNotices: loadActionNotices(runtime).items,
        });
      }

      // 每天 03:00 的自动整理也能手动触发（调试台「整理全部档案」按钮走这里）
      if (pathname === '/api/profiles/insight-all' && method === 'POST') {
        try {
          const out = await runAllInsights(runtime);
          return json(res, out.ok ? 200 : 400, out);
        } catch (err) {
          runtime.logger.warn('整理全部档案失败：' + (err && err.message));
          return json(res, 500, { ok: false, error: String((err && err.message) || err) });
        }
      }

      if (pathname === '/api/chat' && method === 'POST') {
        return await handleChat(runtime, req, res);
      }

      if (pathname === '/api/reset' && method === 'POST') {
        const body = await readBody(req);
        const sessionId = sanitizeId(body.sessionId || 'default');
        if (body.all) {
          runtime.store.resetAll();
          if (runtime.memoryCurve) runtime.memoryCurve.clearAll();
        } else {
          const mode = body.mode === 'group' ? 'group' : 'private';
          const key = `web:${mode === 'group' ? 'g' : 'u'}:${sessionId}:${mode}`;
          runtime.store.resetSession(key);
          if (runtime.memoryCurve) runtime.memoryCurve.clearFor({ key });
        }
        return json(res, 200, { ok: true });
      }

      if (pathname === '/api/memory' && method === 'GET') {
        const sessionId = sanitizeId(url.searchParams.get('sessionId') || 'default');
        const mode = url.searchParams.get('mode') === 'group' ? 'group' : 'private';
        const key = `web:${mode === 'group' ? 'g' : 'u'}:${sessionId}:${mode}`;
        const sessions = {
          private: runtime.store.listNotes(`web:u:${sessionId}:private`),
          group: runtime.store.listNotes(`web:g:${sessionId}:group`),
        };
        const curve = runtime.memoryCurve ? runtime.memoryCurve.describeFor({ key, limit: 12 }) : [];
        return json(res, 200, { ok: true, key, notes: sessions[mode], all: sessions, curve, summary: storeSummary(runtime) });
      }

            // 桥接心跳：让网页知道「桥接在不在、UIA 通不通」。没这个，服务端只能看到
      // 「我收到了消息」，根本不知道回复有没有可能发出去。
      if (pathname === '/api/bridge/heartbeat' && method === 'POST') {
        const hb = await readBody(req);
        const platform = String((hb && hb.platform) || 'wechat').toLowerCase();
        const gw = gateways.get(platform);
        if (!gw) return json(res, 404, { ok: false, error: `未知平台 ${platform}` });
        if (!gw.verifyToken(req, hb)) return json(res, 403, { ok: false, error: 'token 不对' });
        return json(res, 200, gw.heartbeat(hb));
      }

      // 2026-11-27：webhook 入站 token 轮换。只回掩码和文件路径，不回明文；
      // 旧 token 在 rotationGraceSec 内仍可用，桥接脚本改读 token 文件后无需手改配置。
      const rotateMatch = pathname.match(/^\/api\/gateway\/(wechat|douyin)\/rotate-token$/);
      if (rotateMatch && method === 'POST') {
        const pageHead = String(req.headers['x-whale-page'] || '');
        const tokenHead = String(req.headers['x-whale-token'] || '');
        let allowed = pageHead === '1';
        if (!allowed && tokenHead) {
          try { allowed = tokenHead === getActToken(runtime); } catch { allowed = false; }
        }
        if (!allowed) return json(res, 403, { ok: false, error: '轮换 webhook token 要鉴权：从本站页面操作，或先 GET /api/act-token 再带 X-Whale-Token' });
        const gw = gateways.get(rotateMatch[1]);
        if (!gw) return json(res, 404, { ok: false, error: `未知平台 ${rotateMatch[1]}` });
        const out = rotateInboundToken(gw, runtime.config);
        runtime.logger.info(`[${rotateMatch[1]}] webhook 入站 token 已轮换：${out.tokenMasked} → 文件 ${out.tokenFile}`);
        return json(res, out.ok ? 200 : 400, out);
      }

      const webhookMatch = pathname.match(/^\/webhook\/([a-zA-Z]+)$/);
      if (webhookMatch) {
        const platform = webhookMatch[1].toLowerCase();
        const gateway = gateways.get(platform);
        if (!gateway) return json(res, 404, { ok: false, error: `未知平台 ${platform}` });
        if (method === 'GET') {
          if (!gateway.verifyToken(req, null)) return json(res, 403, { ok: false, error: 'token 不对' });
          const challenge = url.searchParams.get('challenge') || url.searchParams.get('echostr');
          if (challenge) {
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end(challenge);
          }
          return json(res, 200, gateway.status());
        }
        if (method !== 'POST') return json(res, 405, { ok: false, error: '这个接口不支持这种请求方式' });
        const body = await readBody(req);
        if (!gateway.verifyToken(req, body)) {
          logger.warn(`[${platform}] webhook token 校验失败`);
          return json(res, 403, { ok: false, error: 'token 不对' });
        }
        if (!gateway.options.enabled) {
          return json(res, 200, { ok: true, skipped: 'adapter_disabled' });
        }
        // 本地桥接会带 x-whale-bridge: 1。它靠 HTTP 响应拿回复，
        // 所以「没配 outboundUrl」对它是正常的，不该按「发不出去」报警。
        // 2026-11-26 复查修复（R3 A6）：以前 body.local 也算数 —— 那是请求体里的字段，
        // 能打到 webhook 的调用方都能自己写 local=true，把自己的消息伪装成
        // 「本机桥接」，顺便让「回复没配置出口」的告警闭嘴。现在只认服务端能验证的东西：
        //   x-whale-bridge: 1 且（本机回环 或 带了正确的动作 token）。
        // 本机桥接照旧工作（它从 127.0.0.1 连过来），从别的机器伪造 body.local 不再生效。
        const isLocalBridge = (() => {
          if (String(req.headers['x-whale-bridge'] || '') !== '1') return false;
          if (isLoopbackRemote(req)) return true;
          const want = getActToken(runtime);
          return Boolean(want) && String(req.headers['x-whale-token'] || '') === want;
        })();
        const result = await gateway.handleInbound(body, { local: isLocalBridge });
        return json(res, 200, result);
      }

      if (method === 'GET' || method === 'HEAD') return serveStatic(runtime, req, res, pathname);
      return json(res, 404, { ok: false, error: '没有这个地址' });
    } catch (err) {
      const status = err.statusCode || 500;
      logger.error(`${method} ${pathname} 出错：` + (err && err.stack ? err.stack : err));
      if (status === 500) return json(res, 500, { ok: false, error: '服务器打了个结，请看控制台日志' });
      return json(res, status, { ok: false, error: err.message });
    }
  };
}

/* ------------------------------------------------------------------ */
/* 启动 / 停止                                                         */
/* ------------------------------------------------------------------ */

/* 进程级兜底：浏览器关页面 / 桥接超时断连时，响应流会抛 ECONNRESET；
 * 后台任务（画图、朋友圈配图）也可能留下未 catch 的 Promise。
 * 以前这两类都会让 Node 直接 exit 1（守护 2 秒后重拉），表现为「她突然不回了」。
 * 这里统一记日志并让进程活着；真的连续炸才交给守护重启。 */
const processGuard = { logger: null, rejections: 0, exceptions: 0, lastLogAt: 0 };
function installProcessGuards(logger) {
  processGuard.logger = logger;
  if (processGuard.installed) return;
  processGuard.installed = true;
  const report = (kind, err) => {
    processGuard[kind] += 1;
    const detail = err && err.stack ? err.stack : String(err && err.message ? err.message : err);
    const msg = (kind === 'rejections' ? '未捕获的 Promise 拒绝（已拦下，进程继续）：' : '未捕获异常（已拦下，进程继续）：') + detail;
    try { processGuard.logger && processGuard.logger.error(msg); } catch { /* ignore */ }
    try { console.error(msg); } catch { /* ignore */ }
  };
  process.on('unhandledRejection', (reason) => report('rejections', reason));
  process.on('uncaughtException', (err) => report('exceptions', err));
}

function openBrowser(url, logger) {
  const cmd =
    process.platform === 'win32'
      ? `start "" "${url}"`
      : process.platform === 'darwin'
        ? `open "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, (err) => {
    if (err && logger) logger.warn('没能自动打开浏览器，请手动访问：' + url);
  });
}

async function startServer({ root = projectRoot(), env = process.env, port, host, openBrowser: shouldOpen } = {}) {
  const runtime = createRuntime({ root, env });
  const { config, logger } = runtime;
  // 「她的一天」：生成过的就装回 persona.schedule（没生成过就继续用内置模板）
  runtime.lifePlan = life.load(lifeFileOf(config));
  installLife(runtime);
  const handler = createHandler(runtime);
  installProcessGuards(logger);
  const server = http.createServer((req, res) => {
    // 客户端提前断开（关网页 / 桥接超时）时，往 res 上写会抛 ECONNRESET；
    // 没有 error 监听就会变成未捕获异常，把整个服务带走。
    res.on('error', (err) => {
      try { logger.debug('响应连接已断开：' + (err && err.code || err && err.message || err)); } catch { /* ignore */ }
    });
    req.on('error', () => { /* 客户端断开，忽略 */ });
    // 2026-11-26 审计修复（发现：全站没有一条安全响应头）：
    // X-Frame-Options / CSP 防「别的网页把本站嵌进 iframe 里骗点击」，
    // nosniff 防 MIME 嗅探，no-referrer 防地址栏带 token 外泄到第三方。
    // 只加在静态页与 API 上，不影响任何现有功能（本站没有跨域嵌入需求）。
    try {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      // frame-ancestors 用 CSP 再兜一层；其余指令放开，避免把内联脚本/样式打断
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
    } catch { /* 已经发过头了就忽略 */ }
    Promise.resolve(handler(req, res)).catch((err) => {
      logger.error('未捕获错误：' + (err && err.stack ? err.stack : err));
      try { json(res, 500, { ok: false, error: '鲸鲸这边出了点小问题，稍后再试' }); } catch { /* ignore */ }
    });
  });
  server.keepAliveTimeout = 5000;

  // 注意：port = 0 是「让系统分配随机端口」，不能被 || 吞掉
  const requestedPort = port !== undefined && port !== null ? Number(port) : Number(config.server.port);
  const listenPort = Number.isFinite(requestedPort) && requestedPort >= 0 && requestedPort <= 65535 ? requestedPort : 8787;
  const listenHost = host || config.server.host || '127.0.0.1';
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, listenHost, resolve);
  });
  const actualPort = server.address().port;
  const url = `http://${listenHost === '0.0.0.0' ? '127.0.0.1' : listenHost}:${actualPort}`;

  // 每天 03:00 自动整理档案（挂在 runtime 上，供手动触发接口调用）
  const dailyInsight = scheduleDailyInsight(runtime);
  runtime.dailyInsight = dailyInsight;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (dailyInsight) dailyInsight.close();
    // SSE / keep-alive 连接会让 server.close() 一直等，先强制断开空闲连接
    try { if (server.closeIdleConnections) server.closeIdleConnections(); } catch { /* ignore */ }
    setTimeout(() => {
      try { if (server.closeAllConnections) server.closeAllConnections(); } catch { /* ignore */ }
    }, 300).unref?.();
    await new Promise((resolve) => server.close(resolve));
    // 关掉 config.json 的监听：不然测试/重启时临时目录被删掉，fs.watch 会抛 EPERM
    try { if (runtime.configWatcher) runtime.configWatcher.close(); } catch { /* ignore */ }
    runtime.store.close();
    if (runtime.profileBook) runtime.profileBook.close();
    if (runtime.memoryCurve) runtime.memoryCurve.close();
    if (runtime.accounts) runtime.accounts.save();
    logger.close();
  };
  server.on('close', () => {
    runtime.store.close();
    if (runtime.profileBook) runtime.profileBook.close();
    if (runtime.memoryCurve) runtime.memoryCurve.close();
    if (runtime.accounts) runtime.accounts.save();
  });

  const open = shouldOpen === undefined ? Boolean(config.server.openBrowser) : shouldOpen;
  if (open) setTimeout(() => openBrowser(url, logger), 400);

  return { server, runtime, port: actualPort, host: listenHost, url, close };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

function replyChannelLabel(config) {
  const g = (config.gateway && config.gateway.wechat) || {};
  if (g.outboundUrl) return `中转网关 ${g.outboundUrl}`;
  return '本地桥接（要另开一个「启动微信桥接.bat」窗口，回复才发得出去）';
}

function printBanner(runtime, url) {
  const { llm, config } = runtime;
  const lines = [
    '',
    '  🐋  鲸鲸 · 深海聊天机器人  ',
    `  版本：       v${runtime.version}`,
    '  ────────────────────────────────────────────',
    `  网页聊天：   ${url}`,
    `  运行模式：   ${llm.isMock ? '演示模式（还没配置模型，用内置台词）' : `${llm.providerLabel} · ${llm.model}`}`,
    `  模型服务：   ${llm.providerLabel}${llm.needsKey ? (llm.apiKey ? '（Key 已配置）' : '（未填 Key）') : '（本地/免 Key）'}`,
    `  记忆文件：   ${config.paths.storeFile}`,
    `  回复发送：   ${replyChannelLabel(config)}`,
    `  接入微信：   POST ${url}/webhook/wechat   （见 docs/接入微信.md）`,
    `  接入抖音：   POST ${url}/webhook/douyin   （见 docs/接入抖音.md）`,
    '  ────────────────────────────────────────────',
    '  按 Ctrl+C 停止',
    '',
  ];
  console.log(lines.join('\n'));
}

/** 试一次 bind：端口被占用时返回 {ok:false, code:'EADDRINUSE'} */
function probePort(host, port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      try { srv.close(); } catch { /* ignore */ }
      resolve(result);
    };
    srv.once('error', (err) => finish({ ok: false, code: (err && err.code) || 'ERROR' }));
    srv.once('listening', () => finish({ ok: true }));
    try {
      srv.listen({ host, port, exclusive: true });
    } catch (err) {
      finish({ ok: false, code: (err && err.code) || 'ERROR' });
    }
    setTimeout(() => finish({ ok: false, code: 'TIMEOUT' }), timeoutMs).unref();
  });
}

async function runDoctor() {
  const root = projectRoot();
  ensureConfigFile(root);
  const config = loadConfig({ root });
  const rt = resolveRuntime(config);
  const checks = [];
  const push = (name, ok, detail) => checks.push({ name, ok, detail });

  push('Node 版本', parseInt(process.version.slice(1), 10) >= 18, process.version);
  push('web 目录', fs.existsSync(path.join(root, 'web', 'index.html')), path.join(root, 'web', 'index.html'));
  push('config.json', fs.existsSync(config.paths.configFile), config.paths.configFile);
  push(
    '模型服务',
    !rt.mock || !rt.needsKey,
    `${rt.providerLabel} · ${rt.model}${rt.needsKey ? (rt.apiKey ? '（Key 已配置）' : '（未填 Key → 演示模式，可在设置里换免费模型）') : '（本地/免 Key，不需要 Key）'}`
  );
  push('API Key', Boolean(rt.apiKey) || !rt.needsKey, rt.apiKey ? maskKey(rt.apiKey) + '（来源：' + rt.apiKeySource + '）' : rt.needsKey ? '未配置' : '不需要');
  // 2026-11-27：生图 Key 单独一行，来源说清楚，避免「明明配了却说没 Key」
  try {
    const imgTarget = imagegen.imageTargetOf(config);
    push(
      '生图 Key',
      Boolean(imgTarget.apiKey) || config.image?.enabled === false,
      config.image?.enabled === false
        ? '画图功能已关闭'
        : `${imgTarget.provider} · ${imgTarget.model || '默认模型'} · ${imgTarget.keyMasked || '未配置'} · 来源 ${imgTarget.keySource}`
    );
  } catch (err) {
    push('生图 Key', false, String((err && err.message) || err));
  }
  try {
    fs.mkdirSync(config.paths.dataDir, { recursive: true });
    const probe = path.join(config.paths.dataDir, '.write-test');
    // 2026-12-07（t5 二）：用原子写探针，等于把「tmp + fsync + rename」整条链路
    // 一起体检了（以前只写一个 2 字节文件，rename 权限问题测不出来）。
    safeFile.writeFileAtomic(probe, 'ok');
    fs.unlinkSync(probe);
    push('数据目录可写', true, config.paths.dataDir);
  } catch (err) {
    push('数据目录可写', false, err.message);
  }
  // 端口检查要真的试一次 bind：以前这里写死 true，服务已经在 8787 上跑着，
  // doctor 还报「端口可用」，让人以为可以再启动一个（实际会 EADDRINUSE）。
  const portProbe = await probePort(config.server.host, config.server.port);
  push(
    '端口状态',
    portProbe.ok,
    portProbe.ok
      ? `${config.server.host}:${config.server.port}`
      : `${config.server.host}:${config.server.port} 已被占用（${portProbe.code || '未知原因'}）—— 可能已经有一个鲸鲸在跑；再启动会失败`
  );
  // —— 语音 / 看图 / 表情包：静态体检。全套真调用的检查在「一键修复并自检.bat」里 ——
  const ttsCfg = config.tts || {};
  const voiceCfg = config.voice || {};
  // 配了自定义 API 就排在最前面（桥接端 tts_engine_order 是同一个顺序）
  const ttsChain = [
    ttsCfg.customUrl ? '自定义 API' : '',
    'dashscope',
    'edge-tts',
    'Windows 离线',
  ].filter(Boolean).join(' → ');
  // 只有 voiceMode=random/rotate 才是「随机/轮换」；fixed（默认）就是固定用 voice，
  // 以前不管模式一律印「随机：…」，和实际行为对不上。
  const ttsVoiceMode = String(ttsCfg.voiceMode || 'fixed').toLowerCase();
  const ttsPoolMode = ttsVoiceMode === 'random' ? '随机' : ttsVoiceMode === 'rotate' ? '轮换' : '';
  push(
    '语音合成',
    ttsCfg.enabled !== false,
    `引擎链 ${ttsCfg.engine || 'auto'}（${ttsChain}）` +
      (ttsCfg.customVoice ? `，音色 ${ttsCfg.customVoice}（自定义）` : `，音色 ${ttsCfg.voice || 'Cherry'}`) +
      (ttsPoolMode && Array.isArray(ttsCfg.voices) && ttsCfg.voices.length && !ttsCfg.customVoice
        ? `（${ttsPoolMode}：${ttsCfg.voices.join('、')}）`
        : '') +
      (ttsCfg.apiKey || voiceCfg.apiKey || ttsCfg.customApiKey ? '，Key 已配置' : '，未配 Key（自动退 Windows 离线语音，断网也能出声）')
  );
  push(
    '语音识别',
    voiceCfg.enabled !== false,
    `${voiceCfg.model || 'qwen3-asr-flash'}${voiceCfg.apiKey ? '，Key 已配置' : '，未配 Key（听不懂语音消息，文字聊天不受影响）'}`
  );
  const visionKey = vision.resolveKey(config);
  push(
    '看图',
    Boolean(visionKey),
    visionKey
      ? `${(config.vision || {}).model || 'glm-4v-flash'}（Key 已配置）`
      : '未配置看图 Key（网页「设置」里填智谱 Key，GLM-4V-Flash 免费额度够用）'
  );
  const stickerRoot = path.join(config.paths.dataDir, 'stickers');
  let stickerCount = 0;
  try {
    stickerCount = fs.readdirSync(stickerRoot, { withFileTypes: true })
      .filter((d) => d.isFile() && /\.(png|gif|jpe?g|webp)$/i.test(d.name)).length;
  } catch { /* 目录不存在算 0 张 */ }
  push('表情包素材', stickerCount > 0, `${stickerCount} 张（${stickerRoot}）`);
  push('全套自检', true, '双击「一键修复并自检.bat」：环境 + 语音合成 + 语音识别 + 看图 + 微信发送一次跑完');
  for (const [platform, gw] of Object.entries(config.gateway || {})) {
    push(
      `${platform} 网关`,
      Boolean(gw && gw.enabled),
      gw && gw.enabled
        ? (gw.outboundUrl
          ? `outbound: ${gw.outboundUrl}`
          // 2026-11-26 复查修复（R3 G19）：这句话以前是「只打印不发送」，但没有 outboundUrl
          // 恰恰是**本地桥接的正常用法**（回复走 HTTP 响应交还桥接），照这么说会让人
          // 以为微信收不到。这里按真实情况分两种说法。
          : '已启用：本地桥接模式（回复随 HTTP 响应交给「启动微信桥接.bat」发送，不需要 outboundUrl）')
        : '未启用（可在 config.json 里开启）'
    );
  }
  console.log('\n🐋 鲸鲸 · 环境自检\n');
  for (const c of checks) console.log(`  ${c.ok ? '✅' : '⚠️ '} ${c.name.padEnd(12, ' ')} ${c.detail}`);
  console.log('\n提示：没有 Key 也能启动——网页里可以选免费的智谱 GLM-4-Flash，或本地 Ollama，全程不花钱。\n');
  return checks.every((c) => c.ok);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--doctor') || args.includes('doctor')) {
    await runDoctor();
    process.exit(0);
  }
  if (args.includes('--debug-info')) {
    const rt = createRuntime({});
    console.log(JSON.stringify({ state: debugState(rt), sessions: debugSessions(rt) }, null, 2));
    rt.store.close();
    process.exit(0);
  }
  const portArg = args.find((a) => /^--port=\d+$/.test(a));
  const port = portArg ? Number(portArg.split('=')[1]) : undefined;
  const noBrowser = args.includes('--no-browser');

  let instance;
  try {
    instance = await startServer({ port, openBrowser: noBrowser ? false : undefined });
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n❌ 端口被占用了（${err.port || '默认端口'}）。换个端口：node server.js --port=8788\n`);
    } else {
      console.error('\n❌ 启动失败：', err && err.stack ? err.stack : err, '\n');
    }
    process.exit(1);
  }
  printBanner(instance.runtime, instance.url);
  instance.runtime.logger.info(`服务已启动 ${instance.url}，模式=${instance.runtime.llm.isMock ? '演示' : '真实 API'}`);
  // 2026-11-26 审计修复（配置发现 F-03）：新装时 inboundToken 就是配置模板里的
  // 「change-me-wechat」占位符，一直没人改。它不算空，所以 verifyToken 会认它 ——
  // 等于任何人只要知道这个默认串（写在 config.example.json 里，人人可见）
  // 就能伪造微信消息让她真的回出去。启动时把话说明白，别等出事才查。
  (() => {
    const gws = (instance.runtime.config && instance.runtime.config.gateway) || {};
    const weak = [];
    for (const [name, label] of [['wechat', '微信'], ['douyin', '抖音']]) {
      const g = gws[name] || {};
      const tok = String(g.inboundToken || '');
      if (g.enabled && (/^change-me/i.test(tok) || (tok && tok.length < 16))) weak.push(`${label}（${tok ? '还是默认口令' : '没配'}）`);
    }
    if (weak.length) {
      instance.runtime.logger.warn(
        `入站口令不安全：${weak.join('、')}。默认口令写在 config.example.json 里，人人可见 —— ` +
        '请到「控制台 → 全部设置 → 网关」改成一串 32 位随机字符，否则别人能伪造微信消息。'
      );
    }
  })();

  const shutdown = async () => {
    console.log('\n🌊 鲸鲸要潜回深海了…');
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main();
}

module.exports = { startServer, createRuntime, createHandler, statusPayload, applySettings, VERSION };
