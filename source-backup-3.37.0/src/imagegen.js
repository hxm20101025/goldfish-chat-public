'use strict';

/**
 * 让她「画」一张自己的朋友圈配图。
 *
 * 为什么不用搜图：搜出来的图经常驴唇不对马嘴（实测按「这周被问得最多的一句话是处不处」
 * 搜到过一张汉语词典动图）。既然朋友圈是「她自己」发的，配图最好也是「她自己」。
 *
 * 走的是阿里云通义万相（用户已经配了 dashscope 的 key，TTS/ASR 用的就是同一个）。
 * 流程是异步的：提交任务 → 轮询 task_id → 拿 oss url → 下载到 data/moments-img/。
 *
 * 失败一律不抛异常：调用方拿到 ok:false 就退回搜图，发朋友圈不能因为画不出图就卡住。
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
// 2026-11-27：按 provider 解析 Key，来源可解释；绝不拿错家的 Key 打别家接口
const { resolveSecret, maskSecret } = require('./secrets');

/**
 * 2026-11-27：出图人设锚点统一。
 * 根因：src/config.js 的 persona.appearance 已经是「蓝紫渐变长卷发 + 鲸鳍耳 + 鲸尾 + 女仆头饰」，
 * 但这里的旧 CHARACTER 还写着「深蓝长发 + 小鲸鱼发饰」，两套人设在 prompt 里打架，
 * 实测出图仍是深蓝直发、没有鲸鳍耳/鲸尾。现在以 config.persona.appearance 为真源，
 * 并用 PERSONA_REQUIRED 兜底，无论参考图描述怎么写都不许把角色特征丢掉。
 */
const STYLE_BASE = [
  '日系二次元动画插画风格，赛璐璐平涂，清晰干净的线稿，通透鲜亮的色彩，动画截图质感',
  '必须是画出来的动漫角色，不是真人摄影、不是 cosplay 实拍、不是 3D 渲染',
].join('，');

const DEFAULT_APPEARANCE = '蓝紫色渐变长卷发，白色蕾丝女仆头饰＋两侧蓝色蝴蝶结，鲸鳍形状的耳朵；' +
  '深藏青长袖女仆连衣裙配纯白蕾丝围裙与白色荷叶边（围裙正中绣一只蓝鲸），裙摆是星空纹；' +
  '背后一个大白蝴蝶结，蓝色鲸鱼尾从裙后伸出来；白袜配深蓝玛丽珍鞋。';

const PERSONA_REQUIRED = [
  '蓝紫色渐变长卷发',
  '鲸鳍形状的耳朵',
  '鲸鱼尾',
  '白色蕾丝女仆头饰',
];

const PERSONA_FORBID = '不要画成深蓝直发、不要普通人耳、不要没有鲸鱼尾、不要没有女仆头饰';

/** 兼容旧调用点：CHARACTER 现在表示「画风 + 当前人设锚点」 */
const CHARACTER = [STYLE_BASE, '一位少女：' + DEFAULT_APPEARANCE, PERSONA_FORBID].join('，');

/**
 * 把人设描述收敛成不会被模型忽略的硬锚点。
 * 传进来的 appearance 可以是 config.persona.appearance，也可以是参考图识别出的长相描述；
 * 缺失的关键特征一律补齐，旧的「深蓝直发」写法一律纠正。
 */
function personaAnchorOf(config = {}) {
  let base = String((config && config.persona && config.persona.appearance) || '').trim() || DEFAULT_APPEARANCE;
  base = base
    .replace(/深蓝色长发/g, '蓝紫色渐变长卷发')
    .replace(/深蓝长发/g, '蓝紫色渐变长卷发')
    .replace(/小鲸鱼造型的银蓝色发饰/g, '白色蕾丝女仆头饰');
  const missing = PERSONA_REQUIRED.filter((k) => !base.includes(k));
  return [base, missing.length ? missing.join('、') : '', PERSONA_FORBID].filter(Boolean).join('；');
}

/**
 * 图生图（wan2.5-i2i-preview）的画风硬规则。
 * 参考照本身是二次元三视图设定图，但旧提示词写「保持参考图画风 + 生活照/自拍」，
 * 实测会被模型带成真人 cosplay 自拍（2026-11-21 23:30 那张）。
 * 所以这里明确：参考图只锁人物身份，画风必须二次元，且不许照抄三视图排版。
 */
const I2I_STYLE_RULE = [
  '【画风硬性规则】把参考图重绘成日系二次元动画插画：赛璐璐平涂、清晰线稿、通透色彩、动画截图质感',
  '不要照搬参考图里的三视图排版、白底、设定图分格、局部放大框',
  '绝对不要真人摄影、写实皮肤质感、cosplay 实拍、3D 渲染',
].join('；');

function i2iStyleRuleOf(appearance = '') {
  return [
    I2I_STYLE_RULE,
    '参考图只用来锁定人物身份（' + personaAnchorOf({ persona: { appearance } }) + '）',
    PERSONA_FORBID,
  ].join('；');
}

/**
 * 2026-11-29：把参考照的自动视觉描述归一，去掉会和人设锚点打架的说法。
 * 自动描述常写「长长的蓝色头发 / 深蓝色女仆裙 / 黑色高跟鞋」，
 * 和人设「蓝紫色渐变长卷发 / 鲸鳍耳 / 鲸尾 / 深蓝玛丽珍鞋」直接冲突，
 * 两个身份锚点并存 → 出图左右摇摆、不像本人。
 * 保留不冲突的五官/年纪线索，冲突的发色/服装/鞋整段剔除。
 */
function normalizeRefLook(desc) {
  const s = String(desc || '').trim();
  if (!s) return '';
  // 会和人设锚点打架的说法：发色/发型、服装、鞋、装饰。含这些的分句整段丢，
  // 只从中救出「带颜色的眼睛」这一不冲突的五官线索。
  const conflict = /头发|发型|发色|女仆(裙|装)|裙|高跟鞋|鞋|蕾丝|蝴蝶结|围裙|服饰|穿着|衣服|装扮/;
  const keep = /皮肤|身材|纤细|娇小|清瘦|可爱|精致|年轻|岁|少女|圆脸|白皙|优雅|清新|脸型|五官|眼睛/;
  const parts = s.split(/[；;，,。]/).map((x) => x.trim()).filter(Boolean);
  const kept = [];
  for (const p of parts) {
    if (conflict.test(p)) {
      // 「长长的蓝色头发和明亮的蓝绿色眼睛」→ 只留「蓝绿色眼睛」
      const eyes = p.match(/(?:明亮|大大的|蓝绿色|蓝色|黑色|棕色|深蓝色)的?(?:蓝绿色|蓝色|黑色|棕色)?眼睛/)
        || p.match(/(?:蓝绿色|蓝色|黑色|棕色)眼睛/);
      if (eyes) kept.push(eyes[0]);
      continue;
    }
    if (keep.test(p)) kept.push(p);
  }
  // 去重（同一线索可能被多段抽出，如两个年龄段都提到蓝绿色眼睛）
  const seen = new Set();
  return kept.filter((x) => {
    const k = String(x).trim();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  }).join('，');
}

/** 不许出现的东西（写进负面描述，万相支持 negative_prompt） */
const NEGATIVE = [
  '写实照片', '真人摄影', 'cosplay 实拍', '写实皮肤质感', '3D渲染', '真人',
  '三视图', '设定图分格', '白底', '畸变的手指', '多余的手', '文字', '水印',
  '低分辨率', '模糊', '破损的脸', '左右不对称',
  // 2026-11-27：自拍构图里入镜的手臂被画成真人照片的手（见 genmwyqir9vgo1n.png）
  '真人照片的手', '写实的手', '写实指甲', '真实皮肤纹理',
  // 2026-12-06 用户实测修复（POV-04）：场景参考图本身带钟 ——
  // data/persona/scenes/卧室.jpg 床头柜上有橙色闹钟、厨房.jpg 橱柜顶上有 LED 数码钟。
  // POV 拿场景图当底图重绘时，模型忠实地把钟（连数字）一起抄进了画面，
  // 只靠正向的 NO_TEXT_RULE 完全挡不住。这里补进负面词，单独点名钟表类物件。
  '钟表', '时钟', '闹钟', '电子钟', '数码时钟', '表盘', '数字显示屏', '计时器',
].join('，');

/**
 * 画面里不许出现任何文字类元素（2026-11-22 用户要求「生成的图片上不要带时间水印」）。
 *
 * 这条是**正向提示词里的禁令**，和 NEGATIVE 里的「文字/水印」互为补充：
 * 实测只靠 negative_prompt 挡不住——旧提示词把「现在是10:51」写进了正向描述，
 * 模型就老老实实把 10:51 画到右上角。所以正向这边也要明确说「不要画」。
 */
const NO_TEXT_RULE = '画面里不要出现任何文字、数字、钟表时刻、日期、字幕、水印、签名或手机 UI 界面';

const DEFAULT_MODEL = 'wanx2.1-t2i-turbo';
const DEFAULT_SIZE = '1024*1024';
const MAX_WAIT_MS = 90000;

/**
 * 2026-11-27：OpenAI Images API（gpt-image-1 / DALL·E 3）作为可选画图引擎。
 * 为什么不写死：用户之后要导入自己的 OpenAI Key，先把链路和设置项铺好，
 * 没有 Key 时明确报错，绝不假装成功。
 *   - 官方端点 https://api.openai.com/v1/images/generations（同步返回，不用轮询）
 *   - 支持 b64_json（gpt-image-1 默认）和 url（DALL·E 3）两种返回，都落盘成真实文件
 *   - negative_prompt / prompt_extend 是万相专有，OpenAI 不支持 —— 把禁令并进正向提示词
 */
const OPENAI_ENDPOINT = 'https://api.openai.com/v1/images/generations';
// 2026-11-28：gpt-image-1 支持 /v1/images/edits，可一次传多张参考图（最多 16 张），
// 也就是「照着人物照 + 场景照画」——OpenAI 不再只能纯文生图。
const OPENAI_EDITS_ENDPOINT = 'https://api.openai.com/v1/images/edits';
const DEFAULT_OPENAI_MODEL = 'gpt-image-1';
const OPENAI_SIZE = '1024x1024';

/**
 * 2026-12-06：把 image.size 归一化成 OpenAI 认识的尺寸。
 * 用户常按万相习惯填 `1024*1024`，OpenAI 只认 `1024x1024` 这种写法；
 * 不认识的尺寸回退默认，避免直接把 400 甩给用户。
 */
function openAISizeOf(raw) {
  const v = String(raw || '').trim().replace(/\*/g, 'x').toLowerCase();
  if (!v) return OPENAI_SIZE;
  if (/^(1024x1024|1536x1024|1024x1536)$/.test(v)) return v;
  return OPENAI_SIZE;
}

/**
 * 她常去的场景（2026-11-22 用户要求：「她长在的地方【可以添加或删除：
 * 她的房间 厨房 客厅 画室 厕所等等常去的场景图片生成时参考她在干什么
 * 或命令她去干什么参考生成】」）。
 *
 * 这份只是**默认值**，真正生效的是 config.image.places（人设页可增删）。
 * 画图时两处用到：
 *   ① 用户/作息提到其中某个地方 → 画面地点就定在那里
 *   ② pov 镜头 → 「就在她的<场景>里」
 */
const DEFAULT_PLACES = [
  '她的房间', '厨房', '客厅', '画室', '厕所', '浴室', '阳台', '书房',
];

function endpointOf(baseUrl) {
  const base = String(baseUrl || '').trim();
  if (!base) return 'https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis';
  // 用户可能把 baseUrl 写成完整的图片接口，也可能只写域名
  if (/text2image\/image-synthesis/.test(base)) return base;
  if (/\/api\/v1$/.test(base)) return base + '/services/aigc/text2image/image-synthesis';
  if (/dashscope/.test(base)) return 'https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis';
  return 'https://dashscope.aliyuncs.com/api/v1/services/aigc/text2image/image-synthesis';
}

const OFFICIAL_API_V1 = 'https://dashscope.aliyuncs.com/api/v1';

/**
 * 自定义 baseUrl 时，把「/api/v1」这一层取出来给别的接口用（轮询、上传策略）。
 * 2026-11-26 复查修复（R3 B23）：以前只有提交地址跟 baseUrl 走，轮询/上传写死官方域名，
 * 于是走代理或本地网关时「提交成功、永远查不到、参考图传不上去」。
 * 认不出是谁家域名时**不猜**，返回空串，调用方回落到官方地址（保持旧行为）。
 */
function apiV1Of(baseUrl) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) return '';
  const m = base.match(/^(https?:\/\/[^/]+)\/api\/v1/);
  if (!m) return '';
  const host = m[1].toLowerCase();
  // 官方域名：原样走官方常量，避免 http/https 或端口写法差异
  if (/dashscope\.aliyuncs\.com$/.test(host)) return OFFICIAL_API_V1;
  return m[1] + '/api/v1';
}

/** 轮询地址：跟 baseUrl 走；认不出就官方 */
function tasksUrlOf(baseUrl, taskId) {
  const v1 = apiV1Of(baseUrl) || OFFICIAL_API_V1;
  return v1 + '/tasks/' + encodeURIComponent(String(taskId || ''));
}

function request(url, { method = 'GET', headers = {}, body = null, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    // 2026-11-25 审计修复（report_imgtts F-09）：以前无条件 https —— 把 baseUrl
    // 换成本地网关（http://127.0.0.1:xxx）时 request 直接坏。按协议选模块。
    const mod = u.protocol === 'http:' ? http : https;
    const opts = {
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search,
      method,
      headers: { ...headers },
      timeout: timeoutMs,
    };
    if (body) opts.headers['Content-Length'] = Buffer.byteLength(body);
    const req = mod.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, buf, text: () => buf.toString('utf8') });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('请求超时')); });
    if (body) req.write(body);
    req.end();
  });
}

/**
 * 把「她这一刻想表达的」翻成一句画面描述。
 * 不用模型也行 —— 直接用正文的情绪做映射，稳且快。
 */
function sceneOf(text, kind) {
  const t = String(text || '');
  if (/[夜晚上深夜凌晨]/.test(t) && /(睡|困|梦)/.test(t)) return '夜晚，她趴在窗边看着远处的灯火，神情有点倦';
  if (/(风吹|凉|冷|冬天)/.test(t)) return '微风吹过的傍晚，她的头发和裙摆被轻轻吹起，站在空旷的街角';
  if (/(雨)/.test(t)) return '下着小雨，她撑着一把深蓝色的伞站在屋檐下，脚边有水洼的倒影';
  if (/(太阳|热|夏天|晒)/.test(t)) return '夏日的午后，她抬手挡着阳光，眯起眼睛笑，背景是明亮的天空';
  if (/(累|烦|难受|撑不住|难过)/.test(t)) return '她抱着膝盖坐在台阶上，垂着眼睛，周围很安静，光线柔和偏冷';
  if (/(开心|高兴|笑|好玩|可爱)/.test(t)) return '她笑得很开心，双手背在身后微微侧头，背景是明亮的浅色';
  if (/(吃|饭|饿|好吃|奶茶|咖啡)/.test(t)) return '她捧着一杯热饮坐在桌边，桌上摆着点心，暖色调的室内光';
  if (/(书|学|课|读|考)/.test(t)) return '她坐在书桌前，桌上摊着书和笔记，台灯暖光照在侧脸上';
  if (/(朋友|一起|大家|群)/.test(t)) return '她和一起玩的人并排站着，回头冲着镜头笑，画面热闹明亮';
  if (kind === 'life') return '她走在一条安静的街道上，回头看了一眼，日常生活的随手一幕';
  if (kind === 'mood') return '她侧脸对着光，表情平静，背景虚化成柔和的色块';
  return '她站在窗边，外面是柔和的天光，安静地看着远处';
}

/**
 * 拼出给万相的完整 prompt。
 * @param {object} opts
 *   - text  朋友圈正文（用来决定场景）
 *   - kind  text / life / mood
 *   - extra 额外要求（网页上手填的，比如「穿睡衣」「在海边」）
 */
function buildImagePrompt({ text = '', kind = '', extra = '', appearance = '' } = {}) {
  const parts = [STYLE_BASE, '一位少女：' + personaAnchorOf({ persona: { appearance } }), PERSONA_FORBID];
  parts.push(sceneOf(text, kind));
  const ex = String(extra || '').trim();
  if (ex) parts.push(ex);
  parts.push('构图干净，主体居中，柔和均匀的光线');
  return parts.join('。');
}

/**
 * 画一张图并落到本地。
 *
 * @param {object} opts
 *   - apiKey / baseUrl / model / size  （不传就用调用方给的默认）
 *   - dir      存到哪个目录
 *   - prompt   完整画面描述（不给就用 buildImagePrompt 由 text 推）
 *   - text / kind / extra  见 buildImagePrompt
 * @returns {Promise<{ok:boolean, file?:string, url?:string, prompt?:string, actualPrompt?:string, error?:string}>}
 */
/** 把任务轮询 + 下载落盘抽出来：文生图和图生图（万相编辑）共用同一套 */
async function pollTask(taskId, { apiKey, dir = '.', timeoutMs = MAX_WAIT_MS, what = '画画', pollUrl } = {}) {
  const started = Date.now();
  // 2026-11-25 修复：轮询地址可由调用方传（跟自定义 baseUrl），默认还是官方 dashscope
  const qUrl = pollUrl || 'https://dashscope.aliyuncs.com/api/v1/tasks/' + taskId;
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 3000));
    let last = null;
    try {
      const q = await request(qUrl, {
        headers: { Authorization: 'Bearer ' + apiKey },
        timeoutMs: 20000,
      });
      last = JSON.parse(q.text());
    } catch {
      continue;                       // 单次查询失败不打断，继续等
    }
    const st = last && last.output && last.output.task_status;
    if (st === 'FAILED') {
      return { ok: false, error: what + '失败：' + String((last.output && (last.output.message || last.output.code)) || '') };
    }
    if (st === 'SUCCEEDED') {
      const first = ((last.output && last.output.results) || [])[0] || {};
      const imgUrl = first.url;
      if (!imgUrl) return { ok: false, error: what + '完了但没给图片地址' };
      try {
        fs.mkdirSync(dir, { recursive: true });
        const got = await request(imgUrl, { timeoutMs: 60000 });
        if (got.status !== 200 || !got.buf || got.buf.length < 3000) {
          return { ok: false, error: '图片下载失败（HTTP ' + got.status + '）', url: imgUrl };
        }
        // 字节头认格式：万相常返回 png，但也可能给 jpg
        const b = got.buf;
        let ext = 'jpg';
        if (b[0] === 0x89 && b[1] === 0x50) ext = 'png';
        else if (b[0] === 0xff && b[1] === 0xd8) ext = 'jpg';
        else if (b.slice(0, 4).toString() === 'RIFF') ext = 'webp';
        const file = path.join(dir, 'gen' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + '.' + ext);
        fs.writeFileSync(file, b);
        return { ok: true, file, url: imgUrl, actualPrompt: String(first.actual_prompt || ''), bytes: b.length };
      } catch (err) {
        return { ok: false, error: '图片存不下来：' + String((err && err.message) || err), url: imgUrl };
      }
    }
    // PENDING / RUNNING → 继续等
  }
  return { ok: false, error: what + '超时了（等了 ' + Math.round(timeoutMs / 1000) + ' 秒还没出来）' };
}

/**
 * OpenAI Images API 文生图。同步接口：一次请求直接拿 b64_json 或 url，落盘成文件。
 * 返回结构与万相保持一致（ok/file/url/prompt/bytes/model/provider），调用方不用改。
 */
