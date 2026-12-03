# 模块规格：省费裁剪、脱敏与摘要质检（cache-prune-hygiene）

- **状态**：现状基准（Baseline）
- **管辖范围**：`billion-context-patched/src/batch-prune.ts`、`billion-context-patched/src/ingest-clean.ts`、`billion-context-patched/src/secret-redact.ts`、`billion-context-patched/src/compress-audit.ts`。

## 1. 解决什么问题（Problem）

在不增加任何额外 LLM 调用成本的前提下，通过批量边界裁剪、入站噪声清洗、敏感凭证脱敏、提交前摘要质检与相对日期锚定，最大限度降低长会话 Token 消耗、守住上游 Prompt Cache 命中率，并防止密钥泄露或劣质压缩摘要污染后续对话。

## 2. 可量化达标标准（Quantifiable Metrics）

- **零额外模型成本**：所有清洗、脱敏、批量裁剪、日期锚定与 4 维摘要审计均在本地确定性完成，额外 LLM API 调用次数为 `0`。
- **Prompt Cache 前缀一致率 100%**：经 `ingestClean` 与 `batchPrune` 处理后的历史消息在后续轮次通过冻结账本（replay freeze / committed ledger）重放时，与首次出站字节 100% 一致，不反复抖动打断前缀缓存。
- **高水位无损救急精准触发**：Antigravity 通道在达到 `44%` 水位触发无损 Emergency Snip 并归档旧大工具输出降至 `36%`（抢在 `46%` 有损硬截断前），归档原件 100% 存入 CCR 可无损取回；通用空闲冷缓存裁剪必须满足 `minSavingsTokens` 门槛且 Antigravity 默认 `idleColdMinutes: 0`（禁用空窗触发）。
- **敏感凭证脱敏零漏零误伤**：对 8 类主流凭证家族（Anthropic/OpenAI/Google API Key、GitHub Token、AWS Key、Bearer JWT、URL 密码、PEM 私钥）检出率 `100%`，对占位符/普通变量名/损坏 PEM 头误报数为 `0`，且重复执行严格幂等。
- **摘要审计高精度与日期锚定幂等**：4 维审计（路径锚点缺失、报错信号吞没、幻觉 `mNNNNN` ref、退化占位文本）对基准缺陷样本检出率 `100%`、对合格摘要误报率 `0%`；中英文相对日期锚定跳过行内代码且二次执行无变更。

## 3. 使用场景（Scenarios）

1. **实时入站清洗与短 `.env` 脱敏**：工具返回大量 ANSI 进度条、重复行或包含密钥的短 `read_file`/`.env` 输出时，实时折叠噪声并替换明文密钥，同时冻结结果供后续轮次字节一致重放。
2. **高水位无损 Emergency Snip**：Antigravity 会话膨胀逼近 `46%` 硬截断线前，到达 `44%` 自动把较旧的大工具输出无损转存进 CCR 并保留思考分片、工具调用和尾部近期消息，拉回到 `36%`。
3. **空闲冷缓存批量清理**：在启用 `idleColdMinutes > 0` 的通道中，缓存自然冷却后一次性归档可省量超过 `minSavingsTokens` 的旧大工具输出，零缓存损失完成瘦身。
4. **压缩提交前质检与日期锚定**：模型提交 `compress` 摘要前，自动脱敏残余凭证、把“昨天/上周/yesterday”等锚定为显式 ISO 日期，并运行 4 维审计（`warn` 模式附带非阻塞提示，`strict` 模式拦截严重缺陷）。

## 4. 验收条件（Acceptance Criteria）

- **AC-1 空闲冷缓存门槛与字节稳定重放**：`idle-cold-cache` 强制遵守 `minSavingsTokens` 门槛（达标后绕过冷却/CADOC）；归档后原件无损可取且后续重放字节一致。
  - 校验：`billion-context-patched/tests/batch-prune-idle-snip.test.ts` → `evaluateBatchCommitGate enforces minSavingsTokens on idle-cold-cache and bypasses cooldown/CADOC once met`、`idle cold-cache pass archives old tool results losslessly and replays byte-stably`
