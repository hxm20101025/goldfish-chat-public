'use strict';
/**
 * 作息表：让「她」有真实的一天。
 *
 * 以前 `persona.activityFor()` 是从 14 条居家小事里按小时随机挑一条，
 * 18 岁、自由职业、学生、上班族全都一个样，也永远不会有「明天几点上课」这种答案。
 * 这个模块按 身份（job / age）生成一天的作息，回答「你现在在干嘛」「明天什么时候有空」
 * 以及「上课时间除了主人不回消息」这类问题，都从这里取事实。
 *
 * 语法上保持与 persona.js 其余部分一致：纯函数、无副作用、可用注入的 date 复现。
 */

/** "08:30" -> 510 */
function toMinutes(hhmm, fallback = 0) {
  const m = /^(\d{1,2})\s*[:：]\s*(\d{1,2})$/.exec(String(hhmm || '').trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(mi)) return fallback;
  return Math.max(0, Math.min(1439, h * 60 + mi));
}

/** 510 -> "08:30" */
function toClock(minutes) {
  const m = Math.max(0, Math.min(1439, Math.round(Number(minutes) || 0)));
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/**
 * 一天里的时段：{ from, to, text, busy, sleep, hard }
 *
 * busy  = 「这会儿在忙」→ 提示词里要求回得短；
 * hard  = 「这会儿真的没法回」→ 只有 hard 的时段才会拦消息（上课 / 上班 / 睡觉）。
 * 分成两个是因为「在赶稿，偶尔摸鱼」也忙，但不该让朋友等四个小时没下文。
 */
function block(from, to, text, busy = false, opts = {}) {
  const o = typeof opts === 'boolean' ? { sleep: opts } : (opts || {});
  return {
    from: toMinutes(from),
    to: toMinutes(to),
    text: String(text || ''),
    busy: Boolean(busy),
    sleep: Boolean(o.sleep),
    hard: o.hard === undefined ? Boolean(o.sleep) : Boolean(o.hard),
  };
}

/**
 * 这段是不是在睡觉。
 * 靠显式 sleep 标记，不靠文案猜 —— 「睡到自然醒」含「睡」字，但那是在赖床不是在睡觉，
 * 之前按文本判断把周六上午都算成睡觉了。
 */
function isSleepBlock(b) {
  if (!b) return false;
  const text = String(b.text || '').trim();
  // 「睡到自然醒 / 赖床 / 刚醒」是醒着躺着看消息，不是睡觉。
  // 生成式 life.json 曾把「睡到自然醒」错标 sleep:true，导致周末上午
  // 群里 @ 全被作息闸门吞掉（群里一直喊「活了吗」）。这里兜底纠正：
  // 文案明确是赖床/刚醒时，无论 sleep 标记如何都不算睡着。
  if (/睡到自然醒|赖床|刚(睡)?醒|醒了/.test(text)) return false;
  if (typeof b.sleep === 'boolean' && b.sleep) return true;
  if (typeof b.sleep === 'boolean' && !b.sleep) return false;
  return /^在睡|^在熬夜之后的深睡|^睡觉$/u.test(text);
}

const STUDENT_LABEL = '学生';
const WORK_LABEL = '上班族';
const FREE_LABEL = '自由职业';

/**
 * 从 job / age 推断作息类型。认不出来就当自由职业（最宽松，不会把人关掉）。
 * @returns {'student'|'work'|'freelance'}
 */
function kindOf(config = {}) {
  const P = config.persona || config;
  const job = String(P.job || '').trim();
  const age = Number(P.age) || 0;
  const forced = String((P.schedule && P.schedule.kind) || '').trim();
  if (forced === 'student' || forced === 'work' || forced === 'freelance' || forced === 'custom') return forced;
  if (/学生|高中|中学|初中|小学|大学|研究生|博士生|硕士|读书|在校|大一|大二|大三|大四|初[一二三]|高[一二三]/.test(job)) return 'student';
  if (/(上班|职员|文员|白领|会计|出纳|销售|教师|老师|医生|护士|程序员|工程师|架构|设计师|运营|客服|主播|律师|公务员|事业编|店员|服务员|厨师|司机|警察|消防|军人|快递|外卖|保安|工人|车间)/.test(job)) return 'work';
  // 没说职业但年纪明显是学生段：按学生走，比让人一天到晚在家更像真的
  if (!job && age >= 15 && age <= 22) return 'student';
  return 'freelance';
}

function kindLabel(kind) {
  if (kind === 'student') return STUDENT_LABEL;
  if (kind === 'work') return WORK_LABEL;
  return FREE_LABEL;
}

/** 1=周一 … 7=周日（JS 的 getDay() 里 0 是周日） */
function isoWeekday(date) {
  const d = date.getDay();
  return d === 0 ? 7 : d;
}

function isWeekend(date) {
  const iso = isoWeekday(date);
  return iso >= 6;
}

/** 学生：工作日 */
function studentWeekday() {
  return [
    block('06:50', '07:20', '刚起床，洗漱', false),
    block('07:20', '07:50', '在食堂吃早饭', false),
    block('07:50', '08:00', '往教学楼走', false),
    block('08:00', '11:50', '在上课，手机放在包里', true, { hard: true }),
    block('11:50', '12:40', '下课去吃饭', false),
    block('12:40', '13:50', '回宿舍躺一会儿，准备下午的课', false),
    block('13:50', '14:00', '在去教室的路上', false),
    block('14:00', '17:30', '在上课', true, { hard: true }),
    block('17:30', '18:30', '吃晚饭', false),
    block('18:30', '21:00', '在图书馆写作业', true),
    block('21:00', '22:20', '回宿舍，洗澡', false),
    block('22:20', '23:40', '躺在床上刷手机', false),
    block('23:40', '06:50', '在睡觉', true, { sleep: true, hard: true }),
  ];
}

/** 学生：周末 */
function studentWeekend() {
  return [
    block('09:30', '10:10', '睡到自然醒，赖在床上', false),
    block('10:10', '11:30', '洗漱，随便吃点东西', false),
    block('11:30', '13:00', '在食堂吃饭', false),
    block('13:00', '16:00', '在宿舍追剧 / 看小说', false),
    block('16:00', '18:00', '出门走走，去超市', false),
    block('18:00', '19:30', '吃晚饭', false),
    block('19:30', '23:30', '在宿舍玩手机', false),
    block('23:30', '09:30', '在睡觉', true, { sleep: true, hard: true }),
  ];
}

/** 上班族：工作日 */
function workWeekday() {
  return [
    block('07:20', '07:50', '刚起床，洗漱', false),
    block('07:50', '08:20', '在去公司的路上', false),
    block('08:20', '09:00', '到了，先坐一会儿', false),
    block('09:00', '12:00', '在上班，忙起来顾不上看手机', true, { hard: true }),
    block('12:00', '13:30', '午休，吃饭', false),
    block('13:30', '18:00', '在上班', true, { hard: true }),
    block('18:00', '19:00', '下班，挤地铁回家', false),
    block('19:00', '20:00', '到家做饭 / 点外卖', false),
    block('20:00', '23:00', '在家躺着，终于是自己的时间了', false),
    block('23:00', '07:20', '在睡觉', true, { sleep: true, hard: true }),
  ];
}

/** 上班族：周末 */
function workWeekend() {
  return [
    block('10:00', '11:00', '睡到自然醒', false),
    block('11:00', '12:30', '起来洗了个澡，吃了顿晚早饭', false),
    block('12:30', '15:00', '在家收拾屋子 / 躺着', false),
    block('15:00', '18:00', '出门逛逛', false),
    block('18:00', '20:00', '在外面吃饭', false),
    block('20:00', '23:30', '回家追剧', false),
    block('23:30', '10:00', '在睡觉', true, { sleep: true, hard: true }),
  ];
}

/** 自由职业：每天差不多，但要能看出「晚上才清醒」 */
function freelanceDay(weekend) {
  if (weekend) {
    return [
      block('10:30', '11:30', '睡到自然醒', false),
      block('11:30', '13:00', '吃点东西，磨蹭一会儿', false),
      block('13:00', '16:00', '出门逛街 / 见朋友', false),
      block('16:00', '19:00', '在外面找地方坐着', false),
      block('19:00', '21:00', '吃饭', false),
      block('21:00', '01:30', '回家，接着干活 / 刷手机', false),
      block('01:30', '10:30', '在熬夜之后的深睡', true, { sleep: true, hard: true }),
    ];
  }
  return [
    block('09:40', '10:10', '刚睡醒，眼睛还睁不开', false),
    block('10:10', '11:00', '洗漱，随便吃点', false),
    block('11:00', '13:00', '坐在电脑前，有一搭没一搭地干活', false),
    block('13:00', '14:00', '吃午饭', false),
    block('14:00', '18:00', '在赶稿，偶尔摸鱼', true),
    block('18:00', '19:30', '下楼买饭 / 做饭', false),
    block('19:30', '23:00', '在家待着，看剧、听歌', false),
    block('23:00', '01:00', '夜深了，反而更清醒', false),
    block('01:00', '09:40', '在睡觉', true, { sleep: true, hard: true }),
  ];
}

/** 自定义：用配置里的 blocks 覆盖；没写就用自由职业的底子 */
function customDay(config, weekend, isoDay = 1) {
  const raw = ((config.persona && config.persona.schedule) || {}).blocks;
  const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : []);
  if (!list.length) return freelanceDay(weekend);
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const days = Array.isArray(item.days) ? item.days.map(Number).filter(Number.isFinite) : [];
    // days 留空 = 每天都适用；填了 1~7 就只在那几天适用
    if (days.length && !days.includes(isoDay)) continue;
    const text = item.text || '';
    const trimmed = String(text).trim();
    const looksAsleep = /^在?睡(觉)?$/.test(trimmed);
    // 「睡到自然醒 / 赖床 / 刚醒」是醒着看消息，不是睡着。
    // 生成式 life.json 曾把它错标 sleep:true/hard:true，周末上午 @ 全被吞；
    // 读入时兜底纠正，避免坏数据把群消息拦掉。
    const lyingIn = /睡到自然醒|赖床|刚(睡)?醒|醒了/.test(trimmed);
    out.push(block(
      item.from || '00:00',
      item.to || '23:59',
      text,
      Boolean(item.busy),
      {
        // 自定义排班显式写 sleep；没写但文案就是「在睡觉」也认；赖床一律不算睡
        sleep: lyingIn ? false : (item.sleep === undefined ? looksAsleep : Boolean(item.sleep)),
        // hard 没写时：睡觉算 hard，其他按 busy 走（在忙但不至于完全不回）；赖床一律不 hard
        hard: lyingIn ? false : (item.hard === undefined
          ? (item.sleep === undefined ? looksAsleep : Boolean(item.sleep))
          : Boolean(item.hard)),
      }
    ));
  }
  return out.length ? out.sort((a, b) => a.from - b.from) : freelanceDay(weekend);
}

