'use strict';

/**
 * 主动搭话（care）：她自己来找你聊「在干啥 / 累不累」。
 *
 * 这组测试盯住三件事：
 *   1. 时间窗解析（含跨零点、边界、写错不炸）
 *   2. 频率闸门（多久一次 / 每天上限 / 关掉）
 *   3. 服务端两个接口 + 桥接定时器确实接上了
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const care = require('../src/care');
const { DEFAULT_CONFIG } = require('../src/config');
const { startServer } = require('../server');

const root = path.resolve(__dirname, '..');

test('时间段解析：正常、跨零点、写错', () => {
  assert.deepEqual(care.parseWindow('09:00-12:00'), { start: 540, end: 720, raw: '09:00-12:00' });
  const night = care.parseWindow('22:00-02:00');
  assert.equal(night.start, 1320);
  assert.equal(night.end, 120);
  assert.equal(care.parseWindow('abc'), null);
  assert.equal(care.parseWindow('09:70-10:00'), null);
  assert.equal(care.parseWindow(''), null);
  // 中文破折号 / 「到」也认
  assert.ok(care.parseWindow('09:00～12:00'));
  assert.ok(care.parseWindow('09:00到12:00'));
});

test('时间窗判断：左闭右开、跨零点、默认兜底', () => {
  const day = care.parseWindows(['09:00-12:00']);
  assert.equal(care.inWindows(540, day), true, '09:00 算在窗内');
  assert.equal(care.inWindows(719, day), true);
  assert.equal(care.inWindows(720, day), false, '12:00 已经出窗（右开）');
  assert.equal(care.inWindows(480, day), false);

  const night = care.parseWindows(['22:00-02:00']);
  assert.equal(care.inWindows(23 * 60, night), true);
  assert.equal(care.inWindows(60, night), true, '凌晨 1 点也算在窗内');
  assert.equal(care.inWindows(12 * 60, night), false);

  // 没配时间窗 → 用默认 09:00-23:00
  assert.equal(care.inWindows(10 * 60, []), true);
  assert.equal(care.inWindows(3 * 60, []), false);
});

test('配置缺省值：没写 care 段也能正常工作', () => {
  const c = care.normalizeCare({});
  assert.equal(c.enabled, true);
  assert.equal(c.everyMinutes, 90);
  assert.equal(c.jitterMinutes, 25);
  assert.equal(c.maxPerDay, 6);
  assert.deepEqual(c.windows, [], '没配时间窗时留空，由 careDue 兜底成 09:00-23:00');
  const now = new Date(2026, 0, 1, 10, 0, 0).getTime();
  assert.equal(care.careDue({}, { now }).due, true, '缺省配置下上午 10 点可以搭话');
  // 乱填的值要能兜住
  const bad = care.normalizeCare({ care: { everyMinutes: -5, jitterMinutes: -1, maxPerDay: 'x', windows: ['乱写'] } });
  assert.equal(bad.everyMinutes, 90);
  assert.equal(bad.jitterMinutes, 25);
  assert.deepEqual(bad.windows, [], '写错的时间段直接忽略，不炸');
});

test('闸门：关掉 / 不在时间窗 / 刚发过 / 到点', () => {
  const now = new Date(2026, 0, 1, 10, 0, 0).getTime();
  const cfg = { care: { enabled: true, windows: ['00:00-24:00'], everyMinutes: 60, jitterMinutes: 0, maxPerDay: 3 } };

  assert.equal(care.careDue({ care: { enabled: false } }, { now }).reason, 'disabled');
  assert.equal(care.careDue({ care: { enabled: true, windows: ['14:00-18:00'] } }, { now }).reason, 'out_of_window');
  assert.equal(care.careDue(cfg, { lastSentTs: now - 30 * 60000, now }).reason, 'too_soon');
  assert.equal(care.careDue(cfg, { lastSentTs: now - 61 * 60000, now }).due, true);
  assert.equal(care.careDue(cfg, { lastSentTs: 0, now }).due, true, '从没发过就立刻可以发');
  assert.equal(care.careDue(cfg, { lastSentTs: now - 999 * 60000, sentToday: 3, now }).reason, 'daily_cap');
});

test('每日上限 0 = 不限', () => {
  const now = new Date(2026, 0, 1, 10, 0, 0).getTime();
  const cfg = { care: { enabled: true, windows: ['00:00-24:00'], everyMinutes: 60, jitterMinutes: 0, maxPerDay: 0 } };
  assert.equal(care.careDue(cfg, { lastSentTs: now - 999 * 60000, sentToday: 99, now }).due, true);
});

test('抖动是稳定的：同一时刻反复算，结果一致（不会临界点反复横跳）', () => {
  const a = care.stableJitter(1792858125000, 25);
  const b = care.stableJitter(1792858125000, 25);
  assert.equal(a, b);
  assert.ok(a >= -25 && a <= 25, '抖动要在 ±jitter 之内：' + a);
  assert.equal(care.stableJitter(1792858125000, 0), 0);
});

test('抖动不能盖过用户设的间隔（改成 1 分钟就得等 1 分钟左右）', () => {
  // 曾经的问题：everyMinutes=1 + jitterMinutes=25 → 实际要等 22 分钟，用户以为设置没生效
  const now = new Date(2026, 0, 1, 10, 0, 0).getTime();
  const cfg = { care: { enabled: true, windows: ['00:00-24:00'], everyMinutes: 1, jitterMinutes: 25, maxPerDay: 0 } };
  for (const last of [now - 60000, now - 555500, now - 123456789, 0]) {
    const d = care.careDue(cfg, { lastSentTs: last, sentToday: 0, now });
    assert.ok(d.gapMinutes >= 1 && d.gapMinutes <= 2, '1 分钟的间隔不该被抖动放大到 ' + d.gapMinutes);
  }
  // 间隔大时抖动仍然生效（打散节奏），但不超过一半
  const big = { care: { enabled: true, windows: ['00:00-24:00'], everyMinutes: 90, jitterMinutes: 25, maxPerDay: 0 } };
  const g = care.careDue(big, { lastSentTs: now - 999 * 60000, now }).gapMinutes;
  assert.ok(g >= 65 && g <= 115, '90 分钟 + ±25 抖动应在 65~115：' + g);
});

test('台词与清理：模板不为空、模型输出去掉引号和多余行', () => {
  assert.ok(care.CARE_TEMPLATES.length >= 5);
  for (const t of care.CARE_TEMPLATES) assert.ok(t.length >= 3 && t.length <= 20, '台词长度不合适：' + t);
  assert.equal(care.pickTemplate(() => 0), care.CARE_TEMPLATES[0]);
  assert.equal(care.cleanCareText('“在干啥呢”\n多余的话'), '在干啥呢');
  assert.equal(care.cleanCareText('  \n  忙完了没，累不累~ '), '忙完了没，累不累');
});

test('提示词带上时间和称呼，且明确禁止暴露 AI 身份', () => {
  const { system, user } = care.buildCarePrompt({
    persona: { name: '鲸鲸', ownerName: '主人' },
    recent: ['对方：今天加班'],
    name: '阿螈',
    hour: 22,
  });
  assert.match(system, /在干啥|累不累/, '要说明目的是关心对方');
  assert.match(system, /AI|模型/, '要明确禁止暴露 AI 身份');
  assert.match(system, /晚上/, '22 点要按晚上处理');
  assert.match(user, /今天加班/, '要带上最近的聊天上下文');
});

test('不知道对方是谁时不能一律叫「主人」', () => {
  const p = care.buildCarePrompt({ persona: { name: '鲸鲸', ownerName: '主人' } });
  assert.doesNotMatch(p.system, /对方叫「主人」/, '主动搭话可能找到普通好友，不能把主人称呼按到别人头上');
  assert.match(p.system, /对方叫「你」/);
});

test('称呼按「这次找的是谁」来定：主人才叫主人', () => {
  const persona = { ownerName: '主人' };
  assert.equal(care.careAddressName({ relation: 'master', name: '<已脱敏-姓名>' }, persona), '主人');
  assert.equal(care.careAddressName({ relation: 'friend', name: '阿螈' }, persona), '阿螈', '普通好友要叫名字');
  assert.equal(care.careAddressName({ relation: 'friend' }, persona), '', '不知道名字就留空，提示词退回「你」');
  assert.equal(care.careAddressName(null, persona), '', '没档案时留空');
  assert.equal(care.careAddressName({ relation: 'master' }, {}), '主人', '人设没写 ownerName 时兜底「主人」');
});

test('主动搭话只找一对一：接口层面就挡住群聊', async () => {
  const app = await boot({ care: { enabled: true, windows: ['00:00-24:00'] } });
  try {
    // 群：不给内容，并说清原因（桥接看到 reason 会换下一个人）
    const group = await (await fetch(app.url + '/api/care?chat=' + encodeURIComponent('49573521571@chatroom'))).json();
    assert.equal(group.ok, false, '群聊不该生成搭话内容：' + JSON.stringify(group));
    assert.equal(group.reason, 'group_chat');
    assert.equal(group.text, '');

    // 私聊：照常生成（不能因为挡群聊把私聊也误伤）
    const priv = await (await fetch(app.url + '/api/care?chat=wxid_someone')).json();
    assert.equal(priv.ok, true, '私聊要照常能生成：' + JSON.stringify(priv));
    assert.ok(String(priv.text).length >= 3);
    assert.doesNotMatch(String(priv.text), /主人/, '默认没有档案的私聊不该叫「主人」');
  } finally {
    await app.close();
  }
});

test('搭话提示词会按好感度 / 信任值拿捏亲昵程度', () => {
  const close = care.buildCarePrompt({ persona: { name: '鲸鲸' }, affinity: 80, trust: 75 });
  assert.match(close.system, /很亲近/, '好感高信任高要体现亲近');
  assert.match(close.system, /关系浅别腻乎/, '要提示关系浅别越界');

  const distant = care.buildCarePrompt({ persona: { name: '鲸鲸' }, affinity: -50, trust: -50 });
  assert.match(distant.system, /别套近乎/, '好感低信任低要体现疏远');

  // 不传好感/信任时，不带关系描述（向后兼容）
  const none = care.buildCarePrompt({ persona: { name: '鲸鲸' } });
  assert.doesNotMatch(none.system, /你心里跟 TA 的关系/, '没档案时不要硬塞关系描述');
});

/* ---------------- 服务端 + 桥接接线 ---------------- */

