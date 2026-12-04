# 模块规格：Windows 启动与进程管理（windows-launcher）

- **状态**：现状基准（Baseline）
- **管辖范围**：`launch-antigravity.ps1`、`launch-antigravity.cmd`、`launch-antigravity-silent.vbs`、`stop-bili-proxy.ps1`、`stop-bili-proxy.cmd`、`open-bili-dashboard.cmd`、`bili-antigravity.json`，以及代理侧 Windows/端口治理模块 `billion-context-patched/src/listen-policy.ts`、`billion-context-patched/src/port-owner.ts`。

## 1. 解决什么问题（Problem）

在 Windows 上为 Antigravity Desktop 提供零全局污染的一键压缩代理启停入口，防止 Electron 单实例机制吞掉代理环境变量、防止多份代理进程同时占用端口导致双实例（split-brain），并保证构建产物或配置更新后能安全重启代理且优雅释放 SQLite 锁。

## 2. 可量化达标标准（Quantifiable Metrics）

- **环境零污染**：修改 Windows 系统或用户全局环境变量的数量为 `0`；代理模式仅通过进程级 `CLOUD_CODE_URL` 生效，退出后点击原版图标 100% 直连官方。
- **仅本机回环**：默认监听地址为 `127.0.0.1`、默认端口 `8787`，对外网暴露接口数为 `0`。
- **启停时限确定**：启动后在 `15s`（30 × 500ms）内通过 `http://127.0.0.1:<Port>/__bili/health` 返回 HTTP `200` 判定就绪；停机时优先调用 `/__bili/shutdown` 并在 `15s`（50 × 300ms）内等待优雅排空与锁释放（覆盖服务端 `10s` 排空窗口），残留强杀后在 `2s`（10 × 200ms）内确认端口与进程完全释放。
- **陈旧检测生效**：当 `billion-context-patched/dist/index.js` 或 `bili-antigravity.json` 修改时间晚于运行中代理启动时间时，在无运行中 Antigravity 或用户确认重启前提下 100% 触发先停后启。

## 3. 使用场景（Scenarios）

1. **日常静默双击启动**：用户双击 `launch-antigravity-silent.vbs`（或终端执行 `launch-antigravity.cmd`），后台静默拉起代理并以隔离变量启动 Antigravity。
2. **已有 Antigravity 运行时启动**：检测到 `Antigravity` 或 `language_server` 已在运行，先征求用户确认（或凭 `-Restart` 参数）关闭旧实例，再处理代理与新窗口启动；用户取消时不强杀正在服役的代理。
3. **更新配置或重新构建后生效**：用户运行 `launch-antigravity.ps1 -ProxyOnly -RestartProxy` 或重启 Antigravity，脚本自动检测产物/配置较新并安全重启代理，避免继续运行旧版本。
4. **优雅停机与查看看板**：用户运行 `stop-bili-proxy.cmd` 安全排空代理、释放 SQLite 锁并清理 `bili-proxy.pid`；双击 `open-bili-dashboard.cmd` 打开本地监控面板。

## 4. 验收条件（Acceptance Criteria）

- **AC-1 默认配置合法且安全红线达标**：`bili-antigravity.json` 强制仅绑定 `127.0.0.1`、关闭自动更新、默认关闭 `compress.absorb`（保留 `mediaOnly: true` 供手动开启，避免读图即时破缓存与 `🫧 [ACP] absorbed` 气泡刷屏）、将 `manage_subagents` 纳入 `compress.ccr.excludeTools`（避免并发子代理批量汇总报告入站被 CCR 折叠成占位符）、开启 `sessions.gc`（7 天仅清未压缩旧会话）、开启脱敏与报错豁免，并合并出 `44% → 36%` 无损 Snip 覆盖与 `idleColdMinutes: 0`（老配置中若残留已移除的 `outputSteering` 等键仍静默兼容）。
  - 校验：`billion-context-patched/tests/batch-prune-idle-snip.test.ts` → `bili-antigravity.json parses cleanly and merges Antigravity 44%/36% snip override`；`billion-context-patched/tests/windows-launcher.test.ts` → `bili-antigravity.json enforces loopback, redaction, error exemption, and safe snip watermarks`；`billion-context-patched/tests/antigravity-polish.test.ts` → `AC-1: bili-antigravity.json disables effortRouting, enables 7d session GC, and stop script drain exceeds 10s`
