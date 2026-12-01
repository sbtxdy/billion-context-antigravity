# HANDOFF.md — 项目交接与架构瘦身盘点基线

> 最后更新：2026-12-02  
> 当前状态：**用户已拍板 3 项边界取舍，已切出本地隔离分支 `refactor/slim-antigravity`，正在按 SDD 规格 `specs/changes/slim-antigravity.md` 分步清理与实测。**

### 用户已确认的 3 项边界拍板
1. **协议通道范围**：**专精 Antigravity 单通道**（移除 OpenAI / Anthropic 直连 / Responses / CommandCode / MITM / WS / Anthropic 保活；Antigravity 里的 Gemini 4 与 Vertex Claude 全走 Google `v1internal`）。
2. **看板语言与外部摘要**：**看板仅保留简体中文**（移除英文/韩文与博客/更新/签名/插件页），并**移除默认未开启的外部轻模型摘要（`external-summary*`）**。
3. **旧测试清理**：**删哪块功能同步删哪块旧测试**，核心代理/压缩/存储/看板/Windows 启动测试与 Metrics v2 离线压测全部保留并跑绿。

---

## 1. 当前基线快照

- **仓库**：`d:\billion-context`（`billion-context-antigravity`）
- **基线分支与提交**：`main` @ `9a6e260`（`docs(sdd): add autonomous SDD constitution and baseline module specs`，领先远端 2 个提交，盘点前工作区干净）
- **定位**：面向 **Windows Antigravity Desktop** 的本地上下文压缩代理增强版与零污染一键启停套件（基于上游 `billion-context` / `acp-kernel` `v0.1.218` 打补丁与自研增强）。
- **代码体量基线**（排除 `node_modules/`、`dist/`、3 个 `package-lock.json` 与文档）：
  - **全仓代码总计**：**711,053 行**（另有 3 个 lockfile 约 15,452 行、文档与规格约 699 行）
  - **生产源码**：**230,127 行**
    - `billion-context-patched/src/`：195,532 行（345 文件）
    - `billion-context-patched/kernel/src/`：26,744 行（86 文件）
    - `billion-context-patched/pi-subagents/src/`：4,710 行（15 文件）
    - 其他客户端插件目录（`hermes-plugin/`、`plugins/`、`.claude-plugin/`、`.agents/`、`commands/`）：2,539 行（11 文件）
    - 根目录 Windows 启停脚本与预设配置（`launch-antigravity.*`、`stop-bili-proxy.*`、`open-bili-dashboard.cmd`、`bili-antigravity.json`）：602 行（7 文件）
  - **自动化测试**：**462,500 行**（`tests/` 406,397 行 / 1,581 文件、`kernel/tests/` 51,851 行 / 167 文件、`pi-subagents/tests/` 4,252 行 / 18 文件）
  - **开发/验证/压测脚本**：**18,426 行**（`scripts/` 12,086 行 / 80 文件、`verif/` 5,302 行 / 9 文件、`benchmarks/` 1,038 行 / 3 文件）
- **已知基线静态瑕疵**：`npm run check:unused-exports` 当前报 45 个 `INTERNAL_ONLY` 多余 `export`（主要在 `benchmarks/metrics.ts`、`src/batch-prune.ts`、`src/compress-audit.ts`、`src/ingest-clean.ts`、`src/runaway-guard.ts`、`src/secret-redact.ts`），后续清理时顺手修复。

---

## 2. 用户真实使用路径（端到端验证基准）

所有重构步骤必须保证以下真实路径 100% 正常：

1. **启动代理与 Antigravity**：双击 `launch-antigravity-silent.vbs` 或运行 `launch-antigravity.cmd` / `launch-antigravity.ps1`：
   - 后台启动 `node billion-context-patched/dist/index.js start --port 8787 --config d:\billion-context\bili-antigravity.json --no-auto-update`
   - 健康探针确认 `http://127.0.0.1:8787/__bili/health` 返回 `200`
   - 以进程级 `CLOUD_CODE_URL=http://127.0.0.1:8787/bili/https://daily-cloudcode-pa.googleapis.com` 拉起 `Antigravity.exe`（零全局环境变量污染）
