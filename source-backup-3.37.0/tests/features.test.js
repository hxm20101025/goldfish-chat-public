'use strict';

/**
 * 三个新功能的端到端检查：
 *   1) 人物档案：好感 / 信任 / 称呼 / 外号 / 看法 / 眼光
 *   2) 账号切换：换一个人，聊天记录 / 记忆 / 人物档案整套隔离
 *   3) 艾宾浩斯遗忘曲线：记住 → 衰减 → 遗忘 → 旧笔记同步删掉 → 可恢复
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startServer } = require('../server');

const DAY = 86400000;

async function boot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-feature-'));
  const cfg = {
    server: { port: 0, openBrowser: false },
    persona: {
      name: '鲸鲸',
      master: { names: ['Master'], wxids: ['wxid_test_master'] },
    },
    admin: { spell: '', minutes: 30, allowAll: false },
  };
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg));
  const instance = await startServer({ root, env: {}, port: 0, openBrowser: false });
  instance.runtime.bot.mockChunkDelayMs = 0;
  return instance;
}

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

async function get(url) {
  const res = await fetch(url);
  return { status: res.status, data: await res.json() };
}

async function chat(app, payload) {
  const res = await fetch(app.url + '/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
  const text = await res.text();
  const events = [];
  for (const chunk of text.split('\n\n')) {
    const line = chunk.split('\n').find((l) => l.startsWith('data:'));
    if (line) events.push(JSON.parse(line.slice(5).trim()));
  }
  return events;
}

test('人物档案：新建前任档案 → 网页能读到 → 对方说话后自动累计互动', async () => {
  const app = await boot();
  try {
    const created = await post(app.url + '/api/profiles', {
      action: 'upsert',
      name: '阿螈',
      relation: 'former_master',
      address: '螈',
      nicknames: '小螈、螈哥',
      tagline: '陪我最久的人，知道我所有坏习惯',
      opinion: '嘴硬心软，说话冲但会记得我说过的话',
      gaze: '复杂',
      gazeNote: '亲近和隔阂都有',
      affinity: 62,
      trust: 38,
      notes: '住在海边\n喜欢猫',
    });
    assert.equal(created.status, 200);
    assert.equal(created.data.ok, true);
    assert.equal(created.data.person.relation, 'former_master');
    assert.equal(created.data.person.affinity, 62);
    assert.equal(created.data.person.trust, 38);
    assert.deepEqual(created.data.person.nicknames, ['小螈', '螈哥']);

    const listed = await get(app.url + '/api/profiles');
    assert.equal(listed.data.ok, true);
    assert.equal(listed.data.people.length, 1);
    assert.equal(listed.data.people[0].relationLabel, '前主人');
    assert.ok(listed.data.relations.some((r) => r.key === 'former_master'));
    assert.ok(listed.data.gazes.some((g) => g.label === '复杂'));

    // 对方来聊一句：按名字对上手动档案，绑定真实 uid，互动 +1
    const events = await chat(app, { text: '在吗', mode: 'private', sessionId: 'ayuan', senderName: '阿螈' });
    assert.ok(events.some((e) => e.type === 'done'));

    const after = await get(app.url + '/api/profiles');
    const person = after.data.people[0];
    assert.equal(person.interactions, 1);
    assert.equal(person.uid, 'web-u-ayuan');

    // 提示词预览里能看到她对这个人的判断
    const prompt = await post(app.url + '/api/debug/prompt', {
      senderName: '阿螈',
      senderId: 'web-u-ayuan',
      chatType: 'private',
      text: '在吗',
    });
    assert.equal(prompt.data.ok, true);
    assert.match(prompt.data.system, /你心里对「阿螈」的档案/);
    assert.match(prompt.data.system, /前主人/);
    assert.match(prompt.data.system, /称呼/);
    assert.match(prompt.data.system, /小螈/);
    assert.match(prompt.data.system, /陪我最久的人/);
    assert.match(prompt.data.system, /复杂/);
    assert.match(prompt.data.system, /住在海边/);
    assert.equal(prompt.data.person.trust, 38);
  } finally {
    await app.close();
  }
});

test('人物档案：夸一句好感涨，骂一句好感掉', async () => {
  const app = await boot();
  try {
    await chat(app, { text: '谢谢你，你真好，辛苦了', mode: 'private', sessionId: 'nice', senderName: '小海' });
    let d = await get(app.url + '/api/profiles');
    const warm = d.data.people[0];
    const warmAffinity = warm.affinity;
    const warmTrust = warm.trust;
    assert.ok(warmAffinity > 0, '被谢谢应该涨好感');
    assert.ok(warmTrust > 0, '好感涨，信任也会松一点');

    await chat(app, { text: '滚，闭嘴，骗我，你真烦', mode: 'private', sessionId: 'nice', senderName: '小海' });
    d = await get(app.url + '/api/profiles');
    const cold = d.data.people[0];
    assert.ok(cold.affinity < warmAffinity, '被骂应该掉好感');
    assert.ok(cold.trust < warmTrust, '被骂应该掉信任');
  } finally {
    await app.close();
  }
});

test('账号切换：换一个人，聊天记录 / 记忆 / 人物档案整套隔离', async () => {
  const app = await boot();
  try {
    const first = await get(app.url + '/api/accounts');
    assert.equal(first.data.ok, true);
    assert.equal(first.data.accounts.length, 1, '不内置任何人设，第一次只有一个默认账号');
    assert.equal(first.data.account.id, 'default');

    // 默认账号：记一条、建一份档案
    await chat(app, { text: '记住：主人的秘密', mode: 'private', sessionId: 'a1', senderName: 'Master' });
    await post(app.url + '/api/profiles', { action: 'upsert', name: '阿螈', relation: 'former_master', affinity: 62, trust: 38 });
    let mem = await get(app.url + '/api/memory?sessionId=a1&mode=private');
    assert.ok(mem.data.curve.some((x) => x.text === '主人的秘密'));

    // 新建账号 = 换一个人，并且自动切过去
    const made = await post(app.url + '/api/accounts', {
      action: 'create',
      account: {
        name: '小汐',
        label: '咖啡馆的小汐',
        age: 19,
        job: '咖啡馆打工',
        personality: '安静，说话慢',
        speech: '一句一句说，不抢话',
        ownerCall: '老板',
        masterRelation: '认识十年的朋友',
      },
    });
    assert.equal(made.status, 200);
    assert.equal(made.data.status.name, '小汐');
    const newId = made.data.status.id;

    // 新账号是干净的：聊天记录、长期记忆、人物档案都没有
    mem = await get(app.url + '/api/memory?sessionId=a1&mode=private');
    assert.equal(mem.data.notes.length, 0);
    assert.equal(mem.data.curve.length, 0);
    let prof = await get(app.url + '/api/profiles');
    assert.equal(prof.data.people.length, 0);

    // 新账号里记它自己的
    await chat(app, { text: '记住：小汐的秘密', mode: 'private', sessionId: 'b1', senderName: 'Master' });
    await post(app.url + '/api/profiles', { action: 'upsert', name: '小海', relation: 'friend', affinity: 30, trust: 20 });
    mem = await get(app.url + '/api/memory?sessionId=b1&mode=private');
    assert.ok(mem.data.curve.some((x) => x.text === '小汐的秘密'));

    // 提示词换成新账号的人设，不再套鲸鲸的核心性格
    const prompt = await post(app.url + '/api/debug/prompt', {
      senderName: 'Master',
      senderId: 'wxid_test_master',
      chatType: 'private',
      text: '在吗',
    });
    assert.match(prompt.data.system, /你在扮演「小汐」/);
    assert.match(prompt.data.system, /安静，说话慢/);
    assert.match(prompt.data.system, /老板/);
    assert.match(prompt.data.system, /认识十年的朋友/);
    assert.match(prompt.data.system, /一句一句说/);
    assert.doesNotMatch(prompt.data.system, /【核心性格：温吞外表/);
    assert.doesNotMatch(prompt.data.system, /把你养大/);
    assert.equal(prompt.data.account.id, newId);

    // 切回默认账号：原来的记忆/档案还在，新账号的不串
    const back = await post(app.url + '/api/accounts', { action: 'switch', id: 'default' });
    assert.equal(back.data.status.name, '鲸鲸');
    mem = await get(app.url + '/api/memory?sessionId=a1&mode=private');
    assert.ok(mem.data.curve.some((x) => x.text === '主人的秘密'));
    assert.ok(!mem.data.curve.some((x) => x.text === '小汐的秘密'));
    prof = await get(app.url + '/api/profiles');
    assert.ok(prof.data.people.some((p) => p.name === '阿螈'));
    assert.ok(!prof.data.people.some((p) => p.name === '小海'));

    // 再切回小汐：它自己的也还在
    await post(app.url + '/api/accounts', { action: 'switch', id: newId });
    prof = await get(app.url + '/api/profiles');
    assert.ok(prof.data.people.some((p) => p.name === '小海'));

    // 文件确实分开存
    const accDir = path.join(app.runtime.config.paths.accountsDir, newId);
    assert.ok(fs.existsSync(path.join(accDir, 'store.json')));
    assert.ok(fs.existsSync(path.join(accDir, 'memory-curve.json')));
    assert.ok(fs.existsSync(path.join(accDir, 'profiles.json')));
    assert.ok(fs.existsSync(path.join(accDir, 'persona.json')));
  } finally {
    await app.close();
  }
});

test('账号管理：能改名、删除留底；默认账号不能删；没有内置人设', async () => {
  const app = await boot();
  try {
    const made = await post(app.url + '/api/accounts', { action: 'create', account: { name: '小汐', personality: '安静' } });
    const id = made.data.status.id;
    assert.ok(id);

    const renamed = await post(app.url + '/api/accounts', { action: 'update', id, account: { name: '阿汐', note: '改过名的' } });
    assert.equal(renamed.status, 200);
    assert.ok(renamed.data.accounts.some((a) => a.id === id && a.name === '阿汐'));
    assert.equal((await get(app.url + '/api/persona')).data.persona.name, '阿汐');

    const cannot = await post(app.url + '/api/accounts', { action: 'delete', id: 'default' });
    assert.equal(cannot.status, 400);
    assert.match(cannot.data.error, /默认账号不能删/);

    const del = await post(app.url + '/api/accounts', { action: 'delete', id });
    assert.equal(del.status, 200);
    assert.ok(!del.data.accounts.some((a) => a.id === id));
    // 删除是挪到 _deleted，不是硬删
    const trash = path.join(app.runtime.config.paths.accountsDir, '_deleted');
    assert.ok(fs.existsSync(trash));
    assert.ok(fs.readdirSync(trash).some((x) => x.startsWith(id)));
    // 没有内置的小鲸 / 深海 / 阿鲸
    const list = (await get(app.url + '/api/accounts')).data.accounts;
    assert.ok(!list.some((a) => ['小鲸', '深海', '阿鲸'].includes(a.name)));
  } finally {
    await app.close();
  }
});

test('记忆曲线：「记住」写进去，手动忘掉时旧笔记同步消失，还能捡回来', async () => {
  const app = await boot();
  try {
    const events = await chat(app, { text: '记住：我怕黑', mode: 'private', sessionId: 'mem', senderName: '小海' });
    const done = events.find((e) => e.type === 'done');
    assert.ok(done, '应该有回复');
    assert.match(done.text, /记住啦/);

    const mem = await get(app.url + '/api/memory?sessionId=mem&mode=private');
    assert.equal(mem.data.ok, true);
    assert.ok(mem.data.notes.some((r) => r.notes.includes('我怕黑')), '小本本里应该有这条');
    assert.ok(mem.data.curve.some((c) => c.text === '我怕黑'), '遗忘曲线里也应该有');
    const pct = mem.data.curve.find((c) => c.text === '我怕黑').retention;
    assert.ok(pct >= 95, '刚记住的保留率应该接近 100，实际 ' + pct);

    const curve = await get(app.url + '/api/memory/curve');
    const item = curve.data.items.find((x) => x.text === '我怕黑');
    assert.ok(item);
    assert.equal(item.status, 'clear');

    const forgot = await post(app.url + '/api/memory/curve', { action: 'forget', id: item.id });
    assert.equal(forgot.status, 200);

    const mem2 = await get(app.url + '/api/memory?sessionId=mem&mode=private');
    assert.ok(!mem2.data.notes.some((r) => r.notes.includes('我怕黑')), '忘掉之后小本本里也不能留着');

    const curve2 = await get(app.url + '/api/memory/curve');
    assert.ok(curve2.data.forgotten.some((x) => x.id === item.id));

    const restored = await post(app.url + '/api/memory/curve', { action: 'restore', id: item.id });
    assert.equal(restored.status, 200);
    const curve3 = await get(app.url + '/api/memory/curve');
    assert.ok(curve3.data.items.some((x) => x.id === item.id));
  } finally {
    await app.close();
  }
});

// 2026-11-14：默认不再自动遗忘（memoryCurve.autoForget=false），
// tick 只把条目标成「该忘了」，不删、也不从 forgotten 里出现。
test('记忆曲线：90 天不复习只标该忘了，模拟不改数据', async () => {
  const app = await boot();
  try {
    const old = await post(app.url + '/api/memory/curve', {
      action: 'add',
      text: '很久以前的一件事',
      uid: 'web-u-old',
      name: '老朋友',
      importance: 2,
      at: Date.now() - 90 * DAY,
    });
    assert.equal(old.status, 200);

    const now = await get(app.url + '/api/memory/curve');
    const item = now.data.items.find((x) => x.text === '很久以前的一件事');
    assert.ok(item);
    assert.ok(item.retention < 0.3, '90 天不复习，保留率应该掉到三成以下，实际 ' + item.retention);
    assert.equal(item.status, 'would_forget');

    const sim = await get(app.url + '/api/memory/curve?simulateDays=30');
    assert.ok(sim.data.simulation);
    assert.ok(sim.data.simulation.wouldForget >= 1);
    const still = await get(app.url + '/api/memory/curve');
    assert.ok(still.data.items.some((x) => x.text === '很久以前的一件事'), '模拟不能真的删');

    const tick = await post(app.url + '/api/memory/curve', { action: 'tick' });
    assert.equal(tick.data.forgotten, 0, '默认不自动删');
    assert.ok(tick.data.marked >= 1, '但要标出「该忘了」');
    const after = await get(app.url + '/api/memory/curve');
    assert.ok(after.data.items.some((x) => x.text === '很久以前的一件事'), '记忆还留着，还能读到');
    assert.equal((after.data.forgotten || []).some((x) => x.text === '很久以前的一件事'), false, '没有真删');
  } finally {
    await app.close();
  }
});

test('记忆曲线：复习一次，记忆强度变高、保留率回升', async () => {
  const app = await boot();
  try {
    const made = await post(app.url + '/api/memory/curve', {
      action: 'add',
      text: '主人怕黑',
      uid: 'web-u-r',
      importance: 2,
      at: Date.now() - 6 * DAY,
    });
    const item = made.data.item;
    const before = await get(app.url + '/api/memory/curve');
    const row = before.data.items.find((x) => x.id === item.id);
    assert.ok(row.retention < 0.6, '6 天不复习应该掉到六成以下');

    const reviewed = await post(app.url + '/api/memory/curve', { action: 'review', id: item.id });
    assert.equal(reviewed.status, 200);
    assert.ok(reviewed.data.item.stability > item.stability);
    assert.equal(reviewed.data.item.reps, item.reps + 1);

    const after = await get(app.url + '/api/memory/curve');
    const row2 = after.data.items.find((x) => x.id === item.id);
    assert.ok(row2.retention > row.retention, '复习后保留率应该回升');
    assert.equal(row2.status, 'clear');
  } finally {
    await app.close();
  }
});

test('提示词里会带长期记忆；模糊的会标成「好像」', async () => {
  const app = await boot();
  try {
    await post(app.url + '/api/memory/curve', {
      action: 'add',
      text: '喜欢猫',
      uid: 'web-u-mem2',
      name: '小海',
      importance: 2,
      at: Date.now() - 45 * DAY,
    });
    const prompt = await post(app.url + '/api/debug/prompt', {
      senderName: '小海',
      senderId: 'web-u-mem2',
      chatType: 'private',
      text: '你还记得我吗',
    });
    assert.match(prompt.data.system, /你记得的事（长期记忆）/);
    assert.match(prompt.data.system, /喜欢猫/);
    assert.ok(prompt.data.memories.length >= 1);
    assert.match(prompt.data.system, /好像|模糊/);
  } finally {
    await app.close();
  }
});

test('聊天命令：账号 / 记忆曲线 / 人物档案 / 记忆 / 重置记忆', async () => {
  const app = await boot();
  try {
    const send = (text) => app.runtime.bot.handle({
      platform: 'wechat',
      chatId: 'cmd',
      chatType: 'private',
      senderId: 'wxid_test_master',
      senderName: 'Master',
      text,
    });

    let r = await send('账号');
    assert.match(r.reply, /鲸鲸/);
    assert.match(r.reply, /\/profiles/);

    r = await send('切换账号');
    assert.match(r.reply, /profiles/);

    r = await send('记住：测试命令的记忆');
    assert.match(r.reply, /记住啦/);
    assert.ok(app.runtime.memoryCurve.items.some((x) => x.text === '测试命令的记忆'));

    r = await send('记忆');
    assert.match(r.reply, /测试命令的记忆/);
    assert.match(r.reply, /%/);

    r = await send('记忆曲线');
    assert.match(r.reply, /长期记忆/);
    assert.match(r.reply, /保留率/);

    r = await send('人物档案');
    assert.match(r.reply, /档案|好感/);

    r = await send('重置记忆');
    assert.match(r.reply, /记忆已清空/);
    assert.equal(app.runtime.memoryCurve.items.length, 0, '重置记忆要把这个会话的长期记忆一起清掉');
  } finally {
    await app.close();
  }
});

test('档案台页面能打开，人物档案和记忆曲线都在', async () => {
  const app = await boot();
  try {
    // 临时目录里没有 web/，直接把静态目录指向仓库，走真实静态路由
    app.runtime.config.paths.webDir = path.resolve(__dirname, '..', 'web');
    const res = await fetch(app.url + '/profiles');
    assert.equal(res.status, 200);
    const html = await res.text();
    for (const needle of ['人物档案', '记忆曲线', '好感度', '信任值', '见到 TA 时的眼光', '前主人', '艾宾浩斯', '已经忘掉的', '她记得关于 TA 的小事', '从对话里整理', '档案由对话记忆自主整理']) {
      assert.ok(html.includes(needle), '档案台缺少「' + needle + '」');
    }
    assert.match(html, /\/api\/profiles/);
    assert.match(html, /\/api\/memory\/curve/);
    assert.doesNotMatch(html, /\/api\/persona\/modes/);
  } finally {
    await app.close();
  }
});
