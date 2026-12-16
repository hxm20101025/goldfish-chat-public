'use strict';

/**
 * 微信原生表情代码 → 人话。
 *
 * 微信里点「表情」发出去的消息，落到文本上是一串代码：`[流泪][恐惧][恐惧]`。
 * 以前这串东西原样进了提示词，模型看到的是一堆方括号，回出来就是
 * 「不要光发符」这种不着边际的话 —— 用户反馈的「理解力差」里这是很典型的一条。
 *
 * 这里把常见代码翻成情绪描述，未知代码也兜底成「（表情：xx）」，
 * 保证模型永远不会看到无法理解的裸括号。
 */

// 常见微信原生表情（覆盖日常会用到的绝大部分）
const NAMES = new Map(Object.entries({
  微笑: '微笑', 撇嘴: '撇嘴', 色: '色眯眯', 发呆: '发呆', 得意: '得意', 流泪: '哭了',
  害羞: '害羞', 闭嘴: '闭嘴', 睡: '睡着了', 大哭: '大哭', 尴尬: '尴尬', 发怒: '发怒',
  调皮: '调皮吐舌', 呲牙: '呲牙笑', 惊讶: '惊讶', 难过: '难过', 酷: '酷', 冷汗: '冒冷汗',
  抓狂: '抓狂', 吐: '吐了', 偷笑: '偷笑', 可爱: '可爱', 白眼: '翻白眼', 傲慢: '傲慢',
  饥饿: '饿了', 困: '困了', 惊恐: '惊恐', 流汗: '流汗', 憨笑: '憨笑', 奋斗: '奋斗',
  咒骂: '骂人', 疑问: '疑惑', 嘘: '嘘', 晕: '晕', 折磨: '折磨', 衰: '衰', 骷髅: '骷髅',
  敲打: '敲打', 再见: '再见', 擦汗: '擦汗', 抠鼻: '抠鼻', 鼓掌: '鼓掌', 糗大了: '糗大了',
  坏笑: '坏笑', 左哼哼: '左哼哼', 右哼哼: '右哼哼', 哈欠: '打哈欠', 鄙视: '鄙视',
  委屈: '委屈', 快哭了: '快哭了', 阴险: '阴险', 亲亲: '亲亲', 吓: '被吓到', 可怜: '可怜',
  菜刀: '菜刀', 西瓜: '西瓜', 啤酒: '啤酒', 篮球: '篮球', 乒乓: '乒乓球', 咖啡: '咖啡',
  饭: '吃饭', 猪头: '猪头', 玫瑰: '玫瑰', 凋谢: '花谢了', 示爱: '示爱', 爱心: '爱心',
  心碎: '心碎', 蛋糕: '蛋糕', 闪电: '闪电', 炸弹: '炸弹', 刀: '刀', 足球: '足球',
  瓢虫: '瓢虫', 便便: '大便', 月亮: '月亮', 太阳: '太阳', 礼物: '礼物', 拥抱: '拥抱',
  强: '点赞', 弱: '差评', 握手: '握手', 胜利: '胜利', 抱拳: '抱拳', 勾引: '勾引',
  拳头: '拳头', 差劲: '差劲', 爱你: '爱你', 不: '不行', OK: 'OK', 爱情: '爱情',
  飞吻: '飞吻', 跳跳: '跳跳', 发抖: '发抖', 怄火: '生气', 转圈: '转圈', 磕头: '磕头',
  回头: '回头', 跳绳: '跳绳', 挥手: '挥手', 激动: '激动', 街舞: '街舞', 献吻: '献吻',
  左太极: '打太极', 右太极: '打太极', 捂脸: '捂脸笑', 奸笑: '奸笑', 机智: '机智',
  皱眉: '皱眉', 耶: '耶', 吃瓜: '吃瓜', 加油: '加油', 汗: '出汗', 天啊: '天啊',
  惊呆: '惊呆', 无聊: '无聊', 爆筋: '青筋暴起', 嘿嘿: '嘿嘿', 不服: '不服',
  干杯: '干杯', 懵: '懵了', 打脸: '打脸', 我酸了: '酸了', 苦涩: '苦涩', 让我看看: '围观',
  叹气: '叹气', 吃糖: '吃糖', 烟花: '烟花', 红包: '红包', 爆竹: '爆竹', 福: '福',
  灯笼: '灯笼', 发: '发财', 元宝: '元宝', 钱包: '钱包', 牛: '牛', 鞭炮: '鞭炮',
  踩: '踩', 旺柴: '柴犬狗头', 看: '围观', 好的: '好的', 打call: '打call',
  裂开: '裂开', 翻白眼: '翻白眼', 无语: '无语', 旺财: '柴犬狗头', 微笑中: '微笑',
  // 微信里高频出现、但老版代码表漏掉的几个
  666: '在夸你厉害', 破涕为笑: '破涕为笑', 社会社会: '社会社会',
  你开心就好: '你开心就好', 让我缓缓: '让我缓缓',
}));

