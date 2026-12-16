'use strict';

/**
 * 三件事的记忆/表情打磨：
 *   1. 外号分两个方向 —— 她叫 TA 的（nicknames）、TA 叫她的（myNicknames）
 *   2. 「你对 TA 的看法」一个月重写一次，而且重写时要接着上个月写：
 *      被换掉的旧看法降级成一条【小事】留在记忆里，不许直接丢掉
 *   3. 表情包换着种类发 —— 上一张「开心」，下一张尽量换一档
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const P = require('../src/profiles');
const stickers = require('../src/stickers');
const profiler = require('../src/profiler');

function tempBook(config = {}, startTs = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-craft-'));
  const file = path.join(dir, 'profiles.json');
  let now = startTs == null ? Date.now() : startTs;
  const book = new P.ProfileBook({ file, config, logger: null, now: () => now });
  return { book, file, dir, setNow: (ts) => { now = ts; } };
}

const DAY = 86400000;

// ---------------------------------------------------------------- ① 外号两向

test('① 外号双向：她叫 TA 的、TA 叫她的，各记各的，顿号分隔都认', () => {
  const { book, dir } = tempBook();
  try {
    const p = book.upsert({
      name: '阿螈',
      relation: 'former_master',
      address: '螈',
      nicknames: '小螈、螈哥',
      myNicknames: '小鲸鲸，鲸宝',
    });
    assert.deepEqual(p.nicknames, ['小螈', '螈哥']);
    assert.deepEqual(p.myNicknames, ['小鲸鲸', '鲸宝'], 'TA 叫她的外号也要能存进来');

    const block = book.block(p);
    assert.match(block, /你叫 TA 的外号：小螈、螈哥/);
    assert.match(block, /TA 叫你的外号：小鲸鲸、鲸宝/);
    // 两行必须分开：混成一句模型就会拿错方向叫她
    assert.ok(block.indexOf('TA 叫你的外号') > block.indexOf('你叫 TA 的外号'), '两行方向不能写反');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('① 外号两向：归纳时各追加各的，去重、上限 6 条', () => {
  const { book, dir } = tempBook();
  try {
    const p = book.upsert({ name: '阿螈', nicknames: '小螈', myNicknames: '鲸鲸' });
    book.applyInsight(p.id, { nicknames: ['小螈', '螈哥'], myNicknames: ['鲸鲸', '鲸宝'] });
    const after = book.get(p.id);
    assert.deepEqual(after.nicknames, ['小螈', '螈哥'], '重复的不再追加');
    assert.deepEqual(after.myNicknames, ['鲸鲸', '鲸宝']);

    book.applyInsight(p.id, { myNicknames: ['宝', '鲸', '小鲸', '鲸仔', '宝宝', '鲸酱'] });
    const full = book.get(p.id);
    assert.equal(full.myNicknames.length, 6, '最多留 6 个');
    assert.equal(full.myNicknames[0], '鲸鲸', '老的排前面');
    // 两向不能串：她叫 TA 的那串不受影响
    assert.deepEqual(full.nicknames, ['小螈', '螈哥']);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('① 外号两向：用「TA 怎么叫她」也能把档案找回来', () => {
  const { book, dir } = tempBook();
  try {
    book.upsert({ id: 'manual:ayuan', name: '阿螈', myNicknames: '小鲸鲸' });
    const hit = book.find({ platform: 'web', uid: 'web-u-9', name: '小鲸鲸' });
    assert.ok(hit, 'TA 叫她「小鲸鲸」时，要认出这就是阿螈那条档案');
    assert.equal(hit.name, '阿螈');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('① 外号两向：归纳提示词里两个字段都在，且说明白了谁叫谁', () => {
  const { turns } = profiler.buildPrompt({ name: '阿螈', nicknames: ['小螈'], myNicknames: ['小鲸鲸'] }, [], Date.now());
  const content = turns[0].content;
  assert.match(content, /myNicknames/);
  assert.match(content, /小鲸鲸/);
  assert.match(content, /小螈/);
  // 系统提示词里两个方向的规矩都得有，否则模型会把两边写反
  assert.match(profiler.SYSTEM, /myNicknames 是「TA 叫她的外号」/);
  assert.match(profiler.SYSTEM, /nicknames 是「她叫 TA 的外号」/);
  // 模型只回两个数组时也要收下
  const out = profiler.parse(JSON.stringify({ myNicknames: ['鲸宝', '小鲸'], nicknames: ['螈哥'] }));
  assert.deepEqual(out.myNicknames, ['鲸宝', '小鲸']);
  assert.deepEqual(out.nicknames, ['螈哥']);
});

// -------------------------------------------------- ② 看法按月重写 + 旧值降级

test('② 看法重写时，旧的那条降级成【小事】留在记忆里，不是丢掉', () => {
  const day1 = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir, setNow } = tempBook({}, day1);
  try {
    const p = book.upsert({ name: '阿螈', opinion: '嘴硬心软，说话冲但会记得我说过的话' });
    assert.equal(book.get(p.id).opinion, '嘴硬心软，说话冲但会记得我说过的话');

    setNow(day1 + 31 * DAY);
    book.applyInsight(p.id, { opinion: '还是会嘴硬，但这两个月开始主动说想我' });
    const after = book.get(p.id);
    assert.match(after.opinion, /主动说想我/, '新的看法要写进去');
    const old = after.notes.find((n) => n.includes('嘴硬心软'));
    assert.ok(old, '旧看法必须留在 notes 里：' + JSON.stringify(after.notes));
    assert.match(old, /^【小事】/, '降级后要是【小事】，不能还是长期判断');
    assert.match(old, /那阵子觉得/, '读起来要像一件小事，不像在报结论');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('② 看法一个月内不给重写，也不许把旧值提前降级', () => {
  const day1 = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir, setNow } = tempBook({}, day1);
  try {
    const p = book.upsert({ name: '阿螈', opinion: '嘴硬心软' });
    setNow(day1 + 20 * DAY);
    book.applyInsight(p.id, { opinion: '完全不一样的看法' });
    const after = book.get(p.id);
    assert.equal(after.opinion, '嘴硬心软', '不到一个月不许改');
    assert.equal(after.notes.filter((n) => n.includes('嘴硬心软')).length, 0, '没重写就不该多出一条小事');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('② 连着重写两个月：每一条旧看法都会留下来，一条都不丢', () => {
  const day1 = new Date(2026, 0, 1, 12, 0, 0).getTime();
  const { book, dir, setNow } = tempBook({}, day1);
  try {
    const p = book.upsert({ name: '阿螈', opinion: '第一版：爱逞强' });
    setNow(day1 + 31 * DAY);
    book.applyInsight(p.id, { opinion: '第二版：开始会撒娇了' });
    setNow(day1 + 62 * DAY);
    book.applyInsight(p.id, { opinion: '第三版：真的把我当自己人' });
    const notes = book.get(p.id).notes;
    assert.equal(book.get(p.id).opinion, '第三版：真的把我当自己人');
    assert.ok(notes.some((n) => n.includes('第一版')), '第一版要还在：' + JSON.stringify(notes));
    assert.ok(notes.some((n) => n.includes('第二版')), '第二版也要还在：' + JSON.stringify(notes));
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('② demoteOpinion 自己去重：同一条旧看法不会反复变小事', () => {
  const person = { name: '阿螈', opinion: '嘴硬心软', opinionAt: new Date(2026, 4, 1).getTime(), notes: [], relation: 'friend' };
  assert.equal(P.demoteOpinion(person), true);
  assert.equal(person.notes.length, 1);
  assert.equal(P.demoteOpinion(person), false, '已经降级过的同一条不再重复记');
  assert.equal(person.notes.length, 1);
});

test('② 归纳提示词把上一版旧看法摆到模型面前，要求接着写', () => {
  const at = Date.now();
  const person = {
    name: '阿螈',
    relation: 'friend',
    opinion: '嘴硬心软',
    opinionAt: at - 40 * DAY,
    notes: ['【小事】5 月 1 日那阵子觉得：爱逞强，其实怕被丢下'],
  };
  const { system, turns } = profiler.buildPrompt(person, [], at);
  assert.match(turns[0].content, /那阵子觉得/, '上一版要摆到它面前，它才知道接着写');
  assert.match(system, /接着上一版写/, '系统提示词要明说接着上个月那一版写');
  assert.match(system, /不要只把上一版换个说法/);
});

// ------------------------------------------------------------ ③ 换着种类发

function tagDir(spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-kinds-'));
  for (const [tag, files] of Object.entries(spec)) {
    const sub = path.join(dir, tag);
    fs.mkdirSync(sub, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(sub, f), 'x');
  }
  return dir;
}

test('③ 库记住最近发过的种类，连着发同一档算「重复」', () => {
  const lib = new stickers.StickerLibrary({ dir: tagDir({ 开心: ['a.png'], 生气: ['b.png'] }) });
  assert.equal(lib.isStaleTag('开心'), false, '还没发过，不算重复');
  lib.noteSent('/x/a.png', '开心');
  assert.equal(lib.isStaleTag('开心'), true);
  assert.equal(lib.isStaleTag('生气'), false);
  lib.noteSent('/x/b.png', '生气');
  assert.equal(lib.isStaleTag('生气'), true);
  assert.equal(lib.isStaleTag('开心'), false, '只避上一张，隔一张又可以用回来');
});

test('③ 按情绪挑图时，刚发过的那一档要让位给同团的别的档', () => {
  const dir = tagDir({ 开心: ['k1.png', 'k2.png'], 得意: ['d1.png'], 无语: ['w1.png'] });
  const lib = new stickers.StickerLibrary({ dir });
  lib.noteSent('/x/k1.png', '开心');
  // 文字里只有「开心」的线索，但它刚发过 → 换成同一团的「得意」，不能又发开心
  const hit = lib.pickForMood('哈哈好开心啊', Math.random);
  assert.ok(hit, '同团还有别的档，不该空手');
  assert.equal(stickers.cleanTag(hit.tag), '得意', '刚发过开心，这次要换种类：' + hit.tag);
});

test('③ 同团没得换时宁可发同一档的另一张，也不会换成别的情绪', () => {
  const dir = tagDir({ 开心: ['k1.png', 'k2.png', 'k3.png'], 无语: ['w1.png'], 难过: ['n1.png'] });
  const lib = new stickers.StickerLibrary({ dir });
  lib.noteSent('/x/k1.png', '开心');
  const cfg = { sticker: { enabled: true, chance: 1, maxPerReply: 1, defaultTag: '开心', moodPick: true, relationRule: false } };
  const out = stickers.planAttachments({
    marks: [], bubbles: ['好开心呀'], text: '好开心呀', library: lib, config: cfg, rng: () => 0.99, notes: [],
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].tag, '开心', '「开心」这一团没有别的档，就发开心的另一张，别配一张难过的图');
  assert.notEqual(path.basename(out[0].file), 'k1.png', '至少别是同一张图');
});

test('③ 显式避开多个档时，只挑没被避开的同团那一档', () => {
  const dir = tagDir({ 开心: ['k1.png'], 兴奋: ['x1.png'], 得意: ['d1.png'], 无语: ['w1.png'] });
  const lib = new stickers.StickerLibrary({ dir });
  const hit = lib.pickForMood('好开心', Math.random, { avoidTags: ['开心', '兴奋'] });
  assert.ok(hit);
  assert.equal(stickers.cleanTag(hit.tag), '得意');
});

test('③ 整条回复通路：上一张开心，下一步自动补发换成同团的另一档', () => {
  const dir = tagDir({ 开心: ['k1.png'], 兴奋: ['x1.png'], 得意: ['d1.png'], 无语: ['w1.png'] });
  const lib = new stickers.StickerLibrary({ dir });
  const cfg = { sticker: { enabled: true, chance: 1, maxPerReply: 1, defaultTag: '开心', moodPick: true, relationRule: false } };
  const plan = () => stickers.planAttachments({
    marks: [], bubbles: ['好开心呀今天'], text: '好开心呀今天', library: lib, config: cfg, rng: () => 0.99, notes: [],
  });
  const first = plan();
  assert.equal(first.length, 1, 'chance=1 时应该补一张');
  assert.equal(first[0].tag, '开心');
  const second = plan();
  assert.equal(second.length, 1);
  assert.notEqual(second[0].tag, '开心', '连着两条不能都是开心：' + second[0].tag);
  assert.ok(stickers.moodGroupOf('开心').includes(second[0].tag), '换的还得是高心那一团：' + second[0].tag);
});

test('③ 关掉 variety 就退回老行为（只防同一张图）', () => {
  const dir = tagDir({ 开心: ['k1.png', 'k2.png'], 无语: ['w1.png'] });
  const lib = new stickers.StickerLibrary({ dir });
  lib.noteSent('/x/k1.png', '开心');
  const cfg = { sticker: { enabled: true, chance: 1, maxPerReply: 1, defaultTag: '开心', moodPick: true, relationRule: false, variety: false } };
  const out = stickers.planAttachments({
    marks: [], bubbles: ['好开心'], text: '好开心', library: lib, config: cfg, rng: () => 0.5, notes: [],
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].tag, '开心', 'variety=false 时不该自作主张换档');
});

test('③ 换档只在同一个情绪团里换：高兴的文字不许配哭脸', () => {
  const dir = tagDir({ 开心: ['k1.png'], 难过: ['n1.png'], 道歉: ['s1.png'], 兴奋: ['x1.png'], 得意: ['d1.png'] });
  const lib = new stickers.StickerLibrary({ dir });
  lib.noteSent('/x/k1.png', '开心');
  // 「开心」刚发过，文字仍然透着开心 → 只能换成同一团的兴奋/得意，绝不能换成难过/道歉
  for (let i = 0; i < 20; i += 1) {
    const hit = lib.pickForMood('今天好开心呀', Math.random);
    assert.ok(hit);
    const tag = stickers.cleanTag(hit.tag);
    assert.notEqual(tag, '开心');
    assert.ok(stickers.moodGroupOf('开心').includes(tag), '换出来的要是开心的同类情绪，实际是「' + tag + '」');
  }
});

test('③ 情绪分团：开心团和生气团不混，问价时也不会跨团', () => {
  assert.deepEqual(stickers.moodSiblingsOf('生气').includes('开心'), false);
  assert.deepEqual(stickers.moodSiblingsOf('开心').includes('难过'), false);
  assert.ok(stickers.moodSiblingsOf('开心').includes('兴奋'));
  assert.ok(stickers.moodSiblingsOf('生气').includes('嫌弃'));
  assert.equal(stickers.moodGroupOf('转圈'), null, '主题词不是情绪档');
  assert.equal(stickers.moodGroupOf('想不起来'), null);
});

test('③ 提示词里让模型也换着种类发', () => {
  const dir = tagDir({ 开心: ['k1.png'], 生气: ['a1.png'] });
  const lib = new stickers.StickerLibrary({ dir });
  const block = stickers.promptBlock({ sticker: { enabled: true }, tts: { enabled: false } }, lib);
  assert.match(block, /换着种类发/);
  assert.match(block, /连着两条别都用同一个情绪/);
});

/* ---------------- ② 看法：全文留档 + 满档不丢 ---------------- */

