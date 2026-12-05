# 模块规格：本地存储、会话自愈与监控看板（storage-sessions-dashboard）

- **管辖范围**：`billion-context-patched/src/storage/`、`billion-context-patched/src/store.ts`、`billion-context-patched/src/storage-backup-repair.ts`、`billion-context-patched/src/session*.ts`、`billion-context-patched/src/cache-ledger.ts`、`billion-context-patched/src/safety-monitor.ts`、`billion-context-patched/src/ttl-calibration.ts`、`billion-context-patched/src/server/admin.ts`、`billion-context-patched/src/web/`

## 核心职责与不可违反不变量

1. **原生 `node:sqlite` 统一存储与无损自愈**：
   - 固定采用 Node >= 22.13 原生 `node:sqlite`，启动只读打开 `index.db`（`openReadOnly` 配 `PRAGMA busy_timeout = 5000`），`driver.open` 跟踪真实 `isOpen` 状态；`dbFileIsAlreadyWal` 仅通过有界 100 字节文件头读取校验 SQLite 魔数与 WAL 标志位 `0x02/0x02`（不将整库读入内存），已开启 WAL 时直接跳过 `PRAGMA journal_mode = WAL` 防并发启动撞锁。
   - 0 字节常规库与截断库判定 `FAIL`，健康库拒绝被 `repair` 误覆，存在活跃 `index.db.lock` 时拒绝修复；备份恢复遵循“先校验备份 → 原地隔离旧库 → 复制恢复”。
   - 无备份 `salvageTable` 识别健康空表（零 `skippedTables`）、对 `>2000` 行多点及末行损坏二分无重无漏恢复、遇子表外键缺失降级逐行抢救；列表/概览/详情/树图全读路径对损坏或非对象 JSON 降级为 `NULL` 不崩溃，旧版仅读后升级无损。
2. **透明压缩、7 天安全 GC、在线备份与非阻塞瘦身**：
   - `content`（`>=256B` 且收益 `>10%`）透明采用 `sha256+deflate` 存储并兼容旧 `sha256` 行；新入库压缩块摘要统一由外键保护的 `content` CAS 单份承载（`blocks.summary_bytes = NULL`，消除双份冗余；读路径仍优先透明解码历史非空 `\0BCZ` / 明文 `summary_bytes`）；CCR 实时入库在旧 sidecar 移除后仍可完整读回。
   - 仅在纯 SQLite 主存储模式下运行双阈值安全 GC（未压缩会话默认 `sessions.gc.maxAgeDays=7` 且受 `maxTokens` 约束；含压缩块冷置会话可选配 `sessions.gc.maxAgeDaysWithBlocks` / `BILI_SESSION_GC_MAX_AGE_DAYS_WITH_BLOCKS`，缺省不删、`bili-antigravity.json` 默认 `14` 天，不受 `maxTokens` 拦截但严格守护在途/常驻活会话；不越权删盘上 `.json` 文件，完整计入 `ccr_entries.orig_hash` 原件去重字节，损坏 `.json` 关联行永久保护，同步清关联及孤儿 `retrieve/img/<dir>`、`retrieve/text/<dir>` 与旧扁平 `.txt` 并回收零引用 CAS）；从未压缩会话冷加载记 `info` 不误报 `#3573`。
   - `POST /__bili/storage/backup` 写出后强制以只读连接跑 `PRAGMA quick_check(1)`，失败即删坏包且绝不轮转删旧健康备份；`POST /__bili/storage/compact`（并发/外进程写锁 `409`，非法 `vacuum` `400`）先执行在线一致备份并按上限（默认 `3` 份）旋转旧备份，再按游标与 UTF-8 字节分批异步让出事件循环无损重压历史 `content`、对已校验与 `content` 逐字节及 SHA-256 一致的旧 `blocks.summary_bytes` 去重置空（CAS 缺失或不一致时退回原地 `\0BCZ` 无损压缩绝不丢副本）、清零引用孤儿、分批清空停写历史表 `eg_debug`（保留空表结构）、按需 `VACUUM`，二次严格幂等并支持停机协作中止（`aborted: true`）；相关存储变更同步刷新 15s 磁盘摘要缓存。
