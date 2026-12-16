'use strict';
/**
 * 2026-11-22 用户实测的三条反馈（原话）：
 *   ①「没有使用参考图吧」  —— 传了 15 张常去场景图，画的时候一张没用上
 *   ②「为什么连发了两张图片」—— 15:16 发了张照片，15:25 表情位又把旧的生成图当表情发了
 *   ③「也没有听命令」      —— 让她「去楼下小卖部买包泡面吃」，再要照片，画的还是赶稿图
 *
 * 三条的根因分别在 imagegen / genGallery / bot，这个文件把它们钉住。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const imagegen = require('../src/imagegen');
const genGallery = require('../src/genGallery');
const { Bot, extractCommand } = require('../src/bot');
const { DEFAULT_CONFIG } = require('../src/config');

const SCHED = { text: '继续赶稿改线稿', busy: true, hour: 15, minute: 15 };

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 造一个「她真传过场景图」的环境：一份 scenes.json + 对应图片 */
function fakeScenes() {
  return [
    {
      id: '便利店', name: '便利店', file: path.join(__dirname, 'nope.jpg'), mime: 'image/jpeg',
      desc: '便利店：原木货架摆着便当饭团泡面和饮料，冷柜玻璃有冷凝水珠，关东煮机冒热气，玻璃门外是雨夜湿街。',
    },
    {
      id: '厨房', name: '厨房', file: path.join(__dirname, 'nope.jpg'), mime: 'image/jpeg',
      desc: '厨房餐区：蓝白瓷砖与原木操作台，电饭煲保温灯微亮，水槽不锈钢反光。',
    },
  ];
}

// ── ① 场景图必须真的进提示词 ───────────────────────────────────────────────

test('命中的场景描述要进 i2i 提示词 —— 三种拍摄感都得有', () => {
  const scenes = fakeScenes();
  const moment = imagegen.composeMoment({
    scheduleNow: SCHED, scene: '刚在楼下小卖部买泡面，手里拿着泡面', errand: true,
  });
  // 旧代码：只有 pov 分支拼了「拍摄地点是她的…」，subject / selfie 把场景整条丢掉，
  // 用户传了便利店那张图，提示词里却一个字都没有。
  for (const kind of ['subject', 'selfie', 'pov']) {
    const p = imagegen.buildI2IPrompt(moment, 'adult', SCHED, kind === 'selfie', kind, scenes, true);
    assert.match(p, /便利店/, `${kind} 分支必须把场景名带上`);
    assert.match(p, /冷柜|货架/, `${kind} 分支必须把场景描述带上，不然模型不知道这地方什么样`);
  }
});

test('没命中场景时不许硬编一个房间进来', () => {
  const scenes = fakeScenes();
  const moment = imagegen.composeMoment({
    scheduleNow: SCHED, scene: '站在海边回头笑，阳光很好', errand: false,
  });
  const p = imagegen.buildI2IPrompt(moment, 'adult', SCHED, false, 'subject', scenes, false);
  assert.doesNotMatch(p, /便利店/);
  assert.doesNotMatch(p, /厨房/);
});

test('文生图那条路（buildPortraitPrompt）同样吃场景参考', () => {
  const scenes = fakeScenes();
  const p = imagegen.buildPortraitPrompt({
    scene: '站在货架前伸手买泡面', stage: 'adult', scheduleNow: SCHED, place: scenes,
  });
  assert.match(p, /便利店/);
});

test('场景描述不会把 i2i 提示词撑爆（万相上限约 800 字）', () => {
  const scenes = fakeScenes();
  const moment = imagegen.composeMoment({
    scheduleNow: SCHED, scene: '刚在楼下小卖部买泡面，手里拿着泡面', errand: true,
  });
  for (const kind of ['subject', 'selfie', 'pov']) {
    const p = imagegen.buildI2IPrompt(moment, 'adult', SCHED, kind === 'selfie', kind, scenes, true);
    assert.ok(p.length <= 800, `${kind} 分支 ${p.length} 字，超了万相上限`);
  }
});

// ── ② 刚发过照片，表情位不许再拿旧图顶 ──────────────────────────────────────

