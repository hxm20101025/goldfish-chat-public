'use strict';

/**
 * 「丢一段音频，让她说话像那个人」。
 *
 * 说明白一点：这里做的是**音色校准**，不是真·克隆。
 * 阿里云 qwen3-tts-flash 只有固定音色（Cherry / Serena / Chelsie / Ethan），
 * 没有「上传样本 → 生成新音色」的接口；真克隆要 CosyVoice 那套
 * （需要把样本传到公网可访问的地址），这条路以后再说。
 *
 * 现在能可靠做到的：从样本里量出**基频（说话多高）**，挑最接近的内置音色，
 * 再用变调把它掰到样本的音高。效果是「接近」，不是「一模一样」——
 * 但至少不会出现「丢了个低沉女声，她还是用甜妹音」。
 *
 * 全部离线：ffmpeg 解 PCM，自己算自相关，不联网。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/** 内置音色的大致基频（Hz）。qwen 官方没公布，取常见女声/男声的中位值。 */
const VOICE_BASE_F0 = {
  // 这几条是用库里现成的 TTS 样本量出来的（Cherry 实测 216~258Hz，中位 242），
  // 不是拍脑袋：基准偏了，算出来的变调就会把声音拉过头。
  Cherry: 245,    // 甜美少女音
  Serena: 222,    // 温柔成熟女声
  Chelsie: 198,   // 知性偏低女声
  Ethan: 118,     // 男声
};

const SAMPLE_RATE = 16000;
const FRAME = 1024;          // 64ms
const HOP = 512;
const MIN_F0 = 70;
const MAX_F0 = 400;
const MIN_VOICED_RATIO = 0.15;

/** 找 ffmpeg：环境变量 → PATH → 常见目录（和桥接同一套习惯） */
function findFfmpeg() {
  const env = String(process.env.FFMPEG_PATH || '').trim();
  if (env && fs.existsSync(env)) return env;
  const names = process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg'];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const p = path.join(dir, n);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
    }
  }
  const cands = [
    path.join(__dirname, '..', 'runtime', 'ffmpeg', 'bin', 'ffmpeg.exe'),
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'D:\\ffmpeg\\bin\\ffmpeg.exe',
  ];
  for (const p of cands) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return '';
}

/** 任意音频 → 16k 单声道 s16le PCM；失败返回 null */
function decodePcm(file, { maxSeconds = 60 } = {}) {
  const exe = findFfmpeg();
  if (!exe) return { error: '没找到 ffmpeg，装一个（解压到 C:\\ffmpeg 即可）再试' };
  const res = spawnSync(exe, [
    '-v', 'error',
    '-t', String(Math.max(5, maxSeconds)),
    '-i', file,
    '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', String(SAMPLE_RATE),
    '-',
  ], { maxBuffer: 80 * 1024 * 1024, timeout: 60000 });
  if (res.error) return { error: 'ffmpeg 跑不起来：' + res.error.message };
  if (res.status !== 0 || !res.stdout || !res.stdout.length) {
    const why = String((res.stderr || '').toString()).trim().slice(0, 160);
    return { error: '这个音频解不开' + (why ? '（' + why + '）' : '') };
  }
  return { pcm: res.stdout };
}

/** 一帧的自相关；返回该帧的 f0（Hz）和「有多像人声」的强度 */
function frameF0(samples) {
  const n = samples.length;
  let energy = 0;
  for (let i = 0; i < n; i += 1) energy += samples[i] * samples[i];
  const rms = Math.sqrt(energy / n);
  if (rms < 260) return { f0: 0, strength: 0 };   // 静音/底噪：不算
  const minLag = Math.floor(SAMPLE_RATE / MAX_F0);
  const maxLag = Math.min(n - 2, Math.floor(SAMPLE_RATE / MIN_F0));
  let bestLag = 0;
  let best = 0;
  let norm = 0;
  for (let i = 0; i < n; i += 1) norm += samples[i] * samples[i];
  if (!norm) return { f0: 0, strength: 0 };
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let sum = 0;
    for (let i = 0; i < n - lag; i += 1) sum += samples[i] * samples[i + lag];
    const score = sum / norm;
    if (score > best) { best = score; bestLag = lag; }
  }
  if (!bestLag || best < 0.32) return { f0: 0, strength: best };
  return { f0: SAMPLE_RATE / bestLag, strength: best };
}

