# 阶段 3：统一项目入口对话框、同名区分、跨环境与焦点归属（A04 第 1 批）

2026-12-23 主线集成补记。隔离 Chromium 在原项目与同名 Scratch 项目间核对新建线程的服务端 projectId。下文保留独立工作树原始记录。

- 日期：2026-12-23
- 基线：`adaa0d3`（独立工作树分支 `mmq/c4adc1d7`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · `docs/t3/audit/review-ui.md#L23`（A04 项目入口）
- 范围限制：仅新增独立对话框 `src/ui/AddProjectDialog.tsx`、专属测试 `src/ui/addProjectDialog.test.ts`、`src/ui/addProjectDialog.fixture.tsx`、`src/ui/addProjectDialog.test.tsx`、修改 `src/ui/Sidebar.tsx`，以及本审计记录 `docs/t3/audit/a04-batch1.md`。未修改 `Workspace.tsx`、`RightPanel.tsx`、`src/runtime/*`、`src/contracts.ts`、`crates/*`、`schema.sql`、`verify`、`delivery-matrix.md`、`review-ui.md`、`ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/apps/web/src/components/CommandPalette.logic.ts::resolveAddProjectEntry`：依据可用环境数区分“连接环境 / 选择环境 / 选择来源”。
  - `T/apps/web/src/components/AddProjectToMachineDialog.tsx::AddProjectToMachineDialog`：跨环境目标机器选择、状态展示与失败保持输入重试交互（克隆协议与忽略文件复制在本仓尚缺服务端接口，见下方未覆盖项）。
  - `T/apps/web/src/components/chat/ThreadWorkspaceDialog.tsx::ThreadWorkspaceDialog`：在对话框内统一已有项目搜索与无项目（scratch）选项，按标题与路径过滤、无匹配空态、`initialFocus` 与错误提示。
- 本地基线（`adaa0d3`）：
  - `src/ui/Sidebar.tsx`：原内联 `AddProjectDialog` 仅支持单机路径输入、目录浏览与底部临时项目按钮，无目标环境切换、无已有项目搜索切换、切换环境时未清理上一个环境的 `browseResult`、无重复路径与同名项目区分、无幂等/显式拒绝分类重试、无打开/关闭焦点管理，且创建项目或 scratch 后若侧栏处于其他项目作用域会导致目标项目被隐藏。
  - `crates/cgear-core/src/orchestrator.rs:4552-4598`（`OrchestrationCommand::ProjectCreate`）：稳定 `ProjectId` 允许同名目录与重复标题，不共享历史。
  - `crates/cgear-core/src/event_sink.rs:229-310`：命令回执表 `command_receipts` 同时持久化 `Accepted` 与 `Rejected` 回执，按 `command_id` 幂等返回已有回执。
  - `crates/cgear-server/src/workspace_api.rs:1096-1193`（`scratch_slug`、`post_scratch_project`）：将临时项目名转为 ASCII 短横线 slug 创建 `<scratch_root>/<slug>`，若已有未归档项目指向同一规范化目录则直接复用。
  - `src/ui/ChatHeader.tsx::createProjectFromCurrentThread` / `src/runtime/registry.ts::createProjectFromThread`：已有“从已有线程创建项目”入口，本次保持不变。
  - `src/runtime/registry.ts::ensureScratchProject, browseFilesystem, dispatchCommand`：Direct-IP 既有接口与 `CommandRejectedError`、`RpcHttpError` 保持不变。

## 改动内容

### 1. 新增独立对话框 `src/ui/AddProjectDialog.tsx`

- **统一三大入口模式**（保留原有 `add-project-path`、`add-project-browse`、`add-project-use-dir`、`add-project-title`、`add-project-scratch`、`add-project-submit` 等全部既有 `testID`）：
  1. **Folder path（路径与浏览）**：支持目标环境 `Select` 切换（多环境显示 `add-project-env-select` 与连接状态点，单环境显示 `add-project-env-badge` 与 `host:port`）、服务器目录浏览（`browseGeneration` 丢弃过期响应，切换环境立即重置浏览状态与错误）、可选标题（默认取 `basenameFromPath`）。
     - **重复路径提示**：按 `normalizeWorkspacePath`（裁剪首尾空白与非根末尾斜杠，保留大小写与盘符根）匹配目标环境活跃项目；命中时展示警告条与 `Open existing` 按钮（`add-project-existing-open-dup`），点击直接打开已有项目，避免误建重复项（不强制阻止有意识的独立登记）。
     - **同名项目提示**：标题相同但路径不同时展示非阻断提示（`add-project-same-name-hint`），说明会创建独立项目并按路径区分。
  2. **Existing（已有项目）**：跨全部已配对环境聚合活跃项目，支持按项目名、路径、环境名实时筛选；活跃环境排序靠前；始终展示完整路径并在同名项目上附加区分性路径后缀与环境状态标签；支持键盘 `ArrowDown`/`ArrowUp` 切换高亮、`Enter` 直接打开。
  3. **Scratch（临时项目）**：支持可选临时工作区名称输入，按镜像服务端 `scratch_slug` 规则实时预览 `scratch/<slug>`；若目标环境已存在对应 `<parent>/scratch/<slug>` 活跃项目，显示复用提示并把按钮文案切为 `Open scratch project`；失败时保留输入并提供 `Retry`。
