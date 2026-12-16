'use strict';

/**
 * 发朋友圈（moments）：她自己往「朋友圈」里发一条。
 *
 * 和「主动分享 share / 主动搭话 care」同一套骨架，但有几处不一样：
 *
 *   - 朋友圈是「公开场合」，不是私聊。所以这里没有「对谁发」的概念，
 *     也就没有好感度 / 信任值那一套——一条朋友圈是给所有人看的。
 *   - 「该不该发」是纯函数（momentsDue），时间窗 / 频率 / 每日上限都在这里算，
 *     方便测试；服务端只负责调用，桥接只负责轮询和真的点微信。
 *     quietAfterMinutes（刚跟人聊过就先别发）需要「最近有没有人说话」，
 *     只有桥接读得到微信数据库，所以在 examples/wechatauto_bridge.py 的
 *     moments_watch 里按最近会话判断。
 *   - 写什么由 buildMomentsPrompt 出提示词，让模型按人设写一句；
 *     模型挂了 / 没 Key 就用 MOMENT_TEMPLATES 里的兜底句子，不会卡住。
 */

const care = require('./care');

const DEFAULT_WINDOW = '09:00-23:00';

/**
 * 别人在她朋友圈下面评论时，她回复的概率默认值。
 *
 * 0.6 不是拍脑袋：她自己的朋友圈下面基本都是熟人在搭话，
 * 十次里回五六次正好像个活人；全回像客服，一次不回又像在摆架子。
 */
const REPLY_CHANCE = 0.6;

/** 发什么内容（kinds）的取值与说明 */
const MOMENT_KINDS = ['text', 'life', 'mood'];

/**
 * 常用的「多久发一次」预设（分钟）。
 * 设置页给的是这几个选项，省得让人自己算 10080 是多少。
 */
const MOMENT_FREQ = {
  daily: 1440,
  every3Days: 4320,
  weekly: 10080,
  biweekly: 20160,
  monthly: 43200,
};

/** 预设 → 中文（设置页下拉用） */
const FREQ_LABEL = {
  daily: '每天一条',
  every3Days: '每 3 天一条',
  weekly: '每周一条',
  biweekly: '每两周一条',
  monthly: '每月一条',
};

/**
 * 分钟数 → 最适合的中文说法（回填设置页 / 网页上显示「每周一条」）。
 * 认不出来就老老实实报天数或小时数，别瞎猜。
 */
function freqLabelOf(everyMinutes) {
  const m = Number(everyMinutes);
  if (!Number.isFinite(m) || m <= 0) return '每 4 小时';
  for (const [key, mins] of Object.entries(MOMENT_FREQ)) {
    if (Math.abs(m - mins) < 30) return FREQ_LABEL[key];
  }
  if (m >= 1440) return `每 ${(m / 1440).toFixed(1).replace(/\.0$/, '')} 天`;
  if (m >= 60) return `每 ${(m / 60).toFixed(1).replace(/\.0$/, '')} 小时`;
  return `每 ${Math.round(m)} 分钟`;
}

/** 内容形式 → 中文名（控制台展示用） */
const KIND_LABEL = {
  text: '随手一句',
  life: '她的一天',
  mood: '心情',
};

/**
 * 兜底文案（模型挂了 / 没 Key / 演示模式时用）。
 * 写得像真人随手发的朋友圈，不像营销号。
 */
const MOMENT_TEMPLATES = {
  text: [
    '窗外的光今天有点好看',
    '熬到这个点，终于把手上的事弄完了',
    '突然想喝奶茶，但是已经这么晚了',
    '刚洗完澡，整个人松下来了',
    '今天走了好多路，脚有点酸',
    '开了窗，风是凉的',
    '又想吃宵夜了，忍住',
  ],
  life: [
    '今天也是忙忙碌碌的一天',
    '桌上堆了一堆没收拾的东西，明天再说',
    '把歌单换了一遍，舒服了',
    '收拾了一下房间，心情也跟着干净了',
    '下午的阳光照进来，什么都不想干',
    '又在半夜精神了',
  ],
  mood: [
    '有点想装睡，但睡不着',
    '莫名其妙地很开心',
    '今天脾气不错，谁都别惹我',
    '说不上来，就是有点闷',
    '原来累到一定程度是会笑的',
    '想找人说话，又不知道说什么',
  ],
};

