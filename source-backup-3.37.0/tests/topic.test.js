'use strict';

/**
 * 群话题归纳：把最近这段群聊「在聊什么」压成一小段提示词，让模型不用自己从
 * 150 条事件流水里猜主线。
 *
 * 用户诉求原话（2026-11-10）：「优化群发消息的发送、接收速度和理解力，
 * 主要问题在于无法及时跟上微信群的话题点」。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const topic = require('../src/topic');

function line(text, extra = {}) {
  return { role: 'user', text, ts: 0, ...extra };
}

function at(text, minutes, base) {
  return line(text, { ts: base + minutes * 60000 });
}

const BASE = Date.UTC(2026, 10, 10, 14, 0, 0);

test('抽出主线关键词：多人反复提到的词排在前面', () => {
  const history = [
    at('我打的是25磅，后来换27磅了', 0, BASE),
    at('27磅我打着还行', 1, BASE),
    at('川崎那款碳素的球拍不错', 2, BASE),
    at('碳素拍是好，就是贵', 3, BASE),
    at('27磅还容易断线', 4, BASE),
  ];
  const t = topic.summarize(history);
  assert.ok(t.keywords.length > 0, '应该有主线关键词');
  assert.ok(
    t.keywords.some((k) => k.includes('磅')),
    `关键词里应该出现磅数，实际：${JSON.stringify(t.keywords)}`,
  );
  assert.ok(
    t.keywords.some((k) => k.includes('碳素') || k.includes('球拍')),
    `关键词里应该出现球拍/碳素，实际：${JSON.stringify(t.keywords)}`,
  );
});

test('不算机器人自己的话，否则主线会被她的口头禅带偏', () => {
  const history = [
    at('这话在理', 0, BASE),
    { role: 'assistant', text: '这话在理，那还纠结个啥', ts: BASE + 30000 },
    { role: 'assistant', text: '这话在理，那还纠结个啥', ts: BASE + 60000 },
    at('碳素拍好贵', 2, BASE),
  ];
  const t = topic.summarize(history);
  const joined = t.keywords.join('|');
  assert.ok(!joined.includes('纠结'), `不该把机器人自己的话算进来：${joined}`);
});

test('断代：隔了 2 小时的老话题不参与归纳', () => {
  const history = [
    at('昨天说的那个显卡型号是 4090', 0, BASE),
    at('4090 太贵了买不起', 1, BASE),
    at('今天中午吃什么', 200, BASE),
    at('要不吃面', 201, BASE),
  ];
  const t = topic.summarize(history, { gapMinutes: 30 });
  const joined = t.keywords.join('|');
  assert.ok(!joined.includes('4090'), `老话题不该混进来：${joined}`);
  assert.ok(t.count >= 1 && t.count <= 3, `只应覆盖最近这段，实际条数 ${t.count}`);
});

test('数字归属：两个人的数字分开记，不能弄混', () => {
  const history = [
    { role: 'user', name: '阿螈', senderName: '阿螈', uid: 'a', text: '我打的是25磅', ts: BASE },
    { role: 'user', name: '老王', senderName: '老王', uid: 'b', text: '我27磅', ts: BASE + 60000 },
    { role: 'user', name: '阿螈', senderName: '阿螈', uid: 'a', text: '25磅挺舒服', ts: BASE + 120000 },
  ];
  const t = topic.summarize(history);
  const block = topic.toPromptBlock(t);
  assert.ok(block.includes('25磅'), `应该出现 25磅：${block}`);
  assert.ok(block.includes('27磅'), `应该出现 27磅：${block}`);
  assert.ok(/谁说了什么数字|归属/.test(block), `应提示数字归属：${block}`);
  assert.ok(block.includes('阿螈') && block.includes('老王'), '应分别点出两个人');
});

test('提示词块带"不是让你复述"的约束，避免她照着念', () => {
  const t = topic.summarize([at('球拍碳素的比较好', 0, BASE), at('碳素拍贵', 1, BASE)]);
  const block = topic.toPromptBlock(t);
  assert.ok(block.includes('【这段群聊现在在聊什么】'), block);
  assert.ok(/不是让你复述|别翻来覆去问/.test(block), block);
});

test('消息太少/太散时不出块，别硬塞主题', () => {
  assert.equal(topic.toPromptBlock(topic.summarize([at('在吗', 0, BASE)])), '');
  assert.equal(topic.toPromptBlock(topic.summarize([])), '');
  assert.equal(topic.toPromptBlock(null), '');
});

test('关键词不吞无意义片段（虚词开头结尾的 n-gram 要剔掉）', () => {
  const history = [
    at('我最近在看尤尼克斯那款', 0, BASE),
    at('川崎那款碳素的也还行', 1, BASE),
  ];
  const t = topic.summarize(history);
  for (const kw of t.keywords) {
    assert.ok(kw.length >= 2 && kw.length <= 6, `关键词长度异常：${kw}`);
    assert.ok(!/^(的|了|我|你|在|是|那|也|和|就|都)/.test(kw), `关键词不该以虚词开头：${kw}`);
  }
});

test('同一条消息里重复的词只算一次，刷屏带不偏主线', () => {
  const history = [
    at('球拍球拍球拍球拍球拍球拍', 0, BASE),
    at('碳素拍确实轻', 1, BASE),
    at('碳素拍好看', 2, BASE),
  ];
  const t = topic.summarize(history);
  assert.ok(t.keywords.some((k) => k.includes('碳素')), JSON.stringify(t.keywords));
});

test('碎片化群聊抽不到关键词时，仍要给出「谁在问什么」和原话，而不是整块空掉', () => {
  // 真实群聊长这样：全是碎片，没有任何词重复两次以上
  const history = [
    { role: 'user', name: 'L.', text: '好久没打了', ts: BASE },
    { role: 'user', name: 'L.', text: '25', ts: BASE + 60000 },
    { role: 'user', name: 'Deepseek', text: '24', ts: BASE + 120000 },
    { role: 'user', name: 'Deepseek', text: '击球手感呢', ts: BASE + 180000 },
    { role: 'user', name: 'Rttttttttte', text: '10', ts: BASE + 240000 },
  ];
  const t = topic.summarize(history);
  const block = topic.toPromptBlock(t);
  assert.notEqual(block, '', '抽不到关键词不等于没有信息可给');
  assert.ok(block.includes('【这段群聊现在在聊什么】'), block);
  assert.ok(block.includes('击球手感呢'), `关键提问要留下：${block}`);
  assert.ok(block.includes('好久没打了'), `有内容的原话要留下：${block}`);
  assert.ok(t.asks.length >= 1, JSON.stringify(t.asks));
});

test('一句话一个字的应答不进关键原话，那是噪声', () => {
  const history = [
    { role: 'user', name: '甲', text: '。', ts: BASE },
    { role: 'user', name: '乙', text: '额', ts: BASE + 30000 },
    { role: 'user', name: '丙', text: '哈哈', ts: BASE + 60000 },
    { role: 'user', name: '丁', text: '这把拍子碳素的', ts: BASE + 90000 },
    { role: 'user', name: '戊', text: '打起来还行吧', ts: BASE + 120000 },
  ];
  const t = topic.summarize(history);
  const joined = t.quotes.map((q) => q.text).join('|');
  assert.ok(!/(^|\|)。(\||$)/.test(joined), `纯标点不该当成原话：${joined}`);
  assert.ok(!joined.includes('额'), `一个字的应答不该当原话：${joined}`);
});

test('带「呢」的陈述句不算提问', () => {
  const history = [
    { role: 'user', name: '甲', text: '我tm听歌呢', ts: BASE },
    { role: 'user', name: '乙', text: '压力AI吗？', ts: BASE + 60000 },
    { role: 'user', name: '丙', text: '这拍子碳素的好', ts: BASE + 120000 },
  ];
  const t = topic.summarize(history);
  assert.ok(!t.asks.some((a) => a.text.includes('听歌')), `陈述句不该进提问：${JSON.stringify(t.asks)}`);
  assert.ok(t.asks.some((a) => a.text.includes('压力AI')), `真提问要留下：${JSON.stringify(t.asks)}`);
});

test('脏昵称（wxid/wechatu:）不当作人名展示', () => {
  const history = [
    { role: 'user', name: 'wechatu:<已脱敏-wxid>', text: '压力AI吗？', ts: BASE },
    { role: 'user', name: 'wxid_qxpn0ddebkmf22', text: '这个拍子不错', ts: BASE + 60000 },
  ];
  const t = topic.summarize(history);
  const block = topic.toPromptBlock(t);
  assert.ok(!/wxid|wechatu/.test(block), `不该把内部 ID 写进提示词：${block}`);
  assert.ok(block.includes('群友'), block);
});

test('链接里的数字不算「谁说了什么数字」', () => {
  const history = [
    { role: 'user', name: '甲', text: '分享了一个链接：YONEX空拍 https://item.jd.com/product/10157181177064.html', ts: BASE },
    { role: 'user', name: '乙', text: '这把25磅', ts: BASE + 60000 },
  ];
  const t = topic.summarize(history);
  const values = (t.numbers || []).map((n) => n.value).join('|');
  assert.ok(!/10157|1177|7064/.test(values), `链接里的数字不该混进来：${values}`);
  assert.ok(values.includes('25磅'), `真实报数要留下：${values}`);
});

test('同一个人复读同一句，不会把这句话顶成主线', () => {
  const history = [
    { role: 'user', name: '甲', text: '你不可以说乐', ts: BASE },
    { role: 'user', name: '甲', text: '你不可以说乐', ts: BASE + 5000 },
    { role: 'user', name: '乙', text: '说实话这拍子偏硬', ts: BASE + 60000 },
    { role: 'user', name: '丙', text: '硬一点好发力', ts: BASE + 120000 },
  ];
  const t = topic.summarize(history);
  const joined = t.keywords.join('|');
  assert.ok(!joined.includes('可以说乐'), `复读句不该成为主线：${joined}`);
});

test('笑声和语气词不当话题（不然主线会变成「呵呵」）', () => {
  const history = [
    { role: 'user', name: '甲', text: '呵呵', ts: BASE },
    { role: 'user', name: '乙', text: '呵呵', ts: BASE + 30000 },
    { role: 'user', name: '丙', text: '嘿嘿', ts: BASE + 60000 },
    { role: 'user', name: '丁', text: '行吧', ts: BASE + 90000 },
  ];
  const t = topic.summarize(history);
  const joined = t.keywords.join('|');
  for (const bad of ['呵呵', '嘿嘿', '行吧', '哈哈']) {
    assert.ok(!joined.includes(bad), `「${bad}」不该是话题：${joined}`);
  }
});

/* ------------------------------------------------------------------ */
/* 谁和谁在聊（replyPairs）                                            */
/* ------------------------------------------------------------------ */