- **AC-2 高水位无损 Emergency Snip 与核心防线**：达阈值触发、降至目标水位停止、原件无损归档并保留思考/调用/近期尾部；`ingestClean` 不破坏 CCR 占位符、重放扣减 Snip 基线、尊重 `allowCcrArchive` 与 ACP 工具保护。
  - 校验：`billion-context-patched/tests/batch-prune-idle-snip.test.ts` → `emergency snip triggers at 60%, stops at 48%, archives losslessly, preserves thoughts/calls/tail`、`P0/P1 guards: ingestClean preserves CCR placeholders, replay deducts snip baseline, ACP tools & allowCcrArchive gated`
- **AC-3 敏感凭证脱敏精度、幂等性与入站冻结**：主流凭证 100% 脱敏且幂等；`url_password` 严格限定在 RFC 3986 authority 段内（禁止跨越 `/`/`?`/`#`，绝不误伤带端口且路径含 `@` 的普通 URL）；占位符、代码标识符与畸形 PEM 头不被误改；短 `read_file`/`.env` Google 响应脱敏并冻结重放，且中途启用 `ingestClean` 时通过 `knownRefsBefore` 保护全部已发历史零回溯破缓存。
  - 校验：`billion-context-patched/tests/compress-audit-and-redact.test.ts` → `redactSecretsInText scrubs major credential families deterministically and is idempotent`、`redactSecretsInText does not corrupt placeholders, code identifiers, or malformed PEM headers`、`applyLiveZoneIngestClean redacts short read_file/.env Google functionResponse and freezes replay`、`AC-H2: url_password redaction stays inside authority and never corrupts port+@ path URLs`、`AC-H4: enabling ingestClean mid-session protects already-sent history via knownRefsBefore`
- **AC-4 相对日期锚定、4 维摘要审计闭环与 Antigravity 路径降噪**：跨年中英文相对日期正确锚定、跳过行内代码并守卫中文复合词与多位数边界（不误拆 `版本周期`/`当前天数`/`线上周期`/`以上月份`/`107天前`）；4 维审计准确识别 4 类缺陷，自动排除 Antigravity 内部路径（`.gemini/`、`.system_generated/`、`SKILL.md`、`brain/*/scratch|steps/`、`agent-transcripts/`、`browser_sandbox/`）与完整 URL（`http(s)://`/`ftp://`/`file://`），以严格 O(N) 线性扫描拆解 JSON 转义边界（`\n`/`\r`/`\t`/`\"`）避免产生 `nserver/...` 幽灵路径且不误切合法 Windows/混合斜杠路径，并在长对话中按单条配额均衡扫描、单条消息同路径去重计次及过滤远低于高频主文件的尾部噪音；仅在 `blockOps` 开启时于审计回执提示 `acp_rewrite`；`billion-context-patched/src/stream.ts` 压缩提交链路串联脱敏、`warn` 回执和 `strict` 拦截，且配置校验严格。
  - 校验：`billion-context-patched/tests/compress-audit-and-redact.test.ts` → `groundRelativeDates anchors ZH/EN relative dates across year boundary, skips code, and is idempotent`、`AC-H3: Chinese relative date grounding guards compound technical words and multi-digit counts`、`auditCompressedBlock detects missing paths, swallowed errors, hallucinated refs, and degenerate text`、`stream.ts applyRanges runs pre-commit sanitization, warn-mode audit receipts, and strict-mode blocking`、`parseCompressSettings validates ingestClean.redactSecrets and compressAudit strictly`；`billion-context-patched/tests/antigravity-polish.test.ts` → `AC-3: compress-audit ignores Antigravity system paths and gates acp_rewrite receipt hint on blockOps`；`billion-context-patched/tests/runtime-polish-and-compact.test.ts` → `AC-3: compress-audit avoids JSON escape fused paths, URLs, and front-loaded directory-dump dominance`
- **AC-6 端到端离线确定性压测门禁**：`debug-crash-loop`、`security-and-time-hygiene` 与 `compress-audit-adversarial` 三个场景全绿达标。
  - 校验：在 `billion-context-patched/` 运行 `npm run bench -- --assert`
