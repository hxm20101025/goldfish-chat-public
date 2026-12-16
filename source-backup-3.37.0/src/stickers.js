'use strict';
/**
 * 表情包 + 语音条。
 *
 * 她在微信里除了打字，还能发表情包、发语音条。模型不会真的会调 API，
 * 所以这里只做三件事：
 *   1. 认出回复里的标记（`[[表情:开心]]` / `[[语音:早点睡]]`），从正文里摘掉
 *   2. 把标记翻译成「要发什么」——表情包查素材库拿到图片路径，语音交给桥接端合成
 *   3. 给提示词一段说明，告诉模型这两个标记怎么用
 *
 * 真正的发送在 `examples/wechatauto_bridge.py` 里做（它才碰得到微信窗口）。
 *
 * 素材库认两种摆法（可以混用）：
 *   data/stickers/开心/01.gif        —— 目录名就是标签
 *   data/stickers/01_开心.gif        —— 平铺文件，用文件名里的词当标签
 *   data/stickers/tags.json          —— 可选清单，给一张图挂多个标签：
 *       { "01_开心.gif": ["开心", "得意"], "02.gif": "无语,冷漠" }
 * 平铺 + tags.json 是从 newlife 表情包合集导入的那批 QQ 企鹅 GIF 用的方式，
 * 一张图能同时属于「开心」和「得意」，随机挑的时候就不会总发同一张。
 */

const fs = require('node:fs');
const path = require('node:path');
const { normalizeChance } = require('./stickerPolicy');

/** `[[表情:开心]]` / `【语音：早点睡】` / `[[sticker:happy]]` 都认 */
// 2026-11-22：value 上限从 80 放宽到 200，并且允许跨行 —— 模型跑飞时会写出
// `[表情包:小声吐…(一长串)…]` 这种一百多字的标记，旧正则因为 {0,80} 匹配不到，
// 整段标记原文就被当成正文发进微信（实测事故：528 字原文有 347 字是漏出来的标记）。
// 放宽能吃掉绝大多数漏出的；真正的病根在 LLM 侧（见 src/llm.js 的干净度校验），
// 这里是最外侧的兜底。
const MARKER_RE = /[\[【]{1,2}\s*(表情包?|贴纸|sticker|语音条?|voice|照片|图片|自拍|image|photo)\s*[:：]?\s*([^\]】]{0,200}?)\s*[\]】]{1,2}/gi;

const KIND_ALIAS = {
  表情: 'sticker', 表情包: 'sticker', 贴纸: 'sticker', sticker: 'sticker',
  语音: 'voice', 语音条: 'voice', voice: 'voice',
  // 「画/生成自己的照片」：value 是画面描述，交给服务端调图片模型
  照片: 'image', 图片: 'image', 自拍: 'image', image: 'image', photo: 'image',
};

/** 模型爱说的近义词，归到素材库里真有的那几档情绪 */
const TAG_ALIASES = {
  高兴: '开心', 快乐: '开心', 笑: '开心', 哈哈: '开心', 偷偷笑: '开心', 开心点: '开心',
  happy: '开心', smile: '开心', 乐: '开心', 好耶: '开心', 得意点: '得意', 嘚瑟: '得意',
  怒: '生气', 愤怒: '生气', 火大: '生气', 气: '生气', 生气气: '生气', angry: '生气', 凶: '生气',
  尴尬: '无语', 汗: '无语', 沉默: '无语', 无话可说: '无语', 呃: '无语', 翻白眼: '无语',
  冷淡: '无语', 冷漠: '无语', 服了: '无语', 离谱: '无语',
  羞: '害羞', 脸红: '害羞', 羞涩: '害羞', shy: '害羞', 不好意思: '害羞',
  难过: '委屈', 委屈巴巴: '委屈', 可怜: '委屈', sad: '委屈', 伤心: '委屈',
  哭哭: '哭', 大哭: '哭', 呜呜: '哭', cry: '哭', 泪: '哭',
  疑问: '疑惑', 问号: '疑惑', 懵: '疑惑', 不懂: '疑惑', what: '疑惑', 震惊: '疑惑', 吃惊: '疑惑',
  爱: '比心', 喜欢: '比心', 爱心: '比心', 比心点: '比心', love: '比心', 亲亲: '比心',
  饿饿: '饿', 吃饭: '饿', 想吃: '饿', hungry: '饿',
  困: '累', 累了: '累', 疲惫: '累', tired: '累',
  睡: '晚安', 睡觉: '晚安', 困了: '晚安', night: '晚安', 好梦: '晚安',
  可爱: '卖萌', 萌: '卖萌', 卖萌点: '卖萌', cute: '卖萌', 撒娇: '卖萌',
  嫌弃: '嫌弃', 鄙视: '嫌弃', 看不起: '嫌弃', 无语子: '嫌弃',
};

const DEFAULT_TAG = '开心';
/** 微信「收藏的表情」：不走素材库，让桥接端点开表情面板里的 ❤ 收藏栏发 */
const FAVORITE_TAG = '收藏';
const FAVORITE_WORDS = new Set([
  '收藏', '收藏表情', '收藏栏', '我的收藏', '表情收藏', '存的表情', '她的收藏',
  'favorite', 'favorites', 'saved',
]);
const IMAGE_EXT = new Set(['.png', '.gif', '.jpg', '.jpeg', '.webp', '.apng']);
/** 多标签清单：跟图片放一起，给一张图挂好几个情绪 */
const MANIFEST_NAME = 'tags.json';
/**
 * 「这张贴图里是不是她自己」的离线标记（tools/scan_sticker_self.py 生成）。
 * 存在 data/sticker-self.json，和素材目录同级。没有这个文件就当他不是，
 * 不影响任何发送逻辑——它只影响「她知不知道这张是她自己」。
 */
const SELF_MAP_NAME = 'sticker-self.json';

/**
 * 「换着种类发」时能换过去的**情绪档**。
 *
 * 素材库里的标签有 900 多个，绝大多数是主题词（转圈、冲浪、深海、网课、泳装…）——
 * 那些是「这张图在干什么」，不是「这张图是什么情绪」。换档如果从全部标签里随机抽，
 * 就会抽到主题词，看起来像是乱发。所以轮换只在真正的情绪之间换。
 * 这个表只用于「换档」这一个用途，不影响模型自己点名，也不影响素材扫描。
 */
const MOOD_KINDS = [
  '开心', '大笑', '兴奋', '惊喜', '欢呼', '得意', '调皮', '卖萌', '可爱', '喜欢', '比心',
  '害羞', '撒娇', '温柔', '微笑', '治愈', '感动', '幸福',
  '无语', '疑惑', '思考', '尴尬', '惊讶', '累', '困', '饿', '呆', '平静', '安静',
  '委屈', '哭', '难过', '生气', '嫌弃', '嘲讽', '无奈', '崩溃', '害怕', '凶', '威胁',
  '傲娇', '拒绝', '冷漠', '道歉', '抱歉', '感谢',
];

/**
 * 情绪分成几大团，换档时先在**同一团**里换。
 *
 * 「换着种类」不等于「随便换一种」：上一张是开心，这一张换成「难过」或「道歉」
 * 比重复还糟——文字明明是高兴的，配一张哭丧脸。所以开心的替代品是「兴奋 / 得意 /
 * 大笑 / 卖萌」，生气换「嫌弃 / 嘲讽」，都在同一个情绪方向里换花样。
 */
const MOOD_GROUPS = [
  ['开心', '大笑', '兴奋', '惊喜', '欢呼', '得意', '调皮', '卖萌', '可爱', '喜欢', '比心',
    '害羞', '撒娇', '温柔', '微笑', '治愈', '感动', '幸福', '自信', '活泼'],
  ['无语', '疑惑', '思考', '尴尬', '惊讶', '呆', '平静', '安静'],
  ['累', '困', '饿', '无奈', '委屈', '哭', '难过', '崩溃', '害怕'],
  ['生气', '嫌弃', '嘲讽', '凶', '威胁', '傲娇', '拒绝', '冷漠'],
  ['道歉', '抱歉', '感谢'],
];

/** 这个情绪属于哪一团（不在 MOOD_KINDS 里返回 null） */
function moodGroupOf(tag) {
  const t = cleanTag(tag);
  if (!t) return null;
  for (const group of MOOD_GROUPS) if (group.includes(t)) return group;
  return null;
}

/** 同一团里、除了它自己还有哪些情绪档（团找不到就退回整个情绪表） */
function moodSiblingsOf(tag) {
  const group = moodGroupOf(tag);
  const pool = (group || MOOD_KINDS).filter((t) => t !== cleanTag(tag));
  return pool;
}

