'use strict';

/**
 * 「挂一会儿就不理人，要重启桥接才行」的回归测试。
 *
 * 真实原因（2026-10-24 23:42 → 23:57 的日志）：
 *   1. 微信跑久了会把 Weixin.dll 里的 accessibility gate byte 归零，UIA 引擎变成「假死」：
 *      能读消息，但一条也发不出去；
 *   2. 桥接把 UIA 引擎缓存起来，只有缓存为空时才重新获取 —— 于是永远不去自愈，
 *      只能重启桥接（重启会重新热激活）；
 *   3. 附带：表情包转码写死了 imageio_ffmpeg（没装），每张表情都刷一条报错。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const bridge = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');

test('每次发送都会问一次 UIA 引擎，让它有机会自愈', () => {
  assert.match(bridge, /每次发送都问一次库里的引擎/, '要写清为什么每次都问');
  const fn = bridge.slice(bridge.indexOf('def uia_send'), bridge.indexOf('def recover_uia'));
  assert.match(fn, /gui\._get_uia\(\)/, 'uia_send 里要重新获取引擎，而不是只用缓存');
  assert.match(fn, /UIA_CACHE\["u"\] = u/);
});

test('发送失败后会强制重新热激活并重试一次（不用重启桥接）', () => {
  assert.match(bridge, /def recover_uia/);
  assert.match(bridge, /gui\._get_uia\(refresh=True\)/, 'refresh=True 才会重写 gate byte');
  // 3.2.3：重激活不再被 uia_available 包住 —— 恰恰是「UIA 看起来不可用」时最需要它。
  assert.match(bridge, /recover_uia\("发送失败" if uia_available else "UIA 不可用"\)/, '发送失败时要调用它');
  // 3.2.4：成功收尾统一走 done()，那里会回读数据库确认真的发进了目标会话。
  assert.match(bridge, /return done\("重激活 UIA"\)/);
});

test('收消息线程死了会被自动拉起并上报', () => {
  assert.match(bridge, /def listener_alive/);
  assert.match(bridge, /def listener_watch/);
  assert.match(bridge, /listener\.start\(\)/, '死了要重启监听');
  assert.match(bridge, /"listener": listener_alive\(\)/, '心跳要上报收消息线程存活');
  assert.match(bridge, /start_bg\("listener_watch", listener_watch\)/, '看门狗要真的启动');
});

test('音频转码不再依赖 imageio_ffmpeg，改用能找到的 ffmpeg', () => {
  assert.doesNotMatch(bridge, /import imageio_ffmpeg/, '这个包没装，不能写死');
  assert.match(bridge, /_sh\.which\("ffmpeg"\)/, '要复用我们已经找到的 ffmpeg');
  // 3.x 起表情包直接走 send_image 不再本地转码；还用 ffmpeg 的是语音合成，
  // 找不到 ffmpeg 时要给一句人话，而不是每条都报异常
  assert.match(bridge, /没找到 ffmpeg，合成结果转不成可播放的 wav/, '找不到时要给一句人话，而不是每条都报异常');
});

/* ---------------- 2026-11-07：发送提速（别再每条白等好几秒） ---------------- */
// 旧账：库的 send_text 粘贴完自己会按一次 Enter，桥接却还盲按 4 次回车
// （Enter×2 + Ctrl+Enter×2，一次 ~0.4 秒）；再叠上 rhythm natural 档的
// 2.5~6 秒写动作间隔，一句话拆三条气泡要 15~30 秒才发完。

test('发送成功后不再盲按 4 次回车：先读输入框，空了就直接收工', () => {
  const fn = bridge.slice(bridge.indexOf('def uia_send'), bridge.indexOf('def recover_uia'));
  assert.match(fn, /_input_value\(u\)/, '发完要读输入框，确认库的 Enter 有没有把话发出去');
  assert.match(fn, /输入框还有内容，库的 Enter 没触发发送/, '只有没发出去才补回车，且要写进日志');
  assert.doesNotMatch(fn, /press_enter\(False\)\s*\n\s*press_enter\(False\)/, '不能连按两次一样的回车');
  assert.match(fn, /按失败处理（避免重复发送）/, '补了回车还在的，按失败处理，别硬算成功');
});

