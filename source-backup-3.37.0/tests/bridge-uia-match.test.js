// 桥接 UIA 会话匹配 + UI 线程卡死自救的回归。
// 背景（2026-11-21 22:22 实录）：长群名在会话列表里被截断成「前缀…」，而每个成员名
// 又都是私聊行名、恰好是群名的子串 —— 旧打分把「前缀」和「包含」算成同分，一群候选
// 平分 → 「不猜，回退搜索框」→ 搜索框打不开 → UI 线程被一个永不返回的 COM 调用堵死，
// 一句话都发不出去（22:23~22:30 卡 7 分钟；19:35~20:48 卡过 73 分钟）。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('会话行打分：截断的长群名要唯一胜出，成员名只是弱匹配', () => {
  const src = read(path.join('examples', 'uia_compat.py'));
  const start = src.indexOf('def _name_tokens');
  const lineStart = src.lastIndexOf('\n', start) + 1;
  const end = src.indexOf('def open_chat(self');
  assert.ok(start > 0 && end > start, 'uia_compat 里找不到 _name_tokens.._row_score 代码段');
  // 这段在 apply() 里是嵌套缩进的，拿出来要先把公共缩进剥掉
  const lines = src.slice(lineStart, end).split('\n');
  const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length);
  const min = Math.min(...indents);
  const code = lines.map((l) => (l.trim() ? l.slice(min) : '')).join('\n');

  const GROUP = 'KSLVDurin、你从未离去、于秋雨、<已脱敏-姓名>、乐乐、H.M、L.、应意然、A、冉某、沈赵维';
  const LIVE_ROW = '南梁结局是北朝、冉某、应意然、*死李俊一、L.、你从未离去、KSLVDurin、<已脱敏-姓名>、沈赵维、于秋雨';
  const py = [
    '# -*- coding: utf-8 -*-',
    'import re',
    code,
    `GROUP = ${JSON.stringify(GROUP)}`,
    `LIVE_ROW = ${JSON.stringify(LIVE_ROW)}`,
    'rows = {',
    `  "KSLVDurin、你从未离去、于秋雨、<已脱敏-姓名>…": 2,   # 列表里截断的群行：2（前缀）`,
    `  LIVE_ROW: 3,                                    # 真机抓到的动态成员串：3（重合 8/10）`,
    `  ${JSON.stringify('<已脱敏-姓名>')}: 5,                  # 成员私聊行：弱包含 5`,
    `  "L.": 5,`,
    `  GROUP: 0,                                        # 完整同名行：精确 0`,
    `  "阿螈（备注）": 4,`,
    '}',
    'out = {}',
    'for row, want in rows.items():',
    '    got = _row_score(row, [GROUP if "（备注）" not in row else "阿螈"])',
    '    out[row] = got',
    '    assert got == want, (row, got, want)',
    '# 场景 1：列表里只有截断行 + 成员私聊行，截断行必须唯一胜出',
    'cands = [("KSLVDurin、你从未离去、于秋雨、<已脱敏-姓名>…", _row_score("KSLVDurin、你从未离去、于秋雨、<已脱敏-姓名>…", [GROUP])),',
    '         ("<已脱敏-姓名>", _row_score("<已脱敏-姓名>", [GROUP])),',
    '         ("L.", _row_score("L.", [GROUP]))]',
    'best = min(cands, key=lambda kv: kv[1] if kv[1] is not None else 99)',
    'winners = [kv for kv in cands if kv[1] == best[1]]',
    'assert len(winners) == 1 and winners[0][0].startswith("KSLVDurin"), winners',
    '# 场景 2（23:10 真机）：列表里是动态成员串，群行必须压过同名的成员私聊行',
    'cands2 = [(LIVE_ROW, _row_score(LIVE_ROW, [GROUP])),',
    '          ("<已脱敏-姓名>", _row_score("<已脱敏-姓名>", [GROUP])),',
    '          ("L.", _row_score("L.", [GROUP]))]',
    'best2 = min(cands2, key=lambda kv: kv[1] if kv[1] is not None else 99)',
    'winners2 = [kv for kv in cands2 if kv[1] == best2[1]]',
    'assert len(winners2) == 1 and winners2[0][0] == LIVE_ROW, winners2',
    'print("OK")',
  ].join('\n');
  const tmp = path.join(ROOT, '.workbuddy', 'tmp', 'row_score_selftest.py');
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  fs.writeFileSync(tmp, py, 'utf8');
  const exe = path.join(ROOT, 'runtime', 'python', 'python.exe');
  const out = execFileSync(exe, [tmp], { encoding: 'utf8', timeout: 30000 });
  assert.match(out, /OK/);
}, { timeout: 40000 });

test('看门狗计时器：连环超时不能一直往后推（否则 180 秒自杀线永远到不了）', () => {
  const src = read(path.join('examples', 'wechatauto_bridge.py'));
  assert.match(src, /if not float\(UI_STUCK\["since"\] or 0\.0\):\s*\n\s*UI_STUCK\.update\(since=time\.time\(\), label=label or "UI 操作"\)/,
    '超时时必须只在 since 为空时才开始计时，否则每次重试都重置计时器，UI 卡死 73 分钟也不会触发重启');
});

test('uia_compat：动态成员串按重合度算 3 分，弱匹配降到 5 分', () => {
  const src = read(path.join('examples', 'uia_compat.py'));
  assert.match(src, /def _strip_ellipsis/, '要有省略号剥离');
  assert.match(src, /al\.startswith\(nm2\) and len\(al\) > len\(nm2\):\s*\n\s*return 2/, '行名是目标前缀应得 2 分');
  assert.match(src, /len\(common\) >= 2 and len\(common\) \* 2 >= min\(len\(ntok\), len\(atok\)\):\s*\n\s*return 3/, '成员集合高度重合应得 3 分');
  assert.match(src, /if al in nm or nm in al:\s*\n\s*return 5/, '包含只是弱匹配（5 分）');
  assert.match(src, /cur_score is not None and cur_score <= 3/, '点开会话后，数据库群名与动态成员串高度重合也要算验证通过');
});