function pickTemplate(kind, rng = Math.random) {
  const list = MOMENT_TEMPLATES[kind] || MOMENT_TEMPLATES.text;
  const i = Math.floor(rng() * list.length);
  return list[Math.min(list.length - 1, Math.max(0, i))];
}

/**
 * 配置 → 规范化的 moments 设置（缺省值都在这里）。
 */
function normalizeMoments(config) {
  const c = (config && config.moments) || {};
  const every = Number(c.everyMinutes);
  const jitter = Number(c.jitterMinutes);
  const maxPerDay = Number(c.maxPerDay);
  const quiet = Number(c.quietAfterMinutes);
  const maxChars = Number(c.maxChars);
  const summaryDays = Number(c.summaryDays);
  let kinds = Array.isArray(c.kinds) ? c.kinds.filter((k) => MOMENT_KINDS.includes(k)) : MOMENT_KINDS.slice();
  if (!kinds.length) kinds = MOMENT_KINDS.slice();

  // 频率优先认 presets（daily / every3Days / weekly / biweekly / monthly），
  // 网页上下拉选完存的就是这个；没写才退回 everyMinutes。
  let everyMinutes = Number.isFinite(every) && every > 0 ? every : 240;
  const freqKey = String(c.freq || '').trim();
  if (freqKey && MOMENT_FREQ[freqKey]) everyMinutes = MOMENT_FREQ[freqKey];

  // 抖动：一时一段的间隔抖动上限是半天，别让它把「每周一条」抖成「隔三天一条」。
  // 周以上的节奏，抖动只允许在 ±12 小时以内。
  const jitterDefault = everyMinutes >= 1440 ? 720 : 40;
  let jitterMinutes = Number.isFinite(jitter) && jitter >= 0 ? jitter : jitterDefault;
  const jitterCeil = everyMinutes >= 1440
    ? Math.min(720, Math.floor(everyMinutes / 4))
    : Math.floor(everyMinutes / 2);
  jitterMinutes = Math.max(0, Math.min(jitterMinutes, jitterCeil));

  return {
    // 默认关：发朋友圈是公开动作，装好之后要不要天天自动发，让人自己决定
    enabled: c.enabled === undefined ? false : Boolean(c.enabled),
    windows: care.parseWindows(c.windows),
    everyMinutes,
    jitterMinutes,
    maxPerDay: Number.isFinite(maxPerDay) && maxPerDay >= 0 ? maxPerDay : 3,
    quietAfterMinutes: Number.isFinite(quiet) && quiet >= 0 ? quiet : 30,
    kinds,
    useModel: c.useModel === undefined ? true : Boolean(c.useModel),
    // 朋友圈正文有硬上限：微信单条 1500 字，但这里本来只发一句话，超过 300 就没意义了
    maxChars: Number.isFinite(maxChars) && maxChars > 0 ? Math.min(300, Math.round(maxChars)) : 120,
    // 「有感而发」要回看多少天的经历 / 对话（默认 7 天 = 这一周）
    summaryDays: Number.isFinite(summaryDays) && summaryDays > 0 ? Math.min(60, Math.round(summaryDays)) : 7,
    // 要不要专门写一段「这阵子的事」当素材（关掉就只按当下的心情写）
    useSummary: c.useSummary === undefined ? true : Boolean(c.useSummary),
    // 2026-11-28：朋友圈用「理解性编辑」专用的推理模型写，和聊天模型分开。
    // 默认 deepseek-reasoner（会先读懂这一周的记忆和人物关系再动笔）；
    // 想省钱/换模型就在 config.moments.model 里改，留空表示跟随聊天模型。
    model: String(c.model || '').trim() || 'deepseek-reasoner',
    // 推理模型想得慢，朋友圈专用超时（毫秒），默认 180 秒，别用聊天的 45 秒把它误判成超时
    modelTimeoutMs: Number.isFinite(Number(c.modelTimeoutMs)) && Number(c.modelTimeoutMs) > 0
      ? Math.min(600000, Number(c.modelTimeoutMs)) : 180000,
    // 编辑时是否带上人物档案（关系/称呼/看法/近期小事）——默认带，这才是「理解性」的关键
    useProfiles: c.useProfiles === undefined ? true : Boolean(c.useProfiles),
    // 她在自己朋友圈下面回别人评论的概率（0 = 不回，1 = 每条都回）
    replyChance: Number.isFinite(Number(c.replyChance))
      ? Math.max(0, Math.min(1, Number(c.replyChance)))
      : REPLY_CHANCE,
    // 一天最多回几条（0 = 不限）
    replyMaxPerDay: Number.isFinite(Number(c.replyMaxPerDay)) && Number(c.replyMaxPerDay) >= 0
      ? Math.round(Number(c.replyMaxPerDay))
      : 5,
    // 隔多久去看一眼「有没有人评论她」（分钟）。给桥接的 comment_watch 用。
    replyCheckMinutes: Number.isFinite(Number(c.replyCheckMinutes)) && Number(c.replyCheckMinutes) > 0
      ? Math.max(5, Math.min(1440, Math.round(Number(c.replyCheckMinutes))))
      : 20,
    // 配图来源：ai = 她自己画 / search = 上网搜 / auto = 先画再搜
    imageSource: ['ai', 'search', 'auto'].includes(String(c.imageSource || '').trim())
      ? String(c.imageSource).trim()
      : 'auto',
    imageModel: String(c.imageModel || '').trim() || 'wanx2.1-t2i-turbo',
    imageApiKey: String(c.imageApiKey || '').trim(),
  };
}