async function boot(configPatch = {}, people = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-care-'));
  const cfg = { server: { port: 0, openBrowser: false }, ...configPatch };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  if (people) {
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'data', 'profiles.json'), JSON.stringify({ people }));
  }
  const instance = await startServer({ root: dir, env: {}, port: 0, openBrowser: false });
  return instance;
}

test('接口 /api/care/due 会说清为什么不该发', async () => {
  const app = await boot();
  try {
    const res = await fetch(app.url + '/api/care/due?last=0&sentToday=0');
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(typeof data.due, 'boolean');
    assert.ok(data.reason, '必须给出原因，方便桥接日志排查');
  } finally {
    await app.close();
  }
});

test('端到端闸门：时间窗全开时，到点该发、刚发过不该发', async () => {
  const app = await boot({
    care: { enabled: true, windows: ['00:00-24:00'], everyMinutes: 30, jitterMinutes: 0, maxPerDay: 5 },
  });
  try {
    // 从没发过 → 该发
    let d = await (await fetch(app.url + '/api/care/due?last=0&sentToday=0')).json();
    assert.equal(d.due, true, '时间窗全开 + 从没发过，应当可以发：' + JSON.stringify(d));

    // 刚发完（现在）→ 不该发，并告诉还要等多久
    const nowMs = Date.now();
    d = await (await fetch(app.url + `/api/care/due?last=${nowMs}&sentToday=1`)).json();
    assert.equal(d.due, false);
    assert.equal(d.reason, 'too_soon');
    assert.ok(d.waitMinutes >= 1, '要说清还要等几分钟');

    // 31 分钟前发过 → 该发
    d = await (await fetch(app.url + `/api/care/due?last=${nowMs - 31 * 60000}&sentToday=1`)).json();
    assert.equal(d.due, true, '过了间隔就该再发：' + JSON.stringify(d));

    // 今天已到上限 → 不该发
    d = await (await fetch(app.url + `/api/care/due?last=${nowMs - 99 * 60000}&sentToday=5`)).json();
    assert.equal(d.reason, 'daily_cap');
  } finally {
    await app.close();
  }
});

