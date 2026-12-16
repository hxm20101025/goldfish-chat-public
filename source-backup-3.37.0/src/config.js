'use strict';

/**
 * 配置加载：默认值 <- config.json <- 环境变量；用户面板设置保存在 data/settings.json。
 * 全部使用同步读取，启动时一次性完成，之后不再读盘。
 *
 * 模型服务是「可插拔」的：任何 OpenAI 兼容接口都能用（DeepSeek / 智谱 / 硅基流动 /
 * 通义千问 / 本地 Ollama / 你自己的服务）。配置见 PROVIDERS。
 */
const fs = require('node:fs');
const path = require('node:path');
// 好感/信任恢复规则的真源在人物档案模块里，默认配置直接引过来，避免两处各写一份写歪
const profiles = require('./profiles');
// 2026-11-27：密钥引用（env:/file:）统一在这里解析，配置里不再散落明文
const { resolveSecret, resolveConfigSecrets } = require('./secrets');
// 2026-12-07 P0：原子写 + 读校验（断电后配置被清零却静默回落的事故）
const safeFile = require('./safeFile');

/**
 * 模型服务预设。needsKey 表示必须填 API Key；本地地址（localhost/内网）会自动免 Key。
 * 新增服务只要往这里加一项。
 */
// 2026-12-13：能力中心（src/providers.js）用的是这套别名。这里复制一份最小映射，
// 而不是 require('./providers') —— providers 不 require config，但为了防止将来依赖反转
// 形成 require 循环（config → providers → config），这里保持 config 为叶子模块。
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

