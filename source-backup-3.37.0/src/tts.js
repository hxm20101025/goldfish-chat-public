'use strict';

/**
 * 语音条（TTS）的纯函数工具：音色怎么挑、语气怎么变调、全局微调怎么叠加。
 *
 * 这份逻辑和 examples/wechatauto_bridge.py 里的 pick_voice / tts_style_of /
 * resolve_voice_spec / _style_filter 保持一一对应 —— 控制台（web/tts.html）用它
 * 在「合成之前」就把最终会用哪个音色、加多少变调预览出来，用户调完再触发桥接端合成。
 *
 * 引擎 / 真正出声在桥接端（qwen3-tts-flash → edge-tts → Windows 离线语音），
 * 这里只负责「选哪个音色 + 怎么变调」这类纯计算，不联网、不合成。
 */

/** qwen3-tts-flash 官方音色（阿里云百炼）。写错大小写也能纠正。 */
const KNOWN_VOICES = {
  cherry: 'Cherry',
  serena: 'Serena',
  chelsie: 'Chelsie',
  ethan: 'Ethan',
};

/** 默认语气表：pitch 半音 / speed 语速倍率 / volume 音量倍率 */
const DEFAULT_STYLES = {
  撒娇: { pitch: 3.0, speed: 0.98, volume: 1.0, label: '撒娇' },
  开心: { pitch: 2.0, speed: 1.06, volume: 1.05, label: '开心' },
  生气: { pitch: 1.0, speed: 1.12, volume: 1.3, label: '生气' },
  委屈: { pitch: -1.5, speed: 0.9, volume: 0.95, label: '委屈' },
  困: { pitch: -2.0, speed: 0.86, volume: 0.9, label: '困' },
  正经: { pitch: 0, speed: 1.0, volume: 1.0, label: '正经' },
};

/** 语气别名：把 `|嗲`、`|哭` 这类口语归一成上面 6 个正式语气键。 */
const STYLE_ALIASES = {
  娇: '撒娇', 嗲: '撒娇', 软: '撒娇', 卖萌: '撒娇', 撒娇卖萌: '撒娇',
  高兴: '开心', 元气: '开心', 兴奋: '开心', 欢快: '开心', 大笑: '开心',
  凶: '生气', 气: '生气', 吼: '生气', 暴躁: '生气', 火大: '生气',
  哭: '委屈', 难过: '委屈', 伤心: '委屈', 可怜: '委屈', 呜呜: '委屈',
  累: '困', 困倦: '困', 懒: '困', 想睡: '困', 晚安: '困',
  温柔: '正经', 平静: '正经', 正常: '正经', 认真: '正经',
};

const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const toNum = (v, dft) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : dft;
};

/** 音色名归一：`serena` → `Serena`；`zh-*` 开头的 edge-tts 音色原样返回。 */
function normalizeVoice(name) {
  const s = String(name || '').trim();
  if (!s) return s;
  if (s.toLowerCase().startsWith('zh-')) return s;
  return KNOWN_VOICES[s.toLowerCase()] || s;
}

/** `|撒娇` / `|嗲` → 正式语气键；不是语气返回空串。 */
function styleOf(value, styles = DEFAULT_STYLES) {
  const name = String(value || '').trim();
  if (!name) return '';
  if (styles[name]) return name;
  const hit = STYLE_ALIASES[name];
  return hit && styles[hit] ? hit : '';
}

/** `|Serena` / `|撒娇` → (音色, 语气)；都不是返回 ('', '')。 */
function resolveVoiceSpec(spec, styles = DEFAULT_STYLES) {
  const name = String(spec || '').trim();
  if (!name) return { voice: '', style: '' };
  const style = styleOf(name, styles);
  if (style) return { voice: '', style };
  if (/^[A-Za-z][A-Za-z0-9_.-]{1,19}$/.test(name)) return { voice: name, style: '' };
  return { voice: '', style: '' };
}

/** 归一化 TTS 配置（补齐默认、纠错取值范围），与桥接端加载逻辑对齐。 */
function normalizeTts(raw = {}) {
  const src = isPlainObject(raw) ? raw : {};
  const voice = normalizeVoice(src.voice || 'Cherry');
  const voices = (Array.isArray(src.voices) ? src.voices : String(src.voices || '').split(','))
    .map((v) => normalizeVoice(v))
    .filter((v) => v);
  let mode = String(src.voiceMode || 'fixed').trim().toLowerCase();
  if (!['fixed', 'rotate', 'random'].includes(mode)) mode = 'fixed';
  const styleVoices = {};
  if (isPlainObject(src.styleVoices)) {
    for (const [k, v] of Object.entries(src.styleVoices)) {
      const key = String(k || '').trim();
      if (key && !key.startsWith('_') && String(v || '').trim()) {
        styleVoices[key] = normalizeVoice(v);
      }
    }
  }
  const styles = {};
  for (const [name, st] of Object.entries({ ...DEFAULT_STYLES, ...(isPlainObject(src.styles) ? src.styles : {}) })) {
    if (name.startsWith('_') || !isPlainObject(st)) continue;
    const old = DEFAULT_STYLES[name] || {};
    styles[name] = {
      pitch: toNum(st.pitch, toNum(old.pitch, 0)),
      speed: toNum(st.speed, toNum(old.speed, 1)),
      volume: toNum(st.volume, toNum(old.volume, 1)),
      label: String(st.label || old.label || name),
    };
  }
  return {
    voice,
    voices,
    voiceMode: mode,
    styleVoices,
    pitch: toNum(src.pitch, 0),
    speed: toNum(src.speed, 1),
    volume: toNum(src.volume, 1),
    styles,
  };
}

