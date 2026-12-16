'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { extractUrls, parsePage, describeLink, formatForPrompt, kindOf } = require('../src/links');

test('从聊天文字里提取链接，去掉句末标点、去重、最多两个', () => {
  assert.deepEqual(extractUrls('看看这个 https://v.douyin.com/abc123/ 好笑'), ['https://v.douyin.com/abc123/']);
  assert.deepEqual(extractUrls('https://example.com/a?x=1，真的'), ['https://example.com/a?x=1']);
  assert.deepEqual(extractUrls('https://example.com/a 和 https://example.com/a'), ['https://example.com/a']);
  assert.equal(extractUrls('a https://x.com/1 b https://y.com/2 c https://z.com/3').length, 2);
  assert.deepEqual(extractUrls('没有链接只有文字'), []);
  assert.deepEqual(extractUrls('ftp://example.com/x'), []);
});

test('识别链接类型（短视频 / 文章 / 普通网页）', () => {
  assert.equal(kindOf('https://v.douyin.com/abc/'), 'video');
  assert.equal(kindOf('https://www.bilibili.com/video/BV1xx'), 'video');
  assert.equal(kindOf('https://mp.weixin.qq.com/s/abc'), 'article');
  assert.equal(kindOf('https://example.com/a'), 'web');
});

test('parsePage 能解析 og 标题、描述和正文段落', () => {
  const html = `<html><head><title>普通标题</title>
    <meta property="og:title" content="OG 标题" />
    <meta name="description" content="这是页面描述" />
    </head><body>
    <p>第一段正文内容超过十二个字符了</p>
    <p>第二段正文内容也超过十二个字符</p>
    </body></html>`;
  const info = parsePage(html, 'https://mp.weixin.qq.com/s/abc');
  assert.equal(info.title, 'OG 标题');
  assert.match(info.description, /这是页面描述/);
  assert.match(info.article, /第一段正文/);
});

test('describeLink 拒绝本机/内网地址（2026-11-25 SSRF 修复后的新契约）', async () => {
  // 2026-11-25 审计修复：src/links.js 新增 isPrivateHost()，网页里贴的链接
  // 不许用来探测内网服务（路由器、元数据接口、数据库），回环地址同样拦。
  // 这条测试原来是「能抓本地页面并返回标题描述」，跟新实现冲突；改成断言拦住，
  // 并且必须用 try/finally 关掉本地 server —— 以前断言一抛就把 server 漏在那，
  // 句柄不释放，整个 node --test 进程永远不退出（这就是 links.test.js 卡死的原因）。
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head><meta property="og:title" content="抖音视频标题"><meta property="og:description" content="视频文案在这里"></head></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const info = await describeLink(`http://127.0.0.1:${port}/v/123`);
    assert.equal(info.ok, false, '回环地址必须被拒，不能真去抓');
    assert.equal(info.error, 'private_addr');
    assert.match(formatForPrompt(info), /打不开/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('describeLink 对私网地址在发出请求前就返回（不发包、不卡住）', async () => {
  for (const u of ['http://10.0.0.1/x', 'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data/', 'http://localhost:8080/']) {
    const t0 = Date.now();
    const info = await describeLink(u, { timeoutMs: 3000 });
    assert.equal(info.ok, false, u + ' 应该被拒');
    assert.equal(info.error, 'private_addr', u + ' 应该报 private_addr');
    assert.ok(Date.now() - t0 < 500, u + ' 应该在本地立刻返回，不该等超时');
  }
});


test('链接打不开时返回可读结果，不抛异常', async () => {
  const info = await describeLink('http://127.0.0.1:1/nope', { timeoutMs: 1500 });
  assert.equal(info.ok, false);
  assert.ok(info.error);
  assert.match(formatForPrompt(info), /打不开/);
});

test('短视频平台的提示里会说明「只看到文案，没看画面」', () => {
  const text = formatForPrompt({ ok: true, url: 'https://v.douyin.com/x', kind: 'video', title: '猫猫', description: '一只猫' });
  assert.match(text, /没有真的看完视频/);
});
