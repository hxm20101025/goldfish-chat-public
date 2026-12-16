'use strict';

/**
 * 回复延迟：桥接发送链路上的每一段等待，都不能再是写死的长值。
 *
 * 真实现象（2026-11-15 的日志）：
 *   [20:05:42] 拟人节流：120s 内已写 6 次（send-file），冷却 48s 再继续
 *   [20:08:25] 拟人节流：120s 内已写 6 次（send），冷却 51s 再继续
 *   [20:09:16] UIA 发送耗时 52.9s（打开会话+输入）
 * 服务端从「收到」到「交给桥接」只要 1~2 秒 —— 慢的全在发送这一段：
 *   1. 库的 rhythm 写动作节流（natural 2.5~6 秒一次、每 120 秒只许 6 次、
 *      撞上限冷却 30~75 秒）在群里一热闹就必然撞满；
 *   2. rate_guard 还额外要求同会话隔 3~8 秒，和 1 是串联的；
 *   3. 打字时间封顶 4.5 秒、附件前摇 1.2~3.6 秒，一条「文字+表情包」能再叠五秒。
 * 这些值现在全部收进 config，默认值也调松了，但仍然保持随机、非等距。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const bridge = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');
const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
const example = JSON.parse(fs.readFileSync(path.join(root, 'config.example.json'), 'utf8'));
const debug = fs.readFileSync(path.join(root, 'web', 'debug.html'), 'utf8');

/** 取一个 Python 函数体的源码，找不到就抛错（比 indexOf 静默返回 -1 好排障）。 */
function fnOf(start, end) {
  const i = bridge.indexOf(start);
  assert.ok(i >= 0, '桥接里找不到 ' + start);
  const j = bridge.indexOf(end, i);
  assert.ok(j > i, '桥接里找不到 ' + start + ' 的结尾 ' + end);
  return bridge.slice(i, j);
}

