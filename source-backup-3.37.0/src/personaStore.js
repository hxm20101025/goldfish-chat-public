'use strict';

/**
 * 主人通过微信「魔咒」调整的人设/能力，持久化在 data/persona.json。
 * 启动时合并进 config，改完立即生效，重启也保留。
 */
const fs = require('node:fs');
const path = require('node:path');
// 2026-12-07 P0：原子写（断电后 data/persona.json 被清零的事故）
const safeFile = require('./safeFile');

const FILE_NAME = 'persona.json';

function fileFor(config) {
  try {
    // 账号切换时 server 会把 paths.personaFile 指到当前账号的 persona.json
    return (config.paths && config.paths.personaFile) || path.join(config.paths.dataDir, FILE_NAME);
  } catch {
    return '';
  }
}

function load(config) {
  const file = fileFor(config);
  if (!file) return {};
  const res = safeFile.readJsonStrict(file);
  if (!res.error && res.value && typeof res.value === 'object') return res.value;
  if (!res.exists) return {};
  // 2026-12-07 P0：以前这里静默返回 {}，断电把 persona.json 写成全 0 后，
  // 主人名单 / 拉黑名单 / 人设全部悄悄消失。现在先试 .bak，救不回来就大声告警。
  const bak = safeFile.readJsonStrict(file + '.bak');
  if (bak.exists && !bak.error && bak.value && typeof bak.value === 'object') {
    try { safeFile.writeJsonAtomic(file, bak.value, { backup: false }); } catch { /* 用备份里的值继续跑 */ }
    console.error([
      '',
      '='.repeat(78),
      '⚠️  data/persona.json 损坏，已从 persona.json.bak 恢复',
      '='.repeat(78),
      '   文件：' + file,
      '   问题：' + (res.error ? res.error.message : '内容不是对象'),
      '   影响：主人名单 / 拉黑名单 / 人设快照会丢，请复查一遍。',
      '='.repeat(78),
      '',
    ].join('\n'));
    return bak.value;
  }
  console.error([
    '',
    '='.repeat(78),
    '⚠️  data/persona.json 损坏且没有可用备份，已退回默认人设',
    '='.repeat(78),
    '   文件：' + file,
    '   问题：' + (res.error ? res.error.message : '内容不是对象'),
    '   影响：主人名单（persona.master.names）可能变空 → 主人专属命令全部失灵，',
    '         她也会「不认主人」。请到网页设置 / 调试台重新确认主人名单。',
    '='.repeat(78),
    '',
  ].join('\n'));
  return {};
}

function save(config, patch) {
  const file = fileFor(config);
  // 以当前生效值为底，避免“只改了一半”把别的设置冲掉（也兼容没有写文件权限的环境）
  const base = {
    preset: config.persona && config.persona.stylePreset,
    text: config.persona && config.persona.styleText,
    emoji: config.persona && config.persona.emojiLevel,
    privateMaxChars: config.chat && config.chat.privateMaxChars,
    groupMaxChars: config.chat && config.chat.groupMaxChars,
    links: config.links ? config.links.enabled !== false : undefined,
    freeChat: config.group ? Boolean(config.group.freeChat) : undefined,
    mutedGroups: config.group && Array.isArray(config.group.mutedGroups) ? config.group.mutedGroups : undefined,
    historyTurns: config.chat ? config.chat.historyTurns : undefined,
    groupHistoryTurns: config.chat ? config.chat.groupHistoryTurns : undefined,
    emotions: config.persona ? config.persona.emotions !== false : undefined,
    proactive: config.persona ? config.persona.proactive !== false : undefined,
    opinions: config.persona ? config.persona.opinions !== false : undefined,
    masterRoast: config.persona ? Boolean(config.persona.masterRoast) : undefined,
    name: config.persona ? config.persona.name : undefined,
    age: config.persona ? config.persona.age : undefined,
    job: config.persona ? config.persona.job : undefined,
    appearance: config.persona ? config.persona.appearance : undefined,
    personality: config.persona ? config.persona.personality : undefined,
    background: config.persona ? config.persona.background : undefined,
    customPrompt: config.persona ? config.persona.customPrompt : undefined,
    // 账号：每个人物自己怎么称呼主人 / 和主人是什么关系
    ownerCall: config.persona ? config.persona.ownerCall : undefined,
    masterRelation: config.persona ? config.persona.masterRelation : undefined,
    // 别名跟着人物一起走
    aliases: config.persona && Array.isArray(config.persona.aliases) ? config.persona.aliases : undefined,
    // 主人控制：不理谁 / 谁都不理（微信里一句话就能改，网页 /profiles 也读同一份）
    blockedPeople: config.control && Array.isArray(config.control.blockedPeople)
      ? config.control.blockedPeople.slice() : undefined,
    refuseAll: config.control ? Boolean(config.control.refuseAll) : undefined,
  };
  for (const k of Object.keys(base)) if (base[k] === undefined) delete base[k];
  const next = { ...base, ...load(config), ...patch };
  // 清掉空值，保持文件干净
  for (const [k, v] of Object.entries(next)) {
    if (v === '' || v === null || v === undefined) delete next[k];
  }
  if (file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // 原子写：以前是原地 writeFileSync，断电会留下「长度不变、内容全 0」的 persona.json，
      // 启动时 load() 把损坏吞成 {}，主人名单/拉黑名单就静默清空了。
      safeFile.writeJsonAtomic(file, next, { backup: true });
    } catch {
      /* 测试环境可能没有目录权限，忽略 */
    }
  }
  apply(config, next);
  return next;
}

