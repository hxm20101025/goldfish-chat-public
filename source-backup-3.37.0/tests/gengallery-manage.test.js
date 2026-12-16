'use strict';

/**
 * 生成图档案库的「删 / 改名 / 导出」能力（2026-11-22 检查报告 P1-02）。
 *
 * 背景：以前 genGallery 只导出 record/list/pick/noteSent/recentNames/loadIndex，
 * 调教页生成的图「全部永久保留」，用户清不掉误生成的图。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const genGallery = require('../src/genGallery');

/** 造一个临时 data 目录 + 一张假图，返回 { config, dir, file } */
function tempGallery() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-gal-'));
  const config = { paths: { dataDir: path.join(root, 'data') } };
  const dir = genGallery.galleryDir(config);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'gen_test.png');
  fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  return { root, config, dir, file };
}

test('删掉一张生成图：文件没了，索引条目也没了', () => {
  const { root, config, file } = tempGallery();
  const rec = genGallery.record(config, { file, scene: '海边回头笑' });
  assert.equal(rec.ok, true);
  assert.equal(genGallery.list(config).length, 1);

  const out = genGallery.remove(config, rec.name);
  assert.equal(out.ok, true, out.error || '');
  assert.equal(fs.existsSync(file), false, '文件要真删掉');
  assert.equal(genGallery.list(config).length, 0, '索引条目要一起清理');
  fs.rmSync(root, { recursive: true, force: true });
});

test('删不认识的 / 非法文件名要拒绝，不能动到目录外的东西', () => {
  const { root, config } = tempGallery();
  assert.equal(genGallery.remove(config, '').ok, false);
  assert.equal(genGallery.remove(config, '../secret.png').ok, false, '不能跳出档案库');
  assert.equal(genGallery.remove(config, 'C:\\Windows\\a.png').ok, false);
  assert.equal(genGallery.remove(config, 'notanimage.txt').ok, false, '只认图片扩展名');
  fs.rmSync(root, { recursive: true, force: true });
});

test('删一个已经不在磁盘上的图：索引也要能清掉（不算失败）', () => {
  const { root, config, file } = tempGallery();
  const rec = genGallery.record(config, { file, scene: 'x' });
  fs.unlinkSync(file);   // 文件先没了，索引还留着
  const out = genGallery.remove(config, rec.name);
  assert.equal(out.ok, true);
  assert.equal(genGallery.list(config).length, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('改名：文件和索引一起改，旧名字失效', () => {
  const { root, config, dir } = tempGallery();
  const rec = genGallery.record(config, { file: path.join(dir, 'gen_test.png'), scene: '院子里吃西瓜' });
  const out = genGallery.rename(config, rec.name, '西瓜');
  assert.equal(out.ok, true, out.error || '');
  assert.equal(out.name, '西瓜.png', '没给扩展名就沿用原来的');
  assert.equal(fs.existsSync(path.join(dir, '西瓜.png')), true);
  assert.equal(fs.existsSync(path.join(dir, rec.name)), false);
  const items = genGallery.list(config);
  assert.equal(items.length, 1);
  assert.equal(items[0].name, '西瓜.png');
  fs.rmSync(root, { recursive: true, force: true });
});

test('改名遇到重名不覆盖（删错图没法撤销）', () => {
  const { root, config, dir } = tempGallery();
  const a = genGallery.record(config, { file: path.join(dir, 'gen_test.png'), scene: 'a' });
  fs.writeFileSync(path.join(dir, 'other.png'), Buffer.from([1]));
  const b = genGallery.record(config, { file: path.join(dir, 'other.png'), scene: 'b' });
  assert.equal(b.ok, true);
  const out = genGallery.rename(config, a.name, 'other.png');
  assert.equal(out.ok, false, '重名必须报错，不能悄悄覆盖');
  assert.equal(fs.existsSync(path.join(dir, 'other.png')), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('改名到非法目标被拒', () => {
  const { root, config, file } = tempGallery();
  const rec = genGallery.record(config, { file, scene: 'x' });
  assert.equal(genGallery.rename(config, rec.name, '../逃出去.png').ok, false);
  assert.equal(genGallery.rename(config, rec.name, '   ').ok, false);
  assert.equal(fs.existsSync(file), true, '失败了不能把原图弄丢');
  fs.rmSync(root, { recursive: true, force: true });
});

test('safeBaseName：只放行纯文件名 + 图片扩展名', () => {
  assert.equal(genGallery.safeBaseName('a.png'), 'a.png');
  assert.equal(genGallery.safeBaseName('a.PNG'), 'a.PNG');
  // 破坏性操作：带路径的一律拒绝（而不是悄悄取 basename 去删同名的另一个文件）
  assert.equal(genGallery.safeBaseName('dir/a.png'), '');
  assert.equal(genGallery.safeBaseName('..\\a.png'), '');
  assert.equal(genGallery.safeBaseName('a.txt'), '');
  assert.equal(genGallery.safeBaseName(''), '');
  assert.equal(genGallery.safeBaseName(null), '');
  assert.equal(genGallery.safeBaseName('..'), '');
});