test('② 旧看法全文进 opinionHistory：小事那条会被 80 字截断，下一版要读得到完整原文', () => {
  const day1 = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir, setNow } = tempBook({}, day1);
  try {
    const longOpinion = '一开始觉得只是嘴上凶，后来发现他会记得我说过的每一件小事：'
      + '爱喝的奶茶口味、怕冷的空调温度、连我随口说过的一句「想去看海」都记着，'
      + '这种笨拙的认真其实挺让人心软的。';
    const p = book.upsert({ name: '阿螈', opinion: longOpinion });
    setNow(day1 + 31 * DAY);
    book.applyInsight(p.id, { opinion: '这两个月开始会主动说想我了，比上个月更放得开。' });
    const after = book.get(p.id);
    assert.equal(after.opinionHistory.length, 1);
    assert.equal(after.opinionHistory[0].text, longOpinion, '完整原文要留着（小事那条会被字数上限截断）');
    const note = after.notes.find((n) => n.includes('嘴上凶'));
    assert.ok(note, '旧看法仍然要降级成一条【小事】');

    const built = profiler.buildPrompt(after, [], day1 + 31 * DAY);
    const feed = JSON.stringify(built.turns[0].content);
    assert.match(feed, /lastOpinions/, '归纳时要能看到前几版的全文');
    assert.match(feed, /笨拙的认真/);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('② 看法降级：小事已经攒满时，刚归档的那条不能被自己切掉', () => {
  const day1 = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir, setNow } = tempBook({}, day1);
  try {
    // 陌生人小事上限 40 条：先塞满
    const p = book.upsert({ name: '路人', relation: 'stranger' });
    // 45 条互不相干的琐事（用不同汉字拼，避免被「同一件事」的去重并掉）
    for (let i = 0; i < 45; i += 1) {
      const a = String.fromCharCode(0x4e00 + i);
      const b = String.fromCharCode(0x5300 + i);
      const c = String.fromCharCode(0x5e00 + i);
      const d = String.fromCharCode(0x6e00 + i);
      book.applyInsight(p.id, { notes: [`【小事】${a}${b}${c}${d}`] });
    }
    const before = book.get(p.id);
    assert.equal(before.notes.length, 40, '上限是 40');

    before.opinion = '这人一开始有点自来熟，后来发现只是客气。';
    before.opinionAt = day1;
    setNow(day1 + 31 * DAY);
    book.applyInsight(p.id, { opinion: '还是客气，但会主动聊自己的事了。' });
    const after = book.get(p.id);
    assert.ok(after.notes.some((n) => n.includes('自来熟')), '刚降级的小事必须留得住：' + JSON.stringify(after.notes.slice(0, 3)));
    assert.equal(after.notes.length, 40);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('② 看法周期可配：profile.opinionRefreshDays=45 时，30 天不给改', () => {
  const day1 = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const { book, dir, setNow } = tempBook({ opinionRefreshDays: 45 }, day1);
  try {
    const p = book.upsert({ name: '阿螈', opinion: '还行' });
    setNow(day1 + 40 * DAY);
    book.applyInsight(p.id, { opinion: '更熟了' });
    assert.equal(book.get(p.id).opinion, '还行', '周期调成 45 天就按 45 天算');
    setNow(day1 + 46 * DAY);
    book.applyInsight(p.id, { opinion: '更熟了' });
    assert.equal(book.get(p.id).opinion, '更熟了');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('② 归纳提示词：opinionTooRecent 按配置的天数算，不是写死 30', () => {
  const day1 = new Date(2026, 4, 1, 12, 0, 0).getTime();
  const p = { name: '阿螈', opinion: '还行', opinionAt: day1 };
  const feed = (days) => JSON.parse(profiler.buildPrompt(p, [], day1 + 40 * DAY, { opinionRefreshDays: days }).turns[0].content
    .split('她心里已有的档案：')[1].split('\n')[0]);
  assert.equal(feed(30).opinionTooRecent, false, '40 天 > 30 天，可以重写');
  assert.equal(feed(45).opinionTooRecent, true, '40 天 < 45 天，还不许重写');
});
