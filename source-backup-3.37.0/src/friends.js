'use strict';

/**
 * 好友申请（friends）：主动加好友 / 主动同意好友申请。
 *
 * 这一层只放「纯判断」，不碰微信、不碰文件：
 *
 *   - parseRequest(rowName)  把「新的朋友」列表里的一行拆成 {name, greeting, status}
 *     微信 4.x 的这行 Name 是「昵称 + 验证语 + 状态」拼起来的整串，
 *     状态尾词实测只有「已添加」「已过期」，没有尾词的就是待验证。
 *   - shouldAccept(cfg, req) 该不该同意这个申请（关键词白/黑名单 + 开关）。
 *   - addDue(cfg, {addedToday, now})  今天还能不能再主动加人。
 *
 * 「怎么点」是桥接端的事（examples/wechatauto_bridge.py），这里保证判断可测。
 */

/** 申请状态：pending=等待验证 / added=已经是好友 / expired=申请过期 / unknown */
const REQUEST_STATUS = {
  PENDING: 'pending',
  ADDED: 'added',
  EXPIRED: 'expired',
  UNKNOWN: 'unknown',
};

/** 状态尾词（实测样本见 docs：'L.我是L.已添加'、'程天乐我是程天乐已过期'） */
const STATUS_TAILS = [
  { tail: '已添加', status: REQUEST_STATUS.ADDED },
  { tail: '已过期', status: REQUEST_STATUS.EXPIRED },
];

/**
 * 配置 → 规范化的 friend 设置。
 */
function normalizeFriends(config) {
  const c = (config && config.friend) || {};
  const maxAdd = Number(c.maxAddPerDay);
  const every = Number(c.checkEveryMinutes);
  const toList = (v) =>
    Array.isArray(v)
      ? v.map((x) => String(x == null ? '' : x).trim()).filter(Boolean)
      : String(v == null ? '' : v)
          .split(/[,，\s]+/)
          .map((x) => x.trim())
          .filter(Boolean);
  return {
    enabled: c.enabled === undefined ? true : Boolean(c.enabled),
    autoAccept: c.autoAccept === undefined ? false : Boolean(c.autoAccept),
    acceptKeywords: toList(c.acceptKeywords),
    denyKeywords: toList(c.denyKeywords),
    addGreeting: String(c.addGreeting == null ? '' : c.addGreeting).trim().slice(0, 60),
    maxAddPerDay: Number.isFinite(maxAdd) && maxAdd >= 0 ? maxAdd : 3,
    checkEveryMinutes: Number.isFinite(every) && every > 0 ? every : 20,
  };
}

/**
 * 把「新的朋友」一行 Name 拆成 {name, greeting, status}。
 *
 * 实测样本：
 *   'L.我是L.已添加'                       → name='L.'  greeting='我是L.'   status=added
 *   '程天乐我是程天乐已过期'                → name='程天乐' greeting='我是程天乐' status=expired
 *   '程式我是群聊“高一（3）学生群”的程式已过期'  → 群聊来源，greeting 里带「我是群聊」
 *   'A我是A'                               → pending（没有状态尾词）
 *
 * 拆分规则：先切掉状态尾词；剩下的如果还能找到「我是」这个分界，就在那里切开。
 * 找不到就用整串当名字、验证语留空。
 */
function parseRequest(rowName) {
  const raw = String(rowName == null ? '' : rowName).trim();
  if (!raw) return { name: '', greeting: '', status: REQUEST_STATUS.UNKNOWN, raw };
  let body = raw;
  let status = REQUEST_STATUS.PENDING;
  for (const { tail, status: s } of STATUS_TAILS) {
    if (body.endsWith(tail)) {
      body = body.slice(0, -tail.length).trim();
      status = s;
      break;
    }
  }
  // 「我是…」是微信默认招呼语的开头，也是昵称和验证语之间唯一稳定的分界
  let name = body;
  let greeting = '';
  const at = body.indexOf('我是');
  if (at > 0) {
    name = body.slice(0, at).trim();
    greeting = body.slice(at).trim();
  }
  if (!name) name = body;
  return { name, greeting, status, raw };
}

/**
 * 该不该同意这个申请。
 *
 * 规则（顺序有意义）：
 *   1. 不是 pending 的一律不同意（已添加 / 已过期都不用管）；
 *   2. autoAccept 没开就不同意（这是「主动同意」的总开关）；
 *   3. denyKeywords 命中任何一个 → 不同意（黑名单优先于白名单）；
 *   4. acceptKeywords 非空时，必须命中其中一个才同意；空 = 不设白名单，全收。
 *
 * 匹配对象是「昵称 + 验证语」整串，关键词大小写不敏感。
 */