2. **对话流量与长会话压缩**：
   - `bili.log`（13,574 行真实运行日志）实测显示：Antigravity 中所有模型（含 Gemini 4 与 Vertex Claude）100% 走 Google `v1internal` 代理转发通道，未命中任何插件通道、MITM、WebSocket 或非 Google 协议。
   - 活跃运行链路：`v1internal` 封包解包 → `prefix-affinity` 会话匹配 → `fold-reconcile` 折叠对账 → `ingest-clean` + `secret-redact` 实时清洗脱敏 → `batch-prune`（Antigravity `44% → 36%` 无损 Emergency Snip）→ `kernel` 三层压缩/CCR 报错豁免/结构化预览/切片拉取/Absorb/图片缩放与原图恢复 → `preflight` 预检保护 → `compress-audit` 4 维质检与日期锚定 → `output-steering` → `tag-echo-filter` / `runaway-guard` / `reasoning-guard` → `cache-ledger` 记账与纯 SQLite `index.db` 持久化。
3. **监控看板**：通过 `open-bili-dashboard.cmd` 访问 `http://127.0.0.1:8787/__bili/`（总览、会话详情与压缩树、配置与计费设置、实时日志检索、脱敏诊断导出）。
4. **安全停机**：运行 `stop-bili-proxy.cmd` / `stop-bili-proxy.ps1`，优先调用 `POST /__bili/shutdown` 优雅排空并释放 SQLite 锁，清理 `bili-proxy.pid`，不误杀无关 `node` 进程。

---

## 3. 绝对不可破坏的红线与护栏清单

- **目录与协议红线**：遵守根目录 `AGENTS.md` 及 `specs/*.md`；完整保留根目录与 `billion-context-patched/` 的 `LICENSE`（含 MIT 及上游署名条款）。
- **本地数据安全**：
  - 严禁破坏现有本机 SQLite `index.db` 的表结构与已有会话数据兼容性。
  - 完整保留 `quick_check` 损坏检测、纯 SQLite 坏库拒绝静默降级启动（防丢数据）、单条损坏 `payload_json` 降级为 `NULL`、`bili storage backup` / `repair` 与 `index.db.lock` 锁守卫、`served-markers` 防双实例写乱。
- **网络与敏感信息安全**：
  - 默认仅监听 `127.0.0.1`，保留 `/__bili/*` 的 DNS-rebinding 与 Host 校验。
  - 保留 `tunnel-guard.ts`（`/bili/<url>` 防内网 SSRF 准入检查）。
  - 保留 `secret-redact.ts` 线性时间幂等脱敏与 `web/diagnostics.ts` 导出强制脱敏边界。
- **Antigravity / `v1internal` 平台坑点护栏**：
  - `#6457` 后台 side-request 超窗截断与病理消息本地 413
  - `#6842` 带签名普通文本与 Vertex Claude `thought: true` 分片边界原样保留
  - `#6963` continuation token 字节一致回放（`countTokens` 不污染缓存）
  - `#6964` 上游 `401` 直接透传（不误触发仅限 `400` 的降级重试）
  - `#7573` Gemini 4 窗口与 `-xhigh`/`-thinking` 档位后缀归一化
  - `#7913` 无签名同级 `functionCall` 原子轮次折叠
  - 流式 SSE 多字节 UTF-8 与跨块 CRLF 分帧稳健性
  - `runaway-guard`、`reasoning-guard`、`invariant-judge`、`tag-echo-filter`、`prefix-affinity`、`fold-reconcile`、`session-self-heal`、`win-cmd.ts`（Windows 参数注入防护）
- **Git 安全**：重构全程在本地新分支分步推进；合并回本地 `main` 前须完成端到端实测与独立审查；**暂不推送远端**。

---

## 4. 盘点发现的可清理大块清单

### 第一类：明确历史包袱（推荐必清）

