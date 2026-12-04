# 仓库协作与工程规则（AGENTS.md）

本文件是 `billion-context-antigravity` 的核心工程约束（只记代码、工具与类型无法自证的规则）。

## 仓库结构
- **根目录**：仅放 Windows 启停/面板脚本、`bili-antigravity.json`、`README.md`、`LICENSE`、`AGENTS.md` 与 `specs/`。
- **`billion-context-patched/`**：专精 Antigravity（Google `v1internal`）的代理源码（`src/`）、压缩内核（`kernel/`）、离线压测（`benchmarks/`）、门禁脚本（`scripts/`）与测试（`tests/`、`kernel/tests/`）。
- **构建与检查命令**：以 `billion-context-patched/package.json` 的 `scripts` 为唯一真源（`build`、`typecheck`、`bench`、`check:unused-exports`、`check:test-import-graph`、`check:repo-hygiene`、`test`；内核单测用 `npm --prefix kernel test`）。

## 不可违反红线
1. **仅本机回环**：默认 `host` 必须为 `127.0.0.1`（禁止暴露 `0.0.0.0`）；`/__bili/*` 保留防 DNS-rebinding、Host、跨端口 `Origin` 与浏览器 `Content-Type` 防护。
2. **零全局污染**：仅通过进程级 `CLOUD_CODE_URL` 启动 Antigravity，禁止改写 Windows 注册表、系统/用户环境变量或原版 Antigravity 安装目录。
3. **凭证零明文泄露**：不得削弱 `src/secret-redact.ts` 与 `src/web/diagnostics.ts` 的脱敏边界，禁止密钥、Bearer JWT、私网地址或本机用户名路径明文进入日志、摘要或诊断导出。
4. **停机与数据安全**：停机/重启必须优先调用 `/__bili/shutdown` 优雅排空（默认 25s 等待）并等 SQLite 锁释放，严禁无保护强杀或破坏性清空用户会话库；启动打开 `index.db` 遵守只读原则。
5. **架构收口**：固定 Google `v1internal`（Gemini 4 / Vertex Claude）单线与 Node >= 22.13 原生 `node:sqlite`，禁止恢复已下线的非 Antigravity 协议、多数据库驱动、Prompt Pack 或自动更新。
6. **编码与许可卫生**：源码与文档采用 `UTF-8`（无 BOM）+ `LF`，保留根目录 `LICENSE` 与 `billion-context-patched/LICENSE` 中的 MIT 及上游署名附加条款（由 `npm run check:repo-hygiene` 强检）。

## 本仓操作坑点
1. **测试互斥锁**：`npm test` 内置单机互斥锁，禁止并发运行两份全量测试；定向单测须在 `billion-context-patched/` 执行：`node --import ./tests/preload-storage-baseline.mjs --import ./tests/preload-test-env.mjs --import tsx --test <测试路径>`。
2. **内核前置构建**：修改 `kernel/src/` 后，`npm run typecheck` 与 `npm run build` 会自动先编内核；直接跑主包定向 `node --test` 前须先手动执行 `npm --prefix kernel run build`。
3. **生效需安全重启**：重新构建 `dist/index.js` 或修改 `bili-antigravity.json` 后，须执行 `.\launch-antigravity.ps1 -ProxyOnly -RestartProxy` 热重启后台代理。
4. **运行产物禁入库**：`bili.log`、`bili-proxy.pid`、`dist/`、`node_modules/`、`.env*`、`*.tgz` 严禁纳入版本管理。

## 协作与质量门禁
1. **区分只读与落盘**：讨论、审稿或只读排查绝不改业务源码；大改或跨模块改动前先确认 3 项契约（预期效果、不变边界、验证方案），关键权衡给出 2–3 个选项并标明「推荐」。
2. **以测试替文案**：行为契约直接钉进自动化测试，不在文档中抄写易漂移的单条测试标题；仅当引入无法从代码推导的新不变量或 Non-Goal 时，按需更新对应 `specs/<模块>.md`。
3. **三次熔断**：同一根因最多试修 3 次（2 次失败后转只读归因或派 `debugger`，3 次仍失败立即停手并给出 2 个止损选项）。
4. **独立视角复核**：涉及协议适配、脱敏安全、数据库读写或进程启停的高风险改动，交付前须经独立复核（优先派 `reviewer`/`verifier`，无子代理时冷审安全、数据/缓存、兼容与是否越界）。

## 按需模块导航
仅在涉及跨模块边界、架构取舍或 Non-Goals 时按需查阅对应规格，日常小改无需通读全文：

| 模块 | 按需规格 | 管辖范围 |
| :--- | :--- | :--- |
| Windows 启动与进程治理 | [specs/windows-launcher.md](specs/windows-launcher.md) | 根目录 `launch-antigravity.*`、`stop-bili-proxy.*`、`open-bili-dashboard.cmd`、`bili-antigravity.json`、`src/listen-policy.ts`、`src/port-owner.ts`、`src/logger.ts` |
| 代理转发与 `v1internal` 适配 | [specs/proxy-routing-v1internal.md](specs/proxy-routing-v1internal.md) | `src/v1internal.ts`、`src/server/`、`src/loop/`、`src/stream*.ts`、`src/registry.ts`、`src/config.ts`、`src/runaway-guard.ts`、`src/safety-monitor.ts`、`kernel/src/wire/` |
| 压缩内核与 CCR 存取 | [specs/compression-kernel-ccr.md](specs/compression-kernel-ccr.md) | `kernel/src/`、`src/absorb.ts`、`src/acp-status.ts`、`src/image-rescale.ts`、`src/image-restore.ts` |
| 裁剪、脱敏与摘要质检 | [specs/cache-prune-hygiene.md](specs/cache-prune-hygiene.md) | `src/batch-prune.ts`、`src/ingest-clean.ts`、`src/secret-redact.ts`、`src/compress-audit.ts` |
| 存储、账本自愈与看板 | [specs/storage-sessions-dashboard.md](specs/storage-sessions-dashboard.md) | `src/storage/`、`src/store.ts`、`src/storage-backup-repair.ts`、`src/session*.ts`、`src/cache-ledger.ts`、`src/safety-monitor.ts`、`src/ttl-calibration.ts`、`src/server/admin.ts`、`src/web/` |
| 构建、压测与发布门禁 | [specs/quality-gates-bench.md](specs/quality-gates-bench.md) | `benchmarks/`、`scripts/`、`billion-context-patched/package.json`、`billion-context-patched/tsup.config.ts` |
