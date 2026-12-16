'use strict';

/**
 * 表情包发送规则：文件名规格 `信任X_好感Y_对象…_状态…_原名`。
 * 这里用一小撮临时素材验证「信任不够不发、对象不对先放宽、好感/状态参与打分」。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  StickerLibrary,
  parseStickerMeta,
  objectsForRelation,
  desiredAffinity,
  detectTeasing,
  planAttachments,
} = require('../src/stickers');

const FILES = {
  '信任-40_好感-70_对象讨厌的人,敌人_状态撕破脸,被惹毛了_ds_嘲讽_01.gif': ['嘲讽', '生气'],
  '信任-50_好感-50_对象朋友,群友_状态开玩笑,逗你玩_ds_生气_01.gif': ['生气'],
  '信任-80_好感-80_对象朋友,群友_状态开玩笑,气你_ds_生气_03.gif': ['生气'],
  '信任50_好感-10_对象朋友,群友_状态生气,怼人_ds_生气_02.gif': ['生气'],
  '信任20_好感10_对象群友,朋友_状态打招呼,闲聊_ds_你好_01.gif': ['你好', '开心'],
  '信任50_好感40_对象朋友,群友_状态闲聊,上班摸鱼_ds_开心_01.gif': ['开心'],
  '信任80_好感70_对象恋人,伴侣_状态撒娇,睡前私聊_ds_抱抱_01.gif': ['抱抱', '撒娇'],
  '信任100_好感100_对象恋人,伴侣_状态情趣时刻,睡前私聊_ds_亲亲_01.gif': ['亲亲', '撒娇'],
  '普通开心_01.gif': ['开心'],
};

function tempLibrary() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sticker-rel-'));
  const tags = { _说明: '测试素材' };
  for (const [name, list] of Object.entries(FILES)) {
    fs.writeFileSync(path.join(dir, name), Buffer.from('GIF89a'));
    tags[name] = list;
  }
  fs.writeFileSync(path.join(dir, 'tags.json'), JSON.stringify(tags), 'utf8');
  const lib = new StickerLibrary({ dir });
  return { dir, lib };
}

test('文件名规格解析：信任 / 好感 / 对象 / 状态 / 原名', () => {
  const meta = parseStickerMeta('信任50_好感40_对象朋友,群友_状态闲聊,上班摸鱼_ds_开心_01.gif');
  assert.ok(meta);
  assert.equal(meta.trust, 50);
  assert.equal(meta.affinity, 40);
  assert.deepEqual(meta.objects, ['朋友', '群友']);
  assert.deepEqual(meta.states, ['闲聊', '上班摸鱼']);
  assert.equal(meta.original, 'ds_开心_01.gif');
  assert.equal(meta.rawName, '信任50_好感40_对象朋友,群友_状态闲聊,上班摸鱼_ds_开心_01.gif');

  const hostile = parseStickerMeta('信任-40_好感-70_对象讨厌的人,敌人_状态撕破脸_ds_嘲讽_01.gif');
  assert.equal(hostile.trust, -40);
  assert.equal(hostile.affinity, -70);
  assert.deepEqual(hostile.objects, ['讨厌的人', '敌人']);

  assert.equal(parseStickerMeta('开心_01.gif'), null);
});

test('关系 → 适合发给谁', () => {
  assert.ok(objectsForRelation('friend').has('朋友'));
  assert.ok(objectsForRelation('enemy').has('敌人'));
  assert.ok(objectsForRelation('stranger').has('群友'));
  assert.ok(!objectsForRelation('stranger').has('恋人'));
  assert.ok(objectsForRelation('master', { masterRelation: '恋人' }).has('恋人'));
  assert.ok(objectsForRelation('master', { masterRelation: '家人' }).has('家人'));
});

test('好感目标：开心图别给关系太淡的人，生气图别给很喜欢的人', () => {
  assert.equal(desiredAffinity('开心', 0), 25);
  assert.equal(desiredAffinity('开心', 80), 80);
  assert.equal(desiredAffinity('生气', 80), -10);
  assert.equal(desiredAffinity('生气', -70), -70);
  assert.equal(desiredAffinity('疑惑', 40), 40);
});

test('朋友：信任够、对象对得上，挑朋友那张而不是恋人那张', () => {
  const { dir, lib } = tempLibrary();
  const hit = lib.pickForRelation({
    tag: '开心',
    person: { trust: 50, affinity: 50, relation: 'friend', name: '小海' },
    rng: () => 0.01,
  });
  assert.ok(hit);
  assert.match(hit.file, /信任50_好感40_对象朋友/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('刚认识：信任 0 只给低信任图，不会发 80/100 的亲密图', () => {
  const { dir, lib } = tempLibrary();
  const hit = lib.pickForRelation({
    tag: '开心',
    person: { trust: 0, affinity: 0, relation: 'stranger' },
    rng: () => 0.01,
  });
  assert.ok(hit);
  assert.match(hit.file, /信任20_/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('仇人：只拿得到负好感的敌意图', () => {
  const { dir, lib } = tempLibrary();
  const hit = lib.pickForRelation({
    tag: '嘲讽',
    person: { trust: -20, affinity: -70, relation: 'enemy' },
    rng: () => 0.01,
  });
  assert.ok(hit);
  assert.match(hit.file, /信任-40_/);
  assert.equal(hit.meta.affinity, -70);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('信任不够就一张都不发（宁可不发，也不越界）', () => {
  const { dir, lib } = tempLibrary();
  const hit = lib.pickForRelation({
    tag: '开心',
    person: { trust: -80, affinity: 0, relation: 'stranger' },
    rng: () => 0.01,
  });
  assert.equal(hit, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('对象对不上时放宽对象，但信任线不放宽', () => {
  const { dir, lib } = tempLibrary();
  const hit = lib.pickForRelation({
    tag: '嘲讽',
    person: { trust: 50, affinity: 20, relation: 'friend' },
    rng: () => 0.01,
  });
  assert.ok(hit);
  assert.equal(hit.relaxed, 'object');
  assert.match(hit.file, /信任-40_/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('detectTeasing：开玩笑/激怒的词才算，标签本身不算', () => {
  assert.equal(detectTeasing('我逗你玩的，别当真', ''), true);
  assert.equal(detectTeasing('', '主人又在皮一下'), true);
  assert.equal(detectTeasing('我故意气你呢，哈哈', ''), true);
  assert.equal(detectTeasing('', ''), false);
  assert.equal(detectTeasing('这图不好看', '今天天气不错'), false);
  assert.equal(detectTeasing('皮肤不错', '皮带多少钱'), false);
});

test('开玩笑语境：高好感高信任也能发负好感/负信任的图（向下包容）', () => {
  const { dir, lib } = tempLibrary();
  // 好感 50 / 信任 50，平时不会发负图；开玩笑时负图变首选
  const hit = lib.pickForRelation({
    tag: '生气',
    person: { trust: 50, affinity: 50, relation: 'friend' },
    text: '哈哈逗你玩的',
    contextText: '我逗逗你',
    rng: () => 0.01,
    teasing: true,
  });
  assert.ok(hit);
  assert.equal(hit.meta.trust, -50);
  assert.equal(hit.meta.affinity, -50);

  // 不开玩笑：同样的高好感高信任，不会选到负图
  const normal = lib.pickForRelation({
    tag: '生气',
    person: { trust: 50, affinity: 50, relation: 'friend' },
    text: '真生气了',
    contextText: '我生气了',
    rng: () => 0.01,
    teasing: false,
  });
  assert.ok(normal);
  assert.notEqual(normal.meta.trust, -50, '不开玩笑不该选到负信任图');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('向下兼容是镜像、不是只锁定 50：好感80/信任80 开玩笑时发到 -80', () => {
  const { dir, lib } = tempLibrary();
  const hit = lib.pickForRelation({
    tag: '生气',
    person: { trust: 80, affinity: 80, relation: 'friend' },
    text: '我气你一下',
    contextText: '逗你玩的',
    rng: () => 0.01,
    teasing: true,
  });
  assert.ok(hit);
  assert.equal(hit.meta.trust, -80);
  assert.equal(hit.meta.affinity, -80);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('planAttachments：带 person 就按关系规格挑，不发超出信任的图', () => {
  const { dir, lib } = tempLibrary();
  const config = {
    sticker: { enabled: true, maxPerReply: 1, chance: 0, relationRule: true, trustTolerance: 30, favorite: false },
    tts: { enabled: false },
  };
  const out = planAttachments({
    marks: [{ type: 'sticker', value: '开心' }],
    text: '哈哈好开心',
    library: lib,
    config,
    rng: () => 0.01,
    person: { trust: 0, affinity: 0, relation: 'stranger' },
    contextText: '今天好开心',
  });
  assert.equal(out.length, 1);
  assert.match(out[0].file, /信任20_/);
  assert.ok(out[0].rel && out[0].rel.trust === 20);

  const none = planAttachments({
    marks: [{ type: 'sticker', value: '开心' }],
    text: '哈哈好开心',
    library: lib,
    config,
    rng: () => 0.01,
    person: { trust: -80, affinity: 0, relation: 'stranger' },
  });
  assert.equal(none.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- 2026-11-21：群聊不发「亲密图」（对象全是恋人/伴侣的） ---------------- */