/** 取某一天的作息表 */
function planFor(config = {}, date = new Date()) {
  const kind = kindOf(config);
  const weekend = isWeekend(date);
  if (kind === 'student') return weekend ? studentWeekend() : studentWeekday();
  if (kind === 'work') return weekend ? workWeekend() : workWeekday();
  if (kind === 'custom') return customDay(config, weekend, isoWeekday(date));
  return freelanceDay(weekend);
}

/** 跨零点的时段要特殊判断（比如 23:40~06:50 的睡觉） */
function inBlock(minutes, b) {
  if (b.from <= b.to) return minutes >= b.from && minutes < b.to;
  return minutes >= b.from || minutes < b.to;
}

/** 在某个时刻的状态 */
function stateAt(config = {}, date = new Date()) {
  const plan = planFor(config, date);
  const now = date.getHours() * 60 + date.getMinutes();
  const hit = plan.find((b) => inBlock(now, b)) || null;
  return {
    kind: kindOf(config),
    kindLabel: kindLabel(kindOf(config)),
    weekend: isWeekend(date),
    weekday: isoWeekday(date),
    plan,
    block: hit,
    activity: hit ? hit.text : '闲着',
    busy: Boolean(hit && hit.busy),
    // hard = 这会儿真的没法回（上课 / 上班 / 睡觉），只有它才拦消息
    hard: Boolean(hit && hit.hard),
    asleep: isSleepBlock(hit),
    clock: toClock(now),
  };
}

