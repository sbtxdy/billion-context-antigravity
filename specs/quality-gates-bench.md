# 模块规格：打包构建、离线压测与发布门禁（quality-gates-bench）

- **状态**：现状基准（Baseline）
- **管辖范围**：`billion-context-patched/benchmarks/`（`run.ts`、`scenarios.ts`、`metrics.ts`）、`billion-context-patched/scripts/`、`billion-context-patched/pi-subagents/`、`billion-context-patched/package.json`、`billion-context-patched/tsup.config.ts`。

## 1. 解决什么问题（Problem）

把多子包编译打包、类型检查、代码健康门禁、Metrics v2 离线确定性效果评测与单机测试互斥锁固化为可重复执行的自动化流水线，确保任何新功能或优化在交付前都不会引入死代码、坏引用、打包漏依赖、测试假红或压缩/缓存/安全核心指标回退。

## 2. 可量化达标标准（Quantifiable Metrics）

- **离线评测 4/4 全绿**：`npm run bench -- --assert` 在纯离线确定性环境下跑通全部 4 个核心场景（`debug-crash-loop`、`refactor-multi-file`、`security-and-time-hygiene`、`compress-audit-adversarial`），必须同时满足：
  - Prompt Cache 前缀一致率 `100%`；
  - 报错保真率 `100%`；
  - 敏感凭证脱敏检出率 `100%` 且误伤数 `0`；
  - 摘要审计检出率 `100%` 且误报率 `0%`；
  - 归档原文 SHA-256 无损还原率 `100%`。
- **构建产物零非法依赖与零导入违规**：`npm run build` 完整编出 `kernel`、`pi-subagents` 与主产物 `dist/index.js`，并通过导入注解检查与外部依赖检查（`exit code = 0`）。
- **静态代码门禁零红线**：`check:unused-exports` 未引用导出数为 `0`；`check:test-import-graph` 测试引用不可达源码模块数为 `0`。
- **测试套件单机零互扰**：`npm test` 通过互斥锁防止同机并发跑两份全量测试导致端口和状态目录互相踩踏。

## 3. 使用场景（Scenarios）

1. **日常代码改动后快速构建与类型校验**：修改内核、子代理或代理源码后运行 `npm run typecheck` 与 `npm run build`，确保子包先编、主包产物新鲜、构建指纹准确写入。
2. **压缩/裁剪/脱敏改动后的效果回归**：运行 `npm run bench -- --assert`（可附加 `--json` 或 `--scenario=<id>`），毫秒级量化确认省 Token 比例、前缀稳定性、安全脱敏与无损恢复无回退。
3. **重构或删改文件后的静态体检**：运行 `npm run check:unused-exports` 与 `npm run check:test-import-graph`，及时揪出孤儿导出或“测试仍测着已废弃旧模块”的假绿盲区。
4. **发版前全套本地真机门禁**：在具备本地模型与 `dsh` 环境的机器上运行 `npm run gate:local`（`scripts/release-gate-local.mjs`），隔离临时目录验证真实折痕、跨模型切换与更新通道，不触碰用户个人配置目录。

## 4. 验收条件（Acceptance Criteria）

- **AC-1 三级联动构建与打包自检全通过**：依次构建 `kernel`、`pi-subagents`、`tsup` 主包，写入构建指纹并通过导入注解及外部依赖校验。
  - 校验：在 `billion-context-patched/` 运行 `npm run build`（联动 `scripts/write-build-info.mjs`、`scripts/check-dist-import-annotations.mjs`、`scripts/check-dist-external.mjs`）
- **AC-2 全工程 TypeScript 类型检查零报错**：先确保子包类型声明更新再全量静态类型检查。
  - 校验：在 `billion-context-patched/` 运行 `npm run typecheck`
- **AC-3 Metrics v2 四场景离线确定性门禁全绿**：4 个场景全部 `PASS`，任一断言失败以非零退出码阻断。
  - 校验：在 `billion-context-patched/` 运行 `npm run bench -- --assert`
- **AC-4 构建指纹与版本输出契约**：`BUILD_COMMIT` 正确解析短哈希或显式 `unknown`，`--version` 及健康/总览接口暴露 commit 且在非 git 目录静默不污染终端。
  - 校验：`billion-context-patched/tests/build-info.test.ts` → `BUILD_COMMIT resolves to a short hash (dev checkout) or explicit unknown`、`git fallback probe is silent when the dir is not a git checkout (#2834)`、`health and overview endpoints expose the commit`
- **AC-5 静态导出与测试可达图防错门禁通过**：不存在死导出、仅内部使用却导出的符号，也不存在测试文件仍绑定到生产不可达旧模块的情况。
  - 校验：在 `billion-context-patched/` 运行 `npm run check:unused-exports` 与 `npm run check:test-import-graph`
- **AC-6 内置子代理子包测试全绿**：子代理启动在 Windows 上绕过 shell 防注入，空闲看门狗按时 `SIGTERM` 并升级 `SIGKILL`。
  - 校验：在 `billion-context-patched/` 运行 `npm --prefix pi-subagents test`；`billion-context-patched/pi-subagents/tests/delegate-tool.test.ts` → `delegate spawn bypasses the shell for Windows executable paths`；`billion-context-patched/pi-subagents/tests/watchdog.test.ts` → `idle watchdog kills with SIGTERM after idleMs without output`
- **AC-7 真机本地发布门禁隔离安全（有本地模型环境时运行）**：全程使用独立临时目录，拒绝在无 `--reuse-base-dir` 时覆盖非空取证目录，结束自动清理代理进程。
  - 校验：在 `billion-context-patched/` 运行 `npm run gate:local`（脚本：`billion-context-patched/scripts/release-gate-local.mjs`）
- **AC-8 根目录 Windows 脚本纳入测试套件自动化门禁**：随主测试套件自动校验根目录 PowerShell 双引擎语法、`bili-antigravity.json` 安全基线与沙箱启停逻辑。
  - 校验：`billion-context-patched/tests/windows-launcher.test.ts` → `PowerShell scripts parse cleanly with zero syntax errors across available Windows PowerShell engines`、`root Windows launcher entry scripts and isolation invariants hold`

## 5. 明确不做什么（Non-Goals）

- 离线压测（`benchmarks/`）不发起真实外网请求、不消耗真实 API 额度，也不依赖外部大模型服务可用性。
- 本地构建与 `prepare` 不强制连外网 npm 仓库做 `check:dist-thin`（瘦安装检查留给独立发布静态门禁）。
- `billion-context-patched/scripts/release-gate-local.mjs` 绝不读写用户真实的 `~/.dsh`、`~/.config` 或正在服役的本地代理实例。
- 测试互斥锁不强杀存活的同机全量测试进程（只清理已死进程或超时僵尸锁）。

## 6. 技术约束（Constraints）

- 依赖与运行环境要求 `Node.js >= 20`；新增或升级 `kernel`/`pi-subagents` 源码后，必须保证 `pretypecheck` 与 `build` 的子包前置构建顺序不被破坏。
- `benchmarks/scenarios.ts` 中的测试密钥样例必须在运行期动态拼接构造，禁止在源码中写入连续真实格式密钥字面量触发仓库秘钥扫描误报。
- 运行全量 `npm test` 时严禁并发启动第二份全量测试，必须尊重 `scripts/test-suite-lock.mjs` 的单机互斥保护；定向回归优先用 `node --import ./tests/preload-test-env.mjs --import tsx --test <files>`。
- 静态检查脚本（如 `billion-context-patched/scripts/check-unused-exports.mjs`）保持零外部运行时依赖，确保在纯 Node 环境下即可直接执行。
