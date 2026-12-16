'use strict';

/**
 * 密钥引用解析（2026-11-27）
 *
 * 目标：config.json / data/settings.json 里不再放明文 Key，只放引用：
 *   "apiKey": "env:DASHSCOPE_API_KEY"
 *   "apiKey": "file:secrets/openai.key"
 * 也兼容 "${ENV:NAME}" / "${FILE:path}" 写法。
 *
 * 设计边界：
 *   - 这里只做「引用 → 内存值」的解析，不写盘、不外发、不打印明文；
 *   - 明文旧配置仍然能用（source=config），但会在诊断里标明 config，提醒轮换；
 *   - 掩码统一只露后 4 位，避免 sk-* Key 被前 5 后 4 泄露大半。
 */

const fs = require('node:fs');
const path = require('node:path');

const ENV_REF_RE = /^(?:env:|\$\{ENV:)([A-Za-z_][A-Za-z0-9_]*)\}?$/i;
const FILE_REF_RE = /^(?:file:|\$\{FILE:)(.+?)\}?$/i;

function maskSecret(value) {
  const s = String(value == null ? '' : value);
  if (!s) return '';
  if (s.length <= 8) return '****';
  return '****' + s.slice(-4);
}

function isSecretRef(value) {
  const s = String(value == null ? '' : value).trim();
  return ENV_REF_RE.test(s) || FILE_REF_RE.test(s);
}

function fileRefPath(ref, root) {
  const raw = String(ref || '').trim();
  const absolute = path.isAbsolute(raw) ? raw : path.join(String(root || process.cwd()), raw);
  return path.resolve(absolute);
}

/**
 * 解析单个密钥值。
 * @returns {{value:string, source:string, present:boolean, masked:string, ref:string}}
 */
function resolveSecret(value, { root = process.cwd(), env = process.env } = {}) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return { value: '', source: 'none', present: false, masked: '', ref: '' };

  const envMatch = raw.match(ENV_REF_RE);
  if (envMatch) {
    const name = envMatch[1];
    const v = String((env && env[name]) || '').trim();
    return { value: v, source: 'env:' + name, present: Boolean(v), masked: maskSecret(v), ref: raw };
  }

  const fileMatch = raw.match(FILE_REF_RE);
  if (fileMatch) {
    const target = fileRefPath(fileMatch[1], root);
    let v = '';
    try {
      v = fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, '').trim();
    } catch {
      v = '';
    }
    return {
      value: v,
      source: 'file:' + String(fileMatch[1]).trim(),
      present: Boolean(v),
      masked: maskSecret(v),
      ref: raw,
    };
  }

  // 没有引用前缀 = 旧明文配置，照常生效，但诊断里要标出来让用户去轮换
  return { value: raw, source: 'config', present: true, masked: maskSecret(raw), ref: '' };
}

function getByPath(obj, dotted) {
  let cur = obj;
  for (const part of String(dotted || '').split('.')) {
    if (!part || cur === null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function setByPath(obj, dotted, value) {
  const parts = String(dotted || '').split('.').filter(Boolean);
  if (!parts.length) return false;
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const p = parts[i];
    if (p === '__proto__' || p === 'constructor' || p === 'prototype') return false;
    if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) cur[p] = {};
    cur = cur[p];
  }
  const last = parts[parts.length - 1];
  if (last === '__proto__' || last === 'constructor' || last === 'prototype') return false;
  cur[last] = value;
  return true;
}

const DEFAULT_SECRET_PATHS = [
  'deepseek.apiKey',
  'vision.apiKey',
  'voice.apiKey',
  'tts.apiKey',
  'tts.customApiKey',
  'moments.imageApiKey',
  'image.apiKey',
  'gateway.wechat.inboundToken',
  'gateway.douyin.inboundToken',
  'admin.spell',
];

function refPathOf(dotted) {
  const s = String(dotted || '');
  const i = s.lastIndexOf('.');
  return i < 0 ? s + 'Ref' : s.slice(0, i + 1) + s.slice(i + 1) + 'Ref';
}

/**
 * 把配置里的密钥引用解析成内存值，并记录来源。
 * 注意：只改内存对象；config.json 仍保存引用本身，不会被写成明文。
 */
function resolveConfigSecrets(config, { paths = DEFAULT_SECRET_PATHS, root, env } = {}) {
  const baseRoot = root || (config && config.root) || process.cwd();
  const baseEnv = env || (config && config.env) || process.env;
  const sources = {};

  for (const dotted of paths) {
    const refPath = refPathOf(dotted);
    const refRaw = getByPath(config, refPath);
    const literalRaw = getByPath(config, dotted);

    let chosen = null;
    if (String(refRaw || '').trim()) {
      chosen = resolveSecret(refRaw, { root: baseRoot, env: baseEnv });
      if (!chosen.present && String(literalRaw || '').trim() && !isSecretRef(literalRaw)) {
        // 引用文件/环境变量还没导入时，旧明文值先继续工作，但诊断会同时记 missingRef
        const fallback = resolveSecret(literalRaw, { root: baseRoot, env: baseEnv });
        fallback.missingRef = chosen.source;
        chosen = fallback;
      }
    } else {
      chosen = resolveSecret(literalRaw, { root: baseRoot, env: baseEnv });
    }

    sources[dotted] = {
      source: chosen.source,
      present: chosen.present,
      masked: chosen.masked,
      ...(chosen.missingRef ? { missingRef: chosen.missingRef } : {}),
    };
    if (chosen.present && chosen.value !== literalRaw) setByPath(config, dotted, chosen.value);
  }

  if (config && typeof config === 'object') config._secretSources = sources;
  return sources;
}

module.exports = {
  maskSecret,
  isSecretRef,
  resolveSecret,
  resolveConfigSecrets,
  getByPath,
  setByPath,
  refPathOf,
  DEFAULT_SECRET_PATHS,
};
