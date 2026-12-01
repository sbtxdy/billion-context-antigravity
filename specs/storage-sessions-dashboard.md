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
3. **异常会话自愈与垃圾回收**：插件通道失联成为僵尸会话或连续 nudge 无收益时自动降级/抑制，健康信号恢复后自动复位；超龄且从未压缩的小会话按门槛安全清理，畸形状态文件不被误判为空文件误删。
4. **本地监控看板与实时日志检索**：用户访问 `http://127.0.0.1:8787/__bili/` 查看费用节省、缓存命中曲线、压缩块树、在线调整计费单价，以及带上下文合并的日志检索和一键脱敏诊断导出。

## 4. 验收条件（Acceptance Criteria）

- **AC-1 统一存储与 CCR 实时入库读回**：完整模式下实时 CCR 内容入库后，即使旧 sidecar 文件移除仍能完整提供读取服务。
  - 校验：`billion-context-patched/tests/storage-ccr.test.ts` → `ccr: full mode ingests the LIVE store and serves it after the sidecar is gone (#2960 ③)`
- **AC-2 存储健康校验、备份防误覆盖与写锁保护**：截断库被判定为 `FAIL`；健康库拒绝被 `repair` 替换；存在活跃 `index.db.lock` 时拒绝修复。
  - 校验：`billion-context-patched/tests/storage-backup-repair.test.ts` → `quickCheckVerdict: healthy db passes, truncation is a corrupt FAIL verdict`、`repair refuses to swap a HEALTHY index for a backup (rollback-by-typo guard)`、`repair refuses while another live process holds index.db.lock`
- **AC-3 损坏载荷容错与旧版回退自愈**：空或损坏 `payload_json` 不导致看板列表崩溃，开库不盲写并在首次写入时显式暴露损坏；旧版仅读不写时升级后完整无损。
  - 校验：`billion-context-patched/tests/issue7156-storage-corruption.test.ts` → `#7156 FIX 1: an empty payload_json degrades to NULL instead of killing webSummaryRows`、`#7156 FIX 4 (2026-11-21 per-session rework): open no longer writes — a pre-verdict corruption boots, then surfaces loudly at the first ingest write`；`billion-context-patched/tests/issue7574-storage-rollback-selfheal.test.ts` → `a session the older build only read (never saved) is intact after re-upgrading`
- **AC-4 增量缓存账本闭合与会话垃圾回收安全**：增量账本与批处理一致、冷启动归入新内容桶；GC 同时满足年龄/未压缩/体积三重门槛且保留含畸形状态的合法 JSON。
  - 校验：`billion-context-patched/tests/cache-ledger.test.ts` → `incremental ledger closes the same identity as kernel batch`、`cold-start miss lands in the new-content bucket (no baseline, #1891); pure append is new content`；`billion-context-patched/tests/session-gc.test.ts` → `isGcEligible: age + never-compressed + size gates all required`、`gcSessionFiles: keep valid JSON with malformed state or malformed companion content`
- **AC-5 僵尸会话自愈与优雅断连**：僵尸插件会话自动降级到代理工具注入并在请求头恢复后回切；空转 nudge 达窗口后自动抑制；客户端优雅关闭正确收尾。
  - 校验：`billion-context-patched/tests/issue2155-self-heal.test.ts` → `integration: zombie plugin session degrades to proxy tool injection, then recovers when the header returns`、`integration: nudge-idle loop (non-plugin) suppresses the nudge after the window`；`billion-context-patched/tests/graceful-close.test.ts` → `#1982 graceful client-side close (MITM + plain-TCP legs)`
- **AC-6 管理端点安全、计费配置强校验、日志查询与诊断强制脱敏**：拦截 DNS-rebinding、未知 `/__bili/` 本地 404、管理探针返回真实健康态；定价 `PUT` 拒绝非法格式（`400`）且损坏配置阻断写入（`409`）；日志上下文重叠区间自动合并；诊断导出无条件强制脱敏。
  - 校验：`billion-context-patched/tests/admin-origin.test.ts` → `admin endpoints: DNS-rebinding Host is rejected with and without Origin (#115)`、`unknown /__bili/ path → 404 locally, not forwarded to upstream (#346)`；`billion-context-patched/tests/admin-probe.test.ts` → `integration: absolute-form management probes answer with real health state (#1073)`；`billion-context-patched/tests/billing-web.test.ts` → `#4899 pricing PUT: invalid shapes are rejected loudly (400), never silently dropped`、`#4899 pricing PUT: a broken config file still blocks every structured save (409 guard intact)`；`billion-context-patched/tests/web-logs-query.test.ts` → `ctx: overlapping ranges merge into one contiguous block`；`billion-context-patched/tests/web-storage-diagnostics-redaction.test.ts` → `#4427 redactForPublish composes secret scrub + host mask + home-path strip in one pass`、`#4427 publish redaction holds even when local host-masking is disabled`

## 5. 明确不做什么（Non-Goals）

- 不向局域网或公网开放监控看板与 `/__bili/shutdown` 管理接口。
- 不在检测到配置语法损坏或未知状态数据时通过“静默覆盖/清空”强行恢复。
- 不把用户隐私路径、本机用户名或 API 密钥原样输出到可分享诊断包中。
- 不在缺少明确迁移与回退保护的情况下对历史 SQLite 表做破坏性字段删除。

## 6. 技术约束（Constraints）

- 数据库修复必须采用“先验证备份 → 原地隔离旧库 → 复制而非移动恢复”的安全模式，且启动阶段遵守只读打开原则，避免启动即写扩大损坏面。
- `/__bili/*` 路由必须兼容 SSH 端口转发等合法本机端口差异，但严格拒绝非本机恶意 Host 头。
- Web 看板与 API 改动不得破坏单 store 读写一致性（不得绕过统一存储另建私密状态副本）。
- 所有涉及日志展示、诊断导出或报错回显的界面字段，在输出前必须经过统一脱敏管道处理。
