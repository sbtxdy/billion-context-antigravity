# 模块规格：本地存储、会话自愈与监控看板（storage-sessions-dashboard）

- **状态**：现状基准（Baseline）
- **管辖范围**：`billion-context-patched/src/storage/`、`billion-context-patched/src/store.ts`、`billion-context-patched/src/storage-backup-repair.ts`、`billion-context-patched/src/session*.ts`、`billion-context-patched/src/cache-ledger.ts`、`billion-context-patched/src/server/admin.ts`、`billion-context-patched/src/web/`。

## 1. 解决什么问题（Problem）

把长会话状态、压缩块、CCR 原始内容与费用/缓存命中账本安全可靠地持久化到本机 SQLite，在进程异常、版本回退或磁盘损坏时具备检测、隔离与自愈能力；同时提供仅限本机访问的实时网页看板与管理接口，让用户清晰查看省费效果、缓存命中率、实时日志与脱敏后的诊断信息。

## 2. 可量化达标标准（Quantifiable Metrics）

- **账本数学闭合率 100%**：增量缓存账本（`cache-ledger`）与内核批处理核账结果完全闭合；冷启动 miss 与纯追加准确归入新内容桶，不被误判为缓存失效。
- **存储安全与防误操作率 100%**：健康数据库拒绝被 `repair` 误覆盖；存在活跃写进程锁（`index.db.lock`）时拒绝修复操作；单条损坏 `payload_json` 降级为 `NULL` 而不拖垮整个看板会话列表。
- **管理接口本机防护率 100%**：`/__bili/*` 拦截所有 DNS-rebinding 恶意 Host（含带/不带 `Origin`），未知 `/__bili/` 路径 100% 返回本地 `404` 绝不误转上游。
- **诊断导出脱敏强制率 100%**：`redactForPublish` 无论本地 host 掩码是否开启，均 100% 剥离密钥、私网主机地址与本机 `$HOME` 用户名路径。
- **配置保存强校验**：看板修改计费定价时，非法格式 100% 返回 `400` 拒收；底层配置文件已损坏时 100% 返回 `409` 阻止覆盖写入。

## 3. 使用场景（Scenarios）

1. **会话持久保存与跨重启恢复**：代理正常停机或重启后，已压缩块、CCR 内容仓库与会话统计从 SQLite 无缝恢复，无需重新压缩。
2. **数据库异常检测与备份自愈**：发现截断或损坏的索引库时通过校验告警、隔离旧库并从验证通过的备份恢复或抢救可用记录；兼容旧版本读写后的回退自愈。
3. **异常会话自愈与垃圾回收**：超龄且从未压缩的小会话按门槛安全清理，畸形状态文件不被误判为空文件误删。
4. **简体中文监控看板与实时日志检索**：用户访问 `http://127.0.0.1:8787/__bili/` 查看简体中文总览、费用节省、缓存命中曲线、压缩块树、在线调整计费单价，以及带上下文合并的日志检索和一键脱敏诊断导出。

## 4. 验收条件（Acceptance Criteria）

- **AC-1 统一存储与 CCR 实时入库读回**：完整模式下实时 CCR 内容入库后，即使旧 sidecar 文件移除仍能完整提供读取服务。
  - 校验：`billion-context-patched/tests/storage-ccr.test.ts` → `ccr: full mode ingests the LIVE store and serves it after the sidecar is gone (#2960 ③)`
- **AC-2 存储健康校验、备份防误覆盖与写锁保护**：截断库被判定为 `FAIL`；健康库拒绝被 `repair` 替换；存在活跃 `index.db.lock` 时拒绝修复。
  - 校验：`billion-context-patched/tests/storage-backup-repair.test.ts` → `quickCheckVerdict: healthy db passes, truncation is a corrupt FAIL verdict`、`repair refuses to swap a HEALTHY index for a backup (rollback-by-typo guard)`、`repair refuses while another live process holds index.db.lock`
