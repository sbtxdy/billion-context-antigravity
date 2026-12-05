# 模块规格：核心压缩内核与大内容存取（compression-kernel-ccr）

- **管辖范围**：`billion-context-patched/kernel/src/`、`billion-context-patched/src/absorb.ts`、`billion-context-patched/src/acp-status.ts`、`billion-context-patched/src/image-rescale.ts`、`billion-context-patched/src/image-restore.ts`

## 核心职责与不可违反不变量

1. **三层不可变压缩/解压与配对保护**：
   - `compress` 按解析边界成块（倒序范围自动归一化）并依三级合并配置按需注入 `anchoredSummary`、`selfCompactRubric` 与 `languagePreservation`；同批多区间跨 tool/reasoning 配对接缝时遵循先到先得，后序区间仅剔除已归属同批 sibling 块的重叠消息而不将其误判为 `#1592` re-fold 吞噬；`decompress` 以不可变状态停用目标块并级联处理嵌套血缘。
   - 所有块状态变更必须维持 `tool_use`/`tool_result` 与 `reasoning`/`thinking` 配对完整，并严格尊重近期保护窗口。
2. **无损 CCR 内容仓库、报错豁免与确定性预览**：
   - `storeOriginal` / `retrieveByRef` 对相同文本按内容哈希去重、同 `ref` 遵循 append-only 先写先得，还原后与原件 SHA-256 100% 一致。
   - 开启 `exemptErrors: true` 时豁免构建/测试/非零退出及 `>128KB` 结构化 JSON 尾部 6 类报错键（正常代码读取、通过日志与 `"ok": true` 负例不误判）。
   - `previewMode: "structured"` 严守 `maxPreviewChars`（默认 `600`）与 `maxPreviewLines`（默认 `12`），确定性归类为 `json`/`diff`/`code`/`log`/`prose`；JSON 数组/对象与 JSONL（`>= 5` 对象且 `>= 90%` 有效）自动推断紧凑 Schema 并附 `[idx]`/`L<n>` 置顶异常项（对 `"0 errors"`/`"error-free"` 等良性短语零误报）；`classifyKind` 补充识别 Antigravity `run_command`/`view_file`，`extractCommand` 在小写标准字段之后兜底识别 `CommandLine`/`Path`/`AbsolutePath`/`TargetFile`/`file_path`/`filePath`/`Query`/`Url` 并附 `:StartLine-EndLine` 与保尾截断。
3. **切片回读、重复伴随导出与延迟投递**：
   - `acp_retrieve` 传入 `lineStart`/`lineEnd`/`pattern` 时突破 `inlineTokenLimit`（可通过 `compress.ccr.retrieveInlineTokens` 三级配置）直接内联返回切片。
   - 对超大条目的有效非越界切片命中自第 3 次（按 `(session, ref, entry.hash)` 计数）起开启按会话目录隔离（`retrieve/text/<dir>/<ref>.txt`）的 `0600` 完整原文伴随导出，并在 `</acp-retrieved>` 外附 `<acp-retrieved-file>` 指针；写盘失败时切片平滑降级纯内联，非切片整文导出失败仍显式返回 `FAILED`；同会话精确重复调用 `(ref, sliceArgs)` 无论条目大小均自第 2 次起渐进告警（越界切片或已伴随导出时跳过提示），达 `5x` 硬熔断（`EXACT_REPEAT_RETRIEVE_BLOCK_THRESHOLD`，随 `resetSessionCompression` 重置），`runCompressLoop` 对同轮重复无失败 `acp_retrieve` 直接短路复用。
   - 单轮同时发起真实工具与代理检索时延迟至下一轮按 `WC-018` 挂载尾部（保留 `toolName`、在次轮 `compress`/可重试故障中保队，不可重试失败/驱逐区分真实与合成 `ref` 纠错提示）；`assignRefs` / `stampTimestamps` 跳过宿主出站合成 `acp_*` 前缀（保留 `acp_summary_`），宿主视图与审计统一先行过滤。
