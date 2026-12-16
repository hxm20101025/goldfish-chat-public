'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tts = require('../src/tts');
const { startServer } = require('../server');

test('音色归一：小写自动纠正、zh-* 原样保留', () => {
  assert.equal(tts.normalizeVoice('serena'), 'Serena');
  assert.equal(tts.normalizeVoice('CHERRY'), 'Cherry');
  assert.equal(tts.normalizeVoice('zh-CN-XiaoyiNeural'), 'zh-CN-XiaoyiNeural');
  assert.equal(tts.normalizeVoice(''), '');
  assert.equal(tts.normalizeVoice('不存在'), '不存在');
});

test('语气归一：别名映射到正式语气，非语气返回空串', () => {
  assert.equal(tts.styleOf('撒娇'), '撒娇');
  assert.equal(tts.styleOf('嗲'), '撒娇');
  assert.equal(tts.styleOf('哭'), '委屈');
  assert.equal(tts.styleOf('晚安'), '困');
  assert.equal(tts.styleOf(''), '');
  assert.equal(tts.styleOf('随便'), '');
});

test('resolveVoiceSpec：音色 / 语气解析', () => {
  assert.deepEqual(tts.resolveVoiceSpec('撒娇'), { voice: '', style: '撒娇' });
  assert.deepEqual(tts.resolveVoiceSpec('Serena'), { voice: 'Serena', style: '' });
  assert.deepEqual(tts.resolveVoiceSpec('温柔少御音'), { voice: '', style: '' });
  assert.deepEqual(tts.resolveVoiceSpec(''), { voice: '', style: '' });
});

test('normalizeTts：补齐默认、纠错 voiceMode、归一 styleVoices', () => {
  const c = tts.normalizeTts({});
  assert.equal(c.voice, 'Cherry');
  assert.equal(c.voiceMode, 'fixed');
  assert.deepEqual(c.voices, []);
  assert.ok(c.styles['撒娇']);
  assert.ok(c.styles['正经']);

  const c2 = tts.normalizeTts({ voice: 'serena', voiceMode: 'bogus', voices: ['Cherry', 'Ethan'], styleVoices: { 撒娇: 'serena', _x: 'Cherry' } });
  assert.equal(c2.voice, 'Serena');
  assert.equal(c2.voiceMode, 'fixed', '非法 voiceMode 退回 fixed');
  assert.deepEqual(c2.voices, ['Cherry', 'Ethan']);
  assert.equal(c2.styleVoices['撒娇'], 'Serena');
  assert.ok(!c2.styleVoices['_x'], '下划线开头的不收');
});

test('pickVoice：标记点名 > 语气专属 > voiceMode', () => {
  const cfg = tts.normalizeTts({ voice: 'Cherry', styleVoices: { 撒娇: 'Serena' } });
  // 显式点名
  assert.equal(tts.pickVoice('Ethan', '', cfg), 'Ethan');
  // 不认识的显式名退回默认
  assert.equal(tts.pickVoice('温柔少御音', '', cfg), 'Cherry');
  // 语气专属音色
  assert.equal(tts.pickVoice(null, '撒娇', cfg), 'Serena');
  // 默认
  assert.equal(tts.pickVoice(null, '', cfg), 'Cherry');
});

test('pickVoice：rotate 按池轮换、random 在池内', () => {
  const cfg = tts.normalizeTts({ voiceMode: 'rotate', voices: ['Cherry', 'Serena', 'Ethan'] });
  const st = { i: 0 };
  const a = tts.pickVoice(null, '', cfg, st);
  const b = tts.pickVoice(null, '', cfg, st);
  const c = tts.pickVoice(null, '', cfg, st);
  assert.deepEqual([a, b, c], ['Cherry', 'Serena', 'Ethan']);

  const cfgR = tts.normalizeTts({ voiceMode: 'random', voices: ['Cherry', 'Serena'] });
  for (let i = 0; i < 20; i++) {
    assert.ok(['Cherry', 'Serena'].includes(tts.pickVoice(null, '', cfgR)));
  }
});

test('styleParams：语气变调叠加全局 pitch/speed/volume', () => {
  const base = tts.normalizeTts({});
  const p = tts.styleParams('困', base);
  assert.equal(p.pitch, -2.0);
  assert.ok(Math.abs(p.speed - 0.86) < 1e-9);
  assert.equal(p.volume, 0.9);
  assert.equal(p.changed, true);
  assert.match(p.filter, /降2.0/);

  // 全局微调叠加
  const tuned = tts.normalizeTts({ pitch: 1.0, speed: 1.1, volume: 1.2 });
  const p2 = tts.styleParams('撒娇', tuned);
  assert.equal(p2.pitch, 4.0);           // 3.0 + 1.0
  assert.ok(Math.abs(p2.speed - 0.98 * 1.1) < 1e-9);
  assert.ok(Math.abs(p2.volume - 1.2) < 1e-9);

  // 无语气 = 不变调
  const p3 = tts.styleParams('', base);
  assert.equal(p3.changed, false);
  assert.equal(p3.filter, '不变调');
});

