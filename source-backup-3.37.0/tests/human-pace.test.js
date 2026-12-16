'use strict';

/**
 * 拟人节奏（m03322 / 3.9.6）：别一眼看出是脚本在发消息。
 *
 * 背景：以前每条消息都是「剪贴板瞬间出现 + 立刻回车」，气泡间隔固定 BUBBLE_GAP 秒。
 * 一秒钟丢出四五十个字、每条之间的停顿精确到小数点后一位 —— 这是最好认的脚本特征，
 * 也确实容易触发风控。现在加了四样东西：
 *   1. type_delay：按字数算一段「打字时间」，发之前先等
 *   2. human_pause("think")：收到消息先愣一下
 *   3. human_pause("bubble")：气泡间隔上下抖
 *   4. human_pause("attach")：文字到附件之间也抖
 *
 * bridge 是 Python 脚本，测试里起不来，所以这里既跑源码形状断言，
 * 也用 node 复刻一遍算法验抖动范围（两边公式必须一致）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');

function fnOf(start, end) {
  const at = src.indexOf(start);
  assert.ok(at > 0, `找不到 ${start}`);
  const stop = src.indexOf(end, at);
  assert.ok(stop > at, `找不到 ${start} 的结束标记 ${end}`);
  return src.slice(at, stop);
}

// —— 复刻 bridge 里的算法，用来验抖动范围 ——
function humanSpread(base, jitter) {
  if (base <= 0) return 0;
  const j = Math.min(0.9, Math.max(0, jitter));
  return Math.max(0, base * (1 - j) + Math.random() * base * 2 * j);
}
function typeDelay(text, msPerChar, jitter, capSec = 3.2) {
  const n = String(text || '').length;
  if (n <= 0) return 0;
  return Math.min(capSec, humanSpread((n * msPerChar) / 1000, jitter));
}

test('打字时间按字数算，长句有上限，短句不为 0', () => {
  // 10 个字 × 55ms ≈ 0.55 秒，抖 40% 落在 0.33~0.77
  for (let i = 0; i < 50; i += 1) {
    const d = typeDelay('一二三四五六七八九十', 55, 0.4);
    assert.ok(d >= 0.3 && d <= 0.8, `10 字该在 0.3~0.8 秒，实际 ${d.toFixed(2)}`);
  }
  // 长句封顶 TYPE_MAX_SEC（2026-11-15 从 4.5 收到 3.2）：不能一条消息傻等十秒。
  // 数字本身由 config 的 wechat.typeMaxSec 决定，桥接从那里读（见 tests/reply-latency.test.js）。
  const long = '啊'.repeat(300);
  for (let i = 0; i < 20; i += 1) {
    assert.ok(typeDelay(long, 55, 0.4) <= 3.2, '长句打字时间必须封顶 3.2 秒');
  }
  assert.equal(typeDelay('', 55, 0.4), 0, '空消息不该等');
});

test('抖动是真的：同样的输入会给出不同的停顿', () => {
  const seen = new Set();
  for (let i = 0; i < 30; i += 1) seen.add(typeDelay('你好呀', 55, 0.4).toFixed(4));
  assert.ok(seen.size > 10, '固定间隔是脚本特征，同样的文字必须给出不同停顿');
});

test('抖动幅度受控：jitter=0 时退化成固定值，jitter 越大散得越开', () => {
  const fixed = humanSpread(1, 0);
  assert.equal(fixed, 1, 'jitter=0 就不该抖');
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < 200; i += 1) {
    const v = humanSpread(1, 0.35);
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  assert.ok(lo >= 0.6 && hi <= 1.45, `35% 抖动该落在 0.65~1.35 附近，实际 ${lo.toFixed(2)}~${hi.toFixed(2)}`);
});

test('bridge 里的 human_spread / human_pause / type_delay 都在，且公式与测试一致', () => {
  const spread = fnOf('def human_spread(', 'def human_pause(');
  assert.match(spread, /random\.uniform\(lo, hi\)/, '抖动要真随机');
  assert.match(spread, /lo = b \* \(1\.0 - j\)/, '下界公式要对得上');
  assert.match(spread, /hi = b \* \(1\.0 \+ j\)/, '上界公式要对得上');

  const pause = fnOf('def human_pause(', 'def type_delay(');
  for (const kind of ['"bubble"', '"attach"', '"think"']) {
    assert.ok(pause.includes(kind), `human_pause 要认 ${kind} 这种停顿`);
  }
  assert.match(pause, /if not globals\(\)\.get\("HUMAN_PACE", True\)/, 'humanPace 关掉要能退回老行为');

  const td = fnOf('def type_delay(', 'def rate_guard(');
  assert.match(td, /len\(str\(text or ""\)\)/, '打字时间按字数算');
  // 封顶值改成从 config 读（TYPE_MAX_SEC，默认 3.2），但「必须有上限」这条不能丢
  assert.match(td, /min\(cap, human_spread\(n \* per, jit\)\)/, '打字时间要封顶，别把一条消息拖十秒');
  assert.match(td, /TYPE_MAX_SEC/, '封顶值要能配（wechat.typeMaxSec）');
});

test('气泡循环里真的用上了：先愣一下再打字，间隔也抖', () => {
  const loop = fnOf('for line in bubbles:', '表情包 / 语音条：文字说完再发附件');
  assert.match(loop, /human_pause\("think"\)/, '第一条之前要先愣一下');
  assert.match(loop, /_pause \+= type_delay\(line\)/, '发之前要等「打字时间」');
  assert.match(loop, /time\.sleep\(_pause\)/, '算出来的停顿得真的 sleep 掉');
  assert.match(loop, /time\.sleep\(human_pause\("bubble"\)\)/, '气泡间隔要走 human_pause');
  assert.doesNotMatch(loop, /time\.sleep\(BUBBLE_GAP\)/, '固定间隔要清掉');
});

test('文字到附件之间也不再固定 0.6 秒', () => {
  const tail = src.slice(src.indexOf('不认识的附件类型，跳过'));
  const seg = tail.slice(0, tail.indexOf('处理消息异常'));
  assert.match(seg, /time\.sleep\(human_pause\("attach"\)\)/, '附件之间的停顿要走 human_pause(attach)');
  assert.doesNotMatch(seg, /time\.sleep\(0\.6\)/, '固定 0.6 秒要清掉');
});

test('五个新配置项都在，且两份配置都带默认值', () => {
  for (const key of ['humanPace', 'typeMsPerChar', 'typeJitter', 'beforeTypeSec', 'bubbleJitter']) {
    assert.match(src, new RegExp(`_wechat\\.get\\("${key}"`), `桥接要读 wechat.${key}`);
    for (const name of ['config.json', 'config.example.json']) {
      const cfg = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
      assert.ok(cfg.wechat[key] !== undefined, `${name} 要有 wechat.${key}`);
      assert.ok(cfg.wechat['_' + key], `${name} 的 wechat.${key} 要带中文说明`);
    }
  }
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  assert.equal(cfg.wechat.humanPace, true, '默认开着：默认行为就该像真人');
  assert.ok(cfg.wechat.typeMsPerChar >= 20 && cfg.wechat.typeMsPerChar <= 200, '默认手速要在合理区间');
});

test('关掉 humanPace 会退回「固定间隔」，不至于让人没法排障', () => {
  const pause = fnOf('def human_pause(', 'def type_delay(');
  assert.match(pause, /if kind == "bubble":\s*\n\s*return float\(globals\(\)\.get\("BUBBLE_GAP"/,
    '关掉开关时气泡间隔要退回固定 BUBBLE_GAP');
  const td = fnOf('def type_delay(', 'def rate_guard(');
  assert.match(td, /if not globals\(\)\.get\("HUMAN_PACE", True\):\s*\n\s*return 0\.0/,
    '关掉开关时不该再等打字时间');
});

/* ---------------- 夜间静默 / 每分钟上限 / 不再丢消息 ---------------- */