test('引用回复算「谁在跟谁聊」，来回几次就能认出来', () => {
  const history = [
    { role: 'user', name: '阿螈', text: '这个球拍手感怎么样', ts: BASE },
    { role: 'user', name: '小满', text: '回复 阿螈的「这个球拍手感怎么样」：还行，就是有点重', ts: BASE + 20000 },
    { role: 'user', name: '阿螈', text: '重啊？那我换轻的', ts: BASE + 40000 },
    { role: 'user', name: '小满', text: '回复 阿螈的「重啊？那我换轻的」：轻的碳素那款', ts: BASE + 60000 },
  ];
  const t = topic.summarize(history);
  assert.equal(t.pairs.length, 1);
  const p = t.pairs[0];
  assert.deepEqual([p.a, p.b].sort(), ['小满', '阿螈'].sort());
  assert.ok(p.count >= 3, `来回次数应该按条记：${p.count}`);
  assert.equal(p.by, 'quote');
  const block = topic.toPromptBlock(t);
  assert.ok(/谁在跟谁聊/.test(block), block);
  assert.ok(/小满 ↔ 阿螈/.test(block), block);
  assert.ok(/别插到/.test(block), `只有一组时要指明主线：${block}`);
});

test('@某个人的消息也算在跟谁说话', () => {
  const history = [
    { role: 'user', name: '阿螈', text: '@小满 你明天来吗', ts: BASE },
    { role: 'user', name: '小满', text: '@阿螈 来啊', ts: BASE + 10000 },
    { role: 'user', name: '阿螈', text: '@小满 几点', ts: BASE + 20000 },
  ];
  const pairs = topic.replyPairs(history.map((m) => ({ ...m })));
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].by, 'at');
  assert.deepEqual([pairs[0].a, pairs[0].b].sort(), ['小满', '阿螈'].sort());
});

