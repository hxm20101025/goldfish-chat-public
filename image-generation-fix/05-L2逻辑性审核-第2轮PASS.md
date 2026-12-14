# 图生图分辨率修复 · L2 逻辑性审核报告（t6）

**审核员** audit-l2-logic（只读审核）
**对象** `D:\whale-girl-3.2.1-full\src\imagegen.js`、`tests/image-ref-gate.test.js`、`tests/image-dual-ref.test.js`
**时间** 2026-12-14 08:05–08:21 (+08:00)
**审核基线**  captain 于 08:16 转交的「当前最终状态」（F1 修复，文件 mtime 2026-12-14 08:08:05）。本人开工时读到的是 F1 修复前版本（`:2621` 一带），发现行号漂移后已向 captain 核对并**全部按现版重审**；本报告所有行号均为现版值。
**总体结论** **FAIL** —— 6 项逻辑审查中 4 项 PASS、2 项 FAIL；需返工 2 处（见 §4）。**四类致命问题中的「阈值偷换」与「结论范围 > 证据覆盖」两类均未发生**（见 §3 明确判定）。

---

## 1. 六项逐条判定

### ① 实现声明与代码行为是否一致（384 硬下限 / 512 优选是否同时保留）—— **PASS**

| 证据 | 现版行号 | 实测/实读 |
|---|---|---|
| `const REF_HARD_MIN_DIM = 384;` | `src/imagegen.js:1841` | 常数存在 |
| `const REF_PREFERRED_DIM = 512;` | `src/imagegen.js:1842` | 常数存在 |
| `const REF_MAX_DIM = 4096;` | `src/imagegen.js:1843` | 常数存在 |
| `dimsAcceptable(dims)`：`w,h >= 384 && <= 4096` | `src/imagegen.js:1849-1853` | 硬闸门 |
| `dimsPreferred(dims)`：`w,h >= 512 && <= 4096` | `src/imagegen.js:1855-1859` | 优选闸门 |
| `dimsUsable(dims) { return dimsAcceptable(dims); }` | `src/imagegen.js:1862-1864` | 旧名兼容 = 384 语义 |
| `pickBaseFile`：preferred → acceptable → 原列表三级 | `src/imagegen.js:1871-1886` | 512+ 优先、384~511 次之 |
| 测试同时断言两者 | `tests/image-ref-gate.test.js:64-83` | `:69-82` 逐值断言 383/384/400/512 |

**理由**：双阈值是两个独立函数 + 两个独立常数，不存在「偷换成单一阈值却宣称两者都有」。`dimsUsable` 语义从 512 收敛为 384 属于**有意的旧名兼容迁移**（`:1838-1839` 注释 + `:1861` JSDoc 明示），且 `src/` 内除导出外无其他消费者（grep 全 `src/*.js` 仅命中定义/注释/导出），不会产生口径分裂。**未发现阈值偷换。**

### ② 「剔除不合规参考图」与「参考图不足时报错」是否互斥自洽 —— **PASS**

- `gateRefFiles`（`:2037-2081`）统一返回 `{kept, dropped, notes}`；三类失败（不存在 / 读不出尺寸 / 放大失败或占位图）全部 `dropped.push(...)` 并 `continue`，**不会把 rejects 塞进 kept**（`:2046-2049`、`:2062-2064`、`:2073-2076`）。
- 三条上传分支只推 `gated.kept`：OpenAI `:2451`、万相 `:2587`；方舟取 `og.kept[0]` `:2522`。全文件 `refFiles.push` 仅 2 处，源都是 `gated.kept`，**无 `refFiles.push(outfitFileAbs)` 旁路**（grep 复核）。
- 全部剔除后保持既有报错语义：万相 `:2593-2598` 返回「还没有参考照，画出来不像本人…」并**附加** `refDropped/refNotes`；OpenAI 走无参考图兜底；方舟 `:2496-2500` 同语义。错误文案没被改写，只是多了诊断字段，**不存在语义失真**。
- 低 512 但 ≥384 的图：`:2051-2054` 直接 kept + note，不拦不放大——与「384 是接口硬下限」声明一致，不算「剔除后原样上传」。

### ③ 自愈接入后是否重复上传 / 重复放大 / `.orig` 被覆盖 —— **PASS**

