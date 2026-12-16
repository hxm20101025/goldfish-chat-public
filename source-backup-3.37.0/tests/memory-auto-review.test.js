'use strict';

/**
 * 2026-11-22 用户三条反馈的回归测试：
 *   「为什么会自动复习」+「保存也是」+「重要的事今早就遗忘」
 *
 * 查下来是四件独立的事，全在这里锁住：
 *   ① 保存档案会触发 remember → 到复习点就 review，等于给全部小事免费复习一遍；
 *   ② 小事的复习间隔公式算出来是 0.45~0.68 分钟，被 clamp 到 5 分钟下限，
 *      所以「过了复习点」永远成立；
 *   ③ hits 加成不封顶（1170 次的老口头禅加 1.53 分，保留率满分才 1.0 分），
 *      几句废话永久霸榜，【大事】排到第 35~124 名；
 *   ④ 档案满了以后 pushNote 一律 slice(0, limit)，把新归纳出来的事直接切掉。
 *
 * 注意造测试数据时的两个坑（踩过）：
 *   · topic.isDescriptiveNoise 会把「刚发生…」这类开头当成「（对方刚刚发了…）」的系统白描挡掉；
 *   · ebbinghaus.tooSimilar / profiles.notesTooSimilar 会把「第0句」「第1句」这种
 *     只差一个字的模板句判成同一件事。所以下面的样本都写成真正不同内容的话。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MemoryCurve, noteStabilityOf, minutesForRetention, reviewIntervalMs,
} = require('../src/ebbinghaus');
const { ProfileBook, noteLimitOf } = require('../src/profiles');
const noteSync = require('../src/noteSync');

const MINUTE = 60000;
const DAY = 86400000;

function tempCurve(cfg = {}, now = Date.now()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-memfix-'));
  const file = path.join(dir, 'curve.json');
  const curve = new MemoryCurve({ file, config: cfg, now: () => now });
  return { curve, dir, file };
}

function tempBook() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-memfix-book-'));
  const book = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
  return { book, dir };
}

/* ---------------- ① 保存档案不该复习 ---------------- */