const DEFAULTS = {
  preset: '',
  text: '',
  emoji: '正常',
  privateMaxChars: 140,
  groupMaxChars: 70,
  historyTurns: 200,
  groupHistoryTurns: 150,
  links: true,
  freeChat: false,
  mutedGroups: [],
  emotions: true,
  proactive: true,
  opinions: true,
  name: '鲸鲸',
  age: 23,
  job: '自由职业',
  appearance: '蓝紫色渐变长卷发，白色蕾丝女仆头饰＋两侧蓝色蝴蝶结，鲸鳍形状的耳朵；深藏青长袖女仆连衣裙配白色荷叶边围裙（围裙正中绣一只蓝鲸），裙摆是星空纹；背后一个大白蝴蝶结，蓝色鲸尾从裙后伸出来；白袜配深蓝玛丽珍鞋。',
  personality: '温柔但有点小倔，嘴硬心软，慢热；熟了话很多，会害羞、会怼人、会犯懒、偶尔 emo。',
  background: '因为头像和玩偶全是鲸鱼，朋友开玩笑叫你「鲸鱼娘」，你也就认了。',
  ownerCall: '主人',
  masterRelation: '',
  aliases: ['鲸鲸', '小鲸娘', '鲸娘', '深鲸娘', '鲸鱼娘', '小鲸'],
  blockedPeople: [],
  refuseAll: false,
};

function clear(config) {
  const file = fileFor(config);
  if (file) {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }
  apply(config, { ...DEFAULTS });
  return {};
}

/**
 * 把存档合并进 config（提示词 / 长度 / 能力开关都从这里读）
 *
 * 2026-12-10 P0（verifier round2 发现的级联 bug）：这个函数以前是「用默认值补全所有字段」，
 * 于是只要重放一次 persona.json（账号切换、config.json 热重载、网页保存设置），
 * 用户写在 config.json 里的值就被冲回默认：
 *   privateMaxChars 321 → 140、historyTurns 123 → 200、links.enabled false → true、
 *   emotions/proactive/opinions false → true ……
 * 修复原则和下面 blockedPeople 那段一样：**persona.json 里有这个键才覆盖，没有就保持 config 的值**。
 * 启动时行为不变（启动时 config 来自 config.json，本来就该被 persona.json 盖），
 * 变的是「persona.json 没写的字段不再被补成默认值」。
 */