/**
 * 现在该不该发朋友圈。
 *
 * @param {object} config 整份配置（读 moments 段）
 * @param {object} opts
 *   - lastSentTs  上次发朋友圈的时间（毫秒），0 = 从没发过
 *   - sentToday   今天已经发了几条
 *   - now         当前时间（毫秒），测试用
 * @returns {{due:boolean, reason:string, ...}}
 */
function momentsDue(config, { lastSentTs = 0, sentToday = 0, now = Date.now() } = {}) {
  const cfg = normalizeMoments(config);
  // 每个出口都带上节奏标签，网页上「现在是每周一条」才显示得出来
  const label = freqLabelOf(cfg.everyMinutes);
  if (!cfg.enabled) return { due: false, reason: 'disabled', moments: cfg, freqLabel: label };

  const d = new Date(now);
  const minutesOfDay = d.getHours() * 60 + d.getMinutes();
  const windows = cfg.windows.length ? cfg.windows : care.parseWindows([DEFAULT_WINDOW]);
  if (!care.inWindows(minutesOfDay, windows)) {
    return {
      due: false,
      reason: 'out_of_window',
      now: care.formatMinutes(minutesOfDay),
      windows: windows.map((w) => w.raw),
      freqLabel: label,
    };
  }

  if (cfg.maxPerDay > 0 && Number(sentToday) >= cfg.maxPerDay) {
    return {
      due: false, reason: 'daily_cap',
      sentToday: Number(sentToday), maxPerDay: cfg.maxPerDay,
      freqLabel: label,
    };
  }

  // 抖动只打散节奏，不盖过用户明确设的间隔（同 care / share）
  // 注意上限已经由 normalizeMoments 按节奏算过了（周以上最多 ±12 小时），
  // 这里别再按 everyMinutes/2 砍一刀 —— 每周一条会被砍成 ±3.5 天，等于没节奏。
  const jitter = care.stableJitter(lastSentTs, cfg.jitterMinutes);
  const gapMinutes = Math.max(1, cfg.everyMinutes + jitter);
  const gapMs = gapMinutes * 60 * 1000;
  const elapsed = lastSentTs ? now - Number(lastSentTs) : Infinity;
  if (lastSentTs && elapsed < gapMs) {
    return {
      due: false,
      reason: 'too_soon',
      waitMinutes: Math.max(1, Math.ceil((gapMs - elapsed) / 60000)),
      gapMinutes,
      freqLabel: freqLabelOf(cfg.everyMinutes),
    };
  }

  return {
    due: true,
    reason: 'ok',
    gapMinutes,
    now: care.formatMinutes(minutesOfDay),
    freqLabel: freqLabelOf(cfg.everyMinutes),
  };
}

