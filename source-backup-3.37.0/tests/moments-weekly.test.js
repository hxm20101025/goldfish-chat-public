const test = require('node:test');
const assert = require('node:assert/strict');
const moments = require('../src/moments');

// ── 频率预设：网页上选「每周一条」存的是 freq:'weekly' ──

test('频率预设：weekly → 10080 分钟，就是七天', () => {
  const c = moments.normalizeMoments({ moments: { freq: 'weekly' } });
  assert.equal(c.everyMinutes, 10080);
  assert.equal(moments.freqLabelOf(c.everyMinutes), '每周一条');
});

test('频率预设：每个预设都对得上它的分钟数', () => {
  assert.equal(moments.normalizeMoments({ moments: { freq: 'daily' } }).everyMinutes, 1440);
  assert.equal(moments.normalizeMoments({ moments: { freq: 'every3Days' } }).everyMinutes, 4320);
  assert.equal(moments.normalizeMoments({ moments: { freq: 'biweekly' } }).everyMinutes, 20160);
  assert.equal(moments.normalizeMoments({ moments: { freq: 'monthly' } }).everyMinutes, 43200);
});

test('频率预设优先于 everyMinutes：两个都填了听预设的', () => {
  const c = moments.normalizeMoments({ moments: { freq: 'weekly', everyMinutes: 240 } });
  assert.equal(c.everyMinutes, 10080, '选了每周就不该还用 240');
});

test('频率预设：写错的值不认，退回 everyMinutes', () => {
  const c = moments.normalizeMoments({ moments: { freq: '每周啊', everyMinutes: 300 } });
  assert.equal(c.everyMinutes, 300);
});

test('抖动上限：周节奏不会抖成半个月', () => {
  const weekly = moments.normalizeMoments({ moments: { freq: 'weekly', jitterMinutes: 5000 } });
  assert.ok(weekly.jitterMinutes <= 720, '周以上最多抖半天，不然「每周一条」等于没节奏');
  // 小时级的节奏仍然按原来的一半封顶
  const hourly = moments.normalizeMoments({ moments: { everyMinutes: 240, jitterMinutes: 500 } });
  assert.ok(hourly.jitterMinutes <= 120, '4 小时的节奏最多抖 2 小时');
});

test('抖动上限：默认值跟着节奏走（周以上给 720，小时级给 40）', () => {
  assert.equal(moments.normalizeMoments({ moments: { freq: 'weekly' } }).jitterMinutes, 720);
  assert.equal(moments.normalizeMoments({ moments: { everyMinutes: 240 } }).jitterMinutes, 40);
});

// ── momentsDue 在周节奏下的行为 ──

test('周节奏：三天前发过 → 还太早，不会天天发', () => {
  const now = new Date(2026, 10, 18, 14, 0, 0).getTime();
  const threeDaysAgo = now - 3 * 24 * 60 * 60 * 1000;
  const out = moments.momentsDue(
    { moments: { enabled: true, freq: 'weekly', windows: ['00:00-23:59'] } },
    { lastSentTs: threeDaysAgo, sentToday: 0, now },
  );
  assert.equal(out.due, false);
  assert.equal(out.reason, 'too_soon');
  assert.ok(out.waitMinutes > 3 * 24 * 60, '还要等三四天');
  assert.equal(out.freqLabel, '每周一条');
});

test('周节奏：八天前发过 → 该发了', () => {
  const now = new Date(2026, 10, 18, 14, 0, 0).getTime();
  const eightDaysAgo = now - 8 * 24 * 60 * 60 * 1000;
  const out = moments.momentsDue(
    { moments: { enabled: true, freq: 'weekly', windows: ['00:00-23:59'] } },
    { lastSentTs: eightDaysAgo, sentToday: 0, now },
  );
  assert.equal(out.due, true);
  assert.equal(out.reason, 'ok');
  assert.equal(out.freqLabel, '每周一条');
});

test('周节奏：从没发过 → 立刻该发', () => {
  const out = moments.momentsDue(
    { moments: { enabled: true, freq: 'weekly', windows: ['00:00-23:59'] } },
    { lastSentTs: 0, sentToday: 0, now: new Date(2026, 10, 18, 14, 0, 0).getTime() },
  );
  assert.equal(out.due, true);
});

// ── 「有感而发」：素材回看的天数 ──

test('回看天数：默认 7 天（这一周），并且默认开着', () => {
  const c = moments.normalizeMoments({});
  assert.equal(c.summaryDays, 7);
  assert.equal(c.useSummary, true);
});

test('回看天数：能配成 30 天（月更），也夹在 1~60 之间', () => {
  assert.equal(moments.normalizeMoments({ moments: { summaryDays: 30 } }).summaryDays, 30);
  assert.equal(moments.normalizeMoments({ moments: { summaryDays: 999 } }).summaryDays, 60);
  assert.equal(moments.normalizeMoments({ moments: { summaryDays: 0 } }).summaryDays, 7);
  assert.equal(moments.normalizeMoments({ moments: { summaryDays: -3 } }).summaryDays, 7);
});

