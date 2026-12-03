# 模块规格：核心压缩内核与大内容存取（compression-kernel-ccr）

- **状态**：现状基准（Baseline）
- **管辖范围**：`billion-context-patched/kernel/src/`（`compress.ts`、`decompress.ts`、`ccr.ts`、`ccr-preview.ts`、`content-store.ts`、`absorb.ts`、`compression-rules.ts`、`prompts.ts` 等）、`billion-context-patched/src/absorb.ts`、`billion-context-patched/src/acp-status.ts`、`billion-context-patched/src/image-rescale.ts`、`billion-context-patched/src/image-restore.ts`。

## 1. 解决什么问题（Problem）

在有限的模型上下文窗口内支撑超长单会话持续运行：通过三层模型驱动压缩/解压控制上下文膨胀，把超大工具结果无损存入内容仓库并仅在对话中留短小结构化预览，同时豁免报错日志以保护排错现场、支持按行号或正则精准切片回读，并压缩大图片体积且保留随时恢复原图的能力。

## 2. 可量化达标标准（Quantifiable Metrics）

- **无损归档还原率 100%**：存入 CCR 内容仓库的原始工具输出经 `retrieveByRef` 还原后与原件 SHA-256 100% 一致；同一 `ref` 遵循 append-only 先写先得，相同文本按内容哈希去重存储。
- **报错现场零吞没**：开启 `exemptErrors: true` 时，构建/测试/非零退出/JSON 报错输出 100% 豁免替换，保留原文在上下文中；正常代码读取与通过日志不误判为报错。
- **结构化预览边界确定**：开启 `previewMode: "structured"` 时，预览严格控制在 `maxPreviewChars`（默认 `600`）与 `maxPreviewLines`（默认 `12`）内，确定性归类为 `json` / `diff` / `code` / `log` / `prose` 5 类。
- **切片回读可用性 100%**：`acp_retrieve` 在传入 `lineStart`/`lineEnd` 或 `pattern` 时，即使原文总长度超过 `inlineTokenLimit` 仍可直接内联返回命中切片。
- **图片缩放收益与稳定度**：单图重编码节省体积 `< 20%` 时保留原图；同图经内容哈希缓存仅编码一次，相同历史下多轮出站图片字节 100% 一致。

## 3. 使用场景（Scenarios）

1. **三层压缩与按需解压**：模型调用 `compress` 将已消费的消息范围折叠为 T1/T2 摘要块，后续需要精确细节时调用 `decompress` 逐层恢复、全量恢复或仅恢复指定区间。
2. **大工具输出归档与切片回读**：超大日志/JSON/代码查询结果触发 CCR 入库并在对话里替换为结构化预览占位符；模型随后通过 `acp_retrieve(ref, lineStart, lineEnd, pattern)` 仅拉回所需片段。
3. **排错日志自动豁免**：构建报错、单测失败或非零退出码输出即使很大，在 `exemptErrors: true` 下也直接保留完整报错现场，不藏进占位符。
4. **即时吸收（Absorb）与图片缩放/原图恢复**：大工具输出或媒体消息附带吸收指引，吸收后净收益只记账一次；大图片自动降采样省 Token，需要像素级细节时通过 `acp_read_original_image` 或 `decompress(imageRef)` 按 `mNNNNN` 找回原图。

## 4. 验收条件（Acceptance Criteria）

- **AC-1 压缩成块、范围裁剪与不可变解压**：压缩按解析边界创建 T1 块并注入摘要，倒序范围自动归一化并记录说明；解压以不可变状态停用目标块并级联处理嵌套血缘。
  - 校验：`billion-context-patched/kernel/tests/compress.test.ts` → `applyCompression creates a T1 block covering the resolved range`、`prune after applyCompression removes covered messages and injects summary`、`resolveBoundaries normalizes reversed refs and records a transparency note`；`billion-context-patched/kernel/tests/decompress-report.test.ts` → `deactivateBlock returns new state with target inactive (immutable)`、`deactivateBlock deep cascades through nested lineage`
- **AC-2 CCR 内容仓库去重、先写先得与折叠期无损入库**：原件往返一致、相同内容去重、同 `ref` 先写先得；折叠时自动将覆盖原文归档并支持区间临时注入解压。
  - 校验：`billion-context-patched/kernel/tests/ccr.test.ts` → `storeOriginal + retrieveByRef round-trip`、`store dedups identical content across refs (content-addressed)`、`store is append-only per ref: first write wins`；`billion-context-patched/tests/ccr-v2.test.ts` → `CCR v2 fold-time storing: folded originals land in the content store`、`CCR v2 range decompress: restores only the span via ephemeral injection`
