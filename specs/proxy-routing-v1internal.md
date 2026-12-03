# 模块规格：代理转发与模型协议适配（proxy-routing-v1internal）

- **状态**：现状基准（Baseline）
- **管辖范围**：`billion-context-patched/src/v1internal.ts`、`billion-context-patched/src/server/`、`billion-context-patched/src/loop/`、`billion-context-patched/src/stream.ts`、`billion-context-patched/src/stream-google.ts`、`billion-context-patched/src/registry.ts`、`billion-context-patched/src/config.ts`、`billion-context-patched/src/runaway-guard.ts`、`billion-context-patched/kernel/src/wire/`。

## 1. 解决什么问题（Problem）

专精 Antigravity 桌面端与 Google `v1internal`（覆盖 Gemini 4 与 Vertex Claude）之间的透明请求转发与流式响应处理，确保封包解包、上下文窗口识别、签名与思考分片兼容、续写回放、非改写分支 `<acp>` 回显标签剥离、鉴权失败透传及防刷屏失控保护全部稳定可靠，不因协议细节触发上游 400 或中断长对话主循环。

## 2. 可量化达标标准（Quantifiable Metrics）

- **超窗后台请求拦截率 100%**：`v1internal` 后台辅助请求（如 checkpoint）超出窗口时按预算截断（保留锚点与最近尾部并维持角色交替），单条巨型消息无法截断时直接本地返回 `413`，向错误上游转发次数为 `0`。
- **续写回放字节一致率 100%**：携带 `continuation` token 的续写请求复用同会话上次出站主请求体，除 token 与上调后的 `maxOutputTokens` 外其余字节 100% 一致；`countTokens` 请求不得覆盖续写缓存。
- **鉴权错误零误重试**：上游返回 `401` 时 100% 直接透传给客户端，不触发仅限 `400` 的降级剥离重试。
- **签名分片零破坏**：带 `thoughtSignature` 的普通文本与 `thought: true` 分片 100% 保留原始签名与分片边界；签名对话中首条模型输出绝不以无签名 `functionCall` 开头。
- **模型窗口与流式误拦控制**：支持 Gemini 4 及 `-xhigh`/`-thinking` 等档位后缀归一化匹配基础窗口；`guardrails.textRunThreshold` 默认 `500`，既能拦截高频失控枚举，又不对正常短回复误拦。

## 3. 使用场景（Scenarios）

1. **Antigravity 主对话往返**：代理识别 `v1internal` 封包、解包执行上下文管线并把流式 SSE（含跨块拆分 CRLF）或 JSON 响应重新封包返回客户端。
2. **后台辅助请求防护**：Antigravity 发起 checkpoint 等后台侧请求时，未超窗则原样字节透传且不注入压缩工具；超窗则安全截断保活主循环。
3. **长输出续写与多模型切换**：响应触达输出上限进入 continuation 续写时，精确回放上次出站主体；切换 Gemini 4 或 Vertex Claude 模型时准确解析窗口与思考签名格式。
4. **上游异常与输出失控保护**：遇到 `401` 原样返回客户端刷新登录态；遇到中途 Google 错误帧保留已产出文本与用量并终止；遇到异常高频重复标记流由 `runaway-guard` 熔断。

## 4. 验收条件（Acceptance Criteria）

- **AC-1 `v1internal` 封包端到端往返与 CRLF 分帧稳健**：主对话封包正常往返、后台侧请求未超窗原样透传、跨块拆分 CRLF 的 SSE 正确解包。
  - 校验：`billion-context-patched/tests/issue3129-v1internal.test.ts` → `#3129 A: an enveloped Antigravity turn round-trips the envelope end-to-end`、`#3129 C: background side requests bypass the pipeline and pass through verbatim`、`#3331 v1UnwrapStream: CRLF-framed SSE is unwrapped, incl. a CRLF split across chunks`
