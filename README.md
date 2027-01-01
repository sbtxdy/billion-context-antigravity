# billion-context-antigravity

面向 **Antigravity Desktop (Windows)** 的上下文压缩代理增强版与一键启动套件。

本项目基于 [billion-context](https://github.com/ranxianglei/billion-context) 和 [acp-kernel](https://github.com/ranxianglei/acp-kernel) 构建。主包沿用上游 [v0.1.218](https://github.com/ranxianglei/billion-context/releases/tag/v0.1.218) 的版本号，该发布标签指向 `459b5d2`。本分支以其后的 [bc0d6e99](https://github.com/ranxianglei/billion-context/commit/bc0d6e99) 为基线，选择性移植了 [v0.1.219](https://github.com/ranxianglei/billion-context/releases/tag/v0.1.219) 的改进，并加入长会话裁剪、入站清洗和 Windows 隔离启动支持。

---

## 核心特性

### 1. Windows 一键隔离启动与进程治理
- **隔离环境变量启动**：通过进程级 `CLOUD_CODE_URL=http://127.0.0.1:8787/bili/https://daily-cloudcode-pa.googleapis.com` 启动 Antigravity，不修改系统环境变量；退出后点击原版图标即可无缝切回官方直连。
- **防 split-brain、守护自启与只读体检**：启动脚本内置单实例命名互斥锁、快速回环端口探测、防 Electron 单实例冲突与陈旧产物检测，支持 `-Diagnose` 只读环境/端口/数据库体检、`-Supervised` 守护退避重启（含托盘气泡告警与熔断）及桌面/登录快捷方式管理。
- **优雅关闭**　`stop-bili-proxy.cmd` 优先请求 `/__bili/shutdown`，让代理排空请求、保存状态并关闭 SQLite。脚本默认等待 25 秒，超时会强制结束仍存活的目标代理，长请求可能中断。建议先确认看板中没有在途请求。
- **实时面板**　`open-bili-dashboard.cmd` 按配置文件中的地址打开面板，默认地址为 `http://127.0.0.1:8787/__bili/`，代理未运行时会尝试启动。总览页展示存储占用、Antigravity 关键开关实态、5 小时 `agent_monitoring` 安全监测、模型定价状态以及一键在线备份、存量无损瘦身压缩与安全清理入口（“最近会话”行内附带工程短名标签与迷你余量条）；会话列表支持脱敏项目分组与子代理树折叠；会话详情展示 512K/840K 原生强压缩余量条、经验 TTL 热度倒计时、思考令牌占比与 7 桶上下文构成拆解。

### 2. 已集成的上游 Antigravity / `v1internal` 修复
基于 `ranxianglei/billion-context` 基线 `bc0d6e99` 合入以下关键修复与测试：
- **Side-request 超窗防护（#6457 / PR #6586）**：检测并安全截断 `v1internal` 后台辅助请求的超长上下文，避免触发致命 400 中断主循环。
- **签名文本保留（#6842 / PR #6859）**：在 wire 转发与工具循环重建中保留带签名的普通文本分片（signed ordinary text parts）。
- **Continuation Token 精确回放（#6963 / PR #6969）**　命中有效缓存时，代理按字节回放与续写令牌绑定的上下文、工具定义等字段，同时更新本轮令牌、输出上限和外层元数据。未命中或缓存过期时走完整处理流程。
- **禁止非 400 错误误走 thinking 剥离重试（#6964 / PR #6966）**：限定仅 HTTP 400 触发 thinking-signature 剥离重试，避免 401/403/404/429 等认证、鉴权或限流错误被误判而触发剥离重试。
- **Gemini 4 窗口与后缀识别（#7573 / PR #7576）**：支持 Gemini 4 上下文窗口配置与 `-xhigh` 等档位后缀归一化。
- **无签名 Sibling FunctionCall 处理（#7913 / PR #7915）**：修复 Gemini 3+/4+ 会话中同级函数调用的 `thoughtSignature` 兼容问题。

### 3. 自研长会话与 Prompt Cache 增强
- **命令结果按需展开**　仓库预设开启 `compress.ccr.compactCommands`。对低于常规归档门槛的成功 `run_command` 结果，代理可按文件分组显示 `rg`、`grep` 和 PowerShell `Select-String` 命中，精简 Git 短状态、diff、pytest 和 CMake/Ninja 成功日志，或把同列 JSON 数组转成表格。计入格式和回取提示后，估算至少节省 32 个 token 且达到原文的 5% 才替换。报错或格式无法确认时跳过这一步。
- **重复读文件只看变化**　仓库预设开启 `compress.ccr.incrementalReads`。主会话用同样参数再次完整调用原生 `view_file` 或 `read_file` 时，只有旧全文仍可见、行数可核对、变动集中且计入回取提示后估算至少节省 35%，才显示带行号和上下文的差异。首次读取、局部读取和疑似敏感内容跳过增量处理。即使这两个工具名列在 `excludeTools` 中豁免常规归档，也可单独启用增量读取。受保护工具和通配排除仍优先。每次差异都独立保存本次完整结果。
- **按任务选择预览行**　仓库预设开启 `compress.ccr.taskFocus`，配合 `previewMode: "structured"`，在新归档的长结果中优先展示最近用户请求提及的路径、符号或中文短语附近的原行，保留首尾和诊断信息。命中不明确时沿用常规预览。切换任务不会重写历史预览。

以上三个开关可分别设为 `false` 停止对应优化。已有引用仍可通过提示中的 `acp_retrieve` 取回入站清洗、脱敏后的正文。

- **MCP 调用与中文检索**　已识别的 `call_mcp_tool` 调用与对应直调工具共用清洗、保护和归档规则，保留原始签名和参数。Agyrs 单片重读需路径、选项、范围、版本及正文一致才去重。中英文混合查询优先匹配完整短语和更多不同的关键词，必要时用 BM25-CJK 补查中文。
- **CCR 报错豁免、结构化预览、符号大纲、切片拉取与 CJK 检索**：开启 `exemptErrors` 后自动豁免构建/测试报错与非零退出日志，保留排错现场；开启 `previewMode: "structured"` 为大输出生成确定性 5 级结构化预览（`json` / `diff` / `code` / `log` / `prose`），并为多语言源码大文件存根自动附带轻量级符号行号大纲；`acp_retrieve` 用 `lineStart`、`lineEnd` 或 `pattern` 启用切片，可配合 `maxLines` 限制行数。单独传 `maxLines` 不会启用切片，`search_context` 内置 BM25-CJK 中英文词法回退并可同时检索折叠块与 CCR 内容库。
- **Ingest Clean 与敏感凭证脱敏**：实时入站确定性清洗（折叠 ANSI、重复行与冗余空行），并在开启 `redactSecrets` 时对 live-zone 工具输出（含短 `.env` 与 `read_file` 结果）执行线性时间、幂等脱敏，配合前缀缓存安全冻结（replay freeze）避免破坏上游 Prompt Cache。
- **Batch Prune 空闲冷缓存、去重与无损 Emergency Snip**：零 LLM 成本批量边界裁剪，支持重复文件读取去重（`dedupReads`，含覆盖写读去重与安全护栏）、重复只读命令去重（`dedupCommands`）、陈旧失败工具输入清理（`purgeErrorInputs`）、旧图片剥离（`shedOldMedia`）、跨模型免费窗清理与 Gemini 4 热尾保护清理，并默认启用基于跨会话实测 TTL 校准的冷缓存空闲归档与高水位无损 Emergency Snip（将旧大工具输出无损归档进 CCR 内容库，支持 Google Round 2+ 重放；仓库预设水位见 `bili-antigravity.json`）。
- **折叠后防重读护栏与运行观测**：折叠完成后提供防重读引导与缓存安全重读检测器（`reread-guard`），降低模型反复重读已压缩文件击穿前缀缓存的概率；内置 5 小时 `agent_monitoring` 安全监测与经验 TTL 校准，直观反馈缓存热度。
- **回读与净减量**　会话详情和 Markdown 报告按工具展示近期 CCR 归档的复用率。同一用户轮内多次读取同一来源只算一次有效回读，每次实际回注的内容都会扣减。CCR、批量剪枝、模型折叠分别估算单次投影的 token 净减量，不能用来推算账单。
- **自适应压缩**　仓库预设将 `compress.adaptiveContext` 设为 `"active"`。主请求根据同一模型、同一上游近期连续的实测缓存和命令回读记录，调整成功命令的归档门槛和批量剪枝的预计复用轮数。冷启动、长时间空闲或可靠样本不足时沿用基准值。仅拿到导出路径的请求不会被当成从未回读的证据。设为 `"observe"` 只看建议，设为 `"off"` 或移除配置可关闭评估。切换模式保留已有归档。
  - **回取过多时暂停命令预览**　最近 8 个已留出回读时间的实测请求中，至少 4 个包含命令预览、平滑后的回读率达到三分之二，且实际回注的估算 token 已抵消预览节省量时，代理暂时停止额外命令预览，也不降低常规归档门槛。同一请求内的并行命令合计一次。样本更新后重新判断，常规大结果归档继续生效。会话详情和 Markdown 报告可查看判断依据。
- **重试用量**　会话详情和 Markdown 报告单列流式自动重试的额外输入和输出 token，分别注明有多少次获得了上游用量。后一次请求失败时，已经确认送达的回取内容仍只扣一次。
- **压缩审计与任务延续**　提交折叠前检查文件路径、报错、引用和退化摘要，按配置脱敏并锚定相对日期。多级折叠遗漏带来源引用的未完成目标时，`strict` 模式也只提示。反重力原生 CHECKPOINT 确认替换历史后，若用户明确要求继续，代理会核对原始用户消息，仅补充可验证的未完成目标作为历史提示。旧引用、权限和工具输出不会随提示带入。
- **Metrics v3 离线评测**　`npm run bench -- --assert` 分开统计消息正文的 token 估算、前缀逐字回放、回取成本、错误细节和归档完整性。缺测字段在 JSON 中为 `null`，在报告中显示 `N/A`，不参与平均值。模拟 SSE 缓存数据单列，不能据此推算真实命中率或账单。
- **Anchored Summary & Self-Compact Rubric**：可选开启锚点槽位增量摘要（`anchoredSummary`）、自压缩触发准绳（`selfCompactRubric`）与用户状态历史化规则，降低多轮压缩的信息衰减。
- **Antigravity / Gemini 4 & Vertex Claude 细节增强**：
  - 保留 Google `v1internal` 下 Vertex Claude 伴随 `thoughtSignature` 的 `thought: true` 原始分片，防止同通道降级为普通文本导致 400。
  - 优化 `runaway-guard` 对 Gemini 长换行输出（`\n` / `\r`）的阈值策略，降低误拦。
  - 增强 Google `inlineData` / `inline_data` Worker 线程图片缩放、双通道感知重编码（UI/代码截图保无损 PNG、高色深摄影图在体积更优时转 JPEG）与 `acp_read_original_image` 原图恢复支持，并支持上游大请求体 gzip 压缩转发（自动探测并在不支持时按 origin 负缓存降级）。
  - 支持 `v1internal` SSE keepalive、增量 UTF-8 分帧解码与退化轮次重试。Cloud Code 模型匹配支持 `-tiered` 后缀。费用优先按 `billing.prices` 中的自定义单价估算，未命中时查询模型注册表参考价，实际费用以上游账单为准。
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
    ├── benchmarks/                # Metrics v3 离线确定性评测套件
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

  # 监听地址不变时，从磁盘重载配置。部分字段仍需重启代理
  .\launch-antigravity.ps1 -ProxyOnly -ReloadConfig

  # 重建 dist/index.js 或配置需重启生效后重启本地代理（默认等待活跃请求空闲，加 -ForceRestart 可强制中断）
  .\launch-antigravity.ps1 -ProxyOnly -RestartProxy

  # 临时指定端口。请使用启动器打印的面板地址
  .\launch-antigravity.ps1 -Port 8790

  # 自动检测不到桌面端时，替换为本机实际安装路径
  .\launch-antigravity.ps1 -AntigravityExe "C:\Path\To\Antigravity.exe"

  # 只读环境/配置/端口/数据库体检诊断（不写文件、不改注册表）
  .\launch-antigravity.ps1 -Diagnose

  # 守护模式（异常退出自动退避重启与熔断；加 -NoTray 禁用托盘气泡）
  .\launch-antigravity.ps1 -ProxyOnly -Supervised -NoTray

  # 创建或移除用户桌面 / 登录自启快捷方式（可用 -ShortcutTargetDir 指定目标目录）
  .\launch-antigravity.ps1 -InstallDesktopShortcut -InstallStartupShortcut -Supervised
  .\launch-antigravity.ps1 -RemoveShortcuts
  ```

**重载与端口迁移**

- 保持原监听地址时，修改压缩策略或模型配置后可用 `-ProxyOnly -ReloadConfig` 热重载。若提示 `configRestartRequired: true`，例如改了 `logFile` 或 `storage`，再用 `-ProxyOnly -RestartProxy` 等待空闲后重启。
- 修改 `host` 或 `port` 前，在原地址确认 `/__bili/status` 的 `inFlight` 为 0，完全退出桌面端并用 `stop-bili-proxy.cmd` 优雅停机。确认旧代理退出后再改配置，保持本机回环地址，然后重新启动桌面端和代理，使 `CLOUD_CODE_URL` 指向新地址。
- `-Port` 仅覆盖本次启动。面板脚本读取配置文件，不继承临时端口。例如以 `-Port 8790` 启动时，直接打开 `http://127.0.0.1:8790/__bili/`，停机用 `.\stop-bili-proxy.ps1 -Port 8790`。在配置地址探活失败且检测到已有代理时，面板自动启动和单独的热重载操作会中止，保留现有代理。

### 3. 查看监控与停止代理
- **实时面板**　使用配置文件中的端口时，可双击 `open-bili-dashboard.cmd`。默认地址为 `http://127.0.0.1:8787/__bili/`。
- **停止代理**　建议先等待在途请求结束，再双击 `stop-bili-proxy.cmd` 或运行 `.\stop-bili-proxy.ps1`。需要停机缩容时运行 `.\stop-bili-proxy.ps1 -CompactDb`。
- **切回官方直连**：完全退出 Antigravity 后，直接点击系统原版 Antigravity 图标打开即可。

### 4. 更新到最新版本

本套件已移除自动更新功能（`bili-antigravity.json` 中的 `autoUpdate: false` 与 CLI `--no-auto-update` 仅保留配置兼容），升级到新版本请按以下 3 步操作：

```powershell
# 1. 在仓库根目录拉取最新代码（如从 Releases 压缩包下载，解压覆盖后进入对应目录）
git pull

# 2. 重新构建 kernel 与代理产物 dist/index.js（不可跳过）
cd billion-context-patched
npm run build

# 3. 返回仓库根目录，在原监听地址等待活跃请求结束后重启代理
cd ..
.\launch-antigravity.ps1 -ProxyOnly -RestartProxy
```

---

### 可选的 Antigravity 原生搜索 Hook

代理可独立使用。希望在搜索结果写入客户端历史前就去掉重复路径时，可在构建后从仓库根目录执行下面的命令。它只输出配置，使用本机 Node 和脚本的绝对路径。

```powershell
node .\billion-context-patched\dist\antigravity-post-tool.js --config
```

1. 将输出的 `bili-numbered-search` 项合并到目标项目的 `.agents/hooks.json` 顶层。保留已有条目，只在信任该工作区时启用 Hook。 配置中包含本机绝对路径。本仓已通过 `.gitignore` 单独忽略根目录的 `.agents/hooks.json`，其他项目请按其版本控制规则处理。
2. 在 Antigravity CLI 中用 `/hooks` 确认加载。让代理执行 `rg -nH` 或 `grep -nH` 搜索有多条命中的文件，检查路径是否只显示一次，行号和命中内容是否完整。
3. 移除这一项即可停用。移动构建目录或切换 Node 安装路径后，重新生成并更新该项。

使用 [Google 原生 PostToolUse 协议](https://antigravity.google/docs/hooks/)。脚本只检查已经成功结束的前台 `run_command` 搜索结果，保留行号、列号、文本、顺序与换行。命中凭据规则、命令失败、异步执行、无法识别或收益太小时，返回 `{}`，让客户端保留原结果。脚本不执行传入的命令，不写文件，不读取会话库，也不负责保护客户端本地历史中的密钥。代理收到的是客户端已经分组的版本，仍执行脱敏和常规大结果归档。测试、Git 和 JSON 的摘要仅由可回取原文的代理生成。

## 配置说明

仓库启动器使用根目录的 [`bili-antigravity.json`](./bili-antigravity.json)。文件列出了本仓显式设置的模型、压缩和清理参数。未设置的字段由实现提供默认值，部分字段可被环境变量或启动参数覆盖。

- `host` / `port` / `logFile`：仅绑定本机回环；相对路径 `"./bili.log"` 按 `bili-antigravity.json` 所在目录解析，写入仓库根目录下的 `bili.log`。
- `compress` 控制 CCR、入站清洗与脱敏、压缩审计、Batch Prune、无损 Snip 和 `absorb`。`absorb` 默认关闭，开启后代理通道以 `inline-summary` 就地留存摘要并剥离原图。旧配置的 `compress.outputSteering` 仅兼容对象形式，非空对象会触发告警且不生效，建议移除。
- 历史块原文查看会优先单块读取，无法确认副本版本时按原流程加载。`search_context` 自动为折叠原文和归档工具输出增量建立内存索引，模糊检索仍在完整语料上排名。
- 在当前会话按单个配置名搜索时，代理检查最近 256 条原始消息中的用户指令。支持直接赋值和指明对象的中英文修改、撤销、回滚，例如“请把 cacheFormat 改成 YAML”“撤销对 cacheFormat 的修改”和“roll back cacheFormat to JSON”。撤销指向撤销指令本身，不推断恢复值。同一配置的决策分属不同折叠块，且最新指令所在的唯一活跃块在摘要、主题或折叠原文中准确命中配置名时，优先返回该块。遇到含糊修订或尚未折叠的更新时保留原排序。计划重排生效时保留计划首位，第二位优先给最新设置。跨会话搜索不使用这项调整。
- 在当前会话按单个文件名或路径搜索时，代理按调用 ID 核对原生 `edit_file` 和 `write_file` 的成功回执，优先返回包含最近一次成功修改的命中块，计划重排生效时保留计划首位。修改前同一块内重复读取该文件产生的词频按一次计。仅在摘要或折叠原文已命中时调整顺序。同名路径有歧义、后续修改结果不明、最新写入尚未折叠或跨会话搜索时保留原排序。
- `compress.search.prefetch` 默认为 `false`。启用后，主请求发出时最多预取一个候选。已驻留的内容只预建索引，冷块按需用只读线程预取，单块上限 256 KiB，缓存 15 秒。预取不会把内容发给模型。
- `compress.search.proactiveRecall` 默认为 `false`，与预取独立。用户明确追问之前的设置时，如果原始用户消息、消息引用和唯一有效压缩块一致，代理可在当前消息末尾附上一条简短的历史数值或枚举。遇到冲突、疑似敏感值或预算不足时跳过。两个开关均支持全局、提供商和模型逐层覆盖。
- 实验开关 `compress.search.foldBoundaryRecall` 默认关闭，依赖 `proactiveRecall`。例如，用户先说“缓存前缀预算设为 2048 tokens”，接着工具运行，折叠后用户问“缓存前缀预算现在是多少？”。若最新一级折叠块只提到字段、未保留值，代理可从上一条用户原文核实并附上一个历史键值对。原文与当前末尾最多相距 32 条消息，预算上限为 96 个估算 Token（含预留）。出现下一条用户消息即撤下，可能影响前缀复用。不会改写摘要或搜索排名。
- 管理面板「总览 → 上下文检索与回注」每 5 秒刷新一次，统计从代理启动开始，重启清零。命中率按已命中和已失效的预取计算，待判定项不进入分母。索引预热后 120 秒内返回对应原文或归档工具结果、冷块在 15 秒内经校验后按需读取，各计一次命中。主动回注只统计上游确认的新内容，Token 按正文估算。展开「预取明细与统计口径」可查看检索耗时、前台读取与缓存占用的计算方式。
- `compress.neverPreserveRecentTools` 决定哪些工具结果可提前退出近期消息保护。看板中留空表示继承上层配置，未设置时使用内核默认列表。输入 `[]` 表示不排除任何工具，填写逗号分隔的工具名会替换整个列表。只想让个别工具继续受保护时，可在 JSON 中设置 `compress.preserveRecentTools`。
- `sessions.gc` 自动清理时，普通会话按是否带压缩块分别使用 `maxAgeDays` 和 `maxAgeDaysWithBlocks`。子代理和原生归档会话另有较短的保留策略，分别由 `subagentMaxAgeHours` 和 `archivedMaxAgeHours` 控制。自动清理可移除已过期且带压缩块的子代理。
- 看板「立即安全清理」只清理符合条件的过期无块会话和孤立数据。普通会话、子代理及原生归档会话只要仍有压缩块或孤立块就会保留。清理和在线压缩通常只释放库内可复用页。需要缩小数据库文件时，可在无在途请求且无其他进程写库时使用看板的「空闲物理缩容」，或停机执行 `.\stop-bili-proxy.ps1 -CompactDb`。
- `providers["https://daily-cloudcode-pa.googleapis.com"]` 预设 Gemini 4 与 Vertex Claude 的窗口、压缩策略和基于 TTL 校准的冷缓存归档。`compress.priceProfile` 以输入成本为 1，配置缓存写入、读取和输出的相对成本。写入和读取比例也参与批量剪枝的成本判断。美元单价单独在 `billing.prices` 设置。

---

## 验证与测试

通过本机代理的 `GET /__bili/memory` 查看 Antigravity 续传缓存。`replay` 中的 `replayCount` 和 `replayBodyBytes` 表示当前驻留条目数和请求正文的 UTF-8 字节数，后者不是额外的堆内存，不要重复加到 `residentBytes`。`replayHits`、`replayMisses` 和 `replayExpired` 分别统计本进程的续传命中、未命中和过期回收次数。每个会话也单独列出 `replayBodyBytes`，不返回正文或续传令牌。

在 `billion-context-patched/` 目录下可执行类型检查与测试：

```powershell
# 一键快速总门禁（typecheck + 全量静态门禁 + kernel 单测 + 红线与续传契约 + 代理侧 PBT + Metrics v3 离线断言）
npm run check:fast

# Antigravity 日常专项回归套件（覆盖 Windows 启动器、Google v1internal、看板、SQLite 存储、BatchPrune 与红线契约）
npm run test:antigravity

# 沙箱冒烟会检查代理与 Hook 构建产物的新鲜度，验证 Hook 后在独立临时目录和随机端口测试代理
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

在 `billion-context-patched/` 运行 `npm run bench -- --scenario=state-tracking --assert`，对同一段 100 轮合成历史分别使用保留值和省略值的手写摘要。4 个查询时点各测两次，对比原排序与启用用户消息顺序的结果。按最新决策所属块计分，JSON → YAML → JSON 回滚后，初始 JSON 也算旧版本。另用反例检查普通状态句、歧义修订和未折叠更新是否误改首位。短期回忆开关单独测量请求中的证据可见性、正文 Token 估算、回放和撤下时的前缀变化。未调用模型，不能据此推算回答正确率或缓存账单。

同一基准还单列 6 条中英文修改、撤销和回滚指令。常规 `bench` 与 `check:fast` 只用合成数据。需要验证本机历史时，单独运行 `npm run bench -- --scenario=history-replay --assert`，加 `--json` 可输出机器可读的汇总。该命令按 `BILI_SESSIONS_DIR`、配置文件中的 `sessions.dir`、默认数据目录的顺序定位 `index.db`。可用 `BILI_CONFIG_FILE` 指定项目配置，或将 `BILI_SESSIONS_DIR` 指向含快照的目录。

真实回放只读数据库，不调用模型，只输出汇总。它从至少有两个折叠块的会话中，按成功写入后再次读取文件的时点重建文件名查询。只使用当时可见的消息和折叠块，保留当时已完成的 T2/T3 合并。缺少消息尾部的会话单独计数。严格计分要求路径无歧义，文件名不含空白或通配符且带扩展名。跳过时间异常、同文件写入尚在进行或历史块无法复原的读取。修改结果不明时暂停对此文件计分，直到下一次确认写入成功。

回放对比相同摘要与原文在不提供和提供原始消息时的排序。主样本按会话、文件和最新写入所属块去重，另列未去重读取、多版本子集和会话终点检查，各组不可相加。跨块重复词只统计首位变化和其中可核对的最近写入。没有有效读取样本，或有标注的读取及终点检查未将最新写入块排第一时，`--assert` 失败。重建查询不能代表线上真实搜索命中率。

---

## 致谢与许可证（Attribution & License）

本项目使用了 **[billion-context](https://github.com/ranxianglei/billion-context)** 与 **[acp-kernel](https://github.com/ranxianglei/acp-kernel)**，感谢原作者 [@ranxianglei](https://github.com/ranxianglei) 及社区贡献者。

遵循上游 **MIT License + 产品出处标注附加条款（Additional Term — Attribution on Product Surfaces）**，完整协议内容见根目录 [`LICENSE`](./LICENSE)。
