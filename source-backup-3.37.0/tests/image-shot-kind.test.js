'use strict';

/**
 * 2026-11-22 用户要求的一组画图相关改动，逐条锁住行为：
 *
 * 1. 「生成的图片上不要带时间水印」——查实根因是旧提示词把「现在是10:51」
 *    的具体钟点写进了正向描述，图像模型照字面把钟点画到了图片右上角
 *    （实测 data/persona/generated/genmwr8rt7qv3l4.png 右上角就印着「10:51」）。
 *    现在只给时段+光线，绝不给分秒；并且正向提示词里明确禁止文字/数字/水印。
 *    生成时间改在 UI 上用「2026年11月22日 10:51」显示。
 *
 * 2. 拍摄感分三档（自拍 / 第一人称看她视角 / 普通出镜）：
 *    「拍张自拍」= 她的脸；
 *    「你在干什么呢，拍张照片看看」= 她眼里的画面（吃饭就是一桌饭菜，只露一只手）。
 *
 * 3. 「她常去的场景」可增删，画图时命中就落到那个房间。
 */
const test = require('node:test');
const assert = require('node:assert');

const imagegen = require('../src/imagegen');
const { extractCommand } = require('../src/bot');
const { DEFAULT_CONFIG } = require('../src/config');

/* ---------------- 1. 时间水印（提示词泄漏）---------------- */

test('提示词里不许出现具体钟点：时段+光线可以，10:51 这种不行', () => {
  const sched = { text: '在画稿', hour: 10, minute: 51, clock: '10:51' };
  const p = imagegen.buildPortraitPrompt({ scene: '拍张自拍', scheduleNow: sched });
  assert.ok(!p.includes('10:51'), '钟点会被图像模型画进画面当水印（实测事故）');
  assert.ok(!/\d{1,2}:\d{2}/.test(p), '任何 h:mm 格式都不许进提示词');
  assert.match(p, /上午/, '该有的时段信息要保留');
  // 场景规则仍然生效（时间和场景是硬规则）
  assert.match(p, /在画稿/);
  assert.match(p, /硬性场景规则/);
});

test('提示词明确禁止画面出现文字/数字/水印', () => {
  const sched = { text: '在吃饭', hour: 12, clock: '12:30' };
  const i2i = imagegen.buildI2IPrompt('一桌饭菜', 'adult', sched, false, 'pov');
  assert.match(i2i, /不要出现任何文字/);
  assert.match(i2i, /水印/);
  assert.match(i2i, /数字/);
  // 重复的禁令要合并（长提示词重复会被上游截断，反而丢信息）
  assert.equal((i2i.match(/不要出现任何文字/g) || []).length, 1);
});

test('没有作息数据时也要带上「不许出现文字」', () => {
  const i2i = imagegen.buildI2IPrompt('海边回头笑', 'adult', null, false, 'subject');
  assert.match(i2i, /不要出现任何文字/);
});

test('负面提示词里仍然保留文字/水印（正向禁令 + 负向描述双保险）', () => {
  const mod = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'imagegen.js'), 'utf8');
  assert.match(mod, /'文字', '水印'/);
});

/* ---------------- 1b. 钟表泄漏（场景底图自带钟）---------------- */

// 2026-12-06 用户实测（POV-04）：场景参考图本身摆着钟 ——
// data/persona/scenes/卧室.jpg 床头柜上有橙色闹钟、
// data/persona/scenes/厨房.jpg 橱柜顶上有 LED 数码钟。
// POV 拿场景图当底图重绘时，模型把钟连同数字一起抄进了成品
// （data/persona/generated/genmxbmwqxberly.png、genmxbnflf830fj.png 都出现了橙色的钟）。
test('负面词点名钟表类物件，不靠「文字」笼统覆盖', () => {
  const neg = imagegen.NEGATIVE;
  for (const w of ['闹钟', '时钟', '钟表']) {
    assert.ok(neg.includes(w), `负面词里要单独点名「${w}」，否则底图里的钟会被忠实保留`);
  }
});

