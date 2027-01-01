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
3. **配置热重载与代码重启分流**　监听地址不变时，修改 `bili-antigravity.json` 优先用 `.\launch-antigravity.ps1 -ProxyOnly -ReloadConfig` 或向当前地址 `POST /__bili/config/reload` 热重载。返回 `configRestartRequired: true` 或重建 `dist/index.js` 后，用 `.\launch-antigravity.ps1 -ProxyOnly -RestartProxy` 等待 `/__bili/status` 的 `inFlight == 0` 再切换，超时取消，`-ForceRestart` 会跳过等待。改 `host` 或 `port` 前先在原地址确认空闲、退出桌面端并优雅停机，确认旧代理退出后再改配置并重新启动。临时指定 `-Port` 时使用实际端口访问面板。
4. **校验以门禁为准**　仓库显式预设以 `bili-antigravity.json` 为准，未配置项及环境变量的优先级以解析代码和行为契约单测为准。交付前优先运行 `npm run check:fast`（`scripts/check-fast.mjs` 覆盖双配置 `typecheck`、全量静态门禁、`kernel test`、红线与续传契约、代理侧 `pbt-*.test.ts` 和 `bench -- --assert`）。日常专项回归用 `npm run test:antigravity`（`scripts/test-antigravity.mjs`）。改及代理、配置或启停逻辑时，先 `npm run build` 再 `npm run verify:e2e`。`scripts/verify-e2e.mjs` 默认检查 `dist/index.js` 和 `dist/antigravity-post-tool.js` 两个产物的新鲜度，验证 Hook 并在沙箱端口冒烟，绝不触碰 8787 实机进程。
5. **面板行为回归**　修改 `src/web/` 中的加载、保存、分页或操作反馈时，可在上述定向单测命令后传入 `tests/web-dashboard-flows.test.ts tests/web-config-drafts.test.ts tests/web-action-feedback.test.ts tests/web-usability-styles.test.ts`。浏览器验收写入、清理或故障恢复时，用独立回环端口、临时 `BILI_CONFIG_FILE` 和 `BILI_SESSIONS_DIR`，同步隔离进程内的 `XDG_*` 目录。
6. **面板视觉回归**　主题与尺寸集中在 `src/web/style-tokens.ts`，通用布局在 `styles.ts`，详情与图表在 `style-detail.ts`。调整后跑 `tests/web-usability-styles.test.ts`，并在隔离预览中核对宽屏、窄窗和触屏的深浅色、强制颜色及键盘焦点。保留桌面滚动条检查加载前后是否跳动，嵌入页显式主题优先于系统偏好。
7. **面板动效回归**　时长在 `src/web/motion.ts` 统一定义。改动交互后定向跑 `tests/web-motion.test.ts tests/web-trajectory-brush.test.ts tests/web-action-feedback.test.ts tests/web-wave48-headroom-grouping.test.ts`，并在隔离预览中复测慢请求、乱序返回、框选中按 Esc、轮询后焦点与过渡中开启减动。清理不可依赖动画结束事件。
