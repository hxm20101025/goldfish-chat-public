'use strict';

/**
 * 账号 / 人格独立的的表情包库。
 *
 * 要义：
 *   1. 每个账号可以有自己独立的表情包库（data/accounts/<id>/stickers/），
 *      默认账号继续用全局 data/stickers（向下兼容，不动老数据）。
 *   2. 账号独立库不存在或为空时，回退到全局库，不影响老账号使用。
 *   3. libraryDir 优先 config.sticker.dir，其次账号目录，最后全局库。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { libraryDir, isUsableLibrary, StickerLibrary } = require('../src/stickers');
const { stateFileFor } = require('../src/stickerPolicy');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sticker-acct-'));
}

function touchImage(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), Buffer.from('GIF89a'));
}

test('isUsableLibrary：有图才算可用，空目录 / 不存在都不算', () => {
  const root = makeTmpDir();

  // 不存在 → false
  assert.equal(isUsableLibrary(path.join(root, 'nope')), false);

  // 空目录 → false
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty, { recursive: true });
  assert.equal(isUsableLibrary(empty), false);

  // 有图片文件 → true
  const withImg = path.join(root, 'withimg');
  touchImage(withImg, '开心_01.gif');
  assert.equal(isUsableLibrary(withImg), true);

  // 有子目录（目录式标签）→ true
  const withSub = path.join(root, 'withsub');
  fs.mkdirSync(path.join(withSub, '开心'), { recursive: true });
  assert.equal(isUsableLibrary(withSub), true);
});

test('libraryDir：优先级 = 自定义 dir > 账号目录 > 全局；账号目录为空回退全局', () => {
  const global = path.join(__dirname, '..', 'data', 'stickers');
  const root = makeTmpDir();

  // 1) 自定义 dir 最优先
  assert.equal(libraryDir({ sticker: { dir: root } }), path.resolve(root));

  // 2) 账号目录不存在 → 回退全局
  assert.equal(
    libraryDir({ paths: { stickerDir: path.join(root, 'accounts', 'ghost', 'stickers') } }),
    global
  );

  // 3) 账号目录存在且有图 → 用账号目录
  const acct = path.join(root, 'accounts', 'acc1', 'stickers');
  touchImage(acct, '抱抱_01.gif');
  assert.equal(libraryDir({ paths: { stickerDir: acct } }), acct);

  // 4) 空账号目录 → 回退全局
  const emptyAcct = path.join(root, 'accounts', 'acc2', 'stickers');
  fs.mkdirSync(emptyAcct, { recursive: true });
  assert.equal(libraryDir({ paths: { stickerDir: emptyAcct } }), global);
});

test('独立库实例：不同账号各扫各的素材，互不串', () => {
  const root = makeTmpDir();
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  touchImage(a, '信任50_好感40_对象朋友_状态闲聊_ds_开心_01.gif');
  touchImage(b, '信任80_好感70_对象恋人_状态撒娇_ds_抱抱_01.gif');
  fs.writeFileSync(path.join(a, 'tags.json'), JSON.stringify({ _说明: 'a', '信任50_好感40_对象朋友_状态闲聊_ds_开心_01.gif': ['开心'] }), 'utf8');
  fs.writeFileSync(path.join(b, 'tags.json'), JSON.stringify({ _说明: 'b', '信任80_好感70_对象恋人_状态撒娇_ds_抱抱_01.gif': ['抱抱'] }), 'utf8');

  const libA = new StickerLibrary({ dir: a });
  const libB = new StickerLibrary({ dir: b });

  assert.ok(libA.tags().includes('开心'));
  assert.ok(!libA.tags().includes('抱抱'), 'A 库不该看到 B 库的标签');
  assert.ok(libB.tags().includes('抱抱'));
  assert.ok(!libB.tags().includes('开心'), 'B 库不该看到 A 库的标签');
});

test('发送闸门状态（冷却/计数）也按账号独立：有 stickerStateDir 就存账号目录', () => {
  // 无 paths → 内存（不落盘）
  assert.equal(stateFileFor({}), '');
  // 只有 dataDir → 全局 data/sticker-state.json
  assert.equal(stateFileFor({ paths: { dataDir: 'D:/data' } }), path.join('D:/data', 'sticker-state.json'));
  // 有账号目录 → 存账号目录，冷却/计数分开算
  const acct = path.join('D:/data', 'accounts', 'acc1');
  assert.equal(stateFileFor({ paths: { dataDir: 'D:/data', stickerStateDir: acct } }), path.join(acct, 'sticker-state.json'));
});
