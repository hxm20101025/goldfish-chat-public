'use strict';

/**
 * 能力中心（Provider Capability Hub）
 * =================================
 *
 * 解决的问题（用户 2026-12-06 提的）：
 *   「如果我切换新的语音 API 了之后怎么办？像图生图套什么模型、模型 API 自主导入这种，
 *     你想想办法完完全全设计。」
 *
 * 以前的毛病：每一项能力（聊天 / 画图 / 语音合成 / 语音识别 / 看图）各自存自己的 Key，
 * 各写各的回退链。同一个阿里云百炼的 Key 要在 4 个地方各填一遍；换一家服务商之后，
 * 旧的 Key 会被「借」去别家（拿阿里云 Key 打火山接口），报英文错，用户完全看不懂。
 *
 * 现在的规则（只有一套，全项目共用）：
 *   ① Key 跟着「服务商」走，不跟着「能力」走。
 *      在 data/settings.json 里存一份 providerKeys = { dashscope: 'sk-…', ark: '…', ... }。
 *      同一家的 Key 只填一次，聊天 / 画图 / TTS / ASR / 看图 全部自动共用。
 *   ② 每项能力自己挑「用哪一家 + 哪个模型」。
 *   ③ 解析 Key 的顺序固定、可解释：
 *        本能力自己的显式字段（apiKey / apiKeyRef）
 *     →  本服务商的 providerKeys
 *     →  本服务商自己的环境变量
 *     →  （只有显式打开 allowLegacyFallback 才允许）旧的同家字段
 *     永远不跨家借 Key。借错了会在报错里直说「你是拿 X 家的 Key 打 Y 家接口」。
 *   ④ 换服务商 = 改一个下拉框。换完之后：
 *        - 模型名自动填该家的默认模型（如果原来那个名字这家没有）
 *        - Key 自动用这家存过的那把（没存过就明确告诉你「这家还没填 Key」）
 *        - 尺寸 / 音色这类参数按这家的合法取值自动纠正
 *   ⑤ 「导入」：粘贴一段 JSON（也可以是别处导出的配置 / 一段 curl）就能把
 *      { 服务商, baseUrl, 模型, Key } 一次性灌进来，Key 直接进 providerKeys。
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolveSecret, maskSecret } = require('./secrets');

/* ------------------------------------------------------------------ */
/* 一、Key 服务商（谁家的 Key）                                        */
/* ------------------------------------------------------------------ */

/**
 * 同一个服务商的 id 在不同能力里叫法不一样，这里统一。
 * qwen 是聊天侧的叫法，dashscope 是画图/TTS/ASR 侧的叫法 —— 其实是同一把阿里云百炼 Key。
 */
const PROVIDER_ALIAS = {
  qwen: 'dashscope',
  dashscope: 'dashscope',
  ark: 'ark',
  volcengine: 'ark',
  doubao: 'ark',
  openai: 'openai',
  zhipu: 'zhipu',
  bigmodel: 'zhipu',
  glm: 'zhipu',
  deepseek: 'deepseek',
  siliconflow: 'siliconflow',
  ollama: 'ollama',
  custom: 'custom',
};

const KEY_PROVIDERS = {
  dashscope: {
    label: '阿里云百炼（通义千问 / 万相画图 / qwen-tts / qwen-asr，共用一把 Key）',
    short: '阿里云百炼',
    env: ['DASHSCOPE_API_KEY'],
    console: 'https://bailian.console.aliyun.com/',
    hint: 'sk- 开头。这一把 Key 同时管：聊天（兼容模式）、万相画图、语音合成、语音识别。',
  },
  ark: {
    label: '火山方舟（Seedream 画图 / 豆包视频）',
    short: '火山方舟',
    env: ['ARK_API_KEY', 'VOLCENGINE_API_KEY'],
    console: 'https://console.volcengine.com/ark',
    hint: '火山引擎控制台的「API Key 管理」里建。注意：阿里云的钱充不到这里，两个账号是分开的。',
  },
  openai: {
    label: 'OpenAI（gpt-image-1）',
    short: 'OpenAI',
    env: ['OPENAI_API_KEY'],
    console: 'https://platform.openai.com/api-keys',
    hint: 'sk- 或 sk-proj- 开头。国内直连多数要代理，连不上是网络问题不是 Key 问题。',
  },
  zhipu: {
    label: '智谱 AI（GLM 聊天 / GLM-4V 看图，一把 Key 通用）',
    short: '智谱',
    env: ['ZHIPU_API_KEY'],
    console: 'https://bigmodel.cn/usercenter/apikeys',
    hint: '形如 xxxx.yyyy。GLM-4-Flash 和 GLM-4V-Flash 都免费，看图默认用它。',
  },
  deepseek: {
    label: 'DeepSeek 官方（聊天）',
    short: 'DeepSeek',
    env: ['DEEPSEEK_API_KEY'],
    console: 'https://platform.deepseek.com/api_keys',
    hint: 'sk- 开头。只有聊天和「朋友圈文字」用它，不管画图/语音。',
  },
  siliconflow: {
    label: '硅基流动 SiliconFlow（聊天 / 部分画图）',
    short: '硅基流动',
    env: ['SILICONFLOW_API_KEY'],
    console: 'https://cloud.siliconflow.cn/account/ak',
    hint: '注册送额度。模型名带斜杠，例如 Qwen/Qwen2.5-7B-Instruct。',
  },
  ollama: {
    label: '本地 Ollama（不需要 Key，数据不出本机）',
    short: 'Ollama',
    env: [],
    needsKey: false,
    console: 'https://ollama.com/download',
    hint: '地址默认 http://127.0.0.1:11434/v1，不用填 Key。',
  },
  custom: {
    label: '自定义 / 中转站（任意 OpenAI 兼容接口）',
    short: '自定义',
    env: [],
    console: '',
    hint: '填接口地址和模型名。本地或内网地址会自动免 Key。',
  },
};

