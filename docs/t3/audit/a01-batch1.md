# 阶段 3：侧栏项目分组、排序持久化与同名隔离（A01 第 1 批）

2026-12-23 阶段 3 A01 侧栏组织主线集成。NSH 259 项、隔离 Chromium 审批与工作台 27 步通过。390px 下验证手动排序高亮与 aria-selected、Esc 只关闭菜单、上移项目后恢复桌面宽度并刷新保留顺序。保留 A06 前进末尾回焦。证据目录为 `2026-12-23T13-45-28-315Z-47baf2d7-e6e1-4469-947d-5c0d93382007`。真实读屏、原生窗口、仓库身份分组和行布局编辑仍待验证或实现。

- 日期：2026-12-23
- 基线：`51d62ed`（独立工作树分支 `mmq/405715fe`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · `docs/t3/audit/review-ui.md#L20`（A01 侧栏组织）
- 范围限制：仅新增独立分组/排序模块 `src/ui/sidebarOrganization.ts` 与专属测试 `src/ui/sidebarOrganization.test.ts`、`src/ui/sidebarOrganization.fixture.tsx`、`src/ui/sidebarOrganization.test.tsx`，修改 `src/ui/Sidebar.tsx`，以及本审计记录 `docs/t3/audit/a01-batch1.md`。未修改 `src/contracts.ts`、`schema.sql`、`crates/*`、`src/runtime/*`、`src/ui/Workspace.tsx`、`src/ui/RightPanel.tsx`、`src/ui/SettingsDialog.tsx`、`src/ui/AddProjectDialog.tsx`、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`docs/t3/audit/ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/apps/web/src/sidebarProjectGrouping.ts`：`PROJECT_GROUPING_MODE_LABELS`、`withProjectGroupingOverride`、`buildSidebarProjectSnapshots`。
  - `T/packages/client-runtime/src/state/projectGrouping.ts`：`resolveProjectGroupingMode`、`derivePhysicalProjectKey`、`buildProjectGroups`。
  - `T/packages/contracts/src/settings.ts`：`SidebarProjectGroupingMode = "repository" | "repository_path" | "separate"`、`SidebarProjectSortOrder = "updated_at" | "created_at" | "manual"`（默认 `"updated_at"`）。
  - `T/apps/web/src/hooks/useSidebarProjectGroups.ts`：`projectSortRanksAtomFamily`（按活跃非归档线程时间戳排序，回退至项目时间戳）与 `sortLogicalProjectsByRanks`。
  - `T/apps/web/src/uiStateStore.ts`：`reorderProjects`（重排可见项时保留离线或被隐藏项目的已保存槽位）。
- 本地基线（`51d62ed`）：
  - `src/ui/Sidebar.tsx` 原仅按环境固定顺序渲染 `store.projects()`，无项目分组模式、无项目排序/手动重排与持久化、跨环境同名项目在作用域菜单与提示中仅按单环境计算 `buildSameTitleProjectMap`，且通知追踪键使用 `${environmentId}:${thread.id}`。
  - `src/contracts.ts::ProjectShell` 当前不含 `repositoryIdentity`、`isScratch`、`pinned` 或 `icon` 字段；`ThreadShell` 不含 `pinOrderKey` / `activeOrderKey` 字段。

## 改动内容

### 1. 新增独立模块 `src/ui/sidebarOrganization.ts`

- **防碰撞键与同名隔离**：
  - `projectIdentityKey(envId, projectId)` 与 `threadIdentityKey(envId, threadId)` 改用 `JSON.stringify([envId, id])` 元组编码，避免 `:` 分隔符注入、同名项目及同路径重复登记时的键碰撞。
  - `safeDomToken` 为组合分组键与多检出成员生成稳定的 `testID` 安全标识。
  - `buildCrossGroupSameTitleHints` 在跨环境/跨组范围内区分同名标题：先用尾部路径段（2 段起逐层加长）消歧；若路径仍相同则区分环境名（跨环境）或最短唯一 `project.id` 前缀（同环境，如 `proj-a1` vs `proj-a2`）。
- **分组与逐检出覆盖**：
  - 支持 `SidebarProjectGroupingMode` 三档类型（`separate` / `repository_path` / `repository`）与 `withProjectGroupingOverride(overrides, projectKey, selection | "inherit")`。
  - `separate`（默认）：保持按环境独立分组，兼容 A04/A09 既有 `environment-*`、`project-*` 与 `Tab` 序列。
  - `repository_path`：复用 `AddProjectDialog.tsx::normalizeWorkspacePath` 将跨环境相同规范化工作区路径聚合成逻辑项目组；**绝不**按标题合并异路径同名项目；支持单检出覆盖为 `separate` 拆出独立行。
  - `repository`：预留可选 `repositoryIdentityByProjectKey` 输入；当前契约缺 `ProjectShell.repositoryIdentity` 时安全回退为物理隔离，不按标题误合并。
