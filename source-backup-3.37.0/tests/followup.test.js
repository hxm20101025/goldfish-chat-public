'use strict';

/**
 * 追问（followup）：刚聊得起劲，对方突然没声了 —— 她隔一会儿再接一句。
 *
 * 这里只测纯函数（src/followup.js）：判「该不该追」和「追什么语气」都在里面，
 * 服务端和桥接只负责搬运，所以测试不用起服务、不用连微信。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const followup = require(path.join(ROOT, 'src', 'followup'));
const { DEFAULT_CONFIG } = require(path.join(ROOT, 'src', 'config'));

const NOW = new Date(2026, 4, 1, 15, 0, 0).getTime();
const MIN = 60000;

/**
 * 造一段消息：旧→新。
 * `said` = 她连着说了几句（第一句是原来那个问句，后面每多一句就算追过一次）。
 */
function thread(lastText, idleMinutes, { said = 1 } = {}) {
  const msgs = [];
  const extra = Math.max(0, said - 1);
  msgs.push({ role: 'assistant', text: '原来的问句？', ts: NOW - (idleMinutes + (extra + 1) * 30) * MIN });
  for (let i = 0; i < extra; i += 1) {
    msgs.push({ role: 'assistant', text: `第 ${i + 1} 次追问`, ts: NOW - (idleMinutes + (extra - i) * 20) * MIN });
  }
  if (extra > 0) {
    // 最后一条就是最近那次追问，改一下文案和时间
    msgs.pop();
    msgs.push({ role: 'assistant', text: lastText, ts: NOW - idleMinutes * MIN });
  } else {
    msgs[0].text = lastText;
    msgs[0].ts = NOW - idleMinutes * MIN;
  }
  return msgs;
}

test('她问了一句、对方半天没回 → 该追问', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const out = followup.followupDue(cfg, { messages: thread('你今晚吃啥了？', 15), now: NOW });
  assert.equal(out.due, true, JSON.stringify(out));
  assert.equal(out.reason, 'ok');
  assert.equal(out.idleMinutes, 15);
  assert.equal(out.chain, 1, '她只说了这一句，还没追过');
});

test('她最后一句是陈述句就别追（没人回很正常，追就是催）', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const out = followup.followupDue(cfg, { messages: thread('我今天画了一下午画', 30), now: NOW });
  assert.equal(out.due, false);
  assert.equal(out.reason, 'not_a_question');
});

test('「在吗」「你吃了吗」这种也算在等回答', () => {
  for (const line of ['在吗', '你吃了吗', '你觉得呢', '明天要不要一起去']) {
    assert.ok(followup.looksLikeQuestion(line), `「${line}」应该算在问`);
  }
  for (const line of ['我去洗澡了', '今天好累', '知道了', '']) {
    assert.ok(!followup.looksLikeQuestion(line), `「${line}」不该算在问`);
  }
});

test('对方刚回过、球在她那边时不追（不是没接上，是还没轮到她说）', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const msgs = [
    { role: 'assistant', text: '你今晚吃啥了？', ts: NOW - 30 * MIN },
    { role: 'user', text: '刚吃完', ts: NOW - 20 * MIN },
  ];
  const out = followup.followupDue(cfg, { messages: msgs, now: NOW });
  assert.equal(out.due, false);
  assert.equal(out.reason, 'not_my_turn');
});

test('才过了几分钟先别追', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const out = followup.followupDue(cfg, { messages: thread('你今晚吃啥了？', 3), now: NOW });
  assert.equal(out.due, false);
  assert.equal(out.reason, 'too_soon');
});

test('两三个小时前的问句现在补一句像诈尸，不追', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const out = followup.followupDue(cfg, { messages: thread('你今晚吃啥了？', 200), now: NOW });
  assert.equal(out.due, false);
  assert.equal(out.reason, 'expired');
});

test('连着追了 maxChain 次就停手', () => {
  const cfg = followup.normalizeFollowup({ followup: { maxChain: 2 } });
  const ok = followup.followupDue(cfg, { messages: thread('在吗？', 20, { said: 2 }), now: NOW });
  assert.equal(ok.due, true, JSON.stringify(ok));
  const tooMany = followup.followupDue(cfg, { messages: thread('在吗？', 20, { said: 3 }), now: NOW });
  assert.equal(tooMany.due, false);
  assert.equal(tooMany.reason, 'chain_full');
});