- **失败保留与安全重试**：
  - `shouldReusePendingAttempt`：网络断连、超时（408）、限流（429）与 5xx 视为结果未决，重试时复用同一 `(commandId, projectId)`，若服务端已落盘则经 `event_sink` 幂等返回成功；若 WS 已同步该 `projectId` 则直接打开。
  - `CommandRejectedError` 与其余 4xx 视为明确拒绝，重试时生成全新 `(commandId, projectId)`，避免 `command_receipts` 重放旧的拒绝回执。
  - 校验错误（空路径提交）、服务端错误与目录浏览错误均保留用户输入并展示 `Retry`（`add-project-retry` / `add-project-browse-retry`）。
  - `sessionGeneration` 与 `isOpen()` 守卫阻止关闭或切环境后的过期异步回调污染状态或误切选中项。
- **跨环境与键盘焦点**：
  - 目标环境非 `connected` 时在 `path`/`scratch` 页签展示离线提示（`add-project-env-offline-note`）。
  - `<Dialog>` 内主容器设置固定 `style={{ height: 520 }}`，确保所有 `<Scroll class="flex-1 min-h-0">` 满足 `dialog-flex-scroll-height`。
  - 打开或切换页签后聚焦对应主输入框（`add-project-path` / `add-project-existing-search` / `add-project-scratch-name`）；空路径提交聚焦回 `add-project-path`；提交中锁定关闭；经 `Escape`、`X` 或 `Cancel` 关闭时调用 `onRestoreFocus` 将焦点归还打开前的触发按钮。
- **导出的纯辅助函数**：`basenameFromPath`、`normalizeWorkspacePath`、`scratchSlug`、`buildSameTitleProjectMap`、`findDuplicatePathProject`、`findSameTitleProjects`、`findExistingScratchProject`、`findExistingProjectEntries`、`shouldReusePendingAttempt`。

### 2. 更新 `src/ui/Sidebar.tsx`

- 移除原内联 `basenameFromPath` 与 `AddProjectDialog`，改为引入 `./AddProjectDialog`。
- **同名项目区分**：
  - `allScopeProjects` 与 `EnvironmentSection` 调用 `buildSameTitleProjectMap`，在侧栏项目行 `ProjectSection`（同环境同名）及作用域菜单列表（跨环境统计 `sameTitleCount`、同环境附加 `pathHint`）展示短路径后缀，并写入 `accessibilityLabel`。
- **作用域与新建线程归属修复**：
  - 新增 `clearIncompatibleScope(envId, projectId)`，接入 `AddProjectDialog.onProjectSelected`、`createScratchProject` 与 `createThread`，确保新打开/创建/临时项目及新线程不会被旧的项目作用域隐藏。
  - `sidebar-scope-scratch` 与 `openAddProjectSignal` 优先使用 `effectiveScopedProject()?.environmentId ?? defaultEnvId()`。
  - `newThreadTarget()` 依次优先 `(activeEnvironmentId, activeProjectId)`（需存在于 store）、`effectiveScopedProject()`、活跃环境首个项目、任意环境首个项目；`createThread()` 派发前校验 `projectId` 仍存在于目标环境 store 中，防止创建孤儿线程。
- **触发按钮焦点归还**：使用 `ViewRef` 记录 `sidebar-add-project`、`sidebar-project-scope`、`toggle-add-project`/`add-project-<envId>` 与 `empty-add-project`，传给 `AddProjectDialog.onRestoreFocus`。

### 3. 新增专属测试