async function generateOpenAIImage({
  apiKey = '', baseUrl = '', model = DEFAULT_OPENAI_MODEL, dir = '.',
  prompt = '', timeoutMs = MAX_WAIT_MS, negative = '', size = '',
} = {}) {
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, provider: 'openai', error: '没配 OpenAI 的 Key（填 image.apiKey 或之后导入）' };
  let url = String(baseUrl || '').trim() || OPENAI_ENDPOINT;
  // 用户可能只填域名 / 填 /v1 / 填完整 generations 路径，都归一化到 generations
  if (/\/images\/generations$/.test(url)) { /* 已经是完整端点 */ }
  else if (/\/v1\/?$/.test(url)) url = url.replace(/\/+$/, '') + '/images/generations';
  else if (!/^https?:\/\//i.test(url)) url = OPENAI_ENDPOINT;

  // OpenAI 没有 negative_prompt 参数，只能把禁令写成一句「规则」放进正向。
  // 2026-11-27：以前是一串裸词（`不要写实照片、真人、cosplay…`）直接拼在末尾，
  // 和「把负面词当正向描述」是同一个坑 —— 这里改写成明确的条件句，
  // 并优先用调用方摘出来的负面词（前后缀里的 bad anatomy 等）。
  const negList = String(negative || '').trim() || NEGATIVE;
  const rule = '【必须遵守】这是一张二维手绘动画插画，不是照片：不要写实照片、真人摄影、'
    + 'cosplay 实拍、3D 渲染，禁止摄影质感、真人面孔、文字、水印、签名。也不要画这些：' + negList.slice(0, 600);
  const fullPrompt = String(prompt || '').includes('【必须遵守】') ? String(prompt) : String(prompt) + '。' + rule;
  const body = JSON.stringify({
    model: String(model || DEFAULT_OPENAI_MODEL),
    prompt: fullPrompt.slice(0, 4000),
    n: 1,
    // 2026-12-06（S2 尺寸不可控）：以前写死 1024x1024，用户在设置里填什么都不生效。
    // OpenAI 只认 1024x1024 / 1536x1024 / 1024x1536，其它值照旧回退默认。
    size: openAISizeOf(size),
  });

  let res;
  try {
    res = await request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body,
      timeoutMs: Math.min(timeoutMs, 180000),
    });
  } catch (err) {
    return { ok: false, provider: 'openai', error: '连不上 OpenAI 画图接口：' + String((err && err.message) || err), prompt: fullPrompt };
  }

  let out = null;
  try { out = JSON.parse(res.text()); } catch { /* 下面统一报错 */ }
  if (res.status !== 200 || !out) {
    const msg = (out && out.error && (out.error.message || out.error.code)) || ('HTTP ' + res.status);
    return { ok: false, provider: 'openai', error: 'OpenAI 画图失败：' + String(msg), prompt: fullPrompt };
  }
  const item = Array.isArray(out.data) && out.data[0];
  if (!item) return { ok: false, provider: 'openai', error: 'OpenAI 没返回图片数据', prompt: fullPrompt };

  fs.mkdirSync(dir, { recursive: true });
  const name = 'gen' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  try {
    if (item.b64_json) {
      const buf = Buffer.from(String(item.b64_json), 'base64');
      if (buf.length < 3000) return { ok: false, provider: 'openai', error: 'OpenAI 返回的图片太小（' + buf.length + ' 字节）', prompt: fullPrompt };
      const isPng = buf.length > 24 && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
      const file = path.join(dir, name + (isPng ? '.png' : '.jpg'));
      fs.writeFileSync(file, buf);
      return { ok: true, provider: 'openai', model: String(model || DEFAULT_OPENAI_MODEL), file,
        url: '/api/image/file?f=' + encodeURIComponent(path.basename(file)), prompt: fullPrompt,
        actualPrompt: String(item.revised_prompt || ''), bytes: buf.length };
    }
    if (item.url) {
      const got = await request(item.url, { timeoutMs: 60000 });
      if (got.status !== 200 || got.buf.length < 3000) {
        return { ok: false, provider: 'openai', error: 'OpenAI 图片下载失败（HTTP ' + got.status + '）', prompt: fullPrompt, url: item.url };
      }
      const b = got.buf;
      const ext = b[0] === 0x89 && b[1] === 0x50 ? '.png' : '.jpg';
      const file = path.join(dir, name + ext);
      fs.writeFileSync(file, b);
      return { ok: true, provider: 'openai', model: String(model || DEFAULT_OPENAI_MODEL), file,
        url: '/api/image/file?f=' + encodeURIComponent(path.basename(file)), prompt: fullPrompt,
        actualPrompt: String(item.revised_prompt || ''), bytes: b.length };
    }
    return { ok: false, provider: 'openai', error: 'OpenAI 返回里既没有 b64_json 也没有 url', prompt: fullPrompt };
  } catch (err) {
    return { ok: false, provider: 'openai', error: 'OpenAI 图片落盘失败：' + String((err && err.message) || err), prompt: fullPrompt };
  }
}

/**
 * 2026-11-28：OpenAI gpt-image-1 的 /v1/images/edits（多参考图）。
 * 和文生图不同，这条接口可以一次传多张参考图，实现「照着人物照 + 场景照画」——
 * 之前我在 CHANGELOG 里写「OpenAI 只能文生图、脸不像只能用 ark」是错的，
 * 官方文档明确 gpt-image-1 支持 edits 且最多 16 张参考图。这里用 multipart/form-data
 * 把每张参考图作为独立的 `image` 字段上传（gpt-image-1 支持多张），人物照排前面定身份，
 * 场景照补「这个地方长什么样」。
 *
 * 参考：https://developers.openai.com/api/reference/resources/images/methods/edit
 *      https://ai.azure.com/api-reference/images/create-image-edit-multipart-images-create-image-edit-json/
 */
async function generateOpenAIEdits({
  apiKey = '', baseUrl = '', model = DEFAULT_OPENAI_MODEL, dir = '.',
  prompt = '', imageFiles = [], timeoutMs = MAX_WAIT_MS, negative = '', size = '',
} = {}) {
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, provider: 'openai', error: '没配 OpenAI 的 Key（填 image.apiKey 或导入）' };
  const files = (Array.isArray(imageFiles) ? imageFiles : []).filter((f) => f && fs.existsSync(f)).slice(0, 16);
  if (!files.length) return { ok: false, provider: 'openai', error: 'OpenAI 参考图生成需要至少一张参考图文件' };

  let url = String(baseUrl || '').trim() || OPENAI_EDITS_ENDPOINT;
  // baseUrl 可能是官方域名 / 只写到 /v1 / 写到 generations；统一归一到 edits
  try {
    const u = new URL(url);
    let p = u.pathname.replace(/\/+$/, '');
    if (/\/images\/generations$/.test(p)) p = p.replace(/\/images\/generations$/, '/images/edits');
    else if (/\/images\/edits$/.test(p)) { /* 已是 edits */ }
    else if (/\/v1$/.test(p)) p = p + '/images/edits';
    else if (p === '' || p === '/') p = '/v1/images/edits';
    else p = p + '/images/edits';
    url = u.protocol + '//' + u.host + p;
  } catch { url = OPENAI_EDITS_ENDPOINT; }

  // OpenAI 没有 negative_prompt：把禁令写成明确的条件句并进正向（同文生图）
  const negList = String(negative || '').trim() || NEGATIVE;
  const rule = '【必须遵守】这是一张二维手绘动画插画，不是照片：不要写实照片、真人摄影、'
    + 'cosplay 实拍、3D 渲染，禁止摄影质感、文字、水印、签名。也不要画这些：' + negList.slice(0, 600);
  const fullPrompt = String(prompt || '').includes('【必须遵守】') ? String(prompt) : String(prompt) + '。' + rule;

  // 手写 multipart/form-data：每张参考图一个 image 字段（gpt-image-1 支持多张）
  const boundary = '----WhaleOpenAIEdit' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const chunks = [];
  const part = (name, value) => Buffer.from(
    '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + value + '\r\n', 'utf8');
  chunks.push(part('model', String(model || DEFAULT_OPENAI_MODEL)));
  chunks.push(part('prompt', fullPrompt.slice(0, 4000)));
  chunks.push(part('n', '1'));
  chunks.push(part('size', openAISizeOf(size)));
  for (const f of files) {
    chunks.push(Buffer.from(
      '--' + boundary + '\r\nContent-Disposition: form-data; name="image"; filename="'
      + path.basename(f).replace(/"/g, '') + '"\r\nContent-Type: application/octet-stream\r\n\r\n', 'utf8'));
    chunks.push(fs.readFileSync(f));
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }
  chunks.push(Buffer.from('--' + boundary + '--\r\n', 'utf8'));
  const body = Buffer.concat(chunks);

  let res;
  try {
    res = await request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        Authorization: 'Bearer ' + key,
      },
      body, timeoutMs: Math.min(timeoutMs, 180000),
    });
  } catch (err) {
    return { ok: false, provider: 'openai', error: '连不上 OpenAI 参考图接口：' + String((err && err.message) || err), prompt: fullPrompt };
  }
  let out = null;
  try { out = JSON.parse(res.text()); } catch { /* 下面统一报错 */ }
  if (res.status !== 200 || !out) {
    const msg = (out && out.error && (out.error.message || out.error.code)) || ('HTTP ' + res.status);
    return { ok: false, provider: 'openai', error: 'OpenAI 参考图生成失败：' + String(msg), prompt: fullPrompt };
  }
  const item = Array.isArray(out.data) && out.data[0];
  if (!item) return { ok: false, provider: 'openai', error: 'OpenAI 没返回图片数据', prompt: fullPrompt };
  // gpt-image-1 总是返回 b64_json；也兼容 url
  fs.mkdirSync(dir, { recursive: true });
  const name = 'gen' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  try {
    if (item.b64_json) {
      const buf = Buffer.from(String(item.b64_json), 'base64');
      if (buf.length < 3000) return { ok: false, provider: 'openai', error: 'OpenAI 返回的图片太小（' + buf.length + ' 字节）', prompt: fullPrompt };
      const isPng = buf.length > 24 && buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
      const file = path.join(dir, name + (isPng ? '.png' : '.jpg'));
      fs.writeFileSync(file, buf);
      return { ok: true, provider: 'openai', model: String(model || DEFAULT_OPENAI_MODEL), file,
        url: '/api/image/file?f=' + encodeURIComponent(path.basename(file)), prompt: fullPrompt,
        actualPrompt: String(item.revised_prompt || ''), bytes: buf.length, refs: files.length };
    }
    if (item.url) {
      const got = await request(item.url, { timeoutMs: 60000 });
      if (got.status !== 200 || got.buf.length < 3000) {
        return { ok: false, provider: 'openai', error: 'OpenAI 图片下载失败（HTTP ' + got.status + '）', prompt: fullPrompt, url: item.url };
      }
      const b = got.buf;
      const ext = b[0] === 0x89 && b[1] === 0x50 ? '.png' : '.jpg';
      const file = path.join(dir, name + ext);
      fs.writeFileSync(file, b);
      return { ok: true, provider: 'openai', model: String(model || DEFAULT_OPENAI_MODEL), file,
        url: '/api/image/file?f=' + encodeURIComponent(path.basename(file)), prompt: fullPrompt,
        actualPrompt: String(item.revised_prompt || ''), bytes: b.length, refs: files.length };
    }
    return { ok: false, provider: 'openai', error: 'OpenAI 返回里既没有 b64_json 也没有 url', prompt: fullPrompt };
  } catch (err) {
    return { ok: false, provider: 'openai', error: 'OpenAI 图片落盘失败：' + String((err && err.message) || err), prompt: fullPrompt };
  }
}

async function generateImage({
  apiKey = '', baseUrl = '', model = DEFAULT_MODEL, size = DEFAULT_SIZE,
  dir = '.', prompt = '', text = '', kind = '', extra = '', timeoutMs = MAX_WAIT_MS,
  promptPrefix = '', promptSuffix = '', provider = 'dashscope', appearance = '',
  shotKind = '',
} = {}) {
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, error: '没有配画画用的 Key（在设置里填 dashscope 或 OpenAI 的 Key）' };

  const base = String(prompt || '').trim() || buildImagePrompt({ text, kind, extra, appearance });
  // 2026-11-27 修复「人物不像 / 画成真人」：前后缀里的负面词一律摘出来，
  // 走 negative_prompt；正向里只留真正的风格词。第一人称词按 shotKind 决定去留。
  const composed = composePromptWithNegatives(base, {
    prefix: promptPrefix, suffix: promptSuffix, shotKind,
  });
  const finalPrompt = composed.prompt;

  // 2026-11-27：OpenAI 走独立的同步接口（提交即返回图片，没有 task_id 轮询）
  if (String(provider || '').toLowerCase() === 'openai') {
    return generateOpenAIImage({
      apiKey: key, baseUrl, model, dir, prompt: finalPrompt,
      negative: composed.negative, timeoutMs, size,
    });
  }

  // 2026-12-06 修复：以前 provider=ark 会掉进下面的 DashScope 分支 ——
  // 把「阿里云的请求格式」发到火山方舟的地址上，必然失败，而且报错还是英文。
  // 用户一旦在能力中心把画图切到火山方舟，朋友圈配图 / 换图就会全挂。
  if (String(provider || '').toLowerCase() === 'ark') {
    const arkOut = await generateArkImage({
      apiKey: key, baseUrl, model: model || DEFAULT_ARK_MODEL, prompt: finalPrompt,
      refs: [], size: size || '1K', dir, timeoutMs,
    });
    const out = { ...arkOut, prompt: finalPrompt };
    if (!out.ok) {
      out.rawError = out.error;
      out.error = friendlyImageError(out.error, { provider: 'ark' });
    }
    return out;
  }

  const url = endpointOf(baseUrl);
  const payload = JSON.stringify({
    model,
    // negative_prompt 用「内置 + 从前后缀里摘出来的」，不再只是内置那份
    input: { prompt: finalPrompt, negative_prompt: composed.negative || NEGATIVE },
    parameters: { size: String(size || DEFAULT_SIZE), n: 1, prompt_extend: true },
  });

  let submitted;
  try {
    submitted = await request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + key,
        'X-DashScope-Async': 'enable',
      },
      body: payload,
      timeoutMs: 30000,
    });
  } catch (err) {
    return { ok: false, error: '连不上画画服务：' + String((err && err.message) || err), prompt: finalPrompt };
  }

  let head = null;
  try { head = JSON.parse(submitted.text()); } catch { head = null; }
  if (submitted.status !== 200 || !head) {
    const msg = (head && (head.message || head.code)) || ('HTTP ' + submitted.status);
    // 2026-12-06：上游原文统一翻成人话（用户报「只看到一句英文」）
    return { ok: false, error: friendlyImageError('画画任务没提交成功：' + msg, { provider: 'dashscope' }), prompt: finalPrompt, rawError: String(msg) };
  }

  const taskId = head.output && head.output.task_id;
  if (!taskId) return { ok: false, error: '画画任务没拿到 task_id', prompt: finalPrompt };

  // 2026-11-25 审计修复（report_imgtts F-08）：轮询地址以前写死官方 dashscope，
  // 自定义 baseUrl（本地网关/代理）时任务永远查不到。现在跟 baseUrl 走。
  // 2026-11-26 复查修复（R3 B21/P0）：这段原来写在 taskId 声明之前 —— const 的
  // 暂时性死区让 generateImage 每次都在这里抛 ReferenceError，纯文生图 100% 失败、
  // 调用方 try/catch 静默降级，朋友圈配图/网页换图全成了「没画出来」。移到这里。
  const pollUrl = tasksUrlOf(baseUrl, taskId);

  // 轮询：万相一般 5~20 秒出图
  const out = await pollTask(taskId, { apiKey: key, dir, timeoutMs, pollUrl });
  if (!out.ok) return { ok: false, error: out.error, prompt: finalPrompt, url: out.url };
  return {
    ok: true,
    file: out.file,
    url: out.url,
    prompt: finalPrompt,
    actualPrompt: out.actualPrompt || '',
    bytes: out.bytes,
    // 2026-12-09 实测修复：文生图成功分支也不回 model，网页上显示不出「这次用了哪个模型」
    model: String(model || DEFAULT_MODEL),
    provider: 'dashscope',
  };
}

module.exports = {
  CHARACTER, NEGATIVE, DEFAULT_MODEL, DEFAULT_SIZE, MAX_WAIT_MS,
  buildImagePrompt, sceneOf, generateImage, endpointOf,
};

/* ==================== 她的照片：多参考图（火山方舟 Seedream） ==================== */

/**
 * 通义万相只吃文字，喂不了参考照；要「三张照片保持同一张脸」得用支持多图参考的模型。
 * 火山方舟 Seedream 4.0：一个请求可带 2~14 张参考图（base64 或 URL），
 * 这里按「现在 → 少女 → 童年」的顺序把已有的照片都塞进去。
 */
const ARK_ENDPOINT = 'https://ark.cn-beijing.volces.com/api/v3/images/generations';

/** 万相图生图（通用图像编辑）的默认端点：拿一张照片当底图，按指令改 */
const DASHSCOPE_EDIT_ENDPOINT = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/image2image/image-synthesis';
const DASHSCOPE_I2I_ENDPOINT = DASHSCOPE_EDIT_ENDPOINT;   // wan2.5-i2i-preview 走 image2image/image-synthesis 异步端点
const DEFAULT_I2I_MODEL = 'wan2.5-i2i-preview';      // 万相图生图预览版：参考图保人物 + 生成新场景
const ROMANTIC_I2I_NOOP = 0;   // 占位防误删
const DEFAULT_DASHSCOPE_EDIT_MODEL = 'wanx2.1-imageedit';

/**
 * 前缀/后缀词：自动套在画面描述两端。
 * 描述里已经有同样的词就不重复拼（模型或用户手写了相同风格词时）。
 */
function applyAffixes(prompt, { prefix = '', suffix = '' } = {}) {
  let p = String(prompt || '').trim();
  const pre = String(prefix || '').trim();
  const suf = String(suffix || '').trim();
  if (pre && !p.includes(pre)) p = pre.replace(/[，,。.\s]+$/, '') + '，' + p;
  if (suf && !p.includes(suf)) p = p + '，' + suf.replace(/^[，,。.\s]+/, '');
  return p;
}

/* ==================== 2026-11-27：前后缀里的「负面词」必须拆出去 ==================== */

/**
 * 判定一段提示词是不是**负面词**（该进 negative_prompt，而不是正向描述）。
 *
 * 为什么必须拆：
 *   用户的 image.promptSuffix 末尾混进了
 *   `(worst quality, low quality:1.4), text, watermark, signature, bad anatomy,
 *    bad hands, realistic, 3D, complex background.`
 *   这些本来是 negative_prompt 的内容，却被 applyAffixes 原样拼进**正向**提示词。
 *   图像模型看到正向里有 "realistic, 3D, bad anatomy"，会把这些当成要画的东西 ——
 *   实测生成了一张**真人 cosplay 照片**（genmwqken0it1kl.png），
 *   人设、画风、场景全被带崩。这是「人物不像」的首要原因。
 */
const NEGATIVE_SEGMENT_RE = new RegExp(
  [
    'worst quality', 'low quality', 'normal quality', '低质量', '最差画质',
    'lowres', 'blurry', '模糊', 'jpeg artifacts',
    'bad anatomy', 'bad hands', 'bad proportions', 'bad face', 'poorly drawn',
    'extra limbs', 'missing limbs', 'extra fingers', 'fewer fingers', 'mutated hands',
    'extra digits', '畸形', '多余的手指', '手指畸变',
    'realistic', 'photorealistic', 'photo', '写实', '真人', '真实照片',
    '3d', '3d render', '3d渲染', 'render',
    'text', 'watermark', 'signature', 'username', 'logo', '文字', '水印', '签名',
    'complex background', 'busy background', 'ugly', 'duplicate', 'morbid', 'mutilated',
    'out of frame', 'cropped', 'error', 'jpeg', 'artifacts',
  ].join('|'),
  'i'
);

