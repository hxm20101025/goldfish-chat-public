'use strict';

/**
 * 「她的一天」：按年龄 / 职业 / 身份让模型排一份作息 + 空闲 + 心情。
 *
 * 这里只测纯函数（src/life.js）和它跟 routine 的接缝：
 * 模型输出怎么收拾成「连续覆盖 24 小时」、怎么装进 schedule、心情怎么取。
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const life = require('../src/life');
const routine = require('../src/routine');

const PLAN_JSON = JSON.stringify({
  identity: '18 岁高三学生，走读，住家里',
  narrative: '六点四十被闹钟拽起来，路上啃个包子，早读背单词，晚上回家写完卷子才敢碰手机。',
  weekday: [
    { from: '06:40', to: '07:10', text: '起床洗漱，套校服' },
    { from: '07:10', to: '07:40', text: '路上啃包子' },
    { from: '07:40', to: '12:00', text: '在教室上课', busy: true, hard: true },
    { from: '12:00', to: '13:00', text: '食堂吃饭' },
    { from: '13:00', to: '17:30', text: '下午的课', busy: true, hard: true },
    { from: '17:30', to: '19:00', text: '回家吃饭' },
    { from: '19:00', to: '22:30', text: '写卷子', busy: true },
    { from: '22:30', to: '23:40', text: '躺床上刷手机' },
    { from: '23:40', to: '06:40', text: '在睡觉', sleep: true },
  ],
  weekend: [
    { from: '00:00', to: '09:30', text: '在睡觉', sleep: true },
    { from: '09:30', to: '12:00', text: '补觉起来洗衣服' },
    { from: '12:00', to: '18:00', text: '在房间听歌发呆' },
    { from: '18:00', to: '23:59', text: '刷题到困' },
  ],
  idle: ['翻错题本', '趴在窗台看楼下的猫'],
  moods: [
    { from: '00:00', to: '07:00', name: '还没醒', hint: '迷迷糊糊，话很短' },
    { from: '07:00', to: '18:00', name: '绷着', hint: '在学校，回得少' },
    { from: '18:00', to: '23:59', name: '松下来了', hint: '愿意多聊两句' },
  ],
});

test('parse：合法输出能读成一份完整的一天', () => {
  const plan = life.parse(PLAN_JSON);
  assert.ok(plan);
  assert.match(plan.identity, /高三/);
  assert.match(plan.narrative, /闹钟/);
  // 跨零点的「23:40~06:40 在睡觉」会被拆成两段 → 9 段变 10 段
  assert.equal(plan.weekday.length, 10);
  assert.equal(plan.weekday[0].from, 0);
  assert.equal(plan.weekday[0].text, '在睡觉');
  assert.equal(plan.weekend.length, 4);
  assert.deepEqual(plan.idle, ['翻错题本', '趴在窗台看楼下的猫']);
  assert.equal(plan.moods.length, 3);
});

test('parse：模型给的时段有缝、有重叠、还从半路开始 → 自动补齐成 00:00~23:59', () => {
  const raw = JSON.stringify({
    narrative: '随便过一天',
    weekday: [
      { from: '07:00', to: '08:00', text: '起床' },
      { from: '07:30', to: '09:00', text: '重叠的那段' },
      { from: '23:00', to: '23:59', text: '睡觉', sleep: true },
    ],
    weekend: [],
    idle: [],
    moods: [],
  });
  const plan = life.parse(raw);
  assert.ok(plan);
  assert.equal(plan.weekday[0].from, 0, '第一段必须从 00:00 开始');
  assert.equal(plan.weekday[plan.weekday.length - 1].to, 1439, '最后一段必须到 23:59');
  // 连续不重叠
  for (let i = 1; i < plan.weekday.length; i += 1) {
    assert.equal(plan.weekday[i].from, plan.weekday[i - 1].to, '中间不能有空档或重叠');
  }
  // 周末没给 → 用工作日的
  assert.ok(plan.weekend.length >= 2);
});

test('parse：没有睡觉时段 / 没有陈述 / 不是 JSON → 一律判废（别拿糊出来的作息上线）', () => {
  assert.equal(life.parse('今天天气不错'), null);
  assert.equal(life.parse(''), null);
  assert.equal(life.parse(JSON.stringify({ narrative: '有陈述但没睡觉', weekday: [{ from: '08:00', to: '20:00', text: '干活' }] })), null);
  assert.equal(life.parse(JSON.stringify({ weekday: [{ from: '00:00', to: '08:00', text: '睡觉', sleep: true }] })), null, '没有陈述也判废');
});

test('install：装成 schedule 的自定义 blocks（工作日 1-5 / 周末 6-7），routine 直接认', () => {
  const plan = life.parse(PLAN_JSON);
  const config = { persona: { name: '测试', age: 18, job: '高三学生', schedule: { enabled: true } } };
  assert.equal(life.install(config, plan), true);
  const sched = config.persona.schedule;
  assert.equal(sched.kind, 'custom');
  assert.ok(Array.isArray(sched.blocks) && sched.blocks.length >= 12);
  assert.deepEqual(sched.blocks.find((b) => b.text.includes('在教室上课')).days, [1, 2, 3, 4, 5]);
  assert.deepEqual(sched.blocks.find((b) => b.text.includes('补觉')).days, [6, 7]);
  assert.match(sched.life.narrative, /闹钟/);

  // 周一下午 14:00 → 下午的课；周六 10:00 → 补觉起来洗衣服
  const mon = routine.stateAt(config, new Date(2026, 10, 16, 14, 0, 0));
  assert.match(mon.activity, /下午的课/);
  assert.equal(mon.hard, true);
  const sat = routine.stateAt(config, new Date(2026, 10, 21, 10, 0, 0));
  assert.match(sat.activity, /补觉/);
});

test('moodAt：按生成的心情曲线取，没生成过返回 null（退回默认心情）', () => {
  const plan = life.parse(PLAN_JSON);
  const config = { persona: { schedule: {} } };
  assert.equal(life.moodAt(config, new Date(2026, 10, 16, 8, 0)), null);
  life.install(config, plan);
  assert.equal(life.moodAt(config, new Date(2026, 10, 16, 8, 0)).name, '绷着');
  assert.equal(life.moodAt(config, new Date(2026, 10, 16, 20, 0)).name, '松下来了');
  assert.equal(life.moodAt(config, new Date(2026, 10, 16, 3, 0)).name, '还没醒');
});

test('promptBlock：陈述、空闲、心情都进提示词；关掉 useLife 就不出现', () => {
  const plan = life.parse(PLAN_JSON);
  const config = { persona: { schedule: {} } };
  life.install(config, plan);
  const block = life.promptBlock(config, new Date(2026, 10, 16, 20, 0));
  assert.match(block, /六点四十被闹钟拽起来/);
  assert.match(block, /翻错题本/);
  assert.match(block, /松下来了/);
  assert.match(block, /18 岁高三学生/);

  config.persona.schedule.useLife = false;
  assert.equal(life.promptBlock(config, new Date(2026, 10, 16, 20, 0)), '');
});

test('buildPrompt：年龄 / 职业 / 性格 / 背景都要带上，并给出上次的版本', () => {
  const prev = life.parse(PLAN_JSON);
  const { system, user } = life.buildPrompt({
    name: '鲸鲸', age: 18, job: '高三学生', personality: '嘴硬心软', background: '在海边长大',
  }, { now: new Date(2026, 10, 16, 9, 0), prev });
  assert.match(system, /只输出一个 JSON/);
  assert.match(system, /连续覆盖/);
  assert.match(user, /高三学生/);
  assert.match(user, /嘴硬心软/);
  assert.match(user, /海边/);
  assert.match(user, /上次的一天/);
});

/* ---------------- 服务端接线 ---------------- */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('../server');

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-life-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ server: { port: 0, openBrowser: false } }));
  const app = await startServer({ root: dir, env: {}, port: 0, openBrowser: false });
  return { app, dir };
}

