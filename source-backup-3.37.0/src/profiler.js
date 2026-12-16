'use strict';

/**
 * 人物档案自动归纳（不用手写）＋ 实时评分。
 *
 * 从聊天记忆里抽一段最近对话，交给模型做两件事：
 *   1. 归纳这个人对鲸鲸来说「是谁 / 怎么称呼 / 什么印象 / 有哪些小事」，
 *      写回 data/profiles.json 里这个人的档案（tagline / opinion / notes / address / nicknames / gaze）。
 *   2. 给出一档克制的好感度 / 信任值微调（affinityDelta / trustDelta），
 *      随聊天实时变化，而不是只靠关键词硬匹配。
 *
 * 模型只给 JSON，这里做防御性解析；解析失败就当作没有新信息，不动档案。
 */

/** 一句提示词：讲清楚输出格式和打分尺度 */
const SYSTEM = [
  '你是「鲸鲸」的内心分析器，负责从聊天记录里归纳她对某个人的档案印象，并给出好感度/信任值的微调。',
  '',
  '严格只输出一个 JSON 对象，不要输出任何解释、Markdown 代码块标记或多余文字。字段：',
  '{',
  '  "address": "她平时该叫 TA 的称呼（对方明确说过的，比如「叫我小海」才写；没有就空字符串）",',
  '  "nicknames": ["她给 TA 起的外号 / 她叫 TA 的外号"],',
  '  "myNicknames": ["TA 叫她（鲸鲸）的外号", "对方嘴里对她的称呼"],',
  '  "tagline": "下次见到 TA 时她可以拿来开口的一句话（30 字内，第一人称、口语、具体）。要能顺着刚聊完的这一轮往下接——例如「问问他球拍最后换了 25 磅还是 27 磅」「问问他南京那趟玩得怎么样」。不要写成概括这个人性格的话，也不要写成对 TA 的评价",',
  '  "opinion": "她对 TA 的长期综合看法（50 字内，基于长期相处的事实，不是这一两次聊天的情绪）。要接着上个月那一版写：档案里已经有一条旧看法，旧看法会作为【小事】留在 notes 里，新的一条要说明「这个月又发现什么、跟上次比变没变」，而不是把上次的话换一种说法重写。宁可不动也别因为一次小事就改口",',
  '  "notes": ["值得长期记住的小事1", "小事2"],',
  '  "birthday": "TA 的生日，写成 MM-DD（例如 03-14）。只有对方明确说过「我生日是 3 月 14 日」这类话才写；没提到、或只是别人的生日，就空字符串",',
  '  "gender": "TA 的性别，只能填「男」或「女」；没明确说过就空字符串（不要靠名字、说话方式猜）",',
  '  "height": "TA 的身高，写成厘米整数（例如 175）；没明确说过就空字符串（不要估）",',
  '  "location": "TA 住在哪个城市/地方（例如 杭州）；只有对方自己说了才写，没提就空字符串",',
  '  "appearance": "TA 长什么样（60 字内：发型、眼镜、体型、穿衣风格）。只写聊天里对方自己说的、或照片描述里能确认的。如果档案里已经写了样子，这里只写「这次新看到、并且档案里还没有的」部分（例如新换了发型、新戴了帽子），不要整段照抄重写",',
  '  "activity": "TA 现在正在干什么（例如「在南京玩」「在成都出差」）。判断标准是「这件事现在正在进行」：对方说「我去南京玩三天」「我最近在上海出差」「我这几天在杭州」才写；没提就空字符串",',
  '  "activityDays": 上面这条 activity 还能记多久（整数天数）。三天说 3、一周说 7、说了两个月说 60；只说「这几天」说 3；一次性动作（「刚下课」「在洗澡」「在吃饭」）说 0 表示只记几个小时；没 activity 就 0",',
  '  "gaze": "见到 TA 时的眼光，只能从这些里选一个，拿不准就空字符串：感激/亲近/依赖/欣赏/心疼/愧疚/平淡/审视/戒备/失望/生气/敌意/复杂",',
  '  "affinityDelta": 好感度调整的数值（范围 -8 到 8，精确到 0.01 的小数，例如 0.35、-1.2、0）",',
  '  "trustDelta": 信任值调整的数值（范围 -6 到 6，精确到 0.01 的小数）"',
  '}',
  '',
  '打分尺度（好感度）：对方友善、亲密、真诚、关心她、帮过她 → 正分；粗鲁、敌意、骗她、冷漠、反复冒犯 → 负分；没有明显情绪 → 0。',
  '打分尺度（信任值）：对方说到做到、坦白、主动认错 → 正分；撒谎、敷衍、前后矛盾、可疑 → 负分；没有依据 → 0。',
  '规则：',
  '1. 只基于聊天记录里真实发生的内容，不要脑补没有的事。',
  '2. 已有档案里的内容要保留，只在出现新信息时补充或更新，不要凭空删改。',
  '3. 改动要克制、要细：多数情况 delta 给 0 或很小的小数（±0.1~±0.5），只有明显的情绪波动才给 1 以上；不要动不动给满 ±8。',
  '4. notes 分清大小和玩笑（决定这件事在她心里留多久，玩笑很快会淡忘）：',
  '   - 每条 notes 开头必须标类别：【大事】、【小事】、【玩笑】三选一；',
  '   - 【大事】真正要紧的事：生日、生病、搬家、换工作、重要约定、家里出事…她会长期记在心上；',
  '   - 【小事】日常琐事：吃了什么、聊过的游戏、普通的日常来往…正常淡忘；',
  '   - 【玩笑】开玩笑、逗趣、随口一提的话（「改天请你吃大餐」这类客气话也算）：别放心上，很快就忘；',
  '   - 拿不准就标【小事】；没有值得记的就不写 notes。',
  '5. 每条 notes 要短（20 字内，不含类别标记），只记「以后还可能会用到」的事实。',
  '6. birthday 只填「对方本人」的生日，且必须是对方自己说的；别人说「我女朋友生日」不算 TA 的生日。',
  '7. gender / height / location / appearance 同样只填「对方本人」：自己说的才算；照片描述里看到的（例如「（对方发了一张图片，图里是：一个戴眼镜的男生…）」）可以写进 appearance，但只能写照片里真能看到的，别补脑。',
  '8. tagline 是「下次见到 TA 时她可以拿来开口的那句话」，不是给 TA 贴的标签：要具体、能顺着刚聊完的这一轮往下接（刚聊到一件还没完的事、刚发生的事都行），不要写「陪我最久的人」这类概括性格的句子。这条是「这一刻最想接的话」，每轮归纳都可以重写——但重写要真的接住这一轮，别把上一句换个说法交上来；真的没什么好接的就给空字符串。',
  '9. opinion 是她对 TA 的长期判断，一个月才重写一次：如果档案里 opinionTooRecent 是 true，就别再改它，直接给空字符串；只有确实攒够了一个月的新观察才重写。重写时要接着上一版写：上一版会降级成一条【小事】留在 notes 里（形如「【小事】X 月 X 日那阵子觉得：…」），同时 lastOpinions 里有前几版的**完整原文**（笔记有 80 字上限，可能被截断，以 lastOpinions 为准）。先看那几条旧看法，再说这个月又看到了什么、跟上次比哪里有变化。不要只把上一版换个说法，也不要推翻自己上一个月的判断——除非这一年里确实发生了让它站不住的事。',
  '9.1 nicknames 是「她叫 TA 的外号」，myNicknames 是「TA 叫她的外号」，两个方向不能混：对方说「小鲸鲸」「鲸宝」这类称呼她的词，写进 myNicknames；她给对方起的小名（「小海」「螈哥」）写进 nicknames。只写聊天里真出现过的，别自己编。',
  '10. appearance 是「只补充、不覆盖」的字段：档案里已经写过的样子要一直保留。你只在确实看到新特征时，写这一条新特征（例如「换了短发」「戴了金丝眼镜」），系统会把它接到原描述后面；不要为了改措辞重写整段，也不要因为这次照片角度不同就否掉之前记下的。',
  '11. 照片里的人是不是 TA，要看聊天记录：如果发图的人说了「这是小B」「小B的照片」，那这张图描述的是小B，不能记到 appearance 里的本人头上；只有确认图里是 TA 本人时才写。',
  '12. activity 只写「此刻正在做的事 / 正在身处的行程」，这一行会挂在档案上显示「TA 最近在忙」：',
  '   - 一次性动作（「刚下课」「在洗澡」「在吃饭」「在路上」）：可以写，但 activityDays 给 0，系统只会记几个小时；',
  '   - 短行程（「来南京玩三天」「出差一周」）：写，activityDays 按对方说的天数给；',
  '   - 日常动作（「在图书馆看书」「在写代码」「在陪客户吃饭」）没说几天的：写，activityDays 给 0——这是这一阵子在做什么，系统会记几个小时，不是一趟行程；对方说了「这几天」「最近一直在」才给 3；',
  '   - 长期状态（「等家长收手机」「在家躺着」）不算行程，别写进 activity；真要记就写进 notes；',
  '   - **未来计划**（「下周三要去辰山植物园」「明天考试」「这周末打算回家」）绝对不能写进 activity——它还没发生，写了会变成「她现在正在去植物园」；想记就写进 notes（标【小事】）；',
  '   - 半句话、没有主干的片段（「在帮帮你」「在搞那个」）不要写——她看不懂，挂着只会一直误导自己；',
  '   - 别把地点和动词混在一起之外的东西硬塞进来：写「在南京玩」，不要写「在南京玩（说是去探亲）」这种带括号解释的。',
].join('\n');