test('一人在群里自说自话不会配对成功', () => {
  const history = [
    { role: 'user', name: '阿螈', text: '今天好热啊', ts: BASE },
    { role: 'user', name: '阿螈', text: '热到化掉了', ts: BASE + 10000 },
    { role: 'user', name: '阿螈', text: '有人吗', ts: BASE + 20000 },
  ];
  const t = topic.summarize(history);
  assert.deepEqual(t.pairs, [], '只有一个人说话时不该凭空造出一对');
  assert.ok(!/谁在跟谁聊/.test(topic.toPromptBlock(t)));
});

test('脏昵称（wxid / wechatu:）不参与配对', () => {
  const history = [
    { role: 'user', name: 'wechatu:wxid_abc', text: '你吃了吗', ts: BASE },
    { role: 'user', name: '阿螈', text: '回复 wechatu:wxid_abc的「你吃了吗」：吃了', ts: BASE + 10000 },
    { role: 'user', name: '阿螈', text: '还行', ts: BASE + 20000 },
    { role: 'user', name: 'wxid_def', text: '回复 阿螈的「还行」：嗯', ts: BASE + 30000 },
  ];
  const t = topic.summarize(history);
  assert.deepEqual(t.pairs, []);
});

test('三组同时在聊时只报最热闹的那组，并提醒别把 A 的事安到 B 头上', () => {
  const rows = [
    ['甲', '乙'], ['丙', '丁'],
  ];
  const history = [];
  let ts = BASE;
  for (let round = 0; round < 3; round += 1) {
    for (const [a, b] of rows) {
      history.push({ role: 'user', name: a, text: `${a}问一句`, ts });
      ts += 10000;
      history.push({ role: 'user', name: b, text: `回复 ${a}的「${a}问一句」：回你`, ts });
      ts += 10000;
    }
    history.push({ role: 'user', name: '甲', text: '回复 乙的「回你」：接着说', ts });
    ts += 10000;
  }
  const t = topic.summarize(history);
  assert.ok(t.pairs.length >= 2, `应该认出多组：${JSON.stringify(t.pairs)}`);
  const block = topic.toPromptBlock(t);
  assert.ok(/同时在聊的有/.test(block), block);
  assert.ok(/别把 A 说的事安到 B 头上/.test(block), block);
});

test('引用回复的原话只留正文，不重复被引用的那句', () => {
  const history = [
    { role: 'user', name: '阿螈', text: '这个球拍手感怎么样，我最近想换一个', ts: BASE },
    { role: 'user', name: '小满', text: '回复 阿螈的「这个球拍手感怎么样，我最近想换一个」：球拍手感挺扎实的', ts: BASE + 20000 },
  ];
  const t = topic.summarize(history);
  const quote = (t.quotes || []).map((q) => q.text).join(' | ');
  assert.ok(quote.includes('球拍手感挺扎实的'), quote);
  assert.ok(!/回复 阿螈的/.test(quote), `关键原话不该带引用外壳：${quote}`);
});