- **互斥分支**：`if (isOpenAI) {...return...}` `:2429` → `if (provider === 'ark') {...return...}` `:2493` → `if (useRef) {...}` `:2553`，三条闸门调用点 `:2450` / `:2516` / `:2584` 一次生成只会走其中一个，**无重复过闸/重复上传**。
- **重复放大**：`upscaleRefFile` 在 `writeBack:false` 时先查 `dst` 且 `mtimeMs >= src` 则复用（`:1987-1995`）；三条调用点均显式 `writeBack:false`，占位图 `min(w,h) < 16` 直接拒（`:1977-1984`），不会反复生成 `.up.*`。
- **`.orig`**：仅 `writeBack:true` 路径 `:2011` 写 `file + '.orig'`，且 `!fs.existsSync` 保证只备份一次；本次三条调用点全部 `writeBack:false`，**不会创建/覆盖用户原件的 `.orig`**。`tests/image-ref-gate.test.js:136` 明确断言无 `.orig`。
- 无逻辑冲突；声明「自愈链路从死代码变为真实调用」属实（`:2066` 唯一真实调用点，`:2782` 导出）。

### ④ friendlyImageError 是否丢失诊断信息 / 过度归因 —— **FAIL（F-L2-1）**

**通过部分**：
- 主事故路径（task FAILED 阶段，`pollTask :319` → `refError` → `:2644`）实测翻译成中文，`rawError` 在 `:2648` 取 `out.rawError || refError`，pollTask 无 `rawError`，故落英文原文——**原文保留成立**。
- 分辨率分支正则 `has(/Error validating image resolution|resolution must be at least/i)`（`:2735`）足够特异；`tests/image-ref-gate.test.js:212-213` 断言 Key 错不会被说成「图太小」，实测 `friendlyImageError('Invalid API-key provided.')` 不含「像素太小」——**无过度归因**。

**失败部分（F-L2-1，medium）**：F1 修复把 `errorIsFinal:true` 打在了**尚未经过 `friendlyImageError` 的半英文分支**上，导致这些分支的唯一一次翻译被上层跳过，用户可见文案从「中文人话 + 下一步引导」降级为「中文前缀 + 裸英文技术词」。逐条核对 captain 点名的 8 条 errorIsFinal 分支：

| 行号 | error 字段 | 是否经过 friendlyImageError | 现版用户可见 | 判定 |
|---|---|---|---|---|
| `:2222` | `没有配图片模型的 Key` | 否 | 纯中文 | OK |
| `:2226` | `没有参考图` | 否 | 纯中文 | OK |
| `:2233` | `参考图上传失败：` + `String(err.message)` | **否** | `参考图上传失败：fetch failed`（半英文） | **缺陷** |
| `:2280-2283` | friendlyImageError 结果 | 是 | 纯中文 | OK |
| `:2285-2289` | friendlyImageError 结果 | 是 | 纯中文 | OK |
| `:2291-2295` | `图生图任务没提交成功：` + msg + oss 路径 | **否** | `图生图任务没提交成功：url error（oss 路径=…）`（半英文） | **缺陷** |
| `:2306` | `连不上图生图服务：` + msg | **否** | `连不上图生图服务：ETIMEDOUT`（半英文） | **缺陷** |
| `:2313` | `图生图任务没提交成功：` + tail | 否 | 纯中文（tail 取 head.message/code 时可能半英文） | 基本 OK |

`finalAlready = out.errorIsFinal === true`（`:2639`）为真时，`:2642-2644` 直接返回 `String(refError||'')`，**不做任何翻译**。于是 `:2233` 的 `fetch failed`、`:2306` 的 `ETIMEDOUT`、`:2291` 的 `url error` 原样进入用户可见文案，且丢失旧行为里的「连不上 通义万相（网络问题或需要代理）」提示与「原文：」可追溯入口。这与 F1 修复自己声明的设计原则（`:2220`「本函数返回的中文文案一律带 errorIsFinal:true —— 它们是本层已经组织好的中文」、`:2278`「翻译逻辑仍只有 friendlyImageError 一个出处」）**自相矛盾**：这三条分支的文案不是「组织好的中文」，却享受了「已翻译」豁免。

