'use strict';

/**
 * 主动分享 / 主动推广（share）：她自己往外发内容——视频 / 表情 / 文案 / 关心。
 *
 * 这组测试盯住三件事：
 *   1. 配置规范化（缺省值、乱填兜底、kinds 过滤）
 *   2. 频率闸门 shareDue（时间窗 / 频率 / 每日上限 / 关掉）
 *   3. 好感度 / 信任值联动 sharePolicyFor（好感低不打扰、信任低只发中性）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const share = require('../src/share');
const { DEFAULT_CONFIG } = require('../src/config');

test('配置缺省值：没写 share 段也能正常工作', () => {
  const c = share.normalizeShare({});
  assert.equal(c.enabled, true);
  assert.equal(c.everyMinutes, 120);
  assert.equal(c.jitterMinutes, 20);
  assert.equal(c.maxPerDay, 8);
  assert.equal(c.quietAfterMinutes, 30);
  assert.deepEqual(c.kinds, ['video', 'sticker', 'text', 'care']);
  assert.deepEqual(c.sources, ['bilibili']);
  assert.deepEqual(c.windows, [], '没配时间窗时留空，由 shareDue 兜底成 09:00-23:00');
});

test('kinds 过滤：写错的分享形式直接丢掉，全写错就退回默认全开', () => {
  assert.deepEqual(share.normalizeShare({ share: { kinds: ['video', 'xxx', 'sticker'] } }).kinds, ['video', 'sticker']);
  assert.deepEqual(share.normalizeShare({ share: { kinds: ['乱写'] } }).kinds, ['video', 'sticker', 'text', 'care']);
  assert.deepEqual(share.normalizeShare({ share: { kinds: [] } }).kinds, ['video', 'sticker', 'text', 'care']);
});

test('乱填的值要能兜住', () => {
  const bad = share.normalizeShare({ share: { everyMinutes: -5, jitterMinutes: -1, maxPerDay: 'x', windows: ['乱写'] } });
  assert.equal(bad.everyMinutes, 120);
  assert.equal(bad.jitterMinutes, 20);
  assert.equal(bad.maxPerDay, 8);
  assert.deepEqual(bad.windows, [], '写错的时间段直接忽略，不炸');
});

test('分享形式：群里永远不挑「关心」，私聊照常能挑到', () => {
  const all = ['video', 'sticker', 'text', 'care'];
  // 群聊：把 rng 钉死在「最后一个」，如果 care 还在候选里就会被选中
  for (let i = 0; i < 40; i++) {
    assert.notEqual(share.pickKind(all, { group: true, rng: () => 0.999999 }), 'care', '群聊不该出现关心类');
  }
  const seen = new Set();
  for (let i = 0; i < 400; i++) seen.add(share.pickKind(all, { group: true }));
  assert.ok(!seen.has('care'), '群聊随机 400 次也不能出现 care');
  assert.ok(seen.size >= 2, '群聊还是要能发视频/表情/文案');
  // 私聊不受影响（四种都可能出现）
  const priv = new Set();
  for (let i = 0; i < 400; i++) priv.add(share.pickKind(all, { group: false }));
  assert.ok(priv.has('care'), '私聊应该保留关心类');
});

test('分享形式：只配了 care 又发群时退回文案，不至于没东西发', () => {
  assert.equal(share.pickKind(['care'], { group: true }), 'text');
  assert.equal(share.pickKind(['care'], { group: false }), 'care');
  assert.equal(share.pickKind([], { group: true }), 'text', '空候选也别返回 undefined');
  assert.ok(share.SHARE_KINDS.includes(share.pickKind(null, { group: false })), '候选全空也要落在合法形式里');
});

test('闸门：关掉 / 不在时间窗 / 刚发过 / 到点', () => {
  const now = new Date(2026, 0, 1, 10, 0, 0).getTime();
  const cfg = { share: { enabled: true, windows: ['00:00-24:00'], everyMinutes: 60, jitterMinutes: 0, maxPerDay: 3 } };

  assert.equal(share.shareDue({ share: { enabled: false } }, { now }).reason, 'disabled');
  assert.equal(share.shareDue({ share: { enabled: true, windows: ['14:00-18:00'] } }, { now }).reason, 'out_of_window');
  assert.equal(share.shareDue(cfg, { lastSentTs: now - 30 * 60000, now }).reason, 'too_soon');
  assert.equal(share.shareDue(cfg, { lastSentTs: now - 61 * 60000, now }).due, true);
  assert.equal(share.shareDue(cfg, { lastSentTs: 0, now }).due, true, '从没发过就立刻可以发');
  assert.equal(share.shareDue(cfg, { lastSentTs: now - 999 * 60000, sentToday: 3, now }).reason, 'daily_cap');
});

test('每日上限 0 = 不限', () => {
  const now = new Date(2026, 0, 1, 10, 0, 0).getTime();
  const cfg = { share: { enabled: true, windows: ['00:00-24:00'], everyMinutes: 60, jitterMinutes: 0, maxPerDay: 0 } };
  assert.equal(share.shareDue(cfg, { lastSentTs: now - 999 * 60000, sentToday: 99, now }).due, true);
});

test('好感度 / 信任值联动：好感低不打扰、信任低只发中性、好感高可以主动', () => {
  // 好感太低 → 不主动分享
  const cold = share.sharePolicyFor({ affinity: -60, trust: 0 });
  assert.equal(cold.should, false);
  assert.equal(cold.tone, 'cold');

  // 信任太低 → 只发中性
  const guarded = share.sharePolicyFor({ affinity: 0, trust: -50 });
  assert.equal(guarded.should, true);
  assert.equal(guarded.tone, 'neutral');

  // 好感高 → 可以主动多分享
  const warm = share.sharePolicyFor({ affinity: 70, trust: 50 });
  assert.equal(warm.should, true);
  assert.equal(warm.tone, 'warm');

  // 好感一般 → 正常分享
  const casual = share.sharePolicyFor({ affinity: 10, trust: 10 });
  assert.equal(casual.should, true);
  assert.equal(casual.tone, 'casual');

  // 没档案（null / 空）→ 按陌生/一般处理，正常分享
  const stranger = share.sharePolicyFor(null);
  assert.equal(stranger.should, true);
  assert.equal(stranger.tone, 'casual');
});

test('sharePolicyFor 带出好感度 / 信任值 / 亲疏描述，供内容生成微调用', () => {
  const warm = share.sharePolicyFor({ affinity: 80, trust: 75 });
  assert.equal(warm.affinity, 80);
  assert.equal(warm.trust, 75);
  assert.match(warm.closeness, /很亲近/);

  const distant = share.sharePolicyFor({ affinity: -30, trust: 0 });
  assert.match(distant.closeness, /疏远|点到为止/);

  // 关系好但还没交底 → 中间态，别一句「很亲近」带过
  const mid = share.sharePolicyFor({ affinity: 55, trust: 10 });
  assert.match(mid.closeness, /挺亲近/);
});

test('closenessOf：按好感度 + 信任值合成关系亲疏', () => {
  assert.match(share.closenessOf(80, 80), /很亲近/);
  assert.match(share.closenessOf(60, 40), /挺亲近/);
  assert.match(share.closenessOf(20, 0), /印象不错/);
  assert.match(share.closenessOf(0, 0), /关系一般/);
  assert.match(share.closenessOf(-25, 0), /疏远/);
  assert.match(share.closenessOf(-50, -50), /别套近乎/);
});

test('buildSharePrompt 会把好感度 / 信任值的关系写进提示词', () => {
  const { system } = share.buildSharePrompt({
    persona: { name: '鲸鲸' },
    kind: 'text',
    tone: 'warm',
    affinity: 80,
    trust: 75,
  });
  assert.match(system, /很亲近/, '要把关系亲疏写进提示词，让模型按关系拿捏语气');
  assert.match(system, /别越过关系瞎套近乎/, '要提示别越界');
});

test('台词与清理：模板不为空、模型输出去掉引号和多余行', () => {
  for (const kind of ['text', 'care']) {
    assert.ok(share.SHARE_TEMPLATES[kind].length >= 3, kind + ' 模板太少');
  }
  assert.equal(share.cleanShareText('“刚看到一个好玩的”\n多余的话'), '刚看到一个好玩的');
  assert.equal(share.cleanShareText('  \n  忙完了没，累不累~ '), '忙完了没，累不累');
});

test('默认配置里有 share 段，且带新的频率/形式字段', () => {
  assert.ok(DEFAULT_CONFIG.share, 'DEFAULT_CONFIG 缺 share');
  assert.ok(Array.isArray(DEFAULT_CONFIG.share.windows), 'share 缺 windows');
  assert.ok(Array.isArray(DEFAULT_CONFIG.share.kinds), 'share 缺 kinds');
  assert.ok(DEFAULT_CONFIG.share.maxPerDay >= 0, 'share 缺 maxPerDay');
  assert.ok(DEFAULT_CONFIG.share.quietAfterMinutes >= 0, 'share 缺 quietAfterMinutes');
});

test('桥接侧兜底：服务端还没重启时，关心类也不往群里发', () => {
  // 服务端已经把群聊的 care 过滤掉了，但重启有先后：桥接可能先更新。
  // 桥接自己再挡一道，避免旧服务端返回 kind=care 时直接发进群。
  const bridge = fs.readFileSync(path.join(__dirname, '..', 'examples', 'wechatauto_bridge.py'), 'utf8');
  const at = bridge.indexOf('def share_watch(');
  assert.ok(at > 0, '找不到 share_watch');
  const fn = bridge.slice(at, bridge.indexOf('\n    def care_watch(', at));
  assert.match(fn, /kind == "care" and str\(u\)\.endswith\("@chatroom"\)/, '要按群聊 + care 拦住');
  const guard = fn.indexOf('kind == "care" and str(u).endswith("@chatroom")');
  const send = fn.indexOf('send_text(text, name, u)');
  assert.ok(guard > 0 && send > guard, '拦截必须在发送之前');
});