test('群聊过滤亲密图：对象全是恋人/伴侣的不发群，混合对象的照常发', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sticker-group-'));
  fs.writeFileSync(path.join(dir, '信任90_好感80_对象恋人,伴侣_状态撒娇,情趣时刻_ds_亲亲_03.gif'), Buffer.from('GIF89a'));
  fs.writeFileSync(path.join(dir, '信任40_好感40_对象群友,朋友,恋人_状态撒娇,打闹_ds_玩闹_01.gif'), Buffer.from('GIF89a'));
  fs.writeFileSync(path.join(dir, '信任100_好感100_对象恋人,伴侣_状态情趣时刻,睡前私聊_ds_亲亲_04.gif'), Buffer.from('GIF89a'));
  fs.writeFileSync(path.join(dir, 'tags.json'), JSON.stringify({
    _说明: '测试素材',
    '信任90_好感80_对象恋人,伴侣_状态撒娇,情趣时刻_ds_亲亲_03.gif': ['撒娇'],
    '信任40_好感40_对象群友,朋友,恋人_状态撒娇,打闹_ds_玩闹_01.gif': ['撒娇'],
    '信任100_好感100_对象恋人,伴侣_状态情趣时刻,睡前私聊_ds_亲亲_04.gif': ['撒娇'],
  }), 'utf8');
  const lib = new StickerLibrary({ dir });

  // 群里要「撒娇」：两张纯恋人图被滤掉，只剩混合对象（群友,朋友,恋人）那张
  const g = lib.pickForRelation({
    tag: '撒娇',
    person: { trust: 90, affinity: 80, relation: 'master' },
    isGroup: true,
    masterRelation: '恋人',
    blockIntimateInGroup: true,
    rng: () => 0.01,
  });
  assert.ok(g, '混合对象的图能发');
  assert.match(g.file, /玩闹/);

  // 整档都是亲密图 → 宁可不发，也不偷偷放宽
  const only = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sticker-onlyint-'));
  fs.writeFileSync(path.join(only, '信任90_好感80_对象恋人,伴侣_状态撒娇,情趣时刻_ds_亲亲_05.gif'), Buffer.from('GIF89a'));
  fs.writeFileSync(path.join(only, 'tags.json'), JSON.stringify({
    _说明: '测试素材',
    '信任90_好感80_对象恋人,伴侣_状态撒娇,情趣时刻_ds_亲亲_05.gif': ['撒娇'],
  }), 'utf8');
  const libOnly = new StickerLibrary({ dir: only });
  const none = libOnly.pickForRelation({
    tag: '撒娇',
    person: { trust: 90, affinity: 80, relation: 'master' },
    isGroup: true,
    masterRelation: '恋人',
    blockIntimateInGroup: true,
    rng: () => 0.01,
  });
  assert.equal(none, null, '整档都是亲密图时群里不发');

  // 同一张图，私聊照发
  const priv = lib.pickForRelation({
    tag: '撒娇',
    person: { trust: 90, affinity: 80, relation: 'master' },
    isGroup: false,
    masterRelation: '恋人',
    blockIntimateInGroup: true,
    rng: () => 0.01,
  });
  assert.ok(priv);
  assert.match(priv.file, /亲亲|玩闹/);

  // 开关关掉 = 旧行为：群里也能选到纯恋人图
  const off = lib.pickForRelation({
    tag: '撒娇',
    person: { trust: 90, affinity: 80, relation: 'master' },
    isGroup: true,
    masterRelation: '恋人',
    blockIntimateInGroup: false,
    rng: () => 0.01,
  });
  assert.ok(off);
  assert.match(off.file, /亲亲/);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(only, { recursive: true, force: true });
});