test('今天额度用完就不再追了', () => {
  const cfg = followup.normalizeFollowup({ followup: { maxPerDay: 1 } });
  const out = followup.followupDue(cfg, { messages: thread('在吗？', 20), now: NOW, sentToday: 1 });
  assert.equal(out.due, false);
  assert.equal(out.reason, 'daily_cap');
});

test('两次追问之间要隔够 minGapMinutes', () => {
  const cfg = followup.normalizeFollowup({ followup: { minGapMinutes: 20 } });
  const out = followup.followupDue(cfg, {
    messages: thread('在吗？', 40),
    now: NOW,
    lastAskAt: NOW - 5 * MIN,
  });
  assert.equal(out.due, false);
  assert.equal(out.reason, 'too_soon');
});

test('关掉开关就一次都不追', () => {
  const cfg = followup.normalizeFollowup({ followup: { enabled: false } });
  const out = followup.followupDue(cfg, { messages: thread('在吗？', 30), now: NOW });
  assert.equal(out.due, false);
  assert.equal(out.reason, 'disabled');
});

test('群聊不追问（群里没人接话太正常）', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const picked = followup.pickDue(cfg, [
    { key: 'wechat:g:123@chatroom', chat: '123@chatroom', messages: thread('有人吗？', 30) },
    { key: 'wechat:u:wxid_abc', chat: 'wxid_abc', messages: thread('你在忙吗？', 30) },
  ], { now: NOW });
  assert.equal(picked.length, 1);
  assert.equal(picked[0].key, 'wechat:u:wxid_abc');
});

test('多个会话都该追时，静得最久的排在最前面', () => {
  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const picked = followup.pickDue(cfg, [
    { key: 'wechat:u:a', chat: 'a', messages: thread('你吃了吗？', 20) },
    { key: 'wechat:u:b', chat: 'b', messages: thread('你睡了吗？', 60) },
  ], { now: NOW });
  assert.equal(picked.length, 2);
  assert.equal(picked[0].chat, 'b');
});

test('追问的提示词：接着刚才那句问，别催别道歉', () => {
  const { system } = followup.buildFollowupPrompt({
    persona: { name: '鲸鲸' },
    name: 'Deepseek',
    hour: 22,
    lastText: '你今晚吃啥了？',
    recent: ['鲸鲸：你今晚吃啥了？'],
    chain: 1,
    affinity: 70,
    trust: 60,
  });
  assert.match(system, /你今晚吃啥了|接.*刚才/s, '要接着刚才那句');
  assert.match(system, /不要连发「在吗」/, '要明确禁止催命三连');
  assert.match(system, /不要质问/, '要禁止质问');
  assert.match(system, /留台阶/, '要留台阶');
  assert.match(system, /晚上/, '要带时间感');
});

test('第二次追问语气要更轻，甚至自己把话接下去', () => {
  const first = followup.buildFollowupPrompt({ name: 'A', lastText: '在吗？', chain: 1 }).system;
  const second = followup.buildFollowupPrompt({ name: 'A', lastText: '在吗？', chain: 2 }).system;
  assert.ok(/这是第二次/.test(second), second);
  assert.ok(!/这是第二次/.test(first), first);
  assert.ok(/更像在催|别像在催|不要把话头自己接下去/.test(second) || /自己把话接下去|把话头自己接下去/.test(second), second);
});

test('生成的句子要清掉引号和多余换行，且别超长', () => {
  assert.equal(followup.cleanFollowupText('“你还在忙吗”\n多余解释'), '你还在忙吗');
  assert.equal(followup.cleanFollowupText('  \n\n  '), '');
  assert.ok(followup.cleanFollowupText('长'.repeat(200)).length <= 60);
});

