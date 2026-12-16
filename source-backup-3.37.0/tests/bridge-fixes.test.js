'use strict';

/**
 * 2026-11-22 检查报告里桥接那三项的回归锁：
 *
 *   P3-11  flush_pending：排队补发以前用 `[-QUEUED_MAX_CHATS:]` 按插入顺序砍尾巴，
 *          先排进来的会话整条消息被静默丢掉，日志还把这种丢弃算进「过期」里。
 *   P3-12  看图/听音/认表情失败时 `return None` 把整条消息吞掉，对方发的东西石沉大海；
 *          而且识别失败一次就直接放弃，没有重试。
 *   P1-01  主人说「通过好友」时服务端给的是空 names，桥接 `accept_friend_requests([])`
 *          一条都不点却回执「能通过的都通过」—— 假回执。
 *
 * 桥接是 Python、跑起来要连微信 UI，测试里起不来，所以这里锁的是
 * 「结构上不可能再犯」的几处，外加把纯逻辑函数抠出来真跑一遍。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
// 桥接脚本在 Windows 上是 CRLF；按 \n 写的断言（`if not s:\n  return False`）会永远匹配不上。
// 统一成 LF 再比（2026-11-22 实测：这里第一版没做这一步，三条新加的断言全假红）。
const bridge = fs.readFileSync(path.join(ROOT, 'examples', 'wechatauto_bridge.py'), 'utf8')
  .replace(/\r\n/g, '\n');

function fnOf(name, endMarker) {
  const at = bridge.indexOf('def ' + name + '(');
  assert.ok(at > 0, `桥接里找不到 ${name}`);
  const end = bridge.indexOf(endMarker, at);
  assert.ok(end > at, `${name} 的结束标记「${endMarker}」没找到`);
  return bridge.slice(at, end);
}

function runPy(code, label) {
  const tmp = path.join(ROOT, '.workbuddy', 'tmp', `bridge_fix_${label}.py`);
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.writeFileSync(tmp, code, 'utf8');
  const exe = path.join(ROOT, 'runtime', 'python', 'python.exe');
  return execFileSync(exe, [tmp], { encoding: 'utf8', timeout: 30000 });
}

/** 把一个顶层/嵌套函数按名字抠出来，单独编译执行（不带它的依赖） */
function pyExtract(fnName) {
  return [
    '# -*- coding: utf-8 -*-',
    'import ast, sys',
    `BRIDGE = ${JSON.stringify(path.join(ROOT, 'examples', 'wechatauto_bridge.py'))}`,
    'src = open(BRIDGE, encoding="utf-8").read()',
    'tree = ast.parse(src)',
    `fn = None`,
    `for node in ast.walk(tree):`,
    `    if isinstance(node, ast.FunctionDef) and node.name == ${JSON.stringify(fnName)}:`,
    `        fn = node`,
    `        break`,
    `assert fn is not None, "找不到 ${fnName}"`,
    'mod = ast.Module(body=[fn], type_ignores=[])',
    'ast.fix_missing_locations(mod)',
    'ns = {}',
    'exec(compile(mod, BRIDGE, "exec"), ns)',
    `${fnName} = ns[${JSON.stringify(fnName)}]`,
  ].join('\n');
}

// ---------------------------------------------------------------- P3-11

