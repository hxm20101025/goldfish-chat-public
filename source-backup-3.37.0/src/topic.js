'use strict';

/**
 * 群话题归纳：把「最近这几十条到底在聊什么」压成一小段给模型看。
 *
 * 为什么需要它：
 *   以前群里只把历史消息按 JSON 事件流水整段塞给模型，模型要自己从 150 条
 *   「谁说了什么」里推断当前话题。人多、消息碎、还夹着链接和表情包的时候，
 *   它经常抓错主线，回出来的话就文不对题（用户反馈的「跟不上话题点」）。
 *
 * 这里做的是纯本地、零网络、零模型调用的话题抽取：
 *   1. 取最近 N 条有人在说话的消息，只算「同一段对话」内的（超过 gapMinutes 断代）
 *   2. 中文没有空格，用 2~4 字 n-gram 统计「出现在几条不同消息里」，而不是简单切块
 *      （按 8 字切块会把「我最近在看尤尼克斯的球拍」切成「我最近在看尤尼克」这种废话）
 *   3. 掐掉首尾是虚词/代词的候选，再把被更长候选包住的小词去重
 *   4. 带主题词的原句留下当「关键原话」，模型能直接接住具体内容
 *   5. 单独拎出数字/型号/价格并标明是谁说的 —— 群聊里最容易记混的就是这些
 *   6. 谁在问什么 / 谁在要什么 —— 群聊很碎的时候，这一条比关键词更管用
 *
 * 只做统计，不做推断；但「抽不到关键词」不等于「没东西可说」：
 * 真实群聊里大量是「额」「25」「硬点吧」这种碎片，重复词统计几乎永远出不来，
 * 这时候仍然要把「谁在问什么」和「关键原话」给模型，否则整块是空的、等于白做。
 * 真正该返回空的只有一种情况：消息太少（不足 2 条有人说话的消息）。
 */

// 高频虚词 / 口头禅：整词命中就直接丢
const STOP_WORDS = new Set([
  '这个', '那个', '什么', '怎么', '就是', '然后', '还是', '可以', '不是', '没有',
  '我们', '你们', '他们', '她们', '自己', '现在', '时候', '一个', '一下', '这样',
  '那样', '如果', '因为', '所以', '但是', '可是', '而且', '或者', '觉得', '知道',
  '真的', '好像', '应该', '可能', '已经', '还有', '有点', '一点', '这么', '那么',
  '哈哈', '哈哈哈', 'hhh', 'emmm', '嗯嗯', '好的', '行吧', '算了', '是的', '对啊',
  '呵呵', '嘿嘿', '嘻嘻', '嗷嗷', '嘎嘎', '呃呃', '噢噢', '哦哦', '诶诶',
  '不是吧', '笑死', '感觉', '其实', '反正', '而已', '也是', '东西', '事情', '这种',
  '那种', '一次', '一直', '一样', '不要', '不用', '不过', '不然', '不管', '除了',
  // 词本身有实义，但跨话题到处都能用，拿它当「在聊什么」等于没说
  '容易', '失误', '差不多', '有点', '比较', '非常', '特别', '很多', '多少', '好久',
  '下次', '上次', '这次', '刚才', '刚刚', '现在', '以前', '以后', '之后', '之前',
  '出来', '起来', '下来', '进来', '回去', '回来', '过来', '接着', '继续', '开始',
  '问题', '方法', '情况', '样子', '意思', '时候', '时间', '地方', '结果', '原因',
]);

