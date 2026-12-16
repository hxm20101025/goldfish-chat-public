'use strict';
/**
 * 中文斜杠命令 / 英文动作命令（2026-12-07 t5 P1 修复）。
 *
 * 事故（队长亲测，证据 `_audit/team/lead/probe_slashdraw.json`）：
 *   `src/bot.js` 的斜杠分支正则写的是 `^[/／!！]\s*([a-zA-Z]+)`，只认 ASCII 字母，
 *   而且命令表里只有 help/reset/memory/mute/unmute/forget/remember/name/status。
 *   于是：
 *     `/画一张你在海边` → 不匹配 → 掉进聊天 → 回「今晚这边有点困，画不太动…」，没有图
 *     `/draw 你在海边`  → 不匹配 → 掉进聊天，没有图
 *     `/拍一拍 <示例用户名>`    → 不匹配 → 掉进聊天，动作队列里也没有新条目
 *     `/发朋友圈 今天好累` → 不匹配 → 掉进聊天，她嘴上回「我帮你发：今天好累…」，
 *                          但 `GET /api/act` 的 counts 一点没变 —— **假确认**，用户最恨
 *
 * 这里锁住修好后的行为，同时确认原有 9 个斜杠命令一个都没坏。
 */
const test = require('node:test');
const assert = require('node:assert');

const { extractCommand } = require('../src/bot');

test('中文斜杠 + 画图：/画一张你在海边 → draw', () => {
  const c = extractCommand('/画一张你在海边');
  assert.ok(c, '必须认成命令，不能掉进聊天');
  assert.equal(c.type, 'draw');
  assert.match(c.arg, /海边/);
});

test('英文 /draw：/draw 你在海边 → draw', () => {
  const c = extractCommand('/draw 你在海边');
  assert.ok(c, '必须认成命令');
  assert.equal(c.type, 'draw');
  assert.match(c.arg, /海边/);
});

test('中文斜杠 + 拍一拍：/拍一拍 <示例用户名> → poke，who 是「<示例用户名>」', () => {
  const c = extractCommand('/拍一拍 <示例用户名>');
  assert.ok(c, '必须认成命令');
  assert.equal(c.type, 'poke');
  assert.equal(c.arg, '<示例用户名>');
});

test('中文斜杠 + 朋友圈：/发朋友圈 今天好累 → moments，正文保留', () => {
  const c = extractCommand('/发朋友圈 今天好累');
  assert.ok(c, '必须认成命令（否则就是假确认）');
  assert.equal(c.type, 'moments');
  assert.match(c.arg, /今天好累/);
});

test('全角斜杠 / 感叹号前缀同样生效', () => {
  assert.equal(extractCommand('／发朋友圈 今天好累').type, 'moments');
  assert.equal(extractCommand('!画一张你在海边').type, 'draw');
});

test('不存在的命令保持聊天：/不存在的命令xyz 不是命令', () => {
  assert.equal(extractCommand('/不存在的命令xyz'), null, '不能把普通中文闲聊吃成命令');
  assert.equal(extractCommand('/foobar'), null, '纯英文未知命令也不当命令');
  assert.equal(extractCommand('/whoami'), null);
});

test('原有 9 个斜杠命令一个都没坏', () => {
  const cases = [
    ['/help', 'help'],
    ['/h', 'help'],
    ['/reset', 'reset'],
    ['/clear', 'reset'],
    ['/memory', 'memory'],
    ['/mem', 'memory'],
    ['/mute', 'mute'],
    ['/unmute', 'unmute'],
    ['/forget <示例用户名>', 'forget'],
    ['/remember 明天考试', 'remember'],
    ['/name 小海', 'name'],
    ['/status', 'status'],
  ];
  for (const [text, type] of cases) {
    const c = extractCommand(text);
    assert.ok(c, `${text} 应该还是命令`);
    assert.equal(c.type, type, `${text} → ${type}`);
  }
});

test('/mute 30 的参数不丢（分钟数要留给上层）', () => {
  const c = extractCommand('/mute 30');
  assert.equal(c.type, 'mute');
  assert.equal(String(c.arg), '30');
});

test('带正文的斜杠命令不会丢 args', () => {
  assert.equal(extractCommand('/draw 你在海边').arg, '你在海边');
  assert.equal(extractCommand('/画图 海边').arg, '海边');
  assert.equal(extractCommand('/加好友 wxid_abc').arg, 'wxid_abc');
  assert.equal(extractCommand('/记住 明天考试').arg, '明天考试');
});

test('中文斜杠加好友 / 通过好友也认', () => {
  assert.equal(extractCommand('/加好友 小明').type, 'friend');
  assert.equal(extractCommand('/通过好友 小明').type, 'accept');
  assert.equal(extractCommand('/看看朋友圈').type, 'read-moments');
});

test('不加斜杠的老写法完全不受影响（回归护栏）', () => {
  assert.equal(extractCommand('画一张你在海边').type, 'draw');
  assert.equal(extractCommand('拍一拍 <示例用户名>').type, 'poke');
  assert.equal(extractCommand('发朋友圈 今天好累').type, 'moments');
  // 本来就该是聊天的句子不能被吃成命令
  assert.equal(extractCommand('今天天气不错'), null);
  assert.equal(extractCommand('在干嘛'), null);
  assert.equal(extractCommand('去楼下小卖部买包泡面'), null);
});
