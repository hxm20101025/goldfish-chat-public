'use strict';

/**
 * 2026-11-29 用户实测诉求：「好吃吗？拿叉子举起培根拍一张。」带入生成要求。
 * 之前两处断点：
 *   1) bot.extractCommand 不认「拍一张」结尾（没有照片名词），整句当闲聊；
 *   2) 就算认了，composeMoment 把「拿叉子举起培根」摊平成「站在货架前拿起…」，
 *      没有「举到镜头前的食物特写」这个主体，出图是远景人像。
 * 这组测试锁住：认命令、剥掉问句/量词、认 object、特写构图、不误伤陈述句。
 */
const test = require('node:test');
const assert = require('node:assert');
const { extractCommand } = require('../src/bot');
const imagegen = require('../src/imagegen');
const { DEFAULT_CONFIG } = require('../src/config');

const SCHED = { text: '在吃饭', hour: 12, minute: 30, clock: '12:30' };

test('认命令：「好吃吗？拿叉子举起培根拍一张。」归一化成画面主体', () => {
  const c = extractCommand('好吃吗？拿叉子举起培根拍一张。', DEFAULT_CONFIG);
  assert.ok(c, '应该认成画图命令，不是闲聊');
  assert.equal(c.type, 'draw');
  assert.match(c.arg, /培根/);
  assert.match(c.arg, /叉子|举起/);
  // 问句和「拍一张」不能塞进画面描述
  assert.ok(!c.arg.includes('好吃吗'));
  assert.ok(!c.arg.includes('拍一张'));
});

test('认 object：培根/煎蛋/吐司 等常见食物进 COMMON_OBJECTS_RE', () => {
  for (const food of ['培根', '煎蛋', '吐司', '火腿', '三明治']) {
    assert.equal(imagegen.extractObject(`拿着${food}举到镜头前`), food, `${food} 应被认成物体`);
  }
});

test('生成要求带入：「举起食物」= 镜头凑近的食物特写，不是货架前远景', () => {
  for (const text of ['好吃吗？拿叉子举起培根拍一张。', '举起培根拍一张', '拿叉子举起培根拍一张照片']) {
    const c = extractCommand(text, DEFAULT_CONFIG);
    const m = imagegen.composeMoment({ scheduleNow: SCHED, scene: c.arg });
    assert.match(m, /举到镜头前|特写/, text + ' 应带特写要求');
    assert.match(m, /培根/, text + ' 应保留食物主体');
    assert.ok(!m.includes('站在货架前'), text + ' 不该画成货架前拿东西');
  }
});

test('提示词层：特写构图不被「半身或全身构图」覆盖', () => {
  const c = extractCommand('好吃吗？拿叉子举起培根拍一张。', DEFAULT_CONFIG);
  const shot = imagegen.shotKindOf(c.arg, { hasObject: !!imagegen.extractObject(c.arg), activity: '在吃饭' });
  const m = imagegen.composeMoment({ scheduleNow: SCHED, scene: c.arg, shotKind: shot });
  const i2i = imagegen.buildI2IPrompt(m, 'adult', SCHED, false, shot);
  assert.match(i2i, /食物特写构图|镜头怼近/);
  assert.ok(!/自然的半身或全身构图/.test(i2i), '特写不该套半身全身构图');
});

test('不误伤：陈述句「我拍了一张照片」不当命令', () => {
  assert.equal(extractCommand('我拍了一张照片', DEFAULT_CONFIG), null);
});

test('不误伤：普通场景点单「画一张你在海边」仍是 subject、不触发特写', () => {
  const c = extractCommand('画一张你在海边', DEFAULT_CONFIG);
  assert.equal(c.type, 'draw');
  const m = imagegen.composeMoment({ scheduleNow: SCHED, scene: c.arg });
  assert.ok(!/举到镜头前|食物特写/.test(m));
});
