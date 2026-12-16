'use strict';


// 测试固定时钟：作息门控（白天不回群消息是特性）不该让测试随运行时刻飘
const TEST_CLOCK = () => new Date(2026, 4, 1, 15, 0, 0);
/**
 * 「在，怎么啦」不要乱刷：
 *   - 群里没 @ 她、她只是还在接话窗口里，对方发个「。」→ 不接
 *   - 真被 @ 了却只发标点 → 回一个同频短反应，不再背「在，怎么啦」
 *   - 进群/撤回/拍一拍这类系统提示 → 当通知，不接话
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Bot } = require('../src/bot');
const { Store } = require('../src/memory');
const { DEFAULT_CONFIG } = require('../src/config');

function makeBot() {
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-bare-'));
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const bot = new Bot({
    now: TEST_CLOCK, config,
    store,
    logger: null,
    mockChunkDelayMs: 0,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
  });
  return {
    bot,
    store,
    cleanup() {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const g = (text, extra = {}) => ({
  platform: 'wechat',
  chatId: 'g-bare',
  chatType: 'group',
  senderId: 'wxid_a',
  senderName: '路人',
  text,
  chatTitle: '深海鱼塘',
  ...extra,
});

const BANNED = ['在，怎么啦', '在，怎么了', '在呢主人，怎么啦'];

test('群里没被叫到、只发一个句号：不接话，也不回「在，怎么啦」', async () => {
  const { bot, cleanup } = makeBot();
  const r = await bot.decide(g('。'));
  assert.notEqual(r.action, 'reply');
  assert.ok(!BANNED.includes(r.canned), '不该冒「在，怎么啦」');
  cleanup();
});

test('被 @ 了但只发标点：回短反应，不用「在，怎么啦」', async () => {
  const { bot, cleanup } = makeBot();
  const r = await bot.decide(g('。', { atMe: true }));
  assert.equal(r.action, 'reply');
  assert.equal(r.reason, 'bare_mention');
  assert.ok(!BANNED.includes(r.canned), `不该是「${r.canned}」`);
  assert.ok(String(r.canned).length <= 5, '应该是一两个字的短反应');
  cleanup();
});

test('连着被 @ 空消息也不念同一句', async () => {
  const { bot, cleanup } = makeBot();
  const seen = [];
  for (let i = 0; i < 4; i += 1) {
    const r = await bot.decide(g('。', { atMe: true }));
    if (r.action === 'reply') {
      seen.push(r.canned);
      bot.finalize(r, r.canned);
    }
  }
  assert.ok(seen.length >= 2);
  assert.ok(!seen.some((x) => BANNED.includes(x)));
  // 相邻两条不能一模一样（同一句连发两遍就像复读机）
  for (let i = 1; i < seen.length; i += 1) {
    assert.notEqual(seen[i], seen[i - 1], `第 ${i} 条又重复了上一句`);
  }
  cleanup();
});

test('私聊只发句号：也不再说「在，怎么了」', async () => {
  const { bot, cleanup } = makeBot();
  const r = await bot.decide({
    platform: 'wechat',
    chatId: 'u-bare',
    chatType: 'private',
    senderId: 'wxid_friend',
    senderName: '老王',
    text: '。',
  });
  assert.equal(r.action, 'reply');
  assert.ok(!BANNED.includes(r.canned));
  cleanup();
});

test('进群 / 撤回 / 拍一拍这类系统提示一律不接话', async () => {
  const { bot, cleanup } = makeBot();
  const notices = [
    '<示例用户名>邀请李四加入了群聊',
    '"老王" 撤回了一条消息',
    '"老王" 拍了拍我',
    '你已添加了老王，现在可以开始聊天了',
    '以上是打招呼的内容',
  ];
  for (const text of notices) {
    const r = await bot.decide(g(text));
    assert.equal(r.action, 'ignore', `「${text}」不该回复`);
    assert.equal(r.reason, 'system_notice');
  }
  cleanup();
});