- **AC-2 后台侧请求超窗截断与病理载荷本地 413**：超窗时保留 `requestType` 与锚点+尾部、不注入工具，并对保留尾部中全部缺失签名的前置模型 `functionCall` 完成补签（仅限 Gemini 3+，不波及 Claude）；单条超大消息本地返回 `413` 不发往上游。
  - 校验：`billion-context-patched/tests/issue6457-v1internal-checkpoint.test.ts` → `#6457 B: over-window checkpoint → truncated (requestType preserved, anchor + most-recent tail kept, fits window, no tool injection)`、`#6457 C: pathological checkpoint (single giant message) → local 413, nothing forwarded upstream`、`#6457 D: multi-turn truncation signs every retained model entry with unsigned functionCall on Gemini 3+, never on Claude`
- **AC-3 带签名普通文本与思考分片保真**：SSE 转发与重请求重建中按字节保留签名普通文本及相邻分片边界；思考分片携签名直达推理通道。
  - 校验：`billion-context-patched/tests/issue6842-google-signed-ordinary-text.test.ts` → `#6842 a: signed ordinary text with marker-like text is forwarded byte-exact (SSE)`、`#6842 f: the issue's repro — two adjacent signed text parts keep both signatures AND their part boundary on the re-request`；`billion-context-patched/tests/adapter-google.test.ts` → `google parseStream: thought parts reach reasoning with their signature`
- **AC-4 续写请求精确字节回放、代理工具拦截与回显标签剥离**：续写轮次按字节一致回放铸币轮次出站内容且 `countTokens` 不污染续写缓存；续写轮次保持代理工具拦截开启（模型在续写中调用代理工具由代理内部完成并在 Round 2 剥离 `continuationToken`），正常记账且不以空历史覆盖缓存抓拍；非改写分支响应剥离模型回显的 `<acp>` 渲染标签，同时原样保留 `thoughtSignature`。
  - 校验：`billion-context-patched/tests/issue6963-v1internal-continuation.test.ts` → `#6963 A: a continuation leg replays the minting leg's egress inner byte-identical`、`#6963 C: countTokens egress does not clobber the continuation cache`、`#6963 F: continuation leg strips echoed <acp> tags while preserving thoughtSignature`、`#6963 G (AC-P2): continuation leg intercepts proxy tool calls, strips continuationToken on Round 2, and preserves billing`
- **AC-5 非中性错误直接透传与 400 单次限定降级重试**：重请求遇 `401`/`403`/`429`/`5xx` 及超窗 `400` 均不触发思考块剥离重试；中性 `400` 保持至多一次的降级重试能力。
  - 校验：`billion-context-patched/tests/issue6964-401-strip-retry.test.ts` → `#6964 a: a 401 on the re-request propagates — no doomed strip-retry`、`#6964 b: a neutral 400 on the re-request still gets the degraded strip-retry (gate scoped to 400)`、`#6964 c (AC-P4): status-code matrix (401/403/429/500/503/overflow-400) never strip-retries, and double-400 degrades at most once`
- **AC-6 无签名同级函数调用与 Google 线协议契约**：签名与无签名并行工具调用及结果作为原子轮次折叠；用户侧分片顺序与签名首帧满足线协议契约。
  - 校验：`billion-context-patched/kernel/tests/issue7913-gemini-unsigned-sibling.test.ts` → `groups signed + unsigned parallel calls with their results as one atomic turn`、`withdraws the whole turn when the signed half folds and the unsigned sibling stays visible`；`billion-context-patched/tests/wire-contract.test.ts` → `WC-018 validates user-side part order on the Google wire (plain text before functionResponse)`、`WC-027 validates that a signing conversation never leads a model content with an unsigned functionCall`
- **AC-7 路由配置解析、后缀窗口归一化与流式异常/失控保护**：路由表按 `{ url: { models } }` 解析；推理后缀（含 `-tiered`、`-xhigh`、`-thinking`）剥离回退基础窗口与定价；中途 Google 报错不丢已生成内容；失控枚举被拦截且正常短文不误判。
  - 校验：`billion-context-patched/tests/routing.test.ts` → `providers map is parsed as { url: { models } }`；`billion-context-patched/tests/registry.test.ts` → `bundledSnapshotLookup` 系列；`billion-context-patched/tests/google-stream-errors.test.ts` → `#6629: text and reported usage survive a later Google error`；`billion-context-patched/tests/runaway-guard.test.ts` → `instance-A shape (265 monotonic tokens=0 tags) trips as acp-enumeration`、`legit short message (<=11 scattered tags, varied tokens) does NOT trip`
