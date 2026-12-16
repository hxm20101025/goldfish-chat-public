'use strict';

/**
 * 桥接的「别悄悄死掉」回归锁。
 *
 * 为什么用源码断言：桥接是 Python 脚本，跑起来要连微信 UI，测试里起不来。
 * 这里锁的是几类已经踩过的坑，不是实现细节：
 *
 *   1. send_text 只捕 UITimeout，UI 线程里抛出的其它异常会原样穿到调用方，
 *      把 while True 的后台线程带走。线程死了进程还活着、心跳也正常，
 *      表现却是「主动搭话/分享/追问从此不动作」，只能靠人重启。
 *   2. 后台 watcher 各自 while True，没有统一看护 —— 同一个问题换个线程再犯一次。
 *   3. 库的降级 warning（找不到 session_list 锚点、热激活失败）一天几千条，
 *      把真正有用的两行淹掉（实测日志 5 万行里一半是它们）。
 *   4. 「跳过刚失败过的会话」按气泡各打一行（一条回复 3 个气泡 = 3 行），
 *      而且时长写的是 15 分钟、实际只停 45 秒，查日志时全是误导。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const bridge = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');

function fnOf(name, endMarker) {
  const at = bridge.indexOf('def ' + name + '(');
  assert.ok(at > 0, `找不到 ${name}`);
  const end = bridge.indexOf(endMarker, at);
  assert.ok(end > at, `${name} 的结束标记 ${endMarker} 没找到`);
  return bridge.slice(at, end);
}

test('发送异常不许把后台线程带走：send_text 要兜住所有异常', () => {
  const fn = fnOf('send_text', 'def _send_text_impl(');
  assert.match(fn, /except UITimeout/, '超时还是要单独处理（这条只放弃本条消息）');
  assert.match(fn, /except Exception as e:/, '要有兜底的 except');
  assert.match(fn, /发送异常/, '日志要写明是「发送异常」，不是含糊的「失败」');
  assert.match(fn, /_LAST_FAIL\["why"\] = "exception"/, '失败原因要进快照，网页上看得到');
  assert.match(fn, /return False/, '兜底之后按「这条失败」返回，不能把异常继续往上抛');
});

test('后台线程统一看护：挂了要重启，不能悄悄消失', () => {
  assert.ok(bridge.includes('def run_forever('), '要有统一外壳 run_forever');
  assert.ok(bridge.includes('def start_bg('), '要有 start_bg 统一启动');
  const rf = fnOf('run_forever', 'def start_bg(');
  assert.match(rf, /except Exception as e:/, '线程异常要捕获');
  assert.match(rf, /time\.sleep\(10\)/, '异常后等 10 秒再重启，避免疯狂重试');
  assert.match(rf, /once/, '一次性任务（预热）要能不重启');

  // 所有 watcher 都要经过 start_bg：直接 threading.Thread(target=xxx) 会让异常静默丢线程
  for (const name of [
    'ui_watchdog', 'flush_pending', 'game_watch', 'digest_watch',
    'share_watch', 'care_watch', 'followup_watch', 'birthday_watch',
    'action_watch', 'moments_watch', 'friend_watch', 'comment_watch',
    'bridge_heartbeat', 'listener_watch',
  ]) {
    assert.ok(bridge.includes(`start_bg("${name}", ${name})`), `${name} 没走 start_bg`);
    assert.ok(!bridge.includes(`threading.Thread(target=${name}`), `${name} 还有裸线程启动`);
  }
  assert.ok(bridge.includes('start_bg("warmup", warmup, once=True)'), '预热是一次性任务，不该无限重启');
});

test('库日志要节流：同样的降级 warning 5 分钟只留一条', () => {
  assert.ok(bridge.includes('_LIB_LOG_SEEN'), '要有「上次打这条日志」的记录');
  assert.ok(bridge.includes('_LIB_LOG_MUTED'), '要统计被压掉多少条');
  const shim = fnOf('emit', 'def install_lib_log_shim');
  assert.match(shim, /now - last < 300/, '同一条 5 分钟内不再重复打');
  assert.match(shim, /已省略/, '下一条要写清中间省略了多少条，别把数量也吃掉');
});

test('最近会话要按调用方要的数量扫，不能写死 20 个', () => {
  const fn = fnOf('recent_chats', 'def notify_away(');
  assert.match(fn, /scan = max\(20,/, '要按 limit 算扫描量');
  assert.match(fn, /get_sessions\(limit=scan\)/, '真正传给库的必须是算出来的数');
  assert.ok(!/get_sessions\(limit=20\)/.test(fn), '不能再写死 20');
});

test('会话冷却：一轮只提示一次，时长要写真实剩余秒数', () => {
  assert.ok(bridge.includes('dead_logged'), '要记住这轮冷却已经提示过');
  const fn = fnOf('_send_text_impl', 'def send_at(');
  assert.match(fn, /if chat_username not in dead_logged:/, '同一条回复的多个气泡只提示一次');
  assert.match(fn, /还要等|接下来 %d 秒/, '日志要写清还要等多久，不能写死的「15 分钟」');
  assert.ok(!/跳过刚失败过的会话（%d 分钟内不重试）/.test(fn), '旧的误导性文案要消失');
});

test('朋友圈评论：问失败不能记账，否则这条评论永远不回', () => {
  const fn = fnOf('comment_watch', '# ---- 手动动作的自检入口');
  const askAt = fn.indexOf('requests.post(base + "/api/moments/reply"');
  const markAt = fn.indexOf('seen[tid] = cur_ids');
  assert.ok(askAt > 0 && markAt > askAt, 'seen 要在请求成功之后才更新');
  const between = fn.slice(askAt, markAt);
  assert.match(between, /except Exception as e:/, '请求失败要先 continue，不写 seen');
});

test('桥接日志启动时轮转：超过 8MB 留一份 .1', () => {
  assert.ok(bridge.includes('def rotate_log_if_needed('), '要有轮转函数');
  assert.match(fnOf('main', 'ensure_ffmpeg_env()'), /rotate_log_if_needed\(LOG_FILE\)/, '启动时就要调用');
});
test('生成的「照片」要走通用发图链路，不能当成表情包', () => {
  const deliver = fnOf('_deliver', 'def _arg_of(');
  assert.match(deliver, /kind == "image"/, '附件里的 image 要有分支');
  assert.match(deliver, /send_image_file\(/, '照片用 send_image_file 发');
  const impl = fnOf('_send_image_file_impl', 'def _send_sticker_impl(');
  for (const guard of ['wx_window_healthy', 'attachment_ok', 'ensure_chat_open', 'gui.send_image']) {
    assert.ok(impl.includes(guard), '发图前要做 ' + guard);
  }
  // 表情包复用它：两条链路共用同一套保护，不能各写一份
  const sticker = fnOf('_send_sticker_impl', 'def send_image_file(');
  assert.match(sticker, /_send_image_file_impl\(/, '表情包要复用通用发图');
});
/**
 * 2026-11-21 用户实测：发语音时，文字和语音重复发了一遍（文字一遍 + 语音又念一遍）。
 *
 * 根因在桥接这一行：`bubbles = data.get("bubbles") or ([reply] if reply else [])`。
 * 服务端明确给 `bubbles: []`（意思是「这条只发语音/表情，别打字」），
 * 但 Python 里空列表是 falsy，`or` 会拿 reply 又补一条文字 → 重复。
 */
test('桥接：bubbles=[] 是「只发附件不打字」，不能拿 reply 补发', () => {
  assert.ok(bridge.includes('bubbles = data.get("bubbles")'), '要直接取字段，区分 None 与 []');
  assert.ok(!/bubbles\s*=\s*data\.get\("bubbles"\)\s*or\b/.test(bridge), '不能用 or 兜底（空数组是 falsy）');
  assert.ok(bridge.includes('if bubbles is None:'), '只有字段缺失时才退回 reply');
});
