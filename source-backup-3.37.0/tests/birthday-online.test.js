'use strict';

/**
 * m02438：生日祝福 + 「经常在线时段」+ 主动消息挑时间。
 *
 * bridge 是 Python 脚本，跑起来要连微信 UI，测试里起不来；这里沿用
 * digest-quiet.test.js 的做法，用源码断言锁「逻辑在不在 + 关键分支对不对」。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const bridge = read(path.join('examples', 'wechatauto_bridge.py'));
const server = read('server.js');
const cfg = read('config.json');
const example = read('config.example.json');
const dbg = read(path.join('web', 'debug.html'));
const profilesPage = read(path.join('web', 'profiles.html'));

test('服务端有生日接口：今天谁过生日 / 生成那句祝福 / 发完打标记', () => {
  assert.match(server, /pathname === '\/api\/birthday\/due' && method === 'GET'/, '要有到点查询');
  assert.match(server, /pathname === '\/api\/birthday' && method === 'GET'/, '要有生成接口');
  assert.match(server, /pathname === '\/api\/birthday\/done' && method === 'POST'/, '要有发完标记');
  assert.match(server, /async function birthdayForChat\(/, '祝福文案走模型 + 档案');
  // 一天只发一次靠服务端记 lastBirthdayWish
  assert.match(server, /profileBook\.birthdayDue\(\)/, '到点名单由档案层算');
  assert.match(server, /markBirthdayWished\(/, '发完要记下来');
});

test('桥接有 birthday_watch 线程，不是只在服务端干等', () => {
  assert.match(bridge, /def birthday_watch\(\):/, '要有生日线程');
  assert.match(bridge, /start_bg\("birthday_watch", birthday_watch\)/, '要真的启动它（统一走 start_bg，异常不会静默丢线程）');
  const at = bridge.indexOf('def birthday_watch(');
  const fn = bridge.slice(at, bridge.indexOf('BATTERY_SENT', at));
  assert.match(fn, /\/api\/birthday\/due/, '先问今天谁过生日');
  assert.match(fn, /\/api\/birthday"/, '再要那句祝福（带 chat 参数）');
  assert.match(fn, /\/api\/birthday\/done/, '要打标记');
  // 正常路径：先发送成功再打标记，不然没发出去也算祝福过
  const sendIdx = fn.indexOf('send_text(text, name, u)');
  const doneIdx = fn.indexOf('/api/birthday/done');
  assert.ok(sendIdx > 0 && doneIdx > sendIdx, '发送在打标记之前');
  // 兜底：连试几次都发不出去就放弃，别每 5 分钟抢一次微信窗口（一天 288 次）
  assert.match(fn, /birthday_tries/, '要记当天试了几次');
  assert.match(fn, /birthday_tries\[today_key\] < 3/, '最多试 3 次');
  assert.match(fn, /time\.sleep\(1800\)/, '失败要退避 30 分钟，不能原地重试');
});

test('主动搭话 / 主动分享会挑人：这个点不在线就换下一个，不是第一个不行就算了', () => {
  for (const name of ['def care_watch(', 'def share_watch(']) {
    const at = bridge.indexOf(name);
    assert.ok(at > 0, name + ' 应该存在');
    const fn = bridge.slice(at, bridge.indexOf('\n    def ', at + 10));
    assert.match(fn, /targets\.append\(\(u, name\)\)/, name + ' 要攒候选列表');
    assert.match(fn, /len\(targets\) >= 3/, name + ' 最多试 3 个人');
    assert.match(fn, /for u, name in targets:/, name + ' 要逐个试');
    assert.match(fn, /reason/, name + ' 跳过时要说清原因（offline_hours 等）');
  }
});

test('服务端会按「对方通常不在线」挡一下主动消息', () => {
  assert.match(server, /isOnlineNow\(person, Date\.now\(\)\) === false/, 'care 要看在不在线');
  assert.match(server, /reason: 'offline_hours'/, 'care 返回 offline_hours');
  assert.match(server, /result\.reason = 'offline_hours'/, 'share 也要挡');
  // 在线时段要写进搭话提示词，别让模型说「这么晚还不睡」
  assert.match(server, /buildCarePrompt\(\{[^}]*onlineHours/s, '搭话要带上在线时段');
});

test('配置和界面都跟上了：生日祝福 / 在线时段开关、档案页能看能改', () => {
  for (const text of [cfg, example]) {
    assert.match(text, /"birthdayGreet": true/, '配置里要有生日开关');
    assert.match(text, /"onlineHours": true/, '配置里要有在线时段开关');
  }
  assert.match(dbg, /'profile\.birthdayGreet'/, '调试台要有中文说明');
  assert.match(dbg, /'profile\.onlineHours'/, '调试台要有中文说明');
  assert.match(profilesPage, /id="pBirthday"/, '档案页能填生日');
  assert.match(profilesPage, /id="pOnline"/, '档案页能看到常在线时段');
  assert.match(profilesPage, /birthday: \$\('pBirthday'\)\.value/, '保存时带上生日');
});

test('外观：档案页能填能看，配置和调试台都跟上了，识图补外观受开关控制', () => {
  // 档案页：表单四个控件 + 保存时带上 + 人卡显示
  assert.match(profilesPage, /id="pGender"/, '档案页能填性别');
  assert.match(profilesPage, /id="pHeight"/, '档案页能填身高');
  assert.match(profilesPage, /id="pLocation"/, '档案页能填住在哪');
  assert.match(profilesPage, /id="pAppearance"/, '档案页能填长相');
  assert.match(profilesPage, /gender: \$\('pGender'\)\.value/, '保存时带上性别');
  assert.match(profilesPage, /height: \$\('pHeight'\)\.value/, '保存时带身高');
  assert.match(profilesPage, /location: \$\('pLocation'\)\.value/, '保存时带住处');
  assert.match(profilesPage, /appearance: \$\('pAppearance'\)\.value/, '保存时带长相');
  assert.match(profilesPage, /p\.lookText/, '人卡要显示记下的样子');

  // 配置 + 调试台中文说明
  for (const text of [cfg, example]) {
    // 2026-11-27 用户要求：外貌改到档案页手动传照片，不再从聊天图片自动识别 → 默认关
    assert.match(text, /"lookFromVision": false/, '识图补外观默认必须是关的（隐私/准确度）');
  }
  assert.match(dbg, /'profile\.lookFromVision'/, '调试台要有中文说明');
  assert.match(dbg, /已停用/, '调试台要说明这个开关已经不再生效');
  assert.match(server, /lookText: profilesLib\.lookText\(p\)/, '服务端要把外观算好下发');
  // 档案页要有「上传照片识别长相」的入口和后端接口
  assert.match(profilesPage, /id="btnLookPhoto"/, '档案页要有传照片的按钮');
  assert.match(server, /action === 'appearance-from-photo'/, '服务端要有识图接口');
});

test('外观：自己说的当场记；图片描述不再自动写档案（2026-11-27 用户要求）', () => {
  const bot = read(path.join('src', 'bot.js'));
  assert.match(bot, /const SELF_GENDER_RE =/, '要能听出「我是女生」');
  assert.match(bot, /const SELF_HEIGHT_RE =/, '要能听出「我一米六五」');
  assert.match(bot, /const SELF_PLACE_RE =/, '要能听出「我住在成都」');
  assert.match(bot, /const IMAGE_DESC_RE =/, '要能认出桥接转过来的图片描述（识图本身还在，只是不写外观）');
  // 2026-11-27 用户要求：外貌不再从微信图片里自动识别，改到「档案页手动传照片」。
  // 所以这里断言**旧的那条自动写入路径已经删掉**。
  assert.doesNotMatch(bot, /this\.profileBook\.cfg\.lookFromVision !== false \? lookFromImageDesc/, '不该再有「从聊天图片自动写外观」的路径');
  const profiler = read(path.join('src', 'profiler.js'));
  assert.match(profiler, /gender/, '归纳提示词要能让模型填性别');
  assert.match(profiler, /appearance/, '归纳提示词要能让模型填长相');
  const profiles = read(path.join('src', 'profiles.js'));
  assert.match(profiles, /function normalizeHeight/, '身高要能归一化成厘米');
  assert.match(profiles, /function lookText/, '要给提示词拼一句「TA 的样子」');
  assert.match(profiles, /lookFromVision: config\.lookFromVision === true/, '识图补外观默认必须是关的');
});
