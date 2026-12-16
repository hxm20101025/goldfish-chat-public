'use strict';
/**
 * 2026-11-14 三项修复的回归：
 *   ① 外观只在「真的在说这个人长什么样」时才记（不许一张风景照就往档案里塞）
 *   ② 关系网：从群里旁听到「小B是我同桌」这种，记到小B 名下
 *   ③ 语音：进语音模式后必须走「按住说话」，老那条「点按钮→灌音频→点↑」已经删掉
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const botSrc = fs.readFileSync(path.join(root, 'src', 'bot.js'), 'utf8');
const bridgeSrc = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');

/** 把 src/bot.js 里的 lookFromImageDesc 抠出来单独跑（整个文件 require 会连带启动一堆东西） */
function loadLookFromImageDesc() {
  const start = botSrc.indexOf('const IMAGE_DESC_RE');
  const end = botSrc.indexOf('/**\n * 「我好看吗」');
  assert.ok(start > 0 && end > start, 'bot.js 里应该能定位到 lookFromImageDesc 那一段');
  return new Function(botSrc.slice(start, end) + '\nreturn lookFromImageDesc;')();
}

/* ---------------- ① 外观：不许随便一张图就写 ---------------- */

test('外观：真的在说人的长相才记，风景/截图/物件一律不记', () => {
  const look = loadLookFromImageDesc();
  // 该记的
  assert.match(look('（对方发了一张图片，图里是：一个短发、戴黑框眼镜的男生，穿深灰外套，站在便利店门口）'), /黑框眼镜/);
  assert.match(look('（对方发了一张图片，图里是：一个长发女生，穿红裙子）'), /红裙子/);
  assert.match(look('（对方发了一张图片，图里是：一个戴帽子的女生，穿白T恤，站在窗边）'), /帽子/);
  // 不该记的：风景照、截图、物件、界面
  assert.equal(look('（对方发了一张图片，图里是：阴天的街道，路边停着几辆车，远处有路灯）'), '');
  assert.equal(look('（对方发了一张图片，图里是：这是一张展示游乐园内景的照片，远处是 Jungle Cruise 的招牌）'), '');
  assert.equal(look('（对方发了一张图片，图里是：这是一张显示地面标志的照片，写着 Shanghai Lianyi School）'), '');
  assert.equal(look('（对方发了一张图片，图里是：微信聊天截图，左边气泡写着你好）'), '');
  assert.equal(look('（对方发了一张图片，图里是：对方： ？？？ 本人： 我自己说的蓝发？）'), '');
  assert.equal(look('（对方发了一张图片，图里是：桌上放着一杯咖啡和一台笔记本电脑）'), '');
});

test('外观：只把讲人物的短句写进去，场景尾巴要剔掉', () => {
  const look = loadLookFromImageDesc();
  const got = look('（对方发了一张图片，图里是：一个短发、戴黑框眼镜的男生，穿深灰外套，站在便利店门口）');
  assert.doesNotMatch(got, /便利店/, '「站在便利店门口」是场景，不该进档案');
  assert.match(got, /短发/);
});

test('外观：判定条件从「命中任意一个字」改成「有+是+」的四道闸', () => {
  // 老的一条 LOOK_CLUE_RE 命中「人」字就把整段写进去，是污染档案的根因
  // （注释里会提到它，所以只断言「不再有定义」）
  assert.doesNotMatch(botSrc, /const LOOK_CLUE_RE/, '老的宽门 LOOK_CLUE_RE 定义应该已经删掉了');
  assert.match(botSrc, /const LOOK_NOT_PERSON_RE/);
  assert.match(botSrc, /const LOOK_PERSON_RE/);
  assert.match(botSrc, /const LOOK_FEATURE_RE/);
});

/* ---------------- ② 关系网 ---------------- */

