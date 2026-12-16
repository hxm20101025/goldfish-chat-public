'use strict';
/**
 * 3.6.1：同一条回复被发两遍。
 * 根因：on_message_inner() 里「发文字」的 for line in bubbles 循环写了两份，
 * 附件发完后又把整段文字重发了一遍（2 个气泡的回复会变成 4 条）。
 * 这里做源码级回归，防止以后再合并出第二个循环。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const bridge = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');

test('一条回复只发一遍：源码里只允许一个 for line in bubbles 发送循环', () => {
  const hits = bridge.match(/for line in bubbles:/g) || [];
  assert.equal(hits.length, 1, '发现 ' + hits.length + ' 个 bubbles 发送循环，回复会被重复发送');
});

test('附件发完后不会再把同一段文字补发一遍', () => {
  const attachAt = bridge.indexOf('for att in attachments:');
  assert.ok(attachAt > 0, '应该能找到附件循环');
  const tail = bridge.slice(attachAt, attachAt + 4000);
  assert.doesNotMatch(tail, /for line in bubbles:/, '附件循环后面不应该再有文字循环');
});

test('文字在附件之前发，只发一次', () => {
  const textAt = bridge.indexOf('for line in bubbles:');
  const attachAt = bridge.indexOf('for att in attachments:');
  assert.ok(textAt > 0 && attachAt > 0);
  assert.ok(textAt < attachAt, '先发文字、再发附件');
});
