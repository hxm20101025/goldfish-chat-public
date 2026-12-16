'use strict';
/**
 * 3.5.0 的升级点：表情包多标签 + 防重复 + 按情绪自动挑，语音引擎链 + 语气。
 * 这些行为大多在 src/stickers.js 里，桥接那半边用「源码里有没有这些东西」兜底。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stickers = require('../src/stickers');
const { loadConfig } = require('../src/config');

const root = path.resolve(__dirname, '..');
// 注意：loadConfig 收的是 { root, env }；直接传字符串会当成 root 用、env 走 process.env，
// 而且会把用户 config.json 里调过的 chance 一起读进来（之前因此误报「普通情况也发语音」）。
const config = loadConfig({ root, env: {} });
const dir = stickers.libraryDir(config);

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/** 复制一份 config，只改概率相关的几项，别被用户调过的值影响 */
function withChance({ sticker = 0, tts = 0, voiceReplyChance } = {}) {
  const cfg = JSON.parse(JSON.stringify(config));
  cfg.sticker = { ...cfg.sticker, chance: sticker };
  cfg.tts = { ...cfg.tts, chance: tts };
  if (voiceReplyChance !== undefined) cfg.tts.voiceReplyChance = voiceReplyChance;
  return cfg;
}

function freshLib() {
  return new stickers.StickerLibrary({ dir, recentLimit: 6 });
}

function baseOf(file) {
  return path.basename(String(file || ''));
}

test('tags.json 能给平铺的 GIF 挂多个标签（一张图当好几种情绪用）', () => {
  // 用临时素材库，不依赖用户会随手删改的 data/stickers
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-tags-'));
  fs.writeFileSync(path.join(tmp, '开心_02.gif'), GIF);
  fs.writeFileSync(path.join(tmp, '得意_03.gif'), GIF);
  fs.writeFileSync(path.join(tmp, 'tags.json'), JSON.stringify({
    '开心_02.gif': ['开心', '得意', '害羞'],
    '得意_03.gif': ['得意', '开心'],
  }));
  const lib = new stickers.StickerLibrary({ dir: tmp, recentLimit: 6 });
  const happy = lib.filesFor('开心').map(baseOf);
  assert.ok(happy.includes('开心_02.gif'), '「开心」里应该有 开心_02.gif');
  assert.ok(happy.includes('得意_03.gif'), 'tags.json 里的「开心」标签要生效');
  const file = lib.filesFor('开心').find((f) => baseOf(f) === '开心_02.gif');
  const tags = lib.tagsFor(file);
  assert.ok(tags.includes('开心'));
  assert.ok(tags.includes('得意'), '一张图应该能挂多个标签，实际 ' + tags.join('/'));
  assert.ok(tags.includes('害羞'));
});

test('平铺文件名里的词也会当标签，纯数字不算', () => {
  assert.deepStrictEqual(stickers.tagsFromFileName('开心_02.gif'), ['开心']);
  assert.deepStrictEqual(stickers.tagsFromFileName('生气-13.png'), ['生气']);
  assert.deepStrictEqual(stickers.tagsFromFileName('2026.gif'), []);
});

test('连着发同一档不会重样（recent 里记过就换一张）', () => {
  const lib = freshLib();
  const sent = [];
  for (let i = 0; i < 4; i += 1) {
    const plan = stickers.planAttachments({
      marks: [{ type: 'sticker', value: '开心' }],
      library: lib,
      config,
      rng: () => 0,
    });
    assert.strictEqual(plan.length, 1, '每次应该正好一个表情');
    sent.push(baseOf(plan[0].file));
  }
  assert.strictEqual(new Set(sent).size, 4, '四次要发四张不同的，实际 ' + sent.join(','));
});