/** 整段 PCM → 中位基频 + 有声比例 */
function estimateF0(pcm) {
  const total = Math.floor(pcm.length / 2);
  if (total < FRAME) return { f0: 0, voicedRatio: 0, frames: 0 };
  const samples = new Float32Array(total);
  for (let i = 0; i < total; i += 1) samples[i] = pcm.readInt16LE(i * 2);
  const f0s = [];
  let frames = 0;
  for (let start = 0; start + FRAME <= total; start += HOP) {
    frames += 1;
    const { f0 } = frameF0(samples.subarray(start, start + FRAME));
    if (f0 > MIN_F0 && f0 < MAX_F0) f0s.push(f0);
  }
  if (!f0s.length) return { f0: 0, voicedRatio: 0, frames };
  f0s.sort((a, b) => a - b);
  // 去掉最两端 10%：清嗓、咳嗽、笑声会把中位数带飞
  const lo = Math.floor(f0s.length * 0.1);
  const hi = Math.max(lo + 1, Math.ceil(f0s.length * 0.9));
  const core = f0s.slice(lo, hi);
  const median = core[Math.floor(core.length / 2)] || f0s[Math.floor(f0s.length / 2)];
  return { f0: Math.round(median * 10) / 10, voicedRatio: f0s.length / frames, frames };
}

/**
 * 基频 → 最接近的内置音色 + 变调（半音）。
 * 只挑女声三档：样本明显低于 150Hz 才认为是男声（Ethan），
 * 因为绝大多数用户丢的是女声样本，误判成男声的代价更大。
 */
function fitVoice(f0) {
  const hz = Number(f0) || 0;
  if (!hz) return { voice: '', pitch: 0 };
  const order = hz < 150
    ? ['Ethan', 'Chelsie', 'Serena', 'Cherry']
    : ['Cherry', 'Serena', 'Chelsie'];
  let best = order[0];
  let bestDiff = Infinity;
  for (const v of order) {
    const d = Math.abs(Math.log2(hz / VOICE_BASE_F0[v]));
    if (d < bestDiff) { bestDiff = d; best = v; }
  }
  const semis = 12 * Math.log2(hz / VOICE_BASE_F0[best]);
  const pitch = Math.max(-6, Math.min(6, Math.round(semis * 2) / 2));
  return { voice: best, pitch };
}

/**
 * 分析一个音频文件。
 * @returns {{ok:boolean, error?:string, f0?:number, voicedRatio?:number, seconds?:number, voice?:string, pitch?:number, note?:string}}
 */
function analyze(file) {
  if (!file || !fs.existsSync(file)) return { ok: false, error: '文件不见了' };
  const size = (() => { try { return fs.statSync(file).size; } catch { return 0; } })();
  if (!size) return { ok: false, error: '文件是空的' };
  if (size > 30 * 1024 * 1024) return { ok: false, error: '样本太大了（>30MB），剪 10~30 秒就够' };
  const decoded = decodePcm(file);
  if (decoded.error) return { ok: false, error: decoded.error };
  const { f0, voicedRatio } = estimateF0(decoded.pcm);
  const seconds = Math.round((decoded.pcm.length / 2 / SAMPLE_RATE) * 10) / 10;
  if (!f0) return { ok: false, error: '这段里没听到人声（可能是纯音乐/太小声），换一段干净说话的录音' };
  if (voicedRatio < MIN_VOICED_RATIO) {
    return { ok: false, error: `人声太少（只占 ${Math.round(voicedRatio * 100)}%），换一段说话为主的录音` };
  }
  const { voice, pitch } = fitVoice(f0);
  const note = `基频约 ${Math.round(f0)}Hz → 用 ${voice}${pitch ? `，变调 ${pitch > 0 ? '+' : ''}${pitch} 半音` : ''}`;
  return { ok: true, f0, voicedRatio, seconds, voice, pitch, note };
}

module.exports = { VOICE_BASE_F0, findFfmpeg, decodePcm, estimateF0, fitVoice, analyze };