- **AC-3 损坏载荷容错与旧版回退自愈**：空、截断、非对象字面量（`null`/`[]`/`123`）或损坏 `payload_json`/`stats_json`/`metadata_json` 均不导致看板列表崩溃，开库不盲写并在首次写入时显式暴露损坏；旧版仅读不写时升级后完整无损。
  - 校验：`billion-context-patched/tests/issue7156-storage-corruption.test.ts` → `#7156 FIX 1: an empty payload_json degrades to NULL instead of killing webSummaryRows`、`#7156 FIX 4 (2026-11-21 per-session rework): open no longer writes — a pre-verdict corruption boots, then surfaces loudly at the first ingest write`；`billion-context-patched/tests/issue7574-storage-rollback-selfheal.test.ts` → `a session the older build only read (never saved) is intact after re-upgrading`；`billion-context-patched/tests/runtime-polish-and-compact.test.ts` → `AC-S4: webSummaryRows tolerates every corrupted payload_json, stats_json, and metadata_json shape without throwing`
- **AC-4 增量缓存账本闭合与会话垃圾回收安全**：增量账本与批处理一致、冷启动归入新内容桶；GC 同时满足年龄/未压缩/体积三重门槛（完整计入 `ccr_entries.orig_hash` 原件去重字节数），且保留含畸形状态/损坏 `.json` 的磁盘文件及其对应的 SQLite 会话。
  - 校验：`billion-context-patched/tests/cache-ledger.test.ts` → `incremental ledger closes the same identity as kernel batch`、`cold-start miss lands in the new-content bucket (no baseline, #1891); pure append is new content`；`billion-context-patched/tests/issue4796-gc-batched-sweep.test.ts`、`billion-context-patched/tests/antigravity-polish.test.ts` → `AC-4: SQLite CAS compresses new blobs transparently, reads legacy sha256 rows, and safe GC preserves compressed sessions`；`billion-context-patched/tests/runtime-polish-and-compact.test.ts` → `AC-S2: session GC counts CCR orig_hash bytes and protects SQLite rows backed by corrupt .json files`
- **AC-5 看板真实脚本执行、空 DOM 容错与热重载同步**：以 `renderPage()` 实际输出的 DOM 与内联脚本在沙箱中真实执行验证 `#/` 概览页与 `#/config` 配置页——直通模式关闭按钮仅在非环境变量来源时显示、取消勾选 `absorb` 保留 `mediaOnly` 等子字段、缺省 DOM 节点不抛错；`PUT /__bili/config` 与 `POST /__bili/config/reload` 即时同步运行态 `opts.debug`。
  - 校验：`billion-context-patched/tests/web-sessions.test.ts` → `dashboard overview renders cleanly against real renderPage() DOM IDs (no missing-element TypeError)`、`#1535: web UI stays aligned with the model-switch column`；`billion-context-patched/tests/runtime-polish-and-compact.test.ts` → `AC-S3: real dashboard JS execution verifies clear-passthrough visibility, quick-absorb sibling preservation, null-DOM safety, and live opts.debug sync`
- **AC-6 管理端点安全、计费配置强校验、日志查询与诊断强制脱敏**：拦截 DNS-rebinding、未知 `/__bili/` 本地 404、管理探针返回真实健康态；定价 `PUT` 拒绝非法格式（`400`）且损坏配置阻断写入（`409`）；日志上下文重叠区间自动合并；诊断导出无条件强制脱敏。
  - 校验：`billion-context-patched/tests/admin-origin.test.ts` → `admin endpoints: DNS-rebinding Host is rejected with and without Origin (#115)`、`unknown /__bili/ path → 404 locally, not forwarded to upstream (#346)`；`billion-context-patched/tests/admin-probe.test.ts` → `integration: absolute-form management probes answer with real health state (#1073)`；`billion-context-patched/tests/billing-web.test.ts` → `#4899 pricing PUT: invalid shapes are rejected loudly (400), never silently dropped`、`#4899 pricing PUT: a broken config file still blocks every structured save (409 guard intact)`；`billion-context-patched/tests/web-logs-query.test.ts` → `ctx: overlapping ranges merge into one contiguous block`；`billion-context-patched/tests/web-storage-diagnostics-redaction.test.ts` → `#4427 redactForPublish composes secret scrub + host mask + home-path strip in one pass`、`#4427 publish redaction holds even when local host-masking is disabled`
