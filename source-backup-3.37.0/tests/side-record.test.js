'use strict';


// 测试固定时钟：作息门控（白天不回群消息是特性）不该让测试随运行时刻飘
const TEST_CLOCK = () => new Date(2026, 4, 1, 15, 0, 0);
/**
 * 侧面记录：群里别人聊到第三个人的生日 / 长相 / 住处，也记进那个人的档案。
 *
 * 用户诉求原话（2026-11-09）：「检查可以侧面记录，每个人的生日发送祝福语（记在档案里）」。
 * 以前只有当事人自己开口（「我生日是 3 月 14 日」）才记得住，旁听时白白丢了。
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

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-side-'));
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.persona.master = { names: ['Master'], wxids: ['wxid_master'] };
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  const bot = new Bot({
    now: TEST_CLOCK, config,
    store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null,
    profileBook,
  });
  return {
    bot,
    profileBook,
    cleanup() {
      store.close();
      profileBook.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const groupMsg = (text, extra = {}) => ({
  platform: 'wechat',
  chatId: 'wechat:g:1@chatroom',
  chatType: 'group',
  chatTitle: '测试群',
  senderId: 'wxid_talker',
  senderName: '八卦王',
  text,
  ...extra,
});

test('群里别人说「阿螈生日是 5 月 20 日」，记进阿螈的档案（不是说话人的）', async () => {
  const { bot, profileBook, cleanup } = makeEnv();
  try {
    profileBook.upsert({ platform: 'wechat', uid: 'wxid_ayuan', name: '阿螈' });
    await bot.handle(groupMsg('阿螈生日是 5 月 20 日'));
    assert.equal(profileBook.find({ platform: 'wechat', uid: 'wxid_ayuan' }).birthday, '05-20');
    // 说话人自己的生日不该被写上
    const talker = profileBook.find({ platform: 'wechat', uid: 'wxid_talker' });
    assert.equal(talker.birthday || '', '', '不能把别人的生日记到说话人头上');
  } finally {
    cleanup();
  }
});

test('「5 月 20 号是小明的生日」这种倒装句也认', async () => {
  const { bot, profileBook, cleanup } = makeEnv();
  try {
    profileBook.upsert({ platform: 'wechat', uid: 'wxid_xm', name: '小明' });
    await bot.handle(groupMsg('5月20号是小明的生日'));
    assert.equal(profileBook.find({ platform: 'wechat', uid: 'wxid_xm' }).birthday, '05-20');
  } finally {
    cleanup();
  }
});

test('旁听来的性别 / 身高 / 住处也记进那个人的档案', async () => {
  const { bot, profileBook, cleanup } = makeEnv();
  try {
    profileBook.upsert({ platform: 'wechat', uid: 'wxid_ayuan', name: '阿螈' });
    await bot.handle(groupMsg('阿螈是女生'));
    await bot.handle(groupMsg('阿螈身高一米六五'));
    await bot.handle(groupMsg('阿螈住在杭州'));
    const p = profileBook.find({ platform: 'wechat', uid: 'wxid_ayuan' });
    assert.equal(p.gender, '女');
    assert.equal(p.height, 165);
    assert.equal(p.location, '杭州');
  } finally {
    cleanup();
  }
});

test('一句话连说好几件事：逐个小句都记下来', async () => {
  const { bot, profileBook, cleanup } = makeEnv();
  try {
    await bot.handle(groupMsg('我一米八二，我住在成都，我是男生'));
    const me = profileBook.find({ platform: 'wechat', uid: 'wxid_talker' });
    assert.equal(me.gender, '男');
    assert.equal(me.height, 182);
    assert.equal(me.location, '成都');
  } finally {
    cleanup();
  }
});

test('「我生日 7 月 9 号，记得啊」带语气词也认', async () => {
  const { bot, profileBook, cleanup } = makeEnv();
  try {
    await bot.handle(groupMsg('我生日 7 月 9 号，记得啊'));
    assert.equal(profileBook.find({ platform: 'wechat', uid: 'wxid_talker' }).birthday, '07-09');
  } finally {
    cleanup();
  }
});

test('旁听不新造人物：没档案的人提到的信息不落库', async () => {
  const { bot, profileBook, cleanup } = makeEnv();
  try {
    await bot.handle(groupMsg('没档案的人生日是 5 月 1 日'));
    // 说话人自己会被照常建档（这本来就有），但被提到的第三个人不能凭空冒出来
    assert.equal(profileBook.find({ name: '没档案的人' }), null, '不该凭空冒出一个人');
    const talker = profileBook.find({ platform: 'wechat', uid: 'wxid_talker' });
    assert.equal(talker.birthday || '', '', '别人的生日不能记到说话人头上');
  } finally {
    cleanup();
  }
});

test('旁听不覆盖已经填好的字段（手填优先）', async () => {
  const { bot, profileBook, cleanup } = makeEnv();
  try {
    profileBook.upsert({
      platform: 'wechat', uid: 'wxid_ayuan', name: '阿螈',
      birthday: '01-01', gender: '女', height: 160, location: '北京',
    });
    await bot.handle(groupMsg('阿螈生日是 2 月 2 号'));
    await bot.handle(groupMsg('阿螈身高一米七五'));
    await bot.handle(groupMsg('阿螈住在上海'));
    const p = profileBook.find({ platform: 'wechat', uid: 'wxid_ayuan' });
    assert.equal(p.birthday, '01-01');
    assert.equal(p.height, 160);
    assert.equal(p.location, '北京');
  } finally {
    cleanup();
  }
});

test('代词不算第三个人：「他生日是…」「你生日是…」都别乱记', async () => {
  const { bot, profileBook, cleanup } = makeEnv();
  try {
    profileBook.upsert({ platform: 'wechat', uid: 'wxid_ayuan', name: '阿螈' });
    await bot.handle(groupMsg('他生日是 5 月 20 日'));
    await bot.handle(groupMsg('你生日是 6 月 1 日'));
    // 谁都不该被写上
    for (const p of profileBook.list()) {
      assert.equal(p.birthday || '', '', `${p.name} 不该被代词句记上生日`);
    }
  } finally {
    cleanup();
  }
});

test('旁听记下会写日志，方便回查是谁说的', async () => {
  const lines = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-side-log-'));
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.persona.master = { names: ['Master'], wxids: ['wxid_master'] };
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  const bot = new Bot({
    now: TEST_CLOCK, config,
    store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: { info: (m) => lines.push(String(m)), warn: () => {}, error: () => {}, debug: () => {} },
    profileBook,
  });
  try {
    profileBook.upsert({ platform: 'wechat', uid: 'wxid_ayuan', name: '阿螈' });
    await bot.handle(groupMsg('阿螈生日是 5 月 20 日'));
    assert.ok(
      lines.some((l) => l.includes('旁听记下') && l.includes('阿螈') && l.includes('八卦王')),
      '日志要说清记了谁的什么、听谁说的：' + lines.join(' | ')
    );
  } finally {
    store.close();
    profileBook.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
