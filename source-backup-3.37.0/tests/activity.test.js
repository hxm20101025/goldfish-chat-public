'use strict';


// 测试固定时钟：作息门控（白天不回群消息是特性）不该让测试随运行时刻飘
const TEST_CLOCK = () => new Date(2026, 4, 1, 15, 0, 0);
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ProfileBook, activityText, normalizeActivity, activityDefaultUntil, ACTIVITY_DEFAULT_DAYS } = require('../src/profiles');

function tempBook() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-activity-'));
  const file = path.join(dir, 'profiles.json');
  const book = new ProfileBook({ file, config: {} });
  return { book, file, dir };
}

test('activityText：有效期内返回文本，过期返回 null', () => {
  const now = Date.now();
  const p = { activity: '在南京', activityUntil: now + 3 * 86400000 };
  const act = activityText(p, now);
  assert.ok(act);
  assert.equal(act.text, '在南京（到 ' + (new Date(now + 3 * 86400000).getMonth() + 1) + ' 月 ' + new Date(now + 3 * 86400000).getDate() + ' 日）');
  // 过期
  assert.equal(activityText({ activity: '在南京', activityUntil: now - 1000 }, now), null);
  // 无 activity
  assert.equal(activityText({}, now), null);
});

test('activityText：带起始时间三种形态', () => {
  const now = Date.now();
  const start = now - 86400000;
  const until = now + 2 * 86400000;
  // 有 start + until
  const a = activityText({ activity: '在南京', activityStart: start, activityUntil: until }, now);
  assert.ok(a.text.includes('起'));
  assert.ok(a.text.includes('到'));
  assert.equal(a.start, start);
  // 只 start：没写截止时间，按默认 3 天补上（用户要求「三天后自动取消」）
  const b = activityText({ activity: '在南京', activityStart: start }, now);
  assert.ok(b.text.includes('起'));
  assert.ok(b.text.includes('到'));
  assert.equal(b.until - start, ACTIVITY_DEFAULT_DAYS * 86400000);
  // 只 until
  const c = activityText({ activity: '在南京', activityUntil: until }, now);
  assert.ok(c.text.includes('到'));
  assert.ok(!c.text.includes('起'));
});