test('关系网：档案里多一个 network 字段，只追加不覆盖', () => {
  const profiles = require('../src/profiles');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-net-'));
  const book = new profiles.ProfileBook({ dir, logger: null });
  try {
    const p = book.upsert({ platform: 'wechat', name: '小B', network: [{ name: '小A', hint: '同桌' }] });
    assert.equal(p.network.length, 1);
    assert.equal(p.network[0].name, '小A');
    assert.equal(p.network[0].hint, '同桌');
    // 再加一个人：老的不丢
    const p2 = book.upsert({ id: p.id, network: [{ name: '小C', hint: '朋友' }] });
    assert.deepEqual(p2.network.map((x) => x.name), ['小A', '小C']);
    // 同一个人换了说法（同学 → 同事）：更新 hint，不重复加人
    const p3 = book.upsert({ id: p.id, network: [{ name: '小A', hint: '同事' }] });
    assert.equal(p3.network.length, 2);
    assert.equal(p3.network.find((x) => x.name === '小A').hint, '同事');
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关系网：写进提示词，但提醒「别主动打听」', () => {
  const profiles = require('../src/profiles');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-net2-'));
  const book = new profiles.ProfileBook({ dir, logger: null });
  try {
    const p = book.upsert({
      platform: 'wechat', name: '小B', relation: 'friend', affinity: 40,
      network: [{ name: '小A', hint: '同桌' }],
    });
    const block = book.block(book.get(p.id));
    assert.match(block, /TA 身边还有这些人/);
    assert.match(block, /小A（同桌）/);
    assert.match(block, /别主动打听/);
  } finally {
    book.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('关系网：玩梗关系不记（老公/对象/主人这类）', () => {
  assert.match(botSrc, /THIRD_RELATION_JOKE_RE/);
  assert.match(botSrc, /老公\|老婆\|对象\|恋人\|男朋友\|女朋友\|爸爸\|妈妈\|儿子\|女儿\|主人/);
  // 正经的关系词在列表里
  assert.match(botSrc, /同桌/);
  assert.match(botSrc, /舍友/);
  assert.match(botSrc, /发小/);
});

test('关系网：「师父」和「师傅」不会存成两条', () => {
  assert.match(botSrc, /RELATION_WORD_FIX/);
  assert.match(botSrc, /'师傅': '师父'/);
});

/* ---------------- ③ 语音：按住右 Alt 才是真语音条 ---------------- */

test('语音：按住右 Alt 录音，不再靠点工具栏麦克风', () => {
  assert.match(bridgeSrc, /def key_alt\(down\)/);
  // 必须 VK_MENU(0x12) + 扫描码 0x38 + 扩展位：VK_RMENU / SendInput 微信都收不到
  assert.match(bridgeSrc, /keybd_event\(0x12, 0x38, flags, 0\)/);
  assert.match(bridgeSrc, /key_alt\(True\)/);
  assert.match(bridgeSrc, /key_alt\(False\)/);
  // 左侧那排麦克风是「语音输入」（只把声音转成文字），点它永远发不出语音条
  assert.doesNotMatch(bridgeSrc, /def _hold_record/);
  assert.doesNotMatch(bridgeSrc, /已进语音模式，改用「按住 说话」录音/);
});

test('语音：录音前把默认录音设备切到虚拟声卡，松手切回', () => {
  assert.match(bridgeSrc, /mic_switched = switch_default_mic\(MIC_REC_NAME\)/);
  assert.match(bridgeSrc, /if mic_switched:[\s\S]{0,120}restore_default_mic\(\)/);
  // 松手 = 发送，必须写在 finally 里：中途异常也不能把 Alt 卡在按下状态
  assert.match(bridgeSrc, /finally:[\s\S]{0,60}key_alt\(False\)/);
});

test('语音：发完回读数据库，确认真的出现了一条语音消息', () => {
  assert.match(bridgeSrc, /if "语音" in \{m\.get\("type"\) for m in fresh\}/);
  assert.match(bridgeSrc, /已发语音条（右 Alt 录音/);
  // 录不成不能空着：长回复改成打字发出去
  assert.match(bridgeSrc, /语音条没发成，改把这句打成文字发出去/);
});

/* ---------------- ② 好感够了就问她长什么样 ---------------- */

const profiles = require('../src/profiles');

function personOf(extra = {}) {
  const book = new profiles.ProfileBook({ file: null, now: () => new Date(2026, 4, 1, 12, 0, 0).getTime() });
  const p = book.upsert({ platform: 'wechat', uid: 'wxid_test', name: '阿星', ...extra });
  return { book, p };
}

test('问长相：关系没到位就不许问（陌生人一上来问长相很吓人）', () => {
  const { p } = personOf({ affinity: 20, trust: 20 });
  assert.equal(profiles.shouldAskLook(p), false, '好感 20 / 信任 20 还没到「亲近」这条线');
  const { p: p2 } = personOf({ affinity: 60, trust: 10 });
  assert.equal(profiles.shouldAskLook(p2), false, '信任不够也不问（还没交底就问长相很越界）');
});

test('问长相：好感信任都够了、又还不知道长相，才允许问', () => {
  const { p } = personOf({ affinity: 60, trust: 50 });
  assert.equal(profiles.shouldAskLook(p), true);
  assert.deepEqual(
    [profiles.ASK_LOOK_AFFINITY, profiles.ASK_LOOK_TRUST, profiles.ASK_LOOK_GAP_DAYS],
    [45, 35, 21],
    '阈值写死在常量里，改口径要一起改测试',
  );
});

test('问长相：已经知道长相就不再问（别重复查户口）', () => {
  for (const known of [{ appearance: '短发，戴黑框眼镜' }, { gender: '男' }, { height: 178 }]) {
    const { p } = personOf({ affinity: 80, trust: 80, ...known });
    assert.equal(profiles.shouldAskLook(p), false, `已经知道 ${Object.keys(known)[0]} 了，不该再问`);
  }
});

test('问长相：问过一次就隔三周再提，不追问', () => {
  const { book, p } = personOf({ affinity: 60, trust: 50 });
  const at = new Date(2026, 4, 1, 12, 0, 0).getTime();
  book.upsert({ id: p.id, lookAskedAt: at });
  const got = book.get(p.id);
  assert.equal(profiles.shouldAskLook(got, at + 5 * 86400000), false, '才过 5 天，别又问一遍');
  assert.equal(profiles.shouldAskLook(got, at + 22 * 86400000), true, '过了三周可以再问一次');
});

test('问长相：提示词里给的是「许可」不是「命令」，还说清只能问一次', () => {
  const { book, p } = personOf({ affinity: 60, trust: 50 });
  const block = book.block(p);
  assert.match(block, /你还没见过 TA 的样子/);
  assert.match(block, /只能自然地问一次|只能问一次/);
  assert.match(block, /别一上来就查户口|别追问/);
  // 关系没到位时提示词里不该出现这句
  const { book: silent, p: cold } = personOf({ affinity: 10, trust: 10 });
  assert.doesNotMatch(silent.block(cold), /你还没见过 TA 的样子/);
  // 已经知道长相时也不该出现
  const { book: knownBook, p: known } = personOf({ affinity: 80, trust: 80, appearance: '短发，戴黑框眼镜' });
  assert.doesNotMatch(knownBook.block(known), /你还没见过 TA 的样子/);
});

test('问长相：主动搭话的提示词也能带上这一句', () => {
  const care = require('../src/care');
  const base = { persona: { name: '鲸鲸', ownerName: '主人' }, name: '阿星', recent: [] };
  assert.doesNotMatch(care.buildCarePrompt(base).system, /你长什么样/);
  assert.match(care.buildCarePrompt({ ...base, askLook: true }).system, /你长什么样/);
});

test('问长相：她自己真开口问了才记一笔（问了没答也不追问）', () => {
  assert.match(botSrc, /noteLookAsked\(msg = \{\}, reply = ''\)/);
  assert.match(botSrc, /const ASK_LOOK_REPLY_RE = /);
  assert.match(botSrc, /this\.noteLookAsked\(decision\.msg, replyText\)/);
  // 判定要只认「问长相」，不能被「长大」这种词误伤
  const start = botSrc.indexOf('const ASK_LOOK_REPLY_RE = ');
  const end = botSrc.indexOf('\n', start);
  const re = eval(botSrc.slice(start + 'const ASK_LOOK_REPLY_RE = '.length, end));
  assert.equal(re.test('你长什么样啊'), true);
  assert.equal(re.test('那你长啥样呀'), true);
  assert.equal(re.test('有没有照片给我看看'), true);
  assert.equal(re.test('你长大了就知道了'), false);
  assert.equal(re.test('我去吃饭了'), false);
});