/** 这一天里「下班/下课」的时刻（用于告诉模型下一个空闲点） */
function nextFreeAt(config = {}, date = new Date()) {
  const plan = planFor(config, date);
  const now = date.getHours() * 60 + date.getMinutes();
  const cur = plan.find((b) => inBlock(now, b));
  if (!cur || !cur.hard) return '';
  return toClock(cur.to);
}

/**
 * 一段可读的日程摘要（给提示词用）。
 * 相邻的「不忙」时段并成一条，免得把 13 行流水账全塞进提示词；「忙」的时段单独留着，
 * 因为那几条才是「为什么不回消息」的依据，不能丢。
 */
function summarize(plan, maxItems = 10) {
  const groups = [];
  for (const b of plan) {
    if (b.from === b.to) continue;
    const last = groups[groups.length - 1];
    // 只有「不忙 + 不忙」才合并，忙的时段单独立项。
    // hard（睡觉 / 上课 / 上班）也不能跟后面的空闲段并：并了就变成
    // 「00:00–09:50 裹着被子睡觉…洗漱泡燕麦拿铁」，等于把她几点起床说错一小时
    // （3.25.0 实测到：计划里 08:50 起，提示词写成 09:50）。
    if (last && !last.busy && !b.busy && !last.hard && !b.hard) {
      last.to = b.to;
      last.texts.push(b.text);
      continue;
    }
    groups.push({ from: b.from, to: b.to, busy: Boolean(b.busy), hard: Boolean(b.hard), texts: [b.text] });
  }
  const parts = groups.map((g) => {
    const text = g.texts.length <= 2 ? g.texts.join('，') : `${g.texts[0]}…${g.texts[g.texts.length - 1]}`;
    const tail = g.hard ? '（顾不上看手机）' : g.busy ? '（手上有点事）' : '';
    return `${toClock(g.from)}–${toClock(g.to)} ${text}${tail}`;
  });
  return parts.slice(0, maxItems);
}