function normalizeProviderId(id) {
  const s = String(id || '').trim().toLowerCase();
  return PROVIDER_ALIAS[s] || s;
}

/* ------------------------------------------------------------------ */
/* 二、能力清单（系统里有哪几种「用模型的地方」）                      */
/* ------------------------------------------------------------------ */

/**
 * 每项能力：配置前缀（config.json 里那段）、支持哪些服务商、每家默认模型 / 可选模型 / 参数。
 * 新增一项能力只要往这里加一条，页面和接口会自动出现，不用再改前端。
 */
const CAPABILITIES = {
  chat: {
    id: 'chat',
    label: '聊天模型',
    icon: '💬',
    hint: '她说话用的模型。换服务商后模型名会自动换成这家的默认款。',
    configPrefix: null,           // 聊天走 data/settings.json 的 provider/model/baseUrl
    settingsKeys: ['provider', 'model', 'baseUrl'],
    providers: {
      deepseek: { model: 'deepseek-chat', models: ['deepseek-chat', 'deepseek-reasoner'] },
      zhipu: { model: 'glm-4-flash', models: ['glm-4-flash', 'glm-4-air', 'glm-4-plus'] },
      siliconflow: {
        model: 'Qwen/Qwen2.5-7B-Instruct',
        models: ['Qwen/Qwen2.5-7B-Instruct', 'Qwen/Qwen2.5-14B-Instruct', 'deepseek-ai/DeepSeek-V3', 'THUDM/glm-4-9b-chat'],
      },
      dashscope: { model: 'qwen-flash', models: ['qwen-flash', 'qwen-plus', 'qwen-turbo', 'qwen-max'] },
      ollama: { model: 'qwen2.5:7b', models: ['qwen2.5:7b', 'qwen2.5:14b', 'qwen3:8b', 'deepseek-r1:7b', 'glm4:9b', 'llama3.1:8b'] },
      custom: { model: '', models: [] },
    },
    baseUrls: {
      deepseek: 'https://api.deepseek.com',
      zhipu: 'https://open.bigmodel.cn/api/paas/v4',
      siliconflow: 'https://api.siliconflow.cn/v1',
      dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ollama: 'http://127.0.0.1:11434/v1',
      custom: '',
    },
  },

  image: {
    id: 'image',
    label: '画图模型',
    icon: '🎨',
    hint: '给她画照片用。万相走「图生图」（能参考本人照片和场景照），方舟/OpenAI 走文生图。',
    configPrefix: 'image',
    providers: {
      dashscope: {
        model: 'wanx2.1-t2i-turbo',
        // 2026-12-15 加档位（用户拍板）：新增 qwen-image 系列供选（更便宜），但
        // 请求体兼容性未实测——选后先试一张，报错换回 turbo；默认仍是 wanx2.1-t2i-turbo。
        models: ['wanx2.1-t2i-turbo', 'wanx2.1-t2i-plus', 'wan2.2-t2i-flash', 'qwen-image-3.0', 'qwen-image-3.0-pro', 'qwen-image-2.1-turbo', 'qwen-image-2.1-pro'],
        i2iModel: 'wan2.5-i2i-preview',
        // 2026-12-06 实测修复（S1「要能自己控制用哪个模型」）：
        //   原来这里还列了 'wanx2.1-imageedit'，但那一款走的是另一套请求体
        //   （必填 function + base_image_url），和 wan2.5 的
        //   input.images / parameters 格式不兼容 —— 用户在页面选它，
        //   每次出图都是 400「The following fields are required: function,
        //   base_image_url」。只列真正能跑的，别再给一个必错的选项。
        i2iModels: ['wan2.5-i2i-preview'],
        size: '1024*1024',
        // 2026-12-09 实测修复（S1「我要能控制它用什么模型」的尺寸一栏）：
        //   原来还列了 '1536*1024' 和 '1024*1536'，但万相的硬限制是
        //   **宽和高都必须落在 512~1440**（实跑 /api/image/draw 直接 400：
        //   `画画失败：Either width or height should be between 512 and 1440.`，
        //   证据 _audit/team/image/03-draw.json → T2I-plus-1024x1536）。
        //   也就是说这两档从上线起就是「选了必错」的坑，小白照着下拉选就翻车。
        //   只留下实跑通过的三档（1280*720 / 720*1280 均有 pixel 校验证据）。
        sizes: ['1024*1024', '1280*720', '720*1280'],
        note: '支持参考照（本人三张）+ 场景图，出图最像她。尺寸用「*」分隔。qwen-image 系列更便宜但需先试一张（报错换回 turbo）。',
      },
      ark: {
        model: 'doubao-seedream-4-0-250828',
        models: ['doubao-seedream-4-0-250828', 'doubao-seedream-3-0-t2i-250415'],
        size: '1K',
        sizes: ['1K', '2K', '4K'],
        note: '支持多图参考（人物三张 + 场景照）。尺寸写 1K / 2K / 4K。',
      },
      openai: {
        model: 'gpt-image-1',
        models: ['gpt-image-1', 'dall-e-3'],
        size: '1024x1024',
        sizes: ['1024x1024', '1536x1024', '1024x1536'],
        note: '只吃文字提示词，不支持参考照片。尺寸用「x」分隔，只有这三档。',
      },
    },
    baseUrls: {
      dashscope: '',
      ark: '',
      openai: '',
    },
  },

  tts: {
    id: 'tts',
    label: '语音合成（她开口说话）',
    icon: '🗣️',
    hint: '把文字变成语音条。换家之后音色名要跟着换（每家音色不通用）。',
    configPrefix: 'tts',
    providers: {
      dashscope: {
        model: 'qwen3-tts-flash',
        models: ['qwen3-tts-flash'],
        engine: 'dashscope',
        voices: ['Cherry', 'Serena', 'Chelsie', 'Ethan'],
        note: '官方四个音色，大小写写错会自动纠正。',
      },
      edge: {
        model: '',
        models: [],
        engine: 'edge',
        voices: ['zh-CN-XiaoxiaoNeural', 'zh-CN-XiaoyiNeural', 'zh-CN-YunxiNeural', 'zh-CN-YunjianNeural'],
        needsKey: false,
        note: '微软 Edge 免费在线语音，不花钱、不填 Key。女声只有 Xiaoxiao / Xiaoyi 两个。',
      },
      sapi: {
        model: '',
        models: [],
        engine: 'sapi',
        voices: [],
        needsKey: false,
        note: 'Windows 自带离线语音，断网也能出声，音色偏机械。',
      },
      custom: {
        model: '',
        models: [],
        engine: 'custom',
        voices: [],
        needsKey: false,
        customUrl: true,
        note: '接你自己的 TTS 接口：POST JSON {text,voice,speed,volume,pitch,model,format}，返回音频字节 / url / base64。',
      },
    },
  },

  asr: {
    id: 'asr',
    label: '语音识别（听懂别人发的语音）',
    icon: '👂',
    hint: '别人发语音条时，先把语音转成文字她才能回。',
    configPrefix: 'voice',
    providers: {
      dashscope: {
        model: 'qwen3-asr-flash',
        models: ['qwen3-asr-flash'],
        baseUrl: 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
        note: '目前只有这一家接好了。和聊天/画图共用同一把阿里云百炼 Key。',
      },
    },
  },

  vision: {
    id: 'vision',
    label: '看图模型（看懂图片和表情包）',
    icon: '👁️',
    hint: '别人发图片/表情包时，她得先看懂图里是什么。',
    configPrefix: 'vision',
    providers: {
      zhipu: {
        model: 'glm-4v-flash',
        models: ['glm-4v-flash', 'glm-4v', 'glm-4v-plus'],
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        note: 'glm-4v-flash 免费额度够日常用。',
      },
      dashscope: {
        model: 'qwen-vl-plus',
        models: ['qwen-vl-plus', 'qwen-vl-max', 'qwen-vl-flash'],
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        note: '用同一把阿里云百炼 Key，走 OpenAI 兼容格式。',
      },
    },
  },

  // 2026-12-13（用户新需求 2）：朋友圈模型可选 + 自主导入。
  // 朋友圈走标准 chat completions 协议，所以这里用和 chat 一样的 baseUrls；
  // 区别只在配置段落（config.moments）和默认模型（deepseek-reasoner 推理款）。
  moments: {
    id: 'moments',
    label: '朋友圈模型',
    icon: '🌅',
    hint: '写朋友圈文案用。走聊天补全协议，默认用 deepseek-reasoner 先读懂这一周再动笔；留空跟随聊天模型。',
    configPrefix: 'moments',
    providers: {
      deepseek: { model: 'deepseek-reasoner', models: ['deepseek-reasoner', 'deepseek-chat'] },
      zhipu: { model: 'glm-4-flash', models: ['glm-4-flash', 'glm-4-air', 'glm-4-plus'] },
      siliconflow: {
        model: 'deepseek-ai/DeepSeek-R1',
        models: ['deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-7B-Instruct', 'Qwen/Qwen2.5-14B-Instruct'],
      },
      dashscope: { model: 'qwen-plus', models: ['qwen-plus', 'qwen-flash', 'qwen-max', 'qwen-turbo'] },
      ollama: { model: 'deepseek-r1:7b', models: ['deepseek-r1:7b', 'qwen2.5:7b', 'qwen3:8b', 'llama3.1:8b'] },
      custom: { model: '', models: [], customUrl: true, note: '填任意 OpenAI 兼容地址和模型名。' },
    },
    baseUrls: {
      deepseek: 'https://api.deepseek.com',
      zhipu: 'https://open.bigmodel.cn/api/paas/v4',
      siliconflow: 'https://api.siliconflow.cn/v1',
      dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      ollama: 'http://127.0.0.1:11434/v1',
      custom: '',
    },
  },
};