| 批次 | 清理大块 | 涉及主要范围 | 生产源码预计减少 | 测试/工具预计减少 | 风险 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| P1 | 其他 20+ 客户端插件、子包与启动器 | `pi-subagents/`、`hermes-plugin/`、`plugins/`、`.claude-plugin/`、`.agents/`、`commands/`、`src/agent/`、`src/kimi/`、`src/zcode/`、`launcher.ts`、`plugin.ts`、`plugin-install.ts`、`client-config.ts`、`incremental-lane.ts`、`snapshot/*`、`durable-message-guards.ts`、`threads-lane.ts`、`chain-checkpoint.ts`、`codex-*`、`commandcode-*`、`dsh-*`、`auto-mode-forge.ts`、`apig-resign.ts`、`mcp.ts`、`claude-*`、`identity-*`、`kernel/src/panel/`、`kernel/src/packs.ts` 等（打包入口 19 → 1） | ~6.7–6.9 万行 | ~18.5 万行测试 | 低 |
| P2 | 自动升级、远程公告、博客订阅、更新日志、多端巡检与包安装 | `update*.ts`、`install-ref.ts`、`advisory.ts`、`remote-notices.ts`、`announcements.ts`、`notices.ts`、`restart.ts`、`doctor.ts`、`pack-install.ts`、`rollout.ts`、`web/blog*`、`web/changelog.ts` 及看板对应页（去掉 `tar`/`semver`） | ~1.0 万行 | ~1.2 万行测试 | 极低 |
| P3 | 上游 CI/发版/博客脚本与 Z3 形式化验证 | `scripts/` 中 67 个未引用脚本、`verif/`（去掉 `z3-solver`）；保留构建校验、测试锁、静态门禁与全部 `benchmarks/` | — | ~1.48 万行工具 | 极低 |
| P4 | MySQL 后端、默认关闭的实验层与老版 JSON 双写影子桥 | `storage/mysql.ts`、`storage/backend.ts`（去 `mysql2`）、默认关闭的 `egress-*`/`egress-lane-io`（~2,900 行）与 `upstream-throttle`（990 行）、将 `persist.ts` + `storage/shadow.ts` + `storage/ingest.ts` + `kernel/src/persist/` 收口为单层纯 SQLite（**不动 `index.db` 表结构与全部防坏库护栏**） | ~1.15–1.25 万行 | ~1.2–1.5 万行测试 | 中（需重点实测与独立审查） |

### 第二类：待用户拍板的 3 个边界取舍

1. **决策 1 — 协议通道范围**：
   - **A（推荐）专精 Antigravity 单通道**：顺带移除 OpenAI / Anthropic 直连 / Responses 协议适配、WebSocket 转发、HTTPS 证书 MITM（`ca.ts`/`mitm.ts`）与 Anthropic 专属保活（`cache-keepalive.ts`），去掉 `node-forge` 与 `ws`；`benchmarks/` 中模拟样本无损改写为等价 Google/Antigravity 样例（4 项断言不降标）。额外减产码 **~1.6–1.8 万行** + 测试 **~2.7–3.5 万行**。
   - **B 保留多协议转发**：保留 Google/Anthropic/OpenAI/Responses 四套转发，仅移除客户端插件/升级/MySQL/杂项。
2. **决策 2 — 本地看板语言与未启用实验功能**：
   - **A（推荐）**：看板保留「中英双语」（删韩文与废弃页），同时移除默认未开启的「实验性外部轻模型摘要（`external-summary*`）」（再减 **~4,500 行**）。
   - **B**：看板仅保留「简体中文」（再少 ~800 行），同时移除实验性外部轻模型摘要。
   - **C**：保留中英双语，且保留「外部轻模型摘要（`summaryModel`）」。
3. **决策 3 — 对应测试的清理策略**：
   - **A（推荐）**：删除哪块功能同步删除哪块专属测试，保留并跑通全部核心代理/压缩/存储/看板/Windows 启动测试及 Metrics v2 压测。
   - **B**：仅移除编译报错的测试，尽量保留历史泛化测试。

### 总体体量预期（按推荐方案 A+A+A）

- **生产源码**：23.0 万行 → 约 **11.5–12.0 万行**（**-48% ~ -50%**），打包入口 **19 → 1**
- **测试 + 工具**：48.1 万行 → 约 **20–23 万行**（**-52% ~ -58%**）
- **全仓总代码**：71.1 万行 → 约 **32–35 万行**（**整体减半以上**）

---

## 5. 确认后的分步执行规划（SDD 驱动）

1. 先按拍板结果更新 `specs/*.md`（记录变更后的模块边界、协议范围与验收标准），并从 `main` 切出本地重构分支（如 `refactor/slim-antigravity`）。
2. 按「**P3 工具清理 → P2 升级/公告/博客清理 → P1 其他客户端插件与启动器清理 →（如选 A）非目标协议与 MITM/WS 清理 → 看板精简 → P4 存储层去 MySQL 与单层纯 SQLite 收口 → 清理 45 个多余 export 与规格/文档同步**」分步推进，每步单独提交、单独跑构建 + 类型检查 + 内核测试 + 核心定向测试 + `npm run bench -- --assert`。
3. 高风险阶段（协议收敛、存储收口）完成后派独立 `reviewer` / `verifier` 做对抗审查，并按真实使用路径（`launch-antigravity.ps1 -ProxyOnly` → 健康探针 + `v1internal` 真实模拟往返 + 本地看板 `/__bili/` + 既有 SQLite 读写兼容 + `stop-bili-proxy.ps1` 优雅停机与锁释放）端到端实测。
4. 全部验收绿灯、更新 `HANDOFF.md` 与 `specs/` 后，合并回本地 `main`（**不推送远端**）。