// 首尾出现这些字，基本可以断定这个词不是「话题」而是句子骨架
const FUNC_CHARS = new Set([
  '的', '了', '吧', '呢', '啊', '吗', '呀', '哦', '嗯', '哈', '嘛', '呗', '咯', '啦',
  '我', '你', '他', '她', '它', '咱', '人', '们',
  '是', '在', '有', '就', '也', '都', '还', '很', '太', '不', '没', '会', '要', '能',
  '把', '被', '给', '让', '和', '跟', '或', '而', '但', '这', '那', '个', '些', '上',
  '下', '里', '来', '去', '说', '想', '看', '回', '过', '着', '得', '地', '又', '再',
  '才', '只', '更', '最', '挺', '好', '对', '是', '么', '什', '怎', '为', '如', '果',
  '所', '以', '因', '但', '却', '并', '且', '着', '呢', '吖', '哇', '唉', '哎',
]);

// 英文里到处都能出现的功能词：群聊偶尔飙一句英文，别让 "we"、"like" 变成话题
const ENG_STOP = new Set([
  'the', 'and', 'you', 'for', 'are', 'but', 'not', 'all', 'can', 'her', 'was', 'one',
  'our', 'out', 'day', 'get', 'has', 'him', 'his', 'how', 'its', 'new', 'now', 'old',
  'see', 'two', 'who', 'boy', 'did', 'she', 'use', 'way', 'may', 'say', 'too', 'any',
  'like', 'love', 'just', 'know', 'want', 'we', 'me', 'my', 'do', 'is', 'it', 'to',
  'of', 'in', 'on', 'at', 'so', 'no', 'up', 'be', 'as', 'an', 'or', 'if', 'by', 'us',
  'used', 'talk', 'dont', 'im', 'ok', 'yes', 'yeah', 'lol', 'haha', 'hhh',
]);

/** 一个 n-gram 是否值得当主题词 */
function validNgram(word) {
  const w = String(word || '');
  if (w.length < 2 || w.length > 6) return false;
  if (STOP_WORDS.has(w)) return false;
  if (ENG_STOP.has(w.toLowerCase())) return false;
  const first = w[0];
  const last = w[w.length - 1];
  if (FUNC_CHARS.has(first) || FUNC_CHARS.has(last)) return false;
  if ([...w].every((ch) => FUNC_CHARS.has(ch))) return false;
  return true;
}

/**
 * 把一条消息拆成候选主题词（n-gram）。
 * 中文按 2~4 字滑窗；英文/数字串整体算一个候选。
 */