test('场景底图分支自己在正向里点名的物件里不许有「钟」', () => {
  const p = imagegen.buildI2IPrompt('她靠在床头看书', 'adult', null, false, 'pov', [], false, '', 'scene');
  // parts 之间用「。」拼接，所以按句号切，只取「家电/摆件」那一句来断言。
  const seg = p.split('。').find((s) => s.includes('参考图里的家电和摆件'));
  assert.ok(seg, '场景分支应该带上「家电/摆件不带读数」这条泛化要求');
  // 2026-12-06 实测教训：第一轮在正向写了「把闹钟/时钟重绘成摆件」，
  // 结果模型照着「钟」这个字画了个指针挂钟（genmxbnw3fpy9fh.png），
  // 比修之前更糟。正向只要点到钟表，模型就当成了要画的主体。
  assert.doesNotMatch(seg, /闹钟|时钟|钟表|电子钟|数码钟|计时器|表盘/,
    '正向提示词里出现钟表词会反过来教模型画钟');
  assert.match(seg, /不要显示任何字符/);
});

test('人物底图那一档不该混进场景专属规则', () => {
  const person = imagegen.buildI2IPrompt('她靠在床头看书', 'adult', null, false, 'pov', [], false, '', 'person');
  assert.doesNotMatch(person, /不要显示任何字符/);
});

test('场景描述里带钟的句子会被剔掉，不会反过来教模型画钟', () => {
  // data/persona/scenes/scenes.json 的「客房」原文就写着「旁边还有一个橙色的闹钟」
  const hit = {
    name: '客房',
    desc: '这是一个温馨的卧室内部场景。房间内有一张双人床，床上铺着带有蓝色波浪图案的被子。'
      + '床头柜上放着一盏小夜灯和一个玻璃杯，旁边还有一个橙色的闹钟和一些纸张。'
      + '房间的墙壁是浅色的，地板看起来像是木质的。',
    file: '客房.jpg',
  };
  const phrase = imagegen.placePhrase(hit);
  assert.match(phrase, /客房/);
  assert.match(phrase, /双人床/, '有用的家具细节要留着');
  assert.doesNotMatch(phrase, /闹钟|时钟|钟表/, '带钟的句子必须整句剔掉，否则等于直接下「画个闹钟」的指令');
});

/* ---------------- 2. 拍摄感三档 ---------------- */

test('拍摄感：自拍要她的脸，问「你在干什么」要看她眼里的画面', () => {
  // 明确自拍
  assert.equal(imagegen.shotKindOf('拍张自拍'), 'selfie');
  assert.equal(imagegen.shotKindOf('来一张自拍', { activity: '在吃饭' }), 'selfie');
  // 「你在干什么呢，拍张照片看看」+ 她在吃饭 → 第一人称看她视角
  assert.equal(
    imagegen.shotKindOf('你在干什么呢，拍张照片看看', { activity: '在吃饭' }),
    'pov',
    '有可看的东西（吃饭/画稿）时用第一人称，不是自拍'
  );
  assert.equal(imagegen.shotKindOf('拍张照片看看', { activity: '在画稿' }), 'pov');
  // 没有可看的东西 → 退回自拍，别画一张空桌子
  assert.equal(imagegen.shotKindOf('拍张照片看看', { activity: '' }), 'selfie');
  // 普通点单
  assert.equal(imagegen.shotKindOf('画一张你在海边'), 'subject');
});