test('P3-11 排队补发：按会话去重 + 超会话数截断，三种丢弃分开记日志', () => {
  const fn = fnOf('flush_pending', 'def listener_alive(');
  // 过期和超会话数必须是两个独立的名字、两条独立的日志
  assert.match(fn, /alive = \[x for x in items if now - x\[3\] <= QUEUED_MAX_AGE\]/, '要先分出还活着的');
  assert.match(fn, /expired = \[x for x in items if now - x\[3\] > QUEUED_MAX_AGE\]/, '过期要单独收集');
  assert.match(fn, /排队消息过期丢弃/, '过期要单独打日志');
  assert.match(fn, /排队会话超过 %d 个，多出来的不补发/, '超会话数是另一种丢弃，也要单独打日志');
  assert.match(fn, /同一会话的旧话/, '同会话去重也要记一笔');
  // 日志必须带会话名和正文前 20 字，否则照样查不出丢了什么
  assert.match(fn, /%s「%s」" % \(t, txt\[:20\]\)/, '丢弃日志要带会话名 + 正文前 20 字');
  // 不能再出现「按插入顺序砍尾巴」（注释里提到旧写法是允许的，代码里不许有）
  const codeOnly = fn.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.ok(!codeOnly.includes('[-QUEUED_MAX_CHATS:]'), '不能再按插入顺序砍尾巴');
  // 按会话去重，键要与 pending_replies 一致（username 优先）
  assert.match(fn, /chat_key = it\[2\] or it\[1\]/, '去重键要用 chat_username，退回显示名');
  // 超会话数按「该会话最后一条的时间」从新到旧留
  assert.match(fn, /keep = sorted\(by_chat\.values\(\), key=lambda x: x\[3\], reverse=True\)/, '按会话最后消息时间从新到旧留');
  // 发的时候按时间升序
  assert.match(fn, /keep\.sort\(key=lambda x: x\[3\]\)/, '发放要按各自时间升序');
});

test('P3-11 去重/截断/升序的真实行为（拿源码里的逻辑真跑）', () => {
  // 把 flush_pending 里那段纯逻辑原样搬出来跑，验证语义而不只是验证字面
  const py = [
    '# -*- coding: utf-8 -*-',
    'QUEUED_MAX_AGE = 300',
    'QUEUED_MAX_CHATS = 3',
    'logs = []',
    'def log(*a):',
    '    logs.append(" ".join(str(x) for x in a))',
    '# items: (text, target, uname, ts)，跟 pending_replies 的值形状一致',
    'import time',
    'now = 100000.0',
    'items = [',
    '    ("A-old", "会话A", "wxid_a", now - 10),',
    '    ("A-new", "会话A", "wxid_a", now - 2),   # 同会话更新',
    '    ("B", "会话B", "wxid_b", now - 5),',
    '    ("C", "会话C", "wxid_c", now - 1),',
    '    ("D", "会话D", "wxid_d", now - 3),',
    '    ("E-expired", "会话E", "wxid_e", now - 999),',
    ']',
    'alive = [x for x in items if now - x[3] <= QUEUED_MAX_AGE]',
    'expired = [x for x in items if now - x[3] > QUEUED_MAX_AGE]',
    'assert [x[0] for x in expired] == ["E-expired"], expired',
    'by_chat = {}',
    'for it in alive:',
    '    chat_key = it[2] or it[1]',
    '    prev = by_chat.get(chat_key)',
    '    if prev is None or it[3] >= prev[3]:',
    '        by_chat[chat_key] = it',
    'assert by_chat["wxid_a"][0] == "A-new", by_chat["wxid_a"]   # 同会话留最新的',
    'superseded = len(alive) - len(by_chat)',
    'assert superseded == 1, superseded',
    'keep = sorted(by_chat.values(), key=lambda x: x[3], reverse=True)',
    '# 四个会话各自最后一条的时间：C(-1) > A-new(-2) > D(-3) > B(-5)',
    'assert [x[0] for x in keep] == ["C", "A-new", "D", "B"], [x[0] for x in keep]',
    'cut = keep[QUEUED_MAX_CHATS:]',
    'keep = keep[:QUEUED_MAX_CHATS]',
    'assert [x[0] for x in cut] == ["B"], [x[0] for x in cut]   # 第 4 个会话被砍',
    'keep.sort(key=lambda x: x[3])',
    'assert [x[0] for x in keep] == ["D", "A-new", "C"], [x[0] for x in keep]   # 发的时候早的先发',
    'print("OK")',
  ].join('\n');
  assert.match(runPy(py, 'flush_logic'), /OK/);
});

// ---------------------------------------------------------------- P3-12

test('P3-12 看图/听音/认表情失败要重试一次，而不是失败一次就放弃', () => {
  for (const [outer, inner] of [
    ['describe_image', '_describe_image_once'],
    ['transcribe_voice', '_transcribe_voice_once'],
    ['describe_sticker', '_describe_sticker_once'],
  ]) {
    assert.ok(bridge.includes(`def ${inner}(`), `${outer} 要把单次逻辑拆到 ${inner}`);
    const fn = fnOf(outer, `def ${inner}(`);
    assert.match(fn, /for attempt in \(1, 2\)/, `${outer} 要重试一次`);
    assert.match(fn, /time\.sleep\(0\.8\)/, `${outer} 两次之间要等一下`);
  }
});

test('P3-12 识别失败不再吞掉整条消息，改用白描兜底', () => {
  // 三个兜底文案都要在，且不能是「识别失败」这种机器话
  for (const phrase of [
    '对方发了一张图片，但没看清图里是什么',
    '对方发了一条语音，但没听清说了什么',
    '对方发来一张表情包，但没认出是什么表情',
  ]) {
    assert.ok(bridge.includes(phrase), `缺少兜底白描：${phrase}`);
  }
  // 兜底文案里不许出现机器话
  for (const bad of ['图片识别失败', '语音识别失败了', '表情识别失败']) {
    assert.ok(!bridge.includes(`（${bad}`), `兜底文案不能用机器话：${bad}`);
  }
  // 开关要存在、默认开、可配置
  assert.ok(bridge.includes('MEDIA_FAIL_FALLBACK'), '要有模块级默认值');
  assert.match(bridge, /MEDIA_FAIL_FALLBACK = True/, '默认要开');
  const sw = fnOf('_media_fail_fallback', 'def describe_image(');
  assert.match(sw, /mediaFailFallback/, '要能从 wechat 配置里读');
  // 关掉时保持旧行为（整条丢掉），不能变成「关开关还照发」
  const prep = fnOf('_prepare_payload', 'def _deliver(');
  assert.match(prep, /elif _media_fail_fallback\(\):/, '兜底要受开关控制');
  assert.match(prep, /按配置（mediaFailFallback=false）不说话/, '关掉时要有明确日志');
});

// ---------------------------------------------------------------- P1-01

test('P1-01 桥接 accept 分支：空 names 不能直接进 accept_friend_requests', () => {
  const fn = fnOf('run_action', 'def action_watch(');
  const at = fn.indexOf('if kind == "accept":');
  assert.ok(at > 0, '找不到 accept 分支');
  const branch = fn.slice(at, fn.indexOf('if kind == "read-moments":', at));
  assert.ok(branch.length > 0, 'accept 分支要能切出来');

  // 空列表 / auto 标记时，必须自己读一遍「新的朋友」
  assert.match(branch, /names = \[str\(x\) for x in \(pay\.get\("names"\) or \[\]\) if str\(x\)\.strip\(\)\]/, '要先清洗 names');
  assert.match(branch, /if not names or pay\.get\("auto"\):/, '空 names 或 auto 时要走读列表的分支');
  assert.match(branch, /list_friend_requests\(\)/, '要自己读好友申请列表');
  // 交给服务端按规则判，并且明确传 manual
  assert.match(branch, /\/api\/friends\/requests/, '要问服务端哪些该同意');
  assert.match(branch, /"manual": True/, '手动通过要带 manual=true，否则被 autoAccept 总开关挡住');
  assert.match(branch, /a\.get\("raw"\)/, '要用服务端回的 raw（整行 Name）');
  // 空列表绝不能落到 accept_friend_requests
  assert.match(branch, /if not names:/, '调用前要再挡一次空列表');
  assert.match(branch, /没有待处理的好友申请/, '列表为空要如实说');
  assert.match(branch, /一条都不该同意/, '按规则全被挡时要如实说');

  // 关键：空列表进 accept_friend_requests 就是假回执，位置必须在挡板之后
  const guardAt = branch.lastIndexOf('if not names:');
  const callAt = branch.indexOf('accept_friend_requests(names)');
  assert.ok(callAt > guardAt && guardAt > 0, 'accept_friend_requests 必须在空列表挡板之后');
});

test('P1-01 点名：口语名要能对上微信里「昵称+验证语+状态」的整行 Name', () => {
  assert.ok(bridge.includes('def _resolve_request_rows('), '要有名称解析函数');
  const py = [
    pyExtract('_resolve_request_rows'),
    '',
    'ROWS = [',
    '    "小明我是小明",',
    '    "L.我是L.已添加",',
    '    "程天乐我是程天乐已过期",',
    '    "阿May  我是阿May的同事",',
    ']',
    'm, u = _resolve_request_rows(["小明"], ROWS)',
    'assert m == ["小明我是小明"] and u == [], (m, u)',
    'm, u = _resolve_request_rows(["L.我是L.已添加"], ROWS)',
    'assert m == ["L.我是L.已添加"] and u == [], (m, u)   # 服务端回的 raw 原样命中',
    'm, u = _resolve_request_rows(["阿May"], ROWS)',
    'assert m == ["阿May  我是阿May的同事"], (m, u)',
    'm, u = _resolve_request_rows(["查无此人"], ROWS)',
    'assert m == [] and u == ["查无此人"], (m, u)',
    'm, u = _resolve_request_rows(["小明", "小明"], ROWS)',
    'assert m == ["小明我是小明"], (m, u)   # 重复点名去重',
    'm, u = _resolve_request_rows(["小明"], [])',
    'assert m == [] and u == ["小明"], (m, u)',
    'print("OK")',
  ].join('\n');
  assert.match(runPy(py, 'resolve_rows'), /OK/);

  // 解析必须真的被 accept_friend_requests 用上，否则等于没写
  const fn = fnOf('accept_friend_requests', 'def add_friend_by_account(');
  assert.match(fn, /_resolve_request_rows\(want, row_names\)/, '解析结果要真的用上');
  assert.match(fn, /for miss in unresolved:/, '对不上的人要如实报失败');
  // 解析之后 `raw` 已经是列表里的真实 Name，这时用 == 精确命中是对的；
  // 关键是必须发生在解析之后、而且要遍历的是解析结果 want_rows 而不是原始 want。
  const resolveAt = fn.indexOf('_resolve_request_rows(want, row_names)');
  const loopAt = fn.indexOf('for raw in want_rows:');
  const eqAt = fn.indexOf('str(ch.Name or "") == raw');
  assert.ok(loopAt > resolveAt && eqAt > loopAt,
    '必须「先解析 → 再按解析结果遍历 → 才做 == 精确命中」');
  assert.ok(!fn.includes('for raw in want:'), '不能再直接遍历主人给的口语名');
});


// ---------------------------------------------------------------- 图片/附件发出确认

test('图片发完要回读输入框：库的 _paste_attachment_and_send 回车后无条件返回 True', () => {
  // 2026-11-22 用户报「图片在聊天框里一直粘贴发不出来【不点enter】」。
  // 根因在 wechatauto 库：guia.py:_paste_attachment_and_send 按完回车就 return True，
  // 从不确认图片真的发走了；回车被吞时图片就躺在输入框里，调用方还以为成功。
  const libPath = path.join(ROOT, 'runtime', 'python', 'Lib', 'site-packages',
    'wechatauto', 'guia.py');
  if (!fs.existsSync(libPath)) return;      // 没装库的环境（CI）跳过
  const lib = fs.readFileSync(libPath, 'utf8');
  const at = lib.indexOf('def _paste_attachment_and_send(');
  assert.ok(at > 0);
  const body = lib.slice(at, lib.indexOf('def _input_box_has_color_draft(', at));
  assert.match(body, /self\._input\.key\(VK_RETURN\)/);
  assert.match(body, /return True/, '库到这个位置直接返回 True（所以桥接必须自己验）');

  const impl = fnOf('_send_image_file_impl', 'def _send_sticker_impl(');
  assert.match(impl, /base_px = _input_box_pixels\(gui\)/, '发送前要先量基线，供发完清草稿用');
  // 2026-11-28：只靠「输入框空了」判断成功会被静默失败骗过（粘贴压根没发生，
  // 输入框也是空的）。现在必须做数据库正向确认：真的多了一条自己发的图片。
  assert.match(impl, /_seq0 = _conversation_seq\(/, '发送前要取会话水位');
  const confirmAt = impl.indexOf('_image_landed_in_db(');
  const okLogAt = impl.indexOf('已发%s" % label');
  assert.ok(confirmAt > 0 && okLogAt > confirmAt,
    '必须先数据库确认图片真的落库，才允许打「已发」日志（否则日志会骗人）');
  assert.match(impl, /_image_landed_in_db\(_real_chat, _seq0\)/, '确认要用真实会话 id + 水位，不能用显示名');
  assert.match(impl, /如果.*数据库未确认|数据库未确认/, '没确认要如实报失败，不能谎报成功');
  assert.match(impl, /_clear_image_draft\(gui\)/, '失败时要清掉草稿，免得被后面某次回车带走');
});

test('图片发送的数据库确认：认自己发的图片、用真实会话 id 取水位', () => {
  const conf = fnOf('_image_landed_in_db', '_username_by_display');
  assert.match(conf, /get_new_messages\([^)]*since_seq=since_seq/, '要按水位取新消息，不能从头扫');
  assert.match(conf, /_is_sent_image\(m\)/, '图片判定统一走 _is_sent_image（含 gif 表情包）');
  assert.match(conf, /sender_username["']?\s*==\s*me|sender_id["']?\s*==\s*2/,
    '必须是自己发的图片，不能把别人发的图当成功');
  const seq = fnOf('_conversation_seq', '_image_landed_in_db');
  assert.match(seq, /get_messages\(chat_username, limit=1\)/, '水位取真实会话 id 的最新一条');
});

test('gif 表情包落库被存成「文件/链接/卡片」，_is_sent_image 必须认成图片', () => {
  // 2026-11-28 19:04 事故：gif 表情发出去了，DB 里 type='文件/链接/卡片'、
  // 内容是 appmsg(<type>8</type> + <fileext>gif</fileext> + emoticonmd5)。
  // 旧确认只认 type=='图片' → 恒判失败 → 重发 3 次 → 群里收到 4 张重复图。
  const helper = fnOf('_is_sent_image', '_image_landed_in_db');
  assert.match(helper, /["']图片["'].*["']动画表情["']/, '静态图片和动画表情都算图片消息');
  assert.match(helper, /["']文件\/链接\/卡片["']/, '要认文件/链接/卡片类型');
  assert.match(helper, /emoticonmd5|fileext>gif|<type>8<\/type>/, '但要确认是 gif 动图，不是普通文件/链接');
  assert.match(helper, /return False/, '普通文件/链接不能误判成图片');
});

test('草稿检测只扫输入框内部，绝不能往上吃进消息区', () => {
  // 库的 _input_box_has_color_draft 用 scan_y0 = max(100, y0-150) 往上多吃 150px。
  // 本机 H=890 实测：输入框上沿 y=734，它的扫描区到 584 —— 那 150px 是消息区。
  // 刚发出去的图片就在那儿，会被判成「草稿还在」，于是多按一次回车；
  // 输入框里若有残留文字，那一下就把文字发出去了。
  const fn = fnOf('_input_box_pixels', 'def _has_image_draft(');
  // 注释里会因为解释原因提到库的函数名，所以只看真正会执行的代码行
  const code = fn.split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .filter((l) => !/"""/.test(l))
    .join('\n');
  assert.ok(!/_input_box_has_color_draft\s*\(/.test(code),
    '不能调用库那个会上吃 150px 的检测（会扫进消息区）');
  assert.match(fn, /rel = \(x0 \+ 12, y0 \+ 8, x1 - 12, y1 - 8\)/,
    '扫描区必须严格落在输入框内部');
  assert.match(fn, /return \(-1, -1\)/, '认不出要返回哨兵值，不能返回 0');

  const hasFn = fnOf('_has_image_draft', 'def _has_attachment_draft(');
  assert.match(hasFn, /if colored < 0:[^]*?return False/,
    '认不出必须当「没有草稿」，否则读不到就永远补回车 = 重复发送');
  assert.match(hasFn, /colored > baseline \+ 60/, '要用相对基线判断，不能绝对阈值');
  // 实测空输入框彩色点就有 47（边框抗锯齿/占位符），绝对阈值不能卡在 30
  assert.ok(!/return colored > 30\b/.test(hasFn),
    '绝对阈值不能是 30——实测空框就有 47，会每次误判成有草稿、多按一次回车');
});

test('残留草稿清理只按 Ctrl+A / Delete，不会把草稿发出去', () => {
  const fn = fnOf('_clear_image_draft', 'def _send_image_file_impl(');
  assert.match(fn, /0x41, ctrl=True/, 'Ctrl+A 全选');
  assert.match(fn, /0x2E/, 'Delete 删除');
  assert.ok(!/VK_RETURN|0x0D/.test(fn), '清理过程绝不能按回车（那就是「把草稿发出去」）');
  assert.match(fn, /except Exception/, '清理失败不能把整条发送搞崩');
});

test('语音文件那条路也有兜底，但不能用库的 verify=True', () => {
  const fn = fnOf('_send_voice_file_impl', 'def panel_shot(');
  assert.match(fn, /base_dark = _input_box_pixels\(gui\)\[1\]/, '文件卡片是灰的，要用深色点基线');
  assert.match(fn, /_has_attachment_draft\(gui, baseline=base_dark\)/);
  assert.match(fn, /press_enter\(False\)/, '没确认就补一次回车');
  // verify=True 靠 db.search_contact(显示名) 定位会话，长群名实测 0 hits
  // → before_seq=0 → get_new_messages(since_seq=0) 把历史消息全当新的 → 永远报成功
  const code = fn.split('\n')
    .filter((l) => !/^\s*#/.test(l))
    .filter((l) => !/"""/.test(l))
    .join('\n');
  assert.ok(!/verify=True/.test(code),
    '不能用 verify=True（长群名定位不到，等于没验还白等）');
});


// ---------------------------------------------------------------- 2026-11-22 桥接「一直在选聊天」

test('Klicken 占位符不是会话标题：不能拿它判「开错会话」', () => {
  // 库的 uia_driver.py:841 current_chat() 返回的是输入框控件的 Name。
  // 微信主窗卡顿/没画完时 Qt 把它填成德语无障碍占位文案「Klicken sie den text」，
  // 桥接原来当成真标题去比对 → 必然不等 → 判 wrong-chat → 整条放弃还不兜底。
  // 日志里 16:53:26 / 16:54:50 / 16:55:44 连错 3 次，每条白丢一次正常回复。
  assert.ok(bridge.includes('def title_is_garbage('), '要有占位符判据函数');
  const fn = fnOf('title_is_garbage', 'def clean_nickname(');
  assert.match(fn, /_GARBAGE_NAME_RE\.search\(s\)/, '要复用已有的垃圾名正则');
  assert.match(fn, /if not s:\n\s*return False/, '空串不算垃圾（空串是「读不到」，另有分支处理）');

  // uia_send 里两处标题校验都必须先过这一层
  const send = fnOf('uia_send', 'def _send_text_impl(');
  const first = send.indexOf('cur = u.current_chat()');
  const firstGuard = send.indexOf('title_is_garbage(cur)', first);
  const firstUse = send.indexOf('hit_cur = (title_matches(cur, who)', first);
  assert.ok(firstGuard > first && firstUse > firstGuard,
    '第一处：读到的标题要先过 title_is_garbage 才参与比对');

  const openedAt = send.indexOf('opened = str(u.current_chat() or "")', firstUse);
  const secondGuard = send.indexOf('title_is_garbage(opened)', openedAt);
  const secondUse = send.indexOf('if opened and not (title_matches(opened, who)', openedAt);
  assert.ok(secondGuard > openedAt && secondUse > secondGuard,
    '第二处：同样要先过滤，否则 opened 非空就判 wrong-chat');

  // 判成空串之后必须还能继续走（不能改成 return False 直接放弃）
  const guardBlock = send.slice(secondGuard, secondUse);
  assert.ok(!/return False/.test(guardBlock), '占位符只该被当空串，不该当失败直接放弃');
});

test('「刚打开过」必须读 sort_timestamp，不能用 last_timestamp', () => {
  // db.get_sessions() 的 last_time 是「最后一条消息的时间」。拿它当「刚打开」的证据，
  // 只要对方最近发过言就一直满足 —— 任何一次搜错都会判成「已切到目标会话」，
  // 接着 send_text 往当时真正开着的会话里发。这是回错人的风险，不只是慢。
  // 微信打开会话刷新的是 SessionTable.sort_timestamp，所以只能读它。
  assert.ok(bridge.includes('def _session_sort_ts('), '要有读 sort_timestamp 的函数');
  const sortFn = fnOf('_session_sort_ts', 'def _keyboard_target_confident(');
  assert.match(sortFn, /SELECT sort_timestamp FROM SessionTable/, '要直接查 sort_timestamp');
  assert.match(sortFn, /if not uid:\n\s*return 0\.0/, '没 uid 返回 0.0，不能瞎猜');
  assert.match(sortFn, /return 0\.0/, '读不到也要给调用方一个明确值');

  const conf = fnOf('_keyboard_target_confident', 'def verify_sent_locally(');
  assert.match(conf, /ts = _session_sort_ts\(key\)/, '判据要用 _session_sort_ts');
  assert.match(conf, /if ts and \(time\.time\(\) - ts\) < 20\.0:\n\s*return True/,
    '真的刚被激活才 return True（20 秒窗口：搜索→回车→切会话要几秒）');
  // 绝不能再拿 last_time 当「刚打开」的证据。注释里解释原因可以提，
  // 但只要还出现 `.get("last_time")` / `float(...last_time...)` 就是真的在读那个字段。
  assert.ok(!/\.get\(\s*["']last_time["']\s*\)/.test(conf),
    '不能再用 last_time 判断「刚打开」');
  assert.ok(!/\blt\s*=/.test(conf), '旧的 lt 变量要彻底删掉');
});

test('附件发送前要把操作目标拉回微信主窗', () => {
  // 库的 guia.py:1510 在「侧栏点不到 → 走搜索」时 use_window(sub)，
  // 把 main_hwnd 换成独立聊天小窗。小窗一关 is_alive()（guia.py:927 就一句
  // IsWindow(main_hwnd)）立刻假死 → 之后所有附件都报「微信窗口不可见」，
  // 而文字发送正常（它不走 is_alive）。日志 17:15:57 / 17:16:08 / 17:17:16 全挂这上面。
  assert.ok(bridge.includes('def _restore_main_window('), '要有拉回主窗的函数');
  const fn = fnOf('_restore_main_window', 'def _send_image_file_impl(');
  assert.match(fn, /find_weixin_hwnd\(\)/, '主窗句柄要用 find_weixin_hwnd（它认得托盘消息窗）');
  assert.match(fn, /if cur == main:\n\s*return True/, '已经指着主窗就别白折腾');
  assert.match(fn, /gui_obj\.use_window\(main\)/, '要真的调 use_window 换回去');
  assert.match(fn, /except Exception:\n\s*return False/, '拿不到窗口不能把整条发送搞崩');

  // 图片/表情包那条必须在 ensure_gui() 之后、切会话之前拉回
  const img = fnOf('_send_image_file_impl', 'def _send_sticker_impl(');
  const ensureAt = img.indexOf('ensure_gui()');
  const restoreAt = img.indexOf('_restore_main_window(gui)');
  const openAt = img.indexOf('if not _chat_already_open(chat_display_name):');
  assert.ok(ensureAt > 0 && restoreAt > ensureAt && openAt > restoreAt,
    '顺序必须是：ensure_gui → 拉回主窗 → 再切会话');

  // 语音文件那条同样要拉回
  const voice = fnOf('_send_voice_file_impl', 'def panel_shot(');
  assert.match(voice, /_restore_main_window\(gui\)/, '语音文件也要拉回主窗');
});

test('主动搭话发失败的人要冷却，不能每分钟重新切一遍会话', () => {
  // 用户原话「桥联坏了，一直在选聊天」。日志实证：17:36:35 / 17:38:23 / 17:43:03 /
  // 17:47:42 / 17:50:34 对同一个人试了 5 次，每次重新切会话 + 重新调模型 + 失败。
  // 挑人逻辑原本只看「最近 7 天聊过 + 不在 active 里」，跟「刚发失败」无关。
  const care = fnOf('care_watch', 'def followup_watch(');
  // 冷却的读写
  assert.match(care, /def _cool_down_care_targets\(/, '要有记录冷却的函数');
  assert.match(care, /def _care_cooling\(/, '要有读冷却的函数');
  assert.match(care, /st\["careCool"\] = cool/, '冷却状态要落到 care-state.json');
  assert.match(care, /failCooldownSec/, '冷却时长要可配');
  assert.match(care, /max\(600\.0, v\)/, '冷却下限 10 分钟（更短等于没冷却）');
  // 挑人时必须排除冷却中的
  assert.match(care, /cooling = _care_cooling\(\[u for u, _n in cand\]\)/,
    '挑人前先算出还在冷却的人');
  assert.match(care, /if u in active or str\(u\) in cooling:/,
    '冷却中的人不能被选中');
  // 发失败后要真的记进去
  const failAt = care.indexOf('tried.append(u)');
  const coolAt = care.indexOf('_cool_down_care_targets(tried)');
  assert.ok(failAt > 0 && coolAt > failAt, '发送失败后要把这个人记进冷却');
  // 成功仍然走 break（成功就停，别继续发下一个人）
  assert.match(care, /count": sent \+ 1\}\)\n\s*break/,
    '发成功了就 break，不能继续发给下一个人');
});

test('图片只能发一次：不能连着调两遍 gui.send_image', () => {
  // 2026-11-22 自查发现（我 3.29.0 引入的）：`base_px = _input_box_pixels(gui)[0]`
  // 本意是「发送前量基线」，但第一版在它前面**已经**调了一次 gui.send_image，
  // 后面又调一次 → 每张图实发两遍，第一遍的返回值被第二遍覆盖。
  // 用户报「为什么连发了两张图片」可能也有这一份。
  const img = fnOf('_send_image_file_impl', 'def _send_sticker_impl(');
  const calls = img.match(/gui\.send_image\(/g) || [];
  assert.equal(calls.length, 1,
    `只能调一次 gui.send_image，实际 ${calls.length} 次（每多一次就多发一张图）`);
  // 基线必须在发送之前测，否则量到的是「自己刚发出去的那张」
  const baseAt = img.indexOf('base_px = _input_box_pixels(gui)[0]');
  const sendAt = img.indexOf('gui.send_image(');
  assert.ok(baseAt > 0 && sendAt > baseAt, '基线要先量，再发');
});

test('is_alive 要能自己救回来，不能因为小窗句柄失效就永远报「窗口不可见」', () => {
  // 用户 m03216「侨联不发图片了」。日志里 17:52:20 / 18:17:42 / 18:22:52 / 18:23:01
  // 全是「微信窗口不可见（可能锁屏/会话断开）」，而实测主窗 hwnd=3802470
  // visible=1 1320x900 完全正常 → 不是窗口真不可见，是 main_hwnd 指向了废句柄。
  //
  // 只在发附件前调 _restore_main_window 是治标：ensure_chat_open 内部会走
  // open_chat()，侧栏点不到就再 use_window(sub) 一次把刚拉回来的换掉。
  // 所以要在 make_gui 里把 is_alive 本身包一层：句柄失效就地找主窗。
  assert.ok(bridge.includes('def _patch_gui_selfheal('), '要有自愈补丁函数');
  const makeGui = fnOf('make_gui', 'def _patch_gui_selfheal(');
  assert.match(makeGui, /_patch_gui_selfheal\(g\)/, 'make_gui 里要真的打上补丁');
  assert.match(makeGui, /\n\s*return g\s*$/, '打完补丁才返回');

  const fn = fnOf('_patch_gui_selfheal', 'def ensure_gui(');
  assert.match(fn, /orig = gui_obj\.is_alive/, '要留一个原来的 is_alive 做兜底');
  assert.match(fn, /if orig\(\):\n\s*return True/, '原版能过就直接过，不多花一次枚举');
  assert.match(fn, /find_weixin_hwnd\(\)/, '失效了要重新找主窗');
  assert.match(fn, /gui_obj\.use_window\(main\)/, '找到了要真的换回去');
  assert.match(fn, /_whale_selfheal/, '要防重复打补丁（同一 gui 被 patch 两次会无限递归）');
  // 指向的就是主窗那就别再折腾，直接认了
  assert.match(fn, /getattr\(gui_obj, "main_hwnd", 0\) or 0\) == int\(main\)/,
    '指着的就是主窗说明是真没了，不能死循环');
});

test('附件发送前要再拉一次主窗（ensure_chat_open 会把 main_hwnd 换掉）', () => {
  // _restore_main_window 放在 with_window_on_top 之前是不够的：
  // 中间那句 ensure_chat_open → open_chat → use_window(sub) 又把目标换走了。
  // 所以真正的发送调用之前必须再来一次。
  const img = fnOf('_send_image_file_impl', 'def _send_sticker_impl(');
  const baseAt = img.indexOf('base_px = _input_box_pixels(gui)[0]');
  const sendAt = img.indexOf('gui.send_image(');
  const secondRestore = img.indexOf('_restore_main_window(gui)', baseAt);
  assert.ok(secondRestore > baseAt && secondRestore < sendAt,
    '量完基线之后、真正 send_image 之前，必须再拉一次主窗');

  const voice = fnOf('_send_voice_file_impl', 'def panel_shot(');
  const vBase = voice.indexOf('base_dark = _input_box_pixels(gui)[1]');
  const vSend = voice.indexOf('gui.send_file(');
  const vRestore = voice.indexOf('_restore_main_window(gui)', vBase);
  assert.ok(vRestore > vBase && vRestore < vSend, '语音文件同样要补第二次拉回');
});

// —— 2026-11-27 用户报「图片生成失败，解决之正常」的三个真病根 ——
//
// 表面现象：她说了「好，等我一下，我拍一张」，图也画出来了（服务端日志
// `照片：画好了（xxx.png，47s，wan-i2i）`），但群里始终收不到图。
// 桥接日志给出三条互不相同、但都会让图丢掉的原因：
//
//   ① `照片没发出去：{'status':'失败','message':'微信窗口不可见…'}`（17:17/17:48/17:52）
//   ② `发照片 超过 150 秒没返回（UIA 假死？）`（17:54/18:06/18:13）
//   ③ 长名群切不过去：`照片：切不到「…」，这条不发`（19:08/19:10）
//
// 这三条都不是「生图坏了」，所以修的时候必须钉死在这三处，别再让它们悄悄回来。

test('微信最小化时也要还原窗口（IsWindowVisible 骗人，IsIconic 才是真的）', () => {
  // 实测：微信收到托盘/最小化后，IsWindowVisible 仍然是 True，
  //       IsIconic 才是 True，GetWindowRect 退化成 160x28 @(-32000,-32000)。
  // 老代码只判 `not IsWindowVisible` → 一次都不还原 → UIA 打在退化窗口上 → 永久阻塞。
  const fn = fnOf('with_window_on_top', 'def force_foreground(');
  assert.match(fn, /not win32gui\.IsWindowVisible\(hwnd\)\) or win32gui\.IsIconic\(hwnd\)/,
    '判据必须同时看 IsWindowVisible 和 IsIconic（少一个就会漏掉最小化状态）');
  assert.match(fn, /SW_RESTORE/, '最小化/托盘的窗口要真的还原，不能只 ShowWindow');
  assert.match(fn, /was_iconic/, '日志里要能区分「最小化」和「在托盘」，否则排查时看不出来');

  // wake_weixin_window 是「找不到主窗 / 抢不到前台」这条兜底路，同样要认最小化
  const wake = fnOf('wake_weixin_window', 'def make_gui(');
  assert.match(wake, /IsIconic\(hwnd\)/, '拉窗口的兜底也要认最小化');
  assert.match(wake, /SW_RESTORE/, '兜底同样要 SW_RESTORE');

  // 健康闸门不能因为最小化就判死（它会自动还原），但也不能不认它
  assert.match(bridge, /if _wg\.IsIconic\(hwnd\) or not _wg\.IsWindowVisible\(hwnd\):/,
    'wx_window_healthy 要把最小化归到「可恢复」而不是「掉登录」');
});

test('切完会话要记账 gui._current_chat，别让 send_image 再开一遍（会卡死）', () => {
  // 2026-11-27 探针实测：`gui.send_image()` 里最慢/最危险的一句是
  //   `_open_chat_and_settle()` → `open_chat()` → UIA 树遍历（>60 秒不返回，
  //   没有闹钟，外层 ui_call 150 秒超时 →「发照片 超过 150 秒没返回」）。
  // 而桥接的 ensure_chat_open 已经用带 15 秒 _timebox 的路径把会话切好了，
  // 却**没有**写 gui._current_chat —— 于是 send_image 认为「不是当前会话」，
  // 又把那条会卡死的路走一遍。切成功就必须立刻记账。
  const img = fnOf('_send_image_file_impl', 'def _send_sticker_impl(');
  const ensureAt = img.indexOf('ensure_chat_open(chat_display_name, chat_username)');
  assert.ok(ensureAt > 0, '切会话必须走带闹钟的 ensure_chat_open');
  const setAt = img.indexOf('gui._current_chat = chat_display_name', ensureAt);
  const sendAt = img.indexOf('gui.send_image(');
  assert.ok(setAt > 0 && setAt < sendAt,
    'ensure_chat_open 成功之后、send_image 之前，必须写 gui._current_chat');
});

test('图片发送失败后最多重试一次，且不能因此每张发两遍', () => {
  // 加自愈重试时踩过的坑：直接在下面再写一份 `gui.send_image(...)` 会让
  // 老回归测试（"图片只能发一次"）抓住 —— 那测试防的正是「每张图实发两遍」。
  // 所以正常发送和重发必须共用同一个内部函数，全文只留一处 send_image 调用。
  const img = fnOf('_send_image_file_impl', 'def _send_sticker_impl(');
  const calls = img.match(/gui\.send_image\(/g) || [];
  assert.equal(calls.length, 1,
    `全文只能有一处 gui.send_image 调用（重试要复用它），实际 ${calls.length} 处`);

  assert.match(img, /def _do_send\(_tag\)/, '重发要复用同一个 _do_send，不能复制一份');
  assert.match(img, /res = _do_send\("发送"\)/, '第一遍走 _do_send("发送")');
  assert.match(img, /res = _do_send\("重发"\)/, '自愈重发走 _do_send("重发")');

  // 自愈的触发条件：必须是「窗口句柄失效」这一类，不能对所有失败都重发
  // （图发出去一半、对方已收到，再发一次就重复了）
  assert.match(img, /not bool\(res\) and \("窗口不可见" in str\(res\) or "IsWindow" in str\(res\)\)/,
    '只有「窗口句柄失效」才重发，别的失败不能重发');
  // 2026-11-28：静默失败（库返回 True 但数据库没确认）也要重发 ——
  // 这是「生成图片发不出去」的真凶，必须靠数据库确认才能发现。
  // 图片走剪贴板+Ctrl+V 依赖前台焦点（语音通话/浏览器抢焦点会打空），
  // 只重发 1 次不够，改成最多 3 次，每次都唤醒抢焦点。
  assert.match(img, /while not confirmed and _retry < 3:/, '没确认要循环重发，最多 3 次');
  assert.match(img, /res = _do_send\("自愈重发%d" % _retry\)/, '静默失败重发也复用 _do_send');
  assert.match(img, /wake_weixin_window\(\)/, '每次重发前唤醒微信抢焦点');
  // 唤醒逻辑抽成 _wake_and_refocus：找不到主窗先拉出托盘窗口再找
  const wake = fnOf('_wake_and_refocus', 'res = _do_send');
  assert.match(wake, /wake_weixin_window\(\)/, '先把托盘里的窗口拉出来');
  assert.match(wake, /find_weixin_hwnd\(\)/, '拉出来后再找主窗');
  // 重发前必须重新钉回主窗 + 重算坐标，否则坐标还是旧的
  assert.match(wake, /gui\.use_window\(_main\)/, '重发前要真的把操作目标换回主窗');
  assert.match(wake, /refresh_geometry\(gui\)/, '换回主窗后要重算坐标');
});

// —— 2026-11-28 终局根因：焦点点击的坐标偏了 47px ——
//
// 前两次修复（数据库正向确认、多重试 3 次）只是把「谎报成功」变成了「如实报
// 失败」，图依然一张都没发出去。真正的病根是坐标：
//
//   库的 get_input_box()（guia.py:1676）靠像素探针猜输入框，实测屏幕
//   (334,722,1352,839)；UIA 树里真正的聊天输入框（AutomationId=
//   chat_input_field, ClassName=mmui::ChatInputField）是 (368,769,1332,856)
//   —— 上沿差 47px、左沿差 34px。focus_input 点「box 上沿往下 1/4」≈y742，
//   正好落在真实输入框上方的消息区里，焦点压根没给输入框。
//
// 于是 Ctrl+V 打空，而 _input_box_has_color_draft 的 scan_y0 = max(100,y0-150)
// 往上多吃 150px 把群头像/历史图算成草稿（实测彩色点 965 vs 严格内部 315），
// 判「草稿就绪」→ 回车发了个空 → 库无条件 return True。
// 文字消息不受影响，因为它走 uia.send_text（UIA 直写，不点像素坐标）。
//
// 探针 data/_probe_coord.py 三组对照：点像素坐标粘文字→仍空；点 UIA 坐标
// 粘文字→'UIA坐标测试ABC'；点 UIA 坐标粘 CF_HDROP 图片→出现 '\ufffc' 占位符。

test('焦点必须点在 UIA 真实输入框上，不能信像素探针那套偏了 47px 的坐标', () => {
  assert.ok(bridge.includes('def _uia_input_rect('), '要有 UIA 真实输入框矩形的取法');
  assert.ok(bridge.includes('def _patch_gui_focus_input('), '要有换掉 focus_input 的补丁');

  const makeGui = fnOf('make_gui', 'def _patch_gui_selfheal(');
  assert.match(makeGui, /_patch_gui_focus_input\(g\)/, 'make_gui 里要真的打上焦点补丁');
  assert.match(makeGui, /_patch_gui_draft_probe\(g\)/, 'make_gui 里要真的打上草稿检测补丁');

  const rect = fnOf('_uia_input_rect', 'def _patch_gui_focus_input(');
  assert.match(rect, /gui_obj\._get_uia\(\)/, '要从 UIA 引擎拿控件树');
  assert.match(rect, /u\._chat_input\(\)/, '要用库里认得的聊天输入框控件');
  assert.match(rect, /e\.BoundingRectangle/, '要读控件真实矩形，不要像素猜');
  // UIA 不可用（OCR 降级）时必须能退回库的原实现，不能硬失败
  assert.match(rect, /return None/, '拿不到要返回 None 让调用方降级');

  const focus = fnOf('_patch_gui_focus_input', 'def _patch_gui_draft_probe(');
  assert.match(focus, /orig = gui_obj\.focus_input/, '要留原实现做兜底');
  assert.match(focus, /return orig\(box\)/, 'UIA 拿不到时退回像素探针实现');
  assert.match(focus, /_whale_focus_uia/, '要防重复打补丁');
});

test('草稿检测只能扫输入框内部，绝不能向上多吃 150px 进消息区', () => {
  assert.ok(bridge.includes('def _patch_gui_draft_probe('), '要有草稿检测补丁');
  const probe = fnOf('_patch_gui_draft_probe', 'def ensure_gui(');

  // 关键：扫描区必须是「严格框内」，源码里不能再出现 y0-150 这种往上吃的写法。
  // 注释里会引用库原版那行 `scan_y0 = max(100, y0 - 150)` 说明病根，
  // 所以比较前先把 docstring 剥掉，只看真正会执行的代码。
  const probeCode = probe.replace(/"""[\s\S]*?"""/g, '');
  assert.match(probeCode, /_uia_input_rect\(gui_obj\)/, '要优先用 UIA 真实矩形');
  assert.ok(!/y0\s*-\s*150/.test(probeCode),
    '不能再往上多扫 150px —— 那 150px 是消息区，群头像/刚发的图会让空框永远判「有草稿」');
  assert.match(probeCode, /\(x0 \+ 10, y0 \+ 8, x1 - 10, y1 - 8\)/, '扫描区要严格落在框内');
  assert.match(probeCode, /_whale_draft_probe/, '要防重复打补丁');

  // 粘贴没成功要如实返回 False，让库的 range(3) 真的重试
  const hasFalseTail = probe.includes('return False');
  assert.ok(hasFalseTail, '超时没检测到草稿必须返回 False，不能骗库说成功了');
});

// —— 2026-11-28 16:06 新暴露的问题：确认不了就重发 → 群里收到 4 张重复图 ——
//
// 坐标修好后图真的发进群了（库里 1795853172/180/190/200 四条自己发的图片），
// 但数据库确认一直返回 False：微信里没起名的群，显示名是「成员名用、连起来」，
// 成员一进出名字就整个变样（实测拼出来已是「Klicken sie den text、KSLVDurin、
// 你从未离去、于秋雨、<已脱敏-姓名>、乐乐、H.M、L.、应意然、A、冉某、沈赵维」），
// _username_by_display 反查不到 → _real_chat 为空 → 确认恒 False →
// 重试 3 次 → 同一个群里收到 4 张一模一样的图。
//
// 所以「确认不了」绝不能等于「没发出去」。必须有时间水位兜底。

test('会话 id 反查不到时要用时间水位兜底确认，不能因此重复发图', () => {
  assert.ok(bridge.includes('def _image_landed_anywhere('),
    '要有「不管发到哪个会话、只要多了我发的图就算成功」的兜底确认');

  const any = fnOf('_image_landed_anywhere', 'def _username_by_display(');
  assert.match(any, /db\.get_sessions\(\)/, '要扫会话列表，不能只扫一个会话');
  assert.match(any, /since_ts/, '要用时间水位，因为拿不到会话 seq');
  assert.match(any, /get\("sender_id"\) == 2/, '要认「自己发的」（sender_id==2）');
  assert.match(any, /_is_sent_image\(m\)/, '图片判定统一走 _is_sent_image（含 gif 表情包）');

  const img = fnOf('_send_image_file_impl', 'def _send_sticker_impl(');
  // 必须有 _confirm：先按会话 seq，拿不到 id 再走时间水位
  assert.match(img, /def _confirm\(\):/, '确认逻辑要收敛成一个 _confirm');
  assert.match(img, /_image_landed_in_db\(_real_chat, _seq0\)/, '有会话 id 还是走精确 seq');
  assert.match(img, /_image_landed_anywhere\(_ts0\)/, '没会话 id 要走时间水位兜底');
  // 时间水位必须在发送之前拍
  const tsAt = img.indexOf('_ts0 = int(time.time()) - 5');
  const sendAt = img.indexOf('gui.send_image(');
  assert.ok(tsAt > 0 && sendAt > tsAt, '时间水位要先拍，再发');
});

test('显示名反查要能容忍「成员拼接名」的变化', () => {
  const byName = fnOf('_username_by_display', 'def _send_image_file_impl(');
  assert.match(byName, /head = str\(display\)\[:6\]/, '要用前缀粗匹配兜住成员进出');
  assert.match(byName, /endswith\("@chatroom"\)/, '多候选时要优先群，群才是长拼接名');
});

// —— 2026-11-28 再深一层：uia_compat 也没修对，get_input_box 依然偏 ——
//
// 加载 uia_compat（桥接启动时本来就会 import）之后再量：
//   get_input_box(屏幕)  = (432,722,1796,839)
//   UIA 真实输入框(屏幕) = (368,769,1332,856)
//   偏差 top=47px  left=-64px  bottom=17px
//   点 get_input_box 内部 (1114,750) 再粘文字 → 输入框 ''（没焦点）
//
// 所以只改 focus_input 不够：_input_box_has_text 之类还用 get_input_box 的地方
// 会继续在错框上判断。两个入口必须统一口径。

test('get_input_box 也要以 UIA 真实矩形为准，别让调用方各自算各自的', () => {
  assert.ok(bridge.includes('def _patch_gui_input_box('), '要有统一坐标口径的补丁');
  const fn = fnOf('_patch_gui_input_box', 'def _patch_gui_draft_probe(');
  assert.match(fn, /_uia_input_rect\(gui_obj\)/, '要以 UIA 真实矩形为准');
  assert.match(fn, /orig = gui_obj\.get_input_box/, '要留原实现兜底');
  assert.match(fn, /return orig\(\)/, 'UIA 拿不到要退回原实现');
  // 必须转回渲染相对坐标 —— 库里所有 rel 坐标都相对渲染窗
  assert.match(fn, /left - gui_obj\.origin_x/, 'UIA 是屏幕坐标，要转成渲染相对');
  assert.match(fn, /_whale_input_box/, '要防重复打补丁');

  const makeGui = fnOf('make_gui', 'def _patch_gui_selfheal(');
  assert.match(makeGui, /_patch_gui_input_box\(g\)/, 'make_gui 里要真的打上');
});
