'use strict';
/**
 * 作息（m02971）：她按身份 / 职业 / 年龄过一天，知道自己此刻在干嘛、明天几点上课。
 *
 * 以前的 activityFor 是从 14 条居家小事里按小时随机挑，学生、上班族、自由职业全一个样，
 * 也没有「明天」这个概念。这个文件测的是新加的作息表、提示词块和生活闸门。
 */

const test = require('node:test');
const assert = require('node:assert');

const routine = require('../src/routine');
const persona = require('../src/persona');
const { DEFAULT_CONFIG } = require('../src/config');

const studentCfg = () => ({
  persona: {
    name: '鲸鲸', age: 18, job: '学生',
    schedule: { kind: '', enabled: true, busyReply: 'master', busyNote: true, blocks: [] },
  },
});
const workerCfg = () => ({
  persona: { name: '鲸鲸', age: 26, job: '程序员', schedule: { enabled: true } },
});
const freeCfg = () => ({
  persona: { name: '鲸鲸', age: 18, job: '自由职业', schedule: { enabled: true } },
});

/** 用本地时间造日期，避免 toISOString 的时区坑 */
const at = (y, m, d, h, mi = 0) => new Date(y, m - 1, d, h, mi, 0);

/* ---------------- 认出身份 ---------------- */

test('作息：按职业认出学生 / 上班族 / 自由职业', () => {
  assert.equal(routine.kindOf({ persona: { job: '学生' } }), 'student');
  assert.equal(routine.kindOf({ persona: { job: '高二' } }), 'student');
  assert.equal(routine.kindOf({ persona: { job: '大学生' } }), 'student');
  assert.equal(routine.kindOf({ persona: { job: '程序员' } }), 'work');
  assert.equal(routine.kindOf({ persona: { job: '老师' } }), 'work');
  assert.equal(routine.kindOf({ persona: { job: '自由职业' } }), 'freelance');
  // 没写职业但年纪在学生段 → 按学生走，比「一天到晚在家」更像真的
  assert.equal(routine.kindOf({ persona: { age: 17, job: '' } }), 'student');
  // 显式指定优先于自动判断
  assert.equal(routine.kindOf({ persona: { job: '程序员', schedule: { kind: 'student' } } }), 'student');
});

test('作息：标签写成人话', () => {
  assert.equal(routine.kindLabel('student'), '学生');
  assert.equal(routine.kindLabel('work'), '上班族');
  assert.equal(routine.kindLabel('freelance'), '自由职业');
});

/* ---------------- 一天的样子 ---------------- */

test('作息：学生工作日早上八点在上课，不是「刚洗完澡」', () => {
  const st = routine.stateAt(studentCfg(), at(2026, 11, 16, 8, 30)); // 周一
  assert.equal(st.kind, 'student');
  assert.equal(st.weekend, false);
  assert.ok(st.busy, '上课时间应该是忙的');
  assert.match(st.activity, /上课/);
  // 老实现这里会挑到随机的居家小事，绝不会说「在上课」
  const old = persona.activityFor(at(2026, 11, 16, 8, 30));
  assert.doesNotMatch(old, /上课/);
});

test('作息：学生周末十点还在睡赖床，不用上课', () => {
  const st = routine.stateAt(studentCfg(), at(2026, 11, 21, 10, 0)); // 周六
  assert.equal(st.weekend, true);
  assert.match(st.activity, /睡|赖床/);
});

test('作息：上班族工作日十点在上班，晚上十一点在睡觉', () => {
  assert.match(routine.stateAt(workerCfg(), at(2026, 11, 16, 10, 0)).activity, /上班/);
  const late = routine.stateAt(workerCfg(), at(2026, 11, 16, 23, 30));
  assert.equal(late.asleep, true);
  assert.match(late.activity, /睡觉/);
});

test('作息：自由职业凌晨还没睡，跟学生 / 上班族不一样', () => {
  // 学生 23:40 就睡了；自由职业到 01:00 才睡，所以拿 00:30 比
  const s = routine.stateAt(studentCfg(), at(2026, 11, 17, 0, 30));
  assert.equal(s.asleep, true, '学生这个点该睡了');
  const f = routine.stateAt(freeCfg(), at(2026, 11, 17, 0, 30));
  assert.equal(f.asleep, false, '自由职业这个点还醒着');
  const f2 = routine.stateAt(freeCfg(), at(2026, 11, 17, 2, 0));
  assert.equal(f2.asleep, true, '熬到两点也该睡了');
});

test('作息：每个时刻都有答案，一天 24 小时不断档', () => {
  const cfg = studentCfg();
  for (let h = 0; h < 24; h++) {
    for (const mi of [0, 30]) {
      const st = routine.stateAt(cfg, at(2026, 11, 16, h, mi));
      assert.ok(st.activity, `${h}:${mi} 没有活动`);
      assert.ok(st.block, `${h}:${mi} 不在任何时段里`);
    }
  }
});