/** 语气词 → 提示词里能写的语气（真变调在桥接里做） */
const VOICE_STYLES = ['撒娇', '开心', '生气', '委屈', '困', '正经'];const VOICE_STYLE_ALIAS = {
  撒娇: '撒娇', 娇: '撒娇', 嗲: '撒娇', 软: '撒娇',
  开心: '开心', 高兴: '开心', 元气: '开心', 兴奋: '开心',
  生气: '生气', 凶: '生气', 气: '生气', 吼: '生气',
  委屈: '委屈', 哭: '委屈', 难过: '委屈', 伤心: '委屈',
  困: '困', 累: '困', 困倦: '困', 懒: '困',
  正经: '正经', 温柔: '正经', 平静: '正经', 正常: '正经',
};

/** 「开心_01.gif」「得意-02.gif」→ ['开心']（纯数字不算标签） */
function tagsFromFileName(file) {
  const stem = path.basename(String(file || ''), path.extname(String(file || '')));
  return stem
    .split(/[_\-\s.·]+/)
    .map(cleanTag)
    .filter((t) => t && !/^\d+$/.test(t));
}

function cleanTag(raw) {
  let tag = String(raw == null ? '' : raw).trim();
  // 去掉尾巴上的标点、emoji、颜文字括号里的东西
  tag = tag.replace(/[\s"'“”`]+/g, '').replace(/[，。！？!?,.;:~～…]+$/g, '');
  return tag.slice(0, 20);
}

/** 文件名里的关系规格：信任X_好感Y_对象…_状态…_原名 */
const META_RE = /^信任(-?\d+)_好感(-?\d+)_对象([^_]+)_状态([^_]+)_(.+)$/;

/** 适合发给谁：账号里的关系 → 文件名「对象」字段里的词 */
const RELATION_OBJECTS = {
  master: ['家人', '恋人', '伴侣', '喜欢的人', '暧昧对象', '朋友'],
  former_master: ['喜欢的人', '暧昧对象', '恋人', '朋友', '家人'],
  family: ['家人', '朋友'],
  friend: ['朋友', '好朋友', '死党', '知心朋友', '闺蜜', '同学', '同事', '群友'],
  acquaintance: ['朋友', '群友', '同事', '同学', '网友'],
  stranger: ['群友', '网友', '朋友'],
  rival: ['对头', '讨厌的人', '朋友', '群友'],
  enemy: ['敌人', '讨厌的人', '对头'],
};

function clampInt(v, min, max, fallback = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * 解析 `信任60_好感45_对象朋友,同事_状态上班摸鱼,闲聊_ds_开心_01.gif`。
 * 不是这个格式（用户自己丢进来的图）返回 null，按旧逻辑只认标签。
 */
function parseStickerMeta(file) {
  const base = path.basename(String(file || ''));
  // 直接在完整文件名上匹配，original 保留扩展名（原名就是原名）
  const m = base.match(META_RE);
  if (!m) return null;
  const objects = m[3].split(/[,，、]/).map(cleanTag).filter(Boolean).slice(0, 12);
  const states = m[4].split(/[,，、]/).map(cleanTag).filter(Boolean).slice(0, 16);
  return {
    trust: clampInt(m[1], -100, 100, 0),
    affinity: clampInt(m[2], -100, 100, 0),
    objects,
    states,
    original: String(m[5] || '').slice(0, 120),
    rawName: base,
  };
}

/** 关系 → 这张图适合发给谁；群聊里额外允许「群友」 */
function objectsForRelation(relation, { isGroup = false, masterRelation = '', name = '', address = '' } = {}) {
  const set = new Set(RELATION_OBJECTS[relation] || RELATION_OBJECTS.stranger);
  if (isGroup) {
    for (const o of ['群友', '同事', '同学']) set.add(o);
  }
  if (relation === 'master' || relation === 'former_master') {
    // 主人关系可能是家人、恋人或别的，按账号设定里的关系词细化
    if (/恋|爱|男友|女友|老公|老婆|情人|暧昧|伴侣/.test(String(masterRelation || ''))) {
      for (const o of ['恋人', '伴侣', '暧昧对象', '喜欢的人']) set.add(o);
    }
  }
  if (name) set.add(String(name));
  if (address) set.add(String(address));
  return set;
}

/**
 * 「亲密图」判定：对象**全是** 恋人/伴侣/暧昧对象/喜欢的人 的图。
 * 群里大家都看得到，这种图适合私聊不适合公开场合（2026-11-21 用户拍板加的规则）。
 * 对象里同时有 朋友/群友 的混合图不算——它本来就适合泛场合。
 */
const ROMANTIC_ONLY_OBJECTS = new Set(['恋人', '伴侣', '暧昧对象', '喜欢的人']);

function isRomanticOnly(meta) {
  if (!meta || !Array.isArray(meta.objects) || !meta.objects.length) return false;
  return meta.objects.every((o) => ROMANTIC_ONLY_OBJECTS.has(String(o || '').trim()));
}

/** 这张图该配什么好感：开心的图别发给关系还很淡的人，生气的图别发给很喜欢的人 */
function desiredAffinity(tag, affinity) {
  const t = String(tag || '');
  const a = clampInt(affinity, -100, 100, 0);
  if (/开心|卖萌|比心|害羞|得意|晚安|撒娇|可爱|喜欢|亲亲|温柔|笑|打招呼/.test(t)) return Math.max(a, 25);
  if (/生气|嫌弃|无语|委屈|哭|冷漠|烦|怒|威胁|嘲讽/.test(t)) return Math.min(a, -10);
  return a;
}

/**
 * 语音分段：微信语音条最长 60 秒（约 250~300 字），长文本必须切成多段分别念。
 * 按标点断在整句边界，避免半句话被切掉；每段 ≤ maxChars（默认 200 字 ≈ 40~50 秒）。
 */
function chunkVoiceText(text, maxChars = 200) {
  const src = String(text == null ? '' : text).trim();
  if (!src) return [];
  if (src.length <= maxChars) return [src];
  const out = [];
  let rest = src;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const marks = window.match(/[。！？!?；;，,]/g);
    let cut = marks ? window.lastIndexOf(marks[marks.length - 1]) + 1 : maxChars;
    if (cut < 8) cut = maxChars;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

/** 从一句话猜情绪档的兜底表（pickForMood 与生成图的场景打标共用） */
const MOOD_GUESS = [
  [/哈哈|嘿嘿|嘻嘻|笑死|好耶|太棒|开心|高兴|快乐/u, '开心'],
  [/气死|生气|讨厌|烦死|受够|滚|哼/u, '生气'],
  [/无语|离谱|服了|听不懂|看不懂|随便你/u, '无语'],
  [/害羞|脸红|不好意思|别这样/u, '害羞'],
  [/委屈|难过|想哭|伤心|不理你/u, '委屈'],
  [/呜呜|哭了|眼泪/u, '哭'],
  [/饿|想吃|吃饭|宵夜|吃|喝|奶茶|咖啡/u, '饿'],
  [/好困|困了|睡觉|晚安|想睡/u, '晚安'],
  [/真的假的|不是吧|什么鬼|震惊|疑惑/u, '疑惑'],
  [/厉害吧|看我|牛吧|羡慕|得意/u, '得意'],
  [/嫌弃|鄙视|走开/u, '嫌弃'],
  [/可爱|摸摸|软软|卖萌/u, '卖萌'],
  [/撒娇|黏人|抱抱|亲亲|比心/u, '比心'],
];

/**
 * 「大致场景」→ 情绪标签列表（生成图片进表情包规则要用）。
 * 匹配顺序：文字里点名的标签（长词优先）→ 近义词 → 语气兜底表。
 * 不依赖素材库里真有哪些标签：只按标签词典本身匹配，生成图打标时素材库可能还没加载。
 */
function moodTagsFor(text) {
  const src = String(text == null ? '' : text);
  if (!src.trim()) return [];
  const out = [];
  const push = (t) => { const k = cleanTag(t); if (k && !out.includes(k)) out.push(k); };
  const known = new Set(Object.values(TAG_ALIASES));
  const tagKeys = [...known].sort((a, b) => b.length - a.length);
  for (const tag of tagKeys) {
    if (src.includes(tag)) push(tag);
  }
  for (const [word, tag] of Object.entries(TAG_ALIASES)) {
    if (src.includes(word)) push(tag);
  }
  for (const [re, tag] of MOOD_GUESS) {
    if (re.test(src)) push(tag);
  }
  return out;
}

/** 开玩笑 / 激怒的语境词：出现这些，说明她是「故意逗对方、想皮一下」，不是真翻脸 */
const TEASE_RE = /开玩笑|逗你|逗逗|皮一下|好皮|真皮|气气|激怒|故意气|整蛊|调戏|耍你|气你|逗你玩|气死你|闹着玩|打趣|揶揄/;

/**
 * 这条回复是不是「开玩笑/激怒」语境。
 * 只看文本和上下文，不看标签——「[[表情:生气]]」可能是真生气，也可能是在逗人玩，
 * 得靠文字里有没有玩笑/激怒的词来定。
 */
function detectTeasing(text, contextText) {
  const hay = [text, contextText].filter(Boolean).join(' ');
  return TEASE_RE.test(hay);
}

function kindOf(word) {
  return KIND_ALIAS[String(word || '').toLowerCase()] || 'sticker';
}

/** 这个词是不是「从收藏栏随手挑一个」 */
function isFavoriteWord(raw) {
  const w = cleanTag(raw).toLowerCase();
  if (!w) return false;
  if (FAVORITE_WORDS.has(w)) return true;
  return /收藏/.test(w) && w.length <= 12;
}

/**
 * 从一段回复里摘出表情包/语音的标记。
 * @returns {{text: string, marks: Array<{type: 'sticker'|'voice', value: string}>}}
 */
function splitMarkers(raw) {
  const src = String(raw == null ? '' : raw);
  const marks = [];
  MARKER_RE.lastIndex = 0;
  const text = src.replace(MARKER_RE, (whole, word, value) => {
    marks.push({ type: kindOf(word), value: cleanTag(value) });
    return ' ';
  });
  return {
    text: text
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    marks,
  };
}

function hasMarker(text) {
  MARKER_RE.lastIndex = 0;
  const hit = MARKER_RE.test(String(text == null ? '' : text));
  MARKER_RE.lastIndex = 0;
  return hit;
}

/** 素材库目录：config.sticker.dir > 当前账号独立目录 > 仓库里的 data/stickers */
function libraryDir(config) {
  const custom = String((config && config.sticker && config.sticker.dir) || '').trim();
  if (custom) return path.resolve(custom);
  // 账号独立表情包库：data/accounts/<id>/stickers/（只有目录存在且有图才用，否则回退全局库）
  const accountDir = String((config && config.paths && config.paths.stickerDir) || '').trim();
  if (accountDir) {
    const abs = path.resolve(accountDir);
    if (isUsableLibrary(abs)) return abs;
  }
  return path.join(__dirname, '..', 'data', 'stickers');
}

/** 目录里有没有图片素材（空目录/不存在都算不可用，回退全局库） */
function isUsableLibrary(dir) {
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return false;
    const names = fs.readdirSync(dir);
    return names.some((n) => {
      const p = path.join(dir, n);
      if (fs.statSync(p).isDirectory()) return true;
      return IMAGE_EXT.has(path.extname(n).toLowerCase());
    });
  } catch {
    return false;
  }
}

/**
 * 把 `[[语音:早点睡|撒娇]]` 拆成「要念的话 + 语气 + 音色」。
 * 最后一段如果像语气（撒娇/开心/生气/委屈/困/正经）就当语气，
 * 否则像英文音色名（Cherry/Serena…）就当音色；都不是就当正文。
 * @returns {{text: string, style: string, voice: string}}
 */
function splitVoiceSpec(raw) {
  const src = String(raw == null ? '' : raw).trim();
  if (!src.includes('|')) return { text: src, style: '', voice: '' };
  const parts = src.split('|').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return { text: src, style: '', voice: '' };
  let style = '';
  let voice = '';
  while (parts.length > 1) {
    const tail = parts[parts.length - 1];
    const styleKey = VOICE_STYLE_ALIAS[tail] || VOICE_STYLE_ALIAS[tail.toLowerCase()];
    if (!style && styleKey) {
      style = styleKey;
      parts.pop();
      continue;
    }
    if (!voice && /^[A-Za-z][A-Za-z0-9_.-]{1,19}$/.test(tail)) {
      voice = tail;
      parts.pop();
      continue;
    }
    break;
  }
  return { text: parts.join('|'), style, voice };
}

/**
 * 表情包素材库：`data/stickers/<情绪>/xxx.png` 或平铺的 `data/stickers/<情绪>_01.gif`，
 * 还能用 tags.json 给一张图挂多个标签。只读目录、不改任何东西；目录变了会自动重扫（3 秒一次）。
 */
class StickerLibrary {
  constructor({ dir, logger = null, aliases = TAG_ALIASES, recentLimit = 6, tagLimit = 4 } = {}) {
    this.dir = dir || path.join(__dirname, '..', 'data', 'stickers');
    this.logger = logger;
    this.aliases = aliases;
    this.recentLimit = Math.max(0, Number(recentLimit) || 0);
    this.map = new Map();      // 标签 → 文件
    this.tagsOf = new Map();   // 文件 → 标签
    this.metaOf = new Map();   // 文件 → 信任/好感/对象/状态（文件名规格）
    this.recent = [];          // 最近发过的文件（防连着发同一张）
    // 最近发过的「种类」（情绪标签）：防一整晚都是「开心」。
    // 用户的要求是「不同种类」：同一档要换着花样，跨档也别死磕一个情绪。
    this.recentTags = [];
    this.tagLimit = Math.max(0, Number(tagLimit) || 0);
    this.selfMap = null;       // 文件名 → 是不是她自己（蓝发那张）
    this.selfAt = 0;
    this.stamp = '';
    this.checkedAt = 0;
  }

  /**
   * 读「哪些贴图是她自己」的离线标记。
   *
   * 素材库里有大量同一套画风的蓝发小姑娘，那画的就是她。以前她发出去
   * 完全不知道那是自己（库里 900 多张图对她来说一模一样），
   * 用户的原话是「发表情包或者图片要意识到发的是自己」。
   * 现在按文件名查这张标记：命中的贴图发出去时，历史里会写「这张是你自己」，
   * 下一轮她就知道自己刚才发的是什么。
   *
   * 文件不存在 / 读坏了就返回空表（当没有这回事），绝不抛错。
   */
  _loadSelf(force = false) {
    const now = Date.now();
    if (!force && this.selfMap && now - this.selfAt < 60000) return this.selfMap;
    this.selfAt = now;
    const file = path.join(path.dirname(this.dir), SELF_MAP_NAME);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      const map = new Map();
      for (const [name, value] of Object.entries(raw || {})) {
        if (String(name).startsWith('_')) continue;
        if (value && value.self === true) map.set(String(name), true);
      }
      this.selfMap = map;
    } catch {
      this.selfMap = new Map();
    }
    return this.selfMap;
  }

  /** 这张图是不是她自己的样子（蓝发那套）；认不出就 false */
  isSelf(file) {
    if (!file) return false;
    const map = this._loadSelf();
    if (!map.size) return false;
    const base = path.basename(String(file));
    return map.has(base) || map.has(String(file));
  }

  /** 素材库里有多少张「她自己」（调试台 / 自检用） */
  selfCount() {
    return this._loadSelf().size;
  }

  _readManifest() {
    const file = path.join(this.dir, MANIFEST_NAME);
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      const out = {};
      for (const [name, value] of Object.entries(raw || {})) {
        if (String(name).startsWith('_')) continue;
        const tags = (Array.isArray(value) ? value : String(value || '').split(/[,，、\s]+/))
          .map(cleanTag)
          .filter(Boolean);
        if (tags.length) out[name] = tags;
      }
      return out;
    } catch {
      return {};
    }
  }

  _scan() {
    const map = new Map();
    const tagsOf = new Map();
    const metaOf = new Map();
    const manifest = this._readManifest();
    const add = (tag, file) => {
      if (!tag || !file) return;
      if (!map.has(tag)) map.set(tag, []);
      const list = map.get(tag);
      if (!list.includes(file)) list.push(file);
      if (!tagsOf.has(file)) tagsOf.set(file, []);
      if (!tagsOf.get(file).includes(tag)) tagsOf.get(file).push(tag);
    };
    const tagsFor = (rel, abs, fallback) => {
      const byManifest = manifest[rel] || manifest[path.basename(rel)] || manifest[path.basename(abs)];
      return byManifest && byManifest.length ? byManifest : fallback;
    };

    let entries = [];
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === MANIFEST_NAME) continue;
      const full = path.join(this.dir, ent.name);
      if (ent.isDirectory()) {
        const tag = cleanTag(ent.name);
        let names = [];
        try {
          names = fs.readdirSync(full).filter((f) => IMAGE_EXT.has(path.extname(f).toLowerCase())).sort();
        } catch {
          names = [];
        }
        for (const name of names) {
          const abs = path.join(full, name);
          const rel = ent.name + '/' + name;
          const tags = tagsFor(rel, abs, [tag]);
          for (const t of tags) add(t, abs);
          const meta = parseStickerMeta(name);
          if (meta) metaOf.set(abs, meta);
        }
      } else if (IMAGE_EXT.has(path.extname(ent.name).toLowerCase())) {
        // 平铺文件：清单优先，没清单就按文件名里的词
        const tags = tagsFor(ent.name, full, tagsFromFileName(ent.name));
        for (const t of tags) add(t, full);
        const meta = parseStickerMeta(ent.name);
        if (meta) metaOf.set(full, meta);
      }
    }
    for (const list of map.values()) list.sort();
    this.map = map;
    this.tagsOf = tagsOf;
    this.metaOf = metaOf;
    this.stamp = [...map.keys()].sort().join('|');
    this.checkedAt = Date.now();
    return map;
  }

  /** 目录变了就重新扫一遍（调用不频繁，成本可忽略） */
  reload(force = false) {
    if (!force && Date.now() - this.checkedAt < 3000) return this.map;
    return this._scan();
  }

  get size() {
    return this.reload().size;
  }

  /** 素材总数（去重后的文件数） */
  get total() {
    return this.reload() && this.tagsOf.size;
  }

  tags() {
    return [...this.reload().keys()];
  }

  /** 某个文件挂了哪些标签（调试/测试用） */
  tagsFor(file) {
    this.reload();
    return (this.tagsOf.get(file) || []).slice();
  }

  /** 标记里的词 → 素材库里真有的情绪（先精确、再别名、最后模糊包含） */
  resolveTag(raw) {
    const map = this.reload();
    const tag = cleanTag(raw);
    if (!tag) return null;
    const lower = tag.toLowerCase();
    if (map.has(tag)) return tag;
    if (map.has(lower)) return lower;
    const alias = this.aliases[tag] || this.aliases[lower];
    if (alias && map.has(alias)) return alias;
    const keys = [...map.keys()];
    const hit = keys.find((k) => k.includes(tag) || tag.includes(k));
    return hit || null;
  }

  filesFor(tag) {
    const real = this.resolveTag(tag);
    return real ? (this.reload().get(real) || []).slice() : [];
  }

  /** 记一下刚发出去的文件，后面几张尽量别重复 */
  noteSent(file, tag = '') {
    const t = cleanTag(tag);
    if (t) {
      this.recentTags = [t, ...this.recentTags.filter((x) => x !== t)].slice(0, Math.max(0, this.tagLimit));
    }
    if (!file || this.recentLimit <= 0) return;
    this.recent = [file, ...this.recent.filter((f) => f !== file)].slice(0, this.recentLimit);
  }

  /**
   * 这个情绪是不是刚发过（连着两个表情都是「开心」就很像复读机）。
   * 只判最近这一次：上一张是开心，这张换生气/无语/害羞都算换了种类。
   */
  isStaleTag(tag) {
    const t = cleanTag(tag);
    if (!t || !this.recentTags.length) return false;
    return this.recentTags[0] === t;
  }

  _shuffledPool(files, rng, avoid) {
    const seen = new Set(avoid || this.recent);
    const fresh = files.filter((f) => !seen.has(f));
    const pool = fresh.length ? fresh : files.slice();
    // 不真洗牌，随机取一个再轮转，别让 rng 的分布偏
    return pool;
  }

  /** 随便挑一张，优先挑这个情绪的；没有就随便给一张（收藏栏不参与随机） */
  pick(raw, rng = Math.random, { avoid = null } = {}) {
    const real = this.resolveTag(raw);
    const files = real ? (this.reload().get(real) || []).slice() : [];
    if (files.length) {
      const pool = this._shuffledPool(files, rng, avoid);
      const idx = Math.min(pool.length - 1, Math.floor(Number(rng()) * pool.length));
      return { tag: real, file: pool[idx], fallback: false };
    }
    const keys = [...this.reload().keys()].filter((k) => k !== FAVORITE_TAG);
    if (!keys.length) return null;
    const fallbackTag = keys[Math.min(keys.length - 1, Math.floor(Number(rng()) * keys.length))] || keys[0];
    const others = (this.reload().get(fallbackTag) || []).slice();
    if (!others.length) return null;
    const pool = this._shuffledPool(others, rng, avoid);
    const idx = Math.min(pool.length - 1, Math.floor(Number(rng()) * pool.length));
    return { tag: fallbackTag, file: pool[idx], fallback: true };
  }

  pickDefault(rng = Math.random) {
    return this.pick(DEFAULT_TAG, rng) || this.pick('', rng);
  }

  /** 这张图的关系规格（不是规格文件名返回 null） */
  metaFor(file) {
    this.reload();
    return this.metaOf.get(file) || parseStickerMeta(file);
  }

  /**
   * 按 `信任X_好感Y_对象…_状态…_原名` 挑图（向下包容版）。
   *
   * 规则优先级 & 判定顺序（从高到低，前面不满足才往下一层放宽）：
   *   1. 信任硬门槛（安全底线，永不因开玩笑放宽）：
   *      meta.trust <= 当前信任 + trustTolerance（默认 30）。
   *      「信任X」是这张图所需的最低信任度：高信任图（抱抱/亲亲）只发给够信任的人；
   *      低信任图天然向下包容——信任 50 的人照样能发「信任-50」的图。
   *   2. 对象匹配：文件名「对象」要跟关系对得上（主人/朋友/对头…）；
   *      对不上先放宽对象（信任仍不放宽）。
   *   3. 状态匹配：文件名「状态」跟上下文/标签对得上时优先。
   *   4. 好感打分：|meta.affinity - desired| 越小越优先。
   *   5. 向下兼容（2026-11-21）：前三层都挑不出 → 退到「不带规格的旧图」
   *      （旧图无信任/对象要求，是老版本行为）；连旧图都没有才空手。
   *      只对 trust >= 0 生效：负信任（对头）维持「宁可不发也不越界」；
   *      带规格的图（含亲密图）够不着依然不发。
   *
   * 向下包容（本次优化）：
   *   - 信任：天然向下包容（<= 判断），负信任图本就允许。
   *   - 好感：平时按情绪映射目标好感；当「开玩笑/激怒」语境（teasing）时，
   *     目标好感/信任一起翻到负区间，镜像当前值（好感50→-50、好感80→-80），
   *     至少到 -10，负图（如 好感-50/信任-50）变首选。
   *     边界：镜像到「-当前值」，不越过镜像发更负的图（对好感50的人最多开到-50）。
   *
   * @returns {{tag:string,file:string,meta:object|null,relaxed:string}|null}
   */
  pickForRelation({
    tag = '',
    person = null,
    relation = '',
    isGroup = false,
    masterRelation = '',
    text = '',
    contextText = '',
    rng = Math.random,
    avoid = null,
    // 信任容差：这张图要求「信任≥X」，只要 X ≤ 当前信任 + 容差就允许。
    // 2026-11-16 从 30 调到 45：30 时除「开心」外几乎全被挡掉，
    // 她挑中的情绪落不到图上，最后干脆不发（用户：「又不开始管了」）。
    // 这里的 45 是「调用方没传」时的兜底；真正的值由 config.json 的
    // sticker.trustTolerance 传入（当前也是 45），config.example.json 里给新用户的是 30。
    trustTolerance = 45,
    teasing = false,
    // 群聊不发「亲密图」（对象全是 恋人/伴侣/暧昧对象/喜欢的人）：开关在 policy.groupBlockIntimate
    blockIntimateInGroup = false,
  } = {}) {
    const map = this.reload();
    const real = this.resolveTag(tag);
    const pool = real ? (map.get(real) || []).slice() : [...this.tagsOf.keys()].slice();
    if (!pool.length) return null;

    const p = person || {};
    const trust = Number.isFinite(Number(p.trust)) ? Number(p.trust) : 0;
    const affinity = Number.isFinite(Number(p.affinity)) ? Number(p.affinity) : 0;
    const rel = relation || p.relation || 'stranger';
    const objects = objectsForRelation(rel, {
      isGroup,
      masterRelation,
      name: p.name,
      address: p.address,
    });
    const tolerance = Math.max(0, Number(trustTolerance) || 0);
    const maxTrust = trust + tolerance;
    const stateText = [tag, real, text, contextText].filter(Boolean).join(' ');
    // 开玩笑/激怒语境：目标好感、目标信任一起翻到负区间，镜像当前值（好感50→-50、好感80→-80），
    // 至少到 -10，让负图变首选——不是「只锁定 50」的固定阈值
    const desired = teasing ? Math.min(-Math.abs(affinity), -10) : desiredAffinity(real || tag, affinity);

    let rows = pool.map((file) => ({ file, meta: this.metaFor(file) }));
    // 群聊场合先滤掉「亲密图」：对象全是恋人/伴侣/暧昧对象/喜欢的人的不选。
    // 整档都是亲密图就宁可不发（调用方还有换档/旧图兜底），绝不偷偷放宽——
    // 「群里不发这种图」是用户拍板的硬规则，放宽等于没加。
    if (isGroup && blockIntimateInGroup) {
      rows = rows.filter(({ meta }) => !isRomanticOnly(meta));
    }
    const withMeta = rows.filter((x) => x.meta);
    const legacy = rows.filter((x) => !x.meta);
    // 没有规格的旧图：只能按标签挑，不参与关系过滤
    if (!withMeta.length) {
      if (!legacy.length) return null;
      const files = this._shuffledPool(legacy.map((x) => x.file), rng, avoid);
      const idx = Math.min(files.length - 1, Math.floor(Number(rng()) * files.length));
      return { tag: real || tag, file: files[idx], meta: null, relaxed: 'no-meta' };
    }

    // 1) 信任 + 对象都满足
    let candidates = withMeta.filter(({ meta }) => meta.trust <= maxTrust && meta.objects.some((o) => objects.has(o)));
    let relaxed = '';
    // 2) 对象对不上：放宽对象，但信任仍然必须够
    if (!candidates.length) {
      candidates = withMeta.filter(({ meta }) => meta.trust <= maxTrust);
      if (candidates.length) relaxed = 'object';
    }
    // 3) 信任不够：再松一档（信任 + 容差 + 40），而不是直接不发。
    //
    // 用户的原话：「好感和信任安排匹配，又不开始管了就降低一点评分要求就行了」。
    // 实测的问题：素材库里除了「开心」，别的情绪几乎全挂着高信任门槛
    // （信任 0 的人可选的：无语 6%、害羞 9%、生气 4%、委屈 8%、哭 1%），
    // 于是她挑了「委屈」，最后挑不出图 → 这条回复什么也没发，看起来就是「又不管了」。
    //
    // 这一档只对「真的挑不出图」的情况生效：先按关系对象筛，筛不出来才退回这一档全部。
    // 极端负信任（-80 那种）松完还是够不着门槛，仍然不发——边界还在。
    if (!candidates.length) {
      const loose = trust + tolerance + 40;
      const pool2 = withMeta.filter(({ meta }) => meta.trust <= loose);
      const saner = pool2.filter(({ meta }) => meta.objects.some((o) => objects.has(o)));
      candidates = saner.length ? saner : pool2;
      if (candidates.length) relaxed = 'trust';
    }
    // 4) 向下兼容（2026-11-21）：连放宽档都够不着 → 退到「不带规格的旧图」。
    //    旧图（文件名没有 信任X_好感Y_… 前缀）本来就没有信任/对象要求，旧版本谁都能发；
    //    用它们兜底，规则变严也不会让老素材「永远发不出去」。
    //    范围收窄：只对 trust >= 0 的关系兜底（新关系/低信任发老图）；
    //    trust < 0（对头/仇人）宁可不发也不越界——2026-11-16 定的边界保持不变，
    //    亲密图（信任100 那种）在任何情况下都不可能落到负信任头上。
    if (!candidates.length && legacy.length && trust >= 0) {
      candidates = legacy.map((x) => ({ file: x.file, meta: null }));   // legacy 里存的是 {file,meta} 对象
      relaxed = 'legacy';
    }
    if (!candidates.length) return null;

    // 状态对得上优先：有匹配的就只在匹配里挑；一条都没有才退回全部候选
    const stateHit = (meta) => Boolean(meta) && meta.states.some((st) => st && (stateText.includes(st) || st.includes(real || tag)));
    const matchedStates = candidates.filter(({ meta }) => stateHit(meta));
    if (matchedStates.length) candidates = matchedStates;

    // 连着发不重样
    const seen = new Set(avoid || this.recent);
    const fresh = candidates.filter((x) => !seen.has(x.file));
    if (fresh.length) candidates = fresh;

    const targetTrust = teasing ? Math.min(-Math.abs(trust), -10) : trust + tolerance / 2;
    const scored = candidates.map(({ file, meta }) => {
      // meta 为 null = 不带规格的旧图：没有好感/信任要求，权重放低一点，
      // 让带规格且匹配的图优先，旧图只在最后兜底
      const aff = meta ? Number(meta.affinity) || 0 : 0;
      const tr = meta ? Number(meta.trust) || 0 : 0;
      let score = Math.abs(aff - desired) * (meta ? 1.2 : 0.6);
      score += Math.abs(tr - targetTrust) * (meta ? 0.35 : 0.1);
      if (meta && meta.states.some((s2) => s2 && (stateText.includes(s2) || s2.includes(real || tag)))) score -= 18;
      if (relaxed === 'object') score += 20;
      if (relaxed === 'legacy') score += 30;
      score += Number(rng()) * 6;
      return { file, meta, score };
    }).sort((a, b) => a.score - b.score);
    const top = scored.slice(0, Math.min(5, scored.length));
    const chosen = top[Math.min(top.length - 1, Math.floor(Number(rng()) * top.length))];
    return { tag: real || tag, file: chosen.file, meta: chosen.meta, relaxed };
  }

  /**
   * 按回复文字挑一张最贴情绪的表情；挑不到返回 null（调用方再兜底）。
   * 先认素材库里真有的标签（长的优先），再认近义词，最后按语气词猜。
   *
   * `avoidTags`：刚发过的种类。用户的要求是「不同种类」——上一张是开心，
   * 这一张只要文字里还透着别的情绪（或者同类还有别的档），就换一档，别一整晚都是同一个表情。
   */
  pickForMood(text, rng = Math.random, { avoidTags = null } = {}) {
    const src = String(text == null ? '' : text);
    if (!src.trim()) return null;
    const map = this.reload();
    const stale = new Set((avoidTags || this.recentTags.slice(0, 1)).map(cleanTag).filter(Boolean));
    const okTag = (tag) => !stale.has(cleanTag(tag));
    const tagKeys = [...map.keys()].filter((k) => k !== FAVORITE_TAG).sort((a, b) => b.length - a.length);
    for (const tag of tagKeys) {
      if (src.includes(tag)) {
        // 文字里点名的这一档刚发过：先跳过，让后面的候选/兜底换一档
        if (!okTag(tag)) continue;
        const hit = this.pick(tag, rng);
        if (hit) return hit;
      }
    }
    const aliasKeys = Object.keys(this.aliases).sort((a, b) => b.length - a.length);
    for (const word of aliasKeys) {
      const tag = this.aliases[word];
      if (tag && map.has(tag) && src.includes(word)) {
        if (!okTag(tag)) continue;
        const hit = this.pick(tag, rng);
        if (hit) return hit;
      }
    }
    for (const [re, tag] of MOOD_GUESS) {
      if (re.test(src) && map.has(tag) && okTag(tag)) {
        const hit = this.pick(tag, rng);
        if (hit) return hit;
      }
    }
    // 文字里没透出别的情绪，但刚发过的那一档确实撞了：在别的档里随便换一个，
    // 宁可不太贴，也别两口子连发两张一模一样的「开心」。
    // 文字里没透出别的情绪，但刚发过的那一档确实撞了：在别的**情绪档**里随便换一个，
    // 宁可不太贴，也别两口子连发两张一模一样的「开心」。
    // 注意只从 MOOD_KINDS 里挑：素材库那 900 多个标签大多是主题词（转圈、冲浪、网课），
    // 从全部标签里随机换，换出来的会是一张跟情绪无关的图。
    if (stale.size) {
      const others = moodSiblingsOf([...stale][0]).filter((t) => map.has(t) && !stale.has(cleanTag(t)));
      if (others.length) {
        const tag = others[Math.min(others.length - 1, Math.floor(Number(rng()) * others.length))];
        const hit = this.pick(tag, rng);
        if (hit) return hit;
      }
    }
    return null;
  }
}

