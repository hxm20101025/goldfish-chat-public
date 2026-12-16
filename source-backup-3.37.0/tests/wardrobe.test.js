'use strict';
/**
 * 2026-12-11「她常穿的衣服」回归测试：
 *   ① Wardrobe 模块真读写（上传/别名/当前穿搭/匹配/删除）
 *   ② extractCommand 认出衣服命令，且不误伤正常聊天
 *   ③ 生图链路把衣服描述带进 prompt（多图 + 单图 + 纯文生图）
 *   ④ 身份锚点不被换衣服弄丢（鲸鳍耳/鲸尾/头饰必须保留）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const w = require('../src/personaWardrobe');
const imagegen = require('../src/imagegen');
const { extractCommand } = require('../src/bot');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAF/gL+PE0XdwAAAABJRU5ErkJggg==';

function tmpCfg() {
  return { paths: { dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wardrobe-test-')) } };
}

// ── ① 模块读写 ──────────────────────────────────────────────────────────────
test('上传两套 + 别名 + 当前穿搭 + 匹配 + 删除', () => {
  const cfg = tmpCfg();
  assert.equal(w.save(cfg, { name: '蓝色毛衣', dataUrl: PNG, tags: ['毛衣', '针织'] }).ok, true);
  assert.equal(w.save(cfg, { name: '女仆装', dataUrl: PNG, tags: ['女仆'] }).ok, true);
  assert.equal(w.list(cfg).items.length, 2);
  assert.equal(w.matchIn('穿那件毛衣', w.existing(cfg)).name, '蓝色毛衣');
  assert.equal(w.matchIn('穿蓝色毛衣画一张', w.existing(cfg)).name, '蓝色毛衣');
  assert.equal(w.setCurrent(cfg, '蓝色毛衣').ok, true);
  assert.equal(w.list(cfg).current, '蓝色毛衣');
  assert.equal(w.fileOf(cfg, '蓝色毛衣') !== '', true);
  assert.equal(w.remove(cfg, '女仆装').ok, true);
  assert.equal(w.list(cfg).items.length, 1);
  // 删掉当前穿的那套会清掉 current
  w.setCurrent(cfg, '蓝色毛衣');
  w.remove(cfg, '蓝色毛衣');
  assert.equal(w.list(cfg).current, '');
});

test('同名再传一次是换图不是新增', () => {
  const cfg = tmpCfg();
  w.save(cfg, { name: '外套', dataUrl: PNG });
  w.save(cfg, { name: '外套', dataUrl: PNG });
  assert.equal(w.list(cfg).items.length, 1);
});

test('非图片数据被拒', () => {
  const cfg = tmpCfg();
  assert.equal(w.save(cfg, { name: '坏图', dataUrl: 'data:text/plain;base64,SGVsbG8=' }).ok, false);
});

// ── ② 命令识别 ──────────────────────────────────────────────────────────────
test('衣服命令识别 + 不误伤正常聊天', () => {
  const cases = [
    ['看看衣服', 'wardrobe'],
    ['衣柜', 'wardrobe'],
    ['今天穿蓝色毛衣', 'wear'],
    ['穿上女仆装', 'wear'],
    ['换上那件外套', 'wear'],
  ];
  for (const [text, type] of cases) {
    assert.equal((extractCommand(text) || {}).type, type, text);
  }
  const d = extractCommand('穿毛衣画一张你在海边');
  assert.equal(d.type, 'draw');
  assert.equal(d.outfitHint, '毛衣');
  assert.equal(d.arg, '你在海边');
  // 这些是正常聊天，不能被当成衣服命令
  for (const text of ['我画完了', '衣服好看吗', '我今天穿了毛衣']) {
    assert.equal(extractCommand(text), null, text);
  }
});

// 2026-12-12 挑刺补的边界：真机实测踩到过，全部钉死
test('衣服命令的口语变体 + 画图边界（2026-12-12 挑刺）', () => {
  // 「衣柜里有什么 / 她有哪些衣服」也是列衣柜，不能掉进普通聊天
  for (const text of ['衣柜里有什么', '她有哪些衣服', '她有什么衣服', '列出衣服']) {
    assert.equal((extractCommand(text) || {}).type, 'wardrobe', text);
  }
  // 「穿XX拍一张」没给画面也必须算画图，不能只换衣服（真机踩到：「只收到好，今天穿…」）
  for (const text of ['穿女仆装拍一张', '穿女仆装来一张']) {
    const c = extractCommand(text);
    assert.equal(c.type, 'draw', text);
    assert.equal(c.outfitHint, '女仆装', text);
  }
  // 「穿上女仆装」不能被拆成「穿」+「上女仆装」
  assert.equal(extractCommand('穿上女仆装').arg, '女仆装');
  // 带「朋友圈/动态」的是发朋友圈，不是换衣服、也不是画图
  for (const text of ['穿女仆装发朋友圈', '穿这个发朋友圈']) {
    assert.equal(extractCommand(text), null, text);
  }
  // 买菜式闲聊不能误伤
  for (const text of ['这件衣服多少钱', '我想买衣服', '衣服洗了吗']) {
    assert.equal(extractCommand(text), null, text);
  }
});

// ── ③ 生图提示词带衣服 ──────────────────────────────────────────────────────
const SCHED = { text: '在书房赶稿', busy: true, hour: 15, minute: 20 };
const OUTFIT = '蓝色毛衣（奶蓝色粗针织圆领毛衣，袖口微卷）';

test('多参考图（人物+场景+衣服）：提示词点明衣服图，且不再照人物图那套女仆装画', () => {
  const p = imagegen.buildI2IPrompt(
    '动画截图般的一幕：她在厨房做饭', 'adult', SCHED, false, 'subject', [], false,
    '', 'person', false, ['person', 'scene', 'outfit'], OUTFIT,
  );
  assert.match(p, /第3张是她今天穿的这套衣服参考图/);
  assert.match(p, /蓝色毛衣/);
  assert.match(p, /不要再画人物参考图里那套女仆连衣裙/);
  // 身份锚点必须保留
  assert.match(p, /鲸鳍耳朵|鲸鱼尾/);
  assert.match(p, /白色蕾丝女仆头饰/);
});

test('单人物参考图 + 衣服：也能把衣服带进去', () => {
  const p = imagegen.buildI2IPrompt(
    '动画截图般的一幕：她在窗边', 'adult', SCHED, true, 'selfie', [], false,
    '', 'person', false, ['person'], OUTFIT,
  );
  assert.match(p, /蓝色毛衣/);
  assert.match(p, /不要再画人物参考图里那套女仆连衣裙/);
});

test('纯文生图 prompt 也穿这件衣服', () => {
  const p = imagegen.buildPortraitPrompt({
    scene: '她在海边回头笑', stage: 'adult', appearance: '', scheduleNow: SCHED, outfit: OUTFIT,
  });
  assert.match(p, /今天穿的衣服/);
  assert.match(p, /蓝色毛衣/);
  assert.match(p, /不要再画默认的女仆连衣裙/);
});

test('不传衣服时保持旧行为（照人物参考图那套衣服）', () => {
  const p = imagegen.buildI2IPrompt(
    '动画截图般的一幕：她在厨房', 'adult', SCHED, false, 'subject', [], false,
    '', 'person', false, ['person', 'scene'], '',
  );
  assert.match(p, /服装的款式.*照着人物参考图画/);
  assert.doesNotMatch(p, /蓝色毛衣/);
});
