'use strict';

/**
 * DeepSeek 客户端（兼容 OpenAI 的 /chat/completions 协议）。
 * 只用 Node 内置模块，支持流式与非流式，失败时抛带「鲸鱼娘口吻」提示的 LlmError。
 */
const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');
const { resolveRuntime, maskKey } = require('./config');

const FRIENDLY = {
  nokey: '呜…人家还没拿到深海的钥匙（API Key），去右上角「设置」里填一下吧 (｡•́︿•̀｡)',
  401: '呜…人家的深海钥匙（API Key）好像不对，去设置里换一把吧 (´･_･`)',
  402: '深海算力余额用完啦…去服务商那边充值一下下嘛',
  403: '这扇门人家推不开（403），可能是 Key 没权限哦',
  429: '这家的额度/频率用完了（HTTP 429）。千问常见是 qwen-turbo 免费额度用完，换 qwen-flash 或 qwen-plus 试试；别的服务商就是额度或限流。',
  404: '这个模型名服务商用不了（HTTP 404）。千问的话换成 qwen-flash / qwen-plus / qwen-turbo 这三个之一。',
  network: '信号被洋流卷走了…再说一次好不好？',
  timeout: '人家潜得太深，回应慢了…等一下下再问我一次？',
  empty: '咕噜…这次只吐出了个空泡泡，再说一遍好不好？',
  default: '呜…深海线路打结了，等会儿再来找人家嘛 (｡•́︿•̀｡)',
};

