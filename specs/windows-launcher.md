# 模块规格：Windows 启动与进程管理（windows-launcher）

- **管辖范围**：`launch-antigravity.ps1`、`launch-antigravity.cmd`、`launch-antigravity-silent.vbs`、`stop-bili-proxy.ps1`、`stop-bili-proxy.cmd`、`open-bili-dashboard.cmd`、`bili-antigravity.json`、`billion-context-patched/src/listen-policy.ts`、`billion-context-patched/src/port-owner.ts`、`billion-context-patched/src/logger.ts`

## 核心职责与不可违反不变量

1. **零全局污染与仅本机回环**：代理地址仅通过进程级 `CLOUD_CODE_URL` 注入 Antigravity，退出后点击系统原版图标立即恢复官方直连；默认仅绑定 `127.0.0.1:8787`。
2. **预设配置安全基线（`bili-antigravity.json`）**：默认开启 `autoUpdate: false`、关闭 `compress.absorb.enabled`（保留 `mediaOnly: true`）、将 `manage_subagents` 纳入 `compress.ccr.excludeTools`、开启 `exemptErrors` / `redactSecrets` / 7 天纯 SQLite `sessions.gc`；Google 通道按反重力宿主真实限额双线定标（均保持 `outputHeadroomMaxPct: 0`、`nudgeIgnoredBackoff: 2`、`batchPrune.idleColdMinutes: 0`；残留已下线旧键保持静默兼容）：
   - **Gemini 4（512k 真实窗口）**：provider 级默认 `modelContextLimit: 524288`、`maxContextLimit: "55%"`、`emergencyThresholdPercent: "75%"`、`nudgeMinUsage: "42%"`、`nudgeGrowthTokens: 100000`、`tierNudgeTokens.t1: 150000`、`priceProfile.r: 0.05`、`batchPrune` `66% → 48%` 无损 Snip；全部 `gemini-4-*` 条目显式声明 `context: 524288`、`output: 262144`（含 `neon`/`carbon`/`argon`/`helix`/`hydrogen` 及 `gemini-4-hydrogen-sonar`）。
   - **Claude（840k 真实窗口）**：`claude-opus-5-5-high`、`claude-opus-5-5`、`claude-opus-4-6`（`output: 128000`）与 `claude-sonnet-4-6` / `claude-sonnet-5-5` / `claude-haiku-5-5`（`output: 64000`）及 `claude-fable-5-2`（`output: 128000`）模型级显式声明 `context: 840000` 及 `compress: { modelContextLimit: 840000, maxContextLimit: "48%", emergencyThresholdPercent: "70%", nudgeMinUsage: "36%", nudgeGrowthTokens: 140000, tierNudgeTokens: { t1: 200000 }, priceProfile: { w: 1.25, r: 0.1, q: 5 }, batchPrune: { snipTriggerRatio: 0.60, snipTargetRatio: 0.44 } }`（自动继承 provider 级 `idleColdMinutes: 0`、`outputHeadroomMaxPct: 0`、`nudgeIgnoredBackoff: 2`）。
3. **启动校验、就绪探针与陈旧检测**：
   - 运行前校验 `billion-context-patched/dist/index.js` 存在，并以 `billion-context-patched/` 为工作目录启动（保证 `logFile: "../bili.log"` 落至根目录）；早期崩溃捕获临时 stderr 日志直接摘录输出。
   - `15s`（30 × 500ms）内通过 `/__bili/health` 返回 `200` 判定就绪，超时清理挂起子进程与已退出 PID。
   - 结合 `/__bili/health` 的 `lastConfigReloadedAt` 与 `configRestartRequired` 判断配置/产物陈旧（看板热重载且无需重启时不误报，改需重启键、手动晚于热重载改文件或产物更新才触发重启）。
   - 扫描/关闭 `Antigravity` 及 `language_server` 时核验进程路径归属 `antigravity`，防止误杀其他 IDE 同名进程；用户取消重启或 `-ProxyOnly` 运行中绝不强杀在役代理。
4. **优雅停机（25s）与防误杀**：
   - `stop-bili-proxy.ps1` 默认 `$GracefulTimeoutMs = 25000`（覆盖服务端 `10s` 主排空窗与首轮活跃连接顺延排空），使用单调墙钟 `Stopwatch` 计时并优先调用 `POST /__bili/shutdown`；若配置已改新端口而旧代理仍在旧端口存活，通过 `Get-NetTCPConnection` 与带本机归属校验的命令行 `--port`/`--host` 反查旧回环端点（兼容 `[::1]`）优雅停机。
   - 无论通过 `bili-proxy.pid`、监听端口还是进程表定位代理，均须校验 `CommandLine` 确属 `billion-context`/`bili` 代理，防 PID 复用误杀无关进程。
   - 仅在确认无残留代理进程时才删除 `bili-proxy.pid`（残留时保留/回写 PID 并输出 `[WARN]`）；若旧代理未停绝不启动双实例。
5. **端口冲突、双引擎兼容与日志退避**：
   - `listen-policy` 与 `port-owner` 准确区分严格端口/手动冲突、Windows 跨协议族端口占用与真实权限错误；健康接口暴露 `pid` 与 `instanceId` 识别外来进程。
   - `launch-antigravity.ps1`、`stop-bili-proxy.ps1` 与 `open-bili-dashboard.cmd` 在 `pwsh` 7+ 与 `powershell.exe` 5.1 下零语法错误，UTF-8 无 BOM 输出，JSONC 解析支持注释、尾随逗号、字符串内 URL 与 `127.0.0.1`/`localhost`/`::1` 回环校验（非法回退 `127.0.0.1:8787`），兼容中文与空格路径。
   - `src/logger.ts` 在 `sealActiveLog` 遇文件锁失败时执行 `5s`–`60s` 指数退避，防止系统调用风暴。

## 明确不做什么（Non-Goals）

- 不修改 Windows 注册表、系统环境变量或用户全局环境变量。
- 不修改原版 Antigravity 安装目录文件，不劫持系统默认快捷方式。
- 不自动下载或在线静默升级代理代码（启动参数显式关闭 `--no-auto-update` 及 `ACP_AUTO_UPDATE=0` / `BILI_AUTO_UPDATE=0`）。
- 不承担跨平台（macOS / Linux）桌面端一键启动封装。

## 核心验证入口

- `billion-context-patched/tests/windows-launcher.test.ts`
- `billion-context-patched/tests/listen-policy.test.ts`
- `billion-context-patched/tests/port-owner.test.ts`
- `billion-context-patched/tests/batch-prune-idle-snip.test.ts`
- `billion-context-patched/tests/routine-nudge-guard.test.ts`
- `billion-context-patched/tests/fix-estimate-shutdown-audit.test.ts`
- `billion-context-patched/tests/logger-rotation.test.ts`
- `billion-context-patched/tests/audit-round4-regressions.test.ts`
- `billion-context-patched/tests/agy-dart-enhancements.test.ts`
- `billion-context-patched/tests/audit-round5-regressions.test.ts`
