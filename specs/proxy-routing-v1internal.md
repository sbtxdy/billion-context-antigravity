# 模块规格：代理转发与模型协议适配（proxy-routing-v1internal）

- **管辖范围**：`billion-context-patched/src/v1internal.ts`、`billion-context-patched/src/server/`、`billion-context-patched/src/loop/`、`billion-context-patched/src/stream.ts`、`billion-context-patched/src/stream-google.ts`、`billion-context-patched/src/registry.ts`、`billion-context-patched/src/config.ts`、`billion-context-patched/src/runaway-guard.ts`、`billion-context-patched/src/safety-monitor.ts`、`billion-context-patched/kernel/src/wire/`

## 核心职责与不可违反不变量

1. **`v1internal` 协议往返与线协议契约**：
   - 主对话 `v1internal` 封包/解包、跨块拆分 `\r\n` 的 SSE 与多字节 UTF-8 解码端到端保真；裸 `/v1internal:` 直连路径统一回退解析路由策略（模型窗口、`outputHeadroomMaxPct`、`visibilityMarkers` 等）。
   - 所有出站消息严格满足 Google 线协议契约（用户分片保持文本在 `functionResponse` 之前；签名会话首条模型输出绝不以无签名 `functionCall` 开头）。
2. **后台侧请求与被动监测防护**：
   - 未超窗后台 `side-request`（如 checkpoint）原样字节透传，不注入压缩工具也不篡改 `requestType`；转发期间持有 `session.inFlight`（`acquireInFlight`/`releaseInFlight`），且同会话并发首轮请求通过 `withSessionLock` + `transient.firstTurnInitDone` 串行化 fork/resume 继承；其窗口按 `min(resolveContextLimit/registry/default, compress.modelContextLimit)` 收紧以兜底未显式列名的路由模型；超窗时按路由 `imageBilling`（默认 `"pixels"`）计图并截断（保留 `requestType`、锚点+尾部与角色交替，仅对 Gemini 3+ 补签保留的模型 `functionCall`，不波及 Claude），放行前强校 `fits && contents.length > 0 && !reGuard.blocked`，无法截断的巨型单条载荷本地返回 `413` 零转发。
   - `requestType === "agent_monitoring"` 仅由 `safety-monitor` 旁路采集模型、载荷体积、估算令牌与上游状态码（含 `429`），绝不拦截、延迟或改写请求。
3. **思考签名与无损续写闭环**：
   - 带 `thoughtSignature` 的普通文本及 `thought: true` 分片 100% 保留原始签名与分片边界；签名与无签名同级并行 `functionCall` 及其结果作为原子轮次处理。
   - `MAX_TOKENS` 续写精确字节一致回放铸币轮出站内层（`:countTokens` 旁路探测标记 `countTokensProbe: true`，严格隔离 `incomingImageIndex`、`lastCalibrationPolicy`、`v1ContinuationReplay`、abort 回滚与 `preflightRuns`）；Leg 1 环内折叠或 `overflowRefold`（经 `isOverflowRefold: true` 绕过单次 preflight 门禁，并拒绝未缩容重建以直接透传原始 `400`）时同步刷新 `v1ContinuationReplay` 并去重尾部；Leg 2 保持代理工具拦截与正常记账（按本轮对象引用与 `roundIdOffset` 精准摘除失败帧，不误删 Leg 1 帧）；非改写响应剥离回显 `<acp>` 标签并在 `STOP` 帧前刷出扣留 `<` 尾片，同时保留 `thoughtSignature`。