test('夜间静默：默认 01:30-07:00，跨零点判得对，off 能关', () => {
  // 复刻 bridge 里的 parse_night_quiet / in_night_quiet（两边口径必须一致）
  function parse(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s || ['off', 'no', '0', 'false'].includes(s)) return null;
    const m = s.match(/^(\d{1,2}):(\d{2})\s*[-~～到至]\s*(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const [h1, m1, h2, m2] = m.slice(1).map(Number);
    if (h1 > 24 || h2 > 24 || m1 > 59 || m2 > 59) return null;
    const start = h1 * 60 + m1;
    const end = h2 * 60 + m2;
    return start === end ? null : [start, end];
  }
  function inside(win, hh, mm) {
    if (!win) return false;
    const t = hh * 60 + mm;
    return win[0] <= win[1] ? (t >= win[0] && t < win[1]) : (t >= win[0] || t < win[1]);
  }
  const win = parse('01:30-07:00');
  assert.ok(win);
  assert.equal(inside(win, 2, 0), true);
  assert.equal(inside(win, 1, 29), false);
  assert.equal(inside(win, 1, 30), true);
  assert.equal(inside(win, 6, 59), true);
  assert.equal(inside(win, 7, 0), false, '7 点整就算醒了');
  assert.equal(inside(win, 13, 0), false);
  assert.equal(parse('off'), null);
  assert.equal(parse(''), null);
});

test('bridge 源码：夜间静默 / 每分钟上限 / 间隔不足改为等待', () => {
  const src = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');
  assert.match(src, /NIGHT_QUIET_RAW = "01:30-07:00"/, '默认夜里要静默');
  assert.match(src, /def in_night_quiet\(/, '要能判断当前是不是静默时段');
  assert.match(src, /def is_master_username\(/, '主人要按 wxid 认，不能被静默挡住');
  assert.match(src, /if in_night_quiet\(\):/, '发送前要真的拦一道');
  assert.match(src, /wechat\.get\("maxRepliesPerMin"/, '每分钟上限要可配');
  assert.match(src, /def rate_guard\(chat_username, allow_wait=True\)/, 'rate_guard 要能选择等待');
  assert.match(src, /time\.sleep\(wait\)/, '差得不多就等够再发，不再直接丢消息');
});

test('bridge 源码：表情包白描不再说「刚刚新发了一个」', () => {
  const src = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');
  assert.doesNotMatch(src, /刚刚新发了一个表情包/);
  assert.match(src, /对方发来一张表情包，意思大概是/);
});
