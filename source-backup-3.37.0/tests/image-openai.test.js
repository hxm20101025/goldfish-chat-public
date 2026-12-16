'use strict';

/**
 * 2026-11-27：OpenAI Images provider 的本地 mock 测试。
 * 不联网、不花钱 —— 用本机假接口模拟 /v1/images/generations 的返回，
 * 真实验证：请求体/鉴权头、b64_json 落盘、url 落盘、失败原文、provider 分流。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const imagegen = require('../src/imagegen');

// 一张最小的合法 PNG（1x1），magic bytes 正确、尺寸非零
// 用一张 >3000 字节的 PNG：生产代码会拒绝过小的「图片」，测试图要够大。
// 前面是合法 PNG magic + IHDR（1024x1024），后面补随机字节当图像数据（mock 用途，不真解码）。
const PNG = (() => {
  const b = Buffer.alloc(4200, 0x61);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(b, 0);
  b.writeUInt32BE(1024, 16); b.writeUInt32BE(1024, 20);
  return b;
})();

async function mockApi(mode) {
  const seen = { headers: null, body: null };
  const server = http.createServer((req, res) => {
    if (req.url.endsWith('/img.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(PNG);
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.headers = req.headers;
      try { seen.body = JSON.parse(raw); } catch { seen.body = {}; }
      if (mode === 'http500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: ' quota exceeded ', code: 'quota_exceeded' } }));
      }
      if (mode === 'nodata') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ created: 0, data: [] }));
      }
      const host = 'http://127.0.0.1:' + server.address().port;
      const item = mode === 'url'
        ? { url: host + '/img.png' }
        : { b64_json: PNG.toString('base64'), revised_prompt: 'revised test prompt' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ created: 123, data: [item] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, seen, port: server.address().port };
}

test('OpenAI provider：b64_json 真的落盘，带鉴权头、模型名、反向词并进正向', async () => {
  const { server, seen, port } = await mockApi('b64');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-openai-'));
  try {
    const r = await imagegen.generateImage({
      apiKey: 'sk-test-not-real',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'gpt-image-1',
      provider: 'openai',
      prompt: '蓝紫渐变长卷发的鲸鱼娘在海边',
      dir,
    });
    assert.equal(r.ok, true, '应成功，实际：' + JSON.stringify(r.error || ''));
    assert.equal(r.provider, 'openai');
    assert.equal(r.model, 'gpt-image-1');
    assert.ok(r.file && fs.existsSync(r.file), '图片应落到本地');
    const buf = fs.readFileSync(r.file);
    assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', '应是有效 PNG');
    assert.equal(seen.headers.authorization, 'Bearer sk-test-not-real');
    assert.equal(seen.body.model, 'gpt-image-1');
    assert.equal(seen.body.n, 1);
    assert.match(seen.body.prompt, /不要写实照片/, '万相负面词应并进 OpenAI 正向 prompt');
    assert.equal(r.actualPrompt, 'revised test prompt');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenAI provider：url 返回也能下载落盘', async () => {
  const { server, seen, port } = await mockApi('url');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-openai-'));
  try {
    const r = await imagegen.generateImage({
      apiKey: 'sk-test-not-real',
      baseUrl: `http://127.0.0.1:${port}/v1/images/generations`,
      provider: 'openai',
      prompt: 'test',
      dir,
    });
    assert.equal(r.ok, true, '应成功，实际：' + JSON.stringify(r.error || ''));
    assert.ok(r.file && fs.existsSync(r.file));
    assert.equal(fs.readFileSync(r.file).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(seen.body.size, '1024x1024');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OpenAI provider：HTTP 500 保留原始错误文案，不假装成功', async () => {
  const { server, port } = await mockApi('http500');
  try {
    const r = await imagegen.generateImage({
      apiKey: 'sk-test-not-real', baseUrl: `http://127.0.0.1:${port}/v1`,
      provider: 'openai', prompt: 'test', dir: os.tmpdir(),
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /quota exceeded/, '原始错误要留着');
    assert.equal(r.provider, 'openai');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('OpenAI provider：data 为空要报错', async () => {
  const { server, port } = await mockApi('nodata');
  try {
    const r = await imagegen.generateImage({
      apiKey: 'sk-test-not-real', baseUrl: `http://127.0.0.1:${port}/v1`,
      provider: 'openai', prompt: 'test', dir: os.tmpdir(),
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /没返回图片数据/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('没 Key 时明确报 OpenAI 没配 Key，不回落到别的引擎', async () => {
  const r = await imagegen.generateImage({ provider: 'openai', prompt: 'test', dir: os.tmpdir() });
  assert.equal(r.ok, false);
  assert.match(r.error, /Key/);
});

test('OpenAI provider 绝不借用 dashscope 的 Key（防 Key 发给第三方）', () => {
  const cfg = {
    image: { provider: 'openai', apiKey: '' },
    moments: { imageApiKey: 'sk-dashscope-should-not-leak' },
    tts: { apiKey: 'sk-dashscope-tts-should-not-leak' },
  };
  assert.equal(imagegen.imageKeyOf(cfg), '', 'OpenAI 没配 Key 就该是空，不许借别家的');
  const t = imagegen.imageTargetOf(cfg);
  assert.equal(t.apiKey, '');
  // 2026-11-27：同家回退也必须显式打开，避免「Key 从哪来」不可解释
  const dashDefault = imagegen.imageKeyOf({ image: { provider: 'dashscope' }, tts: { apiKey: 'sk-ali' } });
  assert.equal(dashDefault, '', '默认不再偷借 tts Key');
  const dashAllowed = imagegen.imageKeyOf({ image: { provider: 'dashscope', allowLegacyFallback: true }, tts: { apiKey: 'sk-ali' } });
  assert.equal(dashAllowed, 'sk-ali', '显式开启后才允许旧回退');
});

test('generatePortrait(provider=openai) 没有参考图时走纯文生图，不拿 OpenAI Key 去打万相图生图', async () => {
  // 2026-11-28 回归：以前 refMode=auto → useRef=true，OpenAI 先被图生图分支吞掉，
  // 拿 OpenAI 的 Key 去传 OSS/打万相接口必然失败；文生图 fallback 又没传 provider，
  // 永远当 dashscope。两处断点让「配了 OpenAI 也用不了」。
  // 注意：给一个空 dataDir，确保读不到项目里的真实参考照（有参考照时 OpenAI 走 edits）。
  const { server, seen, port } = await mockApi('b64');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-openai-portrait-'));
  try {
    const cfg = {
      paths: { dataDir: dir },   // 空目录：无参考照 → 纯文生图
      image: {
        enabled: true, provider: 'openai', apiKey: 'sk-test-not-real',
        baseUrl: `http://127.0.0.1:${port}/v1`, refMode: 'auto',
        promptPrefix: '', promptSuffix: '',
      },
    };
    const r = await imagegen.generatePortrait({
      config: cfg, scene: '在厨房做饭，拍张照片看看',
      scheduleNow: { text: '在书房看书', hour: 16 }, stage: 'adult', dir,
    });
    assert.equal(r.ok, true, '应成功，实际：' + JSON.stringify(r.error || ''));
    assert.equal(r.provider, 'openai', 'provider 必须透传到最终返回');
    assert.equal(r.refUsed, 'none', 'OpenAI 不认参考图');
    assert.equal(seen.headers.authorization, 'Bearer sk-test-not-real', 'Key 发给的是 OpenAI 端点');
    assert.equal(seen.body.model, 'gpt-image-1', '没配 model 时用 OpenAI 默认模型，不是万相的');
    assert.ok(r.file && fs.existsSync(r.file), '图要落盘');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generateOpenAIEdits：多张参考图作为独立 image 字段上传，端点归一到 /images/edits', async () => {
  // 2026-11-28：gpt-image-1 支持 /v1/images/edits 多参考图（最多 16 张），
  // 实现「照着人物照 + 场景照画」。这里验证 multipart 上传格式和端点归一化。
  const seen = {};
  const server = http.createServer((req, res) => {
    const raw = [];
    req.on('data', (c) => raw.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(raw);
      seen.url = req.url;
      seen.ct = req.headers['content-type'];
      seen.auth = req.headers.authorization;
      seen.nImages = (buf.toString('latin1').match(/name="image"/g) || []).length;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-openai-edits-'));
  try {
    const ref1 = path.join(dir, 'person.png'), ref2 = path.join(dir, 'kitchen.png');
    fs.writeFileSync(ref1, PNG); fs.writeFileSync(ref2, PNG);
    const r = await imagegen.generateOpenAIEdits({
      apiKey: 'sk-test-not-real',
      baseUrl: `http://127.0.0.1:${server.address().port}/v1/images/generations`,
      prompt: '在厨房做饭', imageFiles: [ref1, ref2], dir,
    });
    assert.equal(r.ok, true, '应成功，实际：' + JSON.stringify(r.error || ''));
    assert.equal(r.refs, 2, '带了两张参考图');
    assert.equal(r.provider, 'openai');
    assert.ok(r.file && fs.existsSync(r.file), '图要落盘');
    assert.equal(seen.url, '/v1/images/edits', 'generations 端点要归一到 edits');
    assert.match(seen.ct, /multipart\/form-data/, '必须用 multipart');
    assert.equal(seen.auth, 'Bearer sk-test-not-real');
    assert.equal(seen.nImages, 2, '每张参考图一个 image 字段');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generatePortrait(provider=openai) 有参考图时走 edits，refUsed=multi', async () => {
  // 有参考照 + 命中场景图时，OpenAI 应走 /v1/images/edits 多参考图，而不是文生图。
  let editCalled = false;
  const server = http.createServer((req, res) => {
    const raw = [];
    req.on('data', (c) => raw.push(c));
    req.on('end', () => {
      if (req.url.endsWith('/images/edits')) editCalled = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: PNG.toString('base64') }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-openai-portrait-edits-'));
  try {
    // 造一个参考照槽位 + 一张场景图（含元数据，existing() 靠它们认文件）
    const refsDir = path.join(dir, 'persona', 'refs'), scenesDir = path.join(dir, 'persona', 'scenes');
    fs.mkdirSync(refsDir, { recursive: true }); fs.mkdirSync(scenesDir, { recursive: true });
    fs.writeFileSync(path.join(refsDir, 'adult.jpg'), PNG);
    fs.writeFileSync(path.join(refsDir, 'refs.json'), JSON.stringify({ adult: { file: 'adult.jpg', desc: '蓝紫长发鲸鱼娘' } }));
    fs.writeFileSync(path.join(scenesDir, '厨房.jpg'), PNG);
    fs.writeFileSync(path.join(scenesDir, 'scenes.json'), JSON.stringify({
      items: [{ id: '厨房', name: '厨房', file: '厨房.jpg', mime: 'image/jpeg', desc: '木质橱柜和窗台绿萝' }],
    }));
    const cfg = {
      paths: { dataDir: dir },
      image: {
        enabled: true, provider: 'openai', apiKey: 'sk-test-not-real',
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        refMode: 'auto', promptPrefix: '', promptSuffix: '',
      },
    };
    const r = await imagegen.generatePortrait({
      config: cfg, scene: '在厨房做饭，拍张照片看看',
      scheduleNow: { text: '在书房看书', hour: 16 }, stage: 'adult', dir,
    });
    assert.equal(r.ok, true, '应成功，实际：' + JSON.stringify(r.error || ''));
    assert.equal(editCalled, true, '应走 /v1/images/edits，不是纯文生图');
    assert.equal(r.refUsed, 'multi', '用了多参考图');
    assert.equal(r.provider, 'openai');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('imageTargetOf 把 provider/model/size 一起带出来', () => {
  const t = imagegen.imageTargetOf({
    image: { provider: 'openai', model: 'gpt-image-1', size: '1024x1024', apiKey: 'k' },
  });
  assert.equal(t.provider, 'openai');
  assert.equal(t.model, 'gpt-image-1');
  assert.equal(t.size, '1024x1024');
  assert.equal(t.apiKey, 'k');
  const d = imagegen.imageTargetOf({});
  assert.equal(d.provider, 'dashscope');
});
