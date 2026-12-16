'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const repeat = require('../src/repeat');

test('纯标点识别：「。」「，」「。。。」都算，空串不算', () => {
  assert.equal(repeat.isPunctuationOnly('。'), true);
  assert.equal(repeat.isPunctuationOnly('，'), true);
  assert.equal(repeat.isPunctuationOnly('。。。'), true);
  assert.equal(repeat.isPunctuationOnly('？'), true);
  assert.equal(repeat.isPunctuationOnly('…'), true);
  assert.equal(repeat.isPunctuationOnly('、、、'), true);
  assert.equal(repeat.isPunctuationOnly(''), false, '空串走「只 @ 不说话」那条分支，不算纯标点');
  assert.equal(repeat.isPunctuationOnly('   '), false);
  assert.equal(repeat.isPunctuationOnly('你好'), false);
  assert.equal(repeat.isPunctuationOnly('好。'), false);
  assert.equal(repeat.isPunctuationOnly('123'), false);
});

test('比较用的归一化会去掉空白和标点：「在吗？」「在 吗」都等于「在吗」', () => {
  assert.equal(repeat.normalize('在吗？'), repeat.normalize('在吗'));
  assert.equal(repeat.normalize('在 吗'), repeat.normalize('在吗'));
  assert.equal(repeat.normalize('在吗。'), repeat.normalize('在吗'));
  assert.equal(repeat.normalize('Hello'), repeat.normalize('hello'), '大小写也算同一条');
});

test('配置缺省值：没写 repeat 段也能正常工作', () => {
  const c = repeat.normalizeRepeat({});
  assert.equal(c.enabled, true);
  assert.equal(c.sameTimes, 3);
  assert.equal(c.punctTimes, 3);
  assert.equal(c.windowMinutes, 15);
  assert.equal(c.quietMinutes, 10);
});

test('配置兜底：sameTimes 最小 2（设 1 等于谁都算刷屏）', () => {
  assert.equal(repeat.normalizeRepeat({ repeat: { sameTimes: 1 } }).sameTimes, 2);
  assert.equal(repeat.normalizeRepeat({ repeat: { sameTimes: 999 } }).sameTimes, 20);
  assert.equal(repeat.normalizeRepeat({ repeat: { sameTimes: 'abc' } }).sameTimes, 3);
});

test('一直发同一条：第三遍就不理了', () => {
  const now = 100000;
  const entries = [
    { text: '在吗', ts: now - 3000 },
    { text: '在吗', ts: now - 2000 },
    { text: '在吗', ts: now - 1000 },
  ];
  const r = repeat.checkSpam(entries, { nowMs: now, config: {} });
  assert.equal(r.spam, true);
  assert.equal(r.kind, 'same');
  assert.equal(r.streak, 3);
});

test('带标点的同一句也算重复：「在吗？」「在吗。」「在 吗」', () => {
  const now = 100000;
  const entries = [
    { text: '在吗？', ts: now - 3000 },
    { text: '在吗。', ts: now - 2000 },
    { text: '在 吗', ts: now - 1000 },
  ];
  assert.equal(repeat.checkSpam(entries, { nowMs: now, config: {} }).spam, true);
});

test('一直发纯标点：三遍「。」「，」就不理了', () => {
  const now = 100000;
  const entries = [
    { text: '。', ts: now - 3000 },
    { text: '，', ts: now - 2000 },
    { text: '。', ts: now - 1000 },
  ];
  const r = repeat.checkSpam(entries, { nowMs: now, config: {} });
  assert.equal(r.spam, true);
  assert.equal(r.kind, 'punct');
});

test('正常聊天不算刷屏：三句不同的话', () => {
  const now = 100000;
  const entries = [
    { text: '在吗', ts: now - 3000 },
    { text: '干吗呢', ts: now - 2000 },
    { text: '吃饭没', ts: now - 1000 },
  ];
  const r = repeat.checkSpam(entries, { nowMs: now, config: {} });
  assert.equal(r.spam, false);
  assert.equal(r.kind, '');
});

test('只有两条一样不算（默认要 3 条）', () => {
  const now = 100000;
  const entries = [
    { text: '在吗', ts: now - 2000 },
    { text: '在吗', ts: now - 1000 },
  ];
  assert.equal(repeat.checkSpam(entries, { nowMs: now, config: {} }).spam, false);
});

test('隔太久的不算：昨天发的「在吗」加今天的不构成刷屏', () => {
  const now = 1000000000;
  const entries = [
    { text: '在吗', ts: now - 24 * 3600 * 1000 },
    { text: '在吗', ts: now - 3000 },
    { text: '在吗', ts: now - 2000 },
  ];
  const r = repeat.checkSpam(entries, { nowMs: now, config: {} });
  assert.equal(r.spam, false, '超出时间窗的那条不算进连续次数');
});

test('后面插了一句别的话，连续就断了', () => {
  const now = 100000;
  const entries = [
    { text: '在吗', ts: now - 4000 },
    { text: '在吗', ts: now - 3000 },
    { text: '算了', ts: now - 2000 },
    { text: '在吗', ts: now - 1000 },
  ];
  assert.equal(repeat.checkSpam(entries, { nowMs: now, config: {} }).spam, false);
});