test('没写标记时按回复内容挑表情（哈哈 → 开心）', () => {
  const lib = freshLib();
  const plan = stickers.planAttachments({
    marks: [],
    bubbles: ['哈哈哈哈笑死我了'],
    text: '哈哈哈哈笑死我了',
    library: lib,
    config: {
      ...config,
      tts: { ...config.tts, enabled: false },  // 只关心表情，把语音关掉免得 rng=0 连语音也补一条
      // 2026-11-27 修：这条以前会**随运行时间**飘红。原因是 sticker.useGenerated 默认开，
      // 且 rng()=0 恒小于 generatedChance(0.4) → 一定会去问 genGallery.pick()；
      // 而它只在「最近 generatedQuietMinutes(20) 分钟内刚画过照片」时才让位给素材库。
      // 于是：刚生成过一张图 → 这条挑到的是 image，测试断言的 sticker 就挂了
      // （排查本轮「图片生成失败」时我自己出过图，就把这条弄红了）。
      // 这里要测的是「按情绪挑表情包」本身，把生成图通道关掉才是确定的。
      sticker: { ...config.sticker, chance: 1, moodPick: true, useGenerated: false },
    },
    rng: () => 0,
  });
  assert.strictEqual(plan.length, 1);
  assert.strictEqual(plan[0].type, 'sticker');
  assert.strictEqual(plan[0].tag, '开心');
});

test('`|撒娇` 拆成语气、`|Serena` 拆成音色，两个一起写也行', () => {
  assert.deepStrictEqual(stickers.splitVoiceSpec('主人晚安|撒娇'), { text: '主人晚安', style: '撒娇', voice: '' });
  assert.deepStrictEqual(stickers.splitVoiceSpec('主人晚安|Serena'), { text: '主人晚安', style: '', voice: 'Serena' });
  assert.deepStrictEqual(stickers.splitVoiceSpec('晚安|困'), { text: '晚安', style: '困', voice: '' });
  const both = stickers.splitVoiceSpec('晚安|Serena|困');
  assert.strictEqual(both.text, '晚安');
  assert.strictEqual(both.style, '困');
  assert.strictEqual(both.voice, 'Serena');
});

test('语音标记里的语气会进 attachments，桥接直接拿来变调', () => {
  const lib = freshLib();
  const plan = stickers.planAttachments({
    marks: [{ type: 'voice', value: '主人你回来了|撒娇' }],
    library: lib,
    // 这条只关心语气，别让「自动补表情」掺进来（用户可能把 chance 调到 100%）
    config: withChance({ sticker: 0, tts: 0 }),
    rng: () => 0.99,
    isGroup: false,
  });
  assert.strictEqual(plan.length, 1);
  assert.strictEqual(plan[0].type, 'voice');
  assert.strictEqual(plan[0].text, '主人你回来了');
  assert.strictEqual(plan[0].style, '撒娇');
});

test('对方刚发过语音，她这次明显更愿意用语音回；群聊仍然不发', () => {
  const lib = freshLib();
  const chance = 0.5;   // 比 tts.chance(0.05) 大、比 voiceReplyChance(0.55) 小
  // 用固定概率，别跟着用户 config.json 里的值走
  const cfg = withChance({ sticker: 0, tts: 0.05, voiceReplyChance: 0.55 });
  const quiet = stickers.planAttachments({
    marks: [], bubbles: ['在的'], text: '在的', library: lib, config: cfg, rng: () => chance, isGroup: false,
  });
  assert.strictEqual(quiet.length, 0, '普通情况下这个概率不应该发语音');
  const eager = stickers.planAttachments({
    marks: [], bubbles: ['在的'], text: '在的', library: lib, config: cfg, rng: () => chance, isGroup: false, preferVoice: true,
  });
  assert.strictEqual(eager.length, 1);
  assert.strictEqual(eager[0].type, 'voice');
  const group = stickers.planAttachments({
    marks: [], bubbles: ['在的'], text: '在的', library: lib, config: cfg, rng: () => chance, isGroup: true, preferVoice: true,
  });
  assert.strictEqual(group.length, 0, '群聊默认不发语音');
});