**影响边界**：这三条分支均属网络/上传异常，不在本次 400x300 分辨率事故路径上（本次事故走 `:2285-2289` 或 pollTask，二者均已正确翻译）；属**局部文案回退**，不是阻断性功能失效，但违反内部逻辑自洽，需返工。

### ⑤ 测试断言是否与结论匹配 —— **FAIL（F-L2-2）**

**通过部分**：`tests/image-ref-gate.test.js` 共 9 用例，`:64-83` 明确同时断言 384 与 512（383/384/400/512/511/上限/损坏值），`:85-102` 断言 512 槽位优先于 384槽位，`:104-196` 覆盖合规放行/400x300 自愈/1x1 剔除/损坏文件/allowUpscale=false，`:198-224` 覆盖分辨率翻译与 Key 错不误判。**不存在「只测 512 却宣称覆盖 384」**。

**失败部分（F-L2-2，medium）**：captain 新增的 2 条 F1 回归测试中，**401 那条（`:313-340`）在旧的错误代码上也会全部通过，抓不住它声称要抓的缺陷**：

- 断言 1 `:332` `assert.match(err, /不认|Key/i)` —— 旧代码二次翻译后仍含「不认/Key」，通过。
- 断言 2 `:333-334` `hits = err.match(/通义万相[^。]{0,4}报错/g)` ≤1 —— 旧代码二次翻译走的是 Key 分支、文案里根本不出现「通义万相 报错」，`hits===0`，通过。
- 断言 3 `:335` `assert.match(rawError, /Invalid API-key/)` —— 旧代码 `rawError` 存的是**第一次翻译串**，而 `friendlyImageError` 会把 `原文：Invalid API-key provided.` 附在中文尾部，故该串**仍含** `Invalid API-key`，通过。

**独立探针实证**（一次性临时脚本，已删除）：按旧代码流程模拟 401，得到 `dup通义万相=4`、`hasDouble原文=false`、`hits报错pattern=0`、`errHas不认OrKey=true`、`oldRawHasInvalidApiKey=true` —— 三条断言全绿。**该用例是「必要条件不充分」，不是有效回归门禁**。相比之下 400 那条（`:274-311`）有效：旧代码模拟得 `dup通义万相=2`、`hasDouble原文=true`、`oldRawHasEnglishResolution=false`，会被 `:297`/`:299`/`:304` 抓下。

另注：`tests/image-dual-ref.test.js` 与 `image-ref-gate.test.js` 合并跑时首次出现一次 `参考图上传失败：fetch failed` 致 1 例失败，单独跑与重跑均 16/16 通过——mock 服务存在时序抖动（flaky），与本次逻辑无关，但回归门禁应避免偶发失败掩盖真实问题。

### ⑥ 结论范围 > 证据覆盖 —— **PASS**

- 实现日志 `_audit-refine/i2i-fix-impl-log.md:25` 结论「问题只在 outfit 服装图」有 §0 全部图片实测尺寸支撑（人物底图 683x512/960x640、场景 1536x960 均合规），**范围与证据匹配**。
- 验证报告 `_audit-refine/i2i-fix-verify.md:112` 用「三处（OpenAI / 万相 / 方舟）全部已加闸门，无遗漏旁路」措辞，逐行核查属实；**未出现「所有参考图已修复」这类超范围声明**（对 impl/verify 两份全文 grep「所有参考/全部参考/所有图/彻底/根除」等=0 命中）。
- 能力边界如实披露：方舟分支只对 outfit 过闸门（`:2516`），人物/场景 ref 仍走原路径（`:2355`/`:2488`），但日志明确写「人物三视图不动（主路径，尺寸合规）」，**没有把 outfit 局部修复说成全 ref 类型覆盖**。
- 实现日志 `:145-149`、验证报告 `:233-235` 均如实标注「无法确认真实联网出图/放大后相似度」，**未把未验证信息写成已验证结论**。

---

## 2. captain 追加四问的独立回答

