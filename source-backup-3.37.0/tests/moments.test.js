const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const moments = require('../src/moments');

test('配置缺省值：没写 moments 段也能正常工作', () => {
  const c = moments.normalizeMoments({});
  assert.equal(c.enabled, false, '默认关着，不让人一升级就自己发朋友圈');
  assert.equal(c.everyMinutes, 240, '默认 4 小时最多一条');
  assert.equal(c.maxPerDay, 3);
  assert.equal(c.quietAfterMinutes, 30);
  assert.equal(c.useModel, true);
  assert.equal(c.maxChars, 120);
  assert.deepEqual(c.windows, [], '没配时间窗时留空，由 momentsDue 兜底成 09:00-23:00');
  assert.deepEqual(c.kinds, ['text', 'life', 'mood']);
});

test('配置容错：乱填的东西不该把整份配置带崩', () => {
  const c = moments.normalizeMoments({
    moments: {
      enabled: 'yes',
      everyMinutes: 'abc',
      maxPerDay: -5,
      windows: '09:00-12:00',
      kinds: ['text', '不认识的'],
      maxChars: 9999,
    },
  });
  assert.equal(c.enabled, true, '字符串 yes 当成开');
  assert.equal(c.everyMinutes, 240, '非法数字回默认值');
  assert.ok(c.maxPerDay >= 1);
  assert.equal(c.windows.length, 1, '字符串时间窗要能收');
  assert.equal(c.windows[0].raw, '09:00-12:00');
  assert.deepEqual(c.kinds, ['text'], '不认识的形式被丢掉');
  assert.ok(c.maxChars <= 500);
});

test('时间闸门：关着就永远不发', () => {
  const out = moments.momentsDue({ moments: { enabled: false } });
  assert.equal(out.due, false);
  assert.equal(out.reason, 'disabled');
});

test('时间闸门：不在时间窗里不发', () => {
  const now = new Date(2026, 10, 17, 3, 30, 0).getTime(); // 凌晨 3:30
  const out = moments.momentsDue(
    { moments: { enabled: true, windows: ['09:00-23:00'], everyMinutes: 0, maxPerDay: 3 } },
    { lastSentTs: 0, sentToday: 0, now },
  );
  assert.equal(out.due, false);
  assert.equal(out.reason, 'out_of_window');
});

test('时间闸门：到点且没超上限就该发', () => {
  const now = new Date(2026, 10, 17, 14, 0, 0).getTime();
  const out = moments.momentsDue(
    { moments: { enabled: true, windows: ['09:00-23:00'], everyMinutes: 0, maxPerDay: 3 } },
    { lastSentTs: now - 10 * 3600 * 1000, sentToday: 0, now },
  );
  assert.equal(out.due, true, JSON.stringify(out));
  assert.equal(out.reason, 'ok');
});

test('时间闸门：间隔太短不发（抖动只往后推，不会提前）', () => {
  const now = new Date(2026, 10, 17, 14, 0, 0).getTime();
  const out = moments.momentsDue(
    { moments: { enabled: true, windows: ['09:00-23:00'], everyMinutes: 240, jitterMinutes: 0, maxPerDay: 3 } },
    { lastSentTs: now - 60 * 1000, sentToday: 1, now },
  );
  assert.equal(out.due, false);
  assert.equal(out.reason, 'too_soon');
});

test('时间闸门：每日上限到了就不发', () => {
  const now = new Date(2026, 10, 17, 14, 0, 0).getTime();
  const out = moments.momentsDue(
    { moments: { enabled: true, windows: ['09:00-23:00'], everyMinutes: 0, maxPerDay: 1 } },
    { lastSentTs: 0, sentToday: 1, now },
  );
  assert.equal(out.due, false);
  assert.equal(out.reason, 'daily_cap');
});

test('文案模板：任何形式都有兜底，不会生成空串', () => {
  for (const k of moments.MOMENT_KINDS) {
    const t = moments.pickTemplate(k);
    assert.ok(t && t.length > 0, `${k} 的模板不能是空的`);
  }
  assert.ok(moments.pickTemplate('不认识的形式').length > 0, '不认识的形式也要有兜底');
});

