'use strict';

/**
 * 主人对聊天的硬性控制 —— 全项目只在这里判断「这个人能不能聊」。
 *
 * 用户 2026-11-19 的要求：主人说一句「不要跟某某某聊天」，下次真的就不聊了；
 * 反过来也要能解除；再进一步，「谁都别聊」也要能一句话做到。
 *
 * 为什么单独一个文件：
 *   - bot.js 里的 decide() 已经够长了，塞进去后面谁都不敢改；
 *   - 这套判定是纯函数（名单 + 这一条消息 → 理不理），抽出来能直接写测试；
 *   - 网页（/profiles）和微信里的命令要用同一套判定，否则又是「控制台改了微信不生效」。
 *
 * 名单里的每一项既可以写名字（昵称/备注），也可以写 wxid。
 * 匹配规则故意宽松：主人打字时写的是「眭儒恩」，档案里存的是昵称或备注，
 * 只要有一边包含另一边就算命中；但两边都太短（1 个字）时要求完全相等，
 * 否则「L」这种名字会把所有名字里带 L 的人一起拉黑。
 */

const DEFAULTS = {
  enabled: true,
  // 不跟她聊的人：名字或 wxid，见文件头的匹配规则
  blockedPeople: [],
  // 一句话让谁都不理（主人自己除外）：主人说「谁都别聊了」时打开
  refuseAll: false,
  // 拒绝的时候要不要出声。false = 完全不理（默认，省得对方追问）；
  // true = 回一句 refuseLine，免得对方以为人没了
  refuseSpeak: false,
  refuseLine: '现在不太想聊天，晚点再说吧。',
};

/** 去掉首尾空白、常见引号和标点，名单里的项统一成这样再比
 *  （微信昵称常带句点：「L.」和「L」是同一个人；wxid 里的 _ 和 - 要留着） */
