'use strict';

/**
 * 通过好友申请的命令链路（2026-11-22 检查报告 P1-01）。
 *
 * 原来的 bug：`src/bot.js` 的 accept 分支永远传 `names: []`，
 * 桥接端 `accept_friend_requests([])` 循环不执行 → 一条都同意不了，
 * 回执却说「能通过的都通过」。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Bot, extractCommand } = require('../src/bot');
const { DEFAULT_CONFIG } = require('../src/config');
const { Store } = require('../src/memory');
const friends = require('../src/friends');

const TEST_CLOCK = () => new Date(2026, 4, 1, 15, 0, 0);

function makeBot(enqueueAction) {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.persona.master = { names: ['Master'], wxids: ['wxid_test_master'] };
  cfg.admin = { spell: 'test-spell', minutes: 30, allowAll: false };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-accept-'));
  const store = new Store({ file: path.join(dir, 'store.json'), limits: cfg.memory });
  const bot = new Bot({
    now: TEST_CLOCK, config: cfg, store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null, mockChunkDelayMs: 0, enqueueAction,
  });
  bot._cleanup = () => {
    try { store.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  return bot;
}

const masterMsg = (text) => ({
  platform: 'web', chatId: 's1', chatType: 'private',
  senderId: 'wxid_test_master', senderName: 'Master', text,
});

test('「通过好友」命令不再传空列表：改成 auto 标记，由桥接自己挑', async () => {
  const queued = [];
  const bot = makeBot((kind, payload) => {
    queued.push({ kind, payload });
    return { item: { id: 'a1' }, deduped: false };
  });
  const out = await bot.decide(masterMsg('通过好友'));
  assert.equal(out.action, 'command');
  assert.equal(out.commandType, 'accept');
  assert.equal(queued.length, 1);
  assert.equal(queued[0].kind, 'accept');
  assert.deepEqual(queued[0].payload.names, [], '命令没点名具体的人');
  assert.equal(queued[0].payload.auto, true, '必须让桥接知道要自己去读列表挑');
  assert.match(queued[0].payload.dedupeKey, /^accept:/);
  // 回执不能是假承诺
  assert.doesNotMatch(out.text, /已经排上.*一条都/);
  bot._cleanup();
});

test('「通过好友 A」这种点名也能带上名单', async () => {
  const queued = [];
  const bot = makeBot((kind, payload) => {
    queued.push({ kind, payload });
    return { item: { id: 'a1' }, deduped: false };
  });
  const out = await bot.decide(masterMsg('通过好友 小明'));
  assert.equal(out.commandType, 'accept');
  assert.deepEqual(queued[0].payload.names, ['小明']);
  assert.equal(queued[0].payload.auto, undefined, '点名了就不用 auto');
  assert.match(out.text, /小明/);
  bot._cleanup();
});

test('pickAcceptable(manual:true) 绕过 autoAccept 总开关，但黑名单照样生效', () => {
  const cfg = { friend: { autoAccept: false, denyKeywords: ['广告'] } };
  const rows = ['A我是A', '广告商我是广告商'];
  // 自动路径：autoAccept 没开 → 一条都不同意
  assert.equal(friends.pickAcceptable(cfg, rows).accept.length, 0);
  // 主人明确下令：A 放行，广告商仍被黑名单挡住
  const manual = friends.pickAcceptable(cfg, rows, { manual: true });
  assert.deepEqual(manual.accept.map((x) => x.name), ['A']);
  assert.deepEqual(manual.skip.map((x) => x.reason), ['deny_keyword']);
});

test('pickAcceptable(manual:true) 仍然不管已过期 / 已添加的申请', () => {
  const cfg = { friend: {} };
  const rows = ['A我是A', 'L.我是L.已添加', '程天乐我是程天乐已过期'];
  const manual = friends.pickAcceptable(cfg, rows, { manual: true });
  assert.deepEqual(manual.accept.map((x) => x.status), ['pending']);
  assert.deepEqual(manual.skip.map((x) => x.status).sort(), ['added', 'expired']);
});

test('extractCommand 认得「通过好友」的各种说法', () => {
  assert.equal(extractCommand('通过好友').type, 'accept');
  assert.equal(extractCommand('同意好友申请').type, 'accept');
  assert.equal(extractCommand('通过一下好友').type, 'accept');
});
