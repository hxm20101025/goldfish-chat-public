'use strict';
/**
 * 动作失败 → 主人真的收到通知（2026-12-07 t5 P0 假返还）。
 *
 * 端到端锁住服务端这一段：
 *   ① 桥接回报 failed → /api/act/done 返回 notice 文案；
 *   ② 通知进 data/action-notices.json，能在 GET /api/act 的 pendingNotices 里看到；
 *   ③ 桥接下一次 /api/act/take 会领走这批通知（notices 字段），领走后队列清空；
 *   ④ 同 kind + 同原因 5 分钟内第二次失败不再入队（不刷屏）；
 *   ⑤ 成功的动作一条通知都不产生。
 *
 * 注意：/api/act/take 会「取走即清空」通知，所以断言通知时要看 take 的返回，
 * 不能在中途 take 过之后再看 pendingNotices（那一定是 0）。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startServer } = require('../server');

async function boot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-actnotice-'));
  const cfg = { server: { port: 0, openBrowser: false } };
  cfg.persona = { master: { names: ['Master'], wxids: ['wxid_test_master'] } };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg));
  const instance = await startServer({ root, env: {}, port: 0, openBrowser: false });
  const token = (await (await fetch(instance.url + '/api/act-token')).json()).token;
  return { instance, root, token };
}

const bridgeHeaders = (token) => ({ 'X-Whale-Bridge': '1', 'X-Whale-Token': token });

async function queueAct(instance, token, { kind, payload }) {
  const q = await (
    await fetch(instance.url + '/api/act', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Whale-Token': token },
      body: JSON.stringify({ kind, payload }),
    })
  ).json();
  assert.ok(q.action && q.action.id, '应该排进队列');
  return q.action.id;
}

async function take(instance, token) {
  return (await fetch(instance.url + '/api/act/take', { headers: bridgeHeaders(token) })).json();
}

async function reportFail(instance, token, id, note) {
  return (
    await fetch(instance.url + '/api/act/done', {
      method: 'POST',
      headers: { ...bridgeHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, ok: false, note }),
    })
  ).json();
}

async function failOne(instance, token, { kind, payload, note }) {
  const id = await queueAct(instance, token, { kind, payload });
  const before = await take(instance, token);     // 顺路领走之前积压的通知
  assert.equal(before.task && before.task.id, id, '桥接取到的应该是刚排的那条');
  const done = await reportFail(instance, token, id, note);
  return { id, done, noticesBefore: before.notices || [] };
}

test('拍一拍失败 → /api/act/done 带一句中文通知，并且入队等桥接领', async () => {
  const { instance, root, token } = await boot();
  try {
    const id = await queueAct(instance, token, { kind: 'poke', payload: { who: '<示例用户名>' } });
    const taken = await take(instance, token);
    assert.equal(taken.task.id, id);
    assert.equal((taken.notices || []).length, 0, '还没有失败，不该有通知');
    const done = await reportFail(instance, token, id, '打不开会话「<示例用户名>」');
    assert.equal(done.ok, true);
    assert.equal(done.action.status, 'failed');
    assert.match(String(done.notice || ''), /拍拍/);
    assert.match(String(done.notice || ''), /<示例用户名>/);
    assert.match(String(done.notice || ''), /打不开会话/);

    const list = await (await fetch(instance.url + '/api/act')).json();
    assert.equal(list.pendingNotices.length, 1, '通知应该留在待发队列里');
    assert.match(String(list.pendingNotices[0].text), /拍拍「<示例用户名>」没成/);
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('桥接下次 /api/act/take 会领走通知，并且只领一次（不重复骚扰主人）', async () => {
  const { instance, root, token } = await boot();
  try {
    const { noticesBefore } = await failOne(instance, token, {
      kind: 'friend', payload: { account: 'wxid_abc' }, note: '搜索不到这个人',
    });
    assert.equal(noticesBefore.length, 0);
    const first = await take(instance, token);
    assert.equal((first.notices || []).length, 1, '这一次 take 应该拿到通知');
    assert.match(String(first.notices[0].text), /加好友「wxid_abc」没成/);

    const second = await take(instance, token);
    assert.equal((second.notices || []).length, 0, '通知是「取走即清空」，不能每次 take 都重发');
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('防刷屏：同动作同原因 5 分钟内只通知一次', async () => {
  const { instance, root, token } = await boot();
  try {
    const a = await failOne(instance, token, {
      kind: 'poke', payload: { who: '<示例用户名>' }, note: '打不开会话「<示例用户名>」',
    });
    assert.ok(a.done.notice, '第一次应该有通知');

    const b = await failOne(instance, token, {
      kind: 'poke', payload: { who: '李四' }, note: '打不开会话「<示例用户名>」',
    });
    // 第二次 take 领走了第一条通知（正常投递），但第二次失败本身不该再产生新通知
    assert.equal(b.noticesBefore.length, 1, '第一条通知应被这一次 take 领走');
    assert.equal(b.done.notice, '', '同 kind 同原因第二次不该再发');

    const list = await (await fetch(instance.url + '/api/act')).json();
    assert.equal(
      list.pendingNotices.length, 0,
      '队列里不该再多出一条；实际：' + JSON.stringify(list.pendingNotices),
    );
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('成功的动作不产生任何通知（别把成功当失败发出去）', async () => {
  const { instance, root, token } = await boot();
  try {
    const id = await queueAct(instance, token, { kind: 'poke', payload: { who: '<示例用户名>' } });
    await take(instance, token);
    const done = await (
      await fetch(instance.url + '/api/act/done', {
        method: 'POST',
        headers: { ...bridgeHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ok: true, note: '' }),
      })
    ).json();
    assert.equal(done.action.status, 'done');
    assert.equal(done.notice, '');
    const list = await (await fetch(instance.url + '/api/act')).json();
    assert.equal(list.pendingNotices.length, 0);
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('通知落盘在 data/action-notices.json，服务重启也不丢', async () => {
  const { instance, root, token } = await boot();
  try {
    const id = await queueAct(instance, token, { kind: 'moments', payload: { text: '今天好累' } });
    await take(instance, token);
    await reportFail(instance, token, id, '朋友圈入口没出来');
    const file = path.join(root, 'data', 'action-notices.json');
    assert.ok(fs.existsSync(file), '通知队列要落盘');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.items.length, 1);
    assert.match(String(raw.items[0].text), /发朋友圈/);
    assert.match(String(raw.items[0].text), /今天好累/);
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
