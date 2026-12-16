'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ActionQueue, ACTION_KINDS, KIND_LABEL } = require('../src/actions');

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-actions-'));
  return path.join(dir, 'actions.json');
}

test('队列：没文件就是空队列，取任务返回 null', () => {
  const q = new ActionQueue({ file: tmpFile() });
  assert.deepEqual(q.counts(), { pending: 0, running: 0, done: 0, failed: 0, skipped: 0 });
  assert.equal(q.take(), null);
  assert.deepEqual(q.list(), []);
});

test('队列：认识的六种动作', () => {
  assert.deepEqual(ACTION_KINDS, ['poke', 'moments', 'friend', 'accept', 'comment', 'read-moments']);
  assert.equal(KIND_LABEL.poke, '拍一拍');
  assert.equal(KIND_LABEL.accept, '同意好友申请');
  assert.equal(KIND_LABEL.comment, '回朋友圈评论');
});

test('队列：不认识的动作直接报错（别让网队塞奇怪的东西进来）', () => {
  const q = new ActionQueue({ file: tmpFile() });
  assert.throws(() => q.push('deleteAccount', {}), /不认识的动作用/);
});

test('排队 → 取任务 → 回报成功，状态从头走一遍', () => {
  const file = tmpFile();
  const q = new ActionQueue({ file });
  const { item, deduped } = q.push('poke', { who: '眭儒恩' });
  assert.equal(deduped, false);
  assert.equal(item.status, 'pending');
  assert.equal(item.payload.who, '眭儒恩');

  const task = q.take();
  assert.equal(task.kind, 'poke');
  assert.equal(task.payload.who, '眭儒恩');
  assert.equal(q.counts().running, 1);
  // 队列里只有一条，第二次取应当没活
  assert.equal(q.take(), null);

  const done = q.finish(task.id, { ok: true, note: '我拍了拍 "眭儒恩"' });
  assert.equal(done.status, 'done');
  assert.equal(done.note, '我拍了拍 "眭儒恩"');
  assert.equal(q.counts().done, 1);
});

test('回报：跳过 / 失败分开记', () => {
  const q = new ActionQueue({ file: tmpFile() });
  const a = q.push('accept', { names: ['某个行名'] }).item;
  q.take();
  assert.equal(q.finish(a.id, { skipped: true, note: '没有待验证的申请' }).status, 'skipped');
  const b = q.push('friend', { account: '13800138000' }).item;
  q.take();
  assert.equal(q.finish(b.id, { ok: false, note: '无法找到该用户' }).status, 'failed');
  assert.equal(q.counts().skipped, 1);
  assert.equal(q.counts().failed, 1);
});

test('去重：同样的 dedupeKey 还在排队就不重复排', () => {
  const q = new ActionQueue({ file: tmpFile() });
  const first = q.push('friend', { account: '13800138000', dedupeKey: 'friend:13800138000' });
  const again = q.push('friend', { account: '13800138000', dedupeKey: 'friend:13800138000' });
  assert.equal(first.deduped, false);
  assert.equal(again.deduped, true);
  assert.equal(again.item.id, first.item.id);
  assert.equal(q.counts().pending, 1);
  // 做完之后再排同一个人，是新的任务（今天加过 ≠ 永远不加）
  const task = q.take();
  q.finish(task.id, { ok: true });
  const third = q.push('friend', { account: '13800138000', dedupeKey: 'friend:13800138000' });
  assert.equal(third.deduped, false);
});

test('卡死的 running 会被回收重排（桥接蹦了也不会卡一辈子）', () => {
  const q = new ActionQueue({ file: tmpFile() });
  const { item } = q.push('moments', { text: '今天有点困' });
  const task = q.take();
  assert.equal(q.counts().running, 1);
  // 手动把开始时间往前挪 10 分钟，模拟执行到一半桥接没了
  q.items.find((x) => x.id === task.id).startedAt = Date.now() - 10 * 60 * 1000;
  const again = q.take();
  assert.equal(again.id, item.id, '应当重新拿到同一条任务');
  assert.match(q.items.find((x) => x.id === item.id).note, /重排/);
});

test('落盘：换一个实例还能读到（服务重启不丢队列）', () => {
  const file = tmpFile();
  const q1 = new ActionQueue({ file });
  q1.push('moments', { text: '海边的风好大' });
  const q2 = new ActionQueue({ file });
  const task = q2.take();
  assert.equal(task.kind, 'moments');
  assert.equal(task.payload.text, '海边的风好大');
});

test('列表：新的在前，可以按状态过滤', () => {
  const q = new ActionQueue({ file: tmpFile() });
  const a = q.push('poke', { who: 'A' }).item;
  const b = q.push('poke', { who: 'B' }).item;
  q.take();
  q.finish(a.id, { ok: true });
  const all = q.list({ limit: 10 });
  assert.equal(all.length, 2);
  assert.equal(all[0].id, b.id, '后加的排前面');
  const doneOnly = q.list({ status: 'done' });
  assert.deepEqual(doneOnly.map((x) => x.id), [a.id]);
  const pendingOrRunning = q.list({ status: 'pending,running' });
  assert.deepEqual(pendingOrRunning.map((x) => x.id), [b.id]);
});

test('文件坏了当成空队列，不炸', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '{ 这不是 json', 'utf8');
  const q = new ActionQueue({ file });
  assert.deepEqual(q.counts(), { pending: 0, running: 0, done: 0, failed: 0, skipped: 0 });
});
