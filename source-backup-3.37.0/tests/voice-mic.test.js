'use strict';
/**
 * 3.6.0：语音条必须走「模拟麦克风 / 按住说话」，不再自动发 .wav 文件。
 * 桥接是 Python，这里做源码级回归；真正的设备枚举在 --list-audio 里自检。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadConfig } = require('../src/config');

const root = path.resolve(__dirname, '..');
const bridge = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');

test('默认只走真语音条：voiceSend 缺省 = mic，且不再自动退成 mp3 文件', () => {
  assert.match(bridge, /VOICE_SEND = str\(_wsc_cfg\.get\("voiceSend"\) or "mic"\)/);
  // 2026-11-20：发 mp3 那条路会卡 150 秒（UIA 假死），语音没发成还把整条回复堵死
  assert.match(bridge, /if VOICE_SEND == "auto":[\s\S]{0,200}VOICE_AUTO = False/);
  assert.match(bridge, /_wsc_cfg\.get\("voiceFallbackFile", False\)/);
});

test('模拟麦克风：按住右 Alt + 虚拟声卡设备 id 都真的用上了', () => {
  assert.match(bridge, /def play_wav_to_device\(wav_path, device_id/);
  assert.match(bridge, /play_wav_to_device\(\s*\n?\s*wav_path, play_device/);
  // 语音条入口 = 按住右 Alt（旧代码点左侧麦克风，那是「语音输入」，只转文字）
  assert.match(bridge, /def key_alt\(down\)/);
  assert.match(bridge, /key_alt\(True\)/);
  assert.match(bridge, /key_alt\(False\)/);
  // 录音那几秒把默认录音设备切到 CABLE Output，松手立刻切回
  assert.match(bridge, /mic_switched = switch_default_mic\(MIC_REC_NAME\)/);
  assert.match(bridge, /restore_default_mic\(\)/);
  // 工具栏定位还在（表情包要用），但不再靠它点麦克风
  assert.match(bridge, /def toolbar_buttons\(clusters, W\)/);
  assert.match(bridge, /def toolbar_emoji_x\(clusters, W\)/);
  assert.doesNotMatch(bridge, /def _hold_record/);
  // 退出前兜底松一次鼠标左键：进程被打断时不能让桌面卡在「按下」状态
  assert.match(bridge, /def release_mouse_stuck/);
  assert.match(bridge, /_atexit\.register\(release_mouse_stuck\)/);
});

test('virtual 模式没装虚拟声卡：这条不发，也不外放、不改发文件', () => {
  assert.match(bridge, /return "none", None, "没找到虚拟声卡/);
  assert.match(bridge, /不会改发音频文件/);
  assert.match(bridge, /if route == "none":/);
});

test('录音失败：auto 会退成音频文件，显式 mic 仍然只报错不发文件', () => {
  assert.match(bridge, /按当前配置（voiceSend=%s，voiceFallbackFile=false）不会退化成音频文件/);
  // auto 分支：VOICE_AUTO 或 VOICE_FALLBACK_FILE 任一为真才退
  assert.match(bridge, /if VOICE_AUTO or VOICE_FALLBACK_FILE:/);
  assert.match(bridge, /退成发音频文件/);
  // 显式 mic + voiceFallbackFile=false 时仍然保持老行为：只打日志
  assert.match(bridge, /voiceFallbackFile=false）不会退化成音频文件/);
});

test('没装虚拟声卡只提醒一次，避免每条语音刷屏', () => {
  assert.match(bridge, /_VIRTUAL_MIC_WARNED/);
  assert.match(bridge, /def _warn_no_virtual_mic\(\)/);
  assert.match(bridge, /setup-virtual-mic\.ps1/);
});

test('显式 voiceSend=file 才会发文件，且不会被 micMode=auto 抢回录音', () => {
  assert.match(bridge, /if VOICE_SEND == "file":/);
  assert.match(bridge, /route, play_dev, note = "file", None, "配置 voiceSend=file，直接发音频文件"/);
});

test('收藏表情入口：把图发到文件传输助手，提示右键「添加表情」', () => {
  assert.match(bridge, /"--add-favorite"/);
  assert.match(bridge, /添加表情/);
  assert.match(bridge, /\[\[表情:收藏\]\]/);
});

test('config.json / config.example.json 的默认值同步为 mic + 不自动发文件', () => {
  const cfg = loadConfig({ root, env: {} });
  assert.equal(cfg.wechat.voiceSend, 'mic');
  assert.equal(cfg.wechat.voiceFallbackFile, false);
  const example = JSON.parse(fs.readFileSync(path.join(root, 'config.example.json'), 'utf8'));
  assert.equal(example.wechat.voiceSend, 'mic');
  assert.equal(example.wechat.voiceFallbackFile, false);
  assert.match(String(example.wechat._voiceSend || ''), /右 Alt|录音/);
  assert.match(String(example.wechat._micMode || ''), /模拟麦克风/);
});