- **AC-7 常规去重与裁剪三大策略整类边界单测**：`dedupReads` 区分 `ByteOffset`/`byteOffset`/`byte_offset` 字节分片并准确处理行区间包含与 Windows 路径归一；`purgeErrorInputs`（含 `idle-tool-fold`/`snip` 报错判定）对齐 `detectErrorToolResult` 并豁免 `0 failed` 与含 `Error` 标识符的正常源码读取；`shedOldMedia` 严守无恢复引用图片禁删红线并按轮龄安全裁剪旧图。
  - 校验：`billion-context-patched/tests/batch-prune-idle-snip.test.ts` → `AC-H1: dedupReads respects ByteOffset pagination, line-range subsumption, and Windows path normalization`、`AC-H1: purgeErrorInputs exempts 0-failed logs and Error class source reads while purging genuine aged failures`、`AC-H1: shedOldMedia enforces unrecoverable-image redline and sheds only aged recoverable images`
- **AC-8 热缓存 Emergency Snip 经济门槛、冷却防抖与循环内压缩顺风车**：非硬危急水位（`< 92%`）且热缓存状态下，Emergency Snip 执行前先预规划总省量，须满足前缀比例底线（`>= 5%` 已缓存前缀）与冷却间隔（`minCooldownTurns`，突破冷却需显著大额省量）才允许放行，并持久化 `lastSnipTurn` 防止连环破缓存；同轮循环内 `compress` 成功折叠后通过 `refreshFolded` 顺风车提交待落地的 `dedup-read`/`purge-error-input`/`shed-old-media`（不重复递增 `turnCounter`），仅借单次折叠断层零额外缓存代价完成瘦身；在非 `usage` 估算口径下，`emergency-snip` 水位按当前已折叠出站负载（校准匹配时叠加 `k̂`）封顶对齐，避免未校准字符上界在真实低水位时误触发。
  - 校验：`billion-context-patched/tests/lossless-cache-integrity.test.ts` → `AC-3a: emergency-snip refuses unprofitable hot-cache break (e356fcd3 replay), enforces cooldown, and allows hard-cliff rescue`、`AC-3b: in-loop compress refreshes view and commits pending dedup-read via fold-piggyback`、`P0 #2 & P1 #5/#7: deferredProxy retry/drop observability, pre-upgrade batchPrune baseline, and reachesTarget floor`；`billion-context-patched/tests/fix-estimate-shutdown-audit.test.ts` → `AC-F2: client mid-stream abort preserves prior usage anchor and estimate-grade snip uses post-fold size`