/** 按逗号切分，但括号里的逗号不切（`(a, b:1.2)` 算一段） */
function splitTopLevel(text) {
  const s = String(text || '');
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(' || ch === '（') depth += 1;
    else if (ch === ')' || ch === '）') depth = Math.max(0, depth - 1);
    if ((ch === ',' || ch === '，') && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * 把「正向风格词」和「负面词」分开。
 * @returns {{ positive: string, negative: string }}
 */
function splitAffixSegments(text) {
  const segs = splitTopLevel(text);
  const pos = [];
  const neg = [];
  for (const rawSeg of segs) {
    // 2026-11-27：原文里常见 `atmospheric.(worst quality, low quality:1.4)` 这种
    // 「正向词+句号+左括号」粘在一起的写法 —— 按括号前的位置再切一刀，
    // 否则 `atmospheric.` 会跟着负面词一起被摘走，正向就少了「氛围感」这个词。
    const pieces = String(rawSeg).includes('.(')
      ? String(rawSeg).split(/\.\s*\(/)
      : [String(rawSeg)];
    for (let piece of pieces) {
      piece = piece.trim();
      if (!piece) continue;
      // 负面词不需要权重语法（negative_prompt 里 `:1.4` 会被当成字面量）
      if (NEGATIVE_SEGMENT_RE.test(piece)) {
        neg.push(piece.replace(/^[（(]+|[）)]+$/g, '').replace(/:\s*[\d.]+/g, '').trim());
      } else {
        pos.push(piece);
      }
    }
  }
  return { positive: pos.join(', '), negative: neg.join(', ') };
}

/**
 * 拼完整提示词（正向），同时算出一份「该传 negative_prompt 的词」。
 *
 * 和 applyAffixes 的区别：它会把前后缀里的负面词**摘掉**，不让它们进正向。
 * 摘出来的负面词和内置 NEGATIVE、以及调用方额外给的负面词合并返回。
 *
 * @param {string} prompt 正文
 * @param {{prefix?:string, suffix?:string, shotKind?:string, extraNegative?:string}} opts
 *   shotKind: 'subject' | 'selfie' | 'pov' —— 用来决定要不要摘掉前后缀里的第一人称词
 * @returns {{ prompt: string, negative: string }}
 */
function composePromptWithNegatives(prompt, { prefix = '', suffix = '', shotKind = '', extraNegative = '' } = {}) {
  const preSplit = splitAffixSegments(prefix);
  const sufSplit = splitAffixSegments(suffix);
  let pre = preSplit.positive.trim();
  const suf = sufSplit.positive.trim();

  // 2026-11-27：前缀里写死了 `(first-person view, POV:1.5), looking at viewer, eye contact`，
  // 权重 1.5 极强，于是**每一张**都被强制成第一人称视角 —— 和 shotKindOf 算出来的
  // subject / selfie / pov 三档直接打架。普通出镜（subject）时它必须摘掉。
  if (String(shotKind || '') !== 'pov' && String(shotKind || '') !== 'selfie') {
    pre = splitTopLevel(pre)
      .filter((seg) => !/first-person|first person|pov|looking at viewer|eye contact|from above|from below/i.test(seg))
      .join(', ')
      .replace(/,\s*,/g, ',')
      .replace(/^[,\s]+|[,\s]+$/g, '');
  }

  let p = String(prompt || '').trim();
  if (pre && !p.includes(pre)) p = pre.replace(/[，,。.\s]+$/, '') + '，' + p;
  if (suf && !p.includes(suf)) p = p + '，' + suf.replace(/^[，,。.\s]+/, '');

  // 合并负面词：前后缀里摘出来的 + 内置 NEGATIVE + 调用方额外给的
  const negParts = [sufSplit.negative, preSplit.negative, extraNegative, NEGATIVE]
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  const seen = new Set();
  const negList = [];
  for (const part of negParts) {
    for (const seg of splitTopLevel(part)) {
      const key = seg.replace(/[（()）:：\d.]/g, '').trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      negList.push(seg);
    }
  }
  return { prompt: p, negative: negList.join(', ') };
}

/** 万相图像编辑的请求体（fn = 编辑功能：description_edit / super_resolution / ...） */
function dashscopeEditBody({ prompt = '', baseImage = '', model = DEFAULT_DASHSCOPE_EDIT_MODEL, fn = 'description_edit' }) {
  const input = { function: String(fn || 'description_edit'), base_image_url: String(baseImage || '') };
  // 实测：input.prompt 是必填（super_resolution 也要求带），非编辑类给一句中性说明即可
  input.prompt = String(prompt || '').trim() || '提升图片清晰度';
  input.prompt = input.prompt.slice(0, 800);   // 官方上限 800 字
  return JSON.stringify({ model: String(model || DEFAULT_DASHSCOPE_EDIT_MODEL), input, parameters: { n: 1 } });
}

function editEndpointOf(baseUrl) {
  const base = String(baseUrl || '').trim();
  if (!base) return DASHSCOPE_EDIT_ENDPOINT;
  if (/image2image\/image-synthesis/.test(base)) return base;
  if (/\/api\/v1$/.test(base)) return base + '/services/aigc/image2image/image-synthesis';
  return DASHSCOPE_EDIT_ENDPOINT;
}
/**
 * 万相图生图：拿一张照片当底图，按指令改。
 * description_edit 是「编辑」不是「重绘」：适合「让她站到海边」「把背景换成夜晚」
 * 这类保留人物、改场景/细节的画法。失败不抛异常，调用方退回纯文生图。
 */
async function generateDashscopeEdit({
  apiKey = '', baseUrl = '', model = DEFAULT_DASHSCOPE_EDIT_MODEL, prompt = '',
  baseImage = '', dir = '.', timeoutMs = 90000, fn = 'description_edit',
} = {}) {
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, error: '没有配画画用的 Key', editFailed: true };
  if (!baseImage) return { ok: false, error: '没有可用作底图的参考照片', editFailed: true };
  const url = editEndpointOf(baseUrl);
  let submitted;
  try {
    submitted = await request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + key,
        'X-DashScope-Async': 'enable',
      },
      body: dashscopeEditBody({ prompt, baseImage, model, fn }),
      timeoutMs: 30000,
    });
  } catch (err) {
    return { ok: false, error: '连不上万相编辑服务：' + String((err && err.message) || err), editFailed: true };
  }
  let head = null;
  try { head = JSON.parse(submitted.text()); } catch { head = null; }
  if (submitted.status !== 200 || !head) {
    const msg = (head && (head.message || head.code)) || ('HTTP ' + submitted.status);
    return { ok: false, error: '图生图任务没提交成功：' + msg, editFailed: true };
  }
  const taskId = head.output && head.output.task_id;
  if (!taskId) return { ok: false, error: '图生图任务没拿到 task_id', editFailed: true };
  // 2026-11-26 复查修复（R3 A8/B24）：轮询地址以前这里不传，pollTask 就默默打官方域名 ——
  // 自定义网关时提交成功、查询永远 404/超时。
  const out = await pollTask(taskId, {
    apiKey: key, dir, timeoutMs, pollUrl: tasksUrlOf(baseUrl, taskId),
    what: fn === 'super_resolution' ? '参考照放大' : '图生图',
  });
  return { ...out, editFailed: !out.ok };
}
const DEFAULT_ARK_MODEL = 'doubao-seedream-4-0-250828';

/** 不同年龄段的画法差异；成年人不用额外说明 */
const STAGE_HINT = {
  child: '画她小时候（大约六岁）：脸更圆、眼睛显得更大，身高和身形是小孩子，衣服也按小孩的穿',
  teen: '画她少女时期（大约十五岁）：脸型长开了一些但还有学生气，比现在清瘦，头发略短',
};

/**
 * 从一句话里判断画的是哪个年纪 */
function stageOf(scene) {
  const s = String(scene || '');
  if (/(小时候|童年|儿时|六岁|七岁|八岁|小学|幼儿园|幼年)/.test(s)) return 'child';
  if (/(少女|初中|高中|学生时代|十五岁|十六岁|小时候之后)/.test(s)) return 'teen';
  return 'adult';
}

/**
 * 拍摄感三档（2026-11-22 用户要求）。
 *
 * 用户的原始诉求：「她的拍摄的感觉【自拍和画面【比如：你在干什么呢，拍张照片看看
 * 【日程：回答在吃饭】【她在吃饭时间中【生成的食物照片【提示词前后缀改变
 * 【已她的视角第一人称拍摄干露一点她【参考图】的一只手】】】】】】」
 *
 * 也就是说，同样是「拍张照片」，落在不同的场景里应该是三种完全不同的镜头：
 *   - selfie  自拍：手机前置镜头对准自己，手臂伸出去，能看到拿手机的手
 *   - pov     「你在干什么呢，拍张照片看看」→ 用户要看的是**她眼里的画面**：
 *             第一人称视角，画面是她在看的东西（吃饭时的饭菜），
 *             只在她视角边缘露一点她自己的手，不是她的脸
 *   - subject 普通出镜：她在画面里，第三人称构图
 *
 * 这里是纯函数，方便测试与在 prompt 拼接前先决策。
 * @param {string} scene 用户原话
 * @param {object} opts
 *   - hasObject 用户点名的具体东西（泡面/奶茶…）
 *   - activity  此刻她正在做的事（来自「她的一天」），用来判断「她眼里该看到什么」
 * @returns {'selfie'|'pov'|'subject'}
 */
function shotKindOf(scene, { hasObject = false, activity = '' } = {}) {
  const s = String(scene || '').trim();
  if (!s) return 'subject';
  // 明确的自拍词优先：主人要的是她的脸
  if (/自拍|前置|镜头对着自己|自己的脸/.test(s)) return 'selfie';
  // 「你在干什么/拍张照片看看/拍给我看看」→ 她视角。但要有「可看的东西」才值得用 pov：
  // 具体物品、或由「她正在做的事」反推出画面（吃饭→一桌饭菜）。
  const looksLikePov = /你在(?:干|做)什么|干(?:嘛|什么)呢|在(?:干|做)(?:什么|嘛)|看看你|给我看看|拍(?:张|个|一张)?(?:照片|照)看看?|你在哪|让我看看/.test(s);
  if (looksLikePov) {
    const hasView = Boolean(hasObject) || Boolean(viewOfActivity(`${s} ${activity}`));
    return hasView ? 'pov' : 'selfie';
  }
  return 'subject';
}

/**
 * 按小时给光线/时段描述（生成图硬性匹配现实时间用）。
 * 例：18:30 → 傍晚，橙色的夕阳和长长的影子。
 */
function timeOfDayLighting(hour) {
  const h = Number(hour) || 0;
  if (h >= 5 && h < 9) return { label: '清晨', light: '清晨的金色阳光，影子拉长，空气透亮' };
  if (h >= 9 && h < 11) return { label: '上午', light: '明亮清爽的上午阳光' };
  if (h >= 11 && h < 14) return { label: '中午', light: '强烈明亮的正午日光，顶光、影子很短' };
  if (h >= 14 && h < 17) return { label: '下午', light: '温暖的午后阳光' };
  if (h >= 17 && h < 19) return { label: '傍晚', light: '黄昏，橙红色的晚霞和长长的影子' };
  if (h >= 19 && h < 23) return { label: '晚上', light: '夜晚，室内暖黄的灯光或街灯' };
  return { label: '午夜', light: '黑夜，只有昏暗的月光或零星灯光' };
}

/**
 * 「她的一天」当前时段 → 硬性场景规则行。
 * 用户要求（2026-11-21）：时间是硬规则——傍晚在便利店买吃的，就画傍晚的便利店，
 * 用户的描述只能发生在这个时间与场景里，不能画出夜里还在画稿这种错位画面。
 *
 * 2026-11-22 用户反馈「生成的图片上不要带时间水印」：查实不是水印代码——
 * 旧版这里把 `现在是18:30` 的**具体钟点**写进了提示词，图像模型照着把「10:51」
 * 当画面元素画到右上角（实测 genmwr8rt7qv3l4.png 上就印着 10:51）。
 * 所以这里只给**时段+光线**（傍晚/夜晚），绝不给分秒钟点；
 * 时间本身改由 UI 用文件名里的生成日期显示。
 */
function scheduleRuleLine(scheduleNow, { override = false, userScene = '' } = {}) {
  if (!scheduleNow || !String(scheduleNow.text || '').trim()) return '';
  const tod = timeOfDayLighting(scheduleNow.hour);
  // 主人当场差遣她去别处（「去楼下小卖部买包泡面」→「拍张照片」）时，
  // 作息必须让位：旧版这里硬写「以作息地点为准」，模型会照字面把画面拉回作息场景
  // （实测：主人点的是小卖部泡面，画出来是她在画室赶稿——2026-11-22 真实事故）。
  if (override) {
    return `【时间规则】现在是${tod.label}（${tod.light}），画面的光线要符合这个时段。` +
      '画面内容按用户这次说的来，不要因为她平时的作息不同就改成作息里的那件事。' +
      NO_TEXT_RULE;
  }
  // 2026-12-06 实测修复（POV-05 的第二层）：
  //   用户原话「给我画一张你在窗边看雨的样子，深沉一点的」→ 作息是「煮面吃晚饭」
  //   → 旧硬规则把画面拉成「她在厨房煮面，窗边看雨只是一笔带过」
  //   （实测 genmxboj76w1a6k.png 画的是煮面，用户要的雨没画）。
  //   用户既然点名了具体干的事，那就是比作息更具体的指令 —— 作息退成
  //   「时段 + 光线 + 别把两个地点拼一起」，只有用户没给画面时才让作息定内容。
  const hasUserScene = String(userScene || '').trim().length >= 2;
  if (hasUserScene) {
    return `【时间规则】现在是${tod.label}（${tod.light}），画面的光线要符合这个时段；` +
      '人物穿着和周围摆设也要符合这个时段。' +
      '画面内容以用户这次说的为准，不要用她日常作息里的活动替换掉用户描述的动作。' +
      NO_TEXT_RULE;
  }
  return `【硬性场景规则】现在是${tod.label}（${tod.light}）；按她的作息，此刻她正在「${scheduleNow.text}」。` +
    '画面里的时间、地点、光线、她正在做的事必须符合这条，用户描述的动作只能发生在这个场景里。' +
    '如果用户的地点和作息地点冲突，以作息地点为准，只借用户说的动作，不要把两个地点拼进同一张图'
    + '。' + NO_TEXT_RULE;
}

/**
 * 拼「她自己」的完整 prompt。
 * appearance 是 config.persona.appearance（或调用方补进来的参考图长相描述）。
 * 2026-11-27：无论传什么进来，都会过 personaAnchorOf 补齐鲸鳍耳/鲸尾/蓝紫渐变长卷发等硬锚点。
 * scheduleNow：来自「她的一天」的当前时段（server 算好传入），硬性匹配时间与场景。
 */
function buildPortraitPrompt({ scene = '', stage = '', appearance = '', scheduleNow = null, errand = false, place = [], placeLocked = false, outfit = '' } = {}) {
  const st = STAGE_HINT[stage] ? stage : '';
  const look = personaAnchorOf({ persona: { appearance } });
  const parts = [STYLE_BASE, '一位少女：' + look, PERSONA_FORBID];
  // 2026-12-11「她常穿的衣服」：纯文生图 / 万相文生图兜底路径也要穿上这件衣服
  const outfitText = String(outfit || '').trim();
  if (outfitText) parts.push(`今天穿的衣服：${outfitText}；不要再画默认的女仆连衣裙，但发色发型、鲸鳍耳、鲸鱼尾、白色蕾丝女仆头饰照旧`);
  const sc = String(scene || '').trim();
  // 2026-11-28：用户原话里点名了场景（「在厨房…」）时，作息规则不能再强制
  // 「以作息地点为准」把画面拉回作息地点——否则同一条 prompt 里
  // 「拍摄地点是她的厨房」和「以作息地点为准（书房）」互相打架。
  // 2026-12-06：再加上「用户点名了具体动作」这一档（如「窗边看雨」），
  // 否则作息里的「煮面吃晚饭」会把用户要的画面挤掉。
  // 注意：这里传的是**已经拼好的 momentScene**，它开头永远是
  // 「动画截图般的一幕：」这种包装句，不是用户原话 —— 直接拿它去问
  // momentUserScene 会恒为真（任何包装句都有实义内容），反而把作息彻底关掉。
  // 所以这一层只认调用方明确传进来的 placeLocked / errand，不再二次判断。
  const rule = scheduleRuleLine(scheduleNow, { override: errand || placeLocked });
  if (rule) parts.push(rule);
  if (String(appearance || '').trim()) {
    parts.push('参考照片里的人物特征（只用于身份一致，画风按上面的二次元规则）：' + String(appearance).trim());
  }
  if (st) parts.push(STAGE_HINT[st]);
  if (sc) parts.push(sc);
  // 常去场景同样是参考资料（和 i2i 那边一致）：命中就把它长什么样说出来
  const hp = hitPlace(place, sc);
  if (hp) parts.push(`背景是${placePhrase(hp)}`);
  parts.push('同一个人，五官和发色保持一致，全程用二次元动漫画法，构图干净，光线按上面的场景规则来');
  return parts.join('。');
}

/**
 * 「用户原话里到底有没有点名具体画面」—— composeMoment 与 buildPortraitPrompt
 * 必须用同一个判断，否则会出现「动作按用户的画、作息规则却还说以作息为准」
 * 这种自相矛盾的提示词（实测把「窗边看雨」画成了「厨房煮面」）。
 *
 * 剥掉「发张 / 拍一张 / 来一张 …」「给我看看」「自拍 / 照片」这些只是**要照片**
 * 的话术后，如果还剩 ≥2 个字实义内容，才算用户点了画面。
 *
 * @returns {string} 剥干净的用户画面；没有就返回空串
 */
function momentUserScene(scene) {
  const userSceneRaw = String(scene || '')
    // 开头的祈使动词：「发张」「拍一张」「来一张」「画一张」「生成一张」
    .replace(/^\s*(?:请|麻烦)?\s*(?:帮我|给我|让我)?\s*(?:再)?\s*(?:拍|发|来|画|生成)\s*(?:一)?\s*(?:张|个)?\s*/, '')
    // 2026-12-06：旧版只剥开头的祈使词，「在厨房做饭，拍张照片看看」会在
    // 中间剩下一个孤零零的「拍张」（念成「在厨房做饭 拍张」这种病句）。
    // 这里把**任何位置**的「拍/发/来/画 + 一张/张/个 + photo 词」整段摘掉。
    // 注意交替顺序：长词必须写在短词前面。
    // 写成 (?:自拍|照|照片|…) 时，「张照片」会先命中短词「照」，
    // 剩下一个孤零零的「片」（实测得到「在厨房做饭 片」这种残缺句）。
    .replace(/(?:请|麻烦)?(?:帮我|给我|让我)?(?:再)?(?:拍|发|来|画|生成)(?:一)?(?:张|个)(?:自拍照|生活照|照片|相片|图片|自拍|照)?/g, '')
    .replace(/(?:给|让)?我?(?:看看|瞧瞧|瞅瞅|瞅|瞧)/g, '')
    .replace(/自拍(?:照)?|照片|相片|图片|生活照/g, '')
    // 2026-12-07 修复（image-errand #4 / t5-1）：
    //   「你在干什么呢，拍张照片看看」剥掉「要照片」的话术之后剩下「你在干什么呢」，
    //   旧逻辑把它当成「用户点了画面」，于是 sceneSched 被清空 —— 作息（在吃饭）整条丢掉，
    //   pov 分支的 viewOfActivity 拿不到「吃饭」，画面退化成「眼前的景象」（空桌面）。
    //   「你在干什么 / 在干嘛 / 在忙什么」只是**问她此刻在做什么**，不是点名画面，
    //   属于「要照片」同一类话术，必须一起剥掉。
    .replace(/(?:你)?(?:现在|这会儿|此刻)?(?:正)?(?:在)?(?:干|做|忙)(?:什么|啥|嘛|么)(?:呢|呀|啊|嘛)?/g, '')
    .replace(/现在|一下|呀|啊|吧|呗/g, '')
    .replace(/你(?:自己)?的?/g, '她')
    .replace(/[，,。！!？?\s]+/g, ' ')
    .trim();
  // 剥完之后不能只剩「她 / 正 / 在」这种没内容的主语碎片
  // （「拍张照片看看」剥完会剩下「正」，那不算用户点了画面）。
  const hasUserScene = Boolean(userSceneRaw)
    && !/^(?:她|正|在|的|了)+$/.test(userSceneRaw)
    && userSceneRaw.replace(/她|正|在|的|了|着/g, '').trim().length >= 2;
  return hasUserScene ? userSceneRaw : '';
}

/**
 * 从用户的话里抓「物」：拿/买/带/吃/喝 后面的东西（泡面、零食、奶茶…）。
 * 2026-11-22 扩充：pov 镜头（「你在干什么呢，拍张照片看看」）要靠它决定
 * 「她眼里看到的是什么」——吃饭时就该是一桌饭菜的特写，不是空荡荡的桌面。
 */
const COMMON_OBJECTS_RE = /泡面|方便面|零食|薯片|饮料|矿泉水|奶茶|咖啡|酸奶|面包|盒饭|外卖|冰淇淋|冰激凌|可乐|饭菜|米饭|面条|火锅|烧烤|早餐|午饭|晚饭|午饭|饺子|汤|水果|蛋糕|饼干|巧克力|薯条|汉堡|披萨|寿司|拉面|粥|豆浆|油条|小笼包|麻辣烫|培根|火腿|香肠|煎蛋|鸡蛋|吐司|三明治|烤肠|鸡翅|排骨|小龙虾|水/;
function extractObject(scene) {
  const m = String(scene || '').match(COMMON_OBJECTS_RE);
  return m ? m[0] : '';
}

/** 由「正在做的事」反推「她眼里该看到什么」：吃饭→一桌饭菜，画稿→画纸和笔 */
const ACTIVITY_VIEWS = [
  { re: /吃饭|午饭|晚饭|早餐|吃点|用餐|干饭/, view: '一桌刚摆好的饭菜' },
  { re: /做饭|煮饭|下厨|炒菜|备菜|切菜/, view: '锅铲、灶台和正在冒的热气' },
  { re: /喝(?:咖啡|茶|奶茶|水)|泡(?:咖啡|茶)/, view: '桌上的杯子和热气' },
  { re: /画稿|画画|绘图|作画/, view: '画纸、笔和摊开的颜料' },
  { re: /看剧|追剧|看番|看电影/, view: '屏幕和摊在腿上的毯子' },
  { re: /打游戏|玩游戏|开黑/, view: '屏幕和握着的手柄' },
  { re: /看手机|刷手机|刷视频|水群/, view: '手机屏幕和手指' },
  { re: /看书|读|学习|复习/, view: '摊开的书页和一盏台灯' },
  { re: /躺|睡|眯|休息/, view: '天花板和被子的边角' },
  { re: /洗|收拾|打扫|整理/, view: '手上的泡沫和湿漉漉的水槽' },
  { re: /化妆|打扮|梳头/, view: '镜子和摊开的化妆品' },
];

/** 「此刻她正在做的事」→ 「她眼里该看到的那一幕」；没命中就返回空串 */
function viewOfActivity(text) {
  const t = String(text || '');
  for (const it of ACTIVITY_VIEWS) if (it.re.test(t)) return it.view;
  return '';
}

/**
 * 「主人差遣她去做的事」→ 一句能直接当画面主体的动作短语。
 *
 * 2026-11-22 用户实测（这次真实事故）：
 *   主人：「@鲸鲸 去楼下小卖部买包泡面」（这句没被当命令，只是聊天）
 *   主人：「买到之后拍张照片给我」（这句触发了画图）
 *   结果：arg = 「买到之后拍张照片给我」，extractObject 认不出东西
 *         → composeMoment 退回「正 + 作息」，而当时作息是「继续赶稿改线稿」
 *         → 画成她在画室画画，跟泡面毫无关系。用户看到的图就是那张。
 *
 * 所以这里要能从「差遣话」里抽出真正的动作+地点，优先于作息。
 * 认不出（不是差遣）返回空串，调用方照旧走作息。
 *
 * @param {string} text 主人说的话（可以是单独一句，也可以是拼起来的两句）
 * @returns {{act:string, place:string, obj:string}|null}
 */
