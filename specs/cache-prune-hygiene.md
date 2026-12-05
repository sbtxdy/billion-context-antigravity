# 模块规格：省费裁剪、脱敏与摘要质检（cache-prune-hygiene）

- **管辖范围**：`billion-context-patched/src/batch-prune.ts`、`billion-context-patched/src/ingest-clean.ts`、`billion-context-patched/src/secret-redact.ts`、`billion-context-patched/src/compress-audit.ts`

## 核心职责与不可违反不变量

1. **零额外 LLM 成本与前缀缓存冻结**：所有清洗、脱敏、批量裁剪、日期锚定与 4 维摘要审计均本地确定性执行（0 次外部 LLM 调用）；活区改写必须绑定持久化冻结账本（`cleanedById`、`knownRefsBefore`、`replayBatchPruneCommitted` 等），同一历史前缀多轮重放保持 100% 字节一致。`prepareGoogle` 在 `core.processTurn` 之前对只读副本预重放已提交 `batchPrune.committed` 短桩（保持 `originalMessages` 原文不变，幂等重放 `shed-old-media`），杜绝已剪除工具在 `pendingT1`/推荐区间计算中产生幽灵体积；`applyRanges` 与 `cache-ledger` 对 `#2748` 净收益门禁、循环熔断重置、`shrinkRatio` 及水位抵扣统一采用线上实际字节视图（`ctx.messages` / T1 摘要），仅将 `compressedTokens` 保留为原始覆盖元数据。
2. **无损 `emergency-snip` 优先与经济冷却防线**：
   - Google 通道启用 `batchPrune.enabled + snipEnabled` 且 CCR 可用时，先执行无损 `emergency-snip`（Antigravity Gemini 512k 默认 `88% → 74%`，Claude 840k 默认 `84% → 70%`，仅在逼近紧急墙体时作无损安全阀，避免在 40%–87% 热缓存区碎缓存；仅扣减历史已知旧工具输出的新归档节省量，绝不将本轮新工具结果扣出上轮基线；`bili-antigravity.json` 默认保活 `snipKeepRecentMessages: 14`）；`emergency-snip` 按 4 档优先级规划（非排除非报错 → 非排除报错 → 仅在仍未降至 `targetTokens` 时归档保护区外 `excludeTools` 非报错 → `excludeTools` 报错），始终硬排除 `ACP_TOOL_NAMES`/`BLOCK_OP_TOOL_NAMES`/`retrieveToolName`，且对读取 `.../retrieve/text/<sid>/mNNNNN.txt` 的导出读结果执行非递归纯裁剪（`[acp-pruned: ...]`，不二次入库 `storeSpec`），`idle-tool-fold` 与入站 CCR 仍严格跳过 `excludeTools`。`usage` 口径下新触发的无损 CCR/`emergency-snip` 节省量按消息级暂存至 `transient.unsettledArchiveSavingsByRawId` 直至上游真实 `usage` 结算清除，防止 503/断连重放回滚回旧水位后二次狂剪或误触发有损截断。仅 Snip 后剩余有效水位仍超阈值才调用 `applyDeferredEmergencyTruncate` 兜底有损截断，并在 `cache-ledger` 独立归因为 `prov: "emergency-truncate"`。
   - 非 hard-cliff（默认 `< 92%`；`deferTruncateToPostSnip` 下按 `min(0.92, truncate.threshold)` 对齐，防止冷却或 5% 门槛拦截无损摘除后直接跌入有损截断）热缓存下先预规划总省量，满足前缀比例底线（`>= 5%`）与冷却间隔（`minCooldownTurns`）才放行，记录 `lastSnipTurn`；非 `usage` 估算口径依 `effectiveTokenCountDetailed.reflectsReplay` 与已折叠出站负载封顶，防双扣重放省量及折叠后误触发；空闲冷缓存遵守 `minSavingsTokens`（Antigravity 默认 `idleColdMinutes: 0`）。
3. **常规批量裁剪策略与顺风车边界**：
   - `dedupReads` 先检截断标记与 `parseReadResultCoverage` 行/字节覆盖及 `ByteOffset` 分页再判断包含覆盖，严格跳过 CCR 占位符与 `ABSORBED_SUMMARY_PREFIX`；`purgeErrorInputs` 对齐 `detectErrorToolResult` 并豁免 `0 failed` 与含 `Error` 标识符的源码读取；`shedOldMedia` 按像素口径估图（防大图高估破缓存）、严守无恢复引用禁删红线，且当 CCR 已替换 `m.text` 并剥离顶层 `imagePart` 时同步刷新 `rawGoogleParts[].functionResponse.response`（禁止复活原始大文本）。
   - 同轮 `compress` 折叠后通过 `refreshFolded` 单次消费 `pendingFoldPrune` 顺风车提交待落地常规裁剪（Round 2 失败/非流式/旁路不跨轮残留）；`internalRebuild`/`overflowRefold` 抑制重复推进 `turnCounter`；`resetSessionCompression` 清理失效 `batchPrune` 账本与 `metadata.emergencyTruncate`。