- **AC-9 摘要路径质检花括号分组展开与省略号/相对路径精准过滤**：摘要路径匹配以严格 `O(N)` 有界单层花括号展开识别紧凑分组写法（如 `specs/code/{a,b}.md`、`src/audit/{x,y}.rs`）；源文本路径预处理正确拆分省略号后转义换行与多重 JSON 转义反斜杠、过滤含全点非法段（如 `...`）的伪路径，同时保留 Windows 点相对路径（`..\`、`.\`、`src\..\`）不截断且不削弱真实遗漏路径检出。
  - 校验：`billion-context-patched/tests/fix-estimate-shutdown-audit.test.ts` → `AC-F5: compress-audit expands brace-grouped summary paths, rejects ellipsis phantoms, and stays O(N) without missing true omissions`
- **AC-10 `ingestClean` 与 `batchPrune` 对代理态 `absorb` 提示与就地摘要的无损互操作**：`ingestClean` 在首轮清洗与后续冻结重放时无损保留内核追加的尾部 `[ACP absorb]` 提示且不将该瞬时提示固化进 `cleanedById`；`ingestClean` 与 `batchPrune`（`dedup-read`、可归档判定及 `replayBatchPruneCommitted`）均豁免 `ABSORBED_SUMMARY_PREFIX` 就地摘要，避免陈旧账本覆写已吸收摘要或将其误判为可替代的完整读文件输出。
  - 校验：`billion-context-patched/tests/absorb.test.ts` → `AC-2 & AC-3: proxy inline-summary executeAbsorb credits net media savings without false warning and survives ingestClean/batchPrune`、`Review regressions: ingestClean preserves [ACP absorb], inline-summary status/uncovered stays aligned, rescale-note continuity passes, secret summary redacts, and strict absorbed judge enforces media strip`
- **AC-11 跨阶段端到端凭证脱敏、嵌套 JSON 清洗与 `batchPrune` 零反转保护**：① `ingestClean` 支持递归清洗/脱敏 Google `functionResponse.response` 嵌套对象/数组字符串与非媒体 `fr.parts[].text`（V2 补丁确定性重放并兼容旧版 V1 账本），且前置到 `core.processTurn` 之前执行；CCR 归档、折叠归档（`storeCoveredOriginals`/`collectBlockContent`）、`preflightCompress`、Turn 2+ 重发 `rawGoogleParts`/`session.lastMessages` SQLite 快照、`acp_retrieve` 与分段 `decompress` 全链路零明文泄露并保持出站字节级缓存稳定。② `batchPrune` 的 `shed-old-media` 剥离 CCR 占位符携带的旧图时不复活原始大文本；`pendingFoldPrune` 单次消费且 Round 2 失败/非流式/旁路后不残留跨轮强拆热缓存；同回合 `preflight` 重建与 400 `overflowRefold` 抑制重复推进 `turnCounter`（`overflowRefold` 同步回退 `requests`）；`postRebuildAnchor` 下 `emergency-snip` 不二次扣减重放节省；`resetSessionCompression` 清理失效 `batchPrune` 账本。③ `compress-audit` 覆盖中文时间复合词变体（`本周报`/`上周末`/`下周会`/`3天前后`/`第2天前`）、带点号 Windows 目录名与多组花括号路径笛卡尔展开。
  - 校验：`billion-context-patched/tests/compress-audit-and-redact.test.ts` → `AC-H2: redactSecrets holds end-to-end across CCR arrival, compress fold archival, acp_retrieve, range decompress, and nested JSON`、`AC-H6: compress-audit compound dates, dotted Windows directories, and multi-group brace paths`；`billion-context-patched/tests/batch-prune-idle-snip.test.ts` → `AC-H3: shed-old-media strips aged screenshot from CCR-stored functionResponse without resurrecting raw text`、`AC-H3: pendingFoldPrune is single-use and failed Round 2 cannot trigger phantom fold-piggyback on next turn`、`AC-H3: internalRebuild suppresses batchPrune.turnCounter increment`、`AC-H3: postRebuildAnchor sets currentTokensReflectsReplay=true without double-subtracting`、`AC-H3: resetSessionCompression clears stale batchPrune ledger`

- **AC-12 Antigravity 工具排除增强、`dedupReads` 截断护栏、`shedOldMedia` 像素计图与裸 URL 日期豁免**：① `ingestClean` 默认排除 Antigravity 内置编辑/搜索工具（`replace_file_content`、`multi_replace_file_content`、`write_to_file`、`grep_search`、`find_by_name`、`batch_search`）并支持单下划线 MCP 尾缀识别（覆盖 `mcp_agyrs_agyrs_apply_edits`/`mcp_agyrs_agyrs_batch_search`，不误排 `run_command`/`exec`，且密钥脱敏照常生效）。② `dedupReads` 对含截断标志或省略 `EndLine` 且无法由输出头证明完整覆盖 `[oldStart, oldEnd]` 的新读取拒绝覆盖早先显式范围（同起点的无行号重读仍正常去重）。③ `prepareGoogle`、`refreshFolded` 与 `batchPrune` 默认估图统一采用像素口径（`base64ImageCost(..., "pixels")`，无头假数据封顶 `16_384`），杜绝单张 PNG 高估冲破热缓存或毒化估算水位。④ `compressAudit.groundRelativeDates` 跳过裸 `http(s)://`/`ftp://`/`file://` URL（遇中文标点截断）。
  - 校验：`billion-context-patched/tests/batch-prune-idle-snip.test.ts` → `AC-R2-4 shedOldMedia pixel estimation: 400KB 1920x1080 PNG never inflates savedTokens, never breaks hot 100K cache via cadoc-profitable, and never poisons prefix estimate`、`AC-R2-4 dedupReads truncation guard: unbounded truncated read never deletes earlier L500-L800 slice, same unbounded reads dedup, and ingestClean(redactSecrets)+dedup-read composes safely`；`billion-context-patched/tests/compress-audit-and-redact.test.ts` → `AC-R2-4 ingestClean Antigravity tool exclusion matrix preserves code/CRLF/repeated lines while still cleaning run_command and redacting secrets`、`AC-R2-4 groundRelativeDates protects bare http(s)/ftp/file URLs while grounding surrounding EN/ZH relative dates`
