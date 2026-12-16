'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MemoryCurve,
  retentionAt,
  minutesForRetention,
  reviewIntervalMs,
  growStability,
  clarityLabel,
  MINUTE,
  DAY,
} = require('../src/ebbinghaus');

function tempCurve(config = {}, now = Date.now()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ebb-'));
  const file = path.join(dir, 'memory-curve.json');
  const curve = new MemoryCurve({ file, config, now: () => now });
  return { curve, file, dir, now };
}

test('保留率符合艾宾浩斯实验数据（S=1）', () => {
  // 原实验：20 分钟 58%、1 小时 44%、1 天 33%、6 天 25%、31 天 21%
  const cases = [
    [20, 0.58],
    [60, 0.44],
    [24 * 60, 0.33],
    [6 * 24 * 60, 0.25],
    [31 * 24 * 60, 0.21],
  ];
  for (const [minutes, expected] of cases) {
    const r = retentionAt(minutes * MINUTE, 1);
    assert.ok(Math.abs(r - expected) <= 0.05, `${minutes} 分钟：得到 ${r.toFixed(3)}，期望约 ${expected}`);
  }
});

test('保留率随时间单调下降，记忆强度越高掉得越慢', () => {
  let last = 1.1;
  for (const h of [0, 1, 6, 24, 72, 168, 720, 2160]) {
    const r = retentionAt(h * 60 * MINUTE, 1);
    assert.ok(r <= last, `${h} 小时不应比上一档更高`);
    last = r;
  }
  const weak = retentionAt(24 * 60 * MINUTE, 1);
  const strong = retentionAt(24 * 60 * MINUTE, 4);
  assert.ok(strong > weak, '记忆强度高，同一时间的保留率应更高');
});

test('反解公式：按目标保留率算出的时间，代回去就是目标值', () => {
  for (const target of [0.4, 0.6, 0.8]) {
    const minutes = minutesForRetention(target, 1);
    const back = retentionAt(minutes * MINUTE, 1);
    assert.ok(Math.abs(back - target) < 0.01, `target=${target} 反解回来是 ${back}`);
  }
  assert.ok(reviewIntervalMs(1, 0.6) >= 5 * MINUTE);
  assert.ok(reviewIntervalMs(5000, 0.6) <= 240 * DAY);
});

test('复习拉高强度：越接近忘记时复习，涨得越多', () => {
  const slow = growStability(1, 0.95);
  const fast = growStability(1, 0.2);
  assert.ok(fast > slow, '快忘的时候复习应该涨得更多');
  assert.ok(fast <= 4, '单次复习不会一下涨到天上');
});