- **排序、手动重排与持久化**：
  - `SIDEBAR_ORGANIZATION_STORAGE_KEY = "cgear.ui.sidebar.organization"`，提供 `sanitizeSidebarOrganizationPreferences`、`loadSidebarOrganizationPreferences`、`saveSidebarOrganizationPreferences`（支持注入 `WebStorageLike`，对损坏 JSON、非法枚举值、重复项及抛错存储安全降级）。
  - `updated_at` / `created_at`：按活跃（非归档、非子代理）线程最大时间戳降序排名，无活跃线程时回退至项目时间戳；同分时 `sortSidebarProjectEntries` 保持标题一致且保留原有登记顺序（保护 A04 同名并列顺序）。
  - `manual`：`reorderManualProjectOrder` / `moveProjectInOrder` 镜像上游 `uiStateStore.ts::reorderProjects`，重排可见项或分组时保留离线/隐藏项目的既有槽位；`ensureManualOrderSeeded` 在首次切入 `manual` 时从当前可见顺序播种，避免列表跳动。
- **线程树与跨环境隔离**：
  - 将原 `Sidebar.tsx` 的 `isPinnedThread`、`matchesThreadFilter`、`compareSidebarThreads`、`buildSidebarThreadRows` 迁入本模块。
  - 新增 `buildGroupedThreadRows`：按 `(environmentId, projectId)` 独立构建父子委派树后再合并排序并附 `threadKey` 与 `environmentName`，防止跨环境同 `threadId` 发生串挂或键碰撞。

### 2. 更新 `src/ui/Sidebar.tsx`

- 新增可选 `organizationStorage?: WebStorageLike` prop（默认使用 `localStorage`，向后兼容所有既有调用方）。
- 在 `sidebar-project-scope` 弹出菜单（`style={{ maxWidth: 268 }}` 以适配 A09 `280px` 移动抽屉）内新增：
  - **Project grouping**：`By env`（`sidebar-grouping-separate`）、`By path`（`sidebar-grouping-repository_path`）。
  - **Project order**：`Recent`（`sidebar-project-sort-updated_at`）、`Created`（`sidebar-project-sort-created_at`）、`Manual`（`sidebar-project-sort-manual`）以及仅在手动模式下出现的 `Reset`（`sidebar-project-order-reset`）。
  - 所有分组与排序控件均位于默认关闭的 `<Popover>` 内，不改变默认态主工具栏及项目行 `Tab` 序列。
- 顶部激活筛选条在启用 `repository_path` 分组或 `manual` 排序时显示可点击清除胶囊（`sidebar-grouping-clear` / `sidebar-sort-manual-badge`）；`sidebar-scope-clear` 在同名项目时同时显示区分性路径/环境后缀。
- `EnvironmentSection`（`separate` 模式）与新增 `GroupedProjectSection`（`repository_path` 模式）均通过 `Accessor` 传递 `orgPrefs`、`searchQuery`、`threadFilter`、`threadsByEnv`、`collapsed`、`canMoveUp`/`canMoveDown`，确保 NSH keyed `<Each>` 子树响应分组、排序、重排与折叠状态更新。
- 仅在 `projectSortOrder === "manual"` 时于项目行/分组头右侧内联显示可点击/可聚焦的 `↑`/`↓` 重排按钮（`project-move-up-${id}` / `project-move-down-${id}` 及 `project-group-move-up-${domId}` / `project-group-move-down-${domId}`），同时适配触屏、鼠标与键盘，且将悬停快捷按钮 `right` 偏移调整为 `84px` 避免遮挡。
- 项目与分组右键菜单新增 `Move project up` / `Move project down` 及 `Always group by path` / `Keep ... separate` / `Use default grouping`。
- `previousThreadStatuses` 改用 `threadIdentityKey` 防碰撞键；保留全部既有 `testID`（`sidebar-nav-back`、`sidebar-nav-forward`、`sidebar-add-project`、`sidebar-collapse`、`sidebar-search`、`sidebar-project-scope`、`sidebar-scope-project-${id}`、`sidebar-scope-filter-${id}`、`sidebar-new-thread`、`environment-${id}`、`toggle-add-project`、`add-project-${id}`、`project-${id}`、`project-collapse-${id}`、`new-thread-${id}`、`new-worktree-thread-${id}`、`thread-${id}` 等）。

### 3. 新增专属测试