- **AC-2 端口冲突与升级接管策略确定**：严格端口/手动启动冲突时快速失败，Windows 跨协议族端口冲突识别为忙碌且不误吞真实权限报错。
  - 校验：`billion-context-patched/tests/listen-policy.test.ts` → `decideEaddrinuse: strict-port and manual launches keep their fail-fast reasons`、`isPortBusyError: Windows cross-family collisions count as busy, real privilege errors do not`
- **AC-3 端口归属探测准确识别外来进程**：健康接口返回 `pid` 与 `instanceId`，可识别真实外来进程监听而不误杀自身或无归属进程。
  - 校验：`billion-context-patched/tests/port-owner.test.ts` → `probeOwnerInfo: extracts pid + instanceId from a health body`、`findForeignOwner: real socket answering a foreign pid is detected`
- **AC-4 一键启动、双引擎语法兼容、陈旧检测与不伤在役代理**：在可用 `pwsh` 与 Windows PowerShell 5.1 下均 0 语法错误；健康探针、BOM PID 解析与陈旧检测准确；缺产物/缺主程序快速失败，用户取消或运行中 `-ProxyOnly` 不强杀在役代理，严禁改全局环境变量。
  - 校验：`billion-context-patched/tests/windows-launcher.test.ts` → `PowerShell scripts parse cleanly with zero syntax errors across available Windows PowerShell engines`、`launch-antigravity.ps1 helper functions validate health probe, BOM PID parsing, and staleness detection`、`launch-antigravity.ps1 fails fast on missing artifacts and protects live proxy when user declines restart`
- **AC-5 优雅停机等待窗口与防误杀过滤**：先调用 `POST /__bili/shutdown` 优雅排空（默认最长等待 `15s`，覆盖服务端 `10s` 排空窗，采用真实单调墙钟 `Stopwatch` 计时避免 WMI 查询延迟放大等待窗口）并删除 `bili-proxy.pid`（不触发强杀）；无论通过 `bili-proxy.pid`、端口监听还是进程表扫描定位进程，均须核对 `CommandLine` 确属 `billion-context`/`bili` 代理，绝不误杀 PID 复用后的无关 `node` 或 `Antigravity` 进程。
  - 校验：`billion-context-patched/tests/windows-launcher.test.ts` → `stop-bili-proxy.ps1 prefers graceful /__bili/shutdown and cleans PID without force-killing`、`stop-bili-proxy.ps1 fallback force-stop targets only matching bili node processes`、`AC-W1: stale bili-proxy.pid reused by unrelated node process is never force-killed or mistaken for proxy`、`AC-W1: stop-bili-proxy.ps1 real timing — waits through slow graceful drain and force-kills only after timeout`；`billion-context-patched/tests/antigravity-polish.test.ts` → `AC-1: bili-antigravity.json disables effortRouting, enables 7d session GC, and stop script drain exceeds 10s`；`billion-context-patched/tests/fix-estimate-shutdown-audit.test.ts` → `AC-F4: stop-bili-proxy.ps1 uses monotonic wall-clock Stopwatch for GracefulTimeoutMs`
- **AC-6 入口脚本与看板快捷入口契约**：批处理、静默 VBS 与 `open-bili-dashboard.cmd` 入口完备、UTF-8 输出、仅指向本机回环地址且无全局环境污染（GUI 弹窗交互与真桌面窗口拉起留待人工实测）。
  - 校验：`billion-context-patched/tests/windows-launcher.test.ts` → `root Windows launcher entry scripts and isolation invariants hold`
