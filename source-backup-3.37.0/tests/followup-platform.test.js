/**
 * 复现脚本：web 端的 help-check 测试会话被「微信桥接」当成真人私聊去追问。
 *
 * 现象：src/followup.js pickDue() 只要求 key 里含 ':u:'，
 *      web 会话的 key 是 `web:u:<sessionId>:private` —— 也含 ':u:'，于是被判成
 *      「可以追问的私聊」。桥接每 90 秒轮询 /api/followup/due，拿到 chat 后
 *      用 display_name()/send_text() 去微信里找人，找一个根本不存在的微信名。
 *
 * 实测证据：wechatauto_logs/app_20261212.log 里 'help-check-1797037747310:private' 出现 18 次，
 *          全是「会话列表里没有 …，回退搜索框」，然后把追问真的记成「已发出」3 次
 *          （data/followup-state.json perChat 里记着 1797040981624）。
 */
'use strict';

const fs = require('node:fs');
const followup = require('../src/followup');

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra ? '  <-- ' + extra : ''}`); }
}

console.log('=== 1. pickDue 不该把 web 会话当成微信私聊 ===');
{
  const now = Date.now();
  const cfg = followup.normalizeFollowup({ enabled: true });
  const sessions = [
    // web 测试会话：她问了一句，对方没回 —— 按老逻辑会被追问
    { key: 'web:u:help-check-1797037747310:private', chat: 'help-check-1797037747310:private', messages: [
      { role: 'user', text: '你能做什么', ts: now - 30 * 60 * 1000 },
      { role: 'assistant', text: '能做的挺杂的，陪你聊天…', ts: now - 30 * 60 * 1000 + 1000 },
    ] },
    // 真微信私聊：同样状态，这个应该被追问
    { key: 'wechat:u:wxid_aaaa', chat: 'wxid_aaaa', messages: [
      { role: 'user', text: '在吗', ts: now - 30 * 60 * 1000 },
      { role: 'assistant', text: '你晚上有事吗？', ts: now - 30 * 60 * 1000 + 1000 },
    ] },
  ];
  const due = followup.pickDue(cfg, sessions, { now, state: null });
  const keys = due.map((x) => x.key);
  ok('web 会话被排除', !keys.includes('web:u:help-check-1797037747310:private'), JSON.stringify(keys));
  ok('真微信私聊仍会被追问', keys.includes('wechat:u:wxid_aaaa'), JSON.stringify(keys));
}

console.log('\n=== 2. 只认真正能发出去的平台（wechat / douyin） ===');
{
  const now = Date.now();
  const cfg = followup.normalizeFollowup({ enabled: true });
  const mk = (key) => ({ key, chat: key.split(':').slice(2, -1).join(':'), messages: [
    { role: 'user', text: '睡了吗', ts: now - 40 * 60 * 1000 },
    { role: 'assistant', text: '还没呢', ts: now - 40 * 60 * 1000 + 1000 },
  ] });
  const due = followup.pickDue(cfg, [
    mk('wechat:u:wxid_bbbb'),
    mk('douyin:u:uid_cccc'),
    mk('web:u:abc:private'),
    mk('qq:u:12345'),
  ], { now, state: null });
  const keys = due.map((x) => x.key);
  ok('wechat:u: 保留', keys.includes('wechat:u:wxid_bbbb'));
  ok('douyin:u: 保留', keys.includes('douyin:u:uid_cccc'));
  ok('web:u: 排除', !keys.includes('web:u:abc:private'));
  ok('未知平台 qq:u: 排除（不然又去微信里找一个不存在的人）', !keys.includes('qq:u:12345'));
}

console.log('\n=== 3. 群里/@ 的判定不受影响（回归） ===');
{
  const now = Date.now();
  const cfg = followup.normalizeFollowup({ enabled: true });
  const due = followup.pickDue(cfg, [
    { key: 'wechat:g:49573521571@chatroom', chat: '49573521571@chatroom', messages: [
      { role: 'user', text: '哈哈哈', ts: now - 60 * 60 * 1000 },
      { role: 'assistant', text: '笑死', ts: now - 60 * 60 * 1000 + 1000 },
    ] },
  ], { now, state: null });
  ok('群聊不追问（原有行为保持不变）', due.length === 0, JSON.stringify(due.map((x) => x.key)));
}

console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
process.exit(fail ? 1 : 0);