test('调试台保存 care 设置后，闸门立刻按新设置算', async () => {
  const app = await boot();
  try {
    // 一开始用默认配置（当前这个点大概不在窗内，先不假设）
    const before = await (await fetch(app.url + '/api/care/due?last=0&sentToday=0')).json();
    assert.ok(before.reason);

    // 模拟调试台提交：全开时间窗 + 1 分钟一次
    // 2026-11-27：/api/config 不再允许无凭证写，本机脚本先取 token（正规用法）
    const tk = await (await fetch(app.url + '/api/act-token')).json();
    assert.ok(tk.token, '本机脚本应该能拿到动作 token');
    const save = await fetch(app.url + '/api/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Whale-Token': tk.token },
      body: JSON.stringify({ patch: { 'care.windows': ['00:00-24:00'], 'care.everyMinutes': 1, 'care.maxPerDay': 5 } }),
    });
    const saved = await save.json();
    assert.equal(saved.ok, true, '保存失败：' + JSON.stringify(saved));
    assert.ok(Array.isArray(saved.config.care.windows), '返回里要带上新的 care 配置');

    const after = await (await fetch(app.url + '/api/care/due?last=0&sentToday=0')).json();
    assert.equal(after.due, true, '改成全开后就该能发：' + JSON.stringify(after));
    assert.equal(after.gapMinutes, 1, '频率改成 1 分钟要生效');
  } finally {
    await app.close();
  }
});