/**
 * 生成「发朋友圈」的提示词。
 *
 * @param {object} opts
 *   - persona  人设（name / personality / background 等）
 *   - kind     内容形式（text / life / mood）
 *   - life     她这一天正在做什么（可选，life 形式用）
 *   - topic    额外话题 / 上下文（可选）
 *   - memory   这阵子经历的事 / 聊过的话（可选，summaryDays 天内的素材）
 *   - days     memory 覆盖了几天（决定措辞是「今天」还是「这一周」）
 *   - now      当前时间（可选，用来给模型「现在几点」的语感）
 *   - friendsMoments  好友朋友圈列表（可选，[{nickname,text,createTime}]），
 *     让文案别跟朋友圈里已经刷屏的东西撞车，偶尔也能接个茬（P3-14）
 *   - profiles  人物档案摘要（可选，一段文本：谁是谁、你对 TA 的看法、最近的小事）。
 *     2026-11-28：朋友圈是「理解性编辑」——读懂这一周的人和事再动笔，不是罗列流水账。
 */
function buildMomentsPrompt({
  persona = {}, kind = 'text', life = '', topic = '', memory = '', days = 0, now = new Date(),
  friendsMoments = [], profiles = '',
} = {}) {
  const who = String(persona.name || '鲸鲸');
  const hour = now.getHours();
  const clock = `${String(hour).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const span = Number(days) >= 2 ? `这 ${Math.round(Number(days))} 天` : '今天';
  const hasMemory = String(memory || '').trim().length > 0;
  // 好友朋友圈摘要：只取前几条、每条截短，纯粹当「现在朋友圈里在聊什么」的语感参考
  const feedLines = (Array.isArray(friendsMoments) ? friendsMoments : [])
    .map((m) => {
      if (!m) return '';
      const nick = String(m.nickname || m.name || '').trim().slice(0, 20);
      const body = String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!body) return '';
      return nick ? `${nick}：${body}` : body;
    })
    .filter(Boolean)
    .slice(0, 6);
  const hasFeed = feedLines.length > 0;
  const hasProfiles = String(profiles || '').trim().length > 0;
  const kindHint = hasMemory || hasProfiles
    ? `读懂${span}经历的事、聊过的话和身边的人，写一条有感而发的朋友圈`
    : kind === 'life'
      ? '写一条「今天在干什么」的朋友圈'
      : kind === 'mood'
        ? '写一条「现在心情怎么样」的朋友圈'
        : '随手发一句，想到什么写什么';
  const system = [
    `你叫${who}，现在要发一条微信朋友圈（给所有人看的，不是私聊）。`,
  ];
  if (persona.personality) system.push(`你的性格：${String(persona.personality).slice(0, 300)}`);
  if (persona.background) system.push(`你的背景：${String(persona.background).slice(0, 300)}`);
  system.push(
    '',
    '要求：',
    hasMemory || hasProfiles
      ? `- 一句话，15~60 个字。先读懂${span}的经历和身边的人，再挑一个此刻最想说的念头写下来 —— 是「有感而发」，不是把事情复述一遍。`
      : '- 一句话，8~30 个字，像真人随手发的那种。',
    '- 不要话题标签、不要 emoji 堆砌（最多一个）、不要用「~」。',
    '- 不要自我介绍，不要说「我是 AI / 模型」，不要解释。',
    '- 不要写「今天发了条朋友圈」这种元描述。',
    '- 不要罗列「我做了 A、B、C」，也不要点名道姓报人名；把人和事化成一句自己的感受。',
    '- 只输出这一句话本身，不要引号。',
  );
  if (hasProfiles) {
    system.push(
      '- 下面是你心里对身边几个人的档案。不要挨个点评，也不要把关系、分数写进朋友圈；',
      '  只把它当成「你了解这些人」的背景，让这句话自然带出你和他们的某种联系。',
    );
  }
  if (hasFeed) {
    system.push(
      '- 下面给了朋友圈首页别人刚发的内容。别复读、别总结、也别挨个点评；',
      '  可以当作「大家都在聊什么」的语境，最多顺着其中一个话头自然接一句。',
    );
  }
  const user = [`现在是 ${clock}，${kindHint}。`];
  if (life) user.push(`你这个点正在做的事：${String(life).slice(0, 200)}`);
  if (hasFeed) {
    user.push(`\n朋友圈里别人刚发的（仅供参考语境，不要复述）：\n${feedLines.join('\n')}`);
  }
  if (hasMemory) user.push(`\n${span}你经历的事、跟人聊过的话（原原本本，读懂它们）：\n${String(memory).slice(0, 8000)}`);
  if (hasProfiles) user.push(`\n你心里对身边人的了解（读懂这些关系，别写进文案里）：\n${String(profiles).slice(0, 4000)}`);
  if (topic) user.push(`可以参考的上下文：${String(topic).slice(0, 200)}`);
  user.push('写这条朋友圈：');
  return { system: system.join('\n'), user: user.join('\n') };
}

/** 清理模型输出：取第一行，去引号/波浪号/说明前缀，按上限截断 */
function cleanMomentText(raw, maxChars = 120) {
  let t = String(raw == null ? '' : raw).trim();
  const firstLine = t.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] || '';
  t = firstLine || t;
  // 模型爱加的「朋友圈文案：」「以下是…」这类说明前缀，去掉
  t = t.replace(/^[^：:]{0,12}(文案|朋友圈|内容|正文)\s*[：:]\s*/u, '');
  t = t.replace(/^(好的|好[的滴]?)[，,、]\s*/u, '');
  t = t.replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, '').trim();
  t = t.replace(/[~～]+\s*$/g, '').trim();
  const cap = Number(maxChars) > 0 ? Number(maxChars) : 120;
  return t.slice(0, cap).trim();
}

/**
 * 朋友圈的每日计数（day / count / lastTs），和服务端 followup-state 一个套路。
 * 这里只做纯计算，读写文件交给调用方。
 */
function dayKeyOf(ts = Date.now()) {  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function normalizeState(raw, now = Date.now()) {
  const today = dayKeyOf(now);
  const repliedIds = Array.isArray(raw && raw.repliedIds) ? raw.repliedIds.map(String).slice(-200) : [];
  if (!raw || raw.day !== today) {
    // 跨天只清「今天发了几条 / 回了几条」，lastTs 必须留着：
    // 它是绝对时间戳，不是当日计数。以前这里清成 0，weekly 的 10080 分钟间隔
    // 一到零点就失效，第二天开窗（09:00）立刻又发一条 —— 「每周一条」变成「每天一条」。
    const keptLastTs = Number(raw && raw.lastTs);
    return {
      day: today,
      count: 0,
      lastTs: Number.isFinite(keptLastTs) && keptLastTs > 0 ? keptLastTs : 0,
      replyCount: 0,
      repliedIds,
    };
  }
  return {
    day: today,
    count: Number(raw.count) || 0,
    lastTs: Number(raw.lastTs) || 0,
    replyCount: Number(raw.replyCount) || 0,
    repliedIds,
  };
}

/* ───────────────────── 别人评论她，她要不要回 ───────────────────── */

/**
 * 找出「值得回」的评论。
 *   - 不是她自己发的评论（isMine 要 false）
 *   - 不是空内容、不是已删
 *   - 不能是她已经回过的（refCommentId 指向的那条会被标 replied）
 *
 * @param {object} cfg       normalizeMoments 的结果（读 replyChance / replyMaxPerDay）
 * @param {object} moment    read_moments 读回来的一条 {isMine, tid, comments}
 * @param {object} opts      {repliedIds:Set, repliedToday:number, rng}
 * @returns {{reply:boolean, reason:string, targets?:Array, chance?:number}}
 */
function pickCommentsToReply(cfg, moment, { repliedIds = new Set(), repliedToday = 0, rng = Math.random } = {}) {
  const c = cfg || {};
  if (!moment || !moment.isMine) return { reply: false, reason: 'not_my_moment' };
  if (!c.enabled) return { reply: false, reason: 'disabled' };

  const chance = Number.isFinite(Number(c.replyChance)) ? Math.max(0, Math.min(1, Number(c.replyChance))) : REPLY_CHANCE;
  if (chance <= 0) return { reply: false, reason: 'reply_off', chance };

  const maxPerDay = Number.isFinite(Number(c.replyMaxPerDay)) ? Math.max(0, Number(c.replyMaxPerDay)) : 5;
  if (maxPerDay > 0 && Number(repliedToday) >= maxPerDay) {
    return { reply: false, reason: 'daily_cap', chance, repliedToday: Number(repliedToday), maxPerDay };
  }

  const list = Array.isArray(moment.comments) ? moment.comments : [];

  // 建一张 comment_id → 昵称 的表，用来还原「这条评论是在回谁」
  // 微信的 comment_user_list 里 ref_comment_id 指向被回的那条，社交场景里
  // 「A 回 B：xxx」和「A 自己评论：xxx」是两种不同的话，回的时候语气要分开。
  const byId = new Map();
  for (const cm of list) {
    if (!cm) continue;
    const cid = String(cm.id == null ? '' : cm.id);
    if (cid) byId.set(cid, cm);
  }

  const fresh = list.filter((cm) => {
    if (!cm || cm.isMine) return false;
    const text = String(cm.text || '').trim();
    if (!text) return false;
    const key = `${moment.tid}:${cm.id || cm.ts || text}`;
    return !repliedIds.has(key);
  });
  if (!fresh.length) return { reply: false, reason: 'nothing_to_reply', chance };

  // 每条独立掷一次骰子：多条新评论只回其中一部分，不像发疯一样全回
  const picked = fresh.filter(() => rng() < chance);
  if (!picked.length) return { reply: false, reason: 'rolled_out', chance, candidates: fresh.length };

  // 补上「在回谁」：refCommentId 非 0 就去表里找那条的昵称
  const targets = picked.slice(0, 2).map((cm) => {
    const ref = String(cm.refCommentId == null ? '0' : cm.refCommentId);
    if (!ref || ref === '0') return cm;
    const parent = byId.get(ref);
    if (!parent) return cm;
    return { ...cm, refNickname: parent.nickname || '', refText: parent.text || '' };
  });
  return { reply: true, reason: 'ok', chance, targets };
}

/**
 * 写回复评论时的提示词。
 *
 * 这里是「对谁说话」最要紧的地方 —— 朋友圈评论区默认不显示回复对象，
 * 如果只说「回他一句」，模型很容易写成像是在回所有人。所以：
 *   ① 明确点出对方名字，而且让回复里**自然带上对对方的称呼**（有助于
 *      在微信里表现为「回复某人」的视觉分组，也让人一看就知道在跟谁说话）
 *   ② 把「这条评论是不是接在别人的话后面」的信息也带上（refCommentId
 *      非 0 说明对方是在回应别人的评论，那她回的时候语气要接得上）
 *   ③ 带上她自己的记忆：这阵子聊过什么、她对这个人是什么印象 ——
 *      光看一句「那我呢」根本没法答得有内容。
 *
 * @param {object} opts
 *   - persona   人设
 *   - moment    那条朋友圈 {text, nickname}
 *   - comment   要回的评论 {nickname, text, refCommentId?, refNickname?}
 *   - memory    这阵子的经历/聊天摘要（recentExperience 的结果，可空）
 *   - about     她对这个人的印象 {relation?, tagline?, opinion?, nicknames?, recents?}
 *   - now       当前时间
 */
function buildReplyPrompt({ persona = {}, moment = {}, comment = {}, memory = '', about = null, now = new Date() } = {}) {
  const who = String(persona.name || '鲸鲸');
  const whoSaid = String(comment.nickname || '对方');
  const said = String(comment.text || '').slice(0, 200);
  const mine = String(moment.text || '').slice(0, 200);
  const hour = now.getHours();
  const clock = `${String(hour).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

  const system = [
    `你叫${who}，你在自己的微信朋友圈下面回评论。`,
    `这条评论是「${whoSaid}」发的，你这次的回复就是专门回 ${whoSaid} 一个人的，不是回所有人。`,
  ];
  if (persona.personality) system.push(`你的性格：${String(persona.personality).slice(0, 300)}`);

  const saidFor = String(comment.text || '').trim();
  // 带名字的要求：微信评论区不显示回复对象，写上名字别人才看得出来在回谁
  system.push(
    '',
    '要求：',
    `- 一句话，5~30 个字，像随手回的那种。`,
    `- 开头叫一下对方（比如「${whoSaid}，」或者直接把 TA 的名字揉进句子里），让人一眼看出你在回 ${whoSaid}。`,
    '- 不要解释、不要客套、不要说「谢谢你的评论」。',
    '- 不要用「~」，不要堆 emoji（最多一个）。',
    '- 只输出这一句回复本身，不要引号，不要带「回复：」这种前缀。',
  );
  if (saidFor) system.push(`- 要接住 ${whoSaid} 说的这句话，别答非所问。`);

  const user = [`现在是 ${clock}。`, `你发的朋友圈：${mine}`];

  // 这条评论是不是在接别人的话 —— 决定她回的时候要不要顺带提一句
  const refName = String(comment.refNickname || '').trim();
  if (refName) {
    user.push(`${whoSaid} 是在回「${refName}」刚才那句，TA 接着说：${said}`);
  } else {
    user.push(`${whoSaid} 在下面评论：${said}`);
  }

  // 她对这个人的印象 —— 决定称呼和语气亲近还是客气
  if (about && (about.tagline || about.opinion || about.relation || (about.nicknames || []).length)) {
    const bits = [];
    if (about.relation) bits.push(`关系：${about.relation}`);
    const nick = (about.nicknames || []).filter(Boolean).slice(0, 4);
    if (nick.length) bits.push(`你平时叫 TA：${nick.join('、')}`);
    if (about.tagline) bits.push(`你心里对 TA 的概括：${String(about.tagline).slice(0, 80)}`);
    if (about.opinion) bits.push(`你对 TA 的看法：${String(about.opinion).slice(0, 120)}`);
    if (about.recents) bits.push(`你们最近聊到：${String(about.recents).slice(0, 200)}`);
    if (bits.length) user.push('', '关于这个人：', ...bits);
  }

  // 这阵子的经历 —— 让回复有内容可接，而不是干巴巴一句「哈哈」
  const mem = String(memory || '').trim();
  if (mem) {
    user.push('', '你这阵子经历的事（写回复时可以参考，不用全说出来）：', mem.slice(0, 1200));
  }

  user.push('', `回 ${whoSaid} 一句：`);
  return { system: system.join('\n'), user: user.join('\n') };
}

module.exports = {
  MOMENT_KINDS,
  KIND_LABEL,
  MOMENT_TEMPLATES,
  MOMENT_FREQ,
  FREQ_LABEL,
  freqLabelOf,
  pickTemplate,
  normalizeMoments,
  momentsDue,
  buildMomentsPrompt,
  cleanMomentText,
  dayKeyOf,
  normalizeState,
  REPLY_CHANCE,
  pickCommentsToReply,
  buildReplyPrompt,
  DEFAULT_WINDOW,
};
