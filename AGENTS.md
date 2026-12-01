# 项目宪法（AGENTS.md）

本文件是 `billion-context-antigravity` 仓库的最高开发与协作规则（唯一真源）。每一次新会话开始或改动任何代码前，AI 必须自动遵守本文件。

仓库结构概览：
- **仓库根目录**：面向 Windows 的 Antigravity 一键隔离启动/停机/看板脚本、默认预设配置 `bili-antigravity.json`、项目文档与 `specs/` 规格库。
- **`billion-context-patched/`**：基于 `billion-context` 与 `acp-kernel` 的代理主工程源码（`src/`）、压缩内核子包（`kernel/`）、子代理子包（`pi-subagents/`）、离线基准评测（`benchmarks/`）、检查脚本（`scripts/`）与自动化测试（`tests/`、`kernel/tests/`、`pi-subagents/tests/`）。

---

## 1. 协作与汇报规范

本仓库采用 **AI 自主工程执行 + 结论导向汇报** 的协作模式，所有交互须遵守以下规范：

1. **技术细节自主收口、汇报聚焦结果**：架构分层、库选型、文件拆分与实现细节由 AI 按最稳妥、最简原则自主决策（优先复用现有代码，不引入非必要依赖）；对外汇报直接聚焦行为变化、影响范围与验证结论，避免堆砌冗余底层细节。
2. **关键决策给出结构化选项**：涉及方向权衡或高风险操作时，清晰说明利弊与影响，提供 **2–3 个选项**并标明「推荐」。
3. **重大改动前先确认 3 项契约**：凡涉及大改或跨模块改动，动手写代码前先简明同步以下 3 项并获确认：
   - 改动完成后的预期可见效果；
   - 明确保持不变的既有功能边界；
   - 改动完成后的验证方案。
4. **严格区分只读分析与落盘实现**：处于讨论、审稿、排错分析、调研或仅改文档阶段时，严格只读或仅改文档，绝不擅自改动业务源码。

---

## 2. 全局红线（不可破坏）

### 目录边界与许可证卫生
- 根目录只存放 Windows 启动/停机/面板脚本、`bili-antigravity.json`、`README.md`、`LICENSE`、`AGENTS.md`、`CLAUDE.md` 与 `specs/`；代理业务源码、子包与测试必须留在 `billion-context-patched/` 内。
- 严禁将运行时产物与构建缓存纳入版本管理（`bili.log`、`bili-proxy.pid`、`dist/`、`node_modules/`、`.env*`、`*.tgz`）。
- 必须完整保留根目录 `LICENSE` 与 `billion-context-patched/LICENSE` 中的 MIT 协议及上游 `billion-context` / `acp-kernel` 产品出处标注附加条款。

### 数据、网络与账号安全
- **仅本机监听**：默认 `host` 必须保持 `127.0.0.1`，禁止改为 `0.0.0.0` 暴露到外部网络；`/__bili/*` 管理接口必须保留 DNS-rebinding 与 Host 校验。
- **零全局环境污染**：启动 Antigravity 时只能通过进程级环境变量注入 `CLOUD_CODE_URL`，严禁修改 Windows 系统或用户环境变量，确保用户退出后点击原版图标即可无缝切回官方直连。
- **敏感凭证零明文泄露**：API Key、Bearer JWT、数据库密码、PEM 私钥、本机用户名路径等敏感信息，严禁明文进入日志、压缩摘要或诊断导出数据；不得削弱 `src/secret-redact.ts` 与 `src/web/diagnostics.ts` 的脱敏边界。
- **停机与数据安全**：重启或停止本地代理必须优先调用 `/__bili/shutdown` 优雅排空并等待 SQLite 锁释放，严禁无保护直接强杀导致双实例（split-brain）或数据库损坏；禁止使用破坏性命令清空用户会话库。

### 平台兼容与构建顺序
- 兼容 **Windows 10/11**（`pwsh` 与 Windows PowerShell 5.1 双兼容）及 **Node.js `>= 20`**。
- 源码与 Markdown 文档默认采用 `UTF-8`（无 BOM）+ `LF` 换行；PowerShell 脚本输出统一设为 UTF-8 避免中文乱码。
- 修改 `billion-context-patched/kernel/src/` 或 `billion-context-patched/pi-subagents/src/` 后，必须先重编子包（或运行主目录 `npm run build`），避免主程序与类型检查读到陈旧产物；构建完 `dist/index.js` 后需安全重启后台代理才能生效。