/* ---------------- 明天 ---------------- */

test('作息：说得出明天几点上课（这是这条需求的核心）', () => {
  const block = routine.promptBlock(studentCfg(), at(2026, 11, 16, 20, 0));
  assert.match(block, /【作息】/);
  assert.match(block, /明天（周二）：/);
  assert.match(block, /08:00–11:50 在上课/, '明天要给出具体的上课时间');
  assert.match(block, /几点上课/);
});

test('作息：明天是周末就说周末的安排，别照搬上课时间', () => {
  const friday = at(2026, 11, 20, 20, 0); // 周五晚上，明天是周六
  const block = routine.promptBlock(studentCfg(), friday);
  assert.match(block, /明天（周六）/);
  assert.doesNotMatch(block, /明天（周六）：.*08:00–11:50 在上课/, '周六不该有早八');
});

test('作息：周一早上也说得清今天几点下课', () => {
  const block = routine.promptBlock(studentCfg(), at(2026, 11, 16, 9, 0));
  assert.match(block, /你此刻：在上课/);
  assert.match(block, /11:50 之后才真正闲下来/, '要告诉她下一个空闲点');
});

test('作息：睡觉时段换成「被吵醒」的说法，不说「手上正忙着」', () => {
  const block = routine.promptBlock(studentCfg(), at(2026, 11, 16, 2, 0));
  assert.match(block, /被消息吵醒了/);
  assert.doesNotMatch(block, /手上正忙着/);
});

test('作息：关掉开关就一个字都不加（老行为原样保留）', () => {
  const cfg = studentCfg();
  cfg.persona.schedule.enabled = false;
  assert.equal(routine.promptBlock(cfg, at(2026, 11, 16, 9, 0)), '');
  // 返回 false 表示「不干预」，decide 该照常回
  assert.equal(routine.gate(cfg, at(2026, 11, 16, 9, 0), { isMaster: false }).block, false);
});

/* ---------------- 生活闸门 ---------------- */

test('作息：上课时间只有主人能立刻得到回应', () => {
  const cfg = studentCfg();
  const busy = at(2026, 11, 16, 9, 0);
  assert.deepEqual(
    pick(routine.gate(cfg, busy, { isMaster: false, isGroup: false })),
    { busy: true, allowOnlyMaster: true, block: false, asleep: false }
  );
  assert.equal(routine.gate(cfg, busy, { isMaster: true }).allowOnlyMaster, false, '主人不该被拦');
  assert.equal(routine.gate(cfg, busy, { isMaster: true }).block, false);
});

test('作息：下课以后谁都能正常聊', () => {
  const g = routine.gate(studentCfg(), at(2026, 11, 16, 12, 10), { isMaster: false });
  assert.equal(g.busy, false);
  assert.equal(g.allowOnlyMaster, false);
  assert.equal(g.block, false);
});

test('作息：睡觉只压群聊，私聊被吵醒也会回', () => {
  const cfg = studentCfg();
  const night = at(2026, 11, 16, 2, 0);
  assert.equal(routine.gate(cfg, night, { isGroup: true }).block, true, '半夜不该在群里搭话');
  assert.equal(routine.gate(cfg, night, { isGroup: false }).block, false, '私聊还是要回的');
  assert.equal(routine.gate(cfg, night, { isGroup: false }).asleep, true);
});

test('作息：busyReply=all 时上课也照常回，none 时连主人也等', () => {
  const all = studentCfg();
  all.persona.schedule.busyReply = 'all';
  const ga = routine.gate(all, at(2026, 11, 16, 9, 0), { isMaster: false });
  assert.equal(ga.block, false);
  assert.equal(ga.allowOnlyMaster, false, '谁都能得到回应');

  const none = studentCfg();
  none.persona.schedule.busyReply = 'none';
  const gn = routine.gate(none, at(2026, 11, 16, 9, 0), { isMaster: true });
  assert.equal(gn.block, true, '连主人也等闲下来');
  assert.equal(gn.allowOnlyMaster, false);
});

/* ---------------- 自定义排班 ---------------- */