test('pov 镜头：吃饭画面是一桌饭菜，不露脸、不画那只巨大的手', () => {
  const m = imagegen.composeMoment({
    scheduleNow: { text: '在吃饭', hour: 12, clock: '12:30' },
    scene: '你在干什么呢，拍张照片看看',
    shotKind: 'pov',
  });
  assert.match(m, /第一人称视角/, 'pov 就是她的视角');
  assert.match(m, /一桌刚摆好的饭菜/, '吃饭时该看到饭菜，不是空桌面');
  assert.match(m, /不露脸/, 'pov 不画她的脸');
  assert.ok(!/自拍/.test(m), 'pov 不是自拍视角');
  // 2026-12-06 用户实测修复（POV-01）：默认不再画手 —— 旧句「边缘露一只手」
  // 让万相在左下角画了一只巨大的扁平肉色手掌（_audit/image/out/genmxamuf8xvnuf.png），
  // 主人原话「不要让他举着手机摆出自拍的感觉」。所以默认必须明确「不出现手」。
  assert.ok(!/露一点她自己的手/.test(m), 'pov 默认不该再要求露手');
  assert.match(m, /不出现她自己的手|不出现手/, 'pov 要明确禁止手入镜');
  assert.ok(!/手机/.test(m) || /不出现手机/.test(m), 'pov 不许把手机当拍摄器材画进画面');
});

test('pov 只在主人明确要露手时才允许极小一角，且禁止写实大手掌', () => {
  const m = imagegen.composeMoment({
    scheduleNow: { text: '在吃饭', hour: 12, clock: '12:30' },
    scene: '露一只手拍张照片看看',
    shotKind: 'pov',
  });
  assert.match(m, /手指尖|一点她自己的手/, '明确要露手时可以有，但必须限定成极小一角');
  const i2i = imagegen.buildI2IPrompt(m, 'adult', null, false, 'pov');
  assert.match(i2i, /极小的一角/, '提示词要限制大小');
  assert.match(i2i, /绝不能是写实的、巨大的手掌/, '必须点名禁止实测里那只大手掌');
});

test('pov 镜头会按「她正在做的事」换画面内容', () => {
  const views = [
    ['在画稿', /画纸/],
    ['在做饭', /锅铲|灶台/],
    ['在躺床上刷手机', /手机屏幕/],
    ['在看书', /书页/],
  ];
  for (const [activity, re] of views) {
    const m = imagegen.composeMoment({
      scheduleNow: { text: activity, hour: 15, clock: '15:00' },
      scene: '拍张照片看看',
      shotKind: 'pov',
    });
    assert.match(m, re, `${activity} 的 pov 画面应该命中 ${re}`);
  }
});

test('selfie 镜头仍然要她的脸，但不许举着手机摆拍', () => {
  const m = imagegen.composeMoment({
    scheduleNow: { text: '在吃饭', hour: 12, clock: '12:30' },
    scene: '拍张自拍',
    selfie: true,
  });
  // 2026-12-06 修复：旧文案要求「手机自拍视角、手机可以入镜」，实测模型把
  // 举手机的手臂画成前景主体。现在要求「自拍构图」但明确不出现手机/器材。
  assert.match(m, /自拍/);
  assert.match(m, /画面中心是她/);
  assert.match(m, /不要摆拍/, '不许摆姿势');
  assert.match(m, /不出现手机|不要举手机的手/, '不许把手机画进画面');
});

test('i2i 提示词按拍摄感分别描述：pov 不画脸，selfie 要脸', () => {
  const pov = imagegen.buildI2IPrompt('一桌饭菜', 'adult', null, false, 'pov');
  assert.match(pov, /第一人称视角/);
  assert.match(pov, /她的脸不入镜/);
  assert.ok(!/自拍/.test(pov), 'pov 不是自拍');

  const selfie = imagegen.buildI2IPrompt('在海边', 'adult', null, true, 'selfie');
  assert.match(selfie, /自拍/);
  assert.match(selfie, /不出现手机|不画举着手机的手臂/, '不许把手机和举手机的手画进去');
  assert.ok(!/她的脸不入镜/.test(selfie), '自拍当然要脸');
});

/* ---------------- 3. 常去场景（一组图片，可增删）---------------- */

