'use strict';

/**
 * 「她的一天」——按年龄 / 职业 / 身份生成一份属于这个人物的作息、空闲和心情曲线。
 *
 * 为什么单独做一个模块：routine.js 里那三套作息（学生 / 上班族 / 自由职业）是
 * 「兜底模板」，18 岁高三和 18 岁大一过得完全不一样，模板答不出「你今天干嘛了」。
 * 用户要的是：改完人设点一下「刷新」，让模型自己想一想——
 *   这个身份的人这个点应该在干什么、闲着的时候会干什么、心情怎么起伏。
 *
 * 生成结果存 data/life.json，并「安装」成 persona.schedule 的自定义 blocks
 * （routine 那条链路不用改：kind=custom 时它本来就按 blocks 走）。
 * 心情曲线由 persona.moodFor 优先采用。
 */

const fs = require('node:fs');
const path = require('node:path');

const PLAN_VERSION = 1;

/** 一天的边界（customDay 的 toMinutes 最大 1439，所以用 23:59 收尾） */
const DAY_START = '00:00';
const DAY_END = '23:59';
const MAX_BLOCKS = 20;

const SYSTEM = [
  '你在帮一个中文聊天角色排「她的一天」。她不是客服、不是助手，是一个有具体生活的人。',
  '只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。字段：',
  '{',
  '  "identity": "一句话说清她是谁（年龄 + 职业/身份 + 在哪个阶段，例如「18 岁高三学生，走读，住家里」）",',
  '  "narrative": "第一人称、80~140 字，像她自己跟人描述平常的一天：几点起、路上多久、白天主要忙什么、晚上怎么放松。要具体（吃什么、坐什么车、和谁），不要写成简历",',
  '  "weekday": [{"from":"06:40","to":"07:10","text":"起床洗漱","busy":false,"hard":false,"sleep":false}],',
  '  "weekend": [ ... 同样格式 ... ],',
  '  "idle": ["闲着的时候会做的一件具体小事", "..."],',
  '  "moods": [{"from":"00:00","to":"07:00","name":"还没醒","hint":"迷迷糊糊，话很短"}]',
  '}',
  '',
  'rules:',
  '1. 所有时间写 HH:MM（24 小时制），必须从 00:00 连续覆盖到 23:59：前一段的 to 等于后一段的 from，中间不能有空档、不能重叠。',
  '2. weekday 和 weekend 各 6~14 段；text 是「她在干什么」的一句话（6~14 字），不要写「学习」「工作」这种空词，要写「在教室上早读」「在工位改方案」「在地铁上刷手机」。',
  '3. busy=true 表示这会儿手上有事（回话会短）；hard=true 表示这会儿真的没法回（上课、上班、熟睡、开会、考试）。只有「在睡觉 / 熟睡 / 深睡」这种真的睡着的段才 sleep=true、hard=true。',
  '   注意「睡到自然醒 / 赖床 / 赖床刷手机 / 刚醒」是已经醒了、躺着看消息，不是睡觉：必须 sleep=false、hard=false，否则群里 @ 她会被作息闸门吞掉、一直不回话。要睡就单独排一段「熟睡」，再接一段醒着的赖床。',
  '4. 必须贴合身份：年龄、职业、阶段决定她在哪、几点起、有没有课/班、通勤多久、周末休不休。不要给高三学生排「下午在咖啡馆写小说」，也不要给上班族排「上午十点还在睡」。',
  '5. idle 给 5~8 条：她闲下来真会做的事，要小、要具体、要符合这个人（学生：刷错题本、听歌发呆；上班族：摸鱼刷短视频、下楼买咖啡；自由职业：整理桌面、给绿植浇水）。不要写「旅游」「看电影」这种要出门半天的事。',
  '6. moods 给 3~6 段，每段 name ≤ 6 字（例如「还没醒」「有点烦」「松下来了」），hint ≤ 30 字说明这会影响她怎么说话；同样要连续覆盖一整天。',
  '7. 不要出现真实人名、学校名、公司名；不要写恋爱、暴力、违法内容。',
].join('\n');

/** 给模型的输入：把人物设定摊开，越具体越好 */
function buildPrompt(persona = {}, { now = new Date(), prev = null } = {}) {
  const p = persona || {};
  const lines = [];
  lines.push('她的人设：');
  lines.push(`- 名字：${p.name || '鲸鲸'}`);
  lines.push(`- 年龄：${Number(p.age) || 20}`);
  lines.push(`- 职业 / 身份：${p.job || '自由职业'}`);
  if (p.personality) lines.push(`- 性格：${p.personality}`);
  if (p.background) lines.push(`- 背景：${p.background}`);
  if (p.appearance) lines.push(`- 外形：${String(p.appearance).slice(0, 160)}`);
  if (p.city) lines.push(`- 城市：${p.city}`);
  lines.push(`- 今天是：${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日（周${'日一二三四五六'[now.getDay()]}）`);
  lines.push('');
  if (prev && prev.narrative) {
    lines.push('她上次的一天大概是这样的（可以沿用合理的部分，但别整段照抄）：');
    lines.push(String(prev.narrative).slice(0, 200));
    lines.push('');
  }
  lines.push('现在按她的身份，把她的一天排出来。');
  return { system: SYSTEM, user: lines.join('\n') };
}

