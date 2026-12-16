'use strict';
/**
 * 动作失败返还（2026-12-07 t5 P0）。
 *
 * 事故：拍一拍 / 发朋友圈 / 加好友失败时，服务端只 `logger.info` 一行，
 * 主人手机上收不到任何东西 —— 网页点「拍一拍<示例用户名>」，桥接报「打不开会话「<示例用户名>」」，
 * 用户等一晚上也不知道。这就是「假返还」。
 *
 * 这里锁两件事：
 *   ① 文案：失败要有一句能看懂的中文，且带上是哪个动作、对谁、为什么；
 *   ② 防刷屏：同 kind + 同原因 5 分钟内只发一次（桥接每 5 秒来取一次，
 *      没有节流会把主人手机刷爆）。
 */
const test = require('node:test');
const assert = require('node:assert');

const notice = require('../src/actionNotices');

test('拍一拍失败：文案点名对象和原因', () => {
  const text = notice.noticeTextFor({
    kind: 'poke', status: 'failed', note: '打不开会话「<示例用户名>」',
    payload: { who: '<示例用户名>' },
  });
  assert.match(text, /拍拍/);
  assert.match(text, /<示例用户名>/);
  assert.match(text, /打不开会话/);
});

test('发朋友圈失败 / 加好友失败也各自有中文动词', () => {
  const moments = notice.noticeTextFor({
    kind: 'moments', status: 'failed', note: '朋友圈入口没出来', payload: { text: '今天好累' },
  });
  assert.match(moments, /发朋友圈/);
  assert.match(moments, /没成/);
  assert.match(moments, /朋友圈入口没出来/);

  const friend = notice.noticeTextFor({
    kind: 'friend', status: 'failed', note: '搜索不到这个人', payload: { account: 'wxid_abc' },
  });
  assert.match(friend, /加好友/);
  assert.match(friend, /wxid_abc/);
});

test('成功 / 跳过 / 空条目都不通知（不能把成功消息当失败发出去）', () => {
  assert.equal(notice.noticeTextFor({ kind: 'poke', status: 'done', payload: { who: 'A' } }), '');
  assert.equal(notice.noticeTextFor({ kind: 'poke', status: 'skipped', payload: { who: 'A' } }), '');
  assert.equal(notice.noticeTextFor({ kind: 'poke', status: 'pending', payload: { who: 'A' } }), '');
  assert.equal(notice.noticeTextFor(null), '');
});

test('没有 note 时也要给一句可读的原因，不能空着', () => {
  const text = notice.noticeTextFor({ kind: 'poke', status: 'failed', payload: { who: '<示例用户名>' } });
  assert.ok(text.length > 6);
  assert.match(text, /不知道哪儿卡住了/);
});

test('防刷屏：同 kind 同原因 5 分钟内只放行一次', () => {
  const d = new notice.NoticeDeduper({ windowMs: 5 * 60 * 1000, now: () => 0 });
  assert.equal(d.should('poke', '打不开会话「<示例用户名>」', 1000), true, '第一次放行');
  assert.equal(d.should('poke', '打不开会话「<示例用户名>」', 2000), false, '同因 1 秒后要拦');
  assert.equal(d.should('poke', '打不开会话「<示例用户名>」', 1000 + 5 * 60 * 1000 - 1), false, '窗口内最后一次仍要拦');
  assert.equal(d.should('poke', '打不开会话「<示例用户名>」', 1000 + 5 * 60 * 1000), true, '过了窗口再放行');
});

test('防刷屏不误伤：不同动作 / 不同原因各自独立', () => {
  const d = new notice.NoticeDeduper({ windowMs: 60000, now: () => 0 });
  assert.equal(d.should('poke', '打不开会话「<示例用户名>」', 0), true);
  assert.equal(d.should('moments', '打不开会话「<示例用户名>」', 10), true, '不同 kind 不互相影响');
  assert.equal(d.should('poke', '搜索不到这个人', 20), true, '不同原因不互相影响');
});

test('原因里的数字/随机 id 会被归一化，避免每次都是「新原因」刷屏', () => {
  const d = new notice.NoticeDeduper({ windowMs: 60000, now: () => 0 });
  assert.equal(d.should('poke', 'UI 超时 12000ms（req 7f3a9c21）', 0), true);
  assert.equal(d.should('poke', 'UI 超时 15300ms（req 91bc20aa）', 1000), false, '只差数字不算不同原因');
});

test('长跑进程里 Map 不会无限涨（过期项会被清掉）', () => {
  const d = new notice.NoticeDeduper({ windowMs: 1000, now: () => 0 });
  for (let i = 0; i < 400; i += 1) d.should('poke', 'reason-' + i, i * 10);
  assert.ok(d.last.size <= 200, 'Map 大小应被压住，实际 ' + d.last.size);
});