const CODE_RE = /\[([\u4e00-\u9fa5A-Za-z0-9]{1,6})\]/g;

/** 单个代码 → 描述；不认识的返回空串 */
function describeCode(name) {
  const key = String(name || '').trim();
  if (!key) return '';
  return NAMES.get(key) || '';
}

/** 这段文字里是不是只有表情代码（没有真正的内容词） */
function isOnlyEmojiCodes(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (!s.includes('[')) return false;
  // 至少得有一个「认识的表情」才算表情消息，否则 [1]、[某个格式标签] 会被误判
  let known = 0;
  s.replace(CODE_RE, (full, name) => {
    if (describeCode(name)) known += 1;
    return full;
  });
  if (!known) return false;
  const rest = s.replace(CODE_RE, '').replace(/[\s，,。.！!？?…~～、]+/g, '');
  return !rest;
}

/**
 * 把一串表情代码翻成人话。
 * @returns {string} 例如 `[流泪][恐惧]` → `（微信表情：哭了、惊恐）`
 */
function describeCodes(text) {
  const s = String(text || '');
  const hits = [];
  s.replace(CODE_RE, (full, name) => {
    const d = describeCode(name);
    // 未知代码也保留下来，至少让模型知道「这里是一个表情」而不是乱码
    hits.push(d || String(name));
    return full;
  });
  if (!hits.length) return '';
  const uniq = [];
  for (const h of hits) if (!uniq.includes(h)) uniq.push(h);
  return `（微信表情：${uniq.join('、')}）`;
}

/**
 * 替换文本里的表情代码：已知的换成情绪词，未知的标成「（表情：xx）」。
 * 整条只有表情时，返回一句完整的描述，而不是「（微信表情：…）（微信表情：…）」这种碎片。
 */
function expand(text) {
  const s = String(text || '');
  if (!s || !s.includes('[')) return s;
  if (isOnlyEmojiCodes(s)) return describeCodes(s);
  // 连续的已知表情合并成一处描述：「[玫瑰][爱心]」→「（微信表情：玫瑰、爱心）」
  // 而不是「（玫瑰）（爱心）」这种念起来磕磕巴巴的碎片。
  let out = '';
  let lastIndex = 0;
  const run = [];
  const flush = () => {
    if (!run.length) return;
    // 同一串里重复的表情只写一次：「[旺柴][旺柴]」→「柴犬狗头」
    const uniq = [];
    for (const d of run) if (!uniq.includes(d)) uniq.push(d);
    out += `（微信表情：${uniq.join('、')}）`;
    run.length = 0;
  };
  // 只把「认识的表情代码」当表情；不认识的（[1]、[某个格式标签]）原样留着
  CODE_RE.lastIndex = 0;
  let m;
  while ((m = CODE_RE.exec(s))) {
    const desc = describeCode(m[1]);
    if (!desc) continue;
    const between = s.slice(lastIndex, m.index);
    if (run.length) {
      // 跑着一串表情时，中间夹了真正的文字才断开；只隔空格/标点就并成一串
      if (between.replace(/[\s，,。.、~～]+/g, '')) {
        flush();
        out += between;
      }
    } else {
      out += between;
    }
    run.push(desc);
    lastIndex = m.index + m[0].length;
  }
  flush();
  out += s.slice(lastIndex);
  // 整段里一个认识的表情都没有 → 原样返回
  return out === s ? s : out;
}

module.exports = { expand, describeCodes, describeCode, isOnlyEmojiCodes, NAMES, CODE_RE };