test('写动作节流不再写死库的 natural 档，改成按 config 覆盖', () => {
  // set_profile 只决定光标/按键抖动，真正的间隔由 configure 覆盖
  assert.match(bridge, /_rhythm\.configure\(/, '要在 set_profile 之后用 configure 覆盖间隔');
  const seg = fnOf('_applied = _rhythm.set_profile(', '# 像真人一点的开关打一行日志');
  assert.match(seg, /gap=\(WRITE_GAP, WRITE_GAP \* 2\.2\)/, '写动作间隔要按 WRITE_GAP 算');
  assert.match(seg, /burst=WRITE_BURST/, '突发上限要按 WRITE_BURST 算');
  assert.match(seg, /cooloff=\(WRITE_COOLOFF \* 0\.6, WRITE_COOLOFF \* 1\.4\)/, '冷却时长要按 WRITE_COOLOFF 算');
});

test('写动作节流的三个默认值都比库的 natural 松（否则刷屏必然被冻住）', () => {
  // 库 natural：gap(2.5,6.0)、burst 6/120s、cooloff(30,75)
  const gap = config.wechat.writeGapSec;
  assert.equal(typeof gap, 'number');
  assert.ok(gap < 2.5, '写动作最小间隔要小于库的 2.5 秒，现在 ' + gap);
  assert.ok(gap * 2.2 < 6.0, '写动作最大间隔也要小于库的 6 秒，现在 ' + gap * 2.2);
  assert.ok(config.wechat.writeBurst > 6, '每 120 秒允许的写动作数要大于库的 6，现在 ' + config.wechat.writeBurst);
  assert.ok(config.wechat.writeCooloffSec < 30, '冷却要短于库的 30 秒，现在 ' + config.wechat.writeCooloffSec);
  // 仍然不许把自己调成脚本：间隔不能是 0，突发不能无上限
  assert.ok(gap >= 0.4, '间隔不能小到看不出停顿');
  assert.ok(config.wechat.writeBurst <= 60, '突发上限别开到无限');
});

test('同会话最小间隔改成可配，且不再是 3~8 秒', () => {
  const fn = fnOf('def rate_guard(', 'def _looks_like_same_group(');
  assert.doesNotMatch(fn, /random\.uniform\(3\.0, 8\.0\)/, 'rate_guard 里不能再写死 3~8 秒');
  assert.match(fn, /random\.uniform\(MIN_REPLY_GAP, MAX_REPLY_GAP\)/, '要按 config 的区间取随机值');
  assert.ok(config.wechat.minReplyGapSec < 3.0, '最小间隔要小于原来的 3 秒');
  assert.ok(config.wechat.maxReplyGapSec < 8.0, '最大间隔要小于原来的 8 秒');
  assert.ok(config.wechat.maxReplyGapSec > config.wechat.minReplyGapSec, '上限要大于下限');
});

test('打字时间上限和附件前摇都收进 config，默认比原来短', () => {
  assert.equal(config.wechat.typeMaxSec, 3.2);
  assert.ok(config.wechat.typeMaxSec < 4.5, '打字封顶要比原来的 4.5 秒短');
  assert.equal(config.wechat.attachGapSec, 0.6);
  assert.ok(config.wechat.attachGapSec < 1.2, '附件前摇要比原来的 1.2 秒短');

  const delay = fnOf('def type_delay(', 'def rate_guard(');
  assert.match(delay, /globals\(\)\.get\("TYPE_MAX_SEC"/, '打字上限要读常量，不能再写死 4.5');
  assert.doesNotMatch(delay, /min\(4\.5,/, '不能还留一个写死的 4.5 上限');

  const pause = fnOf('def human_pause(', 'def type_delay(');
  assert.match(pause, /globals\(\)\.get\("ATTACH_BASE"/, '附件前摇要读常量');
  assert.doesNotMatch(pause, /base = 1\.2 \+ random\.uniform\(0\.0, 1\.4\)/, '不能还留写死的 1.2 起跳');
});

test('「走神」的概率和时长也收窄了（一次走神 4 秒 + 打字 4.5 秒太慢）', () => {
  const pause = fnOf('def human_pause(', 'def type_delay(');
  assert.match(pause, /random\.random\(\) < 0\.06/, 'think 走神概率从 12% 收到 6%');
  assert.match(pause, /random\.uniform\(1\.0, 2\.5\)/, 'think 走神时长从 1.5~4.0 收到 1.0~2.5');
});

test('拟人节奏仍然是随机、非等距的（别为了快退回到像脚本）', () => {
  // 快不等于固定：这几个「抖一下」的入口都得还在
  assert.match(bridge, /def human_spread\(/, '抖动函数要还在');
  assert.match(bridge, /time\.sleep\(human_spause|time\.sleep\(human_pause/, '气泡之间仍然要经过 human_pause');
  assert.match(bridge, /def type_delay\(/, '按字数算的打字时间要还在');
  // 间隔在区间里取随机，不是常数
  const fn = fnOf('def rate_guard(', 'def _looks_like_same_group(');
  assert.match(fn, /random\.uniform\(/, '最小间隔必须是随机的');
});

test('config.json 和 config.example.json 的延迟相关键完全一致', () => {
  const keys = ['typeMaxSec', 'attachGapSec', 'writeGapSec', 'writeBurst', 'writeCooloffSec', 'minReplyGapSec', 'maxReplyGapSec'];
  for (const k of keys) {
    assert.equal(config.wechat[k], example.wechat[k], 'config.json 与示例的 ' + k + ' 不一致');
    assert.ok(Object.prototype.hasOwnProperty.call(config.wechat, '_' + k), '缺少 _' + k + ' 中文说明');
  }
});

test('控制台里这些新设置都有中文名', () => {
  for (const k of ['typeMaxSec', 'attachGapSec', 'writeGapSec', 'writeBurst', 'writeCooloffSec', 'minReplyGapSec', 'maxReplyGapSec']) {
    assert.match(debug, new RegExp("'" + 'wechat\\.' + k + "':\\s*\\["), 'debug.html 缺少 wechat.' + k + ' 的中文名');
  }
});
