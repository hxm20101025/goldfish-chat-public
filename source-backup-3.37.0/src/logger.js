'use strict';

/**
 * 极简日志：控制台彩色输出 + 可选文件追加。
 * 不依赖任何第三方库。
 */
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };
const COLORS = {
  debug: '\x1b[90m',
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
  reset: '\x1b[0m',
};

/**
 * 2026-11-26 第二轮审计修复（R2-05）：日志没有轮转。
 *
 * 实测 data 目录里 whale.log 已经 1.04MB、wechat-bridge-4x.log 4.56MB，
 * 而且从代码看是 createWriteStream(flags:'a') 一路追加、永不封顶 ——
 * 这台机器是长期挂着跑的，几个月后就是几百 MB，出问题时想翻日志反而找不到。
 *
 * 这里加最小可用的一套：写之前看一眼当前大小，超过上限就把当前文件改名成
 * `<名字>.1`（只留一个历史文件，更老的直接覆盖），然后重开一个空的。
 * 不引入任何依赖，也不改调用方。
 */
const MAX_LOG_BYTES = 8 * 1024 * 1024; // 8MB 一个文件，留一份 .1，最多 16MB

function createLogger({ level = 'info', file = null, maxBytes = MAX_LOG_BYTES } = {}) {
  let stream = null;
  let bytes = 0; // 自己数：createWriteStream 是异步缓冲的，statSync 看到的还是 0
  let writes = 0;

  function openStream() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // 启动时把已有内容的大小算进基线，否则重启一次计数就归零、永远轮不到
      try { bytes = fs.statSync(file).size; } catch { bytes = 0; }
      stream = fs.createWriteStream(file, { flags: 'a' });
      stream.on('error', () => { stream = null; });
    } catch {
      stream = null;
    }
  }

  /**
   * 轮转。用 appendFileSync 做这件事，不用 writeStream —— 试过 writeStream.end()
   * 再 rename 的写法，异步窗口里写进来的行会直接丢（实测 900 行只落盘 300 多行）。
   * 日志量本来就不大（一天几千行），同步写完全够，换来「一行不丢」。
   */
  function rotateIfNeeded() {
    if (!file || !maxBytes || bytes < maxBytes) return;
    try {
      if (stream) { try { stream.end(); } catch { /* ignore */ } stream = null; }
      const bak = file + '.1';
      try { fs.rmSync(bak, { force: true }); } catch { /* ignore */ }
      try { fs.renameSync(file, bak); } catch { /* 改不了就继续追加，不阻断日志 */ }
    } finally {
      openStream();
    }
  }

  if (file) openStream();
  const threshold = LEVELS[level] ?? LEVELS.info;

  function emit(lv, args) {
    if ((LEVELS[lv] ?? 0) < threshold) return;
    const ts = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date());
    const text = args
      .map((a) => (typeof a === 'string' ? a : util.inspect(a, { depth: 3, colors: false, breakLength: 120 })))
      .join(' ');
    const line = `[${ts}] ${lv.toUpperCase().padEnd(5)} ${text}`;
    if (process.stdout.isTTY) {
      process.stdout.write(`${COLORS[lv] || ''}${line}${COLORS.reset}\n`);
    } else {
      console.log(line);
    }
    if (stream) {
      const buf = line + '\n';
      bytes += Buffer.byteLength(buf);
      // 用 appendFileSync：写入立即落盘，轮转时不会丢半行。
      // 日志是低频率操作（几秒一条），同步写带来的开销可以忽略。
      try { fs.appendFileSync(file, buf); } catch { /* 写不进去就算了，不能因为日志把服务搞挂 */ }
      writes += 1;
      if (writes % 200 === 0) rotateIfNeeded();
    }
  }

  return {
    debug: (...a) => emit('debug', a),
    info: (...a) => emit('info', a),
    warn: (...a) => emit('warn', a),
    error: (...a) => emit('error', a),
    level,
    close() {
      if (stream) { stream.end(); stream = null; }
    },
  };
}

module.exports = { createLogger, LEVELS };