test('作息：kind=custom 按 blocks 排，days 只在那几天生效', () => {
  const cfg = {
    persona: {
      age: 20, job: '自由职业',
      schedule: {
        kind: 'custom',
        blocks: [
          { from: '22:00', to: '02:00', text: '在直播', busy: true },
          { from: '09:00', to: '10:00', text: '在晨跑', days: [] },
        ],
      },
    },
  };
  assert.match(routine.stateAt(cfg, at(2026, 11, 16, 23, 0)).activity, /直播/);
  assert.equal(routine.stateAt(cfg, at(2026, 11, 16, 23, 0)).busy, true);
  // 跨零点的时段，凌晨 1 点还在直播
  assert.match(routine.stateAt(cfg, at(2026, 11, 17, 1, 0)).activity, /直播/);
  // 没写 days = 每天都有
  assert.match(routine.stateAt(cfg, at(2026, 11, 17, 9, 30)).activity, /晨跑/);
});

test('作息：custom 写了 days 就只在那几天', () => {
  const cfg = {
    persona: {
      schedule: {
        kind: 'custom',
        blocks: [
          { from: '08:00', to: '12:00', text: '只有周三的课', busy: true, days: [3] },
        ],
      },
    },
  };
  // 2026-11-18 是周三
  assert.match(routine.stateAt(cfg, at(2026, 11, 18, 9, 0)).activity, /周三的课/);
  // 周二同一时间不该命中那一块
  assert.doesNotMatch(routine.stateAt(cfg, at(2026, 11, 17, 9, 0)).activity, /周三的课/);
});

/* ---------------- 接进 persona ---------------- */

test('作息：系统提示词里带上了【作息】块', () => {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.persona.job = '学生';
  cfg.persona.age = 18;
  cfg.persona.schedule = { kind: '', enabled: true, busyReply: 'master', busyNote: true, blocks: [] };
  const system = persona.buildSystem({
    config: cfg,
    msg: { text: '你明天几点上课', senderName: '<已脱敏-姓名>', chatType: 'private' },
    now: at(2026, 11, 16, 9, 0),
  });
  assert.match(system, /【作息】/);
  assert.match(system, /明天（周二）/);
  assert.match(system, /现在在上课\/上班，不是随时都能回/);
});

test('作息：activityFor 不传 config 时还是老行为（老调用方不能炸）', () => {
  const legacy = persona.activityFor(at(2026, 11, 16, 8, 30));
  assert.ok(legacy && typeof legacy === 'string');
  const withCfg = persona.activityFor(at(2026, 11, 16, 8, 30), studentCfg());
  assert.match(withCfg, /上课/);
});

test('作息：persona 模块把 routine 也导出了，控制台/调试能直接用', () => {
  assert.ok(persona.routine);
  assert.equal(typeof persona.routine.stateAt, 'function');
});

/* ---------------- 配置默认值 ---------------- */

test('作息：默认配置里就有 schedule 段，且默认只有主人能打扰', () => {
  const sched = DEFAULT_CONFIG.persona.schedule;
  assert.ok(sched, 'DEFAULT_CONFIG 里要有 persona.schedule');
  assert.equal(sched.enabled, true);
  assert.equal(sched.busyReply, 'master');
  assert.equal(sched.busyNote, true);
  assert.deepEqual(sched.blocks, []);
  assert.equal(sched.kind, '');
});

test('作息：「睡到自然醒」是赖床不是睡觉，不能当成在睡', () => {
  // 周六 09:50 她在赖床（09:30–10:10），这时候私聊和群聊都该能聊
  const dt = at(2026, 11, 21, 9, 50);
  const st = routine.stateAt(studentCfg(), dt);
  assert.match(st.activity, /睡到自然醒/);
  assert.equal(st.asleep, false, '赖床不等于睡着');
  assert.equal(routine.gate(studentCfg(), dt, { isGroup: true }).block, false);
});

test('作息：生成式 life.json 把「睡到自然醒」错标 sleep:true 也不能吞掉群 @', () => {
  // 真实事故（2026-11-28 周六 09:30）：data/life.json 周末 00:00–10:00
  // 写成 { text: '睡到自然醒', sleep: true, hard: true }，群里 @ 全被 gate.block 吞掉，
  // 大家喊「活了吗 / 好像有点死了」。「睡到自然醒」是醒着赖床，不是熟睡。
  const cfg = {
    persona: {
      name: '鲸鲸', age: 18, job: '自由职业',
      schedule: {
        kind: 'custom', enabled: true, busyReply: 'master', busyNote: true,
        blocks: [
          { from: '00:00', to: '10:00', text: '睡到自然醒', busy: false, hard: true, sleep: true, days: [6, 7] },
          { from: '10:00', to: '23:59', text: '醒着干活', busy: false, hard: false, sleep: false, days: [6, 7] },
        ],
      },
    },
  };
  const dt = at(2026, 11, 28, 9, 30); // 周六上午
  const st = routine.stateAt(cfg, dt);
  assert.equal(st.asleep, false, '睡到自然醒即使被错标 sleep:true 也不能算睡着');
  const g = routine.gate(cfg, dt, { isGroup: true });
  assert.equal(g.block, false, '群里 @ 不能被作息闸门吞掉');
});

