'use strict';
/**
 * 「主人差遣她去做事」的画图链路。
 *
 * 2026-11-22 真实事故（用户原话「图片生成还是不行」）：
 *   14:39:08 主人：「@鲸鲸 去楼下小卖部买包泡面」→ 她正常聊天回了「这个点吃泡面啊主人」
 *   14:40:07 主人：「买到之后拍张照片给我」      → 触发了画图
 *   14:41:34 桥接确实把图发出去了（genmwrgx70nn1lz.png），但画的是**她在画室赶稿**
 *            —— 因为 arg 是「买到之后拍张照片给我」，认不出物品，
 *               composeMoment 退回作息「正 + 继续赶稿改线稿」。
 * 用户要的是小卖部里拿着泡面那张。这里锁住修复后的行为。
 */
const test = require('node:test');
const assert = require('node:assert');

const imagegen = require('../src/imagegen');
const { Bot, extractCommand } = require('../src/bot');
const { buildSystem } = require('../src/persona');

const SCHED = { text: '继续赶稿改线稿', busy: true, hour: 14, minute: 40, clock: '14:40' };

test('差遣句不会被当成命令（她该用聊天自然地回）', () => {
  // 这两句必须留在聊天里，不然「这个点吃泡面啊主人」这种接话就没了
  assert.equal(extractCommand('去楼下小卖部买包泡面'), null);
  assert.equal(extractCommand('@鲸鲸 去楼下小卖部买包泡面'), null);
});

test('「拍张照片给我」这类没画面信息的索要会被识别成 draw', () => {
  const c = extractCommand('买到之后拍张照片给我。');
  assert.ok(c, '应该识别成命令');
  assert.equal(c.type, 'draw');
});

test('parseErrand 能抽出动作、地点、物品', () => {
  const e = imagegen.parseErrand('去楼下小卖部买包泡面');
  assert.ok(e, '应该认出是差遣');
  assert.equal(e.obj, '泡面');
  assert.match(e.place, /小卖部/);
  assert.match(e.act, /买/);
});

test('parseErrand 不把陈述句 / 无动作的话当差遣', () => {
  // 这些都不该记成「差遣」，否则会污染后面的画图
  for (const s of [
    '我今天去学校了',
    '我去买东西',          // 没有具体物品，也不是让她去买
    '去画画',              // 没有实义动作
    '帮我拿桶泡面',         // 没有位移词，是让身边的人递一下
    '好的',
  ]) {
    assert.equal(imagegen.parseErrand(s), null, `不该认成差遣：${s}`);
  }
});

test('差遣场景下作息不再被写成「背景」', () => {
  const scene = '刚在楼下小卖部买泡面，手里拿着泡面';
  const withSched = imagegen.composeMoment({ scheduleNow: SCHED, scene, errand: false });
  const noSched = imagegen.composeMoment({ scheduleNow: SCHED, scene, errand: true });
  // 旧行为：背景是「继续赶稿改线稿」的现场 —— 正是把模型拉回画室的那句
  assert.match(withSched, /背景是「继续赶稿改线稿」的现场/);
  assert.doesNotMatch(noSched, /继续赶稿改线稿/);
  // 两边都保留物品和时段
  assert.match(noSched, /泡面/);
  assert.match(noSched, /下午/);
});

test('差遣场景下硬性规则不再要求「以作息为准」', () => {
  const normal = imagegen.scheduleRuleLine(SCHED);
  const errand = imagegen.scheduleRuleLine(SCHED, { override: true });
  assert.match(normal, /以作息地点为准/);
  assert.match(normal, /继续赶稿改线稿/);
  // 差遣：不写作息那件事，也不写「以作息为准」，但仍然给时段光线和禁字规则
  assert.doesNotMatch(errand, /以作息地点为准/);
  assert.doesNotMatch(errand, /继续赶稿改线稿/);
  assert.match(errand, /下午/);
  assert.match(errand, /水印/);
});

test('i2i 提示词里 errand 同样生效，且禁字规则只出现一次', () => {
  const moment = imagegen.composeMoment({ scheduleNow: SCHED, scene: '刚在楼下小卖部买泡面，手里拿着泡面', errand: true });
  const p = imagegen.buildI2IPrompt(moment, 'adult', SCHED, false, 'subject', [], true);
  assert.doesNotMatch(p, /以作息地点为准/);
  assert.doesNotMatch(p, /继续赶稿改线稿/);
  assert.match(p, /泡面/);
  const rule = '画面里不要出现任何文字、数字、钟表时刻';
  assert.equal(p.split(rule).length - 1, 1, '禁字规则不能重复（长提示词会更容易被截断）');
});

test('runCommand 在 10 分钟内会用上差遣，把画面换成那件事', () => {
  const bot = Object.create(Bot.prototype);
  bot.config = { image: { apiKey: 'k', enabled: true }, group: {} };
  bot.logger = { info() {}, warn() {} };
  const state = { errand: { act: '买泡面', place: '楼下小卖部', obj: '泡面', ts: Date.now() } };
  const out = bot.runCommand({
    command: { type: 'draw', arg: '买到之后拍张照片给我', raw: '' },
    msg: {}, key: 'k', profile: null, state, nowMs: Date.now(), atMe: true, isMaster: true,
  });
  assert.ok(out.image, '应该有画面');
  assert.equal(out.image.errand, true, '要标记成差遣，画图时作息让位');
  assert.match(out.image.prompt, /泡面/);
  assert.match(out.image.prompt, /小卖部/);
});