- `src/ui/addProjectDialog.test.ts`（6 项纯逻辑测试）：覆盖路径归一化与 basename、Windows/Unix/根目录、`scratchSlug` 与服务端镜像、同名项目路径后缀区分（含深层同后缀与同路径 `#id` 回退及忽略已归档项目）、重复路径/同名/临时项目复用检测、跨环境聚合排序与过滤、以及 `shouldReusePendingAttempt` 对明确拒绝与未决故障的分类。
- `src/ui/addProjectDialog.fixture.tsx` + `src/ui/addProjectDialog.test.tsx`（4 项 NSH 交互测试，使用真实 `<Sidebar>` + 双隔离模拟 Direct-IP 环境 `env-alpha`/`env-beta`，零线上服务或 DB）：
  1. 统一已有项目页签、同名区分展示、跨环境 `Enter` 打开并清掉不兼容作用域、目录浏览期间实时经 `Select` 切换目标环境立即清空旧环境列表并重查新环境、关闭重开会话重置。
  2. 重复路径警告 + `Open existing`（0 次 `projectCreate`）、同名异路径提示、HTTP 503 失败保留输入并复用同一 `(commandId, projectId)` 重试、明确 `rejected` 回执重试生成全新 `(commandId, projectId)`。
  3. 临时项目页签 slug 预览（`scratch/quick-notes`）、HTTP 500 失败保留输入重试成功并清除旧作用域、同步后检测已有 scratch 显示复用提示与 `Open scratch project`。
  4. 空路径 `Enter` 校验、`Escape` 关闭后焦点准确回到 `sidebar-add-project`（直接按 `Enter` 可重开）、`sidebar-new-thread` 归属同名项目中选中的 `proj-a2`、`Tab` 键盘导航显现并触发 `proj-a1` 的 `worktree` 新建线程、切到 Beta 作用域后 `sidebar-new-thread` 归属 `(env-beta, proj-b1)`、目标环境离线提示。

## 验证命令与结果

- 初次运行中发现并修复：
  - `AddProjectDialog.tsx` 误传 `new CommandRejectedError(receipt)`（签名为 `(rpcError, receipt)`）；改为 `new CommandRejectedError(null, receipt)`。
  - `Sidebar.tsx` 误引未导出的 `ButtonRef`；改为仓库既有的 `ViewRef`。
  - `addProjectDialog.test.ts` 中 `RpcHttpError` 构造函数缺少第 2 个 `message` 参数；已补齐。
  - `addProjectDialog.test.tsx` 初版误用 `app.stop()`（NSH 测试句柄方法为 `app.dispose()`）、在 Alpha 为活跃环境时误点 `add-project-env-alpha`（活跃环境按钮 `testID` 为 `toggle-add-project`）、对 `Input` 调用 `app.press()`，以及未先用 `Tab` 聚焦 `project-proj-a1` 触发 `onFocusIn` 导致点击落到折叠按钮；均已修正并补充了打开状态经 `Select` 实时切换目标环境的断言。
- 最终通过结果：
  - `nsh check`：`✓ No type errors in src`
  - `nsh test src/ui/addProjectDialog.test.ts`：`✓ 6 tests: 6 passed, 0 failed (40ms)`
  - `nsh test src/ui/addProjectDialog.test.tsx`：`✓ 4 tests: 4 passed, 0 failed (5.3s)`
  - `nsh test src/ui/ui.test.tsx`：`✓ 1 test: 1 passed, 0 failed (490ms)`
  - `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`
- 未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包与真实 Chromium / 真实 `cgear-server` E2E；未接触线上服务或数据库。

## 未覆盖项与剩余依赖

1. **跨机器克隆到另一台环境（`AddProjectToMachineDialog`，跨组依赖）**：上游支持克隆 URL、SSH/HTTPS 协议切换、目标路径与忽略文件勾选/搜索及草稿迁移；本地 `cgear-workspace`/`cgear-server` 已有 `list_ignored_files` / `GET /api/threads/:id/files/ignored`，但尚缺跨机克隆执行接口、`ProjectShell` 远端仓库身份字段（`repositoryIdentity`）与草稿迁移协议，需协调者统一规划契约与服务端接口。
2. **移动线程工作区（`ThreadWorkspaceDialog`，跨组依赖）**：上游支持“Move thread to project / Continue without project”（保留会话、不移动文件）；本地尚缺服务端 `moveThreadWorkspace` 命令契约与 `ChatHeader`/缺失工作区警示条接线。
3. **显式 `isScratch` 契约字段（跨组依赖）**：当前 `ProjectShell` 无 `isScratch` 字段，本批按 `scratchSlug` + `<parent>/scratch/<slug>` 路径启发式匹配服务端 `post_scratch_project` 复用行为；若用户把自定义项目建在名为 `scratch/<slug>` 的目录下会被视为可复用临时项目。如需严格区分需协调者在契约/schema 中增加字段。
4. **未改动的入口与共享文档**：`CommandPalette.tsx`、`Workspace.tsx`、`SettingsDialog.tsx` 未接线直达 `"existing"` / `"scratch"` 初始页签；`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`docs/t3/audit/ROADMAP.md` 与 `docs/t3/coverage.md` 由协调者统一维护。
5. **真实浏览器与服务端验收**：本批仅在 NSH 无头测试 + 模拟 Direct-IP 网络下验证；跨重启持久化、真实 `fs/browse` 权限错误、`Select` 下拉键盘选择、触摸/读屏体验及并发 WS 同步下的重连去重，待集成阶段以隔离 `cgear-server` + Chromium 复核。
