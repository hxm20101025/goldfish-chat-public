'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ProfileBook, noteLimitOf } = require('../src/profiles');
const noteSync = require('../src/noteSync');

function tempBook() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-notelimit-'));
  const file = path.join(dir, 'profiles.json');
  const book = new ProfileBook({ file, config: {} });
  return { book, file, dir };
}

// 2026-11-14 记忆扩容：主人 50 → 120，其他人 12 → 40。
// 用户的诉求是「当天的大小事都要能读到」，原来的 12 条连一天都不够。
test('noteLimitOf：主人 120 条，其他人默认 40 条', () => {
  assert.equal(noteLimitOf('master'), 120);
  assert.equal(noteLimitOf('stranger'), 40);
  assert.equal(noteLimitOf('friend'), 40);
  assert.equal(noteLimitOf(''), 40);
  assert.equal(noteLimitOf(undefined), 40);
});

test('陌生人建 45 条小事只留 40 条，主人留 120 条', () => {
  const { book, dir } = tempBook();
  try {
    const many = Array.from({ length: 45 }, (_, i) => `小事${i + 1}`);
    const stranger = book.upsert({ name: '路人', platform: 'wechat', uid: 'wxid_s', relation: 'stranger', notes: many });
    assert.equal(stranger.notes.length, 40);
    assert.deepEqual(stranger.notes, many.slice(0, 40));

    const many130 = Array.from({ length: 130 }, (_, i) => `大事${i + 1}`);
    const master = book.upsert({ name: '主人', platform: 'wechat', uid: 'wxid_m', relation: 'master', notes: many130 });
    assert.equal(master.notes.length, 120);
    assert.deepEqual(master.notes, many130.slice(0, 120));
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('addNoteByUid 也按关系封顶：陌生人满 40 条后再加仍只留 40 条', () => {
  const { book, dir } = tempBook();
  try {
    const notes = Array.from({ length: 40 }, (_, i) => `小事${i + 1}`);
    const p = book.upsert({ name: '路人', platform: 'wechat', uid: 'wxid_s', relation: 'stranger', notes });
    // 满 40 条后，新增一条会被 slice 截掉（保留最旧的 40 条），总数仍 40
    const added = book.addNoteByUid('wxid_s', '多出来的第四十一条');
    assert.equal(book.get(p.id).notes.length, 40);
    assert.ok(added === true || added === false);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('曲线恢复一条小事：主人满 120 条后仍封顶在 120', () => {
  const { book, dir } = tempBook();
  try {
    const notes120 = Array.from({ length: 120 }, (_, i) => `大事${i + 1}`);
    const p = book.upsert({ name: '主人', platform: 'wechat', uid: 'wxid_m', relation: 'master', notes: notes120 });
    const restored = noteSync.onCurveRestoreNote(book, { kind: 'note', uid: 'wxid_m', text: '刚找回来的一条' });
    assert.equal(book.get(p.id).notes.length, 120);
    assert.ok(restored === true || restored === false);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
