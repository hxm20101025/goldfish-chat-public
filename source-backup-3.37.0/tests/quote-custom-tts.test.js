'use strict';

/**
 * 任务5 / 任务6：桥接端的「引用消息」和「自定义语音 API」。
 *
 * 为什么用源码断言：bridge 是 Python 脚本，跑起来要连微信 UI，测试里起不来。
 * 这里锁的是「有没有这块逻辑 + 关键分支对不对」，脚本级的真机验证靠
 * `python examples\wechatauto_bridge.py --list-tts` 和 scripts\selfcheck-quote.py。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const bridge = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');

/* ---------------- 任务5：读得懂微信引用 ---------------- */

test('引用消息会被解析成一句人话，而不是当废 XML 丢掉', () => {
  assert.match(bridge, /def parse_quote_msg\(/, '要有专门的引用解析函数');
  assert.match(bridge, /<refermsg>/, '要认 refermsg 结构');
  assert.match(bridge, /'type="57"'/, '要认 appmsg type=57');
  // 解析函数要能从 refermsg 里取被引用人和原文，再从外层 title 取回复正文
  const fn = bridge.slice(bridge.indexOf('def parse_quote_msg('), bridge.indexOf('def parse_quote_msg(') + 2600);
  assert.match(fn, /displayname/, '取被引用人');
  assert.match(fn, /refermsg/, '取被引用内容');
  assert.match(fn, /回复 /, '输出要带「回复」字样，模型才看得懂在回谁');
});

test('收消息分支里引用优先于「当链接卡处理」', () => {
  const at = bridge.indexOf('if mtype not in ("文本", "语音", "图片", "表情", "动画表情")');
  assert.ok(at > 0, '找不到收消息的类型分支');
  const seg = bridge.slice(at, at + 1800);
  assert.match(seg, /parsed_quote = parse_quote_msg\(content\)/, '先试引用解析');
  assert.match(seg, /if parsed_quote:/, '解析成功就替换成一句话');
  assert.match(seg, /elif "<refermsg>" in content/, '解析失败也不能往下当文本');
  // 引用分支必须在链接分支之前，否则 type=57 会被先按 url 处理
  assert.ok(seg.indexOf('parse_quote_msg') < seg.indexOf('<url>'), '引用要先于链接卡判断');
});

test('系统提示词里教了她「引用」是什么', () => {
  const text = fs.readFileSync(path.join(root, 'src', 'persona.js'), 'utf8');
  assert.match(text, /回复 X 的「原文」：正文/, '要把桥接输出的格式原样教给她');
  assert.match(text, /被引用的人/, '要说清谁是被引用的人');
  assert.match(text, /别把被引用的话当成当前发言者说的/, '别把引用的话安到当前发言者头上');
});

/* ---------------- 任务6：接别的语音 API ---------------- */

test('桥接支持自定义 TTS API：配置、合成、引擎链三处齐全', () => {
  assert.match(bridge, /TTS_CUSTOM_URL = ""/, '要有 customUrl 默认值');
  assert.match(bridge, /TTS_CUSTOM_API_KEY = ""/, '要有 Key 默认值');
  assert.match(bridge, /TTS_CUSTOM_VOICE = ""/, '要有自定义音色名');
  assert.match(bridge, /def _tts_custom\(say, voice, timeout\)/, '要有自定义合成函数');
  assert.match(bridge, /"custom": "自定义 API"/, '引擎要有个中文名');
});

test('自定义 API 能接三种返回：原始音频 / url / base64', () => {
  const at = bridge.indexOf('def _tts_custom(');
  const fn = bridge.slice(at, bridge.indexOf('def _tts_trim()', at));
  assert.match(fn, /"format": "wav"/, '要告诉对方想要什么格式');
  assert.match(fn, /"voice": v/, '音色要原样传过去');
  assert.match(fn, /Authorization/, '有 Key 就带 Authorization');
  assert.match(fn, /url.*audio_url|audio_url/, 'JSON 里带地址要能下载');
  assert.match(fn, /b64decode/, 'JSON 里带 base64 要能解');
  assert.match(fn, /return data/, '直接返回音频字节也要能接');
});

test('配了自定义 API 时 auto 链最优先走它；单选用 custom', () => {
  const at = bridge.indexOf('def tts_engine_order(');
  const fn = bridge.slice(at, bridge.indexOf('def tts_engine_status()', at));
  assert.match(fn, /if TTS_CUSTOM_URL:\s*\n\s*order\.append\("custom"\)/, 'auto 里 custom 要在最前面');
  assert.match(fn, /"custom", "dashscope", "edge", "sapi"/, '要能单选用 custom');
  // 引擎链顺序：自定义 → 阿里云 → edge → 离线（auto 链里 custom 先被 append 进 order）
  assert.ok(fn.indexOf('order.append("custom")') < fn.indexOf('order += ["dashscope"'), 'custom 要在 auto 链最前面');
});

test('自定义音色名不会被 qwen3 的官方名单退回默认', () => {
  const at = bridge.indexOf('def pick_voice(');
  const fn = bridge.slice(at, bridge.indexOf('def plan_voice_route()', at));
  assert.match(fn, /if TTS_CUSTOM_URL and v:/, '配了自定义 API 就原样放行音色名');
});

test('--list-tts 会报告自定义 API 的配置状态', () => {
  const at = bridge.indexOf('def tts_engine_status(');
  const fn = bridge.slice(at, bridge.indexOf('_SAPI_LIST_SCRIPT', at));
  assert.match(fn, /\("custom", bool\(TTS_CUSTOM_URL\)/, '状态里要有 custom 一行');
  assert.match(bridge, /自定义语音 API（tts\.customUrl）/, '报告里要打印地址');
});

test('网页能改自定义 API 的配置，Key 不回显', () => {
  const dbg = fs.readFileSync(path.join(root, 'web', 'debug.html'), 'utf8');
  assert.match(dbg, /'tts\.customUrl'/, '调试台要给中文名');
  assert.match(dbg, /'tts\.customApiKey'/, 'Key 也要有中文名');
  assert.match(dbg, /'tts\.customVoice'/, '音色名也要有中文名');
  const srv = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.match(srv, /'tts\.customApiKey'/, 'Key 要进 SECRET_PATHS，网页上不回显');
  const page = fs.readFileSync(path.join(root, 'web', 'tts.html'), 'utf8');
  assert.match(page, /custom: '自定义 API'/, '语音页要能显示这个引擎');
});
