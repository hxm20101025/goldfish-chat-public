'use strict';

/**
 * 音色样本：从一段录音里量基频，挑最接近的内置音色并给变调。
 * ffmpeg 那段跑不了（测试机上不保证有样本），这里只测纯计算和错误分支。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const vp = require('../src/voiceprint');

test('fitVoice：高音样本 → Cherry + 升调；低音样本 → Ethan + 降调', () => {
  const high = vp.fitVoice(320);
  assert.equal(high.voice, 'Cherry');
  assert.ok(high.pitch > 0, '比 Cherry 基准还高就该升调：' + JSON.stringify(high));

  const low = vp.fitVoice(105);
  assert.equal(low.voice, 'Ethan');
  assert.ok(low.pitch <= 0);

  const mid = vp.fitVoice(210);
  assert.ok(['Serena', 'Chelsie'].includes(mid.voice), '中音该落在两个女声之间：' + JSON.stringify(mid));
});

test('fitVoice：变调封顶 ±6 半音，不会把声音拉成怪物', () => {
  for (const hz of [60, 90, 150, 400, 800]) {
    const r = vp.fitVoice(hz);
    assert.ok(r.pitch >= -6 && r.pitch <= 6, `${hz}Hz → ${r.pitch} 半音超界`);
    assert.ok(['Cherry', 'Serena', 'Chelsie', 'Ethan'].includes(r.voice));
  }
  assert.deepEqual(vp.fitVoice(0), { voice: '', pitch: 0 }, '量不出音高就不动音色');
});

test('analyze：文件不存在 / 空文件 都给出人话错误，不抛异常', () => {
  const a = vp.analyze(path.join(__dirname, '__not_here__.wav'));
  assert.equal(a.ok, false);
  assert.match(a.error, /不见了/);
  const b = vp.analyze('');
  assert.equal(b.ok, false);
});

test('内置音色基准都在合理区间（用来算变调，写错会整段跑偏）', () => {
  for (const [name, hz] of Object.entries(vp.VOICE_BASE_F0)) {
    assert.ok(hz >= 90 && hz <= 340, `${name} 的基准 ${hz}Hz 不像人声`);
  }
  assert.ok(vp.VOICE_BASE_F0.Cherry > vp.VOICE_BASE_F0.Serena);
  assert.ok(vp.VOICE_BASE_F0.Serena > vp.VOICE_BASE_F0.Chelsie);
  assert.ok(vp.VOICE_BASE_F0.Chelsie > vp.VOICE_BASE_F0.Ethan);
});