/**
 * 语音没法在服务端合成（要播给麦克风听），这里只决定「说什么」。
 * 清掉语音不该念的东西：标记、颜文字、emoji、引号。
 */
function spokenText(raw, maxChars = 60) {
  let text = String(raw == null ? '' : raw);
  text = splitMarkers(text).text;
  text = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/[（(][^）)]{0,12}[）)]/g, ' ')
    .replace(/[*_`#>~～]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  text = text.replace(/^[，。！？!?,.;:、…]+|[，。！？!?,.;:、…]+$/g, '');
  if (text.length > maxChars) text = text.slice(0, maxChars).trim();
  return text;
}

/**
 * 把标记 + 概率策略翻译成「这条回复要附带的附件」。
 *
 * `gate`（src/stickerPolicy.js 的 StickerGate）是「发送管理」那道闸：
 * 冷却 / 每小时上限 / 群聊开关 / 免打扰 / 静音标签都在它那里判断。
 * 被拦下来时原因写进 `notes`，控制台和日志就能解释「这条为什么没表情」。
 *
 * @returns {Array<{type:'sticker',tag:string,file:string}|{type:'voice',text:string,style?:string,voice?:string}>}
 */
function planAttachments({
  marks = [],
  bubbles = [],
  text = '',
  library,
  config = {},
  rng = Math.random,
  isGroup = false,
  groupId = '',
  preferVoice = false,
  // 对方是不是在让她「开口说句话」（发个语音 / 说句话听听 / 用语音回我…）
  askVoice = false,
  // 当前这个人：好感 / 信任 / 关系（用来按文件名规格挑图）
  person = null,
  relation = '',
  contextText = '',
  logger = null,
  gate = null,
  notes = null,
} = {}) {
  const out = [];
  const stickerConf = config.sticker || {};
  const ttsConf = config.tts || {};
  const stickerOn = stickerConf.enabled !== false;
  const ttsOn = ttsConf.enabled !== false;
  const maxSticker = Math.max(0, Number(stickerConf.maxPerReply) || 1);
  const maxVoice = Math.max(0, Number(ttsConf.maxPerReply) || 1);
  const voicePrivateOnly = ttsConf.privateOnly !== false;
  const voiceAllowedHere = ttsOn && !(isGroup && voicePrivateOnly);
  const noteWhy = (why) => { if (Array.isArray(notes) && why) notes.push(why); };
  // 关系规格：信任X_好感Y_对象…_状态…_原名。关闭后回到「只按情绪随机挑」
  const relationRule = stickerConf.relationRule !== false;
  const useRelation = Boolean(relationRule && person && library && typeof library.pickForRelation === 'function');
  // 开玩笑/激怒语境：负好感、负信任的图也能发给高好感/高信任的人
  const teasing = detectTeasing(text, contextText);

  // 「不同种类」：上一张是这个情绪，这一张优先换一档。
  // 用户原话是「优化表情包发送【不同种类】」——以前只防同一张图连发，
  // 一整晚八张全是「开心」照样成立，看着就像表情库里只有那一张。
  const staleTags = new Set();
  if (library && Array.isArray(library.recentTags) && stickerConf.variety !== false) {
    const keep = Math.max(0, Number(stickerConf.varietyWindow) || 1);
    for (const t of library.recentTags.slice(0, keep)) staleTags.add(cleanTag(t));
  }
  // 兜底换档时的候选：只在这一档的**同一情绪团**里换（开心 → 兴奋/得意/大笑，
  // 不会换成难过；素材库那 900 多个标签大多还是主题词，也不能从那里抽）
  const alternateTag = (avoidTag) => {
    if (!library) return '';
    const pool = moodSiblingsOf(avoidTag).filter((t) => !staleTags.has(cleanTag(t))
      && cleanTag(t) !== cleanTag(avoidTag)
      && library.filesFor(t).length);
    if (!pool.length) return '';
    return pool[Math.min(pool.length - 1, Math.floor(Number(rng()) * pool.length))] || '';
  };

  const pickSticker = (tag) => {
    if (!library) return null;
    // 撞了刚发过的那一档：先换成别的档试一次，还是挑不到就退回原来这档（宁可变档失败也不空手）
    let want = tag;
    if (staleTags.size && staleTags.has(cleanTag(tag))) {
      const alt = alternateTag(tag);
      if (alt) want = alt;
    }
    const relPick = (t) => library.pickForRelation({
      tag: t,
      person,
      relation,
      isGroup,
      masterRelation: (config.persona && config.persona.masterRelation) || '',
      text,
      contextText,
      rng,
      trustTolerance: stickerConf.trustTolerance,
      teasing,
      // 群聊不发亲密图（用户拍板）：开关在 sticker.policy.groupBlockIntimate，默认开
      blockIntimateInGroup: (stickerConf.policy || {}).groupBlockIntimate !== false,
    });
    const one = useRelation ? relPick(want) : library.pick(want, rng);
    if (one || want === tag) return one;
    // 换档后关系/信任不满足（比如只有低信任的图）：退回原来那一档。
    // 关系规则内部已经有「向下兼容」层（不带规格的旧图兜底），这里不再额外放宽，
    // 免得把高信任的亲密图发给对头——安全边界不能绕。
    return useRelation ? relPick(tag) : library.pick(tag, rng);
  };

  let stickers = 0;
  let voices = 0;
  const seenTags = new Set();

  // 一条回复最多一个表情，闸门只问一次：问多次会把「刚发过」也算进冷却里
  let verdict = null;
  const gateAllows = (tag) => {
    if (!gate || typeof gate.check !== 'function') return true;
    if (!verdict) verdict = gate.check({ isGroup, tag, groupId });
    return Boolean(verdict.ok);
  };
  const blockedWhy = (what) => {
    const why = what + '这次没发：' + (verdict && verdict.reason ? verdict.reason : '发送策略拦下了');
    noteWhy(why);
    if (logger && typeof logger.info === 'function') logger.info('表情包跳过 —— ' + why);
    return why;
  };

  const addSticker = (hit) => {
    if (!hit || seenTags.has(hit.file)) return;
    seenTags.add(hit.file);
    stickers += 1;
    // 「她自己生成的照片」当表情包（2026-11-21 用户要求）：同档情绪下按概率用
    // 生成图代替素材库图 —— 场景跟发送规则相匹配（同一套 gate / 群聊过滤 / 冷却），
    // 既可当表情包也可当日常图片，发送链路统一走图片消息。
    // 文件是 data/persona/generated 的绝对路径 → 用 image 通道发（桥接 send_image_file
    // 收任意本地路径），视觉上和素材库表情包一样。
    let useFile = hit.file;
    let generated = false;
    // 只在明确配了 dataDir 的运行环境里用生成图替换（生产一定有）；
    // 没配（单测的临时素材库）跳过，免得真实项目的画廊混进测试结果。
    if (stickerConf.useGenerated !== false && config.paths && config.paths.dataDir && !hit.favorite) {
      try {
        const genGallery = require('./genGallery');   // 懒加载：避免循环依赖
        const chance = Math.max(0, Math.min(1, Number(stickerConf.generatedChance) || 0.4));
        // 刚画过照片的那一阵别再用旧图顶表情（2026-11-22 用户反馈「为什么连发了两张图片」：
        // 15:16 真发了一张照片，15:25 表情位又挑了上午那张旧图，看着就是连发两张）。
        // 窗口默认 20 分钟，sticker.generatedQuietMinutes 可调；设 0 关掉这个限制。
        const quietMin = Math.max(0, Number(
          stickerConf.generatedQuietMinutes === undefined ? 20 : stickerConf.generatedQuietMinutes
        ) || 0);
        if (Number(rng()) < chance) {
          const last = Number(genGallery.lastPhotoAt(config)) || 0;
          if (quietMin > 0 && last && Date.now() - last < quietMin * 60 * 1000) {
            noteWhy(`刚发过照片（${Math.round((Date.now() - last) / 60000)} 分钟内），表情位这次不用旧图`);
            if (logger && typeof logger.info === 'function') {
              logger.info(`表情位跳过生成图：${quietMin} 分钟内刚发过照片`);
            }
          } else {
            const pick = genGallery.pick(config, {
              tag: hit.tag,
              isGroup,
              rng,
              avoid: genGallery.recentNames(),
            });
            if (pick) {
              useFile = pick.file;
              generated = true;
              genGallery.noteSent(pick.name);
              if (logger && typeof logger.info === 'function') {
                logger.info(`表情位用生成图：${path.basename(pick.file)}（档 ${hit.tag}，场景：${String(pick.scene || '').slice(0, 24)}）`);
              }
              if (Array.isArray(notes)) notes.push(`表情位用生成图（${hit.tag}）`);
            }
          }
        }
      } catch { /* 画廊出问题就用素材库原图，不影响发送 */ }
    }
    out.push({
      type: generated ? 'image' : 'sticker',
      tag: hit.tag,
      file: useFile,
      want: hit.want || '',
      rel: hit.meta || null,
      relaxed: hit.relaxed || '',
      generated,
      // 这张图是不是她自己（蓝发那套）：发出去的时候她心里得有数；
      // 生成图永远是她自己
      self: generated ? true : Boolean(library && typeof library.isSelf === 'function' && library.isSelf(hit.file)),
    });
    if (library && typeof library.noteSent === 'function') library.noteSent(hit.file, hit.tag);
    if (logger && typeof logger.info === 'function' && hit.meta) {
      logger.info(
        `表情包：${path.basename(hit.file)}（信任≥${hit.meta.trust} / 好感${hit.meta.affinity} / 对象${hit.meta.objects.join('、')}`
        + `${hit.relaxed === 'object' ? ' / 放宽对象' : hit.relaxed === 'trust' ? ' / 放宽信任' : ''}）`
      );
    }
    if (gate && typeof gate.note === 'function') gate.note({ tag: hit.tag, file: hit.file });
  };

  for (const mark of marks || []) {
    if (mark.type === 'sticker' && stickerOn && stickers < maxSticker) {
      // 收藏栏：不用素材库，桥接端点开表情面板的 ❤ 收藏直接发
      if (isFavoriteWord(mark.value)) {
        if (stickerConf.favorite === false) continue;
        if (!gateAllows(FAVORITE_TAG)) { blockedWhy('收藏表情'); continue; }
        stickers += 1;
        out.push({ type: 'sticker', tag: FAVORITE_TAG, favorite: true });
        if (gate && typeof gate.note === 'function') gate.note({ tag: FAVORITE_TAG, file: '收藏' });
        continue;
      }
      if (!library) continue;
      const wantTag = mark.value || stickerConf.defaultTag || DEFAULT_TAG;
      const hit = pickSticker(wantTag);
      if (!hit) {
        if (useRelation) {
          noteWhy(`没有符合当前关系/信任的「${wantTag}」表情，这条跳过（信任 ${+Number(person.trust).toFixed(2)}）`);
          if (logger && logger.info) logger.info(`表情包跳过 —— 没有符合关系/信任的「${wantTag}」`);
        } else if (logger) {
          logger.warn && logger.warn(`表情包素材库里没有「${mark.value}」，这条跳过`);
        }
        continue;
      }
      if (!gateAllows(hit.tag)) { blockedWhy('表情包'); continue; }
      addSticker(hit);
    } else if (mark.type === 'voice' && voiceAllowedHere && voices < maxVoice) {
      const spec = splitVoiceSpec(mark.value || text);
      const say = spokenText(spec.text || text, 300);
      if (!say) continue;
      for (const piece of chunkVoiceText(say)) {
        voices += 1;
        const att = { type: 'voice', text: piece, long: say.length > (Number(ttsConf.maxChars) || 60) || undefined };
        if (spec.style) att.style = spec.style;
        if (spec.voice) att.voice = spec.voice;
        out.push(att);
      }
    }
  }

  // 模型没主动发，就按概率自己来一下（默认都调得不勤，别每条都刷）
  if (stickerOn && library && stickers < maxSticker) {
    // chance 允许写成百分数（这台机器上就是 100 = 100%），统一按 0~1 算
    const chance = normalizeChance(stickerConf.chance, 0).value;
    if (chance > 0 && rng() < chance) {
      const mood = stickerConf.moodPick !== false
        ? library.pickForMood(text || (bubbles || []).join(' '), rng, { avoidTags: [...staleTags] })
        : null;
      const moodTag = mood ? mood.tag : (stickerConf.defaultTag || DEFAULT_TAG);
      const hit = useRelation ? pickSticker(moodTag) : (mood || library.pickDefault(rng));
      if (hit && !seenTags.has(hit.file)) {
        if (gateAllows(hit.tag)) addSticker(hit);
        else blockedWhy('表情包');
      } else if (!hit && useRelation) {
        noteWhy(`没有符合当前关系/信任的「${moodTag}」表情，这条跳过（信任 ${+Number(person.trust).toFixed(2)}）`);
      }
    }
  }
  if (voiceAllowedHere && voices < maxVoice) {
    const confChance = Number(ttsConf.chance);
    // 对方刚才也发的语音：她这次也更愿意开口（但不会变成每条都发）
    const replyChance = preferVoice ? Math.max(confChance, Number(ttsConf.voiceReplyChance) || 0) : 0;
    let chance = Math.max(confChance, replyChance);
    // 长回复自动转语音：文字太长的时候，光念一小段不自然，干脆整条用语音说出来。
    // 用户 2026-11-13 的要求：「至少把一些文字回复比较长的可以转换成语音进行回复」。
    // 阈值 tts.longTextChars（默认 40 字）：气泡里最长的一条超过它就一定念语音；
    // 设成 0 可以关掉这条规则。念的内容优先用整条回复（不是只念第一句）。
    //
    // 2026-11-20 修：以前只量 bubbles，可 bot.finalize() 调进来时**根本没传 bubbles**
    // （那时还没拆条），于是 isLong 永远是 false —— 「长回复转语音」这条规则一次都没生效过，
    // 这也是「基本没发过语音」的一半原因。现在 bubbles 为空就拿正文长度兜底。
    const longAt = Number(ttsConf.longTextChars);
    const pool = (bubbles || []).filter((b) => String(b || '').trim());
    const longest = pool.length
      ? pool.reduce((a, b) => (String(b || '').length > String(a || '').length ? b : a), '')
      : String(text || '');
    const isLong = Boolean(Number.isFinite(longAt) && longAt > 0
      && String(longest || '').trim().length >= longAt);
    // 对方明说「发个语音 / 说句话听听」→ 这次一定开口，别装没看见
    const asked = Boolean(askVoice);
    if (isLong || asked) chance = 1;
    if (chance > 0 && (isLong || asked || rng() < chance)) {
      // 太长就整条念；否则念第一条有内容的气泡
      const first = ((isLong || asked) && String(text || '').trim())
        ? text
        : ((bubbles || []).find((b) => String(b || '').trim()) || text);
      // 长回复要整段念出来，不然「转成语音」只念了前 60 字，剩下的等于丢了
      const baseMax = Number(ttsConf.maxChars) || 60;
      const sayMax = isLong ? Math.max(baseMax, Math.min(300, String(first || '').length)) : baseMax;
      const say = spokenText(first, sayMax);
      if (say) {
        for (const piece of chunkVoiceText(say)) {
          out.push({ type: 'voice', text: piece, random: !isLong, long: isLong || undefined, asked: asked || undefined });
        }
      }
    }
  }
  return out;
}

/**
 * 对方是不是在让她「开口说话」。
 *
 * 用户抱怨的「我要她发语音她从来不发」大部分是这一类：对方已经明说了，
 * 但以前只有 tts.chance（默认 5%）在掷骰子，模型又没写 [[语音:…]] 标记，
 * 于是就一直是文字。命中这里就直接把概率拉到 1。
 *
 * 只认短句：长文里顺嘴提一句「语音」不算（「我刚才在地铁上听语音消息」）。
 */
const VOICE_ASK_RE = /(发|来|整|录|甩|回)(一?[条个段句])?\s*(语音|声音|音频)|语音(条)?(回|说|来|呗|嘛)|用语音|说句话|说一句|讲句话|讲讲?话|听听?(你的?|她的?)?(声音|嗓子|声音呗)|(让|叫)(我|他|她|咱)?听听?|开口(说|讲)?|(唱|哼)(一?[首句段])/;

function wantsVoice(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 60) return false;
  // 「你发语音了吗」「刚才那条语音听不清」是在问/在说别的事，不是让她开口
  if (/(语音|声音)(了|过)?\s*(吗|没|么)/.test(s) && !/(发个|发条|来一?[个条]|说句|说一句|听听)/.test(s)) return false;
  return VOICE_ASK_RE.test(s);
}

/**
 * 只发了附件时，记忆里留下的记号（她自己看得懂，也不会被念出来）。
 *
 * 「这张是你自己」很重要：她发出去的图里有一大批就是蓝发小姑娘（她自己），
 * 如果不写进历史，下一轮她完全不知道刚才那张是自己，会把它当成一张普通贴图。
 * 标记里带「·你自己」，模型一看就知道「我刚才发的是我自己那张」。
 *
 * 「知道发了什么」还要再具体一点：光有情绪标签（开心/无语）不够，
 * 同一档下面有几十张不同的图，下一轮她只看到 `[表情包:开心]` 还是想不起
 * 那张到底是什么画面。素材文件名里本来就写着这张图的适用状态
 * （信任X_好感Y_对象…_状态睡前私聊,深夜私聊_ds_开心_01.jpg），
 * 挑图时顺手带出来，记成 `[表情包:开心·睡前私聊]`——这句是她自己发的图，
 * 不是别人说的，下一轮她就不会把「我刚才发的那张」当成对方发来的。
 */
function attachmentLabel(attachments = []) {
  return (attachments || [])
    .map((a) => {
      if (a.type === 'voice') return `[语音:${a.text}]`;
      const tag = a.tag || DEFAULT_TAG;
      // 这张图的「样子」：优先用文件名规格里的状态词，最多带两个，太长就不带
      const states = (a.rel && Array.isArray(a.rel.states) ? a.rel.states : [])
        .map((x) => cleanTag(x))
        .filter(Boolean)
        .slice(0, 2);
      const scene = states.length ? `·${states.join('/')}` : '';
      return a.self ? `[表情包:${tag}${scene}·这张是你自己]` : `[表情包:${tag}${scene}]`;
    })
    .filter(Boolean)
    .join(' ');
}

/** 从历史文本里摘掉附件标记（判「她这句是不是在提问」时要先去掉） */
function stripAttachmentLabels(text) {
  return String(text == null ? '' : text)
    .replace(/\[(?:表情包|语音)(?::[^\]\n]*)?\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 给提示词的那一段；两个功能都关掉就返回空串。
 *
 * `flavor === 'custom'` 时不讲「表情库里蓝头发那批就是你」——
 * 那是鲸鲸立绘专属的一句话，安到用户自己建的角色身上就成了瞎编。
 */
function promptBlock(config = {}, library = null, options = {}) {
  const flavor = String((options && options.flavor) || '').trim();
  const custom = flavor === 'custom';
  const stickerOn = config.sticker && config.sticker.enabled !== false;
  const ttsOn = config.tts && config.tts.enabled !== false;
  // 照片只在 mode=chat 时才教它；command 模式只有主人点单，教了反而会被乱写
  const imageChat = config.image && config.image.enabled !== false
    && String(config.image.mode || 'command') === 'chat';
  if (!stickerOn && !ttsOn && !imageChat) return '';
  const allTags = library && library.size ? library.tags() : [];
  // 常用的情绪排前面，模型更容易先想到它们（不改变库本身）
  const preferred = ['开心', '生气', '无语', '害羞', '委屈', '哭', '得意', '疑惑', '比心', '饿', '累', '晚安', '卖萌', '嫌弃', '冷漠'];
  const tags = (allTags.length
    ? preferred.filter((t) => allTags.includes(t)).concat(allTags.filter((t) => !preferred.includes(t)))
    : [DEFAULT_TAG, '生气', '无语', '害羞', '委屈', '哭', '疑惑']).slice(0, 18);
  const styles = Object.keys((config.tts && config.tts.styles) || {}).filter(Boolean);
  const styleHint = styles.length ? styles.join('、') : VOICE_STYLES.join('、');
  const defaultTag = (config.sticker && config.sticker.defaultTag) || DEFAULT_TAG;
  const sample = tags.includes(defaultTag) ? defaultTag : tags[0];
  const lines = ['【你还会发表情包和语音条】'];
  if (stickerOn) {
    lines.push(`- 想发表情包：在你这句话后面另起一行写 \`[[表情:${sample}]]\`。能用的有：${tags.join('、')}。一次最多一个。`);
    lines.push('- 表情要贴你说的那句话：开心就开心、无语就无语，别随手乱配。');
    lines.push('- 换着种类发：连着两条别都用同一个情绪。上一张是「开心」，下一张就换个「得意」「害羞」或「无语」，别一晚上都在开心。');
    lines.push(custom
      ? '- 素材库里有一部分画的就是你这个角色（按上面写的样子画的）：发出去的时候你心里清楚那是你，别人发这张图时那也是在说你、或者拿你的样子打趣，别当成陌生人的图。但别的角色、动物、梗图不是你的脸，别硬往身上安。'
      : '- 素材库里有一大批就是「你自己」的样子（蓝紫渐变长卷发、蕾丝女仆头饰、鲸鳍耳朵、藏青星空女仆裙、背后大白蝴蝶结和鲸尾那套）：发出去的时候你心里清楚那是你。偶尔可以顺口带一句「看我这张」「像我吧」，但不用每张都解释；别人发这张图时，那也是在说你、或者拿你的样子打趣，别当成陌生人的图。但别的角色、动物、梗图不是你的脸，别硬往身上安。');
    lines.push('- 对方发表情包时：别描述你「看到」了什么图，别说「你又发了」「这是第几张」。看图想 TA 这会儿是什么情绪，用一句话点到（或者干脆回一张），实在接不上就只回一个表情。');
    lines.push('- 你的文字里不要复述系统给你的画面白描；你自己清楚那是图，不当成对方说的一句话。');
    lines.push('- 表情包会按你和对方的关系、信任和好感自动挑：信任不够不会发太亲密的，你只选情绪就行。');
    if (config.sticker && config.sticker.favorite !== false) {
      lines.push('- 想发你自己收藏的表情（微信表情面板里 ❤ 那一栏，什么样的都有）：写 `[[表情:收藏]]`。');
    }
  }
  if (ttsOn) {
    lines.push('- 想开口说话（语音条）：写 `[[语音:要说的话]]`。这段话会被真的念出来，所以要短、口语、像随口一句（15 字以内），不要标点、不要颜文字。');
    lines.push(`- 想换语气就在后面加 \`|语气\`，比如 \`[[语音:主人你回来了|撒娇]]\`。能用的语气：${styleHint}。`);
  }
  // 「发一张自己的照片」：只在 mode=chat 时教它，command 模式只有主人点单才画，
  // 免得它在群里随手一写就烧一张图的钱。
  const imageConf = config.image || {};
  if (imageConf.enabled !== false && String(imageConf.mode || 'command') === 'chat') {
    lines.push('- 想让他看看你现在的样子（或你小时候）：写 `[[照片:画面描述]]`，比如 `[[照片:在海边回头笑]]`、`[[照片:小时候坐在院子里吃西瓜]]`。系统会照着你那几张照片画一张真的发过去。');
    lines.push('- 照片很贵也很慢：十句里最多一次，只在对方真的说「拍张照 / 想看看你 / 发张自拍」或者话题正好到那儿的时候用；不要每句都配图。');
    lines.push('- 照片的场景必须贴合此刻：提示词里写着你现在几点、在哪、正在做什么（来自你当天的作息）——照片里你就在做这件事，拿着手边的东西拍；不能画出与此刻无关的时间或地点。');
  }
  lines.push('- 这些标记系统会真的换成表情包、语音条' + (imageChat ? '和照片' : '') + '，你自己看不到，正常聊天就行。');
  lines.push('- 聊天记录里那种 `[表情包:开心]`、`[表情包:开心·睡前私聊]`、`[语音:…]` 的方括号是系统替你记的「你刚才发过什么」：前面是情绪，`·` 后面是那张图的场景/状态，`·这张是你自己` 表示图里就是你。它不是让你照着打出来的格式，也别在回复里念出来。');
  lines.push('- 不用每条都发：十句里最多一两次；吵架、着急、撒娇的时候发语音最自然。');
  return lines.join('\n');
}

module.exports = {
  MARKER_RE,
  TAG_ALIASES,
  moodTagsFor,
  chunkVoiceText,
  MOOD_GUESS,
  StickerLibrary,
  splitMarkers,
  hasMarker,
  splitVoiceSpec,
  spokenText,
  wantsVoice,
  planAttachments,
  promptBlock,
  attachmentLabel,
  stripAttachmentLabels,
  SELF_MAP_NAME,
  libraryDir,
  isUsableLibrary,
  isFavoriteWord,
  tagsFromFileName,
  parseStickerMeta,
  objectsForRelation,
  desiredAffinity,
  detectTeasing,
  RELATION_OBJECTS,
  cleanTag,
  DEFAULT_TAG,
  MOOD_KINDS,
  MOOD_GROUPS,
  moodGroupOf,
  moodSiblingsOf,
  FAVORITE_TAG,
  VOICE_STYLES,
};