/** 'HH:MM' → 分钟；认不出返回 null */
function toMinutes(v) {
  // 已经算成分钟的数直接收（fillMoods 之后 moods 里就是数字）
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.min(1439, Math.round(v)));
  const m = /^(\d{1,2})\s*[:：]\s*(\d{1,2})$/.exec(String(v == null ? '' : v).trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 24 || mi > 59) return null;
  return Math.min(1439, h * 60 + mi);
}

function toClock(min) {
  const m = Math.max(0, Math.min(1439, Math.round(Number(min) || 0)));
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * 把一段 blocks 排成「从 00:00 到 23:59 连续覆盖」。
 * 模型给的时间经常有缝、有重叠、或者干脆从 07:00 才开始，这里统一收拾：
 *   按 from 排序 → 丢掉非法/空段 → 重叠的截断 → 缝里补「闲着」→ 最后补到 23:59。
 */
function fillDay(list, fallbackText = '闲着') {
  const rows = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') continue;
    const from = toMinutes(item.from);
    const to = toMinutes(item.to);
    let text = String(item.text == null ? '' : item.text).replace(/\s+/g, ' ').trim().slice(0, 16);
    if (from == null || to == null || from === to) continue;
    if (!text) text = fallbackText;
    // 「睡到自然醒 / 赖床 / 刚醒」是醒着躺着看消息，不是睡着；
    // 模型爱把它标成 sleep:true，那样周末上午群里 @ 会被吞、一直不回话。
    const lyingIn = /睡到自然醒|赖床|刚(睡)?醒|醒了/.test(text);
    const sleep = lyingIn ? false : Boolean(item.sleep);
    const base = {
      text,
      busy: Boolean(item.busy),
      hard: lyingIn ? false : (Boolean(item.hard) || sleep),
      sleep,
    };
    if (to < from) {
      // 跨零点的段（「23:40~06:40 在睡觉」是模型最爱写的写法）：
      // 拆成「23:40~23:59」+「00:00~06:40」，否则会被当成非法段落丢掉，
      // 结果整份作息因为「没有睡觉时段」被判废。
      rows.push({ from, to: 1439, ...base });
      rows.push({ from: 0, to, ...base });
    } else {
      rows.push({ from, to, ...base });
    }
  }
  rows.sort((a, b) => a.from - b.from || a.to - b.to);
  const out = [];
  let cursor = 0;
  for (const r of rows) {
    if (out.length >= MAX_BLOCKS - 1) break;
    if (r.to <= cursor) continue;                     // 完全被前一段盖住
    const from = Math.max(cursor, r.from);
    if (from > cursor) out.push({ from: cursor, to: from, text: fallbackText, busy: false, hard: false, sleep: false });
    out.push({ from, to: r.to, text: r.text, busy: r.busy, hard: r.hard, sleep: r.sleep });
    cursor = r.to;
  }
  if (!out.length) {
    out.push({ from: 0, to: 1439, text: fallbackText, busy: false, hard: false, sleep: false });
    return out;
  }
  if (cursor < 1439) out.push({ from: cursor, to: 1439, text: fallbackText, busy: false, hard: false, sleep: false });
  return out.slice(0, MAX_BLOCKS);
}

/** 心情曲线同样要覆盖全天；校验不过就返回空数组（退回默认心情） */
function fillMoods(list) {
  const rows = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== 'object') continue;
    const from = toMinutes(item.from);
    const to = toMinutes(item.to);
    const name = String(item.name == null ? '' : item.name).trim().slice(0, 8);
    if (from == null || to == null || to <= from || !name) continue;
    rows.push({ from, to, name, hint: String(item.hint == null ? '' : item.hint).trim().slice(0, 40) });
  }
  if (!rows.length) return [];
  rows.sort((a, b) => a.from - b.from);
  // 重叠就截断，保证「一个时刻只有一个心情」
  const out = [];
  let cursor = 0;
  for (const r of rows) {
    if (out.length >= 8) break;
    if (r.to <= cursor) continue;
    out.push({ from: Math.max(cursor, r.from), to: r.to, name: r.name, hint: r.hint });
    cursor = Math.max(cursor, r.to);
  }
  return out;
}

function cleanIdle(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const t = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim().slice(0, 24);
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 8);
}