/** 老配置里没有 provider 字段时，按这些地址猜是哪家（换服务商后自动对得上） */
const BASEURL_GUESS = [
  [/dashscope\.aliyuncs\.com|bailian/i, 'dashscope'],
  [/volces\.com|ark\.cn-|volcengine/i, 'ark'],
  [/openai\.com/i, 'openai'],
  [/bigmodel\.cn/i, 'zhipu'],
  [/deepseek\.com/i, 'deepseek'],
  [/siliconflow/i, 'siliconflow'],
  [/127\.0\.0\.1:11434|localhost:11434/i, 'ollama'],
];

function guessProviderFromUrl(url) {
  const u = String(url || '');
  for (const [re, id] of BASEURL_GUESS) if (re.test(u)) return id;
  return '';
}

/* ------------------------------------------------------------------ */
/* 三、Key 池：读 / 写 / 解析                                          */
/* ------------------------------------------------------------------ */

function settingsFileOf(config) {
  return (config && config.paths && config.paths.settingsFile) || '';
}

function readSettingsJson(config) {
  const file = settingsFileOf(config);
  if (!file) return {};
  try {
    return JSON.parse(String(fs.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '')) || {};
  } catch {
    return {};
  }
}

function writeSettingsJson(config, obj) {
  const file = settingsFileOf(config);
  if (!file) throw new Error('找不到 data/settings.json 的位置');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

/** 全部服务商的 Key 池。providerKeys 是主，老的 keys 兼容合并进来。 */
function readProviderKeys(config) {
  const st = readSettingsJson(config);
  const out = {};
  for (const [k, v] of Object.entries(st.keys || {})) {
    if (k && v) out[normalizeProviderId(k)] = String(v);
  }
  for (const [k, v] of Object.entries(st.providerKeys || {})) {
    if (k && v) out[normalizeProviderId(k)] = String(v);
  }
  return out;
}

/**
 * 存 / 清某一家的 Key。
 * key 传空串 = 删掉这把（和「留空不改」区分开：这里是显式操作）。
 */
function saveProviderKey(config, providerId, key) {
  const id = normalizeProviderId(providerId);
  if (!KEY_PROVIDERS[id]) throw new Error('不认识的服务商：' + providerId);
  const st = readSettingsJson(config);
  const pool = st.providerKeys && typeof st.providerKeys === 'object' ? { ...st.providerKeys } : {};
  const old = st.keys && typeof st.keys === 'object' ? { ...st.keys } : {};
  const val = String(key == null ? '' : key).trim();
  if (!val) {
    delete pool[id];
    // 老的 keys 里同名的那把也一起清，否则「清了还显示已配置」
    for (const k of Object.keys(old)) {
      if (normalizeProviderId(k) === id) delete old[k];
    }
    // 老 llm 结构里如果是同一家，也把 apiKey 清掉
    if (normalizeProviderId(st.provider) === id) delete st.apiKey;
    if (normalizeProviderId(st.visionProvider) === id && st.visionApiKey) delete st.visionApiKey;
  } else {
    if (val.length > 300) throw new Error('Key 太长了（>300 字符），是不是粘错了');
    if (/\s/.test(val)) throw new Error('Key 里不能有空格或换行，重新复制一下');
    pool[id] = val;
  }
  st.providerKeys = pool;
  if (Object.keys(old).length) st.keys = old; else delete st.keys;
  writeSettingsJson(config, st);
  return { provider: id, present: Boolean(val), masked: val ? maskSecret(val) : '' };
}

/**
 * 解析某一家服务商的 Key（不管哪项能力，同一家就是同一把）。
 * @returns {{value, source, masked, present, provider, legacy, legacyFrom, mismatch}}
 */
function resolveProviderKey(config, providerId, opts = {}) {
  const id = normalizeProviderId(providerId);
  const meta = KEY_PROVIDERS[id] || {};
  const root = (config && config.paths && config.paths.root) || (config && config.root) || process.cwd();
  const env = (config && config.env && Object.keys(config.env).length ? config.env : process.env) || {};
  const pool = readProviderKeys(config);

  // ① 本能力自己的显式字段（apiKey / apiKeyRef）
  const explicit = [];
  for (const [label, raw] of opts.explicit || []) if (raw) explicit.push([label, raw]);
  for (const [label, raw] of explicit) {
    const got = resolveSecret(raw, { root, env });
    if (got.value) {
      return { value: got.value, source: label + '(' + got.source + ')', masked: maskSecret(got.value), present: true, provider: id, legacy: false, legacyFrom: '', mismatch: '' };
    }
  }

  // ② providerKeys（本家）
  if (pool[id]) {
    const got = resolveSecret(pool[id], { root, env });
    if (got.value) {
      return { value: got.value, source: 'providerKeys.' + id + '(' + got.source + ')', masked: maskSecret(got.value), present: true, provider: id, legacy: false, legacyFrom: '', mismatch: '' };
    }
  }

  // ③ 本家的环境变量
  for (const name of meta.env || []) {
    const v = String(env[name] || '').trim();
    if (v) {
      return { value: v, source: 'env.' + name, masked: maskSecret(v), present: true, provider: id, legacy: false, legacyFrom: '', mismatch: '' };
    }
  }

  // ④ 只有显式允许时才回退到老字段（同家 / 交叉能力），并标记 legacy
  //    每一项都带「这把 Key 本来是给谁用的」（owner）。owner 和当前服务商不一致时，
  //    直接告诉用户「你在拿别家的 Key 打这家接口」，而不是等一句英文报错。
  const legacyPool = opts.legacy || [];
  for (const item of legacyPool) {
    const label = Array.isArray(item) ? item[0] : item.label;
    const raw = Array.isArray(item) ? item[1] : item.value;
    const owner = Array.isArray(item) ? item[2] : item.owner;
    if (!raw) continue;
    const got = resolveSecret(raw, { root, env });
    if (got.value) {
      const wrong = Boolean(owner && owner !== id);
      return {
        value: got.value,
        source: `${label}(${got.source})` + (wrong ? '（借来的）' : ''),
        masked: maskSecret(got.value),
        present: true,
        provider: id,
        legacy: wrong,
        legacyFrom: wrong ? label : '',
        mismatch: wrong
          ? `现在选的是「${meta.short || id}」，但这把 Key 是给「${(KEY_PROVIDERS[owner] || {}).short || owner}」用的，打这家接口多半失败。请在能力中心给「${meta.short || id}」单独填一把 Key。`
          : '',
      };
    }
  }

  return {
    value: '',
    source: 'none',
    masked: '',
    present: false,
    provider: id,
    legacy: false,
    legacyFrom: '',
    mismatch: meta.needsKey === false ? '' : `「${meta.short || id}」还没有 Key。去能力中心填一把，或填 image.apiKeyRef=env:${(meta.env || [])[0] || 'XXX_API_KEY'}。`,
  };
}

/* ------------------------------------------------------------------ */
/* 四、每项能力当前用哪家 / 哪个模型                                   */
/* ------------------------------------------------------------------ */

function getByPath(obj, dotted) {
  let cur = obj;
  for (const part of String(dotted || '').split('.')) {
    if (!part || cur === null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

/** 把 config 里某项能力「现在用的是什么」读出来（兼容老配置） */
function capabilityCurrent(config, capId) {
  const cap = CAPABILITIES[capId];
  if (!cap) throw new Error('不认识的能力：' + capId);
  const st = readSettingsJson(config);

  if (capId === 'chat') {
    const provider = normalizeProviderId(st.provider || (config && config.provider) || 'deepseek');
    return {
      provider,
      model: String(st.model || (config && config.llm && config.llm.model) || (config && config.deepseek && config.deepseek.model) || ''),
      baseUrl: String(st.baseUrl || (config && config.llm && config.llm.baseUrl) || ''),
    };
  }

  const prefix = cap.configPrefix;
  const seg = getByPath(config, prefix) || {};

  if (capId === 'tts') {
    // TTS 的「服务商」在配置里叫 engine：auto / dashscope / edge / sapi / custom
    let engine = String(seg.engine || 'auto').trim().toLowerCase();
    if (engine === 'auto' || engine === '') engine = 'dashscope';
    return {
      provider: normalizeProviderId(engine),
      model: String(seg.model || ''),
      baseUrl: String(seg.baseUrl || ''),
      voice: String(seg.voice || ''),
      customUrl: String(seg.customUrl || ''),
    };
  }

  let provider = normalizeProviderId(seg.provider || '');
  if (!provider) provider = guessProviderFromUrl(seg.baseUrl) || Object.keys(cap.providers)[0];
  // 朋友圈向后兼容：config.moments.provider 没配时跟随聊天 provider；
  // 聊天 provider 这家朋友圈不支持时退回默认 deepseek，别让 UI 显示一个选不了的厂商。
  if (capId === 'moments' && !seg.provider) {
    const chatProvider = normalizeProviderId(st.provider || (config && config.provider) || '');
    if (chatProvider && cap.providers[chatProvider]) provider = chatProvider;
  }
  return {
    provider,
    model: String(seg.model || ''),
    baseUrl: String(seg.baseUrl || ''),
    size: String(seg.size || ''),
    i2iModel: String(seg.i2iModel || ''),
  };
}

/** 能力中心要显示的全部状态 */
function capabilityStatus(config) {
  const caps = {};
  for (const id of Object.keys(CAPABILITIES)) {
    const cap = CAPABILITIES[id];
    const cur = capabilityCurrent(config, id);
    const keys = resolveProviderKey(config, cur.provider, {
      legacy: legacyCandidates(config, id),
    });
    const provMeta = KEY_PROVIDERS[cur.provider] || {};
    caps[id] = {
      id,
      label: cap.label,
      icon: cap.icon,
      hint: cap.hint,
      provider: cur.provider,
      providerLabel: provMeta.short || cur.provider,
      model: cur.model,
      baseUrl: cur.baseUrl,
      size: cur.size || '',
      i2iModel: cur.i2iModel || '',
      voice: cur.voice || '',
      needsKey: provMeta.needsKey !== false,
      keyPresent: Boolean(keys.value) || provMeta.needsKey === false,
      keyMasked: keys.masked,
      keySource: keys.source,
      keyMismatch: keys.mismatch || '',
      providers: Object.keys(cap.providers).map((pid) => ({
        id: pid,
        label: (KEY_PROVIDERS[pid] && KEY_PROVIDERS[pid].short) || pid,
        model: cap.providers[pid].model || '',
        models: cap.providers[pid].models || [],
        note: cap.providers[pid].note || '',
        size: cap.providers[pid].size || '',
        sizes: cap.providers[pid].sizes || [],
        i2iModel: cap.providers[pid].i2iModel || '',
        i2iModels: cap.providers[pid].i2iModels || [],
        voices: cap.providers[pid].voices || [],
        needsKey: (KEY_PROVIDERS[pid] && KEY_PROVIDERS[pid].needsKey) !== false,
        hasKey: Boolean(readProviderKeys(config)[pid]),
      })),
    };
  }
  return {
    capabilities: caps,
    keyProviders: Object.entries(KEY_PROVIDERS).map(([id, m]) => ({
      id,
      label: m.label,
      short: m.short,
      hint: m.hint,
      console: m.console,
      env: m.env || [],
      needsKey: m.needsKey !== false,
      present: Boolean(readProviderKeys(config)[id]),
      masked: readProviderKeys(config)[id] ? maskSecret(readProviderKeys(config)[id]) : '',
    })),
  };
}

/** 老配置里可能还存着的 Key（仅显式允许「借用」时才用）。
 *  第三项 owner = 这把 Key 本来是给哪一家用的，用来判断「借错家」。 */
function legacyCandidates(config, capId) {
  const out = [];
  const img = (config && config.image) || {};
  const ttsCfg = (config && config.tts) || {};
  const voiceCfg = (config && config.voice) || {};
  const vis = (config && config.vision) || {};
  const st = readSettingsJson(config);

  if (capId === 'image') {
    if (img.apiKeyRef) out.push(['image.apiKeyRef', img.apiKeyRef, 'dashscope']);
    if (img.apiKey) out.push(['image.apiKey', img.apiKey, 'dashscope']);
    if (img.allowLegacyFallback === true) {
      out.push(['moments.imageApiKey', (config.moments || {}).imageApiKey || '', 'dashscope']);
      out.push(['tts.apiKey', ttsCfg.apiKey || '', 'dashscope']);
      out.push(['voice.apiKey', voiceCfg.apiKey || '', 'dashscope']);
    }
  }
  if (capId === 'tts') {
    if (ttsCfg.apiKey) out.push(['tts.apiKey', ttsCfg.apiKey, 'dashscope']);
    if (ttsCfg.customApiKey) out.push(['tts.customApiKey', ttsCfg.customApiKey, 'custom']);
    if (voiceCfg.apiKey && !ttsCfg.apiKey) out.push(['voice.apiKey', voiceCfg.apiKey, 'dashscope']);
  }
  if (capId === 'asr') {
    if (voiceCfg.apiKey) out.push(['voice.apiKey', voiceCfg.apiKey, 'dashscope']);
    if (ttsCfg.apiKey) out.push(['tts.apiKey', ttsCfg.apiKey, 'dashscope']);
  }
  if (capId === 'vision') {
    if (st.visionApiKey) out.push(['settings.visionApiKey', st.visionApiKey, 'zhipu']);
    if (vis.apiKey) out.push(['vision.apiKey', vis.apiKey, 'zhipu']);
    if (st.keys && st.keys.vision) out.push(['settings.keys.vision', st.keys.vision, 'zhipu']);
  }
  if (capId === 'chat') {
    if (st.apiKey) out.push(['settings.apiKey', st.apiKey, normalizeProviderId(st.provider) || 'deepseek']);
    if (st.keys && st.provider) {
      for (const [k, v] of Object.entries(st.keys)) {
        if (v) out.push(['settings.keys.' + k, v, normalizeProviderId(k)]);
      }
    }
  }
  if (capId === 'moments') {
    // 朋友圈没单独配 Key 时允许借用聊天的老 Key（共享池本身已有 providerKeys，不需要在 legacy 里重复）
    if (st.apiKey) out.push(['settings.apiKey', st.apiKey, normalizeProviderId(st.provider) || 'deepseek']);
    if (st.keys && st.provider) {
      for (const [k, v] of Object.entries(st.keys)) {
        if (v) out.push(['settings.keys.' + k, v, normalizeProviderId(k)]);
      }
    }
    if ((config && config.llm && config.llm.apiKey)) out.push(['llm.apiKey', config.llm.apiKey, normalizeProviderId(st.provider || (config && config.provider)) || 'deepseek']);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 五、拉模型列表（能拉就拉，拉不到用静态表）                          */
/* ------------------------------------------------------------------ */

function httpsGetJson(url, headers, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { return resolve({ ok: false, error: '地址不对：' + url }); }
    const mod = u.protocol === 'http:' ? require('node:http') : require('node:https');
    const req = mod.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return resolve({ ok: false, status: res.statusCode, error: text.slice(0, 300) });
          }
          try { resolve({ ok: true, json: JSON.parse(text) }); } catch { resolve({ ok: false, error: '返回的不是 JSON：' + text.slice(0, 120) }); }
        });
      },
    );
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: '超时（' + timeoutMs + 'ms）' }); });
    req.on('error', (e) => resolve({ ok: false, error: String((e && e.message) || e) }));
    req.end();
  });
}

