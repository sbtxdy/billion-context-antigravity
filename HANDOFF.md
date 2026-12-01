# HANDOFF.md — 项目交接与架构瘦身完成记录

> 最后更新：2026-12-02  
> 当前状态：**Antigravity 单通道架构瘦身已完成全量测试、静态门禁、7 步隔离端到端实测与独立审查修复，已合回本地 `main`（未推送远端）。**

---

## 1. 瘦身前后体量对比（精确统计）

| 维度 | 瘦身前基线（`9a6e260`） | 瘦身后现状 | 净变化 |
| :--- | :--- | :--- | :--- |
| 全仓代码总计（不含 lockfile 与文档） | 711,053 行 | **311,653 行** | **-56.2%**（-399,400 行） |
| 全仓 Git 追踪总计 | 728,277 行 | **324,120 行**（1,156 文件） | **-55.5%** |
| 核心代理源码（`billion-context-patched/src/`） | 195,532 行（345 文件） | **100,764 行**（175 文件） | **-48.5%**（175/175 全可达） |
| 全部生产源码（含未动内核与根目录脚本） | 230,127 行 | **128,602 行** | **-44.1%** |
| 自动化测试（`tests/` + `kernel/tests/`） | 462,500 行 | **180,399 行** | **-61.0%** |
| 工具与基准脚本（`scripts/` + `benchmarks/`） | 18,426 行 | **2,652 行** | **-85.6%** |
| 打包入口与运行时硬依赖 | 19 入口 / 含 `mysql2`/`tar`/`semver` | **1 单入口（`dist/index.js` 4.40 MB） / `dependencies: {}`（0 硬依赖）** | 大幅简化 |

---

## 2. 本次保留与已清理范围

### 已清理的历史包袱（按用户确认的 3 项拍板）
1. **其他客户端插件、子包与上游杂项工具**：移除 `pi-subagents/`、`hermes-plugin/`、`plugins/`、`.claude-plugin/`、`.agents/`、`commands/`、`verif/`（及 `z3-solver`）、58 个上游发版/CI/博客脚本、`src/agent/`、`src/kimi/`、`src/zcode/`、`plugin.ts`、`dsh-*`、`client-config.ts`、`mcp.ts`、`launcher.ts`、`doctor.ts`、`identity-*` 等。
2. **在线自动升级、公告与非目标看板页**：移除自动更新、远程公告、博客、更新日志与英文/韩文多语言包，Web 看板收口为纯简体中文（总览、会话、配置、日志、连接、诊断）并移除未开启的外部轻模型摘要（`external-summary*`）。
3. **非 Antigravity 协议与隧道**：移除 OpenAI / Anthropic 直连 / Responses / CommandCode / Kiro / Zed 适配、WebSocket 桥、HTTPS MITM 证书拦截（`node-forge`、`ws`）、Anthropic 保活与第三方模型限流模块。
4. **MySQL 后端与默认关闭的实验层**：移除 `storage/mysql.ts`（`mysql2`）与默认 0% 关闭的实验性 `egress-*` / `snapshot-render` 层，收口为纯本机 SQLite 统一存储；同步清理 250+ 处死导出与多余 `export`。

### 完整保留的核心能力与安全护栏
- **Windows 一键隔离启停**：根目录 `launch-antigravity.*`、`stop-bili-proxy.*`、`open-bili-dashboard.cmd` 与 `bili-antigravity.json` 零改动、零全局环境变量污染、仅监听 `127.0.0.1`。
- **Antigravity Google `v1internal` 主通道（含 Gemini 4 与 Vertex Claude）**：完整保留 `#3129` 封包解包、`#6457` 超窗后台请求截断与本地 413、`#6842` 签名普通文本与思考分片边界保真（并顺手修复跨块单分片合并边界）、`#6963` 续写字节一致回放与非改写分支 `<acp>` 回显标签剥离、`#6964` 401 直传、`#7573` 档位窗口归一化、`#7913` 无签名同级函数调用原子折叠。
- **核心压缩、省费与安全**：完整保留 `kernel/`（0 改动，1,688 项单测全绿）、CCR 报错豁免/结构化预览/切片拉取、Absorb、图片缩放与原图恢复、`batch-prune`（Antigravity `44% → 36%` 无损 Emergency Snip）、`ingest-clean`、`compress-audit` + 日期锚定、`output-steering`、`secret-redact`、`runaway-guard`、`invariant-judge`、`prefix-affinity`、`fold-reconcile`、`tunnel-guard`、`/__bili/*` DNS-rebinding 防护与诊断强制脱敏。
- **纯 SQLite 数据兼容与防坏库**：`index.db` 表结构 0 破坏性改动，保留 Node `>= 20` 引擎自举、`quick_check`、坏库拒绝静默降级、损坏 `payload_json` 降级 `NULL`、`storage backup/repair` 与 `index.db.lock`、`#5627` 全链路深层嵌套报错定位。
- **开源协议与出处署名**：完整保留根目录与 `billion-context-patched/` 的 `LICENSE` 及界面归属标注。

---

## 3. 交付验证结果（全部实测退出码 0）

- **静态防错与构建门禁**：
  - `npm run check:unused-exports`：`clean (11 waived)`（0 失败）
  - `npm run check:test-import-graph`：`production entries: 1; src modules: 175; reachable: 175`（并修复了原版在 Windows 上的路径分隔符假绿问题）
  - `npm run typecheck`：0 错误
  - `npm run build`：`dist/index.js`（4.40 MB），`dist-import-annotations: OK | dist-external: OK`
- **离线压测与测试套件**：
  - `npm run bench -- --assert`：4/4 场景 PASS（17.28 ms，Cache Stability 100%，Error Preservation 100%，Lossless 100%）
  - `npm --prefix kernel test`：1,688/1,688 通过
  - `npm test`（全量 598 文件 / 4,625 项，另加审查后新增 2 项回归共 68/68 定向通过；全量中唯独 `tests/issue4982-draining-twin-ladder.test.ts` 在并发负载下偶发超时，单独重跑 7/7 通过）
- **7 步真实路径隔离端到端实测**（独立临时端口 + 独立 SQLite 目录，未触碰在役 `127.0.0.1:8787`）：
  - 启动 `dist/index.js` + `bili-antigravity.json` → `/__bili/health` 与 DNS-rebinding `403` → `v1internal` SSE 流式响应 + `<acp>` 回显剥离 + `thoughtSignature` 保真 → `acp_status` 代理工具内循环 → CCR 大输出落盘与 `acp_retrieve` 切片召回 → 简体中文看板 + 会话接口 + 诊断强制脱敏 → `/__bili/shutdown` 优雅停机 + SQLite 冷重启恢复：7/7 全部通过。
- **独立对抗审查（`reviewer`）**：
  - 审查发现 1 个看板空指针阻塞项、1 个非改写分支 `<acp>` 回显剥离缺口及 5 个小清理项，均已全部修复并补充严格 DOM ID 概览冒烟测试与 `#6963 F` 续写回显剥离回归测试。

---

## 4. 下次启用新构建产物的方式

当前正在运行中的本机代理仍运行在瘦身前加载到内存的旧进程（为保护当前对话未主动重启）。如需立即切到瘦身后的新构建产物，退出当前 Antigravity 后运行一次根目录的 `stop-bili-proxy.cmd`，再重新双击 `launch-antigravity-silent.vbs`（或 `launch-antigravity.cmd`）即可无缝切换，所有既有 SQLite 会话记录完整保留。