function parseErrand(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  // 陈述句不是差遣：「我今天去学校了」「我刚才去买了包烟」是她/他在汇报，不是让她去
  if (/^(?:我|今天|昨天|明天|刚才|刚刚|已经|他|她)\s*(?:今天|昨天)?\s*(?:去|到)/.test(t)) return null;
  // 必须真的带「去/到/下楼/出门」这类位移词
  const m = t.match(/(?:去|到|下楼|上楼|出门|跑一趟|走一趟)\s*(.{1,40})/);
  if (!m) return null;
  const tail = String(m[1] || '').trim();
  if (!tail) return null;
  // 位移词后面那段里必须含实义动词，且动词前面只能是地点（「楼下小卖部买包泡面」→ 买）
  const vm = tail.match(/(买|拿|带|取|拎|端|送|寄|借|还|找|叫|问|逛|吃|喝|打包|排队|换|退|付|交|报|办)/);
  if (!vm) return null;
  const verbIdx = vm.index;
  const placeRaw = tail.slice(0, verbIdx).replace(/[的地得了吧呀啊哦嘛，,]+$/g, '').trim();
  const obj = extractObject(t);
  // 动作短语：动词往后，去掉语气词；「买包泡面」→「买一包泡面」让模型更好画
  let act = tail.slice(verbIdx).replace(/[吧呀啦哦嘛~～。！!，,]+$/g, '').trim();
  act = act.replace(/^(买|拿|带|取|拎|端)([一壹]?[个包桶袋瓶杯份张支本盒块条件只])?/, '$1');
  if (!act) return null;
  return { act, place: placeRaw.slice(0, 12), obj };
}

/**
 * 从「她正在做什么」反推她大概在哪个场景。
 *
 * 2026-11-22 用户原话：「图片生成时参考她在干什么或命令她去干什么参考生成」——
 * 意思是她日程写着「在做饭」时，就算这句话里没有「厨房」两个字，
 * 也该用上用户传的那张「厨房」场景图。字面匹配（hitPlace）做不到这件事。
 *
 * 匹配规则写成「活动 → 可能的地点关键词」，只用来在用户传过的场景里找人，
 * 找不到就返回空（宁可没有地点，也不要瞎指一个房间）。
 */
const ACTIVITY_ROOMS = [
  { re: /做饭|煮饭|下厨|炒菜|备菜|切菜|煲汤|煮面|蒸|烤|洗碗|收拾厨房|做早饭|做晚饭|做午饭/, keys: ['厨房', '灶台'] },
  { re: /画稿|画画|绘图|作画|上色|起稿|画室|素描/, keys: ['画室', '工作室'] },
  { re: /躺|睡|午休|睡觉|赖床|在床上|眯一会|被子/, keys: ['房间', '卧室'] },
  { re: /看剧|追剧|看电视|看电影|沙发|客厅|刷剧/, keys: ['客厅', '沙发'] },
  { re: /洗澡|冲澡|淋浴|泡澡|浴室/, keys: ['浴室', '卫生间'] },
  { re: /上厕所|洗手间|厕所/, keys: ['厕所', '卫生间'] },
  { re: /晒太阳|晾衣服|阳台|看看外面|吹风/, keys: ['阳台'] },
  { re: /看书|学习|复习|写作业|写东西|工作|办公|码字|写字/, keys: ['书房', '书桌'] },
  { re: /化妆|打扮|梳头|换衣服|试衣服|挑衣服/, keys: ['镜子', '梳妆台', '衣帽间'] },
  // 常去的便利店（2026-11-22 补的第 15 张场景图）：作息「下楼买东西」要能落到那张图
  { re: /便利店|买东西|下楼|买泡面|买咖啡|买饮料|逛超市|夜宵|买零食/, keys: ['便利店', '商店'] },
];

function roomOfActivity(text) {
  const t = String(text || '');
  if (!t) return [];
  for (const it of ACTIVITY_ROOMS) if (it.re.test(t)) return it.keys;
  return [];
}

/**
 * 用户原话里点名的「具体地点」（不要求她上传过对应的场景图）。
 *
 * 2026-12-07 修复（t5-2）：旧逻辑只认 place（她上传的场景图）与 DEFAULT_PLACES
 * 里那 8 个房间名，用户说「在便利店买泡面」时地点词整个消失 —— 提示词变成
 * 「站在货架前伸手买泡面」，模型只能猜一个货架。
 * 这里把常见地点词列出来，只用于两件事：
 *   ① 短点单补情节时保留地点（「在便利店的货架前伸手买泡面」）；
 *   ② 判断「用户点的地点」与「作息地点」是否互斥，互斥时才删掉作息背景句。
 */
const NAMED_PLACES_RE = new RegExp(
  [
    '便利店', '小卖部', '杂货店', '超市', '商店', '菜市场', '市场', '商场',
    '学校', '教室', '图书馆', '书店', '咖啡店', '咖啡馆', '餐厅', '饭店', '食堂',
    '酒吧', '公园', '海边', '沙滩', '山上', '车站', '机场', '地铁', '医院',
    '药店', '理发店', '街道', '路边', '天台', '操场', '健身房', '电影院', '画展',
    '厨房', '客厅', '卧室', '房间', '浴室', '洗手间', '厕所', '书房', '画室', '办公室',
  ].join('|')
);

/**
 * 场景合成：把「作息里的地点/时间/正在做的事」和「用户指令引发的情节」拼成
 * 一段自然连贯的画面描述，而不是机械复述用户说的话。
 *
 * 例：作息=傍晚楼下买东西，用户说「帮我拿桶泡面」→
 *   「生活化抓拍：她正在货架前拿泡面，背景是『下楼买咖啡散步』的现场（傍晚，橙红晚霞），像日程里真实发生的一幕」
 *
 * 拍摄感（2026-11-22 用户要求）分三档，见 shotKindOf：
 *   selfie  = 前置自拍，手机入镜、手臂伸出
 *   pov     = 第一人称「她眼里看到的」，画面是她在看的东西（比如吃饭时的饭菜），
 *             只在她视角边缘露一点她自己的手
 *   subject = 普通出镜，她在画面里
 *
 * @param {object} opts
 *   - scheduleNow  {text, hour, clock}（来自「她的一天」当前时段）
 *   - scene       用户原话
 *   - selfie      兼容旧调用：true 等价于 shotKind='selfie'
 *   - shotKind    显式指定拍摄感，优先级高于 selfie
 *   - place       常去场景（她的房间/厨房/画室…），逗号分隔的字符串或数组
 */
function composeMoment({ scheduleNow = null, scene = '', selfie = false, shotKind = '', place = '', errand = false } = {}) {
  const sc = String(scene || '').trim();
  const tod = scheduleNow ? timeOfDayLighting(scheduleNow.hour) : null;
  // 差遣场景：作息不再当背景（主人让她去买泡面，背景不该是画室）
  const schedText = errand ? '' : (scheduleNow && String(scheduleNow.text || '').trim());
  // 2026-12-06（POV-05 第二层）：用户点名了具体画面时，作息不该再来**定地点**。
  // 之前这里把 schedText 也喂给 hitPlace，于是「窗边看雨」被反推成「厨房」。
  // 2026-12-07 修复（t5-1/t5-2）：但「作息句」本身不能整条丢掉 ——
  //   • 用户点了画面、又没说具体地点时，作息仍然要退成「背景」那一句（差遣场景除外）；
  //   • 只有「用户点的地点」和「作息地点」真的是两个地方时才整条删掉。
  // 所以这里拆成两个变量：
  //   schedForPlace    —— 给 hitPlace 反推房间用的（用户点了画面就不让它反推）
  //   sceneSched       —— 给「背景是…的现场」用的（只要不冲突就保留）
  const userNamedScene = momentUserScene(sc);
  const schedForPlace = userNamedScene ? '' : schedText;
  const sceneSched = schedText;
  const obj = extractObject(sc);
  const verbHit = sc.match(/(?:买|拿|带|取|拎|端|吃|喝)[^\s，,。]{0,8}/);
  const kind = shotKind || shotKindOf(sc, { hasObject: Boolean(obj) }) || (selfie ? 'selfie' : 'subject');
  // 常去场景：用户可增删（人设页传的场景照片），命中就写进画面当具体地点
  const housePlace = hitPlace(place, sc, schedForPlace);
  const houseName = housePlace ? placePhrase(housePlace) : '';
  // 2026-12-07 修复（t5-2）：用户在自己那句话里点名了一个具体地点（便利店 / 小卖部 /
  // 学校 / 海边…），但那个地方不在她上传的场景图里 —— 旧逻辑会把它当「极短点单」，
  // 补成「站在货架前伸手买泡面」，于是用户点的「便利店」整个消失（实测
  // tests/image-errand.test.js:176 就是这样挂的）。这里先把地点词拎出来备用。
  const userPlaceWord = (momentUserScene(sc).match(NAMED_PLACES_RE) || [''])[0];
  // 作息句自己落在哪个具体场景（她上传过的场景图），用来判断「用户点的地点」和
  // 「作息地点」是不是两个不同的地方 —— 是的话不能同时写进 prompt。
  const schedPlace = schedText ? hitPlace(place, schedText) : null;
  const placeConflict = Boolean(
    userPlaceWord && schedPlace && schedPlace.name &&
    !String(schedPlace.name).includes(userPlaceWord)
  );

  // pov 镜头：画面主体是「她正在看的东西」，不是她的脸
  if (kind === 'pov') {
    // 她眼里看到什么：具体物品 > 由「正在做的事」反推 > 作息那句话本身
    // 2026-12-07 修复（t5-1）：以前只看 `${sc} ${sceneSched}`，而「你在干什么呢」
    // 判成用户点了画面后 sceneSched 被清空 → 「在吃饭」根本没进 viewOfActivity，
    // 只剩「眼前的景象」，实测画成一张空桌面。现在按优先级分开看：
    // 先看她自己说的话，再看作息原话（不能拼成一句，否则「在厨房做饭」+作息「在吃饭」
    // 会先命中 ACTHITY_VIEWS 里的吃饭，画面变成一桌饭菜，用户点的做饭就丢了）。
    const raw = viewOfActivity(sc) || viewOfActivity(schedText) || (obj ? `一份${obj}` : '') || sceneSched || '眼前的景象';
    const looks = `第一人称视角随手拍下${raw.startsWith('一') || raw.startsWith('锅') || raw.startsWith('画') || raw.startsWith('屏') || raw.startsWith('摊') || raw.startsWith('桌') || raw.startsWith('镜') || raw.startsWith('天') || raw.startsWith('手') ? '' : '一份'}${raw}`;
    // 2026-12-06 用户实测修复（POV-01）：旧句是
    //   「画面边缘只露一点她自己的手（手臂从画面下方伸进来），不露脸、不出现手机边框」
    // 实测出图（_audit/image/out/genmxamuf8xvnuf.png）在画面左下角画了一只
    // **巨大的、扁平的、比例失真的肉色手掌** —— 主人在原话里骂的就是这个
    // 「举着手机摆出自拍的感觉」。根因：只要提示词里点名「手/手臂伸进来」，
    // 万相就会把那条手臂当成前景主体画大。现在改成：默认**完全不画手**，
    // 只有主人明确要「露一只手」时才让它出现在极边缘且很小。
    const wantHand = /露(?:一)?(?:只|点)?手|伸出手|手入镜|举着.*拍/.test(sc);
    const edge = wantHand
      ? '画面最边缘可以露出一点她自己的手指尖（很小、只占画面一角、严格二次元线稿画法），其余地方不出现任何手或手臂；不露脸'
      : '画面里不出现她自己的手和手臂，不出现手机、手机边框或任何拍摄器材；不露脸';
    // 2026-11-28：houseName 已经是「名字（家具/光线描述）」一份完整的，
    // buildI2IPrompt 里不再重复拼第二份（见那份的 hp 守卫）。
    const where = housePlace ? `，就在她的${houseName}里` : '';
    const lightPart = tod ? `，${tod.label}的光线（${tod.light}）` : '';
    return `${looks}${where}${lightPart}；${edge}；像她站在那儿用眼睛看到的画面（用二次元插画表现）`;
  }

  let action;
  // 2026-11-29 用户实测「好吃吗？拿叉子举起培根拍一张。」：这是把食物举到镜头前
  // 的**特写**诉求，不是「站在货架前拿培根」。模型需要明确知道：主体是那口食物、
  // 镜头怼近、她的手/叉子入镜，否则会把整句当普通出镜动作画成远景人像。
  // bot 端常会把句尾的「拍一张」剥掉，只剩「拿叉子举起培根」，所以除了
  // 「拿…拍」句式，也直接认「举起/举着/端着 …」这种把食物举向镜头的动作。
  const holdToCamera = /(?:举起|举着|端起|端着|捧起|捧着|夹起|夹着|叉起|叉着|挑起|凑近|怼近|对着镜头)/.test(sc)
    || /(?:拿|举|端|捧|夹|挑|叉)[着个起]?[^，,。]{0,16}(?:拍|给|对|凑|贴近|怼)/.test(sc);
  if (holdToCamera && obj) {
    action = `把${obj}举到镜头前，镜头凑近对准这口食物做特写，画面主体是叉子/手夹着的${obj}，能看清食物的质感和细节`;
  } else if (obj) {
    // 用户点了具体的东西：把它落到「货架前拿起/买单」这种连贯情节里
    const v = verbHit ? verbHit[0].replace(/^拿/, '拿起') : '拿起' + obj;
    action = `站在货架前伸手${v}`;
  } else if (schedText) {
    action = '正' + schedText;
  } else {
    action = '做着自己手头的事';
  }

  // 2026-11-27 修复（「地点设定没有 / 人物不像」的第二层根因）：
  // 上面这段以前**完全没有用 sc（用户原话）**，只要没有具体物品、没有作息，
  // 就一律输出「做着自己手头的事」。实测：
  //   「你在海边」        → 做着自己手头的事          （海边没了）
  //   「穿着睡衣坐在窗边看书」→ 做着自己手头的事          （睡衣/窗边/看书全没了）
  //   「刚洗完澡擦头发」    → 做着自己手头的事
  //   「对着镜头比耶」      → 做着自己手头的事
  // 用户点了什么画面就全被吞掉，只剩一个空壳动作 —— 画出来当然「地点设定没有」。
  // 现在：**用户明确说了画面，就以用户原话为主体**（它本来就比作息更具体）。
  // 只有一句很短的「买包泡面」这种，才补上「站在货架前」的连贯情节。
  //
  // 2026-11-27 二次修正：「发张自拍」「拍张照片看看」这种**要照片**的话里没有画面信息，
  // 不能被当成画面（否则拼出「画面中心是她，张自拍」这种病句，作息也一起丢了）。
  // 所以先把「要照片」的说法剥干净，剥完还剩东西才算用户点了画面。
  // 2026-12-06：这段判断抽到 momentUserScene()，和 scheduleRuleLine 共用同一份结论。
  const userSceneRaw = momentUserScene(sc);
  const hasUserScene = Boolean(userSceneRaw);
  // 2026-12-06（POV-05 第二层）：用户点名了具体画面时，作息句要退成「只管时段光线」，
  // 不能再说「此刻她正在煮面」把用户要的画面挤掉。这个标记同时喂给上面的
  // scheduleRuleLine（它也要让位），两处必须用同一个判断。
  const userSceneForRule = hasUserScene ? userSceneRaw : '';
  // 2026-11-29：举食物到镜头前的特写已经由上面 holdToCamera 分支生成好，
  // 别被下面的「用户原话照用」覆盖回干巴巴的「拿叉子举起培根」。
  if (hasUserScene && !holdToCamera) {
    const userScene = userSceneRaw;
    // 只有「几乎就是动词+物品」的极短点单（买包泡面 / 拿桶泡面）才补成连贯情节；
    // 只要原话里已经带了方位或动作细节（正下楼…、在厨房…、坐在窗边…），一律照用。
    const hasDirection = /下楼|上楼|出门|进|出|走到|坐在|躺在|趴在|站着|靠在|边|里|上|下|外|旁|前|后/.test(userScene);
    const shortAsk = !hasDirection && userScene.length <= 8 && obj && verbHit;
    if (shortAsk) {
      // 「买包泡面」：补成一句有场景的连贯情节
      const v = String(verbHit[0]).replace(/^拿着?/, '拿起');
      // 2026-12-07 修复（t5-2）：用户点名了地点（「在便利店买泡面」）时不要说成
      // 一个没有地点的「货架前」—— 万相只会自己猜一个货架，用户点的便利店就没了。
      action = userPlaceWord
        ? `站在${userPlaceWord}的货架前伸手${v}`
        : `站在货架前伸手${v}`;
    } else {
      action = userScene;
    }
  }
  // 地点句：作息原话里已经提到这个房间时别再重复名字，
  // 但场景的描述（长什么样）必须补上——万相单底图只能靠它把房间还原出来
  const inAction = Boolean(housePlace && String(action).includes(String(housePlace.name || '')));
  // 2026-11-27：`那里${desc}` 会拼出「在厨房做饭，那里这是一个温馨的家庭厨房」这种
  // 病句（描述本身就以「这是一个…」开头）。这里去掉描述的引导词，接成
  // 「在厨房做饭，四周是一个温馨的家庭厨房」。
  const descClean = String((housePlace && housePlace.desc) || '')
    .replace(/\s+/g, ' ')
    .replace(/^(?:这|那)?(?:是)?(?:一个|一间|一处)?/, '')
    .replace(/^[，,、\s]+/, '')
    .trim()
    // 只取到第一个句号，避免把整段描述（含后续细节）都塞进来 —— 提示词要紧
    .split(/[。；;]/)[0]
    .trim()
    .slice(0, 60);
  const wherePart = !houseName ? ''
    : inAction
      ? (descClean ? `，四周是${descClean}` : '')
      : `，地点是她的${houseName}`;
  // 时段单独成句，避免和地点描述叠成「）（）」两层括号
  const lightPart = tod ? `，${tod.label}，${tod.light}` : '';
  // 只有用户点名了具体物品时才补「背景是作息地点」；纯自拍/无物时 action 已经就是作息活动，不重复。
  // 2026-11-28：用户已经点名了场地（housePlace 命中）时不能再补一句「背景是作息现场」——
  // 否则「在便利店买泡面」会同时写出「背景是书房现场 + 四周是便利店」两个地点并列。
  // 2026-12-07 修复（t5-2）：用户自己点名的地点（哪怕她没上传过那张场景图）同样算
  // 「用户点了场地」；并且只有**真的和作息地点冲突**时才抑制背景句——
  // 「帮我拿桶泡面」这种没点地点的，作息背景必须留着（否则起居照场景整条丢掉）。
  const placePart = (sceneSched && obj && !housePlace && !placeConflict)
    ? `，背景是「${sceneSched}」的现场` : '';
  const core = `${action}${placePart}${wherePart}${lightPart}，像她日程里真实发生的一幕（用二次元插画表现）`;
  if (kind === 'selfie') {
    // 2026-12-06 用户实测修复（POV-02）：「不要让他举着手机摆出自拍的感觉，
    // 只要 pov 的拍摄样子就行」。旧句 `第一人称手机自拍视角（手机入镜…）`
    // 会逼模型把手机画进画面 + 摆姿势。现在不要求手机入镜，也不许摆拍。
    return '日系二次元动画风格的近景「自拍」构图（画面是插画，不出现手机和任何拍摄器材）：' +
      `画面中心是她，${core}，表情自然、像随手一按，不要摆拍姿势、不要举手机的手`;
  }
  return `动画截图般的一幕：${core}`;
}

/** 从一句话里认出「她的哪个常去场景」，用于给画面一个具体地点 */
function matchPlace(...texts) {
  const house = Array.isArray(texts[texts.length - 1]) ? texts.pop() : null;
  const pool = (house && house.length ? house : DEFAULT_PLACES) || [];
  const hay = texts.map((x) => String(x || '')).join(' ');
  for (const p of pool) {
    const name = String(p || '').trim();
    if (name && hay.includes(name)) return name;
  }
  return '';
}

/**
 * 认出命中的场景，并把自己的「长相描述」一起带回来。
 *
 * 2026-11-22 用户要求：常去场景是**一组场景照片**（人设页上传），不是一串房间名。
 * 有照片时 place 传的是 [{id,name,file,mime,desc}]，命中就返回那一条；
 * 一张都没传时 place 是空数组，退回 DEFAULT_PLACES 的名字兜底
 * （屋子叫什么总比没有强，但描述为空，不会编造家具）。
 *
 * 三级匹配，越靠后越宽松：
 *   ① 名字原字出现在句子里（「去厨房拍张」→ 厨房）
 *   ② 句子提到的事直接点出房间关键词（「在做饭」→ 厨房）
 *   ③ 反向：把场景名当关键词去查它在不在（用户自定义名如「飘窗」）
 *
 * @returns {{name:string, desc:string, file:string, mime:string}|null}
 */
