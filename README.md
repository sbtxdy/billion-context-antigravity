# billion-context-antigravity

面向 **Antigravity Desktop (Windows)** 的上下文压缩代理增强版与一键启动套件。

本项目基于开源项目 **[billion-context](https://github.com/ranxianglei/billion-context)**（及 **[acp-kernel](https://github.com/ranxianglei/acp-kernel)**）`v0.1.218`（上游基线提交 `bc0d6e99`，并选择性移植 `v0.1.219` 核心改进）构建，集成了面向 Google `v1internal` / Antigravity 的多项稳定性加固、自研长会话缓存友好裁剪/清洗增强模块，以及零污染的 Windows 隔离启动与运维脚本。

---

## 核心特性

### 1. Windows 一键隔离启动与进程治理
- **隔离环境变量启动**：通过进程级 `CLOUD_CODE_URL=http://127.0.0.1:8787/bili/https://daily-cloudcode-pa.googleapis.com` 启动 Antigravity，不修改系统环境变量；退出后点击原版图标即可无缝切回官方直连。
- **防 split-brain 与陈旧产物检测**：启动脚本自动检测 Electron 单实例冲突、清理残留代理进程，并在 `dist/index.js` 或 `bili-antigravity.json` 更新后按需安全重启代理。
- **优雅关闭与实时面板**：支持 `/__bili/shutdown` 优雅排空（默认最长等待 25 秒，覆盖服务端 10 秒排空窗口与首轮活跃连接顺延排空，先落盘 `prefix-affinity`/`safety-monitor`/`ttl-calibration` 再关闭 SQLite）与锁释放（`stop-bili-proxy.cmd`），一键打开本地监控面板 `http://127.0.0.1:8787/__bili/`（`open-bili-dashboard.cmd`），首页展示存储占用、Antigravity 关键开关实态、5 小时 `agent_monitoring` 安全监测、模型定价状态以及一键在线备份、存量无损瘦身压缩与安全清理入口，会话详情展示经验 TTL 热度倒计时、思考令牌占比与 7 桶上下文构成拆解。

### 2. 已集成的上游 Antigravity / `v1internal` 修复
基于 `ranxianglei/billion-context` 基线 `bc0d6e99` 合入以下关键修复与测试：
- **Side-request 超窗防护（#6457 / PR #6586）**：检测并安全截断 `v1internal` 后台辅助请求的超长上下文，避免触发致命 400 中断主循环。
- **签名文本保留（#6842 / PR #6859）**：在 wire 转发与工具循环重建中保留带签名的普通文本分片（signed ordinary text parts）。
- **Continuation Token 精确回放（#6963 / PR #6969）**：按字节一致缓存并回放 `v1internal` 续写请求主体，修复续写校验失配。
- **401 剥离重试（#6964 / PR #6966）**：修复认证失败场景下的请求头处理与重试逻辑。
- **Gemini 4 窗口与后缀识别（#7573 / PR #7576）**：支持 Gemini 4 上下文窗口配置与 `-xhigh` 等档位后缀归一化。
- **无签名 Sibling FunctionCall 处理（#7913 / PR #7915）**：修复 Gemini 3+/4+ 会话中同级函数调用的 `thoughtSignature` 兼容问题。

### 3. 自研长会话与 Prompt Cache 增强
- **CCR 报错豁免、结构化预览、切片拉取与 CJK 检索（`kernel/src/ccr-preview.ts`、`kernel/src/ccr.ts`、`kernel/src/search/algorithms/bm25-cjk.ts`、`src/decompress-shared.ts`）**：开启 `exemptErrors` 后自动豁免构建/测试报错与非零退出日志，保留排错现场；开启 `previewMode: "structured"` 为大输出生成确定性 5 级结构化预览（`json` / `diff` / `code` / `log` / `prose`）；`acp_retrieve` 支持 `lineStart` / `lineEnd` / `pattern` / `maxLines` 切片拉取（避免整文件回注撑爆上下文），`search_context` 则内置 BM25-CJK 中英文词法回退并可同时检索折叠块与 CCR 内容库。
- **Ingest Clean 与敏感凭证脱敏（`src/ingest-clean.ts`、`src/secret-redact.ts`）**：实时入站确定性清洗（折叠 ANSI、重复行与冗余空行），并在开启 `redactSecrets` 时对 live-zone 工具输出（含短 `.env` 与 `read_file` 结果）执行线性时间、幂等脱敏，配合前缀缓存安全冻结（replay freeze）避免破坏上游 Prompt Cache。
- **Batch Prune 空闲冷缓存、去重与无损 Emergency Snip（`src/batch-prune.ts`）**：零 LLM 成本批量边界裁剪，支持重复文件读取去重（`dedupReads`，含覆盖写读去重与安全护栏）、重复只读命令去重（`dedupCommands`）、陈旧失败工具输入清理（`purgeErrorInputs`）、旧图片剥离（`shedOldMedia`），并支持冷缓存空窗（`idleColdMinutes` / `idleColdUseCalibratedTtl`）免费归档与高水位无损 Emergency Snip（Antigravity 默认设置 `idleColdMinutes: 0` 并启用基于跨会话实测 TTL 校准的 `idleColdUseCalibratedTtl: true`、`idleColdTtlMultiplier: 1.15`，Gemini 4 512k 默认 `88% → 74%` 抢在 `90%` 紧急阈值前、Claude 840k 默认 `84% → 70%` 抢在 `88%` 紧急阈值前将旧大工具输出归档进 CCR 内容库，支持 Google Round 2+ 重放）。
- **折叠后防重读护栏与运行观测（`src/cross-fold-reread.ts`、`src/safety-monitor.ts`）**：折叠完成后提供防重读引导与缓存安全重读检测器（`reread-guard`），降低模型反复重读已压缩文件击穿前缀缓存的概率；内置 5 小时 `agent_monitoring` 安全监测与经验 TTL 校准，直观反馈缓存热度。
- **轻量级零 LLM 压缩审计与相对日期锚定（`src/compress-audit.ts`、`src/stream.ts`）**：在 `compress` 提交前执行零 LLM 4 维质量审计（路径锚点、报错信号、幻觉 `mNNNNN` ref、退化占位检测），默认 `warn` 模式在回执附带非阻塞诊断（可切 `strict` 拦截严重缺陷）；同步对摘要中的敏感凭证脱敏，并按消息覆盖时间戳将中英文相对日期（如 `昨天`、`上周`、`yesterday`）幂等锚定为显式 ISO 日期。
- **Metrics v2 离线评测框架（`benchmarks/`）**：内置 4 个确定性端到端压测场景（`npm run bench -- --assert`），量化 Token 缩减率、Prompt Cache 前缀一致率、报错/预览保真度、脱敏与审计精度、以及 SHA-256 无损切片还原效率。
- **Anchored Summary & Self-Compact Rubric（`kernel/src/compression-rules.ts`、`kernel/src/prompts.ts`）**：可选开启的锚点槽位增量摘要（`anchoredSummary`）、自压缩触发准绳（`selfCompactRubric`）与用户状态历史化规则，降低多轮压缩的信息衰减。
- **Antigravity / Gemini 4 & Vertex Claude 细节增强**：
  - 保留 Google `v1internal` 下 Vertex Claude 伴随 `thoughtSignature` 的 `thought: true` 原始分片，防止同通道降级为普通文本导致 400。
  - 优化 `runaway-guard` 对 Gemini 长换行输出（`\n` / `\r`）的阈值策略，降低误拦。
  - 增强 Google `inlineData` / `inline_data` 图片缩放与 `acp_read_original_image` 原图恢复支持。
  - 提供更稳健的 `v1internal` SSE keepalive、增量 UTF-8 分帧解码、退化轮次重试与 Cloud Code 模型官方定价匹配（覆盖 `-tiered` 档位后缀及 `priceProfile` 缓存定价）。
  - 本地 SQLite 存储基于 Node 原生 `node:sqlite`，支持 `node:zlib` 透明内容压缩与压缩块内联压缩（向下兼容历史未压缩记录）、一键“先在线备份再无损瘦身压缩”（`POST /__bili/storage/compact` 与看板按钮）及双阈值自动安全清理（默认清理超过 4 天的未压缩临时会话与超过 7 天不活跃的含压缩块冷置会话，严格守护在途与常驻活会话），并自动提取 Antigravity 主会话及子代理/蜂群任务标题。
  - 完成 Antigravity 单线架构收口（移除非 Antigravity 死代码与多数据库驱动），并内置 `check:repo-hygiene` 静态仓库卫生门禁。

---

## 目录结构

```text
.
├── AGENTS.md                        # 仓库工程红线与操作坑点
├── bili-antigravity.json          # Antigravity 专用代理预设配置
├── launch-antigravity.cmd         # 终端入口：启动代理并以代理模式打开 Antigravity
├── launch-antigravity-silent.vbs  # 静默弹窗入口（适合放桌面快捷方式）
├── launch-antigravity.ps1         # 核心启动脚本（支持 -Restart / -ProxyOnly / -RestartProxy / -ReloadConfig / -ForceRestart / -IdleWaitTimeoutSec / -Gui / -Port）
├── stop-bili-proxy.cmd            # 停止本地代理入口
├── stop-bili-proxy.ps1            # 优雅停机与残留进程清理脚本
├── open-bili-dashboard.cmd        # 打开本地监控面板 (http://127.0.0.1:8787/__bili/)
├── LICENSE                        # MIT License + 上游产品署名条款
└── billion-context-patched/       # 打补丁与增强后的 billion-context + acp-kernel 源码与测试
    ├── src/                       # 代理主源码（含 batch-prune、ingest-clean、secret-redact、compress-audit 等）
    ├── kernel/                    # acp-kernel 压缩内核源码与测试（含 ccr-preview）
    ├── benchmarks/                # Metrics v2 离线确定性评测套件
    ├── scripts/                   # 构建与检查脚本
    └── tests/                     # 单元测试套件
```

---

## 快速开始

### 环境要求
- **Windows 10 / 11**（已安装 PowerShell 7 `pwsh` 或 Windows PowerShell）
- **Node.js >= 22.13**（内置原生 `node:sqlite`，附带 `npm`）
- 已安装 **Antigravity Desktop**（默认检测 `%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe`）

### 1. 克隆仓库并构建代理

```powershell
git clone https://github.com/sbtxdy/billion-context-antigravity.git
cd billion-context-antigravity\billion-context-patched

# 安装依赖（含 kernel 子包）
npm install --ignore-scripts --no-fund --no-audit
npm --prefix kernel install --ignore-scripts --no-fund --no-audit

# 构建 kernel 与代理主产物 dist/index.js
npm run build
```

### 2. 启动 Antigravity（压缩代理模式）

返回仓库根目录，任选以下方式：

- **双击静默启动（推荐）**：直接双击 `launch-antigravity-silent.vbs`（可右键发送到桌面快捷方式）。
- **命令行启动**：
  ```powershell
  .\launch-antigravity.cmd
  ```
- **常用 PowerShell 参数**：
  ```powershell
  # 仅在后台启动代理，不拉起桌面端
  .\launch-antigravity.ps1 -ProxyOnly

  # 强制关闭已有 Antigravity 并重启进入代理模式
  .\launch-antigravity.ps1 -Restart

  # 仅修改 bili-antigravity.json 后零中断热重载配置（无需重启进程）
  .\launch-antigravity.ps1 -ProxyOnly -ReloadConfig

  # 重建 dist/index.js 或配置需重启生效后重启本地代理（默认等待活跃请求空闲，加 -ForceRestart 可强制中断）
  .\launch-antigravity.ps1 -ProxyOnly -RestartProxy

  # 自定义监听端口（默认 8787）
  .\launch-antigravity.ps1 -Port 8787
  ```

### 3. 查看监控与停止代理
- **实时面板**：双击 `open-bili-dashboard.cmd` 或访问 `http://127.0.0.1:8787/__bili/`
- **停止代理**：双击 `stop-bili-proxy.cmd` 或运行 `.\stop-bili-proxy.ps1`
- **切回官方直连**：完全退出 Antigravity 后，直接点击系统原版 Antigravity 图标打开即可。

### 4. 更新到最新版本

本套件已移除自动更新功能（`bili-antigravity.json` 中的 `autoUpdate: false` 与 CLI `--no-auto-update` 仅保留配置兼容），升级到新版本请按以下 3 步操作：

```powershell
# 1. 在仓库根目录拉取最新代码（如从 Releases 压缩包下载，解压覆盖后进入对应目录）
git pull

# 2. 重新构建 kernel 与代理产物 dist/index.js（不可跳过）
cd billion-context-patched
npm run build

# 3. 返回仓库根目录安全重启本地代理（等待活跃请求空闲后切换；仅改配置可用 -ReloadConfig 零中断重载）
cd ..
.\launch-antigravity.ps1 -ProxyOnly -RestartProxy
```

---

## 配置说明

默认配置文件位于仓库根目录的 [`bili-antigravity.json`](./bili-antigravity.json)：

- `host` / `port`：默认仅绑定本机 `127.0.0.1:8787`。
- `logFile`：默认 `"../bili.log"`（因代理工作目录为 `billion-context-patched/`，日志会写入仓库根目录下的 `bili.log`）。
- `compress`：默认启用 `anchoredSummary`、`selfCompactRubric`、`compactPrompt`、`ccr`（含 `exemptErrors`、`structured` 预览并将 `manage_subagents` 纳入 `excludeTools`）、`ingestClean`（含 `redactSecrets`）、`compressAudit`（含 `dateGrounding` + `redactSecrets`）与 `batchPrune`（含 `dedupReads`、`dedupCommands`、`shedOldMedia` + 无损 `snipEnabled`）；`absorb` 默认关闭（保留 `mediaOnly: true` 供看板或配置按需手动开启，开启后代理通道以 `inline-summary` 就地留存摘要并剥离原图）；老配置中若残留已下线键（如 `outputSteering`）仍静默兼容。
- `sessions.gc`：默认开启双阈值安全自动清理（`enabled: true`, `maxAgeDays: 4`, `maxAgeDaysWithBlocks: 7`），清理超过 4 天的未压缩临时会话与超过 7 天不活跃的含压缩块冷置会话并增量回收空间（严格守护在途与常驻活会话）。
- `providers["https://daily-cloudcode-pa.googleapis.com"]`：预设 Antigravity 通道双线定标，共享 `outputHeadroomMaxPct: 0`（默认禁 25% 输出预留）、`nudgeIgnoredBackoff: 2`、`deferInLoopFoldRefresh: true`、`protectedLatestTools: ["update_steps", "manage_task", "manage_subagents", "exit_plan_mode", "enter_plan_mode"]` 与 `batchPrune.idleColdMinutes: 0` + `idleColdUseCalibratedTtl: true`（基于实测 TTL 校准的冷缓存空闲归档，默认 `1.15×`），并按模型族分别配置 `priceProfile` 缓存读写定价；Gemini 4（512k / `512000`，覆盖 `neon`/`carbon`/`argon`/`helix`/`hydrogen` 系列）默认 `62%` 起提醒（`gemini-4-hydrogen-xhigh` 单独 `78%`）/ `78%` 常规 / `88% → 74%` 无损 Snip / `90%` 紧急；Claude（840k / `840000`，覆盖 `opus`/`sonnet`/`haiku`/`fable` 系列）默认 `56%` 起提醒 / `72%` 常规 / `84% → 70%` 无损 Snip / `88%` 紧急。完整模型清单与阈值以 [`bili-antigravity.json`](./bili-antigravity.json) 为真源，可按需调整。

---

## 验证与测试

在 `billion-context-patched/` 目录下可执行类型检查与测试：

```powershell
# TypeScript 类型检查
npm run typecheck

# 运行 kernel 单元测试（含 9 组内核 PBT）
npm --prefix kernel test

# 运行完整主包测试套件（内置单机互斥锁，避免并发运行）
npm test

# 静态门禁检查（未引用导出、测试导入图、仓库文档/编码/许可卫生）
npm run check:unused-exports
npm run check:test-import-graph
npm run check:repo-hygiene

# 运行 Metrics v2 离线确定性评测（带断言门禁）
npm run bench -- --assert

# 运行代理侧零依赖属性测试（PBT）
node --import ./tests/preload-storage-baseline.mjs --import ./tests/preload-test-env.mjs --import tsx --test tests/pbt-*.test.ts

# 运行增强模块与 Antigravity / v1internal 核心补丁单测
node --import ./tests/preload-storage-baseline.mjs --import ./tests/preload-test-env.mjs --import tsx --test `
  tests/absorb.test.ts `
  tests/routine-nudge-guard.test.ts `
  tests/cache-friendly-nudge-and-hygiene.test.ts `
  tests/fix-estimate-shutdown-audit.test.ts `
  tests/runtime-polish-and-compact.test.ts `
  tests/antigravity-polish.test.ts `
  tests/lossless-cache-integrity.test.ts `
  tests/batch-prune-antigravity-dedup.test.ts `
  tests/batch-prune-idle-snip.test.ts `
  tests/compress-audit-and-redact.test.ts `
  tests/cross-fold-reread.test.ts `
  tests/fold-reconcile-fast-resend.test.ts `
  tests/google-degenerate-retry.test.ts `
  tests/audit-round4-regressions.test.ts `
  tests/audit-round5-regressions.test.ts `
  tests/audit-round6-regressions.test.ts `
  tests/audit-round6-runtime-fixes.test.ts `
  tests/audit-dark-bugs-regressions.test.ts `
  tests/audit-dark-bugs-round2.test.ts `
  tests/audit-dark-bugs-round3.test.ts `
  tests/audit-dark-bugs-round4.test.ts `
  tests/sysprompt-nudge-defer-and-abort-rollback.test.ts `
  tests/agy-dart-enhancements.test.ts `
  tests/repo-hygiene.test.ts `
  tests/issue6457-v1internal-checkpoint.test.ts `
  tests/issue6842-google-signed-ordinary-text.test.ts `
  tests/issue6963-v1internal-continuation.test.ts `
  tests/issue6964-401-strip-retry.test.ts `
  tests/issue3129-v1internal.test.ts `
  tests/registry.test.ts `
  tests/routing.test.ts `
  tests/wire-contract.test.ts
```

---

## 致谢与许可证（Attribution & License）

本项目使用了 **[billion-context](https://github.com/ranxianglei/billion-context)** 与 **[acp-kernel](https://github.com/ranxianglei/acp-kernel)**，感谢原作者 [@ranxianglei](https://github.com/ranxianglei) 及社区贡献者。

遵循上游 **MIT License + 产品出处标注附加条款（Additional Term — Attribution on Product Surfaces）**，完整协议内容见根目录 [`LICENSE`](./LICENSE)。
