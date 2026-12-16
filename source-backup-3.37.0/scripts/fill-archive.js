'use strict';

/**
 * 读取聊天记录，逐个人跑「从对话整理」，把人物档案（称呼 / 外号 / 看法 / 小事 /
 * 好感 / 信任 / 眼光）填起来。复用了 bot.js 里 _runInsight 同一套归纳器（profiler +
 * DeepSeek），只是离线跑一遍、把结果直接写进 data/profiles.json。
 *
 * 用法（在项目根目录）：
 *   node scripts/fill-archive.js [wxid1 wxid2 ...]   # 不传则填档案里所有人
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { loadConfig } = require('../src/config');
const { DeepSeekClient } = require('../src/llm');
const { ProfileBook } = require('../src/profiles');
const { MemoryCurve } = require('../src/ebbinghaus');
const profiler = require('../src/profiler');
const noteSync = require('../src/noteSync');

function collectMessages(sessionEntries, person) {
  const uid = String(person.uid || '');
  const name = String(person.name || '');
  const picked = [];
  for (const [key, sess] of sessionEntries) {
    const msgs = Array.isArray(sess && sess.messages) ? sess.messages : [];
    const joined = uid
      ? msgs.some((m) => m && m.role === 'user' && String(m.uid || '') === uid)
      : msgs.some((m) => m && m.role === 'user' && String(m.name || '') === name);
    if (!joined) continue;
    // 群里鲸鲸的回复可能是在回别人，混进来会让模型认错「谁是谁」；群聊只收这个人自己的话
    const isGroup = /:g:/.test(String(key || ''));
    for (const m of msgs) {
      if (!m || !m.text) continue;
      if (m.role === 'assistant') {
        if (!isGroup) picked.push({ role: 'assistant', name: '鲸鲸', text: m.text, ts: m.ts });
        continue;
      }
      const isPerson = uid ? String(m.uid || '') === uid : String(m.name || '') === name;
      if (isPerson) picked.push({ role: 'user', name: String(m.name || name), text: m.text, ts: m.ts });
    }
  }
  picked.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return picked;
}

function describePatch(patch) {
  const bits = [];
  if (patch.address) bits.push('称呼=' + patch.address);
  if (Array.isArray(patch.nicknames) && patch.nicknames.length) bits.push('外号=' + patch.nicknames.join('/'));
  if (patch.tagline) bits.push('简写=' + patch.tagline.slice(0, 12));
  if (patch.opinion) bits.push('看法=' + patch.opinion.slice(0, 12));
  if (patch.gaze) bits.push('眼光=' + patch.gaze);
  if (Array.isArray(patch.notes) && patch.notes.length) bits.push('小事+' + patch.notes.length);
  if (patch.affinityDelta) bits.push('好感' + (patch.affinityDelta > 0 ? '+' : '') + patch.affinityDelta);
  if (patch.trustDelta) bits.push('信任' + (patch.trustDelta > 0 ? '+' : '') + patch.trustDelta);
  return bits.join(' · ') || '无变化';
}

async function main() {
  const onlyUids = process.argv.slice(2);
  const config = loadConfig({ root: ROOT });
  const logger = { info: console.log, warn: console.warn, error: console.error, debug: () => {} };
  const llm = new DeepSeekClient({ config, logger });
  if (llm.isMock) {
    console.error('没有可用的 API Key，走不了真模型。请在网页「设置」里填一把 Key。');
    process.exit(1);
  }
  console.log('模型：', llm.providerLabel, llm.model);

  const profileBook = new ProfileBook({ file: config.paths.profilesFile, config: config.profile, logger });
  const curve = new MemoryCurve({ file: config.paths.memoryCurveFile, config: config.memoryCurve, logger });
  curve.onForget = (item) => noteSync.onCurveForgetNote(profileBook, item);

  const store = JSON.parse(fs.readFileSync(config.paths.storeFile, 'utf8'));
  const sessionEntries = Object.entries(store.sessions || {});

  let people = profileBook.list();
  if (onlyUids.length) {
    people = people.filter((p) => onlyUids.includes(p.uid) || onlyUids.includes(p.id));
  }
  console.log('要整理', people.length, '个人\n');

  for (const person of people) {
    const picked = collectMessages(sessionEntries, person);
    const userLines = picked.filter((m) => m.role === 'user');
    if (userLines.length < 2) {
      console.log(`· ${person.name}（${person.uid || person.id}）：对话不足 ${userLines.length} 条，跳过`);
      continue;
    }
    const recent = picked.slice(-40);
    try {
      const { system, turns } = profiler.buildPrompt(person, recent);
      const raw = await llm.complete({ system, turns, maxTokens: 320 });
      const patch = profiler.parse(raw);
      if (!patch) {
        console.log(`· ${person.name}：这段对话没归纳出东西`);
        continue;
      }
      profileBook.applyInsight(person.id, patch);
      try {
        const refreshed = profileBook.get(person.id);
        if (refreshed) noteSync.syncNotesToCurve({ profileBook, curve, person: refreshed, logger });
      } catch (e) { /* ignore */ }
      profileBook.touchInsight(person.id);
      console.log(`· ${person.name}：${describePatch(patch)}`);
    } catch (err) {
      console.warn(`· ${person.name}：归纳失败 ${err && err.message}`);
    }
  }

  profileBook.close();
  curve.close();
  console.log('\n完成，档案已落盘到 data/profiles.json');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