test('作息：真·熟睡（sleep:true + 熟睡文案）仍然拦群聊', () => {
  const cfg = {
    persona: {
      name: '鲸鲸', age: 18, job: '自由职业',
      schedule: {
        kind: 'custom', enabled: true, busyReply: 'master',
        blocks: [
          { from: '00:00', to: '09:00', text: '裹着被子熟睡', busy: false, hard: true, sleep: true, days: [6, 7] },
          { from: '09:00', to: '23:59', text: '醒着', busy: false, hard: false, sleep: false, days: [6, 7] },
        ],
      },
    },
  };
  const dt = at(2026, 11, 28, 3, 0); // 周六凌晨
  assert.equal(routine.stateAt(cfg, dt).asleep, true);
  assert.equal(routine.gate(cfg, dt, { isGroup: true }).block, true, '真睡觉时段群聊还是不搭话');
});

test('作息：睡觉时段靠显式标记，不靠文案里有没有「睡」字', () => {
  // 关键字面量检查：每个睡觉块都显式带了 sleep: true
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'src', 'routine.js'), 'utf8'
  );
  const sleepLines = src.split('\n').filter((l) => /'在睡觉'|'在熬夜之后的深睡'/.test(l) && l.includes('block('));
  assert.ok(sleepLines.length >= 6, '六个作息表里都该有睡觉块');
  for (const line of sleepLines) {
    assert.match(line, /\{ sleep: true, hard: true \}/, '睡觉块要写成 { sleep: true, hard: true }：' + line.trim());
  }
});

test('作息：自定义排班里 text 写「在睡觉」也能被认出来', () => {
  const cfg = {
    persona: {
      schedule: { kind: 'custom', blocks: [{ from: '23:00', to: '07:00', text: '在睡觉', busy: true }] },
    },
  };
  assert.equal(routine.stateAt(cfg, at(2026, 11, 16, 2, 0)).asleep, true);
});

function pick(g) {
  return { busy: g.busy, allowOnlyMaster: g.allowOnlyMaster, block: g.block, asleep: g.asleep };
}

test('作息：上课被主人找时的口径是「在上课呢，快说」，不是长篇大论', () => {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.persona.job = '学生';
  cfg.persona.age = 18;
  cfg.persona.schedule = { kind: '', enabled: true, busyReply: 'master', busyNote: true, blocks: [] };
  const block = routine.promptBlock(cfg, at(2026, 11, 16, 9, 0));   // 周一上午在上课
  assert.match(block, /在上课呢，快说/, '要给出具体说法，不能只说「回一句」');
  assert.match(block, /别人这会儿找你/, '不是主人的消息要能放着，等下课后再说');
  assert.match(block, /消息不会丢/, '要说明消息还在，不会因为不回就漏掉');
});

test('作息：明天几点上课能直接答出来（时间段和今天不一样也要说清）', () => {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.persona.job = '学生';
  cfg.persona.age = 18;
  cfg.persona.schedule = { kind: '', enabled: true, busyReply: 'master', busyNote: true, blocks: [] };
  // 周日问：今天休息、明天周一要上课
  const block = routine.promptBlock(cfg, at(2026, 11, 15, 20, 0));
  assert.match(block, /明天（周一）/);
  assert.match(block, /08:00–11:50\s*在上课/, '明天的上课时间段要写出来，模型才不用现编');
});

test('作息：睡觉段不跟后面的空闲段并成一条（起床时间不能说错）', () => {
  // 3.25.0 实测到：「她的一天」排出来 08:50 起，提示词却写成
  // 「00:00–09:50 裹着被子睡觉…洗漱泡燕麦拿铁」—— summarize 把 hard 的睡觉段
  // 和后面不忙的段合了，等于把起床时间往后推了一小时。
  const cfg = {
    persona: {
      age: 18, job: '自由职业',
      schedule: {
        kind: 'custom',
        blocks: [
          { from: '00:00', to: '08:50', text: '裹着被子睡觉', sleep: true, hard: true },
          { from: '08:50', to: '09:50', text: '赖床刷手机，洗漱泡燕麦拿铁' },
          { from: '09:50', to: '12:00', text: '在窗边画稿', busy: true },
        ],
      },
    },
  };
  const block = routine.promptBlock(cfg, at(2026, 11, 19, 8, 13));
  assert.match(block, /00:00–08:50 裹着被子睡觉/, '睡觉段要单独一条，给对真实起床时间');
  assert.doesNotMatch(block, /00:00–09:50/, '不能把赖床洗漱并进睡觉段');
  assert.match(block, /08:50–09:50 赖床刷手机/);
});
