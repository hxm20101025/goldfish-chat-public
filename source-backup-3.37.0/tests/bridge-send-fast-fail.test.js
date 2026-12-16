'use strict';

/**
 * m01840：发送慢/卡的三个真凶，都在桥接里，都要有回归锁。
 *
 * 为什么用源码断言：bridge 是 Python 脚本，跑起来要连微信 UI，测试里起不来。
 * 这里锁的是「别再退回到那些空转路径」，不是锁具体实现细节。
 *
 * 实测数据（data/wechat-bridge-4x.log，1975 次发送成功）：
 *   - 发送耗时中位数 3.5s，P90 10.7s，最坏 990s
 *   - 进键盘兜底 409 次，其中 375 次因为「UIA 读不到标题」自杀，只有 23 次成功
 *   - 「打开的是 A，不是要发的 B」54 次，全部是没起名的群（B 是 xxx@chatroom）
 *   - 「微信窗口调整」661 次，其中 9/10 是 864x608 → 864x608（尺寸没变还调）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const bridgePath = path.join(root, 'examples', 'wechatauto_bridge.py');
const bridge = fs.readFileSync(bridgePath, 'utf8');

function fnOf(name, endMarker) {
  const at = bridge.indexOf('def ' + name + '(');
  assert.ok(at > 0, `找不到 ${name}`);
  const end = bridge.indexOf(endMarker, at);
  assert.ok(end > at, `${name} 的结束标记 ${endMarker} 没找到`);
  return bridge.slice(at, end);
}

test('窗口已到目标尺寸就不再调 —— 别每条消息白等 0.8 秒', () => {
  const fn = fnOf('normalize_window', 'def with_window_on_top(');
  // 必须有一个「已经在目标尺寸就 return」的早退，而且在 SetWindowPos 之前
  const earlyReturn = fn.indexOf('at_target and inside');
  const setPos = fn.indexOf('SetWindowPos');
  assert.ok(earlyReturn > 0, '要有「已达标就不动」的判断');
  assert.ok(setPos > earlyReturn, '早退必须在 SetWindowPos 之前');
  // 阈值不能再是硬编码的 1080/760：小屏幕上目标尺寸被 sw-160 夹小，
  // 硬编码阈值恒为真 → 每次发送都「864x608 → 864x608」白调一遍
  assert.ok(
    !/need = w < 1080 or h < 760/.test(fn),
    '不能再拿硬编码 1080x760 当达标阈值（和 min(1320, sw-160) 互相矛盾）',
  );
  assert.match(fn, /min_w, min_h = min\(1080, tw\), min\(760, th\)/, '阈值要由目标尺寸推导');
});

test('名字对不上就别再重试、别再兜底 —— 那 20 秒注定白花', () => {
  // uia_send 里判定「开错会话」时要记下原因
  const uia = fnOf('uia_send', 'def recover_uia(');
  assert.match(uia, /_SEND_FAIL\["why"\] = "wrong-chat"/, '开错会话要标记原因');
  // _send_text_impl 里遇到这个原因要立刻收工
  const impl = fnOf('_send_text_impl', 'def send_at(');
  assert.match(impl, /_SEND_FAIL\.get\("why"\) == "wrong-chat"/, '上层要识别这个原因');
  const bail = impl.indexOf('_SEND_FAIL.get("why") == "wrong-chat"');
  const recover = impl.indexOf('recover_uia("发送失败" if uia_available');
  assert.ok(bail > 0, '要有「名字对不上就放弃」的分支');
  assert.ok(bail < recover, '放弃必须发生在重激活/兜底之前');
});

test('键盘通道不能用「UIA 读不到标题」自杀', () => {
  const fn = fnOf('keyboard_send', 'def send_text(');
  // 原来的写法：读不到标题 → 直接 return False（409 次里 375 次死在这）
  assert.ok(
    !/elif not ALLOW_UNVERIFIED_KEYBOARD:\s*\n\s*tap\(win32con\.VK_ESCAPE\)\s*\n\s*log\("键盘通道：UIA 读不到当前会话，无法确认发给谁/.test(fn),
    '读不到标题时不能无条件放弃',
  );
  assert.match(fn, /_keyboard_target_confident\(/, '要改用不依赖 accessibility 的旁证');
});

test('没起名的群要按成员重合度认，不然「群开对了」也被判成开错人', () => {
  const fn = fnOf('_looks_like_same_group', 'def title_matches(');
  assert.match(fn, /endswith\("@chatroom"\)/, '只对群做这个判断');
  assert.match(fn, /same >= 0\.5 \* min\(/, '按重合比例判定，不是要求完全相等');
  assert.match(fn, /if same < 2:\s*\n\s*return False/, '至少要有 2 个成员名对上才认');
  // 三个校验点都要接上
  const uia = fnOf('uia_send', 'def recover_uia(');
  assert.match(uia, /_looks_like_same_group\(cur, username\)/, '打开前校验要接');
  assert.match(uia, /_looks_like_same_group\(opened, username\)/, '打开后复核要接');
  const kb = fnOf('keyboard_send', 'def send_text(');
  assert.match(kb, /_looks_like_same_group\(cur_title, chat_username\)/, '键盘通道校验要接');
});

test('没起名的群，会话名要拼成员名单，不能拿 xxx@chatroom 去搜', () => {
  const fn = fnOf('display_name', 'alias_cache');
  assert.match(fn, /endswith\("@chatroom"\)/, '识别出「群名查不到、回退成 wxid」的情况');
  assert.match(fn, /"、"\.join\(nicks\)/, '要按微信会话列表那样用「、」把成员名连起来');
  assert.ok(
    fn.indexOf('"、".join(nicks)') > 0,
    '只取第一个成员名是搜不到的（实测列表行是全部成员名连起来）',
  );
});

test('db.get_sessions 要带 draft 字段（UIA 哑了时的旁证）', () => {
  const dbPath = path.join(root, 'runtime', 'python', 'Lib', 'site-packages', 'wechatauto', 'db.py');
  if (!fs.existsSync(dbPath)) {
    // 打包环境里运行时库路径可能不同，跳过而不是误报失败
    return;
  }
  const db = fs.readFileSync(dbPath, 'utf8');
  const at = db.indexOf('def get_sessions(');
  assert.ok(at > 0, '要有 get_sessions');
  const fn = db.slice(at, db.indexOf('def search_contact(', at));
  assert.match(fn, /draft/, '要读取 draft 列');
  assert.match(fn, /sqlite3\.OperationalError/, '老库没有 draft 列时要能降级');
});

test('一条消息不能占着队列等两分钟 —— 超时上限要收紧', () => {
  // 原来 UI_TIMEOUT_TEXT = 120：卡到 20 秒以上的 71 条最后全部是「发送最终失败」，
  // 继续等只是在占 send_lock + 堵这个会话后面的消息。
  assert.match(bridge, /UI_TIMEOUT_TEXT = 45\.0/, '文字发送超时要收到 45 秒');
  assert.ok(!/UI_TIMEOUT_TEXT = 120\.0/.test(bridge), '不能再是 120 秒');
  // 附件不能跟着一刀切：语音条按真实时长录（tts.maxChars 60 ≈ 40~60 秒）
  assert.match(bridge, /UI_TIMEOUT_ATTACH = 150\.0/, '语音条超时要保持宽松');
});

test('UIA 自己抽风不该把会话拉黑 15 分钟 —— 要分级', () => {
  assert.match(bridge, /DEAD_TTL_TRANSIENT = /, '要有「短停」这一档');
  const fn = fnOf('mark_dead', 'def _member_roster(');
  assert.match(fn, /transient=False/, 'mark_dead 要能区分');
  assert.match(fn, /ttl = DEAD_TTL_TRANSIENT if transient else DEAD_TTL/, '按原因选时长');
  assert.match(fn, /max\(prev, time\.time\(\) \+ ttl\)/, '小抽风不能缩短已有的重罚');
  // 「连续发送失败」是 UIA 故障，走短停；另外三处是真会话问题，保持长停
  const impl = fnOf('_send_text_impl', 'def send_at(');
  assert.match(impl, /mark_dead\(chat_username, "连续发送失败", transient=True\)/, '连败要走短停');
  assert.equal(
    (bridge.match(/mark_dead\(chat_username, "群里已经没有我了"\)/g) || []).length, 1,
    '「群里已经没有我了」保持长停',
  );
  assert.equal(
    (bridge.match(/mark_dead\(chat_username, "连续两次发完在目标会话里查不到"\)/g) || []).length, 1,
    '「发完查不到」保持长停',
  );
});
