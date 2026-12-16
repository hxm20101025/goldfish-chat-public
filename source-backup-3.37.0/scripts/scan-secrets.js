'use strict';

/**
 * 脱敏密钥扫描（2026-11-27）
 *
 * 只输出「文件 / 行号 / 类型 / 后 4 位 / 来源类别」，绝不打印明文。
 * 用法：
 *   node scripts/scan-secrets.js
 *   node scripts/scan-secrets.js --root "D:\\whale-girl-3.2.1-full" --json
 */

const fs = require('node:fs');
const path = require('node:path');

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'runtime', 'newlife',
  '_backup_20261106', '_backup_20261115-093207',
]);
const TEXT_EXT = new Set([
  '.json', '.js', '.mjs', '.cjs', '.py', '.md', '.txt', '.log',
  '.html', '.ps1', '.bat', '.env', '.yml', '.yaml', '.example',
]);
const MAX_FILE_BYTES = 6 * 1024 * 1024;

const API_KEY_RE = /sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}/g;
const TOKEN_ASSIGN_RE = /\b(inboundToken|outboundToken|webhookToken|verify_token|token|api[_-]?key)\b\s*["']?\s*[:=]\s*["']([^"'\r\n]{8,})["']/gi;
const REF_RE = /["']((?:env|file):[^"'\r\n]+)["']/gi;

function mask(value) {
  const s = String(value || '');
  if (!s) return '';
  if (s.length <= 8) return '*'.repeat(s.length);
  return '****' + s.slice(-4);
}

function isSafePlaceholder(value) {
  const s = String(value || '').trim();
  return !s || /^(change-me|your[_-]?|xxx+|placeholder|example|secret-token|dy-token|w$)/i.test(s)
    || /^(env|file):/i.test(s) || /^\$\{(ENV|FILE):/i.test(s);
}

function walk(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (!TEXT_EXT.has(ext) && !/^config\.json(\.|$)/i.test(entry.name)) continue;
    try {
      if (fs.statSync(full).size > MAX_FILE_BYTES) continue;
      const lines = fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/);
      lines.forEach((line, idx) => {
        const lineNo = idx + 1;
        let m;
        API_KEY_RE.lastIndex = 0;
        while ((m = API_KEY_RE.exec(line))) {
          out.push({ file: path.relative(rootDir, full).replace(/\\/g, '/'), line: lineNo, kind: 'api-key', masked: mask(m[0]) });
        }
        TOKEN_ASSIGN_RE.lastIndex = 0;
        while ((m = TOKEN_ASSIGN_RE.exec(line))) {
          const val = m[2];
          if (isSafePlaceholder(val)) continue;
          out.push({ file: path.relative(rootDir, full).replace(/\\/g, '/'), line: lineNo, kind: 'token-assignment', field: m[1], masked: mask(val) });
        }
        REF_RE.lastIndex = 0;
        while ((m = REF_RE.exec(line))) {
          out.push({ file: path.relative(rootDir, full).replace(/\\/g, '/'), line: lineNo, kind: 'secret-ref', masked: m[1].slice(0, 60) });
        }
      });
    } catch { /* 读不了的文件跳过，不猜内容 */ }
  }
}

const argv = process.argv.slice(2);
const rootArg = argv.includes('--root') ? argv[argv.indexOf('--root') + 1] : process.cwd();
const asJson = argv.includes('--json');
const rootDir = path.resolve(rootArg);
const hits = [];
walk(rootDir, hits);

if (asJson) {
  process.stdout.write(JSON.stringify({ root: rootDir, count: hits.length, hits }, null, 2) + '\n');
} else {
  const byFile = new Map();
  for (const h of hits) {
    if (!byFile.has(h.file)) byFile.set(h.file, []);
    byFile.get(h.file).push(h);
  }
  process.stdout.write(`脱敏扫描：${hits.length} 处命中，${byFile.size} 个文件（不输出明文）\n`);
  for (const [file, list] of byFile) {
    const kinds = [...new Set(list.map((x) => x.kind))].join('/');
    process.stdout.write(`- ${file}  [${kinds}]  行 ${list.slice(0, 8).map((x) => x.line).join(',')}${list.length > 8 ? '…' : ''}\n`);
  }
}