// 2026-11-14 改：默认不再自动遗忘（autoForget=false）。
// 跌破遗忘线只打 forgetDueAt 记号，条目留着还能读到；要真忘得显式打开 autoForget。
test('记住 → 时间到了只标「想不起来」→ 不再自动删（autoForget 默认关）', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  const out = curve.remember({ text: '喜欢猫', uid: 'u1', name: '小海', key: 'web:u:1', at: now });
  assert.ok(out && !out.duplicate);
  assert.equal(curve.items.length, 1);
  assert.ok(curve.retentionOf(out.item, now) === 1);

  // 放 90 天不管：保留率跌破阈值，但 tick 现在只做记号
  const later = now + 90 * DAY;
  assert.ok(curve.retentionOf(out.item, later) < curve.cfg.forgetThreshold);
  const tick = curve.tick(later);
  assert.equal(tick.forgotten, 0, '默认不该自动归档');
  assert.equal(curve.items.length, 1, '记忆还留着，还能读到');
  assert.ok(curve.items[0].forgetDueAt > 0, '但要记下「该忘了」');
  assert.equal(curve.forgotten.length, 0);

  // 手动 restore 依然可用（条目没被挪走，等于把 forgetDueAt 记号清掉）
  const restored = curve.restore(out.item.id, { at: later });
  assert.ok(restored);
  assert.equal(curve.items.length, 1);
  assert.equal(curve.items[0].forgetDueAt, 0);
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('memoryCurve.autoForget=true 才恢复「真忘」的老行为', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({ autoForget: true }, now);
  const out = curve.remember({ text: '喜欢猫', uid: 'u1', name: '小海', at: now });
  const later = now + 90 * DAY;
  const tick = curve.tick(later);
  assert.equal(tick.forgotten, 1);
  assert.equal(curve.items.length, 0);
  assert.equal(curve.forgotten.length, 1);
  assert.ok(out.item.id);
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('同一条事实重复说只算一次复习，不会堆重复条目', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  const a = curve.remember({ text: '喜欢猫', uid: 'u1', at: now });
  const b = curve.remember({ text: '喜欢猫。', uid: 'u1', at: now + 60 * MINUTE });
  assert.equal(a.item.id, b.item.id);
  assert.equal(b.duplicate, true);
  assert.equal(curve.items.length, 1);
  assert.equal(curve.items[0].reps, 1);
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 2026-11-14 改：回忆不再自动「复习」（用户要求「不要自动复习」）。
// 只有显式 review() 才算复习；recall 只是把位置好的条目挑出来。
// 这条改成验证「默认不复习、但模糊标记照样给」。
test('回忆不会替她自动复习，但会给模糊标记', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  const fresh = curve.remember({ text: '住在海边', uid: 'u1', name: '小海', at: now - 5 * MINUTE });
  const old = curve.remember({ text: '讨厌香菜', uid: 'u1', name: '小海', at: now - 40 * DAY });
  curve.remember({ text: '别人的秘密', uid: 'u2', name: '路人', at: now - 40 * DAY });

  const out = curve.recall({ uid: 'u1', key: 'web:u:1', limit: 5, at: now });
  assert.equal(out.lines.length, 2);
  assert.ok(out.lines.some((l) => l.includes('住在海边')));
  assert.ok(out.lines.some((l) => l.includes('讨厌香菜')));
  assert.ok(out.lines.some((l) => /好像|模糊/.test(l)), '快忘的记忆应带模糊提示');
  assert.ok(!out.lines.some((l) => l.includes('别人的秘密')));
  assert.equal(out.reviewed, 0, '默认不复习');
  assert.equal(fresh.item.reps, 0);
  assert.equal(old.item.reps, 0, '快忘的也不该被偷偷复习');

  // 显式 review 才涨
  curve.review(old.item.id, { at: now });
  assert.equal(old.item.reps, 1);
  assert.equal(curve.items.length, 3);
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 2026-11-14：默认不自动遗忘，所以这条要显式打开 autoForget 才看得到 onForget 回调
test('遗忘会通知 onForget（用来同步删旧笔记）', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({ autoForget: true }, now);
  const removed = [];
  curve.onForget = (item) => removed.push(item.text);
  curve.remember({ text: '怕黑', uid: 'u1', key: 'k', at: now - 90 * DAY });
  curve.tick(now);
  assert.deepEqual(removed, ['怕黑']);
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('按关键字忘掉 / 清空某个会话', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  curve.remember({ text: '喜欢猫', uid: 'u1', key: 'k1', at: now });
  curve.remember({ text: '喜欢狗', uid: 'u1', key: 'k1', at: now });
  curve.remember({ text: '住在海边', uid: 'u2', key: 'k2', at: now });
  assert.equal(curve.forgetByText('喜欢猫', { uid: 'u1' }), 1);
  assert.equal(curve.items.length, 2);
  assert.equal(curve.clearFor({ key: 'k1' }), 1);
  assert.equal(curve.items.length, 1);
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('模拟 N 天后会忘掉几条，不改动真实数据', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  curve.remember({ text: '新记的', uid: 'u1', at: now });
  curve.remember({ text: '很久以前', uid: 'u1', at: now - 20 * DAY });
  const sim = curve.simulate(60, { at: now });
  assert.equal(sim.rows.length, 2);
  assert.ok(sim.wouldForget >= 1);
  assert.equal(curve.items.length, 2, '模拟不能真的删');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('落盘后能读回来（含强度和复习次数）', () => {
  const now = Date.now();
  const { curve, file, dir } = tempCurve({}, now);
  const out = curve.remember({ text: '生日是 5 月 1 日', uid: 'u1', name: '小海', importance: 3, at: now });
  curve.review(out.item, { at: now + 30 * MINUTE });
  curve.flush();
  curve.close();

  const again = new MemoryCurve({ file, now: () => now + 60 * MINUTE });
  assert.equal(again.items.length, 1);
  assert.equal(again.items[0].text, '生日是 5 月 1 日');
  assert.ok(again.items[0].reps >= 1);
  assert.ok(again.items[0].stability > 1);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('改 config.json 的遗忘线不会被存档里的旧值盖住', () => {
  const now = Date.now();
  const { curve, file, dir } = tempCurve({ forgetThreshold: 0.5 }, now);
  curve.remember({ text: '随便一条', uid: 'u1', at: now });
  curve.flush();
  curve.close();

  const again = new MemoryCurve({ file, config: { forgetThreshold: 0.3, reviewTarget: 0.7 }, now: () => now });
  assert.equal(again.cfg.forgetThreshold, 0.3);
  assert.equal(again.cfg.reviewTarget, 0.7);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('统计与提示词块', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  curve.remember({ text: '喜欢猫', uid: 'u1', name: '小海', at: now });
  const st = curve.stats(now);
  assert.equal(st.active, 1);
  assert.equal(st.forgotten, 0);
  assert.ok(st.avgRetention > 0.9);
  const block = curve.promptBlock({ uid: 'u1', at: now });
  assert.match(block, /长期记忆/);
  assert.match(block, /喜欢猫/);
  assert.doesNotMatch(block, /%/);
  assert.match(clarityLabel(1), /很清楚/);
  assert.match(clarityLabel(0.1), /快忘/);
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('旧笔记导入曲线只做一次', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  const fakeStore = {
    sessions: new Map([
      ['k1', { profiles: { u1: { name: '小海', notes: ['喜欢猫', '住在海边'], lastSeenAt: now } } }],
    ]),
  };
  assert.equal(curve.importNotes(fakeStore, { at: now }), 2);
  assert.equal(curve.importNotes(fakeStore, { at: now }), 0);
  assert.equal(curve.items.length, 2);
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('群聊回忆：每条都带说话人，不会全变成「他说」', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  const key = 'wechat:g:room1';
  // 三个不同的人，各自说了自己的事（2026-11-13 之前文本里全是写死的「他说：」）
  curve.remember({ text: '我打的是 25 磅', uid: 'u1', name: '阿螈', key, scope: 'person', at: now });
  curve.remember({ text: '27 磅还容易断线', uid: 'u2', name: '老王', key, scope: 'person', at: now });
  curve.remember({ text: '我一般穿 42 码', uid: 'u3', name: '小张', key, scope: 'person', at: now });

  const out = curve.recall({ uid: 'u1', name: '阿螈', key, limit: 8, at: now, chatType: 'group' });
  assert.equal(out.lines.length, 3);
  // 群里每条都要有名字前缀——包括「自己说的」那条（阿螈），
  // 否则模型分不清哪句是谁说的
  assert.ok(out.lines.some((l) => l.startsWith('阿螈：')), '自己说的也要带名字');
  assert.ok(out.lines.some((l) => l.startsWith('老王：')));
  assert.ok(out.lines.some((l) => l.startsWith('小张：')));
  assert.ok(!out.lines.some((l) => /他说|她说/.test(l)), '不能再出现写死的「他说」');
  assert.ok(out.lines.some((l) => l.includes('25 磅')));
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('私聊回忆：只贴对面那个人的事，别人的名字才加前缀', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  const groupKey = 'wechat:g:room1';
  const dmKey = 'wechat:u:u1';
  curve.remember({ text: '我打的是 25 磅', uid: 'u1', name: '阿螈', key: groupKey, scope: 'person', at: now });
  curve.remember({ text: '27 磅还容易断线', uid: 'u2', name: '老王', key: groupKey, scope: 'person', at: now });

  const out = curve.recall({ uid: 'u1', name: '阿螈', key: dmKey, limit: 8, at: now, chatType: 'private' });
  // 私聊里能想起他在群里说过的话（群 → 私聊的记忆桥）
  assert.ok(out.lines.some((l) => l.includes('25 磅')), '群里的记忆要能在私聊里想起来');
  // 但老王的话不该串进阿螈的私聊
  assert.ok(!out.lines.some((l) => l.includes('27 磅')), '别人的私事不能被抖出来');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('群里不会把私聊说过的话抖出来', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  curve.remember({ text: '其实我怕黑', uid: 'u1', name: '阿螈', key: 'wechat:u:u1', scope: 'person', at: now });
  curve.remember({ text: '我打的是 25 磅', uid: 'u1', name: '阿螈', key: 'wechat:g:room1', scope: 'person', at: now });

  const out = curve.recall({ uid: 'u1', name: '阿螈', key: 'wechat:g:room1', limit: 8, at: now, chatType: 'group' });
  assert.ok(out.lines.some((l) => l.includes('25 磅')));
  assert.ok(!out.lines.some((l) => l.includes('怕黑')), '私聊里的悄悄话不能在群里被说出来');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('群聊回忆不让一个人把记忆位全占了', () => {
  const now = Date.now();
  const { curve, dir } = tempCurve({}, now);
  const key = 'wechat:g:room1';
  // 话多的那个人（6 条），每次都记成很重要的
  for (let i = 0; i < 6; i += 1) {
    curve.remember({ text: `话痨的第 ${i} 件事`, uid: 'u1', name: '话痨', key, scope: 'person', importance: 3, at: now });
  }
  // 另外两个人各一条
  curve.remember({ text: '安静的猫奴说喜欢猫', uid: 'u2', name: '安静的猫奴', key, scope: 'person', importance: 2, at: now });
  curve.remember({ text: '沉默的人提过搬家', uid: 'u3', name: '沉默的人', key, scope: 'person', importance: 2, at: now });

  const out = curve.recall({ uid: 'u2', name: '安静的猫奴', key, limit: 6, at: now, chatType: 'group' });
  const fromTalker = out.lines.filter((l) => l.startsWith('话痨：')).length;
  assert.ok(fromTalker <= 3, `一个人最多占一半记忆位，实际占了 ${fromTalker} 条`);
  assert.ok(out.lines.some((l) => l.startsWith('安静的猫奴：')));
  assert.ok(out.lines.some((l) => l.startsWith('沉默的人：')));
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('老的「他说：」前缀读进来会被摘掉，新的不再写进去', () => {
  const now = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ebb-'));
  const file = path.join(dir, 'memory-curve.json');
  // 直接造一份旧格式存档：文本里写死了「他说：」，name 里其实有真名
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    items: [{
      id: 'm_old',
      text: '他说：我打的是 25 磅',
      uid: 'u1',
      name: '阿螈',
      key: 'wechat:g:room1',
      scope: 'person',
      createdAt: now,
      lastReviewAt: now,
      stability: 1,
    }],
    forgotten: [],
  }), 'utf8');

  const curve = new MemoryCurve({ file, config: {}, now: () => now });
  assert.equal(curve.items.length, 1);
  assert.equal(curve.items[0].text, '我打的是 25 磅', '旧的「他说：」前缀要摘掉');
  const out = curve.recall({ uid: 'u1', name: '阿螈', key: 'wechat:g:room1', limit: 5, at: now, chatType: 'group' });
  assert.ok(out.lines[0].startsWith('阿螈：'));
  assert.ok(!/他说/.test(out.lines[0]));
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('老存档里的图片/表情包白描不再被回忆出来', () => {
  const now = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ebb-'));
  const file = path.join(dir, 'memory-curve.json');
  // 上一版把这些系统白描当成「他说的话」存在了群里，现在读的时候也要挡掉，
  // 否则它们 retention 高、排名靠前，会把真正的内容挤出记忆位。
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    items: [
      { id: 'm1', text: '他说：（对方刚刚新发了一个表情包，内容是：一个汉堡和一只狗的表情包。）', uid: 'u1', name: '阿螈', key: 'wechat:g:room1', scope: 'person', createdAt: now, lastReviewAt: now, stability: 1 },
      { id: 'm2', text: '他说：（对方发了一张图片，图里是：这是一张空白图片，没有任何可识别的内容。因此无法进行转写和描述。）', uid: 'u1', name: '阿螈', key: 'wechat:g:room1', scope: 'person', createdAt: now, lastReviewAt: now, stability: 1 },
      { id: 'm3', text: '他说：我打的是 25 磅，后来换 27 磅了', uid: 'u1', name: '阿螈', key: 'wechat:g:room1', scope: 'person', createdAt: now, lastReviewAt: now, stability: 1 },
    ],
    forgotten: [],
  }), 'utf8');

  const curve = new MemoryCurve({ file, config: {}, now: () => now });
  const out = curve.recall({ uid: 'u1', name: '阿螈', key: 'wechat:g:room1', limit: 8, at: now, chatType: 'group' });
  const joined = out.lines.join('\n');
  assert.ok(!/表情包|空白图片|无法进行转写/.test(joined), `白描不该被回忆出来：${joined}`);
  assert.ok(out.lines.some((l) => l.includes('25 磅')), '真正说过的话还要在');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('记忆里的长链接压成域名，不占额度', () => {
  const now = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-ebb-'));
  const file = path.join(dir, 'memory-curve.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    items: [{
      id: 'm_long',
      text: '分享了一个链接：看到我你似乎很意外啊 https://b23.tv/ujtMmtk?share_medium=android&share_source=weixin',
      uid: 'u1',
      name: '阿螈',
      key: 'wechat:g:room1',
      scope: 'person',
      createdAt: now,
      lastReviewAt: now,
      stability: 1,
    }],
    forgotten: [],
  }), 'utf8');

  const curve = new MemoryCurve({ file, config: {}, now: () => now });
  const out = curve.recall({ uid: 'u1', name: '阿螈', key: 'wechat:g:room1', limit: 5, at: now, chatType: 'group' });
  assert.ok(!/share_medium|share_source/.test(out.lines.join('\n')), '链接参数不该占记忆额度');
  assert.ok(/b23\.tv/.test(out.lines[0]), '域名要留着，能看出是哪儿的链接');
  curve.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
