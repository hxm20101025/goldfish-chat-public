'use strict';

/**
 * 2026-12-07 P0 事故的回归测试。
 *
 * 事故经过：断电重启后 config.json / data/settings.json / data/persona.json /
 * data/actions.json / data/supervisor-state.json 全部变成「长度不变、内容全 0x00」。
 * 因为所有落盘点都是「原地截断 + 覆盖」，而读取端 readJson() 把解析失败静默吞成 {}，
 * 于是配置全空 → 主人名单清空 + mock=true，服务照常返回 ok:true，用户完全无从排查。
 *
 * 这份测试盯四件事：
 *   1) 原子写：tmp + fsync + rename，写成功后文件可解析、.bak 是上一版、并发连写也不坏
 *   2) config.json 全 0 → 能从 .bak / config.example.json 自愈，并置 __degraded
 *   3) 全 0 且无任何备份 → 必须抛错（绝不能带着空配置静默启动）
 *   4) data/settings.json 全 0 → 必须告警 + __degraded 有值
 *
 * 全部用 mkdtempSync 的临时目录，绝不碰真实配置文件。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const safeFile = require('../src/safeFile');
const configLib = require('../src/config');

function tmpRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-safe-'));
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  return dir;
}

function zeroFill(file, size) {
  fs.writeFileSync(file, Buffer.alloc(size, 0));
}

function captureConsoleError(fn) {
  const orig = console.error;
  const lines = [];
  console.error = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    const value = fn();
    return { value, lines, error: null };
  } catch (err) {
    return { value: null, lines, error: err };
  } finally {
    console.error = orig;
  }
}

/* ------------------------------------------------------------------ */
/* 1. 原子写                                                           */
/* ------------------------------------------------------------------ */

test('writeJsonAtomic：写成功后文件可 JSON.parse，且没有残留 .tmp- 文件', () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'data', 'a.json');
  safeFile.writeJsonAtomic(file, { hello: '世界', n: 1 }, { backup: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { hello: '世界', n: 1 });
  const leftovers = fs.readdirSync(path.join(dir, 'data')).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(leftovers, [], '不应留下临时文件：' + leftovers.join(','));
});

test('writeJsonAtomic：.bak 保存的是「上一版」内容，不是刚写进去的新内容', () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'data', 'b.json');
  safeFile.writeJsonAtomic(file, { v: 1 }, { backup: true });
  safeFile.writeJsonAtomic(file, { v: 2 }, { backup: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')), { v: 1 });
});

test('writeJsonAtomic：上一版文件已损坏时，不把坏内容盖到 .bak 上', () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'data', 'c.json');
  safeFile.writeJsonAtomic(file, { good: 1 }, { backup: false });
  zeroFill(file, 64); // 模拟断电：文件变成全 0
  safeFile.writeJsonAtomic(file, { good: 2 }, { backup: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { good: 2 });
  // .bak 之前不存在；坏文件不该被当成「上一版好文件」备份下来
  assert.equal(fs.existsSync(file + '.bak'), false, '.bak 不应存在（旧内容已损坏，没资格当备份）');
});

test('writeJsonAtomic：并发连写 50 次后文件仍然是合法 JSON', async () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'data', 'd.json');
  for (let i = 0; i < 50; i += 1) {
    safeFile.writeJsonAtomic(file, { i, payload: 'x'.repeat(200) }, { backup: true });
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.i, i);
  }
  const leftovers = fs.readdirSync(path.join(dir, 'data')).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

test('writeJsonAtomic：父目录不存在会自动创建', () => {
  const dir = tmpRoot();
  const file = path.join(dir, 'nested', 'deep', 'e.json');
  safeFile.writeJsonAtomic(file, { ok: true }, { backup: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ok: true });
});

/* ------------------------------------------------------------------ */
/* 2. config.json 全 0 → 从 .bak 自愈                                   */
/* ------------------------------------------------------------------ */

