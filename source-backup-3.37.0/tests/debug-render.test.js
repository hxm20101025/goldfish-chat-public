// 调试台渲染自检：配置里的每一项都得在页面上真有一个输入控件。
//
// 背景（3.12.0 修过的坑）：web/debug.html 的 renderForm 只渲染 config 里
// 【真实存在】的键。以前 DEFAULT_CONFIG 漏写了 persona.stylePreset /
// group.mutedGroups 等 13 个键的默认值，代码里在用、META 里也有中文名，
// 但在调试台里根本不显示，用户以为改不了。光校验「有中文名」抓不到这类问题，
// 必须真把 renderForm 跑一遍、数一数渲染出了几个 data-path。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

/** 最小 DOM 桩：够 renderForm 跑完就行 */
function makeDom() {
  const store = new Map();
  const makeEl = (id) => ({
    id,
    value: '',
    checked: false,
    dataset: {},
    style: {},
    innerHTML: '',
    textContent: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    appendChild() {},
    addEventListener() {},
    setAttribute() {},
    getAttribute: () => null,
    focus() {},
    click() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const document = {
    getElementById: (id) => {
      if (!store.has(id)) store.set(id, makeEl(id));
      return store.get(id);
    },
    querySelector: () => makeEl('q'),
    querySelectorAll: () => [],
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
    body: makeEl('body'),
  };
  return { document, store };
}

/** 把配置对象拍平成叶子键列表 */
function leaves(obj, prefix, acc) {
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith('_')) continue;
    const p = prefix ? prefix + '.' + k : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) leaves(v, p, acc);
    else acc.push(p);
  }
  return acc;
}

