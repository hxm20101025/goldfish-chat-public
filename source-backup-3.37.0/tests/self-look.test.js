'use strict';

/**
 * 「她知道自己长什么样」+「她知道自己这会儿在干什么、明天什么安排」。
 *
 * 这两个能力以前只在默认鲸鲸那条分支里拼进提示词，填了自定义人设就全丢了
 * （用户看到的就是「她突然不认识自己了」）。这里锁死：
 *   1. 默认分支必须带上整套立绘细节；
 *   2. 自定义人设分支也要带外貌、作息、表情包这三块；
 *   3. 表情包那批蓝头发的图要明确认作「她自己」。
 */

const test = require('node:test');
const assert = require('node:assert');

const persona = require('../src/persona');
const { DEFAULT_CONFIG } = require('../src/config');

const NOW = new Date(2024, 4, 1, 14, 30, 0); // 周三下午

function configWith(patch = {}) {
  return {
    ...DEFAULT_CONFIG,
    persona: {
      ...DEFAULT_CONFIG.persona,
      name: '鲸鲸',
      ownerName: '主人',
      master: { names: ['主人'], wxids: ['wxid_master'] },
      ...patch,
    },
    chat: { ...DEFAULT_CONFIG.chat },
  };
}

test('立绘细节是完整的一套，不是一句「蓝头发蓝裙子」', () => {
  assert.ok(Array.isArray(persona.SELF_LOOK), 'SELF_LOOK 应该是数组');
  assert.ok(persona.SELF_LOOK.length >= 8, '至少八条细节，否则答不出「你今天头发什么样」');
  for (const word of ['女仆头饰', '鲸鳍', '鲸尾', '玛丽珍', '围裙']) {
    assert.ok(
      persona.SELF_LOOK.some((line) => line.includes(word)),
      `细节里要点到「${word}」：${JSON.stringify(persona.SELF_LOOK)}`
    );
  }
  assert.match(persona.SELF_LOOK_TEXT, /蓝紫|蓝紫色/);
  assert.match(persona.SELF_LOOK_TEXT, /鲸尾/);
});

test('默认分支：外形细节、认得自己、作息、表情包全都在', () => {
  const sys = persona.buildSystem({
    config: configWith(),
    msg: { chatType: 'private', senderName: '小海' },
    now: NOW,
  });
  assert.match(sys, /外形细节/);
  for (const line of persona.SELF_LOOK) {
    assert.ok(sys.includes(line), `提示词里少了这条外形细节：${line}`);
  }
  assert.match(sys, /表情库里那些蓝发小姑娘/);
  assert.match(sys, /【作息】/);
  assert.match(sys, /【表情包|表情包/);
});

test('自定义人设分支：作息和表情包不能丢（除了她自己填的外貌）', () => {
  const sys = persona.buildSystem({
    config: configWith({ customPrompt: '你是一个测试角色。' }),
    msg: { chatType: 'private', senderName: '小海' },
    now: NOW,
  });
  assert.ok(sys.startsWith('你是一个测试角色。'), '自定义正文要保留在最前面');
  assert.match(sys, /【作息】/, '自定义人设也得知道现在几点、在干什么');
  assert.match(sys, /表情包/, '自定义人设也得知道自己刚发了哪张图');
});

test('自定义人设 + 自己填了外貌 → 用 TA 填的那份，不套鲸鱼立绘', () => {
  const look = '银色短发，戴一副细框眼镜，黑色卫衣。';
  const sys = persona.buildSystem({
    config: configWith({ customPrompt: '你是另一个角色。', flavor: 'custom', appearance: look }),
    msg: { chatType: 'private', senderName: '小海' },
    now: NOW,
  });
  assert.ok(sys.includes(look), '要采用用户自己填的外貌');
  assert.doesNotMatch(sys, /女仆头饰/, '不该把鲸鲸的女仆装安到别的角色身上');
});

test('自定义人设但没填外貌 → 不硬塞任何长相（免得她瞎编）', () => {
  const sys = persona.buildSystem({
    config: configWith({ customPrompt: '你是另一个角色。', flavor: 'custom', appearance: '' }),
    msg: { chatType: 'private', senderName: '小海' },
    now: NOW,
  });
  assert.doesNotMatch(sys, /女仆头饰/);
  assert.doesNotMatch(sys, /【你的样子】/);
});

test('【作息】能直接答「你明天几点上课 / 明天有空吗」', () => {
  const sys = persona.buildSystem({
    config: configWith({ age: 18, job: '学生' }),
    msg: { chatType: 'private', senderName: '小海' },
    now: NOW,
  });
  assert.match(sys, /明天（周/);
  assert.match(sys, /几点上课|几点上班|明天有空/);
  assert.match(sys, /今天就按上面这份安排答|就按上面这份安排答/);
});

test('关掉作息开关后整块不出现（用户手动关要真的关掉）', () => {
  const sys = persona.buildSystem({
    config: configWith({ schedule: { enabled: false } }),
    msg: { chatType: 'private', senderName: '小海' },
    now: NOW,
  });
  assert.doesNotMatch(sys, /【作息】/);
});