3. **优雅停机刷盘顺序与单实例消噪**：
   - 全部停机及异常退出路径须先经 `requestCompactAbortAndWait` 待在途瘦身安全退出，再在 SQLite 保持打开时刷新会话（防重入）、将 `prefix-affinity` / `safety-monitor` / `ttl-calibration` 刷盘至 `kv_store`，最后幂等关库，杜绝 `database is not open`；`SessionStore` 对并发重叠 `scheduleSave`/`writeNow` 的 `saveWritesInFlight` 采用引用计数，并在 `writeNow` 异常或 `writerOff` 时统一排空 `afterNextFlush` 等待者。
   - `affinity-persist` 记录本进程已知 `(sessionId → depth, tailHash)` 消除单实例同深度伪分叉日志同时保留真跨进程分叉检出；`served-markers` 对同本机 `origin` 且 `isPidAlive === false` 证实死亡的前任抑制伪 `[split-brain]` 告警（跨源及活 PID 仍报）。
4. **增量缓存账本、断层取证与提醒恢复**：
   - `cache-ledger` 与内核批处理 100% 闭合，冷启动/纯追加归入新内容桶；全量保留 `#1489` 历史行及 `agg`/`be`/`bl`/`bs` 指标，仅对 32 轮之前的旧行剥离 `bd`/`captureId`/`captureRound` 重取证字段以收敛 `metadata_json`；对已确认回报过缓存的同源 Google `v1internal` 上游，将 proto3 零值省略的 `cachedContentTokenCount`（`cached: null`）还原为 `0`（非同源/未确认缓存的代理与首轮冷启动仍隔离为 `unmeasured`），使压缩后重算、模型切换与断层真实归入 `compRepay` / `invalidation` / `cacheSamples`；`>512KB` 或 `v1internal` 出站载荷按逐条及系统/工具指纹精确定位 `msgIndex` 与偏移，独立归因 `batch-prune` 与 `emergency-truncate`，豁免 Round 2+ 等长替换临时 `acp_loop_*` 帧。
   - `invariant-judge` 豁免账本可证的 `ingestClean`/`batchPrune`/`absorb`/`[bili][resized]` 改写并修复思考分片 `carrier-drift` 游标，真缺陷保持红灯；`recordNudgeInject` 返回句柄 `NudgeRecoveryHandle`，仅发往上游前入账，干净完成或本请求真实折叠永久保留，未结算且零折叠中止时幂等摘除（首次创建且无剩余时删 `led.recovery` 键）。
5. **管理面安全、配置热重载对称与强制脱敏**：
   - `/__bili/*` 拦截 DNS-rebinding、恶意 Host 与未知路径（本地 `404` 绝不转上游）；全部写端点（`POST`/`PUT`/`PATCH`/`DELETE`）叠加拦截 `Sec-Fetch-Site: cross-site|same-site`（`403`）、跨端口/错主机 `Origin`（`403`，兼容 SSH 同端口转发并放行无头 CLI）与浏览器非 `application/json`（`415`）。
   - 定价 `PUT` 非法返回 `400`、损坏配置 `409` 阻止覆盖；`PUT /__bili/config` 与 `POST /__bili/config/reload` 共用 `applyHotReloadedOptions` 保持热重载字段对称（同步热重载 `streamErrorShape`/`degenerateTurn`/`dumpSse`），并使用 `src/config.ts` 的 `RESTART_REQUIRED_CONFIG_KEYS`（15 项，纳入 `modelContextLimit`、移除已热重载项）及 `diffRestartRequiredKeys`（跟踪顶层 `compress.messageTimestamps`）唯一真源透出 `lastConfigReloadedAt` 与 `configRestartRequired`。
   - `redactForPublish` 无论本机 host 掩码是否开启均强制剥离密钥、私网主机与 `$HOME`（覆盖 Windows CJK/正反斜杠/JSON 转义/`file:///`）；`web/diagnostics.ts` 复用 `parseBiliConfig` 解析 JSONC。
6. **简体中文看板、安全监测与经验 TTL 校准**：
   - 首页呈现 `/__bili/dashboard-health` 健康卡片（存储、开关、定价、告警、`safetyMonitor`、`#conflicts-banner` 与一键备份/瘦身/清理）；`listObservedSessionModels()` 扫描全量会话发现未定价模型；Quick Config 按 Antigravity 路由优先读写全部 `compress.*` 控件（其中 `quick-message-ts` 读写顶层 `compress.messageTimestamps` 并清理同路径下无效 provider 级副本）；增删定价保留同页未保存草稿与 `.cfg-dirty-note`；`.qmark` 浮层单次全局委托无泄漏；`session-title` 剥离 `<USER_REQUEST>` 等外层信封并提取子代理/蜂群任务标题（跳过纯 `SessionStart` 钩子）。
   - `src/safety-monitor.ts` 维护 5h 滚动监测、重模型/5 分钟突发与 `429` 关联；`src/ttl-calibration.ts` 按 `(upstream, modelFamily)` 跨会话积累 `warm`/`cold` 样本在 `(300s, 3600s]` 经验收敛（不重叠回退 `300s`/`600s`，绝不主动发续温包）；详情页展示 `ttl` 倒计时、`thinking` 占比（≥50% 预警）与 7 桶 `contextComposition`。