/**
 * 组装给模型看的输入。
 * @param {object} person 当前档案（ProfileBook 里的对象）
 * @param {Array<{role:string,name:string,text:string}>} messages 最近会话（含 user 与 assistant）
 * @param {number} at 现在（毫秒）
 * @param {{opinionRefreshDays?:number}} [opts] 「看法」的重写周期（天，默认 30）
 */
function buildPrompt(person, messages = [], at = Date.now(), opts = {}) {
  const p = person || {};
  const name = p.name || 'TA';
  const now = Number(at) || Date.now();
  // 把「这条是什么时候写的」也告诉模型：它自己算不出满没满一个月，
  // 只有把「上一版是多少天前写的」告诉它，它才守得住「看法一个月一改」这条规矩。
  const taglineDays = Number(p.taglineAt) ? Math.floor((now - Number(p.taglineAt)) / 86400000) : -1;
  const opinionDays = Number(p.opinionAt) ? Math.floor((now - Number(p.opinionAt)) / 86400000) : -1;
  const opinionSpan = Math.max(1, Number(opts.opinionRefreshDays) || 30);
  // 前几版看法的全文：notes 里那条【小事】会被 80 字上限截断，
  // 而「接着上个月写」需要完整原文，否则模型只能看到半句
  const opinionHistory = (Array.isArray(p.opinionHistory) ? p.opinionHistory : [])
    .map((x) => {
      const text = String((x && x.text) || x || '').trim();
      if (!text) return null;
      const ts = Number((x && x.at) || 0);
      return { text: text.slice(0, 220), daysAgo: ts ? Math.floor((now - ts) / 86400000) : null };
    })
    .filter(Boolean)
    .slice(0, 3);
  // tagline 现在默认「每轮都能重写」，所以不再告诉模型「今天写过就别改了」，
  // 只告诉它上一版是什么时候写的、写了什么，让它接着这一轮往下接。
  const current = JSON.stringify({
    address: p.address || '',
    nicknames: p.nicknames || [],
    myNicknames: p.myNicknames || [],
    tagline: p.tagline || '',
    taglineDaysAgo: taglineDays < 0 ? null : taglineDays,
    taglineMinutesAgo: Number(p.taglineAt) ? Math.max(0, Math.floor((now - Number(p.taglineAt)) / 60000)) : null,
    opinion: p.opinion || '',
    opinionDaysAgo: opinionDays < 0 ? null : opinionDays,
    opinionTooRecent: opinionDays >= 0 && opinionDays < opinionSpan,
    // 上一次、上上一次的看法的完整原文（最新的在前）
    lastOpinions: opinionHistory,
    gaze: p.gaze || '',
    notes: p.notes || [],
    birthday: p.birthday || '',
    gender: p.gender || '',
    height: p.height ? String(p.height) : '',
    location: p.location || '',
    appearance: p.appearance || '',
    activity: p.activity || '',
    activityStart: Number(p.activityStart) || 0,
    activityUntil: Number(p.activityUntil) || 0,
    affinity: Number(p.affinity) || 0,
    trust: Number(p.trust) || 0,
  });

  const lines = [];
  lines.push('对方：' + name);
  lines.push('她心里已有的档案：' + current);
  lines.push('');
  lines.push('最近这段对话（按时间顺序，标了谁说的）：');
  const seen = new Set();
  let shown = 0;
  for (const m of messages.slice(-24)) {
    if (!m || !m.text) continue;
    const who = m.role === 'assistant' ? '鲸鲸' : String(m.name || name);
    const body = String(m.text).replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!body) continue;
    const key = who + '：' + body;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push('- ' + key);
    if (++shown >= 20) break;
  }

  return {
    system: SYSTEM,
    turns: [{ role: 'user', content: lines.join('\n') }],
  };
}

