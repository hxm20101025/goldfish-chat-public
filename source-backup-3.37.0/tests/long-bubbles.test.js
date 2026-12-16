/**
 * 长文本拆成多条气泡 / 拆不开改发语音。
 *
 * 用户 2026-11-19 的原话：
 *   「长文本分开发送，比如说（这件事情真好笑啊，我笑得连气都喘不上来，说你每天都这样子干什么）
 *     分三段发送（实在不行长文本直接合成发语音就可以了）」
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const persona = require('../src/persona');
const { DEFAULT_CONFIG } = require('../src/config');

const LONG = '这件事情真好笑啊，我笑得连气都喘不上来，说你每天都这样子干什么';

test('拆长文本：三个逗号分句就拆成三条', () => {
  const out = persona.splitLongBubbles(LONG, { maxChars: 20, maxBubbles: 2 });
  assert.equal(out.length, 3, '用户要的就是三段');
  assert.equal(out[0], '这件事情真好笑啊');
  assert.equal(out[1], '我笑得连气都喘不上来');
  assert.equal(out[2], '说你每天都这样子干什么');
});

test('拆长文本：每条不带标点', () => {
  const out = persona.splitLongBubbles(LONG, { maxChars: 20 });
  for (const line of out) {
    assert.doesNotMatch(line, /^[，,。.！!？?；;、~～…]/, '开头不能有标点');
    assert.doesNotMatch(line, /[，,、；;~～…]$/, '结尾不能留标点');
  }
});

test('拆长文本：分号/句号/问叹号/换行也能断句', () => {
  const out = persona.splitLongBubbles('甲甲甲；乙乙乙。丙丙丙？丁丁丁！戊戊戊\n己己己', { maxChars: 6 });
  assert.ok(out && out.length >= 3, '这么多断点应该拆得开，实际 ' + JSON.stringify(out));
  const joined = out.join('|');
  for (const piece of ['甲甲甲', '乙乙乙', '丙丙丙', '丁丁丁', '戊戊戊', '己己己']) {
    assert.ok(joined.includes(piece), '内容不能丢：' + piece + '，实际 ' + JSON.stringify(out));
  }
});

test('拆长文本：太短的碎片并回上一条，不单独成泡', () => {
  const out = persona.splitLongBubbles('今天真的好累好累啊，嗯，对了明天记得早点起', { maxChars: 12 });
  assert.ok(out && out.length >= 2, '要拆开，实际 ' + JSON.stringify(out));
  for (const line of out) {
    assert.ok(line.length >= 2, '不能出现「嗯」这种一个字的气泡：' + JSON.stringify(out));
  }
});

test('拆长文本：切出来的一段本身就超长 → 不算拆开，返回 null（走语音）', () => {
  // 模型甩出一整段没标点的流水账时，按标点只能切一段，硬塞进气泡等于没拆
  const out = persona.splitLongBubbles('我昨天啊早上十点到下午两点才磨磨蹭蹭爬起来吃饭然后一直看手机', { maxChars: 10 });
  assert.equal(out, null, '单段超长不该假装拆过');
  assert.equal(persona.needsVoiceFallback('我昨天啊早上十点到下午两点才磨磨蹭蹭爬起来吃饭然后一直看手机', { maxChars: 10 }), true);
});

test('拆长文本：短消息不拆，返回 null', () => {
  assert.equal(persona.splitLongBubbles('在吗', { maxChars: 40 }), null, '本来就够短');
  assert.equal(persona.splitLongBubbles('', { maxChars: 40 }), null, '空串');
});

test('拆长文本：没有标点的长句拆不开，返回 null（交给语音兜底）', () => {
  const noPunct = '这件事情真好笑啊我笑得连气都喘不上来说你每天都这样子干什么啊哈哈';
  assert.equal(persona.splitLongBubbles(noPunct, { maxChars: 10 }), null);
  assert.equal(persona.needsVoiceFallback(noPunct, { maxChars: 10 }), true, '应该提示改用语音');
});

test('拆长文本：能拆的时候不需要语音兜底', () => {
  assert.equal(persona.needsVoiceFallback(LONG, { maxChars: 20 }), false);
  assert.equal(persona.needsVoiceFallback('在吗', { maxChars: 20 }), false, '短消息更不需要');
  assert.equal(persona.needsVoiceFallback('', { maxChars: 20 }), false, '空串');
});

test('拆长文本：条数上限 cap 要能限制住，但不能丢内容', () => {
  const raw = '一二三四五，六七八九十，甲乙丙丁戊，己庚辛壬癸';
  const out = persona.splitLongBubbles(raw, { maxChars: 14, cap: 3 });
  assert.ok(out && out.length <= 3, '不能超过 cap，实际 ' + JSON.stringify(out));
  const joined = out.join('，');
  for (const piece of ['一二三四五', '六七八九十', '甲乙丙丁戊', '己庚辛壬癸']) {
    assert.ok(joined.includes(piece), '合并时不能把内容丢了：' + piece);
  }
});

test('拆长文本：cap 比 maxBubbles 大时才真的多拆几条', () => {
  const two = persona.splitLongBubbles(LONG, { maxChars: 20, maxBubbles: 2, cap: 2 });
  const five = persona.splitLongBubbles(LONG, { maxChars: 20, maxBubbles: 2, cap: 5 });
  assert.ok(five.length >= two.length, 'cap 放宽应该能拆更多');
  assert.equal(five.length, 3);
});

test('配置项：三个新开关都有默认值', () => {
  assert.equal(DEFAULT_CONFIG.chat.longTextSplit, true, '长文本拆分默认开');
  assert.equal(DEFAULT_CONFIG.chat.longBubbleCap, 5, '默认最多 5 条');
  assert.equal(DEFAULT_CONFIG.chat.longVoiceFallback, true, '默认允许语音兜底');
});
