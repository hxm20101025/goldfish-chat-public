#!/usr/bin/env node
'use strict';

/**
 * 看图自检：拿内置的测试图真调一次视觉模型，验证「看图」整条链路通不通。
 *
 * 用法：
 *   node scripts/vision-selftest.js          # 用 config.json / data/settings.json 里的 Key
 *
 * 「一键修复并自检.bat」会把它和语音合成、语音识别、微信发送的检查放到一起跑。
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

// config.json 不存在时先补一份（跟 server.js 启动时的行为一致）
const configFile = path.join(root, 'config.json');
if (!fs.existsSync(configFile) && fs.existsSync(path.join(root, 'config.example.json'))) {
  fs.copyFileSync(path.join(root, 'config.example.json'), configFile);
}

const { loadConfig, loadSettings } = require('../src/config');
const vision = require('../src/vision');

async function main() {
  const config = loadConfig({ root });
  const st = vision.status(config);
  console.log('看图模型：' + (st.model || 'glm-4v-flash') + '，Key：' + (st.configured ? '已配置（' + st.keyMasked + '）' : '未配置'));
  if (!st.configured) {
    console.error('✗ 没有看图 Key：网页右上角「设置」→「图片识别 · 看图 API Key」填智谱的 Key（open.bigmodel.cn，免费额度够用）');
    process.exit(1);
  }
  const t0 = Date.now();
  try {
    const text = await vision.describe(config, {
      imageBase64: vision.TEST_IMAGE,
      mime: 'image/png',
      prompt: '这张图是什么颜色？只回答颜色。',
    });
    const cost = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`✓ 看图正常（${cost}s）：模型回答「${String(text).slice(0, 40)}」`);
    process.exit(0);
  } catch (err) {
    console.error('✗ 看图失败：' + ((err && err.message) || err));
    process.exit(1);
  }
}

main();
