'use strict';

/**
 * 2026-11-29：用户报「图片生成的不像」。
 * 根因：参考照的自动视觉描述（「长长的蓝色头发 / 深蓝色女仆裙 / 黑色高跟鞋」）
 * 被人设锚点「蓝紫色渐变长卷发 / 鲸鳍耳 / 鲸尾 / 深蓝玛丽珍鞋」原样拼进身份提示词，
 * 两个互相矛盾的身份锚点并存 → 出图左右摇摆、不像本人。
 * 修法：normalizeRefLook 把冲突说法剔除，只保留不冲突的五官/年纪线索。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const imagegen = require('../src/imagegen');
const personaRefs = require('../src/personaRefs');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

test('normalizeRefLook：把冲突的发色/服装/鞋剔除，保留五官线索', () => {
  const out = imagegen.normalizeRefLook('现在：这个角色是一位年轻女性，拥有长长的蓝色头发和明亮的蓝绿色眼睛。她的皮肤白皙，身材纤细而优雅。她穿着一件深蓝色的女仆裙，裙子上有白色的蕾丝装饰，脚上穿着黑色的高跟鞋。');
  assert.match(out, /蓝绿色眼睛/, '不冲突的眼睛线索要留');
  assert.match(out, /皮肤白皙/, '不冲突的五官线索要留');
  assert.doesNotMatch(out, /蓝色头发|女仆裙|高跟鞋|蕾丝/, '冲突的头发/服装/鞋必须剔除');
});

test('normalizeRefLook：整句冲突的服装句直接丢掉', () => {
  assert.equal(imagegen.normalizeRefLook('深蓝色的女仆裙，白色的蕾丝装饰'), '');
  assert.equal(imagegen.normalizeRefLook('黑色的高跟鞋'), '');
});

test('normalizeRefLook：同一线索去重，不重复喂给模型', () => {
  const out = imagegen.normalizeRefLook('明亮的蓝绿色眼睛，长长的蓝色头发，蓝绿色的眼睛');
  assert.equal((out.match(/蓝绿色眼睛/g) || []).length, 1, '眼睛线索只出现一次');
});

test('真实 refs.json：归一后不再与人设锚点冲突', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-refnorm-'));
  const cfg = { paths: { dataDir: root } };
  personaRefs.setDesc(cfg, 'adult', '年轻女性，长长的蓝色头发，深蓝色女仆裙，黑高跟鞋，蓝绿色眼睛，皮肤白皙');
  const normalized = imagegen.normalizeRefLook(personaRefs.appearanceOf(cfg));
  assert.doesNotMatch(normalized, /蓝色头发|女仆裙|高跟鞋/);
  assert.match(normalized, /蓝绿色眼睛|皮肤白皙/);
  fs.rmSync(root, { recursive: true, force: true });
});