- **AC-3 报错豁免、5 类结构化预览与切片拉取**：报错检测准确捕获构建/测试/JSON 失败且不误伤正常代码与通过日志；5 类预览确定性分类；切片拉取不受 `inlineTokenLimit` 整文上限阻断。
  - 校验：`billion-context-patched/kernel/tests/ccr-preview.test.ts` → `detectErrorToolResult catches shell/build/test/JSON failures`、`detectErrorToolResult avoids false positives on source reads and passing logs`、`buildStructuredPreview classifies json, diff, code, log, prose deterministically`、`storeLargeResults honors exemptErrors and structured preview round-trip`、`applyRetrieve supports inline lineStart/lineEnd and pattern slicing even above inlineTokenLimit`
- **AC-4 即时吸收（Absorb）幂等提示与防重记账**：吸收提示跳过受保护/排除工具且不重复追加；执行吸收成功后净省量仅记账一次，非法输入显式失败。
  - 校验：`billion-context-patched/kernel/tests/absorb.test.ts` → `appendAbsorbPrompts: skips ACP tools, protected tools, and excluded tools`、`appendAbsorbPrompts: never double-appends (idempotent marker check)`；`billion-context-patched/tests/absorb.test.ts` → `executeAbsorb: success records absorption, credits net exactly once`
- **AC-5 图片重缩放收益门槛、字节稳定与原图恢复**：收益 `< 20%` 保持原图、多轮出站字节一致；入站图片跨四协议按 `mNNNNN` 建索引，指定 `imageRef` 路由至原图恢复模式。
  - 校验：`billion-context-patched/tests/issue3400-image-rescale.test.ts` → `low-benefit image kept (re-encode saves <20% → keep-smaller)`、`byte-stable: same history → identical outbound bytes across cache states`；`billion-context-patched/tests/image-restore.test.ts` → `buildIncomingImageIndex: indexes carried images by mNNNNN ref (all protocols)`；`billion-context-patched/tests/decompress-image-ref-dispatch.test.ts` → `#2626: a concrete mNNNNN imageRef still routes to image mode (no index → image failure, not text)`
- **AC-6 基础提示词与常量契约**：默认规则常量一致、语言保留默认关闭按需开启。
  - 校验：`billion-context-patched/kernel/tests/prompts.test.ts` → `defaultPrompts mirrors the verbatim rule constants`、`languagePreservation: true appends the rule to all canonical rules (#493)`
- **AC-7 锚点槽位增量摘要与自压缩触发准绳开关**：`anchoredSummary` 与 `selfCompactRubric` 启用/关闭及三级配置合并时分别按配置注入或省略对应压缩指导段。
  - 校验：`billion-context-patched/tests/batch-prune-idle-snip.test.ts` → `AC-C2: anchoredSummary and selfCompactRubric toggles inject/omit sections across merge levels`
- **AC-8 并发真实工具与代理检索结果的下一轮可靠投递**：单轮模型同时发起真实工具调用与 `acp_retrieve`/`search_context`/`decompress`/`acp_read_original_image` 等代理工具调用时，代理不丢弃待投递正文与原图，而是延迟并按 Google `WC-018` 顺序挂载到下一轮尾部用户消息（保留延迟原图 `toolName` 防止 Round 2 重压缩时被二次缩略）；若下一轮 Round 1 紧接着触发 `compress`/`absorb` 重渲染仍完整保留；可重试上游故障（`429`/`5xx`/断网/熔断）保队待重试，不可重试 `4xx`/超 TTL/满队驱逐则记录告警、递增丢弃计数并区分真实 `mNNNNN` CCR 引用与内部合成延迟引用生成纠错提示。
  - 校验：`billion-context-patched/tests/lossless-cache-integrity.test.ts` → `AC-2: parallel real tool + acp_retrieve defers retrieved content to next turn with WC-018 order and zero invariant-judge warnings`、`P0 #1: deferred retrieval survives Turn 2 in-loop compress + refreshFolded into Round 2`、`P0 #2 & P1 #5/#7: deferredProxy retry/drop observability, pre-upgrade batchPrune baseline, and reachesTarget floor`；`billion-context-patched/tests/image-restore.test.ts` → `AC-C3: deferred original image preserves toolName on attachedTailMessages and renderRetrievalNotes separates synthetic refs`
- **AC-9 Google 出站编码器完整投影内核截断与吸收提示**：当内核对工具结果执行紧急截断（`emergencyTruncate`）或追加即时吸收提示（`[ACP absorb]`）时，Google 出站编码器同步投影到 `functionResponse.response`，保留其余元数据字段、`name`/`id` 与内联媒体 `parts`，且不改写未触发的原始报文。
  - 校验：`billion-context-patched/kernel/tests/wire-google.test.ts` → `AC-C1: toolResultParts projects emergencyTruncate and absorb prompt onto functionResponse.response while keeping parts`