**问 1：errorIsFinal 是否堵死所有重复翻译路径？** —— **堵死了 wan 提交阶段这条，其他路径原本就不重复**。
- wan 提交阶段 8 条分支全部带标记，`finalAlready` 生效，无二次翻译。`:2316`（没拿到 task_id）未带标记，但上层只翻一次（friendlyImageError 无匹配 → 兜底「通义万相 报错：…」），不构成套娃。
- pollTask FAILED（`:319`）不带标记 → 上层 `:2644` 翻一次，正确；这正是本次事故路径。
- 方舟：`generatePortrait :2547` 对 `arkRes.error` 翻一次，`generateArkImage` 内部不翻，**无层层包装**。`generateImage :583` 的 ark 分支是另一函数，单次翻译。
- OpenAI：`:2458 openaiEditError = out.error` → `:2489 resText.refError = openaiEditError`，**根本不调 friendlyImageError**，无重复。
- textFallbackAllowed=true 时 i2i 失败落到 `:2663 generateImage`，`refError` 只作为 `:2672` 元数据回传不展示，无重复翻译。
- 结论：**不存在其他分支各自翻两次的问题**；唯一遗留是 `:2316` 未带标记但影响可忽略。

**问 2：会不会「该翻的没翻」、用户只看到英文？** —— **会，但不是纯英文，是半英文降级（即 F-L2-1）**。详见 §1④ 表格：`:2233`/`:2306`/`:2291-2295` 三条分支打了 `errorIsFinal` 却没先过 `friendlyImageError`，用户看到 `参考图上传失败：fetch failed` / `连不上图生图服务：ETIMEDOUT` / `…：url error（oss 路径=…）`。纯英文分支不存在（都有中文前缀），但「网络问题或需要代理」等人话提示与「原文：」入口丢失。**建议将这三条也接入 friendlyImageError（带 rawError=上游原文）后再打标记**，与 `:2280-2289` 保持一致。

**问 3：finalAlready 时缺少「可稍后再试/不用参考图」引导语是否合理？** —— **合理，不算功能回退**。因为 `finalAlready` 只由「提交层已用 friendlyImageError 翻过」的分支触发，其文案自身已含可执行下一步（分辨率分支「换一张更大的参考照…重新导出成大图」、Key 分支「去控制台换 Key / 设环境变量」、额度分支「充值或换一家」），通用尾巴是冗余。对 `:2222`/`:2226` 这类纯中文但没走 friendlyImageError 的分支，缺少引导语属既有文案水平，非本次新增回退。

**问 4：回归测试是否真能抓住原缺陷？** —— **400 那条能，401 那条不能**（即 F-L2-2）。必要/充分性分析见 §1⑤。旧代码模拟下 401 用例三条断言全绿，需补强：
- 加 `assert.ok(!/原文：.*原文：/.test(err))`（旧代码失败、新代码通过）；
- 加 `assert.ok(!/[\u4e00-\u9fa5]/.test(String(r.rawError||'')))`（旧 rawError 含中文、新 rawError 为纯英文 `Invalid API-key provided.`）；
- 或把 `dup` 计数从 ≤1 收紧为对 401 文案的 `通义万相` 出现次数 ≤2（旧 4 次、新 2 次）。

---

## 3. 两类重点问题的明确判定

- **阈值偷换**：**未发生（PASS）**。`REF_HARD_MIN_DIM=384` 与 `REF_PREFERRED_DIM=512` 是两个独立常数 + 两个独立判定函数，`pickBaseFile` 三级优选，`dimsUsable` 仅作旧名别名且全 `src/` 无其他消费者。证据：`src/imagegen.js:1841-1886`、`tests/image-ref-gate.test.js:64-102`、grep 33 处命中逐条核对。
- **结论范围 > 证据覆盖**：**未发生（PASS）**。所有「三处闸门」「问题只在 outfit」「人物/场景合规」的结论均有逐文件实测或逐行代码支撑；两份交付文档对未验证项（真实联网出图、放大后相似度）明确标注「无法确认」，未越界宣称。证据：`_audit-refine/i2i-fix-impl-log.md:12-25,143-149`、`_audit-refine/i2i-fix-verify.md:231-235`。

---

## 4. 返工清单（FAIL 项，需上一级处理后再审）

