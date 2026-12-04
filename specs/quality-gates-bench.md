# 模块规格：打包构建、离线压测与发布门禁（quality-gates-bench）

- **管辖范围**：`billion-context-patched/benchmarks/`、`billion-context-patched/scripts/`、`billion-context-patched/package.json`、`billion-context-patched/tsup.config.ts`

## 核心职责与不可违反不变量

1. **二级联动构建与单入口零硬依赖**：
   - 运行环境要求 `Node.js >= 22.13`（原生 `node:sqlite`）。`npm run build` 严格先编译 `kernel` 再运行 `tsup` 打包单入口产物 `dist/index.js`（`dependencies: {}`，仅允许动态懒加载可选 `jimp`），随后执行 `scripts/write-build-info.mjs`（非 git 目录静默不污染）、`scripts/check-dist-import-annotations.mjs` 与 `scripts/check-dist-external.mjs`。
   - `pretypecheck` 自动先编 `kernel`，保证 `npm run typecheck` 读取最新内核类型声明。
2. **Metrics v2 四场景离线确定性压测门禁**：
   - `npm run bench -- --assert` 纯离线零外网跑通 `debug-crash-loop`、`refactor-multi-file`、`security-and-time-hygiene`、`compress-audit-adversarial` 四场景，强制满足 Prompt Cache 前缀一致率 100%、报错保真率 100%、敏感凭证脱敏检出率 100%（0 误伤）、摘要审计检出率 100%（0 误报）、归档原文 SHA-256 还原率 100%。
   - `benchmarks/scenarios.ts` 中的测试密钥样例必须在运行期动态拼接，严禁源码明文字面量触发扫描误报。
3. **静态健康与仓库卫生门禁（零外部运行时依赖，兼容 Windows）**：
   - `npm run check:unused-exports`（`scripts/check-unused-exports.mjs`）：0 未引用导出（仅保留带明示原因的 waivers）。
   - `npm run check:test-import-graph`（`scripts/check-test-import-graph.mjs`）：Windows 路径规范化后，所有 `src/` 模块（含未 `git add` 文件）100% 从 `src/index.ts` 可达，0 未标明 `retired-module pin` 的死模块测试引用。
   - `npm run check:repo-hygiene`（`scripts/check-repo-hygiene.mjs`）：强制全仓源码/文档 UTF-8 无 BOM + LF、文档路径引用真实有效、根目录文件白名单与双 `LICENSE` 上游署名条款完整。
4. **测试互斥与根目录脚本门禁**：
   - `npm test` 经 `scripts/test-suite-lock.mjs`（递归扫描 `tests/**/*.test.ts`）阻止同机并发双份全量测试踩踏（不强杀存活进程，仅清理死锁或超时锁）；测试守门严禁静默早退或未 await 异步落盘制造空跑假绿；根目录 Windows 脚本与 `bili-antigravity.json` 基线由 `tests/windows-launcher.test.ts` 在可用 PowerShell 双引擎下自动化门禁。

## 明确不做什么（Non-Goals）

- 不保留与 Antigravity 无关的 `pi-subagents/` 子包、Z3 形式化验证目录 `verif/` 与上游外部发版/博客/多宿主 CI 脚本。
- 离线压测（`benchmarks/`）不发起真实外网请求、不消耗真实 API 额度，也不依赖外部大模型服务可用性。
- 测试互斥锁不强杀存活的同机全量测试进程（只清理已死进程或超时僵尸锁）。

## 核心验证入口

- `npm run build` / `npm run typecheck` / `npm run bench -- --assert`（工作目录：`billion-context-patched/`）
- `npm run check:unused-exports` / `npm run check:test-import-graph` / `npm run check:repo-hygiene`
- `billion-context-patched/tests/build-info.test.ts`
- `billion-context-patched/tests/test-suite-lock.test.ts`
- `billion-context-patched/tests/audit-round6-regressions.test.ts`
- `billion-context-patched/tests/windows-launcher.test.ts`
- `billion-context-patched/tests/repo-hygiene.test.ts`