test('提示词里教了语气怎么写，也教了收藏表情', () => {
  const block = stickers.promptBlock(config, freshLib());
  assert.match(block, /\[\[语音/);
  assert.match(block, /撒娇/);
  assert.match(block, /\[\[表情:收藏\]\]/);
});

test('桥接带上了语音引擎链、语气滤镜和自检入口', () => {
  const src = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');
  assert.match(src, /TTS_ENGINE = "auto"/);
  assert.match(src, /def tts_engine_order\(/);
  assert.match(src, /def _tts_sapi\(/);
  assert.match(src, /def _tts_edge\(/);
  assert.match(src, /asetrate/);
  assert.match(src, /"--list-tts"/);
  assert.match(src, /"--test-tts"/);
  assert.match(src, /"--tts-engine"/);
  assert.match(src, /"voice": is_voice/);
  // 服务端给的是具体文件，桥接不能再拿 tag 抢先
  assert.match(src, /att\.get\("file"\) or att\.get\("tag"\)/);
});

// ── 语音条按钮坐标（2026-11-13 修）────────────────────────────
// 以前 toolbar_buttons 认定「语音键 = 发送左边那个」，但微信 4.x 的工具栏右侧只剩
// 「输入框里的波形图标 + ↑发送」，真正的麦克风在最左边那组图标的末尾。
// 结果点了 161 次都是点波形图标，永远不会进入录音态（日志里 diff=0.00）。
test('工具栏识别只看左半边：右侧一开面板也不会认错（表情包也要用它）', () => {
  const src = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');
  // 老规则要求「这一行最右有块 > 0.86W」当发送按钮的证据；右侧一开搜一搜面板，
  // 发送按钮被挤到 0.70W，真工具栏行反而被排除 → 表情包和语音都发不出去。
  assert.doesNotMatch(src, /W \* 0\.86/, '不能再要求右端 0.86W 有块');
  assert.match(src, /0\.12 \* W/);
  assert.match(src, /0\.55 \* W/);
  // 麦克风 = 左边那组图标的最后一个（按间距分组的最后一组）
  assert.match(src, /groups\.sort\(key=lambda g: \(-len\(g\), g\[0\]\[0\]\)\)/);
  assert.match(src, /voice = ctr\(groups\[0\]\[-1\]\) if groups else int\(W \* 0\.30\)/);
  // 表情按钮仍然要单独算，不能再用 icons[0]
  assert.match(src, /def toolbar_emoji_x\(/);
  assert.doesNotMatch(src, /cx = \(icons\[0\]\[0\] \+ icons\[0\]\[1\]\) \/\/ 2/);
});

test('长回复自动转语音：超过 tts.longTextChars 就一定开口，且整段念', () => {
  const lib = freshLib();
  // 概率调成 0，确保语音只可能来自「长文本」这条规则
  const cfg = withChance({ sticker: 0, tts: 0 });
  cfg.tts.longTextChars = 20;
  cfg.tts.maxChars = 60;
  const long = '今天那个球拍的事情我帮你查了一下，25 磅对新手确实太硬了，先用 24 磅打一段时间，等手感稳了再往上加，不然手腕很容易伤';
  assert.ok(long.length > 20, '测试用的这句话得真的超阈值');
  const plan = stickers.planAttachments({
    marks: [], bubbles: [long], text: long, library: lib, config: cfg, rng: () => 0.99, isGroup: false,
  });
  assert.strictEqual(plan.length, 1, '长回复应该自动补一条语音');
  assert.strictEqual(plan[0].type, 'voice');
  assert.ok(plan[0].long, '要标记成 long，桥接据此知道这是整段念的');
  assert.ok(plan[0].text.length > cfg.tts.maxChars, '长文本不能只念前 maxChars 字，实际 ' + plan[0].text.length);
  // 短回复不受影响：概率为 0 时仍然不发
  const short = stickers.planAttachments({
    marks: [], bubbles: ['在的'], text: '在的', library: lib, config: cfg, rng: () => 0.99, isGroup: false,
  });
  assert.strictEqual(short.length, 0, '短回复不该被长文本规则带出来');
  // 阈值设 0 = 关掉这条规则
  cfg.tts.longTextChars = 0;
  const off = stickers.planAttachments({
    marks: [], bubbles: [long], text: long, library: lib, config: cfg, rng: () => 0.99, isGroup: false,
  });
  assert.strictEqual(off.length, 0, 'longTextChars=0 时这条规则要能关掉');
});

test('长回复整段念：服务端放宽了字数，桥接也不能再截回 60 字', () => {
  const src = fs.readFileSync(path.join(root, 'examples', 'wechatauto_bridge.py'), 'utf8');
  // 桥接侧的 60 字硬截是「转成语音却只念了开头」的真正元凶
  assert.match(src, /TTS_LONG_MAX_CHARS = 300/);
  assert.match(src, /def tts_synth\(text, voice=None, timeout=None, style=None, max_chars=None\)/);
  assert.match(src, /say_limit = max\(TTS_MAX_CHARS, TTS_LONG_MAX_CHARS\) if long else TTS_MAX_CHARS/);
  assert.match(src, /tts_synth\(say, voice=picked, style=style_key, max_chars=say_limit\)/);
  assert.match(src, /long=bool\(att\.get\("long"\)\)/);
});

test('模型失败时默认一句话都不说，不再把技术提示发到微信里', () => {
  const src = fs.readFileSync(path.join(root, 'src', 'bot.js'), 'utf8');
  // 默认 errorReply 为空 → 直接 ignore
  assert.match(src, /chat\.errorReply/);
  assert.match(src, /action: 'ignore', reason: 'llm_error'/);
  assert.doesNotMatch(
    src,
    /err instanceof LlmError \? err\.userMessage : '呜…深海线路打结了/,
    '不能再把 err.userMessage 直接发给对方'
  );
  const { DEFAULT_CONFIG } = require('../src/config');
  assert.strictEqual(DEFAULT_CONFIG.chat.errorReply, '', '默认必须是留空');
  assert.strictEqual(DEFAULT_CONFIG.tts.longTextChars, 40);
});
/* ---------------- 2026-11-21：语音 60 秒分段 + 文字语音同步发 ---------------- */

test('语音分段：长文本按标点切成 ≤200 字的几段，每段都在微信 60 秒上限内', () => {
  const { chunkVoiceText } = require('../src/stickers');
  const long = '主人我跟你说个事，今天画稿子画到手都快断了，'.repeat(30);
  assert.ok(long.length > 400);
  const pieces = chunkVoiceText(long, 200);
  assert.ok(pieces.length >= 3, '长文本要切成多段，不该是一整条');
  for (const p of pieces) {
    assert.ok(p.length <= 200, '每段都要 ≤200 字（约 50 秒，微信 60 秒上限内）');
    assert.ok(p.length > 0);
  }
  assert.equal(pieces.join(''), long.replace(/\s+/g, ''), '切完拼回去内容不丢');
  // 短文本不切
  assert.deepEqual(chunkVoiceText('主人晚安', 200), ['主人晚安']);
});

test('长回复转语音：文字不再重复发（语音念过就不打字），语音切成多段', async () => {
  const { planAttachments } = require('../src/stickers');
  const { Bot } = require('../src/bot');
  const { Store } = require('../src/memory');
  const { DEFAULT_CONFIG } = require('../src/config');
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  cfg.persona.master = { names: ['Master'], wxids: ['wxid_test_master'] };
  cfg.tts = { ...cfg.tts, enabled: true, chance: 0, longTextChars: 30 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-voice-sync-'));
  const store = new Store({ file: path.join(dir, 's.json'), limits: cfg.memory });
  const bot = new Bot({ now: () => new Date(), config: cfg, store, llm: { isMock: true, model: 'mock', reload() {}, describe() { return {}; } }, logger: null, mockChunkDelayMs: 0 });
  // 长回复（>30 字命中 longTextChars），拆不开（无标点）→ 走语音
  const long = '我'.repeat(280);
  const decision = { action: 'reply', key: 'k', msg: { chatId: 's1', chatType: 'private', senderId: 'u1', senderName: '小海' } };
  const bubbles = bot.finalize(decision, long);
  const voices = (decision.attachments || []).filter((a) => a && a.type === 'voice');
  assert.ok(voices.length >= 2, '280 字要切成 ≥2 段语音');
  // 2026-11-21 用户实测：文字一遍 + 语音又念一遍 = 重复，不行。
  assert.equal(bubbles.length, 0, '语音已念完整段，文字不再重复发');
  // 打开 alsoSendText 才「字幕 + 语音」都发
  cfg.tts = { ...cfg.tts, alsoSendText: true };
  const d2 = { action: 'reply', key: 'k2', msg: { chatId: 's1', chatType: 'private', senderId: 'u1', senderName: '小海' } };
  const b2 = bot.finalize(d2, long);
  assert.ok(b2.length > 0, 'alsoSendText=true 时文字要保留');
  fs.rmSync(dir, { recursive: true, force: true });
});
