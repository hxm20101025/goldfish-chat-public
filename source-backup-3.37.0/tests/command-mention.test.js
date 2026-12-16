'use strict';

/**
 * 2026-11-29：用户报「聊天中人物命令无法使用」。
 * 根因：persona.commandText 无脑剥掉所有 @提及，把命令目标一起剥了。
 *   「拍一拍@<示例用户名>」→「拍一拍」（poke 目标丢失）
 *   「不要跟@李四聊天」→「不要跟」（拉黑解析不匹配）
 *   「记住：@小明 爱吃辣」→「记住： 爱吃辣」（名字丢失）
 * 修法：@机器人自己 → 整段去掉；@别人 → 去掉 @ 符号但保留名字。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const persona = require('../src/persona');
const { DEFAULT_CONFIG } = require('../src/config');

const cfg = () => JSON.parse(JSON.stringify(DEFAULT_CONFIG));

test('commandText：@别人是命令目标，名字要保留', () => {
  assert.equal(persona.commandText('拍一拍@<示例用户名>', cfg()), '拍一拍<示例用户名>');
  assert.equal(persona.commandText('拍一拍 @李四', cfg()), '拍一拍 李四');
  assert.equal(persona.commandText('不要跟@王五聊天', cfg()), '不要跟王五聊天');
  assert.equal(persona.commandText('可以跟@赵六聊了', cfg()), '可以跟赵六聊了');
  assert.equal(persona.commandText('记住：@小明 爱吃辣', cfg()), '记住：小明 爱吃辣');
});

test('commandText：@机器人自己仍然整段去掉（呼叫词）', () => {
  assert.equal(persona.commandText('@鲸鲸 拍张照片看看', cfg()), '拍张照片看看');
  assert.equal(persona.commandText('@鲸鲸，不要跟<示例用户名>聊天', cfg()), '不要跟<示例用户名>聊天');
});

test('commandText：代词+@某人 保留代词、剥掉 @名字（交给 bot.js resolveWho 兜底）', () => {
  // v3.34.8 的修复依赖：拼成「他*死李俊一」会当成不存在的名字，必须剥掉。
  assert.equal(persona.commandText('不要理他@*死李俊一', cfg()), '不要理他');
  assert.equal(persona.commandText('@鲸鲸 不要理他@*死李俊一', cfg()), '不要理他');
});

test('commandText：无 @ 的普通命令不受影响', () => {
  assert.equal(persona.commandText('拍一拍<示例用户名>', cfg()), '拍一拍<示例用户名>');
  assert.equal(persona.commandText('不要跟眭儒恩聊天', cfg()), '不要跟眭儒恩聊天');
  assert.equal(persona.commandText('记住：你爱吃辣', cfg()), '记住：你爱吃辣');
});
