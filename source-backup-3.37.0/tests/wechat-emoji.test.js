'use strict';

/**
 * 微信原生表情代码翻译。
 *
 * 用户诉求原话（2026-11-10）：「优化……理解力，主要问题在于无法及时跟上微信群的话题点」。
 * 真实日志里对方发 `[流泪][恐惧][恐惧]`，她回了「不要光发符，怎么了主人」——完全没看懂。
 * 微信把表情存成 `[流泪]` 这种代码，模型不认，翻译成人话她才能接上情绪。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const wechatEmoji = require('../src/wechatEmoji');

test('纯表情代码 → 一句完整的人话描述', () => {
  const out = wechatEmoji.expand('[流泪][恐惧][恐惧]');
  assert.ok(out.includes('微信表情'), out);
  assert.ok(out.includes('哭'), out);
  // 重复的代码要合并，不能出现两遍"恐惧"
  assert.equal((out.match(/恐惧/g) || []).length, 1, out);
});

test('表情代码夹在文字里 → 就地翻译，不打断原句', () => {
  const out = wechatEmoji.expand('笑死我了[捂脸]');
  assert.ok(out.startsWith('笑死我了'), out);
  assert.ok(out.includes('微信表情'), out);
  assert.ok(out.includes('捂脸'), out);
});

test('连续同一个表情合并成一个', () => {
  const out = wechatEmoji.expand('[旺柴][旺柴]');
  assert.ok(out.includes('柴犬') || out.includes('狗头'), out);
  assert.equal((out.match(/旺柴|柴犬/g) || []).length, 1, out);
});

test('不认识的方括号不要误伤（编号、格式标签原样保留）', () => {
  assert.equal(wechatEmoji.expand('[1]'), '[1]');
  assert.equal(wechatEmoji.expand('见第[3]条'), '见第[3]条');
  assert.equal(wechatEmoji.expand(''), '');
});

test('没有表情代码的普通文本原样返回', () => {
  assert.equal(wechatEmoji.expand('今天打球吗'), '今天打球吗');
});

test('isOnlyEmojiCodes：整条只有表情时才判真', () => {
  assert.equal(wechatEmoji.isOnlyEmojiCodes('[流泪]'), true);
  assert.equal(wechatEmoji.isOnlyEmojiCodes('[流泪][强]'), true);
  assert.equal(wechatEmoji.isOnlyEmojiCodes(' [流泪] '), true);
  assert.equal(wechatEmoji.isOnlyEmojiCodes('[流泪] 我好难过'), false);
  assert.equal(wechatEmoji.isOnlyEmojiCodes('普通文字'), false);
  assert.equal(wechatEmoji.isOnlyEmojiCodes(''), false);
});

test('describeCode：单个代码有自己的说法', () => {
  assert.ok(String(wechatEmoji.describeCode('强')).length > 0);
  assert.equal(wechatEmoji.describeCode('绝对不存在的表情'), '');
});

test('常用表情都有中文说法（别让常见情绪变成空白）', () => {
  for (const code of ['流泪', '捂脸', '强', '旺柴', '裂开', '666', '破涕为笑']) {
    assert.ok(wechatEmoji.describeCode(code), `缺少映射：${code}`);
  }
});
