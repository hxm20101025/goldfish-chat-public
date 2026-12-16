'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { Store } = require('../src/memory');
const { Bot } = require('../src/bot');
const { loadConfig } = require('../src/config');
const control = require('../src/control');

function makeBot() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ctl-'));
  const config = loadConfig();
  config.paths = { ...config.paths, dataDir: tmp, personaFile: path.join(tmp, 'persona.json') };
  config.persona.master = { names: ['主人'], wxids: ['wxid_master'] };
  config.control = { enabled: true, blockedPeople: [], refuseAll: false, refuseSpeak: false, refuseLine: '晚点再说' };
  const store = new Store({ file: path.join(tmp, 'memory.json'), limits: config.memory });
  const logger = { info: () => {}, warn: () => {}, error: () => {} };
  const llm = { isMock: true, provider: 'fake', providerLabel: 'fake', model: 'fake', complete: async () => '', reload: () => {} };
  const bot = new Bot({ config, store, llm, logger, now: () => new Date(1000000) });
  const cleanup = () => fs.rmSync(tmp, { recursive: true, force: true });
  return { bot, config, tmp, cleanup };
}

function admin(text, mentionedNames) {
  const { bot, config, cleanup } = makeBot();
  const nowMs = 1000000;
  const r = bot.handleAdmin({
    msg: { platform: 'wechat', chatId: 'c', chatType: 'private', senderId: 'wxid_master', senderName: '主人' },
    clean: { text },
    key: 'wechat:u:c',
    state: { adminUntil: nowMs + 3600000 },
    isMaster: true,
    nowMs,
    mentionedNames,
  });
  const c = control.normalizeControl(config);
  const out = { said: r ? r.text : '', blocked: c.blockedPeople.slice(), refuseAll: c.refuseAll };
  cleanup();
  return out;
}

test('微信命令：不要跟某某聊天 → 加进名单', () => {
  const r = admin('不要跟眭儒恩聊天');
  assert.match(r.said, /不理「眭儒恩」/);
  assert.deepEqual(r.blocked, ['眭儒恩']);
});

test('微信命令：别跟某某说话了 → 名字不会带「说话」', () => {
  const r = admin('别跟<已脱敏-姓名>说话了');
  assert.deepEqual(r.blocked, ['<已脱敏-姓名>']);
});

test('微信命令：不要理某某聊天 → 也认', () => {
  assert.deepEqual(admin('不要理小明聊天').blocked, ['小明']);
});

test('微信命令：不要理他@某人 → 拉黑被 @ 的人，不是把「他」当名字（m01842）', () => {
  // 2026-11-28 事故：主人群聊里说「不要理他@*死李俊一」，cmdText 把 @提及剥掉，
  // 只剩「不要理他」，结果「他」被当成名字写进名单，真正的目标 @*死李俊一 丢了。
  // 修法：抓到代词时用这条消息里唯一被 @ 的人兜底。
  const r = admin('不要理他', ['*死李俊一']);
  assert.match(r.said, /不理「\*死李俊一」/);
  assert.deepEqual(r.blocked, ['*死李俊一']);
  assert.ok(!r.blocked.includes('他'), '绝不能把代词「他」写进名单');
});

test('微信命令：代词没有 @任何人 → 不拉黑（不能把「他」当名字）', () => {
  const r = admin('不要理他', []);
  assert.deepEqual(r.blocked, [], '没有明确目标时宁可不认');
});

test('微信命令：可以跟他聊了@某人 → 从名单里去掉被 @ 的人', () => {
  const { bot, config, cleanup } = makeBot();
  config.control.blockedPeople = ['*死李俊一'];
  const nowMs = 1000000;
  const r = bot.handleAdmin({
    msg: { platform: 'wechat', chatId: 'c', chatType: 'private', senderId: 'wxid_master', senderName: '主人' },
    clean: { text: '可以跟他聊了' },
    key: 'wechat:u:c',
    state: { adminUntil: nowMs + 3600000 },
    isMaster: true,
    nowMs,
    mentionedNames: ['*死李俊一'],
  });
  assert.match(r.text, /可以跟「\*死李俊一」聊了/);
  assert.deepEqual(control.normalizeControl(config).blockedPeople, []);
  cleanup();
});

test('微信命令：可以跟某某聊了 → 从名单里去掉', () => {
  const { bot, config, cleanup } = makeBot();
  config.control.blockedPeople = ['眭儒恩', '<已脱敏-姓名>'];
  const r = bot.handleAdmin({
    msg: { platform: 'wechat', chatId: 'c', chatType: 'private', senderId: 'wxid_master', senderName: '主人' },
    clean: { text: '可以跟眭儒恩聊了' },
    key: 'wechat:u:c',
    state: { adminUntil: 2000000 },
    isMaster: true,
    nowMs: 1000000,
  });
  assert.match(r.text, /可以跟「眭儒恩」聊了/);
  assert.deepEqual(control.normalizeControl(config).blockedPeople, ['<已脱敏-姓名>']);
  cleanup();
});

test('微信命令：谁都别聊了 → refuseAll 打开', () => {
  const r = admin('谁都别聊了');
  assert.equal(r.refuseAll, true);
});

test('微信命令：可以聊了 → 全部放开', () => {
  const r = admin('可以聊了');
  assert.equal(r.refuseAll, false);
  assert.deepEqual(r.blocked, []);
});

test('微信命令：不理谁了 → 报当前名单', () => {
  const { bot, config, cleanup } = makeBot();
  config.control.blockedPeople = ['A', 'B'];
  const r = bot.handleAdmin({
    msg: { platform: 'wechat', chatId: 'c', chatType: 'private', senderId: 'wxid_master', senderName: '主人' },
    clean: { text: '不理谁了' },
    key: 'wechat:u:c',
    state: { adminUntil: 2000000 },
    isMaster: true,
    nowMs: 1000000,
  });
  assert.match(r.text, /A、B/);
  cleanup();
});

test('非主人不能用这些命令', () => {
  const { bot, config, cleanup } = makeBot();
  const r = bot.handleAdmin({
    msg: { platform: 'wechat', chatId: 'c', chatType: 'private', senderId: 'wxid_x', senderName: '路人' },
    clean: { text: '不要跟眭儒恩聊天' },
    key: 'wechat:u:c',
    state: { adminUntil: 0 },
    isMaster: false,
    nowMs: 1000000,
  });
  assert.equal(r, null, '非主人既不该改名单，也不该得到回应');
  assert.deepEqual(control.normalizeControl(config).blockedPeople, []);
  cleanup();
});
