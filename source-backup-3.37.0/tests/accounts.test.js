'use strict';

/**
 * 账号 = 换一个人：每个账号一套独立的人设 / 聊天记录 / 人物档案 / 长期记忆。
 * 这里测注册表、目录隔离、人设切换和删除留底。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Accounts } = require('../src/accounts');

function tempConfig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-accounts-'));
  const config = {
    paths: {
      dataDir: dir,
      personaFile: path.join(dir, 'persona.json'),
      accountsFile: path.join(dir, 'accounts.json'),
      accountsDir: path.join(dir, 'accounts'),
      storeFile: path.join(dir, 'store.json'),
      profilesFile: path.join(dir, 'profiles.json'),
      memoryCurveFile: path.join(dir, 'memory-curve.json'),
    },
    persona: {
      name: '鲸鲸',
      age: 5,
      job: '自由职业',
      appearance: '蓝头发',
      personality: '温柔但有点小倔',
      background: '鲸鱼娘',
      aliases: ['鲸鲸', '小鲸'],
      emojiLevel: '正常',
      stylePreset: '',
      styleText: '说话短一点',
      ownerCall: '主人',
      masterRelation: '',
    },
    chat: { privateMaxChars: 140, groupMaxChars: 70, historyTurns: 200, groupHistoryTurns: 150 },
    links: { enabled: true },
    group: { freeChat: false, mutedGroups: ['微信团队'] },
    memory: {},
  };
  fs.writeFileSync(config.paths.personaFile, JSON.stringify({
    name: '鲸鲸', age: 5, job: '自由职业', appearance: '蓝头发', personality: '温柔但有点小倔',
    background: '鲸鱼娘', aliases: ['鲸鲸', '小鲸'], text: '说话短一点', emoji: '正常',
    privateMaxChars: 140, groupMaxChars: 70, historyTurns: 200, groupHistoryTurns: 150,
    links: true, freeChat: false, mutedGroups: ['微信团队'], emotions: true, proactive: true, opinions: true,
    ownerCall: '主人',
  }), 'utf8');
  return { config, dir, file: config.paths.accountsFile, accountsDir: config.paths.accountsDir };
}

test('第一次启动只有一个默认账号，不内置任何人设', () => {
  const { config, dir, file, accountsDir } = tempConfig();
  const accounts = new Accounts({ file, dir: accountsDir, config });
  assert.equal(accounts.active, 'default');
  const list = accounts.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'default');
  assert.equal(list[0].name, '鲸鲸');
  assert.equal(list[0].flavor, 'whale');
  assert.equal(list[0].default, true);
  // 默认账号沿用 data 根目录那套文件，老数据不用搬
  const paths = accounts.pathsFor('default');
  assert.equal(paths.storeFile, config.paths.storeFile);
  assert.equal(paths.personaFile, config.paths.personaFile);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('新建账号：独立目录 + 独立人设，数据文件互相不重叠', () => {
  const { config, dir, file, accountsDir } = tempConfig();
  const accounts = new Accounts({ file, dir: accountsDir, config });
  const created = accounts.create({
    name: '小汐',
    label: '咖啡馆的小汐',
    note: '安静的那个',
    age: 19,
    job: '咖啡馆打工',
    personality: '安静，说话慢',
    speech: '一句一句说，不抢话',
    aliases: '小汐、汐汐',
    ownerCall: '老板',
    masterRelation: '认识十年的朋友',
  });
  assert.equal(created.name, '小汐');
  assert.ok(fs.existsSync(path.join(accountsDir, created.id, 'persona.json')));
  const paths = accounts.pathsFor(created.id);
  assert.notEqual(paths.storeFile, config.paths.storeFile);
  assert.notEqual(paths.personaFile, config.paths.personaFile);
  assert.ok(paths.dir.startsWith(accountsDir));

  const persona = accounts.personaFor(created.id);
  assert.equal(persona.name, '小汐');
  assert.equal(persona.age, 19);
  assert.equal(persona.text, '一句一句说，不抢话');
  assert.deepEqual(persona.aliases, ['小汐', '汐汐']);
  assert.equal(persona.ownerCall, '老板');
  assert.equal(persona.masterRelation, '认识十年的朋友');
  assert.equal(accounts.list().length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('切到新账号：config 里的人设整套换掉，flavor=custom', () => {
  const { config, dir, file, accountsDir } = tempConfig();
  const accounts = new Accounts({ file, dir: accountsDir, config });
  const created = accounts.create({ name: '小汐', appearance: '短发', personality: '安静，说话慢', speech: '一句一句说' });
  accounts.setActive(created.id);
  accounts.applyPersona(created.id);
  assert.equal(config.persona.name, '小汐');
  assert.equal(config.persona.appearance, '短发');
  assert.equal(config.persona.personality, '安静，说话慢');
  assert.equal(config.persona.styleText, '一句一句说');
  assert.equal(config.persona.flavor, 'custom');
  assert.equal(config.paths.personaFile, accounts.pathsFor(created.id).personaFile);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('改名字/别名后能落盘，列表跟着更新', () => {
  const { config, dir, file, accountsDir } = tempConfig();
  const accounts = new Accounts({ file, dir: accountsDir, config });
  const created = accounts.create({ name: '小汐' });
  accounts.update(created.id, { name: '阿汐', aliases: '汐汐、小海' });
  const again = new Accounts({ file, dir: accountsDir, config });
  const list = again.list();
  const item = list.find((a) => a.id === created.id);
  assert.equal(item.name, '阿汐');
  assert.equal(item.persona.name, '阿汐');
  assert.ok(item.persona.aliases.includes('阿汐'));
  assert.ok(item.persona.aliases.includes('汐汐'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('删除账号会把目录挪到 _deleted 留底；默认账号不能删', () => {
  const { config, dir, file, accountsDir } = tempConfig();
  const accounts = new Accounts({ file, dir: accountsDir, config });
  const a = accounts.create({ name: '甲' });
  const b = accounts.create({ name: '乙' });
  assert.throws(() => accounts.remove('default'), /默认账号不能删/);
  assert.equal(accounts.remove(a.id), true);
  assert.ok(!fs.existsSync(path.join(accountsDir, a.id)));
  const trash = path.join(accountsDir, '_deleted');
  assert.ok(fs.existsSync(trash));
  assert.equal(fs.readdirSync(trash).filter((x) => x.startsWith(a.id)).length, 1);
  assert.ok(accounts.get(b.id));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('注册表落盘后能读回来，active 也跟着回来', () => {
  const { config, dir, file, accountsDir } = tempConfig();
  const accounts = new Accounts({ file, dir: accountsDir, config });
  const a = accounts.create({ name: '小汐' });
  accounts.setActive(a.id);
  const again = new Accounts({ file, dir: accountsDir, config });
  assert.equal(again.active, a.id);
  assert.equal(again.status().name, '小汐');
  assert.equal(again.list().length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('账号统计只数自己那套文件', () => {
  const { config, dir, file, accountsDir } = tempConfig();
  const accounts = new Accounts({ file, dir: accountsDir, config });
  const a = accounts.create({ name: '小汐' });
  const paths = accounts.pathsFor(a.id);
  fs.writeFileSync(paths.storeFile, JSON.stringify({ sessions: { k: { messages: [{ text: 'x' }, { text: 'y' }] } } }));
  fs.writeFileSync(paths.profilesFile, JSON.stringify({ people: { u1: {}, u2: {} } }));
  fs.writeFileSync(paths.memoryCurveFile, JSON.stringify({ items: [{ text: 'm' }], forgotten: [{ text: 'f' }] }));
  const stats = accounts.stats(a.id);
  assert.equal(stats.messages, 2);
  assert.equal(stats.sessions, 1);
  assert.equal(stats.people, 2);
  assert.equal(stats.memories, 1);
  assert.equal(stats.forgotten, 1);
  // 默认账号还是 0，互不影响
  assert.equal(accounts.stats('default').messages, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ---------------- 自定义头像 ---------------- */