- **AC-7 超 512KB / `v1internal` 断层精确取证、`batch-prune` 归因与自检消噪**：出站载荷超过 `512 KiB` 或携带 `v1internal` 外壳时，断层检测基于发送时逐条消息指纹与系统/工具指纹精确定位 `msgIndex` 与字节偏移，准确区分中段改写、纯尾部追加与回退（不误归因上游侧）；独立 `batch-prune` 提交导致的断层单列归因至 `prov="batch-prune"`（未启用 `batch-prune` 会话保持稀疏不改变既定持久化黄金快照，且旧版带历史提交记录的会话升级首轮不误归因）；`invariant-judge` 对账本可证明的 `ingestClean`/`batchPrune` 改写、`[bili][resized]` 注释与合规尾部注入免误报并修复含思考分片时的 `carrier-drift` 游标，同时对未登记篡改、空载荷抹除及错位插在折叠载体前的元素保持红灯。
  - 校验：`billion-context-patched/tests/lossless-cache-integrity.test.ts` → `AC-4a: cache-ledger catches >512KB mid-history rewrites with exact msgIndex, proves >512KB tail appends, and attributes batch-prune`、`AC-4b: invariant-judge eliminates false positives while keeping real defects red`、`P0 #2 & P1 #5/#7: deferredProxy retry/drop observability, pre-upgrade batchPrune baseline, and reachesTarget floor`
- **AC-8 SQLite CAS 透明压缩、纯 SQLite 7 天安全清理与冷加载降噪**：`content` 表新增 `>= 256B` 且压缩收益 `> 10%` 的正文使用 `node:zlib` raw deflate（`algo='sha256+deflate'`），向下透明兼容既有 `algo='sha256'` 行与异常损坏回退；仅在 SQLite 主存储权威模式下执行纯 SQLite 安全清理（`shadow` 模式不越权触碰盘上 `.json` 文件），严格保留所有含压缩块或未超龄会话并增量回收空间，且周期定时器常驻确保看板热开启即生效；从未压缩会话（`compressions=0`）冷加载记 `info` 不误报 `#3573`。
  - 校验：`billion-context-patched/tests/antigravity-polish.test.ts` → `AC-4: SQLite CAS compresses new blobs transparently, reads legacy sha256 rows, and safe GC preserves compressed sessions`；`billion-context-patched/tests/issue3573-cold-load-diagnostics.test.ts` → `#3573: a never-compressed session (refs>0, blocks=0, compressions=0) logs at info without warning`
- **AC-9 Antigravity 专属健康卡片、冲突横幅恢复、快捷配置对齐、标题清洗与外围清理**：首页展示 `/__bili/dashboard-health` 健康卡片（存储占用、Antigravity 关键开关实态、定价状态、告警计数及一键在线备份/瘦身压缩/安全清理按钮）并恢复 `#conflicts-banner`；快捷配置面向 `providers["https://daily-cloudcode-pa.googleapis.com"].compress`（含 `sessions.gc` 与防顶层覆盖回弹保护）；会话标题自动剥离 `<USER_REQUEST>`/`<ADDITIONAL_METADATA>`/`<USER_SETTINGS_CHANGE>`、从子代理/蜂群派发消息 `<SYSTEM_MESSAGE>` 内的 `[Message] ... content=...` 提取真实任务标题，同时继续跳过纯 `SessionStart` 系统钩子通知；彻底移除未使用的 `/__bili/packs*`、`/__bili/replicas*`、`chat-pack`、`#/blog`、`#/updates`、`quick-pck`、`quick-wm` 及死横幅/冗余 CSS/未用 i18n 键。
  - 校验：`billion-context-patched/tests/antigravity-polish.test.ts` → `AC-5 & AC-6: title cleaning, Antigravity UA detection, default upstream, health/maintenance APIs, and removed pack routes`；`billion-context-patched/tests/runtime-polish-and-compact.test.ts` → `AC-1: subagent and swarm dispatch messages inside SYSTEM_MESSAGE derive readable titles while hooks stay skipped`；`billion-context-patched/tests/web-i18n.test.ts`、`billion-context-patched/tests/web-conflict-banner.test.ts`、`billion-context-patched/tests/web-sessions.test.ts`