test('配置默认值合理，而且能被部分覆盖', () => {
  const base = followup.normalizeFollowup(DEFAULT_CONFIG);
  assert.equal(base.enabled, true);
  assert.equal(base.idleMinutes, 12);
  assert.equal(base.expireMinutes, 120);
  const custom = followup.normalizeFollowup({ followup: { idleMinutes: 3, maxChain: 1 } });
  assert.equal(custom.idleMinutes, 3);
  assert.equal(custom.maxChain, 1);
  assert.equal(custom.maxPerDay, base.maxPerDay, '没写的沿用默认');
  // 乱填的东西要收回到安全范围
  const bad = followup.normalizeFollowup({ followup: { idleMinutes: -5, maxChain: 99, maxPerDay: -2 } });
  assert.ok(bad.idleMinutes >= 1);
  assert.ok(bad.maxChain <= 5);
  assert.ok(bad.maxPerDay >= 0);
});

test('server.js 与桥接都接上了追问这条链路', () => {
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(server, /require\('\.\/src\/followup'\)/);
  assert.match(server, /'\/api\/followup\/due'/);
  assert.match(server, /'\/api\/followup'/);
  assert.match(server, /'\/api\/followup\/sent'/);
  assert.match(server, /followup-state\.json/);

  const bridge = fs.readFileSync(path.join(ROOT, 'examples', 'wechatauto_bridge.py'), 'utf8');
  assert.match(bridge, /def followup_watch\(\)/);
  assert.match(bridge, /\/api\/followup\/due/);
  assert.match(bridge, /\/api\/followup\/sent/);
  assert.match(bridge, /start_bg\("followup_watch", followup_watch\)/, '要走统一线程外壳');
});

test('追问发不出去时不能每 90 秒重来一遍（先记账再发）', () => {
  // 以前：发送成功才回报 /api/followup/sent，UIA 发不出去时服务端还以为「没追」，
  // 90 秒后又判该追 —— 2026-11-20 08:39~10:33 对同一个人连追 76 次，每次一次模型调用。
  const bridge = fs.readFileSync(path.join(ROOT, 'examples', 'wechatauto_bridge.py'), 'utf8');
  const at = bridge.indexOf('def followup_watch(');
  assert.ok(at > 0, '找不到 followup_watch');
  const fn = bridge.slice(at, bridge.indexOf('\n    def birthday_watch(', at));
  const sentIdx = fn.indexOf('/api/followup/sent');
  const sendIdx = fn.indexOf('send_text(');
  assert.ok(sentIdx > 0 && sendIdx > 0, '回报和发送都要在');
  assert.ok(sentIdx < sendIdx, '要先记「追过一次」再发，否则发不出去会被无限重试');
});

test('历史里的附件记号不影响「这句在不在等回答」', () => {
  // 文字 + 表情包：历史里会存成「在吗？[表情包:疑惑]」。
  // 不摘掉记号的话，结尾不是问号 → 判成「不是问句」→ 对方没回她也不追。
  assert.equal(followup.looksLikeQuestion('在吗？[表情包:疑惑]'), true);
  assert.equal(followup.looksLikeQuestion('你吃了吗[表情包:无语]'), true, '句尾的「吗」在摘掉记号后才看得见');
  assert.equal(followup.looksLikeQuestion('早点睡吧 [语音:晚安]'), false, '陈述句加了语音记号也还是陈述句');

  const cfg = followup.normalizeFollowup(DEFAULT_CONFIG);
  const msgs = [
    { role: 'user', text: '在吗', ts: NOW - 40 * MIN },
    { role: 'assistant', text: '在呀，咋啦？[表情包:开心·这张是你自己]', ts: NOW - 13 * MIN },
  ];
  const v = followup.followupDue(cfg, { messages: msgs, now: NOW, sentToday: 0, lastAskAt: 0 });
  assert.equal(v.due, true, '带着附件记号的问句照样要能触发追问：' + JSON.stringify(v));
});

test('追问提示词里不把附件记号念给对方听', () => {
  const built = followup.buildFollowupPrompt({
    persona: { name: '鲸鲸' },
    name: '阿螈',
    lastText: '在吗？[表情包:疑惑]',
    recent: ['鲸鲸：在呀[表情包:开心]'],
  });
  assert.doesNotMatch(built.user, /\[表情包/);
  assert.match(built.user, /在吗/);
});
