'use strict';
/**
 * 3.7.0：表情包「发送管理」（冷却 / 配额 / 群聊开关 / 免打扰 / 静音标签）、
 * 控制台的图片尺寸与批量操作、以及 /api/stickers/overview 这组新接口。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  StickerGate,
  DEFAULT_POLICY,
  normalizePolicy,
  normalizeChance,
  parseQuietHours,
  inQuietHours,
  humanDuration,
} = require('../src/stickerPolicy');
const stickers = require('../src/stickers');
const { StickerStore, imageSize } = require('../src/stickerStore');
const { DEFAULT_CONFIG } = require('../src/config');
const { startServer } = require('../server');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function tmpDir(prefix = 'whale-policy-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeConfig(overrides = {}) {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.sticker = { ...cfg.sticker, chance: 0, ...(overrides.sticker || {}) };
  cfg.tts = { ...cfg.tts, chance: 0, ...(overrides.tts || {}) };
  return cfg;
}

/** 固定时钟的闸门：不用等真实时间，冷却能直接测 */
function makeGate({ config = makeConfig(), clock } = {}) {
  const dir = tmpDir();
  let now = 1_700_000_000_000;
  const gate = new StickerGate({
    config,
    file: path.join(dir, 'sticker-state.json'),
    now: () => (clock ? clock() : now),
  });
  return {
    gate,
    dir,
    advance(ms) { now += ms; },
    setTime(ts) { now = ts; },
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

/* ---------------- 概率写法 ---------------- */

test('chance 既认小数也认百分数（100 = 100%，不是 100 倍）', () => {
  assert.equal(normalizeChance(0.12).value, 0.12);
  assert.equal(normalizeChance(0.12).percent, 12);
  assert.equal(normalizeChance(100).value, 1);
  assert.equal(normalizeChance(100).percent, 100);
  assert.equal(normalizeChance(100).odd, true, '100 这种写法要标出来，控制台提示一下');
  assert.equal(normalizeChance(0).value, 0);
  assert.equal(normalizeChance('50').percent, 50);
  assert.equal(normalizeChance(undefined).value, 0);
});

test('100 写法的自动补表情不会再「每条都发」，而是按 100% 算一次', () => {
  const cfg = makeConfig({ sticker: { chance: 100 } });
  const lib = new stickers.StickerLibrary({ dir: stickers.libraryDir(cfg) });
  // rng = 0.99：如果还按老的 rng() < 100，这里会「每次都发」；按 100% 也应该发
  const plan = stickers.planAttachments({ marks: [], text: '在吗', library: lib, config: cfg, rng: () => 0.99 });
  assert.equal(plan.length, 1);
  assert.equal(plan[0].type, 'sticker');
  // 换成 50%：0.99 就落不进去了
  const half = makeConfig({ sticker: { chance: 50 } });
  const plan2 = stickers.planAttachments({ marks: [], text: '在吗', library: lib, config: half, rng: () => 0.99 });
  assert.equal(plan2.length, 0);
});

/* ---------------- 策略归一化 ---------------- */

test('策略字段会被夹到合理范围，乱填不会把机器人搞崩', () => {
  const p = normalizePolicy({ cooldownSec: -5, maxPerHour: '99999', maxPerDay: 'abc', quietHours: '23:30-08:00', mutedTags: '生气，嫌弃' });
  assert.equal(p.cooldownSec, 0);
  assert.equal(p.maxPerHour, 1000, '上限夹到 1000');
  assert.equal(p.maxPerDay, DEFAULT_POLICY.maxPerDay, '非数字回默认');
  assert.deepEqual(p.quietHours, ['23:30-08:00']);
  assert.deepEqual(p.mutedTags, ['生气', '嫌弃'], '中文逗号也要能分');
});

test('免打扰时段支持跨零点，写错了就当没写', () => {
  assert.deepEqual(parseQuietHours(['23:30-08:00']), [{ from: 1410, to: 480 }]);
  assert.deepEqual(parseQuietHours(['9:00-12:00']), [{ from: 540, to: 720 }]);
  assert.deepEqual(parseQuietHours(['乱写', '08:00-08:00']), [], '一样的起止时间当没写（等于全天，太危险）');
  const at = (h, m) => new Date(2026, 0, 1, h, m);
  assert.equal(inQuietHours(['23:30-08:00'], at(23, 45)), true);
  assert.equal(inQuietHours(['23:30-08:00'], at(3, 0)), true);
  assert.equal(inQuietHours(['23:30-08:00'], at(12, 0)), false);
  assert.equal(inQuietHours(['09:00-12:00'], at(10, 0)), true);
  assert.equal(inQuietHours([], at(3, 0)), false, '没配就是全天都能发');
});

/* ---------------- 闸门 ---------------- */

test('冷却：刚发过一张，马上再发会被拦，等够了就放行', () => {
  const { gate, advance, cleanup } = makeGate({ config: makeConfig({ sticker: { policy: { cooldownSec: 30 } } }) });
  try {
    assert.equal(gate.check({}).ok, true, '一开始没记录，应该放行');
    gate.note({ tag: '开心', file: '开心_01.png' });
    const blocked = gate.check({});
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'cooldown');
    assert.match(blocked.reason, /还要等/);
    assert.ok(blocked.retryInMs > 0 && blocked.retryInMs <= 30_000);
    advance(31_000);
    assert.equal(gate.check({}).ok, true, '过了冷却应该放行');
  } finally {
    cleanup();
  }
});

test('配额：每小时 / 每天上限都会真的拦住，0 = 不限', () => {
  const hourly = makeGate({ config: makeConfig({ sticker: { policy: { cooldownSec: 0, maxPerHour: 2 } } }) });
  try {
    hourly.gate.note({ tag: '开心' });
    hourly.gate.note({ tag: '开心' });
    const v = hourly.gate.check({});
    assert.equal(v.ok, false);
    assert.equal(v.code, 'hour_quota');
    assert.match(v.reason, /这一小时已经发满 2 张/);
    // 一小时之后重新开始算
    hourly.advance(60 * 60 * 1000 + 1000);
    assert.equal(hourly.gate.check({}).ok, true);
  } finally {
    hourly.cleanup();
  }

  const daily = makeGate({ config: makeConfig({ sticker: { policy: { cooldownSec: 0, maxPerHour: 0, maxPerDay: 1 } } }) });
  try {
    daily.gate.note({ tag: '开心' });
    const v = daily.gate.check({});
    assert.equal(v.ok, false);
    assert.equal(v.code, 'day_quota');
    daily.advance(25 * 60 * 60 * 1000);
    assert.equal(daily.gate.check({}).ok, true, '第二天重新开始算');
  } finally {
    daily.cleanup();
  }
});

test('群聊开关：关掉就只在私聊发', () => {
  const { gate, cleanup } = makeGate({ config: makeConfig({ sticker: { policy: { groupEnabled: false } } }) });
  try {
    assert.equal(gate.check({ isGroup: true }).ok, false);
    assert.equal(gate.check({ isGroup: true }).code, 'group_off');
    assert.equal(gate.check({ isGroup: false }).ok, true);
  } finally {
    cleanup();
  }
});

test('静音标签：被静音的标签一张都不发，其它标签照发', () => {
  const { gate, cleanup } = makeGate({ config: makeConfig({ sticker: { policy: { mutedTags: ['生气'] } } }) });
  try {
    const v = gate.check({ tag: '生气' });
    assert.equal(v.ok, false);
    assert.equal(v.code, 'muted_tag');
    assert.match(v.reason, /生气/);
    assert.equal(gate.check({ tag: '开心' }).ok, true);
  } finally {
    cleanup();
  }
});

test('按群禁标签：只在指定群禁，别的群和全局都不受影响', () => {
  const { gate, cleanup } = makeGate({
    config: makeConfig({ sticker: { policy: { groupMutedTags: { '123456': ['生气', '嫌弃'] } } } }),
  });
  try {
    // 在 123456 群里「生气」被禁
    const v = gate.check({ isGroup: true, groupId: '123456', tag: '生气' });
    assert.equal(v.ok, false);
    assert.equal(v.code, 'group_muted_tag');
    assert.match(v.reason, /这个群被禁用/);
    // 同一个群别的标签照发
    assert.equal(gate.check({ isGroup: true, groupId: '123456', tag: '开心' }).ok, true);
    // 别的群不受影响
    assert.equal(gate.check({ isGroup: true, groupId: '789', tag: '生气' }).ok, true);
    // 私聊不套群禁
    assert.equal(gate.check({ isGroup: false, tag: '生气' }).ok, true);
  } finally {
    cleanup();
  }
});

test('按群禁标签：群 id 非法或空标签会被归一化掉，不会崩', () => {
  const p = normalizePolicy({ groupMutedTags: { 'ok-group_1': '生气,嫌弃', 'bad id!!': ['开心'], '': ['x'], 'empty': [] } });
  assert.deepEqual(p.groupMutedTags['ok-group_1'], ['生气', '嫌弃']);
  assert.equal(p.groupMutedTags['bad id!!'], undefined);
  assert.equal(p.groupMutedTags[''], undefined);
  assert.equal(p.groupMutedTags['empty'], undefined);
});

test('总开关关掉 = 完全不限流（老行为）', () => {
  const { gate, cleanup } = makeGate({
    config: makeConfig({ sticker: { policy: { enabled: false, cooldownSec: 3600, maxPerHour: 1, mutedTags: ['开心'] } } }),
  });
  try {
    gate.note({ tag: '开心' });
    assert.equal(gate.check({ tag: '开心' }).ok, true);
    assert.equal(gate.check({ isGroup: true }).ok, true);
  } finally {
    cleanup();
  }
});

test('拦下来时记下原因，summary 里能读到；发出去后清掉', () => {
  const { gate, cleanup } = makeGate({ config: makeConfig({ sticker: { policy: { cooldownSec: 60 } } }) });
  try {
    gate.note({ tag: '开心', file: '开心_01.png' });
    gate.check({});
    const s = gate.summary();
    assert.ok(s.blocked, '应该有被拦下的记录');
    assert.equal(s.blocked.code, 'cooldown');
    assert.equal(s.counts.hour, 1);
    assert.equal(s.counts.day, 1);
    assert.equal(s.lastFile, '开心_01.png');
    assert.equal(s.chance.percent, 0, 'makeConfig 把 chance 设成 0 了');
  } finally {
    cleanup();
  }
});

test('发送记录会落盘，重启后配额还算数（防止一重启就刷屏）', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'sticker-state.json');
  const cfg = makeConfig({ sticker: { policy: { cooldownSec: 0, maxPerHour: 1 } } });
  try {
    const first = new StickerGate({ config: cfg, file, now: () => 1_700_000_000_000 });
    first.note({ tag: '开心', file: '开心_01.png' });
    assert.equal(first.check({}).code, 'hour_quota');

    const second = new StickerGate({ config: cfg, file, now: () => 1_700_000_000_000 + 1000 });
    assert.equal(second.check({}).code, 'hour_quota', '新进程也要读到上一张的记录');
    const reset = second.resetCounters();
    assert.equal(reset.counts.hour, 0);
    assert.equal(second.check({}).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('「还要等几秒」是人话，不是一串毫秒', () => {
  assert.equal(humanDuration(8_000), '8 秒');
  assert.equal(humanDuration(90_000), '2 分钟');
  assert.equal(humanDuration(3_700_000), '1 小时 2 分钟');
});

/* ---------------- 接进 planAttachments ---------------- */

test('闸门拦住时不发附件，但会把原因写进 notes（控制台要显示）', () => {
  const cfg = makeConfig({ sticker: { chance: 0 } });
  const lib = new stickers.StickerLibrary({ dir: stickers.libraryDir(cfg) });
  const { gate, cleanup } = makeGate({ config: makeConfig({ sticker: { policy: { mutedTags: ['开心'] } } }) });
  try {
    const notes = [];
    const plan = stickers.planAttachments({
      marks: [{ type: 'sticker', value: '开心' }],
      library: lib,
      config: cfg,
      rng: () => 0,
      gate,
      notes,
    });
    assert.equal(plan.length, 0, '被静音的标签不该发出去');
    assert.equal(notes.length, 1);
    assert.match(notes[0], /没发/);
    assert.match(notes[0], /静音/);
  } finally {
    cleanup();
  }
});

test('发出去之后闸门自己记账，第二条立刻被冷却拦住', () => {
  const cfg = makeConfig({ sticker: { chance: 0, policy: { cooldownSec: 120 } } });
  const lib = new stickers.StickerLibrary({ dir: stickers.libraryDir(cfg) });
  const { gate, cleanup } = makeGate({ config: cfg });
  try {
    const first = stickers.planAttachments({
      marks: [{ type: 'sticker', value: '开心' }], library: lib, config: cfg, rng: () => 0, gate,
    });
    assert.equal(first.length, 1, '第一条应该发出去');
    assert.equal(gate.summary().counts.day, 1, '发出去了要记一笔');
    const notes = [];
    const second = stickers.planAttachments({
      marks: [{ type: 'sticker', value: '开心' }], library: lib, config: cfg, rng: () => 0, gate, notes,
    });
    assert.equal(second.length, 0, '第二条被冷却拦下');
    assert.match(notes.join(''), /刚发过一张/);
  } finally {
    cleanup();
  }
});

test('没有闸门时行为和以前一样（不传 gate 就不限流）', () => {
  const cfg = makeConfig({ sticker: { chance: 0 } });
  const lib = new stickers.StickerLibrary({ dir: stickers.libraryDir(cfg) });
  for (let i = 0; i < 3; i += 1) {
    const plan = stickers.planAttachments({
      marks: [{ type: 'sticker', value: '开心' }], library: lib, config: cfg, rng: () => 0,
    });
    assert.equal(plan.length, 1);
  }
});

/* ---------------- 图片尺寸 / 批量 ---------------- */

test('图片尺寸按文件头读，读不出来也不报错', () => {
  assert.deepEqual(imageSize(PNG), { width: 1, height: 1 });
  assert.deepEqual(imageSize(GIF), { width: 1, height: 1 });
  assert.equal(imageSize(Buffer.from('not an image')), null);
  assert.equal(imageSize(Buffer.alloc(0)), null);
});

test('list() 带上宽高，控制台能显示「240×240」', () => {
  const store = new StickerStore({ dir: tmpDir() });
  store.add({ name: '开心_01.png', buffer: PNG, tags: '开心' });
  const item = store.list().items.find((i) => i.name === '开心_01.png');
  assert.equal(item.width, 1);
  assert.equal(item.height, 1);
  assert.equal(item.ext, '.png');
  // 不读尺寸的快速模式也要能用
  const fast = store.list({ withSize: false });
  assert.equal(fast.items[0].width, null);
});

test('批量：加标签 / 删标签 / 改成这些 / 一起删，一张失败不影响其它张', () => {
  const store = new StickerStore({ dir: tmpDir() });
  store.add({ name: '开心_01.png', buffer: PNG, tags: '开心' });
  store.add({ name: '开心_02.png', buffer: PNG, tags: '开心,得意' });

  let out = store.batch({ names: ['开心_01.png', '开心_02.png'], action: 'addTags', tags: '测试' });
  assert.equal(out.done.length, 2);
  assert.deepEqual(store.list().items.find((i) => i.name === '开心_01.png').tags, ['开心', '测试']);

  out = store.batch({ names: ['开心_01.png'], action: 'removeTags', tags: '测试' });
  assert.deepEqual(out.done[0].tags, ['开心']);

  out = store.batch({ names: ['开心_02.png'], action: 'setTags', tags: '无语,嫌弃' });
  assert.deepEqual(out.done[0].tags, ['无语', '嫌弃']);

  // 混进一张不存在的：能改的照改，失败的单独报
  out = store.batch({ names: ['开心_01.png', '没有这张.png'], action: 'addTags', tags: '再来' });
  assert.equal(out.done.length, 1);
  assert.equal(out.failed.length, 1);
  assert.match(out.failed[0].error, /不存在/);

  out = store.batch({ names: ['开心_01.png', '开心_02.png'], action: 'delete' });
  assert.equal(out.removed.length, 2);
  assert.equal(store.list().items.length, 0);
});

test('批量改标签必须给标签，批量删必须给名字', () => {
  const store = new StickerStore({ dir: tmpDir() });
  store.add({ name: '开心_01.png', buffer: PNG, tags: '开心' });
  assert.throws(() => store.batch({ names: ['开心_01.png'], action: 'addTags', tags: '' }), /要先填标签/);
  assert.throws(() => store.batch({ names: [], action: 'delete' }), /没有选中/);
  assert.throws(() => store.batch({ names: ['开心_01.png'], action: '乱来', tags: 'x' }), /不支持/);
});

/* ---------------- HTTP ---------------- */

test('HTTP：概览接口给出统计 / 策略 / 标签张数，策略能存能读', async () => {
  const stickerDir = tmpDir('whale-ov-stickers-');
  const root = tmpDir('whale-ov-root-');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    server: { port: 0, openBrowser: false },
    sticker: { dir: stickerDir },
    persona: { master: { names: ['Master'], wxids: ['wxid_test_master'] } },
    admin: { spell: 'test-spell', minutes: 30 },
  }));
  const app = await startServer({ root, env: {}, port: 0, openBrowser: false });
  try {
    const add = (name, tags) => fetch(app.url + '/api/stickers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, data: PNG.toString('base64'), tags }),
    });
    assert.equal((await add('开心_01.png', '开心')).status, 200);
    assert.equal((await add('生气_01.png', '生气')).status, 200);

    const ov = await (await fetch(app.url + '/api/stickers/overview')).json();
    assert.equal(ov.ok, true);
    assert.equal(ov.stats.total, 2);
    assert.equal(ov.stats.tags, 2);
    assert.ok(ov.items.every((i) => i.width === 1 && i.height === 1), '概览里要带宽高');
    const happy = ov.tagCounts.find((t) => t.tag === '开心');
    assert.equal(happy.count, 1);
    assert.ok(ov.policy, '要带发送管理的状态');
    assert.equal(ov.policy.policy.cooldownSec, 15, '默认冷却 15 秒');

    const saved = await (await fetch(app.url + '/api/stickers/policy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ policy: { cooldownSec: 0, maxPerDay: 3, mutedTags: ['生气'], quietHours: ['23:30-08:00'] } }),
    })).json();
    assert.equal(saved.ok, true, saved.error || '');
    assert.equal(saved.policy.policy.maxPerDay, 3);
    assert.deepEqual(saved.policy.policy.mutedTags, ['生气']);

    // 写回 config.json 了，重启也还在
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    assert.equal(cfg.sticker.policy.maxPerDay, 3);
    assert.deepEqual(cfg.sticker.policy.quietHours, ['23:30-08:00']);

    const reset = await (await fetch(app.url + '/api/stickers/policy/reset', { method: 'POST' })).json();
    assert.equal(reset.ok, true);
    assert.equal(reset.policy.counts.day, 0);

    const batch = await (await fetch(app.url + '/api/stickers/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ names: ['开心_01.png', '生气_01.png'], action: 'addTags', tags: '批量' }),
    })).json();
    assert.equal(batch.ok, true);
    assert.equal(batch.done.length, 2);
    assert.ok(batch.library.items.every((i) => i.tags.includes('批量')));
  } finally {
    await app.close();
  }
});