function candidatesOf(text) {
  // 「（微信表情：哭了）」这类是我们自己贴的注释，不是谁在聊的话题，先摘掉
  let s = String(text || '').replace(/（微信表情：[^）]*）/g, '');
  // 引用回复：只要正文那半段，否则被引用的那句会被当成「大家都在聊它」重复计分
  s = s.replace(/^回复\s*.{1,20}?(?:的[「『"'][\s\S]*?[」』"']|的消息)\s*[：:]\s*/, '');
  s = s.slice(0, 400);
  const runs = s.match(/[\u4e00-\u9fa5]{2,}|[A-Za-z][A-Za-z0-9]{1,14}|\d{1,5}[A-Za-z磅寸码年元块米克斤升]{0,2}/g) || [];
  const out = new Set();
  for (const run of runs) {
    if (/^[A-Za-z0-9]/.test(run)) {
      // 英文至少要 3 个字母才算词，「we」「ok」这种没有信息量
      if (/^[A-Za-z]/.test(run) ? run.length >= 3 : run.length >= 2) out.add(run.toLowerCase());
      continue;
    }
    for (let len = 2; len <= 4; len += 1) {
      for (let i = 0; i + len <= run.length; i += 1) {
        const ng = run.slice(i, i + len);
        if (validNgram(ng)) out.add(ng);
      }
    }
  }
  return out;
}

/**
 * 这条消息算不算「有人在说事情」。
 *
 * 桥接会把图片/表情包/语音识别结果拼成「（对方发来一张表情包，意思大概是：…）」
 * 这种系统描述塞进消息流。它们不是谁在聊什么，拿去统计话题只会把
 * 「表情」「汉堡」顶到主线上去（真实数据里就发生过）。
 */
function isDescriptiveNoise(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (/^（对方/.test(s)) return true;
  if (/^（?(对方)?刚(刚)?(新)?发(的|了)?/.test(s)) return true;
  if (/^(图片|语音|表情包|视频|文件)(描述|内容)?[:：]/.test(s)) return true;
  return false;
}

/**
 * 从一条历史消息里取「谁说的」。
 *
 * store 里的 name 有时是 UIA 抓下来的脏名字（`wechatu:wxid_xxx`、`wxid_xxx`），
 * 直接写进提示词会让模型以为那是个人的昵称。认不出人话的一律退回「群友」。
 */
function speakerOf(m) {
  const raw = String((m && (m.name || m.senderName)) || '').trim();
  if (!raw) return '群友';
  if (/wxid|^wechatu|^wechat:|^群友$|^\d+$/.test(raw)) return '群友';
  return raw.slice(0, 20);
}

/** 原话里给我们自己贴的表情注释去掉，别让「（微信表情：哭了）」占位置 */
function cleanQuoteText(text) {
  return String(text || '')
    .replace(/（微信表情：[^）]*）/g, '')
    // 引用回复的形状是「回复 X的「原文」：正文」——关键原话只要正文，
    // 否则整段都是被引用那句话的复读，白占位置
    .replace(/^回复\s*.{1,20}?(?:的[「『"'][\s\S]*?[」』"']|的消息)\s*[：:]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 明确的提问 / 求助（判定口径和 summarize 里「谁在问什么」保持一致） */
const STRONG_ASK = /(怎么|为什么|为啥|多少|哪里|哪儿|哪个|什么|咋|能不能|可不可以|要不要|有没有|请问|问一下|帮我|帮忙|推荐|求推荐|求个)/;
function isAsk(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/[?？]/.test(s)) return true;
  if (/[吗嘛][。！!~～…]*$/.test(s)) return true;
  // 「击球手感呢」是问，但「我tm听歌呢」是陈述：带第一人称的「呢」当陈述处理
  if (/呢[。！!~～…]*$/.test(s) && s.length <= 12 && !/我|咱|俺/.test(s)) return true;
  return STRONG_ASK.test(s);
}

/**
 * 从一句话里认出一个「干净的人名」。
 *
 * 引用回复里带出来的 displayname 可能是 `wxid_xxx` / `wechatu:wxid xxx`
 * 这种库内部串，那不是名字，不能拿去配对。
 */
function personName(raw) {
  const n = String(raw || '').trim().replace(/^@+/, '').slice(0, 20);
  if (!n) return '';
  if (/^群友$/.test(n)) return '';
  if (/wxid|^wechatu|^wechat:|^\d+$/i.test(n)) return '';
  return n;
}

// 「回复 <示例用户名>的「原文」：正文」/「回复 <示例用户名>的消息」——桥接 parse_quote_msg 生成的两种写法
const QUOTE_TO_RE = /^回复\s*(.{1,20}?)(?:的[「『"']|的消息)/;
const AT_RE = /@([^\s@，,。:：!！?？]{1,20})/g;

/**
 * 群里「谁和谁正在聊」。
 *
 * 为什么需要：`summarize()` 给的是「在聊什么」，但群里有三四个人同时说话时，
 * 模型分不清 A 是在回 B 还是在回 C，于是要么插错话头、要么把 B 说的事算到 C 头上。
 *
 * 只做三种看得见的信号，不猜：
 *   1. 引用回复（最强）：「回复 X 的「…」：」→ 说话人 → X
 *   2. 点名（次强）：正文里的 @某人 → 说话人 → 某人
 *   3. 相邻接话（弱）：前后两条、不同人、间隔短、后一条像是在接话 → 前者 ← 后者
 *
 * 分数下限卡的比较严（score >= 2、count >= 2），因为「相邻」这个信号噪声大：
 * 一个群里所有人都在各说各的，相邻也成立，但那不叫「在跟谁聊」。
 *
 * @returns {Array<{a:string,b:string,count:number,lastTs:number,by:string}>}
 */
function replyPairs(window, options = {}) {
  const gapMs = Math.max(1000, Number(options.gapMs) || 3 * 60000);
  const maxPairs = Math.max(1, Number(options.maxPairs) || 3);
  const list = Array.isArray(window) ? window : [];
  if (list.length < 2) return [];

  const byPair = new Map();
  const RANK = { adjacency: 1, at: 2, quote: 3 };
  // 同一条消息可能同时带引用和 @（「回复 X 的…：」+ 正文里又 @ 了 X），
  // 那就是一次来回，不能算成两次 —— 不给去重的话 count 会翻倍。
  const seenMsg = new WeakMap();

  function bump(from, to, kind, ts, msgRef) {
    const a = personName(from);
    const b = personName(to);
    if (!a || !b || a === b) return;
    const key = [a, b].sort().join('\u0000');
    let item = byPair.get(key);
    if (!item) {
      const [x, y] = [a, b].sort();
      item = { a: x, b: y, count: 0, lastTs: 0, by: kind, score: 0, seen: new Set() };
      byPair.set(key, item);
    }
    item.score += RANK[kind] || 1;
    if (ts) item.lastTs = Math.max(item.lastTs, ts);
    // 记住最强的那种证据，提示词里用来说明「他们是引用着聊还是随手接话」
    if ((RANK[kind] || 0) > (RANK[item.by] || 0)) item.by = kind;
    // 同一条消息对同一对人只记一次
    const stamp = msgRef || 'ts' + ts;
    if (!item.seen.has(stamp)) {
      item.seen.add(stamp);
      item.count += 1;
    }
  }

  let prev = null;
  let seq = 0;
  for (const m of list) {
    const who = speakerOf(m);
    const text = String(m.text || '').trim();
    const ts = Number(m.ts || 0);
    const isReal = who && who !== '群友';
    seq += 1;
    const msgRef = ts ? `${seq}|${ts}` : `#${seq}`;

    if (isReal) {
      const q = text.match(QUOTE_TO_RE);
      if (q) bump(who, q[1], 'quote', ts, msgRef);
      let at = null;
      AT_RE.lastIndex = 0;
      while ((at = AT_RE.exec(text))) bump(who, at[1], 'at', ts, msgRef);
    }

    // 相邻接话：中间不能隔太久，也不能是同一个人在自说自话
    if (prev && isReal && prev.who !== '群友' && prev.who !== who) {
      const gap = ts && prev.ts ? ts - prev.ts : 0;
      const close = !gap || gap <= gapMs;
      const responsive = isAsk(text) || text.length <= 24 || /你|咱们|咱/.test(text);
      if (close && responsive) bump(who, prev.who, 'adjacency', ts, msgRef);
    }
    prev = { who, ts, text };
  }

  return [...byPair.values()]
    .filter((x) => x.score >= 2 && x.count >= 2)
    .sort((x, y) => y.score - x.score || y.count - x.count || y.lastTs - x.lastTs)
    .slice(0, maxPairs)
    .map((x) => ({ a: x.a, b: x.b, count: x.count, lastTs: x.lastTs, by: x.by }));
}

/**
 * 从一段对话里归纳话题。
 *
 * @param {Array} messages 历史消息（{ role, text, name, ts }），按时间升序
 * @param {object} options
 *   - gapMinutes  超过这么多分钟没说话就认为换了一个话题（默认 30）
 *   - maxWindow   只看最近多少条（默认 40）
 *   - topKeywords 取几个主题词（默认 5）
 *   - quoteLimit  留几句关键原话（默认 4）
 * @returns {{summary:string, keywords:string[], quotes:Array, numbers:Array, count:number}}
 */
function summarize(messages, options = {}) {
  const gapMinutes = Math.max(1, Number(options.gapMinutes) || 30);
  const maxWindow = Math.max(4, Number(options.maxWindow) || 40);
  const topKeywords = Math.max(1, Number(options.topKeywords) || 5);
  const quoteLimit = Math.max(1, Number(options.quoteLimit) || 4);
  const empty = { summary: '', keywords: [], quotes: [], numbers: [], asks: [], count: 0, speakers: [], spanMin: 0, pairs: [] };

  const all = Array.isArray(messages) ? messages : [];
  if (!all.length) return empty;

  // 只留真正有人在说话的行；机器人自己的话不进主题统计（否则她说什么就变成聊什么），
  // 图片/表情/语音的系统描述也不算 —— 那是事件，不是有人在聊的话题。
  const humans = all.filter((m) => m && m.role !== 'assistant' && String(m.text || '').trim() && !isDescriptiveNoise(m.text));
  if (humans.length < 2) return empty;

  // 从最后一条往回走，遇到「太久没人说话」就停 —— 再早的就是上一个话题了
  const window = [];
  let prevTs = 0;
  for (let i = humans.length - 1; i >= 0 && window.length < maxWindow; i -= 1) {
    const m = humans[i];
    const ts = Number(m.ts || 0);
    if (prevTs && ts && prevTs - ts > gapMinutes * 60000) break;
    if (ts) prevTs = ts;
    window.unshift(m);
  }
  if (window.length < 2) return empty;

  // ── 1) 统计「出现在几条不同消息里」（不是出现几次，避免一个人刷屏带偏话题）──
  const docFreq = new Map();
  // 同一个人把一模一样的话重复发（刷新/复读/表情包复读）只算一条，
  // 否则「你不可以说乐」发两遍，n-gram 就把「可以说乐」顶成主线了。
  const seenLine = new Set();
  for (const m of window) {
    const lineKey = `${speakerOf(m)}\u0000${String(m.text || '').trim()}`;
    if (seenLine.has(lineKey)) continue;
    seenLine.add(lineKey);
    for (const ng of candidatesOf(m.text)) {
      docFreq.set(ng, (docFreq.get(ng) || 0) + 1);
    }
  }

  // ── 2) 排序 + 去重叠 ──
  // 先按「多少条消息提到」降序，同分优先长的（「尤尼克斯」比「尼克」有信息量）
  const ranked = [...docFreq.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
  // 没有词在两条以上消息里出现过 = 这段没有反复出现的共同词。
  // 这时**不返回空**：真实群聊大量是「额」「25」「硬点吧」这种碎片，
  // 重复词统计几乎永远出不来，但「谁在问什么」「关键原话」依然有信息量。
  // 只把关键词留空，其余照给（见下面第 3.5 步的兜底原话）。

  const keywords = [];
  for (const [word] of ranked) {
    // 已经被更长的关键词盖住（或盖住了它）就跳过，避免「碳素」「碳素的」一起出现
    const dup = keywords.some((k) => k.includes(word) || word.includes(k));
    if (dup) continue;
    keywords.push(word);
    if (keywords.length >= topKeywords) break;
  }

  // ── 3) 关键原话：优先选含最多主题词的那几句，且尽量覆盖不同的人 ──
  const scored = [];
  for (const m of window) {
    const text = String(m.text || '').trim();
    if (text.length < 4) continue;
    let hit = 0;
    for (const w of keywords) if (text.includes(w)) hit += 1;
    if (!hit) continue;
    scored.push({ msg: m, hit, ts: Number(m.ts || 0) });
  }
  scored.sort((a, b) => b.hit - a.hit || b.ts - a.ts);
  const quotes = [];
  const perSpeaker = new Map();
  const quoteMsgIds = new Set();
  const quoteTexts = new Set();
  for (const item of scored) {
    const who = speakerOf(item.msg);
    const text = cleanQuoteText(item.msg.text).slice(0, 80);
    if (!text) continue;
    if (quoteTexts.has(text)) continue; // 同一句话发两遍，只留一条
    if ((perSpeaker.get(who) || 0) >= 2) continue; // 同一个人最多两句，让原话覆盖更多人
    perSpeaker.set(who, (perSpeaker.get(who) || 0) + 1);
    quotes.push({ who, text, ts: Number(item.msg.ts || 0) });
    quoteMsgIds.add(item.msg);
    quoteTexts.add(text);
    if (quotes.length >= quoteLimit) break;
  }

  // ── 3.5) 没有关键词时的兜底：给最近几条「有内容的原话」 ──
  // 一个词都没重复，说明大家在说零碎的话，但零碎的话本身就是最该给模型看的东西。
  if (!quotes.length) {
    for (let i = window.length - 1; i >= 0 && quotes.length < quoteLimit; i -= 1) {
      const m = window[i];
      if (quoteMsgIds.has(m)) continue;
      const who = speakerOf(m);
      // 把「。」「额」「嗯」「我去」这种应答筛掉，它们不携带话题信息
      const text = cleanQuoteText(m.text);
      if (text.replace(/[\s。，,.!！?？~～…、]/g, '').length < 3) continue;
      if (quoteTexts.has(text)) continue;
      if ((perSpeaker.get(who) || 0) >= 2) continue;
      perSpeaker.set(who, (perSpeaker.get(who) || 0) + 1);
      quotes.push({ who, text: text.slice(0, 80), ts: Number(m.ts || 0) });
      quoteTexts.add(text);
    }
  }
  quotes.sort((a, b) => a.ts - b.ts);

  // ── 3.6) 谁在问什么 / 谁在要什么 ──
  // 群聊特别碎的时候，这一条比关键词更有用：至少模型知道现在有人在等回应。
  // 判定要收紧：只认「问号 / 结尾不是吗嘛么 / 带明确疑问词或求助词」，
  // 否则「我tm听歌呢」这种带「呢」的陈述句会被当成提问。（isAsk / STRONG_ASK 已提到模块级）
  const asks = [];
  for (let i = window.length - 1; i >= 0 && asks.length < 3; i -= 1) {
    const m = window[i];
    const text = cleanQuoteText(m.text);
    if (text.length < 3 || text.length > 80) continue;
    if (!isAsk(text)) continue;
    const who = speakerOf(m);
    if (asks.some((a) => a.who === who && a.text === text)) continue;
    asks.unshift({ who, text: text.slice(0, 70) });
  }

  // ── 4) 数字 / 型号 / 价格：把「谁说的」写死，这是群聊最容易记混的部分 ──
  const numbers = [];
  const NUM_RE = /(\d{1,5}(?:\.\d+)?)\s*(元|块|磅|寸|厘米|cm|mm|号|年|岁|个|张|斤|公里|km|%|w|v|mah|g|kg|ml|l)?/gi;
  for (const m of window) {
    const text = String(m.text || '');
    const who = speakerOf(m);
    let guard = 0;
    text.replace(NUM_RE, (full, num, unit, offset) => {
      if (guard >= 3) return full;
      // 纯数字要求 2 位以上，一位数（「1」「2」这种列表序号）没有信息量
      if (!unit && String(num).length < 2) return full;
      // 链接/文件路径/哈希里的数字不是「谁说了个什么数」，
      // 例如 m.tb.cn/xxx?sku=64 里的 64，别当成群友报的价
      const before = text[offset - 1] || '';
      const after = text[offset + full.length] || '';
      if (/[A-Za-z0-9_/:\-.?=&%#@]/.test(before) || /[A-Za-z0-9_/:\-.?=&%#@]/.test(after)) return full;
      const value = unit ? `${num}${unit}` : String(num);
      if (!numbers.some((x) => x.who === who && x.value === value)) {
        numbers.push({ who, value, text: text.trim().slice(0, 50) });
        guard += 1;
      }
      return full;
    });
    if (numbers.length >= 12) break;
  }

  // ── 5) 拼成一小段人话 ──
  const speakers = [...new Set(window.map((m) => speakerOf(m)))].slice(0, 8);
  const firstTs = Number(window[0].ts || 0);
  const lastTs = Number(window[window.length - 1].ts || 0);
  const spanMin = firstTs && lastTs && lastTs > firstTs ? Math.round((lastTs - firstTs) / 60000) : 0;
  const head = keywords.length
    ? `最近 ${window.length} 条里${speakers.length > 1 ? ` ${speakers.length} 个人` : ''}在聊：${keywords.join('、')}`
    : `最近 ${window.length} 条里${speakers.length > 1 ? ` ${speakers.length} 个人` : ''}在说话，但没形成明确话题（说的都是零碎的短句）`;
  const summary = spanMin >= 1 ? `${head}（跨度约 ${spanMin} 分钟）` : head;

  let pairs = [];
  try {
    pairs = replyPairs(window, { gapMs: Math.min(gapMinutes, 3) * 60000 });
  } catch {
    pairs = []; // 配对只是锦上添花，算不出来也不能让整块话题归纳失败
  }

  return { summary, keywords, quotes, numbers, asks, count: window.length, speakers, spanMin, pairs };
}

/**
 * 把 summarize() 的结果写成喂给模型的文字块。
 * 抽不到话题时返回空串 —— 宁可少一段，也不要塞一段无意义的统计。
 */
function toPromptBlock(topic) {
  if (!topic || !topic.summary) return '';
  const lines = [];
  lines.push('【这段群聊现在在聊什么】（系统按最近消息统计，供你判断主线，不是让你复述）');
  lines.push('- ' + topic.summary);
  if (topic.asks && topic.asks.length) {
    lines.push('- 最近有人在问/在要：');
    for (const a of topic.asks) lines.push(`  · ${a.who}：${a.text}`);
  }
  if (topic.pairs && topic.pairs.length) {
    lines.push('- 谁在跟谁聊：');
    for (const p of topic.pairs) {
      const how = p.by === 'quote' ? '有引用对话' : p.by === 'at' ? '互相点名' : '一句接一句';
      lines.push(`  · ${p.a} ↔ ${p.b}（来回 ${p.count} 次，${how}）`);
    }
    // 只有一组：明确告诉她主线在谁和谁之间，别插到旁人那边去
    if (topic.pairs.length === 1) {
      const only = topic.pairs[0];
      lines.push(`- 这段主要是 ${only.a} 和 ${only.b} 在对话；你要插话就接这两人的话头，别插到别人那个话题上。`);
    } else {
      const first = topic.pairs[0];
      lines.push(`- 同时在聊的有 ${topic.pairs.length} 组，最热闹的是 ${first.a} 和 ${first.b}；接话前先看清这句话是在回谁，别把 A 说的事安到 B 头上。`);
    }
  }
  if (topic.quotes && topic.quotes.length) {
    lines.push('- 关键原话：');
    for (const q of topic.quotes) lines.push(`  · ${q.who}：${q.text}`);
  }
  if (topic.numbers && topic.numbers.length) {
    // 数字一定要带人名：模型最容易犯的错就是把<示例用户名>说的数字安到李四头上
    const grouped = new Map();
    for (const n of topic.numbers) {
      if (!grouped.has(n.who)) grouped.set(n.who, []);
      grouped.get(n.who).push(n.value);
    }
    const parts = [...grouped.entries()].map(([who, vals]) => `${who} 说 ${vals.join('、')}`);
    lines.push('- 谁说了什么数字（别弄混归属）：' + parts.join('；'));
  }
  lines.push('- 回话时顺着这条主线接，别翻来覆去问已经聊过的事；主线不明显就直接接当前这句话。');
  return lines.join('\n');
}

module.exports = { summarize, toPromptBlock, replyPairs, candidatesOf, validNgram, isDescriptiveNoise, STOP_WORDS };
