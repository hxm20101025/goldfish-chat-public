'use strict';

/**
 * 新需求 2 + 3 + lead 补充 NR-04/06/07：
 *   - moments 能力可选 / 可导入（标准 chat completions）
 *   - 共享 Key 池能被 resolveRuntime（聊天/朋友圈）真正用到
 *   - probe 同源保护覆盖「只改 baseUrl」与「provider+baseUrl」
 *   - composeMoment 返回体区分「请求模型 / 实际生效模型 / 是否回退」
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const providers = require('../src/providers');
const configLib = require('../src/config');
const { DeepSeekClient } = require('../src/llm');

function tempRoot(configPatch = {}, settingsPatch = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newreq-moments-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(configPatch, null, 2));
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  if (settingsPatch) fs.writeFileSync(path.join(dir, 'data', 'settings.json'), JSON.stringify(settingsPatch, null, 2));
  return {
    root: dir,
    config: {
      root: dir,
      paths: { root: dir, dataDir: path.join(dir, 'data'), settingsFile: path.join(dir, 'data', 'settings.json'), configFile: path.join(dir, 'config.json') },
      env: {}, ...configPatch,
    },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/* ---------------- 需求 2：moments 能力 ---------------- */

test('moments 能力在 CAPABILITIES 里，6 家可选，deepseek 默认 deepseek-reasoner', () => {
  const m = providers.CAPABILITIES.moments;
  assert.ok(m, '缺 moments 能力');
  assert.equal(m.label, '朋友圈模型');
  assert.equal(m.configPrefix, 'moments');
  assert.equal(m.providers.deepseek.model, 'deepseek-reasoner');
  for (const pid of ['deepseek', 'zhipu', 'siliconflow', 'dashscope', 'ollama', 'custom']) {
    assert.ok(m.providers[pid], 'moments 缺 ' + pid);
  }
  assert.ok(m.baseUrls.deepseek.includes('deepseek.com'));
});

test('buildSwitchPatch(moments) 写 moments.model / provider / baseUrl', () => {
  const b = providers.buildSwitchPatch('moments', 'deepseek');
  assert.equal(b.settings['moments.provider'], 'deepseek');
  assert.equal(b.settings['moments.model'], 'deepseek-reasoner');
  assert.ok(b.settings['moments.baseUrl']);
  const c = providers.buildSwitchPatch('moments', 'custom', { model: 'my-model', baseUrl: 'http://127.0.0.1:1234/v1' });
  assert.equal(c.settings['moments.provider'], 'custom');
  assert.equal(c.settings['moments.model'], 'my-model');
  assert.equal(c.settings['moments.baseUrl'], 'http://127.0.0.1:1234/v1');
});

test('moments 向后兼容：没配 provider 时跟随聊天 provider；custom 没地址用自定义', () => {
  const t = tempRoot({}, { provider: 'custom', baseUrl: 'http://127.0.0.1:9999/v1', model: 'local-model' });
  try {
    const cur = providers.capabilityCurrent(t.config, 'moments');
    assert.equal(cur.provider, 'custom', '没配 moments.provider 应跟随聊天');
    // 自定义 URL 导入归到 custom（需求 3b）
    const parsed = providers.parseImport('{"baseUrl":"http://my-relay.local/v1","model":"my-model","apiKey":"local-key-123456"}');
    assert.equal(parsed.provider, 'custom', '未知地址归 custom');
    assert.equal(parsed.model, 'my-model');
  } finally { t.cleanup(); }
});

test('web/models.html：CAPS 与导入下拉都含 moments', () => {
  const t = fs.readFileSync(path.join(root, 'web', 'models.html'), 'utf8');
  assert.match(t, /var CAPS = \[[^\]]*'moments'/, 'CAPS 要有 moments');
  assert.match(t, /<option value="moments">朋友圈<\/option>/, '导入下拉要有 moments');
});

