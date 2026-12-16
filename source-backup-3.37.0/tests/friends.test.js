const test = require('node:test');
const assert = require('node:assert/strict');
const friends = require('../src/friends');

test('配置缺省值：没写 friend 段也能正常工作', () => {
  const c = friends.normalizeFriends({});
  assert.equal(c.enabled, true, '默认允许处理好友申请');
  assert.equal(c.autoAccept, false, '但默认不自动同意，得人点头');
  assert.equal(c.maxAddPerDay, 3);
  assert.equal(c.checkEveryMinutes, 20);
  assert.deepEqual(c.acceptKeywords, []);
  assert.deepEqual(c.denyKeywords, []);
});

test('配置容错：关键词能用逗号 / 空格 / 换行写，也能用数组', () => {
  assert.deepEqual(friends.normalizeFriends({ friend: { acceptKeywords: '同学, 同事 群友' } }).acceptKeywords,
    ['同学', '同事', '群友']);
  assert.deepEqual(friends.normalizeFriends({ friend: { denyKeywords: ['广告', '推广'] } }).denyKeywords,
    ['广告', '推广']);
  const c = friends.normalizeFriends({ friend: { maxAddPerDay: -1, checkEveryMinutes: 'abc' } });
  assert.ok(c.maxAddPerDay >= 0);
  assert.equal(c.checkEveryMinutes, 20, '非法间隔回默认值');
});

test('解析申请行：微信那一整串要能拆成 昵称 / 验证语 / 状态', () => {
  const a = friends.parseRequest('L.我是L.已添加');
  assert.equal(a.status, 'added');
  assert.equal(a.name, 'L.');
  assert.equal(a.greeting, '我是L.', '验证语连「我是」一起留着，人看着才对');

  const b = friends.parseRequest('程天乐我是程天乐已过期');
  assert.equal(b.status, 'expired');
  assert.equal(b.name, '程天乐');

  const c = friends.parseRequest('相坂川我是群聊“高一（3）学生群”的胡天瑞已添加');
  assert.equal(c.status, 'added');
  assert.equal(c.name, '相坂川');
  assert.ok(c.greeting.includes('群聊'), '验证语要原样留着，方便人看');

  const d = friends.parseRequest('A我是A');
  assert.equal(d.status, 'pending', '没有状态尾词的就是待验证');
  assert.equal(d.name, 'A');

  assert.equal(friends.parseRequest('').status, 'unknown', '空行不认识');
  // 没有状态尾词、也找不到「我是」分界的，当成待验证（宁可让人自己看一眼，也不误判成已添加）
  const vague = friends.parseRequest('随便一段没规律的文本');
  assert.equal(vague.status, 'pending');
  assert.equal(vague.name, '随便一段没规律的文本', '拆不开就把整串当名字');
});

test('该不该同意：状态不对的直接跳过', () => {
  const cfg = { friend: { enabled: true, autoAccept: true } };
  assert.equal(friends.shouldAccept(cfg, friends.parseRequest('A我是A已添加')).reason, 'status_added');
  assert.equal(friends.shouldAccept(cfg, friends.parseRequest('A我是A已过期')).reason, 'status_expired');
});

test('该不该同意：开关关着就什么都不做', () => {
  const row = friends.parseRequest('A我是A');
  assert.equal(friends.shouldAccept({ friend: { enabled: false, autoAccept: true } }, row).reason, 'disabled');
  assert.equal(friends.shouldAccept({ friend: { enabled: true, autoAccept: false } }, row).reason,
    'auto_accept_off');
});

test('该不该同意：黑名单优先于白名单', () => {
  const cfg = { friend: { enabled: true, autoAccept: true, acceptKeywords: ['同学'], denyKeywords: ['推广'] } };
  const denied = friends.shouldAccept(cfg, friends.parseRequest('某人我是同学推广'));
  assert.equal(denied.reason, 'deny_keyword');
  const ok = friends.shouldAccept(cfg, friends.parseRequest('某人我是同学'));
  assert.equal(ok.accept, true, '命中白名单就同意');
  assert.equal(ok.reason, 'accept_keyword');
  const noHit = friends.shouldAccept(cfg, friends.parseRequest('某人我是路人'));
  assert.equal(noHit.reason, 'no_accept_keyword');
});

test('批量挑：只挑该同意的，剩下的标出原因', () => {
  const cfg = { friend: { enabled: true, autoAccept: true } };
  const rows = [
    friends.parseRequest('A我是A'),
    friends.parseRequest('B我是B已添加'),
    friends.parseRequest('C我是C已过期'),
    friends.parseRequest('D我是D'),
  ];
  const { accept, skip } = friends.pickAcceptable(cfg, rows);
  assert.deepEqual(accept.map((x) => x.name), ['A', 'D']);
  assert.equal(skip.length, 2);
  assert.ok(skip.every((x) => x.reason));
});

test('主动加好友：每日上限', () => {
  const now = Date.now();
  assert.equal(friends.addDue({ friend: { enabled: false } }, { addedToday: 0, now }).reason, 'disabled');
  const cfg = { friend: { enabled: true, maxAddPerDay: 2 } };
  assert.equal(friends.addDue(cfg, { addedToday: 0, now }).due, true);
  assert.equal(friends.addDue(cfg, { addedToday: 2, now }).reason, 'daily_cap');
  assert.equal(friends.addDue(cfg, { addedToday: 0, now, account: '13800138000' }).account, '13800138000',
    '要加谁要能回显出去，桥接端照着去搜');
});

test('招呼语：配了就用配置的，没配就用默认那句', () => {
  assert.equal(friends.greetingOf({}, ''), friends.DEFAULT_GREETING);
  assert.equal(friends.greetingOf({ friend: { addGreeting: '你好，我是鲸鲸' } }, ''), '你好，我是鲸鲸');
  const tpl = friends.greetingOf({ friend: { addGreeting: '你好{who}，我是鲸鲸' } }, '小明');
  assert.equal(tpl, '你好小明，我是鲸鲸', '支持 {who} 占位');
});

test('每日计数：跨天清零、坏存档不崩', () => {
  const day1 = new Date(2026, 10, 17, 14, 0, 0).getTime();
  const day2 = new Date(2026, 10, 18, 14, 0, 0).getTime();
  const st = friends.normalizeAddState({ day: friends.dayKeyOf(day1), count: 2 }, day1);
  assert.equal(st.count, 2);
  assert.equal(friends.normalizeAddState(st, day2).count, 0);
  const bad = friends.normalizeAddState({ count: -1 }, Date.now());
  assert.ok(bad.count >= 0);
  assert.equal(friends.normalizeAddState(null).count, 0);
});