/** 明天的日期（用本地时间，别用 toISOString 的 UTC） */
function addDays(date, n) {
  const d = new Date(date.getTime());
  d.setDate(d.getDate() + n);
  return d;
}

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/**
 * 生成提示词里的【作息】块。
 * 要求：既说清「现在在干嘛」，也说清「今天/明天的大致安排」，让模型能直接回答
 *「你明天几点上课」「明天有空吗」这类问题，不用现编。
 */
function promptBlock(config = {}, date = new Date()) {
  const P = config.persona || {};
  const sched = P.schedule || {};
  if (sched.enabled === false) return '';
  const st = stateAt(config, date);
  const tomorrow = addDays(date, 1);
  const tPlan = planFor(config, tomorrow);
  const lines = [];
  lines.push(
    `【作息】你是${P.age ? `${P.age} 岁的` : ''}${st.kindLabel}` +
    `${st.weekend ? '，今天是周末' : '，今天是工作日'}（${WEEKDAY_NAMES[date.getDay()]} ${st.clock}）。`
  );
  if (st.asleep) {
    lines.push(`- 你此刻：${st.activity}。这个点你本来在睡，被消息吵醒了就睡眼惺忪地回，句子短、有起床气也正常；别装作很清醒。`);
  } else if (st.busy) {
    lines.push(`- 你此刻：${st.activity}——这时候你手上正忙着，回话要短，别一聊起来没完。`);
  } else {
    lines.push(`- 你此刻：${st.activity}。`);
  }
  const today = summarize(st.plan, 10);
  if (today.length) lines.push(`- 今天大致：${today.join('；')}`);
  const tm = summarize(tPlan, 10);
  if (tm.length) {
    lines.push(
      `- 明天（${WEEKDAY_NAMES[tomorrow.getDay()]}）：${tm.join('；')}`
    );
  }
  lines.push(
    '- 被问「你明天几点上课 / 几点上班 / 明天有空吗 / 明天干什么」，就按上面这份安排答，别现编时间；' +
    '没说到的细节可以说「大概」「差不多」，但时间段要和上面一致。'
  );
  if (st.busy && !st.asleep && sched.busyNote !== false) {
    const free = nextFreeAt(config, date);
    if (st.hard) {
      // 用户点名要的口径：学生工作日在上课，除了主人不回消息；
      // 但主人真找来时也不能装死 —— 是「在上课呢，快说干什么」那种低声回一句。
      lines.push(
        `- 你现在在上课/上班，不是随时都能回：${free ? `${free} 之后` : '忙完'}才真正闲下来。`,
        '- 主人这会儿找你：别装没看见，压低声音回一句就够——「在上课呢，快说」「老师在看，等下」「在开会，急事吗」这种；' +
        '不展开聊、不解释一堆、不发自拍不发语音，TA 说完要紧的你记着，闲下来再细说。',
        `- 别人这会儿找你：先放着，消息不会丢，${free ? `${free} 之后` : '忙完'}你会看到；真要回也只有半句「在忙，晚点」。` +
        '别一边上课一边陪人聊半小时，那不像真的。',
      );
    } else {
      lines.push(
        '- 你手上有事，但不是完全腾不出手：能回就回，回得比平时短一点；真接不上就说在忙，' +
        `别为了聊天把事拖到天黑。${free ? `大概 ${free} 之后能松下来。` : ''}`,
      );
    }
  }
  return lines.join('\n');
}

