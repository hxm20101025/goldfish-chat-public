'use strict';

/**
 * 2026-11-27 批量修复回归：
 *   1. 密钥引用（env:/file:）解析 + 来源可解释
 *   2. 生图 Key 按 provider 隔离，OpenAI 绝不借别家 Key
 *   3. webhook 随机 token + 弱口令兼容窗口 + 轮换
 *   4. TTS 真人试听台清单/评分接口
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const secrets = require('../src/secrets');
const { loadConfig } = require('../src/config');
const imagegen = require('../src/imagegen');
const { Gateway, ensureInboundToken, rotateInboundToken } = require('../src/adapters/gateway');
const { startServer } = require('../server');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('密钥引用：env:/file: 能解析，明文只回掩码，来源可解释', () => {
  const root = tmp('whale-secrets-');
  fs.mkdirSync(path.join(root, 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(root, 'secrets', 'openai.key'), 'sk-file-test-123456');

  const envHit = secrets.resolveSecret('env:OPENAI_API_KEY', {
    root,
    env: { OPENAI_API_KEY: 'sk-env-test-123456' },
  });
  assert.equal(envHit.value, 'sk-env-test-123456');
  assert.equal(envHit.source, 'env:OPENAI_API_KEY');
  assert.equal(envHit.masked, '****3456');

  const fileHit = secrets.resolveSecret('file:secrets/openai.key', { root, env: {} });
  assert.equal(fileHit.value, 'sk-file-test-123456');
  assert.match(fileHit.source, /^file:/);
  assert.equal(fileHit.masked, '****3456');

  const plain = secrets.resolveSecret('sk-plain-test', { root, env: {} });
  assert.equal(plain.source, 'config');
  assert.equal(plain.value, 'sk-plain-test');
  fs.rmSync(root, { recursive: true, force: true });
});

test('配置里的 apiKeyRef 会被解析成内存值，来源写在 _secretSources', () => {
  const root = tmp('whale-cfg-ref-');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    image: { provider: 'openai', apiKey: '', apiKeyRef: 'env:OPENAI_API_KEY' },
  }));
  const cfg = loadConfig({ root, env: { OPENAI_API_KEY: 'sk-openai-test-1234' } });
  assert.equal(cfg.image.apiKey, 'sk-openai-test-1234');
  assert.equal(cfg._secretSources['image.apiKey'].source, 'env:OPENAI_API_KEY');
  assert.equal(cfg._secretSources['image.apiKey'].masked, '****1234');
  fs.rmSync(root, { recursive: true, force: true });
});

test('生图 Key：OpenAI 只用自己家的 Key，DashScope 旧回退必须显式开启', () => {
  const cfg = {
    image: { provider: 'openai', apiKey: '', apiKeyRef: 'env:OPENAI_API_KEY' },
    moments: { imageApiKey: 'sk-dashscope-should-not-leak' },
    tts: { apiKey: 'sk-dashscope-tts-should-not-leak' },
    env: { OPENAI_API_KEY: 'sk-openai-test-9999' },
  };
  const openai = imagegen.imageKeyInfo(cfg);
  assert.equal(openai.value, 'sk-openai-test-9999');
  assert.match(openai.source, /OPENAI_API_KEY/);
  assert.equal(openai.masked, '****9999');

  const noCross = imagegen.imageKeyInfo({
    image: { provider: 'openai', apiKey: '' },
    moments: { imageApiKey: 'sk-dashscope-should-not-leak' },
    tts: { apiKey: 'sk-dashscope-tts-should-not-leak' },
    env: {},
  });
  assert.equal(noCross.value, '');

  const legacyOff = imagegen.imageKeyInfo({ image: { provider: 'dashscope' }, tts: { apiKey: 'sk-legacy' }, env: {} });
  assert.equal(legacyOff.value, '');
  const legacyOn = imagegen.imageKeyInfo({ image: { provider: 'dashscope', allowLegacyFallback: true }, tts: { apiKey: 'sk-legacy' }, env: {} });
  assert.equal(legacyOn.value, 'sk-legacy');
  assert.match(legacyOn.source, /legacy/);
});

test('出图提示词：人设硬锚点不会被参考图描述覆盖', () => {
  const p = imagegen.buildPortraitPrompt({ scene: '在海边', appearance: '深蓝色长发、普通人耳' });
  for (const token of imagegen.PERSONA_REQUIRED) assert.ok(p.includes(token), `缺少 ${token}`);
  assert.match(p, /不要画成深蓝直发/);
  assert.ok(!/小鲸鱼造型的银蓝色发饰/.test(p), '旧的小鲸鱼发饰描述不能再出现');

  const i2i = imagegen.buildI2IPrompt('在便利店', 'adult', null, false, 'subject', [], false, '深蓝长发');
  for (const token of imagegen.PERSONA_REQUIRED) assert.ok(i2i.includes(token), `i2i 缺少 ${token}`);
});

test('webhook：弱口令自动生成随机 token，旧口令只在回环路兼容，轮换后旧口令失效', () => {
  const root = tmp('whale-gw-token-');
  const config = { root, paths: { dataDir: path.join(root, 'data'), root }, env: {} };
  const options = {
    enabled: true,
    inboundToken: 'change-me-wechat',
    inboundTokenRef: 'file:data/secrets/gateway-wechat.token',
    autoToken: true,
    rotationGraceSec: 3600,
  };
  ensureInboundToken('wechat', options, config, null);

  assert.notEqual(options.inboundToken, 'change-me-wechat');
  assert.equal(options.previousInboundToken, 'change-me-wechat');
  const file = path.join(root, 'data', 'secrets', 'gateway-wechat.token');
  assert.equal(fs.readFileSync(file, 'utf8'), options.inboundToken);

  const gw = new Gateway({ platform: 'wechat', options, bot: {}, logger: null });
  const req = (token, remoteAddress) => ({ socket: { remoteAddress }, headers: { 'x-bot-token': token }, url: '/webhook/wechat' });
  assert.equal(gw.verifyToken(req('change-me-wechat', '127.0.0.1'), null), true, '旧弱口令在窗口内本机可用');
  assert.equal(gw.verifyToken(req('change-me-wechat', '203.0.113.7'), null), false, '旧弱口令不能从局域网用');
  assert.equal(gw.verifyToken(req(options.inboundToken, '203.0.113.7'), null), true, '新随机 token 任意来源可用');

  const before = gw.options.inboundToken;
  const rotated = rotateInboundToken(gw, config);
  assert.equal(rotated.ok, true);
  assert.notEqual(gw.options.inboundToken, before);
  assert.match(rotated.tokenMasked, /^\*\*\*\*/);
  assert.equal(gw.verifyToken(req(before, '127.0.0.1'), null), true, '轮换窗口内上一个 token 仍可用');
  assert.equal(gw.verifyToken(req('change-me-wechat', '127.0.0.1'), null), false, '更早的弱口令已被替换掉');
  fs.rmSync(root, { recursive: true, force: true });
});