/** notes 的类别标记：决定这条小事在遗忘曲线里的分量（大事 3 / 小事 2 / 玩笑 1） */
const NOTE_TAG_RE = /^【(大事|小事|玩笑)】/;

/**
 * 给一条小事补上类别标记：模型忘了标就按【小事】处理（不冤枉成玩笑，也不拔高成大事）。
 */
function tagNote(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const m = s.match(NOTE_TAG_RE);
  if (m) {
    const rest = s.slice(m[0].length).trim();
    return rest ? '【' + m[1] + '】' + rest : '';
  }
  return '【小事】' + s;
}

/** 把模型返回的文本解析成补丁；失败返回 null */
function parse(raw) {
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
  const out = {};
  if (typeof j.address === 'string') out.address = j.address;
  if (Array.isArray(j.nicknames)) out.nicknames = j.nicknames.filter((x) => typeof x === 'string' && x.trim());
  if (Array.isArray(j.myNicknames)) out.myNicknames = j.myNicknames.filter((x) => typeof x === 'string' && x.trim());
  if (typeof j.tagline === 'string') out.tagline = j.tagline;
  if (typeof j.opinion === 'string') out.opinion = j.opinion;
  if (Array.isArray(j.notes)) {
    out.notes = j.notes.map(tagNote).filter((x) => x && x.replace(/^【(大事|小事|玩笑)】/, '').length > 0);
  }
  if (typeof j.gaze === 'string') out.gaze = j.gaze;
  if (typeof j.birthday === 'string' && j.birthday.trim()) out.birthday = j.birthday.trim();
  if (typeof j.gender === 'string' && j.gender.trim()) out.gender = j.gender.trim();
  if (typeof j.height === 'number' && Number.isFinite(j.height)) out.height = j.height;
  else if (typeof j.height === 'string' && j.height.trim()) out.height = j.height.trim();
  if (typeof j.location === 'string' && j.location.trim()) out.location = j.location.trim();
  if (typeof j.appearance === 'string' && j.appearance.trim()) out.appearance = j.appearance.trim();
  if (typeof j.activity === 'string' && j.activity.trim()) out.activity = j.activity.trim();
  // activityDays：0 表示「一次性动作，只记几个小时」，所以 0 也要带出来（以前 0 被丢掉，
  // 结果「刚下课」这类被当成没说天数、按默认 3 天挂上，正是用户抱怨的那个 bug）。
  const dDays = Number(j.activityDays);
  if (Number.isFinite(dDays)) out.activityDays = Math.min(90, Math.max(0, Math.round(dDays)));
  const dA = Number(j.affinityDelta);
  if (Number.isFinite(dA)) out.affinityDelta = dA;
  const dT = Number(j.trustDelta);
  if (Number.isFinite(dT)) out.trustDelta = dT;
  // 全空 = 没有可用信息
  if (!Object.keys(out).length) return null;
  return out;
}

module.exports = { SYSTEM, buildPrompt, parse, tagNote, NOTE_TAG_RE };