test('接口 /api/care 能产出一句关心的话', async () => {
  const app = await boot();
  try {
    const res = await fetch(app.url + '/api/care?chat=wxid_test');
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.ok(String(data.text).length >= 3, '内容不能是空的');
    assert.ok(String(data.text).length <= 40);
  } finally {
    await app.close();
  }
});

test('默认配置里有 care 段，且调试台能编辑时间窗与频率', () => {
  assert.ok(DEFAULT_CONFIG.care, 'DEFAULT_CONFIG 缺 care');
  assert.ok(Array.isArray(DEFAULT_CONFIG.care.windows));
  const html = fs.readFileSync(path.join(root, 'web', 'debug.html'), 'utf8');
  for (const key of ['care.enabled', 'care.windows', 'care.everyMinutes', 'care.jitterMinutes', 'care.maxPerDay', 'care.quietAfterMinutes']) {
    assert.ok(html.includes("'" + key + "'"), '调试台缺少字段 ' + key);
  }
  assert.match(html, /care: '主动找你聊天/, '调试台要有分组标题');
  assert.match(html, /'share', 'care'/, 'care 要排在 share 后面');
});

test('桥接里接了定时器，且判断交给服务端', () => {
  const py = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');
  assert.match(py, /def care_watch/);
  assert.match(py, /start_bg\("care_watch", care_watch\)/, '要走统一线程外壳');
  assert.match(py, /\/api\/care\/due/, '该不该发要问服务端（时间窗在 care.js 里算）');
  assert.match(py, /\/api\/care"/, '内容要问服务端生成');
  assert.match(py, /care_quiet/, '要有「刚聊过就别打扰」的静默期（每轮读最新配置）');
  assert.match(py, /care-state\.json/, '要记上次发的时间');
});

/* ---------------- 生日祝福（2026-11-09） ---------------- */

function birthdayOf(dayOffset = 0) {
  const d = new Date(Date.now() + dayOffset * 86400000);
  return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function person(over = {}) {
  return {
    id: 'wechat:u:wxid_bday',
    platform: 'wechat',
    uid: 'wxid_bday',
    name: '阿螈',
    relation: 'friend',
    relationLocked: false,
    affinity: 40,
    trust: 30,
    notes: [],
    nicknames: [],
    history: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  };
}

test('生日祝福：今天过生日才发，发过一次当天就不重复', async () => {
  const app = await boot({}, { 'wechat:u:wxid_bday': person({ birthday: birthdayOf() }) });
  try {
    const due = await (await fetch(app.url + '/api/birthday/due')).json();
    assert.equal(due.ok, true);
    assert.equal(due.count, 1, '今天该祝福一个人：' + JSON.stringify(due));
    assert.equal(due.due[0].chat, 'wxid_bday');

    const gen = await (await fetch(app.url + '/api/birthday?chat=wxid_bday')).json();
    assert.equal(gen.ok, true);
    assert.ok(String(gen.text).length >= 3, '要真的生成一句话');

    const done = await (await fetch(app.url + '/api/birthday/done', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat: 'wxid_bday' }),
    })).json();
    assert.equal(done.ok, true);

    const again = await (await fetch(app.url + '/api/birthday/due')).json();
    assert.equal(again.count, 0, '祝福过就不再来一遍');
  } finally {
    await app.close();
  }
});