function hitPlace(place, ...texts) {
  const pool = Array.isArray(place) ? place.filter(Boolean) : [];
  const hasPic = pool.some((x) => x && typeof x === 'object');
  const hay = texts.map((x) => String(x || '')).join(' ');
  if (!hay.trim()) return null;

  const pack = (it) => ({
    name: String(it.name || it.id || ''),
    desc: String(it.desc || ''),
    file: String(it.file || ''),
    mime: String(it.mime || ''),
  });

  if (hasPic) {
    const named = pool.filter((x) => x && typeof x === 'object');
    // ① 名字原字命中：删掉的场景（不在 pool 里）自然不会再命中；多个命中取最长的名字
    let best = null;
    for (const it of named) {
      const name = String(it.name || it.id || '').trim();
      if (!name || !hay.includes(name)) continue;
      if (!best || name.length > String(best.name || best.id || '').length) best = it;
    }
    if (best) return pack(best);

    // ② 她说「在做饭」，用户传的场景叫「厨房」——按活动反推房间关键词再找一遍。
    //    这一步是用户「参考她在干什么」的原话要求。
    const rooms = roomOfActivity(hay);
    for (const key of rooms) {
      const hit = named.find((it) => String(it.name || it.id || '').includes(key));
      if (hit) return pack(hit);
    }
    return null;
  }

  // 老路子：只有名字（还没传场景图）
  const name = matchPlace(...texts, pool.length ? pool : null);
  if (name) return { name, desc: '', file: '', mime: '' };
  // 纯名字模式下也按活动反推一次
  const rooms = roomOfActivity(hay);
  const pool2 = pool.length ? pool : DEFAULT_PLACES;
  for (const key of rooms) {
    const hit = pool2.find((p) => String(p || '').includes(key));
    if (hit) return { name: String(hit), desc: '', file: '', mime: '' };
  }
  return null;
}

/** 场景落到提示词里的说法：有描述就连描述一起给，模型才能还原同一个房间 */
function placePhrase(hit) {
  if (!hit) return '';
  // image.places 里存的名字本身就写作「她的房间」，
  // 拼进「地点是她的<名字>」就变成「地点是她的她的房间」。这里统一去掉前缀。
  const name = String(hit.name || '').replace(/^(?:她|我)的/, '').trim();
  const raw = String(hit.desc || '').replace(/\s+/g, ' ').trim();
  if (!raw) return name;
  // 2026-11-28（用户报「场景图没有使用」）：
  //   以前只取**第一句**，而视觉模型每句开头都是「这是一个温馨的X」这种
  //   零画面信息的套话 —— 例：书房只带进「这是一个温馨的学习或工作空间」，
  //   真正有用的「木质书桌、台灯、书籍、纸张」全被丢掉。模型等于啥也没拿到，
  //   看起来就像场景图根本没用。
  //   现在：跳过纯套话句，挑出含具体家具/摆设/光线/颜色的句子拼进去。
  // 描述仍要截一截：万相图生图提示词有上限，全塞会挤掉拍摄感和人物描述。
  const sentences = raw.split(/[。；;！!]/).map((s) => s.trim()).filter(Boolean);
  const generic = /^(这是|这里|整体|总的来说|房间内整体|整体氛围)/;
  const detailRe = /[桌灯柜床窗书架沙发台花盆镜帘壁纸地毯瓷砖厨房浴室洗手水槽书架画架调色颜料货架游戏]|颜色|光线|夜景|阳光|灯光|摆设|装饰|墙上|地上|窗帘/;
  const useful = sentences.filter((s) => !(generic.test(s) && !detailRe.test(s)));
  // 2026-12-06 用户实测修复（POV-04）：场景描述本身在教模型画钟。
  // 例：data/persona/scenes/scenes.json 的「客房」写着
  // 「床头柜上放着一盏小夜灯和一个玻璃杯，旁边还有一个橙色的闹钟和一些纸张」——
  // 这句话被 placePhrase 挑进提示词，等于直接下了「画一个橙色闹钟」的指令，
  // 正向的 NO_TEXT_RULE 和 negative_prompt 都拦不住（描述越具体越强势）。
  // 这里把带钟的句子整句剔掉：宁可少一句摆设，也别让画面里冒出时钟和数字。
  const clockRe = /闹钟|时钟|钟表|电子钟|数码钟|计时器|表盘/;
  const noClock = useful.filter((s) => !clockRe.test(s));
  const cleaned = (noClock.length ? noClock : sentences.filter((s) => !clockRe.test(s)));
  const pickedSafe = (cleaned.length ? cleaned : sentences).join('，').replace(/，+/g, '，');
  // 上限 100 字：连同名字和括号必须 < 120（见 tests/image-shot-kind.test.js），
  // 同时够装下「木质书桌、台灯、书架、鲸鱼摆件、蓝色调」这些真正有用的细节。
  // 2026-11-28：硬切 100 字会留下「桌子上铺着一」这种半截话，模型读不懂还占字数。
  // 截到最后的一个顿号/逗号处收尾，宁可少几个字也别留半句。
  let desc = pickedSafe.slice(0, 100);
  const cut = Math.max(desc.lastIndexOf('，'), desc.lastIndexOf('、'));
  if (cut >= 60) desc = desc.slice(0, cut);   // 太短就别切，免得只剩个词
  return desc ? `${name}（${desc}）` : name;
}



/**
 * qwen-image 图生图的提示词：参考图只锁定人物身份，文字要求重绘成二次元插画新场景，
 * 并明确不许三视图/设定图排版——2026-11-21 实测旧提示词会出真人 cosplay 自拍。
 *
 * 2026-11-22：加入第一人称「pov」拍摄感——用户要「看看你在干什么」时，
 * 画面是她眼里的饭菜/桌面，只在边缘露一点她自己的手（参考图里的一只手）。
 */
function buildI2IPrompt(momentScene, stage, scheduleNow, selfie, shotKind = '', place = [], errand = false, appearance = '', baseKind = 'person', placeLocked = false, refKinds = null, outfit = '') {
  const parts = [];
  // 2026-12-09 用户要求：「地点参考图和人物参考图都要带进去，服装照新导入的三面图画」。
  // refKinds 是**实际随请求传上去的参考图顺序**（['person','scene'] / ['scene','person'] / ['person']…）。
  // 传了多张时必须在提示词里点明哪张管人、哪张管场景，否则模型会把三视图的排版
  // 和场景照片的写实质感一起抄进成品。不传时保持旧行为（按 baseKind 单图解释）。
  // 2026-12-11 用户新要求「加入她常穿的衣服选项」：
  //   outfit 是已经选好的这套衣服的文字描述（名字+长相），传了就覆盖
  //   「服装照人物参考图」那句 —— 人物图退化成只锁脸/发色/鲸鳍耳/鲸尾，衣服照 outfit 走。
  const outfitText = String(outfit || '').trim();
  const kinds = Array.isArray(refKinds) && refKinds.length ? refKinds : [baseKind === 'scene' ? 'scene' : 'person'];
  const kindLabel = (k) => (k === 'scene'
    ? '是她常去的地方的场景参考图'
    : (k === 'outfit' ? '是她今天穿的这套衣服参考图' : '是她本人的三视图角色设定图'));
  if (kinds.length > 1) {
    const order = kinds.map((k, i) => `第${i + 1}张${kindLabel(k)}`).join('，');
    const lines = [
      I2I_STYLE_RULE,
      `一共${kinds.length}张参考图：${order}`,
      '人物参考图（三视图设定图）只用来锁定五官、发型发色和身份特征：' + personaAnchorOf({ persona: { appearance } }),
    ];
    if (outfitText) {
      lines.push(`衣服换成这一套：${outfitText}。版型、颜色、花纹、领口袖口、裙长和鞋子都照着衣服参考图画，不要再画人物参考图里那套女仆连衣裙`);
      lines.push('换衣服的同时，蓝紫色渐变长卷发、鲸鳍耳朵、鲸鱼尾、白色蕾丝女仆头饰这些身份特征必须原样保留');
    } else {
      lines.push('服装的款式、配色、蕾丝围裙、蝴蝶结、裙摆和鞋子一律照着人物参考图画，不要自己重新设计衣服');
    }
    lines.push(
      '场景参考图只用来锁定背景里的家具摆设、布局和光线，重绘成同一构图的日系二次元插画',
      '不要把人物参考图里的三视图排版、白底、设定图分格、局部放大框画进成品',
      PERSONA_FORBID,
    );
    parts.push(lines.join('；'));
  } else if (kinds[0] === 'scene') {
    parts.push([
      I2I_STYLE_RULE,
      '底图是她常去的地方的场景照片：保留场景里的家具摆设、布局和光线，重绘成同一构图的日系二次元插画',
      '不要把场景画成三视图/设定图，不要照搬照片的写实质感',
      // 2026-12-06 用户实测修复（POV-04，第二轮）：底图里确实摆着钟
      // （卧室.jpg 床头柜的橙色闹钟、厨房.jpg 橱柜顶的 LED 数码钟），
      // 模型按「保留家具摆设」把钟抄进了成品。
      //   ⚠️ 第一轮试过在这里写「把闹钟/时钟/电子钟重绘成摆件」——**更糟**：
      //   正向里只要出现「钟」这个字，模型就当成了要画的东西，成品从
      //   数码钟变成了一个带指针的挂钟（genmxbnw3fpy9fh.png）。
      //   所以这里**一个字都不许提钟**，只做「去掉小物件上的读数」这种
      //   与钟表无关的泛化描述；钟表本身靠 NEGATIVE 的负面词压（见下方 negative）。
      '参考图里的家电和摆件如果带显示屏、读数或刻度，一律画成关掉电源的素色面板，不要显示任何字符',
    ].join('；'));
  } else {
    parts.push(i2iStyleRuleOf(appearance));
  }
  // 只有一张人物参考图、没传衣服图时，也得把选中的衣服说出来（否则模型只会照人物图那套女仆装）
  if (outfitText && kinds.length === 1 && kinds[0] !== 'outfit') {
    parts.push(`衣服换成这一套：${outfitText}，不要再画人物参考图里那套女仆连衣裙；蓝紫色渐变长卷发、鲸鳍耳朵、鲸鱼尾、白色蕾丝女仆头饰必须保留`);
  }
  const kind = shotKind || (selfie ? 'selfie' : 'subject');
  if (kind === 'selfie') {
    // 2026-12-06 用户实测修复（POV-02）：旧句要求「手机入镜」，模型就把举手机的
    // 手臂画成前景主体 —— 主人原话「不要让他举着手机摆出自拍的感觉」。
    // 现在明确：不出现手机/自拍杆/任何器材，也不画举手机的手臂。
    parts.push('画成一帧日系二次元动画插画：贴近镜头的近景自拍构图，半身取景，' +
      '画面里不出现手机、自拍杆或任何拍摄器材，也不画举着手机的手臂和手');
    parts.push('人物表情要自然、像被朋友随手拍下的瞬间：不要摆拍剪刀手、不要对着镜头摆姿势、不要刻意仰角俯角');
  } else if (kind === 'pov') {
    // 2026-12-06 用户实测修复（POV-01）：实测那只「边缘的手」被画成巨大的肉色手掌
    // （_audit/image/out/genmxamuf8xvnuf.png）。默认改成完全不画手；
    // 只有 momentScene 里明确写了「露出手」时才允许极小的一角。
    const wantHand = /露(?:出)?(?:一)?(?:只|点)?手|手指尖|手入镜/.test(String(momentScene));
    parts.push('画成一帧日系二次元动画插画：第一人称视角（镜头就是她的眼睛，像她抬眼看到的画面），'
      + '画面主体是她正在看的东西，她的脸不入镜，她的身体也不入镜');
    parts.push(wantHand
      ? '如果出现她自己的手，只能占画面最边缘极小的一角，必须是二次元线稿画法，绝不能是写实的、巨大的手掌'
      : '画面里不要出现她自己的手、手臂、手指，也不要出现手机、相机或任何拍摄器材');
  } else if (/举到镜头前|镜头凑近对准|画面主体是.*(?:培根|食物)|做特写/.test(momentScene)) {
    // 2026-11-29「拿叉子举起培根拍一张」：特写镜头，别套「半身或全身构图」把主体画成远景人像
    parts.push('画成一帧日系二次元动画插画：镜头怼近的食物特写构图，主体是举到镜头前的食物');
  } else {
    parts.push('画成一帧日系二次元动画插画：自然的半身或全身构图');
  }
  // 场景参考（2026-11-22 用户反馈「没有使用参考图」）：
  // 以前这段只在 pov 分支里拼，subject / selfie 分支把命中的场景整条丢了 ——
  // 用户传了「便利店」那张图、画面也确实该在小卖部，提示词里却一个字都没有，
  // 模型只能凭想象画个货架。现在三种拍摄感都带上，位置换成「背景/所在的地方」。
  // 2026-11-28：composeMoment 里已经把命中的场景描述写进 momentScene 了
  // （pov 的「就在她的X（家具…）里」/ subject 的「四周是…」）。这里再拼一份
  // 同一段 100 字描述，实测「这是一个温馨的家庭厨房」「厨房内有一个大窗户」
  // 各出现 2 次 —— 白占万相字数，还容易画出两个不同房间。所以只在
  // momentScene 里**没有**这个场景时才补；有的话就不重复。
  const hp = hitPlace(place, momentScene);
  if (hp) {
    const hpPhrase = placePhrase(hp);
    const hpName = String(hp.name || hp.id || '').trim();
    const alreadyInMoment = Boolean(hpName) && String(momentScene).includes(hpName);
    if (!alreadyInMoment) {
      parts.push(kind === 'pov'
        ? `拍摄地点是她的${hpPhrase}`
        : `背景就是${hpPhrase}，家具摆设和光线照着这个场景来`);
    }
  }
  parts.push('不要三视图、不要设定图、不要白色背景、不要局部放大框、不要分格排版');
  // 2026-11-28：placeLocked = 用户原话点名了场地 → 作息只管时段/光线，别抢地点
  const rule = scheduleRuleLine(scheduleNow, { override: errand || placeLocked });
  if (rule) parts.push(rule);
  else parts.push(NO_TEXT_RULE);   // 没有作息规则时这条禁令要靠这里带上
  if (stage === 'child') parts.push('把她画成六岁左右的小孩，身形是小孩');
  if (stage === 'teen') parts.push('把她画成十五岁左右的少女，清瘦学生气');
  parts.push(momentScene);
  parts.push('整张图保持同一个人物、同一套二次元画风，不要真人感');
  // scheduleRuleLine 里已经带过 NO_TEXT_RULE 时不再重复（重复会让长提示词更容易被截断）
  const joined = parts.join('。');
  if (!joined.includes(NO_TEXT_RULE)) parts.push(NO_TEXT_RULE);
  return parts.join('。');
}

/**
 * 画图用的 Key + baseUrl（2026-11-27 重写：Provider 单源，来源可解释）。
 *
 * 旧链路 image.apiKey → moments.imageApiKey → tts.apiKey → voice.apiKey 的问题：
 *   - Ark / OpenAI 会误借 DashScope Key（把阿里云 Key 打到别家接口，既失败又泄露）；
 *   - 出问题时看不出到底用了哪一把 Key；
 *   - 页面显示“已配置”但跑的是另一把，排查全靠猜。
 *
 * 现在规则固定：
 *   ① 当前 provider 的显式引用（image.apiKeyRef，支持 env:/file:）；
 *   ② image.apiKey（旧明文，兼容，但诊断标 source=config 提醒轮换）；
 *   ③ 当前 provider 的专用环境变量（OpenAI 绝不跨家）；
 *   ④ 只有显式 allowLegacyFallback=true 才允许旧的同家回退；
 *      OpenAI 永远禁止跨家回退。
 */
function imageKeyInfo(config = {}) {
  const img = (config && config.image) || {};
  const provider = String(img.provider || 'dashscope').trim().toLowerCase() || 'dashscope';
  const root = (config && config.paths && config.paths.root) || config.root || process.cwd();
  const env = (config && config.env) || process.env;
  const providerEnv = {
    openai: ['OPENAI_API_KEY'],
    ark: ['ARK_API_KEY', 'VOLCENGINE_API_KEY'],
    dashscope: ['DASHSCOPE_API_KEY', 'IMAGE_API_KEY'],
  }[provider] || [];

  const candidates = [];
  if (img.apiKeyRef) candidates.push(['image.apiKeyRef', img.apiKeyRef]);
  candidates.push(['image.apiKey', img.apiKey || '']);
  // ②.5 能力中心：同一家的 Key 只填一次，画图直接复用（2026-12-06）
  //     以前每个能力各存一份 Key，换家之后旧的会被「借」走打别家接口。
  try {
    const { readProviderKeys, normalizeProviderId } = require('./providers');
    const pool = readProviderKeys(config);
    const pid = normalizeProviderId(provider);
    if (pool[pid]) candidates.push(['providerKeys.' + pid, pool[pid]]);
  } catch { /* providers 模块不在就退回旧逻辑 */ }
  for (const name of providerEnv) candidates.push(['env.' + name, { __env: name }]);
  if (img.allowLegacyFallback === true && provider !== 'openai') {
    candidates.push(['moments.imageApiKey(legacy)', (config.moments || {}).imageApiKey || '']);
    candidates.push(['tts.apiKey(legacy)', (config.tts || {}).apiKey || '']);
    candidates.push(['voice.apiKey(legacy)', (config.voice || {}).apiKey || '']);
  }

  for (const [label, raw] of candidates) {
    const value = raw && raw.__env ? String(env[raw.__env] || '') : raw;
    const got = resolveSecret(value, { root, env });
    if (got.value) {
      // 2026-12-06 修复（用户报「生图报错看不懂」）：标记这把 Key 是「借别家的」。
      // allowLegacyFallback=true 时 ark / openai 会借走 tts / moments / voice 里那把
      // dashscope Key，然后火山接口会回一句英文的 The API key format is incorrect，
      // 用户完全看不出「Key 用错家了」。这里把事实带出去，由 generatePortrait 翻成人话。
      const legacy = /\(legacy\)$/.test(label) || /\(legacy\)/.test(label);
      return {
        value: got.value,
        source: label + (got.source && got.source !== label ? '(' + got.source + ')' : ''),
        masked: maskSecret(got.value),
        provider,
        present: true,
        legacy,
        legacyFrom: legacy ? String(label).replace(/\(legacy\)$/, '') : '',
      };
    }
  }
  return { value: '', source: 'none', masked: '', provider, present: false, legacy: false, legacyFrom: '' };
}

function imageTargetOf(config = {}) {
  const img = (config && config.image) || {};
  const u = String(img.baseUrl || '').trim();
  const keyInfo = imageKeyInfo(config);
  return {
    apiKey: keyInfo.value,
    keySource: keyInfo.source,
    keyMasked: keyInfo.masked,
    baseUrl: u && !/dashscope\.aliyuncs\.com/i.test(u) ? u : '',
    provider: String(img.provider || 'dashscope').trim() || 'dashscope',
    model: String(img.model || '').trim(),
    size: String(img.size || '').trim(),
    // 借别家 Key 时的提示（空串 = 没问题）。页面用它提前警告，别等出图失败才看不懂。
    keyMismatch: keyInfo.legacy
      ? `当前 provider=${keyInfo.provider}，但这把 Key 是从 ${keyInfo.legacyFrom} 借来的（allowLegacyFallback 开着），大概率打不通；请填 image.apiKeyRef=env:${keyInfo.provider.toUpperCase()}_API_KEY 或在这家的 Key 那一栏填好`
      : '',
  };
}

/** 兼容旧调用点；新代码请优先用 imageTargetOf / imageKeyInfo */
function imageKeyOf(config = {}) {
  return imageKeyInfo(config).value;
}

/** 按扩展名猜 mime（衣服图等按路径传进来时用） */
function mimeOfPath(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

/** 本地图片 → data URI（ARK 支持 data:image/png;base64,…） */
function fileToDataUri(file, mime) {
  const buf = fs.readFileSync(file);
  // ARK 单张上限 10MB，base64 会胖 1/3，这里留点余量
  if (buf.length > 7 * 1024 * 1024) return '';
  return `data:${mime || 'image/jpeg'};base64,${buf.toString('base64')}`;
}

function downloadToFile(imgUrl, dir) {
  return request(imgUrl, { timeoutMs: 60000 }).then((got) => {
    if (got.status !== 200 || !got.buf || got.buf.length < 3000) {
      return { ok: false, error: '图片下载失败（HTTP ' + got.status + '）', url: imgUrl };
    }
    const b = got.buf;
    let ext = 'jpg';
    if (b[0] === 0x89 && b[1] === 0x50) ext = 'png';
    else if (b.slice(0, 4).toString() === 'RIFF') ext = 'webp';
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'gen' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + '.' + ext);
    fs.writeFileSync(file, b);
    return { ok: true, file, url: imgUrl, bytes: b.length };
  });
}

/**
 * 火山方舟 Seedream：文生图 / 单图参考 / 多图参考都走这一个接口。
 * 失败不抛异常，交给调用方决定要不要退回纯文字描述。
 */