- **AC-10 优雅停机端到端刷盘闭环、压缩块内联透明压缩与存量非阻塞安全瘦身**：全部停机及异常退出路径均强制先刷新会话（保持 SQLite 开启，并防 `finishDrain` 重入）、再将 `prefix-affinity` 落盘至 SQLite `kv_store`、最后幂等关闭存储句柄，消除停机 `database is not open` 报错与异常降级落盘；`blocks.summary_bytes` 对 `>= 256B` 且压缩收益 `> 10%` 的内容采用 4 字节 `\0BCZ` 魔数 + `deflateRaw` 透明存储，保持非空自包含（符合 Ruling 7439-2）且向下兼容历史明文与篡改漂移检测；提供 `POST /__bili/storage/compact`（受 loopback 与防 DNS-rebinding Host 保护，非法 `vacuum` 返回 `400`、进程内并发重入或活跃外进程写锁返回 `409`）及看板健康卡片“一键瘦身压缩”按钮，严格先执行在线一致备份（自动按保留上限默认 `3` 份旋转清理过旧备份且永不删新快照，失败即中止；CLI `bili storage backup` 配置 `PRAGMA busy_timeout = 5000` 容忍在役代理短写锁），再按主键游标与 UTF-8 字节长度（`CAST(... AS BLOB)`）分批异步让出事件循环无损重压历史 `content` 与 `blocks.summary_bytes`（逐条字节级回环验真 + 跳过不可压缩行 + 行版本条件）、清零引用孤儿并按需 `VACUUM` 回收磁盘空间，二次执行严格幂等且不删除任何会话、消息或压缩块。
  - 校验：`billion-context-patched/tests/runtime-polish-and-compact.test.ts` → `AC-2: graceful shutdown flushes prefix-affinity into SQLite before closing storage without fallback or error`、`AC-4: inline blocks.summary_bytes compresses transparently, legacy rows compact losslessly after backup, and admin endpoint enforces guards`、`AC-S4: real startServer + POST /__bili/shutdown flushes prefix-affinity into SQLite before closing storage`、`AC-S1: compact rotates backups (keep<=3), yields across multi-batch/incompressible rows, guards concurrent 409, and CLI backup tolerates live open DB`；`billion-context-patched/tests/storage-block-content-join.test.ts`
- **AC-11 单实例 `prefix-affinity` 同深度写盘消噪与真跨实例分叉保留**：`affinity-persist` 记录本进程最近一次 hydrate 或写盘已知的 `(sessionId → depth, tailHash)`，单进程在相同 `depth` 上连续刷新 `tailHash` 合并写盘时不再误记为跨实例 `#1724` 分叉（统一 SQLite `kv_store` 与旧文件双路径均零误报）；当外部进程独立改写同一 `sessionId` 的同深度 `tailHash` 时仍准确检出分叉、输出 `#1724` 日志并按 `lastSeen` 安全合并。
  - 校验：`billion-context-patched/tests/cache-friendly-nudge-and-hygiene.test.ts` → `AC-3: prefix-affinity unified and legacy writes suppress single-instance same-depth fork noise while detecting real external-process forks`