- **AC-8 压缩内循环系统提示分段对齐与 `v1internal` 解包取证**：Round 2+ 内部重发完整保留 Round 1 `systemInstruction.parts` 分段结构（含多段客户端系统提示与多段代理系统指令），保持字节级前缀一致；内循环的请求体取证、连续性自检与生成参数指纹均对 `v1internal` 内层 `request` 解包后记录，与 Round 1 同口径对齐。
  - 校验：`billion-context-patched/tests/lossless-cache-integrity.test.ts` → `AC-1: v1internal Round 2 re-request keeps systemInstruction byte-identical to Round 1 and records unwrapped forensics`
- **AC-9 Cloud Code 官方定价归属、默认上游、客户端识别与回显降噪**：`daily-cloudcode-pa.googleapis.com` 与 `cloudcode-pa.googleapis.com` 按模型族路由官方 `google`/`anthropic` 定价行（避免落入第三方中转价），`VARIANT_SUFFIXES` 覆盖 `-tiered` 后缀（全新纯离线环境如本地未拉取 `models-dev.json` 仍按快照或 `billing.prices` 回退）；默认兜底上游为 `https://daily-cloudcode-pa.googleapis.com`；`antigravity/*` UA 识别为 `"antigravity"`；常规 `[tag-echo]` 剥离记录为 `info`（防护功能与残余/伪造标记告警不变）。
  - 校验：`billion-context-patched/tests/antigravity-polish.test.ts` → `AC-2: Cloud Code host maps Gemini->google and Claude->anthropic with -tiered suffix stripping`、`AC-5 & AC-6: title cleaning, Antigravity UA detection, default upstream, health/maintenance APIs, and removed pack routes`
- **AC-10 并发代理工具单轮聚合、客户端主动中断保护与 `v1internal` 超窗模型学习**：同轮并发多个代理工具聚合成单次 `model` 轮次与单次 `user` 结果轮次（纯无 `id` Gemini 调用保持原样字节不伪造 wire `id`，重复或混合缺省 `callId` 自动唯一配对，失败变更帧按同一 `idSuffix` 精准剥离）；客户端主动断连/取消生成不触发 `armFailureShrink`、不扣熔断、不丢弃待投递检索（服务端空闲 watchdog `504` 仍记上游熔断且不双写）；`v1internal` 超窗 `400` 准确读取解包后真实模型名记录超窗墙，且保持既有 `40%/46%` 触发水位不变。
  - 校验：`billion-context-patched/tests/issue6964-401-strip-retry.test.ts` → `AC-P1: concurrent proxy tool calls in one round aggregate into a single model turn + single user turn with unique callIds`、`AC-P1: failed-only id-less mutating compress call strips ephemeral noid_0 frames on Round 2 retry`；`billion-context-patched/tests/adapter-google.test.ts` → `runCompressLoop Google re-request: parallel proxy-only calls [compress (signed), acp_status (unsigned)] keep thoughtSignature on every rebuilt model functionCall turn`；`billion-context-patched/tests/issue6963-v1internal-continuation.test.ts` → `#6963 H (AC-P3): client abort mid-request does NOT arm failure shrink or drop pending retrievals`、`#6963 I (AC-P4): v1internal overflow 400 learns unwrapped model ceiling without changing normal trigger ratio`
