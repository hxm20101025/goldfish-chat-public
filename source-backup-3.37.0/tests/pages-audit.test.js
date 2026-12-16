// 页面与发送链路的静态体检：这些坑都不会让 node --test 变红，但会直接让页面/发送失效。
// 2026-11-21 实测踩到的：
//   1) moments.html 里 `esc` 重复声明 → 整页脚本 SyntaxError，设置全是空的、保存按钮没反应；
//   2) 两个 renderMoments 同名 → 后一个覆盖前一个，设置永远渲染不出来；
//   3) 调试台把对象数组 join 成 [object Object]，一保存就把作息写坏；
//   4) 长 API Key 走进「长文本」分支，整把 Key 明文显示在页面上；
//   5) 分享形式选「表情」只发一句文案，根本没发图。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('所有网页的内联脚本都能通过语法解析（重复 const 会整页死掉）', () => {
  const dir = path.join(ROOT, 'web');
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.html'))) {
    const html = read(path.join('web', name));
    const scripts = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    scripts.forEach((code, i) => {
      assert.doesNotThrow(() => new Function(code), `${name} 第 ${i + 1} 段脚本语法错误`);
    });
  }
});

test('网页里不能有重名的顶层函数（后一个会静默覆盖前一个）', () => {
  const dir = path.join(ROOT, 'web');
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.html'))) {
    const html = read(path.join('web', name));
    const code = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
    const fns = [...code.matchAll(/^function\s+([A-Za-z0-9_$]+)\s*\(/gm)].map((m) => m[1]);
    const dup = [...new Set(fns.filter((f, i) => fns.indexOf(f) !== i))];
    assert.deepEqual(dup, [], `${name} 有重名函数：${dup.join(', ')}`);
    const vars = [...code.matchAll(/^(?:const|let)\s+([A-Za-z0-9_$]+)\s*=/gm)].map((m) => m[1]);
    const dupVar = [...new Set(vars.filter((v, i) => vars.indexOf(v) !== i))];
    assert.deepEqual(dupVar, [], `${name} 有重复声明的顶层变量：${dupVar.join(', ')}`);
  }
});

test('朋友圈页：设置渲染与列表渲染必须是两个函数', () => {
  const html = read('web/moments.html');
  assert.ok(html.includes('function renderMoments()'), '设置渲染器没了');
  assert.ok(html.includes('function renderMomentList()'), '列表渲染器应该叫 renderMomentList，避免和设置渲染器重名');
  assert.ok(html.includes('renderMomentList();'), '读完朋友圈后要调用列表渲染器');
});

test('人设页「她的一天」：分钟数要显示成 HH:MM，不能是一串数字（如 560 → 09:20）', () => {
  const html = read('web/persona.html');
  // /api/life 返回的 from/to 是从 00:00 起的分钟数（0、560、600…）。
  // 旧版 fmtClock 用 String(v).slice(0,5)：560 → "560"，整列全是数字。
  assert.match(html, /function toMin\(v\)/, '缺少分钟数/时间串归一化函数');
  assert.match(html, /function fmtClock\(v\)[\s\S]{0,120}toMin\(v\)/, 'fmtClock 必须先经 toMin 转成分钟');
  // 直接把页面里的 toMin/fmtClock 抓出来跑一遍
  const code = html.match(/function toMin\(v\)[\s\S]*?function nowMin\(\)/)[0].replace(/function nowMin\(\)$/, '');
  const ctx = {};
  new Function('ctx', code + '\nctx.fmtClock = fmtClock; ctx.toMin = toMin;')(ctx);
  assert.equal(ctx.fmtClock(0), '00:00');
  assert.equal(ctx.fmtClock(560), '09:20');
  assert.equal(ctx.fmtClock(600), '10:00');
  assert.equal(ctx.fmtClock(1439), '23:59');
  assert.equal(ctx.fmtClock('09:20'), '09:20', '已经是 HH:MM 的不能被改坏');
});