/** OpenAI 兼容的 /models 端点，能列出来就列出来 */
async function listModels(config, capId, providerId) {
  const cap = CAPABILITIES[capId];
  if (!cap) throw new Error('不认识的能力：' + capId);
  const pid = normalizeProviderId(providerId);
  const staticList = (cap.providers[pid] && cap.providers[pid].models) || [];
  const key = resolveProviderKey(config, pid, { legacy: legacyCandidates(config, capId) });
  if (!key.value) return { ok: false, models: staticList, source: 'static', error: `「${(KEY_PROVIDERS[pid] || {}).short || pid}」还没填 Key，先列出默认候选` };

  let base = '';
  if (capId === 'chat') base = (cap.baseUrls && cap.baseUrls[pid]) || '';
  else if (cap.providers[pid] && cap.providers[pid].baseUrl) base = cap.providers[pid].baseUrl;
  else if (capId === 'tts' && (pid === 'edge' || pid === 'sapi' || pid === 'custom')) base = '';
  else base = (config && getByPath(config, cap.configPrefix + '.baseUrl')) || '';

  // 只有「OpenAI 兼容」的地址才能直接 /models
  const compat = ['deepseek', 'zhipu', 'siliconflow', 'dashscope', 'ollama', 'custom', 'openai'];
  if (!base || !compat.includes(pid)) {
    return { ok: false, models: staticList, source: 'static', error: '这家没有统一的模型列表接口，用内置候选' };
  }
  // 2026-12-13 NR-05（P2 最小防护）：/api/hub/models 是无鉴权 GET，不能让它拿着
  // 本家的 Key 去打任意主机 —— 否则一句 GET 就能把存档 Key 发给攻击者控制的服务器。
  // 已知服务商：只允许官方 baseUrl；custom / 本地地址按用户自己填的地址放行（本地/内网免 Key）。
  const officialBase = (cap.baseUrls && cap.baseUrls[pid]) || (cap.providers[pid] && cap.providers[pid].baseUrl) || '';
  if (pid !== 'custom' && officialBase && base) {
    let same = false;
    try { same = new URL(officialBase).origin === new URL(base).origin; } catch { same = false; }
    if (!same) {
      return { ok: false, models: staticList, source: 'static', error: `「${(KEY_PROVIDERS[pid] || {}).short || pid}」的 Key 只能发给官方地址，已拒绝 ${base}` };
    }
  }
  const url = base.replace(/\/+$/, '') + '/models';
  const headers = { Accept: 'application/json' };
  if (key.value) headers.Authorization = 'Bearer ' + key.value;
  const got = await httpsGetJson(url, headers);
  if (!got.ok) {
    return { ok: false, models: staticList, source: 'static', error: `拉不到这家的模型列表（${got.error || got.status}），用内置候选` };
  }
  const arr = (got.json && (got.json.data || got.json.models)) || [];
  const ids = arr.map((x) => String((x && (x.id || x.name)) || '')).filter(Boolean);
  const merged = [...new Set([...ids, ...staticList])];
  return { ok: true, models: merged, source: 'live', count: ids.length };
}

