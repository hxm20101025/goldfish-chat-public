'use strict';

/**
 * 能力中心（src/providers.js）的自检。
 *
 * 背景（用户 2026-12-06 提的）：「如果我切换新的语音 API 了之后怎么办？
 * 像图生图套什么模型、模型 API 自主导入这种，你想想办法完完全全设计。」
 *
 * 这里锁死四条契约，改坏了会立刻变红：
 *   1. Key 跟着服务商走 —— 一家一把，五项能力共用；
 *   2. 绝不跨家借 Key —— 借了必须明确告诉用户「你拿错家了」；
 *   3. 换服务商时模型 / 尺寸 / 音色自动纠正成这家的合法值；
 *   4. 导入能从 JSON / curl 认出服务商、地址、模型、Key。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const providers = require('../src/providers');

/** 造一个临时工程根：config.json + data/settings.json 都在这 */
function tempRoot(configPatch = {}, settingsPatch = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-hub-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(configPatch, null, 2));
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  if (settingsPatch) {
    fs.writeFileSync(path.join(root, 'data', 'settings.json'), JSON.stringify(settingsPatch, null, 2));
  }
  const config = {
    root,
    paths: {
      root,
      dataDir: path.join(root, 'data'),
      settingsFile: path.join(root, 'data', 'settings.json'),
      configFile: path.join(root, 'config.json'),
    },
    env: {},
    ...configPatch,
  };
  return { root, config, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('服务商 id 归一：qwen 和 dashscope 是同一把阿里云 Key', () => {
  assert.equal(providers.normalizeProviderId('qwen'), 'dashscope');
  assert.equal(providers.normalizeProviderId('DashScope'), 'dashscope');
  assert.equal(providers.normalizeProviderId('volcengine'), 'ark');
  assert.equal(providers.normalizeProviderId('bigmodel'), 'zhipu');
  assert.equal(providers.normalizeProviderId('deepseek'), 'deepseek');
});

test('Key 池：一家一把，五项能力共用（用户的核心诉求）', () => {
  const t = tempRoot({ image: { provider: 'dashscope' }, tts: { engine: 'dashscope' }, voice: {}, vision: {} });
  try {
    // 一次填入阿里云百炼的 Key
    providers.saveProviderKey(t.config, 'dashscope', 'sk-dashscope-shared-123456');
    // 画图 / TTS / ASR 三项都该拿到同一把
    for (const capId of ['image', 'tts', 'asr']) {
      const got = providers.resolveProviderKey(t.config, 'dashscope', { legacy: providers.legacyCandidates(t.config, capId) });
      assert.equal(got.value, 'sk-dashscope-shared-123456', capId + ' 没拿到共用的 Key');
      assert.match(got.source, /providerKeys\.dashscope/, capId + ' 的来源要说明是 Key 池给的');
      assert.equal(got.legacy, false, capId + ' 用自家的 Key 不该标成「借来的」');
    }
    // 清掉之后三家一起没了
    providers.saveProviderKey(t.config, 'dashscope', '');
    for (const capId of ['image', 'tts']) {
      const got = providers.resolveProviderKey(t.config, 'dashscope', { legacy: [], });
      assert.equal(got.value, '', capId + ' 清掉 Key 后不该还有');
    }
  } finally {
    t.cleanup();
  }
});

test('绝不跨家借 Key：拿 A 家的 Key 打 B 家接口时要明确警告', () => {
  const t = tempRoot({
    image: { provider: 'ark', allowLegacyFallback: true },
    tts: { apiKey: 'sk-dashscope-legacy' },
    voice: {},
  });
  try {
    const got = providers.resolveProviderKey(t.config, 'ark', { legacy: providers.legacyCandidates(t.config, 'image') });
    // 允许回退（老配置兼容），但必须标成 legacy 并说清「这是给阿里云用的」
    assert.equal(got.value, 'sk-dashscope-legacy');
    assert.equal(got.legacy, true, '借来的 Key 必须标 legacy');
    assert.match(got.mismatch, /阿里云|百炼/, '警告里要指明这把 Key 本来是给谁用的');
    assert.match(got.mismatch, /火山方舟/, '警告里要指明现在打的是哪家');
    // 老配置没开 allowLegacyFallback 时：一把都不借
    const cfg2 = { ...t.config, image: { provider: 'ark', allowLegacyFallback: false } };
    const got2 = providers.resolveProviderKey(cfg2, 'ark', { legacy: providers.legacyCandidates(cfg2, 'image') });
    assert.equal(got2.value, '', '没开 allowLegacyFallback 就不该借别家的 Key');
  } finally {
    t.cleanup();
  }
});

test('换服务商：模型 / 尺寸 / 音色自动纠正成这家的合法值', () => {
  // 画图：万相 → 火山方舟
  const ark = providers.buildSwitchPatch('image', 'ark');
  assert.equal(ark.settings['image.provider'], 'ark');
  assert.equal(ark.settings['image.model'], 'doubao-seedream-4-0-250828');
  assert.equal(ark.settings['image.size'], '1K', '万相的 1024*1024 在方舟不合法，要改成 1K');
  assert.equal(ark.settings['image.i2iModel'], '', '方舟没有单独的图生图模型，要清空');

  // 画图：→ OpenAI
  const oa = providers.buildSwitchPatch('image', 'openai');
  assert.equal(oa.settings['image.size'], '1024x1024', 'OpenAI 只认 x 分隔');

  // 画图：→ 万相
  const ds = providers.buildSwitchPatch('image', 'dashscope');
  assert.equal(ds.settings['image.size'], '1024*1024', '万相只认 * 分隔');
  assert.equal(ds.settings['image.i2iModel'], 'wan2.5-i2i-preview');

  // 语音：qwen3-tts → edge 免费音色
  const edge = providers.buildSwitchPatch('tts', 'edge');
  assert.equal(edge.settings['tts.engine'], 'edge');
  assert.equal(edge.settings['tts.model'], '', 'edge 没有模型名这个概念');
  assert.match(edge.settings['tts.voice'], /^zh-CN-/, 'edge 音色必须是 zh-CN-* 那套');

  // 语音：→ 万相语音
  const dsTts = providers.buildSwitchPatch('tts', 'dashscope');
  assert.equal(dsTts.settings['tts.engine'], 'dashscope');
  assert.equal(dsTts.settings['tts.voice'], 'Cherry', '切回万相要换成万相认识的音色名');

  // 聊天：→ 智谱
  const zhipu = providers.buildSwitchPatch('chat', 'zhipu');
  assert.equal(zhipu.settings.provider, 'zhipu');
  assert.equal(zhipu.settings.model, 'glm-4-flash');
  assert.match(zhipu.settings.baseUrl, /bigmodel\.cn/);

  // 不支持的家要明确报错，不能默默存个空值
  assert.throws(() => providers.buildSwitchPatch('asr', 'openai'), /不支持/);
});

test('图生图模型选项里只能出现真能跑的那个（S1 模型可控）', () => {
  // 2026-12-06 实测：页面上选了 'wanx2.1-imageedit' 之后，每次出图都 400
  //   「The following fields are required: function, base_image_url」，
  //   因为那一款走的是 description_edit 请求体，和主链路 wan2.5 的
  //   input.images / parameters 格式不兼容。给用户一个必错的选项比不给更糟。
  const spec = providers.CAPABILITIES.image.providers.dashscope;
  assert.ok(Array.isArray(spec.i2iModels) && spec.i2iModels.length > 0, '至少留一个能跑的');
  assert.deepEqual(spec.i2iModels, ['wan2.5-i2i-preview']);
  assert.equal(spec.i2iModel, 'wan2.5-i2i-preview', '默认值必须在可选项里');
  assert.ok(spec.i2iModels.includes(spec.i2iModel));
  for (const bad of spec.i2iModels) {
    assert.notEqual(bad, 'wanx2.1-imageedit', '这个模型和主链路请求体不兼容，不能列出来');
  }
});

test('导入：JSON / 带能力字段的 JSON / curl 都能认出来', () => {
  const a = providers.parseImport('{"provider":"dashscope","apiKey":"sk-abcdefgh12345678","model":"qwen-plus"}');
  assert.equal(a.provider, 'dashscope');
  assert.equal(a.model, 'qwen-plus');
  assert.equal(a.apiKey, 'sk-abcdefgh12345678');

  // 下划线写法 + 从 capability 知道要装到哪
  const b = providers.parseImport('{"capability":"image","provider":"ark","api_key":"ark-xxxxxxxx12345678","model":"doubao-seedream-4-0-250828"}');
  assert.equal(b.provider, 'ark');
  assert.equal(b.apiKey, 'ark-xxxxxxxx12345678');
  assert.equal(b.capability, 'image');

  // 只有地址：从域名猜服务商
  const c = providers.parseImport('{"base_url":"https://ark.cn-beijing.volces.com/api/v3","api_key":"test-key-12345678"}');
  assert.equal(c.provider, 'ark', 'volces.com 要认成火山方舟');
  assert.equal(c.baseUrl, 'https://ark.cn-beijing.volces.com/api/v3');

  // curl 里抠 Key 和地址
  // 用合成 Key 做夹具：真实 Key 绝不写进源码（发布扫描 gate 会拦 sk- + 32hex）
  const d = providers.parseImport('curl https://api.deepseek.com/chat/completions -H "Authorization: Bearer sk-curlimportfixture000000000001"');
  assert.equal(d.provider, 'deepseek');
  assert.equal(d.apiKey, 'sk-curlimportfixture000000000001');

  // 空的时候要说人话，不能抛个 TypeError
  assert.throws(() => providers.parseImport('   '), /空/);
  assert.throws(() => providers.parseImport('{不是 JSON}'), /语法不对/);
});

test('能力清单：五项都在，且每项至少有一家能选', () => {
  for (const id of ['chat', 'image', 'tts', 'asr', 'vision']) {
    assert.ok(providers.CAPABILITIES[id], '缺能力 ' + id);
    assert.ok(providers.CAPABILITIES[id].label);
    assert.ok(Object.keys(providers.CAPABILITIES[id].providers).length > 0, id + ' 一家都没有');
  }
  // 语音合成必须有「不花钱」的选项，否则用户断网/欠费就没声了
  assert.ok(providers.CAPABILITIES.tts.providers.edge, 'TTS 要有 edge 免费兜底');
  assert.ok(providers.CAPABILITIES.tts.providers.sapi, 'TTS 要有 Windows 离线兜底');
  assert.equal(providers.KEY_PROVIDERS.ollama.needsKey, false, 'Ollama 不该要 Key');
});

test('capabilityCurrent：老的 image.provider / tts.engine 都能读出来', () => {
  const t = tempRoot({
    image: { provider: 'ark', model: 'doubao-seedream-4-0-250828', size: '2K' },
    tts: { engine: 'edge', voice: 'zh-CN-XiaoyiNeural' },
    vision: { provider: 'dashscope', model: 'qwen-vl-plus' },
  });
  try {
    const img = providers.capabilityCurrent(t.config, 'image');
    assert.equal(img.provider, 'ark');
    assert.equal(img.size, '2K');
    const ttsC = providers.capabilityCurrent(t.config, 'tts');
    assert.equal(ttsC.provider, 'edge');
    assert.equal(ttsC.voice, 'zh-CN-XiaoyiNeural');
    const vis = providers.capabilityCurrent(t.config, 'vision');
    assert.equal(vis.provider, 'dashscope');
    // 老配置没写 provider 时，从 baseUrl 猜
    const t2 = tempRoot({ vision: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4' } });
    try {
      assert.equal(providers.capabilityCurrent(t2.config, 'vision').provider, 'zhipu');
    } finally { t2.cleanup(); }
  } finally {
    t.cleanup();
  }
});

test('capabilityStatus：网页拿到的结构与 Key 来源都齐全，且绝不回明文', () => {
  const t = tempRoot(
    { image: { provider: 'dashscope' }, tts: { engine: 'dashscope' }, voice: {}, vision: {} },
    { providerKeys: { dashscope: 'sk-secret-value-1234567890' } }
  );
  try {
    const st = providers.capabilityStatus(t.config);
    assert.ok(st.capabilities.image);
    assert.equal(st.capabilities.image.keyPresent, true);
    assert.equal(st.capabilities.image.keyMasked, '****7890');
    // 整个返回体里不能出现明文 Key
    const dump = JSON.stringify(st);
    assert.ok(!dump.includes('sk-secret-value-1234567890'), '能力中心状态里漏了明文 Key');
    // 8 家服务商都要列出来给网页
    assert.equal(st.keyProviders.length, Object.keys(providers.KEY_PROVIDERS).length);
  } finally {
    t.cleanup();
  }
});

test('saveProviderKey：清空要把老的 keys / apiKey / visionApiKey 一起清掉', () => {
  const t = tempRoot({}, {
    provider: 'dashscope',
    apiKey: 'sk-old-llm',
    keys: { dashscope: 'sk-old-keys', zhipu: 'zk-keep' },
    visionProvider: 'dashscope',
    visionApiKey: 'sk-old-vision',
  });
  try {
    // 先清 dashscope
    providers.saveProviderKey(t.config, 'dashscope', '');
    const st = JSON.parse(fs.readFileSync(t.config.paths.settingsFile, 'utf8'));
    assert.ok(!(st.keys || {}).dashscope, 'keys 里的同名项没清掉');
    assert.equal(st.apiKey, undefined, 'settings.apiKey 还在的话会继续用旧 Key');
    assert.equal(st.visionApiKey, undefined, 'visionApiKey 是同一个服务商的，也该清');
    assert.equal(st.keys.zhipu, 'zk-keep', '别的服务商的 Key 不能误伤');
    // 再填一把新的
    const saved = providers.saveProviderKey(t.config, 'dashscope', 'sk-new-key-abcdefgh');
    assert.equal(saved.present, true);
    assert.equal(saved.masked, '****efgh');
    assert.equal(providers.readProviderKeys(t.config).dashscope, 'sk-new-key-abcdefgh');
  } finally {
    t.cleanup();
  }
});