4. **错帧、中断、熔断与估算水位保护**：
   - 重请求遇 `401`/`403`/`429`/`5xx` 与超窗 `400` 严禁触发思考块剥离重试（仅中性 `400` 至多降级一次）；中途 Google 错误帧保留已生成文本与用量；顶层错误帧透传禁止二次封包嵌套。
   - 客户端主动取消、非超窗 `429`/容量 `503`/`529` 与 `<50%` 瞬时故障不武装 `armFailureShrink`、不扣熔断、不丢待投递检索，并回滚发前预估水位至先前有效 `usage` 锚点落盘（停机态立即拒绝复用旧 Keep-Alive 并发回 `503 + Connection: close`）；出站与回滚路径以 `sendSeq` 隔离并发乱序请求覆写，以 `foldEpoch` 隔离 `pendingFoldUsage`/`pendingFoldPrune`/`compressCreditTokens` 防止旧请求误清。
   - `v1internal` 默认关闭 25% 输出余量预留（`outputHeadroomMaxPct: 0`，除非显式配置或实证超窗），且在无实证合并墙体（`provenCompletionReserve === 0`）时，输出预算裁剪仅执行 `knownOutputCeiling` 硬上限而不扣减 `nativeWindow - input`（避免软窗高水位将 `maxOutputTokens` 压成低千级而饿死 `xhigh` 思考）；`restoreOutputBudget` 传入 `modelHint` 避免无 `model` 报文串键至 `"?"`；Round 2+ 全链路挂载 `runaway-guard`（`guardrails.textRunThreshold` 默认 `500`），客户端 Round 2 取消记 `info` 并跳过 `emitStreamError`。
