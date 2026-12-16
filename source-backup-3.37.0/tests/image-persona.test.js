'use strict';

/**
 * 她的照片：三张参考照 + 生成入口。
 *
 * 测三层：
 *   1. 参考照存取（文件真的落在 data/persona/refs，删了要干净）
 *   2. 提示词（不同年纪要用不同画法；有长相描述就带上）
 *   3. 接口与指令（上传/列表/删除、主人点单、非主人被拒）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DEFAULT_CONFIG } = require('../src/config');
const personaRefs = require('../src/personaRefs');
const imagegen = require('../src/imagegen');
const { extractCommand, Bot } = require('../src/bot');
const { planAttachments } = require('../src/stickers');
const { Gateway } = require('../src/adapters/gateway');
const { Store } = require('../src/memory');
const { startServer } = require('../server');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cfgAt(root) {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.paths = { ...(cfg.paths || {}), dataDir: path.join(root, 'data') };
  return cfg;
}

test('参考照：存 / 列 / 删，文件真的落盘且换图会清旧文件', () => {
  const root = tmp('whale-refs-');
  const cfg = cfgAt(root);
  const dataUrl = 'data:image/png;base64,' + PNG.toString('base64');

  const saved = personaRefs.save(cfg, 'child', dataUrl);
  assert.equal(saved.ok, true);
  assert.ok(fs.existsSync(path.join(root, 'data', 'persona', 'refs', saved.file)));

  let list = personaRefs.list(cfg);
  assert.equal(list.child.exists, true);
  assert.equal(list.teen.exists, false);
  assert.match(list.child.url, /slot=child/);

  // 换一张（换成 jpg 头）：旧文件要删掉，不能越攒越多
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2048, 1)]);
  const saved2 = personaRefs.save(cfg, 'child', 'data:image/jpeg;base64,' + jpg.toString('base64'));
  assert.equal(saved2.ok, true);
  assert.equal(fs.existsSync(path.join(root, 'data', 'persona', 'refs', saved.file)), false, '旧文件要删');
  const files = fs.readdirSync(path.join(root, 'data', 'persona', 'refs')).filter((n) => /^child\./.test(n));
  assert.equal(files.length, 1, '同一槽位只留一张');

  // 删除
  personaRefs.remove(cfg, 'child');
  list = personaRefs.list(cfg);
  assert.equal(list.child.exists, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('参考照：只认图片，超过 10MB 或乱传要被挡', () => {
  const root = tmp('whale-refs-bad-');
  const cfg = cfgAt(root);
  const txt = Buffer.from('这不是图片，只是一段文字', 'utf8');
  const bad = personaRefs.save(cfg, 'adult', 'data:text/plain;base64,' + txt.toString('base64'));
  assert.equal(bad.ok, false);
  assert.match(bad.error, /不是 jpg/);

  const wrongSlot = personaRefs.save(cfg, 'baby', 'data:image/png;base64,' + PNG.toString('base64'));
  assert.equal(wrongSlot.ok, false);

  const huge = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(11 * 1024 * 1024, 1)]);
  const tooBig = personaRefs.save(cfg, 'adult', 'data:image/jpeg;base64,' + huge.toString('base64'));
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.error, /10MB/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('长相描述：现在优先，最多带两段；拼进 prompt 时不能把人设弄丢', () => {
  const root = tmp('whale-refs-desc-');
  const cfg = cfgAt(root);
  personaRefs.setDesc(cfg, 'adult', '二十岁，长卷发，蓝色眼睛');
  personaRefs.setDesc(cfg, 'teen', '十五岁，头发短一些');
  personaRefs.setDesc(cfg, 'child', '六岁，圆脸');
  const look = personaRefs.appearanceOf(cfg);
  assert.match(look, /现在|二十岁/);
  assert.match(look, /少女/);
  assert.ok(!look.includes('六岁'), '最多两段，不能把三张全塞进去');

  const p = imagegen.buildPortraitPrompt({ scene: '在海边回头笑', stage: 'adult', appearance: look });
  assert.match(p, /在海边回头笑/);
  assert.match(p, /二十岁/);
  assert.match(p, /同一个人/, '要明确要求保持同一张脸');
  fs.rmSync(root, { recursive: true, force: true });
});

test('年纪判断：小时候 / 少女 / 现在，画法要分开', () => {
  assert.equal(imagegen.stageOf('你小时候在院子里吃西瓜'), 'child');
  assert.equal(imagegen.stageOf('高中时的你在教室'), 'teen');
  assert.equal(imagegen.stageOf('你在海边回头笑'), 'adult');
  const child = imagegen.buildPortraitPrompt({ scene: '吃西瓜', stage: 'child' });
  assert.match(child, /六岁|小孩/);
  const adult = imagegen.buildPortraitPrompt({ scene: '海边', stage: 'adult' });
  assert.ok(!/六岁/.test(adult));
});

test('主人指令：画一张 / 来张照片 / 发张自拍都认，普通聊天不误触', () => {
  assert.equal(extractCommand('画一张你在海边').type, 'draw');
  assert.equal(extractCommand('画一张你在海边').arg, '你在海边');
  assert.equal(extractCommand('鲸鲸，来张照片').type, 'draw');
  assert.equal(extractCommand('发张自拍').type, 'draw');
  assert.equal(extractCommand('画你小时候').arg, '你小时候');
  // 不能把「画完了」「我画了个图」当成命令
  assert.equal(extractCommand('我画完了'), null);
  assert.equal(extractCommand('画个画'), null);
});

function makeBot(extra = {}) {
  const dir = tmp('whale-draw-');
  const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  config.persona.master = { names: ['Master'], wxids: ['wxid_test_master'] };
  Object.assign(config, extra);
  const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
  const bot = new Bot({
    now: () => new Date(2026, 4, 1, 15, 0, 0), config, store,
    llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } },
    logger: null, mockChunkDelayMs: 0,
  });
  return { bot, config, cleanup() { store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

const pm = (text, extra = {}) => ({
  platform: 'wechat', chatId: 'wxid_master', chatType: 'private',
  senderId: 'wxid_test_master', senderName: 'Master', text, ...extra,
});

test('画图只有主人能点单；没配 Key 时如实说，不假装在画', async () => {
  const { bot, config, cleanup } = makeBot();
  config.image = { ...config.image, enabled: true, mode: 'command', apiKey: '', provider: 'dashscope' };
  // 普通人（群里被 @ 到）说「画一张」：拒绝
  const denied = await bot.decide({
    platform: 'wechat', chatId: 'g1', chatType: 'group', senderId: 'u2', senderName: '路人',
    text: '@鲸鲸 画一张你洗澡的样子', atMe: true,
  });
  assert.equal(denied.action, 'command');
  assert.match(denied.text, /只有主人/);

  // 主人点单，但没配 Key：要明确告诉他去配，而不是「好，等我一下」
  const noKey = await bot.decide(pm('画一张你在海边'));
  assert.equal(noKey.action, 'command');
  assert.match(noKey.text, /Key/);
  cleanup();
});

test('配了 Key 的主人点单：回「等我一下」，并把画面描述带给出站层', async () => {
  const { bot, config, cleanup } = makeBot();
  config.image = { ...config.image, enabled: true, mode: 'command', apiKey: 'test-key', provider: 'dashscope' };
  const r = await bot.decide(pm('画一张你在海边回头笑'));
  assert.equal(r.action, 'command');
  assert.equal(r.commandType, 'draw');
  assert.match(r.text, /画/);
  assert.equal(r.image && r.image.prompt, '你在海边回头笑');
  cleanup();
});

test('聊天里她可以自己发照片（mode=chat），command 模式则不许', () => {
  const g = makeBot();
  try {
    g.config.image = { ...g.config.image, enabled: true, mode: 'chat', apiKey: 'test-key' };
    const chat = g.bot.imageAttachments([{ type: 'image', value: '在海边回头笑' }]);
    assert.equal(chat.length, 1);
    assert.equal(chat[0].type, 'image');
    assert.equal(chat[0].prompt, '在海边回头笑');

    g.config.image = { ...g.config.image, mode: 'command' };
    assert.deepEqual(g.bot.imageAttachments([{ type: 'image', value: '在海边' }]), [], 'command 模式不许模型自己发');
    g.config.image = { ...g.config.image, mode: 'chat', enabled: false };
    assert.deepEqual(g.bot.imageAttachments([{ type: 'image', value: '在海边' }]), [], '关掉就一张都不发');
  } finally {
    g.cleanup();
  }
});

test('HTTP：上传三张参考照 → 列表能看到 → 删除干净', async () => {
  const root = tmp('whale-refs-http-');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    server: { port: 0, openBrowser: false },
    persona: { master: { names: ['Master'], wxids: ['wxid_test_master'] } },
    image: { enabled: true, provider: 'dashscope', apiKey: '' },
  }));
  const app = await startServer({ root, env: {}, port: 0, openBrowser: false });
  try {
    const dataUrl = 'data:image/png;base64,' + PNG.toString('base64');
    for (const slot of ['child', 'teen', 'adult']) {
      const r = await fetch(app.url + '/api/persona/refs', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slot, dataUrl }),
      });
      assert.equal(r.status, 200);
    }
    const list = await (await fetch(app.url + '/api/persona/refs')).json();
    assert.equal(list.ok, true);
    assert.equal(list.slots.child.exists, true);
    assert.equal(list.slots.teen.exists, true);
    assert.equal(list.slots.adult.exists, true);
    assert.equal(list.keyConfigured, false, '没配 Key 要如实说');

    const img = await fetch(app.url + list.slots.adult.url);
    assert.equal(img.status, 200);
    assert.match(img.headers.get('content-type') || '', /image\/png/);

    // 没 Key 时点「画一张」要明确失败，不能挂住
    const draw = await fetch(app.url + '/api/image/draw', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '在海边' }),
    });
    assert.equal(draw.status, 400);
    const d = await draw.json();
    assert.match(d.error, /Key/);

    const del = await fetch(app.url + '/api/persona/refs?slot=child', { method: 'DELETE' });
    assert.equal(del.status, 200);
    const list2 = await (await fetch(app.url + '/api/persona/refs')).json();
    assert.equal(list2.slots.child.exists, false);
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('前后缀词：自动套两端，已有同样词不重复', () => {
  assert.equal(imagegen.applyAffixes('她在海边', { prefix: '日系动漫插画', suffix: '高清细节' }),
    '日系动漫插画，她在海边，高清细节');
  assert.equal(imagegen.applyAffixes('日系动漫插画，她在海边', { prefix: '日系动漫插画', suffix: '' }),
    '日系动漫插画，她在海边', '前缀已包含就不重复');
  assert.equal(imagegen.applyAffixes('她在海边', {}), '她在海边', '没配前后缀就原样');
  assert.equal(imagegen.applyAffixes('  她在海边  ', { prefix: '  画风A  ', suffix: '  质感B  ' }),
    '画风A，她在海边，质感B', '两端空格要清掉');
});

test('万相图生图：请求体形状正确，prompt 截到 800 字', () => {
  const body = JSON.parse(imagegen.dashscopeEditBody({
    prompt: 'x'.repeat(900), baseImage: 'data:image/jpeg;base64,abc',
  }));
  assert.equal(body.model, 'wanx2.1-imageedit');
  assert.equal(body.input.function, 'description_edit');
  assert.equal(body.input.base_image_url, 'data:image/jpeg;base64,abc');
  assert.equal(body.input.prompt.length, 800, '官方上限 800 字，超了截断');
  assert.equal(body.parameters.n, 1);
});

test('底图选择：优先对应年纪，没有就退到现在那张', () => {
  const slots = [
    { slot: 'child', file: 'child.jpg' },
    { slot: 'adult', file: 'adult.jpg' },
  ];
  assert.equal(imagegen.pickBaseFile('child', slots).slot, 'child');
  assert.equal(imagegen.pickBaseFile('teen', slots).slot, 'adult', '少女照没有 → 退到现在');
  assert.equal(imagegen.pickBaseFile('adult', slots).slot, 'adult');
  assert.equal(imagegen.pickBaseFile('adult', []), null);
});

test('图生图指令：保留长相 + 带场景，不超 800 字', () => {
  const p = imagegen.buildEditPrompt('在海边回头笑', 'child', '圆脸短发');
  assert.match(p, /六岁/);
  assert.match(p, /在海边回头笑/);
  assert.match(p, /长相不变|长相、发型和发色不变/);
  assert.match(p, /圆脸短发/);
  assert.ok(p.length <= 800);
});

test('微信点单：「不用参考图」「照着我的照片」都能认，且从场景里摘掉', () => {
  const a = extractCommand('画一张你在海边 不用参考图');
  assert.equal(a.type, 'draw');
  assert.equal(a.noRef, true);
  assert.equal(a.forceRef, false);
  assert.equal(a.arg, '你在海边', '开关词不能混进画面描述');

  const b = extractCommand('画一张你在海边 照着我的照片');
  assert.equal(b.noRef, false);
  assert.equal(b.forceRef, true);
  assert.equal(b.arg, '你在海边');

  const c = extractCommand('画一张你在海边');
  assert.equal(c.noRef, false);
  assert.equal(c.forceRef, false);
});

test('HTTP：前缀/后缀词能保存进 config.json，refMode 校验枚举', async () => {
  const root = tmp('whale-refs-affix-');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    server: { port: 0, openBrowser: false },
    persona: { master: { names: ['Master'], wxids: ['wxid_test_master'] } },
  }));
  const app = await startServer({ root, env: {}, port: 0, openBrowser: false });
  try {
    // 2026-11-21：上限从 300 放宽到 2000 —— 用户写长风格描述被静默截断过
    const longPrefix = '日系动漫插画，赛璐璐上色，清晰线稿，柔和逆光，' + '细节刻画，'.repeat(60);   // ~370 字
    const longSuffix = '高清细节，无文字水印，' + '画面干净构图完整，'.repeat(60);
    assert.ok(longPrefix.length > 300 && longPrefix.length <= 2000);
    const save = await fetch(app.url + '/api/settings', {
      method: 'POST',
      // 2026-12-06：/api/settings 写入现在要求「本站页面」身份（X-Whale-Page + 同源 Origin）
      //   —— 真实浏览器就是这两个头。这里按真实页面的方式发，测的仍是保存逻辑本身。
      headers: { 'content-type': 'application/json', 'X-Whale-Page': '1', Origin: app.url },
      body: JSON.stringify({
        image: { promptPrefix: longPrefix, promptSuffix: longSuffix, refMode: 'auto' },
      }),
    });
    assert.equal(save.status, 200);
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    assert.equal(cfg.image.promptPrefix, longPrefix, '长前缀要完整保存，不能静默截断');
    assert.equal(cfg.image.promptSuffix, longSuffix, '长后缀要完整保存');
    assert.equal(cfg.image.refMode, 'auto');

    const bad = await fetch(app.url + '/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Whale-Page': '1', Origin: app.url },
      body: JSON.stringify({ image: { refMode: '乱来' } }),
    });
    assert.equal(bad.status, 200, '不认识的值只是不采纳，不该报错');
    const cfg2 = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    assert.equal(cfg2.image.refMode, 'auto', '乱来的值不能把旧设置冲掉');

    const refs = await (await fetch(app.url + '/api/persona/refs')).json();
    assert.equal(refs.promptPrefix, longPrefix, '人设页读到的是完整长前缀');
    assert.equal(refs.refMode, 'auto');
    // 2000 字的软上限仍然存在：超长部分截断，而不是存进去
    const huge = 'x'.repeat(2500);
    await fetch(app.url + '/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Whale-Page': '1', Origin: app.url },
      body: JSON.stringify({ image: { promptPrefix: huge } }),
    });
    const cfgHuge = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    assert.equal(cfgHuge.image.promptPrefix.length, 2000);
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
/* ---------------- 2026-11-21：生成图档案库（永久保留 + 场景匹配表情包规则） ---------------- */

