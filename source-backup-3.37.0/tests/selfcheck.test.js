'use strict';

/**
 * 一键自检（全套）的回归检查：
 *   - 「一键修复并自检.bat」必须是中文、CRLF，并且调用 scripts/selfcheck.py
 *   - selfcheck.py 把 语音合成 / 语音识别 / 看图 / 微信发送 放在一起检查
 *   - doctor（server.js --doctor）里也有语音/看图/表情包的静态体检项
 *   - 桥接的音色名会归一化（serena → Serena），qwen3-tts 官方音色表齐全
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('selfcheck.py 存在，且语音/看图/微信检查都在里面', () => {
  const src = read('scripts/selfcheck.py');
  assert.match(src, /check_env/, '要有环境检查');
  assert.match(src, /check_tts_and_asr/, '要有语音合成+语音识别闭环');
  assert.match(src, /check_vision/, '要有看图检查');
  assert.match(src, /check_wechat/, '要有微信发送检查');
  assert.match(src, /--skip-wechat/, '要支持无人值守时跳过微信');
});

test('「一键修复并自检.bat」是中文的，且跑的是统一自检脚本', () => {
  const bat = read('一键修复并自检.bat');
  assert.match(bat, /鲸鲸 · 一键修复并自检/, '横幅要是中文');
  assert.doesNotMatch(bat, /UIA send self-test/, '旧的英文横幅要清掉');
  assert.match(bat, /scripts\\selfcheck\.py/, '要调用 scripts\\selfcheck.py');
  // CRLF 由 scripts.test.js 的「所有 .bat 都用 CRLF」统一把关
});

test('doctor 里能一眼看到语音合成 / 语音识别 / 看图 / 表情包素材', () => {
  const src = read('server.js');
  assert.match(src, /push\(\s*'语音合成'/, 'doctor 要有「语音合成」检查项');
  assert.match(src, /push\(\s*'语音识别'/, 'doctor 要有「语音识别」检查项');
  assert.match(src, /push\(\s*'看图'/, 'doctor 要有「看图」检查项');
  assert.match(src, /push\(\s*'表情包素材'/, 'doctor 要有「表情包素材」检查项');
});

test('vision-selftest.js 存在且用内置测试图真调视觉模型', () => {
  const src = read('scripts/vision-selftest.js');
  assert.match(src, /vision\.TEST_IMAGE/, '要用内置测试图');
  assert.match(src, /vision\.describe/, '要真调 describe');
});

test('桥接会把音色名归一化，qwen3-tts 官方音色齐全', () => {
  const src = read('examples/wechatauto_bridge.py');
  for (const v of ['Cherry', 'Serena', 'Chelsie', 'Ethan']) {
    assert.match(src, new RegExp('"' + v.toLowerCase() + '": "' + v + '"'), '音色表里要有 ' + v);
  }
  assert.match(src, /def normalize_tts_voice/, '要有音色归一化函数');
  assert.match(src, /return normalize_tts_voice\(explicit\)/, 'pick_voice 要归一点名的音色');
  assert.match(src, /normalize_tts_voice\(voice or TTS_VOICE\)/, 'dashscope 合成要归一音色');
});

test('config.json 里配的音色都在 qwen3-tts 官方列表里', () => {
  const cfg = JSON.parse(read('config.json'));
  const known = ['Cherry', 'Serena', 'Chelsie', 'Ethan'];
  const voice = (cfg.tts && cfg.tts.voice) || '';
  assert.ok(!voice || known.includes(voice), 'tts.voice=' + voice + ' 不在官方音色表里');
  for (const v of (cfg.tts && cfg.tts.voices) || []) {
    assert.ok(known.includes(v), 'tts.voices 里的 ' + v + ' 不在官方音色表里');
  }
});