- **AC-7 Google 通道常规提醒预设契约**：根目录 `bili-antigravity.json` 对 `https://daily-cloudcode-pa.googleapis.com` 预设 `nudgeMinUsage: "35%"`、`nudgeIgnoredBackoff: 2`、`nudgeGrowthTokens: 180000`、`tierNudgeTokens.t1: 220000`，同时保持 `maxContextLimit: "40%"`、`emergencyThresholdPercent: "46%"` 及既有 `batchPrune` `44%/36%` 策略不变，解析合并与 `validateConfig` 零报错。
  - 校验：`billion-context-patched/tests/routine-nudge-guard.test.ts` → `AC-3: bili-antigravity.json Google preset applies routine guard and keeps 40%/46% limits and 44%/36% batchPrune`
- **AC-8 热重载防陈旧误报、`language_server` 路径归属保护、残留 PID 留痕与看板动态端口解析**：① `launch-antigravity.ps1` 结合 `/__bili/health` 的 `lastConfigReloadedAt` 与 `configRestartRequired` 判断配置陈旧度：看板热重载且无需重启时不误报陈旧，修改需重启键或手动晚于热重载编辑文件时正常触发重启提示；检测与查杀 `language_server` 时核验进程路径归属 `antigravity` 防误杀其他 IDE 同名进程。② `stop-bili-proxy.ps1` 仅在确认无残留代理进程时才删除 `bili-proxy.pid`，仍有存活进程时保留/回写残留 PID 并发出 `[WARN]`。③ `open-bili-dashboard.cmd` 动态解析同目录 `bili-antigravity.json`（兼容 JSONC `//` 与 `/*...*/` 注释及字符串内 URL）中的回环 `host` 与 `port`，损坏或缺失时安全回退 `http://127.0.0.1:8787/__bili/`。
  - 校验：`billion-context-patched/tests/windows-launcher.test.ts` → `AC-H5: launch-antigravity.ps1 suppresses false stale-config alarm after hot reload, preserves alarm when configRestartRequired or file edited later, and guards language_server by path`、`AC-H5: stop-bili-proxy.ps1 retains bili-proxy.pid when residual proxy processes survive, and open-bili-dashboard.cmd honors custom port from bili-antigravity.json`

- **AC-9 启动/停机脚本默认读取配置端口与 `host`、PS 5.1 JSONC 尾随逗号兼容、启动期错误捕获/超时清理与日志轮转退避**：① 未显式传入 `-Port` 时，`launch-antigravity.ps1` 与 `stop-bili-proxy.ps1` 解析同目录 `bili-antigravity.json`（兼容 JSONC `//`、`/*...*/` 与尾随逗号）的回环 `host`（`127.0.0.1`/`localhost`/`::1`）与 `port`（非法回退 `127.0.0.1:8787`），监听扫描兼容 IPv4/IPv6 双回环；`open-bili-dashboard.cmd` 同步在 `pwsh` 7 与 Windows PowerShell 5.1 下兼容尾随逗号与 `::1`。② `launch-antigravity.ps1` 将早期启动 stderr 重定向至临时日志文件在崩溃时直接输出摘录，并在 15s 就绪超时前终止挂起子进程与清理已退出 PID（若未能退出则保留 PID 并明示人工排查）。③ `src/logger.ts` 在 `sealActiveLog` 失败（如 Windows 文件锁占用）时执行 `5s`–`60s` 指数退避，避免每条日志同步触发文件系统重试风暴。④ 行为级 PowerShell 回归在 `pwsh` 7 与 Windows PowerShell 5.1 双引擎下全量实测通过。
  - 校验：`billion-context-patched/tests/windows-launcher.test.ts` → `AC-R2-7: launch-antigravity.ps1 and stop-bili-proxy.ps1 read custom JSONC host/port when -Port is omitted and support ::1 loopback listeners`、`AC-R2-7: open-bili-dashboard.cmd parses JSONC trailing commas, ::1, and non-loopback fallback under both pwsh and Windows PowerShell 5.1`、`AC-R2-7: launch-antigravity.ps1 surfaces early startup stderr on crash and terminates hanging child plus PID on 15s timeout`；`billion-context-patched/tests/logger-rotation.test.ts` → `AC-R2-7: failed sealActiveLog applies exponential backoff, skips syscall storm during cooldown, and resets after recovery`