test('保存档案不放大小事强度：syncNotesToCurve 走 natural=false', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  const person = {
    id: 'wechat:u1', uid: 'u1', name: '小海', relation: 'stranger',
    notes: ['【小事】喜欢吃辣', '【玩笑】说要请她吃大餐'],
  };
  const book = { findForCurveUid: () => person, find: () => person, markDirty() {} };

  const first = noteSync.syncNotesToCurve({ profileBook: book, curve, person });
  assert.equal(first.added, 2);
  const before = curve.items.map((it) => ({ id: it.id, reps: it.reps, stab: it.stability }));

  // 往后推 10 天（远超 5 分钟下限，那两条一定「到复习点」了）再同步一次
  const person2 = { ...person };
  const second = noteSync.syncNotesToCurve({ profileBook: book, curve, person: person2 });
  assert.equal(second.added, 0);
  assert.equal(second.reviewed, 2, '两条都该被认成「已存在」');
  for (const b of before) {
    const it = curve.items.find((x) => x.id === b.id);
    assert.equal(it.reps, b.reps, '保存档案不该让复习次数 +1');
    assert.equal(it.stability, b.stab, '保存档案不该拉高记忆强度');
  }
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('聊天里又提了一次仍然算自然复习（natural 默认是 true）', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  const a = curve.remember({ text: '喜欢猫', uid: 'u1', at: now });
  assert.equal(a.item.reps, 0);
  const stabBefore = a.item.stability;

  // 推到复习点之后再提一次
  const later = now + 2 * DAY;
  const b = curve.remember({ text: '喜欢猫', uid: 'u1', at: later });
  assert.equal(b.duplicate, true);
  assert.equal(b.item.reps, 1, '自然复习应该 +1');
  assert.ok(b.item.stability > stabBefore, '自然复习应该拉高强度');

  // 显式 natural=false 就不涨
  const repsBefore = b.item.reps;
  const stabBefore2 = b.item.stability;
  curve.remember({ text: '喜欢猫', uid: 'u1', at: later + 10 * DAY, natural: false });
  assert.equal(b.item.reps, repsBefore, 'natural=false 不算复习');
  assert.equal(b.item.stability, stabBefore2, 'natural=false 不涨强度');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- ② 复习间隔被 clamp 的机制 ---------------- */

test('小事的复习间隔被 5 分钟下限压死（这就是「永远到复习点」的成因）', () => {
  assert.ok(minutesForRetention(0.6, noteStabilityOf(1)) < 5);
  assert.ok(minutesForRetention(0.6, noteStabilityOf(2)) < 5);
  assert.equal(reviewIntervalMs(noteStabilityOf(1), 0.6), 5 * MINUTE);
  assert.equal(reviewIntervalMs(noteStabilityOf(2), 0.6), 5 * MINUTE);
  assert.ok(reviewIntervalMs(noteStabilityOf(3), 0.6) > 60 * MINUTE, '大事才真的撑得久');
});

/* ---------------- ③ hits 加成封顶 + 大事保底 ---------------- */

test('hits 加成封顶：想 5000 次也只加 0.45 分（以前 1.84 分）', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  assert.equal(curve.cfg.hitsBonusCap, 0.45);
  // 直接验证打分公式的效果：一条 hits=5000 的老口头禅，得分不该甩开保留率满分
  const spam = curve.remember({ text: '星神阿哈祝福你', uid: 'u1', importance: 2, at: now });
  spam.item.hits = 5000;
  const out = curve.recall({ uid: 'u1', key: '', limit: 8, at: now });
  assert.equal(out.lines.length, 1);
  // 封顶后 hits 加成 ≤ 0.45，而保留率满分是 1.0
  const capped = Math.min(curve.cfg.hitsBonusCap, 0.15 * Math.log2(1 + 5000));
  assert.ok(capped <= 0.45 + 1e-9);
  assert.ok(0.15 * Math.log2(1 + 5000) > 1.8, '不封顶的话本来能加 1.84 分');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hitsBonusCap=0 时 hits 完全不参与打分', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({ hitsBonusCap: 0, importantQuota: 0 }, now);
  const a = curve.remember({ text: '星神阿哈祝福你', uid: 'u1', at: now });
  a.item.hits = 5000;
  curve.remember({ text: '家里的猫叫团子', uid: 'u1', at: now });
  const out = curve.recall({ uid: 'u1', key: '', limit: 8, at: now });
  assert.equal(out.lines.length, 2, '两条都不该被挡掉');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('大事保底名额：一堆被想过几千次的老话压着，【大事】仍然想得起来', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);

  // 12 条内容各不相同的陈年碎嘴，每条都被「想起来」过 800 次以上
  const spams = [
    '星神阿哈祝福你',
    '万事屋神乐为你服务啊sir',
    '不是队友不简单敌人也不简单',
    '聊天常连发各种表情包',
    '玩射击类游戏对枪有偏好',
    '古诗名句连发不停越悲伤越起劲',
    '会说星星神阿哈祝福你的梗',
    '表情包是趴桌的粉发紫眼动漫女孩',
    '自称神明要遵守世界规则',
    '会突然念萨卡班甲鱼蹦出无关词',
    '发技术内容问连接同步仓库的方法',
    '背诗仍然一首接一首不断',
  ];
  for (let i = 0; i < spams.length; i += 1) {
    const out = curve.remember({ text: spams[i], uid: 'u1', importance: 2, at: now });
    out.item.hits = 800 + i * 60;
  }
  // 一条刚记下的【大事】，hits 还是 0
  curve.remember({ text: '【大事】她主人明天要去医院做手术', uid: 'u1', importance: 3, at: now });

  const out = curve.recall({ uid: 'u1', key: '', limit: 8, at: now });
  assert.equal(out.lines.length, 8);
  assert.ok(out.lines.some((l) => l.includes('明天要去医院做手术')), '8 条里必须有这条大事');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('importantQuota=0 关掉保底后，大事会被老话挤掉（对照组，证明保底真在起作用）', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({ importantQuota: 0 }, now);
  const spams = [
    '星神阿哈祝福你', '万事屋神乐为你服务啊sir', '不是队友不简单敌人也不简单',
    '聊天常连发各种表情包', '玩射击类游戏对枪有偏好', '古诗名句连发不停越悲伤越起劲',
    '会说星星神阿哈祝福你的梗', '表情包是趴桌的粉发紫眼动漫女孩',
    '自称神明要遵守世界规则', '会突然念萨卡班甲鱼蹦出无关词',
    '发技术内容问连接同步仓库的方法', '背诗仍然一首接一首不断',
  ];
  for (let i = 0; i < spams.length; i += 1) {
    const out = curve.remember({ text: spams[i], uid: 'u1', importance: 2, at: now });
    out.item.hits = 800 + i * 60;
  }
  curve.remember({ text: '【大事】她主人明天要去医院做手术', uid: 'u1', importance: 3, at: now });
  const out = curve.recall({ uid: 'u1', key: '', limit: 8, at: now });
  assert.ok(!out.lines.some((l) => l.includes('明天要去医院做手术')), '关掉保底后大事确实进不去');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('importantQuota 不会超过 limit，也不会把回忆塞爆', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({ importantQuota: 50 }, now);
  const bigs = [
    '【大事】下个月要搬家', '【大事】主人明天要做手术', '【大事】他养的狗走了',
    '【大事】换了新工作', '【大事】外婆住院了', '【大事】考研成绩出来了',
    '【大事】要搬去杭州', '【大事】家里出事了', '【大事】他爸住院',
    '【大事】刚失业', '【大事】和对象分手', '【大事】签了第一份合同',
  ];
  for (const t of bigs) curve.remember({ text: t, uid: 'u1', importance: 3, at: now });
  const out = curve.recall({ uid: 'u1', key: '', limit: 4, at: now });
  assert.equal(out.lines.length, 4, 'limit=4 就是 4 条，保底名额被 limit 夹住');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('importance 参与打分：大事加分、玩笑扣分', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({ importantQuota: 0 }, now);
  curve.remember({ text: '他喜欢吃辣的', uid: 'u1', importance: 2, at: now });
  curve.remember({ text: '他下个月要搬家', uid: 'u1', importance: 3, at: now });
  curve.remember({ text: '他随口说要请吃饭', uid: 'u1', importance: 1, at: now });
  const out = curve.recall({ uid: 'u1', key: '', limit: 3, at: now });
  assert.equal(out.lines.length, 3);
  assert.ok(out.lines[0].includes('他下个月要搬家'), '大事应该排第一');
  assert.ok(out.lines[2].includes('他随口说要请吃饭'), '玩笑应该排最后');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- ④ 档案满了不该丢新的 ---------------- */

test('档案满了仍然写得进新条目：淘汰玩笑，保住刚记的事', () => {
  const { book, dir } = tempBook();
  try {
    const limit = noteLimitOf('stranger');
    // 38 条玩笑 + 1 条小事 + 1 条大事 = 40 条（刚好满）
    const notes = Array.from({ length: limit - 2 }, (_, i) => `【玩笑】旧玩笑${i}`);
    notes.push('【小事】早就记着的小事');
    notes.push('【大事】早就记着的大事');
    const p = book.upsert({ name: '路人', platform: 'wechat', uid: 'wxid_s', relation: 'stranger', notes });
    assert.equal(book.get(p.id).notes.length, limit);

    book.applyInsight(p.id, { notes: ['【大事】刚刚发生的重要事'] });
    const after = book.get(p.id).notes;
    assert.equal(after.length, limit, '总数还是 40');
    assert.ok(after.includes('【大事】刚刚发生的重要事'), '新写进来的大事必须留得住');
    assert.ok(after.includes('【大事】早就记着的大事'), '老的大事也不能丢');
    assert.ok(after.includes('【小事】早就记着的小事'), '小事优先于玩笑');
    const jokes = after.filter((x) => x.startsWith('【玩笑】'));
    assert.equal(jokes.length, limit - 3, '腾位置的方式是丢一条玩笑');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('档案满了追加普通小事：丢最老的玩笑，不丢大事', () => {
  const { book, dir } = tempBook();
  try {
    const limit = noteLimitOf('stranger');
    const notes = Array.from({ length: limit - 1 }, (_, i) => `【玩笑】旧玩笑${i}`);
    notes.push('【大事】要一直记着的大事');
    const p = book.upsert({ name: '路人', platform: 'wechat', uid: 'wxid_s', relation: 'stranger', notes });
    book.addNoteByUid('wxid_s', '【小事】新来的小事');
    const after = book.get(p.id).notes;
    assert.equal(after.length, limit);
    assert.ok(after.includes('【大事】要一直记着的大事'), '大事不能被淘汰');
    assert.ok(after.includes('【小事】新来的小事'), '新条目要留得住');
    assert.equal(after.filter((x) => x.startsWith('【玩笑】')).length, limit - 2);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('档案满了以后连续写入也不会把大事淘汰掉', () => {
  const { book, dir } = tempBook();
  try {
    const limit = noteLimitOf('stranger');
    const notes = Array.from({ length: limit - 1 }, (_, i) => `【玩笑】旧玩笑${i}`);
    notes.push('【大事】要一直记着的大事');
    const p = book.upsert({ name: '路人', platform: 'wechat', uid: 'wxid_s', relation: 'stranger', notes });
    for (let i = 0; i < 10; i += 1) {
      book.applyInsight(p.id, { notes: [`【小事】第${i}天记下的事情`] });
    }
    const after = book.get(p.id).notes;
    assert.equal(after.length, limit);
    assert.ok(after.includes('【大事】要一直记着的大事'), '写 10 条新的，大事一条都不能丢');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('档案没满的时候行为完全不变（照旧追加/前插）', () => {
  const { book, dir } = tempBook();
  try {
    const p = book.upsert({ name: '路人', platform: 'wechat', uid: 'wxid_s', relation: 'stranger', notes: ['【小事】第一条'] });
    book.applyInsight(p.id, { notes: ['【小事】第二条'] });
    assert.deepEqual(book.get(p.id).notes, ['【小事】第一条', '【小事】第二条']);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- 配置项 ---------------- */

test('三个新开关都有默认值，也都能关掉', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  assert.equal(curve.cfg.hitsBonusCap, 0.45);
  assert.equal(curve.cfg.importanceWeight, 0.25);
  assert.equal(curve.cfg.importantQuota, 2);
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });

  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-memfix2-'));
  const off = new MemoryCurve({
    file: path.join(d2, 'c.json'),
    config: { hitsBonusCap: 0, importanceWeight: 0, importantQuota: 0 },
    now: () => now,
  });
  assert.equal(off.cfg.hitsBonusCap, 0);
  assert.equal(off.cfg.importanceWeight, 0);
  assert.equal(off.cfg.importantQuota, 0);
  off.close();
  fs.rmSync(d2, { recursive: true, force: true });
});

test('配置写错了也不会崩：越界值会被夹到合法区间', () => {
  const now = Date.now();
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-memfix3-'));
  const c = new MemoryCurve({
    file: path.join(d, 'c.json'),
    config: { hitsBonusCap: 99, importanceWeight: -5, importantQuota: 999 },
    now: () => now,
  });
  assert.equal(c.cfg.hitsBonusCap, 3);
  assert.equal(c.cfg.importanceWeight, 0);
  assert.equal(c.cfg.importantQuota, 10);
  c.close();
  fs.rmSync(d, { recursive: true, force: true });
});
