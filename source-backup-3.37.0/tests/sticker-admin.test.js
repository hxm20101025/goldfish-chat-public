'use strict';
/**
 * 3.6.0：表情包素材库的写操作（添加 / 替换 / 改标签 / 删除）。
 * 覆盖 src/stickerStore.js 和 /api/stickers* 的 HTTP 接口。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { StickerStore, sniffImage } = require('../src/stickerStore');
const { startServer } = require('../server');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const GIF2 = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

function tmpDir(prefix = 'whale-stickers-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function newStore() {
  return new StickerStore({ dir: tmpDir() });
}

test('按文件头认图片：真图片能进，改后缀的文本进不来', () => {
  assert.equal(sniffImage(PNG), '.png');
  assert.equal(sniffImage(GIF), '.gif');
  assert.equal(sniffImage(Buffer.from('not an image at all')), '');
  assert.equal(sniffImage(Buffer.from('MZ\x90\x00fake exe content')), '');
});

test('添加表情：落盘 + 写 tags.json + list 里能查到', () => {
  const store = newStore();
  const out = store.add({ name: '开心_99.gif', buffer: GIF, tags: '开心, 得意' });
  assert.equal(out.ok, true);
  assert.equal(out.name, '开心_99.gif');
  assert.equal(out.replaced, false);
  assert.deepEqual(out.tags, ['开心', '得意']);
  assert.ok(fs.existsSync(path.join(store.dir, '开心_99.gif')));

  const manifest = JSON.parse(fs.readFileSync(path.join(store.dir, 'tags.json'), 'utf8'));
  assert.deepEqual(manifest['开心_99.gif'], ['开心', '得意']);

  const lib = store.list();
  const item = lib.items.find((it) => it.name === '开心_99.gif');
  assert.ok(item, 'list 里应该有刚加的表情');
  assert.deepEqual(item.tags, ['开心', '得意']);
  assert.ok(lib.tags.includes('开心') && lib.tags.includes('得意'));
  assert.match(item.url, /^\/api\/stickers\/file\?name=/);
});

test('没填标签时用文件名里的词；没名字时自动起一个不撞车的', () => {
  const store = newStore();
  const a = store.add({ name: '生气_07.gif', buffer: GIF });
  assert.deepEqual(a.tags, ['生气']);
  const b = store.add({ buffer: GIF, tags: '无语' });
  assert.match(b.name, /^无语_\d+\.gif$/);
  // 同名再添加要自动让开，不能覆盖
  const c = store.add({ name: '生气_07.gif', buffer: GIF });
  assert.notEqual(c.name, '生气_07.gif');
  assert.ok(fs.existsSync(path.join(store.dir, '生气_07.gif')));
  assert.ok(fs.existsSync(path.join(store.dir, c.name)));
});

test('替换：保持文件名和标签，只换内容', () => {
  const store = newStore();
  store.add({ name: '害羞.gif', buffer: GIF, tags: '害羞' });
  const before = fs.readFileSync(path.join(store.dir, '害羞.gif'));
  const out = store.add({ name: '害羞.gif', buffer: GIF2, replace: true, tags: '害羞' });
  assert.equal(out.replaced, true);
  assert.equal(out.name, '害羞.gif');
  const after = fs.readFileSync(path.join(store.dir, '害羞.gif'));
  assert.ok(before.length !== after.length || !before.equals(after));
  assert.equal(sniffImage(after), '.gif');
  assert.deepEqual(store.list().items.find((i) => i.name === '害羞.gif').tags, ['害羞']);
});

test('替换不存在的图会报错，格式不匹配也会报错', () => {
  const store = newStore();
  assert.throws(() => store.add({ name: '没有这张.gif', buffer: GIF, replace: true }), /不存在/);
  store.add({ name: '开心.gif', buffer: GIF, tags: '开心' });
  assert.throws(() => store.add({ name: '开心.gif', buffer: PNG, replace: true }), /格式/);
});

test('改标签：写进 tags.json，留空则退回文件名', () => {
  const store = newStore();
  store.add({ name: '开心_01.gif', buffer: GIF, tags: '开心' });
  store.setTags('开心_01.gif', ['快乐', '得意']);
  let item = store.list().items.find((i) => i.name === '开心_01.gif');
  assert.deepEqual(item.tags, ['快乐', '得意']);
  store.setTags('开心_01.gif', '');
  item = store.list().items.find((i) => i.name === '开心_01.gif');
  assert.deepEqual(item.tags, ['开心'], '没有清单时按文件名回到「开心」');
});

test('删除：文件没了、清单里的标签也清掉，子目录空了会一起删', () => {
  const store = newStore();
  store.add({ name: '开心/01.png', buffer: PNG, tags: '开心' });
  assert.ok(fs.existsSync(path.join(store.dir, '开心', '01.png')));
  store.remove('开心/01.png');
  assert.ok(!fs.existsSync(path.join(store.dir, '开心', '01.png')));
  assert.ok(!fs.existsSync(path.join(store.dir, '开心')));
  assert.equal(store.list().items.length, 0);
});

test('安全：挡住路径穿越、非图片、超大文件、乱七八糟的扩展名', () => {
  const store = newStore();
  assert.throws(() => store.add({ name: '../evil.gif', buffer: GIF }), /不合法/);
  assert.throws(() => store.add({ name: 'a/b/c.gif', buffer: GIF }), /不合法/);
  assert.throws(() => store.add({ name: 'evil.exe', buffer: Buffer.from('MZ fake') }), /不是图片/);
  assert.throws(() => store.add({ name: 'evil.gif', buffer: Buffer.from('MZ fake') }), /不是图片/);
  assert.throws(() => store.read('..\\..\\config.json'), /不合法/);
  const huge = Buffer.concat([PNG, Buffer.alloc(9 * 1024 * 1024)]);
  assert.throws(() => store.add({ name: 'huge.png', buffer: huge }), /太大/);
  // 名字乱写但内容是真图：落盘时按真实格式来，不会写出 .exe
  const out = store.add({ name: 'evil.exe', buffer: GIF });
  assert.equal(path.extname(out.name), '.gif');
  assert.ok(!fs.existsSync(path.join(store.dir, 'evil.exe')));
});

test('HTTP：添加 → 列表 → 预览 → 改标签 → 替换 → 删除', async () => {
  const stickerDir = tmpDir('whale-sticker-api-');
  const root = tmpDir('whale-srv-sticker-');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    server: { port: 0, openBrowser: false },
    sticker: { dir: stickerDir },
    persona: { master: { names: ['Master'], wxids: ['wxid_test_master'] } },
    admin: { spell: 'test-spell', minutes: 30 },
  }));
  const app = await startServer({ root, env: {}, port: 0, openBrowser: false });
  try {
    const addRes = await fetch(app.url + '/api/stickers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '测试_01.gif', data: 'data:image/gif;base64,' + GIF.toString('base64'), tags: '开心' }),
    });
    const added = await addRes.json();
    assert.equal(added.ok, true);
    assert.equal(added.name, '测试_01.gif');

    const list = await (await fetch(app.url + '/api/stickers')).json();
    assert.equal(list.ok, true);
    assert.ok(list.items.some((i) => i.name === '测试_01.gif'));
    assert.equal(list.dir, stickerDir);

    const file = await fetch(app.url + '/api/stickers/file?name=' + encodeURIComponent('测试_01.gif'));
    assert.equal(file.status, 200);
    assert.match(file.headers.get('content-type'), /image\/gif/);
    assert.ok((await file.arrayBuffer()).byteLength > 0);

    const tagRes = await fetch(app.url + '/api/stickers/tags', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '测试_01.gif', tags: '开心,得意' }),
    });
    const tagged = await tagRes.json();
    assert.deepEqual(tagged.tags, ['开心', '得意']);

    const repRes = await fetch(app.url + '/api/stickers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '测试_01.gif', data: GIF2.toString('base64'), replace: true }),
    });
    const replaced = await repRes.json();
    assert.equal(replaced.ok, true, replaced.error || '替换应该成功');
    assert.equal(replaced.replaced, true);

    const bad = await fetch(app.url + '/api/stickers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '坏图.gif', data: Buffer.from('not image').toString('base64') }),
    });
    assert.equal(bad.status, 400);

    const delRes = await fetch(app.url + '/api/stickers/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '测试_01.gif' }),
    });
    const deleted = await delRes.json();
    assert.equal(deleted.ok, true);
    assert.ok(!fs.existsSync(path.join(stickerDir, '测试_01.gif')));
  } finally {
    await app.close();
  }
});

