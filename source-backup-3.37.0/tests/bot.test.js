'use strict';


// 测试固定时钟：作息门控（白天不回群消息是特性）不该让测试随运行时刻飘
const TEST_CLOCK = () => new Date(2026, 4, 1, 15, 0, 0);
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Bot, extractCommand } = require('../src/bot');
const { Store } = require('../src/memory');
const { DEFAULT_CONFIG } = require('../src/config');
const { ProfileBook } = require('../src/profiles');
const { MemoryCurve } = require('../src/ebbinghaus');
const noteSync = require('../src/noteSync');
const personaStore = require('../src/personaStore');

function makeConfig(overrides = {}) {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  if (overrides.group) Object.assign(cfg.group, overrides.group);
  if (overrides.chat) Object.assign(cfg.chat, overrides.chat);
  if (overrides.memory) Object.assign(cfg.memory, overrides.memory);
  // 测试里固定主人和魔咒，不依赖开源默认值
  cfg.persona.master = { names: ['Master'], wxids: ['wxid_test_master'] };
  cfg.admin = { spell: 'test-spell', minutes: 30, allowAll: false };
  return cfg;
}

function makeBot({ config = makeConfig(), llm, linkReader = null, enqueueAction = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-bot-'));
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const mockLlm = llm || { isMock: true, model: 'mock', reload() {}, describe() { return {}; } };
  const bot = new Bot({ now: TEST_CLOCK, config, store, llm: mockLlm, logger: null, mockChunkDelayMs: 0, linkReader, enqueueAction });
  return {
    bot,
    store,
    config,
    cleanup() {
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const privateMsg = (text, extra = {}) => ({
  platform: 'web',
  chatId: 's1',
  chatType: 'private',
  senderId: 'u1',
  senderName: '小海',
  text,
  ...extra,
});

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

test('私聊一定会回复，并把回复写进记忆', async () => {
  const { bot, store, cleanup } = makeBot();
  const decision = await bot.decide(privateMsg('在吗'));
  assert.equal(decision.action, 'reply');
  assert.equal(decision.mock, true);
  assert.ok(decision.text.length > 0);
  const bubbles = bot.finalize(decision, decision.text);
  // 「一定会回复」不等于「一定有文字气泡」：长回复整段转语音时 bubbles 是空的，
  // 回复在 attachments 的 voice 里（19:25 用户拍板的去重行为）。
  const atts = decision.attachments || [];
  assert.ok(
    (Array.isArray(bubbles) && bubbles.length >= 1) || atts.some((a) => a.type === 'voice'),
    '既没有文字气泡也没有语音附件，这条等于没回',
  );
  const msgs = store.messages(decision.key, 10);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[1].role, 'assistant');
  cleanup();
});

test('群聊里没被叫到就只看不说，但会旁听记住上下文', async () => {
  const { bot, store, cleanup } = makeBot();
  const decision = await bot.decide(groupMsg('今天加班好累'));
  assert.equal(decision.action, 'ignore');
  assert.equal(decision.reason, 'not_addressed');
  assert.equal(store.messages(decision.key, 10).length, 1);
  cleanup();
});

test('@ 或叫名字会触发回复，且回复里不该带 @ 前缀', async () => {
  const { bot, cleanup } = makeBot();
  const a = await bot.decide(groupMsg('@鲸鲸 在吗', { atMe: true }));
  assert.equal(a.action, 'reply');
  assert.ok(!a.msg.cleanText.includes('@'));
  const b = await bot.decide(groupMsg('鲸娘，你觉得呢'));
  assert.equal(b.action, 'reply');
  assert.equal(b.msg.cleanText, '你觉得呢');
  cleanup();
});

test('重复消息 id 会被去重', async () => {
  const { bot, cleanup } = makeBot();
  const first = await bot.decide(privateMsg('你好', { msgId: 'x1' }));
  bot.finalize(first, first.text);
  const second = await bot.decide(privateMsg('你好', { msgId: 'x1' }));
  assert.equal(second.action, 'ignore');
  assert.equal(second.reason, 'duplicate');
  cleanup();
});

test('闭麦 / 开麦 命令生效', async () => {
  const { bot, cleanup } = makeBot();
  // 2026-12-09 修复（P1 越权）：群里的闭麦会影响所有人，只有主人能做；
  // 所以这条用例里发命令的人必须是主人（以前用「阿螈」这个路人也能给全群静音）。
  const masterMsg = (text, extra = {}) => groupMsg(text, { senderId: 'wxid_test_master', senderName: 'Master', ...extra });
  const mute = await bot.decide(masterMsg('@鲸鲸 闭麦 1', { atMe: true }));
  assert.equal(mute.action, 'command');
  assert.equal(mute.commandType, 'mute');
  const during = await bot.decide(groupMsg('@鲸鲸 在吗', { atMe: true }));
  assert.equal(during.action, 'ignore');
  assert.equal(during.reason, 'muted');
  const unmute = await bot.decide(masterMsg('@鲸鲸 开麦', { atMe: true }));
  assert.equal(unmute.commandType, 'unmute');
  const after = await bot.decide(groupMsg('@鲸鲸 在吗', { atMe: true }));
  assert.equal(after.action, 'reply');
  cleanup();
});

test('群里路人不能静音全群（2026-12-09 越权修复）', async () => {
  const { bot, cleanup } = makeBot();
  const denied = await bot.decide(groupMsg('@鲸鲸 安静', { atMe: true }));
  assert.equal(denied.action, 'command');
  assert.match(denied.text, /只有主人/);
  // 静音没生效：下一条正常人说话她照常回
  const after = await bot.decide(groupMsg('@鲸鲸 在吗', { atMe: true }));
  assert.notEqual(after.reason, 'muted');
  cleanup();
});

test('记住 / 查看记忆 / 忘掉', async () => {
  const { bot, store, cleanup } = makeBot();
  const remember = await bot.decide(privateMsg('记住：我怕黑'));
  assert.equal(remember.action, 'command');
  assert.equal(remember.commandType, 'remember');
  const notes = store.listNotes(remember.key);
  assert.equal(notes[0].notes[0], '我怕黑');

  const memory = await bot.decide(privateMsg('你记得我什么'));
  assert.equal(memory.commandType, 'memory');
  assert.match(memory.text, /怕黑/);

  const forget = await bot.decide(privateMsg('忘掉怕黑'));
  assert.equal(forget.commandType, 'forget');
  assert.equal(store.listNotes(forget.key).length, 0);
  cleanup();
});

test('可以改昵称，并写进提示词', async () => {
  const { bot, store, cleanup } = makeBot();
  const res = await bot.decide(privateMsg('叫我小海豚'));
  assert.equal(res.commandType, 'name');
  const decision = await bot.decide(privateMsg('你好呀'));
  assert.match(decision.system, /小海豚/);
  assert.equal(store.profile(decision.key, 'u1').nickname, '小海豚');
  assert.equal(store.displayName(decision.key, 'u1'), '小海豚');
  cleanup();
});

test('群里 @ 她才回应「闭麦」这类自然语言命令；/ 命令随时可用', async () => {
  const { bot, cleanup } = makeBot();
  const natural = await bot.decide(groupMsg('安静'));
  assert.equal(natural.action, 'ignore'); // 没叫她，不理会
  const slash = await bot.decide(groupMsg('/help'));
  assert.equal(slash.action, 'command');
  assert.equal(slash.commandType, 'help');
  cleanup();
});

test('命令识别覆盖常见写法', () => {
  assert.equal(extractCommand('/memory').type, 'memory');
  assert.equal(extractCommand('帮助').type, 'help');
  assert.equal(extractCommand('我叫阿海').type, 'name');
  assert.equal(extractCommand('我叫阿海').arg, '阿海');
  assert.equal(extractCommand('记住：喜欢猫').arg, '喜欢猫');
  assert.equal(extractCommand('闭麦').type, 'mute');
  assert.equal(extractCommand('闭麦 10 分钟').arg, '10');
  assert.equal(extractCommand('今天天气不错'), null);
});

test('差遣类命令识别：拍一拍 / 发朋友圈 / 加好友 / 通过 / 看朋友圈', () => {
  const poke = extractCommand('拍一拍 <示例用户名>');
  assert.equal(poke.type, 'poke');
  assert.equal(poke.arg, '<示例用户名>');
  assert.equal(extractCommand('鲸鲸，戳一下 李四').arg, '李四');

  const m1 = extractCommand('发个朋友圈');
  assert.equal(m1.type, 'moments');
  assert.equal(m1.arg, '', '不写正文就让服务端现生成');
  assert.equal(extractCommand('鲸鲸，发个朋友圈：今天好累').arg, '今天好累');
  assert.equal(extractCommand('发条朋友圈吧').arg, '', '语气词不算正文');

  assert.equal(extractCommand('加好友 wxid_abc123').arg, 'wxid_abc123');
  assert.equal(extractCommand('通过好友').type, 'accept');
  assert.equal(extractCommand('看看朋友圈').type, 'read-moments');
  assert.equal(extractCommand('我想发个朋友圈'), null, '正常聊天不能被误判成命令');
});

test('差遣类命令只有主人能触发', async () => {
  const queued = [];
  const { bot, cleanup } = makeBot({
    enqueueAction: (kind, payload) => {
      queued.push({ kind, payload });
      return { item: { id: 'a1' }, deduped: false };
    },
  });
  // 普通人（群里被 @ 到）说「拍一拍 <示例用户名>」：拒绝，不排队
  const denied = await bot.decide(groupMsg('@鲸鲸 拍一拍 <示例用户名>', { atMe: true }));
  assert.equal(denied.action, 'command');
  assert.match(denied.text, /只有主人/);
  assert.equal(queued.length, 0);
  cleanup();
});

test('主人说一句就去干：拍一拍 / 发朋友圈 / 看朋友圈 / 通过好友', async () => {
  const queued = [];
  const { bot, cleanup } = makeBot({
    enqueueAction: (kind, payload) => {
      queued.push({ kind, payload });
      return { item: { id: 'a' + queued.length }, deduped: false };
    },
  });
  const master = (text) => privateMsg(text, { senderId: 'wxid_test_master', senderName: 'Master' });

  const poke = await bot.decide(master('鲸鲸，拍一拍 <示例用户名>'));
  assert.equal(poke.action, 'command');
  assert.equal(poke.commandType, 'poke');
  assert.deepEqual(queued[0], { kind: 'poke', payload: { who: '<示例用户名>', dedupeKey: 'poke:<示例用户名>' } });

  const moments = await bot.decide(master('发个朋友圈：今天画完稿了'));
  assert.equal(moments.commandType, 'moments');
  assert.equal(queued[1].kind, 'moments');
  assert.equal(queued[1].payload.text, '今天画完稿了');

  const read = await bot.decide(master('看看朋友圈'));
  assert.equal(read.commandType, 'read-moments');
  assert.equal(queued[2].kind, 'read-moments');

  const accept = await bot.decide(master('通过好友'));
  assert.equal(accept.commandType, 'accept');
  assert.equal(queued[3].kind, 'accept');
  cleanup();
});

test('只 @ 不说话会给一个可爱的回应', async () => {
  const { bot, cleanup } = makeBot();
  const decision = await bot.decide(groupMsg('@鲸鲸', { atMe: true }));
  assert.equal(decision.action, 'reply');
  assert.ok(decision.canned.length > 0);
  cleanup();
});

test('真实模式下：会组装群聊上下文并调用模型', async () => {
  const captured = {};
  const llm = {
    isMock: false,
    model: 'deepseek-chat',
    reload() {},
    async complete({ system, turns }) {
      captured.system = system;
      captured.turns = turns;
      return '咕噜~ 收到啦，我在的。';
    },
  };
  const { bot, store, cleanup } = makeBot({ llm });
  const first = await bot.decide(groupMsg('今天加班好累'));
  assert.equal(first.action, 'ignore');
  const decision = await bot.decide(groupMsg('@鲸鲸 你说呢', { atMe: true }));
  assert.equal(decision.action, 'reply');
  assert.equal(decision.mock, false);
  const result = await bot.handle(groupMsg('@鲸鲸 那你呢', { atMe: true }));
  assert.equal(result.action, 'reply');
  // reply 现在等于真正发出去的文本（波浪号会被清掉），不再是模型原文
  assert.match(result.reply, /收到啦，我在的/);
  assert.doesNotMatch(result.reply, /~/);
  assert.ok(result.bubbles.join('').includes('收到啦'));
  assert.match(captured.system, /深海鱼塘/);
  const joined = captured.turns.map((t) => t.content).join('\n');
  assert.match(joined, /阿螈/);
  assert.match(joined, /加班好累/);
  const msgs = store.messages(decision.key, 20);
  assert.ok(msgs.some((m) => m.role === 'assistant' && m.text.includes('收到啦')));
  cleanup();
});

test('长回复会被拆成多条气泡（群聊更短）', async () => {
  const longText = '海沟深处其实很安静。只有鲸歌和气泡在慢慢往上飘。你要是累了，就想象自己泡在温水里。';
  const llm = {
    isMock: false,
    model: 'deepseek-chat',
    reload() {},
    async complete() {
      return longText;
    },
  };
  const { bot, cleanup } = makeBot({ llm, config: makeConfig({ chat: { groupMaxChars: 20, privateMaxChars: 20, maxBubbles: 2 }, tts: { enabled: false } }) });
  const result = await bot.handle(groupMsg('@鲸鲸 讲点深海的', { atMe: true }));
  assert.equal(result.action, 'reply');
  // 用户 2026-11-19 的要求：长文本要拆成多条分开发，所以这里不再受 maxBubbles=2 限制，
  // 而是按 longBubbleCap（默认 5）拆；断成 3 句就该是 3 条。
  assert.ok(result.bubbles.length >= 2, '长回复要拆开，实际 ' + JSON.stringify(result.bubbles));
  assert.ok(result.bubbles.length <= 5, '最多 longBubbleCap 条，实际 ' + JSON.stringify(result.bubbles));
  assert.ok(result.bubbles.join('').length > 0);
  cleanup();
});

test('冷却时间内的主动接话会被跳过，@ 她可以突破冷却', async () => {
  const config = makeConfig({ group: { freeChat: true, freeChatChance: 1, cooldownSec: 600, requireAt: true } });
  const rng = () => 0; // 概率必中
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-bot-'));
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const bot = new Bot({ now: TEST_CLOCK, config, store, llm: { isMock: true, model: 'mock' }, logger: null, rng, mockChunkDelayMs: 0 });
  const first = await bot.decide(groupMsg('今天天气不错'));
  assert.equal(first.action, 'reply');
  assert.equal(first.reason, 'free_chat');
  bot.finalize(first, first.text);
  const second = await bot.decide(groupMsg('是啊挺暖和的'));
  assert.equal(second.action, 'ignore');
  const addressed = await bot.decide(groupMsg('@鲸鲸 你觉得呢', { atMe: true }));
  assert.equal(addressed.action, 'reply');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('主人在群里不 @ 也会回复（masterAlwaysReply=true），其他人不会', async () => {
  const { bot, cleanup } = makeBot({ config: makeConfig({ group: { masterAlwaysReply: true } }) });
  const master = await bot.decide(groupMsg('今天中午吃啥', { senderName: 'Master', senderId: 'wxid_test_master' }));
  assert.equal(master.action, 'reply');
  assert.equal(master.reason, 'master');

  const other = await bot.decide(groupMsg('今天中午吃啥', { senderName: '路人甲', senderId: 'u999' }));
  assert.equal(other.action, 'ignore');
  cleanup();
});

test('主人私聊会带上主人设定，普通人有关系边界', async () => {
  const { bot, cleanup } = makeBot();
  const m = await bot.decide(privateMsg('我饿了', { senderName: 'Master', senderId: 'wxid_test_master' }));
  assert.equal(m.action, 'reply');
  assert.match(m.system, /【主人】/);
  const o = await bot.decide(privateMsg('我饿了', { senderName: '路人甲', senderId: 'u999' }));
  assert.match(o.system, /关系边界/);
  cleanup();
});

test('消息里有链接时会先读链接，并把内容写进提示词', async () => {
  const linkReader = async (url) => ({ ok: true, url, kind: 'video', title: '猫猫跳舞视频', description: '一只猫在跳舞' });
  const { bot, cleanup } = makeBot({ linkReader });
  const d = await bot.decide(privateMsg('这个视频好好笑 https://v.douyin.com/abc123/ 哈哈哈哈'));
  assert.equal(d.action, 'reply');
  assert.match(d.system, /对方发的链接/);
  assert.match(d.system, /猫猫跳舞视频/);
  cleanup();
});

test('链接读不到时也不会崩', async () => {
  const linkReader = async (url) => ({ ok: false, url, kind: 'web', error: 'timeout' });
  const { bot, cleanup } = makeBot({ linkReader });
  const d = await bot.decide(privateMsg('看这个 https://example.com/x'));
  assert.equal(d.action, 'reply');
  assert.match(d.system, /打不开|对方发的链接/);
  cleanup();
});

test('魔咒：主人输入才生效，其他人输入无效', async () => {
  const { bot, cleanup } = makeBot();
  const denied = await bot.decide(privateMsg('test-spell', { senderName: '路人甲', senderId: 'u999' }));
  assert.equal(denied.action, 'ignore');
  assert.equal(denied.reason, 'not_owner');

  const ok = await bot.decide(privateMsg('test-spell', { senderName: 'Master', senderId: 'wxid_test_master' }));
  assert.equal(ok.action, 'command');
  assert.equal(ok.commandType, 'admin_spell');
  assert.match(ok.text, /管理员权限/);
  assert.ok(bot.store.getState(ok.key).adminUntil > TEST_CLOCK().getTime());
  const texts = bot.store.messages(ok.key, 20).map((m) => m.text).join('|');
  assert.doesNotMatch(texts, /test-spell/, '魔咒不应留在记忆里');
  cleanup();
});

test('管理员命令：状态 / 演示模式 / 主动接话 / 退出管理', async () => {
  const { bot, config, cleanup } = makeBot();
  const master = (text) => privateMsg(text, { senderName: 'Master', senderId: 'wxid_test_master' });
  await bot.decide(master('test-spell'));

  const st1 = await bot.decide(master('状态'));
  assert.equal(st1.action, 'command');
  assert.equal(st1.commandType, 'admin');
  assert.match(st1.text, /管理员在线/);

  const st2 = await bot.decide(master('演示模式 开'));
  assert.match(st2.text, /演示模式已打开/);

  const st3 = await bot.decide(master('群聊主动接话 开'));
  assert.equal(config.group.freeChat, true);
  assert.match(st3.text, /已打开/);

  const st4 = await bot.decide(master('退出管理'));
  assert.match(st4.text, /已关闭/);
  assert.equal(bot.store.getState(st4.key).adminUntil, 0);

  // 主人永远有管理员权限，退出管理只是清掉计时器
  const normal = await bot.decide(master('状态'));
  assert.equal(normal.commandType, 'admin');
  assert.equal(bot.store.getState(normal.key).adminUntil, 0);
  const chat = await bot.decide(master('在干嘛呢'));
  assert.equal(chat.action, 'reply');
  cleanup();
});

test('管理员权限过期会失效，非主人不能用管理命令', async () => {
  const { bot, cleanup } = makeBot();
  const master = (text) => privateMsg(text, { senderName: 'Master', senderId: 'wxid_test_master' });
  const ok = await bot.decide(master('test-spell'));

  // 同一个聊天里，别人发「状态」不会拿到管理员回复
  const other = await bot.decide(privateMsg('状态', { senderName: '路人甲', senderId: 'u999' }));
  assert.notEqual(other.commandType, 'admin');

  // 主人不受计时器影响：过期了照样是管理员
  bot.store.getState(ok.key).adminUntil = TEST_CLOCK().getTime() - 1000;
  const expired = await bot.decide(master('状态'));
  assert.equal(expired.commandType, 'admin');
  cleanup();
});

test('管理员可以随时调语态 / 长度 / 能力，并写进提示词', async () => {
  const { bot, config, cleanup } = makeBot();
  const master = (text) => privateMsg(text, { senderName: 'Master', senderId: 'wxid_test_master' });
  await bot.decide(master('test-spell'));

  const tone = await bot.decide(master('语气 高冷'));
  assert.match(tone.text, /高冷/);
  assert.equal(config.persona.stylePreset, '高冷');

  const style = await bot.decide(master('语态 回复别超过一句，别用省略号'));
  assert.match(style.text, /记下了/);
  assert.equal(config.persona.styleText, '回复别超过一句，别用省略号');

  const len = await bot.decide(master('长度 群聊 30'));
  assert.equal(config.chat.groupMaxChars, 30);

  const emoji = await bot.decide(master('颜文字 关'));
  assert.equal(config.persona.emojiLevel, '关');

  const ab = await bot.decide(master('能力 链接 关'));
  assert.equal(config.links.enabled, false);
  const ab2 = await bot.decide(master('能力 主动接话 开'));
  assert.equal(config.group.freeChat, true);

  // 下一句普通聊天，提示词里应带上刚定的人设
  const next = await bot.decide(master('在干嘛'));
  assert.match(next.system, /主人给你定的说话方式/);
  assert.match(next.system, /高冷/);
  assert.match(next.system, /回复别超过一句/);

  // 恢复默认
  const reset = await bot.decide(master('恢复默认'));
  assert.match(reset.text, /默认/);
  assert.equal(config.persona.stylePreset, '');
  assert.equal(config.chat.groupMaxChars, 70);
  assert.equal(config.links.enabled, true);
  cleanup();
});

test('主人的语态命令直接生效（不用先开魔咒）', async () => {
  const { bot, config, cleanup } = makeBot();
  // 主人的话无条件执行：不需要魔咒
  const r = await bot.decide(privateMsg('语态 说脏话', { senderName: 'Master', senderId: 'wxid_test_master' }));
  assert.equal(r.action, 'command');
  assert.equal(config.persona.styleText, '说脏话');

  // 但普通人发同样的命令不生效
  const other = await bot.decide(privateMsg('语态 说脏话', { senderName: '路人甲', senderId: 'u999' }));
  assert.notEqual(other.commandType, 'admin');
  cleanup();
});

test('管理员可以按群名禁言，禁言后那个群完全不说话', async () => {
  const { bot, config, cleanup } = makeBot();
  const master = (text) => privateMsg(text, { senderName: 'Master', senderId: 'wxid_test_master' });
  await bot.decide(master('test-spell'));

  const r = await bot.decide(master('别在鼠标群说话'));
  assert.match(r.text, /鼠标/);
  assert.deepEqual(config.group.mutedGroups, ['鼠标']);

  const g = await bot.decide(groupMsg('今天聊啥', { chatTitle: '鼠标' }));
  assert.equal(g.action, 'ignore');
  assert.equal(g.reason, 'muted_group');

  const g2 = await bot.decide(groupMsg('@鲸鲸 在吗', { chatTitle: '别的群' }));
  assert.equal(g2.action, 'reply');

  const u = await bot.decide(master('解除禁言 鼠标'));
  assert.equal(config.group.mutedGroups.length, 0);
  cleanup();
});

test('主人说禁言直接生效，不用先开魔咒', async () => {
  const { bot, config, cleanup } = makeBot();
  const r = await bot.decide(privateMsg('别在鼠标群说话', { senderName: 'Master', senderId: 'wxid_test_master' }));
  assert.equal(r.action, 'command');
  assert.deepEqual(config.group.mutedGroups, ['鼠标']);

  // 普通人说同样的话：不执行，也不改配置
  const other = await bot.decide(privateMsg('别在键盘群说话', { senderName: '路人甲', senderId: 'u999' }));
  assert.notEqual(other.commandType, 'admin');
  assert.deepEqual(config.group.mutedGroups, ['鼠标']);
  cleanup();
});

test('讨论类问题会标记为 discussion，普通闲聊不会', async () => {
  const { bot, cleanup } = makeBot();
  const d1 = await bot.decide(privateMsg('你觉得人应该追求稳定还是冒险'));
  assert.equal(d1.msg.discussion, true);
  // 换个聊天对象：讨论模式的 10 分钟粘性只作用于原会话
  const d2 = await bot.decide(privateMsg('在吗', { chatId: 's2' }));
  assert.equal(d2.msg.discussion, false);
  cleanup();
});

test('管理员能调上下文长度和人味（情绪/主动/观点）', async () => {
  const { bot, config, cleanup } = makeBot();
  const master = (text) => privateMsg(text, { senderName: 'Master', senderId: 'wxid_test_master' });
  await bot.decide(master('test-spell'));

  const r1 = await bot.decide(master('上下文 20'));
  assert.match(r1.text, /20/);
  assert.equal(config.chat.historyTurns, 20);

  const r2 = await bot.decide(master('人味 低'));
  assert.match(r2.text, /低/);
  assert.equal(config.persona.emotions, false);
  assert.equal(config.persona.proactive, false);
  assert.equal(config.persona.opinions, false);

  const next = await bot.decide(master('在吗'));
  assert.match(next.system, /别明显表露情绪/);

  const r3 = await bot.decide(master('人味 高'));
  assert.equal(config.persona.emotions, true);
  assert.equal(config.persona.proactive, true);
  cleanup();
});

test('普通人把昵称改成主人名也不能提权', async () => {
  const { bot, cleanup } = makeBot();
  const stranger = (text) => privateMsg(text, { senderName: '路人甲', senderId: 'u999' });
  const renamed = await bot.decide(stranger('叫我 Master'));
  assert.equal(renamed.commandType, 'name');
  const spell = await bot.decide(stranger('test-spell'));
  assert.equal(spell.action, 'ignore');
  assert.equal(spell.reason, 'not_owner');
  cleanup();
});

test('主人骂她也不会进入回怼库', async () => {
  const { bot, cleanup } = makeBot();
  const result = await bot.handle(groupMsg('@鲸鲸 傻逼', {
    atMe: true,
    senderName: 'Master',
    senderId: 'wxid_test_master',
  }));
  assert.equal(result.action, 'reply');
  assert.notEqual(result.reason, 'clapback');
  cleanup();
});

test('接话窗口只跟同一个人，不抢别人聊天', async () => {
  const { bot, cleanup } = makeBot();
  await bot.decide(groupMsg('@鲸鲸', { atMe: true, senderName: '甲', senderId: 'u-a' }));
  const same = await bot.decide(groupMsg('为什么不行', { senderName: '甲', senderId: 'u-a' }));
  assert.equal(same.action, 'reply');
  const other = await bot.decide(groupMsg('你吃饭了吗', { senderName: '乙', senderId: 'u-b' }));
  assert.equal(other.action, 'ignore');
  assert.equal(other.reason, 'engaged_side_chatter');
  cleanup();
});

test('同名群友单独 @ 时只恢复自己的上一条问题', async () => {
  const { bot, store, cleanup } = makeBot();
  await bot.decide(groupMsg('甲的问题是什么', { senderName: '同名', senderId: 'u-a' }));
  await bot.decide(groupMsg('乙的问题是什么', { senderName: '同名', senderId: 'u-b' }));
  const recovered = await bot.decide(groupMsg('@鲸鲸', { atMe: true, senderName: '同名', senderId: 'u-a' }));
  // 2026-11-26 复查修复（R3 D03）：恢复的旧问题挂在这个字段上，不再覆盖 cleanText ——
  // 覆盖会让「@鲸鲸」这一下把 3 分钟前的旧消息重新记一遍、重新抽事实。
  assert.equal(recovered.msg.replyToRecalled, '甲的问题是什么');
  assert.equal(recovered.msg.cleanText || '', '', '正文不该被旧问题覆盖');
  // 记忆里也不能多出一条重复的旧问题
  const key = recovered.key;
  const mine = store.messages(key, 20).filter((m) => m.role === 'user' && m.text === '甲的问题是什么');
  assert.equal(mine.length, 1, '旧问题只该有一条记录，@ 一下不能再记一遍');
  cleanup();
});

test('「记住 xxx」同时写进档案小事和遗忘曲线（记录小事也按曲线显示）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-remember-'));
  const config = makeConfig();
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  const curve = new MemoryCurve({ file: path.join(dir, 'curve.json'), config: {} });
  curve.onForget = (item) => noteSync.onCurveForgetNote(profileBook, item);
  const bot = new Bot({
    now: TEST_CLOCK, config,
    store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null,
    profileBook,
    memoryCurve: curve,
  });
  try {
    const r = await bot.handle(privateMsg('记住：我怕黑'));
    assert.equal(r.action, 'reply');
    assert.match(r.reply, /记住啦/);

    // 旧小本本还写（兼容「记忆」命令 / 弹窗）
    const key = bot.sessionKey(privateMsg(''));
    assert.ok(store.listNotes(key).some((x) => x.notes.includes('我怕黑')));

    // 档案「小事」里出现了这条
    const person = profileBook.find({ platform: 'web', uid: 'u1', name: '小海' });
    assert.ok(person, '自动建档');
    assert.ok((person.notes || []).includes('我怕黑'), '档案小事应有「我怕黑」');

    // 遗忘曲线里是 note（跟着人走），而不是旧的 manual
    const item = curve.items.find((x) => x.text === '我怕黑');
    assert.ok(item, '曲线里应有这条');
    assert.equal(item.kind, 'note');
    assert.equal(item.scope, 'person');
    assert.equal(item.importance, 3);

    // 档案页的「小事 × 曲线」明细能把它带出来（带保留率）
    const details = noteSync.noteCurveDetails(curve, person);
    assert.equal(details.length, 1);
    assert.ok(details[0].retention > 0 && details[0].retention <= 1);
  } finally {
    store.close();
    profileBook.close();
    curve.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- 档案自动归纳的开关（2026-11-07 修的默认关闭 bug） ---------------- */
// 事故：config.json 没写 profile 段时，afterReply 里的 `!cfg.autoSummarize && !cfg.llmScore`
// 把 undefined 当成 false，等于「默认关闭」——档案页显示开着，实际从来没自动归纳过。
function makeInsightBot(profilePatch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-insight-'));
  const config = makeConfig();
  if (profilePatch === undefined) delete config.profile; // 模拟「没写 profile 段」
  else config.profile = profilePatch;
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: config.profile || {} });
  const curve = new MemoryCurve({ file: path.join(dir, 'curve.json'), config: {} });
  const bot = new Bot({
    now: TEST_CLOCK, config,
    store,
    // 不是演示模式，才可能走到归纳调度（isMock=true 会被 afterReply 直接跳过）
    llm: { isMock: false, model: 'test', reload() {}, complete: async () => '{}' },
    logger: null,
    profileBook,
    memoryCurve: curve,
  });
  const person = profileBook.observe({ platform: 'web', uid: 'u1', name: '小海', text: '你好呀' });
  return {
    bot, person, store, profileBook, curve, dir,
    cleanup() { store.close(); profileBook.close(); curve.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('档案自动归纳默认开：config 没写 profile 段时也会调度（不被当成关闭）', () => {
  const { bot, person, cleanup } = makeInsightBot(undefined);
  try {
    bot.afterReply(privateMsg('谢谢你呀'));
    const st = bot._insight.get(person.id);
    assert.ok(st && st.pending >= 1, '空 profile 下 afterReply 也要累加归纳计数');
  } finally {
    cleanup();
  }
});

test('档案自动归纳：两个开关都显式关掉才不跑', () => {
  const { bot, person, cleanup } = makeInsightBot({ autoSummarize: false, llmScore: false });
  try {
    bot.afterReply(privateMsg('谢谢你呀'));
    assert.equal(bot._insight.get(person.id), undefined, '都关掉时不调度归纳');
  } finally {
    cleanup();
  }
});

test('档案自动归纳：只关一个开关仍会跑（另一项还在生效）', () => {
  const { bot, person, cleanup } = makeInsightBot({ autoSummarize: false });
  try {
    bot.afterReply(privateMsg('谢谢你呀'));
    const st = bot._insight.get(person.id);
    assert.ok(st && st.pending >= 1, 'llmScore 仍开，归纳调度要跑');
  } finally {
    cleanup();
  }
});

/* ---- 任务3：发送规则（硬性不回 / 重要回复概率 / 在意值加权） ---- */

function makeRuleBot({ rng = () => 0, group = {}, noReply = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-rule-'));
  const config = makeConfig({ group: { freeChat: true, freeChatChance: 1, cooldownSec: 0, ...group } });
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  const curve = new MemoryCurve({ file: path.join(dir, 'curve.json'), config: {} });
  const bot = new Bot({
    now: TEST_CLOCK, config, store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null, rng, profileBook, memoryCurve: curve, mockChunkDelayMs: 0,
  });
  const person = profileBook.observe({ platform: 'web', uid: 'u2', name: '阿螈', text: '在的' });
  if (noReply) profileBook.upsert({ id: person.id, noReply: true });
  return {
    bot, person, profileBook, curve, dir,
    cleanup() { store.close(); profileBook.close(); curve.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('硬性规则：档案里设了「不回TA消息」，群里 @ 她也不理，但记忆照常记', async () => {
  const { bot, cleanup } = makeRuleBot({ noReply: true });
  try {
    const d = await bot.decide(groupMsg('@鲸鲸 在吗', { atMe: true }));
    assert.equal(d.action, 'ignore');
    assert.equal(d.reason, 'person_no_reply');
    // 不回话，但不装没看见：消息还是记进上下文了
    assert.ok(d.msg, '消息对象还在，旁听记忆不受影响');
  } finally {
    cleanup();
  }
});

test('群记忆按人区分：同一个人说的话记在他名下，图省事不能都写「他说」', async () => {
  const { bot, curve, cleanup } = makeRuleBot({ group: { freeChat: true, freeChatChance: 0 } });
  try {
    for (const line of ['我打的是 25 磅，后来换 27 磅了', '27 磅还容易断线，不过手感确实硬']) {
      await bot.decide(groupMsg(line));
    }
    // 记忆里的说话人是真名，不是写死的「他说」
    const mine = curve.items.filter((it) => it.uid === 'u2');
    assert.ok(mine.length >= 2, `应该有至少 2 条群记忆，实际 ${mine.length}`);
    for (const it of mine) {
      assert.equal(it.name, '阿螈', '记忆条目要带说话人名字');
      assert.doesNotMatch(it.text, /^(他|她)说[:：]/, '文本里不该再写死「他说」');
      assert.equal(it.scope, 'person', '群里的记忆跟着人走');
    }
    assert.ok(mine.some((it) => it.text.includes('25 磅')), '内容要保留原话');
  } finally {
    cleanup();
  }
});

test('图片/表情包的系统白描不进记忆', async () => {
  const { bot, curve, cleanup } = makeRuleBot({ group: { freeChat: true, freeChatChance: 0 } });
  try {
    await bot.decide(groupMsg('（对方刚刚新发了一个表情包，内容是：一个汉堡和一只狗的表情包。）'));
    await bot.decide(groupMsg('（对方发了一张图片，图里是：这是一张空白图片，没有任何可识别的内容。）'));
    await bot.decide(groupMsg('我打的是 25 磅，后来换 27 磅了'));
    const texts = curve.items.map((it) => it.text);
    assert.ok(!texts.some((t) => /表情包|空白图片|无法进行转写/.test(t)), `白描不该进记忆：${texts.join('｜')}`);
    assert.ok(texts.some((t) => t.includes('25 磅')), '真正说的话要记下来');
  } finally {
    cleanup();
  }
});

test('硬性规则：私聊也不回；主人自己不受「不回TA」限制', async () => {
  const { bot, cleanup } = makeRuleBot({ noReply: true });
  try {
    const d = await bot.decide(privateMsg('在吗', { senderId: 'u2', senderName: '阿螈' }));
    assert.equal(d.action, 'ignore');
    assert.equal(d.reason, 'person_no_reply');

    const master = await bot.decide(privateMsg('今天有点累', { senderId: 'wxid_test_master', senderName: 'Master' }));
    assert.equal(master.action, 'reply');
  } finally {
    cleanup();
  }
});

test('重要回复概率：正经问题按 importantChance 接话，闲聊才看 freeChatChance', async () => {
  // rng=0 → 概率必中；freeChatChance 给 0，只有 important 分支能醒来
  const { bot, cleanup } = makeRuleBot({ group: { freeChatChance: 0, importantChance: 0.9 } });
  try {
    const d = await bot.decide(groupMsg('请问明天几点开会？'));
    assert.equal(d.reason, 'important_msg');
    const d2 = await bot.decide(groupMsg('哈哈哈哈笑死我了'));
    assert.equal(d2.reason, 'not_addressed', '闲聊不走重要分支');
  } finally {
    cleanup();
  }
});

test('在意值加权：越在意的人越容易接 TA 的茬', async () => {
  // rng=0.75：陌生人(heart=0)概率 0.4 → 不醒；满在意(heart=100)概率翻倍封顶 → 醒
  const { bot, person, cleanup } = makeRuleBot({ rng: () => 0.75 });
  try {
    const stranger = await bot.decide(groupMsg('今天天气还行'));
    assert.equal(stranger.reason, 'not_addressed');
  } finally {
    cleanup();
  }
  const { bot: bot2, person: p2, cleanup: cleanup2 } = makeRuleBot({ rng: () => 0.75 });
  try {
    p2.heart = 100; // 聊得多 → 在意值高（noteRecall 会涨，这里直接顶满做对照）
    const loved = await bot2.decide(groupMsg('今天天气还行'));
    assert.equal(loved.reason, 'free_chat');
  } finally {
    cleanup2();
  }
});

test('群聊每小时上限真的会拦：闲聊不再接，但 @ 她仍然回', async () => {
  const { bot, cleanup } = makeRuleBot({ group: { freeChat: true, freeChatChance: 1, maxRepliesPerHour: 2 } });
  try {
    const key = 'web:g:g1';
    const st = bot.store.getState(key);
    const now = TEST_CLOCK().getTime();
    st.replyTimes = [now - 60 * 1000, now - 30 * 1000];
    const chat = await bot.decide(groupMsg('哈哈哈哈笑死我了'));
    assert.equal(chat.action, 'ignore');
    assert.equal(chat.reason, 'hour_cap', '这一小时已经回满 2 条，闲聊不再接');
    const called = await bot.decide(groupMsg('@鲸鲸 在吗', { atMe: true }));
    assert.equal(called.action, 'reply', '明确 @ 她不受上限影响');
    assert.equal(called.reason, 'addressed');
  } finally {
    cleanup();
  }
});

test('刷屏后 quietMinutes 真的安静：换话题也不回，过了静默期才恢复', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-spam-'));
  let clock = new Date(2026, 4, 1, 15, 0, 0).getTime();
  const config = makeConfig({ group: { freeChat: false } });
  config.repeat = { enabled: true, sameTimes: 3, punctTimes: 3, windowMinutes: 15, quietMinutes: 10 };
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const bot = new Bot({
    now: () => new Date(clock), config, store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null, mockChunkDelayMs: 0,
  });
  try {
    assert.equal((await bot.decide(privateMsg('在吗'))).action, 'reply');
    assert.equal((await bot.decide(privateMsg('在吗'))).action, 'reply');
    const third = await bot.decide(privateMsg('在吗'));
    assert.equal(third.reason, 'repeat_spam_same', '连发三次同一条：这条不理');
    clock += 60000;
    const switched = await bot.decide(privateMsg('换个话题，你今天吃啥了'));
    assert.equal(switched.reason, 'repeat_spam_quiet', '安静期内换话题也不回（以前这里会立刻接话）');
    assert.equal(switched.action, 'ignore');
    clock += 11 * 60000;
    const later = await bot.decide(privateMsg('我吃了碗面'));
    assert.equal(later.action, 'reply', '安静期过了照常聊，不是黑名单');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('刷屏静默只针对刷屏的人：群里别人说话不受影响', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-spam2-'));
  let clock = new Date(2026, 4, 1, 15, 0, 0).getTime();
  const config = makeConfig({ group: { freeChat: true, freeChatChance: 0 } });
  config.repeat = { enabled: true, sameTimes: 3, punctTimes: 3, windowMinutes: 15, quietMinutes: 10 };
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const bot = new Bot({
    now: () => new Date(clock), config, store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null, mockChunkDelayMs: 0,
  });
  try {
    for (let i = 0; i < 3; i += 1) await bot.decide(groupMsg('在吗', { atMe: true }));
    clock += 60000;
    const other = await bot.decide(groupMsg('@鲸鲸 你看看这个', { atMe: true, senderId: 'u3', senderName: '别人' }));
    assert.equal(other.action, 'reply', '别人 @ 她照样回');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('内容完全不同的连发也算刷屏：一分钟 12 条，最后那条会被记成刷屏并安静下来', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-burst-'));
  const clock = new Date(2026, 4, 1, 15, 0, 0).getTime();
  const config = makeConfig();
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const bot = new Bot({
    now: () => new Date(clock), config, store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null, mockChunkDelayMs: 0,
  });
  const lines = ['在吗', '今天好热', '你在干嘛', '吃了吗', '理我一下', '喂',
    '说话呀', '人呢', '我等你', '快点', '别装死', '最后一句'];
  try {
    let burst = null;
    for (const text of lines) {
      const r = await bot.decide(privateMsg(text));
      if (r.action === 'reply') bot.finalize(r, '嗯');
      if (r.reason === 'repeat_spam_burst') { burst = r; break; }
    }
    assert.ok(burst, '12 条不同内容的连发应该被判成刷屏（判定要真的能数满 12 条，不能只取 12 条历史后永远差一条）');
    // 判成刷屏之后要留安静期：换句话也不回
    const after = await bot.decide(privateMsg('我是真的有话想说'));
    assert.equal(after.reason, 'repeat_spam_quiet');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('聊天里说了「我生日是 X 月 X 日」，她自己记进档案（不用手填）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-bday-'));
  const config = makeConfig();
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  const bot = new Bot({
    now: TEST_CLOCK, config,
    store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null,
    profileBook,
  });
  try {
    const r = await bot.handle(privateMsg('我生日是 3 月 14 日'));
    assert.equal(r.action, 'reply');
    const person = profileBook.find({ platform: 'web', uid: 'u1' });
    assert.ok(person, '应该自动建档');
    assert.equal(person.birthday, '03-14');

    // 说别人的生日不能记成 TA 自己的
    await bot.handle(privateMsg('我女朋友生日是 5 月 20 日'));
    assert.equal(profileBook.find({ platform: 'web', uid: 'u1' }).birthday, '03-14');
  } finally {
    store.close();
    profileBook.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('群聊里说的话也进同一份档案：转到私聊时她照样记得', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sync-'));
  const config = makeConfig();
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  const bot = new Bot({
    now: TEST_CLOCK, config,
    store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null,
    profileBook,
  });
  try {
    // 群聊里阿螈自己说了生日（同一个微信号，群里和私聊是同一份档案）
    await bot.handle({
      platform: 'wechat',
      chatId: 'wechat:g:123@chatroom',
      chatType: 'group',
      chatTitle: '深海鱼塘',
      senderId: 'wxid_yuan',
      senderName: '阿螈',
      text: '我生日是 3 月 14 日',
    });
    const inGroup = profileBook.find({ platform: 'wechat', uid: 'wxid_yuan' });
    assert.ok(inGroup, '群聊里说话的人也要建档');
    assert.equal(inGroup.birthday, '03-14', '群聊里说的生日同样记进档案');

    // 同一个人来私聊：档案是同一份，生日还在
    const r = await bot.handle({
      platform: 'wechat',
      chatId: 'wechat:u:wxid_yuan',
      chatType: 'private',
      senderId: 'wxid_yuan',
      senderName: '阿螈',
      text: '在吗',
    });
    assert.equal(r.action, 'reply');
    const dmPerson = profileBook.find({ platform: 'wechat', uid: 'wxid_yuan' });
    assert.equal(dmPerson.id, inGroup.id, '群里和私聊应该是同一个人、同一份档案');
    assert.equal(dmPerson.birthday, '03-14');

    // 档案块（写进提示词的那段）里也要有生日——她私聊时照样记得
    const relaxed = profileBook.upsert({ id: dmPerson.id, tagline: '常来鱼塘聊天的人' });
    const block = profileBook.block(relaxed);
    assert.ok(block.includes('03-14') || block.includes('3 月 14'), '私聊的档案块里要有生日：' + block);
  } finally {
    store.close();
    profileBook.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TA 自己说「我是女生 / 一米六五 / 住在成都」，外观当场记进档案', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-look-'));
  const config = makeConfig();
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  const bot = new Bot({
    now: TEST_CLOCK, config,
    store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null,
    profileBook,
  });
  try {
    await bot.handle(privateMsg('我是女生'));
    await bot.handle(privateMsg('我一米六五'));
    await bot.handle(privateMsg('我住在成都'));
    const p = profileBook.find({ platform: 'web', uid: 'u1' });
    assert.ok(p, '应该自动建档');
    assert.equal(p.gender, '女');
    assert.equal(p.height, 165);
    assert.equal(p.location, '成都');
    // 别人的身高不能记成 TA 的
    await bot.handle(privateMsg('我哥一米九'));
    assert.equal(profileBook.find({ platform: 'web', uid: 'u1' }).height, 165);
    // 说法偏了也不瞎记
    await bot.handle(privateMsg('今天好累啊'));
    assert.equal(profileBook.find({ platform: 'web', uid: 'u1' }).gender, '女');
  } finally {
    store.close();
    profileBook.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('识图不再自动补外观：微信里发来的图不进档案（2026-11-27 用户要求）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-lookimg-'));
  const config = makeConfig();
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  const bot = new Bot({
    now: TEST_CLOCK, config,
    store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null,
    profileBook,
  });
  try {
    // 桥接把图片转成这种文本；以前会把「黑框眼镜」写进外观，现在**不写**了：
    // 表情包/梗图/别人的照片混在一起，越攒越脏。外貌改到「人物档案」页手动传照片。
    await bot.handle(privateMsg('（对方发了一张图片，图里是：一个短发、戴黑框眼镜的男生，穿深灰外套，站在便利店门口）'));
    const p = profileBook.find({ platform: 'web', uid: 'u1' });
    assert.equal(String((p && p.appearance) || ''), '', '微信图片描述不该再写进外观：' + (p && p.appearance));

    // 再来一张也不写（不是「只在空着时写一次」）
    await bot.handle(privateMsg('（对方发了一张图片，图里是：一个长发女生，穿红裙子）'));
    const p2 = profileBook.find({ platform: 'web', uid: 'u1' });
    assert.equal(String((p2 && p2.appearance) || ''), '', '第二张图也不该写：' + (p2 && p2.appearance));

    // 但「TA 自己嘴上说的」照记（这条能力不能一起丢掉）
    await bot.handle(privateMsg('我好看吗'));
    const p3 = profileBook.find({ platform: 'web', uid: 'u1' });
    assert.ok(String((p3 && p3.appearance) || '').includes('会问别人自己好不好看'), '自己说的话还是要记：' + (p3 && p3.appearance));
  } finally {
    store.close();
    profileBook.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('档案里的 lookFromVision 开关不再控制图片写外观（默认就是关）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-lookimg3-'));
  const config = makeConfig();
  const store3 = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const book3 = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: { lookFromVision: true } });
  const bot3 = new Bot({
    now: TEST_CLOCK, config,
    store: store3,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null,
    profileBook: book3,
  });
  try {
    // 就算有人把开关打开，也不再从聊天图片里写外观 —— 那条路径已经删了
    await bot3.handle(privateMsg('（对方发了一张图片，图里是：一个戴帽子的女生，穿白T恤）'));
    const r = book3.find({ platform: 'web', uid: 'u1' });
    assert.equal(String((r && r.appearance) || ''), '', '开关打开也不该从聊天图里补外观');
  } finally {
    store3.close();
    book3.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('「我好看吗」「我真好看」记进档案：这是 TA 对长相的态度，不丢', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-looktalk-'));
  const config = makeConfig();
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  const bot = new Bot({
    now: TEST_CLOCK, config, store, logger: null, profileBook,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
  });
  try {
    await bot.handle(privateMsg('我好看吗'));
    let p = profileBook.find({ platform: 'web', uid: 'u1' });
    assert.ok(p.appearance.includes('会问别人自己好不好看'), '问好不好看要记下：' + (p && p.appearance));

    // 重复说同一件事不重复堆叠
    const first = p.appearance;
    await bot.handle(privateMsg('我好看吗'));
    p = profileBook.find({ platform: 'web', uid: 'u1' });
    assert.equal(p.appearance, first, '同一句说两遍不该记两条：' + p.appearance);

    // 自己夸自己也是一条信息，接在后面
    await bot.handle(privateMsg('我真好看真好看'));
    p = profileBook.find({ platform: 'web', uid: 'u1' });
    assert.ok(p.appearance.includes('觉得自己好看'), '自夸要记下：' + p.appearance);
    assert.ok(p.appearance.includes('会问别人自己好不好看'), '之前那条要留着');
  } finally {
    store.close();
    profileBook.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('小A发图说「这是小B」：图片描述不再进档案（外貌只在档案页上传）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-lookowner-'));
  const config = makeConfig();
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  const bot = new Bot({
    now: TEST_CLOCK, config, store, logger: null, profileBook,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
  });
  try {
    // 小B 先有档案
    const b = profileBook.observe({ platform: 'web', uid: 'uB', name: '小B', text: '在' });
    assert.ok(b && b.id);

    // 2026-11-27 用户要求：微信里发来的图片不再自动识别外貌，
    // 所以「小A发一张图＋这是小B」两个人都不会多出外观。
    await bot.handle(groupMsg('（对方发了一张图片，图里是：一个戴金丝眼镜、短发、穿米色风衣的女生）', { senderId: 'u1', senderName: '小A' }));
    await bot.handle(groupMsg('这是小B', { senderId: 'u1', senderName: '小A' }));

    const a = profileBook.find({ platform: 'web', uid: 'u1' });
    const after = profileBook.find({ platform: 'web', uid: 'uB' });
    assert.ok(!String((after && after.appearance) || '').includes('金丝眼镜'), '图片描述不该记到小B：' + (after && after.appearance));
    assert.ok(!String((a && a.appearance) || '').includes('金丝眼镜'), '图片描述也不该记到小A：' + (a && a.appearance));

    // 「这是小B」本身不能凭空造人
    assert.equal(profileBook.find({ platform: 'web', name: '小B' }).id, b.id);
  } finally {
    store.close();
    profileBook.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('夸别人好看记到那个人名下，不是记到自己头上', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-lookpraise-'));
  const config = makeConfig();
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const profileBook = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  const bot = new Bot({
    now: TEST_CLOCK, config, store, logger: null, profileBook,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
  });
  try {
    profileBook.observe({ platform: 'web', uid: 'uB', name: '小B', text: '在' });
    await bot.handle(groupMsg('小B真好看', { senderId: 'u1', senderName: '小A' }));

    const b = profileBook.find({ platform: 'web', uid: 'uB' });
    assert.ok(b.appearance.includes('小A'), '要记下是谁夸的：' + (b && b.appearance));
    // 说话的人自己名下不该多出这条
    const a = profileBook.find({ platform: 'web', uid: 'u1' });
    assert.ok(!String(a.appearance || '').includes('被小A夸'), '夸的人自己不该被夸：' + (a && a.appearance));

    // 不认识的名字不建档
    const before = profileBook.list().length;
    await bot.handle(groupMsg('查无此人真好看', { senderId: 'u1', senderName: '小A' }));
    assert.equal(profileBook.list().length, before, '不认识的人不能凭空建档');
  } finally {
    store.close();
    profileBook.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
/* ---------------- 2026-11-21：主人消息可以关掉模型生成 ---------------- */

test('主人消息可以关掉模型生成（chat.masterReply=false）', async () => {
  const calls = { n: 0 };
  const llm = {
    isMock: false,
    complete: async () => { calls.n++; return '模型回复'; },
    reload() {}, describe() { return {}; },
  };
  const master = (text) => privateMsg(text, { senderId: 'wxid_test_master', senderName: 'Master' });

  // 默认开：主人消息照常调模型
  const on = makeBot({ llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } } });
  try {
    const r = await on.bot.handle(master('在吗'));
    assert.equal(r.action, 'reply');
    assert.notEqual(r.reason, 'master_reply_off');
  } finally { on.cleanup(); }

  // 关掉 + 配固定文案：一次模型调用都不产生，回的是固定话
  const off = makeBot({ config: makeConfig({ chat: { masterReply: false, masterAutoReply: '在忙，稍等~' } }), llm });
  try {
    const r = await off.bot.handle(master('在吗'));
    assert.equal(r.action, 'reply');
    assert.equal(r.reason, 'master_reply_off');
    assert.match(r.reply, /在忙/);
    assert.equal(calls.n, 0, '不能产生模型调用');
  } finally { off.cleanup(); }

  // 关掉 + 没配文案：完全不回，也不调模型
  const silent = makeBot({ config: makeConfig({ chat: { masterReply: false } }), llm });
  try {
    const r = await silent.bot.handle(master('在吗'));
    assert.equal(r.action, 'ignore');
    assert.equal(r.reason, 'master_reply_off');
    assert.equal(calls.n, 0);
  } finally { silent.cleanup(); }

  // 开关只管主人：别人的消息照常生成
  const others = makeBot({ config: makeConfig({ chat: { masterReply: false } }), llm });
  try {
    const r = await others.bot.handle(privateMsg('在吗'));
    assert.notEqual(r.reason, 'master_reply_off');
  } finally { others.cleanup(); }

  // 主人指令不受开关影响：画一张照常点单（不产生模型对话调用）
  const cmds = makeBot({ config: makeConfig({ chat: { masterReply: false, masterAutoReply: '在忙' } }) });
  cmds.config.image = { ...cmds.config.image, enabled: true, apiKey: 'k', provider: 'dashscope' };
  try {
    const r = await cmds.bot.handle(master('画一张你在海边'));
    assert.equal(r.reason, 'command');
    assert.equal(r.commandType, 'draw');
  } finally { cmds.cleanup(); }
});
test('群里「不要理他@某人」→ 拉黑被 @ 的人而不是代词（m01842 全链路）', async () => {
  // 复刻 2026-11-28 事故原话：主人在群里说「不要理他@*死李俊一」。
  // commandText 会剥掉所有 @提及（只剩「不要理他」），必须靠 extractMentionNames
  // 把被 @ 的人捞回来当目标，绝不能把代词「他」写进名单。
  const { bot, config, cleanup } = makeBot();
  const masterGroup = (text) => groupMsg(text, {
    senderId: 'wxid_test_master', senderName: 'Master', atMe: true,
  });
  try {
    const r = await bot.handle(masterGroup('@鲸鲸 不要理他@*死李俊一'));
    assert.match(r.reply, /不理「\*死李俊一」/, '回话要说拉黑的是被 @ 的人');
    const saved = personaStore.summary(config);
    assert.ok((saved.blockedPeople || []).includes('*死李俊一'), '被 @ 的人要进名单');
    assert.ok(!(saved.blockedPeople || []).includes('他'), '代词「他」绝不能进名单');
  } finally { cleanup(); }
});

/* ---------------- 2026-11-21：主人指令说法覆盖（不跟xx讲话 / 光说生成图片） ---------------- */

test('「不跟xx讲话」这种说法也能拉黑，「可以跟xx讲话」能解除', async () => {
  const { bot, config, cleanup } = makeBot();
  const master = (text) => privateMsg(text, { senderId: 'wxid_test_master', senderName: 'Master' });
  try {
    const r1 = await bot.handle(master('不跟眭儒恩讲话'));
    assert.match(r1.reply, /不理「眭儒恩」/);
    const saved = personaStore.summary(config);
    assert.ok((saved.blockedPeople || []).includes('眭儒恩'), '要写进 persona.json 持久化');

    // 「别跟<示例用户名>说话」「不要和李四聊天」这些老说法继续认
    await bot.handle(master('别跟<示例用户名>说话'));
    const saved2 = personaStore.summary(config);
    assert.ok((saved2.blockedPeople || []).includes('<示例用户名>'));

    // 解除
    const r3 = await bot.handle(master('可以跟眭儒恩讲话了'));
    assert.match(r3.reply, /眭儒恩/);
    const saved3 = personaStore.summary(config);
    assert.ok(!(saved3.blockedPeople || []).includes('眭儒恩'), '解除要生效');

    // 「不是跟<示例用户名>聊吗」这种反问不能误伤
    const before = (personaStore.summary(config).blockedPeople || []).length;
    const r4 = await bot.handle(master('不是跟<示例用户名>聊吗'));
    const after = (personaStore.summary(config).blockedPeople || []).length;
    assert.equal(before, after, '反问句不该触发拉黑');
  } finally { cleanup(); }
});

test('光说「生成图片 / 来张照片」没给场景 → 用默认画面，不拿两个字当提示词', async () => {
  const { bot, config, cleanup } = makeBot();
  config.image = { ...config.image, enabled: true, apiKey: 'k', provider: 'dashscope' };
  const master = (text) => privateMsg(text, { senderId: 'wxid_test_master', senderName: 'Master' });
  try {
    const r1 = await bot.handle(master('去生成图片'));
    assert.equal(r1.commandType, 'draw');
    assert.match(r1.image.prompt, /生活照/, '「图片」两个字要换成自然画面');

    const r2 = await bot.handle(master('发张自拍'));
    assert.match(r2.image.prompt, /自拍/, '「自拍」也换默认画面');
  } finally { cleanup(); }
});
/* ---------------- 2026-11-21：句中拍照请求 + 自拍视角 + 实时作息贴合 ---------------- */

test('句中拍照请求：拿着泡面拍张自拍 / 现在发一张自拍 都能触发', () => {
  const c1 = extractCommand('拿着泡面拍张自拍');
  assert.equal(c1.type, 'draw');
  assert.match(c1.arg, /泡面/, '拿的东西要留在画面描述里');

  const c2 = extractCommand('现在发一张自拍');
  assert.equal(c2.type, 'draw');
  assert.match(c2.arg, /自拍/);

  const c3 = extractCommand('来张生活照看看');
  assert.equal(c3.type, 'draw');
  assert.equal(c3.arg, '生活照', '「看看」这类尾巴要摘掉');

  // 陈述句不误伤
  assert.equal(extractCommand('我今天拍了照片很好看'), undefined || null);
});

test('自拍请求 → 近景自拍构图 + 明确不画手机（2026-12-06 去摆拍感）', async () => {
  const { bot, config, cleanup } = makeBot();
  config.image = { ...config.image, enabled: true, apiKey: 'k', provider: 'dashscope' };
  const master = (text) => privateMsg(text, { senderId: 'wxid_test_master', senderName: 'Master' });
  try {
    const r = await bot.handle(master('拿着泡面拍张自拍'));
    assert.equal(r.commandType, 'draw');
    assert.match(r.image.prompt, /泡面/);
    // 旧断言要求 /自拍视角/（前置镜头、手臂伸出）—— 实测会被画成「举着手机摆拍」，
    // 主人原话「不要让他举着手机摆出自拍的感觉」。现在要求近景自拍构图 + 不出现手机。
    assert.match(r.image.prompt, /自拍/);
    assert.match(r.image.prompt, /不出现手机|不出现手臂/, '不许把手机/手臂画进画面');
    assert.ok(!/前置镜头|手臂伸出/.test(r.image.prompt), '不能再要求前置镜头和手臂伸出');
    // bot 侧必须把拍摄感判好传下去，别让服务端再猜一次
    assert.equal(r.image.shotKind, 'selfie', '自拍要在 image.shotKind 里显式标记');
  } finally { cleanup(); }
});
/* ---------------- 2026-11-21：拍照说法全覆盖（用户实测「拍张照看看」没触发） ---------------- */

test('「拍张照看看 / 拍个照 / 拍照」都要识别成拍照命令', () => {
  for (const t of ['拍张照看看', '拍张照', '拍个照', '拍照', '拍照！', '给我拍张照', '发张相片', '来张照片']) {
    const c = extractCommand(t);
    assert.ok(c, `「${t}」应该被识别成命令`);
    assert.equal(c.type, 'draw', `「${t}」应该是 draw`);
    assert.equal(c.arg, '自拍', `「${t}」统一归一成自拍场景`);
  }
  // 陈述句仍然不误伤
  assert.equal(extractCommand('我今天拍了照片很好看'), null);
});
/* ---------------- 2026-11-21：群里必须 @ 人 + 不刷屏 ---------------- */

test('群聊不再条条 @ 人：只在混乱/对喷/自己点名时才 @，私聊永不 @', async () => {
  const { bot, cleanup } = makeBot();
  try {
    // ① 只有一个人说话、普通一问一答 → 不 @（2026-11-27 用户要求「不要老是@人」）
    const r = await bot.handle(groupMsg('鲸鲸你在吗', { atMe: true }));
    assert.equal(r.action, 'reply');
    assert.equal(r.mention, '', '一个人正常聊天不该被 @');
    assert.deepEqual(r.mentionList, [], 'mentionList 也该是空的');
    // 私聊永远不 @
    const p = await bot.handle(privateMsg('在吗'));
    assert.equal(p.mention, '', '私聊不用 @');
    assert.deepEqual(p.mentionList, [], '私聊 mentionList 为空');
  } finally { cleanup(); }
});

test('群里人一多（≥3 个不同的人说话）才真 @ 当前说话人', async () => {
  const { bot, cleanup } = makeBot();
  try {
    const mk = (name, text, uid) => groupMsg(text, { atMe: false, senderName: name, senderId: uid });
    await bot.handle(mk('阿螈', '今天好热', 'u1'));
    await bot.handle(mk('小海', '是啊受不了', 'u2'));
    const r = await bot.handle(mk('启北', '@鲸鲸 你说呢', 'u3'));
    assert.equal(r.action, 'reply');
    assert.equal(r.mention, '启北', '人多的时候要点名，不然不知道在跟谁说');
    assert.deepEqual(r.mentionList, ['启北']);
  } finally { cleanup(); }
});


test('群里一条回复最多拆 groupBubbleCap 条（默认 2，不刷屏）', () => {
  const { bot, cleanup } = makeBot({
    // 关掉语音兜底，否则长回复会整条转语音（bubbles 被清空），测不到「拆几条」
    config: makeConfig({ chat: { longTextSplit: true, longBubbleCap: 5, groupBubbleCap: 2, groupMaxChars: 25, maxBubbles: 2 }, tts: { enabled: false } }),
  });
  try {
    const long = '今天这事我跟你说，'.repeat(60);   // 540 字：私聊按 140 字能拆 4 条、群里被 groupCap 压到 2 条
    const g = { action: 'reply', key: 'g1', msg: { chatType: 'group', chatId: 'g1', senderName: '阿螈' } };
    const gb = bot.finalize(g, long);
    assert.ok(gb.length <= 2, `群里最多 2 条，实际 ${gb.length}`);
    // 群聊每条气泡长度也别失控（别人看着像刷屏）
    for (const b of gb) assert.ok(b.length <= 80, `群里单条别太长，实际 ${b.length} 字`);
  } finally { cleanup(); }
});