test('常去场景有一组默认名字兜底（一张图都没传时用）', () => {
  assert.ok(Array.isArray(imagegen.DEFAULT_PLACES));
  for (const must of ['她的房间', '厨房', '客厅', '画室']) {
    assert.ok(imagegen.DEFAULT_PLACES.includes(must), `默认场景要有「${must}」`);
  }
});

test('场景是图片：命中时把那张图的描述也带进画面', () => {
  // 用户传过场景图（每张带 file + 视觉描述），这才是用户要的「图片要列出来参考的」
  const pics = [
    { id: '厨房', name: '厨房', file: '/tmp/k.png', mime: 'image/png', desc: '暖色橱柜、白色台面' },
    { id: '画室', name: '画室', file: '/tmp/a.png', mime: 'image/png', desc: '满墙画稿、木地板' },
  ];
  const hit = imagegen.hitPlace(pics, '在厨房做饭');
  assert.equal(hit.name, '厨房');
  assert.equal(hit.file, '/tmp/k.png', '要拿得到那张图，方舟侧直接当参考图传过去');
  assert.equal(hit.desc, '暖色橱柜、白色台面', '万相只吃一张底图，房间长什么样只能靠描述');

  const pov = imagegen.composeMoment({
    scheduleNow: { text: '在厨房做饭', hour: 18, clock: '18:00' },
    scene: '拍张照片看看',
    shotKind: 'pov',
    place: pics,
  });
  assert.match(pov, /她的厨房/);
  assert.match(pov, /暖色橱柜/, '房间的描述必须进提示词，否则每次画出来的厨房都不一样');
});

test('删掉的场景图不会再命中', () => {
  const pics = [{ id: '厨房', name: '厨房', file: '/tmp/k.png', mime: 'image/png', desc: '' }];
  assert.equal(imagegen.hitPlace(pics, '在画室画画'), null, '删掉的场景不该再被认出来');
  assert.equal((imagegen.hitPlace(pics, '在厨房做饭') || {}).name, '厨房', '留着的还能认');
});

test('用户自己加的场景名也能命中', () => {
  const pics = [
    { id: '飘窗', name: '飘窗', file: '/tmp/p.png', mime: 'image/png', desc: '铺着垫子的窗台' },
    { id: '常去的便利店', name: '常去的便利店', file: '/tmp/c.png', mime: 'image/png', desc: '暖光灯下的货架' },
  ];
  assert.equal((imagegen.hitPlace(pics, '她在飘窗上看书') || {}).name, '飘窗');
  assert.equal((imagegen.hitPlace(pics, '去常去的便利店买东西') || {}).name, '常去的便利店');
});

test('多个场景都出现在句子里时，取更具体的那个名字', () => {
  const pics = [
    { id: '房间', name: '房间', file: '/a.png', mime: 'image/png', desc: '' },
    { id: '她的房间', name: '她的房间', file: '/b.png', mime: 'image/png', desc: '' },
  ];
  // 「她的房间」比「房间」长，两个都能匹配时应当选更具体的那个（否则会拿错房间图）
  assert.equal((imagegen.hitPlace(pics, '在她的房间里躺着') || {}).name, '她的房间');
  assert.equal((imagegen.hitPlace(pics, '整理房间') || {}).name, '房间', '只说「房间」时要匹配到短的那个');
});

test('没传场景图时退回名字兜底（不会编造房间细节）', () => {
  const hit = imagegen.hitPlace(['画室', '厨房'], '在画室画稿');
  assert.equal(hit.name, '画室');
  assert.equal(hit.desc, '', '没有图就没有描述，不许瞎编');
  assert.equal(hit.file, '');
});

