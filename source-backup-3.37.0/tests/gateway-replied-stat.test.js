/**
 * 验证两个修复：
 *  A. stats.replied 会在真发出回复后自增（以前永远是 0）
 *  B. 桥接在线时旧错误 active=false，UI 不再红字报警
 *
 * 做法：直接调 gateway.handleInbound（local=true 模拟桥接交进来的消息），
 *       bot 用桩，不烧真模型。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { Gateway } = require('../src/adapters/gateway');

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  <-- ' + extra : '')); }
};

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

function makeGateway(bot) {
  return new Gateway({
    platform: 'wechat',
    options: {
      enabled: true,
      inboundToken: 'test-token',
      outboundUrl: '',           // 本地桥接模式，send() 走 dryRun
    },
    bot,
    logger: silentLogger,
  });
}

(async () => {
  console.log('=== A. 回复后 stats.replied 自增 ===');
  {
    const bot = {
      config: { persona: { name: '鲸鲸' } },
      llm: { isMock: false },
      handle: async () => ({ action: 'reply', reply: '在的，怎么啦', bubbles: ['在的，怎么啦'] }),
    };
    const gw = makeGateway(bot);
    const before = gw.status();
    ok('起始 replied=0', before.replied === 0, String(before.replied));

    const r = await gw.handleInbound({
      chat_id: 'wxid_target',
      chat_type: 'private',
      sender_name: '测试对象',
      text: '在吗',
      msg_id: 'm1',
    }, { local: true });

    ok('handleInbound 回了 action=reply', r && r.action === 'reply', JSON.stringify(r && r.action));
    const after = gw.status();
    ok('replied 从 0 -> 1', after.replied === 1, String(after.replied));
    ok('received 也 +1', after.received === 1, String(after.received));
  }

  console.log('\n=== B. 不回复时 replied 不动 ===');
  {
    const bot = {
      config: { persona: { name: '鲸鲸' } },
      llm: { isMock: false },
      handle: async () => ({ action: 'ignore', reason: 'not_mentioned' }),
    };
    const gw = makeGateway(bot);
    await gw.handleInbound({
      chat_id: '49573521571@chatroom', chat_type: 'group',
      sender_name: '某人', text: '哈哈哈', msg_id: 'm2',
    }, { local: true });
    const s = gw.status();
    ok('没回复时 replied 仍是 0', s.replied === 0, String(s.replied));
    ok('但 received 记了 1', s.received === 1, String(s.received));
  }

  console.log('\n=== C. 发送失败不虚报 replied ===');
  {
    const bot = {
      config: { persona: { name: '鲸鲸' } },
      llm: { isMock: false },
      handle: async () => ({ action: 'reply', reply: '嗯嗯', bubbles: ['嗯嗯'] }),
    };
    const gw = new Gateway({
      platform: 'wechat',
      options: { enabled: true, inboundToken: 't', outboundUrl: 'http://127.0.0.1:1/nope' }, // 必然连不上
      bot,
      logger: silentLogger,
    });
    await gw.handleInbound({
      chat_id: 'wxid_x', chat_type: 'private', sender_name: 'X', text: 'hi', msg_id: 'm3',
    }, { local: true });
    const s = gw.status();
    ok('两个气泡都发失败时 replied 不增加', s.replied === 0, String(s.replied));
    ok('failed 记了失败次数', s.failed >= 1, String(s.failed));
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });

