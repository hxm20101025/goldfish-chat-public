'use strict';

/**
 * 视频理解模块（src/video.js）测试。
 *
 * 全部离线：本地 HTTP 假服务器扮演 B 站接口，假 ffmpeg（一个 node 脚本）扮演抽帧/抽音频。
 * 覆盖任务要求的五项：URL 识别、字幕解析、无字幕降级、超时、错误文案。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const video = require('../src/video');

/* ------------------------------------------------------------------ */
/* 公共夹具                                                            */
/* ------------------------------------------------------------------ */

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const WAV_DATA = Buffer.alloc(1600, 0x11); // 一段非空 PCM，避免被当成「空音频」
const WAV = Buffer.concat([
  Buffer.from('RIFF'),
  (() => { const b = Buffer.alloc(4); b.writeUInt32LE(36 + WAV_DATA.length); return b; })(),
  Buffer.from('WAVEfmt '),
  Buffer.from([0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x80, 0x3e, 0x00, 0x00,
    0x00, 0x7d, 0x00, 0x00, 0x02, 0x00, 0x10, 0x00]),
  Buffer.from('data'),
  (() => { const b = Buffer.alloc(4); b.writeUInt32LE(WAV_DATA.length); return b; })(),
  WAV_DATA,
]);

/** 假 ffmpeg：认三种调用（探测时长 / 抽一帧 / 抽 wav） */
function writeFakeFfmpeg(dir, { mode = 'ok', delayMs = 0 } = {}) {
  const file = path.join(dir, 'fake-ffmpeg.js');
  const src = `'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
const out = args[args.length - 1];
const mode = ${JSON.stringify(mode)};
if (mode === 'hang') { setTimeout(() => {}, 60000); }
else if (mode === 'fail') { process.stderr.write('Invalid data found when processing input\\n'); process.exit(1); }
else if (!args.includes('-frames:v') && !args.includes('-acodec')) {
  process.stderr.write("Input #0, mov,mp4,m4a, from 'x':\\n  Duration: 00:01:40.00, start: 0.000000, bitrate: 500 kb/s\\n");
  process.exit(0);
} else if (args.includes('-frames:v')) {
  fs.writeFileSync(out, Buffer.from(${JSON.stringify(JPEG.toString('base64'))}, 'base64'));
  process.exit(0);
} else {
  fs.writeFileSync(out, Buffer.from(${JSON.stringify(WAV.toString('base64'))}, 'base64'));
  process.exit(0);
}
`;
  fs.writeFileSync(file, src, 'utf8');
  return file;
}

