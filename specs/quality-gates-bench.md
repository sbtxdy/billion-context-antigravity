# 模块规格：打包构建、离线压测与发布门禁（quality-gates-bench）

- **状态**：现状基准（Baseline）
- **管辖范围**：`billion-context-patched/benchmarks/`（`run.ts`、`scenarios.ts`、`metrics.ts`）、`billion-context-patched/scripts/`、`billion-context-patched/package.json`、`billion-context-patched/tsup.config.ts`。

## 1. 解决什么问题（Problem）

把压缩内核与单入口代理主包的编译打包、类型检查、代码健康门禁、Metrics v2 离线确定性效果评测与单机测试互斥锁固化为可重复执行的自动化流水线，确保任何新功能或优化在交付前都不会引入死代码、坏引用、打包漏依赖、测试假红或压缩/缓存/安全核心指标回退。

## 2. 可量化达标标准（Quantifiable Metrics）

- **离线评测 4/4 全绿**：`npm run bench -- --assert` 在纯离线确定性环境下跑通全部 4 个核心场景（`debug-crash-loop`、`refactor-multi-file`、`security-and-time-hygiene`、`compress-audit-adversarial`），必须同时满足：
  - Prompt Cache 前缀一致率 `100%`；
  - 报错保真率 `100%`；
  - 敏感凭证脱敏检出率 `100%` 且误伤数 `0`；
  - 摘要审计检出率 `100%` 且误报率 `0%`；
  - 归档原文 SHA-256 无损还原率 `100%`。
- **单入口零硬依赖构建通过**：`npm run build` 依次编出 `kernel` 与单入口主产物 `dist/index.js`（`dependencies: {}`，仅保留可选 `jimp`），并通过导入注解检查与外部依赖检查（`exit code = 0`）。
- **静态代码门禁零红线**：`check:unused-exports` 未引用导出数为 `0`；`check:test-import-graph`（Windows 路径兼容）全部生产源码模块 `100%` 可达且测试不可达引用数为 `0`。
- **测试套件单机零互扰**：`npm test` 通过互斥锁防止同机并发跑两份全量测试导致端口和状态目录互相踩踏。

## 3. 使用场景（Scenarios）

1. **日常代码改动后快速构建与类型校验**：修改内核或代理源码后运行 `npm run typecheck` 与 `npm run build`，确保内核先编、主包单入口产物新鲜、构建指纹准确写入。
2. **压缩/裁剪/脱敏改动后的效果回归**：运行 `npm run bench -- --assert`（可附加 `--json` 或 `--scenario=<id>`），毫秒级量化确认省 Token 比例、前缀稳定性、安全脱敏与无损恢复无回退。
3. **重构或删改文件后的静态体检**：运行 `npm run check:unused-exports` 与 `npm run check:test-import-graph`，及时揪出孤儿导出或“测试仍测着已废弃旧模块”的假绿盲区。
4. **根目录脚本校验**：通过 `tests/windows-launcher.test.ts` 验证根目录 PowerShell 语法、配置基线与优雅启停。

## 4. 验收条件（Acceptance Criteria）

- **AC-1 二级联动构建与打包自检全通过**：依次构建 `kernel` 与 `tsup` 单入口主包 `dist/index.js`，写入 `dist/build-info.json` 并通过导入注解及外部依赖校验（仅允许可选 `jimp`）。
  - 校验：在 `billion-context-patched/` 运行 `npm run build`（联动 `scripts/write-build-info.mjs`、`scripts/check-dist-import-annotations.mjs`、`scripts/check-dist-external.mjs`）
- **AC-2 全工程 TypeScript 类型检查零报错**：先确保 `kernel` 类型声明更新再全量静态类型检查。
  - 校验：在 `billion-context-patched/` 运行 `npm run typecheck`
- **AC-3 Metrics v2 四场景离线确定性门禁全绿**：4 个场景全部 `PASS`，任一断言失败以非零退出码阻断。
  - 校验：在 `billion-context-patched/` 运行 `npm run bench -- --assert`
- **AC-4 构建指纹与版本输出契约**：`BUILD_COMMIT` 正确解析短哈希或显式 `unknown`，`--version` 及健康/总览接口暴露 commit 且在非 git 目录静默不污染终端。
  - 校验：`billion-context-patched/tests/build-info.test.ts` → `BUILD_COMMIT resolves to a short hash (dev checkout) or explicit unknown`、`git fallback probe is silent when the dir is not a git checkout (#2834)`、`health and overview endpoints expose the commit`
- **AC-5 静态导出与测试可达图防错门禁通过**：不存在死导出或仅内部使用却导出的符号；Windows 下路径规范化后所有 `src/` 模块（含本地新建未 `git add` 的未跟踪源码与测试文件）100% 从 `src/index.ts` 可达。
  - 校验：在 `billion-context-patched/` 运行 `npm run check:unused-exports` 与 `npm run check:test-import-graph`
- **AC-6 根目录 Windows 脚本纳入测试套件自动化门禁**：随主测试套件自动校验根目录 PowerShell 双引擎语法、`bili-antigravity.json` 安全基线与沙箱启停逻辑。
  - 校验：`billion-context-patched/tests/windows-launcher.test.ts` → `PowerShell scripts parse cleanly with zero syntax errors across available Windows PowerShell engines`、`root Windows launcher entry scripts and isolation invariants hold`

## 5. 明确不做什么（Non-Goals）

- 不保留与 Antigravity 无关的 `pi-subagents/` 子包、Z3 形式化验证目录 `verif/` 与上游外部发版/博客/多宿主 CI 脚本。
- 离线压测（`benchmarks/`）不发起真实外网请求、不消耗真实 API 额度，也不依赖外部大模型服务可用性。
- 测试互斥锁不强杀存活的同机全量测试进程（只清理已死进程或超时僵尸锁）。

## 6. 技术约束（Constraints）

- 依赖与运行环境要求 `Node.js >= 22.13`（原生内置 `node:sqlite`）；修改 `kernel/src/` 后，必须保证 `pretypecheck` 与 `build` 的内核前置构建顺序不被破坏。
- `benchmarks/scenarios.ts` 中的测试密钥样例必须在运行期动态拼接构造，禁止在源码中写入连续真实格式密钥字面量触发仓库秘钥扫描误报。
- 运行全量 `npm test` 时严禁并发启动第二份全量测试，必须尊重 `scripts/test-suite-lock.mjs` 的单机互斥保护；定向回归优先用 `node --import ./tests/preload-test-env.mjs --import tsx --test <files>`。
- 静态检查脚本（如 `billion-context-patched/scripts/check-unused-exports.mjs` 与 `check-test-import-graph.mjs`）保持零外部运行时依赖，确保在纯 Node 与 Windows 环境下直接执行。
