'use strict';
// 档案小事去重：同一个说法换个字就该并成一条，一字之差的两件事一根汗毛都不能动。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const profiles = require('../src/profiles.js');
const { ProfileBook } = profiles;

const NOW = new Date(2026, 4, 1, 15, 0, 0).getTime();

function tempBook(at = NOW) {
  const file = path.join(os.tmpdir(), `dsh-dedupe-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const book = new ProfileBook({ file, now: () => at });
  return {
    book,
    file,
    done() {
      try { fs.unlinkSync(file); } catch { /* 临时文件，删不掉也无所谓 */ }
    },
  };
}

// 两件事，合并了就是丢信息
const DIFFERENT = [
  ['养了只猫', '猫叫小白'],
  ['他说他喜欢猫', '他说他喜欢狗'],
  ['明天要考试', '明天要体检'],
  ['周末去了趟杭州', '周末去了趟成都'],
  ['爱喝冰美式', '爱喝热拿铁'],
  ['在准备考研', '在准备考公'],
  ['弟弟上初二', '妹妹上初二'],
  ['怕黑', '怕鬼'],
  ['打游戏很凶', '打游戏很菜'],
  ['生日 5 月 1 日', '生日 5 月 3 日'],
  ['【小事】下周三打算去辰山植物园', '【小事】说已经去过三次，直呼受不了'],
  ['【玩笑】说过一米七五又改一米六五', '【小事】住的城市从杭州又变成成都'],
  ['【小事】专门叮嘱群里不许发「呵呵」两字', '【玩笑】笑H.M手机被收，还催人洗了脚去看分享的吧'],
  ['游戏打得很好', '游戏账号被盗了'],
  ['她养了只猫', '她养了只狗'],
  ['【小事】说她家猫又胖了', '【小事】说她家狗又胖了'],
  ['爱发猫猫表情包', '爱发狗狗表情包'],
  ['在杭州上学', '在成都上学'],
  ['明天上午考试', '明天下午考试'],
  ['喜欢蓝色', '喜欢红色'],
  ['【小事】晚上十点睡', '【小事】晚上十二点睡'],
];

// 同一件事换了说法，应该并
const SAME = [
  ['【小事】去钟山陵爬山，边爬边回消息', '【小事】在钟山陵爬山（11 月 10 日 至 11 月 13 日）'],
  ['【小事】聊天中途自称是<已脱敏-姓名>，又改回眭儒恩', '【小事】先自称<已脱敏-姓名>又改回眭儒恩'],
  ['【小事】发游戏角色面板图问我认不认得', '【小事】【事迹】发了游戏角色面板图并问认不认得'],
  ['爱连发流泪表情刷屏', '爱用连发流泪表情刷屏'],
  ['连发爱心和流泪表情刷屏', '爱连发流泪表情刷屏'],
  ['【小事】常发微信截屏式卡通表情包', '常发微信截屏式表情包'],
  ['【小事】说话极简：「午」「上课」「现在下课了」', '【小事】照旧只说「午」「上课」「现在下课了」'],
  ['说过多次「收到」却仍反复追问', '说过「收到」却仍反复追问'],
  ['会发老年女性照片的表情包', '发老年女性照片表情包'],
  ['【小事】常用粉发紫眼女孩表情传达情绪（趴桌、生气、问号）', '【小事】频繁用粉发紫眼女孩表情（趴桌、生气、静音）传达情绪'],
];

test('一字之差的两件事，一条都不许并', () => {
  for (const [a, b] of DIFFERENT) {
    assert.strictEqual(profiles.notesTooSimilar(a, b), false, `不该并：${a} || ${b}`);
  }
});

test('换个说法的同一件事要认得出来', () => {
  const missed = SAME.filter(([a, b]) => !profiles.notesTooSimilar(a, b));
  // 「蓝发抱西瓜」那条只重合 5 个字、用词差得多，判据保守到判不出来是有意的
  assert.ok(missed.length <= 1, `该并的没并：${missed.map(([a, b]) => `${a} || ${b}`).join('；')}`);
  for (const [a, b] of SAME.filter(([a]) => !a.includes('蓝发抱西瓜'))) {
    assert.strictEqual(profiles.notesTooSimilar(a, b), true, `该并没并：${a} || ${b}`);
  }
});

test('标记和日期括号不影响判断', () => {
  assert.strictEqual(
    profiles.notesTooSimilar('去钟山陵爬山，边爬边回消息', '在钟山陵爬山（11 月 10 日 至 11 月 13 日）'),
    true
  );
  assert.strictEqual(
    profiles.notesTooSimilar('【小事】【事迹】发了角色面板图', '【事迹】发了角色面板图'),
    true
  );
});

test('空串、太短的串不参与判重', () => {
  assert.strictEqual(profiles.notesTooSimilar('', '去爬山'), false);
  // 两字小事（「怕黑」「爬山」）只有原话一模一样才算重复，不靠字面重合去猜
  assert.strictEqual(profiles.notesTooSimilar('爬山', '爬山'), true);
  // 「去爬山」去掉开头的方向词之后就是「爬山」，同一条
  assert.strictEqual(profiles.notesTooSimilar('爬山', '去爬山'), true);
  assert.strictEqual(profiles.notesTooSimilar('怕黑', '怕鬼'), false);
});

test('dedupeNotes 把真实档案里的重复并掉', () => {
  const { book, done } = tempBook();
  try {
    book.upsert({ id: 'master', name: '<已脱敏-姓名>', relation: 'master' });
    const p = book.get('master');
    p.notes = [
      '【小事】去钟山陵爬山，边爬边消息还不肯停',
      '【小事】去钟山陵爬山，边爬边回消息',
      '【小事】在钟山陵爬山（11 月 10 日 至 11 月 13 日）',
      '【小事】提了单子的事还说自己在钟山陵爬山',
      '【小事】说她家猫又胖了',
      '【小事】说她家狗又胖了',
    ];
    const out = book.dedupeNotes();
    assert.ok(out.merged >= 2, `至少该并掉两条爬山，实际 ${out.merged}`);
    const left = book.get('master').notes;
    assert.ok(left.length < 6);
    // 猫和狗是两件事，必须都还在
    assert.ok(left.some((n) => n.includes('猫')), '猫那条被误删了');
    assert.ok(left.some((n) => n.includes('狗')), '狗那条被误删了');
    // 并完再并一次，不该再动
    const again = book.dedupeNotes();
    assert.strictEqual(again.merged, 0);
  } finally {
    done();
  }
});

test('dedupeNotes 幂等，且不动没有重复的档案', () => {
  const { book, done } = tempBook();
  try {
    book.upsert({ id: 'u1', name: '阿螈' });
    const p = book.get('u1');
    p.notes = ['短发黑框眼镜', '在准备考研'];
    const out = book.dedupeNotes();
    assert.strictEqual(out.merged, 0);
    assert.strictEqual(book.get('u1').notes.length, 2);
  } finally {
    done();
  }
});

test('pushNote 用同一套判据拦重复', () => {
  const { book, done } = tempBook();
  try {
    book.upsert({ id: 'u2', name: '应意然' });
    const p = book.get('u2');
    p.notes = [];
    assert.strictEqual(profiles.pushNote(p, '说过多次「收到」却仍反复追问'), true);
    assert.strictEqual(profiles.pushNote(p, '说过「收到」却仍反复追问'), false, '换个说法就重复写进去了');
    assert.strictEqual(profiles.pushNote(p, '说她家狗又胖了'), true);
    assert.strictEqual(profiles.pushNote(p, '说她家猫又胖了'), true, '猫和狗是两件事，被误判成重复了');
  } finally {
    done();
  }
});

test('加载档案时自动去重（老数据启动即收敛）', () => {
  const { book, file, done } = tempBook();
  try {
    book.upsert({ id: 'master', name: '<已脱敏-姓名>', relation: 'master' });
    const p = book.get('master');
    p.notes = [
      '【小事】去钟山陵爬山，边爬边回消息',
      '【小事】在钟山陵爬山（11 月 10 日 至 11 月 13 日）',
    ];
    book.flush();
    const fresh = new ProfileBook({ file, now: () => NOW });
    assert.ok(fresh.get('master'));
    assert.strictEqual(fresh.get('master').notes.length, 1, '加载时没把重复的小事并掉');
  } finally {
    done();
  }
});