function tidyName(value) {
  return String(value == null ? '' : value)
    .replace(/[「」『』"'“”‘’\u3000]/g, '')
    .replace(/[，。、；：！？…·~～.,!?;:]/g, '')
    .replace(/\s+/g, '')
    .trim();
}

/** 配置兜底：没写 control 段也能正常工作 */
function normalizeControl(config) {
  const c = (config && config.control) || {};
  const list = Array.isArray(c.blockedPeople)
    ? c.blockedPeople
    : (typeof c.blockedPeople === 'string' ? c.blockedPeople.split(/[,，、\s]+/) : []);
  const blockedPeople = [];
  const seen = new Set();
  for (const raw of list) {
    const item = tidyName(typeof raw === 'object' && raw ? raw.name || raw.id : raw);
    if (!item) continue;
    const low = item.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    blockedPeople.push(item);
    if (blockedPeople.length >= 100) break;
  }
  const line = String(c.refuseLine == null ? DEFAULTS.refuseLine : c.refuseLine).trim();
  return {
    enabled: c.enabled === undefined ? DEFAULTS.enabled : Boolean(c.enabled),
    blockedPeople,
    refuseAll: Boolean(c.refuseAll),
    refuseSpeak: Boolean(c.refuseSpeak),
    // 留空就用默认那句（否则拒绝时她一句话说不出来）
    refuseLine: (line || DEFAULTS.refuseLine).slice(0, 60),
  };
}
/**
 * 这个名字 / id 有没有在名单里。
 *
 * 匹配宽松但有两处收紧：
 *   - 两边都只有 1 个字时要求完全相等（否则「L」会拉黑一片）；
 *   - 短的那边至少 2 个字才允许「包含」匹配。
 */
function matchesEntry(candidate, entry) {
  const a = tidyName(candidate).toLowerCase();
  const b = tidyName(entry).toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  if (short.length < 2) return false;
  return long.includes(short);
}

/**
 * 这条消息的发送者是不是被主人拉黑的。
 * @returns {{blocked:boolean, hit:string}} hit = 命中的名单项，日志里好交代
 */
function whoBlocked(config, { name = '', id = '' } = {}) {
  const cfg = normalizeControl(config);
  if (!cfg.enabled || !cfg.blockedPeople.length) return { blocked: false, hit: '' };
  for (const entry of cfg.blockedPeople) {
    if (matchesEntry(name, entry) || (id && matchesEntry(id, entry))) {
      return { blocked: true, hit: entry };
    }
  }
  return { blocked: false, hit: '' };
}

/**
 * 这一条到底该不该接话。
 *
 * 注意判定顺序：主人永远不受影响 —— 主人自己就是下命令的人，
 * 如果「谁都别聊」把主人也挡住，那她连「可以聊了」都听不见，就再也解不开了。
 *
 * @returns {{allow:boolean, reason:string, hit:string, speak:boolean, line:string}}
 *   reason: 'master' 主人放行 / 'disabled' 功能关着 / 'blocked' 名单命中 /
 *           'refuse_all' 全都别聊 / 'ok' 正常
 */
function gateChat(config, who) {
  // 注意：解构默认参数（= {}）只在传 undefined 时生效，传 null 照样炸。
  // 这里手动兜一下，免得哪天调用方给了个 null 就把整条消息处理带崩。
  const target = who && typeof who === 'object' ? who : {};
  const name = String(target.name == null ? '' : target.name);
  const id = String(target.id == null ? '' : target.id);
  const isMaster = Boolean(target.isMaster);
  const cfg = normalizeControl(config);
  if (isMaster) return { allow: true, reason: 'master', hit: '', speak: false, line: '' };
  if (!cfg.enabled) return { allow: true, reason: 'disabled', hit: '', speak: false, line: '' };

  if (cfg.refuseAll) {
    return {
      allow: false, reason: 'refuse_all', hit: '',
      speak: cfg.refuseSpeak, line: cfg.refuseLine,
    };
  }
  const hit = whoBlocked(config, { name, id });
  if (hit.blocked) {
    return {
      allow: false, reason: 'blocked', hit: hit.hit,
      speak: cfg.refuseSpeak, line: cfg.refuseLine,
    };
  }
  return { allow: true, reason: 'ok', hit: '', speak: false, line: '' };
}

/** 往名单里加一个（已经有的返回 false，方便命令回话时说「本来就没在聊」） */
function addBlocked(config, who) {
  const name = tidyName(who);
  if (!name) return { ok: false, error: '没说清是谁' };
  const cfg = normalizeControl(config);
  if (cfg.blockedPeople.some((x) => tidyName(x).toLowerCase() === name.toLowerCase())) {
    return { ok: false, error: 'already', list: cfg.blockedPeople };
  }
  const list = [...cfg.blockedPeople, name].slice(0, 100);
  return { ok: true, list };
}

/** 从名单里去掉一个（用的是宽松匹配，所以「不理小明」之后说「理小明吧」能对上） */
function removeBlocked(config, who) {
  const name = tidyName(who);
  if (!name) return { ok: false, error: '没说清是谁' };
  const cfg = normalizeControl(config);
  const list = cfg.blockedPeople.filter((x) => !matchesEntry(x, name) && !matchesEntry(name, x));
  if (list.length === cfg.blockedPeople.length) {
    return { ok: false, error: 'not_in_list', list: cfg.blockedPeople };
  }
  return { ok: true, list };
}

/** 给日志 / 调试台看的一句话 */
function describe(config) {
  const cfg = normalizeControl(config);
  if (!cfg.enabled) return '主人控制：关';
  const parts = [];
  if (cfg.refuseAll) parts.push('谁都不聊');
  if (cfg.blockedPeople.length) parts.push('不聊：' + cfg.blockedPeople.join('、'));
  return '主人控制：' + (parts.length ? parts.join('｜') : '都正常');
}

module.exports = {
  DEFAULTS,
  tidyName,
  normalizeControl,
  matchesEntry,
  whoBlocked,
  gateChat,
  addBlocked,
  removeBlocked,
  describe,
};