async function generateArkImage({
  apiKey = '', baseUrl = '', model = DEFAULT_ARK_MODEL, prompt = '',
  refs = [], size = '1K', dir = '.', timeoutMs = 120000,
} = {}) {
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, error: '没有配火山方舟的 Key' };
  const url = String(baseUrl || '').trim() || ARK_ENDPOINT;
  const body = {
    model: String(model || DEFAULT_ARK_MODEL),
    prompt: String(prompt || ''),
    sequential_image_generation: 'disabled',
    size: String(size || '1K'),
    response_format: 'url',
  };
  const images = (Array.isArray(refs) ? refs : []).filter(Boolean).slice(0, 10);
  if (images.length) body.image = images;

  let res;
  try {
    res = await request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify(body),
      timeoutMs: 60000,
    });
  } catch (err) {
    return { ok: false, error: '连不上火山方舟：' + String((err && err.message) || err) };
  }
  let data = null;
  try { data = JSON.parse(res.text()); } catch { data = null; }
  if (res.status !== 200 || !data) {
    const msg = (data && (data.error && (data.error.message || data.error.code))) || ('HTTP ' + res.status);
    return { ok: false, error: '图片任务没提交成功：' + msg };
  }
  const first = (data.data && data.data[0]) || {};
  let imgUrl = first.url || '';
  let b64 = first.b64_json || '';
  if (!imgUrl && !b64) {
    const item = (data.data && data.data[0]) || {};
    imgUrl = item.image_url || '';
  }
  if (!imgUrl && !b64) return { ok: false, error: '画完了但没给图片' };
  if (b64) {
    try {
      const buf = Buffer.from(b64, 'base64');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'gen' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + '.png');
      fs.writeFileSync(file, buf);
      // 2026-12-09 实测修复：这里以前不回 model，于是 /api/image/draw 的
      // `model: out.model || ''` 永远是空字符串 —— 网页上「这次到底用了哪个模型」
      // 根本看不出来（用户点名要控模型，结果连用了哪个都显示不出来）。
      return { ok: true, file, bytes: buf.length, provider: 'ark', model: String(model || DEFAULT_ARK_MODEL) };
    } catch (err) {
      return { ok: false, error: '图片存不下来：' + String((err && err.message) || err) };
    }
  }
  const got = await downloadToFile(imgUrl, dir);
  return { ...got, provider: 'ark', model: String(model || DEFAULT_ARK_MODEL) };
}

/**
 * 画一张「她的生活照」——统一入口，按配置选服务商。
 *
 * @param {object} opts
 *   - config     运行配置（读 image.* / moments.imageApiKey / tts.apiKey）
 *   - scene      画面描述（「在海边回头看」「小时候在院子里」）
 *   - stage      child / teen / adult；不传就按 scene 猜
 *   - dir        存到哪
 *   - appearance 长相描述（不传就从 refs 元数据取）
 */
