# 变更规格：方案 B 平衡彻底瘦身与纯 SQLite 单轨收口（plan-b-streamline）

- **状态**：实施中（用户已确认方案 B + Node `>= 22.13` 原生 `node:sqlite`）
- **影响模块**：`windows-launcher`、`proxy-routing-v1internal`、`compression-kernel-ccr`、`cache-prune-hygiene`、`storage-sessions-dashboard`、`quality-gates-bench`

## 1. 解决什么问题（Problem）

仓库在向 Antigravity（Google `v1internal` + Windows）单线收口后，仍残留超过 3 万行上游多宿主/多协议死分支、旧版 `.json` 会话与 `shadow` 双写迁移轨、旧 Node 20 多 SQLite 驱动在线下载自举层、未完成实验孤岛、以及看板旧页面死词条与零调用路由。这些历史包袱大幅抬高了阅读、排障与改造成本。本次按“方案 B”系统移除确认冗余与双轨兼容层，同时完好保留全部既有 Antigravity 真实功能、核心护栏与内核协议通用性。

## 2. 可量化达标标准（Quantifiable Metrics）

- **生产源码显著减负**：在不牺牲可读性与不削弱既有护栏的前提下，生产源码净减少 **≥ 25,000 行**（目标 2.8 万–3.4 万行），清理全部已核实的死孤岛文件与旧 `.json`/`shadow` 双轨代码。
- **单轨纯净运行**：持久化固定为单一纯本机 SQLite 轨，直接走 Node 内置 `node:sqlite`（最低运行版本要求 `Node.js >= 22.13`），不再存在 `.json` 会话读写、双写比对或运行时在线下载二进制驱动路径。
- **静态门禁零红线**：`npm run typecheck`、`npm run build`、`npm --prefix kernel test`、`npm run bench -- --assert`（4/4 PASS）、`npm run check:unused-exports`（0 未用导出）、`npm run check:test-import-graph`（0 坏引用）与全量 `npm test` 全部以退出码 `0` 通过。
- **真实路径端到端零回归**：隔离端口与临时目录启动新版 `dist/index.js` 后，健康检查、简体中文看板、Google `v1internal` 往返/压缩/续写与 `/__bili/shutdown` 优雅停机全链路通过。

## 3. 使用场景（Scenarios）

1. **Antigravity 日常启停与对话**：用户通过根目录启动脚本一键拉起代理与 Antigravity，主对话、长输出续写、后台侧请求保护、三层压缩/解压、CCR 报错豁免与多图恢复行为与瘦身前完全一致。
2. **纯 SQLite 持久化与空间治理**：会话、压缩块、CCR 内容、`prefix-affinity` 全部走单一 SQLite 库读写，保留 CAS deflate 压缩、内联压缩块、在线 `VACUUM INTO` 备份与损坏修复、异步无损瘦身（`compact`）与 7 天安全 GC。
3. **简体中文看板与排障工具**：监控面板继续提供健康卡片、冲突横幅、快捷配置、会话与块树、定价编辑、会话报告导出（`web/report.ts`）、实时日志检索、脱敏诊断导出以及 `bili acp-cache diff` / `bili export` / `bili storage` / `bili sessions` 命令。

## 4. 验收条件（Acceptance Criteria）

- **AC-1 内核零引用模块与搜索精简**：移除 `kernel/src/` 零引用死模块（`wire/{mirror,compress-detect,formats}.ts`、`filter/*`、`rebuild.ts`、`transform-channel.ts`、`persist/state-merge.ts`、`report.ts:buildRecap`）与未用搜索算法（保留 `substring`），同时保留 `kernel/src/wire/{responses,anthropic,openai,demoted-thinking}.ts` 与 `kernel/src/panel/*` 的内核通用性。
  - 校验：`npm --prefix kernel run build && npm --prefix kernel test`
- **AC-2 外围死孤岛与方案 B 默认全关模块移除**：移除已核实死路孤岛（`snapshot/*`、`storage/snap.ts`、`durable-message-guards.ts`、`wire-drop-warn.ts`、`tool-pair-order.ts`、`msgid-pin.ts`、`strict-echo.ts`、`host-profiles.ts`、`rollout.ts`、`chain-checkpoint.ts`、`server/chain-artifacts.ts`、`egress-transforms.ts`、`system-anchor.ts`、`compat-drop.ts`、`model-endpoints.ts`、`acp-panel.ts`、`degenerate-retry.ts`、`anon-provenance.ts`、`foreign-block-sweep.ts`、`server/attribution-status.ts`、`server/session-lane.ts`）以及方案 B 拍板移除的默认全关模块（`output-steering`、`rules-feature`/`kernel/src/rules.ts`、`acp-block-ops`/`kernel/src/block-ops.ts`、`nudge-decide.ts`、`fake-completion.ts`、`packs` 多包加载与 `namedProviders`/`summaryModel` 跨路摘要）。
  - 校验：`npm run typecheck`、`npm run check:unused-exports`、`npm run check:test-import-graph` 及对应核心单测全绿
