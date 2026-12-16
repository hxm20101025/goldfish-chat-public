'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { DeepSeekClient, LlmError, parseSseLines } = require('../src/llm');

function startFake(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function makeClient(url, { apiKey = 'sk-test-1234567890' } = {}) {
  return new DeepSeekClient({
    logger: null,
    config: {
      deepseek: {
        apiKey,
        baseUrl: url,
        model: 'deepseek-chat',
        temperature: 1.2,
        maxTokens: 200,
        timeoutMs: 5000,
      },
      paths: { settingsFile: path.join(os.tmpdir(), 'whale-settings-none-' + Math.random() + '.json') },
      env: {},
      persona: { name: '鲸鲸' },
    },
  });
}

test('非流式请求能拿到回复文本', async () => {
  let seen = null;
  const fake = await startFake((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '咕噜~ 收到啦' } }] }));
    });
  });
  const client = makeClient(fake.url);
  const text = await client.complete({
    system: '你是鲸鲸',
    turns: [{ role: 'user', content: '在吗' }],
  });
  assert.equal(text, '咕噜~ 收到啦');
  assert.equal(seen.model, 'deepseek-chat');
  assert.equal(seen.messages[0].role, 'system');
  assert.equal(seen.messages[1].content, '在吗');
  assert.equal(seen.stream, false);
  await fake.close();
});

test('流式请求能拼出完整回复', async () => {
  const fake = await startFake((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"咕"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"噜"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"~"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  const client = makeClient(fake.url);
  const parts = [];
  for await (const piece of client.stream({ system: 's', turns: [{ role: 'user', content: 'hi' }] })) {
    parts.push(piece);
  }
  assert.equal(parts.join(''), '咕噜~');
  await fake.close();
});

test('API Key 错误会变成鲸鱼娘口吻的提示', async () => {
  const fake = await startFake((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
    });
  });
  const client = makeClient(fake.url, { apiKey: 'sk-bad' });
  await assert.rejects(
    () => client.complete({ system: 's', turns: [{ role: 'user', content: 'hi' }] }),
    (err) => {
      assert.ok(err instanceof LlmError);
      assert.equal(err.status, 401);
      assert.match(err.userMessage, /钥匙|Key/i);
      return true;
    }
  );
  await fake.close();
});

test('没填 Key 时是演示模式，不会发请求', () => {
  const client = makeClient('https://api.deepseek.com', { apiKey: '' });
  assert.equal(client.isMock, true);
  assert.equal(client.describe().mock, true);
  assert.equal(client.describe().keyMasked, '');
});

test('本地地址不需要 Key，不算演示模式', () => {
  const client = makeClient('http://127.0.0.1:11434/v1', { apiKey: '' });
  assert.equal(client.needsKey, false);
  assert.equal(client.isMock, false);
});

test('SSE 解析兼容多行 data 和 CRLF', () => {
  const buffer = 'data: {"a":1}\r\n\r\ndata: {"b":2}\r\n\r\n';
  assert.deepEqual(parseSseLines(buffer), ['{"a":1}', '{"b":2}']);
  assert.deepEqual(parseSseLines('data: [DONE]\n\n'), ['[DONE]']);
});

test('payload 会带上温度、max_tokens 和系统提示', () => {
  const client = makeClient('http://127.0.0.1:1');
  const payload = client.buildPayload({ system: 'sys', turns: [{ role: 'user', content: 'hi' }] });
  assert.equal(payload.messages[0].content, 'sys');
  assert.equal(payload.temperature, 1.2);
  assert.equal(payload.max_tokens, 200);
  assert.equal(client.endpoint(), 'http://127.0.0.1:1/chat/completions');
});

test('timeoutMs 可以按调用单独覆盖（朋友圈给 reasoner 更长思考时间）', async () => {
  // 2026-11-28：reasoner 想得慢，45 秒默认超时会把朋友圈误判成失败回退到 chat。
  let seenTimeout = null;
  const fake = await startFake((req, res) => {
    // 假的 setTimout 不好拦截，这里只验证 complete 能把 timeoutMs 透传到 _open 而不报错
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });
  });
  const client = makeClient(fake.url);
  // 包一层 _open 抓 timeoutMs 参数
  const orig = client._open.bind(client);
  client._open = (payload, opts) => { seenTimeout = opts.timeoutMs; return orig(payload, opts); };
  await client.complete({ system: 's', turns: [{ role: 'user', content: 'hi' }], timeoutMs: 180000 });
  assert.equal(seenTimeout, 180000, '朋友圈的长超时要透传到 _open');
  await fake.close();
});

test('model 可以按调用单独覆盖（朋友圈用 deepseek-reasoner），且不改全局', () => {
  // 2026-11-28：朋友圈的理解性编辑要临时换推理模型，但不能改聊天全局配置。
  const client = makeClient('http://127.0.0.1:1');
  const chat = client.buildPayload({ turns: [{ role: 'user', content: 'hi' }] });
  assert.equal(chat.model, 'deepseek-chat', '默认还是聊天模型');
  const edited = client.buildPayload({ turns: [{ role: 'user', content: 'hi' }], model: 'deepseek-reasoner' });
  assert.equal(edited.model, 'deepseek-reasoner', '单次调用能换成推理模型');
  assert.equal(client.model, 'deepseek-chat', '全局配置没被改');
  // 非法模型名要被挡掉，不能被注入奇怪的东西
  const bad = client.buildPayload({ turns: [{ role: 'user', content: 'hi' }], model: 'evil model!!' });
  assert.equal(bad.model, 'deepseek-chat', '非法模型名退回默认');
});

test('hardCap：整份 JSON 类调用能超过聊天那条 maxTokens 上限', () => {
  // 3.25.0 实测踩到：聊天上限 200（默认 320）会把「她的一天」的 JSON 从中间切断，
  // 模型明明写得好好的，解析出来是 null。
  const client = makeClient('http://127.0.0.1:1');
  const capped = client.buildPayload({ turns: [{ role: 'user', content: 'hi' }], maxTokens: 2400 });
  assert.equal(capped.max_tokens, 200, '普通聊天仍然按上限压');
  const uncapped = client.buildPayload({ turns: [{ role: 'user', content: 'hi' }], maxTokens: 2400, hardCap: true });
  assert.equal(uncapped.max_tokens, 2400, 'hardCap 时按调用方要的给');
  // 也别让人写错一个数字把账单拉爆
  const silly = client.buildPayload({ turns: [{ role: 'user', content: 'hi' }], maxTokens: 999999, hardCap: true });
  assert.equal(silly.max_tokens, 8000);
});

test('temperature 可以按调用单独指定（排 JSON 用低温，聊天仍用 1.2）', () => {
  const client = makeClient('http://127.0.0.1:1');
  const chat = client.buildPayload({ turns: [{ role: 'user', content: 'hi' }] });
  assert.equal(chat.temperature, 1.2, '聊天还是那个人味温度');
  // 3.25.0 实测：拿 1.2 排作息，模型输出到一半开始自我碎碎念、括号错位
  const cool = client.buildPayload({ turns: [{ role: 'user', content: 'hi' }], temperature: 0.6, hardCap: true, maxTokens: 2400 });
  assert.equal(cool.temperature, 0.6);
  // 0 也是合法温度，不能被 `|| 1.2` 吞掉
  assert.equal(client.buildPayload({ turns: [{ role: 'user', content: 'hi' }], temperature: 0 }).temperature, 0);
});