test('聊天的照片会让表情位静默；网页试画和朋友圈配图不算', () => {
  const root = tmp('whale-quiet-');
  const dataDir = path.join(root, 'data');
  const genDir = path.join(dataDir, 'persona', 'generated');
  fs.mkdirSync(genDir, { recursive: true });
  const cfg = { paths: { dataDir } };

  // 只有一条「网页试画」：不该让表情位静默
  const webFile = path.join(genDir, 'genWeb.png');
  fs.writeFileSync(webFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  genGallery.record(cfg, { file: webFile, scene: '海边', source: 'web' });
  assert.equal(genGallery.lastPhotoAt(cfg), 0, '网页试画不算「刚发过照片」');

  // 加一条聊天里真发出去的：这时候才该静默
  const chatFile = path.join(genDir, 'genChat.png');
  fs.writeFileSync(chatFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  genGallery.record(cfg, { file: chatFile, scene: '在便利店买泡面', source: 'chat' });
  const t = genGallery.lastPhotoAt(cfg);
  assert.ok(t > 0, '聊天照片要能被读到');
  assert.ok(Date.now() - t < 60 * 1000, '刚记的应该是「刚刚」');

  fs.rmSync(root, { recursive: true, force: true });
});

test('刚发过照片时，表情位不再用生成图顶替素材库表情', () => {
  const { StickerLibrary } = require('../src/stickers');
  const { planAttachments } = require('../src/stickers');
  const root = tmp('whale-quiet-plan-');
  const libDir = path.join(root, 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(libDir, '信任50_好感40_对象朋友,群友_状态闲聊_ds_开心_01.gif'), Buffer.from('GIF89a'));
  fs.writeFileSync(path.join(libDir, 'tags.json'), JSON.stringify({
    '信任50_好感40_对象朋友,群友_状态闲聊_ds_开心_01.gif': ['开心'],
  }), 'utf8');
  const lib = new StickerLibrary({ dir: libDir });

  const dataDir = path.join(root, 'data');
  const genDir = path.join(dataDir, 'persona', 'generated');
  fs.mkdirSync(genDir, { recursive: true });
  const photo = path.join(genDir, 'genFresh.png');
  fs.writeFileSync(photo, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  // 记成「聊天里刚发出去的照片」——就是用户看到连发两张的那个场景
  genGallery.record({ paths: { dataDir } }, { file: photo, scene: '在海边笑得很开心', source: 'chat' });

  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.sticker = {
    enabled: true, chance: 0, maxPerReply: 1, relationRule: true,
    useGenerated: true, generatedChance: 1, policy: { enabled: true },
  };
  cfg.tts = { enabled: false };
  cfg.paths = { dataDir };
  const out = planAttachments({
    marks: [{ type: 'sticker', value: '开心' }],
    text: '哈哈好开心',
    library: lib,
    config: cfg,
    rng: () => 0.5,
    person: { trust: 50, affinity: 40, relation: 'friend' },
    contextText: '今天好开心',
  });
  assert.equal(out.length, 1, '表情还是要发的');
  assert.equal(out[0].type, 'sticker', '刚发过照片时用素材库那张，别再顶一张「她的照片」上去');
  assert.equal(out[0].generated, false);

  fs.rmSync(root, { recursive: true, force: true });
});

// ── ③ 差遣之后要照片：画的是那件事，不是作息 ────────────────────────────────

function botStub() {
  const b = Object.create(Bot.prototype);
  b.config = { image: { apiKey: 'k', enabled: true }, group: {} };
  b.logger = { info() {}, warn() {} };
  return b;
}

test('差遣之后说「发张照片看看」，画面要换成那件事', () => {
  // 旧代码的坑：extractCommand 把「发张照片看看」归一成 arg='自拍'，
  // case 'draw' 又给 scene 补了「对着镜头来一张自然的自拍…」，
  // 于是「这句话有没有说画面」永远判成「说了」，差遣被整个跳过。
  const b = botStub();
  const state = { errand: { act: '买泡面吃', place: '楼下小卖部', obj: '泡面', ts: Date.now() } };
  for (const said of ['发张照片看看。', '拍张照片看看', '买到之后拍张照片给我。', '来张照片']) {
    const cmd = extractCommand(said);
    assert.ok(cmd && cmd.type === 'draw', `${said} 应该被识别成画图命令`);
    const out = b.runCommand({
      command: cmd, msg: {}, key: 'k', profile: null, state, nowMs: Date.now(), atMe: true, isMaster: true,
    });
    assert.equal(out.image.errand, true, `「${said}」应该套上差遣`);
    assert.match(out.image.prompt, /泡面/, `「${said}」的画面应该是泡面`);
    assert.match(out.image.prompt, /小卖部/);
  }
});

test('主人明确要自拍 / 点了画面时，差遣不许覆盖', () => {
  const b = botStub();
  const state = { errand: { act: '买泡面吃', place: '楼下小卖部', obj: '泡面', ts: Date.now() } };
  // 「自拍看看」是要看她的脸，那是明确的画面要求
  const selfie = b.runCommand({
    command: extractCommand('自拍看看'), msg: {}, key: 'k', profile: null, state,
    nowMs: Date.now(), atMe: true, isMaster: true,
  });
  assert.equal(selfie.image.errand, false, '要自拍就别拿去换泡面');
  assert.match(selfie.image.prompt, /自拍/);
  // 明确点了画面
  const beach = b.runCommand({
    command: extractCommand('画一张你在海边晒太阳'), msg: {}, key: 'k', profile: null, state,
    nowMs: Date.now(), atMe: true, isMaster: true,
  });
  assert.equal(beach.image.errand, false);
  assert.match(beach.image.prompt, /海边/);
});

test('没有差遣时，要照片还是照常', () => {
  const b = botStub();
  const out = b.runCommand({
    command: extractCommand('发张照片看看'), msg: {}, key: 'k', profile: null, state: {},
    nowMs: Date.now(), atMe: true, isMaster: true,
  });
  assert.equal(out.image.errand, false);
  assert.match(out.image.prompt, /自拍|生活照/);
});