### 标准构建与检查命令（工作目录：`billion-context-patched/`）
- 全量构建与产物自检：`npm run build`
- TypeScript 类型检查：`npm run typecheck`
- 压缩内核单测：`npm --prefix kernel test`
- 子代理子包单测：`npm --prefix pi-subagents test`
- Metrics v2 离线确定性压测门禁：`npm run bench -- --assert`
- 代理定向单测：`node --import ./tests/preload-test-env.mjs --import tsx --test <测试文件路径>`
- 代理全量单测（内置单机互斥锁，禁止并发跑两份）：`npm test`
- 静态防错检查：`npm run check:unused-exports`、`npm run check:test-import-graph`

---

## 3. 自动防官僚分界与 SDD 工作流

由 AI 自行判断改动级别，无需为此反复打扰用户：

### A. 小改直接做
- **适用范围**：改文案/报错提示、调看板样式、修明确且局限于单一模块且不影响既有契约的小 Bug。
- **执行方式**：先读对应 `specs/<模块>.md` 确认不踩红线和 Non-Goals → 直接改代码 → 跑最窄相关测试与 `npm run typecheck` → 用一句话简明汇报改动内容与验证结果。

### B. 大改 / 跨模块必须走 SDD 四步
- **适用范围**：新增功能、改核心压缩/转发/裁剪流程、同时改多个模块、调整配置文件结构或数据存储格式、改动外部接口协议、或改动 Windows 启动/停机进程治理脚本。

1. **第一步：先改规格（Specify）**
   - 在 `specs/<模块>.md` 更新规格（跨模块或大改动先在 `specs/changes/<变更名>.md` 写临时增量稿）。
   - 必须包含完整 6 块内容：**解决什么问题、可量化达标标准、使用场景、验收条件、明确不做什么（Non-Goals）、技术约束（Constraints）**。
   - 只写「要达成什么效果（WHAT）」与可验收契约，不写伪代码，并做自检：“如果把底层实现换掉，这份规格是否依然成立？”
   - 简明同步 **3 项变更契约**（预期可见效果、明确不变的既有功能、变更后的验证方式），获确认后再进入下一步。

2. **第二步：拆任务（Plan）**
   - AI 内部把变更拆解为可独立验证的小步骤（文件清单、构建顺序、每步测试命令），无需让用户审技术计划。

3. **第三步：写代码并钉测试（Implement & Spec-Anchored）**
   - 严格按规格实现，不私自加功能、不触碰 Non-Goals。
   - 把每条新增或改动的核心验收条件写成自动化测试钉死（防止以后改坏），并将真实测试名同步记入规格。

4. **第四步：独立质检防自嗨（Validate）**
   - 真实执行受影响模块的定向单测、`npm run typecheck`，以及按需执行 `npm --prefix kernel test`、`npm run bench -- --assert`、`npm run build`、`npm run check:unused-exports`、`npm run check:test-import-graph` 或全量 `npm test`，如实汇报真实结果与退出码。
   - 涉及多模块或高风险改动（协议适配、脱敏安全、数据库读写、进程启停等）时，**必须切换独立审查视角**：有子代理能力时派独立 `reviewer` / `verifier` 做对抗复核；无子代理时强制按以下 4 项清单冷审全部改动：
     1. 是否引入安全漏洞或敏感信息泄露；
     2. 是否存在数据丢失、SQLite 锁死、双实例或缓存前缀破坏风险；
     3. 是否破坏了既有模块功能和向后兼容；
     4. 是否悄悄做了超出规格或违背 Non-Goals 的改动。
   - 若存在未测覆盖面或残余风险，必须简明如实告知。
   - 验收通过后**立刻**将增量改动合回对应 `specs/<模块>.md` 并清理 `specs/changes/` 下的临时稿，杜绝规格文档过期。

---

## 4. 三次熔断止损