test('splitVoiceSpec：拆出要念的话和语气/音色', () => {
  assert.deepEqual(tts.splitVoiceSpec('[[语音:主人晚安|撒娇]]'), { say: '主人晚安', spec: '撒娇' });
  assert.deepEqual(tts.splitVoiceSpec('[[语音:晚安|Serena]]'), { say: '晚安', spec: 'Serena' });
  assert.deepEqual(tts.splitVoiceSpec('[[语音:你好]]'), { say: '你好', spec: '' });
  assert.deepEqual(tts.splitVoiceSpec('普通一句话'), { say: '普通一句话', spec: '' });
});

test('preview：端到端算出最终音色 + 变调', () => {
  const r = tts.preview('[[语音:主人晚安|撒娇]]');
  assert.equal(r.say, '主人晚安');
  assert.equal(r.style, '撒娇');
  assert.equal(r.voice, 'Cherry');
  assert.ok(r.changed);
});

test('接口：/api/tts/voices 返回音色池与默认值，/api/tts/audio 拒绝非法文件名', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-tts-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ server: { port: 0, openBrowser: false } }));
  const app = await startServer({ root, env: {}, port: 0, openBrowser: false });
  try {
    const v = await (await fetch(app.url + '/api/tts/voices')).json();
    assert.equal(v.ok, true);
    assert.equal(v.voice, 'Cherry');
    assert.equal(v.voiceMode, 'fixed');
    assert.ok(Array.isArray(v.known) && v.known.includes('Cherry'));
    assert.ok(v.styles && v.styles['撒娇'], '要带语气表');
    assert.equal(typeof v.enabled, 'boolean');
    assert.equal(v.engine, 'auto', '默认引擎 auto（自定义API配了才上 → 阿里云 → edge → 离线）');

    // 非法文件名被拦
    const bad = await fetch(app.url + '/api/tts/audio?f=..%2F..%2Fconfig.json');
    assert.equal(bad.status, 400);
    // 不存在的音频返回 404
    const miss = await fetch(app.url + '/api/tts/audio?f=not_exist.wav');
    assert.equal(miss.status, 404);
  } finally {
    await app.close();
  }
});

test('语音页：保存/试听按钮不能被「真人试听清单」接口拖住（否则音色存不了）', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'tts.html'), 'utf8');
  const script = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  const loadFn = script.slice(script.indexOf('async function load()'), script.indexOf('function renderStats'))
    .replace(/\/\/.*$/gm, ''); // 去掉行注释：注释里也写了 loadQa()，别被它带偏
  const posEnable = loadFn.indexOf("$('btnSave').disabled = false");
  const posQa = loadFn.indexOf('loadQa()');
  assert.ok(posEnable > 0, 'load() 里要放开保存按钮');
  assert.ok(posQa > 0, 'load() 里要加载试听清单');
  // 关键：放开按钮必须发生在等待清单之前（清单是次要功能，不能挡住主流程）
  assert.ok(posEnable < posQa, 'btnSave .enable 必须排在 loadQa() 之前，否则清单接口慢/挂时保存按钮一直灰着');
  assert.ok(!/await\s+loadQa\(\)/.test(loadFn), 'load() 里不能 await loadQa()，它是次要接口');
});

test('自定义 TTS API：配置键齐全，Key 在网页上只显示「配没配」', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-tts-custom-'));
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    server: { port: 0, openBrowser: false },
    tts: { customUrl: 'http://127.0.0.1:9999/tts', customApiKey: 'sk-secret', customVoice: '我的音色', engine: 'custom' },
  }));
  const app = await startServer({ root, env: {}, port: 0, openBrowser: false });
  try {
    const v = await (await fetch(app.url + '/api/tts/voices')).json();
    assert.equal(v.engine, 'custom');
    const cfg = await (await fetch(app.url + '/api/config')).json();
    const t = cfg.config.tts || {};
    assert.equal(t.customUrl, 'http://127.0.0.1:9999/tts', '地址要能读出来');
    assert.equal(t.customVoice, '我的音色', '音色名要能读出来');
    assert.equal(t.customApiKey, '', '密钥不能回显');
    assert.equal(cfg.secrets['tts.customApiKey'], true, '但要说清楚配没配');
  } finally {
    await app.close();
  }
});