// 1x1 透明 PNG（文件头 89 50 4E 47，能过魔数校验）
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
// 一段纯文本冒充图片（魔数对不上，必须被拒）
const NOT_AN_IMAGE = 'data:image/png;base64,aGVsbG8gd29ybGQ=';

test('换头像：写进账号目录，list/status 带上 hasAvatar 和带版本号的地址', () => {
  const { config, dir, file, accountsDir } = tempConfig();
  const accounts = new Accounts({ file, dir: accountsDir, config });
  const a = accounts.create({ name: '小汐' });
  assert.equal(accounts.avatarInfo(a.id).hasAvatar, false);

  const info = accounts.setAvatar(a.id, TINY_PNG);
  assert.equal(info.hasAvatar, true);
  assert.match(info.avatarUrl, new RegExp('^/api/avatar/' + a.id + '\\?v=\\d+$'));
  assert.ok(fs.existsSync(path.join(accountsDir, a.id, 'avatar.png')));

  const item = accounts.list().find((x) => x.id === a.id);
  assert.equal(item.hasAvatar, true);
  assert.equal(item.avatarUrl, info.avatarUrl);

  // 重开一遍（模拟服务重启）头像还在
  const again = new Accounts({ file, dir: accountsDir, config });
  assert.equal(again.avatarInfo(a.id).hasAvatar, true);

  // 换一张（模拟换图）不残留旧文件；删掉后回到没有头像
  accounts.setAvatar(a.id, TINY_PNG);
  accounts.removeAvatar(a.id);
  assert.equal(accounts.avatarInfo(a.id).hasAvatar, false);
  assert.ok(!fs.existsSync(path.join(accountsDir, a.id, 'avatar.png')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('默认账号也能换头像：存在 data 根目录，不碰别人的数据', () => {
  const { config, dir, file, accountsDir } = tempConfig();
  const accounts = new Accounts({ file, dir: accountsDir, config });
  const info = accounts.setAvatar('default', TINY_PNG);
  assert.equal(info.hasAvatar, true);
  assert.ok(fs.existsSync(path.join(dir, 'avatar.png')));
  assert.equal(accounts.status().hasAvatar, true);
  accounts.removeAvatar('default');
  assert.equal(accounts.status().hasAvatar, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('头像的闸门：不是图片内容要拒、超大要拒、不存在的账号要拒', () => {
  const { config, dir, file, accountsDir } = tempConfig();
  const accounts = new Accounts({ file, dir: accountsDir, config });
  const a = accounts.create({ name: '小汐' });
  // data URL 声明是 png，内容其实是文本 —— 魔数校验要拦下
  assert.throws(() => accounts.setAvatar(a.id, NOT_AN_IMAGE), /不像图片/);
  // 声明根本不是图片类型
  assert.throws(() => accounts.setAvatar(a.id, 'data:text/plain;base64,aGVsbG8='), /PNG \/ JPG \/ WebP \/ GIF/);
  // 超过 2MB（塞一段声明为 png 的 3MB 垃圾 —— 先过大小闸门）
  const big = 'data:image/png;base64,' + Buffer.alloc(3 * 1024 * 1024).toString('base64');
  assert.throws(() => accounts.setAvatar(a.id, big), /太大了|不像图片/);
  assert.throws(() => accounts.setAvatar('acc_no_such', TINY_PNG), /没有这个账号/);
  assert.equal(accounts.avatarInfo(a.id).hasAvatar, false);
  fs.rmSync(dir, { recursive: true, force: true });
});
