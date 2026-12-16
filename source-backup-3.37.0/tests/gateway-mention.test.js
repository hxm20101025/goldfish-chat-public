'use strict';

/**
 * 诉求④：@人 + 引用消息 —— 网关把 mention / reply_to 透传给桥接。
 * bot.handle() 已算出 mention（fightTarget 或回复开头 @名字），
 * gateway.handleInbound 要把它带进 outbound 载荷和 HTTP 响应，桥接据此调 at_member。
 * 本地桥接（没 outboundUrl）模式下 send() 返回 dryRun，看不到载荷；
 * 这里起一个临时 HTTP 服务接收 outbound POST，直接断言载荷里真有 mention/reply_to。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { Gateway, normalizeInbound } = require('../src/adapters/gateway');

/** 起一个临时 HTTP 服务，把收到的 POST body 存下来，返回 close() 和 getBody() */
function startCaptureServer() {
  return new Promise((resolve) => {
    const received = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        getBody: () => received[received.length - 1],
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('网关把 mention 透传进 outbound 载荷（群聊 @ 点名）', async () => {
  const srv = await startCaptureServer();
  try {
    const gateway = new Gateway({
      platform: 'wechat',
      options: { outboundUrl: srv.url },
      bot: {
        handle: async () => ({
          action: 'reply',
          reply: '@赔笙 你再说一遍试试',
          bubbles: ['@赔笙 你再说一遍试试'],
          attachments: [],
          mention: '赔笙',
        }),
      },
      logger: null,
    });
    const out = await gateway.handleInbound({
      chat_id: 'g1', chat_type: 'group', sender_id: 'wxid_master', sender_name: '主人',
      text: '帮我怼赔笙', msg_id: '1',
    });
    assert.equal(out.action, 'reply');
    assert.equal(out.mention, '赔笙');
    const body = srv.getBody();
    assert.equal(body.mention, '赔笙');
  } finally {
    await srv.close();
  }
});

test('网关把 reply_to 引用目标透传进 outbound 载荷', async () => {
  const srv = await startCaptureServer();
  try {
    const gateway = new Gateway({
      platform: 'wechat',
      options: { outboundUrl: srv.url },
      bot: {
        handle: async () => ({ action: 'reply', reply: '你再说一遍试试', bubbles: ['你再说一遍试试'], attachments: [] }),
      },
      logger: null,
    });
    await gateway.handleInbound({
      chat_id: 'g1', chat_type: 'group', sender_id: 'wxid_qibei', sender_name: '启北',
      text: '骂你一句', msg_id: 'm77',
    });
    const body = srv.getBody();
    assert.equal(body.reply_to, 'm77');
    assert.equal(body.reply_to_name, '启北');
  } finally {
    await srv.close();
  }
});

test('网关没有 mention 时 outbound 载荷里是空串', async () => {
  const srv = await startCaptureServer();
  try {
    const gateway = new Gateway({
      platform: 'wechat',
      options: { outboundUrl: srv.url },
      bot: { handle: async () => ({ action: 'reply', reply: '好', bubbles: ['好'], attachments: [] }) },
      logger: null,
    });
    await gateway.handleInbound({
      chat_id: 'wxid_a', chat_type: 'private', sender_id: 'wxid_a', sender_name: '小海', text: '在吗', msg_id: '1',
    });
    const body = srv.getBody();
    assert.equal(body.mention, '');
  } finally {
    await srv.close();
  }
});

test('normalizeInbound 保留引用目标（reply_to_name/reply_to_user_id）', () => {
  const msg = normalizeInbound({
    chat_id: 'g1',
    chat_type: 'group',
    sender_id: 'u-a',
    nickname: '阿甲',
    text: '回复 启北的「原句」：正文',
    reply_to_name: '启北',
    reply_to_user_id: 'wxid_qibei',
  }, 'wechat');
  assert.equal(msg.replyToName, '启北');
  assert.equal(msg.replyToUserId, 'wxid_qibei');
});