test('按「她在干什么」反推场景——用户原话「参考她在干什么」', () => {
  const pics = [
    { id: '厨房', name: '厨房', file: '/k.png', mime: 'image/png', desc: '暖色橱柜' },
    { id: '画室', name: '画室', file: '/a.png', mime: 'image/png', desc: '满墙画稿' },
  ];
  // 关键：日程只写「在做饭」，句子里没有「厨房」二字，也得用上厨房那张图
  assert.equal((imagegen.hitPlace(pics, '在做饭') || {}).name, '厨房', '「在做饭」应该反推到厨房');
  assert.equal((imagegen.hitPlace(pics, '在炒菜') || {}).name, '厨房');
  assert.equal((imagegen.hitPlace(pics, '在画稿') || {}).name, '画室');
  // 反推不出来就不许瞎指一个房间
  assert.equal(imagegen.hitPlace(pics, '在海边散步'), null);
  // 名字原字命中优先于反推（用户明确说了「去画室」就别按活动猜）
  assert.equal((imagegen.hitPlace(pics, '去画室做饭') || {}).name, '画室');
});

test('反推只在用户传过的场景里找', () => {
  // 用户只传了画室，日程写「在做饭」——不能凭空变出一个厨房
  const only = [{ id: '画室', name: '画室', file: '/a.png', mime: 'image/png', desc: '' }];
  assert.equal(imagegen.hitPlace(only, '在做饭'), null, '没有厨房场景图就别硬指');
});

test('场景描述要截断，别把图生图的提示词撑爆', () => {
  const long = '这是一个温馨的室内场景。'.repeat(20);   // 视觉模型爱回这种长段落
  const pics = [{ id: '厨房', name: '厨房', file: '/k.png', mime: 'image/png', desc: long }];
  const phrase = imagegen.placePhrase(imagegen.hitPlace(pics, '在厨房'));
  assert.ok(phrase.length < 120, '描述要截断（实际 ' + phrase.length + ' 字）');
  const i2i = imagegen.buildI2IPrompt('第一人称视角', 'adult', { text: '在做饭', hour: 18 }, false, 'pov', pics);
  assert.ok(i2i.length < 900, '整条提示词不能超过万相上限（实际 ' + i2i.length + ' 字）');
});

/* ---------------- 3b. 场景模块（图片的存取）---------------- */

test('场景图能存、能列、能删，同名算换图', () => {
  const os = require('node:os');
  const fsp = require('node:fs');
  const p = require('node:path');
  const scenes = require('../src/personaScenes');
  const tmp = fsp.mkdtempSync(p.join(os.tmpdir(), 'scenes-'));
  const cfg = { paths: { dataDir: tmp } };
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  try {
    const a = scenes.save(cfg, { name: '厨房', dataUrl: 'data:image/png;base64,' + png });
    assert.equal(a.ok, true, a.error);
    scenes.save(cfg, { name: '客厅', dataUrl: 'data:image/png;base64,' + png });
    // 同名再传 = 换图，不是新增一条
    scenes.save(cfg, { name: '厨房', dataUrl: 'data:image/png;base64,' + png });
    const got = scenes.list(cfg);
    assert.equal(got.length, 2, '同名要算换图，不能越传越多');
    assert.deepEqual(got.map((x) => x.id).sort(), ['厨房', '客厅'].sort());
    assert.ok(got.every((x) => x.exists && x.url));

    // 名字里的非法字符要清掉（会拿来当文件名）
    assert.equal(scenes.cleanName(' a/b:c*? '), 'abc');
    assert.equal(scenes.cleanName('///'), '', '清完是空的就不许存');

    const ex = scenes.existing(cfg);
    assert.equal(ex.length, 2);
    assert.ok(ex.every((x) => x.file && x.mime), '取出来的要能直接当参考图用');

    assert.equal(scenes.remove(cfg, '厨房').ok, true);
    assert.equal(scenes.list(cfg).length, 1);
    assert.deepEqual(fsp.readdirSync(scenes.scenesDir(cfg)).filter((f) => !f.endsWith('.json')), ['客厅.png'],
      '删了要把文件也删掉，别在磁盘上留垃圾');
  } finally {
    fsp.rmSync(tmp, { recursive: true, force: true });
  }
});

