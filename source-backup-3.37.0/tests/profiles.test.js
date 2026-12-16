'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ProfileBook, gazeFor, scoreWord, isGarbageName } = require('../src/profiles');

function tempBook(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-profiles-'));
  const file = path.join(dir, 'profiles.json');
  const book = new ProfileBook({ file, config });
  return { book, file, dir };
}

test('新认识的人是陌生人，好感 / 信任从 0 开始', () => {
  const { book, dir } = tempBook();
  const p = book.observe({ platform: 'web', uid: 'u1', name: '小海', text: '在吗' });
  assert.equal(p.relation, 'stranger');
  assert.equal(p.affinity, 0);
  assert.equal(p.trust, 0);
  assert.equal(p.interactions, 1);
  assert.equal(book.list().length, 1);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('主人第一次出现就有基础好感与信任，关系是主人', () => {
  const { book, dir } = tempBook();
  const p = book.observe({ platform: 'wechat', uid: 'wxid_master', name: '主人', isMaster: true, text: '在吗' });
  assert.equal(p.relation, 'master');
  assert.ok(p.affinity >= 70 && p.affinity <= 100);
  assert.ok(p.trust >= 70 && p.trust <= 100);
  assert.equal(gazeFor(p), '依赖');
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('夸她涨好感，骂她掉好感也掉信任，且都夹在 -100~100', () => {
  const { book, dir } = tempBook();
  book.observe({ platform: 'web', uid: 'u1', name: '小海', text: '你好' });
  const up = book.observe({ platform: 'web', uid: 'u1', name: '小海', text: '谢谢你，你真好，辛苦了' });
  const upAffinity = up.affinity;
  const upTrust = up.trust;
  assert.ok(upAffinity > 0);
  assert.ok(upTrust > 0);

  const down = book.observe({ platform: 'web', uid: 'u1', name: '小海', text: '滚，闭嘴，你真烦，骗我' });
  assert.ok(down.affinity < upAffinity);
  assert.ok(down.trust < upTrust);

  for (let i = 0; i < 50; i += 1) book.score(down, '谢谢你 你真好 喜欢你 辛苦了');
  assert.ok(down.affinity <= 100);
  for (let i = 0; i < 80; i += 1) book.score(down, '滚 闭嘴 骗我 讨厌你 垃圾');
  assert.ok(down.affinity >= -100);
  assert.ok(down.trust >= -100);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('手动建前任档案：称呼、外号、看法、眼光都写进提示词', () => {
  const { book, dir } = tempBook();
  const p = book.upsert({
    name: '阿螈',
    relation: 'former_master',
    address: '螈',
    nicknames: '小螈、螈哥',
    tagline: '陪我最久的人，知道我所有坏习惯',
    opinion: '嘴硬心软，说话冲但会记得我说过的话',
    gaze: '复杂',
    gazeNote: '亲近和隔阂都有',
    affinity: 62,
    trust: 38,
    notes: ['住在海边', '喜欢猫'],
  });
  assert.equal(p.relation, 'former_master');
  const block = book.block(p);
  assert.match(block, /阿螈/);
  assert.match(block, /前主人/);
  assert.match(block, /称呼/);
  assert.match(block, /小螈/);
  assert.match(block, /陪我最久的人/);
  assert.match(block, /嘴硬心软/);
  assert.match(block, /复杂/);
  assert.match(block, /亲近和隔阂都有/);
  assert.match(block, /住在海边/);
  // 不能把分数直接报给模型
  assert.doesNotMatch(block, /好感度：6?2\b/);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('手动档案能按名字对上真实 uid，之后自动累计互动', () => {
  const { book, dir } = tempBook();
  book.upsert({ id: 'manual:ayuan', name: '阿螈', relation: 'former_master', affinity: 40, trust: 20 });
  const hit = book.find({ platform: 'web', uid: 'web-u-7', name: '阿螈' });
  assert.ok(hit);
  assert.equal(hit.relation, 'former_master');
  const after = book.observe({ platform: 'web', uid: 'web-u-7', name: '阿螈', text: '在吗' });
  assert.equal(after.uid, 'web-u-7');
  assert.equal(after.interactions, 1);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('关系不会被自动打分改回陌生；手动改过就锁定', () => {
  const { book, dir } = tempBook();
  const p = book.observe({ platform: 'web', uid: 'u2', name: '老朋友', text: '在吗' });
  book.upsert({ id: p.id, relation: 'friend' });
  assert.equal(book.get(p.id).relationLocked, true);
  for (let i = 0; i < 10; i += 1) book.score(book.get(p.id), '滚 闭嘴 骗我 垃圾');
  assert.equal(book.get(p.id).relation, 'friend');
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('档案落盘后能读回来', () => {
  const { book, file, dir } = tempBook();
  book.upsert({ name: '阿螈', relation: 'former_master', affinity: 33, trust: 44, gaze: '感激' });
  book.flush();
  book.close();

  const again = new ProfileBook({ file });
  const list = again.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, '阿螈');
  assert.equal(list[0].relation, 'former_master');
  assert.equal(list[0].affinity, 33);
  assert.equal(list[0].gaze, '感激');
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('改 config.json 的自动打分开关不会被存档里的旧值盖住', () => {
  const { book, file, dir } = tempBook({ autoScore: false });
  book.upsert({ name: '小海', affinity: 10, trust: 10 });
  book.flush();
  book.close();

  const again = new ProfileBook({ file, config: { autoScore: true, maxPeople: 50 } });
  assert.equal(again.cfg.autoScore, true);
  assert.equal(again.cfg.maxPeople, 50);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('眼光和分数的说法可读', () => {
  assert.equal(gazeFor({ affinity: 80, trust: 80 }), '依赖');
  assert.equal(gazeFor({ affinity: 0, trust: 0 }), '平淡');
  assert.equal(gazeFor({ affinity: -90, trust: -90 }), '敌意');
  assert.equal(gazeFor({ affinity: 0, trust: 0, gaze: '生气' }), '生气');
  assert.match(scoreWord(90, 'affinity'), /很喜欢/);
  assert.match(scoreWord(-90, 'affinity'), /恨/);
  assert.match(scoreWord(90, 'trust'), /信任/);
});

test('isGarbageName：UIA 元素文本 / 库前缀判为垃圾，真人名不误伤', () => {
  assert.equal(isGarbageName('Klicken sie den text'), true);
  assert.equal(isGarbageName('wechatu:wxid <已脱敏-wxid>'), true);
  assert.equal(isGarbageName('wechatauto:xxx'), true);
  assert.equal(isGarbageName('mmui::MainWindow'), true);
  assert.equal(isGarbageName(''), true);
  assert.equal(isGarbageName('   '), true);

  assert.equal(isGarbageName('小海'), false);
  assert.equal(isGarbageName('Deepseek'), false);
  assert.equal(isGarbageName('H.M'), false);
  assert.equal(isGarbageName('A'), false);
  assert.equal(isGarbageName('<已脱敏-wxid>'), false); // 纯 wxid 兜底不算垃圾
});

test('垃圾名字会被干净名字覆盖，干净名字不会被垃圾顶掉', () => {
  const { book, dir } = tempBook();
  // 旧桥接先写进来一个垃圾名
  const p = book.observe({ platform: 'wechat', uid: 'wxid_a', name: 'Klicken sie den text', text: '在吗' });
  assert.equal(p.name, 'Klicken sie den text');
  // 桥接修好后发来干净名字 → 覆盖垃圾
  const p2 = book.observe({ platform: 'wechat', uid: 'wxid_a', name: '小海', text: '在吗' });
  assert.equal(p2.name, '小海');
  // 干净名字不会再被垃圾顶掉
  book.observe({ platform: 'wechat', uid: 'wxid_a', name: 'wechatu:wxid xxx', text: '在吗' });
  assert.equal(book.get(p.id).name, '小海');
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- 好感/信任精确到 0.01（2026-11-07） ---------------- */
test('好感/信任精确到 0.01：小数增量、连续累加、写入、落盘都干净', () => {
  const { book, file, dir } = tempBook();
  const p = book.observe({ platform: 'web', uid: 'u1', name: '小海', text: '你好' });

  // 1) 小数增量直接生效
  book.applyInsight(p.id, { affinityDelta: 0.35, trustDelta: -1.2 });
  assert.equal(book.get(p.id).affinity, 0.35);
  assert.equal(book.get(p.id).trust, -1.2);

  // 2) 连续 10 次 0.1 累加，不出现 0.30000000000000004 那种浮点尾巴
  for (let i = 0; i < 10; i++) book.applyInsight(p.id, { affinityDelta: 0.1 });
  assert.equal(book.get(p.id).affinity, 1.35);   // 0.35 + 1.00 = 1.35，精确

  // 3) 超大增量被 clamp 到 ±8，且结果仍是两位小数
  book.applyInsight(p.id, { affinityDelta: 99.99 });
  assert.equal(book.get(p.id).affinity, 9.35);   // 1.35 + 8

  // 4) 手动写入也 round2（66.666 → 66.67）
  book.upsert({ id: p.id, affinity: 66.666, trust: -33.333 });
  assert.equal(book.get(p.id).affinity, 66.67);
  assert.equal(book.get(p.id).trust, -33.33);

  // 5) 落盘读回仍是两位小数
  book.close();
  const again = new ProfileBook({ file, config: {} });
  const back = again.get(p.id);
  assert.equal(back.affinity, 66.67);
  assert.equal(back.trust, -33.33);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('评级分档比旧版更细：相邻档位给出不同说法，不跳档', () => {
  // 旧版只有 80/50/15/-15/-50/-80 六个分界点，相邻档跳跃大；新版铺到 11 档
  assert.notEqual(scoreWord(90, 'affinity'), scoreWord(75, 'affinity'));
  assert.notEqual(scoreWord(75, 'affinity'), scoreWord(55, 'affinity'));
  assert.notEqual(scoreWord(55, 'affinity'), scoreWord(35, 'affinity'));
  assert.notEqual(scoreWord(35, 'affinity'), scoreWord(15, 'affinity'));
  assert.match(scoreWord(90, 'affinity'), /很喜欢/);
  assert.match(scoreWord(-90, 'affinity'), /恨/);
  assert.match(scoreWord(90, 'trust'), /信任/);
});

/* ---------------- 好感/信任随时间恢复（2026-11-08） ---------------- */
// 规则：主人 1/小时 → 98 封顶；陌生人不恢复；负分每 2 小时 +0.01 → 0 封顶。
function recoveryBook() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-recover-'));
  const file = path.join(dir, 'profiles.json');
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const book = new ProfileBook({ file, config: {}, now: () => clock });
  return {
    book, file, dir,
    advance(hours) { clock += hours * 3600000; },
    cleanup() { book.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('主人随时间恢复：每小时 +1，98 封顶', () => {
  const { book, advance, cleanup } = recoveryBook();
  try {
    const p = book.observe({ platform: 'web', uid: 'u1', name: '主人', isMaster: true });
    assert.equal(p.affinity, 72);
    assert.equal(p.trust, 78);

    advance(1);
    const oneHour = book.get(p.id);
    assert.equal(oneHour.affinity, 73);     // 72 + 1（好感回升快）
    assert.equal(oneHour.trust, 78.5);      // 78 + 0.5（信任靠行动慢慢赢回）

    advance(100);                          // 再放 100 小时：撞上限就停
    const capped = book.get(p.id);
    assert.equal(capped.affinity, 98);
    assert.equal(capped.trust, 98);        // 78.5 + 50 → 98 封顶（各自的 cap 各管各的）
  } finally {
    cleanup();
  }
});

test('陌生人不随时间恢复（正分和负分都原地不动）', () => {
  const { book, advance, cleanup } = recoveryBook();
  try {
    const p = book.observe({ platform: 'web', uid: 'u2', name: '路人' });
    book.upsert({ id: p.id, affinity: 30, trust: 20, relation: 'stranger' });
    advance(24);
    const after = book.get(p.id);
    assert.equal(after.affinity, 30);
    assert.equal(after.trust, 20);
  } finally {
    cleanup();
  }
});

test('负分慢慢向 0 淡：好感每 2 小时 +0.01、信任每 4 小时 +0.005，0 封顶后不再变正', () => {
  const { book, advance, cleanup } = recoveryBook();
  try {
    const p = book.observe({ platform: 'web', uid: 'u3', name: '有过节的人' });
    book.upsert({ id: p.id, relation: 'rival', affinity: -10, trust: -10 });

    advance(2);
    assert.equal(book.get(p.id).affinity, -9.99);    // -10 + 0.01
    assert.equal(book.get(p.id).trust, -9.9975);     // 信任 4 小时一步，2 小时走一半

    advance(2);
    assert.equal(book.get(p.id).affinity, -9.98);    // 再 +0.01
    assert.equal(book.get(p.id).trust, -9.995);      // 信任走满一步 +0.005

    book.upsert({ id: p.id, affinity: -0.01, trust: -0.01 });
    advance(2);
    assert.equal(book.get(p.id).affinity, 0);        // 好感封顶 0
    assert.equal(book.get(p.id).trust, -0.0075);     // 信任半步 +0.0025（4 位精度，不会丢进度）
    advance(6);
    assert.equal(book.get(p.id).trust, 0);           // 再走 6 小时也淡回 0
    advance(10);
    assert.equal(book.get(p.id).affinity, 0);       // 对头速率 0：不会变成正分
    assert.equal(book.get(p.id).trust, 0);
  } finally {
    cleanup();
  }
});

test('已经高于上限的分数不会被恢复机制拉下来', () => {
  const { book, advance, cleanup } = recoveryBook();
  try {
    const p = book.observe({ platform: 'web', uid: 'u1', name: '主人', isMaster: true });
    book.upsert({ id: p.id, affinity: 100, trust: 99 });
    advance(10);
    assert.equal(book.get(p.id).affinity, 100);   // cap 是回升目标，不是硬上限
    assert.equal(book.get(p.id).trust, 99);
  } finally {
    cleanup();
  }
});

test('网页保存后 setRecovery 立刻换规则（不用重启），非法值被夹到合法范围', () => {
  const { book, advance, cleanup } = recoveryBook();
  try {
    const p = book.observe({ platform: 'web', uid: 'u1', name: '主人', isMaster: true });
    // 模拟网页把主人好感改成 5/小时、上限 100（老格式 perHour/cap 也认）
    book.setRecovery({ rules: { master: { perHour: 5, cap: 100 } }, negative: { everyHours: 1, perStep: 0.5, cap: 0 } });
    advance(1);
    assert.equal(book.get(p.id).affinity, 77);   // 72 + 5
    // 非法值：负速率 → 0；cap 超界 → 100；其它关系回落到默认
    const rec = book.setRecovery({ rules: { master: { perHour: -3, cap: 999 } } });
    assert.equal(rec.rules.master.affinityPerHour, 0);
    assert.equal(rec.rules.master.affinityCap, 100);
    assert.equal(rec.rules.friend.affinityPerHour, 0.3);  // 没配的关系用默认
  } finally {
    cleanup();
  }
});

test('好感是好感、信任是信任：两条线分开恢复、分开封顶', () => {
  const { book, advance, cleanup } = recoveryBook();
  try {
    const p = book.observe({ platform: 'web', uid: 'u1', name: '主人', isMaster: true });
    // 主人默认：好感 1/小时→98，信任 0.5/小时→98（信任回升比好感慢）
    book.upsert({ id: p.id, affinity: 80, trust: 80 });
    advance(1);
    assert.equal(book.get(p.id).affinity, 81);   // 好感 +1
    assert.equal(book.get(p.id).trust, 80.5);    // 信任只 +0.5
    // 各自的 cap 各管各的：好感上限 81、信任上限 200（不会互相拉扯）
    book.setRecovery({ rules: { master: { affinityPerHour: 2, affinityCap: 81, trustPerHour: 3, trustCap: 200 } } });
    advance(1);
    assert.equal(book.get(p.id).affinity, 81);   // 已到好感上限：不动
    assert.equal(book.get(p.id).trust, 83.5);    // 信任继续涨
    // 新格式信任、老格式好感混着写也认
    const rec = book.setRecovery({ rules: { master: { perHour: 4, cap: 90, trustPerHour: 0.25 } } });
    assert.equal(rec.rules.master.affinityPerHour, 4);
    assert.equal(rec.rules.master.affinityCap, 90);
    assert.equal(rec.rules.master.trustPerHour, 0.25);
    assert.equal(rec.rules.master.trustCap, 90); // 信任没写 cap → 跟好感一致
  } finally {
    cleanup();
  }
});

test('信任碎了更难修：负分淡化好感每 2 小时、信任每 4 小时（默认）', () => {
  const { book, advance, cleanup } = recoveryBook();
  try {
    const p = book.observe({ platform: 'web', uid: 'u1', name: '阿伟', isMaster: false });
    book.upsert({ id: p.id, relation: 'friend', affinity: -1, trust: -1 });
    advance(2);
    assert.equal(book.get(p.id).affinity, -0.99);  // 好感每 2 小时 +0.01
    assert.equal(book.get(p.id).trust, -0.9975);   // 信任每 4 小时 +0.005（2 小时走一半）
  } finally {
    cleanup();
  }
});

/* ---------------- 生日（档案里记着，到点主动祝福） ---------------- */

const P = require('../src/profiles');

test('生日写法很多种，都归成 MM-DD；写得不像日期就当没填', () => {
  assert.equal(P.normalizeBirthday('3月14日'), '03-14');
  assert.equal(P.normalizeBirthday('3月14号'), '03-14');
  assert.equal(P.normalizeBirthday('03-14'), '03-14');
  assert.equal(P.normalizeBirthday('3/14'), '03-14');
  assert.equal(P.normalizeBirthday('3.14'), '03-14');
  assert.equal(P.normalizeBirthday('12月1日'), '12-01');
  // 不合法：月份越界 / 当月没有这号 / 二月三十 / 空
  assert.equal(P.normalizeBirthday('13月1日'), '');
  assert.equal(P.normalizeBirthday('2月30日'), '');
  assert.equal(P.normalizeBirthday('2月29日'), '02-29');   // 闰年有这一天，不能一刀切掉
  assert.equal(P.normalizeBirthday('今天'), '');
  assert.equal(P.normalizeBirthday(''), '');
  assert.equal(P.birthdayText('03-14'), '3 月 14 日');
  assert.equal(P.birthdayText(''), '');
});

test('档案里存得住生日：手动保存、模型归纳都能写进去', () => {
  const { book, dir } = tempBook();
  try {
    const p = book.observe({ platform: 'wechat', uid: 'u9', name: '阿螈', text: '在吗' });
    book.upsert({ id: p.id, birthday: '3月14日' });
    assert.equal(book.get(p.id).birthday, '03-14');
    // 模型归纳写进来也走同一套归一化
    book.applyInsight(p.id, { birthday: '12月25日' });
    assert.equal(book.get(p.id).birthday, '12-25');
    // 写个非法值不会把原来的覆盖成垃圾
    book.applyInsight(p.id, { birthday: '下次再说' });
    assert.equal(book.get(p.id).birthday, '12-25');
    // 清空
    book.upsert({ id: p.id, birthday: '' });
    assert.equal(book.get(p.id).birthday, '');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('到生日那天才算「今天是他生日」，一天只祝福一次', () => {
  const { book, dir } = tempBook();
  try {
    const p = book.observe({ platform: 'wechat', uid: 'u9', name: '阿螈', text: '在吗' });
    book.upsert({ id: p.id, birthday: '03-14' });
    const onDay = new Date(2026, 2, 14, 10, 0, 0).getTime();
    const offDay = new Date(2026, 2, 15, 10, 0, 0).getTime();
    assert.equal(P.isBirthdayToday(book.get(p.id), onDay), true);
    assert.equal(P.isBirthdayToday(book.get(p.id), offDay), false);
    // 到点名单里只有他
    assert.deepEqual(book.birthdayDue(onDay).map((x) => x.uid), ['u9']);
    assert.deepEqual(book.birthdayDue(offDay).map((x) => x.uid), []);
    // 祝福过就不再来一遍
    book.markBirthdayWished(p.id, '2026-03-14');
    assert.deepEqual(book.birthdayDue(onDay).map((x) => x.uid), []);
    // 第二年同一天还得祝福一次
    assert.deepEqual(book.birthdayDue(new Date(2027, 2, 14, 9, 0, 0).getTime()).map((x) => x.uid), ['u9']);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关掉生日祝福 / 设了「不回TA消息」的人，不进祝福名单', () => {
  const { book, dir } = tempBook({ birthdayGreet: false });
  try {
    const p = book.observe({ platform: 'wechat', uid: 'u9', name: '阿螈', text: '在吗' });
    book.upsert({ id: p.id, birthday: '03-14' });
    const onDay = new Date(2026, 2, 14, 10, 0, 0).getTime();
    assert.equal(book.birthdayDue(onDay).length, 0);   // 开关关着
    book.updateCfg({ birthdayGreet: true });
    assert.equal(book.birthdayDue(onDay).length, 1);   // 打开就有
    book.upsert({ id: p.id, noReply: true });
    assert.equal(book.birthdayDue(onDay).length, 0);   // 硬性不回的人不打扰
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- 经常在线时段（主动消息挑时间用） ---------------- */

test('按说话钟点统计在线时段：样本够了才敢下结论', () => {
  const { book, dir } = tempBook();
  try {
    const p = book.observe({ platform: 'wechat', uid: 'u9', name: '阿螈', text: '在吗' });
    // 只在 20~22 点说话，攒 10 天
    for (let i = 0; i < 10; i++) {
      const at = new Date(2026, 2, 1 + i, 20 + (i % 3), 0, 0).getTime();
      book.observe({ platform: 'wechat', uid: 'u9', name: '阿螈', text: '在的', at });
    }
    const person = book.get(p.id);
    assert.equal(P.onlineHoursText(person), '晚上（20:00-23:00）');
    // 20 点算在线，3 点不算
    assert.equal(P.isOnlineNow(person, new Date(2026, 3, 1, 20, 0, 0).getTime()), true);
    assert.equal(P.isOnlineNow(person, new Date(2026, 3, 1, 3, 0, 0).getTime()), false);
    // 样本太少就闭嘴，别瞎猜
    const { book: b2, dir: d2 } = tempBook();
    try {
      const q = b2.observe({ platform: 'wechat', uid: 'u8', name: '小螈', text: '在吗' });
      assert.equal(P.onlineHoursText(b2.get(q.id)), '');
      assert.equal(P.isOnlineNow(b2.get(q.id)), null);
    } finally {
      b2.close();
      fs.rmSync(d2, { recursive: true, force: true });
    }
    // 关掉统计就不再记
    book.updateCfg({ onlineHours: false });
    const before = book.get(p.id).hourStats.reduce((a, b) => a + b, 0);
    book.observe({ platform: 'wechat', uid: 'u9', name: '阿螈', text: '在的', at: new Date(2026, 2, 20, 20, 0, 0).getTime() });
    assert.equal(book.get(p.id).hourStats.reduce((a, b) => a + b, 0), before);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- 外观：性别 / 身高 / 住在哪 / 长什么样子 ---------------- */

test('外观归一化：性别只认男/女，身高认各种写法，认不出就空着', () => {
  assert.equal(P.normalizeGender('男生'), '男');
  assert.equal(P.normalizeGender('女'), '女');
  assert.equal(P.normalizeGender('female'), '女');
  assert.equal(P.normalizeGender('人妖'), '');
  assert.equal(P.normalizeGender(''), '');

  assert.equal(P.normalizeHeight('175'), 175);
  assert.equal(P.normalizeHeight('175cm'), 175);
  assert.equal(P.normalizeHeight('1.75m'), 175);
  assert.equal(P.normalizeHeight('1米75'), 175);
  assert.equal(P.normalizeHeight('一米七五'), 175);
  assert.equal(P.normalizeHeight('两米'), 200);
  assert.equal(P.normalizeHeight('30'), 0);      // 不合理就当没写
  assert.equal(P.normalizeHeight(''), 0);

  assert.equal(P.normalizePlace('我住在杭州'), '杭州');
  assert.equal(P.normalizePlace('家在成都'), '成都');
  assert.equal(P.normalizePlace('杭州'), '杭州');
  assert.equal(P.normalizePlace(''), '');
});

test('档案记得住外观，并且会写进给她的提示词块', () => {
  const { book, dir } = tempBook();
  try {
    const p = book.observe({ platform: 'wechat', uid: 'u7', name: '阿螈', text: '在吗' });
    const saved = book.upsert({
      id: p.id,
      gender: '男',
      height: '178cm',
      location: '我住在杭州',
      appearance: '短发，戴黑框眼镜',
    });
    assert.equal(saved.gender, '男');
    assert.equal(saved.height, 178);
    assert.equal(saved.location, '杭州');
    assert.equal(saved.appearance, '短发，戴黑框眼镜');
    assert.equal(P.lookText(saved), '男，178cm，短发，戴黑框眼镜；住在杭州');

    // 提示词块里要有一行「样子」，但别把它写成大喇叭到处说
    const block = book.block(saved);
    assert.ok(block.includes('短发，戴黑框眼镜'), '档案块要带外观：' + block);
    assert.ok(block.includes('住在杭州'));
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('自动归纳补外观：只往后补充，不整段覆盖已经记下的', () => {
  const { book, dir } = tempBook();
  try {
    const p = book.observe({ platform: 'wechat', uid: 'u6', name: '小螈', text: '在吗' });
    book.applyInsight(p.id, { gender: '女', height: '162', location: '成都', appearance: '长发，爱穿白衬衫' });
    let cur = book.get(p.id);
    assert.equal(cur.gender, '女');
    assert.equal(cur.height, 162);
    assert.equal(cur.location, '成都');
    assert.equal(cur.appearance, '长发，爱穿白衬衫');

    // 模型又归纳出「光头」：不覆盖原来的（外观是慢变量，以前一次就说错也留得住），
    // 但也不丢新信息 —— 接在后面
    book.applyInsight(p.id, { gender: '男', appearance: '光头' });
    cur = book.get(p.id);
    assert.equal(cur.gender, '女', '性别还是第一次那个');
    assert.equal(cur.appearance, '长发，爱穿白衬衫；光头', '新特征追加，不覆盖旧的：' + cur.appearance);

    // 重复归纳同一段不重复堆叠
    book.applyInsight(p.id, { appearance: '光头' });
    cur = book.get(p.id);
    assert.equal(cur.appearance, '长发，爱穿白衬衫；光头', '同一段不该记两遍：' + cur.appearance);

    // 手动能整段改（网页表单走 upsert，不是 append）
    book.upsert({ id: p.id, appearance: '染了浅色头发', height: '' });
    cur = book.get(p.id);
    assert.equal(cur.appearance, '染了浅色头发');
    assert.equal(cur.height, 0);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('外观只补充：mergeLook 追加去重、removeLook 能拿走认错人的那段', () => {
  assert.equal(P.mergeLook('', '短发'), '短发');
  assert.equal(P.mergeLook('短发', ''), '短发');
  assert.equal(P.mergeLook('短发', '戴黑框眼镜'), '短发；戴黑框眼镜');
  assert.equal(P.mergeLook('短发；戴黑框眼镜', '戴黑框眼镜'), '短发；戴黑框眼镜', '已在描述里的不重复');
  assert.equal(P.mergeLook('短发；戴黑框眼镜', '短发、戴黑框眼镜'), '短发；戴黑框眼镜');
  assert.equal(P.mergeLook('短发', '短发、戴黑框眼镜'), '短发、戴黑框眼镜', '新描述已包含旧的时留更全的');
  assert.equal(P.mergeLook('短发', '短头发、戴黑框眼镜'), '短发；短头发、戴黑框眼镜', '说法不同就都留着，不判谁对');

  assert.equal(P.removeLook('短发；戴黑框眼镜', '戴黑框眼镜'), '短发');
  assert.equal(P.removeLook('短发', '戴黑框眼镜'), '短发', '拿走的不是这段就原样还回去');
  assert.equal(P.removeLook('短发', '短发'), '');
});

/* ---------------- 在线时段：群里跟别人说话也算「此刻在线」 ---------------- */

test('在线时段不只统计「对她说的」：群里跟别人说话同样算活人在线', () => {
  const { book, dir } = tempBook();
  try {
    // 以前只统计 directed（＝对她说的话），群里 159 句只有 4 句算数，
    // hourStats 永远攒不到 MIN_ONLINE_SAMPLES，择时功能整天空转。
    // 第一条要显式给 at：不给就取「现在」，而这个测试断言的是 21 点 == 9，
    // 一旦刚好在 21:xx 跑（实测 21:40 撞上过）就会变成 10 而假失败。
    const p = book.observe({
      platform: 'wechat',
      uid: 'u10',
      name: '阿螈',
      text: '在吗',
      at: new Date(2026, 4, 1, 10, 0, 0).getTime(),   // 上午 10 点，不该算进 21 点
    });
    for (let i = 0; i < 9; i++) {
      book.observe({
        platform: 'wechat',
        uid: 'u10',
        name: '阿螈',
        directed: false,          // 在群里跟别人聊，不是对她说的
        text: '今天好热啊',
        at: new Date(2026, 4, 1 + i, 21, 0, 0).getTime(),
      });
    }
    const person = book.get(p.id);
    assert.equal(person.hourStats[21], 9, '21 点的 9 句都要记进去：' + JSON.stringify(person.hourStats));
    assert.ok(P.onlineHoursText(person).includes('晚上'), '样本够了就该认出时段');
    assert.equal(P.isOnlineNow(person, new Date(2026, 5, 1, 21, 30, 0).getTime()), true);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------- 2026-11-29 人物头像 + 结构化长相分析 ---------------- */

test('头像文件名只收安全名，挡住路径穿越', () => {
  const { book, dir } = tempBook();
  const p = book.upsert({ name: '阿螈', avatar: 'av_ok_1.png' });
  assert.equal(p.avatar, 'av_ok_1.png');
  // 穿越 / 绝对路径 / 非法扩展名一律不收
  for (const bad of ['../../etc/passwd', 'C:\\evil.png', 'x.png.exe', 'evil.exe', '../a.png']) {
    const q = book.upsert({ id: p.id, avatar: bad });
    assert.equal(q.avatar, '', '不该收下 ' + bad);
  }
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('结构化长相分析：数组/对象都能收，限量限长', () => {
  const { book, dir } = tempBook();
  const p = book.upsert({ name: '阿螈', lookAnalysis: ['发型：黑色长发', '眼镜：黑框', '', '  眼睛：大  '] });
  assert.deepEqual(p.lookAnalysis, ['发型：黑色长发', '眼镜：黑框', '眼睛：大']);
  // 对象形式：key：value
  const q = book.upsert({ id: p.id, lookAnalysis: { 发型: '短发', 眼镜: '无' } });
  assert.deepEqual(q.lookAnalysis, ['发型：短发', '眼镜：无']);
  // 超过 12 条截断
  const many = book.upsert({ id: p.id, lookAnalysis: Array.from({ length: 20 }, (_, i) => '项' + i) });
  assert.equal(many.lookAnalysis.length, 12);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('头像和长相分析能存盘再读回（重启不丢）', () => {
  const { book, file, dir } = tempBook();
  const p = book.upsert({ name: '阿螈', avatar: 'av_abc123.png', lookAnalysis: ['发型：长发'] });
  book.flush();
  book.close();
  const book2 = new ProfileBook({ file, config: {} });
  const p2 = book2.get(p.id);
  assert.equal(p2.avatar, 'av_abc123.png');
  assert.deepEqual(p2.lookAnalysis, ['发型：长发']);
  book2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- 2026-11-29 人与人关系连线（关系图点对点） ---------------- */

test('关系连线：两个人建档后能加朋友关系，反向查是同一条', () => {
  const { book, dir } = tempBook();
  const a = book.upsert({ name: 'Rttttttttte' });
  const b = book.upsert({ name: '<已脱敏-姓名>' });
  const e = book.putEdge({ a: a.id, b: b.id, type: '朋友', since: '初中', how: '初中同学，同桌' });
  assert.ok(e, '该建成功');
  assert.equal(e.type, '朋友');
  assert.equal(e.since, '初中');
  assert.equal(e.how, '初中同学，同桌');
  // A→B 和 B→A 是同一条（无向）
  assert.equal(book.getEdge(a.id, b.id).id, book.getEdge(b.id, a.id).id);
  assert.equal(book.listEdges().length, 1);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('关系连线：没建档的人不能连、不能连自己', () => {
  const { book, dir } = tempBook();
  const a = book.upsert({ name: '甲' });
  assert.equal(book.putEdge({ a: a.id, b: 'wechat:nobody' }), null, '对方没建档');
  assert.equal(book.putEdge({ a: a.id, b: a.id }), null, '不能连自己');
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('关系连线：改类型=since/how 覆盖；删除；删人时连线一起清', () => {
  const { book, dir } = tempBook();
  const a = book.upsert({ name: '甲' });
  const b = book.upsert({ name: '乙' });
  book.putEdge({ a: a.id, b: b.id, type: '朋友', since: '初中', how: '同桌' });
  const updated = book.putEdge({ a: a.id, b: b.id, type: '同学', since: '高中', how: '同班' });
  assert.equal(updated.type, '同学');
  assert.equal(updated.since, '高中');
  assert.equal(book.listEdges().length, 1, '同一对人只有一条边');
  // 删人 → 连线清掉
  book.remove(a.id);
  assert.equal(book.listEdges().length, 0);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('关系连线：存盘再读回（重启不丢）', () => {
  const { book, file, dir } = tempBook();
  const a = book.upsert({ name: '甲' });
  const b = book.upsert({ name: '乙' });
  book.putEdge({ a: a.id, b: b.id, type: '朋友', since: '初中', how: '同桌' });
  book.flush();
  book.close();
  const book2 = new ProfileBook({ file, config: {} });
  const e = book2.getEdge(a.id, b.id);
  assert.ok(e, '重启后连线还在');
  assert.equal(e.type, '朋友');
  assert.equal(e.since, '初中');
  book2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