- **AC-3 纯 SQLite 单轨与原生 `node:sqlite`**：移除 `storage/engine-bootstrap.ts`、非 `node:sqlite` 驱动适配、`storage/backend.ts`、异步 MySQL 方法、`egress_*` 实验 op-log 表与分支、`encrypt.ts`、`persist-eperm.ts`、`kernel/src/persist/store.ts`、以及 `persist.ts`/`shadow.ts`/`session-gc.ts`/`web/sessions-data.ts`/`affinity-persist.ts` 中的旧 `.json` 会话与 `shadow` 双写迁移路径；同步将 Node 版本要求更新至 `>= 22.13`。原有 SQLite 损坏拒启、只读完整性校验、在线备份/修复、`compact`、CAS 压缩、7 天安全 GC 与停机刷盘闭环全部保持通过。
  - 校验：`tests/storage-ccr.test.ts`、`tests/storage-backup-repair.test.ts`、`tests/issue7156-storage-corruption.test.ts`、`tests/issue7574-storage-rollback-selfheal.test.ts`、`tests/antigravity-polish.test.ts`、`tests/runtime-polish-and-compact.test.ts`
- **AC-4 核心转发/配置/循环/媒体/身份与看板去非 Google 化**：移除 `src/` 内非 Google（Anthropic/OpenAI/Responses/MITM/Resign/DSH/Codex/Pi/pluginMode）分支、`session-id.ts`/`prefix-affinity.ts`/`fork-adoption.ts`/`instance.ts` 多宿主分支、`web/i18n.ts` 零引用死词条、`web/client.ts` 死横幅与重复 Markdown 解析器、`web/styles.ts` 死 CSS、`admin.ts` 零调用 `/__bili/replicas*` 与 `/__bili/snapshot/r3-*` 路由；保留 `prefix-affinity` SQLite 持久化与同深度消噪、`resumeInheritance`、`web/report.ts`、`acp-cache-diff.ts`、`context-analysis.ts`、`export.ts`。
  - 校验：`tests/issue3129-v1internal.test.ts`、`tests/issue6457-v1internal-checkpoint.test.ts`、`tests/issue6842-google-signed-ordinary-text.test.ts`、`tests/issue6963-v1internal-continuation.test.ts`、`tests/issue6964-401-strip-retry.test.ts`、`tests/lossless-cache-integrity.test.ts`、`tests/cache-friendly-nudge-and-hygiene.test.ts`、`tests/absorb.test.ts`、`tests/web-sessions.test.ts`、`tests/web-i18n.test.ts`、`tests/admin-origin.test.ts`、`tests/windows-launcher.test.ts`
- **AC-5 全量回归、独立审查与端到端实测**：全量构建、`npm test`、`bench --assert` 与独立 `reviewer` 冷审通过；在隔离端口与临时目录完成真实 `dist/index.js` 端到端实测；全部变更同步合回 `specs/*.md` 并清理本临时稿。

## 5. 明确不做什么（Non-Goals）

- 不删除 `kernel/src/wire/{responses,anthropic,openai,demoted-thinking}.ts` 与 `kernel/src/panel/*`（保留内核通用性）。
- 不删除 `src/web/report.ts`、`src/acp-cache-diff.ts`、`src/context-analysis.ts`、`src/export.ts` 看板交接导出。
- 不为了凑行数压缩代码可读性，不删减任何数据安全、脱敏、Windows 代理/启停、签名保真或故障熔断护栏。
- 不自动执行远端 `git push`，不中断本机正在服役的 `8787` 代理实例或触碰真实用户 SQLite 库。

## 6. 技术约束（Constraints）

- 每波清理独立提交到 `refactor/plan-b-streamline` 分支并跑通门禁后再进入下一波；涉及删除被测试引用的模块时，同步移除或更新对应测试并确保 `check:test-import-graph` 与 `check:unused-exports` 始终为 `0` 报错。
- 维持 `UTF-8`（无 BOM）+ `LF` 编码、仅监听 `127.0.0.1`、完整保留两份 `LICENSE` 署名条款。
- 修改 `kernel/src/` 后必须先运行内核构建再执行 `npm run typecheck` 或打包。
