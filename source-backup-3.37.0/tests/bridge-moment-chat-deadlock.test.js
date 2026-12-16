'use strict';

/**
 * 2026-12-13：修复「写朋友圈时聊天发消息卡住」的回归锁。
 *
 * 根因（源码级证据）：
 *   - action_watch 在【后台线程】send_lock.acquire(timeout=120) 后跑 publish_moment
 *   - publish_moment → ui_call → 投递到【UI 线程】
 *   - 聊天 _send_text_impl 在【UI 线程内】也 with send_lock
 *   → 一条消息在闸门关闭前溜进发送链路，就形成：
 *       UI 线程等 send_lock（动作线程持有着）
 *       动作线程等 UI 线程跑 publish_moment
 *     = 锁顺序反转死锁，卡 120~180 秒。
 *
 * 返工（2026-12-13 第二轮）：原修复把等待放在 _deliver 里 `while action_busy():
 *   time.sleep`，会占住 executor(max_workers=4) 的一个 worker 最长 300 秒；
 *   4 群并发即可耗尽线程池。现改为「专用延迟发送队列」：动作忙时 _emit_reply
 *   把 ctx 投递到 DEFERRED_Q 立即返回（释放 worker），由独立守护线程
 *   _deferred_worker（name=whale-deferred-reply）轮询等待后 force 重新发出。
 *
 * 修复要点：
 *   1) action_watch 不再跨线程持 send_lock；
 *   2) 动作期间消息不再「直接丢弃」，也不在发送线程原地等 —— 投递到专用延迟队列；
 *   3) 等待有上限（ACTION_REPLY_WAIT_MAX），超时按正常 UI 链路发送并记真实日志
 *      （不再声称「绝不丢消息」：UITimeout 仍可能让发送失败）。
 *
 * 和 bridge-send-fast-fail.test.js 一样用源码断言：bridge 是 Python UIA 脚本，
 * 测试环境起不来微信，锁的是「别再退回这些空转/死锁路径」。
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

// 断言「代码」时去掉注释行——注释里会解释旧 bug（含 send_lock.acquire 字样），
// 不能让说明文字把回归锁自己绊倒。
function stripComments(code) {
  return code.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
}

test('1) action_watch 不得在后台线程获取 send_lock（死锁根因已移除）', () => {
  const aw = stripComments(fnOf('action_watch', 'def moments_watch('));
  assert.ok(
    !/send_lock\.acquire\(/.test(aw),
    'action_watch 不能再调用 send_lock.acquire —— 这是跨线程持锁死锁的根因',
  );
  assert.ok(
    !/send_lock\.release\(/.test(aw),
    'action_watch 不能再 release send_lock（既然没 acquire）',
  );
  // 动作仍然受 action_busy 闸门保护
  assert.match(aw, /action_enter\(\)/, '动作仍要 action_enter，让聊天知道动作进行中');
  assert.match(aw, /action_leave\(\)/, '动作结束仍要 action_leave');
});

test('2) 动作期间不原地等待：_emit_reply 把 ctx 投递到 DEFERRED_Q 立即返回', () => {
  // 发送逻辑已抽出为独立函数 _emit_reply(ctx)
  const emit = fnOf('_emit_reply', 'def _deliver(');
  const emitCode = stripComments(emit);
  // 动作闸门在 _emit_reply 开头、紧邻实际发送前
  assert.match(
    emitCode,
    /if not force and action_busy\(\):/,
    '_emit_reply 开头应有 `if not force and action_busy()` 闸门',
  );
  const busyAt = emitCode.indexOf('if not force and action_busy():');
  const busyBlock = emitCode.slice(busyAt, busyAt + 400);
  assert.match(busyBlock, /DEFERRED_Q\.put\(ctx\)/, '忙时应把 ctx 投递到 DEFERRED_Q');
  assert.match(busyBlock, /return\b/, '投递后应立即 return，释放 executor worker');
  assert.ok(
    !/只收不回/.test(emitCode),
    '不能再有「只收不回」的直接丢弃分支',
  );
  // 关键：_deliver 里不得再有 while action_busy() 原地等待
  const deliver = fnOf('_deliver', 'def _arg_of(');
  const deliverCode = stripComments(deliver);
  assert.ok(
    !/while\s+action_busy\(\)/.test(deliverCode),
    '_deliver 里不能再有 while action_busy() 原地等待（会占 executor worker）',
  );
  assert.ok(
    !/DEFERRED_Q/.test(deliverCode) || /_emit_reply\(ctx\)/.test(deliverCode),
    '_deliver 只负责组装 ctx 并调用 _emit_reply，不等动作',
  );
  assert.match(deliverCode, /_emit_reply\(ctx\)/, '_deliver 应调用 _emit_reply(ctx)');
  // 等待分支不能碰 send_lock（否则又变回死锁）
  assert.ok(!/send_lock/.test(busyBlock), '投递分支里不能碰 send_lock');
});

test('3) 专用延迟线程独立等待、超时 force 发出；不占 executor 槽位', () => {
  assert.match(
    bridge,
    /ACTION_REPLY_WAIT_MAX\s*=\s*[\d.]+/,
    '要定义动作回复等待上限常量',
  );
  assert.match(bridge, /DEFERRED_Q\s*=\s*queue\.Queue\(\)/, '要定义专用延迟队列 DEFERRED_Q');
  // 专用守护线程定义：_deferred_worker + 独立 Thread（不是 executor.submit）
  const worker = fnOf('_deferred_worker', 'def _drain_chat(');
  const workerCode = stripComments(worker);
  assert.match(workerCode, /while\s+action_busy\(\)/, '专用线程里轮询等待动作结束');
  assert.match(workerCode, /ACTION_REPLY_WAIT_MAX/, '等待要有上限');
  assert.match(
    workerCode,
    /_emit_reply\(ctx,\s*force=True\)/,
    '等待结束后 force 调用 _emit_reply（不 return 丢弃）',
  );
  // 超时分支记日志后继续 force 发送，不 return 丢掉消息
  const timeoutLog = workerCode.indexOf('仍忙');
  const forceAt = workerCode.indexOf('_emit_reply(ctx, force=True)');
  assert.ok(timeoutLog > 0 && forceAt > timeoutLog, '超时日志后应继续 force 发送');
  // 启动处：独立 daemon Thread，name=whale-deferred-reply，不是 executor.submit
  assert.match(
    bridge,
    /threading\.Thread\(target=_deferred_worker,\s*name=\"whale-deferred-reply\",\s*daemon=True\)/,
    '延迟线程必须是独立 daemon Thread（name=whale-deferred-reply），不是 executor.submit',
  );
  // executor 仍是 4 worker，且延迟线程不通过它提交
  assert.match(bridge, /ThreadPoolExecutor\(max_workers=4\)/, 'executor 的 max_workers=4 仍在');
  assert.ok(
    !/executor\.submit\(_deferred_worker/.test(bridge),
    '延迟线程不能经 executor.submit 提交（否则仍占 worker 槽位）',
  );
});

test('4) 单 UI 线程公寓与 send_lock 声明仍在（不误删基础设施）', () => {
  assert.match(bridge, /def ui_call\(/, 'ui_call 单线程公寓必须保留');
  assert.match(bridge, /send_lock = threading\.Lock\(\)/, 'send_lock 声明仍在（UI 线程内使用无害）');
  // _send_text_impl 仍在 UI 线程内 with send_lock —— 这是合法的（单线程内自锁不死锁）
  const impl = fnOf('_send_text_impl', 'def send_at(');
  assert.match(impl, /with send_lock:/, '_send_text_impl 的 UI 线程内锁保留');
});