/**
 * 这会儿能不能正常回话。
 * 返回 { busy, hard, allowOnlyMaster, block, asleep, reason }
 *
 * 只有「真的没法回」的时段才拦消息（上课 / 上班 / 睡觉，见 block.hard）：
 * - 上课 / 上班：默认只有主人能立刻得到回应（schedule.busyReply 可调）
 * - 睡觉：私聊里被吵醒就睡眼惺忪地回一句（提示词里有要求），但不会去群里搭话
 * 「在赶稿，偶尔摸鱼」这种忙不拦人，只让提示词要求她回短点。
 */
function gate(config = {}, date = new Date(), { isMaster = false, isGroup = false } = {}) {
  const sched = (config.persona && config.persona.schedule) || {};
  if (sched.enabled === false) {
    return { busy: false, hard: false, allowOnlyMaster: false, block: false, asleep: false, reason: '' };
  }
  const st = stateAt(config, date);
  if (!st.hard) {
    return { busy: st.busy, hard: false, allowOnlyMaster: false, block: false, asleep: st.asleep, reason: '' };
  }
  if (st.asleep) {
    // 群里这个点不搭话；私聊照回（会很困）
    return { busy: true, hard: true, allowOnlyMaster: false, block: isGroup, asleep: true, reason: st.activity };
  }
  const mode = String(sched.busyReply || 'master').toLowerCase();
  if (mode === 'all') {
    // 上课也照常回（只是话短一点）
    return { busy: true, hard: true, allowOnlyMaster: false, block: false, asleep: false, reason: st.activity };
  }
  if (mode === 'none') {
    // 谁都不回，等闲下来（消息照样进历史，她后面能接上）
    return { busy: true, hard: true, allowOnlyMaster: false, block: true, asleep: false, reason: st.activity };
  }
  // 默认 master：只有主人能立刻得到回应
  return { busy: true, hard: true, allowOnlyMaster: !isMaster, block: false, asleep: false, reason: st.activity };
}

module.exports = {
  toMinutes,
  toClock,
  kindOf,
  kindLabel,
  isWeekend,
  isoWeekday,
  isSleepBlock,
  planFor,
  stateAt,
  nextFreeAt,
  summarize,
  promptBlock,
  gate,
  addDays,
  WEEKDAY_NAMES,
};
