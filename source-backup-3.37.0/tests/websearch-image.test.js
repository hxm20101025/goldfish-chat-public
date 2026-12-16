'use strict';

/**
 * 图片检索的纯函数部分：解析 + 认格式。
 *
 * 联网下载不在这里测（那要靠网络，测试得能离线跑）。
 * 这里盯的是两个真踩过的坑：
 *   1. Bing 的 HTML 里引号是 &quot; 实体，直接 /"murl":"…"/ 一条都匹配不到；
 *   2. Content-Type 不可信，必须看字节头。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const ws = require('../src/websearch');

test('parseBingImages：&quot; 实体必须先还原，否则一条都抠不出来', () => {
  // Bing 图片页真实形态：属性里的引号被转义成了 &quot;
  const html =
    '<a class="iusc" m="{&quot;murl&quot;:&quot;https://pic1.example.com/a.jpg&quot;,&quot;turl&quot;:&quot;https://t.example.com/t.jpg&quot;}"></a>' +
    '<a class="iusc" m="{&quot;murl&quot;:&quot;https://pic2.example.com/b.png&quot;}"></a>';
  const got = ws.parseBingImages(html);
  assert.deepEqual(got, ['https://pic1.example.com/a.jpg', 'https://pic2.example.com/b.png']);
});

test('parseBingImages：没转义的原始 JSON 也要认', () => {
  const html = '<a m="{"murl":"https://cdn.example.com/x.jpeg"}"></a>';
  assert.deepEqual(ws.parseBingImages(html), ['https://cdn.example.com/x.jpeg']);
});

test('parseBingImages：同一个链接只留一次', () => {
  const html =
    '<i m="{"murl":"https://a.example.com/same.jpg"}"></i>' +
    '<i m="{"murl":"https://a.example.com/same.jpg"}"></i>' +
    '<i m="{"murl":"https://a.example.com/other.jpg"}"></i>';
  assert.deepEqual(ws.parseBingImages(html), [
    'https://a.example.com/same.jpg',
    'https://a.example.com/other.jpg',
  ]);
});

test('parseBingImages：不是 http(s) 的（比如 base64 内嵌图）跳过', () => {
  const html = '<i m="{"murl":"data:image/png;base64,AAAA"}"></i><i m="{"murl":"https://ok.example.com/1.jpg"}"></i>';
  assert.deepEqual(ws.parseBingImages(html), ['https://ok.example.com/1.jpg']);
});

test('parseBingImages：空串 / 乱七八糟的输入返回空数组，不抛', () => {
  assert.deepEqual(ws.parseBingImages(''), []);
  assert.deepEqual(ws.parseBingImages(null), []);
  assert.deepEqual(ws.parseBingImages('随便一段没有图的 HTML'), []);
});

test('sniffImage：认得出 jpg / png / gif / webp / bmp', () => {
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(ws.sniffImage(jpg), 'jpg');

  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
  assert.equal(ws.sniffImage(png), 'png');

  const gif = Buffer.concat([Buffer.from('GIF89a', 'binary'), Buffer.alloc(8)]);
  assert.equal(ws.sniffImage(gif), 'gif');

  const webp = Buffer.concat([Buffer.from('RIFF', 'binary'), Buffer.alloc(4), Buffer.from('WEBP', 'binary'), Buffer.alloc(4)]);
  assert.equal(ws.sniffImage(webp), 'webp');

  const bmp = Buffer.concat([Buffer.from('BM', 'binary'), Buffer.alloc(12)]);
  assert.equal(ws.sniffImage(bmp), 'bmp');
});

test('sniffImage：HTML 错误页、太短的字节都不算图片', () => {
  // 这是最实际的场景：下载了一张 404 的网页回来
  assert.equal(ws.sniffImage(Buffer.from('<html><body>404</body></html>')), '');
  assert.equal(ws.sniffImage(Buffer.from([0xff, 0xd8])), '');
  assert.equal(ws.sniffImage(null), '');
  assert.equal(ws.sniffImage(Buffer.alloc(0)), '');
});

test('imageSearch：关键词为空时直接返回空，不发请求', async () => {
  assert.deepEqual(await ws.imageSearch(''), []);
  assert.deepEqual(await ws.imageSearch('   '), []);
  assert.deepEqual(await ws.imageSearch(null), []);
});

test('导出的接口齐全（桥接和网页都靠这几个名字）', () => {
  for (const k of ['search', 'searchText', 'parseBing', 'hotNews', 'hotNewsText',
                   'imageSearch', 'parseBingImages', 'downloadImage', 'fetchOneImage', 'sniffImage']) {
    assert.equal(typeof ws[k], 'function', `少导出了 ${k}`);
  }
});