/**
 * 选音色。优先级：标记点名（`[[语音:话|Serena]]`）> 语气专属音色（tts.styleVoices）> voiceMode。
 * @param {string} explicit 显式点名的音色
 * @param {string} style 语气键
 * @param {object} cfg 归一化后的 tts 配置
 * @param {{i:number}} [rotateState] rotate 模式的轮换计数
 */
function pickVoice(explicit, style, cfg, rotateState = { i: 0 }) {
  const c = cfg || normalizeTts();
  if (explicit) {
    const v = normalizeVoice(explicit);
    const known = new Set(Object.values(KNOWN_VOICES));
    if (known.has(v) || v.toLowerCase().startsWith('zh-')) return v;
    // 模型爱写「温柔少御音」这种描述：不认识就退回默认，别让引擎 404 一路退到机械音
    return c.voice;
  }
  const key = styleOf(style, c.styles) || String(style || '').trim();
  if (key && c.styleVoices[key]) return normalizeVoice(c.styleVoices[key]);
  const pool = c.voices.length ? c.voices : [];
  if (c.voiceMode === 'rotate' && pool.length) {
    const i = (rotateState.i || 0) % pool.length;
    rotateState.i = (i + 1) % Math.max(1, pool.length);
    return pool[i];
  }
  if (c.voiceMode === 'random' && pool.length) {
    return pool[Math.floor(Math.random() * pool.length)];
  }
  return c.voice;
}

/**
 * 语气 → 变调参数（叠加全局 pitch/speed/volume）。返回 { pitch, speed, volume, filter }。
 * filter 是给控制台看的说明性描述（真实 ffmpeg 滤镜在桥接端拼）。
 */
function styleParams(style, cfg) {
  const c = cfg || normalizeTts();
  const st = c.styles[style] || {};
  const pitch = toNum(st.pitch, 0) + c.pitch;
  const speed = toNum(st.speed, 1) * c.speed;
  const volume = toNum(st.volume, 1) * c.volume;
  const changed =
    Math.abs(pitch) >= 0.05 || Math.abs(speed - 1.0) >= 0.005 || Math.abs(volume - 1.0) >= 0.005;
  const parts = [];
  if (Math.abs(pitch) >= 0.05) parts.push((pitch > 0 ? '升' : '降') + Math.abs(pitch).toFixed(1) + ' 半音');
  if (Math.abs(speed - 1.0) >= 0.005) parts.push((speed > 1 ? '快' : '慢') + ' ' + Math.abs((speed - 1) * 100).toFixed(0) + '%');
  if (Math.abs(volume - 1.0) >= 0.005) parts.push('音量 ' + (volume * 100).toFixed(0) + '%');
  return { pitch, speed, volume, changed, filter: changed ? parts.join('、') : '不变调' };
}

/**
 * 把一条带语音标记的话拆成「要念的话 + 音色/语气」。
 * `[[语音:主人晚安|撒娇]]` → { say: '主人晚安', spec: '撒娇' }。
 */
function splitVoiceSpec(text) {
  const s = String(text || '');
  const m = s.match(/^\[\[语音[:：](.+?)(?:[|｜](.+?))?\]\]/);
  if (!m) return { say: s, spec: '' };
  return { say: (m[1] || '').trim(), spec: (m[2] || '').trim() };
}

/** 控制台「预览」入口：给定一段话 + 语气，算出最终音色 + 变调 + 念什么。 */
function preview(text, { style = '', voice = '', cfg = null } = {}) {
  const { say, spec } = splitVoiceSpec(text);
  const c = cfg ? normalizeTts(cfg) : normalizeTts();
  const { voice: specVoice, style: specStyle } = resolveVoiceSpec(spec, c.styles);
  const wantStyle = styleOf(style, c.styles) || specStyle;
  const wantVoice = String(voice || '').trim() || specVoice;
  const picked = pickVoice(wantVoice || null, wantStyle, c);
  const params = styleParams(wantStyle, c);
  return { say, style: wantStyle, voice: picked, ...params };
}

module.exports = {
  KNOWN_VOICES,
  DEFAULT_STYLES,
  STYLE_ALIASES,
  normalizeVoice,
  styleOf,
  resolveVoiceSpec,
  normalizeTts,
  pickVoice,
  styleParams,
  splitVoiceSpec,
  preview,
};