test('调试台：配置里的每一项都真渲染出了输入控件（不是只有中文名）', () => {
  const config = require(path.join(ROOT, 'src', 'config.js')).loadConfig({ root: ROOT, env: {} });
  const html = fs.readFileSync(path.join(ROOT, 'web', 'debug.html'), 'utf8');
  const full = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)][0][1];

  // 页尾有一段自启 IIFE（拉 /api/* 渲染概览），和 renderForm 无关，
  // 留着它会在测试结束后继续跑、抛 unhandledRejection。切掉。
  const cut = full.lastIndexOf('\n(async () => {');
  assert.ok(cut > 0, 'debug.html 结构变了：没找到页尾的自启块，这个自检要跟着改');
  const script = full.slice(0, cut);

  const { document } = makeDom();
  const sandbox = {
    document,
    // 页尾有个自启 IIFE 会读 location.hash / localStorage / navigator.clipboard，
    // 少一个就会在测试结束后抛 unhandledRejection。这里是渲染自检，不是浏览器，
    // 桩给够让那段跑完就行。
    location: { hash: '', href: '', reload() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    window: { addEventListener() {}, location: { hash: '', href: '', reload() {} } },
    console,
    // 页尾自启 IIFE 会拉 /api/settings、/api/config、/api/state、/api/sessions 并渲染概览，
    // 喂一份形状够用的假数据，让它整段跑完（跑不完就会在测试结束后抛 unhandledRejection）。
    fetch: async (url) => ({
      ok: true,
      json: async () => {
        const u = String(url);
        if (u.includes('/api/settings')) return { providers: {} };
        if (u.includes('/api/config')) return {};
        return { ok: true, llm: {}, sessions: [], messages: [] };
      },
    }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout,
    clearTimeout,
    confirm: () => true,
    alert() {},
    prompt: () => '',
    // 页尾自启 IIFE 里还有 loadConfig/loadState/loadSessions，fetch 桩能喂饱它们
    encodeURIComponent,
    decodeURIComponent,
    JSON,
    Math,
    Date,
    Promise,
  };
  sandbox.$ = document.getElementById;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(script, ctx, { filename: 'debug.html' });

  // renderForm 不返回值，它把 HTML 写进 #cfgForm
  ctx.renderForm(config);
  const out = String(document.getElementById('cfgForm').innerHTML || '');
  assert.ok(out.length > 1000, '调试台没渲染出内容');

  const paths = [...out.matchAll(/data-path="([^"]+)"/g)].map((m) => m[1]);
  const ids = [...out.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(paths.length > 200, '渲染出的控件太少：' + paths.length);

  // 不能有重复 id / 重复 data-path（同一项渲染两遍 = 页面上的重复设置）
  const dupPath = [...new Set(paths.filter((p, i) => paths.indexOf(p) !== i))];
  const dupId = [...new Set(ids.filter((p, i) => ids.indexOf(p) !== i))];
  assert.deepEqual(dupPath, [], '这些键在页面上渲染了两遍：' + dupPath.join(', '));
  assert.deepEqual(dupId, [], '页面上有重复 id：' + dupId.join(', '));

  // 除了运行时路径和自绘表格，每个叶子键都得有控件
  const JSON_SET = new Set([...vm.runInContext('JSON_FIELDS', ctx)]);
  const SKIP_TOP = vm.runInContext('SKIP_TOP', ctx);
  const missing = leaves(config, '', []).filter((p) => {
    if (p === 'provider') return false; // 提到最上面的「服务商」块里单独渲染
    if (JSON_SET.has(p)) return false;
    if (SKIP_TOP.has(p.split('.')[0])) return false; // paths/root/configExists 等运行时路径
    const parts = p.split('.');
    if (parts[0] === 'profile' && parts[1] === 'recovery' && parts[2] === 'rules') return false; // 自绘表格
    return !paths.includes(p);
  });
  assert.deepEqual(missing, [], '这些设置项在调试台里渲染不出来（用户改不了）：' + missing.join(', '));
});

test('调试台：3.12.0 新增的设置项都在，且只有一个入口（不重复设置）', () => {
  const root = ROOT;
  const pages = ['index.html', 'debug.html', 'profiles.html', 'persona.html', 'tts.html', 'stickers.html', 'accounts.html'];
  const read = (p) => fs.readFileSync(path.join(root, 'web', p), 'utf8');

  // 这些是本次新增的键，只该出现在调试台的 META 里
  const onlyDebug = [
    'tts.customUrl', 'tts.customApiKey', 'tts.customVoice',
    'group.importantChance', 'group.mutedGroups',
    'persona.stylePreset', 'persona.styleText', 'persona.emotions',
    'persona.proactive', 'persona.opinions', 'persona.customPrompt',
  ];
  for (const key of onlyDebug) {
    const hits = pages.filter((p) => read(p).includes(key));
    assert.deepEqual(hits, ['debug.html'], key + ' 应该在调试台里改一次就够，实际出现在：' + hits.join(', '));
  }

  // 群聊那几项是两个入口改同一个值：聊天页设置面板 + 调试台。
  // 调试台的说明里必须写明「两边改的是同一项」，不然用户以为是两个不同的开关。
  const debug = read('debug.html');
  const crossPage = {
    'group.requireAt': 'requireAt',
    'group.freeChat': 'freeChat',
    'group.freeChatChance': 'freeChance',
    'group.importantChance': 'importantChance',
  };
  const index = read('index.html');
  for (const [key, id] of Object.entries(crossPage)) {
    assert.ok(index.includes('id="' + id + '"'), '聊天页设置面板缺 ' + id);
    const line = debug.split('\n').find((l) => l.trim().startsWith("'" + key + "'"));
    assert.ok(line, '调试台 META 缺 ' + key);
    assert.match(line, /两边改的是同一项|也在聊天页/, key + ' 的说明没写清它和聊天页同一个开关');
  }

  // 聊天页那句「这几项会写进 config.json」得说对数量
  assert.match(index, /这四项会写进 config\.json/, '群聊规则现在是四项（含重要回复概率），文案要跟着改');
});
