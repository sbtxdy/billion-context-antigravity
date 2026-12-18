# billion-context-antigravity 工程约束

## 不可违反红线
1. **仅本机回环**：默认 `host` 必须为 `127.0.0.1`（禁暴露 `0.0.0.0`）；`/__bili/*` 保留防 DNS-rebinding、Host、跨端口 `Origin` 与浏览器 `Content-Type` 防护（契约见 `tests/admin-origin.test.ts`）。
2. **零全局污染**：仅通过进程级 `CLOUD_CODE_URL` 启动 Antigravity，禁改 Windows 注册表、系统/用户环境变量或原版安装目录（契约见 `tests/launcher-and-config-contract.test.ts`）。
3. **零明文泄露**：不得削弱 `src/secret-redact.ts` 与 `src/web/diagnostics.ts` 脱敏边界，密钥、Bearer JWT、私网地址与本机用户名路径禁入日志、摘要或诊断导出。
4. **优雅停机与数据安全**：停机/重启须优先调用 `/__bili/shutdown` 优雅排空（`stop-bili-proxy.ps1`，默认 25s）并等 SQLite 锁释放，禁无保护强杀或破坏性清空会话库；启动打开 `index.db` 遵守只读原则。
5. **单线架构收口**：固定 Google `v1internal`（Gemini 4 / Vertex Claude）与 Node >= 22.13 原生 `node:sqlite`，禁恢复已下线协议、多数据库驱动、Prompt Pack 远端安装器或自动更新（静态边界见 `scripts/check-repo-hygiene.mjs`；内部单向分层与设计理由见 `scripts/check-cycles.mjs`，改前可用 `npm run check:cycles -- --contract <路径>` 查文件契约）。

## 本仓操作坑点
1. **测试互斥锁**：`npm test` 与 `npm run test:antigravity` 共用同一把单机互斥锁（`scripts/test-suite-lock.mjs`），禁互相并发；定向单测须在 `billion-context-patched/` 运行：`node --import ./tests/preload-storage-baseline.mjs --import ./tests/preload-test-env.mjs --import tsx --test <路径>`（或通过 `npm run test:antigravity -- <路径>` 指定单文件）。
2. **内核前置构建**：修改 `kernel/src/` 后，直跑主包定向 `node --test` 前须先执行 `npm --prefix kernel run build`（`npm run typecheck` 与 `npm run build` 会自动先编内核）。
3. **配置热重载与代码重启分流**：仅修改 `bili-antigravity.json` 时优先零中断热重载（`launch-antigravity.ps1` `-ProxyOnly -ReloadConfig` 或 `POST http://127.0.0.1:8787/__bili/config/reload`）；仅在返回 `configRestartRequired: true` 或重建 `dist/index.js` 后才执行 `.\launch-antigravity.ps1 -ProxyOnly -RestartProxy`（默认先等 `/__bili/status` `inFlight == 0` 再切，超时自动取消以保护在途会话，加 `-ForceRestart` 可跳过等待）。
4. **校验以门禁为准**：具体阈值以 `bili-antigravity.json` 为唯一真源，行为契约写入单测（不抄写实现细节进文档）；交付前优先运行快速总门禁 `npm run check:fast`（`scripts/check-fast.mjs`：双配置 `typecheck`、全量静态门禁、`kernel test`、红线契约、代理侧 `pbt-*.test.ts` 与 `bench -- --assert`），日常专项回归运行 `npm run test:antigravity`（`scripts/test-antigravity.mjs`），改及代理/配置/启停逻辑时先 `npm run build` 再跑 `npm run verify:e2e`（`scripts/verify-e2e.mjs`：强制校验 `dist/index.js` 新鲜度并在沙箱端口冒烟，绝不触碰 8787 实机进程）。
