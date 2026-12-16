'use strict';

/**
 * 「聊得正起劲时对方突然不吭声」要早点追一句，而且语气不能变成催命。
 *
 * 以前的规则只有一个 12 分钟门槛：两个人几秒一条地聊着，对方慢了半拍
 * （比如去接个水、回个头的功夫），12 分钟没到就一次都不追，插话时机全错过。
 * 现在按最近几条的间隔判「热不热」，热聊的门槛压到 4 分钟。
 */

const test = require('node:test');
const assert = require('node:assert');

const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const followup = require(path.join(ROOT, 'src', 'followup'));
const { DEFAULT_CONFIG } = require(path.join(ROOT, 'src', 'config'));

const NOW = new Date(2026, 4, 1, 15, 0, 0).getTime();
const MIN = 60000;

/** 按给定间隔（分钟）造一串消息，最后一条是她问的 */
function chatWith(gaps, { lastIsMine = true } = {}) {
  const msgs = [];
  let at = NOW - gaps.reduce((a, b) => a + b, 0) * MIN;
  const roles = lastIsMine ? ['user', 'assistant'] : ['assistant', 'user'];
  gaps.forEach((gap, i) => {
    msgs.push({ role: roles[i % 2], text: i === gaps.length - 1 ? '你今晚吃啥了？' : `第 ${i} 句`, ts: at });
    at += gap * MIN;
  });
  // 最后一条固定成她问的，时间按最后一个 gap 落在 NOW 之前
  const last = msgs[msgs.length - 1];
  last.role = 'assistant';
  last.text = '你今晚吃啥了？';
  last.ts = NOW - (gaps[gaps.length - 1] || 5) * MIN;
  return msgs;
}

test('几秒一条地聊着 → 判成热聊', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const heat = followup.conversationHeat(chatWith([1, 1, 1, 1, 1]), cfg);
  assert.equal(heat.hot, true, JSON.stringify(heat));
  assert.ok(heat.avgGapMinutes <= 2, '平均间隔应该很小：' + heat.avgGapMinutes);
});

test('十几分钟才说一句 → 不算热聊', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const heat = followup.conversationHeat(chatWith([10, 12, 9, 15]), cfg);
  assert.equal(heat.hot, false, JSON.stringify(heat));
});

test('消息太少就别猜（列表不够三条一律不热）', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  assert.equal(followup.conversationHeat([], cfg).hot, false);
  assert.equal(followup.conversationHeat([{ role: 'assistant', text: '在吗', ts: NOW }], cfg).hot, false);
  assert.equal(followup.conversationHeat(chatWith([1]), cfg).hot, false);
});

test('热聊时 5 分钟没回就该追（旧逻辑要等 12 分钟）', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const out = followup.followupDue(cfg, { messages: chatWith([1, 1, 1, 1, 5]), now: NOW });
  assert.equal(out.due, true, JSON.stringify(out));
  assert.equal(out.hot, true, '要标出这是热聊中的追问');
  assert.equal(out.idleMinutesNeed, cfg.hotIdleMinutes);
});

test('冷聊时同样的 5 分钟还不追（人家本来就是这个频率）', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const out = followup.followupDue(cfg, { messages: chatWith([10, 12, 9, 5]), now: NOW });
  assert.equal(out.due, false, JSON.stringify(out));
  assert.equal(out.reason, 'too_soon');
  assert.equal(out.hot, false);
  assert.equal(out.idleMinutesNeed, cfg.idleMinutes);
});

test('热聊门槛和间隔阈值都能自己调', () => {
  const cfg = followup.normalizeFollowup({
    followup: { idleMinutes: 30, hotIdleMinutes: 2, hotGapMinutes: 5 },
  });
  assert.equal(cfg.hotIdleMinutes, 2);
  assert.equal(cfg.hotGapMinutes, 5);
  // 间隔 3 分钟，比 hotGap 5 小 → 仍算热
  const hot = followup.followupDue(cfg, { messages: chatWith([3, 3, 3, 3]), now: NOW });
  assert.equal(hot.hot, true, JSON.stringify(hot));
  assert.equal(hot.due, true, '2 分钟门槛过了就该追：' + JSON.stringify(hot));
});

test('乱填的数值要收回安全范围', () => {
  const bad = followup.normalizeFollowup({ followup: { hotIdleMinutes: -3, hotGapMinutes: 999 } });
  assert.ok(bad.hotIdleMinutes >= 1);
  assert.ok(bad.hotGapMinutes <= 60);
});

test('热聊时的追问提示词：语气别变客气，也不能变成「在吗」', () => {
  const { system } = followup.buildFollowupPrompt({
    persona: { name: '鲸鲸' },
    name: '阿螈',
    hour: 22,
    lastText: '你今晚吃啥了？',
    recent: ['鲸鲸：你今晚吃啥了？'],
    chain: 1,
    affinity: 70,
    trust: 60,
    hot: true,
  });
  assert.match(system, /几秒一条/, '要告诉模型这是热聊');
  assert.match(system, /慢了半拍/);
  assert.match(system, /在吗/);
});

test('冷聊时的追问提示词不该说自己在热聊', () => {
  const { system } = followup.buildFollowupPrompt({
    persona: { name: '鲸鲸' },
    name: '阿螈',
    hour: 22,
    lastText: '你今晚吃啥了？',
    recent: ['鲸鲸：你今晚吃啥了？'],
    chain: 1,
    affinity: 70,
    trust: 60,
    hot: false,
  });
  assert.doesNotMatch(system, /几秒一条/);
  assert.match(system, /现在隔了一会儿还没回/);
});

test('追问提示词带上「这会儿在干什么」，别编出对不上的事', () => {
  const { system } = followup.buildFollowupPrompt({
    persona: { name: '鲸鲸' },
    name: '阿螈',
    hour: 15,
    lastText: '你今晚吃啥了？',
    recent: [],
    chain: 1,
    hot: true,
    activity: '在赶稿，偶尔摸鱼',
  });
  assert.match(system, /在赶稿/);
  assert.match(system, /别说出跟这个对不上的事/);
});

test('没给 activity 时不该凭空多出一句', () => {
  const { system } = followup.buildFollowupPrompt({
    persona: { name: '鲸鲸' }, name: '阿螈', lastText: '在吗？', chain: 1,
  });
  assert.doesNotMatch(system, /别说出跟这个对不上的事/);
});

test('热聊会话会被排到更前面（谁先被追）', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const picked = followup.pickDue(cfg, [
    // 冷聊：静了 40 分钟
    { key: 'wechat:u:cold', chat: 'cold', messages: chatWith([10, 12, 14, 40]) },
    // 热聊：只静了 6 分钟
    { key: 'wechat:u:hot', chat: 'hot', messages: chatWith([1, 1, 1, 1, 6]) },
  ], { now: NOW });
  assert.equal(picked.length, 2, JSON.stringify(picked));
  assert.equal(picked[0].chat, 'hot', '热聊中的会话应该先追：' + JSON.stringify(picked.map((p) => [p.chat, p.hot])));
});