test('人设页「她的一天」：时间轴按实际时长比例画，带现在指针', () => {
  const html = read('web/persona.html');
  assert.match(html, /function axisHtml\(blocks\)/, '缺少时间轴渲染函数');
  assert.match(html, /\(to - from\) \/ 1440 \* 100/, '时间轴段宽必须按真实时长比例，不是平均分配');
  assert.match(html, /life-now/, '时间轴缺少「现在」指针');
});

test('调试台：对象数组按 JSON 展示、作息字段只读、密钥不写进 DOM', () => {
  const html = read('web/debug.html');
  assert.match(html, /value\.some\(\(x\) => x !== null && typeof x === 'object'\)/, '对象数组要先 JSON 化，不能 join 成 [object Object]');
  assert.match(html, /const derived = path === 'persona\.schedule\.blocks'/, '作息 blocks 应该是只读派生字段');
  assert.match(html, /path\.startsWith\('persona\.schedule\.life\.'\)/, '她的一天 life.* 应该是只读派生字段');
  assert.match(html, /else if \(SECRET\.has\(path\)\)/, '密钥要在「长文本」分支之前拦掉，避免长 Key 明文显示');
  assert.match(html, /readonly>/, '派生字段要标 readonly');
});

test('服务端：tts.apiKey 必须和其它密钥一样脱敏', () => {
  const js = read('server.js');
  const block = js.match(/const SECRET_PATHS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(block, '找不到 SECRET_PATHS');
  assert.ok(block[1].includes("'tts.apiKey'"), 'tts.apiKey 没进 SECRET_PATHS，/api/config 会把整把 Key 返回给网页');
});

test('进程兜底：未捕获异常/拒绝不能直接打死服务', () => {
  const js = read('server.js');
  assert.match(js, /process\.on\('unhandledRejection'/, '缺少 unhandledRejection 兜底');
  assert.match(js, /process\.on\('uncaughtException'/, '缺少 uncaughtException 兜底');
  assert.match(js, /res\.on\('error'/, '响应流要监听 error，客户端断开时 res.write 会抛 ECONNRESET');
});

test('主动分享「表情」：服务端要给文件，桥接要真的发出去', () => {
  const server = read('server.js');
  assert.match(server, /result\.sticker = \{ file: picked\.file/, '服务端没把挑中的表情文件放进返回体');
  const bridge = read(path.join('examples', 'wechatauto_bridge.py'));
  const share = bridge.slice(bridge.indexOf('def share_watch'), bridge.indexOf('def care_watch'));
  assert.match(share, /send_sticker\(st_file, name, u\)/, '桥接 share_watch 没发分享表情');
});

test('链接缓存时间：links.cacheMinutes 要真的传给 describeLink', () => {
  const bot = read(path.join('src', 'bot.js'));
  assert.match(bot, /cacheMinutes:\s*\(config\.links && config\.links\.cacheMinutes\)/, 'links.cacheMinutes 没接进 linkReader（改了也没用）');
});

test('表情库实例要复用（每请求 new 一次会把 2800 张图重扫，服务假死）', () => {
  const { StickerStore } = require(path.join(ROOT, 'src', 'stickerStore.js'));
  const cfg = { sticker: { dir: path.join(ROOT, 'data', 'stickers') } };
  const a = StickerStore.forConfig(cfg);
  const b = StickerStore.forConfig(cfg);
  assert.equal(a, b, 'StickerStore.forConfig 每次返回新实例：尺寸缓存失效，/api/stickers 会重新读几千个文件头');
});

test('聊天页滑块范围不能比配置允许的范围更窄（否则会把值夹小）', () => {
  const html = read('web/index.html');
  const range = (id) => {
    const m = html.match(new RegExp('id="' + id + '"[^>]*type="range"[^>]*|type="range"[^>]*id="' + id + '"'));
    return m ? m[0] : '';
  };
  assert.match(range('freeChance'), /max="100"/, '主动接话概率上限不是 100%：配置 0.8 会被滑块夹成 40%');
  assert.match(range('temperature'), /max="2"/, '温度上限应跟后端一致（0~2）');
});

test('档案页：头像上传 + 科技风关系图谱的必备元素都在', () => {
  const html = read('web/profiles.html');
  // 关系图谱 tab + 容器
  assert.match(html, /data-tab="graph"/, '关系图谱页签缺失');
  assert.match(html, /id="tab-graph"/, '关系图谱面板缺失');
  assert.match(html, /id="graphSvg"/, '关系图 SVG 容器缺失');
  assert.match(html, /function renderGraph\(/, '关系图渲染函数缺失');
  // 2026-11-29 改成人与人连线（不再以鲸鲸为中心）：连线可点、有详情面板
  const graphFn = html.slice(html.indexOf('function renderGraph('), html.indexOf('/* ---- 关系详情'));
  assert.match(graphFn, /g-edge/, '人与人的关系连线样式缺失');
  assert.match(graphFn, /openEdgeDetail\(/, '点连线要能打开详情');
  assert.match(graphFn, /network/, '旁听关系（A 和 B 熟）还要画淡紫虚线');
  assert.ok(!/g-core/.test(graphFn), '不该再有鲸鲸居中的中心节点');
  // 科技风 HUD：雷达环/旋转扫描扇/四角框/发光滤镜/节点脉冲/轨道环/能量流光点
  assert.match(graphFn, /radar-ring/, '雷达环缺失');
  assert.match(graphFn, /radar-sweep/, '旋转扫描扇缺失');
  assert.match(graphFn, /hud-corner/, 'HUD 四角框缺失');
  assert.match(graphFn, /gSoftGlow/, '连线发光滤镜缺失');
  assert.match(graphFn, /node-pulse/, '节点脉冲波缺失');
  assert.match(graphFn, /node-orbit/, '节点旋转轨道环缺失');
  assert.match(graphFn, /g-edge-flow/, '连线能量流光点缺失');
  // 2026-11-29 两种形态切换 + 可拖拽节点 + 离线地图
  assert.match(html, /id="viewRadarBtn"/, '雷达视图切换按钮缺失');
  assert.match(html, /id="viewMapBtn"/, '地图视图切换按钮缺失');
  assert.match(html, /id="graphResetBtn"/, '重置位置按钮缺失');
  assert.match(html, /function renderMap\(/, '地图视图渲染函数缺失');
  assert.match(html, /function locatePerson\(/, '按档案地址定位函数缺失');
  assert.match(html, /MAP_CITIES/, '城市坐标表缺失');
  assert.match(graphFn, /pointerdown/, '节点拖动事件缺失');
  assert.match(graphFn, /saveGraphStore\(/, '位置持久化缺失');
  assert.match(html, /GRAPH_STORE/, '位置持久化 key 缺失');
  // 详情/编辑面板
  assert.match(html, /id="edgePanel"/, '关系详情面板缺失');
  assert.match(html, /id="edgeAddBtn"/, '新增关系按钮缺失');
  assert.match(html, /action: 'edge-put'/, '保存关系没接后端');
  assert.match(html, /action: 'edge-remove'/, '删除关系没接后端');
  assert.match(html, /id="edgeSince"/, '「什么时候认识」字段缺失');
  // 头像上传 + 长相分析
  assert.match(html, /id="btnAvatarUpload"/, '头像上传按钮缺失');
  assert.match(html, /id="avatarFile"/, '头像文件输入缺失');
  assert.match(html, /api\/profiles\/avatar\/upload/, '头像上传接口没接');
  assert.match(html, /lookAnalysis/, '长相结构化标签没渲染');
  // tab 切换要把 graph 算进去
  assert.match(html, /\['people', 'graph', 'curve'\]/, '键盘方向键切页签漏了关系图谱');
});