| 编号 | 级别 | 位置 | 问题 | 要求修复 |
|---|---|---|---|---|
| **F-L2-1** | medium | `src/imagegen.js:2233`、`:2291-2295`、`:2306` | 三条分支打了 `errorIsFinal:true` 但 error 未经 friendlyImageError，唯一翻译被 `:2642-2644` 跳过，用户看到半英文且丢失人话引导 | 二选一：① 在这些分支先 `error: friendlyImageError(<原文>, {provider:'dashscope'})` 并 `rawError: String(原文)`，再带 `errorIsFinal:true`（与 `:2280-2289` 一致）；② 去掉这些分支的 `errorIsFinal`，让上层 `:2644` 统一翻一次。修后重跑 7 个 image 测试文件 |
| **F-L2-2** | medium | `tests/image-dual-ref.test.js:313-340` | 401 回归用例三条断言在旧代码上全通过，抓不住缺陷；文档声称「rawError 不含中文」但用例未断言 | 补 `!/原文：.*原文：/` 与 `!/[\u4e00-\u9fa5]/.test(rawError)` 两条断言（或收紧通义万相计数），并用旧逻辑手算/探针确认新断言能 fail |

**不阻断项（登记，不必本轮返工）**：`src/imagegen.js:2316` 未带 `errorIsFinal`（只翻一次、无套娃，可后续统一）；`tests/image-dual-ref.test.js` mock 服务偶发 `fetch failed` 抖动。

---

## 5. 验证动作（本报告自身）

```
node --check src/imagegen.js                                  exit=0
node --test tests/image-ref-gate.test.js                      tests 9  pass 9  fail 0
node --test tests/image-dual-ref.test.js                      tests 7  pass 7  fail 0
node --test tests/image-ref-gate.test.js tests/image-dual-ref.test.js（重跑）  tests 16 pass 16 fail 0
```
旧代码行为由一次性临时探针脚本按 `friendlyImageError` 真实函数模拟（400/401 两种上游报文），数字见 §1④⑤；探针脚本 `_audit-refine/_l2_probe_tmp.js`、`_audit-refine/_l2_probe2.js` **均已删除**，无残留。审核全程只读，未改 `src/`、`tests/`、`data/`、`config.json`；仅在本报告所述 in-scope 路径 `_audit-refine/` 写入本报告。

---

## 6. 总体结论

| 项 | 判定 |
|---|---|
| ① 双阈值一致性 | PASS |
| ② 剔除/报错互斥自洽 | PASS |
| ③ 重复上传/放大/.orig | PASS |
| ④ 错误翻译与诊断保留 | **FAIL**（F-L2-1） |
| ⑤ 测试断言匹配结论 | **FAIL**（F-L2-2） |
| ⑥ 结论范围 vs 证据 | PASS |
| 阈值偷换专项 | PASS（未发生） |
| 结论范围 > 证据专项 | PASS（未发生） |
| **总体** | **FAIL —— 需返工 F-L2-1、F-L2-2 后重审** |

两项 FAIL 均为 medium、不落在本次 400x300 分辨率事故主路径上，但按既定三级审核门禁「任一不通过则返回上一级返工」，本轮不予放行。

---
---

# 第 2 轮审核（t8）：F-L2-1 / F-L2-2 返工复核

**审核员** audit-l2-logic（只读独立复核，不采信 captain 的自述结论）
**时间** 2026-12-14 09:35–09:55 (+08:00)
**审核基线** 当前文件 `src/imagegen.js`（2827 行，F-L2-1 / F-L2-2 返工后；行号整体下移，全部按现版重读）
**总体结论** **PASS** —— a/b/c/d 四问全部通过，F-L2-1 与 F-L2-2 均已有效修复；另登记 3 条**不阻断**的低级观察（见 §2.5）。

> 方法说明：本轮**自己写了独立探针**（`_audit-refine/_l2_t8_probe.js`、`_l2_t8_probe2.js`，运行后已删除），未直接采用 captain 的 `_probe_401.js` 结论；所有判定以现版文件实读 + 独立复跑为准。

## 2.1 问 a：是否仍有 errorIsFinal 分支暴露英文/半英文 —— **PASS**

逐条核对 captain 点名的 9 条带 `errorIsFinal:true` 的分支（现版行号）：

