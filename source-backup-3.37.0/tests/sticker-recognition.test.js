'use strict';

/**
 * 「她知道刚才发出去的是哪张表情包」。
 *
 * 用户的原话：不要老是说「第几次发什么表情」，而要能从上下文里认出情绪。
 * 要做到这一点，历史里记的不能只有 `[表情包]`——得带上情绪标签、那张图的
 * 场景词，以及「这张图里就是她自己」这一条。这里锁死这套记号的口径。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const stickers = require(path.join(ROOT, 'src', 'stickers'));

test('普通表情包：带上情绪标签', () => {
  const out = stickers.attachmentLabel([{ type: 'sticker', tag: '开心' }]);
  assert.equal(out, '[表情包:开心]');
});

test('带场景词：`·` 后面是这张图的场景/状态', () => {
  const out = stickers.attachmentLabel([{
    type: 'sticker',
    tag: '开心',
    rel: { states: ['睡前私聊', '深夜私聊', '信任高'] },
  }]);
  // 最多两个，别把整条文件名规格都塞进历史
  assert.equal(out, '[表情包:开心·睡前私聊/深夜私聊]');
});

test('画的就是她自己 → 明说是她自己', () => {
  const out = stickers.attachmentLabel([{
    type: 'sticker',
    tag: '害羞',
    self: true,
    rel: { states: ['撒娇'] },
  }]);
  assert.equal(out, '[表情包:害羞·撒娇·这张是你自己]');
});

test('没有场景词就只有情绪 + 是不是她自己', () => {
  assert.equal(stickers.attachmentLabel([{ type: 'sticker', tag: '无语', self: true }]),
    '[表情包:无语·这张是你自己]');
});

test('没有标签时退回默认情绪，不留空', () => {
  const out = stickers.attachmentLabel([{ type: 'sticker' }]);
  assert.match(out, /^\[表情包:.+\]$/);
  assert.doesNotMatch(out, /表情包:·/);
});

test('一条消息里多个附件按顺序拼起来', () => {
  const out = stickers.attachmentLabel([
    { type: 'sticker', tag: '开心' },
    { type: 'sticker', tag: '得意', self: true },
  ]);
  assert.equal(out, '[表情包:开心] [表情包:得意·这张是你自己]');
});

test('语音条仍然记成 [语音:原文]', () => {
  assert.equal(stickers.attachmentLabel([{ type: 'voice', text: '晚安啦' }]), '[语音:晚安啦]');
});

test('空列表给空串（别返回 undefined 拼进历史）', () => {
  assert.equal(stickers.attachmentLabel([]), '');
  assert.equal(stickers.attachmentLabel(), '');
});

test('提示词里解释了这套记号的含义（不然模型会照抄格式）', () => {
  const block = stickers.promptBlock({ sticker: { enabled: true }, tts: { enabled: false } });
  assert.match(block, /\[表情包:开心·睡前私聊\]/, '要举一个带场景词的例子');
  assert.match(block, /`·` 后面是那张图的场景/, '要说明 `·` 后面是什么');
  assert.match(block, /这张是你自己/);
  assert.match(block, /不是让你照着打出来的格式/, '别让模型把记号当输出格式');
});

test('提示词里要求换着种类发，别一晚上都在开心', () => {
  const block = stickers.promptBlock({ sticker: { enabled: true }, tts: { enabled: false } });
  assert.match(block, /换着种类发/);
  assert.match(block, /连(着)?两条别都用同一个情绪|上一张是「开心」/);
});

test('提示词里禁止「你第几次发这个表情」那套说法', () => {
  const block = stickers.promptBlock({ sticker: { enabled: true }, tts: { enabled: false } });
  assert.match(block, /这是第几张/);
  assert.match(block, /猜|想 TA 这会儿是什么情绪/);
});

test('自定义人设不套鲸鱼立绘那句（那是鲸鲸专属）', () => {
  const whale = stickers.promptBlock({ sticker: { enabled: true }, tts: { enabled: false } });
  const custom = stickers.promptBlock({ sticker: { enabled: true }, tts: { enabled: false } }, null, { flavor: 'custom' });
  assert.match(whale, /蓝紫渐变长卷发/);
  assert.doesNotMatch(custom, /蓝紫渐变长卷发/, '别的角色不该被告知她长这样');
  assert.match(custom, /画的就是你这个角色/);
});