function tmpDir(prefix = 'whale-video-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeConfig(extra = {}) {
  const dir = tmpDir('whale-video-cfg-');
  const settingsFile = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({}), 'utf8');
  return {
    config: Object.assign(
      {
        paths: { settingsFile, dataDir: dir },
        voice: { enabled: true, model: 'qwen3-asr-flash', baseUrl: 'http://127.0.0.1:1/asr', apiKey: '' },
        vision: { model: 'glm-4v-flash', baseUrl: 'http://127.0.0.1:1/v', apiKey: '' },
        video: {},
      },
      extra
    ),
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** 本地假 B 站：/x/web-interface/view、/x/web-interface/nav、/x/player/*、字幕、媒体流 */
function startFakeBili(state) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    state.hits.push(u.pathname + (u.search ? '?' + u.search.slice(1, 40) : ''));
    const json = (obj, code = 200) => {
      const body = Buffer.from(JSON.stringify(obj), 'utf8');
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': body.length });
      res.end(body);
    };
    if (state.hang) return; // 永不回应 → 测超时

    if (u.pathname === '/x/web-interface/nav') {
      return json({
        code: -101,
        message: '账号未登录',
        data: {
          isLogin: false,
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
          },
        },
      });
    }
    if (u.pathname === '/x/web-interface/view') {
      if (state.viewError) return json({ code: -404, message: '啥都木有', data: null });
      return json({
        code: 0,
        message: '0',
        data: {
          bvid: 'BV1GJ411x7h7',
          aid: 80433022,
          cid: 137649199,
          title: state.title || '【官方 MV】Never Gonna Give You Up',
          desc: '一个用于测试的简介',
          duration: state.duration == null ? 100 : state.duration,
          owner: { name: 'Rick Astley' },
          pages: state.multiPage
            ? [
              { page: 1, part: '第一集', cid: 111, duration: 60 },
              { page: 2, part: '第二集', cid: 222, duration: 40 },
            ]
            : [{ page: 1, part: '正片', cid: 137649199, duration: state.duration == null ? 100 : state.duration }],
        },
      });
    }
    if (u.pathname === '/x/player/wbi/v2' || u.pathname === '/x/player/v2') {
      const subs = state.subtitles || [];
      return json({
        code: 0,
        message: '0',
        data: {
          need_login_subtitle: Boolean(state.needLogin),
          subtitle: {
            subtitles: subs.map((s) => ({
              lan: s.lan,
              lan_doc: s.lanDoc || s.lan,
              subtitle_url: '//127.0.0.1:' + state.port + '/sub/' + s.lan + '.json',
            })),
          },
          view_points: state.viewPoints || [],
        },
      });
    }
    if (u.pathname.startsWith('/sub/')) {
      return json({ body: state.subtitleBody || [] });
    }
    if (u.pathname === '/x/player/playurl') {
      return json({
        code: 0,
        data: {
          dash: {
            video: [
              { id: 32, bandwidth: 900, codecs: 'hev1.1.6.L120.90', baseUrl: 'http://127.0.0.1:' + state.port + '/media.mp4' },
              { id: 16, bandwidth: 500, codecs: 'avc1.64001E', baseUrl: 'http://127.0.0.1:' + state.port + '/media.mp4' },
            ],
            audio: [{ id: 30216, bandwidth: 60, codecs: 'mp4a.40.5', baseUrl: 'http://127.0.0.1:' + state.port + '/media.m4s' }],
          },
        },
      });
    }
    if (u.pathname === '/media.mp4' || u.pathname === '/media.m4s') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      return res.end(Buffer.alloc(64));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"code":-404,"message":"not found"}');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      state.port = server.address().port;
      resolve({
        base: 'http://127.0.0.1:' + state.port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

/* ------------------------------------------------------------------ */
/* 1. 输入识别                                                         */
/* ------------------------------------------------------------------ */

test('URL 识别：B 站 BV / av / 短链、YouTube、直链 mp4', () => {
  const bv = video.parseInput('https://www.bilibili.com/video/BV1GJ411x7h7?p=2');
  assert.equal(bv.kind, 'bilibili');
  assert.equal(bv.bvid, 'BV1GJ411x7h7');
  assert.equal(bv.page, 2);

  const av = video.parseInput('https://www.bilibili.com/video/av80433022');
  assert.equal(av.kind, 'bilibili');
  assert.equal(av.aid, 80433022);

  const shortLink = video.parseInput('https://b23.tv/abcdEFG');
  assert.equal(shortLink.kind, 'bilibili');
  assert.equal(shortLink.needsResolve, true, 'b23.tv 要标成需要展开短链');

  const yt = video.parseInput('https://youtu.be/dQw4w9WgXcQ');
  assert.equal(yt.kind, 'youtube');
  assert.equal(yt.videoId, 'dQw4w9WgXcQ');
  const yt2 = video.parseInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(yt2.videoId, 'dQw4w9WgXcQ');
  const yt3 = video.parseInput('https://www.youtube.com/shorts/abc123XYZ_-');
  assert.equal(yt3.videoId, 'abc123XYZ_-');

  const direct = video.parseInput('https://cdn.example.com/clips/a.mp4');
  assert.equal(direct.kind, 'direct');
  assert.equal(direct.audioOnly, false);
});

test('URL 识别：光发 BV 号 / av 号也认得（聊天里最常见）', () => {
  assert.equal(video.parseInput('BV1GJ411x7h7').bvid, 'BV1GJ411x7h7');
  assert.equal(video.parseInput('av80433022').aid, 80433022);
});

test('URL 识别：本地文件存在 / 不存在 / 乱输入分别给中文提示', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'demo.mp4');
  fs.writeFileSync(file, 'x');
  const ok = video.parseInput(file);
  assert.equal(ok.kind, 'file');
  assert.equal(ok.exists, true);

  const missing = video.parseInput(path.join(dir, 'nope.mp4'));
  assert.equal(missing.kind, 'file');
  assert.equal(missing.exists, false);
  assert.match(missing.error, /找不到这个文件/);

  const junk = video.parseInput('随便说句话');
  assert.equal(junk.kind, 'unknown');
  assert.match(junk.error, /看不出/);

  fs.rmSync(dir, { recursive: true, force: true });
});