| 分支 | 行号 | error 文案构成 | 是否先过 friendlyImageError | 用户可见 | 判定 |
|---|---|---|---|---|---|
| 没配 Key | `:2224` | 纯中文常量 | 不需要 | `没有配图片模型的 Key` | OK |
| 没参考图 | `:2228` | 纯中文常量 | 不需要 | `没有参考图（这次没拿到任何可用作底图的图）` | OK |
| 参考图上传失败 | `:2239-2241` | `'参考图上传失败：' + friendlyImageError(rawMsg)` | **是**，`:2236` 取 raw，`rawError: rawMsg` | `参考图上传失败：连不上 通义万相（网络问题或需要代理）…原文：connect ECONNREFUSED…` | OK |
| 401/403 | `:2288-2291` | `friendlyImageError(msg)` | 是 | `这把 Key 通义万相 不认…原文：Invalid API-key provided.` | OK |
| 非 url error | `:2294-2297` | `friendlyImageError('图生图任务没提交成功：' + msg)` | 是 | 中文前缀 + 翻译/兜底 | OK |
| url error 重试用尽 | `:2299-2307` | `'…：' + friendlyImageError(msg) + '（oss 路径=…）'` | 是 | 中文前缀 + 翻译 + oss 路径 | OK |
| 网络异常 | `:2319-2323` | `'连不上图生图服务：' + friendlyImageError(msg)` | 是 | 中文前缀 + 翻译 | OK |
| 拿不到 task_id | `:2330-2334` | `'…：' + friendlyImageError(tail)` | 是，`:2329` tail 兜底中文 | 中文前缀 + 翻译 | OK |
| task_id 为空 | `:2337` | 纯中文常量（已补「上游没返回任务号，稍后再试」） | 不需要 | 纯中文 | OK |

逐条结论：**9 条中无一条把未经翻译的上游英文/异常英文直接拼进 error**。原来出错的 3 条（上传失败、url error、网络异常）现均已「先翻译再打标记 + 带 rawError」，与 `:2222-2223` 声明的「打了标记的必须已是中文人话」自洽。上层 `finalAlready`（`:2660`、`:2663-2665`）跳过二次翻译现在是安全的。

## 2.2 问 b：401 新判据是否真区分新旧 —— **PASS**

独立探针（按 `friendlyImageError` 真实实现构造 OLD=提交层翻+上层再翻、NEW=打标记只翻一次）输出：

| 判据 | OLD | NEW | 区分力 |
|---|---|---|---|
| `这把 ?Key` ≤1（测试 `:338-339`） | **2 → FAIL** | 1 → PASS | ✅ 区分 |
| 无「图生图没成功」套壳（`:340`） | **命中 → FAIL** | 不命中 → PASS | ✅ 区分 |
| 无双「原文：」（`:341`） | 1 段 → PASS | 1 段 → PASS | ❌ 区分不了（二次翻译的第 2 段原文被 `:2723` 截到 90 字时截掉） |
| `rawError` 含 `Invalid API-key`（`:342`） | PASS | PASS | ❌ 区分不了 |
| `rawError` 不含「通义万相」（`:343`） | **含 → FAIL** | 不含 → PASS | ✅ 区分（F1 旧码 rawError 存的是中文翻译串） |

测试实际使用了 3 条可区分判据中的 2 条（`:339`、`:340`）加 `:343`，**足以在旧代码上失败**。 captain 关于「`通义万相` 计数区分不了新旧」的判断经我复算属实（单次 Key 文案天然含 2 次服务名，OLD=4 / NEW=2），改用结构判据是正确的修法。**F-L2-2 已修复。**

## 2.3 问 c：新增上传失败用例是否稳定、旧码是否也过 —— **PASS**

- **稳定性**：`--test-name-pattern='上传参考图失败时也给中文人话'` 连续跑 3 次，均为 `# tests 1 / # pass 1 / # fail 0`，耗时 3.1–3.5 s。用 `:9`（discard 端口，必拒）而非随机端口，无端口占用竞态；`uploadRefToOss` 的 `withRetry`（`:2136-2150`）3 次重试含固定 600/1800 ms 退避，耗时可控且对「连接被拒」是确定性结果，不存在 flaky 风险。
- **旧码也会过吗**：**不会**。用真实 `http.request` 打到 `127.0.0.1:9` 拿到底层异常原文 `connect ECONNREFUSED 127.0.0.1:9`：
  - F-L2-1 旧码文案 = `参考图上传失败：connect ECONNREFUSED 127.0.0.1:9` → 断言 `:375` `/连不上|网络问题|代理|通义万相/` **为 false → FAIL**，用例抓住缺陷。
  - 现版文案 = `参考图上传失败：连不上 通义万相（网络问题或需要代理）…原文：connect ECONNREFUSED…` → 通过；`rawError` 保留 `connect ECONNREFUSED`（`:379` 匹配 `ECONNREFUSED`）成立。
  - 结论：这条新增用例有效，补上了 t6 时缺失的 F-L2-1 门禁。

