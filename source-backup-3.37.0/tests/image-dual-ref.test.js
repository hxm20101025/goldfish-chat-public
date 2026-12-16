'use strict';

/**
 * 2026-12-09 用户要求：「场景图没带进去」「地点图和人物图都要带，服装照新导入三面图」。
 *
 * 根因：万相 wan2.5-i2i-preview 官方 input.images 支持最多 3 张，
 * 旧代码写死 images: [ossPath]，人物照和场景图二选一 —— 场景图从没真正进过模型。
 * 本文件钉死：①多图上传；②generatePortrait 端到端带两张；③prompt 区分人物/场景并锁死服装；
 * ④POV 顺序；⑤OpenAI 也按同样顺序；⑥老单图调用点仍兼容。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const imagegen = require('../src/imagegen');

// 2026-12-13 修复：以前的 fixture 是「1x1 PNG + 4200 字节填充」——只能骗过 magic bytes，
// 但真实的万相接口会因为分辨率不足直接 400（data/whale.log:16898）。参考图闸门上线后，
// 这种假图会被正当地判成「占位/损坏图」剔除，测试就不再是在验证多图接线，而是在验证假数据。
// 现在生成真实尺寸的 PNG（600x600），和线上数据同构。
const zlib = require('node:zlib');

function makePng(w, h) {
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  // 伪随机填充：纯色会被 deflate 压到几百字节，过不了 pollTask 的 <3000 字节下载保护
  let seed = 123456789;
  for (let i = 0; i < raw.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = (i % stride === 0) ? 0 : (seed >>> 16) & 0xff;
  }
  function crc32(buf) {
    let c = ~0;
    for (const b of buf) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (~c) >>> 0;
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG = makePng(600, 600);

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRefs(dir, { withScene = true, sceneName = '厨房' } = {}) {
  const refsDir = path.join(dir, 'persona', 'refs');
  const scenesDir = path.join(dir, 'persona', 'scenes');
  fs.mkdirSync(refsDir, { recursive: true });
  fs.mkdirSync(scenesDir, { recursive: true });
  fs.writeFileSync(path.join(refsDir, 'adult.jpg'), PNG);
  fs.writeFileSync(path.join(refsDir, 'refs.json'), JSON.stringify({
    adult: { file: 'adult.jpg', desc: '蓝紫色长卷发鲸鱼娘' },
  }));
  if (withScene) {
    fs.writeFileSync(path.join(scenesDir, sceneName + '.jpg'), PNG);
    fs.writeFileSync(path.join(scenesDir, 'scenes.json'), JSON.stringify({
      items: [{
        id: sceneName, name: sceneName, file: sceneName + '.jpg',
        mime: 'image/jpeg', desc: '木质橱柜、白色台面、窗台绿萝',
      }],
    }));
  }
}

/** mock 万相：拿上传策略 → OSS 上传 → 提交任务 → 轮询出图；记录 images 数组
 *  opts.submitFail：让提交接口直接回 400（带上游原文），用于验证错误只被翻译一次 */
async function mockDashscope({ seen, submitFail = null }) {
  const server = http.createServer((req, res) => {
    const raw = [];
    req.on('data', (c) => raw.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(raw);
      const body = buf.toString('utf8');
      const url = req.url || '';
      if (url.includes('/uploads?model=')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          data: {
            upload_dir: 'dir-' + (seen.uploads.length || 0),
            upload_host: `http://127.0.0.1:${server.address().port}/oss`,
            policy: 'p', oss_access_key_id: 'id', signature: 'sig',
          },
        }));
      }
      if (url.includes('/oss')) {
        seen.uploads.push(body.match(/name="key"\r\n\r\n([^\r]+)/)?.[1] || '');
        res.writeHead(200); return res.end('');
      }
      if (/image2image\/image-synthesis/.test(url)) {
        try {
          seen.submit = JSON.parse(body);
        } catch { seen.submit = null; }
        if (submitFail) {
          res.writeHead(submitFail.status || 400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ code: 'InvalidParameter', message: submitFail.message }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ output: { task_id: 'task-dual-ref' } }));
      }
      if (url.includes('tasks/task-dual-ref')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          output: {
            task_status: 'SUCCEEDED',
            results: [{ url: `http://127.0.0.1:${server.address().port}/img.png` }],
          },
        }));
      }
      if (url.endsWith('/img.png')) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(PNG);
      }
      res.writeHead(404); res.end('no');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server;
}