/* b23.tv 短链：2026-12-07 实测它返回 200+gzip 的 HTML 跳转页，不是 302 */

test('b23.tv 传统 302 跳转：从 Location 里认出 BV 号', async () => {
  const out = await video.resolveInput('https://b23.tv/abc123', {
    request: async () => ({
      ok: true,
      status: 302,
      headers: { location: 'https://www.bilibili.com/video/BV1GJ411x7h7?share_source=copy' },
      body: Buffer.alloc(0),
    }),
  });
  assert.equal(out.kind, 'bilibili');
  assert.equal(out.bvid, 'BV1GJ411x7h7');
  assert.equal(out.shortLink, false);
});

test('b23.tv 返回 200+gzip 的 HTML 跳转页时也能抠出 BV 号（真实情况）', async () => {
  const zlib = require('node:zlib');
  const html = '<!DOCTYPE html><html><head><meta http-equiv="refresh" '
    + 'content="0;url=https://www.bilibili.com/video/BV1vHCMzGE8P"></head><body>x</body></html>';
  const gz = zlib.gzipSync(Buffer.from(html, 'utf8'));
  const out = await video.resolveInput('https://b23.tv/xyz789', {
    request: async () => ({
      ok: true,
      status: 200,
      headers: { 'content-encoding': 'gzip' },
      body: gz,
    }),
  });
  assert.equal(out.kind, 'bilibili');
  assert.equal(out.bvid, 'BV1vHCMzGE8P', 'gzip 要解开，才能从页面里读到 BV 号');
});

test('b23.tv 跳转页里只有裸 BV 号也能认（兜底）', () => {
  const hit = video.extractVideoFromHtml('<html><script>var bvid="BV1GJ411x7h7";</script></html>');
  assert.equal(hit.bvid, 'BV1GJ411x7h7');
  assert.equal(video.extractVideoFromHtml('<html>nothing here</html>'), null);
});

test('gzip 响应体自动解压；不是 gzip 就原样返回', () => {
  const zlib = require('node:zlib');
  const plain = Buffer.from('{"a":1}', 'utf8');
  assert.deepEqual(video.decodeBody(plain, {}), plain);
  assert.equal(video.decodeBody(zlib.gzipSync(plain), { 'content-encoding': 'gzip' }).toString(), '{"a":1}');
  // 假装是 gzip 其实是乱码：不能抛，要原样返回让上层报错
  const junk = Buffer.from('not gzip at all');
  assert.equal(video.decodeBody(junk, { 'content-encoding': 'gzip' }), junk);
});

/* ------------------------------------------------------------------ */
/* 2. 字幕解析 / 章节                                                  */
/* ------------------------------------------------------------------ */