- **AC-12 在线瘦身停机协作、HTTP 备份一致性校验、热重载对称性、看板全量定价与 Quick Config 路由对齐**：① `compactStorage`/`compactStorageAsync` 复用分批零引用清理并支持停机协作中止（`aborted: true, vacuumed: "none"`），优雅停机经 `requestCompactAbortAndWait` 待在途压缩安全退出后再刷盘并关闭 SQLite 句柄。② HTTP `POST /__bili/storage/backup` 写出后强制以只读连接跑 `PRAGMA quick_check(1)`，失败立即删坏快照且绝不轮转删除旧健康备份；`/storage/backup`、全模式 `/storage/gc`、`/storage/compact`、`/storage/restore` 均刷新 15s 磁盘摘要缓存。③ `PUT /__bili/config` 与 `POST /__bili/config/reload` 共用唯一 `applyHotReloadedOptions` 保持 18 项运行态字段与缓存刷新 100% 对称，按完整需重启键集在 `/__bili/health` 与 `/__bili/dashboard-health` 透出 `lastConfigReloadedAt` 与 `configRestartRequired`。④ Quick Config 在存在 Antigravity 路由时对全部 `compress.*` 控件一致按路由优先读写；`/__bili/pricing` 与 `/__bili/dashboard-health` 经 `listObservedSessionModels()` 扫描全部观测会话，不再被 8 条 `recent` 截断遗漏未定价模型。
  - 校验：`billion-context-patched/tests/runtime-polish-and-compact.test.ts` → `AC-H5: compactStorageAsync aborts cleanly on shutdown before VACUUM and sweeps zero-ref rows in batches`、`AC-H5: POST /__bili/storage/backup rejects corrupt backup before pruning older healthy backups and invalidates disk summary cache`、`AC-H5: PUT /__bili/config and POST /__bili/config/reload synchronize identical hot-reloadable ProxyOptions fields and report lastConfigReloadedAt`；`billion-context-patched/tests/billing-web.test.ts` → `AC-H5: /__bili/pricing and /__bili/dashboard-health discover unpriced models beyond the 8 most recent sessions`；`billion-context-patched/tests/antigravity-polish.test.ts` → `AC-H5: dashboard Quick Config reads and writes all compress controls consistently under Antigravity provider override`；`billion-context-patched/tests/web-ptools-position.test.ts`

## 5. 明确不做什么（Non-Goals）

- 不支持 MySQL 等远端数据库后端与 `better-sqlite3`/`sql.js`/`bun:sqlite` 多驱动自举，存储后端固定为 Node >= 22.13 原生 `node:sqlite`（默认纯 SQLite 单轨落盘，同时保留 `loadSync` 对既有历史 `.json` 会话信封的自动导入与显式 `storage.jsonWriter=on`/`shadow` 回退兜底，兼容既有 `index.db` 含旧表结构）。
- 不保留旧版客户端加密（`BILI_ENCRYPTION_KEY`/`encrypt.ts`）、zstd 信封编解码、采样回读 drift 检测与 `/__bili/replicas*` / `/__bili/snapshot/r3-*` 管理路由。
- 不保留英文/韩文多语言切换、在线自动升级/博客/更新日志页、网页自定义 Prompt Pack 编辑器（`/__bili/packs*` 与 `chat-pack`）、OpenAI `prompt_cache_key` 开关、外部 `pluginFullResendWatermark` 开关、外部轻模型代写摘要或已下线的实验性 `egress_*` / `l1_world` 层。
- 不向局域网或公网开放监控看板与 `/__bili/shutdown` 管理接口。
- 不在检测到配置语法损坏或未知状态数据时通过“静默覆盖/清空”强行恢复。
- 不把用户隐私路径、本机用户名或 API 密钥原样输出到可分享诊断包中。
- 不在缺少明确迁移与回退保护的情况下对历史 SQLite 表做破坏性字段删除。

## 6. 技术约束（Constraints）

- 数据库修复必须采用“先验证备份 → 原地隔离旧库 → 复制而非移动恢复”的安全模式，且启动阶段遵守只读打开原则，避免启动即写扩大损坏面。
- `/__bili/*` 路由必须兼容 SSH 端口转发等合法本机端口差异，但严格拒绝非本机恶意 Host 头。
- Web 看板与 API 改动不得破坏单 store 读写一致性（不得绕过统一存储另建私密状态副本）。
- 所有涉及日志展示、诊断导出或报错回显的界面字段，在输出前必须经过统一脱敏管道处理。