test('关掉开关就永远不算刷屏', () => {
  const now = 100000;
  const entries = [
    { text: '在吗', ts: now - 3000 },
    { text: '在吗', ts: now - 2000 },
    { text: '在吗', ts: now - 1000 },
  ];
  assert.equal(repeat.checkSpam(entries, { nowMs: now, config: { repeat: { enabled: false } } }).spam, false);
});

test('空列表不会报错', () => {
  assert.equal(repeat.checkSpam([], { nowMs: 1, config: {} }).spam, false);
  assert.equal(repeat.checkSpam(null, { nowMs: 1, config: {} }).spam, false);
});

test('可调：改成 5 条才判定，3 条就不算', () => {
  const now = 100000;
  const entries = [1, 2, 3].map((i) => ({ text: '在吗', ts: now - i * 1000 }));
  assert.equal(repeat.checkSpam(entries, { nowMs: now, config: {} }).spam, true);
  assert.equal(repeat.checkSpam(entries, { nowMs: now, config: { repeat: { sameTimes: 5 } } }).spam, false);
});

test('quietUntilOf：刷得越狠安静越久，最多三倍', () => {
  const now = 100000;
  assert.equal(repeat.quietUntilOf({ spam: false }, now), 0);
  assert.equal(repeat.quietUntilOf({ spam: true, streak: 3, quietMs: 600000 }, now), now + 600000);
  assert.equal(repeat.quietUntilOf({ spam: true, streak: 9, quietMs: 600000 }, now), now + 600000 * 3);
  assert.equal(repeat.quietUntilOf({ spam: true, streak: 30, quietMs: 600000 }, now), now + 600000 * 3, '最多三倍，不无限翻');
});

test('describe 说的是人话', () => {
  assert.match(repeat.describe({ spam: true, kind: 'same', streak: 4 }), /4 次同一条/);
  assert.match(repeat.describe({ spam: true, kind: 'punct', streak: 3 }), /3 次纯标点/);
  assert.match(repeat.describe({ spam: true, kind: 'burst', streak: 6 }), /6 条消息/);
  assert.equal(repeat.describe({ spam: false }), '');
});

test('标点 / emoji / 全角都不算区别：「在吗」「在吗。」「在吗😭」「在吗~」是同一条', () => {
  const variants = ['在吗', '在吗。', '在吗，', '在吗.', '在吗😭', '在 吗', '在吗～', '在吗！！'];
  const base = repeat.normalize('在吗');
  for (const v of variants) assert.equal(repeat.normalize(v), base, v);
  assert.equal(repeat.normalize('ＡＢＣ'), repeat.normalize('abc'), '全角字母折成半角');
  assert.equal(repeat.isPunctuationOnly('😭'), true, '纯表情和纯标点一样看待');
  assert.equal(repeat.isPunctuationOnly('😭😭😭'), true);
  assert.equal(repeat.isPunctuationOnly('你好😭'), false);
});

test('换了标点和表情照样算重复：三条「在吗」变体也拦', () => {
  const now = 200000;
  const entries = [
    { text: '在吗', ts: now - 3000 },
    { text: '在吗。', ts: now - 2000 },
    { text: '在吗😭', ts: now - 1000 },
  ];
  const r = repeat.checkSpam(entries, { nowMs: now, config: {} });
  assert.equal(r.spam, true);
  assert.equal(r.kind, 'same');
  assert.equal(r.streak, 3);
});

test('短时间连发一堆（内容完全不同）也算刷屏', () => {
  const now = 300000;
  // 12 条 / 60 秒：正常人说嗨了连发三四条短句不该被拦，一秒一条不停发才叫刷屏
  const entries = ['在吗', '今天好热', '你在干嘛', '吃了吗', '理我一下', '喂',
    '说话呀', '人呢', '我等你', '快点', '别装死', '最后一句'].map((text, i) => ({
    text,
    ts: now - (12 - i) * 4000,
  }));
  const r = repeat.checkSpam(entries, { nowMs: now, config: {} });
  assert.equal(r.spam, true);
  assert.equal(r.kind, 'burst');
  assert.equal(r.streak, 12);
});

test('正常人连发几句不算刷屏：6 条在 60 秒内也放行', () => {
  const now = 350000;
  const entries = ['在吗', '今天好热', '你在干嘛', '吃了吗', '理我一下', '喂'].map((text, i) => ({
    text,
    ts: now - (6 - i) * 5000,
  }));
  assert.equal(repeat.checkSpam(entries, { nowMs: now, config: {} }).spam, false, '6 条/分钟是话痨，不是刷屏');
});

test('聊得慢不算刷屏：6 条但摊在 10 分钟里', () => {
  const now = 400000;
  const entries = ['在吗', '今天好热', '你在干嘛', '吃了吗', '理我一下', '喂'].map((text, i) => ({
    text,
    ts: now - (6 - i) * 100000, // 每条隔 100 秒
  }));
  assert.equal(repeat.checkSpam(entries, { nowMs: now, config: {} }).spam, false);
  // 把统计窗口拉到 600 秒、阈值压到 6 条，同一批消息就成立
  assert.equal(
    repeat.checkSpam(entries, { nowMs: now, config: { repeat: { burstSeconds: 600, burstTimes: 6 } } }).spam,
    true,
  );
});