test('接口：没排过时 /api/life 返回空；演示模式下刷新会明确拒绝', async () => {
  const { app, dir } = await boot();
  try {
    const d = await (await fetch(app.url + '/api/life')).json();
    assert.equal(d.ok, true);
    assert.equal(d.plan, null);

    const r = await fetch(app.url + '/api/life/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draft: { age: 18, job: '高三学生' } }),
    });
    const out = await r.json();
    assert.equal(out.ok, false);
    assert.match(out.error, /演示模式|Key/, '演示模式要说清楚为什么排不了：' + JSON.stringify(out));
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('接口：data/life.json 存在时，启动就装进 schedule（不用点刷新）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-life2-'));
  const plan = life.parse(PLAN_JSON);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'life.json'), JSON.stringify(plan), 'utf8');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ server: { port: 0, openBrowser: false } }));
  const app = await startServer({ root: dir, env: {}, port: 0, openBrowser: false });
  try {
    const d = await (await fetch(app.url + '/api/life')).json();
    assert.ok(d.plan, '启动时要读到 life.json');
    assert.match(d.plan.narrative, /闹钟/);
    // personа 接口也要能报出「排过」
    const p = await (await fetch(app.url + '/api/persona')).json();
    assert.equal(p.life.hasPlan, true);
    // 真的装进了 schedule：周一 14:00 该是「下午的课」
    const sched = app.runtime.config.persona.schedule;
    assert.equal(sched.kind, 'custom');
    assert.ok(sched.blocks.some((b) => /下午的课/.test(b.text)));
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('被截断的 JSON 不采用（真模型被 token 硬顶时就是这样）', () => {
  // 3.25.0 实测：deepseek.maxTokens=320 把输出顶在 722 字，weekday 第 7 段断在半句，
  // JSON.parse 直接失败 —— 这时必须判废，而不是把半份作息装进 schedule。
  const cut = PLAN_JSON.slice(0, Math.floor(PLAN_JSON.length * 0.55));
  assert.equal(life.parse(cut), null);
});

test('重排接口绕开聊天的 token 硬顶，并且失败会重试一次', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const at = src.indexOf("pathname === '/api/life/refresh'");
  assert.ok(at > 0, '找不到重排接口');
  const section = src.slice(at, at + 2200);
  assert.match(section, /hardCap: true/, '整份 JSON 不能被聊天那条 maxTokens 顶住');
  assert.match(section, /for \(let attempt = 0; attempt < 2/, '解析失败要再问一次模型');
  assert.match(section, /解析不出可用作息/, '两次都失败要留下可查的日志');
});