4. **即时吸收（Absorb）、常规护栏与延迟紧急截断**：
   - `appendAbsorbPrompts` 幂等跳过保护/排除工具（`mediaOnly: false` 时仍豁免含媒体短结果）；代理通道支持 `absorbViewMode: "inline-summary"`（就地保留摘要与原 `tool-call` 签名，剥离普通及 CCR 占位携带的重媒体并保持 `acp_retrieve` 句柄、执行敏感词脱敏），按每图 `[1024, 2805]` 有界估算避免误报与重复记账，Google 出站编码器同步投影 `emergencyTruncate` 与 `[ACP absorb]`。
   - 内核支持 `minRoutineUsagePct` 与 `ignoredGrowthBackoffMultiplier` 常规提醒护栏及 `deferNewEmergencyTruncate` + `applyDeferredEmergencyTruncate` 延迟截断接口；折叠后保留早于最早活跃折叠点的 `emergencyTruncateLatch` 条目，防止冻结前缀弹回引发 `I2` 改写。
   - `ProcessTurnInput` 支持可选 `pendingTokenScale`（钳制 `[0.5, 2.5]`，默认 `1`）与 `inboundDeltaProjection: { knownIds, scale? }`（仅在 `knownIds` 非空且与入站消息有交集时，于 `ccrStoreNode`/`viewLatchNode` 之后计算非合成新增消息的 post-CCR 增量并乘以钳制 `scale`，产出 `effectiveTokenCount` 与 `projectedInboundDelta` 供给 `nudgeNode` 与未显式覆写的 `emergencyTruncateNode`）；`pendingTokenScale` 仅用于 `decideNudge` 门槛比较，绝不改写 `<acp>` 标签、`tokenSnapshot`、原始 `breakdown.pendingT1` 或 `lastT1FirePending`（保持前缀缓存与 `#5698` 收获率同量纲）。
5. **图片缩放、多图索引与非图保护**：
   - 单图重编码节省 `< 20%` 保持原图，内容哈希缓存保证同历史出站字节稳定；依赖可选包 `jimp` 缺包或解码失败安全退回原图不中断对话。
   - 跨协议支持 `mNNNNN` 与 `mNNNNN[-k]` 精确索引、缩放与恢复（重复字节不误判歧义、`snake_case` `inline_data`/`file_data` 与驼峰一致）；`rescaleGoogle` 为 `imagePart` 产出同角色邻接 `acp_imgnote_<id>` 保持 `[bili][resized]` 提示。
   - 仅将 `image/*` 及缺省 MIME 的 `inlineData` 视为可归档图片；显式非图 `inlineData`（如 `application/pdf`、`audio/*`）原样透传、不占多图序号、不写入 `retrieve/img/` 并固定为 `BLOCKED_REF` 不可恢复保护。
6. **子包构建约束**：`acp-kernel` 保持纯内核零宿主/文件系统/网络 I/O；修改 `kernel/src/` 后必须先重编内核再执行主包类型检查、打包或直跑主包单测。

## 明确不做什么（Non-Goals）

- `acp-kernel` 保持纯内核形态，不直接依赖具体宿主进程、文件系统 I/O、数据库驱动或网络请求。
- 不对显式 `excludeTools`（如 `bili-antigravity.json` 中的 `read_file`/`edit_file` 等）执行默认入站 CCR 替换。
- 不保留零引用的 `kernel/src/filter/*`、`rebuild.ts`、`transform-channel.ts`、`wire/{mirror,compress-detect,formats}.ts`、`persist/state-merge.ts`、`rules.ts`、`block-ops.ts` 与未启用的 `bm25`/`fuzzy`/`hybrid`/`semantic` 搜索算法（`search_context` 默认并固定使用 `substring` 算法）。
- 不在无 `imageRef` 或非法参数时静默降级为列出全部图片。
- 不在没有压缩收益的情况下强行重编码破坏清晰度。
- 不重排内核批量 `compress` 预检与 `#4521` no-op / `minCompressRange`（含 `refold` 搭便车）的多阶段执行顺序，避免波及既有压缩语义。

## 核心验证入口

- `npm --prefix kernel test`（工作目录：`billion-context-patched/`）
- `billion-context-patched/kernel/tests/compress.test.ts`
- `billion-context-patched/kernel/tests/decompress-report.test.ts`
- `billion-context-patched/kernel/tests/ccr.test.ts`
- `billion-context-patched/kernel/tests/ccr-preview.test.ts`
- `billion-context-patched/kernel/tests/absorb.test.ts`
- `billion-context-patched/kernel/tests/prompts.test.ts`
- `billion-context-patched/kernel/tests/wire-google.test.ts`
- `billion-context-patched/kernel/tests/routine-nudge-guard.test.ts`
- `billion-context-patched/kernel/tests/media-payload.test.ts`
- `billion-context-patched/kernel/tests/issue3939-truncate-latch.test.ts`
- `billion-context-patched/tests/ccr-v2.test.ts`
- `billion-context-patched/tests/absorb.test.ts`
- `billion-context-patched/tests/image-restore.test.ts`
- `billion-context-patched/tests/issue3400-image-rescale.test.ts`
- `billion-context-patched/tests/decompress-image-ref-dispatch.test.ts`
- `billion-context-patched/tests/image-ref-byte-match.test.ts`
- `billion-context-patched/tests/store.test.ts`
- `billion-context-patched/tests/session-loop-and-latch-stability.test.ts`
- `billion-context-patched/tests/session-gc-companions.test.ts`
- `billion-context-patched/tests/lossless-cache-integrity.test.ts`
- `billion-context-patched/tests/batch-prune-idle-snip.test.ts`