5. **内循环连续性、提醒门控与代理态协同**：
   - 同轮并发多个代理工具聚合成单 `model` + 单 `user` 轮次并唯一配对 `callId`；Google/Vertex Round 2 恢复出站 `contents` 永不以 `role: "model"` 结尾。
   - Round 2+ 完整保留 Round 1 多段 `systemInstruction` 字节一致、按实际折叠体刷新出站估算并承接 `settledBody` 与 `loopSanctionedRewriteIds`（豁免 `refreshFolded` 搭便车裁剪、同轮 `compress`+区间解压及 `imageRescale` 注记）；`diagTagSummary` 仅按行首真实代理 `<acp ...>mNNNNN</acp>` 标签计数。
   - 常规提醒护栏（`nudgeMinUsage`、`nudgeIgnoredBackoff`、`global → provider → model` 严格解析校验与拒非法覆盖）同步约束宿主 `emergencyNudge`，抑制投递时回滚状态且绝不阻断 `OVER-LIMIT`/`EMERGENCY`；`evaluateSelfHealRound` 仅将实际投递给模型的 `nudgeOutcome === "injected"` 计入 `idleStreak`（代理自身 `pressure-nudge-gate`/`nudge-latch-cap` 节流持有的 `gated` 轮次不计为模型忽略）；`compress.compactPrompt: true`（`bili-antigravity.json` 默认启用）通过静态常驻精简 `PackSurface` 将首轮常驻系统提示词与 7 个工具 Schema 从 ~22KB 压至 ~10.3KB（零中途破缓存、保留全部 `KEEP VERBATIM`/`ANCHORED SUMMARY`/`MEDIA REFS` 与精确代理参数、Round 1/2+ 逐字节一致）；Google 通道在 `systemInstruction` 已常驻完整压缩规则（`compressSurfaceOn && acpStandingPushed`）时通过 `NudgePromptSections.howToCompress` 与精简头默认省略提醒正文内重复的 ~7.6KB `compressPhilosophy`/`howToCompressRules` 全文（单条 nudge 从 ~9.2KB 降至 ~1.4KB，保留 `withMarkerIntegrityNote` 尾锚点且显式 `surface.nudgeSections` 仍优先生效）；Google 未折叠轮次常规提醒经 `session.metadata.latchedNudges`（上限 `MAX_LATCHED_NUDGES = 8`）双序保缓存留存，触达上限时经 `canLatchNudge` 门控非紧急提醒（`nudgeOutcome = "gated"` 且不消耗 1 轮 `sysPromptNudgeDeferred`），仅首次 `EMERGENCY`（`>= emergencyThresholdPct`）可突破上限并由 `session.metadata.pressureNudgeGate` 节流重复压力提醒（步长由 `computePressureGrowthStep` 封顶为 `min(growthFloor, max(30K, round(window * (emergencyPct - maxContextLimitPct) * 0.5)))`，避免大 `growthFloor` 在小窗口锁死二次提醒，紧急水位按半步长或达上限时按全步长，并在有效折叠 `reductionKeyOf`、升级 `over-limit → emergency`、10 分钟安全上限或回落至 `maxContextLimitPct - 5%` 迟滞退出线时重臂；未结算写/清均有 `pressureNudgeGateRollback` 精准回滚且 `resetSessionCompression` 同步清理）；Google 纯文本延迟投递检索与纠偏提示经 `session.metadata.latchedTails`（上限 `MAX_LATCHED_TAILS = 24`、`MAX_LATCHED_TAIL_CHARS = 512_000`，仅纯文本，受 `ingestClean.redactSecrets || compressAudit.redactSecrets` 联动脱敏，未覆盖锚点的本轮折叠仍保留）同锚点按先 tail 后 nudge 顺序保缓存留存，覆盖 `useRewriter`、`!useRewriter`、非流式 JSON、`MAX_TOKENS` 与 `MAX_LOOP_ROUNDS` 结算；2xx 后流截断/流内错/空体/非流式错误回滚被消费的 `deferredProxy` 与 `ccrDropNotes`；`resetSessionCompression` 同步清理 `latchedNudges`、`latchedTails` 与 `v1ContinuationReplay`。
   - `prepareGoogle` 对通过来源校验（`CALIBRATION_PROVENANCE_TEXT_ONLY` + 同模型 + 同归一化 `upstreamOrigin`）的 `k̂` 钳制至 `[0.5, 2.5]` 后传入内核 `pendingTokenScale`，并在满足增量续接安全护栏（非 `titleGen`/内部重建/预重建/改写重锚、上轮有效 `usage` 且 `compressCreditTokens === 0`、`pendingFoldUsage !== true`、`knownRefsBefore.size > 0`）时传入 `inboundDeltaProjection`；随后将 `turn.effectiveTokenCount ?? tokenCount` 贯通至 `applyAbsorbView`、紧急提醒判定、日志与 `emergency-snip` 水位（`reflectsReplay !== true` 估算口径补足 `latchedScaledDelta`，避免与已含栓挂的历史出站基线双计；当 `k̂ < 1` 时按 `k̂` 保守缩放历史归档节省扣减），`lastLocalTextEstimate`、`clampOutgoingOutput`、`outboundContextEstimates` 与 `noteForwardedImageFacts` 统一覆盖实际出站线缆视图（含活区 `latchedNudges`/`latchedTails` 与本轮 `sanctionedTailTexts`，同时保持 `Prepared.processedMessages` 不含合成条目），且保持 `session.stats.contextTokens`（保 503/中断回滚精确回到先前 `usage` 锚点）、`session.stats.lastInputTokens` 与 `batchPrune.cachedPrefixTokens` 仍为上轮基线；`runCompressLoop` 仅允许 Round 1 与折叠后首轮（`awaitingPostFoldBaseline`）写入持久基线，Round 2+ 瞬时代理回读轮次保持独立计费并在 `finally`（含中断/报错）无条件恢复持久基线。
   - System Prompt 指纹变化在非紧急水位下暂缓非紧急提醒 1 轮（连续变更封顶 1 轮，未结算遇错回滚 `systemFp` 暂缓态）；提醒账本入账唯一收口于实际发往上游前且全路径未结算精确回滚；`detectGenerationBoundary` 仅在存在活跃折叠块时武装 `pendingRebase`，`prepareGoogle` 盘前执行 `reconcileNativeCompactionBoundary` 并刷新重锚后 `effectiveTokenCountDetailed`。
   - 代理态开启 `absorb` 时全链路统一 `inline-summary` 视图与严格校验；`acp_retrieve`（含自定义 `ccr.toolName` 别名）使用 `📄` 独立图标及精准剥离；Antigravity UA 识别为 `"antigravity"`、常规 `[tag-echo]` 剥离降噪为 `info`。