- **AC-13 `dedupReads` 截断先检与 CCR 禁改红线、Rebase 跨代脱敏/图索引清理闭环与 `estimate` 口径 Snip 防双扣**：① `rangeSubsumes` 将 `parseReadResultCoverage` 截断检查与字节/行覆盖校验前置至同起点无 `EndLine` 匹配之前，新读出现截断或 `shownEnd < totalLines` 时绝不覆写完整旧读；`dedupReads` 显式跳过 `isStoredPlaceholderText` 防止销毁 CCR 句柄。② `resetSessionCompression` 同步清理 `metadata.ingestClean` 与 `incomingImageIndex`，`prepareGoogle` 在 `applyPreTurnRewriteRebase` 后立即刷新 `knownRefsBefore`，确保旧代 CCR 归档的含密钥消息跨代留存或同哈希重入仍 100% 脱敏且无旧代幽灵图 ref。③ `effectiveTokenCountDetailed` 显式输出 `reflectsReplay`（保持 `effectiveTokenCount` 返回结构 100% 向后兼容），`prepareGoogle` 在 `staleSmallAnchorFallback` / `localInputEstimate` 口径且 `tokenCount <= postFoldPreReplay` 时置 `currentTokensReflectsReplay: true` 防止 44% `emergency-snip` 二次扣减重放省量，同时保住 AC-F2 折叠后防误触发；顺风车裁剪矩阵与 `detectBatchPruneCommits` 账本矩阵全部钉死。
  - 校验：`billion-context-patched/tests/batch-prune-idle-snip.test.ts` → `AC-R3-H1: dedupReads truncation-first matrix and CCR stored-placeholder redline`、`AC-R3-H3: estimate-grade emergency-snip avoids double-subtracting replayedSavingsTokens across staleSmallAnchorFallback and localInputEstimate while preserving post-fold AC-F2 guard`；`billion-context-patched/tests/compress-audit-and-redact.test.ts` → `AC-R3-H2: resetSessionCompression and applyPreTurnRewriteRebase clear ingestClean/incomingImageIndex and re-redact CCR-archived secrets across generations`；`billion-context-patched/tests/lossless-cache-integrity.test.ts` → `AC-R3-H1: refreshFolded fold-piggyback matrix across dedup-read, purge-error-input (with & without wire id), and shed-old-media passes Round 2 continuity judge`；`billion-context-patched/tests/cache-ledger.test.ts` → `AC-R3-H3: detectBatchPruneCommits matrix across legacy/mixed entries, two-sample single consumption, and restart/reset recovery`

## 5. 明确不做什么（Non-Goals）

- 不在裁剪、脱敏或摘要质检中调用任何外部 LLM 或网络服务。
- 不在 `warn` 模式下强行拒绝用户的 `compress` 请求（仅附加诊断提醒；拦截仅在显式配置 `mode: "strict"` 时生效）。
- 不篡改已经被 CCR 替换的占位符文本，也不修改行内代码（反引号包裹内容）中的日期字面量。
- 不保留已下线的 `outputSteering` / `effortRouting`、`blockOps`（`acp_retire`/`acp_restore`/`acp_rewrite`）运行期模块（历史配置残留键静默忽略以保向后兼容）。
- 不裁剪仍在近期保护窗口内的最新工具输出、思考分片或未闭合的工具调用对。
- 不针对“无冒号 JSON 换行”引入高复杂度词法路径拆分（`compressAudit` 默认为非阻塞 `warn` 模式）。
- 不针对中文相对日期做穷举单字白名单军备竞赛（仅豁免裸 URL 与既有常见复合词，`compressAudit` 默认仍为非阻塞 `warn` 模式）。
- 不为 `batchPrune.purgeErrorInputs` 引入深层嵌套数组/对象编辑入参改写逻辑。

## 6. 技术约束（Constraints）

- 脱敏正则必须保持线性时间复杂度（避免回溯 ReDoS）且严格幂等，防止对大型工具输出造成事件循环阻塞。
- 凡是对活区历史文本做任何改写（清洗、脱敏、Snip 归档），必须绑定持久化/会话级冻结账本，严禁在相同历史前缀上逐轮产生不同字节。
- `batchPrune` 执行无损 Snip 前必须校验 `allowCcrArchive` 与内容仓库可用性；不可归档时不得静默丢弃原文。
- `compressAudit` 与 `ingestClean.redactSecrets` 配置项必须经过严格类型校验，非法配置值不得静默生效。