同一个根因或同类报错**最多尝试修复 3 次**，每次必须基于新证据，禁止盲猜微调：
- **第 2 次失败后**：立即停止继续改代码，转为只读排查或派独立诊断角色定位根因。
- **第 3 次仍未解决**：**立刻停手**，禁止死循环把项目越改越乱；清晰说明阻塞点与已排除的假设，并给出 **2 个止损选项**（标明「推荐」），确认后再继续。

---

## 5. 模块导航表（强制先读后改）

**铁律**：修改下表任意目录或文件前，AI **必须先读取对应的 `specs/<模块>.md`**，确认验收标准、Non-Goals 与技术约束后再动手。

| 模块名称 | 规格文档（Spec） | 管辖代码与文件范围 | 核心校验入口（均在 `billion-context-patched/` 执行） |
| :--- | :--- | :--- | :--- |
| Windows 启动与进程管理 | [specs/windows-launcher.md](specs/windows-launcher.md) | 根目录 `launch-antigravity.ps1`、`launch-antigravity.cmd`、`launch-antigravity-silent.vbs`、`stop-bili-proxy.ps1`、`stop-bili-proxy.cmd`、`open-bili-dashboard.cmd`、`bili-antigravity.json` | `tests/windows-launcher.test.ts`、`tests/batch-prune-idle-snip.test.ts`、`tests/listen-policy.test.ts`、`tests/port-owner.test.ts`、`tests/win-cmd-argv.test.ts` |
| 代理转发与模型协议适配 | [specs/proxy-routing-v1internal.md](specs/proxy-routing-v1internal.md) | `src/server/`、`src/loop/`、`src/v1internal.ts`、`src/stream*.ts`、`src/registry.ts`、`src/config.ts`、`src/runaway-guard.ts` | `tests/issue3129-v1internal.test.ts`、`tests/issue6457-v1internal-checkpoint.test.ts`、`tests/issue6842-google-signed-ordinary-text.test.ts`、`tests/issue6963-v1internal-continuation.test.ts`、`tests/issue6964-401-strip-retry.test.ts`、`tests/wire-contract.test.ts`、`tests/routing.test.ts`、`tests/runaway-guard.test.ts`、`kernel/tests/issue7913-gemini-unsigned-sibling.test.ts` |
| 核心压缩内核与大内容存取（CCR） | [specs/compression-kernel-ccr.md](specs/compression-kernel-ccr.md) | `kernel/src/`、`src/absorb.ts`、`src/acp-status.ts`、`src/image-rescale.ts`、`src/image-restore.ts` | `npm --prefix kernel test`、`tests/ccr-v2.test.ts`、`tests/absorb.test.ts`、`tests/image-restore.test.ts`、`tests/issue3400-image-rescale.test.ts` |
| 省费裁剪、脱敏与摘要质检 | [specs/cache-prune-hygiene.md](specs/cache-prune-hygiene.md) | `src/batch-prune.ts`、`src/ingest-clean.ts`、`src/secret-redact.ts`、`src/compress-audit.ts`、`src/output-steering.ts` | `tests/batch-prune-idle-snip.test.ts`、`tests/compress-audit-and-redact.test.ts`、`tests/output-steering.test.ts`、`npm run bench -- --assert` |
| 本地存储、会话自愈与监控看板 | [specs/storage-sessions-dashboard.md](specs/storage-sessions-dashboard.md) | `src/storage/`、`src/web/`、`src/server/admin.ts`、`src/session*.ts`、`src/cache-ledger.ts`、`src/store.ts` | `tests/storage-ccr.test.ts`、`tests/storage-backup-repair.test.ts`、`tests/issue7156-storage-corruption.test.ts`、`tests/issue7574-storage-rollback-selfheal.test.ts`、`tests/admin-origin.test.ts`、`tests/billing-web.test.ts`、`tests/cache-ledger.test.ts`、`tests/issue2155-self-heal.test.ts` |
| 打包构建、离线压测与发布门禁 | [specs/quality-gates-bench.md](specs/quality-gates-bench.md) | `benchmarks/`、`scripts/`、`pi-subagents/`、`package.json`、`tsup.config.ts` | `npm run build`、`npm run typecheck`、`npm run bench -- --assert`、`npm --prefix pi-subagents test`、`npm run check:unused-exports`、`npm run check:test-import-graph` |
