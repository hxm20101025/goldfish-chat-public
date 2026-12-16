'use strict';


// 测试固定时钟：作息门控（白天不回群消息是特性）不该让测试随运行时刻飘
const TEST_CLOCK = () => new Date(2026, 4, 1, 15, 0, 0);
/**
 * 表情包 + 语音条：标记解析、素材库、回复附件通路（服务端这部分只决定「发什么」，真发在桥接里）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stickers = require('../src/stickers');
const { Bot } = require('../src/bot');
const { Store } = require('../src/memory');
const { DEFAULT_CONFIG } = require('../src/config');
const { Gateway } = require('../src/adapters/gateway');
const persona = require('../src/persona');

const root = path.resolve(__dirname, '..');
const bridge = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');

function makeConfig(overrides = {}) {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  Object.assign(cfg.sticker, { chance: 0 });
  Object.assign(cfg.tts, { chance: 0 });
  Object.assign(cfg.chat, { emojiChance: 0 });
  if (overrides.sticker) Object.assign(cfg.sticker, overrides.sticker);
  if (overrides.tts) Object.assign(cfg.tts, overrides.tts);
  cfg.persona.master = { names: ['Master'], wxids: ['wxid_test_master'] };
  cfg.admin = { spell: 'test-spell', minutes: 30, allowAll: false };
  return cfg;
}

function makeLib(config = makeConfig()) {
  return new stickers.StickerLibrary({ dir: stickers.libraryDir(config), logger: null });
}

function makeBot({ config = makeConfig(), llm } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sticker-'));
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const mockLlm = llm || {
    isMock: true, model: 'mock', reload() {}, describe() { return {}; },
    complete: async () => ({ text: '好呀', error: null }),
  };
  const bot = new Bot({ now: TEST_CLOCK, config, store, llm: mockLlm, logger: null, mockChunkDelayMs: 0 });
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

test('默认配置里表情包和语音条都有，而且默认开着', () => {
  assert.ok(DEFAULT_CONFIG.sticker, '缺少 sticker 配置块');
  assert.equal(DEFAULT_CONFIG.sticker.enabled, true);
  assert.ok(DEFAULT_CONFIG.sticker.chance >= 0 && DEFAULT_CONFIG.sticker.chance < 1);
  assert.equal(DEFAULT_CONFIG.sticker.maxPerReply, 1);
  assert.ok(DEFAULT_CONFIG.tts, '缺少 tts 配置块');
  assert.equal(DEFAULT_CONFIG.tts.enabled, true);
  assert.equal(DEFAULT_CONFIG.tts.privateOnly, true, '语音条默认只在私聊发');
  assert.match(DEFAULT_CONFIG.tts.model, /tts/i);
});

test('三种标记写法都认得，全角冒号和【】也算', () => {
  const a = stickers.splitMarkers('开心！[[表情:开心]]');
  assert.equal(a.text, '开心！');
  assert.deepEqual(a.marks, [{ type: 'sticker', value: '开心' }]);

  const b = stickers.splitMarkers('嗯【表情包：生气】');
  assert.equal(b.text, '嗯');
  assert.equal(b.marks[0].type, 'sticker');
  assert.equal(b.marks[0].value, '生气');

  const c = stickers.splitMarkers('[[sticker:happy]]');
  assert.equal(c.marks[0].type, 'sticker');

  const d = stickers.splitMarkers('要不早点睡吧 [[语音:早点睡]]');
  assert.equal(d.text, '要不早点睡吧');
  assert.deepEqual(d.marks, [{ type: 'voice', value: '早点睡' }]);

  const e = stickers.splitMarkers('【语音条：晚安啦】');
  assert.equal(e.marks[0].type, 'voice');
  assert.equal(e.marks[0].value, '晚安啦');
});

test('正文里不会留下标记本身，语音条写全角标点也能清干净', () => {
  const out = stickers.splitMarkers(' 好哦 [[表情:开心]] 那我先睡啦 [[语音:晚安]] ');
  assert.doesNotMatch(out.text, /\[\[/);
  assert.equal(out.text, '好哦 那我先睡啦');
  assert.equal(out.marks.length, 2);
});

test('没有标记就不动正文（普通回复零影响）', () => {
  const out = stickers.splitMarkers('今天想你了，不多说。');
  assert.equal(out.text, '今天想你了，不多说。');
  assert.equal(out.marks.length, 0);
  assert.equal(stickers.hasMarker('今天想你了'), false);
});

test('素材库能扫到默认的 12 档情绪，近义词也能对上', () => {
  // 用临时素材库：用户会随手往 data/stickers 里加图（比如给「高兴」单独建一档），
  // 拿真实目录测别名会把「高兴→开心」这条规则测出假失败。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-lib-'));
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  for (const tag of ['开心', '生气', '无语', '害羞', '委屈', '晚安', '哭', '得意', '疑惑', '比心', '饿', '累']) {
    fs.writeFileSync(path.join(tmp, `${tag}_01.png`), png);
  }
  const lib = new stickers.StickerLibrary({ dir: tmp });
  const tags = lib.tags();
  assert.ok(tags.length >= 8, `素材库太小：${tags.join(',')}`);
  for (const must of ['开心', '生气', '无语', '害羞', '委屈', '晚安']) {
    assert.ok(tags.includes(must), `缺少情绪：${must}`);
  }
  assert.equal(lib.resolveTag('高兴'), '开心');
  assert.equal(lib.resolveTag('火大'), '生气');
  assert.equal(lib.resolveTag('呜呜'), '哭');
  const hit = lib.pick('开心');
  assert.ok(hit && fs.existsSync(hit.file), '挑不到表情包文件');
  assert.match(hit.file, /\.(png|gif|jpg|jpeg|webp)$/i);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('素材库遇到不认识的词也能兜底给一张，不至于啥都发不出去', () => {
  const lib = new stickers.StickerLibrary({ dir: stickers.libraryDir(makeConfig()) });
  const hit = lib.pick('外星人打哈欠');
  assert.ok(hit && fs.existsSync(hit.file));
  assert.equal(hit.fallback, true);
});

test('语音要念的话会去掉 emoji/颜文字/链接，长度受限', () => {
  const say = stickers.spokenText('好呀好呀 https://example.com/x （笑）[[表情:开心]] 快睡吧 🐳', 60);
  assert.doesNotMatch(say, /https?:/);
  assert.doesNotMatch(say, /\[\[/);
  assert.doesNotMatch(say, /🐳/u);
  assert.ok(say.includes('快睡吧'), `实际：${say}`);
  assert.ok(stickers.spokenText('一'.repeat(100), 20).length <= 20);
});

test('群聊里默认不发语音条（会吵到别人），私聊才发', () => {
  const lib = new stickers.StickerLibrary({ dir: stickers.libraryDir(makeConfig()) });
  const cfg = makeConfig();
  const group = stickers.planAttachments({
    marks: [{ type: 'voice', value: '在呢' }], bubbles: ['在呢'], text: '在呢', library: lib, config: cfg, isGroup: true,
  });
  assert.equal(group.length, 0);
  const priv = stickers.planAttachments({
    marks: [{ type: 'voice', value: '在呢' }], bubbles: ['在呢'], text: '在呢', library: lib, config: cfg, isGroup: false,
  });
  assert.equal(priv.length, 1);
  assert.equal(priv[0].type, 'voice');
  assert.equal(priv[0].text, '在呢');
});

test('一条回复最多带一个表情包，重复的标记不会刷屏', () => {
  const lib = new stickers.StickerLibrary({ dir: stickers.libraryDir(makeConfig()) });
  const out = stickers.planAttachments({
    marks: [
      { type: 'sticker', value: '开心' },
      { type: 'sticker', value: '开心' },
      { type: 'sticker', value: '生气' },
    ],
    bubbles: ['嘿嘿'], text: '嘿嘿', library: lib, config: makeConfig(),
  });
  assert.equal(out.filter((a) => a.type === 'sticker').length, 1);
});

test('关掉开关就一个附件都不发', () => {
  const lib = new stickers.StickerLibrary({ dir: stickers.libraryDir(makeConfig()) });
  const cfg = makeConfig({ sticker: { enabled: false }, tts: { enabled: false } });
  const out = stickers.planAttachments({
    marks: [{ type: 'sticker', value: '开心' }, { type: 'voice', value: '嗯' }],
    bubbles: ['嗯'], text: '嗯', library: lib, config: cfg,
  });
  assert.deepEqual(out, []);
  assert.equal(stickers.promptBlock(cfg, lib), '');
});

test('提示词里有标记用法，模型才知道能发表情包和语音', () => {
  const lib = new stickers.StickerLibrary({ dir: stickers.libraryDir(makeConfig()) });
  const block = stickers.promptBlock(makeConfig(), lib);
  assert.match(block, /\[\[表情/);
  assert.match(block, /\[\[语音/);
  const built = persona.buildSystem({
    config: makeConfig(),
    msg: {
      platform: 'web', chatId: 's1', chatType: 'private', senderId: 'u1', senderName: '小海', text: '在吗',
    },
    profile: {},
    notes: [],
  });
  assert.match(String(built), /\[\[表情:/, '人设提示词里没带表情包说明');
});

test('回复里带标记：文字进气泡、标记变成附件、记忆里不留标记', async () => {
  const { bot, store, cleanup } = makeBot();
  const decision = await bot.decide(privateMsg('在吗'));
  const bubbles = bot.finalize(decision, '在的在的 [[表情:开心]]');
  assert.ok(Array.isArray(bubbles));
  assert.ok(bubbles.length >= 1);
  assert.doesNotMatch(bubbles.join(' '), /\[\[/);
  assert.equal(decision.attachments.length, 1);
  assert.equal(decision.attachments[0].type, 'sticker');
  assert.equal(decision.attachments[0].tag, '开心');
  assert.ok(fs.existsSync(decision.attachments[0].file));
  const msgs = store.messages(decision.key, 10);
  // 记忆里不能留模型的原始标记（`[[表情:开心]]`），但要留一条「我刚才发了什么」的记号：
  // 用户要的是「知道自己发了什么表情包，和自己发的消息」——只存文字的话，
  // 下一轮她根本不知道自己刚才还发过一张图。
  assert.doesNotMatch(msgs[msgs.length - 1].text, /\[\[/);
  assert.match(msgs[msgs.length - 1].text, /在的在的/);
  assert.match(msgs[msgs.length - 1].text, /\[表情包:开心/);
  cleanup();
});

test('只有表情包的回复也会发出去，不会被当成空回复丢掉', async () => {
  const { bot, store, cleanup } = makeBot();
  const decision = await bot.decide(privateMsg('在吗'));
  const bubbles = bot.finalize(decision, '[[表情:开心]]');
  assert.deepEqual(bubbles, []);
  assert.equal(decision.attachments.length, 1);
  const msgs = store.messages(decision.key, 10);
  assert.match(msgs[msgs.length - 1].text, /表情包/);

  const handled = await bot.handle(privateMsg('在吗'), {});
  assert.equal(handled.action, 'reply');
  assert.ok(Array.isArray(handled.attachments));
  cleanup();
});

test('语音条只在私聊出现，群聊里她自己不会硬发', async () => {
  const { bot, cleanup } = makeBot();
  const group = { ...privateMsg('在吗'), chatId: 'g1', chatType: 'group', chatTitle: '深海鱼塘', atMe: true };
  const decision = await bot.decide(group);
  bot.finalize(decision, '哼 [[语音:我今天不想说话]]');
  assert.ok(!decision.attachments.some((a) => a.type === 'voice'));
  cleanup();
});

test('网关把附件透传给桥接（不然服务端决定了也白搭）', async () => {
  const gateway = new Gateway({
    platform: 'wechat',
    options: {},
    bot: {
      handle: async () => ({
        action: 'reply',
        reply: '',
        bubbles: [],
        attachments: [{ type: 'sticker', tag: '开心', file: 'x.png' }],
      }),
    },
    logger: null,
  });
  const out = await gateway.handleInbound({
    chat_id: 'wxid_a', chat_type: 'private', sender_id: 'wxid_a', sender_name: '小海', text: '在吗', msg_id: '1',
  });
  assert.equal(out.action, 'reply');
  assert.equal(out.attachments.length, 1);
  assert.equal(out.attachments[0].type, 'sticker');
});

test('网关不会把「只有文字没附件」的普通回复搞坏', async () => {
  const gateway = new Gateway({
    platform: 'wechat',
    options: {},
    bot: { handle: async () => ({ action: 'reply', reply: '好', bubbles: ['好'], attachments: [] }) },
    logger: null,
  });
  const out = await gateway.handleInbound({
    chat_id: 'wxid_a', chat_type: 'private', sender_id: 'wxid_a', sender_name: '小海', text: '在吗', msg_id: '1',
  });
  assert.equal(out.action, 'reply');
  assert.deepEqual(out.attachments, []);
  assert.equal(out.bubbles[0], '好');
});

test('桥接里真的实现了发表情包和发语音条（服务端不能自己发）', () => {
  assert.match(bridge, /def send_sticker/);
  assert.match(bridge, /def send_voice/);
  assert.match(bridge, /def tts_synth/);
  assert.match(bridge, /def record_voice/);
  // 2026-11-20：语音条入口改成「按住右 Alt」（左侧麦克风是语音输入，只转文字）
  assert.match(bridge, /def key_alt\(down\)/);
  assert.match(bridge, /key_alt\(True\)/);
  assert.match(bridge, /qwen3-tts-flash/);
  // 语音条只能靠微信语音按钮录音，不能拿文件假装语音
  assert.match(bridge, /VOICE_FALLBACK_FILE = False/);
  assert.match(bridge, /data\.get\("attachments"\)/);
});

test('默认表情包能重新生成，素材目录允许用户删改', () => {
  const dir = path.join(root, 'data', 'stickers');
  assert.ok(fs.existsSync(dir), '缺少 data/stickers 目录');
  // 素材是用户可增删的运行时数据，不能拿“现在有几张”当发布标准；
  // 真正要保证的是：默认 12 档表情的生成脚本还在，删空也能一键补回来。
  const generator = path.join(root, 'scripts', 'make-stickers.py');
  assert.ok(fs.existsSync(generator), '缺少 scripts/make-stickers.py');
  const src = fs.readFileSync(generator, 'utf8');
  for (const tag of ['开心', '生气', '无语', '害羞', '委屈', '哭', '得意', '疑惑', '比心', '饿', '累', '晚安']) {
    assert.match(src, new RegExp(tag), `生成脚本里缺少「${tag}」这一档`);
  }
});

// —— 收藏表情（表情面板 ❤ 那一栏）——
test('默认允许发自己的收藏表情', () => {
  assert.equal(DEFAULT_CONFIG.sticker.favorite, true);
  assert.ok(Array.isArray(DEFAULT_CONFIG.tts.voices));
});

test('[[表情:收藏]] 会变成「收藏」附件，交给桥接点收藏栏', () => {
  const { text, marks } = stickers.splitMarkers('给你看个好东西[[表情:收藏]]');
  assert.equal(text, '给你看个好东西');
  assert.equal(marks.length, 1);
  const plan = stickers.planAttachments({
    marks,
    bubbles: [text],
    text,
    library: makeLib(),
    config: makeConfig(),
    rng: () => 0.5,
  });
  const fav = plan.find((a) => a.favorite);
  assert.ok(fav, '应该产出收藏表情附件');
  assert.equal(fav.type, 'sticker');
  assert.equal(fav.tag, '收藏');
});

test('收藏的几种叫法都认得', () => {
  for (const word of ['收藏', '收藏栏', '我的收藏', '表情收藏', 'favorites']) {
    assert.ok(stickers.isFavoriteWord(word), word);
  }
  assert.ok(!stickers.isFavoriteWord('开心'));
});

test('关掉 sticker.favorite 就不发收藏表情', () => {
  const config = makeConfig();
  config.sticker.favorite = false;
  const { marks } = stickers.splitMarkers('[[表情:收藏]]');
  const plan = stickers.planAttachments({
    marks, bubbles: [], text: '', library: makeLib(), config, rng: () => 0.5,
  });
  assert.equal(plan.filter((a) => a.favorite).length, 0);
});

test('随机补表情时不会去点收藏栏（那边发什么由模型决定）', () => {
  const plan = stickers.planAttachments({
    marks: [], bubbles: ['哈哈'], text: '哈哈', library: makeLib(),
    config: makeConfig(), rng: () => 0, // chance=1 也不会
  });
  assert.equal(plan.filter((a) => a.favorite).length, 0);
});

test('提示词里告诉模型可以点收藏栏', () => {
  const block = stickers.promptBlock(makeConfig(), makeLib());
  assert.match(block, /收藏/);
  assert.match(block, /\[\[表情:收藏\]\]/);
});

test('桥接支持虚拟声卡（模拟麦克风）和收藏表情', () => {
  assert.match(bridge, /def send_favorite_sticker/);
  assert.match(bridge, /def open_emoji_panel/);
  assert.match(bridge, /def plan_voice_route/);
  assert.match(bridge, /CABLE Input/);
  assert.match(bridge, /play_wav_to_device/);
  assert.match(bridge, /micMode/);
});

/* ---------------- 「这张是你自己」：素材库里的蓝发小姑娘 ---------------- */