/** 模型输出 → 规范化的 plan；解析不出来返回 null */
function parse(raw, { at = Date.now() } = {}) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  let body = fence ? fence[1] : s;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  body = body.slice(start, end + 1);
  let j;
  try {
    j = JSON.parse(body);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  // 兼容：模型可能只给一份 blocks（不分工作日/周末）
  const weekdaySrc = j.weekday || j.workday || j.weekdays || j.blocks || [];
  // 周末没给 / 给了空数组 → 用工作日的（模型经常只写一份）
  const weekendRaw = j.weekend || j.weekends || j.holiday || [];
  const weekendSrc = Array.isArray(weekendRaw) && weekendRaw.length ? weekendRaw : weekdaySrc;
  const weekday = fillDay(weekdaySrc);
  const weekend = fillDay(weekendSrc);
  const plan = {
    version: PLAN_VERSION,
    generatedAt: Number(at) || Date.now(),
    identity: String(j.identity == null ? '' : j.identity).trim().slice(0, 60),
    narrative: String(j.narrative == null ? '' : j.narrative).replace(/\s+/g, ' ').trim().slice(0, 260),
    weekday,
    weekend,
    idle: cleanIdle(j.idle || j.free || j.hobbies),
    moods: fillMoods(j.moods || j.mood || []),
  };
  // 连睡觉都没有的一天，八成是模型糊出来的，不采用
  if (!plan.weekday.some((b) => b.sleep)) return null;
  if (!plan.narrative) return null;
  return plan;
}

/** 安装成 persona.schedule 的自定义 blocks（routine 直接认） */
function install(config, plan) {
  if (!config || !plan) return false;
  config.persona = config.persona || {};
  const sched = config.persona.schedule || (config.persona.schedule = {});
  const toBlock = (b, days) => ({
    from: toClock(b.from),
    to: toClock(b.to),
    text: b.text,
    busy: b.busy,
    hard: b.hard,
    sleep: b.sleep,
    days,
  });
  sched.kind = 'custom';
  sched.enabled = sched.enabled !== false;
  sched.blocks = [
    ...plan.weekday.map((b) => toBlock(b, [1, 2, 3, 4, 5])),
    ...plan.weekend.map((b) => toBlock(b, [6, 7])),
  ];
  // 给提示词用的附加信息（routine 不读这几个键，只是放在同一处好取）
  sched.life = {
    identity: plan.identity,
    narrative: plan.narrative,
    idle: plan.idle,
    moods: plan.moods,
    generatedAt: plan.generatedAt,
    fromPlan: true,
  };
  return true;
}

/** 从 config 里取已安装的 life 信息 */
function planOf(config) {
  const sched = config && config.persona && config.persona.schedule;
  // useLife=false = 用户明确要「始终用内置模板」，生成过的也不许盖上去
  if (!sched || sched.enabled === false || sched.useLife === false) return null;
  const life = sched.life;
  if (!life || !life.fromPlan) return null;
  return life;
}

/** 某个时刻的心情（没有生成过就返回 null，调用方退回默认心情） */
function moodAt(config, date = new Date()) {
  const life = planOf(config);
  if (!life || !Array.isArray(life.moods) || !life.moods.length) return null;
  const min = date.getHours() * 60 + date.getMinutes();
  const hit = life.moods.find((m) => {
    const from = toMinutes(m.from);
    const to = toMinutes(m.to);
    if (from == null || to == null) return false;
    if (from <= to) return min >= from && min < to;
    return min >= from || min < to;
  });
  if (!hit) return null;
  return { name: hit.name, hint: hit.hint || '按这个状态说话' };
}

/** 提示词里的一段：她的一天 + 闲着会做什么 */
function promptBlock(config, date = new Date()) {
  const life = planOf(config);
  if (!life) return '';
  const lines = ['【她的一天（按她的身份排的，回答「你现在在干嘛 / 今天忙什么」就用这个）】'];
  if (life.identity) lines.push(`- 你是谁：${life.identity}`);
  if (life.narrative) lines.push(`- 平常的一天：${life.narrative}`);
  if (Array.isArray(life.idle) && life.idle.length) {
    lines.push(`- 闲着的时候你可能会：${life.idle.join('、')}（别每次都提，也别全列出来，挑一件说）`);
  }
  const mood = moodAt(config, date);
  if (mood) lines.push(`- 这会儿的心情：${mood.name}——${mood.hint}`);
  return lines.join('\n');
}

/* ---------------- 存盘 ---------------- */

function load(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!raw || raw.version !== PLAN_VERSION) return null;
    // 老文件也要过一遍规范（免得手改坏了）
    return parse(JSON.stringify(raw), { at: Number(raw.generatedAt) || Date.now() });
  } catch {
    return null;
  }
}

function save(file, plan) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(plan, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  PLAN_VERSION,
  SYSTEM,
  DAY_START,
  DAY_END,
  buildPrompt,
  parse,
  fillDay,
  fillMoods,
  install,
  planOf,
  moodAt,
  promptBlock,
  load,
  save,
  toMinutes,
  toClock,
};