test('字幕解析：B 站 {body:[{from,to,content}]} 转成带时间戳文本', () => {
  const parsed = video.parseBilibiliSubtitle({
    body: [
      { from: 0.5, to: 2.0, content: '第一句' },
      { from: 2.0, to: 4.0, content: '  第二句  ' },
      { from: 4.0, to: 5.0, content: '' },
    ],
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.lines.length, 2, '空行要丢掉');
  assert.equal(parsed.lines[0].tSec, 0.5);
  assert.equal(parsed.lines[1].text, '第二句');
  assert.equal(parsed.text, '第一句\n第二句');

  assert.equal(video.parseBilibiliSubtitle({ body: [] }).ok, false);
  assert.equal(video.parseBilibiliSubtitle({}).ok, false);
});

test('章节：有 view_points 用人工章节，没有就退回分P', () => {
  const chapters = video.buildChapters({ pages: [] }, {
    view_points: [
      { from: 0, content: '开场' },
      { from: 65, content: '正题' },
    ],
  });
  assert.deepEqual(chapters, [
    { startSec: 0, title: '开场' },
    { startSec: 65, title: '正题' },
  ]);

  const pages = video.buildChapters({
    pages: [
      { page: 1, title: '第一集', durationSec: 60 },
      { page: 2, title: '第二集', durationSec: 40 },
    ],
  }, null);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].title, 'P1 第一集');
  assert.equal(pages[1].startSec, 60, '分P的起点要按前几P累加');
});

test('抽帧时间点：等间隔取中点，最多 12 帧', () => {
  const times = video.frameTimes(120, 6);
  assert.equal(times.length, 6);
  assert.deepEqual(times, [10, 30, 50, 70, 90, 110]);

  assert.equal(video.frameTimes(120, 99).length, 12, '上限 12 帧');
  assert.deepEqual(video.frameTimes(0, 6), [], '不知道时长就不抽');
});

/* ------------------------------------------------------------------ */
/* 3. 整链路：有字幕                                                   */
/* ------------------------------------------------------------------ */