- **AC-11 压缩内循环 Round 2 估算刷新、客户端断流保锚与优雅停机 Keep-Alive 排空治理**：
  - 压缩内循环 Round 2+ 重发前按实际折叠体刷新出站估算与校准对，避免折叠后次轮触发虚假 `reportClipped` 飙升；客户端在首包前、流式输出中或内循环多轮重试中主动断连且未结算新用量时，恢复先前有效 `usage` 锚点并标记落盘（保留真实无用量上游的周期过期检测）。
  - `POST /__bili/shutdown` 响应附带 `Connection: close`；停机态立即释放已完成响应的空闲 HTTP Keep-Alive 连接（停机态 post-response linger 上限收敛至 `250ms`），复用旧 Keep-Alive 的新请求立即返回 `503 + Connection: close` 不再接单，同时保留在途活跃请求与未响应裸连接的既有排空延期保护。
  - 校验：`billion-context-patched/tests/fix-estimate-shutdown-audit.test.ts` → `AC-F1: in-loop Round 2 compress refreshes outbound estimate so post-fold turn never triggers false reportClipped`、`AC-F2: client mid-stream abort preserves prior usage anchor and estimate-grade snip uses post-fold size`、`AC-F3: graceful shutdown closes idle keep-alive sockets promptly and rejects new keep-alive requests with 503 + Connection: close`；`billion-context-patched/tests/issue3890-parent-gone-confirm-drain.test.ts` → `#3890 shutdown backstop extends while a connection is alive, then exits when it drains`
- **AC-12 常规提醒护栏配置透传、严格路由校验与宿主防绕过保护**：
  - `CompressSettings` 与 `COMPRESS_SETTING_FIELDS` 支持 `nudgeMinUsage`（百分比或 `[0, 1]` 数值，支持下层 `0`/`"0%"` 显式关闭）与 `nudgeIgnoredBackoff`（有限数值 `≥ 1`，支持下层 `1` 显式关闭），经 `global → provider → model` 最深覆盖并透传至内核；`parseRouteEntry` 对 `provider` 与 `model` 级 `compress` 同样执行严格 `parseCompressSettings` 校验，拒绝非法值覆盖上层合法护栏。
  - 宿主侧 `emergencyNudge` / `emergencyNudgeArmed` 同步遵守内核 `routineUsageHeld` 与非压力 `ignoredBackoff` 窗口；`prepareGoogle` 在宿主抑制投递（未发送至主模型）时回滚 `lastNudgeShownTokens`，防止未达主模型的提醒误触忽略退避。
  - 校验：`billion-context-patched/tests/routine-nudge-guard.test.ts` → `AC-3: parseCompressSettings validates nudgeMinUsage and nudgeIgnoredBackoff and rejects invalid values`、`AC-3: mergeCompress and applyCompressSettings enforce deepest-wins and explicit 0/0%/1 disable`、`Review P1-1: emergencyNudge and emergencyNudgeArmed respect routineUsageHeld and ignoredBackoff below maxContextLimitPct`、`Review P1-2: parseRouteEntry rejects invalid provider/model compress and resolveRequestConfig cascades cleanly`、`Review P1-3: prepareGoogle rolls back lastNudgeShownTokens when host suppresses nudge delivery`
- **AC-13 Google 通道提醒留存保缓存、续传/内循环闭环与非超窗 503/低水位防误武装**：
  - Google / `v1internal` 通道常规提醒在 Turn `T` 干净结算且当轮未发生真实折叠（由 `[Compressed ` 正匹配及按 `(blockId, runId)` 计算的 `compressFoldSignature` 双重判定，涵盖新建块与原地 `applyRefolds`，排除 `[Compression no-op]`/`refused` 与纯 `decompress`）时，以稀疏结构 `session.metadata.latchedNudges`（上限 `MAX_LATCHED_NUDGES = 8`，达上限不淘汰历史旧条，空时删键）锚定原尾部 user/tool 消息 `CoreMessage.id`；续轮回放保持 `contents[0..prevLast]` 在 Gemini（`WC-018`）与 Claude（`#5390`）两种分片顺序下均与 Turn `T` 逐字节一致，并同步透传 `v1internal` `MAX_TOKENS` 续传 leg 与内循环 Round 2；非 2xx、流截断、客户端取消或当轮折叠均不落账，后续折叠覆盖锚点或客户端撤回锚点时自动清理；`invariant-judge` 对历史留存提醒实行独立的按文本频次预算豁免（重复复制或当轮错位尾注仍触发红灯）。
  - `armFailureShrink` 跳过上游显式容量/过载 `503`/`529`（`No capacity available`、`UNAVAILABLE`、`overloaded_error` 等，显式超窗报文除外）及估算值低于有效上下文窗口 `50%` 的瞬时网络/断路器/5xx 失败，同时完整保留 `≥ 50%` 高水位与未知窗口通用故障的 `#604` 自救能力。
  - 校验：`billion-context-patched/tests/cache-friendly-nudge-and-hygiene.test.ts` → `AC-1: Google latched nudge preserves byte-identical prefix across ignored-nudge turns for both Gemini and Claude part orders`、`AC-1 & AC-2 & AC-4: end-to-end v1internal flow skips latch/shrink on 503 No capacity, latches ignored nudge with byte-exact Turn 2, skips latch on immediate compress, and prunes on later fold`、`AC-2: latched nudges enforce MAX_LATCHED_NUDGES cap without evicting old entries, stay idempotent, and prune on rewind`、`AC-4: shouldArmFailureShrink skips transient capacity 503/529 and low-water (<50%) failures while keeping high-water and overflow-5xx self-heal`