test('发送节奏可配：wechat.rhythmProfile / bubbleGapSec 都能调', () => {
  assert.match(bridge, /rhythmProfile/, '桥接要读 wechat.rhythmProfile');
  assert.match(bridge, /set_profile\(_rhythm_profile\)/, '要真的把档位设进库里');
  assert.match(bridge, /bubbleGapSec/, '气泡间隔要读 wechat.bubbleGapSec');
  // 停顿改成 human_pause("bubble") 之后不再直接 sleep(BUBBLE_GAP)，
  // 但固定间隔仍然是底色：human_pause 里读的就是 BUBBLE_GAP。
  assert.match(bridge, /time\.sleep\(human_pause\("bubble"\)\)/, '气泡之间的停顿要走 human_pause(bubble)');
  assert.match(bridge, /float\(globals\(\)\.get\("BUBBLE_GAP"/, 'human_pause 里要真的读 BUBBLE_GAP');
  for (const name of ['config.json', 'config.example.json']) {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
    assert.ok(['natural', 'calm', 'fast', 'off'].includes(cfg.wechat.rhythmProfile), name + ' 的 wechat.rhythmProfile 得是合法档位');
    assert.equal(typeof cfg.wechat.bubbleGapSec, 'number', name + ' 要有 wechat.bubbleGapSec');
  }
});

test('回读确认窗口可配：wechat.verifyTimeoutSec 不再硬编码 6 秒', () => {
  assert.match(bridge, /VERIFY_TIMEOUT_SEC/, '回读窗口要读配置值，不能写死 6.0');
  assert.match(bridge, /verifyTimeoutSec/, '配置键名要叫 wechat.verifyTimeoutSec');
  assert.doesNotMatch(bridge, /seconds=6\.0/, '旧的硬编码 6 秒要清掉');
  for (const name of ['config.json', 'config.example.json']) {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
    assert.equal(typeof cfg.wechat.verifyTimeoutSec, 'number', name + ' 要有 wechat.verifyTimeoutSec');
    assert.ok(cfg.wechat.verifyTimeoutSec >= 1 && cfg.wechat.verifyTimeoutSec <= 10, name + ' 的 verifyTimeoutSec 得在 1~10 秒');
  }
});
test('UIA 彻底不行时有键盘兜底通道（Ctrl+F 搜索会话 → 粘贴 → 回车，并回读确认）', () => {
  assert.match(bridge, /def keyboard_send/);
  assert.match(bridge, /VK_CONTROL/, '要用 Ctrl+F 搜索会话');
  assert.match(bridge, /CF_UNICODETEXT/, '文字走剪贴板，避免输入法/编码问题');
  assert.match(bridge, /db\.get_messages/, '发完要回读数据库确认，防止发错会话');
  assert.match(bridge, /键盘通道：抢不到前台/, '抢不到前台要明确放弃');
  assert.match(bridge, /KEYBOARD_FALLBACK/, '要有开关');
  assert.match(bridge, /keyboardFallback/, '开关读的是配置项');
});

// 用户诉求（2026-11-10）：「优化群发消息的发送、接收速度和理解力，
// 主要问题在于无法及时跟上微信群的话题点」。
// 以前 executor 是 max_workers=1，一条消息要等模型生成完才轮到下一条，
// 这期间**所有群**的消息全部排队，群里一刷屏就跟不上话题。
test('接收不再全群排队：同群保序，跨群并行', () => {
  assert.doesNotMatch(bridge, /ThreadPoolExecutor\(max_workers=1\)/, '单线程会让所有群互相堵死');
  assert.match(bridge, /ThreadPoolExecutor\(max_workers=([2-9]|\d\d)\)/, '要允许多个群同时处理');
  assert.match(bridge, /_drain_chat/, '每个群要有自己的串行队列');
  assert.match(bridge, /_chat_busy/, '同一个群同时只能有一个在跑，避免回复顺序错乱');
  assert.match(bridge, /queue\.Queue\(\)/, '排队要用队列，别把消息丢了');
});

// 用户诉求（2026-11-13）：「他还是不会发语音啊」。
// 真因不是坐标算法，而是**找错了窗口**：库里 WeChatGUI._find_main_window 是
// 「标题里带微信 + 尺寸够大」的打分制，浏览器开着「微信群发…」页面时得分能压过
// 真微信主窗，于是整套坐标按浏览器的矩形算 —— 日志里 161 次
// 「语音按钮 (1255,876) 第 N 次点击无反应（diff=0.00）」全是这么来的，
// 连「热激活 UIA 失败：PID 4804 未找到 Weixin.dll」也是拿浏览器的 pid 去加载。
test('初始化窗口驱动时必须钉死真实微信窗口，不能让它自己猜', () => {
  assert.match(bridge, /def make_gui\(\)/, '要有统一的构造入口');
  assert.match(bridge, /hwnd = find_weixin_hwnd\(\)/, '要按进程名 weixin* 找窗口');
  assert.match(bridge, /WeChatGUI\(hwnd=hwnd\)/, '必须把句柄传进去，别让它走打分');
  assert.match(bridge, /强制改回来/, '库如果还是给了别的窗口，要纠正回来');
  // 最要紧的一条：绝对不能在没有句柄时退回打分模式
  assert.doesNotMatch(bridge, /WeChatGUI\(hwnd=hwnd or None\)/, '没有微信窗口就该报错，不能退回落把浏览器当微信');
  assert.match(bridge, /没找到微信主窗口，请确认微信已登录并在运行/);
  // 老代码里直接 WeChatGUI() 的两处必须都换掉
  assert.doesNotMatch(bridge, /gui = WeChatGUI\(\)/, 'ensure_gui 里不能再裸调 WeChatGUI()');
});
