'use strict';
// 3.32.0：乱码（字符接龙）检测 + 温度安全线
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { garbleScore, looksGarbled, stripMarkers } = require(path.join(ROOT, 'src/garble'));

test('干净的正常回复不能误判', () => {
  const clean = [
    '好，慢点吃，别烫着',
    '那就早点睡吧，我陪你说会儿话',
    '诶，这是想说刚才那张是烂片、不能跟真人比的吧？',
    '（叹口气，小声）主人，你这复读得我快跟着犯困了',
    '行行行，你说什么都对（翻个白眼）',
    '累就歇着呗，我又不会跑',
    '我才不困呢，你先睡',
    '哈哈哈哈你这什么表情包啊',
    '主人，第一件事我得说了：我看不到你上传的谱子诶，这边没有收到图片文件。所以现在没法按你说的第一步做正式的识谱确认（那就是瞎编，违命）。你要不再发一遍图片？',
    '耳边挂着半句「还会说话」又要让我背这口“仙乐”名，笑不活，哈哈哈一响饭都快从鼻子里笑出来了qwq 不是小仙，我这边就是个吃冷饭的人。',
  ];
  for (const c of clean) {
    const g = garbleScore(c);
    assert.equal(g.bad, false, `误判了：「${c.slice(0, 30)}」 → ${g.reasons.join(',')}`);
  }
});

test('井号是最强的硬信号（正常聊天不会出现）', () => {
  const bad = '不是让你撑的——快去坐下#顺题顺手接一段不算甩性子绕。[无语吐完]…也没算 #里敲也一顿';
  const g = garbleScore(bad);
  assert.equal(g.bad, true);
  assert.ok(g.reasons.includes('井号'));
});

test('角色标签泄漏要抓到（模型把自己的输入结构吐出来）', () => {
  for (const t of ['累还硬撑，快去找个地方坐下 user真的累了 好，不逼你说话了', 'assistant: 好的主人', 'human：我困了']) {
    const g = garbleScore(t);
    assert.equal(g.bad, true, `漏了：${t}`);
    assert.ok(g.reasons.includes('角色标签泄漏'));
  }
});

test('括号不配对算软信号（自己不够判，会累计）', () => {
  // 单独一个没闭合的括号不判乱码 —— 实测真实数据里 2.5% 的回复有这种手滑
  //（比如 `拍张照(((`），那是正常表达不是跑飞。
  const soft = garbleScore('（不接茬了就静静待在你旁边嗯');
  assert.equal(soft.bad, false, '单个括号不配对不该单独判乱码');
  assert.ok(soft.reasons.includes('括号不配对'), '但要记在理由里');
  assert.ok(soft.score >= 2, '分要加上去，和其他信号叠起来才判');
  // 括号 + 双竖线一起出现 → 判
  const both = garbleScore('（不接茬了 || 就静静待在你旁边嗯');
  assert.equal(both.bad, true);
});

test('双竖线分隔要抓到（模型把多气泡分隔符当正文吐出来）', () => {
  // 实测 357 条真实聊天记录里正常回复从没出现过 ||，跑飞样本里几乎条条都有
  const g = garbleScore('（不接茬了 || 就静静待在你旁边）嗯');
  assert.equal(g.bad, true);
  assert.ok(g.reasons.includes('双竖线分隔'));
});

test('整段自我重复要抓到', () => {
  const line = '唉这状态啊不再瞎抹卡音';
  const g = garbleScore('前情提要…' + line + '。中间隔了一大段别的话来凑长度凑够六十个字以上才行吧真的' + line + '。');
  assert.equal(g.bad, true);
  assert.ok(g.reasons.includes('整段重复'));
});

test('表情包/语音标记不能干扰判断（它们自带冒号和括号）', () => {
  const withMarker = '好，我知道了 [表情包:开心·撒娇求关注/装可爱·这张是你自己] [语音:好，我知道了]';
  const g = garbleScore(withMarker);
  assert.equal(g.bad, false, `标记被当成乱码了：${g.reasons.join(',')}`);
  // 剥离效果
  const stripped = stripMarkers(withMarker);
  assert.ok(!/表情包/.test(stripped));
  assert.ok(/好，我知道了/.test(stripped));
});

test('没闭合的标记尾巴也要剥掉', () => {
  const t = '乖一点的疲惫我收下 [表情包:小声吐…(低避别的闪掉';
  assert.ok(!/表情包/.test(stripMarkers(t)));
});