test('服务端：TTS 试听台清单/评分与 token 轮换接口都可用且不回明文', async () => {
  const root = tmp('whale-qa-api-');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    server: { port: 0, openBrowser: false },
    persona: { master: { names: ['Master'], wxids: ['wxid_test'] } },
    admin: { spell: 'test-spell' },
    // 显式旧弱口令：启动时会被换成随机 token，旧口令留在兼容窗口里
    gateway: { wechat: { enabled: false, inboundToken: 'change-me-wechat', autoToken: true } },
  }));
  const app = await startServer({ root, env: {}, port: 0, openBrowser: false });
  try {
    const qa = await (await fetch(app.url + '/api/tts/qa')).json();
    assert.equal(qa.ok, true);
    assert.deepEqual(qa.items, []);

    const saved = await (await fetch(app.url + '/api/tts/qa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Whale-Page': '1' },
      body: JSON.stringify({ scores: { 'sample.wav': 5 }, note: 'Cherry 更像她' }),
    })).json();
    assert.equal(saved.ok, true);
    assert.equal(saved.scores['sample.wav'], 5);

    const rotated = await (await fetch(app.url + '/api/gateway/wechat/rotate-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Whale-Page': '1' },
      body: '{}',
    })).json();
    assert.equal(rotated.ok, true);
    assert.match(rotated.tokenMasked, /^\*\*\*\*/);
    assert.ok(!JSON.stringify(rotated).includes('change-me-wechat'), '轮换返回体不能带旧弱口令');

    // 2026-12-02：旧口令是运行时状态，/api/config 绝不能把它明文发回网页
    const cfg = await (await fetch(app.url + '/api/config', { headers: { 'X-Whale-Page': '1' } })).json();
    assert.ok(!JSON.stringify(cfg).includes('change-me-wechat'), '配置回显不能带旧弱口令明文');
    assert.equal(cfg.config.gateway.wechat.previousInboundToken, '', '旧口令字段回显必须为空');
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