test('场景打标：描述里点名的情绪 / 近义词 / 语气兜底都要认', () => {
  const s = require('../src/stickers');
  assert.ok(s.moodTagsFor('在海边回头笑').includes('开心'));
  assert.ok(s.moodTagsFor('小时候在院子里吃西瓜').includes('饿'));
  assert.deepEqual(s.moodTagsFor(''), []);
});

test('生成图档案：记录 → 列表 → 按情绪挑 → 避开最近发过的', () => {
  const genGallery = require('../src/genGallery');
  const root = tmp('whale-gen-gallery-');
  const cfg = cfgAt(root);
  const dir = path.join(root, 'data', 'persona', 'generated');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'genA.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(dir, 'genB.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const r1 = genGallery.record(cfg, { file: path.join(dir, 'genA.png'), scene: '在海边回头笑', stage: 'adult', provider: 'ark', source: 'chat' });
  assert.equal(r1.ok, true);
  assert.ok(r1.tags.includes('开心'), '场景要打出情绪标签');
  const r2 = genGallery.record(cfg, { file: path.join(dir, 'genB.png'), scene: '小时候在院子里吃西瓜', stage: 'child', provider: 'dashscope', source: 'web' });
  assert.equal(r2.ok, true);

  const items = genGallery.list(cfg);
  assert.equal(items.length, 2);
  assert.ok(items[0].url.includes('/api/image/file?f='));
  // 索引文件真的落盘
  assert.ok(fs.existsSync(path.join(dir, 'gallery.json')));

  // 按情绪挑：tag=饿 只会命中吃西瓜那张（child）
  const pick = genGallery.pick(cfg, { tag: '饿', rng: () => 0 });
  assert.ok(pick);
  assert.match(pick.file, /genB\.png$/);
  // 避开最近发过的
  genGallery.noteSent('genB.png');
  const again = genGallery.pick(cfg, { tag: '饿', avoid: genGallery.recentNames() });
  assert.equal(again, null, '最近发过的不再连发');
  // 群聊场合跳过「亲密场景」的生成图（情趣时刻这类），普通的照发
  fs.writeFileSync(path.join(dir, 'genC.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const rc = genGallery.record(cfg, { file: path.join(dir, 'genC.png'), scene: '情趣时刻笑得很开心', stage: 'adult', source: 'chat' });
  assert.ok(rc.tags.includes('开心'), '亲密场景也要有情绪标签才能被过滤');
  const g = genGallery.pick(cfg, { tag: '开心', isGroup: true, rng: () => 0 });
  assert.ok(g, '非亲密的生成图群聊照用');
  assert.doesNotMatch(g.file, /genC\.png$/, '群聊不能选中亲密场景那张');
  // 把非亲密的避开之后，剩下的只有亲密图 → 群聊宁可不发
  genGallery.noteSent('genA.png');
  const g2 = genGallery.pick(cfg, { tag: '开心', isGroup: true, avoid: genGallery.recentNames() });
  assert.equal(g2, null, '只剩亲密图时群聊不发');
  fs.rmSync(root, { recursive: true, force: true });
});

test('表情位可用生成图：同档情绪按概率替换，且以 image 通道发送', () => {
  const genGallery = require('../src/genGallery');
  const { StickerLibrary } = require('../src/stickers');
  const dir = tmp('whale-gen-sticker-lib-');
  fs.writeFileSync(path.join(dir, '信任50_好感40_对象朋友,群友_状态闲聊_ds_开心_01.gif'), Buffer.from('GIF89a'));
  fs.writeFileSync(path.join(dir, 'tags.json'), JSON.stringify({
    _说明: '测试素材',
    '信任50_好感40_对象朋友,群友_状态闲聊_ds_开心_01.gif': ['开心'],
  }), 'utf8');
  const lib = new StickerLibrary({ dir });

  // 生成图档案放在 genGallery 认的位置（config.paths.dataDir）
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(path.join(dataDir, 'persona', 'generated'), { recursive: true });
  const placed = path.join(dataDir, 'persona', 'generated', 'genHappy.png');
  fs.writeFileSync(placed, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const cfgFull = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfgFull.paths = { ...(cfgFull.paths || {}), dataDir };
  genGallery.record(cfgFull, { file: placed, scene: '在海边笑得很开心', stage: 'adult', source: 'web' });

  const out = planAttachments({
    marks: [{ type: 'sticker', value: '开心' }],
    text: '哈哈好开心',
    library: lib,
    config: {
      sticker: {
        enabled: true, chance: 0, maxPerReply: 1, relationRule: true,
        useGenerated: true, generatedChance: 1,        // 概率 1 = 这次一定走生成图
        policy: { enabled: true },
      },
      tts: { enabled: false },
      paths: { dataDir },
    },
    rng: () => 0.5,
    person: { trust: 50, affinity: 40, relation: 'friend' },
    contextText: '今天好开心',
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].type, 'image', '生成图走图片通道（视觉上和表情包一样）');
  assert.equal(out[0].generated, true);
  assert.match(out[0].file.replace(/\\/g, '/'), /persona\/generated\/genHappy\.png$/);
  assert.equal(out[0].self, true, '生成图永远是她自己');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('HTTP：/api/image/gallery 列出生成图档案', async () => {
  const genGallery = require('../src/genGallery');
  const root = tmp('whale-gallery-http-');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    server: { port: 0, openBrowser: false },
  }));
  const dir = path.join(root, 'data', 'persona', 'generated');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'genX.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const cfg = JSON.parse(JSON.stringify(require('../src/config').DEFAULT_CONFIG));
  cfg.paths = { ...(cfg.paths || {}), dataDir: path.join(root, 'data') };
  genGallery.record(cfg, { file: path.join(dir, 'genX.png'), scene: '在海边', stage: 'adult', source: 'web' });

  const app = await startServer({ root, env: {}, port: 0, openBrowser: false });
  try {
    const r = await fetch(app.url + '/api/image/gallery');
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.equal(d.ok, true);
    assert.equal(d.items.length, 1);
    assert.match(d.items[0].scene, /海边/);
    assert.ok(d.items[0].url.includes('genX.png'));
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
/* ---------------- 2026-11-21：她的一天 = 文件为准，热生效 ---------------- */

test('HTTP：改 data/life.json 后不用重启，/api/life 立刻返回新时间线', async () => {
  const root = tmp('whale-life-hot-');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    server: { port: 0, openBrowser: false },
  }));
  // 初始计划：只写一段
  const writeLife = (segments) => fs.writeFileSync(path.join(root, 'data', 'life.json'), JSON.stringify({
    version: 1,
    generatedAt: Date.now(),
    identity: '测试',
    narrative: '按时间线过一天',
    weekday: segments,
    weekend: segments,
    idle: [],
    moods: [],
  }, 'utf8'));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  // parse 有硬校验：全天没有 sleep 段的计划不采用（「连睡觉都没有的一天不采用」）
  writeLife([
    { from: 0, to: 530, text: '睡觉', busy: false, hard: true, sleep: true },
    { from: 530, to: 1439, text: '旧的一天', busy: false, hard: false, sleep: false },
  ]);

  const app = await startServer({ root, env: {}, port: 0, openBrowser: false });
  try {
    const first = await (await fetch(app.url + '/api/life')).json();
    assert.equal(first.ok, true);
    assert.ok(first.plan.weekday.some((b) => b.text === '旧的一天'), '初始计划加载成功');

    // 直接改文件（模拟用户手改时间线），不重启服务
    writeLife([
      { from: 0, to: 530, text: '裹着被子睡觉', busy: false, hard: true, sleep: true },
      { from: 530, to: 1439, text: '躺着刷手机', busy: false, hard: false, sleep: false },
    ]);
    const second = await (await fetch(app.url + '/api/life')).json();
    assert.equal(second.plan.weekday.length, 2);
    assert.equal(second.plan.weekday[0].text, '裹着被子睡觉');
    assert.equal(second.plan.weekend[0].text, '裹着被子睡觉', '周末也跟文件走');
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
/* ---------------- 2026-11-21：生成图硬性匹配「她的一天」作息 ---------------- */

test('作息硬规则：提示词里带当前时段、光线，且声明是硬性规则', () => {
  const sched = { text: '下楼买咖啡散步', busy: false, hour: 18, minute: 30, clock: '18:30' };
  const p = imagegen.buildPortraitPrompt({ scene: '拿一桶泡面', scheduleNow: sched });
  assert.match(p, /硬性场景规则/);
  // 2026-11-22 用户要求「生成的图片上不要带时间水印」：旧版把 18:30 写进提示词，
  // 图像模型就把「10:51」画到了图片右上角。现在只给时段+光线，绝不给分秒钟点。
  assert.ok(!/18:30/.test(p), '提示词里不能再出现具体钟点，否则会被画进图里当水印');
  assert.ok(!/\d{1,2}:\d{2}/.test(p), '任何分:秒格式的钟点都不许进提示词');
  assert.match(p, /傍晚/);
  assert.match(p, /下楼买咖啡散步/);
  assert.match(p, /拿一桶泡面/, '用户描述要放进这个场景里');
  assert.match(p, /以作息地点为准/, '地点冲突时不能把便利店和卧室拼进一张图');
  assert.match(p, /文字/, '要明确禁止画面出现文字/数字/水印');
  assert.match(p, /水印/);
  // 没有作息数据时不出这条规则
  const plain = imagegen.buildPortraitPrompt({ scene: '海边' });
  assert.ok(!/硬性场景规则/.test(plain));
});

test('时段光线映射：傍晚/深夜/清晨各不相同', () => {
  const { timeOfDayLighting } = imagegen;
  assert.equal(timeOfDayLighting(6).label, '清晨');
  assert.equal(timeOfDayLighting(12).label, '中午');
  assert.equal(timeOfDayLighting(18).label, '傍晚');
  assert.equal(timeOfDayLighting(23).label, '午夜');
  assert.match(timeOfDayLighting(12).light, /强烈明亮/, '中午要强烈明亮的日光');
  assert.match(timeOfDayLighting(6).light, /金色阳光/, '清晨要阳光');
  assert.notEqual(timeOfDayLighting(18).light, timeOfDayLighting(23).light);
});
/* ---------------- 2026-11-21：拍照必须图生图（不像本人宁可明说） ---------------- */

test('拍照强制图生图：没参考照时明确报错，不退纯文生图', async () => {
  const root = tmp('whale-photo-i2i-');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    server: { port: 0, openBrowser: false },
    persona: { master: { names: ['Master'], wxids: ['wxid_test_master'] } },
    image: { enabled: true, apiKey: 'test-key', provider: 'dashscope' },
  }));
  const app = await startServer({ root, env: {}, port: 0, openBrowser: false });
  try {
    // 没上传任何参考照：画一张 → 必须报「先上传参考照」，而不是返回一张不像本人的文生图
    const r = await fetch(app.url + '/api/image/draw', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: '拿着泡面拍张自拍', master: 'wxid_test_master' }),
    });
    assert.equal(r.status, 400);
    const d = await r.json();
    assert.equal(d.ok, false);
    assert.match(String(d.error || ''), /参考照/, '错误信息要引导上传参考照');
    assert.match(String(d.error || ''), /不用参考图/, '并告知临时文生图的出口');
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
/* ---------------- 2026-11-21：参考照尺寸守卫 + 本地自愈 ---------------- */

test('尺寸工具：jpeg/png 读尺寸，512~4096 才算合规', () => {
  // 手工构造最小 JPEG 头（SOF0）验证解析
  const fs2 = require('node:fs');
  const buf = Buffer.concat([
    // APP0 段长度必须凑满 16（JFIF 标识 7 + 版本/密度等 7），否则解析器会跳过头
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x40, 0x02, 0x80, 0x03, 0x00]),  // h=320 w=640
    Buffer.from([0xff, 0xd9]),
  ]);
  const file = path.join(os.tmpdir(), 'dim-test.jpg');
  fs2.writeFileSync(file, buf);
  const dims = imagegen.imageDimensionsSync(file);
  assert.equal(dims.w, 640);
  assert.equal(dims.h, 320);
  assert.equal(imagegen.dimsUsable(dims), false, '高度 320 < 512 不合规');
  assert.equal(imagegen.dimsUsable({ w: 683, h: 512 }), true);
  fs2.unlinkSync(file);
});

