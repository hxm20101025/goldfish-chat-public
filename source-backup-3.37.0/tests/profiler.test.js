'use strict';


// 测试固定时钟：作息门控（白天不回群消息是特性）不该让测试随运行时刻飘
const TEST_CLOCK = () => new Date(2026, 4, 1, 15, 0, 0);
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const profiler = require('../src/profiler');
const { ProfileBook, RELATION_LABEL } = require('../src/profiles');
const { DEFAULT_CONFIG } = require('../src/config');
const { Bot } = require('../src/bot');
const { Store } = require('../src/memory');

test('parse：解析带代码块围栏的 JSON', () => {
  const patch = profiler.parse('```json\n{"tagline":"有点呆","affinityDelta":3,"trustDelta":1}\n```');
  assert.equal(patch.tagline, '有点呆');
  assert.equal(patch.affinityDelta, 3);
  assert.equal(patch.trustDelta, 1);
});

test('parse：解析裸 JSON（模型偶尔不带围栏），notes 自动补类别标记', () => {
  const patch = profiler.parse('  {"opinion":"很会照顾人","notes":["怕黑"]}  ');
  assert.equal(patch.opinion, '很会照顾人');
  // 模型忘了标类别 → 按【小事】处理，不冤枉成玩笑也不拔高成大事
  assert.deepEqual(patch.notes, ['【小事】怕黑']);
});

test('parse：notes 类别标记保留原样（大事/小事/玩笑），模型标了就照它的算', () => {
  const patch = profiler.parse('{"notes":["【大事】生日是 5 月 12 日","【玩笑】说改天请我吃大餐","生日是 5 月 12 日"]}');
  assert.deepEqual(patch.notes, ['【大事】生日是 5 月 12 日', '【玩笑】说改天请我吃大餐', '【小事】生日是 5 月 12 日']);
});

test('tagNote：空串/纯标记返回空', () => {
  assert.equal(profiler.tagNote(''), '');
  assert.equal(profiler.tagNote('   '), '');
  assert.equal(profiler.tagNote('【大事】 '), ''); // 只有标记没内容
  assert.equal(profiler.tagNote('怕黑'), '【小事】怕黑');
});

test('parse：垃圾文本返回 null，不会炸', () => {
  assert.equal(profiler.parse('今天天气不错'), null);
  assert.equal(profiler.parse(''), null);
  assert.equal(profiler.parse(null), null);
});

test('parse：非字符串数组项被过滤', () => {
  const patch = profiler.parse('{"nicknames":["小海", 123, "  "], "address":"小海"}');
  assert.deepEqual(patch.nicknames, ['小海']);
  assert.equal(patch.address, '小海');
});

test('parse：模型抽出的生日也会带出来，空/非法就不带', () => {
  const a = profiler.parse('{"birthday":"3月14日"}');
  assert.equal(a.birthday, '3月14日');   // 归一化交给 profiles.normalizeBirthday
  // 只有生日但内容为空 = 没有可用信息
  assert.equal(profiler.parse('{"birthday":""}'), null);
  assert.equal(profiler.parse('{"birthday":   null }'), null);
});

test('buildPrompt：带名字和当前档案，且按「谁说的」标注', () => {
  const { system, turns } = profiler.buildPrompt(
    { name: '小海', affinity: 30, trust: 20 },
    [
      { role: 'user', name: '小海', text: '叫我小海' },
      { role: 'assistant', name: '鲸鲸', text: '好嘞' },
    ]
  );
  assert.match(system, /JSON/);
  assert.match(turns[0].content, /小海/);
  assert.match(turns[0].content, /鲸鲸/);
  assert.match(turns[0].content, /affinity/);
});

function tempBook(cfg = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-insight-'));
  const file = path.join(dir, 'profiles.json');
  const book = new ProfileBook({ file, config: cfg, logger: null });
  return { book, file, dir };
}