test('自我认知：sticker-self.json 命中时 isSelf 为真，附件标记带「这张是你自己」', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-self-'));
  const libDir = path.join(dir, 'stickers', '开心');
  const otherDir = path.join(dir, 'stickers', '无语');
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  const mine = path.join(libDir, '01.jpg');
  const other = path.join(otherDir, '02.jpg');
  fs.writeFileSync(mine, 'x');
  fs.writeFileSync(other, 'x');
  fs.writeFileSync(path.join(dir, 'sticker-self.json'), JSON.stringify({
    _说明: '测试',
    '01.jpg': { self: true, blue: 0.5, cluster: 1 },
    '02.jpg': { self: false, blue: 0.01, cluster: 0 },
  }), 'utf8');
  try {
    const lib = new stickers.StickerLibrary({ dir: path.join(dir, 'stickers') });
    assert.equal(lib.selfCount(), 1);
    assert.equal(lib.isSelf(mine), true);
    assert.equal(lib.isSelf(other), false);

    const out = stickers.planAttachments({
      marks: [{ type: 'sticker', value: '开心' }],
      text: '哈哈',
      library: lib,
      config: makeConfig(),
      relation: 'friend',
      person: { trust: 50, affinity: 50 },
    });
    assert.equal(out.length, 1);
    assert.equal(out[0].self, true, '选到自己的图要标出来');
    assert.match(stickers.attachmentLabel(out), /这张是你自己/);

    const labels = stickers.attachmentLabel([{ type: 'sticker', tag: '开心', self: false }]);
    assert.equal(labels, '[表情包:开心]', '不是自己的图不要乱标');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('自我认知：没有 sticker-self.json 也不会炸，只是不知道是不是自己', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-self2-'));
  fs.mkdirSync(path.join(dir, 'stickers', '开心'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'stickers', '开心', '01.jpg'), 'x');
  try {
    const lib = new stickers.StickerLibrary({ dir: path.join(dir, 'stickers') });
    assert.equal(lib.selfCount(), 0);
    assert.equal(lib.isSelf(path.join(dir, 'stickers', '开心', '01.jpg')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('自我认知：提示词里说明「表情库那批蓝发的是你自己」', () => {
  const block = stickers.promptBlock(makeConfig(), makeLib());
  assert.match(block, /你自己/);
  assert.match(block, /蓝|长头发/);
  assert.match(block, /\[表情包:开心\]/, '要说明历史里的方括号是系统记的，不是输出格式');
});
