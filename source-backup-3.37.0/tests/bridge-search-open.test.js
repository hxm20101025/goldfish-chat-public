'use strict';

/**
 * m01839：切会话不再靠鼠标点结果 cell，改成「搜索框 + 回车」。
 *
 * 为什么用源码断言：bridge 是 Python 脚本，跑起来要连微信 UI，测试里起不来。
 * 这里锁的是「键盘搜索开会话这条路径存在 + 被提到 UIA 点 cell 之前」。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const bridge = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');

test('有键盘搜索开会话函数：先确认搜索框真的打开，再粘贴、再回车', () => {
  assert.match(bridge, /def _keyboard_search_open\(name, username=""/, '要有键盘搜索开会话函数');
  const at = bridge.indexOf('def _keyboard_search_open(');
  const fn = bridge.slice(at, bridge.indexOf('def keyboard_send(', at));
  // 2026-11-15：不许再盲按 Ctrl+F（实测在这台机器的微信 4.x 上根本不打开搜索框，
  // 于是粘贴+回车把会话名当消息发进了私聊）。现在必须先调 _open_search_box，
  // 它带截图确认；打不开就直接放弃这条，绝不回车。
  assert.match(fn, /_open_search_box\(hwnd\)/, '要调打开搜索框并确认的助手');
  assert.ok(!/tap\(ord\("F"\), \(win32con\.VK_CONTROL,\)\)/.test(fn),
    '不许在本体里盲按 Ctrl+F（要交给 _open_search_box 试并验证）');
  assert.match(fn, /set_clip\(name\)/, '把名字贴进搜索框');
  assert.match(fn, /VK_RETURN/, '回车打开第一个结果');
  assert.match(fn, /_chat_input_band\(W, H\)/, '要判断名字有没有落进聊天输入框');
  // 走键盘，绝不鼠标点 cell（注意：docstring 里会提到 _click_ctrl 当反例，所以只查真实调用）
  assert.ok(fn.indexOf('._click_ctrl(') === -1, '这条路径不能碰鼠标点击');
});

test('打开搜索框：Ctrl+F 失败就点搜索框，两种都要截图确认', () => {
  const at = bridge.indexOf('def _open_search_box(');
  assert.ok(at > 0, '要有 _open_search_box');
  const fn = bridge.slice(at, bridge.indexOf('def _keyboard_search_open(', at));
  assert.match(fn, /opened_after\(ctrl_f,/, '先试 Ctrl+F');
  assert.match(fn, /opened_after\(click_pt,/, '不行就点搜索框');
  assert.match(fn, /_region_diff\(base, now, band\) >= 5\.0/, '要用灰度差确认下拉真的展开了');
  assert.match(fn, /_ensure_wechat_front\(hwnd\)/, '像素判断前必须确认微信真的在屏幕上');
});

test('微信收进托盘时不许做像素判断（否则量的是别的窗口）', () => {
  const at = bridge.indexOf('def _wechat_on_screen(');
  assert.ok(at > 0, '要有 _wechat_on_screen');
  const fn = bridge.slice(at, bridge.indexOf('def _ensure_wechat_front(', at));
  assert.match(fn, /IsWindowVisible\(hwnd\)/, '要判可见');
  assert.match(fn, /IsIconic\(hwnd\)/, '要判最小化');
  const at2 = bridge.indexOf('def _win_client_rect(');
  const fn2 = bridge.slice(at2, bridge.indexOf('def _shot_region(', at2));
  assert.match(fn2, /ClientToScreen\(hwnd/, '坐标要用客户区原点，不是窗口外框');
});

test('搜索开会话要校验标题，开错就换下一个候选', () => {
  const at = bridge.indexOf('def _open_chat_by_search(');
  const fn = bridge.slice(at, bridge.indexOf('def keyboard_send(', at));
  assert.match(fn, /title_matches\(opened, who\)/, '打开后要校验是不是目标会话');
  // 没起名的群，标题是成员名单串且天天变：要靠成员重合度再兜一层，
  // 否则「群开对了」也会被判成开错人（实测 54 次，每次白费 20 秒）。
  assert.match(fn, /_looks_like_same_group\(opened, username\)/, '群名对不上要按成员重合度判定');
  assert.match(fn, /VK_ESCAPE/, '开错要按 Esc 关掉');
});

test('uia_send 里键盘搜索优先于 UIA open_chat', () => {
  const at = bridge.indexOf('def uia_send(');
  const fn = bridge.slice(at, bridge.indexOf('def recover_uia(', at));
  const bySearch = fn.indexOf('_open_chat_by_search(who, keys, username)');
  const byUia = fn.indexOf('lambda: u.open_chat(keys)');
  assert.ok(bySearch > 0, 'uia_send 要走键盘搜索');
  assert.ok(byUia > 0, 'UIA open_chat 仍是兜底');
  assert.ok(bySearch < byUia, '键盘搜索要先于 UIA 点 cell');
});

test('语音条切会话也优先键盘搜索', () => {
  const at = bridge.indexOf('def _ensure_chat_open_impl(');
  const fn = bridge.slice(at, bridge.indexOf('def attachment_ok(', at));
  const bySearch = fn.indexOf('_open_chat_by_search(who, aliases_for(username, who), username)');
  const byUia = fn.indexOf('lambda: u.open_chat(target)');
  assert.ok(bySearch > 0, '语音条切会话要走键盘搜索');
  assert.ok(byUia > 0, 'UIA open_chat 仍是语音条切会话的兜底');
  assert.ok(bySearch < byUia, '键盘搜索要先于 UIA 点 cell');
});