- **AC-14 代理模式 `absorb` 全链路 `inline-summary` 对齐与 `invariant-judge` 严格生产者豁免**：
  - 手动启用 `compress.absorb.enabled` 时，Google 代理通道全链路（`prepareGoogle`、`prepareGoogleCountTokens`、`refreshFolded`、`preflight` 及其软保护/futility 探针、`acp_status`/`liveCompressionRanges`、`uncoveredAudit`、`postCompressTail` 与 `executeAbsorb`）统一使用 `absorbViewMode: "inline-summary"`（插件通道维持 `"drop-pair"`），确保已吸收对在 Round 2 与后续轮次保留原签名工具调用和摘要文本、不产生虚假 `UNCOVERED HISTORY` 误报。
  - `prepareGoogle` 仅将本轮新注入 `[ACP absorb]` 提示的工具结果 ID 纳入 `sanctionedRewrittenIds`；主通道 `relay.ts` 与循环连续性检查 `maybeJudgeContinuity` 分别通过独立的 `sanctionedAbsorbedResultIds` 与 `sanctionedAbsorbedToolCallIds` 强制校验出站结果同时满足 `ABSORBED_SUMMARY_PREFIX` 前缀与 `!hasMediaPayload`（未剥离媒体或非吸收改写仍红灯报警），并对称跳过 `imageRescale` 产生的 `[bili][resized]` 合成注记，使提示轮、降采样后吸收 Round 2 及后续稳态轮全部 `ok: true` 且不掩盖同级未吸收消息篡改。
  - 校验：`billion-context-patched/tests/absorb.test.ts` → `AC-4: end-to-end Google v1internal proxy absorb keeps signed tool-call, retains summary on Round 2 and Turn 2+, and passes invariant-judge cleanly`、`Review regressions: ingestClean preserves [ACP absorb], inline-summary status/uncovered stays aligned, rescale-note continuity passes, secret summary redacts, and strict absorbed judge enforces media strip`
