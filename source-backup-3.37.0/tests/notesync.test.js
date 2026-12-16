'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const noteSync = require('../src/noteSync');
const { MemoryCurve } = require('../src/ebbinghaus');
const { ProfileBook } = require('../src/profiles');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notesync-'));
  const curve = new MemoryCurve({ file: path.join(dir, 'curve.json'), config: {} });
  const book = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  // 和 server.js 一样：曲线归档「小事」时档案同步删
  curve.onForget = (item) => noteSync.onCurveForgetNote(book, item);
  return { dir, curve, book };
}

test('syncNotesToCurve：档案小事进曲线，删除的同步归档', () => {
  const { dir, curve, book } = setup();
  try {
    const p = book.upsert({ name: '小海', platform: 'wechat', uid: 'wxid_a', relation: 'friend', notes: ['住在海边', '喜欢猫'] });
    const out = noteSync.syncNotesToCurve({ profileBook: book, curve, person: p });
    assert.equal(out.added, 2);
    assert.equal(curve.items.filter((i) => i.kind === 'note').length, 2);
    assert.ok(curve.items.every((i) => i.scope === 'person' && i.source === 'profile'));

    // 档案里删掉一条 → 再同步时曲线里对应条目归档
    const p2 = book.get(p.id);
    p2.notes = p2.notes.filter((n) => n !== '喜欢猫');
    book.markDirty();
    const out2 = noteSync.syncNotesToCurve({ profileBook: book, curve, person: p2 });
    assert.equal(out2.archived, 1);
    assert.equal(curve.items.filter((i) => i.kind === 'note').length, 1);
    assert.ok(curve.items[0].text.includes('海边'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('曲线遗忘小事 → 档案 notes 同步删；恢复 → 档案找回', () => {
  const { dir, curve, book } = setup();
  try {
    const p = book.upsert({ name: '小海', platform: 'wechat', uid: 'wxid_a', notes: ['怕黑'] });
    noteSync.syncNotesToCurve({ profileBook: book, curve, person: p });
    const item = curve.items.find((i) => i.kind === 'note');
    curve.forget(item, 'curve');
    // onForget 钩子把档案里这条也删了
    assert.deepEqual(book.get(p.id).notes, []);
    assert.equal(curve.forgotten.length, 1);

    // 「捡回来」：曲线恢复 + 档案恢复
    curve.restore(item.id);
    assert.equal(noteSync.onCurveRestoreNote(book, item), true);
    assert.deepEqual(book.get(p.id).notes, ['怕黑']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('noteCurveDetails / personMemoryStats：带保留率和记忆概况', () => {
  const { dir, curve, book } = setup();
  try {
    const p = book.upsert({ name: '小海', platform: 'wechat', uid: 'wxid_a', notes: ['怕黑'] });
    noteSync.syncNotesToCurve({ profileBook: book, curve, person: p });
    const details = noteSync.noteCurveDetails(curve, book.get(p.id));
    assert.equal(details.length, 1);
    assert.equal(details[0].text, '怕黑');
    assert.ok(details[0].retention > 0 && details[0].retention <= 1);
    assert.ok(details[0].clarity);

    const st = noteSync.personMemoryStats(curve, book.get(p.id));
    assert.equal(st.items, 1);
    assert.equal(st.notes, 1);
    assert.ok(st.avgRetention > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('手动档（没 uid）：用档案 id 顶着，对上真实 uid 后旧条目作废', () => {
  const { dir, curve, book } = setup();
  try {
    const pm = book.upsert({ name: '前任', relation: 'former_master', notes: ['养过一只橘猫'] });
    noteSync.syncNotesToCurve({ profileBook: book, curve, person: pm });
    assert.equal(curve.items.filter((i) => i.kind === 'note' && i.uid === pm.id).length, 1);
    assert.equal(noteSync.noteCurveDetails(curve, pm).length, 1);

    // 对上真实 uid：新条目用 uid，旧的伪 id 条目归档，不重复
    book.upsert({ id: pm.id, uid: 'wxid_real' });
    noteSync.syncNotesToCurve({ profileBook: book, curve, person: book.get(pm.id) });
    assert.equal(curve.items.filter((i) => i.kind === 'note' && i.uid === 'wxid_real').length, 1);
    assert.equal(curve.items.filter((i) => i.kind === 'note' && i.uid === pm.id).length, 0);
    assert.equal(noteSync.noteCurveDetails(curve, book.get(pm.id)).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('forgetNoteByUid / addNoteByUid：文本相似就算同一条', () => {
  const { dir, curve, book } = setup();
  try {
    const p = book.upsert({ name: '小海', platform: 'wechat', uid: 'wxid_a', notes: ['住在海边，会游泳'] });
    assert.equal(book.forgetNoteByUid('wxid_a', '住在海边，会游泳。'), true);
    assert.deepEqual(book.get(p.id).notes, []);
    assert.equal(book.addNoteByUid('wxid_a', '怕黑'), true);
    assert.equal(book.addNoteByUid('wxid_a', '怕黑。'), false); // 重复不加
    assert.deepEqual(book.get(p.id).notes, ['怕黑']);
    // 找不到人 → 安静失败
    assert.equal(book.forgetNoteByUid('wxid_nobody', 'x'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('小事分大小和玩笑：【大事】3 /【玩笑】1 / 没标 2（玩笑忘得快，大事记得牢）', () => {
  const { dir, curve, book } = setup();
  try {
    const p = book.upsert({
      name: '小海', platform: 'wechat', uid: 'wxid_a',
      notes: ['【大事】生日是 5 月 12 日', '【玩笑】说要请我吃满汉全席', '喜欢猫', '【小事】住公司附近'],
    });
    noteSync.syncNotesToCurve({ profileBook: book, curve, person: p });
    const byText = (t) => curve.items.find((i) => i.kind === 'note' && i.text === t);
    assert.equal(noteSync.noteImportance('【大事】生日是 5 月 12 日'), 3);
    assert.equal(noteSync.noteImportance('【玩笑】说要请我吃满汉全席'), 1);
    assert.equal(noteSync.noteImportance('喜欢猫'), 2);
    assert.equal(byText('【大事】生日是 5 月 12 日').importance, 3);
    assert.equal(byText('【玩笑】说要请我吃满汉全席').importance, 1);
    assert.equal(byText('喜欢猫').importance, 2);
    assert.equal(byText('【小事】住公司附近').importance, 2);
    // 稳度差距：大事的初始强度要比玩笑高一大截（2.2^(3-1) vs 2.2^0）
    const big = byText('【大事】生日是 5 月 12 日').stability;
    const joke = byText('【玩笑】说要请我吃满汉全席').stability;
    assert.ok(big > joke * 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