test('选底图会跳过尺寸不合规的槽位', () => {
  const dir = tmp('whale-dims-pick-');
  fs.writeFileSync(path.join(dir, 'a.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));  // 假文件读不出尺寸 → 不合规
  const slots = [
    { slot: 'adult', file: path.join(dir, 'a.jpg') },
    { slot: 'teen', file: 'data/persona/refs/teen.jpg' },  // 真图 960x640 合规
  ];
  const hit = imagegen.pickBaseFile('adult', slots);
  assert.equal(hit.slot, 'teen', 'adult 那张不合规 → 自动退到合规的 teen');
  fs.rmSync(dir, { recursive: true, force: true });
});
/* ---------------- 2026-11-21：场景叙事化（不机械复述用户原话） ---------------- */

test('场景合成：作息地点 + 时间光线 + 用户动作拼成连贯画面', () => {
  const sched = { text: '下楼买咖啡散步', hour: 18, clock: '18:30' };
  const m = imagegen.composeMoment({ scheduleNow: sched, scene: '帮我拿桶泡面' });
  assert.match(m, /货架前/, '有具体物品要落到货架前拿起的连贯情节');
  assert.match(m, /桶泡面/);
  assert.match(m, /下楼买咖啡散步/);
  assert.match(m, /傍晚/);
  assert.ok(!/帮我/.test(m), '不能机械复述「帮我」这种原话');

  const sf = imagegen.composeMoment({ scheduleNow: { text: '抱着鲸鱼玩偶发呆', hour: 15, clock: '15:33' }, scene: '发张自拍', selfie: true });
  // 2026-12-06：旧断言是 /第一人称手机自拍视角/ —— 实测这个说法会逼模型把手机和
  // 举手机的手臂画进画面（主人原话「不要让他举着手机摆出自拍的感觉」）。
  // 现在仍要是「自拍构图 + 她的脸」，但不许出现手机和器材。
  assert.match(sf, /自拍/);
  assert.match(sf, /画面中心是她/, '自拍要她的脸');
  assert.match(sf, /不出现手机|不要举手机的手/, '不许把手机画进画面');
  assert.match(sf, /抱着鲸鱼玩偶发呆/);
  assert.ok(!/发张自拍/.test(sf), '原话「发张自拍」要变成场景叙事');
});
/* ---------------- 2026-11-21 23:40：二次元画风硬约束（旧提示词出真人 cosplay 自拍） ---------------- */

test('生图提示词：二次元画风是硬规则，参考照只锁人物不锁画风', () => {
  const sched = { text: '下楼买咖啡散步', busy: false, hour: 18, minute: 30, clock: '18:30' };
  const portrait = imagegen.buildPortraitPrompt({ scene: '在便利店买咖啡', stage: 'adult', appearance: '蓝色大眼睛、长发', scheduleNow: sched });
  assert.match(portrait, /二次元/);
  assert.match(portrait, /赛璐璐/);
  assert.match(portrait, /不是真人摄影/);
  assert.match(portrait, /cosplay 实拍/);
  assert.ok(!/以照片为准/.test(portrait), '不能再让参考照的写实质感压过二次元画风');
  assert.match(portrait, /参考照片里的人物特征/);

  const i2i = imagegen.buildI2IPrompt('在便利店买咖啡', 'adult', sched, true);
  assert.match(i2i, /画风硬性规则/);
  assert.match(i2i, /日系二次元动画插画/);
  assert.match(i2i, /不要真人摄影/);
  assert.match(i2i, /鲸鱼尾/, '角色是鲸鱼尾，不是鲨鱼尾');
  assert.ok(!/鲨鱼尾/.test(i2i));
  assert.ok(!/生活照|一张自然的/.test(i2i), '「生活照」会把模型带去写实摄影');
  assert.match(i2i, /不要三视图/);

  const life = imagegen.sceneOf('随便', 'life');
  assert.ok(!/随手一拍/.test(life), '随手一拍是摄影用语，改成插画叙事');
});

/* ---------------- 2026-11-21：微信命令图片发送的 renderImage 回归（曾漏赋值导致图片永远不发） ---------------- */

test('Gateway 要挂住 renderImage：主人点单「拍张自拍」能生成并返回图片附件', async () => {
  let rendered = 0;
  const gw = new Gateway({
    platform: 'wechat',
    options: { inboundToken: '' },
    bot: null,
    logger: { info() {}, warn() {} },
    // 关键：renderImage 必须在实例上生效（2026-11-21 曾漏 this.renderImage 赋值）
    renderImage: async () => { rendered++; return { ok: true, file: 'D:/x/gen.png' }; },
  });
  const attachments = await gw.resolveAttachments(
    { action: 'reply', reply: '好，我拍一张～', image: { prompt: '拍张自拍', noRef: false, forceRef: false } },
    { chatId: 'c1', chatType: 'private', senderName: 'Master' }
  );
  assert.equal(rendered, 1, 'renderImage 必须被调用');
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].type, 'image');
  assert.match(attachments[0].file, /gen\.png$/);
});