function shouldAccept(config, req) {
  const cfg = normalizeFriends(config);
  const r = req && typeof req === 'object' ? req : parseRequest(req);
  if (!r || r.status !== REQUEST_STATUS.PENDING) {
    return { accept: false, reason: r && r.status ? `status_${r.status}` : 'no_request', cfg };
  }
  if (!cfg.enabled) return { accept: false, reason: 'disabled', cfg };
  if (!cfg.autoAccept) return { accept: false, reason: 'auto_accept_off', cfg };
  const haystack = `${r.name || ''} ${r.greeting || ''}`.toLowerCase();
  for (const kw of cfg.denyKeywords) {
    if (haystack.includes(kw.toLowerCase())) {
      return { accept: false, reason: 'deny_keyword', keyword: kw, cfg };
    }
  }
  if (cfg.acceptKeywords.length) {
    const hit = cfg.acceptKeywords.find((kw) => haystack.includes(kw.toLowerCase()));
    if (!hit) return { accept: false, reason: 'no_accept_keyword', cfg };
    return { accept: true, reason: 'accept_keyword', keyword: hit, cfg };
  }
  return { accept: true, reason: 'ok', cfg };
}

/**
 * 从一堆「新的朋友」行里挑出该同意的。
 * @param {object} config
 * @param {string[]|object[]} rows 行 Name 字符串数组，或已经 parseRequest 过的对象
 * @param {{manual?:boolean}} [opts]
 *   manual=true 表示「主人在聊天里明确下令通过好友」：
 *   autoAccept 这个总开关对它不生效（主人都开口了还拦着就说不通），
 *   但 denyKeywords（黑名单）和状态判断照样生效。
 * @returns {{accept:object[], skip:object[]}}
 */
function pickAcceptable(config, rows, { manual = false } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const accept = [];
  const skip = [];
  // manual 时把 autoAccept / enabled 顶成开，其余规则原样走 shouldAccept
  const cfgOverride = manual
    ? Object.assign({}, config || {}, {
      friend: Object.assign({}, (config && config.friend) || {}, { autoAccept: true, enabled: true }),
    })
    : config;
  for (const row of list) {
    const req = typeof row === 'string' ? parseRequest(row) : row && typeof row === 'object' ? row : null;
    if (!req) continue;
    const verdict = shouldAccept(cfgOverride, req);
    if (verdict.accept) accept.push(Object.assign({}, req, { reason: verdict.reason, keyword: verdict.keyword }));
    else skip.push(Object.assign({}, req, { reason: verdict.reason, keyword: verdict.keyword }));
  }
  return { accept, skip };
}

/** 主动加好友的每日计数（day / count），和服务端其它 state 一个套路 */
function dayKeyOf(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function normalizeAddState(raw, now = Date.now()) {
  const today = dayKeyOf(now);
  if (!raw || raw.day !== today) return { day: today, count: 0, added: [] };
  return {
    day: today,
    count: Number(raw.count) || 0,
    added: Array.isArray(raw.added) ? raw.added.slice(-50) : [],
  };
}

/**
 * 今天还能不能再主动加一个人。
 * @param {object} config
 * @param {{addedToday?:number, now?:number, account?:string}} opts
 */
function addDue(config, { addedToday = 0, now = Date.now(), account = '' } = {}) {
  const cfg = normalizeFriends(config);
  if (!cfg.enabled) return { due: false, reason: 'disabled', cfg };
  if (cfg.maxAddPerDay > 0 && Number(addedToday) >= cfg.maxAddPerDay) {
    return { due: false, reason: 'daily_cap', addedToday: Number(addedToday), maxAddPerDay: cfg.maxAddPerDay, cfg };
  }
  // account 是「这次要加谁」，只做回显；空不空由调用方（接口）先挡
  return { due: true, reason: 'ok', account: String(account || '').trim(), cfg };
}

/** 招呼语：配置里没写就用这句（微信默认那条的口吻） */
const DEFAULT_GREETING = '你好呀，我是鲸鲸～';

function greetingOf(config, who = '') {
  const cfg = normalizeFriends(config);
  const name = String(who || '').trim();
  if (cfg.addGreeting) {
    // 配置里可以写 {who} 占位，加一个具体的人时替换成对方名字
    return name ? cfg.addGreeting.replace(/\{who\}/g, name) : cfg.addGreeting.replace(/\{who\}/g, '');
  }
  return name ? `你好${name}，我是鲸鲸～` : DEFAULT_GREETING;
}

module.exports = {
  REQUEST_STATUS,
  STATUS_TAILS,
  DEFAULT_GREETING,
  normalizeFriends,
  parseRequest,
  shouldAccept,
  pickAcceptable,
  dayKeyOf,
  normalizeAddState,
  addDue,
  greetingOf,
};