- **AC-10 改端口重启/停机优雅排空与本机端口归属保护**：`stop-bili-proxy.ps1` 与 `launch-antigravity.ps1` 在配置文件已改新端口而旧代理仍在旧端口存活时，通过 `Get-NetTCPConnection -State Listen -OwningProcess`（主）及带本机归属校验的命令行 `--port`/`--host`（备，区分 `ObjectNotFound` 与真实探针异常并严禁因他进程占用端口而误发停机）反查旧进程实际监听回环端点（兼容 IPv6 `[::1]`），优先向旧端口发送 `POST /__bili/shutdown` 并在排空等待循环同时监测旧监听端口与新配置端口释放，避免干等 15s 后强杀；兼容中文与空格路径。
  - 校验：`billion-context-patched/tests/windows-launcher.test.ts` → `AC-R3-W1: port-changed stop-bili-proxy.ps1 and launch-antigravity.ps1 gracefully shut down old proxy on P1 via live listener discovery without 15s wait or force-kill, including CJK and space paths`（`pwsh` + `powershell.exe` 双引擎）
- **AC-11 优雅停机 25s 默认等待窗口与默认配置 `outputHeadroomMaxPct: 0` 钉死**：`stop-bili-proxy.ps1` 默认 `$GracefulTimeoutMs` 调整为 `25000`（覆盖服务端 10s 主排空窗与首轮活跃连接顺延排空，提前退出即刻返回），避免正常在途排空被过早强杀漏写 `stoppedAt`；`bili-antigravity.json` 在 Antigravity provider 节显式钉死 `"outputHeadroomMaxPct": 0`。
  - 校验：`billion-context-patched/tests/fix-estimate-shutdown-audit.test.ts` → `AC-F4: stop-bili-proxy.ps1 uses monotonic wall-clock Stopwatch for GracefulTimeoutMs`；`billion-context-patched/tests/audit-round4-regressions.test.ts` → `AC-R4-1b: v1internal defaults to zero output headroom (no 25% shrink) and bili-antigravity.json pins outputHeadroomMaxPct=0`

## 5. 明确不做什么（Non-Goals）

- 不修改 Windows 注册表、系统环境变量或用户全局环境变量。
- 不修改原版 Antigravity 安装目录文件，不劫持系统默认快捷方式。
- 不自动下载或在线静默升级代理代码（启动参数显式关闭 `--no-auto-update` 及 `ACP_AUTO_UPDATE=0` / `BILI_AUTO_UPDATE=0`）。
- 不承担跨平台（macOS / Linux）桌面端一键启动封装。

## 6. 技术约束（Constraints）

- 必须同时兼容 Windows 10/11 下的 `pwsh`（PowerShell 7+）与内置 `powershell.exe`（Windows PowerShell 5.1）。
- 根目录脚本必须在调用代理前校验 `billion-context-patched/dist/index.js` 存在，工作目录指向 `billion-context-patched/`，保证 `logFile: "../bili.log"` 落盘到仓库根目录。
- 代理停机与重启流程必须先尝试 `/__bili/shutdown` 优雅排空，不得绕过优雅停机直接暴力强杀；发现旧代理未能彻底停止时必须中止启动而非继续拉起第二个实例。
- 控制台输出编码设为 UTF-8（无 BOM），避免中文提示与弹窗乱码。
