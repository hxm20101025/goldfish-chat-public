'use strict';

/**
 * 原子写 + 读校验（2026-12-07 P0 事故修复）。
 *
 * 事故背景：2026-12-06 20:51 断电后，config.json / data/settings.json / data/persona.json /
 * data/actions.json / data/supervisor-state.json 全部变成「长度不变、内容全是 0x00」。
 * 原因是所有落盘点都是「原地截断 + 覆盖」：
 *
 *     fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8')
 *
 * 断电瞬间只要文件长度（元数据）落了盘、数据块没落盘，磁盘上留下的就是一片 0。
 * 而读取端 readJson() 又把解析失败静默吞成 {}，于是「全 0 → 空配置 → 主人名单清空 +
 * mock=true 演示模式」，服务还照常报 ok:true，用户完全无从排查。
 *
 * 这里做两件事：
 *   1) writeJsonAtomic：写临时文件 → fsync → rename 覆盖（同卷 rename 是原子的），
 *      并且成功写之后把「上一版好文件」复制成 <file>.bak，供下次自愈用。
 *   2) readJsonStrict：把「文件不存在 / 全是 0 / JSON 坏了」区分出来，交给调用方决定
 *      自愈还是报错，绝不再静默返回 {}。
 */

const fs = require('node:fs');
const path = require('node:path');

let seq = 0;

/** 内容是不是「整片 0 字节」（断电事故的特征） */
function isZeroFilled(buf) {
  if (!buf || !buf.length) return false;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

/** 这份字节能不能当成「上一版好文件」存成 .bak */
function looksHealthyJson(buf) {
  if (!buf || !buf.length) return false;
  if (isZeroFilled(buf)) return false;
  try {
    const v = JSON.parse(String(buf).replace(/^\uFEFF/, ''));
    return v !== null && typeof v === 'object';
  } catch {
    return false;
  }
}

/**
 * 读 JSON 并如实报告问题，不再把错误吞掉。
 * @returns {{exists:boolean,size:number,value:any,error:Error|null,zeroFilled:boolean,emptyObject:boolean}}
 */
function readJsonStrict(file) {
  const out = { exists: false, size: 0, value: null, error: null, zeroFilled: false, emptyObject: false };
  if (!file) {
    out.error = new Error('没有传入文件路径');
    return out;
  }
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    if (err && err.code !== 'ENOENT') out.error = err;
    return out;
  }
  out.exists = true;
  out.size = buf.length;
  if (isZeroFilled(buf)) {
    out.zeroFilled = true;
    out.error = new Error('文件内容全是 0x00（断电/崩溃后典型损坏）：' + file);
    return out;
  }
  const text = String(buf).replace(/^\uFEFF/, '').trim();
  if (!text) {
    out.error = new Error('文件是空的：' + file);
    return out;
  }
  try {
    out.value = JSON.parse(text);
  } catch (err) {
    out.error = new Error('JSON 解析失败（' + file + '）：' + (err && err.message));
    return out;
  }
  out.emptyObject = out.value && typeof out.value === 'object' &&
    !Array.isArray(out.value) && Object.keys(out.value).length === 0;
  return out;
}

/**
 * 原子写 JSON。
 * @param {string} file
 * @param {any} obj
 * @param {{indent?:number, backup?:boolean, trailingNewline?:boolean}} opts
 */
function writeJsonAtomic(file, obj, opts = {}) {
  const { indent = 2, backup = true, trailingNewline = false } = opts;
  if (!file) throw new Error('writeJsonAtomic: 缺少文件路径');
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const text = JSON.stringify(obj, null, indent) + (trailingNewline ? '\n' : '');
  seq += 1;
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, text, 'utf8');
    try {
      fs.fsyncSync(fd);
    } catch {
      /* 某些文件系统不支持 fsync，退化为普通写，不阻断保存 */
    }
    fs.closeSync(fd);
    fd = null;
    // 备份「上一版好文件」：只有旧内容确实是合法 JSON 才备份，
    // 免得把一份已经损坏的文件盖到 .bak 上，让自愈拿到坏备份。
    if (backup && fs.existsSync(file)) {
      try {
        const prev = fs.readFileSync(file);
        if (looksHealthyJson(prev)) fs.copyFileSync(file, file + '.bak');
      } catch {
        /* 备份失败不影响本次写入 */
      }
    }
    fs.renameSync(tmp, file);
    return file;
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * 把一份字节原样落盘（也走 tmp+rename，用于二进制/文本快照）。
 * @param {string} file
 * @param {any} data
 * @param {string|{encoding?:string,mode?:number}} [opts] 兼容旧调用：传字符串当 encoding
 */
function writeFileAtomic(file, data, opts) {
  if (!file) throw new Error('writeFileAtomic: 缺少文件路径');
  const o = typeof opts === 'string' || opts === undefined || opts === null
    ? { encoding: opts || '' }
    : opts;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  seq += 1;
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
  let fd = null;
  try {
    // 2026-12-07：口令文件要 0o600（以前是 writeFileSync(file, token, {mode:0o600})）。
    // tmp 文件在 open 时就把权限定死，rename 之后权限跟着走。
    const flags = o.mode ? 'w' : 'w';
    fd = o.mode ? fs.openSync(tmp, flags, o.mode) : fs.openSync(tmp, flags);
    if (o.encoding) fs.writeFileSync(fd, data, o.encoding);
    else fs.writeFileSync(fd, data);
    try { fs.fsyncSync(fd); } catch { /* ignore */ }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    return file;
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

module.exports = {
  isZeroFilled,
  looksHealthyJson,
  readJsonStrict,
  writeJsonAtomic,
  writeFileAtomic,
};