## 明确不做什么（Non-Goals）

- 不支持 MySQL 等远端数据库后端与 `better-sqlite3`/`sql.js`/`bun:sqlite` 多驱动自举，存储后端固定为 Node >= 22.13 原生 `node:sqlite`（默认纯 SQLite 单轨落盘，同时保留 `loadSync` 对既有历史 `.json` 会话信封的自动导入与显式 `storage.jsonWriter=on`/`shadow` 回退兜底，兼容既有 `index.db` 含旧表结构）。
- 不保留旧版客户端加密（`BILI_ENCRYPTION_KEY`/`encrypt.ts`）、zstd 信封编解码、采样回读 drift 检测与 `/__bili/replicas*` / `/__bili/snapshot/r3-*` 管理路由。
- 不保留英文/韩文多语言切换、在线自动升级/博客/更新日志页、网页自定义 Prompt Pack 编辑器（`/__bili/packs*` 与 `chat-pack`）、OpenAI `prompt_cache_key` 开关、外部 `pluginFullResendWatermark` 开关、外部轻模型代写摘要或已下线的实验性 `egress_*` / `l1_world` 层。
- 不向局域网或公网开放监控看板与 `/__bili/shutdown` 管理接口。
- 不在检测到配置语法损坏或未知状态数据时通过“静默覆盖/清空”强行恢复。
- 不把用户隐私路径、本机用户名或 API 密钥原样输出到可分享诊断包中。
- 不在缺少明确迁移与回退保护的情况下对历史 SQLite 表做破坏性字段删除。
- 不为偶发大 `handoffReply` 拆建独立 SQLite 表或破坏性修改既有 `sessions` 表结构（优先通过消除 `path=full` 退化解决主要主线程卡顿）。

## 核心验证入口

- `billion-context-patched/tests/storage-ccr.test.ts`
- `billion-context-patched/tests/storage-backup-repair.test.ts`
- `billion-context-patched/tests/issue7156-storage-corruption.test.ts`
- `billion-context-patched/tests/issue7574-storage-rollback-selfheal.test.ts`
- `billion-context-patched/tests/runtime-polish-and-compact.test.ts`
- `billion-context-patched/tests/cache-ledger.test.ts`
- `billion-context-patched/tests/issue4796-gc-batched-sweep.test.ts`
- `billion-context-patched/tests/antigravity-polish.test.ts`
- `billion-context-patched/tests/web-sessions.test.ts`
- `billion-context-patched/tests/admin-origin.test.ts`
- `billion-context-patched/tests/admin-probe.test.ts`
- `billion-context-patched/tests/billing-web.test.ts`
- `billion-context-patched/tests/web-logs-query.test.ts`
- `billion-context-patched/tests/web-storage-diagnostics-redaction.test.ts`
- `billion-context-patched/tests/lossless-cache-integrity.test.ts`
- `billion-context-patched/tests/issue3573-cold-load-diagnostics.test.ts`
- `billion-context-patched/tests/web-i18n.test.ts`
- `billion-context-patched/tests/web-conflict-banner.test.ts`
- `billion-context-patched/tests/storage-block-content-join.test.ts`
- `billion-context-patched/tests/web-ptools-position.test.ts`
- `billion-context-patched/tests/cache-friendly-nudge-and-hygiene.test.ts`
- `billion-context-patched/tests/batch-prune-idle-snip.test.ts`
- `billion-context-patched/tests/publish-json-home-paths.test.ts`
- `billion-context-patched/tests/audit-round4-regressions.test.ts`
- `billion-context-patched/tests/audit-round5-regressions.test.ts`
- `billion-context-patched/tests/audit-round6-regressions.test.ts`
- `billion-context-patched/tests/storage-open-busy-lock.test.ts`
- `billion-context-patched/tests/sysprompt-nudge-defer-and-abort-rollback.test.ts`
- `billion-context-patched/tests/issue6720-nudge-recovery.test.ts`
- `billion-context-patched/tests/agy-dart-enhancements.test.ts`