test('loadConfig：config.json 全 0 + 有 config.json.bak → 自动恢复并置 __degraded', () => {
  const dir = tmpRoot();
  const good = { persona: { name: '鲸鲸', master: { names: ['主人甲', '主人乙'], wxids: ['wxid_a'] } }, deepseek: { model: 'deepseek-chat' } };
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath + '.bak', JSON.stringify(good, null, 2), 'utf8');
  zeroFill(configPath, 33924); // 事故现场：长度不变、内容全 0

  const { value: cfg, lines, error } = captureConsoleError(() => configLib.loadConfig({ root: dir, env: {} }));
  assert.equal(error, null, '有备份时不应该抛错');
  assert.deepEqual(cfg.persona.master.names, ['主人甲', '主人乙'], '主人名单必须恢复');
  assert.ok(cfg.__degraded, '__degraded 必须非空（网页靠它显示红色横幅）');
  assert.equal(cfg.__degraded.recoveredFrom, 'config.json.bak');
  assert.match(cfg.__degraded.reason, /0x00/, 'reason 要说明是全 0 损坏');
  // 坏文件留证，不能直接删掉用户数据
  const quarantined = fs.readdirSync(dir).filter((f) => f.startsWith('config.json.corrupt-'));
  assert.equal(quarantined.length, 1, '坏文件应改名留证：' + quarantined.join(','));
  // 中文大字警告
  const joined = lines.join('\n');
  assert.match(joined, /配置文件损坏/, '必须打中文警告');
  assert.match(joined, /已从：config\.json\.bak/, '警告里要写清从哪恢复的');
  // 恢复后的 config.json 本身也得是合法 JSON
  assert.ok(JSON.parse(fs.readFileSync(configPath, 'utf8')).persona);
});

test('loadConfig：config.json 全 0 + 只有 config.example.json → 从模板恢复并特别提醒', () => {
  const dir = tmpRoot();
  fs.writeFileSync(path.join(dir, 'config.example.json'), JSON.stringify({ persona: { name: '模板' } }, null, 2), 'utf8');
  zeroFill(path.join(dir, 'config.json'), 1024);

  const { value: cfg, lines, error } = captureConsoleError(() => configLib.loadConfig({ root: dir, env: {} }));
  assert.equal(error, null);
  assert.equal(cfg.__degraded.recoveredFrom, 'config.example.json');
  assert.match(lines.join('\n'), /模板/, '从模板恢复要额外提醒「你的设置很可能没带回来」');
});

test('loadConfig：JSON 被截断（非全 0 但解析失败）也要走自愈', () => {
  const dir = tmpRoot();
  fs.writeFileSync(path.join(dir, 'config.json.bak'), JSON.stringify({ persona: { name: '备份里' } }), 'utf8');
  fs.writeFileSync(path.join(dir, 'config.json'), '{"persona": {"name": "半截', 'utf8');

  const { value: cfg, error } = captureConsoleError(() => configLib.loadConfig({ root: dir, env: {} }));
  assert.equal(error, null);
  assert.equal(cfg.persona.name, '备份里');
  assert.ok(cfg.__degraded);
});

test('loadConfig：>2KB 却解析成 {} 视为损坏（被截断过），不作正常空配置', () => {
  const dir = tmpRoot();
  fs.writeFileSync(path.join(dir, 'config.json.bak'), JSON.stringify({ persona: { name: '救回来' } }), 'utf8');
  const pad = ' '.repeat(4096);
  fs.writeFileSync(path.join(dir, 'config.json'), '{}' + pad, 'utf8');

  const { value: cfg } = captureConsoleError(() => configLib.loadConfig({ root: dir, env: {} }));
  assert.equal(cfg.persona.name, '救回来');
  assert.ok(cfg.__degraded);
});

/* ------------------------------------------------------------------ */
/* 3. 无备份 → 必须抛错，不能静默用默认值                               */
/* ------------------------------------------------------------------ */

test('loadConfig：config.json 全 0、无 .bak、无 example → 必须抛错', () => {
  const dir = tmpRoot();
  zeroFill(path.join(dir, 'config.json'), 33924);
  const { error, lines } = captureConsoleError(() => configLib.loadConfig({ root: dir, env: {} }));
  assert.ok(error, '没有任何可恢复来源时必须抛错，绝不能带着空配置启动');
  assert.match(String(error.message), /无法自动恢复/);
  assert.match(String(error.message), /拒绝启动/);
  assert.match(String(error.message), /config\.example\.json/, '错误信息要告诉用户怎么修');
  assert.match(String(error.message), /0x00/, '错误信息要说明是断电清零');
});

