# 变更规格：Antigravity 单通道与架构深度瘦身（slim-antigravity）

- **状态**：进行中（已获用户确认 3 项边界决策）
- **目标分支**：`refactor/slim-antigravity`（全部实测与审查通过后合并回本地 `main`，暂不推送远端）
- **影响规格**：`specs/proxy-routing-v1internal.md`、`specs/compression-kernel-ccr.md`、`specs/cache-prune-hygiene.md`、`specs/storage-sessions-dashboard.md`、`specs/quality-gates-bench.md`（`specs/windows-launcher.md` 保持契约不变）

## 1. 解决什么问题（Problem）

当前仓库因继承上游通用多端代理 `billion-context`，携带约 71.1 万行代码（生产源码 23.0 万行、测试 46.2 万行、工具脚本 1.8 万行），其中超过半数是 20 多种非 Antigravity 客户端插件/启动器、多协议四路分支、自动升级/远程公告/博客、MySQL 远程后端与多层老旧 JSON 双写兼容桥、以及上游发版/形式化验证脚本。这导致构建产出 19 个入口、修改核心逻辑绕弯严重、依赖冗余且测试耗时过长。需要在不破坏任何 Antigravity 真实使用能力与安全护栏的前提下，把全仓和主源码瘦身到原体积的一半左右，使代码直白好改。

## 2. 可量化达标标准（Quantifiable Metrics）

- **代码精简幅度**：生产源码从 230,127 行缩减至 ≤ 125,000 行（净减 ≥ 45%，目标 ~50%）；全仓代码（排除锁文件与文档）从 711,053 行缩减至 ≤ 355,000 行（净减 ≥ 50%）；打包构建入口从 19 个缩减至 1 个（`dist/index.js`）。
- **核心压测门禁 100% 绿灯**：`npm run bench -- --assert` 4/4 场景全部通过，Prompt Cache 前缀一致率 100%、报错保真率 100%、凭证脱敏检出率 100% 且误伤 0、摘要审计检出率 100% 且误报率 0%、CCR SHA-256 无损还原率 100%。
- **编译与静态健康 0 报错**：`npm run build`、`npm run typecheck`、`npm --prefix kernel test`、`npm run check:unused-exports`、`npm run check:test-import-graph` 与全量 `npm test` 全部 `exit code = 0`。
- **真实路径端到端 100% 通过**：隔离端口实测覆盖 `v1internal`（Gemini 4 与 Vertex Claude）主对话流式往返、后台超窗截断/413、签名与思考分片保留、continuation 回放、401 透传、CCR 报错豁免/切片拉取、44%→36% 无损 Emergency Snip、入站脱敏、摘要质检与日期锚定、简体中文看板 `/__bili/`（总览/会话/配置计费/日志/强制脱敏诊断）、既有 SQLite `index.db` 读回与重启持久、`/ __bili/shutdown` 优雅排空释放锁，以及根目录 Windows 启停脚本测试。

## 3. 使用场景（Scenarios）

1. **Windows 一键隔离启动与停机**：用户通过根目录 `launch-antigravity-silent.vbs` / `.cmd` / `.ps1` 以零全局污染方式启动本地代理与 Antigravity，用 `stop-bili-proxy.cmd` 优雅排空停机。
2. **Antigravity 长会话单通道代理**：Antigravity 中所有模型（Gemini 4 与 Vertex Claude）通过 `CLOUD_CODE_URL` 经 `/bili/https://daily-cloudcode-pa.googleapis.com` 单通道转发，享受全部压缩、CCR、省费裁剪、脱敏与协议兼容保护。
3. **纯简体中文无打扰监控看板**：通过 `open-bili-dashboard.cmd` 访问 `http://127.0.0.1:8787/__bili/`，查看总览、会话压缩树、配置与计费、实时日志与脱敏诊断导出，后台不再请求远程公告、更新检查或博客源。
4. **单层纯 SQLite 本地存储与自愈**：所有会话与 CCR 原件直接读写本机 `index.db`，直接兼容旧版 `index.db` 数据，遇损坏触发 `quick_check` 保护并支持 `bili storage backup / repair`。

## 4. 验收条件（Acceptance Criteria）

- **AC-1 仅留单入口打包与精简脚本集**：`tsup.config.ts` 仅构建 `src/index.ts` → `dist/index.js`，移除 `pi-subagents/`、`hermes-plugin/`、`plugins/`、`.claude-plugin/`、`.agents/`、`commands/`、`verif/` 与未引用上游发版/CI 脚本；`npm run build` 与 `check-dist-external` / `check-dist-import-annotations` 通过。
- **AC-2 清理非 Antigravity 客户端插件、升级、公告、博客与外部摘要**：移除其他 20+ 客户端启动器/插件/MCP/服务端插件通道、自动升级/远程公告/博客/更新日志/doctor/pack、以及未开启的 `external-summary*`；本地代理无主动外连拉公告或更新检查。
- **AC-3 收敛为 Antigravity / Google `v1internal` 单通道**：移除 OpenAI / Anthropic 直连 / Responses / CommandCode 协议适配、MITM/CA 证书拦截、WebSocket 桥接与 Anthropic 保活；Antigravity 全套补丁（#3129/#6457/#6842/#6963/#6964/#7573/#7913）、`wire-contract`（Google 规则）与离线 4 场景 `bench --assert` 全部通过。
- **AC-4 监控看板纯简体中文且核心功能完整**：移除韩文与英文词条、博客/更新/签名/外部摘要/插件前端页面；保留总览、会话与压缩树、配置与计费校验（400/409）、实时日志合并查询、脱敏诊断导出与 DNS-rebinding 防护。
- **AC-5 纯本地 SQLite 单层收口且兼容旧库与全部防坏库护栏**：移除 MySQL 后端（`mysql2`）、默认关闭的实验性 `egress-*` 操作日志层与 `upstream-throttle`，拆除 `legacy/shadow/dual-write` 双写兼容桥；现有 `index.db` 表结构与历史数据 100% 兼容，`quick_check`、坏库拒绝静默清空、`payload_json` 坏记录降级、`backup/repair` 与 `index.db.lock`、防双实例标记全绿。
- **AC-6 同步清理对应旧测试并实现全静态/动态门禁全绿**：移除已删模块的专属测试，清理所有多余导出，`npm run typecheck`、`npm run build`、`npm --prefix kernel test`、`npm run bench -- --assert`、`npm run check:unused-exports`、`npm run check:test-import-graph`、全量 `npm test` 及隔离端口真实路径端到端实测全部通过。

## 5. 明确不做什么（Non-Goals）

- 不改动根目录 Windows 启停脚本与 `bili-antigravity.json` 的核心隔离与防 split-brain 契约。
- 不为了凑行数编写晦涩难懂的压缩/炫技代码，不删除任何边界检查、平台防护或数据安全护栏。
- 不修改现有 `index.db` 的持久化表结构，不清空或破坏用户本机真实会话库与正在服役的 8787 代理实例。
- 不推送任何提交到远端仓库（仅合并回本地 `main`）。

## 6. 技术约束（Constraints）

- 必须保留根目录与 `billion-context-patched/` 的 `LICENSE`（含 MIT 及上游产品署名附加条款）。
- 重构期间禁止终止本机正在 8787 端口服役的代理进程，所有自动化与端到端实测必须在独立临时端口与独立临时状态目录中执行。
- 涉及 `kernel/src/` 修改后必须先重编 `kernel` 再做主工程类型检查与打包。
- 涉及协议收敛与存储收口的高风险变更完成后，必须由独立 `reviewer` / `verifier` 视角完成安全、数据完整性、向后兼容与规格符合度复核。