4. **全链路线性时间凭证脱敏与入站清洗**：
   - `secret-redact` 以线性时间幂等脱敏 8 类主流凭证家族（`url_password` 严守 RFC 3986 authority 段不跨 `/`/`?`/`#`，覆盖含 `@`/`:`、短密码及空用户名密码段，同时绝不误伤占位符、代码标识符、畸形 PEM 或带端口且含逗号分隔邮箱列表的普通 URL）。
   - `ingestClean` 前置至 `core.processTurn` 之前递归清洗/脱敏嵌套 JSON 与非媒体文本（V2 确定性重放），护航入站、CCR 归档、折叠归档、`acp_retrieve` 与分段 `decompress` 全链路零明文泄露；`prepareGoogle` 传入当前活跃块覆盖集与 `pruneAbsent: renderMsgs.length >= REWRITE_MIN_INCOMING_TOTAL`（防短辅助请求误清活区），自动清理已折叠或已退场消息的 `cleanedById` 重载荷并将曾脱敏条目压缩记入轻量化 `redactedIds`（上限 `max(maxLedgerEntries, 16384)`，兼容旧版 `[REDACTED:` 账本；CCR 已托管大条目同步交由 `contentStore`），确保未来 `decompress` 重返活区时（含循环内 Round 2）仍确定性重跑密钥脱敏、零明文回流；默认排除 Antigravity 内置编辑/搜索工具及单下划线 MCP 尾缀（不误排 `run_command`/`exec`，密钥脱敏照常生效）；无损透传瞬时 `[ACP absorb]` 提示且豁免 `ABSORBED_SUMMARY_PREFIX` 就地摘要；中途开启或 `resetSessionCompression` / `applyPreTurnRewriteRebase` 后同步刷新 `knownRefsBefore` 与 `incomingImageIndex`，防止历史破缓存或跨代明文泄露。
5. **摘要 4 维质检与相对日期锚定**：
   - 提交 `compress` 前自动脱敏摘要、幂等将中英文相对日期锚定为显式 ISO 日期（跳过行内代码、裸 `http(s)://`/`ftp://`/`file://` URL、中文复合词变体及多位数边界），并运行 4 维审计（路径锚点、报错信号、幻觉 `mNNNNN`、退化文本）。
   - 路径提取严格 O(N) 拆解 JSON 转义边界、支持单/多组花括号路径展开、过滤 Antigravity 内部系统/临时路径、完整 URL、全点伪路径与 `../` 相对导入（保留 Windows `..\`），按单条配额均衡扫描并在同分时优先最近出现轮次；默认 `warn` 非阻塞（`blockOps` 关闭时不提示 `acp_rewrite`），仅 `mode: "strict"` 拦截严重缺陷。

## 明确不做什么（Non-Goals）

- 不在裁剪、脱敏或摘要质检中调用任何外部 LLM 或网络服务。
- 不在 `warn` 模式下强行拒绝用户的 `compress` 请求（仅附加诊断提醒；拦截仅在显式配置 `mode: "strict"` 时生效）。
- 不篡改已经被 CCR 替换的占位符文本，也不修改行内代码（反引号包裹内容）中的日期字面量。
- 不保留已下线的 `outputSteering` / `effortRouting`、`blockOps`（`acp_retire`/`acp_restore`/`acp_rewrite`）运行期模块（历史配置残留键静默忽略以保向后兼容）。
- 不裁剪仍在近期保护窗口内的最新工具输出、思考分片或未闭合的工具调用对。
- 不针对“无冒号 JSON 换行”引入高复杂度词法路径拆分（`compressAudit` 默认为非阻塞 `warn` 模式）。
- 不针对中文相对日期做穷举单字白名单军备竞赛（仅豁免裸 URL 与既有常见复合词，`compressAudit` 默认仍为非阻塞 `warn` 模式）。
- 不为 `batchPrune.purgeErrorInputs` 引入深层嵌套数组/对象编辑入参改写逻辑。
- 已被 `emergency-snip` 抽离后再经 `compress` 折叠、随后人工 `decompress` 的消息，保持走原有 CCR 短桩 + `acp_retrieve` 恢复链路，不再反转 `batchPrune` 账本。

## 核心验证入口

- `billion-context-patched/tests/batch-prune-idle-snip.test.ts`
- `billion-context-patched/tests/session-loop-and-latch-stability.test.ts`
- `billion-context-patched/tests/compress-audit-and-redact.test.ts`
- `billion-context-patched/tests/lossless-cache-integrity.test.ts`
- `billion-context-patched/tests/fix-estimate-shutdown-audit.test.ts`
- `billion-context-patched/tests/absorb.test.ts`
- `billion-context-patched/tests/antigravity-polish.test.ts`
- `billion-context-patched/tests/runtime-polish-and-compact.test.ts`
- `billion-context-patched/tests/cache-ledger.test.ts`
- `billion-context-patched/tests/audit-round4-regressions.test.ts`
- `billion-context-patched/tests/audit-round5-regressions.test.ts`
- `billion-context-patched/tests/audit-round6-regressions.test.ts`
- `npm run bench -- --assert`（工作目录：`billion-context-patched/`）