test('normalize 保留 activity/activityStart/activityUntil 字段', () => {
  const { book, dir } = tempBook();
  try {
    const start = Date.now();
    const until = Date.now() + 2 * 86400000;
    const p = book.upsert({ name: '阿螈', platform: 'wechat', uid: 'wxid_a', activity: '在南京', activityStart: start, activityUntil: until });
    assert.equal(p.activity, '在南京');
    assert.equal(p.activityStart, start);
    assert.equal(p.activityUntil, until);
    // block 里应该带上 activity 行
    const blk = book.block(p);
    assert.ok(blk.includes('在南京'));
    assert.ok(blk.includes('最近在忙'));
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upsert 清空 activity（传空串）', () => {
  const { book, dir } = tempBook();
  try {
    const p = book.upsert({ name: '阿螈', platform: 'wechat', uid: 'wxid_a', activity: '在南京', activityStart: Date.now(), activityUntil: Date.now() + 86400000 });
    const cleared = book.upsert({ id: p.id, activity: '' });
    assert.equal(cleared.activity, '');
    assert.equal(cleared.activityStart, 0);
    assert.equal(cleared.activityUntil, 0);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('applyInsight 只在旧 activity 空/过期时填新的', () => {
  const { book, dir } = tempBook();
  try {
    const p = book.upsert({ name: '阿螈', platform: 'wechat', uid: 'wxid_a' });
    // 空 → 填
    const r1 = book.applyInsight(p.id, { activity: '在上海出差', activityStart: Date.now(), activityUntil: Date.now() + 86400000 });
    assert.equal(r1.activity, '在上海出差');
    assert.equal(r1.activityStart > 0, true);
    // 未过期 → 不覆盖
    const r2 = book.applyInsight(p.id, { activity: '在成都', activityUntil: Date.now() + 86400000 });
    assert.equal(r2.activity, '在上海出差');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settleActivity：过期归档成小事并清空', () => {
  const { book, dir } = tempBook();
  try {
    // 先写一条正常的行程，再把时间往回拨 —— 模拟「放到过期」。
    // （直接带过期时间 upsert 已经不行了：读档/写入时会把已经过期的行程归档掉）
    const p = book.upsert({ name: '阿螈', platform: 'wechat', uid: 'wxid_a', activity: '在南京' });
    p.activityStart = Date.now() - 5 * 86400000;
    p.activityUntil = Date.now() - 2 * 86400000;   // 已过期 2 天
    const note = book.settleActivity(p);
    assert.ok(note);
    assert.ok(note.includes('【小事】'));
    assert.ok(note.includes('在南京'));
    // 清空
    assert.equal(p.activity, '');
    assert.equal(p.activityStart, 0);
    assert.equal(p.activityUntil, 0);
    // notes 里多了一条
    assert.ok(p.notes.some((n) => n.includes('在南京')));
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settleActivity：未到期不动', () => {
  const { book, dir } = tempBook();
  try {
    const until = Date.now() + 2 * 86400000;
    const p = book.upsert({ name: '阿螈', platform: 'wechat', uid: 'wxid_a', activity: '在南京', activityUntil: until });
    const note = book.settleActivity(p);
    assert.equal(note, null);
    assert.equal(p.activity, '在南京');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('normalizeActivity：剪掉括号、引号、含糊尾巴这类转写废话', () => {
  assert.equal(normalizeActivity("在钟山陵爬山（说是''陵‧或‘凌’）"), '在钟山陵爬山');
  assert.equal(normalizeActivity('在南京玩（好像是去探亲）'), '在南京玩');
  assert.equal(normalizeActivity('在成都出差【记不清了】'), '在成都出差');
  assert.equal(normalizeActivity('在杭州玩'), '在杭州玩');
});

test('activityDefaultUntil：没说天数默认记 3 天，最长 90 天', () => {
  const start = new Date('2026-11-10T12:00:00+08:00').getTime();
  assert.equal(activityDefaultUntil(start) - start, 3 * 86400000);
  assert.equal(activityDefaultUntil(start, 1) - start, 86400000);
  assert.equal(activityDefaultUntil(start, 999) - start, 90 * 86400000);
});

test('老档案只有 activity 没有截止时间：读档自动补 3 天，到期照样归档成小事', () => {
  const { book, dir } = tempBook();
  try {
    // 只有一句话、没有起止时间的老数据（用户看到「一直挂着」的那种）
    const p = book.upsert({ name: '阿螈', platform: 'wechat', uid: 'wxid_a', activity: '在钟山陵爬山' });
    assert.equal(p.activity, '在钟山陵爬山');
    assert.ok(p.activityUntil > 0, '读档/写入时要自动补一个截止时间');
    assert.equal(Math.round((p.activityUntil - p.activityStart) / 86400000), ACTIVITY_DEFAULT_DAYS);

    // 把时间往回拨：起始 10 天前、截止 7 天前（没写截止时间的等价情形）
    p.activityStart = Date.now() - 10 * 86400000;
    p.activityUntil = 0;
    const note = book.settleActivity(p, Date.now());
    assert.ok(note && note.includes('在钟山陵爬山'), '没截止时间的老记录也要能归档');
    assert.equal(p.activity, '');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('行程天数按说的算：三天/一周/两个月，也没被地名吃进去', async () => {
  const { Bot } = require('../src/bot');
  const { Store } = require('../src/memory');
  const { DEFAULT_CONFIG } = require('../src/config');
  const cases = [
    ['我去南京玩三天', 3],
    ['我去南京出差一周', 7],
    ['我回老家待两天', 2],
    ['我这几天在成都', 3],       // 没说天数 → 默认 3 天
    ['我在钟山陵爬山', 3],       // 没说天数 → 默认 3 天；地名不能带上「爬山」
  ];
  for (const [text, want] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-trip-'));
    const config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    const store = new Store({ file: path.join(dir, 'store.json'), limits: config.memory });
    const book2 = new ProfileBook({ file: path.join(dir, 'profiles.json'), config: {} });
    try {
      const bot = new Bot({ now: TEST_CLOCK, config, store, llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } }, logger: null, profileBook: book2 });
      await bot.handle({ platform: 'wechat', chatId: 'wechat:u:wxid_a', chatType: 'private', senderId: 'wxid_a', senderName: '阿螈', text });
      const p = book2.find({ uid: 'wxid_a' });
      const days = Math.round((p.activityUntil - p.activityStart) / 86400000);
      assert.equal(days, want, `${text} 应该记 ${want} 天，实际 ${days}`);
      assert.ok(!/爬山|出差|玩|待/.test(p.activity), `${text} 的地名不该带上动词，实际「${p.activity}」`);
    } finally {
      store.close(); book2.close(); fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

/* ---------------- 启动清理：老档案里那些「不像一回事」的行程 ---------------- */

test('读档清理：「在帮帮你」这种半句话直接清掉，不归档（记下来只会一直误导）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sanitize-'));
  const file = path.join(dir, 'profiles.json');
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    people: {
      'wechat:wxid_a': {
        id: 'wechat:wxid_a', platform: 'wechat', uid: 'wxid_a', name: '阿螈', relation: 'master',
        activity: '在帮帮你', activityStart: now - 86400000, activityUntil: now + 2 * 86400000,
        notes: [],
      },
    },
  }), 'utf8');
  const book = new ProfileBook({ file, config: {} });
  try {
    const p = book.find({ uid: 'wxid_a' });
    assert.equal(p.activity, '', '半句话不该继续挂在「最近在忙」上');
    assert.deepEqual(p.notes, [], '这种碎片也不用归档成小事');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('读档清理：未来计划 / 长期状态降级成【小事】，行程字段清空', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sanitize2-'));
  const file = path.join(dir, 'profiles.json');
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    people: {
      'wechat:wxid_b': {
        id: 'wechat:wxid_b', platform: 'wechat', uid: 'wxid_b', name: 'A', relation: 'stranger',
        activity: '下周三要去辰山植物园', activityStart: now - 3600000, activityUntil: now + 2 * 86400000,
        notes: [],
      },
      'wechat:wxid_c': {
        id: 'wechat:wxid_c', platform: 'wechat', uid: 'wxid_c', name: 'H.M', relation: 'stranger',
        activity: '等家长来收手机，期末考好了才能拿回来', activityStart: now - 3600000, activityUntil: now + 2 * 86400000,
        notes: [],
      },
    },
  }), 'utf8');
  const book = new ProfileBook({ file, config: {} });
  try {
    const a = book.find({ uid: 'wxid_b' });
    assert.equal(a.activity, '', '计划不是「现在在干什么」');
    assert.ok(a.notes.some((n) => n.includes('辰山植物园')), '信息不能丢，要留在小事里：' + JSON.stringify(a.notes));
    const h = book.find({ uid: 'wxid_c' });
    assert.equal(h.activity, '');
    assert.ok(h.notes.some((n) => n.includes('收手机')), '长期状态要进小事');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('读档清理：「刚下课」这种一次性动作只记 4 小时，不再挂三天', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sanitize3-'));
  const file = path.join(dir, 'profiles.json');
  const now = Date.now();
  const start = now - 3600000;      // 一小时前刚下课
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    people: {
      'wechat:wxid_d': {
        id: 'wechat:wxid_d', platform: 'wechat', uid: 'wxid_d', name: '雷', relation: 'stranger',
        activity: '刚下课', activityStart: start, activityUntil: start + 3 * 86400000, notes: [],
      },
    },
  }), 'utf8');
  const book = new ProfileBook({ file, config: {} });
  try {
    const p = book.find({ uid: 'wxid_d' });
    assert.equal(p.activity, '刚下课');
    assert.equal((p.activityUntil - p.activityStart) / 3600000, 4, '只该记几个小时');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeActivities 幂等：清干净之后再跑不会改任何东西', () => {
  const { book, dir } = tempBook();
  try {
    book.upsert({ name: '阿螈', platform: 'wechat', uid: 'wxid_a', activity: '在南京玩' });
    const first = book.sanitizeActivities();
    const second = book.sanitizeActivities();
    assert.equal(first.cleared, 0);
    assert.equal(second.cleared, 0);
    assert.equal(second.fixed, 0);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upsert 写「下周三要去植物园」：不进行程，只留小事', () => {
  const { book, dir } = tempBook();
  try {
    const p = book.upsert({ name: '阿螈', platform: 'wechat', uid: 'wxid_a', activity: '下周三要去辰山植物园' });
    assert.equal(p.activity, '');
    assert.ok(p.notes.some((n) => n.includes('辰山植物园')));
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