test('差遣过期（>10 分钟）就不再套用，回到原话', () => {
  const bot = Object.create(Bot.prototype);
  bot.config = { image: { apiKey: 'k', enabled: true }, group: {} };
  bot.logger = { info() {}, warn() {} };
  const state = { errand: { act: '买泡面', place: '楼下小卖部', obj: '泡面', ts: Date.now() - 11 * 60 * 1000 } };
  const out = bot.runCommand({
    command: { type: 'draw', arg: '买到之后拍张照片给我', raw: '' },
    msg: {}, key: 'k', profile: null, state, nowMs: Date.now(), atMe: true, isMaster: true,
  });
  assert.equal(out.image.errand, false);
  assert.doesNotMatch(out.image.prompt, /小卖部/);
});

test('主人明确点了画面时，差遣不覆盖（用户说的优先）', () => {
  const bot = Object.create(Bot.prototype);
  bot.config = { image: { apiKey: 'k', enabled: true }, group: {} };
  bot.logger = { info() {}, warn() {} };
  const state = { errand: { act: '买泡面', place: '楼下小卖部', obj: '泡面', ts: Date.now() } };
  const out = bot.runCommand({
    command: { type: 'draw', arg: '你在海边晒太阳', raw: '' },
    msg: {}, key: 'k', profile: null, state, nowMs: Date.now(), atMe: true, isMaster: true,
  });
  assert.equal(out.image.errand, false, '用户点名了画面，不该套差遣');
  assert.match(out.image.prompt, /海边/);
});

/* ---- 2026-11-28：用户点名场地 vs 作息地点，不能两条硬规则打架 ---- */

const SCENES = [
  { id: '厨房', name: '厨房', file: '/k.jpg', mime: 'image/jpeg',
    desc: '这是一个温馨的家庭厨房，厨房内有一个大窗户，窗台上摆着绿萝。' },
  { id: '书房', name: '书房', file: '/s.jpg', mime: 'image/jpeg',
    desc: '这是一个安静的书房，有一张木质书桌和台灯。' },
];
const SCHED2 = { text: '在书房看书学习', hour: 16, minute: 0, clock: '16:00' };

test('用户点名场地时，作息规则退成「只管时段」，不再强制作息地点', () => {
  // 复现用户原话：「在厨房做饭，拍张照片看看」。以前这里同时出现
  // 「拍摄地点是厨房」和「以作息地点为准（书房）」两条互斥硬指令。
  const moment = imagegen.composeMoment({
    scheduleNow: SCHED2, scene: '在厨房做饭，拍张照片看看',
    shotKind: 'pov', place: SCENES, errand: false,
  });
  const locked = Boolean(imagegen.hitPlace(SCENES, '在厨房做饭，拍张照片看看'));
  const p = imagegen.buildI2IPrompt(moment, 'adult', SCHED2, false, 'pov', SCENES, false, '', 'scene', locked);
  assert.match(p, /厨房/, '用户点名的场地要在画面里');
  assert.doesNotMatch(p, /以作息地点为准/, '地点已被用户锁定，作息不能再抢');
  assert.match(p, /【时间规则】/, '但时段/光线规则还要在');
  assert.match(p, /下午/, '光线仍要匹配当前时段');
  assert.doesNotMatch(p, /在书房看书学习/, '不能把作息那件事也写进画面');
});

test('用户没点名场地时，作息地点仍然是硬规则', () => {
  const moment = imagegen.composeMoment({
    scheduleNow: SCHED2, scene: '你在干什么呢，拍张照片看看',
    shotKind: 'pov', place: SCENES, errand: false,
  });
  const p = imagegen.buildI2IPrompt(moment, 'adult', SCHED2, false, 'pov', SCENES, false, '', 'scene', false);
  assert.match(p, /以作息地点为准/, '用户没指定地点，就按作息来');
  assert.match(p, /书房/);
});

test('同一场景描述在一条 prompt 里只出现一次，不再重复占位', () => {
  const moment = imagegen.composeMoment({
    scheduleNow: SCHED2, scene: '在厨房做饭，拍张照片看看',
    shotKind: 'pov', place: SCENES, errand: false,
  });
  const p = imagegen.buildI2IPrompt(moment, 'adult', SCHED2, false, 'pov', SCENES, false, '', 'scene', true);
  assert.equal(p.split('这是一个温馨的家庭厨房').length - 1, 1, '厨房描述只能出现一次');
  assert.equal(p.split('厨房内有一个大窗户').length - 1, 1, '窗户细节只能出现一次');
});

test('用户点名便利店时，不再写出「背景是作息现场 + 四周是便利店」两个地点', () => {
  const moment = imagegen.composeMoment({
    scheduleNow: SCHED2, scene: '在便利店买泡面，拍张照片',
    shotKind: 'subject', place: SCENES, errand: false,
  });
  // 没有 obj（泡面在 COMMON_OBJECTS_RE 里），但 housePlace 命中就该挡住 placePart
  assert.doesNotMatch(moment, /背景是「在书房看书学习」的现场/);
  assert.match(moment, /便利店/);
});

test('「去楼下小卖部买包泡面」这句本身仍然照常聊天（不被命令吃掉）', () => {
  // 这是最容易做错的地方：把它做成命令，她就不会回「这个点吃泡面啊主人」了
  const c = extractCommand('去楼下小卖部买包泡面');
  assert.equal(c, null, '必须是 null，交给正常聊天');
  // 但 system prompt 里能带上这句上下文（她的记忆里有），不影响
  const sys = buildSystem({
    config: { persona: {}, chat: {} }, msg: { text: '去楼下小卖部买包泡面', senderName: '主人' },
    profile: null, notes: [], now: new Date(),
  });
  assert.equal(typeof sys, 'string');
});