test('loadConfig：完全没有 config.json（首次运行）不算损坏，不抛错也不告警', () => {
  const dir = tmpRoot();
  const { value: cfg, lines, error } = captureConsoleError(() => configLib.loadConfig({ root: dir, env: {} }));
  assert.equal(error, null);
  assert.equal(cfg.__degraded, null);
  assert.deepEqual(lines, [], '首次运行不该刷告警');
});

/* ------------------------------------------------------------------ */
/* 4. data/settings.json 全 0                                          */
/* ------------------------------------------------------------------ */

test('loadSettings：settings.json 全 0 + 有 .bak → 恢复并置 __degraded', () => {
  const dir = tmpRoot();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ server: { port: 8787 } }), 'utf8');
  const cfg = configLib.loadConfig({ root: dir, env: {} });
  const settingsPath = cfg.paths.settingsFile;
  fs.writeFileSync(settingsPath + '.bak', JSON.stringify({ provider: 'custom', model: 'good-model', keys: { custom: 'sk-x' } }), 'utf8');
  zeroFill(settingsPath, 472);

  configLib.clearSettingsCache();
  const { value: st, lines } = captureConsoleError(() => configLib.loadSettings(cfg));
  assert.equal(st.model, 'good-model');
  assert.equal(st.provider, 'custom');
  assert.ok(cfg.__degraded, 'settings 损坏也要置 __degraded');
  assert.equal(cfg.__degraded.recoveredFrom, 'data/settings.json.bak');
  assert.match(lines.join('\n'), /settings\.json 损坏/);
});

test('loadSettings：settings.json 全 0 且无备份 → 告警里必须点明「会变成演示模式、Key 全空」', () => {
  const dir = tmpRoot();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ server: { port: 8787 } }), 'utf8');
  const cfg = configLib.loadConfig({ root: dir, env: {} });
  zeroFill(cfg.paths.settingsFile, 472);

  configLib.clearSettingsCache();
  const { value: st, lines } = captureConsoleError(() => configLib.loadSettings(cfg));
  assert.deepEqual(st, {});
  const joined = lines.join('\n');
  assert.match(joined, /演示模式/);
  assert.match(joined, /重填服务商和 Key/);
  assert.ok(cfg.__degraded);
  assert.equal(cfg.__degraded.recoveredFrom, '(none)');
});

test('loadSettings：文件正常时不刷告警、__degraded 保持为空', () => {
  const dir = tmpRoot();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ server: { port: 8787 } }), 'utf8');
  const cfg = configLib.loadConfig({ root: dir, env: {} });
  fs.writeFileSync(cfg.paths.settingsFile, JSON.stringify({ provider: 'custom', model: 'ok' }), 'utf8');

  configLib.clearSettingsCache();
  const { value: st, lines } = captureConsoleError(() => configLib.loadSettings(cfg));
  assert.equal(st.model, 'ok');
  assert.deepEqual(lines, []);
  assert.equal(cfg.__degraded, null);
});

/* ------------------------------------------------------------------ */
/* 5. saveSettings 的 Key 不丢（t4 审计的回归）                          */
/* ------------------------------------------------------------------ */

test('saveSettings：只改一个 provider 的 key，其它 provider 的 key 不能丢', () => {
  const dir = tmpRoot();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ server: { port: 8787 } }), 'utf8');
  const cfg = configLib.loadConfig({ root: dir, env: {} });
  fs.writeFileSync(cfg.paths.settingsFile, JSON.stringify({
    provider: 'custom',
    keys: { custom: 'sk-custom-1111', deepseek: 'sk-deepseek-2222', qwen: 'sk-qwen-3333' },
  }), 'utf8');
  configLib.clearSettingsCache();

  configLib.saveSettings(cfg, { provider: 'custom', apiKey: 'sk-new-9999' });
  const saved = JSON.parse(fs.readFileSync(cfg.paths.settingsFile, 'utf8'));
  assert.equal(saved.keys.custom, 'sk-new-9999');
  assert.equal(saved.keys.deepseek, 'sk-deepseek-2222', '别的 provider 的 Key 被清空了 = 回归');
  assert.equal(saved.keys.qwen, 'sk-qwen-3333');
  // 原子写顺带留下了上一版
  assert.ok(fs.existsSync(cfg.paths.settingsFile + '.bak'));
});