test('有平台字幕：标题/UP主/时长/字幕都进结果，summary 能直接喂模型', async () => {
  const { config, cleanup, dir } = makeConfig();
  const state = {
    hits: [],
    subtitles: [{ lan: 'zh-CN', lanDoc: '中文（中国）' }],
    subtitleBody: [
      { from: 1.0, to: 3.0, content: '大家好' },
      { from: 3.0, to: 6.0, content: '今天聊聊鲸鱼' },
    ],
    viewPoints: [{ from: 0, content: '开场' }, { from: 50, content: '正题' }],
  };
  const srv = await startFakeBili(state);
  const ffmpegPath = writeFakeFfmpeg(dir);
  try {
    const out = await video.analyze(config, 'https://www.bilibili.com/video/BV1GJ411x7h7', {
      apiBase: srv.base,
      ffmpegPath,
      tmpDir: path.join(dir, 'frames'),
      describe: async () => '一个人站在砖墙前唱歌',
      asr: async () => { throw new Error('有字幕就不该走转写'); },
    });

    assert.equal(out.ok, true);
    assert.equal(out.provider, 'bilibili');
    assert.equal(out.title, '【官方 MV】Never Gonna Give You Up');
    assert.equal(out.author, 'Rick Astley');
    assert.equal(out.durationSec, 100);
    assert.equal(out.transcriptSource, 'subtitle');
    assert.match(out.transcript, /今天聊聊鲸鱼/);
    assert.deepEqual(out.chapters.map((c) => c.title), ['开场', '正题']);
    assert.equal(out.frames.length, 6, '默认抽 6 帧');
    assert.ok(out.frames.every((f) => f.desc === '一个人站在砖墙前唱歌'));
    assert.ok(out.frames.every((f) => fs.existsSync(f.file)), '帧文件要真的落盘');

    assert.match(out.summary, /【视频】/);
    assert.match(out.summary, /UP 主：Rick Astley/);
    assert.match(out.summary, /字幕 \/ 转写（平台字幕/);
    assert.match(out.summary, /画面时间线：/);
    assert.match(out.summary, /0:08/, '100 秒分 6 帧，第一帧约在 8 秒');
  } finally {
    await srv.close();
    cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 4. 无字幕 → 语音转写                                                */
/* ------------------------------------------------------------------ */

test('没字幕就抽音频转写，并把「只转了前 N 秒」说清楚', async () => {
  const { config, cleanup, dir } = makeConfig();
  const state = { hits: [], subtitles: [], subtitleBody: [] };
  const srv = await startFakeBili(state);
  const ffmpegPath = writeFakeFfmpeg(dir);
  let sawWav = 0;
  let wavInput = '';
  try {
    const out = await video.analyze(config, 'BV1GJ411x7h7', {
      apiBase: srv.base,
      ffmpegPath,
      tmpDir: path.join(dir, 'frames'),
      asrMaxSeconds: 60,
      frames: 2,
      describe: async () => '画面：海边',
      asr: async (_cfg, buf) => {
        sawWav = buf.length;
        assert.ok(buf.slice(0, 4).toString() === 'RIFF' || buf.length > 0, '要真的把 wav 交给 ASR');
        return { text: '这是转写出来的正文。', model: 'qwen3-asr-flash' };
      },
    });

    assert.ok(sawWav > 0, 'ASR 应当收到音频');
    assert.equal(out.ok, true);
    assert.equal(out.transcriptSource, 'asr');
    assert.equal(out.transcript, '这是转写出来的正文。');
    assert.match(out.summary, /语音转写/);
    assert.ok(out.notes.some((n) => /只做了前 60 秒/.test(n)), '要说清只转了前 60 秒');
    assert.ok(state.hits.some((h) => h.includes('/x/player/playurl')), '要去取播放地址');
  } finally {
    await srv.close();
    cleanup();
  }
});

test('转写必须用「音频流」而不是「纯视频流」（B 站 dash 音视频是分开的）', async () => {
  // 2026-12-07 真实踩到的坑：拿 dash 的纯视频流去抽 wav，ffmpeg 报
  // 「Output file does not contain any stream」，转写永远为空。
  const { config, cleanup, dir } = makeConfig();
  const state = { hits: [], subtitles: [], subtitleBody: [] };
  const srv = await startFakeBili(state);
  const ffmpegPath = path.join(dir, 'recording-ffmpeg.js');
  fs.writeFileSync(ffmpegPath, `'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
const out = args[args.length - 1];
fs.appendFileSync(${JSON.stringify(path.join(dir, 'calls.log'))},
  JSON.stringify(args) + "\\n");
if (!args.includes('-frames:v') && !args.includes('-acodec')) {
  process.stderr.write('  Duration: 00:01:40.00, start: 0.000000\\n');
  process.exit(0);
}
if (args.includes('-frames:v')) {
  fs.writeFileSync(out, Buffer.from('${JPEG.toString('base64')}', 'base64'));
} else {
  fs.writeFileSync(out, Buffer.from('${WAV.toString('base64')}', 'base64'));
}
process.exit(0);
`, 'utf8');
  try {
    await video.analyze(config, 'BV1GJ411x7h7', {
      apiBase: srv.base,
      ffmpegPath,
      tmpDir: path.join(dir, 'frames'),
      skipFrames: true,
      asr: async () => ({ text: '音频流转写成功' }),
    });
    const calls = fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const wavCall = calls.find((c) => c.includes('-acodec'));
    assert.ok(wavCall, '要真的调用 ffmpeg 抽 wav');
    const input = wavCall[wavCall.indexOf('-i') + 1];
    assert.match(input, /media\.m4s$/, '抽音频要用音频流的地址（media.m4s），不能拿视频流 media.mp4');
  } finally {
    await srv.close();
    cleanup();
  }
});

test('没字幕 + 没 ASR Key：明说「没字幕」，不编造、不抛异常', async () => {
  const { config, cleanup, dir } = makeConfig();
  const state = { hits: [], subtitles: [] };
  const srv = await startFakeBili(state);
  const ffmpegPath = writeFakeFfmpeg(dir);
  try {
    const out = await video.analyze(config, 'BV1GJ411x7h7', {
      apiBase: srv.base,
      ffmpegPath,
      tmpDir: path.join(dir, 'frames'),
      frames: 2,
      describe: async () => '画面：夜空',
    });

    assert.equal(out.ok, true, '拿得到标题就算成功，不能整体失败');
    assert.equal(out.transcript, '');
    assert.equal(out.transcriptSource, undefined);
    assert.match(out.summary, /没有字幕/);
    assert.match(out.summary, /不要凭空编造/);
    assert.ok(out.notes.some((n) => /语音转写没成功/.test(n)), '要说明转写没成功的原因');
    assert.doesNotMatch(out.summary, /这是转写出来的正文/, '没转写就不能有正文');
  } finally {
    await srv.close();
    cleanup();
  }
});

test('字幕只有登录后才给（need_login_subtitle）：说明原因后降级转写', async () => {
  const { config, cleanup, dir } = makeConfig();
  const state = { hits: [], subtitles: [], needLogin: true };
  const srv = await startFakeBili(state);
  const ffmpegPath = writeFakeFfmpeg(dir);
  try {
    const out = await video.analyze(config, 'BV1GJ411x7h7', {
      apiBase: srv.base,
      ffmpegPath,
      tmpDir: path.join(dir, 'frames'),
      skipFrames: true,
      asr: async () => ({ text: '降级转写成功', model: 'qwen3-asr-flash' }),
    });
    assert.equal(out.transcript, '降级转写成功');
    assert.ok(out.notes.some((n) => /need_login_subtitle/.test(n)), '要把「要登录」这件事讲清楚');
  } finally {
    await srv.close();
    cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 5. 超时 & 错误文案                                                  */
/* ------------------------------------------------------------------ */

test('接口超时：给中文「请求超时」，返回 ok:false 而不是抛崩', async () => {
  const { config, cleanup, dir } = makeConfig();
  const state = { hits: [], hang: true, subtitles: [] };
  const srv = await startFakeBili(state);
  try {
    const started = Date.now();
    const out = await video.analyze(config, 'BV1GJ411x7h7', {
      apiBase: srv.base,
      ffmpegPath: writeFakeFfmpeg(dir),
      tmpDir: path.join(dir, 'frames'),
      timeoutMs: 400,
      skipFrames: true,
      skipTranscript: true,
    });
    const spent = Date.now() - started;

    assert.equal(out.ok, false);
    assert.ok(spent < 8000, '超时要真的生效，不能一直挂着：' + spent + 'ms');
    assert.match(out.error + out.notes.join(' '), /超时/);
    assert.doesNotMatch(out.error, /ECONNRESET|ETIMEDOUT|socket hang up/);
  } finally {
    await srv.close();
    cleanup();
  }
});

test('B 站返回错误码：翻成中文错误，不暴露 code 原文当结论', async () => {
  const { config, cleanup, dir } = makeConfig();
  const state = { hits: [], viewError: true, subtitles: [] };
  const srv = await startFakeBili(state);
  try {
    const out = await video.analyze(config, 'BV1GJ411x7h7', {
      apiBase: srv.base,
      ffmpegPath: writeFakeFfmpeg(dir),
      tmpDir: path.join(dir, 'frames'),
      skipFrames: true,
      skipTranscript: true,
    });
    assert.equal(out.ok, false);
    assert.match(out.error, /B 站返回：啥都木有/);
    assert.match(out.error, /视频可能已删除或需要登录/);
  } finally {
    await srv.close();
    cleanup();
  }
});

test('ffmpeg 抽帧失败 / 超时：降级成「帧没抽出来」，不抛崩', async () => {
  const { config, cleanup, dir } = makeConfig();
  const state = { hits: [], subtitles: [{ lan: 'zh-CN' }], subtitleBody: [{ from: 0, to: 1, content: '你好' }] };
  const srv = await startFakeBili(state);
  const hangFfmpeg = writeFakeFfmpeg(dir, { mode: 'hang' });
  try {
    const out = await video.analyze(config, 'BV1GJ411x7h7', {
      apiBase: srv.base,
      ffmpegPath: hangFfmpeg,
      tmpDir: path.join(dir, 'frames'),
      frameTimeoutMs: 500,
      describe: async () => '不该出现',
    });
    assert.equal(out.ok, true, '字幕拿到了就还算成功');
    assert.equal(out.frames.length, 0);
    assert.ok(out.notes.some((n) => /关键帧一帧都没抽出来/.test(n)), '要说清抽帧全失败');
    assert.match(out.notes.join(' '), /超时/);
  } finally {
    await srv.close();
    cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 6. 降级 / 上限                                                     */
/* ------------------------------------------------------------------ */

test('没有 ffmpeg 也不崩：说明缺什么，标题照样给', async () => {
  const { config, cleanup } = makeConfig();
  const state = { hits: [], subtitles: [], subtitleBody: [] };
  const srv = await startFakeBili(state);
  try {
    const out = await video.analyze(config, 'BV1GJ411x7h7', {
      apiBase: srv.base,
      ffmpegPath: '',
      tmpDir: os.tmpdir(),
    });
    assert.equal(out.ok, true);
    assert.equal(out.title, '【官方 MV】Never Gonna Give You Up');
    assert.ok(out.notes.some((n) => /ffmpeg/.test(n)), '要说清是缺 ffmpeg');
  } finally {
    await srv.close();
    cleanup();
  }
});

test('帧数可配但不超过 12；describe 报错只记 notes，不影响其它帧', async () => {
  const { config, cleanup, dir } = makeConfig();
  const state = { hits: [], subtitles: [{ lan: 'zh-CN' }], subtitleBody: [{ from: 0, to: 1, content: '你好' }] };
  const srv = await startFakeBili(state);
  try {
    let calls = 0;
    const out = await video.analyze(config, 'BV1GJ411x7h7', {
      apiBase: srv.base,
      ffmpegPath: writeFakeFfmpeg(dir),
      tmpDir: path.join(dir, 'frames'),
      frames: 20,
      describe: async () => {
        calls += 1;
        if (calls === 1) throw new Error('视觉模型返回：限流');
        return '第二帧之后都能看懂';
      },
    });
    assert.equal(out.frames.length, 12, '最多 12 帧');
    assert.equal(out.frames[0].desc, '');
    assert.ok(out.notes.some((n) => /没看懂/.test(n) && /限流/.test(n)));
    assert.equal(out.frames[1].desc, '第二帧之后都能看懂');
  } finally {
    await srv.close();
    cleanup();
  }
});

test('直链 / 本地文件：用 ffmpeg 读时长，不联网也能出结果', async () => {
  const { config, cleanup, dir } = makeConfig();
  const file = path.join(dir, 'clip.mp4');
  fs.writeFileSync(file, 'not a real video, fake ffmpeg handles it');
  try {
    const out = await video.analyze(config, file, {
      ffmpegPath: writeFakeFfmpeg(dir),
      tmpDir: path.join(dir, 'frames'),
      frames: 2,
      describe: async () => '一个测试画面',
    });
    assert.equal(out.kind, 'file');
    assert.equal(out.provider, 'file');
    assert.equal(out.title, 'clip.mp4');
    assert.equal(out.durationSec, 100, '假 ffmpeg 报的是 1 分 40 秒');
    assert.equal(out.frames.length, 2);
    assert.match(out.summary, /本地文件/);
  } finally {
    cleanup();
  }
});

test('YouTube 在这台机器取不到时，给中文说明而不是英文异常', async () => {
  const { config, cleanup } = makeConfig();
  try {
    const out = await video.analyze(config, 'https://youtu.be/dQw4w9WgXcQ', {
      apiBase: 'http://127.0.0.1:1',
      ffmpegPath: '',
      getJson: async () => ({ ok: false, status: 0, error: '连不上：getaddrinfo ENOTFOUND' }),
      skipFrames: true,
    });
    assert.equal(out.title, '');
    assert.equal(out.ok, false);
    assert.match(out.summary, /YouTube/);
    assert.ok(out.notes.some((n) => /代理/.test(n)), '要说清这台机器访问 YouTube 需要代理');
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 7. status()：不联网、不泄露 Key                                     */
/* ------------------------------------------------------------------ */

test('status() 说清 ffmpeg / ASR / 看图有没有配好，且不回显明文 Key', () => {
  const { config, cleanup } = makeConfig({
    voice: { enabled: true, apiKey: 'sk-secret-1234567890', model: 'qwen3-asr-flash' },
  });
  try {
    const st = video.status(config);
    assert.equal(st.ffmpeg, true, '仓库自带 runtime\\ffmpeg 应当能找到');
    assert.equal(st.asrConfigured, true);
    assert.equal(st.asrModel, 'qwen3-asr-flash');
    assert.equal(st.maxFrames, 12);
    assert.doesNotMatch(JSON.stringify(st), /sk-secret/, '不能回显 Key');
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 8. config.video 缺失 / 损坏（2026-12-07 全 0 配置事故）              */
/* ------------------------------------------------------------------ */

test('config.video 整段缺失也不崩：走安全默认值，并 warn 说明用了什么', () => {
  const { config, cleanup } = makeConfig();
  delete config.video; // 老用户升级上来根本没有这一段
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    const g = video.videoConfig(config);
    assert.equal(g.frames, 6);
    assert.equal(g.maxFrames, 12);
    assert.equal(g.timeoutMs, 12000);
    assert.ok(warns.some((w) => /\[video\]/.test(w) && /默认值/.test(w)), '读不到配置要 warn，不能静默');

    const st = video.status(config);
    assert.equal(st.hasVideoSection, false);
    assert.equal(st.frames, 6, 'status 也要退回默认值');
  } finally {
    console.warn = origWarn;
    cleanup();
  }
});

test('config 整个是 null / {} / 非对象时都不许抛异常', () => {
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    for (const c of [null, undefined, {}, 'oops', 42, { video: null }, { video: [] }]) {
      const g = video.videoConfig(c);
      assert.equal(g.frames, 6, '输入 ' + JSON.stringify(c) + ' 要退默认值');
      const st = video.status(c);
      assert.equal(typeof st.ffmpeg, 'boolean');
    }
  } finally {
    console.warn = origWarn;
  }
});

test('config.video 只有一半字段时，缺的补默认值（不留 undefined）', () => {
  const g = video.videoConfig({ video: { frames: 3 } });
  assert.equal(g.frames, 3, '用户写的要保留');
  assert.equal(g.maxFrames, 12, '没写的要补默认值');
  assert.equal(g.timeoutMs, 12000);
});

test('config.video 缺失时整条链路照常跑（本地文件，不联网）', async () => {
  const { config, cleanup, dir } = makeConfig();
  const file = path.join(dir, 'clip.mp4');
  fs.writeFileSync(file, 'fake');
  const dirFrames = path.join(dir, 'frames');
  // makeConfig 里给了 video:{}, 这里删掉，模拟老用户
  delete config.video;
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const out = await video.analyze(config, file, {
      ffmpegPath: writeFakeFfmpeg(dir),
      tmpDir: dirFrames,
      frames: 1,
      describe: async () => '默认配置下也能出画面描述',
    });
    assert.equal(out.ok, true);
    assert.equal(out.durationSec, 100);
    assert.equal(video.videoConfig(config).frames, 6, '没有 video 段，默认帧数要是 6');
    assert.equal(out.frames.length, 1);
  } finally {
    console.warn = origWarn;
    cleanup();
  }
});