test('生日祝福：不是今天（或没记生日）就不发，关掉开关也不发', async () => {
  const app = await boot({}, {
    'wechat:u:a': person({ id: 'wechat:u:a', uid: 'a', name: '甲', birthday: birthdayOf(1) }),
    'wechat:u:b': person({ id: 'wechat:u:b', uid: 'b', name: '乙' }),
  });
  try {
    const due = await (await fetch(app.url + '/api/birthday/due')).json();
    assert.equal(due.count, 0, '明天生日 / 没记生日都不该今天发');
  } finally {
    await app.close();
  }

  const off = await boot({ profile: { birthdayGreet: false } }, {
    'wechat:u:wxid_bday': person({ birthday: birthdayOf() }),
  });
  try {
    const due = await (await fetch(off.url + '/api/birthday/due')).json();
    assert.equal(due.count, 0, '关掉开关就一条都不发');
  } finally {
    await off.close();
  }
});

test('主动搭话会看对方在不在线：这个点明显不在线就先不发', async () => {
  // 造一个只在「现在 +8 小时」说话的档案：现在这个点明显不在线
  const peak = (new Date().getHours() + 8) % 24;
  const hourStats = {};
  for (let i = 0; i < 10; i++) {
    const h = (peak + (i % 2)) % 24;
    hourStats[h] = (hourStats[h] || 0) + 1;
  }
  const people = { 'wechat:u:wxid_off': person({ id: 'wechat:u:wxid_off', uid: 'wxid_off', hourStats }) };

  const app = await boot({ care: { enabled: true, windows: ['00:00-24:00'] } }, people);
  try {
    const res = await (await fetch(app.url + '/api/care?chat=wxid_off')).json();
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'offline_hours', '这个点不该按头搭话：' + JSON.stringify(res));
    assert.ok(res.onlineHours, '要告诉桥接 TA 一般什么时候在线');
  } finally {
    await app.close();
  }

  // 关掉「记录经常在线时段」就完全不看这个了
  const off = await boot({ care: { enabled: true, windows: ['00:00-24:00'] }, profile: { onlineHours: false } }, people);
  try {
    const res = await (await fetch(off.url + '/api/care?chat=wxid_off')).json();
    assert.equal(res.ok, true, '关掉开关后不再按在线时段挡：' + JSON.stringify(res));
  } finally {
    await off.close();
  }
});


test('搭话要跟她自己的作息对得上：上课时说的话更短，不会「我好无聊」', () => {
  const busy = care.buildCarePrompt({
    persona: { name: '鲸鲸' },
    name: '主人',
    hour: 9,
    selfState: { activity: '在上课', busy: true, hard: true },
  });
  assert.match(busy.system, /在上课/);
  assert.match(busy.system, /短/, '上课时发的这句要短');
  assert.match(busy.system, /别写「我好无聊」/, '状态对不上的话要明确禁掉');

  const free = care.buildCarePrompt({
    persona: { name: '鲸鲸' },
    name: '主人',
    hour: 20,
    selfState: { activity: '在家待着，看剧', busy: false, hard: false },
  });
  assert.match(free.system, /看剧/);
  assert.doesNotMatch(free.system, /别写「我好无聊」/);
});