/** 读图片像素尺寸（jpeg/png，只看文件头，不引入解码库）。读不出返回 null */
function imageDimensionsSync(file) {
  try {
    const buf = fs.readFileSync(file);
    if (buf.length < 24) return null;
    // PNG：IHDR 在固定偏移
    if (buf[0] === 0x89 && buf[1] === 0x50) {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }
    // JPEG：扫标记段找 SOF0~SOF15（跳过 DHT/DAC）
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const m = buf[i + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        }
        if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        i += 2 + len;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 万相图生图的尺寸要求，分成两个概念（2026-12-13 修复）：
 *
 *   - 硬下限 384：接口真正会校验的那条线。实测报错原文（data/whale.log:16898）：
 *     `Error validating image resolution: ... resolution must be at least 384x384, got 400x300`
 *     —— 旧代码只认 512，把「接口其实能收」的图和「接口会拒」的图混成一类，
 *     于是要么误放大（浪费一次 python），要么把真正的 400x300 直接送上去挨 400。
 *   - 优选 512：万相官方文档推荐的底图尺寸。≥512 的图像质量更好，选底图时优先。
 *
 * 判定函数：
 *   dimsAcceptable(dims) → 384~4096，能不能上传（硬闸门）
 *   dimsPreferred(dims)  → 512~4096，够不够「推荐尺寸」（只影响优选排序）
 *   dimsUsable(dims)     → 保留旧名字，语义收敛为「接口可接受」（= dimsAcceptable）。
 *                          旧的 512 语义搬到 dimsPreferred，pickBaseFile 的优选行为不变。
 */
const REF_HARD_MIN_DIM = 384;
const REF_PREFERRED_DIM = 512;
const REF_MAX_DIM = 4096;
// 小于这个尺寸的原图不放大：放大只会得到一张纯色块，属于占位/损坏图，必须剔除。
// 实测 data/persona/wardrobe/女仆装.png = 1x1。取 16 是为了宽容真实存在的极小图标/表情图，
// 同时保证「1x1、2x2 这类残渣」不会被糊成假服装图。
const REF_UPSCALE_SOURCE_MIN = 16;

function dimsAcceptable(dims) {
  if (!dims || !Number.isFinite(dims.w) || !Number.isFinite(dims.h)) return false;
  return dims.w >= REF_HARD_MIN_DIM && dims.w <= REF_MAX_DIM
    && dims.h >= REF_HARD_MIN_DIM && dims.h <= REF_MAX_DIM;
}

function dimsPreferred(dims) {
  if (!dims || !Number.isFinite(dims.w) || !Number.isFinite(dims.h)) return false;
  return dims.w >= REF_PREFERRED_DIM && dims.w <= REF_MAX_DIM
    && dims.h >= REF_PREFERRED_DIM && dims.h <= REF_MAX_DIM;
}

/** 兼容旧调用点：等价于「接口可接受」（384 硬下限）。优选判定请用 dimsPreferred */
function dimsUsable(dims) {
  return dimsAcceptable(dims);
}

/** 尺寸 → `宽x高`；读不出尺寸时给中文占位，别把 null 拼进日志 */
function dimsText(dims) {
  return dims && Number.isFinite(dims.w) && Number.isFinite(dims.h) ? `${dims.w}x${dims.h}` : '未知';
}

function pickBaseFile(stage, slots) {
  const list = Array.isArray(slots) ? slots : [];
  if (!list.length) return null;
  // 三级优选，原有「优先对应年纪」的排序行为完全不变：
  //   ① 512~4096（推荐尺寸）→ ② 384~511（接口能收但不理想）→ ③ 全都不合规时退回原列表（交给闸门自愈/剔除）
  const withDims = list.map((r) => ({ r, dims: imageDimensionsSync(r.file) }));
  const preferred = withDims.filter((x) => dimsPreferred(x.dims)).map((x) => x.r);
  const acceptable = withDims.filter((x) => dimsAcceptable(x.dims)).map((x) => x.r);
  const pool = preferred.length ? preferred : (acceptable.length ? acceptable : list);
  const order = [stage, 'adult', 'teen', 'child'];
  for (const want of order) {
    const hit = pool.find((r) => r.slot === want);
    if (hit) return hit;
  }
  return pool[0];
}

/**
 * 参考照自愈：底图尺寸不满足万相要求（512~4096）时，本地放大一次（Python + Pillow，
 * 机器上已装）。原件备份成 .orig（只在第一次备份）；成功后覆盖原槽位文件并复核尺寸。
 * 万相接口对 super_resolution 也要求 ≥512，所以 API 自愈走不通，本地缩放是唯一路径。
 * 失败不抛异常，返回 { ok:false, error }，调用方退到别的槽位或明确报错。
 */
const RESIZE_PY = [
  'from PIL import Image',
  'import sys',
  'src, dst = sys.argv[1], sys.argv[2]',
  'im = Image.open(src)',
  'if im.mode not in ("RGB", "L"):',
  '    im = im.convert("RGB")',
  'w, h = im.size',
  's = max(1.0, 512.0 / min(w, h))',
  'if max(w, h) * s > 4096.0:',
  '    s = 4096.0 / max(w, h)',
  'if abs(s - 1.0) > 0.001:',
  '    im = im.resize((max(1, int(w * s + 0.5)), max(1, int(h * s + 0.5))), Image.LANCZOS)',
  'if dst.lower().endswith(".png"):',
  '    im.save(dst, "PNG")',
  'else:',
  '    im.save(dst, "JPEG", quality=92)',
  "print('OK')",
].join('\n');

/**
 * 找得到 python 就用：发行包自带的 runtime\python\python.exe 排第一
 * （2026-12-13 实测：这台机器 PATH 里的 python 是 WindowsApps 的占位程序，
 *   一跑就退 9009，自愈链路会全部失败 —— 所以不能只信 'python'）。
 */
function pythonCandidates() {
  const list = [];
  if (process.env.WHALE_PYTHON) list.push(String(process.env.WHALE_PYTHON));
  if (process.platform === 'win32') list.push(path.join(__dirname, '..', 'runtime', 'python', 'python.exe'));
  list.push('python');
  if (process.platform !== 'win32') list.push('python3');
  return list;
}

function runPythonOnce(exe, src, dst, timeoutMs) {
  return new Promise((resolve) => {
    const cp = require('node:child_process');
    cp.execFile(exe, ['-c', RESIZE_PY, src, dst], { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const msg = String((err && err.message) || err).slice(0, 160);
        const tail = String(stderr || '').trim().split('\n').pop() || '';
        return resolve({ ok: false, error: 'python 缩放失败：' + msg + (tail ? '（' + tail.slice(0, 120) + '）' : '') });
      }
      resolve({ ok: String(stdout || '').includes('OK') });
    });
  });
}

async function runPythonResize(src, dst, timeoutMs = 30000) {
  let last = { ok: false, error: '没有可用的 python（Pillow）' };
  for (const exe of pythonCandidates()) {
    // 绝对路径的候选不存在就跳过，别白等一次 execFile
    if (exe.includes(path.sep) && !fs.existsSync(exe)) continue;
    last = await runPythonOnce(exe, src, dst, timeoutMs);
    if (last.ok) return { ...last, exe };
  }
  return last;
}

/**
 * 参考照自愈：尺寸不满足接口要求时本地放大（目标 512 长边下限，上限 4096）。
 *
 * 2026-12-13 修复（本次任务）：
 *   ① 之前是**零调用死代码**，参考图不合规时只会整张失败。现在由 gateRefFiles 真正调用。
 *   ② 之前的判定用 dimsUsable（512 硬下限），比接口实际下限 384 严 —— 400x300 会被
 *      判成「不合规」然后放大，其实接口只是刚好卡在 400x300 这一张上；现在判定统一
 *      走 dimsAcceptable（384），放大目标仍是 512（优选）。
 *   ③ 之前无论什么格式都写回 JPEG 字节（把 .png 内容换成 JPEG，扩展名/mime 对不上）。
 *      现在按源扩展名出图（png→png，其余→jpg）。
 *   ④ 新增 writeBack:false —— 服装图是用户数据，默认**不覆盖原件**，只在旁边生成
 *      `<名字>.up.<ext>` 上传；已有且比原图新的合规副本直接复用，省一次 python。
 *      人物底图（data/persona/refs 里的槽位）沿用既有就地自愈：`file + '.orig'` 只备份一次。
 */
async function upscaleRefFile({ file = '', dir = '.', timeoutMs = 60000, writeBack = true } = {}) {
  try {
    const src = String(file || '');
    if (!src || !fs.existsSync(src)) return { ok: false, error: '文件不存在：' + (src || '(空)') };
    const dims = imageDimensionsSync(src);
    if (dimsAcceptable(dims)) return { ok: true, file: src, resized: false, dims };
    // 2026-12-13 新增：拒绝「放大也没意义」的图。
    // 实测 data/persona/wardrobe/女仆装.png 只有 1x1（70 字节）——那是占位/下载失败的残渣。
    // 把它放大到 512x512 只是把 1 个像素糊成一整张纯色，却能骗过尺寸闸门当成「合规服装图」
    // 传上去，等于把数据损坏悄悄藏起来。这类图必须显式剔除并留下可诊断原因。
    if (dims && Math.min(dims.w, dims.h) < REF_UPSCALE_SOURCE_MIN) {
      return {
        ok: false,
        degenerate: true,
        error: `原图只有 ${dimsText(dims)}，小于 ${REF_UPSCALE_SOURCE_MIN}x${REF_UPSCALE_SOURCE_MIN}，`
          + '放大也补不回画面内容（疑似占位图/下载损坏），需要重新上传这张图',
      };
    }
    const ext = /\.png$/i.test(src) ? 'png' : (/\.(jpe?g)$/i.test(src) ? 'jpg' : 'png');
    const dst = src.replace(/\.(jpe?g|png|bmp|webp|gif)$/i, '') + '.up.' + ext;
    if (!writeBack) {
      // 复用上一次已经生成过、且比原图新的合规副本
      const old = imageDimensionsSync(dst);
      try {
        if (dimsAcceptable(old) && fs.statSync(dst).mtimeMs >= fs.statSync(src).mtimeMs) {
          return { ok: true, file: dst, resized: true, reused: true, dims: old };
        }
      } catch { /* 副本不存在就算了 */ }
    }
    const run = await runPythonResize(src, dst, timeoutMs);
    if (!run.ok) {
      try { fs.unlinkSync(dst); } catch { /* */ }
      return { ok: false, error: run.error || '本地缩放失败' };
    }
    const newDims = imageDimensionsSync(dst);
    if (!dimsAcceptable(newDims)) {
      try { fs.unlinkSync(dst); } catch { /* */ }
      return { ok: false, error: `放大后尺寸仍不合规（${dimsText(newDims)}，接口下限 384x384）` };
    }
    if (!writeBack) {
      // 不碰用户原件：把合规副本的路径交给上传方
      return { ok: true, file: dst, resized: true, dims: newDims, generated: dst };
    }
    // 人物底图沿用既有行为：原件备份一次（只在第一次），然后用合规的大图顶上原槽位
    if (!fs.existsSync(src + '.orig')) fs.copyFileSync(src, src + '.orig');
    fs.copyFileSync(dst, src);
    try { fs.unlinkSync(dst); } catch { /* */ }
    return { ok: true, file: src, resized: true, dims: newDims, backup: src + '.orig' };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

/**
 * 参考图闸门（2026-12-13 修复）：把「要不要上传这张参考图」和「尺寸够不够」分开。
 *
 * 背景（data/whale.log:16898）：
 *   图生图没成功：图生图失败：Error validating image resolution: ...
 *   resolution must be at least 384x384, got 400x300
 *   —— 触发图正是 wardrobe.json current=蓝色毛衣 对应的 400x300 服装图。
 *   旧代码把它原样塞进 refFiles，上游 400，整张图报废。
 *
 * 现在的策略（每条都给出可诊断原因，不静默吞）：
 *   ① 尺寸在 384~4096 → 直接上传（低于 512 只记一条 note，不拦）；
 *   ② 尺寸超限/过小 → 先本地自愈放大（服装图不覆盖原件），成功就用放大后的副本；
 *   ③ 自愈失败或尺寸读不出来 → **剔除这张**，记一条带文件名/尺寸/原因的日志，
 *      并随返回值回传 refDropped，绝不因为一张图让整次出图失败。
 *
 * @returns {Promise<{kept:Array, dropped:Array, notes:Array}>}
 */
async function gateRefFiles(entries = [], { allowUpscale = true, writeBack = false } = {}) {
  const kept = [];
  const dropped = [];
  const notes = [];
  for (const raw of (Array.isArray(entries) ? entries : [])) {
    if (!raw || !raw.file) continue;
    const kind = String(raw.kind || 'person');
    const file = String(raw.file);
    const name = path.basename(file);
    if (!fs.existsSync(file)) {
      dropped.push({ file: name, kind, dims: '未知', reason: '文件不存在' });
      continue;
    }
    const dims = imageDimensionsSync(file);
    if (dimsAcceptable(dims)) {
      if (!dimsPreferred(dims)) notes.push(`${name} 尺寸 ${dimsText(dims)} 低于推荐值 512（接口能接受）`);
      kept.push({ file, kind, dims, healed: false });
      continue;
    }
    const before = dimsText(dims);
    const whyBad = dims
      ? (Math.min(dims.w, dims.h) < REF_HARD_MIN_DIM
        ? `尺寸 ${before} 小于接口下限 384x384`
        : `尺寸 ${before} 超过接口上限 4096x4096`)
      : '读不出图片尺寸（文件损坏或不是 jpg/png）';
    if (!allowUpscale) {
      dropped.push({ file: name, kind, dims: before, reason: whyBad });
      continue;
    }
    const up = await upscaleRefFile({ file, writeBack });
    if (up && up.ok) {
      const after = dimsText(up.dims);
      kept.push({ file: up.file, kind, dims: up.dims, healed: Boolean(up.resized), generated: up.generated || '' });
      if (up.resized) notes.push(`${name} ${whyBad}，已本地放大到 ${after} 后上传`);
      continue;
    }
    dropped.push({
      file: name, kind, dims: before,
      reason: `${whyBad}；本地放大也失败：${(up && up.error) || '未知原因'}`,
    });
  }
  for (const d of dropped) console.error('[i2i-ref-gate] 剔除参考图', JSON.stringify(d));
  if (notes.length) console.error('[i2i-ref-gate] 备注', JSON.stringify(notes));
  return { kept, dropped, notes };
}

/** 图生图的指令：保留人物、改场景/年纪；万相 description_edit 上限 800 字 */
function buildEditPrompt(scene = '', stage = '', look = '', scheduleNow = null) {
  const parts = [];
  const rule = scheduleRuleLine(scheduleNow);
  if (rule) parts.push(rule);
  if (stage === 'child') parts.push('把她画成六岁左右的小孩：脸更圆、眼睛显得更大，身形是小孩子，衣服也按小孩的穿');
  if (stage === 'teen') parts.push('把她画成十五岁左右的少女：清瘦一些，有学生气');
  const sc = String(scene || '').trim();
  if (sc) parts.push(sc);
  parts.push('保持她的长相、发型和发色不变，画面干净，光线按上面的场景规则来');
  const lk = String(look || '').trim();
  if (lk) parts.push('长相参考：' + lk);
  return parts.join('。').slice(0, 780);
}

/**
 * 画一张「她的生活照」——统一入口，按配置选服务商。
 *
 * 参考图怎么用（image.refMode）：
 *   auto = 有哪种用哪种：ark 把已有照片全当参考图；万相拿「对应年纪」的照片当底图做
 *          description_edit（图生图），编辑失败自动退回纯文生图（只损失一点像的程度）。
 *   off  = 一律纯文生图（只靠长相描述）。
 * 微信点单可以说「不用参考图」单条跳过，「照着我的照片」强制用（off 也用）。
 *
 * @param {object} opts
 *   - config     运行配置（image.* / moments.imageApiKey / tts.apiKey）
 *   - scene      画面描述（「在海边回头笑」「小时候在院子里」）
 *   - stage      child / teen / adult；不传就按 scene 猜
 *   - dir        存到哪
 *   - appearance 长相描述（不传就从 refs 元数据取）
 *   - noRef      本条不用参考图；forceRef 本条强制用（即使 refMode=off）
 */
/**
 * 通义万相 qwen-image 图生图（I2I）：以参考图为底、生成「新场景」并保持人物一致。
 * 走 OpenAI 兼容端点（同步返回），base_url 默认 dashscope 官方。
 */
/**
 * 参考图上传到 DashScope OSS（wan2.5-i2i-preview 的 images 只收公网/oss 路径，不收 base64）。
 * 走官方 SDK 同款流程：GET 上传策略 → 表单 PUT 到 OSS → 返回 oss:// 路径。
 *
 * 2026-11-27 修复（用户实测「拍张照片看看@鲸鲸 → 她说我拍一张 → 13 分钟没图」）：
 *   那次的真因是 OSS PUT 偶发 `fetch failed`（DNS/TLS/网络抖动都会），而这里**一次失败就整条报废**，
 *   上层只看得到一个 WARN，用户那边就是「说好了要发图，然后永远不来」。
 *   现在：策略请求和 PUT 都重试 3 次（0.6s / 1.8s 退避），PUT 改用 Node 原生 http/https
 *   （和 request() 同一套，路径更可控、错误信息也更清楚），最后仍失败才抛。
 */
async function uploadRefToOss(apiKey, file, model, baseUrl = '') {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('没有图片模型的 Key');
  // 2026-11-26 复查修复（R3 B23）：上传策略端点也跟 baseUrl 走。
  // 官方域名的上传策略返回的 upload_host 还是阿里云 OSS 自己的域名，这里不碰它。
  const uploadUrl = (apiV1Of(baseUrl) || OFFICIAL_API_V1) + '/uploads?model=' + encodeURIComponent(model);
  const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
  const withRetry = async (label, fn, tries = 3) => {
    let lastErr = null;
    for (let i = 0; i < tries; i += 1) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        if (i < tries - 1) {
          console.error('[i2i-upload-retry]', label, '第', i + 1, '次失败：', String((err && err.message) || err));
          await sleepMs(i === 0 ? 600 : 1800);
        }
      }
    }
    throw lastErr || new Error(label + ' 失败');
  };
  const d = await withRetry('拿上传策略', async () => {
    const upRes = await fetch(uploadUrl, { headers: { Authorization: 'Bearer ' + key } });
    if (upRes.status !== 200) throw new Error('拿上传策略失败 HTTP ' + upRes.status);
    const up = await upRes.json();
    const got = up && up.data;
    if (!got || !got.upload_dir || !got.upload_host) throw new Error('上传策略缺字段');
    return got;
  });
  const name = path.basename(file);
  const ossKey = d.upload_dir + '/' + name;
  const buf = fs.readFileSync(file);
  // 组装和官方 SDK 一样的 multipart 表单
  const boundary = '----whale' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const parts = [];
  const field = (k, v) => {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'
    ));
  };
  field('key', ossKey);
  field('policy', String(d.policy || ''));
  field('OSSAccessKeyId', String(d.oss_access_key_id || ''));
  field('signature', String(d.signature || ''));
  field('success_action_status', '200');
  field('x-oss-object-acl', String(d.x_oss_object_acl || 'private'));
  if (d.x_oss_forbid_overwrite) field('x-oss-forbid-overwrite', String(d.x_oss_forbid_overwrite));
  const mime = /\.png$/i.test(name) ? 'image/png'
    : /\.webp$/i.test(name) ? 'image/webp'
      : /\.gif$/i.test(name) ? 'image/gif' : 'image/jpeg';
  parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n`
    + `Content-Type: ${mime}\r\n\r\n`, 'utf8'
  ));
  parts.push(buf);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  const bodyBuf = Buffer.concat(parts);
  const putStatus = await withRetry('上传参考图', async () => {
    const got = await request(d.upload_host, {
      method: 'POST',
      headers: {
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': String(bodyBuf.length),
      },
      body: bodyBuf,
      timeoutMs: 60000,
    });
    if (got.status !== 200 && got.status !== 204) {
      throw new Error('OSS 上传失败 HTTP ' + got.status + ' ' + String(got.text() || '').slice(0, 120));
    }
    return got.status;
  });
  console.error('[i2i-upload]', JSON.stringify({ file, bytes: buf.length, putStatus, ossKey }));
  return 'oss://' + ossKey;
}

/**
 * 万相图生图（wan2.5-i2i-preview）：官方 input.images 是数组，**最多 3 张**（不是 1 张）。
 * 2026-12-09 修复（用户报「场景图没带进去」）：旧实现写死 `images: [ossPath]`，
 * 人物照和场景图只能二选一，场景图永远只活在提示词文字里。现在：
 *   - 新增 imageFiles（数组，最多 3 张），逐张上传 OSS；
 *   - 老调用点只传 imageFile 的照旧工作（包成单元素数组）；
 *   - 顺序由调用方决定（人物照在前定身份，场景照在后定地点）。
 * 官方：多图输入时宽高比跟最后一张走，所以传了多图要显式给 size 才稳。
 */
async function generateDashscopeI2I({
  apiKey = '', model = DEFAULT_I2I_MODEL, prompt = '', imageFile = '', imageFiles = null, dir = '.',
  timeoutMs = 120000, baseUrl = '', negative = '', size = '', ratio = '',
} = {}) {
  const key = String(apiKey || '').trim();
  // 说明：本函数返回的文案一律带 errorIsFinal:true —— 上层 generatePortrait 见到标记
  //   就不再套「图生图没成功：…」并二次翻译（否则会「通义万相 报错：通义万相 报错」套娃）。
  // 因此**打了这个标记的每一条都必须已经是中文人话**：凡是会把上游英文/异常英文露出来的分支，
  //   一律先过 friendlyImageError 再打标记（2026-12-14 L2 审核 F-L2-1 指出的正是漏了这一步）。
  if (!key) return { ok: false, error: '没有配图片模型的 Key', errorIsFinal: true, i2iFailed: true };
  const files = (Array.isArray(imageFiles) && imageFiles.length)
    ? imageFiles.slice(0, 3).filter(Boolean)
    : (imageFile ? [imageFile] : []);
  if (!files.length) return { ok: false, error: '没有参考图（这次没拿到任何可用作底图的图）', errorIsFinal: true, i2iFailed: true };
  const ossPaths = [];
  try {
    for (const f of files) {
      ossPaths.push(await uploadRefToOss(key, f, String(model || DEFAULT_I2I_MODEL), baseUrl));
    }
  } catch (err) {
    // 这条以前是「参考图上传失败：fetch failed」这种半英文 —— 打了标记就会原样甩给用户，故先翻译。
    const rawMsg = String((err && err.message) || err);
    return {
      ok: false,
      error: '参考图上传失败：' + friendlyImageError(rawMsg, { provider: 'dashscope' }),
      rawError: rawMsg, errorIsFinal: true, i2iFailed: true,
    };
  }
  const url = String(baseUrl || '').trim() && /image2image\/image-synthesis/.test(baseUrl)
    ? baseUrl : editEndpointOf(baseUrl);
  // 2026-11-27 修复（「图生图到底有没有用参考图」）：
  //   1) 以前这里**完全没传 negative_prompt** —— 参考图是三视图设定图，
  //      「三视图 / 白底 / 设定图分格」这些必须靠负面词压住，否则模型会把设定图
  //      的排版原样带进成品；而正向又只写了「不要三视图」，实测管不住。
  //   2) 现在把 negative 真的传下去（接口实测接受该参数）。
  //   3) size 也补上：不传时服务端按底图比例给，容易出 1472x1104 这种宽画幅。
  const params = { n: 1 };
  if (String(negative || '').trim()) params.negative_prompt = String(negative).slice(0, 900);
  if (String(size || '').trim()) params.size = String(size).trim();
  if (String(ratio || '').trim()) params.ratio = String(ratio).trim();
  const body = JSON.stringify({
    model: String(model || DEFAULT_I2I_MODEL),
    input: { prompt: String(prompt || ''), images: ossPaths },
    parameters: params,
  });
  // OSS 上传后对象同步有延迟：先等 1.5s，再对「url error」重试最多 3 次
  await new Promise((r) => setTimeout(r, 1500));
  let submitted = null;
  let head = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const rr = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + key,
          'X-DashScope-Async': 'enable',
          'X-DashScope-OssResourceResolve': 'enable',
        },
        body,
      });
      try { head = await rr.json(); } catch { head = null; }
      const status = rr.status;
      if (status === 200 && head && head.output && head.output.task_id) break;
      const msg = (head && (head.message || head.code)) || ('HTTP ' + status);
      // 2026-12-06：账号欠费/被拒这类错误是「一直会错」的，重试没有意义；
      //   而且原样吐英文用户看不懂。这里统一翻成人话再往上报。
      // 2026-12-14 修复（三级审核 L2 发现的 F1）：这里原先把错误翻成中文再往上报，
      //   而上层 generatePortrait:2621 还会再翻一次 —— 结果是「通义万相 报错：通义万相 报错：…」
      //   套娃（实测可复现），且 rawError 里存的变成中文而不是上游英文原文，排查更难。
      //   现在这一层翻完就打 errorIsFinal 标记 + 带上 rawError（上游原文），
      //   2621 见到标记就不再翻第二次。翻译逻辑仍只有 friendlyImageError 一个出处。
      if (status === 401 || status === 403 || /overdue|good standing|Access denied|Forbidden|Unauthorized/i.test(String(msg))) {
        return {
          ok: false, error: friendlyImageError(msg, { provider: 'dashscope' }),
          rawError: String(msg), errorIsFinal: true, i2iFailed: true,
        };
      }
      if (!/url error/i.test(String(msg))) {
        return {
          ok: false, error: friendlyImageError('图生图任务没提交成功：' + msg, { provider: 'dashscope' }),
          rawError: String(msg), errorIsFinal: true, i2iFailed: true,
        };
      }
      if (attempt === 2) {
        // url error 重试用尽：这条文案里带 oss 路径（排障有用），但 msg 可能是英文 → 先翻译再打标记。
        return {
          ok: false,
          error: '图生图任务没提交成功：'
            + friendlyImageError(msg, { provider: 'dashscope' })
            + '（oss 路径=' + ossPaths.join(', ') + '）',
          rawError: String(msg), errorIsFinal: true, i2iFailed: true,
        };
      }
      await new Promise((r) => setTimeout(r, 3000));   // url error = 对象还没同步，重试
    } catch (err) {
      // 2026-11-27 修复：网络层异常（fetch failed / ECONNRESET / 超时）以前**直接放弃**，
      // 一次抖动整张图就报废 —— 和 uploadRefToOss 修之前是同一个毛病。
      // 提交是幂等的（拿到 task_id 才算成功，重复提交最多多消耗一次额度，
      // 但重试只在明确没拿到 task_id 时发生），所以这里也要退避重试。
      const msg = String((err && err.message) || err);
      console.error('[i2i-submit-retry] 第', attempt + 1, '次提交失败：', msg);
      if (attempt === 2) {
        // 同上：fetch failed / ETIMEDOUT 这类是英文异常信息，必须翻成人话（L2 F-L2-1）。
        return {
          ok: false,
          error: '连不上图生图服务：' + friendlyImageError(msg, { provider: 'dashscope' }),
          rawError: msg, errorIsFinal: true, i2iFailed: true,
        };
      }
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  if (!head || !head.output || !head.output.task_id) {
    const tail = (head && (head.message || head.code)) || '多次重试仍失败';
    return {
      ok: false,
      error: '图生图任务没提交成功：' + friendlyImageError(tail, { provider: 'dashscope' }),
      rawError: String(tail), errorIsFinal: true, i2iFailed: true,
    };
  }
  const taskId = head.output.task_id;
  if (!taskId) return { ok: false, error: '图生图任务没拿到 task_id（上游没返回任务号，稍后再试）', errorIsFinal: true, i2iFailed: true };
  // 2026-11-26 复查修复（R3 A8/B24）：轮询地址也跟 baseUrl 走（以前写死官方域名）。
  const out = await pollTask(taskId, { apiKey: key, dir, timeoutMs, what: '图生图', pollUrl: tasksUrlOf(baseUrl, taskId) });
  // 2026-12-09 实测修复：图生图成功时也要带 model，否则网页上「这次用了哪个模型」是空的
  return { ...out, model: out.ok ? String(model || DEFAULT_I2I_MODEL) : (out.model || ''), i2iFailed: !out.ok, refCount: ossPaths.length };
}

async function generatePortrait({
  config = {}, scene = '', stage = '', dir = '.', appearance = '', timeoutMs = 90000,
  noRef = false, forceRef = false, scheduleNow = null, shotKind = '', errand = false,
  // 2026-12-11「她常穿的衣服」：server 侧解析好的衣服文字 + 参考图路径（都可选）
  outfit = '', outfitFile = '',
} = {}) {
  const img = config.image || {};
  if (img.enabled === false) return { ok: false, error: '她发照片的功能关着（image.enabled=false）' };
  const keyInfo = imageKeyInfo(config);
  const key = keyInfo.value;
  if (!key) return { ok: false, error: `没有配 ${keyInfo.provider} 画图的 Key（填 image.apiKeyRef 或导入 ${keyInfo.provider.toUpperCase()}_API_KEY 后再试）`, provider: keyInfo.provider, keySource: keyInfo.source };
  const provider = String(img.provider || 'dashscope').trim();
  const st = stage || stageOf(scene);
  const refMode = String(img.refMode || 'auto');
  // 常去场景（2026-11-22 用户要求）：一组**场景照片**，人设页可增删。
  // 一张都没传时退回默认房间名（有名字总比没有强，只是没描述也不会拿图当参考）。
  let scenes = [];
  try {
    scenes = require('./personaScenes').existing(config);
  } catch { /* 场景模块出问题就当没有 */ }
  const places = scenes.length
    ? scenes
    : (Array.isArray(img.places) && img.places.length ? img.places : DEFAULT_PLACES);
  // 文生图只在显式 opt-out 时允许：主人说「不用参考图」、或配置 refMode=off。
  // 其余情况一律图生图（2026-11-21 用户要求：纯文生图不像本人，拍照必须以参考照为底）。
  // 2026-11-28：OpenAI 和万相/方舟的图生图接口完全不兼容，绝不能让 useRef=true
  // 把它带进下面 wan2.5-i2i 那条分支（会拿 OpenAI 的 Key 去打万相接口）。
  // OpenAI 的参考图走它自己的 /v1/images/edits 分支（见下方 isOpenAI 段），
  // 所以这里 useRef 对 OpenAI 恒为 false；没有参考图时退纯文生图。
  // 更正：之前写「OpenAI 只能文生图、脸不像只能用 ark」是错的——gpt-image-1 的
  // edits 接口支持多张参考图，一样能照着人物照+场景照画。
  const isOpenAI = String(provider).toLowerCase() === 'openai';
  const textFallbackAllowed = isOpenAI || noRef || refMode === 'off';
  const useRef = isOpenAI ? false : (noRef ? false : (forceRef || refMode !== 'off'));
  let refError = '';     // 图生图失败的原因（带给调用方看）
  // 2026-12-13 修复：参考图闸门的诊断信息 —— 哪些图被剔除/被放大，必须带回去，
  // 不能静默吞掉（用户在网页/日志里要能看出「为什么这次没用上那件衣服」）。
  let refDropped = [];
  let refNotes = [];
  let refs = [];
  // 2026-11-27：人设真源是 config.persona.appearance；参考图描述只能补充，不能覆盖。
  const canonicalLook = personaAnchorOf(config);
  let refLook = String(appearance || '').trim();
  let slots = [];
  try {
    const personaRefs = require('./personaRefs');
    if (!refLook) refLook = personaRefs.appearanceOf(config);
    slots = personaRefs.existing(config);
    if (provider === 'ark' && useRef) {
      refs = slots.map((r) => fileToDataUri(r.file, r.mime)).filter(Boolean);
    }
  } catch { /* 参考照模块出问题就退回纯文字 */ }
  // 2026-11-29 修复（用户报「图片生成的不像」）：
  // 参考照的 desc 是视觉模型自动读出来的，用词和人设不一致——
  //   「长长的蓝色头发 / 深蓝色女仆裙 / 黑色高跟鞋」vs 人设锚点
  //   「蓝紫色渐变长卷发 / 鲸鳍耳 / 鲸尾 / 白袜配深蓝玛丽珍鞋」。
  // 两个长相互相矛盾的锚点一起喂给画图模型，模型左右摇摆 → 出图「不像本人」。
  // 这里把自动描述里和人设冲突的说法归一到canonical，只保留不冲突的身份线索
  // （眼睛颜色、脸型、年纪）。人设锚点始终是唯一真源。
  const refLookNorm = normalizeRefLook(refLook);
  const look = refLookNorm && refLookNorm !== canonicalLook
    ? canonicalLook + '；参考照片补充（五官线索）：' + refLookNorm
    : canonicalLook;

  // 场景合成：机械复述用户原话 → 作息地点/时间/正在做的事 + 指令情节的连贯画面
  // 拍摄感三档见 shotKindOf：自拍 / 第一人称看她的视角 / 普通出镜
  const selfie = /自拍|拍照|拍一张|发一张|来一张|生活照/.test(scene);
  const shot = shotKind || shotKindOf(scene, {
    hasObject: Boolean(extractObject(scene)),
    // 「她正在做的事」决定 pov 镜头该看到什么（吃饭→一桌饭菜，画稿→画纸和笔）
    activity: String((scheduleNow && scheduleNow.text) || ''),
  });
  const momentScene = composeMoment({ scheduleNow, scene, selfie, shotKind: shot, place: places, errand });
  // 命中的场景图（用户要求「导入的是图片，图片要列出来参考的」）：
  // 方舟支持多图参考，直接把那张场景图也递给模型；万相单底图塞不进第二张，
  // 只能靠场景的视觉描述（人设页点「让她认一下」生成）拼进提示词——见 buildI2IPrompt。
  // 2026-12-06（POV-05 第二层）：用户点名了具体画面（如「窗边看雨」）时，
  // **不能**再拿作息活动去反推房间 —— 否则整句会同时收到
  // 「她在窗边看雨」和「地点是她的厨房」，模型只能二选一（实测选了厨房）。
  // 用户没点名画面时（「拍张照片看看」），作息反推才是对的，保持原样。
  const userSceneHint = momentUserScene(scene);
  const sceneHit = hitPlace(places, scene, errand || userSceneHint ? '' : String((scheduleNow && scheduleNow.text) || ''));
  // 2026-11-28（用户报「场地规则 / 时间规则打架」）：只看**用户原话**有没有点名场地，
  // 不要把 scheduleNow.text 算进来。点名了就锁住地点，让作息规则退成「只管时段/光线」：
  // 否则「在厨房做饭，拍张照片看看」会同时收到「拍摄地点是厨房」和
  // 「以作息地点为准（书房）」两条互斥硬指令，模型只能二选一，用户指定的场地被推翻。
  // 用户没点名时（「拍张照片看看」）不锁，作息地点本来就是画面该在的地方，无冲突。
  // 2026-12-06：用户点名了具体画面（「窗边看雨」）但没点名她上传过的场地时，
  // 也要锁 —— 否则画面会带着作息反推的厨房出现，和「窗边」打架。
  const userPlaceHit = hitPlace(places, scene);
  const placeLocked = Boolean(userPlaceHit || userSceneHint);
  // 2026-12-11「她常穿的衣服」：outfitFile 存在时也要当一张参考图传上去（方舟/OpenAI 多图，万相最多 3 张）
  const outfitFileAbs = outfitFile && fs.existsSync(outfitFile) ? outfitFile : '';
  const basePrompt = buildPortraitPrompt({ scene: momentScene, stage: st, appearance: look, scheduleNow, errand, place: places, placeLocked, outfit });
  // 2026-11-27 修复：这里以前是 applyAffixes，把 suffix 里的负面词（realistic / 3D / bad anatomy…）
  // 直接拼进正向描述 —— 模型照着画真人。现在统一走 composePromptWithNegatives：
  // 正向只留风格词，负面词单独拿走传给 negative_prompt。
  const composedPortrait = composePromptWithNegatives(basePrompt, {
    prefix: img.promptPrefix, suffix: img.promptSuffix, shotKind: shot, extraNegative: NEGATIVE,
  });
  const prompt = composedPortrait.prompt;
  const negative = composedPortrait.negative;

  // 2026-11-28：OpenAI gpt-image-1 的 /v1/images/edits 多参考图分支。
  // 人物照（lock 身份）排前面 + 命中的场景照（补地点长相）；POV 时脸不入镜，
  // 场景照排前面当主底图。没上传任何参考照时退回纯文生图（走下面的 generateImage）。
  let openaiEditError = '';
  if (isOpenAI) {
    const refFiles = [];
    const refKinds = [];
    const personBase = pickBaseFile(st, slots);
    const sceneFile = sceneHit && sceneHit.file && fs.existsSync(sceneHit.file) ? sceneHit.file : null;
    // 2026-12-13 修复：这里先收集「候选参考图」，再统一过尺寸闸门（gateRefFiles），
    // 不合规的先本地放大、放不动就剔除 —— 绝不再把 400x300 这类图原样塞给接口。
    const refEntries = [];
    // 2026-12-09：和万相统一 —— 人物三视图 + 地点图两张都带，prompt 里按实际顺序说明；
    // POV 场景在前（脸不入镜），其余人物在前（三视图锁全套服装）。
    if (shot === 'pov' && sceneFile) {
      if (sceneFile) refEntries.push({ file: sceneFile, kind: 'scene' });
      if (personBase && personBase.file) refEntries.push({ file: personBase.file, kind: 'person' });
    } else {
      if (personBase && personBase.file) refEntries.push({ file: personBase.file, kind: 'person' });
      if (sceneFile) refEntries.push({ file: sceneFile, kind: 'scene' });
    }
    // 2026-12-11「她常穿的衣服」：衣服图作为第三张参考图（gpt-image-1 edits 支持多图）
    if (outfitFileAbs && refMode !== 'off' && !noRef) refEntries.push({ file: outfitFileAbs, kind: 'outfit' });
    // writeBack 一律 false：服装图/底图都是用户数据，绝不为「能上传」去改写原件。
    const gated = await gateRefFiles(refEntries, { allowUpscale: refMode !== 'off', writeBack: false });
    for (const k of gated.kept) { refFiles.push(k.file); refKinds.push(k.kind); }
    refDropped = gated.dropped;
    refNotes = gated.notes;
    if (refFiles.length && refMode !== 'off' && !noRef) {
      const composed = composePromptWithNegatives(
        buildI2IPrompt(momentScene, st, scheduleNow, selfie, shot, places, errand, look,
          refKinds[0] || 'person', placeLocked, refKinds, outfit),
        { prefix: img.promptPrefix, suffix: img.promptSuffix, shotKind: shot, extraNegative: NEGATIVE }
      );
      const out = await generateOpenAIEdits({
        apiKey: key, baseUrl: img.baseUrl, model: img.model || DEFAULT_OPENAI_MODEL,
        dir, prompt: composed.prompt, negative: composed.negative, imageFiles: refFiles, timeoutMs,
        size: img.size,
      });
      if (out.ok) {
        return {
          ...out, prompt: composed.prompt, sceneUsed: momentScene, stage: st,
          provider: 'openai', refUsed: 'multi', refs: out.refs,
          refKinds, refFiles: refFiles.map((f) => path.basename(f)),
          place: sceneHit ? sceneHit.name : '',
          refDropped, refNotes,
        };
      }
      // edits 失败（如模型不支持/额度不足）才退纯文生图，并带上原因
      openaiEditError = out.error;
    }
    // 纯文生图兜底
    const outText = await generateImage({
      apiKey: key, baseUrl: img.baseUrl,
      model: img.model || DEFAULT_OPENAI_MODEL, provider: 'openai',
      dir, prompt, size: img.size && /\*|x/.test(String(img.size)) ? img.size : DEFAULT_SIZE,
      timeoutMs, promptPrefix: img.promptPrefix, promptSuffix: img.promptSuffix,
      shotKind: shot, appearance: canonicalLook,
    });
    const resText = {
      ...outText, sceneUsed: momentScene, stage: st, refs: 0, provider: 'openai',
      refUsed: 'none', place: sceneHit ? sceneHit.name : '',
      refDropped, refNotes,
    };
    if (openaiEditError) resText.refError = openaiEditError;
    return resText;
  }

  if (provider === 'ark') {
    if (useRef && !refs.length) {
      return {
        ok: false,
        error: '还没有参考照，画出来不像本人。先在「人设」页上传参考照（小时候/少女/现在任一），或发「画一张…不用参考图」临时用文生图。',
        prompt, stage: st, provider: 'ark', refUsed: 'none',
      };
    }
    // 场景图排在人物参考照后面：前几张定人物身份，场景图补「这个地方长什么样」
    const arkRefKinds = refs.length ? slots.map(() => 'person') : [];
    if (useRef && sceneHit && sceneHit.file) {
      const sceneUri = fileToDataUri(sceneHit.file, sceneHit.mime);
      if (sceneUri) {
        refs = refs.concat([sceneUri]).slice(0, 10);   // ARK 单次最多 10 张
        arkRefKinds.push('scene');
      }
    }
    // 2026-12-11「她常穿的衣服」：衣服图也进方舟多参考图（第 3 类，方舟最多 10 张）
    // 2026-12-13 修复：方舟这条路以前同样把 outfit 原样塞进去。虽然这次报错在万相，
    // 但同一张 400x300 的服装图进方舟一样是「拿歪图当参考」——统一过闸门，
    // 能放大就用放大副本，放不动就剔除并记原因。人物三视图不动（主路径，尺寸合规）。
    if (useRef && outfitFileAbs) {
      const og = await gateRefFiles([{ file: outfitFileAbs, kind: 'outfit' }], {
        allowUpscale: refMode !== 'off', writeBack: false,
      });
      refDropped = refDropped.concat(og.dropped);
      refNotes = refNotes.concat(og.notes);
      if (og.kept.length) {
        const outfitUri = fileToDataUri(og.kept[0].file, mimeOfPath(og.kept[0].file));
        if (outfitUri) {
          refs = refs.concat([outfitUri]).slice(0, 10);
          arkRefKinds.push('outfit');
        }
      }
    }
    // 2026-12-09：方舟的 prompt 也按「哪些图真的传上去了」说明，场景图和三视图各管各的
    const arkComposed = composePromptWithNegatives(
      buildI2IPrompt(momentScene, st, scheduleNow, selfie, shot, places, errand, look,
        arkRefKinds[0] || 'person', placeLocked, arkRefKinds.length ? arkRefKinds : null, outfit),
      { prefix: img.promptPrefix, suffix: img.promptSuffix, shotKind: shot, extraNegative: NEGATIVE }
    );
    const out = await generateArkImage({
      apiKey: key, baseUrl: img.baseUrl, model: img.model || DEFAULT_ARK_MODEL,
      prompt: arkComposed.prompt, refs, size: img.size || '1K', dir, timeoutMs,
    });
    const arkRes = {
      ...out, prompt: arkComposed.prompt, sceneUsed: momentScene, stage: st, refs: refs.length, provider: 'ark',
      refUsed: refs.length ? 'multi' : 'none', refKinds: arkRefKinds, place: sceneHit ? sceneHit.name : '',
      refDropped, refNotes,
    };
    // 2026-12-06 修复（用户报「只看到一句英文，不知道怎么办」）：上游原文翻成人话
    if (!arkRes.ok) {
      arkRes.rawError = arkRes.error;
      arkRes.error = friendlyImageError(arkRes.error, { provider: 'ark', keyMismatch: keyInfo.keyMismatch || '' });
    }
    return arkRes;
  }

  // 万相：拍照走 wan2.5-i2i-preview 图生图——以参考图为底生成「新场景」并保持人物一致。
  // description_edit 只能原地微调（设定图还是设定图），已不作为默认；留给「改已有照片」备用。
  if (useRef) {
    // 2026-12-09 修复（用户报「场景图没带进去」「人物图也要带，服装照三面图」）：
    //   万相 wan2.5-i2i-preview 官方支持 input.images 最多 3 张，旧代码却写死 1 张，
    //   于是「人物照」和「场景照」只能二选一 —— 场景图从来没有真正进过模型。
    //   现在两张都传：人物三视图（锁五官+全套服装）+ 命中的地点图（锁家具/光线）。
    //   顺序：POV 时场景在前（画面主体是眼前场景，脸不入镜）；自拍/出镜时人物在前。
    //   官方说明「多图输入时宽高比跟最后一张走」——显式传 size 才不会被最后一张带跑。
    const personBase = pickBaseFile(st, slots);
    const sceneBase = (sceneHit && sceneHit.file && fs.existsSync(sceneHit.file)) ? sceneHit : null;
    // 2026-12-13 修复（本次任务·关键）：真正报错的就是这条万相分支。
    // 旧代码把 outfitFileAbs 原样 push 进 refFiles —— 400x300 的服装图直接挨上游
    // 「resolution must be at least 384x384, got 400x300」，整张图报废（data/whale.log:16898）。
    // 现在和 OpenAI 分支统一：先收集候选，再统一过 gateRefFiles（能放大就放大，
    // 放不动就剔除并记原因），绝不把不合规原图塞给接口。
    const refEntries = [];
    if (shot === 'pov') {
      if (sceneBase) refEntries.push({ file: sceneBase.file, kind: 'scene' });
      if (personBase && personBase.file) refEntries.push({ file: personBase.file, kind: 'person' });
    } else {
      if (personBase && personBase.file) refEntries.push({ file: personBase.file, kind: 'person' });
      if (sceneBase) refEntries.push({ file: sceneBase.file, kind: 'scene' });
    }
    // 2026-12-11「她常穿的衣服」：万相最多 3 张图 —— 人物 + 场景已有 2 张，
    // 有衣服图就补成第 3 张；generateDashscopeI2I 内部 slice(0,3) 会兜底。
    // 只有场景没有人物时，衣服图补第 2 张，优先保住「衣服」这个用户明确要求。
    if (outfitFileAbs && refMode !== 'off' && !noRef && refEntries.length < 3) {
      refEntries.push({ file: outfitFileAbs, kind: 'outfit' });
    }
    // writeBack 一律 false：服装图是用户数据，人物底图也不该被就地改写。
    // 放大结果落在源文件旁边的 `<名字>.up.<ext>`，复用判定见 upscaleRefFile。
    const gated = await gateRefFiles(refEntries, { allowUpscale: refMode !== 'off', writeBack: false });
    const refFiles = [];
    const refKinds = [];
    for (const k of gated.kept) { refFiles.push(k.file); refKinds.push(k.kind); }
    refDropped = gated.dropped;
    refNotes = gated.notes;
    if (!refFiles.length) {
      // 保持既有语义：没有可用参考图时的提示不因为「被剔除」而变味，
      // 但把剔除原因一并带回去，用户/日志能看出是哪张图、为什么没用上。
      return {
        ok: false,
        error: '还没有参考照，画出来不像本人。先在「人设」页上传参考照（小时候/少女/现在任一），或发「画一张…不用参考图」临时用文生图。',
        prompt, stage: st, provider: provider || 'dashscope', refUsed: 'none',
        refDropped, refNotes,
      };
    }
    // 2026-11-27 修复（关键）：这里以前用 applyAffixes，把 promptSuffix 末尾那串
    // 「(worst quality...), text, watermark, bad anatomy, realistic, 3D, complex background」
    // **当正向描述拼进了提示词** —— 模型照着画真人 cosplay（实测出过一张真人照片）。
    // 必须走 composePromptWithNegatives：负面词摘出去，走 negative_prompt 参数。
    const composed = composePromptWithNegatives(
      buildI2IPrompt(momentScene, st, scheduleNow, selfie, shot, places, errand, look,
        refKinds[0] || 'person', placeLocked, refKinds, outfit),
      { prefix: img.promptPrefix, suffix: img.promptSuffix, shotKind: shot, extraNegative: NEGATIVE }
    );
    const i2iPrompt = composed.prompt;
    // 2026-12-06 复检修复（S1 模型不可控 / S2 尺寸不可控）：
    //   ① 原来只取 img.i2iModel —— UI 上那个「模型」框（image.model）在默认路径里
    //      完全不参与，实测填个不存在的模型名照样 200 出图，用户根本控制不了用哪个模型。
    //      现在 image.model 也能接管图生图模型，i2iModel 优先（它是图生图专用）。
    //   ② 原来没把 size 传下去，设了 1024*1024 仍出 1472×1104，且无任何提示。
    //      万相 i2i 接口实测支持 parameters.size，这里透传；不填则交给服务端按底图比例。
    //      2026-12-09：传多图时必须显式给 size（官方：画幅跟最后一张输入图走）。
    const out = await generateDashscopeI2I({
      apiKey: key, model: img.i2iModel || img.model || DEFAULT_I2I_MODEL,
      prompt: i2iPrompt, imageFiles: refFiles, dir, timeoutMs, baseUrl: img.baseUrl,
      negative: composed.negative, size: img.size || DEFAULT_SIZE,
    });
    if (out.ok) {
      return {
        ...out, prompt: i2iPrompt, sceneUsed: momentScene, stage: st, refs: refFiles.length,
        provider: 'wan-i2i', refUsed: refKinds.join('+'),
        refKinds, refFiles: refFiles.map((f) => path.basename(f)),
        place: sceneHit ? sceneHit.name : '',
        refDropped, refNotes,
      };
    }
    refError = out.error;
    if (!textFallbackAllowed) {
      // 2026-12-13 修复：图生图失败以前把上游英文原文直接拼进给用户的话里
      //（实测用户只看到「Error validating image resolution: ... got 400x300」）。
      // 现在统一过 friendlyImageError 翻成人话，英文原文保留在 rawError 里供排查。
      // 2026-12-14 修复（L2 verifier F1）：提交阶段（generateDashscopeI2I 的 401/403 与非 url-error 分支）
      //   已经翻过一次并打了 errorIsFinal，这里不能再翻 —— 否则「通义万相 报错：通义万相 报错：…」套娃，
      //   而且第二次拿到的已是中文，翻不出来。带标记时直接用它的文案与它带回的上游原文。
      const finalAlready = out && out.errorIsFinal === true;
      return {
        ok: false,
        error: finalAlready
          ? String(refError || '')
          : '图生图没成功：' + friendlyImageError(refError, { provider: 'dashscope' })
            + '。可稍后再试，或发「画一张…不用参考图」临时用文生图（不像本人）。',
        prompt: i2iPrompt, stage: st, refs: refFiles.length, provider: 'wan-i2i',
        refUsed: refKinds.join('+'), refError,
        rawError: String((out && out.rawError) || refError || ''),
        refDropped, refNotes,
      };
    }
    // 显式 opt-out（noRef / refMode=off）才允许退文生图
  }

  if (!textFallbackAllowed) {
    return {
      ok: false,
      error: '没有可用作底图的参考照，且当前不允许文生图。先在「人设」页上传参考照，或发「画一张…不用参考图」。',
      prompt, stage: st, refs: 0, provider: provider || 'dashscope', refUsed: 'none',
    };
  }

  const out = await generateImage({
    apiKey: key, baseUrl: img.baseUrl,
    // 2026-11-28：OpenAI 用 gpt-image-1（不是万相的 wanx2.1-t2i-turbo）；
    // 且必须把 provider 透传下去，否则 generateImage 永远当 dashscope 处理，
    // 走不到 OpenAI 同步接口 —— 这是「配了 OpenAI 却用不了」的第二个断点。
    model: img.model || (isOpenAI ? DEFAULT_OPENAI_MODEL : DEFAULT_MODEL),
    provider,
    dir, prompt, size: img.size && /\*|x/i.test(String(img.size)) ? img.size : DEFAULT_SIZE,
    timeoutMs, promptPrefix: img.promptPrefix, promptSuffix: img.promptSuffix,
    shotKind: shot, appearance: canonicalLook,
  });

  const res = {
    ...out, sceneUsed: momentScene, stage: st, refs: 0, provider: provider || 'dashscope',
    refUsed: 'none', place: sceneHit ? sceneHit.name : '',
  };
  if (outfit) res.outfit = outfit;
  if (refError) res.refError = refError;
  return res;
}

/**
 * 把上游吐回来的英文报错翻成人话 + 给出「下一步该点哪里」。
 * 2026-12-06 新增（用户报「生图失败只看到一句英文，不知道怎么办」）：
 *   火山 key 错 → The API key format is incorrect. Request id: 0217...
 *   阿里 key 错 → InvalidApiKey / Invalid API-key provided.
 *   额度没了   → quota / insufficient balance / 余额不足
 *   模型改了名 → Model not exist. / model_not_found
 *   网络不通   → fetch failed / ETIMEDOUT / ECONNREFUSED
 * 认不出来就把原文附在括号里（不吞信息，但至少前面有一句中文）。
 */
function friendlyImageError(raw, { provider = '', keyMismatch = '' } = {}) {
  const s0 = String(raw == null ? '' : raw);
  // 2026-12-06：原文里常带一长串官方文档链接，小白看了只会更慌。
  // 去掉 URL、压掉多余空白，再截到 90 字 —— 够定位问题，又不至于糊一屏英文。
  const s = s0.replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim()
    // 去掉链接后常剩下半句「For details, see:」，看着像话没说完
    .replace(/[.。,，;；:\s]*for (more )?details?,? see:?[^.]*$/i, '')
    .replace(/[.,;:，；：\s]+$/, '')
    .slice(0, 90);
  const has = (re) => re.test(s0);
  const provLabel = { ark: '火山方舟', dashscope: '通义万相', openai: 'OpenAI' }[String(provider).toLowerCase()] || provider || '图片服务';
  // 关键词 → 一句话。顺序有讲究：先判 Key，再判额度，再判模型，最后判网络。
  if (has(/API key format is incorrect|Invalid\s*API[-_ ]?key|authentication_error|Unauthorized|invalid_api_key|IncorrectAPIKey/i)) {
    if (keyMismatch) return keyMismatch;
    const envName = { ark: 'ARK_API_KEY', dashscope: 'DASHSCOPE_API_KEY', openai: 'OPENAI_API_KEY' }[String(provider).toLowerCase()];
    return `这把 Key ${provLabel} 不认（可能填成了别家的 Key 或者复制不全）。去「控制台 → 她的照片」把 image.apiKey 换成${provLabel}自己的 Key` +
      (envName ? `，或者设环境变量 ${envName}` : '') + `。原文：${s}`;
  }
  if (has(/quota|insufficient|balance|余额|arrears|欠费|exceeded your current/i)) {
    return `${provLabel} 的额度/余额不够了，充值或换一家再试。原文：${s}`;
  }
  // 2026-12-06 新增：阿里云欠费/账号状态异常就是这个文案，以前会原样吐给用户
  //   （实测：Access denied, please make sure your account is in good standing.
  //    For details, see: https://help.aliyun.com/zh/model-studio/error-code#overdue-payment）
  if (has(/overdue-payment|overdue|account is in good standing|Access denied.*standing|账号状态异常/i)) {
    return `${provLabel} 拒绝了这次调用：账号欠费或状态异常（阿里云控制台看「费用中心 → 欠费」）。` +
      `充上之后不用改任何设置，直接再发一次就行。原文：${s}`;
  }
  if (has(/Model not exist|model_not_found|InvalidModel|no such model/i)) {
    return `这个模型名 ${provLabel} 里没有（拼错了或者没开通）。去「控制台 → 她的照片」换回默认模型，或查一下开通了哪些。原文：${s}`;
  }
  if (has(/fetch failed|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|socket hang up|network/i)) {
    return `连不上 ${provLabel}（网络问题或需要代理），不一定是 Key 的问题。原文：${s}`;
  }
  if (has(/content_policy|sensitive|risk|审核|违规|blocked/i)) {
    return `这张图被 ${provLabel} 的安全审核挡了（提示词里有敏感内容），换个说法再试。原文：${s}`;
  }
  // 2026-12-13 新增（用户实测踩到·data/whale.log:16898）：
  //   Error validating image resolution: ... resolution must be at least 384x384, got 400x300
  // 旧代码把这句英文原样甩给用户，完全看不出是「参考图太小」。这里翻成人话，
  // 并把两边的 384 下限与实际尺寸都点出来，方便直接定位是哪张图。
  if (has(/Error validating image resolution|resolution must be at least/i)) {
    const gm = s0.match(/got\s+(\d+)\s*[xX*×]\s*(\d+)/);
    const nm = s0.match(/at least\s+(\d+)\s*[xX*×]\s*(\d+)/);
    const need = nm ? `${nm[1]}x${nm[2]}` : '384x384';
    const got = gm ? `${gm[1]}x${gm[2]}` : '';
    return `${provLabel} 没收这次图生图：用作参考的图片像素太小（接口要求至少 ${need}，`
      + `这次带的图是 ${got || '某张偏小的图'}）。`
      + `换一张更大的参考照/服装照再试，或把这张图重新导出成大图。原文：${s}`;
  }
  // 认不出来：中文括号里保留原文，别让用户以为是自己哪里点错了
  return `${provLabel} 报错：${s}`;
}

module.exports.friendlyImageError = friendlyImageError;
module.exports.generateArkImage = generateArkImage;module.exports.generatePortrait = generatePortrait;
module.exports.buildPortraitPrompt = buildPortraitPrompt;
module.exports.stageOf = stageOf;
module.exports.imageKeyOf = imageKeyOf;
module.exports.imageKeyInfo = imageKeyInfo;
module.exports.imageTargetOf = imageTargetOf;
module.exports.tasksUrlOf = tasksUrlOf;
module.exports.apiV1Of = apiV1Of;
module.exports.ARK_ENDPOINT = ARK_ENDPOINT;
module.exports.DEFAULT_ARK_MODEL = DEFAULT_ARK_MODEL;
module.exports.applyAffixes = applyAffixes;
module.exports.splitAffixSegments = splitAffixSegments;
module.exports.composePromptWithNegatives = composePromptWithNegatives;
module.exports.splitTopLevel = splitTopLevel;
module.exports.NEGATIVE_SEGMENT_RE = NEGATIVE_SEGMENT_RE;
module.exports.dashscopeEditBody = dashscopeEditBody;
module.exports.pickBaseFile = pickBaseFile;
module.exports.composeMoment = composeMoment;
module.exports.momentUserScene = momentUserScene;
module.exports.generateDashscopeI2I = generateDashscopeI2I;
module.exports.uploadRefToOss = uploadRefToOss;
module.exports.buildI2IPrompt = buildI2IPrompt;
module.exports.DEFAULT_I2I_MODEL = DEFAULT_I2I_MODEL;
module.exports.extractObject = extractObject;
module.exports.imageDimensionsSync = imageDimensionsSync;
module.exports.dimsUsable = dimsUsable;
module.exports.dimsAcceptable = dimsAcceptable;
module.exports.dimsPreferred = dimsPreferred;
module.exports.gateRefFiles = gateRefFiles;
module.exports.REF_HARD_MIN_DIM = REF_HARD_MIN_DIM;
module.exports.REF_PREFERRED_DIM = REF_PREFERRED_DIM;
module.exports.REF_MAX_DIM = REF_MAX_DIM;
module.exports.REF_UPSCALE_SOURCE_MIN = REF_UPSCALE_SOURCE_MIN;
module.exports.upscaleRefFile = upscaleRefFile;
module.exports.timeOfDayLighting = timeOfDayLighting;
module.exports.scheduleRuleLine = scheduleRuleLine;
module.exports.buildEditPrompt = buildEditPrompt;
// 2026-11-22 新增：拍摄感三档 + 常去场景
module.exports.shotKindOf = shotKindOf;
module.exports.normalizeRefLook = normalizeRefLook;
module.exports.parseErrand = parseErrand;
module.exports.matchPlace = matchPlace;
module.exports.hitPlace = hitPlace;
module.exports.placePhrase = placePhrase;
module.exports.DEFAULT_PLACES = DEFAULT_PLACES;
module.exports.DEFAULT_DASHSCOPE_EDIT_MODEL = DEFAULT_DASHSCOPE_EDIT_MODEL;
// 2026-11-27 OpenAI Images provider
module.exports.generateOpenAIImage = generateOpenAIImage;
module.exports.generateOpenAIEdits = generateOpenAIEdits;
module.exports.OPENAI_ENDPOINT = OPENAI_ENDPOINT;
module.exports.DEFAULT_OPENAI_MODEL = DEFAULT_OPENAI_MODEL;
// 2026-11-27：出图人设锚点（供测试/调试台核对）
module.exports.personaAnchorOf = personaAnchorOf;
module.exports.DEFAULT_APPEARANCE = DEFAULT_APPEARANCE;
module.exports.PERSONA_REQUIRED = PERSONA_REQUIRED;
module.exports.PERSONA_FORBID = PERSONA_FORBID;
module.exports.STYLE_BASE = STYLE_BASE;
module.exports.i2iStyleRuleOf = i2iStyleRuleOf;
