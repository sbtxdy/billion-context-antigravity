# billion-context-antigravity

面向 **Antigravity Desktop (Windows)** 的上下文压缩代理增强版与一键启动套件。

本项目基于开源项目 **[billion-context](https://github.com/ranxianglei/billion-context)**（及 **[acp-kernel](https://github.com/ranxianglei/acp-kernel)**）`v0.1.218`（上游基线提交 `bc0d6e99`，并选择性移植 `v0.1.219` 核心改进）构建，集成了面向 Google `v1internal` / Antigravity 的多项稳定性加固、自研长会话缓存友好裁剪/清洗增强模块，以及零污染的 Windows 隔离启动与运维脚本。

---

## 核心特性

### 1. Windows 一键隔离启动与进程治理
- **隔离环境变量启动**：通过进程级 `CLOUD_CODE_URL=http://127.0.0.1:8787/bili/https://daily-cloudcode-pa.googleapis.com` 启动 Antigravity，不修改系统环境变量；退出后点击原版图标即可无缝切回官方直连。
- **防 split-brain、守护自启与只读体检**：启动脚本内置单实例命名互斥锁、快速回环端口探测、防 Electron 单实例冲突与陈旧产物检测，支持 `-Diagnose` 只读环境/端口/数据库体检、`-Supervised` 守护退避重启（含托盘气泡告警与熔断）及桌面/登录快捷方式管理。
- **优雅关闭与实时面板**：支持 `/__bili/shutdown` 优雅排空（默认最长等待 25 秒，覆盖服务端 10 秒排空窗口与首轮活跃连接顺延排空，先落盘 `prefix-affinity`/`safety-monitor`/`ttl-calibration` 再关闭 SQLite）与锁释放（`stop-bili-proxy.cmd`），一键打开本地监控面板 `http://127.0.0.1:8787/__bili/`（`open-bili-dashboard.cmd`，若代理未运行则自动拉起）。总览页展示存储占用、Antigravity 关键开关实态、5 小时 `agent_monitoring` 安全监测、模型定价状态以及一键在线备份、存量无损瘦身压缩与安全清理入口（“最近会话”行内附带工程短名标签与迷你余量条）；会话列表支持脱敏项目分组与子代理树折叠；会话详情展示 512K/840K 原生强压缩余量条、经验 TTL 热度倒计时、思考令牌占比与 7 桶上下文构成拆解。

### 2. 已集成的上游 Antigravity / `v1internal` 修复
基于 `ranxianglei/billion-context` 基线 `bc0d6e99` 合入以下关键修复与测试：
- **Side-request 超窗防护（#6457 / PR #6586）**：检测并安全截断 `v1internal` 后台辅助请求的超长上下文，避免触发致命 400 中断主循环。
- **签名文本保留（#6842 / PR #6859）**：在 wire 转发与工具循环重建中保留带签名的普通文本分片（signed ordinary text parts）。
- **Continuation Token 精确回放（#6963 / PR #6969）**：按字节一致缓存并回放 `v1internal` 续写请求主体，修复续写校验失配。
- **禁止非 400 错误误走 thinking 剥离重试（#6964 / PR #6966）**：限定仅 HTTP 400 触发 thinking-signature 剥离重试，避免 401/403/404/429 等认证、鉴权或限流错误被误判而触发剥离重试。
- **Gemini 4 窗口与后缀识别（#7573 / PR #7576）**：支持 Gemini 4 上下文窗口配置与 `-xhigh` 等档位后缀归一化。
- **无签名 Sibling FunctionCall 处理（#7913 / PR #7915）**：修复 Gemini 3+/4+ 会话中同级函数调用的 `thoughtSignature` 兼容问题。

### 3. 自研长会话与 Prompt Cache 增强
- **CCR 报错豁免、结构化预览、符号大纲、切片拉取与 CJK 检索**：开启 `exemptErrors` 后自动豁免构建/测试报错与非零退出日志，保留排错现场；开启 `previewMode: "structured"` 为大输出生成确定性 5 级结构化预览（`json` / `diff` / `code` / `log` / `prose`），并为多语言源码大文件存根自动附带轻量级符号行号大纲；`acp_retrieve` 支持 `lineStart` / `lineEnd` / `pattern` / `maxLines` 切片拉取（避免整文件回注撑爆上下文），`search_context` 内置 BM25-CJK 中英文词法回退并可同时检索折叠块与 CCR 内容库。
- **Ingest Clean 与敏感凭证脱敏**：实时入站确定性清洗（折叠 ANSI、重复行与冗余空行），并在开启 `redactSecrets` 时对 live-zone 工具输出（含短 `.env` 与 `read_file` 结果）执行线性时间、幂等脱敏，配合前缀缓存安全冻结（replay freeze）避免破坏上游 Prompt Cache。
- **Batch Prune 空闲冷缓存、去重与无损 Emergency Snip**：零 LLM 成本批量边界裁剪，支持重复文件读取去重（`dedupReads`，含覆盖写读去重与安全护栏）、重复只读命令去重（`dedupCommands`）、陈旧失败工具输入清理（`purgeErrorInputs`）、旧图片剥离（`shedOldMedia`）、跨模型免费窗清理与 Gemini 4 热尾保护清理，并默认启用基于跨会话实测 TTL 校准的冷缓存空闲归档与高水位无损 Emergency Snip（将旧大工具输出无损归档进 CCR 内容库，支持 Google Round 2+ 重放；具体水位与参数以 `bili-antigravity.json` 为唯一真源）。
- **折叠后防重读护栏与运行观测**：折叠完成后提供防重读引导与缓存安全重读检测器（`reread-guard`），降低模型反复重读已压缩文件击穿前缀缓存的概率；内置 5 小时 `agent_monitoring` 安全监测与经验 TTL 校准，直观反馈缓存热度。
- **轻量级零 LLM 压缩审计与相对日期锚定**：在 `compress` 提交前执行零 LLM 4 维质量审计（路径锚点、报错信号、幻觉 `mNNNNN` ref、退化占位检测），默认 `warn` 模式在回执附带非阻塞诊断（可切 `strict` 拦截严重缺陷）；同步对摘要中的敏感凭证脱敏，并按消息覆盖时间戳将中英文相对日期（如 `昨天`、`上周`、`yesterday`）幂等锚定为显式 ISO 日期。
- **Metrics v2 离线评测框架（`benchmarks/`）**：内置 7 个确定性端到端压测场景（`npm run bench -- --assert`），量化 Token 缩减率、Prompt Cache 前缀一致率与长会话缓存摊薄、报错/预览保真度、脱敏与审计精度、Antigravity `v1internal` 热路径与中文长会话表现，以及 SHA-256 无损切片还原效率。
- **Anchored Summary & Self-Compact Rubric**：可选开启锚点槽位增量摘要（`anchoredSummary`）、自压缩触发准绳（`selfCompactRubric`）与用户状态历史化规则，降低多轮压缩的信息衰减。
- **Antigravity / Gemini 4 & Vertex Claude 细节增强**：
  - 保留 Google `v1internal` 下 Vertex Claude 伴随 `thoughtSignature` 的 `thought: true` 原始分片，防止同通道降级为普通文本导致 400。
  - 优化 `runaway-guard` 对 Gemini 长换行输出（`\n` / `\r`）的阈值策略，降低误拦。
  - 增强 Google `inlineData` / `inline_data` Worker 线程图片缩放、双通道感知重编码（UI/代码截图保无损 PNG、高色深摄影图在体积更优时转 JPEG）与 `acp_read_original_image` 原图恢复支持，并支持上游大请求体 gzip 压缩转发（自动探测并在不支持时按 origin 负缓存降级）。
  - 提供更稳健的 `v1internal` SSE keepalive、增量 UTF-8 分帧解码、退化轮次重试与 Cloud Code 模型官方定价匹配（覆盖 `-tiered` 档位后缀及 `priceProfile` 缓存定价）。
  - 本地 SQLite 存储基于 Node 原生 `node:sqlite`，支持热/冷会话元数据分离（Schema v12，probe-first 演进）、后台维护与在线备份 Worker（不阻塞主事件循环）、`node:zlib` 透明内容压缩与压缩块内联压缩（向下兼容历史未压缩记录）、一键“先在线备份再无损瘦身压缩”（`POST /__bili/storage/compact` 与看板按钮）及双阈值自动安全清理（含短周期子代理 GC 策略与极短会话前缀亲和快速跳过，严格守护在途与常驻活会话），并自动提取 Antigravity 主会话及子代理/蜂群任务标题。
  - 完成 Antigravity 单线架构收口（移除非 Antigravity 死代码与多数据库驱动），并内置 `check:repo-hygiene`、`check:cycles`、`check:file-size` 等静态门禁。

---

## 目录结构

```text
.
├── AGENTS.md                        # 仓库工程红线与操作坑点
├── bili-antigravity.json          # Antigravity 专用代理预设配置
├── launch-antigravity.cmd         # 终端入口：启动代理并以代理模式打开 Antigravity
├── launch-antigravity-silent.vbs  # 静默弹窗入口（适合放桌面快捷方式）
├── launch-antigravity.ps1         # 核心启动脚本（支持 -Restart / -ProxyOnly / -RestartProxy / -ReloadConfig / -ForceRestart / -IdleWaitTimeoutSec / -Gui / -Port / -AntigravityExe / -Diagnose / -Supervised / -NoTray / -InstallDesktopShortcut / -InstallStartupShortcut / -RemoveShortcuts / -ShortcutTargetDir）
├── stop-bili-proxy.cmd            # 停止本地代理入口
├── stop-bili-proxy.ps1            # 优雅停机、残留进程清理与离线压缩（-CompactDb）脚本
├── open-bili-dashboard.cmd        # 打开本地监控面板 (http://127.0.0.1:8787/__bili/；若代理未运行则自动拉起)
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

  # 自定义监听端口（默认 8787）或手动指定 Antigravity.exe 路径
  .\launch-antigravity.ps1 -Port 8787 -AntigravityExe "C:\Path\To\Antigravity.exe"

  # 只读环境/配置/端口/数据库体检诊断（不写文件、不改注册表）
  .\launch-antigravity.ps1 -Diagnose

  # 守护模式（异常退出自动退避重启与熔断；加 -NoTray 禁用托盘气泡）
  .\launch-antigravity.ps1 -ProxyOnly -Supervised -NoTray

  # 创建或移除用户桌面 / 登录自启快捷方式（可用 -ShortcutTargetDir 指定目标目录）
  .\launch-antigravity.ps1 -InstallDesktopShortcut -InstallStartupShortcut -Supervised
  .\launch-antigravity.ps1 -RemoveShortcuts
  ```

### 3. 查看监控与停止代理
- **实时面板**：双击 `open-bili-dashboard.cmd`（若代理未运行会自动以后台模式拉起）或访问 `http://127.0.0.1:8787/__bili/`
- **停止代理**：双击 `stop-bili-proxy.cmd` 或运行 `.\stop-bili-proxy.ps1`；停机后离线执行 SQLite `VACUUM` 物理缩容可运行 `.\stop-bili-proxy.ps1 -CompactDb`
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

默认配置、模型清单与全部压缩/清理阈值统一以仓库根目录 [`bili-antigravity.json`](./bili-antigravity.json) 为唯一真源（避免文档与配置双源漂移）：

- `host` / `port` / `logFile`：仅绑定本机回环；相对路径 `"./bili.log"` 按 `bili-antigravity.json` 所在目录解析，写入仓库根目录下的 `bili.log`。
- `compress`：集中控制 CCR、入站清洗与脱敏、压缩审计、Batch Prune / 无损 Snip 与 `absorb`（默认关闭，开启后代理通道以 `inline-summary` 就地留存摘要并剥离原图）；老配置中若残留已下线键（如 `outputSteering`）仍静默兼容。
- `sessions.gc`：开启双阈值自动安全清理，严格守护在途与常驻活会话；在线清理仅归还 SQLite 库内复用页，物理缩容需停机离线执行 `.\stop-bili-proxy.ps1 -CompactDb`（内部执行 `VACUUM`）；看板手动「立即安全清理」仅清理超期未压缩会话，严格保留已压缩会话。
- `providers["https://daily-cloudcode-pa.googleapis.com"]`：预设 Antigravity 通道 Gemini 4 与 Vertex Claude 双线定标、TTL 校准冷缓存归档及 `priceProfile` 缓存读写定价，可直接按需修改 [`bili-antigravity.json`](./bili-antigravity.json) 并通过 `launch-antigravity.ps1` `-ProxyOnly -ReloadConfig` 热重载。

---

## 验证与测试

通过本机代理的 `GET /__bili/memory` 查看 Antigravity 续传缓存。`replay` 中的 `replayCount` 和 `replayBodyBytes` 表示当前驻留条目数和请求正文的 UTF-8 字节数，后者不是额外的堆内存，不要重复加到 `residentBytes`。`replayHits`、`replayMisses` 和 `replayExpired` 分别统计本进程的续传命中、未命中和过期回收次数。每个会话也单独列出 `replayBodyBytes`，不返回正文或续传令牌。

在 `billion-context-patched/` 目录下可执行类型检查与测试：

```powershell
# 一键快速总门禁（typecheck + 全量静态门禁 + kernel 单测 + 红线与续传契约 + 代理侧 PBT + Metrics v2 离线断言）
npm run check:fast

# Antigravity 日常专项回归套件（覆盖 Windows 启动器、Google v1internal、看板、SQLite 存储、BatchPrune 与红线契约）
npm run test:antigravity

# 沙箱化实机代理端到端冒烟（独立临时目录与随机端口，不碰实机 8787 与真实库）
npm run build
npm run verify:e2e

# 运行完整主包测试套件（内置单机互斥锁，约 20 分钟，避免并发运行）
npm test

# 按模块单独运行与定向单测
npm run typecheck
npm --prefix kernel test
npm run check:unused-exports
npm run check:test-import-graph
npm run check:cycles
npm run check:file-size
npm run check:repo-hygiene
npm run bench -- --assert
node --import ./tests/preload-storage-baseline.mjs --import ./tests/preload-test-env.mjs --import tsx --test tests/pbt-*.test.ts
node --import ./tests/preload-storage-baseline.mjs --import ./tests/preload-test-env.mjs --import tsx --test tests/<测试文件>.test.ts
```

门禁与校验脚本入口：`scripts/check-fast.mjs`、`scripts/verify-e2e.mjs`、`scripts/check-repo-hygiene.mjs`、`scripts/test-suite-lock.mjs`。

---

## 致谢与许可证（Attribution & License）

本项目使用了 **[billion-context](https://github.com/ranxianglei/billion-context)** 与 **[acp-kernel](https://github.com/ranxianglei/acp-kernel)**，感谢原作者 [@ranxianglei](https://github.com/ranxianglei) 及社区贡献者。

遵循上游 **MIT License + 产品出处标注附加条款（Additional Term — Attribution on Product Surfaces）**，完整协议内容见根目录 [`LICENSE`](./LICENSE)。