class LlmError extends Error {
  constructor(userMessage, { code = 'unknown', status = 0, retryable = false, detail = '' } = {}) {
    super(detail || userMessage);
    this.name = 'LlmError';
    this.userMessage = userMessage || FRIENDLY.default;
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

function friendlyForStatus(status, detail = '') {
  if (status === 401) return FRIENDLY[401];
  if (status === 402) return FRIENDLY[402];
  if (status === 403) return FRIENDLY[403];
  if (status === 429) return FRIENDLY[429];
  // 404 多半是模型名不在这个账号的可用列表里（千问的 qwen-max-latest / qwen3-max 就是这种）
  if (status === 404 && /model/i.test(String(detail || ''))) return FRIENDLY[404];
  if (status >= 500) return FRIENDLY.default;
  return FRIENDLY.default;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseSseLines(bufferText) {
  const events = [];
  const chunks = bufferText.split(/\r?\n\r?\n/);
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const dataLines = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    events.push(dataLines.join('\n'));
  }
  return events;
}

class DeepSeekClient {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    this.reload();
  }

  /** 设置面板保存后调用，立即生效，无需重启 */
  reload() {
    const rt = resolveRuntime(this.config);
    this.runtime = rt;
    this.provider = rt.provider;
    this.providerLabel = rt.providerLabel;
    this.apiKey = rt.apiKey;
    this.model = rt.model;
    this.baseUrl = rt.baseUrl;
    this.temperature = rt.temperature;
    this.mock = rt.mock;
    this.needsKey = rt.needsKey;
    const ds = this.config.deepseek || {};
    this.frequencyPenalty = Number(ds.frequencyPenalty) || 0;
    this.presencePenalty = Number(ds.presencePenalty) || 0;
    this.maxTokens = ds.maxTokens || 320;
    this.timeoutMs = ds.timeoutMs || 45000;
    return this;
  }

  /**
   * 聊天实际用的温度。
   *
   * 3.32.0：`data/settings.json` 里被调到 1.4 之后，DeepSeek 会进入「字符接龙」——
   * 句子语法还在但字全是随机拼的，还夹 `#`、`<br>`、`user真的累了` 这种角色标签泄漏。
   * 实测（真实历史 + 同一个 Bot，每组 13 次）：
   *   temperature=1.4  → 12/13 = 92% 乱码
   *   temperature=1.15 →  0/13 =  0% 乱码
   * `chat.temperatureCeiling` 是这条硬线（默认 1.2）。想更跳脱就往提示词里加料，
   * 别指望靠温度；超过 1.2 的输出没法用。设成 0 可以关掉这条钳制。
   */
  safeTemperature() {
    const raw = Number(this.temperature);
    if (!Number.isFinite(raw)) return 1.15;
    const ceiling = Number(this.config && this.config.chat && this.config.chat.temperatureCeiling);
    // 设 0 = 关掉钳制（高级用户明确要这么干时用，不建议）
    if (Number.isFinite(ceiling) && ceiling === 0) return Math.max(0, Math.min(2, raw));
    const cap = Number.isFinite(ceiling) && ceiling > 0 ? ceiling : 1.2;
    return Math.max(0, Math.min(raw, cap));
  }

  get isMock() {
    // 本地模型（Ollama 等）不需要 Key；需要 Key 的服务没填 Key 就走演示模式
    return this.mock || (this.needsKey && !this.apiKey);
  }

  /**
   * Key 失效时自动切到另一个存过 Key 的服务商（比如智谱免费档），
   * 免得主人正在聊天时，她只会重复「钥匙不对」。
   */
  switchFallback() {
    try {
      const { loadSettings, saveSettings, PROVIDERS } = require('./config');
      const saved = loadSettings(this.config).keys || {};
      const current = String(this.provider || '');
      const order = ['zhipu', 'deepseek', 'qwen', 'siliconflow'];
      for (const name of order) {
        if (name === current) continue;
        const key = saved[name];
        if (!key) continue;
        const preset = PROVIDERS[name];
        if (!preset) continue;
        saveSettings(this.config, { provider: name, baseUrl: preset.baseUrl, model: preset.model, mock: false, apiKey: key });
        this.reload();
        this.logger && this.logger.warn(`[llm] ${current} 的 Key 失效，自动切到备用：${this.providerLabel}`);
        return { from: current, to: this.provider, label: this.providerLabel };
      }
    } catch (err) {
      this.logger && this.logger.warn('[llm] 切换备用服务商失败：' + err.message);
    }
    return null;
  }

  endpoint() {
    const base = String(this.baseUrl || '').trim().replace(/\/+$/, '');
    if (/\/chat\/completions$/.test(base)) return base;
    return base + '/chat/completions';
  }

  describe() {
    return {
      mock: this.isMock,
      provider: this.provider,
      providerLabel: this.providerLabel,
      needsKey: this.needsKey,
      model: this.model,
      baseUrl: this.baseUrl,
      keyMasked: maskKey(this.apiKey),
      temperature: this.temperature,
      // 实际生效的温度（settings 里填超过安全线时会被钳住）
      effectiveTemperature: this.safeTemperature(),
    };
  }

  /**
   * @param {object} o
   * @param {boolean} [o.hardCap] 不受聊天那条 maxTokens 上限约束。
   *   聊天回复只要两三百 token，所以 `deepseek.maxTokens`（默认 320）一直当硬顶用；
   *   但「她的一天」这类一次性产出整份 JSON 的调用要 1500+ token，
   *   被顶到 320 就会从中间切断 JSON，解析必然失败（3.25.0 实测踩到）。
   */
  buildPayload({ system, turns = [], stream = false, maxTokens, hardCap = false, temperature, model }) {
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    for (const t of turns) {
      if (!t || !t.content) continue;
      const role = t.role === 'assistant' ? 'assistant' : t.role === 'system' ? 'system' : 'user';
      messages.push({ role, content: t.content });
    }
    // 2026-11-28：允许单次调用临时换模型（朋友圈用 deepseek-reasoner 做理解性编辑），
    // 不改全局配置。只接受「看起来像模型名」的安全字符串，避免把奇怪东西塞进 payload。
    const wantModel = typeof model === 'string' ? model.trim() : '';
    const payload = {
      model: /^[a-zA-Z0-9._\-/:]{1,80}$/.test(wantModel) ? wantModel : this.model,
      messages,
      stream,
      temperature: (() => {
        // 聊天用「人味」那个温度（默认 1.15）；但排作息/写 JSON 这类调用
        // 走高了会跑飞（实测：输出到一半开始自我碎碎念，JSON 直接错位），
        // 所以允许调用方单独指定，只在没给时才用聊天的温度。
        const want = temperature === undefined || temperature === null ? this.safeTemperature() : temperature;
        let t = Math.max(0, Math.min(2, Number(want) || 0));
        // 智谱 GLM 的 temperature 只接受 0~1
        if (this.provider === 'zhipu') t = Math.min(t, 0.99);
        return t;
      })(),
      // hardCap：整份 JSON 类调用自己说了算，但也要有个上限，别让写错的数字把账单拉爆
      max_tokens: hardCap
        ? Math.max(1, Math.min(Number(maxTokens) || this.maxTokens, 8000))
        : Math.min(Number(maxTokens) || this.maxTokens, this.maxTokens),
    };
    // 2026-11-25 审计修复（report_cfg F-02）：frequency/presence_penalty 是
    // DeepSeek 的参数，以前无条件带上 —— 智谱等 OpenAI 兼容服务会 400。
    // 现在 DeepSeek 系（官方/自定义都按 OpenAI 协议，这两个参数官方支持）才带。
    const ds = this.config.deepseek || {};
    const isDeepSeekish = this.provider === 'deepseek' || this.provider === 'custom';
    const wantFreq = Number(ds.frequencyPenalty) || 0;
    const wantPres = Number(ds.presencePenalty) || 0;
    if (isDeepSeekish) {
      if (wantFreq) payload.frequency_penalty = wantFreq;
      if (wantPres) payload.presence_penalty = wantPres;
    }
    return payload;
  }

  _open(payload, { signal, stream, timeoutMs }) {
    if (this.isMock) throw new LlmError(FRIENDLY.nokey, { code: 'nokey' });
    let url;
    try {
      url = new URL(this.endpoint());
    } catch {
      throw new LlmError(FRIENDLY.default, { code: 'bad_url', detail: 'invalid baseUrl: ' + this.baseUrl });
    }
    const mod = url.protocol === 'http:' ? http : https;
    const body = JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Accept: stream ? 'text/event-stream' : 'application/json',
    };
    // 本地模型（Ollama / LM Studio 等）通常不需要 Key，别带空的 Authorization
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    return new Promise((resolve, reject) => {
      const req = mod.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === 'http:' ? 80 : 443),
          path: url.pathname + url.search,
          method: 'POST',
          headers,
        },
        (res) => resolve({ req, res })
      );
      req.setTimeout(timeoutMs || this.timeoutMs, () => {
        req.destroy(new LlmError(FRIENDLY.timeout, { code: 'timeout', detail: 'request timeout' }));
      });
      req.on('error', (err) => {
        if (err instanceof LlmError) return reject(err);
        const localHint =
          this.runtime && this.runtime.isLocal
            ? '连不上本地模型…Ollama 启动了吗？（命令行运行 ollama serve）'
            : FRIENDLY.network;
        reject(
          new LlmError(localHint, {
            code: 'network',
            retryable: true,
            detail: `${err.code || ''} ${err.message}`.trim(),
          })
        );
      });
      if (signal) {
        if (signal.aborted) {
          req.destroy(new LlmError('aborted', { code: 'aborted' }));
        } else {
          signal.addEventListener('abort', () => req.destroy(new LlmError('aborted', { code: 'aborted' })), { once: true });
        }
      }
      req.end(body);
    });
  }

  async _readAll(res) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      res.on('data', (c) => {
        chunks.push(c);
        if (chunks.reduce((n, b) => n + b.length, 0) > 1024 * 1024) {
          res.destroy();
          reject(new LlmError(FRIENDLY.default, { code: 'too_large', detail: 'response too large' }));
        }
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', (err) =>
        reject(new LlmError(FRIENDLY.network, { code: 'network', detail: 'response error: ' + err.message, retryable: true }))
      );
    });
  }

  async _errorFrom(res) {
    let text = '';
    try {
      text = await this._readAll(res);
    } catch {
      /* ignore */
    }
    let detail = text;
    try {
      const j = JSON.parse(text);
      detail = j.error?.message || j.message || text;
    } catch {
      /* ignore */
    }
    return new LlmError(friendlyForStatus(res.statusCode, detail), {
      code: 'http_' + res.statusCode,
      status: res.statusCode,
      detail: `HTTP ${res.statusCode}: ${String(detail).slice(0, 300)}`,
      retryable: res.statusCode === 429 || res.statusCode >= 500,
    });
  }

  /** 非流式，返回完整文本 */
  async complete({ system, turns, maxTokens, hardCap = false, temperature, model, timeoutMs }) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const payload = this.buildPayload({ system, turns, stream: false, maxTokens, hardCap, temperature, model });
        const { res } = await this._open(payload, { stream: false, timeoutMs });
        if (res.statusCode !== 200) throw await this._errorFrom(res);
        const raw = await this._readAll(res);
        let json;
        try {
          json = JSON.parse(raw);
        } catch {
          throw new LlmError(FRIENDLY.empty, { code: 'bad_json', detail: 'invalid json: ' + raw.slice(0, 200) });
        }
        const text = json?.choices?.[0]?.message?.content;
        if (!text || !String(text).trim()) throw new LlmError(FRIENDLY.empty, { code: 'empty' });
        this.logger &&
          this.logger.debug(
            `DeepSeek 完成：${payload.messages.length} 条消息，输出 ${String(text).length} 字`
          );
        return String(text).trim();
      } catch (err) {
        lastErr = err;
        const llmErr = err instanceof LlmError ? err : new LlmError(FRIENDLY.default, { detail: String(err && err.message) });
        if (!llmErr.retryable || attempt === 1 || llmErr.code === 'aborted') throw llmErr;
        await sleep(700);
      }
    }
    throw lastErr;
  }

  /**
   * 测试当前配置能不能连上、模型能不能回话。给设置面板的「测试连接」用。
   * @param {object} [opts]
   * @param {object} [opts.overrides] 网页送来还没保存的参数：叠在已存设置上
   *   纯内存探测（2026-11-25 审计修复：settings/test 不再先落盘）。
   * @returns {Promise<{ok: boolean, provider: string, model: string, ms: number, sample?: string, message?: string}>}
   */
  async probe({ overrides } = {}) {
    const started = Date.now();
    let client = this;
    if (overrides && typeof overrides === 'object' && Object.keys(overrides).length) {
      const { PROVIDERS, loadSettings } = require('./config');
      const patch = {};
      // 与 applySettings 同款的格式校验（填错了照样报错，但不落盘）
      if (typeof overrides.provider === 'string' && overrides.provider.trim()) {
        const p = overrides.provider.trim();
        if (!PROVIDERS[p]) return { ok: false, ms: 0, message: '不认识的模型服务：' + p };
        patch.provider = p;
      }
      if (typeof overrides.baseUrl === 'string') {
        const b = overrides.baseUrl.trim().slice(0, 300);
        if (b && !/^https?:\/\/[^\s]+$/.test(b)) return { ok: false, ms: 0, message: '接口地址要以 http:// 或 https:// 开头' };
        if (b) patch.baseUrl = b;
      }
      if (typeof overrides.model === 'string' && overrides.model.trim()) {
        const m = overrides.model.trim().slice(0, 80);
        if (!/^[a-zA-Z0-9._\-\/:]{1,80}$/.test(m)) return { ok: false, ms: 0, message: '模型名只能包含字母、数字和 . _ - / :' };
        patch.model = m;
      }
      if (typeof overrides.apiKey === 'string') {
        const k = overrides.apiKey.trim();
        if (k && (/\s/.test(k) || k.length < 8 || k.length > 300)) return { ok: false, ms: 0, message: 'API Key 看起来不太对：不能有空格，长度 8~300' };
        if (k) patch.apiKey = k;
      }
      if (typeof overrides.temperature === 'number' && Number.isFinite(overrides.temperature)) {
        patch.temperature = Math.max(0, Math.min(2, overrides.temperature));
      }
      // 切了服务商但没带新 Key：沿用该服务商存过的那把（与保存时的行为一致）
      // 2026-11-26 复查修复（R3 A12）：但不能把「存下来的真 Key」发到用户新填的
      // 任意主机去 —— 那等于一个「把 Key POST 到 evil.com」的外泄原语
      // （脚本只要 POST 一次 /api/settings/test 就拿到了）。现在只有当目标地址和
      // 已存配置同源时才复用存档 Key；换了主机就必须自己把 Key 一起填进来。
      if (patch.provider && !patch.apiKey) {
        const saved = loadSettings(this.config);
        const savedKey = saved && saved.keys ? saved.keys[patch.provider] : '';
        if (savedKey) {
          const curBase = String((saved && saved.baseUrl) || '').trim();
          const nextBase = String(patch.baseUrl || curBase || '').trim();
          let sameOrigin = false;
          try {
            if (!curBase || !nextBase) sameOrigin = !nextBase ? true : false;
            else {
              const a = new URL(curBase);
              const b = new URL(nextBase);
              sameOrigin = a.origin === b.origin;
            }
          } catch { sameOrigin = false; }
          if (!sameOrigin) {
            return {
              ok: false, ms: 0,
              message: '接口地址和已保存的不一样：为了不把存的 Key 发到别的服务器，换了地址就得把 Key 一起填上再测。',
            };
          }
          patch.apiKey = savedKey;
        }
      }
      // 2026-12-13 NR-04（P0 安全修复）：同源校验必须覆盖「任何会复用存档 Key 且改了 baseUrl」的场景。
      // 原来的判断只在 patch.provider 存在时触发，导致两条外泄路径：
      //   ① probe({baseUrl:'http://evil'})                 → 没带 provider，直接跳过同源检查，
      //      resolveRuntime 沿用当前存档 Key，把真 Key POST 到 evil 的 /chat/completions；
      //   ② probe({provider:'deepseek', baseUrl:'http://evil'}) → settings.keys 没有 deepseek 时
      //      savedKey 为空，也跳过检查；resolveRuntime 仍从 config.deepseek.apiKey 拿到真 Key。
      // 现在：只要本次 probe 未显式带 Key（即会复用存档 Key）且 caller 改了 baseUrl，
      // 就必须要求新地址和「存档 Key 当前实际使用的地址」同源。
      // 注意：同源 ≠ 免鉴权 —— /api/settings/test 的调用鉴权由 server.js 的路由层负责。
      if (!patch.apiKey && patch.baseUrl) {
        const saved = loadSettings(this.config);
        const effectiveProvider = String(patch.provider || (saved && saved.provider) || (this.config && this.config.provider) || 'deepseek');
        const presetBase = (PROVIDERS[effectiveProvider] && PROVIDERS[effectiveProvider].baseUrl) || '';
        const curBase = String((saved && (saved.baseUrl || (saved.llm && saved.llm.baseUrl))) || '').trim()
          || String((this.config && this.config.llm && this.config.llm.baseUrl) || '').trim()
          || String((this.config && this.config.deepseek && effectiveProvider === 'deepseek' && this.config.deepseek.baseUrl) || '').trim()
          || String(presetBase || '').trim();
        let sameOrigin = false;
        try {
          if (!curBase) {
            // 没存过地址：只要对方给的是绝对 http(s) 地址就放行（首次配置场景）
            sameOrigin = /^https?:\/\/[^\s]+$/i.test(patch.baseUrl);
          } else if (!/^https?:\/\/[^\s]+$/i.test(patch.baseUrl)) {
            sameOrigin = false;
          } else {
            sameOrigin = new URL(curBase).origin === new URL(patch.baseUrl).origin;
          }
        } catch { sameOrigin = false; }
        if (!sameOrigin) {
          return {
            ok: false, ms: Date.now() - started,
            message: '接口地址和已保存的不一样：为了不把存的 Key 发到别的服务器，换了地址就得把 Key 一起填上再测。',
          };
        }
      }

      // 用内存副本探测，绝不动 this / 落盘
      client = Object.create(this);
      const rt = resolveRuntime(this.config, patch);
      client.provider = rt.provider;
      client.providerLabel = rt.providerLabel;
      client.apiKey = rt.apiKey;
      client.model = rt.model;
      client.baseUrl = rt.baseUrl;
      client.temperature = rt.temperature;
      client.mock = rt.mock;
      client.needsKey = rt.needsKey;
    }
    const base = {
      provider: client.provider,
      providerLabel: client.providerLabel,
      model: client.model,
      baseUrl: client.baseUrl,
      ms: 0,
    };
    if (client.isMock) {
      return { ...base, ok: false, ms: Date.now() - started, message: FRIENDLY.nokey };
    }
    try {
      const sample = await client.complete({
        system: '你是连接测试助手。',
        turns: [{ role: 'user', content: '只回复两个字：咕噜' }],
        maxTokens: 32,
      });
      return { ...base, ok: true, ms: Date.now() - started, sample: String(sample).slice(0, 60) };
    } catch (err) {
      const message =
        err instanceof LlmError ? err.userMessage : '呜…连接测试失败：' + (err && err.message ? err.message : String(err));
      // 把原始错误也带出来，方便判断是额度、Key 还是网络
      const detail = (err && (err.detail || err.message)) || '';
      return { ...base, ok: false, ms: Date.now() - started, message, detail: String(detail).slice(0, 300) };
    }
  }

  /**
   * 流式，异步生成器，每次 yield 一段新增文本。
   */
  async *stream({ system, turns, signal }) {
    const payload = this.buildPayload({ system, turns, stream: true });
    const { req, res } = await this._open(payload, { signal, stream: true });
    if (res.statusCode !== 200) throw await this._errorFrom(res);
    res.setEncoding('utf8');
    let buffer = '';
    let sent = 0;
    try {
      for await (const chunk of res) {
        buffer += chunk;
        const events = parseSseLines(buffer);
        if (!events.length) continue;
        // 保留最后一个不完整片段
        const lastBreak = Math.max(buffer.lastIndexOf('\n\n'), buffer.lastIndexOf('\r\n\r\n'));
        buffer = lastBreak >= 0 ? buffer.slice(lastBreak).replace(/^\r?\n\r?\n/, '') : buffer;
        for (const data of events) {
          if (data === '[DONE]') {
            this.logger && this.logger.debug(`DeepSeek 流式结束：${sent} 字`);
            return;
          }
          let json;
          try {
            json = JSON.parse(data);
          } catch {
            continue;
          }
          if (json?.error) {
            throw new LlmError(FRIENDLY.default, { code: 'stream_error', detail: String(json.error.message || '') });
          }
          const delta = json?.choices?.[0]?.delta;
          const piece = delta?.content;
          if (piece) {
            sent += piece.length;
            yield piece;
          }
        }
      }
    } catch (err) {
      if (err instanceof LlmError) throw err;
      if (signal && signal.aborted) return;
      throw new LlmError(FRIENDLY.network, { code: 'network', detail: 'stream error: ' + (err && err.message) });
    } finally {
      try { req.destroy(); } catch { /* ignore */ }
      try { res.destroy(); } catch { /* ignore */ }
    }
    if (!sent) throw new LlmError(FRIENDLY.empty, { code: 'empty' });
  }
}

module.exports = { DeepSeekClient, LlmError, FRIENDLY, parseSseLines, friendlyForStatus };
