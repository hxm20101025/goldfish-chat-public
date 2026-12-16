'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ProfileBook, noteLimitOf, canRefreshTagline, TAGLINE_REFRESH_MINUTES } = require('../src/profiles');
const { MemoryCurve } = require('../src/ebbinghaus');
const { DEFAULT_CONFIG } = require('../src/config');
const persona = require('../src/persona');

const DAY = 86400000;

function tempBook(cfg = {}, startTs = Date.now()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-expand-'));
  const file = path.join(dir, 'profiles.json');
  let nowMs = startTs;
  const book = new ProfileBook({ file, config: cfg, now: () => nowMs });
  return { book, dir, file, setNow: (t) => { nowMs = t; } };
}

function tempCurve(cfg = {}, now = Date.now()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-curve-'));
  const curve = new MemoryCurve({ file: path.join(dir, 'curve.json'), config: cfg, now: () => now });
  return { curve, dir };
}

// ── ① 「下次见到 TA 可以说些什么」改成每轮对话后就总结 ──────────────

test('默认每轮归纳都能重写 tagline，不再按自然日锁', () => {
  const t0 = new Date(2026, 4, 1, 10, 0, 0).getTime();
  const { book, dir, setNow } = tempBook({}, t0);
  try {
    const p = book.observe({ platform: 'web', uid: 'u1', name: '阿螈', text: '在吗' });
    book.applyInsight(p.id, { tagline: '问问他球拍换了没' });
    // 同一分钟里再来一轮，也该换得动
    setNow(t0 + 60000);
    book.applyInsight(p.id, { tagline: '问问他刚才那条语音说了啥' });
    assert.equal(book.get(p.id).tagline, '问问他刚才那条语音说了啥');
    setNow(t0 + 120000);
    book.applyInsight(p.id, { tagline: '问问他周末去不去打球' });
    assert.equal(book.get(p.id).tagline, '问问他周末去不去打球');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('canRefreshTagline：minMinutes 为 0 永远可以，为正数才按间隔', () => {
  const t0 = Date.now();
  const person = { taglineAt: t0 };
  assert.equal(TAGLINE_REFRESH_MINUTES, 0, '默认不锁');
  assert.equal(canRefreshTagline({ taglineAt: 0 }, t0), true);
  assert.equal(canRefreshTagline(person, t0), true);
  assert.equal(canRefreshTagline(person, t0 + 1000, 0), true);
  assert.equal(canRefreshTagline(person, t0 + 1000, 60), false);
  assert.equal(canRefreshTagline(person, t0 + 61 * 60000, 60), true);
});

test('档案提示词里的 tagline 说明改成「顺着刚聊完的往下接」', () => {
  const t0 = new Date(2026, 4, 1, 10, 0, 0).getTime();
  const { book, dir } = tempBook({}, t0);
  try {
    const p = book.observe({ platform: 'web', uid: 'u2', name: '小海', text: '在' });
    book.applyInsight(p.id, { tagline: '问问他南京那趟玩得怎么样' });
    const block = book.block(book.get(p.id));
    assert.match(block, /下次见到 TA 可以说些什么/);
    assert.match(block, /问问他南京那趟玩得怎么样/);
    assert.match(block, /5 月 1 日写的/);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── ② 记忆扩容：当天大小事都能读到 ──────────────────────────────

test('noteLimitOf 扩容到 120 / 40，一天攒的事不会被丢掉', () => {
  assert.equal(noteLimitOf('master'), 120);
  assert.equal(noteLimitOf('stranger'), 40);
  assert.equal(noteLimitOf('friend'), 40);
});

test('当天连记 30 条小事，提示词里一条不少（以前 12 条就截断）', () => {
  const t0 = new Date(2026, 4, 1, 9, 0, 0).getTime();
  const { book, dir } = tempBook({}, t0);
  try {
    const p = book.observe({ platform: 'web', uid: 'u3', name: '小鲸', text: '在' });
    const many = Array.from({ length: 30 }, (_, i) => `第${i + 1}件事`);
    book.upsert({ id: p.id, notes: many });
    const block = book.block(book.get(p.id));
    for (let i = 1; i <= 30; i += 1) assert.match(block, new RegExp(`第${i}件事`));
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('提示词里大事和小事分两栏写，不是混在一起的一段', () => {
  const t0 = new Date(2026, 4, 1, 9, 0, 0).getTime();
  const { book, dir } = tempBook({}, t0);
  try {
    const p = book.observe({ platform: 'web', uid: 'u4', name: '阿螈', text: '在' });
    book.upsert({ id: p.id, notes: ['【大事】考上了研究生', '今天吃了碗面'] });
    const block = book.block(book.get(p.id));
    assert.match(block, /你记得关于 TA 的大事：.*考上了研究生/);
    assert.match(block, /你还记得关于 TA 的小事：.*今天吃了碗面/);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('memory.maxNotesPerUser 默认 0（全给），填正数才封顶', () => {
  assert.equal(DEFAULT_CONFIG.memory.maxNotesPerUser, 0);
});

// ── ③ 不自动复习、不自动遗忘、不出现「复习」二字 ────────────────

test('recall 默认不复习（reps 不涨、reviewed 为 0）', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  try {
    const old = curve.remember({ text: '讨厌香菜', uid: 'u1', name: '小海', at: now - 40 * DAY });
    const out = curve.recall({ uid: 'u1', limit: 5, at: now });
    assert.equal(out.reviewed, 0);
    assert.equal(old.item.reps, 0);
    assert.equal(curve.items[0].lastReviewAt, old.item.lastReviewAt, 'lastReviewAt 也不该被偷偷刷');
  } finally {
    curve.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tick 跌破遗忘线只打 forgetDueAt 记号，不删记忆', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  try {
    const out = curve.remember({ text: '怕黑', uid: 'u1', name: '小海', at: now - 90 * DAY });
    const tick = curve.tick(now);
    assert.equal(tick.forgotten, 0);
    assert.equal(curve.items.length, 1);
    assert.ok(curve.items[0].forgetDueAt > 0);
    assert.equal(curve.forgotten.length, 0);
    // 再 tick 一次不会重复写记号
    const before = curve.items[0].forgetDueAt;
    curve.tick(now + 1000);
    assert.equal(curve.items[0].forgetDueAt, before);
    assert.ok(out.item.id);
  } finally {
    curve.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('笔记同步到曲线后往回读，也不会被曲线偷偷删掉', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  try {
    curve.remember({ text: '他养了一只叫豆豆的猫', uid: 'u1', name: '小海', kind: 'note', at: now - 200 * DAY });
    curve.tick(now);
    const out = curve.recall({ uid: 'u1', limit: 10, at: now });
    assert.ok(out.lines.length >= 1, '很久以前的小事还在，能读到');
    assert.ok(out.lines.some((l) => l.includes('豆豆')));
  } finally {
    curve.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('提示词里不许出现「复习」二字（她会说「想起来了」）', () => {
  const t0 = new Date(2026, 4, 1, 10, 0, 0).getTime();
  const system = persona.buildSystem({
    config: DEFAULT_CONFIG,
    msg: {
      senderName: '小海',
      chatType: 'private',
      isMaster: false,
      memoryLines: ['他养了一只猫'],
    },
    profile: { count: 3, notes: ['喜欢猫'] },
    notes: ['喜欢猫'],
    now: new Date(t0),
  });
  assert.match(system, /不要提「复习」/);
  assert.match(system, /想起来了/);
});

test('长期记忆块的上限放宽到 40 条', () => {
  const lines = Array.from({ length: 45 }, (_, i) => `第${i + 1}条记忆`);
  const system = persona.buildSystem({
    config: DEFAULT_CONFIG,
    msg: { senderName: '小海', chatType: 'private', isMaster: false, memoryLines: lines },
    profile: { count: 1, notes: [] },
    notes: [],
    now: new Date(),
  });
  assert.match(system, /第1条记忆/);
  assert.match(system, /第40条记忆/);
  assert.doesNotMatch(system, /第41条记忆/, '超过 40 才截');
});