/* ---------------- 2026-11-21：向下兼容——规则挑不出时退到不带规格的旧图 ---------------- */

test('向下兼容：规则挑不出时退到不带规格的旧图（trust>=0）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sticker-legacy-'));
  fs.writeFileSync(path.join(dir, '信任100_好感100_对象恋人,伴侣_状态情趣时刻_ds_亲亲_02.gif'), Buffer.from('GIF89a'));
  fs.writeFileSync(path.join(dir, '普通开心_02.gif'), Buffer.from('GIF89a'));
  fs.writeFileSync(path.join(dir, 'tags.json'), JSON.stringify({
    _说明: '测试素材',
    '信任100_好感100_对象恋人,伴侣_状态情趣时刻_ds_亲亲_02.gif': ['开心'],
    '普通开心_02.gif': ['开心'],
  }), 'utf8');
  const lib = new StickerLibrary({ dir });
  // trust=0 的陌生人：带规格的「开心」全是信任100（放宽档也够不着）→ 退旧图
  const hit = lib.pickForRelation({
    tag: '开心',
    person: { trust: 0, affinity: 0, relation: 'stranger' },
    trustTolerance: 30,
    rng: () => 0.01,
  });
  assert.ok(hit, '应该兜底发出旧图，而不是空手');
  assert.equal(hit.relaxed, 'legacy');
  assert.match(hit.file, /普通开心/);
  // trust=-80 的对头：维持 2026-11-16 的边界，宁可不发也不越界
  const none = lib.pickForRelation({
    tag: '开心',
    person: { trust: -80, affinity: 0, relation: 'stranger' },
    trustTolerance: 30,
    rng: () => 0.01,
  });
  assert.equal(none, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- 2026-11-16：把评分要求降下来，别让她「挑不出图干脆不发」 ---------------- */

test('信任差一点：松一档发这一档里门槛最低的，不再直接空手（relaxed=trust）', () => {
  const { dir, lib } = tempLibrary();
  try {
    // 撒娇只有 信任80 / 信任100 两张（都是恋人对象）；朋友 信任20：
    // 正常门槛 20 + 45 = 65，够不着 80 → 以前直接 return null，回复里就没有表情
    const hit = lib.pickForRelation({
      tag: '撒娇',
      person: { trust: 20, affinity: 40, relation: 'friend' },
      rng: () => 0.01,
    });
    assert.ok(hit, '放宽一档之后要能挑到图');
    assert.equal(hit.relaxed, 'trust');
    assert.equal(hit.meta.trust, 80, '挑的是这一档里门槛最低的，不是最亲的那张');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('极端负信任：松完还是够不着，就真的不发（边界还在）', () => {
  const { dir, lib } = tempLibrary();
  try {
    const hit = lib.pickForRelation({
      tag: '撒娇',
      person: { trust: -80, affinity: -80, relation: 'enemy' },
      rng: () => 0.01,
    });
    assert.equal(hit, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('正常关系不受影响：够得着就还是正常挑，不走放宽', () => {
  const { dir, lib } = tempLibrary();
  try {
    const hit = lib.pickForRelation({
      tag: '开心',
      person: { trust: 30, affinity: 30, relation: 'friend' },
      rng: () => 0.01,
    });
    assert.ok(hit);
    assert.equal(hit.relaxed, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('默认信任容差是 45（30 时除开心外几乎全被挡掉）', () => {
  const { dir, lib } = tempLibrary();
  try {
    // 不传 trustTolerance 时用默认值：朋友 信任20 → 20+45=65，信任50 那张也能挑
    const hit = lib.pickForRelation({
      tag: '开心',
      person: { trust: 10, affinity: 20, relation: 'friend' },
      rng: () => 0.01,
    });
    assert.ok(hit);
    assert.ok(hit.meta.trust <= 10 + 45, '门槛不能超过「当前信任 + 45」');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
