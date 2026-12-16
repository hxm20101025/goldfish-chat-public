'use strict';

/**
 * 「找对话」这条路的四个坑（m00981 / m01641）。
 *
 * bridge 是 Python 脚本，跑起来要连微信 UI，测试里起不来，所以锁源码形状。
 * 每条断言都对应一次实测浪费：日志里那几次 19.9s / 27.7s / 45s 的发送。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
// 桥接脚本在 Windows 上是 CRLF；按 \n 写的断言（`try:\n  xxx`）会永远匹配不上，
// 以前这条测试就是因此一直红着 —— 统一成 LF 再比。
const src = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8')
  .replace(/\r\n/g, '\n');

function fnOf(start, end) {
  const at = src.indexOf(start);
  assert.ok(at > 0, `找不到 ${start}`);
  const stop = src.indexOf(end, at);
  assert.ok(stop > at, `找不到 ${start} 的结束标记 ${end}`);
  return src.slice(at, stop);
}

test('私聊读到垃圾名也要洗掉，不能拿 wechatu:wxid 去搜索框里搜', () => {
  const fn = fnOf('def display_name(', 'def aliases_for(');
  // 群聊走成员名单拼名字
  assert.match(fn, /if str\(username\)\.endswith\("@chatroom"\):/,
    '群聊分支要单独判');
  // 私聊走 contact.db 的 备注→昵称→微信号 逐个挑干净的
  assert.match(fn, /alt = resolve_contact_name\(db, username\) or ""/,
    '私聊必须改成走 resolve_contact_name，否则垃圾名原样留下');
  // 踩过的坑：以前不分群聊私聊一律拼成员名，私聊拼出空串 → 名字没被替换
  assert.ok(
    fn.indexOf('try:\n                    alt = resolve_contact_name') > 0,
    '私聊清洗要放在 else 分支里'
  );
});

test('UIA 读不到标题时，别把已经开对的会话当失败', () => {
  const fn = fnOf('def _keyboard_search_open(', 'def _open_chat_by_search(');
  assert.match(fn, /def _keyboard_search_open\(name, username=""\)/,
    '要带上 username 才能做数据库旁证');
  assert.match(fn, /title = uia_cur\(\)/);
  assert.match(fn, /if not title and username:/, '读不到标题且知道是谁时才旁证');
  assert.match(fn, /_keyboard_target_confident\(name, username\)/,
    'UIA 假死时用数据库确认会话已经切过去');
  // 确认到了就直接当成功，别再退回去走 40 秒的慢路径
  assert.match(fn, /return name/);
  // 确认不了仍要老实返回空串，交给上层
  assert.match(fn, /return title/);
});

test('开会话时要把 username 一路传下去', () => {
  const fn = fnOf('def _open_chat_by_search(', 'def keyboard_send(');
  assert.match(fn, /_keyboard_search_open\(name, username\)/,
    '候选名循环里必须把 username 传进去');
});

test('读不到标题的旁证不能瞎放行：三种情况都得覆盖', () => {
  const fn = fnOf('def _keyboard_target_confident(', 'def verify_sent_locally(');
  assert.match(fn, /if hit is None:/, '会话表里没有这个 wxid → 不能发');
  // 2026-11-22 改：原来这条断言锁的是 `last_time < 10.0`，那是**错的**。
  // db.get_sessions() 的 last_time 是「最后一条消息的时间」，微信打开会话刷新的是
  // sort_timestamp。拿 last_time 当「刚打开过」的证据，只要对方最近发过言就一直满足，
  // 等于没验 —— 任何一次搜错都会被判成「已切到目标会话」，接着往当时真正开着的
  // 会话里发（回错人）。所以这里改成锁 sort_timestamp，并明确禁止 last_time。
  assert.match(fn, /ts = _session_sort_ts\(key\)/,
    '「刚被打开过」必须读 sort_timestamp，不能读 last_time');
  assert.match(fn, /if ts and \(time\.time\(\) - ts\) < 20\.0:/,
    'sort_timestamp 在 20 秒内才算出证');
  assert.ok(!/\.get\(\s*["']last_time["']\s*\)/.test(fn),
    '不能再拿 last_time（最后一条消息时间）当「刚打开」的证据');
  assert.match(fn, /if str\(hit\.get\("draft"\) or ""\)\.strip\(\):/,
    '草稿里有内容也算');
  assert.match(fn, /return bool\(ALLOW_UNVERIFIED_KEYBOARD\)/,
    '兜底仍受 allowUnverifiedKeyboard 控制');
});