- **AC-14 失败折叠恢复尾 `user` 约束、续写段折叠视图同步与环内连续性豁免**：① Google/Vertex 环内仅调用 `compress`/`decompress` 且全部失败触发 `#5220` 恢复重发时，在剥离失败工具帧并保留回执后自动补齐合成 `user` 延续消息，且 `adapter-google.ts` 在 `buildRequest` 末段提供结构级护栏确保出站 `contents` 永不以 `role: "model"` 结尾；同时保护无 `id` Gemini 环内调用不被拆散产生孤儿 `functionResponse`。② `v1internal` Leg 1 环内折叠后通过 `wireTransform` / `noteV1EgressInner` 同步刷新 `v1ContinuationReplay.processedMessages` 并对尾部消息去重，使 Leg 2 调用代理工具时基于折叠后最新视图重建。③ Round 2 `maybeJudgeContinuity` 承接 `settledBody` 与 `loopSanctionedRewriteIds`（含 `refreshFolded` 搭便车裁剪提交 ID），消除折叠点前合法改写触发的假 `I2` 告警。
  - 校验：`billion-context-patched/tests/issue6964-401-strip-retry.test.ts` → `AC-P1: failed-only id-less mutating compress call strips ephemeral noid_0 frames on Round 2 retry`、`AC-H1: Google/Vertex Round 2 recovery never ends with role=model (failed compress, failed decompress, signed reasoning + failed compress)`；`billion-context-patched/tests/issue6963-v1internal-continuation.test.ts` → `AC-H1: v1internal continuation leg after Leg 1 in-loop compress rebuilds Leg 2 proxy-tool round from folded view`；`billion-context-patched/tests/lossless-cache-integrity.test.ts` → `AC-H1: Round 2 continuity judge exempts refreshFolded piggyback batch-prune rewrites before summary anchor`、`AC-H3 (relay/loop): Round 2 upstream error, non-streaming, and non-rewriter bypass clear stale pendingFold flags while countTokens preserves them`
- **AC-15 `acp_retrieve` 可见性标记独立图标、纯净标题与入站剥离闭环**：`buildVisibilityMarker` 为 `acp_retrieve`（及返回 `[acp-retrieved ` 头的自定义 `ccr.toolName` 别名）分配单码点 `\p{So}` 图标 `📄`（与 `compress` 的 `📦` 区分），基于末次 `] Stored original ` 准确剥离内部提示语与残余 `]`（兼容正则 `pattern` 含 `]`），且不因检索正文出现 `FAILED`/`not found`/`is required` 而误判为 `❌`；`acp_retrieve` 及自定义别名真实失败（含 `retrieve <ref>: invalid ...` 非法切片）准确标为 `❌`；Google 与通用入站 `stripRawStage` 完整剥离历史重发中的 `📄 [ACP]` 行。
  - 校验：`billion-context-patched/tests/issue1029-acp-marker-stale-refs.test.ts` → `buildVisibilityMarker: acp_retrieve uses distinct 📄 icon, cleans header, ignores body keywords, marks real errors ❌, and strips cleanly on Google resend`

## 5. 明确不做什么（Non-Goals）

- 不代管或缓存用户的 Google/Anthropic 登录凭据与 OAuth 刷新流程（认证失败交还客户端处理）。
- 不承接 OpenAI / Anthropic 直连 / Responses / CommandCode / WebSocket / HTTPS MITM 证书拦截、DSH/Host-Profiles 插件模式、Snapshot 影子平面、Rollout 灰度、LLM 裁决提醒（`nudge-decide`）或假补全（`fake-completion`）等非 Antigravity 协议与已下线外围模块。
- 不为后台 side-request 注入压缩工具或篡改其 `requestType`。
- 不在代理层替模型伪造缺失的 `thoughtSignature`。
- 不修改或跳过上游安全策略响应（Google safety feedback 保持为终止策略响应）。
- 不在 `v1internal` 上默认启用 25% 输出余量预留（Headroom），保持 Antigravity `1M` 窗口下既有 `40%/46%` 触发节奏不变（仅学习真实超窗 400 墙体）。
- 不兼容官方 `v1internal` 线上不存在的 `snake_case` 响应字段（如 `thought_signature`/`function_response`）。
- 不改动并行「真实工具 + 代理工具」流尾 `STOP` 帧与可见性标记帧的发送时序。

## 6. 技术约束（Constraints）

- 聚焦 Google / `v1internal` 单线协议适配，所有出站消息结构必须通过 `wire-contract` Google 线协议约束检查。
- 透传 `v1internal` 响应顶层错误帧时禁止二次封包嵌套；对带 `thoughtSignature` 的文本分片及 `thought: true` 分片严禁运行会破坏字节一致性的标记剥离。
- 流式 SSE 解码必须正确处理多字节 UTF-8 与跨 TCP 分片截断的 `\r\n` 边界。
- 未注册控制面路径不得污染未识别路径告警统计，同时严格保留客户端传入的原始路由上下文。
