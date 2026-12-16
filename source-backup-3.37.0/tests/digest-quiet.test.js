'use strict';

/**
 * m01423：群消息汇总「在无聊天任务后 10 分钟再发送」。
 *
 * bridge 是 Python 脚本，跑起来要连微信 UI，测试里起不来；这里和
 * quote-custom-tts.test.js 一样，用源码断言锁「逻辑在不在 + 关键分支对不对」。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const bridge = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');
const cfg = fs.readFileSync(path.join(root, 'config.json'), 'utf8');
const dbg = fs.readFileSync(path.join(root, 'web', 'debug.html'), 'utf8');

test('默认安静时长是 10 分钟（不再是固定间隔 30 分钟）', () => {
  assert.match(bridge, /DIGEST_MINUTES = 10\b/, '桥接默认 10 分钟');
  assert.match(bridge, /_wechat\.get\("digestMinutes", 10\)/, '配置缺省值 10');
  assert.match(cfg, /"digestMinutes": 10,/, 'config.json 里也改成 10');
});

test('有「最后聊天活动时间」这个全局时钟，别人发消息就更新', () => {
  assert.match(bridge, /LAST_CHAT_ACTIVITY_TS = time\.time\(\)/, '要有全局活动时间戳');
  const at = bridge.indexOf('def on_message_inner(');
  const fn = bridge.slice(at, bridge.indexOf('def _arg_of(', at));
  assert.match(fn, /global LAST_CHAT_ACTIVITY_TS/, '处理消息要声明 global');
  // 更新发生在「跳过自己发的消息」之后、「过期消息」判断之前：别人的消息才计时
  const seg = bridge.slice(at, at + 1600);
  const selfIdx = seg.indexOf('if _sender == me:');
  const updIdx = seg.indexOf('LAST_CHAT_ACTIVITY_TS = time.time()');
  assert.ok(selfIdx > 0 && updIdx > selfIdx, '别人的消息（不是自己发的）才算聊天活动');
});

test('digest_watch 改成「安静满 X 分钟才发」，不再是固定间隔', () => {
  const at = bridge.indexOf('def digest_watch(');
  const fn = bridge.slice(at, bridge.indexOf('def explain_uia_failure()', at));
  // 判断依据是「距离最后聊天活动多久」，而不是「距离上次发汇总多久」
  assert.match(fn, /time\.time\(\) - LAST_CHAT_ACTIVITY_TS/, '要看最后聊天活动时间');
  assert.match(fn, /quiet_for < DIGEST_MINUTES \* 60/, '安静不足就继续等');
  assert.doesNotMatch(fn, /time\.time\(\) - last < DIGEST_MINUTES \* 60/, '旧的固定间隔判断要删掉');
  // 一轮「热闹 → 安静」只发一次
  assert.match(fn, /pending = True/, '期间有人说话就标记这轮有内容');
  assert.match(fn, /if not pending:/, '安静了但没新内容就不发');
  // 汇总的 since 用「上次汇总截止」，只发这之后的新消息
  assert.match(fn, /"since": int\(last_digest \* 1000\)/, 'since 用上次汇总时间');
});

test('网页说明同步改成「安静多久后发」，不是「回来时发」', () => {
  assert.match(dbg, /'wechat\.digestMinutes': \['安静多久后发消息汇总/, '调试台文案要跟新逻辑一致');
});

test('攒下的消息不满 digestMinCount 条就先不发，攒够再一次性发', () => {
  // 桥接默认阈值 40 条，配置可改
  assert.match(bridge, /DIGEST_MIN_COUNT = 40\b/, '桥接默认 40 条');
  assert.match(bridge, /_wechat\.get\("digestMinCount", 40\)/, '配置缺省 40');
  assert.match(cfg, /"digestMinCount": 40,/, 'config.json 里也有这个键');
  // digest_watch 里：count < 阈值 → 不发，且不动 last_digest（下一轮安静期还带这批旧消息）
  const at = bridge.indexOf('def digest_watch(');
  const fn = bridge.slice(at, bridge.indexOf('def explain_uia_failure()', at));
  assert.match(fn, /data\["count"\] < DIGEST_MIN_COUNT/, '按条数阈值判断');
  assert.doesNotMatch(fn, /data\["count"\] < DIGEST_MIN_COUNT[\s\S]{0,200}?last_digest = time\.time\(\)/, '不满阈值时不能推进 last_digest（否则这批消息就丢了）');
  assert.match(dbg, /'wechat\.digestMinCount': \['攒满多少条才发汇总/, '调试台要说明这个新键');
});
