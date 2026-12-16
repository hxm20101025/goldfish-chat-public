'use strict';

/**
 * 动作队列 /api/act 的鉴权（2026-11-22 检查报告 P3-13）。
 *
 * 背景：/webhook/* 有 inboundToken 校验，但 /api/act 以前谁都能 POST —— 本机
 * 任何脚本、或任何能打到这个端口的浏览器页面，都能往队列里塞「拍一拍 / 加好友 /
 * 发朋友圈 / 同意好友」。
 *
 * 现在的规则（2026-11-25 更新）：
 *   - 本站页面：先从 /api/act-token 取 token（要求同源 Origin + X-Whale-Page），
 *     调用 /api/act 时带 X-Whale-Token + X-Whale-Page；
 *   - 本机脚本：无 Origin/Referer 可以拿 token，但调 /api/act 必须带上它
 *     （旧的「回环无 Origin 直接放行」后门已删，见审计发现 3/H-01）；
 *   - 其它（跨站页面、带 Origin 但没 token、本机无 token）：403。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startServer } = require('../server');

async function boot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-act-'));
  const cfg = { server: { port: 0, openBrowser: false } };
  cfg.persona = { master: { names: ['Master'], wxids: ['wxid_test_master'] } };
  cfg.admin = { minutes: 30, spell: 'test-spell', allowAll: false };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg));
  const instance = await startServer({ root, env: {}, port: 0, openBrowser: false });
  return { instance, root };
}

/** 模拟「本站页面」：同源 Origin + 页面头 */
async function pageToken(app) {
  const origin = app.url;
  const r = await fetch(app.url + '/api/act-token', {
    headers: { 'X-Whale-Page': '1', Origin: origin },
  });
  const d = await r.json();
  return { status: r.status, ...d, origin };
}

test('/api/act 跨站请求被拒（带外站 Origin、不带 token）', async () => {
  const { instance, root } = await boot();
  try {
    const res = await fetch(instance.url + '/api/act', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example.com' },
      body: JSON.stringify({ kind: 'poke', payload: { who: '<示例用户名>' } }),
    });
    assert.equal(res.status, 403, '外站 Origin 必须拒绝');
    const d = await res.json();
    assert.equal(d.ok, false);
    // 队列里不能留下任何东西
    const q = await (await fetch(instance.url + '/api/act')).json();
    assert.equal(q.counts.pending + q.counts.running, 0, '被拒的请求不能入队');
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('/api/act-token 只发给本机页面：外站 Origin 拿不到', async () => {
  const { instance, root } = await boot();
  try {
    const bad = await fetch(instance.url + '/api/act-token', {
      headers: { 'X-Whale-Page': '1', Origin: 'http://evil.example.com' },
    });
    assert.equal(bad.status, 403);
    const badBody = await bad.json();
    assert.equal(badBody.token, undefined);
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('缺 X-Whale-Page 头也拿不到 token', async () => {
  const { instance, root } = await boot();
  try {
    const r = await fetch(instance.url + '/api/act-token', { headers: { Origin: instance.url } });
    assert.equal(r.status, 403, '只有同源 Origin 不够，还得带页面头');
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('本站页面拿到 token 后能正常排队', async () => {
  const { instance, root } = await boot();
  try {
    const t = await pageToken(instance);
    assert.equal(t.status, 200);
    assert.ok(t.token && t.token.length >= 16, 'token 要真的有长度');
    const res = await fetch(instance.url + '/api/act', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Whale-Token': t.token,
        'X-Whale-Page': '1',
        Origin: t.origin,
      },
      body: JSON.stringify({ kind: 'poke', payload: { who: '<示例用户名>' } }),
    });
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.ok, true);
    assert.equal(d.queued, true);
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('有 Origin 但 token 不对 → 403', async () => {
  const { instance, root } = await boot();
  try {
    const res = await fetch(instance.url + '/api/act', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Whale-Token': 'wrong-token-wrong-token',
        'X-Whale-Page': '1',
        Origin: instance.url,
      },
      body: JSON.stringify({ kind: 'poke', payload: { who: '<示例用户名>' } }),
    });
    assert.equal(res.status, 403);
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('本机脚本（无 Origin/Referer）直连被拒 —— 2026-11-25 收紧后的新契约', async () => {
  // 2026-11-25 审计修复（发现 3/H-01）把「回环无 Origin 即放行」这条后门删了：
  // 本机任意脚本/浏览器扩展以前可以不打招呼就排队发朋友圈、加好友。现在必须
  // 先 GET /api/act-token 拿 token（回环无 Origin 仍然发），再带 token 调用。
  // 这条测试原本断言 200（旧契约），跟新实现冲突；这里改成断言 403 + 提示可取 token。
  const { instance, root } = await boot();
  try {
    const res = await fetch(instance.url + '/api/act', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'poke', payload: { who: '<示例用户名>' } }),
    });
    assert.equal(res.status, 403, '没有 token 的本机脚本不该再被放行');
    const d = await res.json();
    assert.equal(d.ok, false);
    assert.match(String(d.error || ''), /token/i, '报错要告诉调用方怎么拿 token');

    // 走正规路子：先拿 token，再带 X-Whale-Token 调（本机脚本的合法用法）
    const t = await (await fetch(instance.url + '/api/act-token')).json();
    assert.ok(t.token, '回环无 Origin 应该能拿到 token');
    const ok = await fetch(instance.url + '/api/act', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Whale-Token': t.token },
      body: JSON.stringify({ kind: 'poke', payload: { who: '<示例用户名>' } }),
    });
    assert.equal(ok.status, 200, '带上 token 的本机脚本应当放行');
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('accept 动作：空 names 会被补上 auto 标记（P1-01 的服务端兜底）', async () => {
  const { instance, root } = await boot();
  try {
    // 2026-11-25：/api/act 收紧后要带 token，这里先取一份（回环无 Origin 可拿）
    const t = await (await fetch(instance.url + '/api/act-token')).json();
    const res = await fetch(instance.url + '/api/act', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Whale-Token': t.token },
      body: JSON.stringify({ kind: 'accept', payload: { names: [] } }),
    });
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.ok, true);
    // 2026-11-26 严格模式上线后，/api/act/take 必须带桥接身份头；
    // 桥接侧 act_headers() 读的是 data/api-token，这里用 /api/act-token 拿同一份。
    const take = await (
      await fetch(instance.url + '/api/act/take', {
        headers: { 'X-Whale-Bridge': '1', 'X-Whale-Token': t.token },
      })
    ).json();
    assert.ok(take.task, '应该取到一条任务');
    assert.equal(take.task.kind, 'accept');
    assert.deepEqual(take.task.payload.names, []);
    assert.equal(take.task.payload.auto, true, '空 names 必须带 auto，否则桥接端一条都点不了');
  } finally {
    await instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