const PROVIDERS = {
  deepseek: {
    label: 'DeepSeek 官方（效果最好，按量付费）',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    needsKey: true,
    hint: '在 platform.deepseek.com 创建 Key，几块钱能用很久',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  zhipu: {
    label: '智谱 GLM-4-Flash（免费）',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
    needsKey: true,
    hint: '去 bigmodel.cn 注册拿 Key，GLM-4-Flash 免费，中文效果不错',
    models: ['glm-4-flash', 'glm-4-flash-250414', 'glm-4-air', 'glm-4-plus'],
  },
  siliconflow: {
    label: '硅基流动 SiliconFlow（有免费额度）',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    needsKey: true,
    hint: '注册送额度，Qwen 等开源模型都有；模型名里带斜杠',
    models: ['Qwen/Qwen2.5-7B-Instruct', 'Qwen/Qwen2.5-14B-Instruct', 'THUDM/glm-4-9b-chat', 'deepseek-ai/DeepSeek-V3'],
  },
  qwen: {
    label: '通义千问 DashScope（有免费额度）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    // 默认用 qwen-flash：qwen-turbo 的免费额度在不少账号上已经用完，
    // 一上来就 429 会让人以为「Key 不能用」。qwen-flash / qwen-plus 实测都能通。
    model: 'qwen-flash',
    needsKey: true,
    hint: '阿里云百炼开通后拿 Key（sk- 开头）。报 429 就是该模型的额度/频率用完，换 qwen-flash 或 qwen-plus',
    models: ['qwen-flash', 'qwen-plus', 'qwen-plus-latest', 'qwen-turbo', 'qwen-max'],
  },
  tju: {
    label: '天津大学 智能体广场（仅校内网）',
    baseUrl: 'https://ai.tju.edu.cn/api/v3',
    model: 'tju-llm',
    needsKey: true,
    hint: '需要校园网 / 学校 VPN；Base URL 为 https://ai.tju.edu.cn/api/v3，模型名 tju-llm',
    models: ['tju-llm'],
  },
  ollama: {
    label: '本地 Ollama（完全免费、可离线）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    needsKey: false,
    hint: '装 Ollama 后跑 ollama pull qwen2.5:7b；数据不出本机，不用 Key',
    models: ['qwen2.5:7b', 'qwen2.5:14b', 'qwen3:8b', 'deepseek-r1:7b', 'glm4:9b', 'llama3.1:8b'],
  },
  custom: {
    label: '自定义（任意 OpenAI 兼容接口）',
    baseUrl: '',
    model: '',
    needsKey: true,
    hint: '填接口地址和模型名；本地/内网地址可以不填 Key',
    models: [],
  },
};

const DEFAULT_CONFIG = {
  provider: 'deepseek',
  server: { host: '127.0.0.1', port: 8787, openBrowser: true },
  deepseek: {
    provider: 'deepseek',
    apiKey: '',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    temperature: 1.15,
    frequencyPenalty: 0.35,
    presencePenalty: 0.25,
    maxTokens: 320,
    timeoutMs: 45000,
  },
  persona: {
    name: '鲸鲸',
    age: 23,
    job: '自由职业',
    appearance: '蓝紫色渐变长卷发，白色蕾丝女仆头饰＋两侧蓝色蝴蝶结，鲸鳍形状的耳朵；深藏青长袖女仆连衣裙配纯白蕾丝围裙与白色荷叶边（围裙正中绣一只蓝鲸），裙摆是星空纹；背后一个大白蝴蝶结，蓝色鲸鱼尾从裙后伸出来；白袜配深蓝玛丽珍鞋。',
    personality: '温柔但有点小倔，嘴硬心软，慢热；熟了话很多，会害羞、会怼人、会犯懒、偶尔 emo。',
    background: '因为头像和玩偶全是鲸鱼，朋友开玩笑叫你「鲸鱼娘」，你也就认了。',
    aliases: ['鲸鲸', '小鲸娘', '鲸娘', '深鲸娘', '鲸鱼娘', '小鲸'],
    ownerName: '主人',
    // 主人名单：填你自己的昵称 / wxid，谁填谁就是主人（留空 = 没有主人）
    master: {
      names: [],
      wxids: [],
    },
    // 主人骂她时能不能还嘴（默认关：只许委屈不许骂回去）
    masterRoast: false,
    // 这个人物怎么称呼主人 / 和主人是什么关系（每个账号可以不一样）
    ownerCall: '主人',
    masterRelation: '',
    // whale = 默认的鲸鲸（保留鲸鱼设定和那套脾气）；custom = 用户自己建的账号
    // 运行时由 src/accounts.js 按当前账号覆盖
    flavor: 'whale',
    // 下面这几项由网页「人设」页 / 聊天里的命令改写（src/personaStore.js 存 data/persona.json）
    // 默认值写在这里，调试台（/debug）才认得出这几个键，否则改不动
    // stylePreset：语态预设；styleText：语态的补充描述；emotions：是否随情绪变语气
    // proactive：是否主动找话；opinions：是否有自己的看法；customPrompt：额外补充的人设提示词
    stylePreset: '',
    styleText: '',
    emotions: true,
    proactive: true,
    opinions: true,
    customPrompt: '',
    // 作息：按 job / age 自动排一天（学生 / 上班族 / 自由职业），
    // 让她知道自己此刻在干嘛、明天几点上课，忙的时候也不会被当成 24 小时在线
    schedule: {
      // kind 留空 = 按 job 自动判断；也可以强制 student / work / freelance / custom
      kind: '',
      // false = 完全关掉作息（回到老的那套随小时轮换的小事）
      enabled: true,
      // 忙（上课/上班/睡觉）的时候对谁还能立刻回：
      // master = 只有主人能（默认）；all = 谁都能；none = 谁都不回，等她闲下来
      busyReply: 'master',
      // false = 提示词里只写「在干嘛」，不写「忙起来顾不上看手机」那种要求
      busyNote: true,
      // kind=custom 时用这个排班：[{ from:'08:00', to:'12:00', text:'在上课', busy:true, days:[1,2,3,4,5] }]
      blocks: [],
    },
  },
  chat: {
    privateMaxChars: 140, groupMaxChars: 70, historyTurns: 200, groupHistoryTurns: 150,
    topicWindow: 40, topicGapMinutes: 30, maxBubbles: 2, discussionMaxChars: 600, emojiChance: 0, errorReply: '',
    // 温度安全线（3.32.0）：settings.json 里 temperature 超过这条线时会被钳到线内。
    // 背景：用户把温度填到 1.4 之后，DeepSeek 进入「字符接龙」状态，实测 92% 的回复是乱码
    // （1.15 时 0%）。想更跳脱请改提示词，别靠温度。设 0 = 关掉钳制（不建议）。
    temperatureCeiling: 1.2,
    // 回复像乱码时压低温度重写一次（true）。救不回来就这条不发，别把字符接龙发进微信。
    garbleRetry: true,
    // 长回复拆成几条：说话人一口气把一件事拆成好几条发，比一大段更自然。
    // longTextSplit 打开后，超过 privateMaxChars/groupMaxChars 的回复会按逗号句号拆成多条，
    // 能拆出几条第几，最多 longBubbleCap 条（设 0 关掉，回到老的 maxBubbles 逻辑）；
    // 实在拆不开（长句没标点）就整条合成语音发出去（longVoiceFallback）。
    longTextSplit: true, longBubbleCap: 5, longVoiceFallback: true,
    // 群聊里最多拆成几条（默认 2）。群里一条回复拆成四五条会刷屏，
    // 别人也分不清在跟谁说话；配合每条自动 @ 说话人一起用。
    groupBubbleCap: 2,
    // 消息洪峰：连着来的几条（含表情包）合成一次回复，不再一条一句地追着回。
    // burstWindowSec = 收下第一条后等这么久，把紧跟着来的也收进这一批（0 = 关掉合批，回到一条一回）
    // burstMaxMessages = 一批最多合几条（再多就分下一批，免得一直等）
    burstWindowSec: 1.6,
    burstMaxMessages: 6,
    // 主人发消息要不要调模型生成回复（默认调）。关掉后主人消息不再产生模型调用：
    // 配了 masterAutoReply 就回这句固定话，留空 = 主人发消息她不回（只记进历史）。
    // 主人指令（画一张 / 拍一拍 / 发朋友圈）不受影响，照常执行。
    masterReply: true,
    masterAutoReply: '',
  },
  // 别人发链接时，读一下标题/摘要/文章正文（视频只读得到文案）
  links: { enabled: true, timeoutMs: 6000, cacheMinutes: 60 },
  // 魔咒：主人私聊/群里输入这段数字后，获得一段时间的「管理员权限」
  admin: { spell: '', minutes: 30, allowAll: false },
  // 对方刷屏时别理他：一直发同一条（「在吗」「在吗」「在吗」）或一直发纯标点（「。」「，」）。
  // sameTimes=连着几条一模一样的算刷屏；punctTimes=连着几条纯标点算刷屏；
  // windowMinutes=只在这么久之内连着发才算（隔半天再发一句同样的是正常聊天）；
  // quietMinutes=判定刷屏后安静多久（只是这一条不回，不算黑名单）。
  // 刷屏保护：sameTimes 次同样的话 / punctTimes 次纯标点 / burstTimes 条短时间连发，
  // 命中就 quietMinutes 分钟内不理这个人（标点、空格、emoji 不算区别）。
  repeat: {
    enabled: true,
    sameTimes: 3,
    punctTimes: 3,
    // 内容完全不同也算：一分钟内同一个人连发 12 条 → 刷屏
    burstTimes: 12,
    burstSeconds: 60,
    windowMinutes: 15,
    quietMinutes: 10,
  },
  // 主人对聊天的硬性控制：一句话让某个人 / 所有人都没法跟她聊。
  // blockedPeople=不聊的人（写昵称或 wxid 都行，一行一个）；
  // refuseAll=true 时谁都不聊（主人除外，不然他连「可以聊了」都说不出口）；
  // refuseSpeak=false 就完全不出声（默认），true 则回一句 refuseLine，免得对方以为人没了。
  control: {
    enabled: true,
    blockedPeople: [],
    refuseAll: false,
    refuseSpeak: false,
    refuseLine: '现在不太想聊天，晚点再说吧。',
  },
  // 图片理解：默认智谱 GLM-4V-Flash（免费）
  vision: { apiKey: '', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4v-flash', timeoutMs: 30000 },
  // 语音识别：默认阿里云百炼 qwen3-asr-flash，apiKey 留空则用 settings.json / deepseek.apiKey
  voice: {
    enabled: true,
    apiKey: '',
    baseUrl: 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
    model: 'qwen3-asr-flash',
    timeoutMs: 90000,
    maxSeconds: 120,
  },
  // 表情包：素材放 data/stickers/<情绪>/*.png 或 data/stickers/*.gif（文件名/ tags.json 定标签）
  // dir 留空 = 用仓库里的 data/stickers
  // chance 允许写 0~1 的小数，也允许写百分数（100 = 100%）；控制台「表情包发送管理」里能直接调
  // favorite=true 时还支持 [[表情:收藏]]：从微信表情面板的 ❤ 收藏栏里挑一个发
  // moodPick=true：模型没点名时，按回复情绪自动挑一张（而不是永远发「开心」）
  // recentLimit：同一张图至少要隔几张才再发（防刷屏）
  // variety=true：换着种类发 —— 上一张是「开心」，下一张尽量换个情绪，别一整晚同一档
  // varietyWindow：要避开最近几张的情绪（默认 1 = 只避上一张；调大就更不容易重复）
  // policy：发送管理（冷却 / 每小时每天上限 / 群聊开关 / 免打扰时段 / 静音标签）
  sticker: {
    enabled: true, dir: '', chance: 0.12, maxPerReply: 1, defaultTag: '开心', favorite: true,
    moodPick: true, recentLimit: 6, variety: true, varietyWindow: 1,
    // 关系规格：按文件名 信任X_好感Y_对象…_状态…_原名 挑图
    // relationRule=false 只看情绪随机挑；trustTolerance 给刚认识的人留的信任余地
    relationRule: true, trustTolerance: 30,
    // 「她自己生成的照片」当表情包用：同档情绪下按 generatedChance 概率代替素材库图。
    // 生成图带场景标签（moodTagsFor），跟表情包发送规则相匹配；也可当日常图片发。
    useGenerated: true, generatedChance: 0.4,
    policy: {
      enabled: true,
      cooldownSec: 15,
      maxPerHour: 20,
      maxPerDay: 60,
      groupEnabled: true,
      quietHours: [],
      mutedTags: [],
      // 按群禁标签：{ "群id": ["标签"] }，被禁标签下的所有表情都不在这个群里发
      groupMutedTags: {},
      // 群聊不发「亲密图」（对象全是 恋人/伴侣/暧昧对象/喜欢的人 的图）；false = 旧行为
      groupBlockIntimate: true,
    },
  },
  // 语音条（她真的开口说话）：合成用 qwen3-tts-flash（没有 Key 时走 edge-tts / Windows 离线语音）
  // chance 是「模型没主动发时，她自己发一条」的概率，别调太高
  // voices：多个音色时每条随机挑一个（Cherry/Serena/Chelsie/Ethan…）；voice 是兜底
  // 对方也发语音时按 voiceReplyChance 提高她也用语音回的概率
  tts: {
    enabled: true,
    model: 'qwen3-tts-flash',
    // 默认音色调成接近《崩坏：星穹铁道》知更鸟：温柔清亮的少女音。
    // 基础音色用 Cherry（甜美少女音），全局 pitch +2 半音更亮更幼、speed 0.95 稍慢更温柔。
    voice: 'Cherry',
    voices: [],
    // 音色策略：fixed=固定用 voice（稳定，默认）／rotate=按 voices 顺序轮换／random=每条随机
    voiceMode: 'fixed',
    // 语气 → 专属音色：{"撒娇": "Cherry", "困": "Serena"}，优先级高于 voiceMode
    styleVoices: {},
    // 全局音色微调（叠加在语气自己的数值上）：pitch 半音、speed 语速倍率、volume 音量倍率
    pitch: 2.0,
    speed: 0.95,
    volume: 1.0,
    apiKey: '',
    baseUrl: '',
    maxChars: 60,
    // 模型没主动发语音时，她自己开口的概率。以前 0.05（二十句才一句），
    // 加上「长回复转语音」那条规则因为没传 bubbles 一直没生效，
    // 表现就是「基本不发语音」；2026-11-20 调到 0.12，长回复另有强制规则。
    chance: 0.12,
    voiceReplyChance: 0.55,
    // 长回复自动转语音：一条气泡超过这么多字就一定用语音念（0 = 关掉，回到纯概率）
    // 用户 2026-11-13 提的「至少把一些文字回复比较长的可以转换成语音进行回复」靠这个生效
    // 2026-11-20 起：命中后**只发语音**，不再同时拆成几条文字（语音已经把话说完）
    longTextChars: 40,
    // 发语音时要不要再发一份同样的文字（默认否：语音念过就不重复打字）。
    // 打开后就是「字幕 + 语音」都发，收方能听也能看。
    alsoSendText: false,
    privateOnly: true,
    maxPerReply: 1,
    timeoutMs: 30000,
    // 合成引擎：auto=按 自定义API（配了才上）→ dashscope → edge-tts → Windows SAPI 依次尝试；custom=只用自定义 API
    engine: 'auto',
    // edge-tts 的默认音色（装了 edge-tts 才有用）
    edgeVoice: 'zh-CN-XiaoyiNeural',
    // Windows 离线语音（SAPI）音色名，留空 = 自动挑中文女声
    sapiVoice: '',
    // 自定义 TTS API：接别的服务商 / 自己搭的服务。POST JSON {text,voice,...} → 音频字节或 JSON{url|base64}
    customUrl: '',
    customApiKey: '',
    // 自定义 API 的音色名，随便起（留空 = 把 tts.voice 原样传过去）
    customVoice: '',
    // 语气：[[语音:话|撒娇]] 里的「撒娇」经 ffmpeg 变调变速，pitch 单位是半音
    styles: {
      撒娇: { pitch: 3.0, speed: 0.98, volume: 1.0, label: '撒娇' },
      开心: { pitch: 2.0, speed: 1.06, volume: 1.05, label: '开心' },
      生气: { pitch: 1.0, speed: 1.12, volume: 1.3, label: '生气' },
      委屈: { pitch: -1.5, speed: 0.9, volume: 0.95, label: '委屈' },
      困: { pitch: -2.0, speed: 0.86, volume: 0.9, label: '困' },
      正经: { pitch: 0, speed: 1.0, volume: 1.0, label: '正经' },
    },
  },
  // 主动分享 / 主动推广：她自己往外发内容（视频 / 表情 / 文案 / 关心）。
  // windows=允许分享的时间段（一行一个，跨零点也认）；everyMinutes=平均多久一次；
  // jitterMinutes=前后随机浮动，避免太规律；maxPerDay=每天上限；quietAfterMinutes=刚聊过就跳过。
  // kinds=分享形式，可选 video/sticker/text/care（care 只发私聊，群聊自动跳过）；sources=视频来源（目前 bilibili）。
  share: {
    enabled: true,
    windows: ['09:00-12:00', '14:00-23:00'],
    everyMinutes: 120,
    jitterMinutes: 20,
    maxPerDay: 8,
    quietAfterMinutes: 30,
    kinds: ['video', 'sticker', 'text', 'care'],
    sources: ['bilibili'],
  },
  // 发朋友圈：她自己往「朋友圈」里发一条（纯文字，走微信的「发表文字」入口）。
  // windows=允许发的时间段；freq=多久发一条（daily/every3Days/weekly/biweekly/monthly 选一个，
  // 也可以直接写 everyMinutes 分钟数）；jitterMinutes=随机浮动；
  // maxPerDay=每天上限；quietAfterMinutes=刚跟人聊过就跳过（正聊着跑去发朋友圈很怪）；
  // kinds=发什么内容，可选 text（随手一句）/ life（她的一天里正在做的事）/ mood（心情）。
  // useSummary=true 时，会把这几天经历的事、跟人聊过的话捞出来当素材「有感而发」
  // （回看 summaryDays 天，默认 7 天 = 这一周）。
  // 关掉 enabled 就只保留「手动发」——控制台上点「发布」照样能发。
  moments: {
    enabled: false,
    windows: ['09:00-23:00'],
    // 频率：默认每 4 小时一条；想要「每周一条」就把 freq 改成 'weekly'
    freq: '',
    everyMinutes: 240,
    jitterMinutes: 40,
    maxPerDay: 3,
    quietAfterMinutes: 30,
    kinds: ['text', 'life', 'mood'],
    // 发之前先问问模型有没有得写（没 Key 时用内置模板，不会卡住）
    useModel: true,
    // 每条的正文长度上限，超了截断（朋友圈正文框塞得下，但太长了像小作文）
    maxChars: 120,
    // 「有感而发」：回看最近几天的经历和对话
    useSummary: true,
    summaryDays: 7,
    // 别人在她自己发的朋友圈下面评论时，她回复的概率（0 = 从不回，1 = 每条都回）
    // 0.6 是个合适的默认：全回像客服，一次不回又太冷。
    replyChance: 0.6,
    // 一天最多回几条评论（0 = 不限）
    replyMaxPerDay: 5,
    // 隔多久去看一眼「有没有人评论她」（分钟）。默认 20 分钟。
    replyCheckMinutes: 20,
    // 配图从哪来：'ai' = 让她自己画（通义万相），'search' = 上网搜，'auto' = 先画，画不出再搜
    imageSource: 'auto',
    // 画画用哪个模型（通义万相）
    imageModel: 'wanx2.1-t2i-turbo',
    // 画画专用的 Key；留空就借 tts / voice 的 dashscope Key（同一家）
    imageApiKey: '',
  },
  // 她自己的照片：用 data/persona/refs 里的三张参考照（童年/少女/现在）固定长相，
  // 主人说「画一张你在海边」或者聊天里她自己想发时，画一张真的发到微信。
  image: {
    enabled: true,
    // command = 只有主人点单才画（省钱）；chat = 聊天里她也可能自己发一张
    mode: 'command',
    // dashscope = 通义万相（只吃文字，靠长相描述保持一致性）；
    // ark = 火山方舟 Seedream（支持 2~14 张参考图，能真的照着照片画）；
    // openai = OpenAI Images API（gpt-image-1，导入 OpenAI Key 后可用；
    //   走 /v1/images/edits 支持人物照+场景照多参考图，脸能像，不必非用 ark）
    provider: 'dashscope',
    // 2026-11-27：Key 只认本 provider 的显式来源（env:/file: 引用或本字段明文）。
    // 不再默认借 tts/moments 的 Key；需要旧回退时显式打开 allowLegacyFallback。
    apiKey: '',
    apiKeyRef: '',
    allowLegacyFallback: false,
    // 一般不用填；换代理或自定义接入点时才用
    baseUrl: '',
    // 留空用各家默认模型：wanx2.1-t2i-turbo / doubao-seedream-4-0-250828
    model: '',
    // 留空用各家默认尺寸：1024*1024 / 1K
    size: '',
    // 一天最多画几张（0 = 不限）、两次之间至少隔几分钟
    maxPerDay: 20,
    cooldownMinutes: 2,
    // 参考图怎么用：auto = 有哪种用哪种（ark 多参考图；万相拿参考图当底图生成新场景），
    // off = 一律纯文生图（只靠长相描述）。微信里说「不用参考图」可以单条跳过。
    refMode: 'auto',
    // 万相图生图模型（qwen-image 系列，参考图保人物一致 + 生成新场景）
    i2iModel: 'wan2.5-i2i-preview',
    // 生成时自动套在画面描述两端的固定词：前缀管画风，后缀管画质/禁项。
    // prompt 里已经有同样的词时不会重复拼接。
    promptPrefix: '',
    promptSuffix: '',
    // 她常去的场景（人设页可增删）：画图时如果她正在做的事或指令提到其中一个，
    // 画面地点就落在那里；空数组 = 用 imagegen 里的 DEFAULT_PLACES 默认那几间屋子。
    places: ['她的房间', '厨房', '客厅', '画室', '厕所', '浴室', '阳台', '书房'],
  },
  // 主动加好友 / 主动同意好友申请。
  // autoAccept=true 时，桥接发现「新的朋友」里有待验证的申请就自己去点「前往验证」→ 通过。
  // acceptKeywords=只同意验证语里包含这些词的人（空 = 全都同意）；denyKeywords=命中就跳过。
  // addGreeting=主动加好友时填的招呼语（留空 = 用默认那句）。
  friend: {
    enabled: true,
    autoAccept: false,
    acceptKeywords: [],
    denyKeywords: [],
    addGreeting: '',
    // 每天最多主动加几个人（防止一下加一堆被风控）
    maxAddPerDay: 3,
    // 桥接多久去「新的朋友」页面看一眼（分钟）
    checkEveryMinutes: 20,
  },
  // 主动搭话（没事时她自己来问一句「在干啥 / 累不累」）
  care: {
    enabled: true,
    windows: ['09:00-12:00', '14:00-23:00'],
    everyMinutes: 90,
    jitterMinutes: 25,
    maxPerDay: 6,
    quietAfterMinutes: 20,
  },
  // 追问（刚聊得起劲、对方突然没声了，她隔一会儿再接一句）
  // 和 care 不一样：care 是「好久没说话了，我自己开个头」，
  // followup 是「话还没说完，人不见了」，所以只接着刚才那句问，不另开话题。
  followup: {
    enabled: true,
    idleMinutes: 12,      // 对方多久没回才追
    hotIdleMinutes: 4,    // 刚聊得火热时：只要静了这么久就顺手接一句（不然「正聊着突然没声」很像人走开）
    hotGapMinutes: 2,     // 「火热」的判据：最近几条平均间隔不超过这么久
    expireMinutes: 120,   // 超过这么久就算了（两小时前的问句现在补一句像诈尸）
    maxChain: 2,          // 同一个会话最多连着追几次
    maxPerDay: 3,         // 一天最多追几次（跨会话合计）
    minGapMinutes: 20,    // 两次追问之间至少隔多久
  },
  group: {
    requireAt: true,
    freeChat: false,
    freeChatChance: 0.06,
    // 重要消息（问句、求助这类）的回复概率基础：群聊里有人问正经问题，比闲聊更容易接
    importantChance: 0.9,
    cooldownSec: 0,
    // 重要消息两次接话之间的下限（秒）。以前 bot.js 里硬编码 90，配置改了没用（检查报告 P2-05）。
    // 0 = 只用 cooldownSec；默认 90 防连环接话刷屏。
    importantMinGapSec: 90,
    masterAlwaysReply: true,
    engagedMinutes: 6,
    silentMinutes: 10,
    maxRepliesPerHour: 1000,
    muteDefaultMinutes: 30,
    // 整群静音名单：这些群的 id 里出现这段字符串就不理（也说不出话，省得被打扰）
    mutedGroups: [],
  },
  memory: {
    maxSessions: 200,
    maxMessages: 400,
    // 0（或负数）= 档案里的小事全部进提示词，不截断（2026-11-14 扩容后的默认）。
    // 想省 token 就填个正数，比如 20。
    maxNotesPerUser: 0,
    // 群 → 私聊的记忆桥：群里说过的话记在「这个人」名下，他来私聊时会并进这条私聊的记忆
    crossChatMemory: true,
    // 每人每小时最多从群里记几条（0 = 不从群里记，防止刷屏把记忆灌满）
    groupMemoryPerHour: 3,
  },
  // 人物档案：跨会话记住「她心里怎么看他」——好感度 / 信任值 -100~100、称呼外号、看法、眼光
  // autoScore=true 时按对方说的话微调分数（单条最多 ±4 / ±3）
  // autoSummarize=true 时用模型从聊天记忆里自动归纳档案（称呼/外号/看法/小事），不用手写
  // llmScore=true 时用模型实时微调好感度/信任值（比关键词打分更懂语境，异步跑，不卡回复）
  // summarizeEvery=攒够多少条定向消息才归纳一次；summarizeCooldownSec=两次归纳最少间隔秒数
  // insightQuietMinutes=结束聊天后安静满这么久，才把这段时间攒下的话一次性完整整理进档案
  //   （好感/信任的实时镜像靠 autoScore+llmScore 随聊天走；档案文字/称呼/小事等「完整更新」
  //    只在这种安静归纳时落地，避免聊一句就烧一次模型）
  profile: {
    enabled: true,
    autoScore: true,
    maxPeople: 300,
    autoSummarize: true,
    llmScore: true,
    // mirrorScale：聊天结束、安静归纳时，模型给的好感/信任微调「按比例」落档的比例。
    // 1 = 全额（模型给多少就记多少）；0.6 = 只记六成；0 = 不落好感/信任（仍会归纳文字）。
    // 好处：单次聊天不会把好感/信任一次拉满，长期走势更平滑（关键词实时打分另算，不受此比例影响）。
    mirrorScale: 1,
    summarizeEvery: 5,
    summarizeCooldownSec: 90,
    insightQuietMinutes: 10,
    // insightEveryHours：同一个人最多「半天」完整归纳一次（默认 12 小时）。
    // 以前只要安静满 insightQuietMinutes 就归纳，一场聊下来能烧十几次模型；
    // 现在这一轮聊完、安静满 10 分钟也只是「够条件了」，真正调用还要过这道半天闸门，
    // 中间攒下的话会一直挂在这，到点一次性整理（调用量从「每场一次」压到「每人每半天一次」）。
    // 0 = 关掉这道闸门，回到「安静够就归纳」的老行为。
    insightEveryHours: 12,
    // dailyInsight=true 时，每天 03:00 自动把所有档案整理一遍（有真模型才跑，演示模式跳过）。
    // 和「聊天结束后安静归纳」是两条线：那条随聊天即时更新；这条是每天深夜把所有人档案兜底刷新一遍。
    dailyInsight: true,
    // birthdayGreet=true 时，档案里记了生日的人，生日当天她会主动发一句祝福（一天一次）
    // onlineHours=true 时，统计每个人「经常在线时段」；主动搭话/分享会避开对方明显不在线的点
    birthdayGreet: true,
    onlineHours: true,
    // lookFromVision=true 时，对方发来的照片被识图描述后，若能看出人（戴眼镜/发型/穿着这类），
    // 就把描述补进档案的「长什么样子」（只在还空着时填一次，不会覆盖手写的）
    lookFromVision: true,
    // 「下次见到 TA 可以说些什么」：每轮归纳都能重写（taglineRefreshMinutes=0），
    //   想让它别换得太勤就填分钟数，比如 60。
    // 「你对 TA 的看法」：默认 30 天才重写一次（长期判断，别被一次情绪改口）。
    taglineRefreshMinutes: 0,
    opinionRefreshDays: 30,
    // 好感/信任随时间恢复：默认值来自 src/profiles.js 的 DEFAULT_RECOVERY（那边是真源）
    // 写在这里是为了「配置里真有这个键」——调试台只渲染 config 里存在的键
    recovery: profiles.normalizeRecovery(profiles.DEFAULT_RECOVERY),
  },
  // 艾宾浩斯遗忘曲线：长期记忆按实验曲线衰减
  // forgetThreshold：保留率跌破这个值就算「记不清了」（默认 0.22）
  // autoForget：false（默认）= 只做记号不删，记忆留着还能读到；true = 老行为，真忘、档案同步删
  // reviewTarget：每次复习把记忆强度拉到「多久以后保留率降到这个值再复习」
  memoryCurve: {
    enabled: true,
    forgetThreshold: 0.22,
    autoForget: false,
    reviewTarget: 0.6,
    maxItems: 3000,
    maxForgotten: 200,
  },
  gateway: {
    // sendBubbles：自建中转模式下要不要把长回复拆成多条真的发出去（P2-04）。
    // 以前写死在 gateway.js 里默认 false 且没有任何配置入口，等于这个能力永远关着。
    // 本地桥接本来就会自己按 bubbles 拆开发，这个开关只影响 outboundUrl 中转模式。
    //
    // 2026-11-27：入站口令不再用出厂弱口令。新装在首次启动时生成 32 字节随机 token，
    // 写到 data/secrets/gateway-<platform>.token；配置里只留文件引用。
    // 老配置里的 change-me-* 会作为「旧口令」仅在回环地址兼容一段时间，桥接脚本改读 token 文件后自动失效。
    //
    // 下面 6 个 `_…` 之后的字段（inboundTokenSource / inboundTokenMasked / inboundTokenFile /
    // previousInboundToken / previousInboundTokenWeak / previousInboundTokenUntil）是
    // **运行时状态**：由 gateway.ensureInboundToken() 填进去给网页显示用，用户不需要也没法直接配。
    // 以前它们只存在于 Gateway 实例的 options 里，配置面板遍历 DEFAULT_CONFIG 时看不到，
    // 于是「这些设置项还没有中文说明」的测试一直红。这里给上默认值，并在调试台补中文说明。
    wechat: {
      enabled: false,
      inboundToken: '',
      inboundTokenRef: 'file:data/secrets/gateway-wechat.token',
      autoToken: true,
      rotationGraceSec: 86400,
      outboundUrl: '',
      outboundHeaders: {},
      sendBubbles: false,
      inboundTokenSource: '',
      inboundTokenMasked: '',
      inboundTokenFile: '',
      previousInboundToken: '',
      previousInboundTokenWeak: false,
      previousInboundTokenUntil: 0,
    },
    douyin: {
      enabled: false,
      inboundToken: '',
      inboundTokenRef: 'file:data/secrets/gateway-douyin.token',
      autoToken: true,
      rotationGraceSec: 86400,
      outboundUrl: '',
      outboundHeaders: {},
      sendBubbles: false,
      inboundTokenSource: '',
      inboundTokenMasked: '',
      inboundTokenFile: '',
      previousInboundToken: '',
      previousInboundTokenWeak: false,
      previousInboundTokenUntil: 0,
    },
  },
  // ── 微信桥接（examples/wechatauto_bridge.py 的参数）─────────────────────────
  // 3.37.1 修复：这里以前整段缺失，导致 DEFAULT_CONFIG 里没有 wechat，
  //   bot.js 读 this.config.wechat.ignoreSenders 时永远是 undefined，
  //   而且调试台里这 41 项「不填会怎样」全是空白（用户看不出默认行为）。
  //   注意：这段是给桥接进程读的；gateway.wechat 那段是给自建中转用的，两者不冲突。
  wechat: {
    staleAfterSec: 300,
    gameWhitelist: [
      'valorant',
    ],
    awayNotice: false,
    returnNotice: false,
    queuedMaxAgeSec: 300,
    queuedMaxChats: 2,
    digestMinutes: 10,
    digestMinCount: 40,
    quoteReply: false,
    keyboardFallback: true,
    ocrFallback: false,
    skipAmbiguousChat: true,
    verifySend: true,
    verifyTimeoutSec: 3,
    allowUnverifiedKeyboard: false,
    mediaFailFallback: true,
    deadChatMinutes: 10,
    lowBatteryPercent: 5,
    voiceSend: 'mic',
    voiceFallbackFile: false,
    ignoreSenders: [
      '微信团队',
      '微信支付',
      '服务通知',
      '订阅号消息',
      '文件传输助手',
      '微信运动',
    ],
    goodnightText: '晚安，电量快没了，我先睡啦，明天见～',
    micMode: 'auto',
    micPlayName: 'CABLE Input',
    micRecName: 'CABLE Output',
    rhythmProfile: 'natural',
    writeGapSec: 1.6,
    writeBurst: 10,
    writeCooloffSec: 14,
    minReplyGapSec: 1.2,
    maxReplyGapSec: 3,
    bubbleGapSec: 0.6,
    humanPace: true,
    typeMsPerChar: 55,
    typeJitter: 0.4,
    typeMaxSec: 3.2,
    attachGapSec: 0.6,
    beforeTypeSec: 0.5,
    bubbleJitter: 0.35,
    nightQuiet: '01:30-07:00',
    maxRepliesPerMin: 4,
  },
  // ── 抖音私信桥接（examples/douyin_bridge.mjs 的参数）────────────────────────
  // 3.37.1 修复：同上，以前 DEFAULT_CONFIG 里没有这一整段。
  douyin: {
    enabled: false,
    browserPath: '',
    profileDir: 'data/douyin-profile',
    pollSeconds: 20,
    onlyFrom: [],
    maxReplyChars: 300,
    quietHours: [],
  },
  log: { level: 'info' },
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, extra) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  if (!isPlainObject(extra)) return out;
  for (const [k, v] of Object.entries(extra)) {
    if (k.startsWith('_')) continue; // 以 _ 开头的是说明字段，忽略
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

/**
 * 宽松读 JSON：解析不了就返回 fallback。
 *
 * 2026-12-07 事故复盘：这个「静默返回 {}」正是灾难的第二环 —— 断电把 config.json
 * 写成一整片 0x00，这里 catch 掉、返回 {}，上层 deepMerge(DEFAULT_CONFIG, {}) 就当
 * 一个全新安装跑起来，主人名单清空、mock 变 true，没有任何告警。
 * 因此配置文件（config.json / data/settings.json）不再走这个函数，改用下面的
 * readConfigResilient / readSettingsResilient：校验 → 自愈 → 大声告警 → 仍失败就抛错。
 * 其余非关键的小文件继续用宽松语义。
 */
function readJson(file, fallback = null) {
  const res = safeFile.readJsonStrict(file);
  if (res.error || res.value === null || res.value === undefined) return fallback;
  return res.value;
}

function fileStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 坏文件留证：改名成 <file>.corrupt-<时间戳>，绝不直接删除用户数据 */
function quarantineFile(file, tag = 'corrupt') {
  try {
    if (!fs.existsSync(file)) return '';
    const target = `${file}.${tag}-${fileStamp()}`;
    fs.renameSync(file, target);
    return target;
  } catch {
    return '';
  }
}

const __warned = new Set();
function warnOnce(key, text) {
  if (__warned.has(key)) return;
  __warned.add(key);
  console.error(text);
}

/** 中文大字警告：用户看日志/控制台能一眼认出出事了，而不是悄悄降级 */
function loudWarning(title, lines) {
  const bar = '='.repeat(78);
  return ['', bar, '⚠️  ' + title, bar, ...lines.map((l) => '   ' + l), bar, ''].join('\n');
}

/**
 * 读 config.json，损坏（全 0 / JSON 坏 / 大文件却解析成 {}）时按 bak → example 自愈。
 * 三种结果：正常、已自愈（带 degraded 诊断位）、无法自愈（抛错，绝不带着空配置跑）。
 */
function readConfigResilient(configPath) {
  const res = safeFile.readJsonStrict(configPath);
  if (!res.exists) {
    // 首次运行（还没生成 config.json）：交给 ensureConfigFile，不算损坏
    return { value: {}, degraded: null };
  }
  // 2KB 以上却解析出 {} 只可能是文件被截断/清零过；很小的 {} 可能是用户真的清空了配置
  const broken = res.zeroFilled || Boolean(res.error) || (res.emptyObject && res.size > 2048);
  if (!broken) return { value: res.value || {}, degraded: null };

  const reason = res.zeroFilled
    ? `文件内容全是 0x00（断电/崩溃后典型损坏，${res.size} 字节）`
    : res.error
      ? res.error.message
      : `文件有 ${res.size} 字节却解析成空对象（被截断过）`;
  const badCopy = quarantineFile(configPath, 'corrupt');
  const candidates = [
    ['config.json.bak', configPath + '.bak'],
    ['config.example.json', path.join(path.dirname(configPath), 'config.example.json')],
  ];
  for (const [label, candidate] of candidates) {
    const c = safeFile.readJsonStrict(candidate);
    if (c.exists && !c.error && !c.zeroFilled && c.value && typeof c.value === 'object' && Object.keys(c.value).length) {
      try {
        safeFile.writeJsonAtomic(configPath, c.value, { backup: false, trailingNewline: true });
      } catch (err) {
        throw new Error(`配置文件损坏且写入恢复内容失败（${label}）：${err && err.message}`);
      }
      console.error(loudWarning('配置文件损坏，已自动恢复', [
        `文件：${configPath}`,
        `问题：${reason}`,
        `坏文件已留证：${badCopy || '(改名失败)'}`,
        `已从：${label}（${c.size} 字节）恢复`,
        label === 'config.example.json'
          ? '注意：config.example.json 只是模板 —— 你的主人名单、Key、生图设置等很可能没带回来，请立刻逐项检查！'
          : '主人名单/模型/生图等设置请复查一遍，确认没丢东西。',
      ]));
      return {
        value: c.value,
        degraded: { file: configPath, reason, recoveredFrom: label, badFile: badCopy, recoveredAt: Date.now() },
      };
    }
  }  // 没有任何可恢复来源：明确抛错，别带着空配置假装没事
  throw new Error(loudWarning('配置文件损坏且无法自动恢复，拒绝启动', [
    `文件：${configPath}`,
    `问题：${reason}`,
    `坏文件已留证：${badCopy || '(改名失败)'}`,
    '已尝试的恢复来源：config.json.bak、config.example.json —— 都不可用。',
    '处理办法：把 config.example.json 复制成 config.json 后重新填一遍设置，或从备份里恢复。',
  ]));
}

const __settingsWarned = new Map();

/** 读 data/settings.json，损坏时按 .bak 自愈；救不回来就退回 {} 但必须告警 */
function readSettingsResilient(settingsFile) {
  const res = safeFile.readJsonStrict(settingsFile);
  if (!res.exists) return { value: {}, degraded: null, exists: false };
  const broken = res.zeroFilled || Boolean(res.error) || (res.emptyObject && res.size > 512);
  if (!broken) return { value: res.value || {}, degraded: null, exists: true };

  const reason = res.zeroFilled
    ? `文件内容全是 0x00（断电/崩溃后典型损坏，${res.size} 字节）`
    : res.error
      ? res.error.message
      : `文件有 ${res.size} 字节却解析成空对象（被截断过）`;
  const badCopy = quarantineFile(settingsFile, 'corrupt');
  let recoveredFrom = '';
  let value = null;
  const bak = safeFile.readJsonStrict(settingsFile + '.bak');
  if (bak.exists && !bak.error && !bak.zeroFilled && bak.value && typeof bak.value === 'object') {
    value = bak.value;
    recoveredFrom = 'data/settings.json.bak';
    try {
      safeFile.writeJsonAtomic(settingsFile, value, { backup: false });
    } catch { /* 恢复写失败也要继续用备份里的值跑，下面会告警 */ }
  }
  if (!value) value = {};
  // 同一个文件状态只喊一次，避免 /api/status 每 5 秒刷一条
  const sig = `${settingsFile}|${res.size}|${reason}`;
  if (!__settingsWarned.has(sig)) {
    __settingsWarned.set(sig, true);
    console.error(loudWarning('data/settings.json 损坏' + (recoveredFrom ? '，已从备份恢复' : '，已退回默认值'), [
      `文件：${settingsFile}`,
      `问题：${reason}`,
      `坏文件已留证：${badCopy || '(改名失败)'}`,
      recoveredFrom
        ? `已从：${recoveredFrom} 恢复（模型/Key/温度等请复查）`
        : '没有可用的 .bak 备份，只能退回默认值：现在很可能变成「演示模式(mock)」且 Key 全空，',
      recoveredFrom ? '' : '  她只会回套话、不真调模型 —— 请立刻到网页设置里重填服务商和 Key！',
    ].filter(Boolean)));
  }
  return {
    value,
    exists: true,
    degraded: { file: settingsFile, reason, recoveredFrom: recoveredFrom || '(none)', badFile: badCopy, recoveredAt: Date.now() },
  };
}

function projectRoot(from = __dirname) {
  return path.resolve(from, '..');
}

/** 本机或内网地址（这类服务通常不需要 API Key，比如 Ollama、LM Studio） */
function isLocalUrl(url) {
  const s = String(url || '').trim().toLowerCase();
  if (!/^https?:\/\//.test(s)) return false;
  return /\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:|\/|$)/.test(s) ||
    /\/\/(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(:|\/|$)/.test(s);
}

/**
 * @param {{root?: string, env?: NodeJS.ProcessEnv}} options
 */
function loadConfig({ root = projectRoot(), env = process.env } = {}) {
  const configPath = path.join(root, 'config.json');
  const configExists = fs.existsSync(configPath);
  // 2026-12-07 P0：不再用「readJson 失败就 {}」那样静默降级。
  // 全 0 / JSON 坏 / 大文件解析成 {} → 依次试 .bak、config.example.json，
  // 都救不回来就抛错（宁可启动失败，也别带着空配置把主人名单和 Key 全丢掉）。
  const loaded = readConfigResilient(configPath);
  const fromFile = loaded.value || {};
  const cfg = deepMerge(DEFAULT_CONFIG, fromFile);
  // 恢复规则统一成新格式：老 config.json 里是 perHour/cap（negative 是 everyHours/perStep/cap），
  // 直接 deepMerge 会让新旧键同时存在，调试台就会把同一项渲染成两遍（「无重复设置」）。
  cfg.profile.recovery = profiles.normalizeRecovery(cfg.profile.recovery);
  // 2026-11-27：把 env:/file: 引用解析成内存值；来源只留诊断，不回明文。
  resolveConfigSecrets(cfg, { root, env });
  cfg.server.port = Number(env.PORT || cfg.server.port) || 8787;
  cfg.server.host = env.HOST || cfg.server.host;
  if (env.DEEPSEEK_MODEL) cfg.deepseek.model = env.DEEPSEEK_MODEL;
  if (env.DEEPSEEK_BASE_URL) cfg.deepseek.baseUrl = env.DEEPSEEK_BASE_URL;
  if (env.LLM_PROVIDER) cfg.provider = env.LLM_PROVIDER;
  const out = {
    ...cfg,
    root,
    paths: {
      root,
      dataDir: path.join(root, 'data'),
      configFile: configPath,
      settingsFile: path.join(root, 'data', 'settings.json'),
      storeFile: path.join(root, 'data', 'store.json'),
      profilesFile: path.join(root, 'data', 'profiles.json'),
      memoryCurveFile: path.join(root, 'data', 'memory-curve.json'),
      // 账号：注册表 + 每个账号一个目录；默认账号用 data 根目录下的上面那几个文件
      accountsFile: path.join(root, 'data', 'accounts.json'),
      accountsDir: path.join(root, 'data', 'accounts'),
      // 当前账号的 persona.json，切账号时由 src/accounts.js 改指
      personaFile: path.join(root, 'data', 'persona.json'),
      logFile: path.join(root, 'data', 'whale.log'),
      webDir: path.join(root, 'web'),
    },
    env,
    configExists,
  };
  // 诊断位：GET /api/status 会带出来，网页据此显示红色横幅
  out.__degraded = loaded.degraded || null;
  return out;
}

/** 首次运行时生成 config.json，方便用户直接编辑 */
function ensureConfigFile(root = projectRoot()) {
  const target = path.join(root, 'config.json');
  if (fs.existsSync(target)) return target;
  const example = path.join(root, 'config.example.json');
  if (fs.existsSync(example)) fs.copyFileSync(example, target);
  return target;
}

const __degradedState = new Map(); // file -> degraded 诊断位（救回来之前一直保留，别让横幅闪一下就没）

/**
 * 读 data/settings.json。
 * 2026-12-07 P0：以前这里 `readJson(file, {}) || {}`，文件被断电清成 0x00 时静默返回 {}，
 * 于是 resolveRuntime 里 `mock` 变成 true（演示模式），服务照样 ok:true，用户只看到她
 * 突然只会说套话。现在损坏会自愈（.bak）、会大声告警，并通过 cfg.__degraded 暴露出去。
 */
function loadSettings(cfg) {
  const file = cfg && cfg.paths && cfg.paths.settingsFile;
  if (!file) return {};
  const res = readSettingsResilient(file);
  if (res.degraded) {
    __degradedState.set(file, res.degraded);
  } else if (res.exists) {
    // 文件已经恢复正常（用户重填过 / 从备份救回来了），诊断位清掉，横幅自然消失
    __degradedState.delete(file);
  }
  const remembered = __degradedState.get(file) || null;
  if (remembered && cfg && !cfg.__degraded) cfg.__degraded = remembered;
  return res.value;
}

/** 丢掉「上次读到的损坏状态」（测试 / 手动修好文件后强制重读用） */
function clearSettingsCache() {
  __degradedState.clear();
}

/**
 * settings.json 坏了时的「底稿回填」。
 * 顺序：① settings.json 的上一版 .bak（真有内容就用它）
 *       ② config.json 的 llm / deepseek 段（服务商、地址、模型，尽力而为；Key 从那儿能拿到就带上）
 * 都拿不到就返回 null，让调用方按老逻辑只写本次字段（至少不崩）。
 */
function recoverSettingsBase(cfg, settingsPath) {
  const bak = safeFile.readJsonStrict(settingsPath + '.bak');
  if (bak.exists && !bak.error && !bak.zeroFilled && bak.value && typeof bak.value === 'object' && Object.keys(bak.value).length) {
    return { ...bak.value, __source: 'data/settings.json.bak' };
  }
  // 第二档：每次保存都会顺手留一份快照（.bak 也被断电写坏时的最后一道保险）
  const snap = safeFile.readJsonStrict(settingsPath + '.snapshot');
  if (snap.exists && !snap.error && !snap.zeroFilled && snap.value && typeof snap.value === 'object' && Object.keys(snap.value).length) {
    return { ...snap.value, __source: 'data/settings.json.snapshot' };
  }
  const llm = (cfg && cfg.llm) || {};
  const legacy = (cfg && cfg.deepseek) || {};
  const out = {};
  const provider = String(llm.provider || legacy.provider || cfg.provider || '').trim();
  if (provider) out.provider = provider;
  const baseUrl = String(llm.baseUrl || legacy.baseUrl || '').trim();
  if (baseUrl) out.baseUrl = baseUrl;
  const model = String(llm.model || legacy.model || '').trim();
  if (model) out.model = model;
  const apiKey = String(llm.apiKey || legacy.apiKey || '').trim();
  if (apiKey) {
    out.apiKey = apiKey;
    if (provider) out.keys = { [provider]: apiKey };
  }
  if (!Object.keys(out).length) return null;
  return { ...out, __source: 'config.json 的 llm/deepseek 段' };
}

function saveSettings(cfg, patch) {
  const current = loadSettings(cfg);
  // 2026-12-09 P0（verifier R3）：settings.json 被断电清成 0x00 后 loadSettings 会退成 {}，
  // 这时如果用户随手在设置页保存一项（比如只改温度），下面就会拿 {} 当底稿写盘 ——
  // 服务商 / 地址 / Key / 温度全被冲掉，她立刻变成「演示模式只会说套话」，而且 .bak 也可能是坏的。
  // 现在：底稿读不出来时，先按 settings 的形状去找 .bak；.bak 也没有就从 config.json 的
  // llm 段 / deepseek 段尽力回填，宁可少回填也不能凭空丢。
  // 只在「文件确实坏了」时才走这条路，正常保存完全不受影响。
  const settingsPath = cfg && cfg.paths && cfg.paths.settingsFile;
  let base = current;
  if (settingsPath) {
    // 注意：上面的 loadSettings() 已经把坏文件改名成 .corrupt-<时间戳> 留证了，
    // 所以这里不能再读文件判断「坏没坏」——要读它留下的诊断位 __degradedState。
    const degraded = __degradedState.get(settingsPath) || null;
    if (degraded && Object.keys(current).length === 0) {
      const recover = recoverSettingsBase(cfg, settingsPath);
      if (recover) {
        base = recover;
        console.error(loudWarning('data/settings.json 坏了，保存前先按备份/配置文件重建底稿', [
          `文件：${settingsPath}`,
          `问题：${degraded.reason || '文件损坏'}`,
          `底稿来源：${recover.__source || '未知'}`,
          '注意：请到设置页复查服务商、模型、Key 是否都在。',
        ].map((l) => String(l).replace(/\n/g, ' '))));
      }
    }
  }
  const next = { ...base, ...patch };
  // __source 只是内部诊断位（告诉用户底稿从哪儿回填的），绝不能写进 settings.json
  delete next.__source;
  // 每个服务商各存一把 Key，切换服务商时自动取对应那把，避免把智谱的 Key 拿去打 DeepSeek
  // patch 里显式带的 keys 也要合进来，否则一次 saveSettings 就把别的服务商的 Key 丢了，
  // 切换备用服务商时找不到能用的 Key
  // 2026-12-09：底稿可能是从 .bak / config.json 回填的（见上面 broken 分支），
  // 所以 Key 的合并底要跟着 base 走，不能还用 current（那是空的）。
  const keyBase = (base && base.keys) || current.keys || {};
  const keys = { ...keyBase };
  for (const [name, value] of Object.entries((patch && patch.keys) || {})) {
    if (name && value) keys[name] = String(value).trim();
  }
  const providerName = String(next.provider || current.provider || '').trim();
  if (patch && patch.apiKey) {
    next.apiKey = String(patch.apiKey).trim();
    if (providerName) keys[providerName] = next.apiKey;
  } else if (providerName && providerName !== String(current.provider || '').trim()) {
    next.apiKey = keys[providerName] || '';
  }
  if (Object.keys(keys).length) next.keys = keys;
  fs.mkdirSync(cfg.paths.dataDir, { recursive: true });
  // 2026-12-09 P0（verifier R3 第二道保险）：每次保存前把当前的好内容留一份 snapshot。
  // .bak 只有一个槽位 —— 用户「坏 → 保存」这一下会把坏文件挤进 .bak，
  // 老的 provider/baseUrl/keys 就再也没地方捞了。snapshot 只在新内容健康时才滚动更新。
  try {
    const cur = safeFile.readJsonStrict(cfg.paths.settingsFile);
    if (cur.exists && !cur.error && !cur.zeroFilled && cur.value && typeof cur.value === 'object' && Object.keys(cur.value).length) {
      safeFile.writeJsonAtomic(cfg.paths.settingsFile + '.snapshot', cur.value, { backup: false });
    }
  } catch { /* 快照失败不影响本次保存 */ }
  // 原子写：tmp + fsync + rename，成功后把上一版好文件留成 .bak
  safeFile.writeJsonAtomic(cfg.paths.settingsFile, next, { backup: true });
  __degradedState.delete(cfg.paths.settingsFile);
  return next;
}

/**
 * 计算最终生效的运行参数：面板设置 > config.json > 环境变量 > 服务预设。
 * settingsOverride（可选）：探测用 —— 把网页送来还没落盘的参数叠在已存设置上
 * 算出「如果保存了会是什么样」，纯内存计算，不写文件。
 */
function resolveRuntime(cfg, settingsOverride) {
  const saved = loadSettings(cfg);
  const settings = settingsOverride && typeof settingsOverride === 'object' ? { ...saved, ...settingsOverride } : saved;
  const legacy = cfg.deepseek || {};
  const llmCfg = cfg.llm || {};
  const provider = String(settings.provider || cfg.provider || legacy.provider || 'deepseek');
  const preset = PROVIDERS[provider] || PROVIDERS.custom;
  // 2026-12-13 实测确认的 P1（用户 NR-07 / 能力中心填 Key 聊天没用到）：
  // 以前候选链只有 settings.apiKey / llm.apiKey / deepseek.apiKey / env，
  // 而能力中心把 Key 写进 settings.providerKeys[provider]（src/providers.js:saveProviderKey）。
  // 结果 UI 显示「已就位」，聊天客户端却是 mock=true（没有 Key）。现在把共享 Key 池接进来。
  // 优先级：本能力显式 Key > 共享 Key 池（providerKeys / keys，按当前 provider 别名归一）> 老字段 > env。
  const pid = PROVIDER_ALIAS[provider.trim().toLowerCase()] || provider.trim().toLowerCase();
  const poolKeys = (settings.providerKeys && typeof settings.providerKeys === 'object') ? settings.providerKeys : {};
  const legacyKeys = (settings.keys && typeof settings.keys === 'object') ? settings.keys : {};
  const poolValue = poolKeys[pid] || poolKeys[provider] || '';
  const legacyKeyValue = legacyKeys[pid] || legacyKeys[provider] || '';
  // 2026-11-27：设置页里也可能写 env:/file: 引用；按原来的优先级逐个解析，
  // 第一个真正有值的才生效，并把来源带出去给 /api/status 和 doctor 看。
  const apiCandidates = [
    ['settings.apiKey', settings.apiKey],
    ['settings.providerKeys.' + pid, poolValue],
    ['settings.keys.' + pid, legacyKeyValue],
    ['llm.apiKey', llmCfg.apiKey],
    ['deepseek.apiKey', legacy.apiKey],
    ['env.DEEPSEEK_API_KEY', (cfg.env && cfg.env.DEEPSEEK_API_KEY) || ''],
  ];
  let apiKey = '';
  let apiKeySource = 'none';
  for (const [label, raw] of apiCandidates) {
    const got = resolveSecret(raw, { root: cfg.root, env: cfg.env });
    if (got.value) {
      apiKey = got.value;
      apiKeySource = label === 'env.DEEPSEEK_API_KEY' ? got.source : label + '(' + got.source + ')';
      break;
    }
  }
  // 只有 provider 确实是 deepseek 时，才沿用 deepseek 段里的地址
  const legacyRelevant = provider === 'deepseek';
  const baseUrl = String(
    settings.baseUrl || llmCfg.baseUrl || (legacyRelevant ? legacy.baseUrl : '') || preset.baseUrl || ''
  ).trim();
  // 2026-12-11 修复（第二轮独立复验 R7 发现的真 P1）：
  // 以前模型名只在 provider === 'deepseek' 时才读 deepseek.model。但 SETTINGS_SHADOW 把
  // deepseek.model 影子化成 settings.model，改 config 的 deepseek.model 会去清 settings.model
  // —— 如果 provider 是 custom（很多人就是把 deepseek 地址填在 custom 里用），清完
  // settings.model 后 deepseek.model 又被 legacyRelevant 挡掉，模型名解析成空串，
  // 真聊天直接 HTTP 400（实测 whale.log: 'HTTP 400 "...but you passed ."'）。
  // 现在把 deepseek.model 也归入模型名的兜底，但**只在自定义/中转站这类没有自带默认
  // 模型的预设上**，避免把 deepseek 的模型名串到智谱/ollama 等自家预设上。
  const legacyModelUsable = legacyRelevant || (provider === 'custom' && !preset.model);
  const model = String(
    settings.model || llmCfg.model || (legacyModelUsable ? legacy.model : '') || preset.model || ''
  ).trim();
  const temperature =
    typeof settings.temperature === 'number'
      ? settings.temperature
      : typeof legacy.temperature === 'number'
        ? legacy.temperature
        : 1.2;
  const local = isLocalUrl(baseUrl);
  const needsKey = provider === 'ollama' ? false : preset.needsKey && !local;
  const explicitMock = typeof settings.mock === 'boolean' ? settings.mock : null;
  const mock = explicitMock === null ? !apiKey && needsKey : explicitMock;
  return {
    settings,
    provider,
    preset,
    providerLabel: preset.label,
    apiKey,
    apiKeySource,
    baseUrl,
    model,
    temperature,
    mock,
    needsKey,
    isLocal: local,
  };
}

function maskKey(key) {
  // 2026-11-25 审计修复（report_cfg F-11）：以前保留前 5 + 后 4（共 9 个字符），
  // 对 sk- 开头的 Key 来说基本就是大半把钥匙。改成只露后 4 位。
  if (!key) return '';
  if (key.length <= 8) return '****';
  return `****${key.slice(-4)}`;
}

module.exports = {
  DEFAULT_CONFIG,
  PROVIDERS,
  isLocalUrl,
  loadConfig,
  ensureConfigFile,
  loadSettings,
  saveSettings,
  resolveRuntime,
  maskKey,
  deepMerge,
  readJson,
  readJsonStrict: safeFile.readJsonStrict,
  readConfigResilient,
  readSettingsResilient,
  writeJsonAtomic: safeFile.writeJsonAtomic,
  clearSettingsCache,
  projectRoot,
};
