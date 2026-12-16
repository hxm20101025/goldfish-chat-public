'use strict';

/**
 * m01289：刷屏时不要一句一句地回。
 *
 * 以前群里连着来五条（含表情包），桥接逐条请求、她也就逐条回——
 * 五秒钟里冒出五句，看着像在挨个打卡，而不是在同一个人聊。
 * 现在桥接把 BURST_WINDOW 秒内到齐的几条合成一批，服务端只生成一次回复；
 * 这一批里的每一句仍旧要进历史（不然就是「漏看消息」），
 * 而且要按在意值挑出最该先接话的那位。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Bot } = require('../src/bot');
const { Store } = require('../src/memory');
const { DEFAULT_CONFIG } = require('../src/config');
const { ProfileBook } = require('../src/profiles');

const TEST_CLOCK = () => new Date(2026, 4, 1, 15, 0, 0);
const root = path.resolve(__dirname, '..');
const bridge = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');

function makeConfig(overrides = {}) {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  if (overrides.chat) Object.assign(cfg.chat, overrides.chat);
  cfg.persona.master = { names: ['Master'], wxids: ['wxid_test_master'] };
  return cfg;
}

function makeBot({ config = makeConfig(), profiles = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-burst-'));
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const llm = { isMock: true, model: 'mock', reload() {}, describe() { return {}; } };
  const bot = new Bot({
    now: TEST_CLOCK, config, store, llm, logger: null,
    mockChunkDelayMs: 0,
    profileBook: profiles || new ProfileBook({ file: path.join(dir, 'profiles.json'), config, logger: null, now: TEST_CLOCK }),
  });
  return {
    bot,
    store,
    config,
    dir,
    cleanup() {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const groupMsg = (text, extra = {}) => ({
  platform: 'web',
  chatId: 'g1',
  chatType: 'group',
  senderId: 'u2',
  senderName: '阿螈',
  text,
  chatTitle: '深海鱼塘',
  ...extra,
});

test('一批消息只触发一次回复，前面几条照样进历史（不漏消息）', async () => {
  const { bot, store, cleanup } = makeBot();
  try {
    const decision = await bot.decide(groupMsg('最后这句 @鲸鲸 你看这个', {
      atMe: true,
      batch: [
        { senderId: 'u3', senderName: 'A', text: '今晚谁打游戏' },
        { senderId: 'u4', senderName: 'Rtt', text: '（对方发来一张表情包，意思大概是：笑趴下）' },
        { senderId: 'u3', senderName: 'A', text: '我先开一局' },
      ],
    }));
    assert.equal(decision.action, 'reply');
    // 前面三条都在历史里，而且要带上各自的发言人（不能糊成一个人连着说三句）
    const history = store.messages('web:g:g1', 20).filter((m) => m.role === 'user');
    const texts = history.map((m) => m.text);
    assert.ok(texts.includes('今晚谁打游戏'), '第一条要在历史里');
    assert.ok(texts.some((t) => t.includes('表情包')), '表情包那条也要在');
    assert.ok(texts.includes('我先开一局'), '第三条要在历史里');
    assert.ok(texts.some((t) => t.includes('最后这句')), '主消息也在');
    const aRows = history.filter((m) => m.text === '今晚谁打游戏');
    assert.equal(aRows.length, 1, '不能重复写入');
    assert.equal(aRows[0].name, 'A', '要留住发言人');
    // 这批只回一次：assistant 一条都没有（还没生成），但决定只有一个
    assert.equal(decision.msg.burstSize, 4, '要记下这批是 4 条');
  } finally {
    cleanup();
  }
});

test('一批里任何一条 @ 过她，整批就算「叫到她了」', async () => {
  const { bot, cleanup } = makeBot();
  try {
    // 主消息（最新那条）没 @，但前面有一条 @ 过 —— 以前这种会被当成没点名而漏掉
    const decision = await bot.decide(groupMsg('你们继续', {
      batch: [
        { senderId: 'u3', senderName: 'A', text: '@鲸鲸 帮我看看这个', atMe: true },
        { senderId: 'u3', senderName: 'A', text: '你们继续' },
      ],
    }));
    assert.equal(decision.action, 'reply');
    assert.equal(decision.atMe, true, '整批里有 @ 就算被点名');
  } finally {
    cleanup();
  }
});

test('单条消息完全不进合批逻辑：提示词里没有「刷了一下屏」那段', async () => {
  const { bot, cleanup } = makeBot();
  try {
    const decision = await bot.decide(groupMsg('在吗', { atMe: true }));
    assert.equal(decision.action, 'reply');
    assert.doesNotMatch(decision.system, /刚刚刷了一下屏/);
    assert.equal(decision.msg.burstSize, undefined);
  } finally {
    cleanup();
  }
});

test('合批时才出现「只回一次 / 别数第几张」的要求', async () => {
  const { bot, cleanup } = makeBot();
  try {
    const decision = await bot.decide(groupMsg('哈哈哈', {
      atMe: true,
      batch: [
        { senderId: 'u3', senderName: 'A', text: '（对方发来一张表情包，意思大概是：笑趴下）' },
        { senderId: 'u4', senderName: 'Rtt', text: '（对方发来一张表情包，意思大概是：捂脸）' },
      ],
    }));
    assert.match(decision.system, /刚刚刷了一下屏/);
    assert.match(decision.system, /只回一次/);
    // 「别数第几张」必须还在：这正是用户另一条要求
    assert.match(decision.system, /这是第几张|数第几张|第几张/);
    assert.match(decision.system, /表情包/);
  } finally {
    cleanup();
  }
});

test('一批里有好几个人：按在意值排，先接最在意的那位', () => {
  const { bot, cleanup } = makeBot();
  try {
    // 在意值（heart）由 memoryHits 推出来，heartOf 再按「多久没想起 TA」衰减。
    // 这里直接给两个人不同的在意值：A 常被想起，Rtt 几乎没印象。
    bot.profileBook.observe({ platform: 'web', uid: 'u3', name: 'A', directed: true, text: '在吗', at: Date.now() });
    const a = bot.profileBook.find({ platform: 'web', uid: 'u3', name: 'A' });
    assert.ok(a, 'A 的档案要能建起来');
    a.heart = 92;
    a.lastRecallAt = Date.now();
    bot.profileBook.observe({ platform: 'web', uid: 'u4', name: 'Rtt', directed: true, text: '在', at: Date.now() });
    const r = bot.profileBook.find({ platform: 'web', uid: 'u4', name: 'Rtt' });
    assert.ok(r, 'Rtt 的档案要能建起来');
    r.heart = 6;
    r.lastRecallAt = Date.now();

    const focus = bot.burstFocus(
      { platform: 'web', senderId: 'u4', senderName: 'Rtt' },
      [
        { senderId: 'u4', senderName: 'Rtt', text: '路人一句' },
        { senderId: 'u3', senderName: 'A', text: '在意的人一句' },
      ],
    );
    assert.ok(focus, '有两个人就要给出排序');
    const names = focus.people.map((p) => p.name);
    assert.equal(names[0], 'A', `最该先接的是 A，实际顺序：${names.join('、')}`);
    assert.equal(focus.people[0].heart, 92);
  } finally {
    cleanup();
  }
});

test('重复投递的那条不会被记两次', async () => {
  const { bot, store, cleanup } = makeBot();
  try {
    await bot.decide(groupMsg('主消息', {
      atMe: true,
      msgId: 'm-main',
      batch: [{ senderId: 'u3', senderName: 'A', text: '同一条', msgId: 'm-dup' }],
    }));
    await bot.decide(groupMsg('主消息2', {
      atMe: true,
      msgId: 'm-main2',
      batch: [{ senderId: 'u3', senderName: 'A', text: '同一条', msgId: 'm-dup' }],
    }));
    const rows = store.messages('web:g:g1', 40).filter((m) => m.text === '同一条');
    assert.equal(rows.length, 1, '同一个 msgId 不该进两次历史');
  } finally {
    cleanup();
  }
});

/* ---------------- 桥接源码：合批真的落在 _drain_chat 里 ---------------- */