test('文案清洗：去掉引号、说明前缀、压成一个话题', () => {
  assert.equal(moments.cleanMomentText('朋友圈文案：今天好困'), '今天好困');
  assert.equal(moments.cleanMomentText('「今天好困」'), '今天好困');
  assert.equal(moments.cleanMomentText('好的，下面是文案：'), '');
  assert.equal(moments.cleanMomentText(''), '');
  assert.equal(moments.cleanMomentText(null), '');
  const long = '啊'.repeat(400);
  assert.ok(moments.cleanMomentText(long, 120).length <= 120);
});

test('提示词：带了人设和时间', () => {
  const { system, user } = moments.buildMomentsPrompt({
    persona: { name: '鲸鲸', identity: '深海来的鲸鱼娘', tone: '温柔' },
    kind: 'life',
    life: '在教室上早读',
    now: new Date(2026, 10, 17, 9, 0, 0),
  });
  assert.ok(system.includes('朋友圈'));
  assert.ok(user.includes('在教室上早读'), '她这个点在干什么要喂给模型');
  assert.ok(user.length > 20);
});

test('每日状态：跨天清零计数，但不许把 lastTs 也清掉', () => {
  const day1 = new Date(2026, 10, 17, 14, 0, 0).getTime();
  const day2 = new Date(2026, 10, 18, 14, 0, 0).getTime();
  const st = moments.normalizeState({ day: moments.dayKeyOf(day1), count: 2, lastTs: day1 }, day1);
  assert.equal(st.count, 2);
  const next = moments.normalizeState(st, day2);
  assert.equal(next.count, 0, '换了一天重新数');
  assert.equal(next.lastTs, day1, 'lastTs 是绝对时间，跨天必须留着（否则每周一条会变成每天一条）');
});

test('跨天后的周更节奏：刚发过一天，第二天开窗也不该再发', () => {
  const sentAt = new Date(2026, 9, 20, 10, 0, 0).getTime(); // 10-20 10:00
  const nextMorning = new Date(2026, 9, 21, 9, 30, 0).getTime(); // 10-21 09:30
  const cfg = { moments: { enabled: true, freq: 'weekly', windows: ['09:00-23:00'] } };
  const state = moments.normalizeState(
    { day: moments.dayKeyOf(sentAt), count: 1, lastTs: sentAt },
    nextMorning
  );
  const due = moments.momentsDue(cfg, { lastSentTs: state.lastTs, sentToday: state.count, now: nextMorning });
  assert.equal(due.due, false, '每周一条：第二天不该又发');
  assert.equal(due.reason, 'too_soon');
  assert.equal(due.freqLabel, '每周一条');
});

test('每日状态：坏的存档不该崩', () => {
  const st = moments.normalizeState(null);
  assert.equal(st.count, 0);
  assert.equal(st.lastTs, 0);
  assert.equal(typeof st.day, 'string');
  const st2 = moments.normalizeState({ count: -3, lastTs: 'abc' }, Date.now());
  assert.ok(st2.count >= 0);
  assert.equal(st2.lastTs, 0);
});

test('发朋友圈失败要退避，不能 60 秒一次地重来', () => {
  // 以前：发布失败只打一行日志，下一轮 60 秒后又 due，又调一次 compose（最长 180 秒），
  // 还会反复抢微信窗口。现在失败后退避 30 分钟。
  const bridge = fs.readFileSync(path.join(__dirname, '..', 'examples', 'wechatauto_bridge.py'), 'utf8');
  const at = bridge.indexOf('def moments_watch(');
  assert.ok(at > 0, '找不到 moments_watch');
  const fn = bridge.slice(at, bridge.indexOf('\n    def friend_watch(', at));
  assert.match(fn, /发朋友圈失败/);
  assert.match(fn, /time\.sleep\(1800\)/, '失败后要退避');
  // 成功的路径仍然是「发成功 → 回报 done」
  assert.ok(fn.indexOf('/api/moments/done') < fn.indexOf('time.sleep(1800)'), '先回报成功，再写失败退避');
});