test('HTTP：策略填错（时段乱写）也不会 500，只是按没写处理', async () => {
  const stickerDir = tmpDir('whale-ov2-stickers-');
  const root = tmpDir('whale-ov2-root-');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    server: { port: 0, openBrowser: false },
    sticker: { dir: stickerDir },
  }));
  const app = await startServer({ root, env: {}, port: 0, openBrowser: false });
  try {
    const r = await fetch(app.url + '/api/stickers/policy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ policy: { quietHours: ['不是时段', '25:00-26:00'], cooldownSec: 'abc' } }),
    });
    assert.equal(r.status, 200);
    const d = await r.json();
    assert.equal(d.ok, true);
    assert.deepEqual(d.policy.policy.quietHours, [], '写错就丢掉，别拦住保存');
    assert.equal(d.policy.policy.cooldownSec, 15, '非数字回默认');
  } finally {
    await app.close();
  }
});

test('控制台页面里该有的东西都在（中文标签 / 发送管理 / 批量 / 拖拽）', () => {
  const root = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'web', 'stickers.html'), 'utf8');
  for (const needle of ['发送管理', '静音标签', '免打扰时段', '自动补表情概率', '批量', '拖拽', '已静音', '替换']) {
    assert.ok(html.includes(needle), '表情包控制台缺少「' + needle + '」');
  }
  assert.match(html, /\/api\/stickers\/overview/);
  assert.match(html, /\/api\/stickers\/policy/);
  assert.match(html, /\/api\/stickers\/batch/);

  const debug = fs.readFileSync(path.join(root, 'web', 'debug.html'), 'utf8');
  for (const needle of ['全部设置', '提示词预览', '会话与记忆', '发送管理', '静音标签']) {
    assert.ok(debug.includes(needle), '控制台缺少「' + needle + '」');
  }
  // 每个 config 字段都得有中文名，不能再出现一堆英文 key 当标题
  const missing = [];
  // 键里可能有中文（tts.styles.撒娇.pitch），所以不能只匹配 [a-zA-Z]
  const meta = new Set([...debug.matchAll(/^\s*'([^'\n]+)':\s*\[/gm)].map((m) => m[1]));
  // 「各关系回升速率」是自绘表格（一行一个关系，列头写死中文），不走 META：
  // 这些子键只要表格里四项都在、且覆盖到每个关系，就算有中文名
  const tableFields = new Set([...debug.matchAll(/data-path="profile\.recovery\.rules\.[^"]+\.([a-zA-Z]+)"/g)].map((m) => m[1]));
  const isRecoveryRule = (p) => {
    const parts = p.split('.');
    return parts.length === 5 && parts[0] === 'profile' && parts[1] === 'recovery' &&
      parts[2] === 'rules' && tableFields.has(parts[4]);
  };
  const walk = (obj, prefix) => {
    for (const [k, v] of Object.entries(obj)) {
      if (k.startsWith('_')) continue;
      const p = prefix ? prefix + '.' + k : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, p);
      else if (p !== 'provider' && !meta.has(p) && !isRecoveryRule(p)) missing.push(p);
    }
  };
  walk(DEFAULT_CONFIG, '');
  assert.deepEqual(missing, [], '这些设置项还没有中文说明：' + missing.join(', '));
  // 回升速率表：好感/信任 × 每小时/上限，四项缺一不可（少一项界面上就少一个输入框）
  assert.deepEqual([...tableFields].sort(),
    ['affinityCap', 'affinityPerHour', 'trustCap', 'trustPerHour'],
    '恢复规则表少了列：' + [...tableFields].join(', '));
});