- **AC-10 常规提醒起跳水位下限与忽略退避护栏**：内核支持可选 `nudge.minRoutineUsagePct`（`[0, 1]`）与 `nudge.ignoredGrowthBackoffMultiplier`（`≥ 1`），默认关闭保持逐字节向后兼容。启用 `minRoutineUsagePct` 后，低于该水位的非压力常规提醒（含首见大块、回补债务与 T1/T2/T3 块数/质量触发）全部静默拦截并在 `breakdown` 暴露 `routineUsageHeld`（临界百分比舍入相等时自动保留 1 位小数）；启用 `ignoredGrowthBackoffMultiplier` 后，存在未响应在途提醒时非压力常规增长门槛与 T2/T3 冷却按倍率放大并在 `breakdown` 暴露 `ignoredBackoff`，执行 `applyCompression` 立即复位；`OVER-LIMIT`、`EMERGENCY` 与 `emergencyTruncate` 完全豁免。
  - 校验：`billion-context-patched/kernel/tests/routine-nudge-guard.test.ts` → `AC-1: minRoutineUsagePct suppresses routine T1 below threshold and fires at/above threshold`、`AC-1: minRoutineUsagePct holds first-sight and backlog-drain below threshold, never blocks OVER-LIMIT/EMERGENCY`、`AC-2: ignoredGrowthBackoffMultiplier doubles routine growthFloor while pending, resets after applyCompression, and never blocks pressure band`、`AC-2: ignoredGrowthBackoffMultiplier applies to T2 cadence while pending`、`AC-3: validateConfig accepts valid routine guard fields and rejects invalid values`
- **AC-11 代理模式 `inline-summary` 就地摘要留存、媒体 Token 估算校准与摘要脱敏**：内核 `hideAbsorbedMessages` / `processTurn` 支持 `absorbViewMode: "inline-summary"`（默认仍为 `"drop-pair"` 兼容插件模式），保留原 `tool-call` 及其并行调用与 `thoughtSignature`，将已吸收 `tool-result` 就地幂等替换为 `[ACP absorbed <ref>]\n<summary>` 并彻底剥离 Google/Anthropic/OpenAI/Responses/内联图片媒体载荷；`viewLatchConfigDigest` 纳入非默认 `absorbViewMode` 以自动释放旧版 `{ hidden: true }` 锁存；`appendAbsorbPrompts` 与 `applyAbsorb` 计入有界图片 Token 估算（每图 `[1024, 2805]` tokens，覆盖 Google `functionResponse.parts`、Responses `content`/`output` 等）并剔除自身尾部提示，按净省量记账且消除正常截图摘要的 `distill harder` 误报（真实臃肿摘要仍告警）；代理侧 `executeAbsorb` 在启用 `compressAudit.redactSecrets` 或 `ingestClean.redactSecrets` 时对落盘摘要执行敏感凭证脱敏。
  - 校验：`billion-context-patched/kernel/tests/absorb.test.ts` → `AC-2: hideAbsorbedMessages(inline-summary) keeps tool-call intact, retains summary in place, and strips Google/image media sidecars idempotently`、`AC-2: processTurn with absorbViewMode=inline-summary retains summary across turns, survives disable, and releases legacy hidden viewLatches`、`AC-3: media-bearing tool result estimates bounded media tokens, avoids false distill-harder warning, and still warns on bloated summary`；`billion-context-patched/tests/absorb.test.ts` → `AC-2 & AC-3: proxy inline-summary executeAbsorb credits net media savings without false warning and survives ingestClean/batchPrune`、`Review regressions: ingestClean preserves [ACP absorb], inline-summary status/uncovered stays aligned, rescale-note continuity passes, secret summary redacts, and strict absorbed judge enforces media strip`