/* ------------------------------------------------------------------ */
/* 六、换服务商时自动纠正参数                                          */
/* ------------------------------------------------------------------ */

/**
 * 把「用户新选的服务商」套进配置补丁，顺手纠正不适用的参数。
 * @returns {object} { 'image.provider': 'ark', 'image.model': 'doubao-…', ... }
 */
function buildSwitchPatch(capId, providerId, extra = {}) {
  const cap = CAPABILITIES[capId];
  if (!cap) throw new Error('不认识的能力：' + capId);
  const pid = normalizeProviderId(providerId);
  const spec = cap.providers[pid];
  if (!spec) throw new Error(`「${cap.label}」不支持「${(KEY_PROVIDERS[pid] || {}).short || pid}」这一家`);
  const patch = {};
  const model = String(extra.model != null ? extra.model : spec.model || '').trim();
  const baseUrl = String(extra.baseUrl != null ? extra.baseUrl : (cap.baseUrls && cap.baseUrls[pid]) || spec.baseUrl || '').trim();
  const size = String(extra.size != null ? extra.size : spec.size || '').trim();

  if (capId === 'chat') {
    patch.provider = pid;
    patch.model = model;
    if (baseUrl) patch.baseUrl = baseUrl;
    return { settings: patch, model, baseUrl };
  }

  // 朋友圈：模型名 + 新增的 provider / baseUrl（config.json 的 moments 段原本没有这两个字段，
  // 属于允许新增的配置；不写 apiKey，Key 走共享池）。
  if (capId === 'moments') {
    patch['moments.provider'] = pid;
    patch['moments.model'] = model;
    patch['moments.baseUrl'] = baseUrl;
    return { settings: patch, model, baseUrl };
  }

  if (capId === 'tts') {
    patch['tts.engine'] = spec.engine || pid;
    patch['tts.model'] = model || (pid === 'dashscope' ? 'qwen3-tts-flash' : '');
    if (pid === 'dashscope') patch['tts.baseUrl'] = baseUrl;
    if (extra.voice) patch['tts.voice'] = String(extra.voice).trim();
    else if (spec.voices && spec.voices.length) patch['tts.voice'] = spec.voices[0];
    if (pid === 'custom' && extra.customUrl) patch['tts.customUrl'] = String(extra.customUrl).trim();
    return { settings: patch, model, baseUrl };
  }

  patch[cap.configPrefix + '.provider'] = pid;
  patch[cap.configPrefix + '.model'] = model;
  patch[cap.configPrefix + '.baseUrl'] = baseUrl;
  if (capId === 'image') {
    patch['image.size'] = size;
    patch['image.i2iModel'] = String(extra.i2iModel != null ? extra.i2iModel : spec.i2iModel || '').trim();
  }
  return { settings: patch, model, baseUrl };
}