## 2.4 问 d：t6 判 PASS 的 4 项返工后是否仍成立 —— **PASS（4/4 按现版行号重核）**

| t6 项 | 现版证据 | 重核结论 |
|---|---|---|
| ① 双阈值并存 | `:1841-1847` 四常数、`:1849/:1855/:1862/:1871` 四函数均未变 | PASS，无阈值偷换 |
| ② 剔除/报错互斥 | `gateRefFiles :2037-2081` 只推 dropped/kept；`refFiles.push` 仅 `:2472`/`:2608`（源 `gated.kept`），方舟 `:2543` 取 `og.kept[0]`；全文件无 `push(outfitFileAbs)` 旁路 | PASS |
| ③ 无重复上传/放大/.orig 覆盖 | 三分支互斥 return（openai `:2512`、ark `:2570`）；`gateRefFiles :2066` 唯一自愈调用点；复用检查 `:1987-1995`；`.orig` 仅 `:2011` 且 `writeBack:true` 才写，三处调用均 `writeBack:false`（`:2471`/`:2537-2539`/`:2605`） | PASS |
| ⑥ 结论范围未超证据 | 实现日志 §0/§4 仍如实写「问题只在 outfit」「无法确认真实联网出图」；全文 grep 无「所有参考图/根除/彻底解决」类超范围措辞 | PASS |

**两类专项仍成立**：阈值偷换=未发生；结论范围 > 证据=未发生。

## 2.5 低级观察（不阻断，登记备查）

1. `:2319-2323` 网络异常文案为「连不上图生图服务：连不上 通义万相（网络问题或需要代理）…」——两个「连不上」叠用略啰嗦，但**均为中文、语义无误**，非英文暴露，不影响放行。建议后续把外层前缀改为「提交请求时出错：」。
2. 上传用例的断言 `:372` 正则 `/参考图上传失败：\s*(fetch failed|ECONNREFUSED|…)/` 对真实 Node 错误 `connect ECONNREFUSED…` 因多了 `connect ` 前缀**匹配不到**，这条断言本身「没牙」；真正抓住旧代码的是 `:375` 人话断言。建议把 `connect\s+` 加进备选以增强意图一致性（不阻断：用例整体有效）。
3. `friendlyImageError` 兜底 `${provLabel} 报错：${s}`（`:2766`）在未知英文错误时仍是「中文标签 + 英文原文」——这是 `:2713` 明示的信息保留设计，且对所有路径（含上层翻译路径）一致，**不是 errorIsFinal 引入的回归**，不判 defect。

## 2.6 本轮验证动作

```
node --check src/imagegen.js                                   exit=0
node --test <10 个 image*.test.js（排除 websearch-image）>       tests 132  pass 132  fail 0
node --test image-dual-ref + image-ref-gate                    tests 17   pass 17   fail 0
上传失败用例单独重跑 ×3                                          每次 1 pass / 0 fail（3.1–3.5 s）
独立探针 ×2（401 新旧判据 / 真实端口异常）                         输出见 §2.2、§2.3
```

 captain 报的数字「7 文件 82 pass / 其余 106 文件 1277 pass」与我跑的 10 文件 132 pass 口径不同（文件筛选范围差异），但**均无失败**，不影响结论。探针与临时 TAP 日志已全部删除（`_audit-refine/_l2_t8*` 残留 = 0）；本轮只读，未改 `src/`、`tests/`、`data/`、`config.json`。

## 2.7 第 2 轮结论表

| 判定项 | 结论 |
|---|---|
| a) errorIsFinal 分支英文暴露 | PASS |
| b) 401 新判据区分新旧 | PASS |
| c) 上传用例稳定 / 旧码不过 | PASS |
| d) t6 四项 PASS 仍成立 | PASS |
| F-L2-1 返工 | 已修复 |
| F-L2-2 返工 | 已修复 |
| **总体** | **PASS —— 同意放行** |