function apply(config, data) {
  data = data || {};
  if (!config.persona) config.persona = {};
  // 明确给了才覆盖（preset/text/emoji 允许被命令改成空串 = 恢复默认）
  if (data.preset !== undefined) config.persona.stylePreset = data.preset || '';
  if (data.text !== undefined) config.persona.styleText = data.text || '';
  if (data.emoji !== undefined) config.persona.emojiLevel = data.emoji || '';

  if (!config.chat) config.chat = {};
  if (data.privateMaxChars !== undefined) {
    const n = Number(data.privateMaxChars);
    if (n > 0) config.chat.privateMaxChars = Math.max(1, Math.min(2000, n));
  }
  if (config.chat.privateMaxChars === undefined) config.chat.privateMaxChars = 140;
  if (data.groupMaxChars !== undefined) {
    const n = Number(data.groupMaxChars);
    if (n > 0) config.chat.groupMaxChars = Math.max(1, Math.min(2000, n));
  }
  if (config.chat.groupMaxChars === undefined) config.chat.groupMaxChars = 70;

  if (!config.links) config.links = {};
  if (data.links !== undefined) config.links.enabled = Boolean(data.links);
  if (config.links.enabled === undefined) config.links.enabled = true;

  if (!config.group) config.group = {};
  if (data.freeChat !== undefined) config.group.freeChat = Boolean(data.freeChat);
  if (Array.isArray(data.mutedGroups)) config.group.mutedGroups = data.mutedGroups.slice();
  if (!Array.isArray(config.group.mutedGroups)) config.group.mutedGroups = [];
  if (data.historyTurns !== undefined) {
    const ht = Number(data.historyTurns);
    if (ht > 0) config.chat.historyTurns = Math.max(4, Math.min(400, ht));
  }
  if (!(Number(config.chat.historyTurns) > 0)) config.chat.historyTurns = 200;
  if (data.groupHistoryTurns !== undefined) {
    const ght = Number(data.groupHistoryTurns);
    if (ght > 0) config.chat.groupHistoryTurns = Math.max(2, Math.min(300, ght));
  }
  if (!(Number(config.chat.groupHistoryTurns) > 0)) config.chat.groupHistoryTurns = 150;
  // 保存条数必须覆盖模型窗口及本轮输入/回复，避免面板设了 100 实际只剩 40。
  if (!config.memory) config.memory = {};
  config.memory.maxMessages = Math.min(500, Math.max(Number(config.memory.maxMessages) || 160, config.chat.historyTurns + 2, config.chat.groupHistoryTurns + 2));
  // 开关类：只有 persona.json 明确写了才覆盖（以前 data 里没有就是 true，会把用户在网页上关掉的又打开）
  if (data.emotions !== undefined) config.persona.emotions = data.emotions !== false;
  if (config.persona.emotions === undefined) config.persona.emotions = true;
  // 主人被骂时她能不能还嘴（默认关；开了就允许毒舌互怼，但不许真脏字）
  if (data.masterRoast !== undefined) config.persona.masterRoast = Boolean(data.masterRoast);
  if (config.persona.masterRoast === undefined) config.persona.masterRoast = false;
  if (data.proactive !== undefined) config.persona.proactive = data.proactive !== false;
  if (config.persona.proactive === undefined) config.persona.proactive = true;
  if (data.opinions !== undefined) config.persona.opinions = data.opinions !== false;
  if (config.persona.opinions === undefined) config.persona.opinions = true;
  for (const k of ['name', 'job', 'appearance', 'personality', 'background']) {
    if (data[k] !== undefined) config.persona[k] = String(data[k] || '');
  }
  if (data.age !== undefined) config.persona.age = Number(data.age) || 23;
  if (data.customPrompt !== undefined) config.persona.customPrompt = String(data.customPrompt || '');
  // 账号：怎么称呼主人 / 和主人是什么关系（每个账号可以不一样）
  if (data.ownerCall !== undefined) config.persona.ownerCall = String(data.ownerCall || '');
  if (data.masterRelation !== undefined) config.persona.masterRelation = String(data.masterRelation || '');
  // aliases 只在明确给了非空数组时覆盖（新建账号、改名时都会带上）
  if (Array.isArray(data.aliases) && data.aliases.length) {
    config.persona.aliases = data.aliases.map((x) => String(x).trim()).filter(Boolean).slice(0, 12);
  }
  // 主人控制：不理谁 / 谁都不理。
  //「明确给了才覆盖」——重启时 persona.json 里没有这两项，
  //  不能把 config.json 里手工写的名单冲掉。
  if (!config.control) config.control = {};
  if (Array.isArray(data.blockedPeople)) {
    config.control.blockedPeople = data.blockedPeople.map((x) => String(x).trim()).filter(Boolean).slice(0, 100);
  }
  if (data.refuseAll !== undefined) config.control.refuseAll = Boolean(data.refuseAll);
  return config;
}

function summary(config) {
  return {
    preset: config.persona.stylePreset || '',
    text: config.persona.styleText || '',
    emoji: config.persona.emojiLevel || '正常',
    privateMaxChars: config.chat.privateMaxChars,
    groupMaxChars: config.chat.groupMaxChars,
    links: config.links.enabled !== false,
    freeChat: Boolean(config.group.freeChat),
    mutedGroups: Array.isArray(config.group.mutedGroups) ? config.group.mutedGroups.slice() : [],
    historyTurns: config.chat.historyTurns,
    groupHistoryTurns: config.chat.groupHistoryTurns,
    emotions: config.persona.emotions !== false,
    proactive: config.persona.proactive !== false,
    opinions: config.persona.opinions !== false,
    masterRoast: Boolean(config.persona.masterRoast),
    name: config.persona.name,
    age: config.persona.age,
    job: config.persona.job,
    appearance: config.persona.appearance,
    personality: config.persona.personality,
    background: config.persona.background,
    customPrompt: config.persona.customPrompt || '',
    ownerCall: config.persona.ownerCall || '',
    masterRelation: config.persona.masterRelation || '',
    aliases: Array.isArray(config.persona.aliases) ? config.persona.aliases.slice() : [],
    blockedPeople: Array.isArray(config.control && config.control.blockedPeople)
      ? config.control.blockedPeople.slice() : [],
    refuseAll: Boolean(config.control && config.control.refuseAll),
  };
}

module.exports = { load, save, clear, apply, summary };