test('跑飞的长回复要在真实样本上被抓到', () => {
  const real = [
    '好，乖一点的疲惫我收下 || 坐会儿抬头点吧腰眼还在硬——水伸完臂到屋待顶床那才算松了不是扶一段蹲硬踩下来不弯腰酸没撑破这个字能这样就好和我说 || 要是这会光就是剩下整个闭睁开皮顶不过去哦这话：直接顺着移会儿床 || 眯会闭几句有我搁一边不拉腿没嚷你这会不夺床让也没软憋成那一句才瞎扣，可能太，兜那',
    '好好，知道你累得掉字了我也不再接着劝人，想瘫你现在脑袋该已经陷枕圈那跟猫钻进暖垛子了、那就一句都不问全从，卸完就是还睡着呗 || 哈口早点歪完歇过去剩下便答早晚这段着过照这桩声气发缓合你要能歪我就闷着陪伴：“先乱回头真晚再收起废吧明照轻接那挂着”好不巧让下告一截收就这里 || #要不我又没声续缠到底',
  ];
  for (const r of real) {
    const g = garbleScore(r);
    assert.equal(g.bad, true, `漏了：${r.slice(0, 40)}`);
  }
});

test('短回复宁可漏判也不误判（样本太小，统计不可靠）', () => {
  // 20 个汉字以下不算生僻字密度：短句偶然用几个非常用字很正常
  const short = '乖惫蹲踩撑的椅子上歇会儿';
  assert.equal(garbleScore(short).bad, false);
});

test('looksGarbled 是布尔快捷方式', () => {
  assert.equal(looksGarbled('好，慢点吃'), false);
  assert.equal(looksGarbled('哈哈哈哈 #乱七八糟 #一堆井号'), true);
});

// —— 温度安全线 ——
test('safeTemperature 把超过安全线的温度钳回来', () => {
  const { DeepSeekClient } = require(path.join(ROOT, 'src/llm'));
  const cfg = require(path.join(ROOT, 'src/config')).loadConfig();
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const llm = new DeepSeekClient({ config: cfg, logger });

  llm.temperature = 1.4;
  assert.equal(llm.safeTemperature(), 1.2, '1.4 必须被钳到 1.2');
  llm.temperature = 1.15;
  assert.equal(llm.safeTemperature(), 1.15, '安全线内的温度不许动');
  llm.temperature = 0.8;
  assert.equal(llm.safeTemperature(), 0.8);
  llm.temperature = 2;
  assert.equal(llm.safeTemperature(), 1.2);
});

test('safeTemperature 在 chat.temperatureCeiling=0 时可以关掉钳制', () => {
  const { DeepSeekClient } = require(path.join(ROOT, 'src/llm'));
  const cfg = require(path.join(ROOT, 'src/config')).loadConfig();
  cfg.chat = { ...cfg.chat, temperatureCeiling: 0 };
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const llm = new DeepSeekClient({ config: cfg, logger });
  llm.temperature = 1.4;
  assert.equal(llm.safeTemperature(), 1.4);
});

test('buildPayload 里用的是钳制后的温度', () => {
  const { DeepSeekClient } = require(path.join(ROOT, 'src/llm'));
  const cfg = require(path.join(ROOT, 'src/config')).loadConfig();
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const llm = new DeepSeekClient({ config: cfg, logger });
  llm.temperature = 1.4;
  const payload = llm.buildPayload({ system: 'hi', turns: [{ role: 'user', content: '你好' }] });
  assert.equal(payload.temperature, 1.2, '发出去的 payload 必须是钳过的温度');
  // 显式传温度时仍以调用方为准（排作息那些走低温度的调用不能被抬上去）
  const p2 = llm.buildPayload({ system: 'hi', turns: [{ role: 'user', content: '你好' }], temperature: 0.6 });
  assert.equal(p2.temperature, 0.6);
});

test('config 里有 temperatureCeiling 和 garbleRetry 两个开关', () => {
  const cfg = require(path.join(ROOT, 'src/config')).loadConfig();
  assert.equal(typeof cfg.chat.temperatureCeiling, 'number');
  assert.equal(cfg.chat.temperatureCeiling, 1.2);
  assert.equal(cfg.chat.garbleRetry, true);
});
