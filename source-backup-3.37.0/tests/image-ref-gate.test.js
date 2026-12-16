'use strict';

/**
 * 2026-12-13 修复：参考图分辨率闸门 + 自愈 + 错误人话化
 *
 * 真实故障（data/whale.log:16898）：
 *   图生图没成功：图生图失败：Error validating image resolution: ...
 *   resolution must be at least 384x384, got 400x300
 *   触发图 = data/persona/wardrobe/蓝色毛衣.png（400x300），
 *   wardrobe.json 的 current 正是它，所以每一张出镜图都默认上传这张歪图 → 默认路径必坏。
 *
 * 本文件钉死五件事（全部不依赖 data/ 下真实用户图片，也不碰真实密钥）：
 *   ① 合规图不触发放大；
 *   ② 400x300 走闸门时先自愈（放大到 512 后通过），不是「静默原样上传」；
 *   ③ 1x1 占位图被剔除，且给出可诊断原因；
 *   ④ 图生图失败信息是中文人话，rawError 保留英文原文；
 *   ⑤ 384 硬下限 / 512 优选 两个概念同时存在，pickBaseFile 的优选行为不变。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const imagegen = require('../src/imagegen');

/** 生成一张真实可解码的 RGB PNG（带随机噪声，避免被压缩成几百字节） */
function makePng(w, h) {
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  let seed = 987654321;
  for (let i = 0; i < raw.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = (i % stride === 0) ? 0 : (seed >>> 16) & 0xff;
  }
  function crc32(buf) {
    let c = ~0;
    for (const b of buf) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (~c) >>> 0;
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('阈值：384 是硬下限、512 是优选，两个概念同时存在', () => {
  assert.equal(imagegen.REF_HARD_MIN_DIM, 384);
  assert.equal(imagegen.REF_PREFERRED_DIM, 512);

  // 383 两边都不行
  assert.equal(imagegen.dimsAcceptable({ w: 383, h: 500 }), false);
  assert.equal(imagegen.dimsPreferred({ w: 383, h: 500 }), false);
  // 384 是硬下限的边界：能收，但不算优选
  assert.equal(imagegen.dimsAcceptable({ w: 384, h: 384 }), true);
  assert.equal(imagegen.dimsPreferred({ w: 384, h: 384 }), false);
  // 512 才是优选
  assert.equal(imagegen.dimsPreferred({ w: 512, h: 512 }), true);
  // 400x300 这类：宽够、高不够 → 硬下限也过不了（正是报错的那张图）
  assert.equal(imagegen.dimsAcceptable({ w: 400, h: 300 }), false);
  // 读不出尺寸 → 一律不合规，不能当合规图放行
  assert.equal(imagegen.dimsAcceptable(null), false);
  // dimsUsable 是旧名字，语义收敛为「接口可接受」
  assert.equal(imagegen.dimsUsable({ w: 400, h: 400 }), true, '400 已过 384 硬下限');
  assert.equal(imagegen.dimsUsable({ w: 300, h: 400 }), false);
});

test('pickBaseFile：优选 512 槽位排在 384 槽位前面，原排序行为不变', () => {
  const dir = tmp('whale-gate-pick-');
  try {
    const small = path.join(dir, 'small.png');   // 400x400：能收但不优选
    const big = path.join(dir, 'big.png');        // 600x600：优选
    fs.writeFileSync(small, makePng(400, 400));
    fs.writeFileSync(big, makePng(600, 600));
    const slots = [
      { slot: 'adult', file: small },
      { slot: 'teen', file: big },
    ];
    // adult 是首选年纪，但尺寸不优选 → 应当退到 teen（和旧行为一致）
    const hit = imagegen.pickBaseFile('adult', slots);
    assert.equal(hit.slot, 'teen', '不优选的那张要让位给优选的那张');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('闸门：合规图直接放行，不触发放大、不生成 .up 副本', async () => {
  const dir = tmp('whale-gate-ok-');
  try {
    const ok = path.join(dir, 'ok.png');
    fs.writeFileSync(ok, makePng(600, 600));
    const r = await imagegen.gateRefFiles([{ file: ok, kind: 'outfit' }], { writeBack: false });
    assert.equal(r.kept.length, 1, '合规图必须留下');
    assert.equal(r.dropped.length, 0);
    assert.equal(r.kept[0].healed, false, '合规图不该被「自愈」');
    assert.equal(fs.existsSync(path.join(dir, 'ok.up.png')), false, '不该凭空生成放大副本');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('闸门：400x300 服装图先本地自愈放大，成功后以合规副本上传（不覆盖原件）', async () => {
  const dir = tmp('whale-gate-heal-');
  try {
    const bad = path.join(dir, '蓝色毛衣.png');
    const original = makePng(400, 300);
    fs.writeFileSync(bad, original);
    const r = await imagegen.gateRefFiles([{ file: bad, kind: 'outfit' }], { writeBack: false });

    if (r.kept.length === 1) {
      // 有 python+Pillow 的机器：自愈成功，原图必须原封不动
      const kept = r.kept[0];
      assert.equal(kept.healed, true, '放大过就应标记 healed');
      assert.notEqual(path.basename(kept.file), '蓝色毛衣.png', '不能拿原件顶上');
      assert.match(path.basename(kept.file), /\.up\.png$/, '放大副本落到 .up.png');
      const dims = imagegen.imageDimensionsSync(kept.file);
      assert.ok(dims && dims.w >= 384 && dims.h >= 384, '放大后必须过 384 硬下限，实际 ' + JSON.stringify(dims));
      assert.deepEqual(fs.readFileSync(bad), original, '用户原件不能被改写（writeBack=false）');
      assert.equal(fs.existsSync(bad + '.orig'), false, '不覆盖就不该留下 .orig 备份');
    } else {
      // 没有 python/Pillow 的机器：必须剔除并说明「放大也失败」，绝不静默原样上传
      assert.equal(r.kept.length + r.dropped.length, 1);
      assert.equal(r.dropped[0].file, '蓝色毛衣.png');
      assert.match(r.dropped[0].reason, /384/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('闸门：1x1 占位图被剔除，原因是「原图太小、放大补不回内容」', async () => {
  const dir = tmp('whale-gate-degenerate-');
  try {
    const junk = path.join(dir, '女仆装.png');
    fs.writeFileSync(junk, makePng(1, 1));
    const r = await imagegen.gateRefFiles([{ file: junk, kind: 'outfit' }], { writeBack: false });
    assert.equal(r.kept.length, 0, '1x1 占位图绝不能被当成合规服装图放行');
    assert.equal(r.dropped.length, 1);
    assert.equal(r.dropped[0].file, '女仆装.png');
    assert.equal(r.dropped[0].dims, '1x1');
    assert.match(r.dropped[0].reason, /小于 16x16|占位|损坏/, '必须给出可诊断原因，实际：' + r.dropped[0].reason);
    assert.equal(fs.existsSync(path.join(dir, '女仆装.up.png')), false, '不该为 1x1 生成放大副本');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('闸门：文件不存在 / 读不出尺寸 都剔除并给原因，不抛异常', async () => {
  const dir = tmp('whale-gate-missing-');
  try {
    const broken = path.join(dir, 'broken.png');
    fs.writeFileSync(broken, Buffer.from([0x89, 0x50, 0x4e, 0x47]));   // 只有 magic bytes
    const r = await imagegen.gateRefFiles([
      { file: path.join(dir, 'nope.png'), kind: 'outfit' },
      { file: broken, kind: 'scene' },
    ], { writeBack: false });
    assert.equal(r.kept.length, 0);
    assert.equal(r.dropped.length, 2);
    assert.match(r.dropped[0].reason, /不存在/);
    assert.match(r.dropped[1].reason, /读不出图片尺寸/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('闸门：allowUpscale=false 时不合规图直接剔除，不走放大', async () => {
  const dir = tmp('whale-gate-noupscale-');
  try {
    const bad = path.join(dir, 'x.png');
    fs.writeFileSync(bad, makePng(400, 300));
    const r = await imagegen.gateRefFiles([{ file: bad, kind: 'outfit' }], { allowUpscale: false, writeBack: false });
    assert.equal(r.kept.length, 0);
    assert.equal(r.dropped.length, 1);
    assert.match(r.dropped[0].reason, /384/);
    assert.equal(fs.existsSync(path.join(dir, 'x.up.png')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('错误人话化：分辨率报错翻成中文，且能读出要求值与实际值', () => {
  const raw = '图生图失败：Error validating image resolution: {"name": "InvalidParameter", '
    + '"code": 400, "message": "image ... resolution must be at least 384x384, got 400x300", '
    + '"internal_name": "InvalidParameter"}';
  const zh = imagegen.friendlyImageError(raw, { provider: 'dashscope' });
  assert.match(zh, /通义万相/, '要点明是哪家的图服务');
  assert.match(zh, /像素太小|分辨率/, '要让人看懂是图太小');
  assert.match(zh, /384x384/, '要带上接口要求的尺寸');
  assert.match(zh, /400x300/, '要带上这张图的实际尺寸');
  assert.match(zh, /原文/, '必须保留原文入口');
  // 不能整句照搬英文开头
  assert.ok(!/^Error validating image resolution/.test(zh), '不能把英文原句当成人话抛给用户');

  // 不是分辨率错误时不能误判成分辨率问题（过度归因检查）
  const key = imagegen.friendlyImageError('Invalid API-key provided.', { provider: 'dashscope' });
  assert.ok(!/像素太小/.test(key), 'Key 错不能被说成图太小');
});

test('错误人话化：万相 pollTask 的英文失败信息会被翻译，rawError 保留原文', () => {
  // pollTask 拼出来的是 `图生图失败：<上游原文>`，friendlyImageError 收到的是整串
  const pollMsg = '图生图失败：Error validating image resolution: resolution must be at least 384x384, got 400x300';
  const zh = imagegen.friendlyImageError(pollMsg, { provider: 'dashscope' });
  assert.match(zh, /像素太小|分辨率/);
  assert.match(zh, /384x384/);
  // 原文必须能在返回串里找到（friendlyImageError 会把原文附在「原文：」后）
  assert.match(zh, /Error validating image resolution|resolution must be at least/, '原始英文不能被吞掉');
});
