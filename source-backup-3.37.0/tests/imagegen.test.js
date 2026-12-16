'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const imagegen = require('../src/imagegen');

test('人设串固定：蓝紫渐变长卷发 / 鲸鳍耳 / 鲸尾 / 女仆头饰', () => {
  for (const token of imagegen.PERSONA_REQUIRED) {
    assert.ok(imagegen.CHARACTER.includes(token), `CHARACTER 必须包含 ${token}`);
  }
  assert.match(imagegen.CHARACTER, /蕾丝围裙/);
  assert.match(imagegen.PERSONA_FORBID, /不要画成深蓝直发/);
});

test('反向词里明确排除写实和 3D，免得画成真人', () => {
  assert.match(imagegen.NEGATIVE, /写实照片/);
  assert.match(imagegen.NEGATIVE, /3D渲染/);
  assert.match(imagegen.NEGATIVE, /文字/);
});

test('场景按正文心情换：下雨 → 撑伞', () => {
  const s = imagegen.sceneOf('下雨了，忘带伞', 'text');
  assert.match(s, /伞/);
});

test('场景按正文心情换：累 → 抱膝坐下', () => {
  const s = imagegen.sceneOf('今天真的好累', 'mood');
  assert.match(s, /抱膝|坐/);
});

test('场景按正文心情换：夜里 → 窗边灯火', () => {
  const s = imagegen.sceneOf('又熬到半夜', 'text');
  assert.match(s, /窗|灯火/);
});

test('没有明确心情时，life 给日常街道，mood 给侧脸', () => {
  assert.match(imagegen.sceneOf('随便写写', 'life'), /街道/);
  assert.match(imagegen.sceneOf('随便写写', 'mood'), /侧脸/);
});

test('空正文也能落到默认场景，不会报错', () => {
  const s = imagegen.sceneOf('', '');
  assert.ok(typeof s === 'string' && s.length > 0);
});

test('buildImagePrompt 一定带上人设和构图要求', () => {
  const p = imagegen.buildImagePrompt({ text: '下雨了', kind: 'text' });
  for (const token of imagegen.PERSONA_REQUIRED) assert.ok(p.includes(token), `prompt 必须包含 ${token}`);
  assert.match(p, /构图干净/);
  assert.match(p, /主体居中/);
});

test('buildImagePrompt 支持额外的画面补充', () => {
  const p = imagegen.buildImagePrompt({ text: '下雨了', kind: 'text', extra: '手里拿着书' });
  assert.match(p, /手里拿着书/);
});

test('没配 Key 时直接返回失败，不假装画成功', async () => {
  const r = await imagegen.generateImage({ apiKey: '', text: '你好' });
  assert.equal(r.ok, false);
  assert.match(r.error, /Key/);
});

/**
 * 2026-11-26 复查修复（R3 B21/B22）的回归测试。
 *
 * 背景：generateImage 里的 pollUrl 曾经引用还没声明的 const taskId ——
 * 暂时性死区让每一次纯文生图都在提交之前抛 ReferenceError，调用方 try/catch
 * 静默降级，朋友圈配图/网页换图全成了「没画出来」。而当时的测试只覆盖了
 * 「空 Key」这一条早退分支，P0 就这么漏过去了。
 *
 * 这里起一个本地 mock 端点，真的走一遍 提交 → 拿 task_id → 轮询 → 下载 → 落盘。
 */
test('有效 Key + mock 端点：提交 → 轮询 → 下载落盘整条链路走通（TDZ 回归）', async () => {
  const http = require('node:http');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  // 一张最小的合法 PNG（1x1），>3000 字节才不会被当成失败，所以重复填充
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(4000, 0x11),
  ]);
  const seen = { submit: 0, poll: 0 };
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') {
      seen.submit += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ output: { task_id: 'task-abc-123' } }));
    }
    if (req.url.startsWith('/api/v1/tasks/')) {
      seen.poll += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        output: { task_status: 'SUCCEEDED', results: [{ url: 'http://127.0.0.1:' + server.address().port + '/img.png' }] },
      }));
    }
    if (req.url === '/img.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(png);
    }
    res.writeHead(404);
    return res.end('{}');
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-img-'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const r = await imagegen.generateImage({
      apiKey: 'sk-test-not-real',
      baseUrl: `http://127.0.0.1:${port}/api/v1`,
      text: '下雨了',
      dir,
      timeoutMs: 30000,
    });
    assert.equal(r.ok, true, '应该画成功，实际返回：' + JSON.stringify(r.error || ''));
    assert.ok(r.file && fs.existsSync(r.file), '图片应该落到本地：' + r.file);
    assert.ok(fs.statSync(r.file).size > 3000, '落盘文件不该是空的');
    assert.equal(seen.submit, 1, '应该只提交一次');
    assert.ok(seen.poll >= 1, '应该真的轮询了（自定义 baseUrl 也要打对地址）');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('自定义 baseUrl 的轮询地址跟着网关走，不是官方域名', () => {
  // 导出的小工具，直接验地址拼装（不联网）
  const u = imagegen.tasksUrlOf ? imagegen.tasksUrlOf('https://my-gw.example.com/api/v1', 't-1') : '';
  if (imagegen.tasksUrlOf) {
    assert.equal(u, 'https://my-gw.example.com/api/v1/tasks/t-1');
    assert.match(imagegen.tasksUrlOf('', 't-2'), /^https:\/\/dashscope\.aliyuncs\.com\/api\/v1\/tasks\//);
  }
});

test('endpointOf 各种写法都能收敛到图片接口', () => {
  const want = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis';
  assert.equal(imagegen.endpointOf(''), want);
  assert.equal(imagegen.endpointOf('https://dashscope.aliyuncs.com'), want);
  assert.equal(imagegen.endpointOf('https://dashscope.aliyuncs.com/api/v1'), want);
  assert.equal(imagegen.endpointOf(want), want);
});

test('导出的小工具都在', () => {
  for (const k of ['CHARACTER', 'NEGATIVE', 'DEFAULT_MODEL', 'DEFAULT_SIZE', 'sceneOf', 'buildImagePrompt', 'generateImage', 'endpointOf']) {
    assert.ok(imagegen[k] != null, `缺了 ${k}`);
  }
});