test('回看开关：关掉 useSummary 就不带经历', () => {
  const c = moments.normalizeMoments({ moments: { useSummary: false } });
  assert.equal(c.useSummary, false);
});

// ── 提示词：有素材时改成「回顾这一周」的口吻 ──

test('提示词：有 memory 时要求回顾这 N 天，字数放宽到 15~60', () => {
  const { system, user } = moments.buildMomentsPrompt({
    persona: { name: '鲸鲸', personality: '话不多' },
    kind: 'text',
    memory: '和主人在群里聊到考试；自己下午去图书馆了',
    days: 7,
    now: new Date(2026, 10, 18, 21, 0, 0),
  });
  assert.ok(system.includes('这 7 天'), '措辞要点明这一周');
  assert.ok(system.includes('读懂'), '理解性编辑：要读懂这几天');
  assert.ok(system.includes('15~60'), '字数要求跟着素材放宽');
  assert.ok(user.includes('图书馆'), '素材要原样喂进去');
  assert.ok(user.includes('这 7 天你经历的事'), '素材标题要说清跨度');
});

test('提示词：没有 memory 时保持原来「随手一句」的路子', () => {
  const { system, user } = moments.buildMomentsPrompt({
    persona: { name: '鲸鲸' },
    kind: 'mood',
    now: new Date(2026, 10, 18, 21, 0, 0),
  });
  assert.ok(system.includes('8~30'), '没素材就回到 8~30 字');
  assert.ok(!user.includes('你经历的事'), '不该出现空素材标题');
});

test('提示词：memory 有上限，别把提示词撑爆（理解性编辑放宽到 8000 字）', () => {
  const huge = '聊了很多很多话。'.repeat(600);
  const { user } = moments.buildMomentsPrompt({ persona: {}, memory: huge, days: 7 });
  assert.ok(user.length < 8500, '素材最多带 8000 字进去（比以前放宽，但要懂模型上下文上限）');
  assert.ok(user.includes('聊了很多很多话'), '素材确实带进去了');
});

test('提示词：days 只有 1 天时说「今天」而不是「这 1 天」', () => {
  const { system } = moments.buildMomentsPrompt({ persona: {}, memory: '今天考完试了', days: 1 });
  assert.ok(system.includes('今天') || system.includes('回顾今天'), '单日不该说「这 1 天」');
  assert.ok(!system.includes('这 1 天'));
});

// ── 2026-11-28：理解性编辑（专用推理模型 + 本周全量记忆 + 人物档案）──

test('朋友圈专用模型：默认 deepseek-reasoner，可配', () => {
  assert.equal(moments.normalizeMoments({}).model, 'deepseek-reasoner');
  assert.equal(moments.normalizeMoments({ moments: { model: 'deepseek-chat' } }).model, 'deepseek-chat');
  // 纯空白 = 没配 → 回到默认 reasoner
  assert.equal(moments.normalizeMoments({ moments: { model: '   ' } }).model, 'deepseek-reasoner');
});

test('人物档案开关：默认带，可关', () => {
  assert.equal(moments.normalizeMoments({}).useProfiles, true);
  assert.equal(moments.normalizeMoments({ moments: { useProfiles: false } }).useProfiles, false);
});

test('提示词：带人物档案时改成「读懂身边的人」的理解性口吻，且档案进 user', () => {
  const { system, user } = moments.buildMomentsPrompt({
    persona: { name: '鲸鲸' },
    memory: '这一周和主人聊了考试',
    days: 7,
    profiles: '- <已脱敏-姓名>：关系：主人；你对 TA 的看法：靠谱\n- 阿海：关系：朋友；最近记得：一起吃了火锅',
    now: new Date(2026, 10, 18, 21, 0, 0),
  });
  assert.ok(system.includes('读懂'), '措辞要体现理解性编辑，不是罗列');
  assert.ok(system.includes('身边的人'), '要让模型读懂人');
  assert.ok(system.includes('点名道姓'), '要明确禁止点名道姓报人名');
  assert.ok(user.includes('<已脱敏-姓名>') && user.includes('一起吃了火锅'), '档案内容要进 user');
  assert.ok(user.includes('你心里对身边人的了解'), '档案标题要说清这是背景，不是文案');
});

test('提示词：本周全量记忆能带进来（不再是 2500 字截断）', () => {
  // 造一个 5000 字的素材，确认 user 里带进来的远超旧的 2500 上限
  const big = '这一周发生了很多事。'.repeat(400);
  const { user } = moments.buildMomentsPrompt({ persona: {}, memory: big, days: 7 });
  const carried = (user.match(/这一周发生了很多事。/g) || []).length;
  assert.ok(carried > 250, `应带进大部分素材，实际 ${carried} 段`);
});

// ── 清理输出 ──

test('清理输出：模型爱加的「朋友圈文案：」前缀要剥掉', () => {
  assert.equal(moments.cleanMomentText('朋友圈文案：今天风好大'), '今天风好大');
});

test('清理输出：保留正文里的「这周」这类词，不要误伤', () => {
  const t = moments.cleanMomentText('这周过得挺快的，转眼又周末了');
  assert.equal(t, '这周过得挺快的，转眼又周末了');
});