- **AC-12 超大结构化工具尾部报错豁免、多图索引闭环与 Google `snake_case` 媒体一致性**：① `>128KB` 结构化 JSON 在尾部携带 `isError: true`/`ok: false`/非零 `exitCode`（含负值）以及 `rawGoogleParts[].functionResponse.response` 顶层报错字段时，`ccr.exemptErrors: true` 仍可靠豁免，同时正常超大成功 JSON 照常归档。② 单条消息携带多张图片（含 Google `functionResponse.parts` 混排与未缩放首图不偏移后续序号）时，`describeRestorable`、`decompress({ imageRef })`、`acp_read_original_image` 与 `image-rescale` 统一支持 `mNNNNN` 与 `mNNNNN[-k]` 精确往返（越界返回清晰错误、同 `ref` 重复字节不误判歧义、Responses 拆分多图 `imagePart` 核心保持各自单图裸 `ref` 并同步更新 `rawResponseImagePart`）。③ Google `inline_data`/`file_data`（含 `mime_type`/`file_uri`/`video_metadata`）在 `googleToCore`、`hasUnrecoverableMediaPayload`、`extractMediaRefs`、`imageTokensInParsedBody` 与 `imagePlaceholdersForSummary` 中与 `inlineData`/`fileData` 行为完全一致。
  - 校验：`billion-context-patched/kernel/tests/ccr-preview.test.ts` → `AC-H2: >128KB structured JSON with trailing error flags is exempted by CCR exemptErrors`；`billion-context-patched/kernel/tests/wire-google.test.ts` → `AC-H4: google snake_case inline_data / file_data matches camelCase inlineData / fileData across wire, protection, and media-refs`；`billion-context-patched/tests/image-restore.test.ts` → `AC-H4: multi-image describeRestorable handles round-trip through decompress and acp_read_original_image`、`AC-H4: host Google snake_case media fields match camelCase in imageTokensInParsedBody and imagePlaceholdersForSummary`；`billion-context-patched/tests/issue3400-image-rescale.test.ts` → `AC-H4: multi-image Google functionResponse rescale annotates indexed refs and acp_read_original_image fetches each original`、`AC-H4 (reviewer P1): Responses split multi-image user cores rescale own imagePart with bare ref and update rawResponseImagePart`；`billion-context-patched/tests/image-ref-byte-match.test.ts` → `duplicate entries under one ref are not ambiguous`
- **AC-13 重复切片检索自动伴随导出与写盘失败安全降级**：内核 `applyRetrieve`（及 `CompressionCore.retrieve`）支持可选 `exportAlongsideSlice` 与 `repeatCount`（默认关闭，保持常规 1–2 次切片纯内联无导出契约不变）；当启用且目标条目 `tokens >= inlineTokenLimit` 且提供 `exportDir` 时，在保留请求切片正文的同时发射完整原文的 `RetrievalExport` 效果，并在 `</acp-retrieved>` 围栏之外追加 `<acp-retrieved-file>` 路径指针及跨回合临时性/缓存打穿提醒（低于阈值或非法切片不导出）。宿主 `executeRetrieve` 对同一超大 `ref` 自第 `3` 次切片命中起开启伴随导出并落盘 `0600` 文件，若写盘失败则对切片请求平滑降级为纯内联切片（绝不返回失效文件路径），非切片整文导出写盘失败仍显式返回 `FAILED`。
  - 校验：`billion-context-patched/kernel/tests/ccr-preview.test.ts` → `applyRetrieve exportAlongsideSlice exports oversized originals while preserving slice text and skipping small entries`；`billion-context-patched/tests/store.test.ts` → `executeRetrieve: 3rd+ sliced hit on oversized ref auto-exports full original and degrades cleanly if export write fails`

## 5. 明确不做什么（Non-Goals）

- `acp-kernel` 保持纯内核形态，不直接依赖具体宿主进程、文件系统 I/O、数据库驱动或网络请求。
- 不对显式 `excludeTools`（如 `bili-antigravity.json` 中的 `read_file`/`edit_file` 等）执行默认入站 CCR 替换。
- 不保留零引用的 `kernel/src/filter/*`、`rebuild.ts`、`transform-channel.ts`、`wire/{mirror,compress-detect,formats}.ts`、`persist/state-merge.ts`、`rules.ts`、`block-ops.ts` 与未启用的 `bm25`/`fuzzy`/`hybrid`/`semantic` 搜索算法（`search_context` 默认并固定使用 `substring` 算法）。
- 不在无 `imageRef` 或非法参数时静默降级为列出全部图片。
- 不在没有压缩收益的情况下强行重编码破坏清晰度。

## 6. 技术约束（Constraints）

- `billion-context-patched/kernel` 是独立子包（`sideEffects: false`），任何内核源码改动后必须先构建 `kernel`（`npm --prefix kernel run build` 或主目录 `npm run build`），否则主代理 `typecheck` 与打包将引用旧产物。
- 内容仓库操作必须保持幂等与不可变语义，不得在已有 `ref` 上静默覆盖较早写入的原文。
- 压缩块状态变更必须保持消息配对完整（tool_use/tool_result 与 reasoning/thinking 配对不拆散）并尊重最近保护窗口。
- 面向图片缩放依赖可选包 `jimp` 时，缺包或解码失败必须安全退回原图而不得中断对话请求。