6. **模型定价、窗口归一化与思考统计**：
   - Cloud Code 域名按模型族映射官方 `google`/`anthropic` 定价并剥离 `-tiered`/`-xhigh`/`-thinking`/`-sonar`/`-Nk`/`[1m]`/`[200k]` 等后缀（exact 优先、拒歧义与跨代合并），内置最低优先级 Antigravity 参考单价兜底并在 `bili-antigravity.json` 覆盖 `claude-haiku-5-5` / `claude-fable-5-2` 等基线窗口；Gemini 4 单轮 `< 2,050 tokens` 小增量失配标注 `sdtr: 1` 跳过虚假断层与崩塌告警并保持账本闭合；Google 流式与非流式 `thoughtsTokenCount` 累计至 `session.stats.thinkingTokens`。

## 明确不做什么（Non-Goals）

- 不代管或缓存用户的 Google/Anthropic 登录凭据与 OAuth 刷新流程（认证失败交还客户端处理）。
- 不承接 OpenAI / Anthropic 直连 / Responses / CommandCode / WebSocket / HTTPS MITM 证书拦截、DSH/Host-Profiles 插件模式、Snapshot 影子平面、Rollout 灰度、LLM 裁决提醒（`nudge-decide`）或假补全（`fake-completion`）等非 Antigravity 协议与已下线外围模块。
- 不为后台 side-request 注入压缩工具或篡改其 `requestType`。
- 不在代理层替模型伪造缺失的 `thoughtSignature`。
- 不修改或跳过上游安全策略响应（Google safety feedback 保持为终止策略响应）。
- 不在 `v1internal` 上默认启用 25% 输出余量预留（Headroom），Antigravity 路由显式按宿主真实窗口（Gemini `512k` / Claude `840k`）与对应水位触发（仅学习真实超窗 400 墙体）。
- 不兼容官方 `v1internal` 线上不存在的 `snake_case` 响应字段（如 `thought_signature`/`function_response`）。
- 不额外兼容 `mcp__bili__*` 等前缀别名化的代理内置核心压缩工具名，默认裸名工具契约即可。
- 不在代理层篡改、缓存回填或伪造宿主（Antigravity）未发送的旧 `systemInstruction` 或缺失的 MCP 工具声明。
- 不改动并行「真实工具 + 代理工具」流尾 `STOP` 帧与可见性标记帧的发送时序。
- `countTokens` 旁路接口不做 `batch-prune` 重放（仅作客户端估算，不影响真实转发与计费）。

## 核心验证入口

- `billion-context-patched/tests/issue3129-v1internal.test.ts`
- `billion-context-patched/tests/issue6457-v1internal-checkpoint.test.ts`
- `billion-context-patched/tests/issue6842-google-signed-ordinary-text.test.ts`
- `billion-context-patched/tests/issue6963-v1internal-continuation.test.ts`
- `billion-context-patched/tests/issue6964-401-strip-retry.test.ts`
- `billion-context-patched/tests/wire-contract.test.ts`
- `billion-context-patched/tests/routing.test.ts`
- `billion-context-patched/tests/registry.test.ts`
- `billion-context-patched/tests/runaway-guard.test.ts`
- `billion-context-patched/tests/google-stream-errors.test.ts`
- `billion-context-patched/tests/adapter-google.test.ts`
- `billion-context-patched/tests/lossless-cache-integrity.test.ts`
- `billion-context-patched/tests/antigravity-polish.test.ts`
- `billion-context-patched/tests/fix-estimate-shutdown-audit.test.ts`
- `billion-context-patched/tests/routine-nudge-guard.test.ts`
- `billion-context-patched/tests/cache-friendly-nudge-and-hygiene.test.ts`
- `billion-context-patched/tests/absorb.test.ts`
- `billion-context-patched/tests/issue1029-acp-marker-stale-refs.test.ts`
- `billion-context-patched/tests/audit-round4-regressions.test.ts`
- `billion-context-patched/tests/audit-round5-regressions.test.ts`
- `billion-context-patched/tests/audit-round6-regressions.test.ts`
- `billion-context-patched/tests/sysprompt-nudge-defer-and-abort-rollback.test.ts`
- `billion-context-patched/tests/session-loop-and-latch-stability.test.ts`
- `billion-context-patched/tests/agy-dart-enhancements.test.ts`
- `billion-context-patched/kernel/tests/issue7913-gemini-unsigned-sibling.test.ts`
