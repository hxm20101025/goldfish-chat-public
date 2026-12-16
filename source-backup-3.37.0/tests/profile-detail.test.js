'use strict';

/**
 * 档案提示词的三个细节（用户点名要的）：
 *
 * 1. 外号要分「我怎么叫 TA」「TA 怎么叫我」两个方向，一起摆在最显眼的位置；
 * 2. 「你对 TA 的看法」一个月才改一次，而且提示词里要带着日期 + 上一版的意思，
 *    否则模型每天重写一遍，人设漂移；
 * 3. 「TA 正在干什么」必须带时间段，未来计划和长期状态不许混进来。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const profiles = require(path.join(ROOT, 'src', 'profiles'));
const { ProfileBook } = profiles;

function tempBook(now) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-profile-'));
  const book = new ProfileBook({
    file: path.join(dir, 'profiles.json'),
    now: typeof now === 'function' ? now : () => Date.now(),
  });
  return { book, dir };
}

/** 固定「现在」的档案，免得测试里的 5 月日期一到真实时间就成了过期记录 */
function tempBookAt(at) {
  return tempBook(() => at);
}

test('外号两个方向都写在提示词里，且合成一行好扫', () => {
  const { book, dir } = tempBook();
  const p = book.upsert({
    name: '阿螈',
    relation: 'friend',
    nicknames: '小螈、螈哥',
    myNicknames: '鲸鲸、蓝蓝',
    affinity: 50,
    trust: 40,
  });
  const block = book.block(p);
  assert.match(block, /外号【你叫 TA：小螈、螈哥；TA 叫你：鲸鲸、蓝蓝】/);
  // 原来两行分述也要留着，模型才知道该在什么时候用
  assert.match(block, /你叫 TA 的外号：小螈、螈哥/);
  assert.match(block, /TA 叫你的外号：鲸鲸、蓝蓝/);
  assert.match(block, /TA 这么叫你时就是在叫你/);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('一个外号都没有时就不写这一行（别留空括号让模型自己猜）', () => {
  const { book, dir } = tempBook();
  const p = book.upsert({ name: '陌生人', relation: 'stranger' });
  const block = book.block(p);
  assert.doesNotMatch(block, /外号【你叫 TA：\s*；TA 叫你：\s*】/, '别留空括号');
  assert.doesNotMatch(block, /外号【你叫 TA：；TA 叫你：】/);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('看法带「哪天写的、一个月才改一次」', () => {
  const at = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir } = tempBookAt(at);
  const p = book.upsert({
    name: '阿螈',
    relation: 'friend',
    opinion: '嘴硬心软',
  });
  const block = book.block(p);
  assert.match(block, /你对 TA 的看法（5 月 1 日写的，一个月才改一次）：嘴硬心软/);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('换过看法的，旧版还要留一句「大概是这个意思」', () => {
  const at = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir } = tempBookAt(at);
  const p = book.upsert({ name: '阿螈', relation: 'friend', opinion: '以前总是我先开口' });
  // 降级旧版 → 追加新版（和 applyInsight 的流程一致）
  profiles.demoteOpinion(book.get(p.id));
  book.upsert({ id: p.id, opinion: '现在会主动找我聊了' });
  const block = book.block(book.get(p.id));
  assert.match(block, /现在会主动找我聊了/);
  assert.match(block, /上一次的看法（已经换成现在这条，还记得大概是这个意思）：以前总是我先开口/);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('降级旧看法时会写成【小事】并留进历史（不是直接丢）', () => {
  const at = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir } = tempBookAt(at);
  const p = book.upsert({
    name: '阿螈',
    relation: 'friend',
    opinion: '老是忽冷忽热',
  });
  profiles.demoteOpinion(book.get(p.id));
  const after = book.get(p.id);
  assert.ok(Array.isArray(after.opinionHistory) && after.opinionHistory.length >= 1, '旧版要进历史');
  assert.ok(after.notes.some((n) => n.includes('【小事】') && n.includes('老是忽冷忽热')),
    '旧版要降级成小事留在记忆里：' + JSON.stringify(after.notes));
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('看法历史最多留三版（别无限堆）', () => {
  const at = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir } = tempBookAt(at);
  const p = book.upsert({ name: '阿螈', relation: 'friend', opinion: '第 1 版' });
  for (let i = 0; i < 6; i += 1) {
    profiles.demoteOpinion(book.get(p.id));
    book.upsert({ id: p.id, opinion: `第 ${i + 2} 版` });
  }
  const after = book.get(p.id);
  assert.ok(after.opinionHistory.length <= 3, '最多三版：' + after.opinionHistory.length);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('「TA 正在干什么」要带起止日期', () => {
  const at = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir } = tempBookAt(at);
  const p = book.upsert({ name: '阿螈', relation: 'friend' });
  profiles.applyActivity(book.get(p.id), '在加班赶项目', { days: 3, at });
  const block = book.block(book.get(p.id), at + 1000);
  assert.match(block, /TA 最近在忙：在加班赶项目/);
  assert.match(block, /（\d+ 月 \d+ 日 起，到 \d+ 月 \d+ 日）/, '要说清这段时间，不是「一直在忙」：' + block);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('未来计划不许当「正在干什么」，只降级成小事', () => {
  const at = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir } = tempBookAt(at);
  const p = book.upsert({ name: '阿螈', relation: 'friend' });
  profiles.applyActivity(book.get(p.id), '下周打算去爬山', { at });
  const after = book.get(p.id);
  assert.ok(!after.activity, '未来计划不能写进 activity：' + after.activity);
  assert.ok(after.notes.some((n) => n.includes('爬山')), '但要留成小事记住：' + JSON.stringify(after.notes));
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('一次性动作有硬上限，不会变成「一整天都在洗澡」', () => {
  const at = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir } = tempBookAt(at);
  const p = book.upsert({ name: '阿螈', relation: 'friend' });
  profiles.applyActivity(book.get(p.id), '在洗澡', { days: 30, at });
  const after = book.get(p.id);
  assert.ok(after.activityUntil, '要有截止时间');
  const hours = (after.activityUntil - at) / 3600000;
  assert.ok(hours <= 4.1, '洗澡这种事最多撑几小时：' + hours);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('过期的活动会被收掉，不会一直挂在档案上', () => {
  const at = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir } = tempBookAt(at);
  const p = book.upsert({ name: '阿螈', relation: 'friend' });
  profiles.applyActivity(book.get(p.id), '在加班赶项目', { days: 1, at });
  const res = book.sanitizeActivities(at + 3 * 86400000);
  assert.ok(res.cleared >= 1, JSON.stringify(res));
  assert.ok(!book.get(p.id).activity, '过期了就该清掉');
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('日常动作只记一阵子，不会从周一挂到周四', () => {
  const at = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir } = tempBookAt(at);
  const p = book.upsert({ name: '阿螈', relation: 'friend' });
  // 「在图书馆看书」没说几天、也不是出差旅行：这是这一阵子在做什么
  profiles.applyActivity(book.get(p.id), '在图书馆看书', { at });
  const after = book.get(p.id);
  const hours = (after.activityUntil - at) / 3600000;
  assert.ok(hours <= 8.1, '日常动作最多记 8 小时：' + hours);
  assert.ok(hours >= 4, '也别缩到一两个小时就没了：' + hours);
  // 但对方自己说了「这几天」，就该按行程记
  profiles.applyActivity(book.get(p.id), '这几天在成都', { at });
  const trip = book.get(p.id);
  const days = Math.round((trip.activityUntil - at) / 86400000);
  assert.equal(days, 3, '「这几天」是行程：' + days);
  // 只有地点的也是行程（「在南京」不是一小时的看书）
  profiles.applyActivity(book.get(p.id), '在南京', { at });
  const where = book.get(p.id);
  assert.ok((where.activityUntil - at) / 86400000 >= 3, '「在南京」要按行程记：' + where.activityUntil);
  book.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