test('applyInsight：写入 tagline / opinion / notes 并去重', () => {
  const { book, dir } = tempBook();
  const p = book.observe({ platform: 'web', uid: 'u1', name: '小海', text: '你好' });
  book.applyInsight(p.id, {
    tagline: '有点呆但热心',
    opinion: '会照顾人',
    notes: ['怕黑', '怕黑', '喜欢猫'],
    nicknames: ['小海', '海海'],
  });
  const got = book.get(p.id);
  assert.equal(got.tagline, '有点呆但热心');
  assert.equal(got.opinion, '会照顾人');
  assert.deepEqual(got.notes, ['怕黑', '喜欢猫']);
  assert.deepEqual(got.nicknames, ['小海', '海海']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('档案小事去重：原话重复的并掉，一字之差的两件事各自留着', () => {
  const { book, dir } = tempBook();
  const p = book.upsert({ platform: 'web', uid: 'u3', name: '阿螈' });
  // 同一句话被重复归纳 —— 必须并成一条
  book.applyInsight(p.id, { notes: ['聊天常连发各种表情包'] });
  book.applyInsight(p.id, { notes: ['聊天常连发各种表情包'] });
  // 换个说法的同一件事 —— 也要认得出来
  book.applyInsight(p.id, { notes: ['爱连发流泪表情刷屏'] });
  book.applyInsight(p.id, { notes: ['爱用连发流泪表情刷屏'] });
  // 真正的新内容要留得住
  book.applyInsight(p.id, { notes: ['玩射击类游戏，对枪有偏好'] });
  // 同话题、一字之差的两件事 —— 一条都不许并掉
  book.applyInsight(p.id, { notes: ['爱发猫猫表情包'] });
  book.applyInsight(p.id, { notes: ['爱发狗狗表情包'] });
  const notes = book.get(p.id).notes;
  // 注：判据在 2026-11-15 收紧过一次。旧判据「同话题 + 两个字重合」会把
  // 「喜欢猫 / 喜欢狗」「杭州 / 成都」「考研 / 考公」这类一字之差的两件事并掉，
  // 真实档案里就这样丢过信息。现在宁可留着换着说法的冗余，也不误并。
  assert.ok(notes.length <= 5, `重复的说法不该一直堆着，实际 ${notes.length}：${notes.join('｜')}`);
  assert.equal(notes.filter((n) => /连发各种表情包/.test(n)).length, 1, '原话重复被并成一条');
  assert.equal(notes.filter((n) => /流泪表情刷屏/.test(n)).length, 1, '换个说法的同一件事要并掉');
  assert.ok(notes.some((n) => /射击|对枪/.test(n)), '新内容不能被挤掉');
  assert.ok(notes.some((n) => /猫猫表情包/.test(n)) && notes.some((n) => /狗狗表情包/.test(n)), '猫和狗是两件事');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('档案小事去重不能过头：同话题但确实是两件事的要分开记', () => {
  const { book, dir } = tempBook();
  const p = book.upsert({ platform: 'web', uid: 'u4', name: '老王' });
  book.applyInsight(p.id, { notes: ['养了只猫'] });
  book.applyInsight(p.id, { notes: ['猫叫小白'] });
  book.applyInsight(p.id, { notes: ['爱喝奶茶'] });
  book.applyInsight(p.id, { notes: ['工作时长很长'] });
  const notes = book.get(p.id).notes;
  assert.equal(notes.length, 4, `不该误并：${notes.join('｜')}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('applyInsight：分数增量 clamp，且记进 history', () => {
  const { book, dir } = tempBook();
  const p = book.upsert({ platform: 'web', uid: 'u2', name: '阿螈' });
  book.applyInsight(p.id, { affinityDelta: 99, trustDelta: -99 });
  const got = book.get(p.id);
  assert.equal(got.affinity, 8); // clamp 到 +8
  assert.equal(got.trust, -6); // clamp 到 -6
  assert.equal(got.history.length, 1);
  assert.equal(got.history[0].reason, '自动归纳');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('applyInsight：眼光只在空的时候自动填，不覆盖手动设定', () => {
  const { book, dir } = tempBook();
  const p1 = book.observe({ platform: 'web', uid: 'u3', name: '小丑鱼', text: 'hi' });
  book.applyInsight(p1.id, { gaze: '欣赏' });
  assert.equal(book.get(p1.id).gaze, '欣赏');
  // 手动改一个，再归纳不该覆盖
  book.get(p1.id).gaze = '戒备';
  book.applyInsight(p1.id, { gaze: '依赖' });
  assert.equal(book.get(p1.id).gaze, '戒备');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('applyInsight：未知 id 返回 null', () => {
  const { book, dir } = tempBook();
  assert.equal(book.applyInsight('web:nobody', { tagline: 'x' }), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('配置默认值：自动归纳 + 实时评分默认开启，且 example 同步', () => {
  assert.equal(DEFAULT_CONFIG.profile.autoSummarize, true);
  assert.equal(DEFAULT_CONFIG.profile.llmScore, true);
  assert.ok(DEFAULT_CONFIG.profile.summarizeEvery >= 2);
  const example = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.example.json'), 'utf8'));
  assert.equal(example.profile.autoSummarize, true);
  assert.equal(example.profile.llmScore, true);
  assert.equal(example.profile.summarizeEvery, DEFAULT_CONFIG.profile.summarizeEvery);
});

test('Bot.afterReply：攒够定向消息，结束聊天安静满静默期后完整归纳一次（假模型），并写进档案', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-flow-'));
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.profile.summarizeEvery = 2;
  config.profile.summarizeCooldownSec = 0;
  // 静默期设成 0.001 分钟 = 60ms，测试不用真等 10 分钟
  config.profile.insightQuietMinutes = 0.001;
  config.persona.master = { names: [], wxids: [] };
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: config.profile, logger: null });
  let calls = 0;
  const llm = {
    isMock: false,
    model: 'fake',
    reload() {},
    describe() { return {}; },
    complete: async () => { calls += 1; return '{"tagline":"热心又温柔","affinityDelta":2,"trustDelta":1}'; },
  };
  const bot = new Bot({ now: TEST_CLOCK, config, store, llm, logger: null, profileBook, mockChunkDelayMs: 0 });

  // 先让档案里有这个人（observe 建档）
  profileBook.observe({ platform: 'web', uid: 'u1', name: '小海', text: '在吗', directed: true });
  const key = bot.sessionKey({ platform: 'web', chatType: 'private', chatId: 'test' });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '在吗' });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '在呀' });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '我最近好累' });

  const msg = { platform: 'web', chatType: 'private', chatId: 'test', senderId: 'u1', senderName: '小海' };
  bot.afterReply(msg);
  bot.afterReply(msg); // 第 2 条定向消息 → 达到 summarizeEvery=2，挂上「安静满静默期再归纳」的计时器

  // 刚攒够条数时还在「安静期」里，不该立刻调模型
  assert.equal(calls, 0, '还没安静满静默期，不该调模型归纳');
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(calls, 1, '安静满静默期后归纳一次（节流生效）');
  const person = profileBook.find({ platform: 'web', uid: 'u1' });
  assert.ok(person);
  assert.equal(person.tagline, '热心又温柔');
  assert.equal(person.affinity, 2);
  assert.equal(person.trust, 1);

  store.close();
  profileBook.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Bot.afterReply：insightQuietMinutes=0 时不等待安静期，攒够条数立即归纳（兼容旧行为）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-flow-nowait-'));
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.profile.summarizeEvery = 2;
  config.profile.summarizeCooldownSec = 0;
  config.profile.insightQuietMinutes = 0;
  config.persona.master = { names: [], wxids: [] };
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: config.profile, logger: null });
  let calls = 0;
  const llm = {
    isMock: false,
    model: 'fake',
    reload() {},
    describe() { return {}; },
    complete: async () => { calls += 1; return '{}'; },
  };
  const bot = new Bot({ now: TEST_CLOCK, config, store, llm, logger: null, profileBook, mockChunkDelayMs: 0 });
  profileBook.observe({ platform: 'web', uid: 'u1', name: '小海', text: '在吗', directed: true });
  const key = bot.sessionKey({ platform: 'web', chatType: 'private', chatId: 'test' });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '在吗' });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '在呀' });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '好累' });

  const msg = { platform: 'web', chatType: 'private', chatId: 'test', senderId: 'u1', senderName: '小海' };
  bot.afterReply(msg);
  bot.afterReply(msg);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(calls, 1, 'quietMinutes=0 时攒够条数立即归纳');

  store.close();
  profileBook.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Bot.afterReply：静默期里又有人说话，归纳往后顺延（等真正安静才归纳）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-flow-delay-'));
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.profile.summarizeEvery = 2;
  config.profile.summarizeCooldownSec = 0;
  // 250ms 而不是 60ms：这套测试是和别的测试文件并行跑的，事件循环偶尔会被抢；
  // 静默期本身只有 60ms 时，「先等 30ms 再说话」这种断言会被抖动打穿
  //（实测偶发：别的测试同时在跑，30ms 的 setTimeout 实际 70ms 才回来）。
  config.profile.insightQuietMinutes = 0.25 / 60; // 250ms
  config.persona.master = { names: [], wxids: [] };
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: config.profile, logger: null });
  let calls = 0;
  const llm = {
    isMock: false,
    model: 'fake',
    reload() {},
    describe() { return {}; },
    complete: async () => { calls += 1; return '{}'; },
  };
  const bot = new Bot({ now: TEST_CLOCK, config, store, llm, logger: null, profileBook, mockChunkDelayMs: 0 });
  profileBook.observe({ platform: 'web', uid: 'u1', name: '小海', text: '在吗', directed: true });
  const key = bot.sessionKey({ platform: 'web', chatType: 'private', chatId: 'test' });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '在吗' });
  store.appendMessage(key, { role: 'assistant', name: '鲸鲸', text: '在呀' });
  store.appendMessage(key, { role: 'user', name: '小海', uid: 'u1', text: '好累' });

  const msg = { platform: 'web', chatType: 'private', chatId: 'test', senderId: 'u1', senderName: '小海' };
  bot.afterReply(msg);
  bot.afterReply(msg);              // 攒够 2 条，挂 250ms 计时器
  await new Promise((r) => setTimeout(r, 80));
  bot.afterReply(msg);              // 安静期没到又有人说话 → 顺延
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(calls, 0, '还没真正安静，不该归纳');
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(calls, 1, '真正安静满静默期后才归纳');

  store.close();
  profileBook.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Bot.afterReply：演示模式（无 Key）直接跳过，不调模型', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-mock-'));
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: config.profile, logger: null });
  let calls = 0;
  const llm = { isMock: true, model: 'mock', reload() {}, describe() { return {}; }, complete: async () => { calls += 1; return '{}'; } };
  const bot = new Bot({ now: TEST_CLOCK, config, store, llm, logger: null, profileBook, mockChunkDelayMs: 0 });
  bot.afterReply({ platform: 'web', chatType: 'private', chatId: 'test', senderId: 'u1', senderName: '小海' });
  assert.equal(calls, 0, '演示模式不该调模型归纳');
  store.close();
  profileBook.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('parse：模型抽出的性别 / 身高 / 住处 / 长相都会带出来，空的不带', () => {
  const out = profiler.parse(JSON.stringify({
    gender: '女',
    height: '162',
    location: '成都',
    appearance: '长发，爱穿白衬衫',
  }));
  assert.deepEqual(out, { gender: '女', height: '162', location: '成都', appearance: '长发，爱穿白衬衫' });

  // 身高给数字也认
  assert.equal(profiler.parse('{"height":175}').height, 175);

  // 空字符串 / 只有其它字段时不要带空壳
  const onlyEmpty = profiler.parse('{"gender":"","height":"","location":"","appearance":""}');
  assert.equal(onlyEmpty, null);
});

/* ---------- 「下次见到 TA 可以说些什么」一天一次 / 「看法」一月一次 ---------- */

function clockBook(startTs, cfg = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-cadence-'));
  const file = path.join(dir, 'profiles.json');
  let now = startTs;
  const book = new ProfileBook({ file, config: cfg, logger: null, now: () => now });
  return { book, dir, setNow: (ts) => { now = ts; } };
}

// 2026-11-14 改：用户要求「每一轮对话后就总结」，所以不再按自然日锁死。
// 现在默认 taglineRefreshMinutes = 0 → 每轮归纳都能重写；
// 想让它别换太勤可以设成正数（下面第二个用例验证）。
test('「下次见到 TA 可以说些什么」每轮归纳都能重写', () => {
  const day1 = new Date(2026, 4, 1, 10, 0, 0).getTime();
  const { book, dir, setNow } = clockBook(day1);
  const p = book.observe({ platform: 'web', uid: 'u1', name: '阿螈', text: '在吗' });
  book.applyInsight(p.id, { tagline: '问问他球拍最后换了 25 还是 27 磅' });
  assert.equal(book.get(p.id).tagline, '问问他球拍最后换了 25 还是 27 磅');
  assert.ok(book.get(p.id).taglineAt >= day1, '写进去时要记下是什么时候写的');

  // 同一天晚些时候再归纳一次：现在要允许换（以前这里是被挡住的）
  setNow(day1 + 6 * 3600000);
  book.applyInsight(p.id, { tagline: '问问他南京那趟玩得怎么样' });
  assert.equal(book.get(p.id).tagline, '问问他南京那趟玩得怎么样', '每轮都应该能顺着刚聊的往下接');

  // 再来一轮还能换
  setNow(day1 + 7 * 3600000);
  book.applyInsight(p.id, { tagline: '问问他南京那趟照片拍了没' });
  assert.equal(book.get(p.id).tagline, '问问他南京那趟照片拍了没');

  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('taglineRefreshMinutes 设成正数就变成「至少隔这么久才换」', () => {
  const t0 = new Date(2026, 4, 1, 10, 0, 0).getTime();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-tagline-gap-'));
  const file = path.join(dir, 'profiles.json');
  let nowMs = t0;
  const book = new ProfileBook({ file, config: { taglineRefreshMinutes: 60 }, now: () => nowMs });
  try {
    const p = book.observe({ platform: 'web', uid: 'u9', name: '小鲸', text: '在吗' });
    book.applyInsight(p.id, { tagline: '问问他晚饭吃了没' });
    assert.equal(book.get(p.id).tagline, '问问他晚饭吃了没');

    // 30 分钟后：还在间隔里，不许换
    nowMs = t0 + 30 * 60000;
    book.applyInsight(p.id, { tagline: '问问他今天累不累' });
    assert.equal(book.get(p.id).tagline, '问问他晚饭吃了没', '没到 60 分钟不能换');

    // 61 分钟后：允许换
    nowMs = t0 + 61 * 60000;
    book.applyInsight(p.id, { tagline: '问问他今天累不累' });
    assert.equal(book.get(p.id).tagline, '问问他今天累不累');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('「你对 TA 的看法」一个月才重写一次，中间不给改', () => {
  const t0 = new Date(2026, 4, 1, 10, 0, 0).getTime();
  const { book, dir, setNow } = clockBook(t0);
  const p = book.observe({ platform: 'web', uid: 'u2', name: '小海', text: '你好' });
  book.applyInsight(p.id, { opinion: '嘴硬心软，嘴上冲但记着我说过的话' });
  assert.equal(book.get(p.id).opinion, '嘴硬心软，嘴上冲但记着我说过的话');
  assert.ok(book.get(p.id).opinionAt >= t0);

  // 第 20 天：改不动
  setNow(t0 + 20 * 86400000);
  book.applyInsight(p.id, { opinion: '其实挺自私的' });
  assert.equal(book.get(p.id).opinion, '嘴硬心软，嘴上冲但记着我说过的话', '没满一个月不能改口');

  // 第 31 天：允许重写
  setNow(t0 + 31 * 86400000);
  book.applyInsight(p.id, { opinion: '这一个月下来，觉得 TA 是真的靠谱' });
  assert.equal(book.get(p.id).opinion, '这一个月下来，觉得 TA 是真的靠谱');

  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('看法周期可按 profile.opinionRefreshDays 调', () => {
  const t0 = new Date(2026, 4, 1, 10, 0, 0).getTime();
  const { book, dir, setNow } = clockBook(t0, { opinionRefreshDays: 7 });
  const p = book.observe({ platform: 'web', uid: 'u3', name: '小丑鱼', text: 'hi' });
  book.applyInsight(p.id, { opinion: '一开始觉得有点冷' });
  setNow(t0 + 8 * 86400000);
  book.applyInsight(p.id, { opinion: '熟了以后其实很热心' });
  assert.equal(book.get(p.id).opinion, '熟了以后其实很热心', '配成 7 天，满 7 天就能改');
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 2026-11-14：tagline 不再按自然日锁死，所以「手写后当天不能被顶掉」这条语义变了 ——
// 手写依然会重写时间戳（清空则归零），但现在自动归纳下一轮就能覆盖。
test('手改简写会刷新时间戳；清空则归零马上可写', () => {
  const day1 = new Date(2026, 4, 1, 10, 0, 0).getTime();
  const { book, dir, setNow } = clockBook(day1);
  const p = book.observe({ platform: 'web', uid: 'u4', name: '林林', text: '在' });
  // 手写：算这一刻写过，时间戳跟着刷新
  book.upsert({ id: p.id, tagline: '问问他上次说的那个项目' });
  assert.ok(book.get(p.id).taglineAt >= day1, '手写也要记时间');

  // 默认不再锁日：下一轮归纳可以直接换成新的
  setNow(day1 + 2 * 3600000);
  book.applyInsight(p.id, { tagline: '换成别的' });
  assert.equal(book.get(p.id).tagline, '换成别的', '现在每一轮都能顺着往下接');

  // 清空 → 时间戳一起清 → 自动归纳可以马上写
  book.upsert({ id: p.id, tagline: '' });
  assert.equal(book.get(p.id).taglineAt, 0);
  book.applyInsight(p.id, { tagline: '问问他周末去不去打球' });
  assert.equal(book.get(p.id).tagline, '问问他周末去不去打球');

  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('提示词里写的是「下次见到 TA 可以说些什么」，并带上写作日期', () => {
  const day1 = new Date(2026, 4, 1, 10, 0, 0).getTime();
  const { book, dir } = clockBook(day1);
  const p = book.observe({ platform: 'web', uid: 'u5', name: '阿螈', text: '在' });
  book.applyInsight(p.id, { tagline: '问问他球拍换了没', opinion: '嘴硬心软' });
  const block = book.block(book.get(p.id));
  assert.match(block, /下次见到 TA 可以说些什么/);
  assert.match(block, /问问他球拍换了没/);
  assert.match(block, /5 月 1 日写的/);
  assert.match(block, /你对 TA 的看法（5 月 1 日写的，一个月才改一次）：嘴硬心软/);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('老数据（没写过时间）的简写不冒充「下次见面说什么」', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-legacy-'));
  const file = path.join(dir, 'profiles.json');
  // 老版本落盘的样子：只有 tagline，没有 taglineAt
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    people: {
      'manual:old': { id: 'manual:old', name: '老档案', platform: 'web', tagline: '陪我最久的人' },
    },
  }), 'utf8');
  const book = new ProfileBook({ file, config: {}, logger: null });
  const p = book.get('manual:old');
  assert.equal(p.taglineAt, 0);
  const block = book.block(p);
  assert.match(block, /你心里对 TA 的概括：陪我最久的人/);
  assert.doesNotMatch(block, /下次见到 TA 可以说些什么/);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 2026-11-14 改：tagline 从「一天只写一次」变成「每轮归纳都能重写」，
// 所以提示词里不再说「今天写过就别改」，改说「顺着刚聊完的这一轮往下接」。
test('buildPrompt 告诉模型「每轮都能重写，接着刚聊的往下接」', () => {
  const t0 = Date.now();
  const { system, turns } = profiler.buildPrompt(
    { name: '小海', tagline: '问问他 XX', taglineAt: t0, opinion: '挺好', opinionAt: t0 },
    [{ role: 'user', name: '小海', text: '在吗' }],
    t0
  );
  assert.match(system, /下次见到 TA 时她可以拿来开口的一句话/);
  assert.match(system, /每轮归纳都可以重写/);
  assert.match(system, /一个月才重写一次/);
  assert.doesNotMatch(system, /一天只重写一次/);
  assert.match(turns[0].content, /taglineMinutesAgo/);
  assert.match(turns[0].content, /opinionTooRecent/);
  assert.doesNotMatch(turns[0].content, /taglineWrittenToday/);
});