test('桥接把紧跟着来的几条合成一批，只请一次模型', () => {
  assert.match(bridge, /BURST_WINDOW = /, '要有合批窗口常量');
  assert.match(bridge, /BURST_MAX = /, '要有单批上限');
  assert.match(bridge, /_wechat\.get\("burstWindowSec"/, '窗口读配置');
  assert.match(bridge, /_wechat\.get\("burstMaxMessages"/, '上限读配置');
  // 合批发生在按会话排队的 drain 里
  const at = bridge.indexOf('def _drain_chat(');
  assert.ok(at > 0, '要先有 _drain_chat');
  const fn = bridge.slice(at, bridge.indexOf('def on_message(', at));
  assert.match(fn, /_drain_burst/, 'drain 里要走合批');
  assert.match(fn, /BURST_WINDOW/, '要真的用到窗口');
  // 关掉合批还能退回一条一回
  assert.match(fn, /else:\s*\n\s*on_message_inner\(item\[0\], item\[1\]\)/, '0 = 关掉合批，退回一条一回');
});

test('合批后每条仍各自过门槛（太旧/重投/自己的照样丢）', () => {
  const at = bridge.indexOf('def _drain_burst(');
  assert.ok(at > 0, '要有 _drain_burst');
  const fn = bridge.slice(at, bridge.indexOf('def on_message(', at));
  assert.match(fn, /_prepare_payload\(it\[0\]\)/, '批里每条都要过同一套门槛');
  // 主消息是最后一条（最新那句），前面的塞进 batch
  assert.match(fn, /prepared\[-1\]/, '主消息取最后一条');
  assert.match(fn, /prior or None/, '前面几条作为 batch 交上去');
});

test('一批只发一次请求：batch 走 payload.batch，不是循环发', () => {
  const at = bridge.indexOf('def _deliver(');
  assert.ok(at > 0, '要有 _deliver');
  const fn = bridge.slice(at, bridge.indexOf('def _arg_of(', at));
  assert.match(fn, /payload\["batch"\]/, '批消息塞进 batch 字段');
  assert.match(fn, /只回一次/, '日志要能看出这是合批');
  // 全文件仍然只有一个发送文字的循环
  const hits = bridge.match(/for line in bubbles:/g) || [];
  assert.equal(hits.length, 1, '合批不能引入第二个 bubbles 循环');
});

test('网关认识 batch 字段，并交给 bot', () => {
  const gw = fs.readFileSync(path.join(root, 'src', 'adapters', 'gateway.js'), 'utf8');
  assert.match(gw, /batch_messages/, '要认 batch / messages / batch_messages 三种写法');
  assert.match(gw, /batch: batch\.map/, '要归一化成一个数组交下去');
  // bot.normalize 的白名单里也得有，否则会被丢掉
  const botSrc = fs.readFileSync(path.join(root, 'src', 'bot.js'), 'utf8');
  assert.match(botSrc, /batch: Array\.isArray\(msg\.batch\)/, 'bot.normalize 要保留 batch');
  assert.match(botSrc, /recordBurst\(/, '要把 batch 里前面的几条记进历史');
  assert.match(botSrc, /burstFocus\(/, '要按在意值排一下谁先接');
});

/* ---------------- 记忆归纳：半天一次 ---------------- */

test('归纳默认半天一次，闸门只推迟不丢内容', () => {
  const cfg = DEFAULT_CONFIG;
  assert.equal(cfg.profile.insightEveryHours, 12, '默认 12 小时');
  const botSrc = fs.readFileSync(path.join(root, 'src', 'bot.js'), 'utf8');
  assert.match(botSrc, /cfg\.insightEveryHours/, '要读这个配置');
  assert.match(botSrc, /const waitMs = Math\.max\(quietMs, gateLeft\)/, '闸门与安静期取更长的那个');
  // 0 = 关掉闸门
  assert.match(botSrc, /everyHours > 0 \? everyHours \* 3600 \* 1000 : 0/, '0 = 关掉');
});