test('server.js：composeMoment 区分 requestedModel / model / fallback，hub/test 有 moments 分支', () => {
  const s = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.match(s, /function momentsClientFor\(runtime, cfg\)/, 'provider-aware 内存客户端');
  assert.match(s, /requestedModel:/, '返回请求模型');
  assert.match(s, /model: effectiveModel/, '返回实际生效模型');
  assert.match(s, /fallback: usedFallback/, '返回是否回退');
  assert.match(s, /if \(capId === 'moments'\) \{/, 'hub/test 有 moments 分支');
  assert.match(s, /只回一个字：好/, 'moments 分支真发一句短提示验证');
});

/* ---------------- 需求 3 + NR-07：共享 Key 池接聊天 ---------------- */

test('NR-07：resolveRuntime 从 providerKeys / keys 按 provider 取 Key（实测 bug 修复）', () => {
  const t = tempRoot({}, {
    provider: 'deepseek',
    providerKeys: { deepseek: 'sk-PROVIDERKEY123456', dashscope: 'sk-DASHKEY12345678' },
    keys: { deepseek: 'sk-LEGACYKEY123456' },
  });
  try {
    const rt = configLib.resolveRuntime(t.config);
    assert.equal(rt.apiKey, 'sk-PROVIDERKEY123456', 'providerKeys 应生效');
    assert.match(rt.apiKeySource, /providerKeys\.deepseek/);
    assert.equal(rt.mock, false, '有 Key 不该是 mock');
    const rt2 = configLib.resolveRuntime(t.config, { provider: 'dashscope' });
    assert.equal(rt2.apiKey, 'sk-DASHKEY12345678', '换 provider 自动用这家池里的 Key');
  } finally { t.cleanup(); }
});

test('NR-07：keys.<provider> 旧字段也能作为共享池兜底', () => {
  const t = tempRoot({}, { provider: 'custom', keys: { custom: 'sk-LEGACYKEY123456' }, baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
  try {
    const rt = configLib.resolveRuntime(t.config);
    assert.equal(rt.apiKey, 'sk-LEGACYKEY123456');
    assert.match(rt.apiKeySource, /settings\.keys\.custom/);
    assert.equal(rt.mock, false);
  } finally { t.cleanup(); }
});

/* ---------------- NR-04：probe 同源保护 ---------------- */

test('NR-04：probe({baseUrl:evil}) 拒绝把存档 Key 发到外部', async () => {
  const t = tempRoot(
    { provider: 'deepseek', deepseek: { apiKey: 'sk-SUPERSECRET1234567890', baseUrl: 'https://api.deepseek.com' } },
    { provider: 'deepseek', apiKey: 'sk-SUPERSECRET1234567890', baseUrl: 'https://api.deepseek.com' }
  );
  try {
    const cfg = configLib.loadConfig({ root: t.root, env: {} });
    const client = new DeepSeekClient({ config: cfg, logger: null });
    for (const ov of [
      { baseUrl: 'http://evil.example/v1' },
      { provider: 'deepseek', baseUrl: 'http://evil.example/v1' },
    ]) {
      const r = await client.probe({ overrides: ov });
      assert.equal(r.ok, false, JSON.stringify(ov) + ' 不该通过');
      assert.match(r.message, /换了地址就得把 Key 一起填上/, '要给出明确提示');
    }
  } finally { t.cleanup(); }
});

test('NR-05：listModels 拒绝把本家 Key 发到非官方 baseUrl', async () => {
  const t = tempRoot({}, { providerKeys: { deepseek: 'sk-DEEPSEEKMODELS123456' } });
  try {
    // moments 能力从 config.moments.baseUrl 取地址；填成非官方地址应被拒（Key 不会发出去）
    t.config.moments = { baseUrl: 'http://evil.example/v1' };
    const r = await providers.listModels(t.config, 'moments', 'deepseek');
    assert.equal(r.ok, false, '非官方地址必须被拒');
    assert.match(r.error, /只能发给官方地址|拒绝/);
  } finally { t.cleanup(); }
});

test('NR-04：/api/settings/test 要求鉴权（源码断言）', () => {
  const s = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  const m = s.match(/if \(pathname === '\/api\/settings\/test' && method === 'POST'\) \{([\s\S]{0,500})/);
  assert.ok(m, '找不到 /api/settings/test 路由');
  assert.match(m[1], /checkSettingsWriteAuth/, '测试接口要鉴权，不能因回环放行变免鉴权外泄出口');
});