/* ------------------------------------------------------------------ */
/* 七、导入：一段 JSON / 几个字段 → 配置                               */
/* ------------------------------------------------------------------ */

/**
 * 从用户粘进来的一段文本里抠出 { provider, baseUrl, model, apiKey }。
 * 支持：
 *   {"provider":"dashscope","apiKey":"sk-…","model":"qwen-plus"}
 *   {"type":"image","provider":"ark","api_key":"…"}
 *   curl https://api.deepseek.com/chat/completions -H "Authorization: Bearer sk-…"
 */
function parseImport(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('粘进来是空的');
  const out = { provider: '', baseUrl: '', model: '', apiKey: '', capability: '' };

  // 先当 JSON 试
  if (raw.startsWith('{') || raw.startsWith('[')) {
    let obj;
    try { obj = JSON.parse(raw); } catch (e) { throw new Error('这段 JSON 语法不对：' + e.message); }
    const flat = Array.isArray(obj) ? {} : obj;
    const pick = (...keys) => {
      for (const k of keys) {
        const v = flat[k];
        if (typeof v === 'string' && v.trim()) return v.trim();
      }
      return '';
    };
    out.provider = pick('provider', 'vendor', 'service', 'channel');
    out.baseUrl = pick('baseUrl', 'base_url', 'api_base', 'endpoint', 'url');
    out.model = pick('model', 'modelName', 'model_name');
    out.apiKey = pick('apiKey', 'api_key', 'key', 'token', 'authorization', 'secret');
    out.capability = pick('capability', 'type', 'purpose', 'kind');
    // OpenAI 那种 { apiKey:{ value } } / { data: {...} } 的包一层
    if (!out.apiKey && flat.apiKey && typeof flat.apiKey === 'object') out.apiKey = String(flat.apiKey.value || flat.apiKey.key || '');
    if (!out.apiKey && flat.data && typeof flat.data === 'object') {
      out.apiKey = String(flat.data.apiKey || flat.data.api_key || flat.data.key || '');
      if (!out.baseUrl) out.baseUrl = String(flat.data.baseUrl || flat.data.base_url || '');
      if (!out.model) out.model = String(flat.data.model || '');
      if (!out.provider) out.provider = String(flat.data.provider || '');
    }
    out.apiKey = out.apiKey.replace(/^Bearer\s+/i, '').trim();
  } else {
    // 当 curl / 纯文本抠
    const urlM = raw.match(/https?:\/\/[^\s"'\\]+/i);
    if (urlM) out.baseUrl = urlM[0];
    const authM = raw.match(/Bearer\s+([A-Za-z0-9._\-]{8,300})/i) || raw.match(/(sk-[A-Za-z0-9._\-]{8,300})/);
    if (authM) out.apiKey = authM[1];
    const modelM = raw.match(/["']?model["']?\s*[:=]\s*["']([^"']{2,80})["']/i);
    if (modelM) out.model = modelM[1];
  }

  // 从地址猜服务商
  if (!out.provider && out.baseUrl) out.provider = guessProviderFromUrl(out.baseUrl);
  // NR-05 / 需求3b：不强制厂商 —— 自定义中转站 / 内网地址认不出来时归到 custom，
  // 让用户填任意 baseUrl + model + apiKey 就能用，而不是把 provider 留空导致导入失败。
  if (!out.provider && (out.baseUrl || out.model || out.apiKey)) out.provider = 'custom';
  out.provider = normalizeProviderId(out.provider);
  return out;
}

module.exports = {
  KEY_PROVIDERS,
  CAPABILITIES,
  PROVIDER_ALIAS,
  normalizeProviderId,
  guessProviderFromUrl,
  readSettingsJson,
  writeSettingsJson,
  readProviderKeys,
  saveProviderKey,
  resolveProviderKey,
  capabilityCurrent,
  capabilityStatus,
  legacyCandidates,
  listModels,
  buildSwitchPatch,
  parseImport,
};