- `src/ui/sidebarOrganization.test.ts`（6 项）：键防碰撞、偏好持久化/损坏清洗/抛错降级、`repository_path` 跨环境聚合与异路径同名隔离、逐检出覆盖与 `repository` 无 ID 安全回退、同环境同路径同前缀 ID 消歧、`updated_at`/`created_at`/`manual` 排序与离线槽位保留、跨环境同 `threadId` 父子树隔离。
- `src/ui/sidebarOrganization.fixture.tsx` + `src/ui/sidebarOrganization.test.tsx`（2 项）：真实 `<Sidebar>` + 双隔离模拟环境（`env-alpha` / `env-beta`，注入内存 `organizationStorage`），覆盖：
  1. `separate` ↔ `repository_path` 切换、跨环境同路径合并计数与成员展示、异路径同名隔离、跨环境同 `threadId` 点击精准路由到 `(env-beta, proj-b-work, shared-thr)`、分组折叠与模式重挂载持久化、逐检出 `separate` 覆盖拆分。
  2. 默认 `updated_at` 排序、切至 `manual` 后点击内联下移重排并即时生效、重挂载恢复手动顺序、切至 `created_at` 按线程/项目创建时间重排并写入存储。

## 调试中捕获并修复的问题

1. `computed()` 在 NSH 立即求值：`visibleProjectGroups` 初稿声明于 `effectiveScopedProject` 之前导致运行时抛出 `not initialized`，已调整声明顺序。
2. `buildCrossGroupSameTitleHints` 中 `sameEnvCollision` 初稿仅比较 `environmentId` 未同时比较 `normalizedPath`，导致同环境存在异路径同名项目时误用 `#id` 而非环境名区分同路径拆分项；已修正为同时比较路径与环境 ID，并补充最长唯一 ID 前缀消歧。
3. NSH keyed `<Each>` 子组件不会自动重传普通值 prop：将 `EnvironmentSection` / `ProjectSection` / `GroupedProjectSection` 的 `orgPrefs`、`searchQuery`、`threadFilter`、`threadsByEnv` 等改为 `Accessor` 传入。
4. `sortSidebarProjectEntries` 同分并列时初稿按 `normalizedPath` 排序导致 A04 `proj-a1`（`work/app`）与 `proj-a2`（`personal/app`）倒序；改为同分时优先保留原始登记顺序，保护既有 A04 `Tab` 路径与用例通过。
5. `UiIconButton size="xs"` 实际宽度 `24px`，已将 `manual` 模式下悬停快捷操作栏偏移从 `56px` 修正为 `84px` 防止重叠。

## 验证命令与结果

均在独立工作树与隔离内存/假网络下运行，未接触线上服务、数据库或真实 CLI：

| 命令 | 结果 |
| --- | --- |
| `node scripts/check-repo.mjs` | 通过（5 项结构检查，0 违规） |
| `nsh check` | 通过（`No type errors in src`） |
| `nsh test src/ui/sidebarOrganization.test.ts` | 通过（6/6，45ms） |
| `nsh test src/ui/sidebarOrganization.test.tsx` | 通过（2/2，386ms） |
| `nsh test src/ui/addProjectDialog.test.ts`（A04） | 通过（6/6，41ms） |
| `nsh test src/ui/addProjectDialog.test.tsx`（A04） | 通过（4/4，5.2s） |
| `nsh test src/ui/workspaceLayout.test.ts`（A09） | 通过（6/6，10ms） |
| `nsh test src/ui/workspaceLayout.test.tsx`（A09） | 通过（3/3，769ms） |
| `nsh test src/ui/ui.test.tsx` | 通过（1/1，499ms） |

## 未覆盖项与剩余依赖

1. **按仓库身份聚合（`repository` 模式，跨组契约依赖）**：`src/contracts.ts::ProjectShell` 尚缺 `repositoryIdentity` 字段与服务端提取逻辑；UI 弹窗当前仅开放可真实工作的 `separate` 与 `repository_path` 两档，待协调者扩展契约/schema 后即可直接向 `buildSidebarProjectGroups` 传入 `repositoryIdentityByProjectKey` 启用。
2. **侧栏行布局编辑器（`SidebarRowLayoutEditor`）**：上游 Top/Middle/Bottom/Hidden 槽位编辑器、spacer、行高、实时预览及 `SettingsDialog` 接线未纳入本批（涉及 `SettingsDialog.tsx` 与设置契约，留待后续批次）。
3. **线程拖拽跨项目/分区重排与插入指示**：本批完成了项目级排序持久化与可访问内联/右键重排；线程级 `pinOrderKey` / `activeOrderKey` 需协调者评估是否扩展 `ThreadShell` 与持久化 schema，指针拖拽与自动滚动待后续批次评估 NSH 能力。
4. **未实测环境**：本批未修改 Rust 代码（未跑 `cargo test`），未做 Web 打包与真实 Chromium / 隔离 `cgear-server` E2E（包括 390px 抽屉内 Popover 弹出定位、右键菜单实机点击、真实 `localStorage` 跨页面刷新及 Linux 原生窗口渲染）；共享文档（`delivery-matrix.md`、`review-ui.md`、`ROADMAP.md`、`coverage.md`）留由协调者统一更新。