test('buildI2IPrompt：多参考图时点明哪张管人物服装、哪张管场景', () => {
  const p = imagegen.buildI2IPrompt(
    '在厨房做饭', 'adult', null, true, 'subject', [], false,
    imagegen.personaAnchorOf({}), 'person', false, ['person', 'scene']
  );
  assert.match(p, /一共2张参考图/);
  assert.match(p, /第1张是她本人的三视图角色设定图/);
  assert.match(p, /第2张是她常去的地方的场景参考图/);
  assert.match(p, /服装的款式、配色.*一律照着人物参考图画/);
  assert.match(p, /场景参考图只用来锁定背景里的家具摆设、布局和光线/);
  assert.match(p, /不要把人物参考图里的三视图排版/);
  for (const token of imagegen.PERSONA_REQUIRED) assert.ok(p.includes(token), 'prompt 缺锚点 ' + token);

  // 单图老调用点不变
  const one = imagegen.buildI2IPrompt('在厨房做饭', 'adult', null, true, 'subject', [], false, '', 'person', false);
  assert.ok(!/一共2张参考图/.test(one));
});

test('generatePortrait(dashscope)：人物三视图 + 场景图一起传，images 数组有两张', async () => {
  const seen = { uploads: [] };
  const server = await mockDashscope({ seen });
  const dir = tmp('whale-dual-ref-');
  try {
    makeRefs(dir);
    const cfg = {
      paths: { dataDir: dir },
      image: {
        enabled: true, provider: 'dashscope', apiKey: 'sk-test-not-real',
        baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`,
        refMode: 'auto', promptPrefix: '', promptSuffix: '',
      },
    };
    const r = await imagegen.generatePortrait({
      config: cfg, scene: '在厨房做饭，拍张照片',
      scheduleNow: { text: '在厨房做饭', hour: 18 }, stage: 'adult', dir,
    });
    assert.equal(r.ok, true, '应成功，实际：' + JSON.stringify(r.error || ''));
    assert.equal(r.provider, 'wan-i2i');
    assert.equal(r.refs, 2, '两张参考图都要带');
    assert.deepEqual(r.refKinds, ['person', 'scene'], '人物在前、场景在后');
    assert.ok(r.refFiles.includes('adult.jpg'), '人物三视图带进去了');
    assert.ok(r.refFiles.includes('厨房.jpg'), '场景图带进去了');
    assert.equal(seen.uploads.length, 2, 'OSS 真传了两张');
    assert.ok(Array.isArray(seen.submit?.input?.images), 'images 必须是数组');
    assert.equal(seen.submit.input.images.length, 2, 'images 里两张 oss 路径');
    assert.match(r.prompt, /服装的款式.*照着人物参考图画/);
    assert.equal(seen.submit.parameters.size, '1024*1024', '多图时显式给 size，防止画幅跟最后一张走');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generatePortrait(dashscope)：POV 时场景图在前、人物图在后', async () => {
  const seen = { uploads: [] };
  const server = await mockDashscope({ seen });
  const dir = tmp('whale-dual-ref-pov-');
  try {
    makeRefs(dir, { sceneName: '客厅' });
    const cfg = {
      paths: { dataDir: dir },
      image: {
        enabled: true, provider: 'dashscope', apiKey: 'sk-test-not-real',
        baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, refMode: 'auto',
      },
    };
    const r = await imagegen.generatePortrait({
      config: cfg, scene: '在客厅看书，你在干什么，拍张照片看看',
      scheduleNow: { text: '在客厅看书', hour: 20 }, stage: 'adult', dir,
    });
    assert.equal(r.ok, true, JSON.stringify(r.error || ''));
    assert.deepEqual(r.refKinds, ['scene', 'person'], 'POV 场景在前');
    assert.equal(seen.submit.input.images.length, 2);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generatePortrait(dashscope)：没有场景图时仍只带人物图，不报错', async () => {
  const seen = { uploads: [] };
  const server = await mockDashscope({ seen });
  const dir = tmp('whale-dual-ref-person-only-');
  try {
    makeRefs(dir, { withScene: false });
    const cfg = {
      paths: { dataDir: dir },
      image: {
        enabled: true, provider: 'dashscope', apiKey: 'sk-test-not-real',
        baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, refMode: 'auto',
      },
    };
    const r = await imagegen.generatePortrait({
      config: cfg, scene: '拍张照片', stage: 'adult', dir,
    });
    assert.equal(r.ok, true, JSON.stringify(r.error || ''));
    assert.equal(r.refs, 1);
    assert.deepEqual(r.refKinds, ['person']);
    assert.equal(seen.submit.input.images.length, 1);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generateDashscopeI2I：imageFiles 最多 3 张，单张 imageFile 老调用仍可用', async () => {
  const seen = { uploads: [] };
  const server = await mockDashscope({ seen });
  const dir = tmp('whale-i2i-limit-');
  try {
    const f1 = path.join(dir, 'a.png'), f2 = path.join(dir, 'b.png'), f3 = path.join(dir, 'c.png'), f4 = path.join(dir, 'd.png');
    for (const f of [f1, f2, f3, f4]) fs.writeFileSync(f, PNG);
    const base = {
      apiKey: 'sk-test-not-real', model: 'wan2.5-i2i-preview', prompt: '画一张',
      baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, dir,
    };
    const many = await imagegen.generateDashscopeI2I({ ...base, imageFiles: [f1, f2, f3, f4] });
    assert.equal(many.ok, true, JSON.stringify(many.error || ''));
    assert.equal(many.refCount, 3, '官方上限 3 张');
    assert.equal(seen.submit.input.images.length, 3);

    seen.uploads.length = 0;
    const one = await imagegen.generateDashscopeI2I({ ...base, imageFile: f1 });
    assert.equal(one.ok, true, JSON.stringify(one.error || ''));
    assert.equal(seen.submit.input.images.length, 1, '老参数还能用');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 2026-12-14 修复（三级审核 L2 报的 F1）：提交阶段（generateDashscopeI2I）与
// generatePortrait:2621 各翻一次 → 用户看到「通义万相 报错：通义万相 报错：…」套娃，
// 而且 rawError 里存的是中文不是上游英文。现在提交层翻完打 errorIsFinal 并带 rawError，
// 上层见标记不再翻第二次。下面两条端到端钉死这两点。
test('提交阶段报错只被翻译一次，不出现「通义万相 报错：通义万相 报错」套娃', async () => {
  const seen = { uploads: [] };
  const upstream = 'Error validating image resolution: {"code": "InvalidParameter", '
    + '"message": "resolution must be at least 384x384, got 400x300"}';
  const server = await mockDashscope({ seen, submitFail: { status: 400, message: upstream } });
  const dir = tmp('whale-nest-');
  try {
    makeRefs(dir, { withScene: false });
    const cfg = {
      paths: { dataDir: dir },
      image: {
        enabled: true, provider: 'dashscope', apiKey: 'sk-test-not-real',
        baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, refMode: 'auto',
      },
    };
    const r = await imagegen.generatePortrait({
      config: cfg, scene: '拍张照片', stage: 'adult', dir,
    });
    assert.equal(r.ok, false, '提交 400 必须失败');
    const err = String(r.error || '');
    // 关键断言：不能套娃。旧代码这里会出现「通义万相 报错：通义万相 没收这次图生图：…」
    // 两次服务名 = 翻了两次，所以直接数「通义万相」出现次数。
    const dup = (err.match(/通义万相/g) || []).length;
    assert.ok(dup <= 1, '服务名「通义万相」出现 ' + dup + ' 次，说明错误被翻了多次：' + err);
    assert.ok(!/图生图没成功：.*图生图没成功/.test(err), '不能重复套「图生图没成功」');
    assert.ok(!/原文：.*原文：/.test(err), '不能出现两段「原文：」，实际：' + err);
    // 有用的信息必须还在
    assert.match(err, /384x384/, '要带接口要求尺寸');
    assert.match(err, /400x300/, '要带实际尺寸');
    // rawError 必须是上游英文原文，而不是二次翻译得到的中文
    assert.match(String(r.rawError || ''), /resolution must be at least 384x384, got 400x300/,
      'rawError 必须是上游原文，实际：' + r.rawError);
    assert.ok(!/通义万相/.test(String(r.rawError || '')), 'rawError 里不该混进中文翻译');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('提交阶段 401/403（Key 不认）也只翻一次，rawError 保留英文', async () => {
  const seen = { uploads: [] };
  const upstream = 'Invalid API-key provided.';
  const server = await mockDashscope({ seen, submitFail: { status: 401, message: upstream } });
  const dir = tmp('whale-nest-401-');
  try {
    makeRefs(dir, { withScene: false });
    const cfg = {
      paths: { dataDir: dir },
      image: {
        enabled: true, provider: 'dashscope', apiKey: 'sk-test-not-real',
        baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, refMode: 'auto',
      },
    };
    const r = await imagegen.generatePortrait({
      config: cfg, scene: '拍张照片', stage: 'adult', dir,
    });
    assert.equal(r.ok, false);
    const err = String(r.error || '');
    assert.match(err, /不认|Key/i, '要让人看懂是 Key 的问题，实际：' + err);
    // 2026-12-14（L2 F-L2-2 返工后二次修正）：不能拿「通义万相」出现次数当重复翻译的判据 ——
    //   单次翻译的 Key 文案本身就含两次服务名（「这把 Key 通义万相 不认…换成通义万相自己的 Key」），
    //   旧代码 2 次、新代码也是 2 次（实测 _audit-refine/_probe_401.js：OLD=4 通义万相，但文案里
    //   天然就有 2 次，真正被翻两次体现在「这把 Key」变成 2 次）。所以判据换成结构特征：
    //   ①「这把 Key」只该出现 1 次；②上层「图生图没成功：」套壳不该出现（旧代码必然出现）。
    const keyOnce = (err.match(/这把 ?Key/g) || []).length;
    assert.ok(keyOnce <= 1, 'Key 解释句出现 ' + keyOnce + ' 次，说明被翻了多次：' + err);
    assert.ok(!/图生图没成功/.test(err), '不该再套上层的「图生图没成功：」（说明上层又翻了一次）：' + err);
    assert.ok(!/原文：.*原文：/.test(err), '不能出现两段「原文：」，实际：' + err);
    assert.match(String(r.rawError || ''), /Invalid API-key/, 'rawError 保留上游英文');
    assert.ok(!/通义万相/.test(String(r.rawError || '')), 'rawError 里不该混进中文翻译');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 2026-12-14（L2 F-L2-1 返工）：errorIsFinal 一旦打上，上层就不再翻译 —— 所以每一条
// 打了标记的分支必须已经是中文人话。这条用例专打「参考图上传失败」这条：
// 以前它是 '参考图上传失败：' + 原始异常，用户会看到「参考图上传失败：fetch failed」这种半英文。
test('上传参考图失败时也给中文人话，不把 fetch failed 之类的英文异常直接甩给用户', async () => {
  const dir = tmp('whale-upfail-');
  try {
    makeRefs(dir, { withScene: false });
    // 指向一个没人监听的端口，让上传阶段直接抛网络异常
    const cfg = {
      paths: { dataDir: dir },
      image: {
        enabled: true, provider: 'dashscope', apiKey: 'sk-test-not-real',
        baseUrl: 'http://127.0.0.1:9/api/v1', refMode: 'auto',
      },
    };
    const r = await imagegen.generatePortrait({
      config: cfg, scene: '拍张照片', stage: 'adult', dir,
    });
    assert.equal(r.ok, false, '上传失败必须失败');
    const err = String(r.error || '');
    assert.match(err, /参考图上传失败/, '要点明是参考图那一步失败，实际：' + err);
    // 关键断言：英文异常不能裸露在「参考图上传失败：」后面当正文
    assert.ok(!/参考图上传失败：\s*(fetch failed|ECONNREFUSED|ETIMEDOUT|socket hang up)/i.test(err),
      '英文异常被原样甩给用户了（就是 L2 报的 F-L2-1）：' + err);
    // 必须有人话解释（翻译过就有「连不上…」或「通义万相」这类中文说明）
    assert.match(err, /连不上|网络问题|代理|通义万相/, '要给出人话解释，实际：' + err);
    assert.ok((err.match(/通义万相/g) || []).length <= 1, '不能双重包装：' + err);
    assert.ok(!/原文：.*原文：/.test(err), '不能出现两段「原文：」');
    // rawError 仍要留英文原文，供排查
    assert.match(String(r.rawError || ''), /fetch failed|ECONNREFUSED|connect|network/i,
      'rawError 要保留底层英文异常，实际：' + r.rawError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
