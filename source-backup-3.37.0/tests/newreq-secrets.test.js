'use strict';

/**
 * 新需求 1：出包 / 上传副本不得带真实 API Key。
 * 覆盖：共用扫描模块的真/假判定、release-check 与 build-release 的 gate 接线、scrub 脚本默认只报告。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const scan = require('../scripts/lib/secret-scan');

test('凭据扫描：真 Key 判定（sk- + 32hex / sk-ws- / sk-proj-，长 hex）', () => {
  // 拼出来，避免测试夹具里出现会被扫描 gate 当成真 Key 的字面量
  const real = [
    'sk-' + 'c1df81989aed41b2891d2d19d7f5c7b8',
    'sk-ws-' + 'H.YIPHYLmJcU.MEYCIQCP8Ac4t8j2qWAHCOEhNRzN_d2Tau_uRUFPDmTPJSSfhQIhAK7br',
    'sk-proj-' + 'QpZx9LmN4RtYvB7KdW2FhJ6SgT3AcUe',
  ];
  for (const k of real) assert.equal(scan.isRealCredential(k), true, k + ' 应判为真 Key');
  const synthetic = [
    'sk-test-not-real', 'sk-dashscope-shared-123456', 'sk-abcdefgh12345678',
    'sk-should-not-pass', 'sk-secret-1234567890', 'sk-curlimportfixture000000000001',
  ];
  for (const k of synthetic) assert.equal(scan.isRealCredential(k), false, k + ' 是测试夹具');
});

test('凭据扫描：目录扫描能定位真 Key、行号、并区分占位符', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'newreq-scan-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ apiKey: 'sk-' + 'c1df81989aed41b2891d2d19d7f5c7b8' }));
  fs.writeFileSync(path.join(dir, 'test.js'), 'const k = "sk-test-not-real";\n');
  try {
    const r = scan.scanDir(dir);
    const real = scan.realFindings(r);
    assert.equal(real.length, 1, '只有一把真 Key');
    assert.equal(real[0].file, 'config.json');
    assert.equal(real[0].line, 1);
    assert.match(real[0].token, /sk-c1df/);
    assert.ok(r.findings.some((f) => !f.real && f.file === 'test.js'), '占位符应被记录但不算真');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('build-release.ps1：扩展排除 + 暂存/zip 双重凭据 gate', () => {
  const t = fs.readFileSync(path.join(root, 'scripts', 'build-release.ps1'), 'utf8');
  for (const dir of ['_audit', '.workbuddy', '_backup_', 'newlife']) {
    assert.ok(t.includes(dir), '/XD 要排除 ' + dir);
  }
  for (const file of ['config.before.json', 'config.now.json', '*.bak', '*.zip']) {
    assert.ok(t.includes(file), '/XF 要排除 ' + file);
  }
  assert.match(t, /secret-scan\.js.*--fail-on-real/, '暂存目录要跑凭据 gate');
  assert.match(t, /zip 里有.*Key|可疑真实 Key/, 'zip 复核也要扫真 Key');
});

test('release-check.js：--release 分支接凭据扫描，命中真 Key 会 exit(1)', () => {
  const t = fs.readFileSync(path.join(root, 'scripts', 'release-check.js'), 'utf8');
  assert.match(t, /const release = argv\.includes\('--release'\)/, '--release 分支');
  assert.match(t, /require\('\.\/lib\/secret-scan'\)/, '复用共用扫描模块');
  assert.match(t, /scan\.scanDir\(root\)/, '扫当前工作树');
  assert.match(t, /发布树无真实凭据/, '有 check 项');
});

test('scrub-secrets.ps1：默认只报告，-Apply 才替换，替换前打印清单', () => {
  const t = fs.readFileSync(path.join(root, 'scripts', 'scrub-secrets.ps1'), 'utf8');
  assert.match(t, /\[switch\]\$Apply/, '要有 -Apply 开关');
  assert.match(t, /if \(-not \$Apply\)/, '默认分支');
  assert.match(t, /没有改动任何文件/, '默认不改动');
  assert.match(t, /将要改动以下文件/, '替换前打印清单');
  assert.match(t, /secret-scan\.js/, '共用判定模块');
});

test('项目源码与测试夹具里没有真实 sk- Key（config.json 真密钥不在扫描范围）', () => {
  // 注意：config.json / data/ / 备份目录含用户本地真 Key，按约定不扫、也不改；
  // 这里只验证「会进发布包的源码/测试」不漏真 Key。
  for (const d of ['src', 'web', 'scripts', 'tools', 'examples', 'docs', 'tests']) {
    const r = scan.scanDir(path.join(root, d));
    const real = scan.realFindings(r);
    assert.equal(real.length, 0, d + ' 里有真 Key：' + real.map((f) => f.file + ':' + f.line).join(', '));
  }
});