test('场景图不是图片就拒收', () => {
  const os = require('node:os');
  const fsp = require('node:fs');
  const p = require('node:path');
  const scenes = require('../src/personaScenes');
  const tmp = fsp.mkdtempSync(p.join(os.tmpdir(), 'scenes-'));
  const cfg = { paths: { dataDir: tmp } };
  try {
    const fake = Buffer.from('这不是图片，只是一段文字而已').toString('base64');
    const out = scenes.save(cfg, { name: '假的', dataUrl: 'data:image/png;base64,' + fake });
    assert.equal(out.ok, false);
    assert.match(out.error, /不是 jpg\/png/);
    assert.equal(scenes.list(cfg).length, 0);
  } finally {
    fsp.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ---------------- 4. 微信命令识别（「命令但没有发送」的根因）---------------- */

test('有动词、有拍照词、没动词的三种说法都要认成画图命令', () => {
  // 用户原话（2026-11-22 实测无反应）：整句里没有「拍一张/画一张」这种动词短语
  const r = extractCommand('你现在在干什么？反正自拍看看');
  assert.ok(r, '「反正自拍看看」这种说法必须能识别，否则一条都画不出来');
  assert.equal(r.type, 'draw');
  assert.match(r.arg, /自拍|干什么/, '整句要留给画图侧判断拍摄感');

  assert.equal((extractCommand('反正自拍看看') || {}).type, 'draw');
  assert.equal((extractCommand('自拍看看') || {}).type, 'draw');
  assert.equal((extractCommand('你在干什么呢，拍张照片看看') || {}).type, 'draw');
  assert.equal((extractCommand('拍张照看看') || {}).type, 'draw');
  assert.equal((extractCommand('拍张自拍') || {}).type, 'draw');
});

test('陈述句和否定句不能被误判成画图命令', () => {
  assert.equal(extractCommand('我今天拍了照片很好看'), null, '陈述句不能触发画图');
  assert.equal(extractCommand('这照片真好看'), null);
  assert.equal(extractCommand('不要自拍'), null, '否定句不能触发');
  assert.equal(extractCommand('你在干什么？'), null, '只问不拍，不该烧一张图的钱');
});

/* ---------------- 4b. 句首称呼（「深沉图没生成」的真实根因）---------------- */

// 2026-12-06 用户实测（POV-05）：用户原话是
//   「深海，给我画一张你在窗边看雨的样子，深沉一点的」
// 旧实现只认写死的「鲸鲸|鲸鱼娘|小鲸鲸|宝宝|宝贝」，而「深海」不是别名，
// 整句没被认成命令 → 掉进普通聊天 → 她回「深沉点的我记着了，画稿排明天下午吧」，
// 一张图都没画。这就是用户报的「提了深沉图却没生成」。
test('句首叫别的称呼也要能认出后面的画图命令', () => {
  for (const say of [
    '深海，给我画一张你在窗边看雨的样子，深沉一点的',
    '深海，画一张海边的',
    '阿鲸，画一张海边的',
    '小鲸，来一张深沉的图片',
  ]) {
    const r = extractCommand(say);
    assert.ok(r, `「${say}」应该识别成画图命令`);
    assert.equal(r.type, 'draw');
  }
  // 剥掉称呼后剩下的才是画面描述，称呼本身不能混进提示词
  const r = extractCommand('深海，给我画一张你在窗边看雨的样子，深沉一点的');
  assert.doesNotMatch(r.arg, /深海/, '称呼不该被当成画面内容');
  assert.match(r.arg, /窗边看雨/, '真正的画面描述要留下');
  assert.match(r.arg, /深沉/, '风格词也要留下');
});

test('普通的「称呼，」开头叙述不能被当成命令', () => {
  for (const say of ['今天，天气不错', '哈哈，你在干嘛', '好的，我去睡了', '我，觉得还行']) {
    assert.equal(extractCommand(say), null, `「${say}」不是命令`);
  }
});
