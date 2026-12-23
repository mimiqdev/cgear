# 阶段 3：项目资料编辑、校验、切环境防串写与失败恢复（A05 第 1 批）

2026-12-23 主线集成补记。已移除资料页的开发接口说明。隔离 Chromium 验证同名项目中仅选中的临时项目被重命名，核对服务端项目列表和页面重载后的标题。未重启服务。以下保留独立工作树记录。

- 日期：2026-12-23
- 基线：`51d62ed`（`51d62edd9cb7920c260c2778d7460e72def336a6`，独立工作树分支 `mmq/43713cb0`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · `docs/t3/audit/review-ui.md#L24`（A05 项目资料）
- 范围限制：仅新增 `src/ui/ProjectProfilePanel.tsx`、专属测试 `src/ui/projectProfilePanel.test.ts`、`src/ui/projectProfilePanel.fixture.tsx`、`src/ui/projectProfilePanel.test.tsx`、修改 `src/ui/SettingsDialog.tsx` 以及本记录 `docs/t3/audit/a05-batch1.md`。未修改 `src/contracts.ts`、`src/runtime/*`、`src/ui/Sidebar.tsx`、`src/ui/Workspace.tsx`、`crates/*`、`schema.sql`、`delivery-matrix.md`、`review-ui.md`、`ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）：
  - `apps/web/src/components/settings/ProjectsSettings.tsx`：区分“选择项目”空态、“项目不再可用”视图与已选项目详情视图。
  - `apps/web/src/components/settings/ProjectSettingsPanel.tsx`：项目名称编辑（空标题校验与恢复、`Enter` 提交、`Escape` 脏草稿撤销不关弹窗）、默认值重置按钮与删除确认保护。
  - `apps/web/src/components/settings/ProjectSettingsPanel.logic.ts` / `ProjectSettingsPanel.logic.test.ts`：完整 `(environmentId, id)` 项目身份隔离与分组作用域逻辑。
  - `apps/web/src/components/settings/ProjectSettingsPanel.browser.test.tsx`：按环境隔离项目操作与失败反馈的测试 seam。
- 本地基线（`51d62ed`）：
  - `src/contracts.ts:746-754, 1015-1022`、`crates/cgear-contracts/src/orchestration.rs:560`、`crates/cgear-core/src/orchestrator.rs:4601`、`crates/cgear-core/src/persistence/schema.sql:10-21`：`ProjectShell` 与 `projects` 表仅包含 `id`、`title`、`workspaceRoot`、`defaultModelSelection`、`createdAt`、`updatedAt`、`archivedAt`；`OrchestrationCommand::ProjectUpdate` 仅支持修改 `title`、`defaultModelSelection` 与 `clearDefaultModel`。本批不伪造本地持久化字段，只接入现有服务端 API。
  - `src/ui/SettingsDialog.tsx`：原内联 Projects 分区存在以下缺陷：
    1. 异步完成回调未绑定 `(sessionGen, envId, projectId)`，切环境或重开弹窗后慢响应会串写新环境的成功/错误横幅、`Saved` 胶囊或繁忙状态。
    2. `lastSyncedProjectKey` 不含 `environmentId` 与 `updatedAt`，多环境存在相同 `id`+`title`+`workspaceRoot` 项目时会发生草稿/同步键碰撞。
    3. `deleteSelectedProject` 在 `await` 之前计算 `remaining`，且完成后无条件调用 `selectEnvironmentProjectThread(envId, ...)` 和 `scopedProjectId.set(null)`，可能劫持切换后的环境与项目选择。
    4. 标题输入框未接 `onSubmit`（`Enter` 无效），未处理脏草稿 `Escape` 撤销，无控制字符/长度校验、无 `Revert` 按钮与内联 `role="alert"` 错误提示。
    5. `copyProjectPath` 在剪贴板 API 不可用时静默返回成功文案。
    6. `initialProjectId` 指向已删除或他环境项目时静默回退到“选择项目”列表，无明确不可用提示。

## 改动内容

### 1. 新增专属组件 `src/ui/ProjectProfilePanel.tsx`

- **真实可编辑字段（复用既有 API）**：
  - 项目列表（保留 `settings-projects-add`、`settings-project-item-<id>`）：新增按名称/路径/ID 搜索过滤（`settings-project-search`）、活跃项目优先排序、复用 `AddProjectDialog.buildSameTitleProjectMap` 区分同环境同名项目路径后缀，并显示 `Archived` 徽章。紧缩空态留白，使项目行在弹窗视口内直接可见。
  - 缺失项目态：当 `scopedProjectId` 无法在当前环境找到时显示 `settings-project-unavailable` 与 `Show all projects`（`settings-project-back-all`）。
  - 标题编辑（`settings-project-title`、`settings-project-save-title`）：`validateProjectTitle` 校验非空、无控制字符、最大 120 字符并裁剪首尾空白；内联 `role="alert"` 错误（`settings-project-title-error`）；`Enter` 校验并提交；脏草稿显示 `Revert`（`settings-project-title-revert`）与字数提示；`Escape` 撤销草稿且不关闭 `SettingsDialog`；检测同环境同名兄弟项目并提示（`settings-project-same-name-hint`）。
  - 只读标识与路径复制：展示 `workspaceRoot`（`settings-project-path`）与 `id`（`settings-project-id`）及各自 `Copy` 按钮；`copyProjectText` 诚实检测剪贴板可用性与拒绝错误，不再伪报复制成功。
  - 默认模型（`settings-project-default-model`）：支持修改、快捷 `Reset` 恢复服务端默认（`settings-project-default-model-reset`）；当已保存模型不在当前环境服务商目录中时保留显示并展示警告说明（`settings-project-model-unlisted-note`）。
  - 元数据与能力边界说明：只读展示 `Status`、`Threads`、`Created`、`Updated`（归档项含 `Archived`）；`settings-project-profile-notice` 如实说明图标/favicon、置顶/归档变更、路径移动与项目级默认策略需等待服务端 API 支持。
  - 危险区删除（`settings-project-delete`、`settings-project-delete-cancel`、`settings-project-delete-confirm`）：二次确认、支持取消、失败保留当前视图与重试。
- **切环境防串写、失败重试与重开**：
  - `projectScopeKey` 与 `projectSyncSignature` 同时编码 `environmentId`、`project.id`、`title`、`workspaceRoot`、`updatedAt`，隔离多环境同 ID 同名项目。
  - `busyTitleKeys`、`busyModelKeys`、`busyDeleteKeys` 按 `(envId, projectId)` 作用域存储，慢请求不锁死另一环境的编辑。
  - 所有异步命令捕获 `{ sessionGen, envId, projectId }`，仅在 `isSameProfileScope` 为真时回写提示、`Saved` 胶囊或关闭确认态；`deleteProject` 仅在 `shouldUpdateActiveSelectionAfterDelete` 匹配当前活动 `(envId, projectId)` 时才从目标环境最新 `projects()` 列表重算剩余项目并切换选中态。
  - 失败反馈与幂等重试：复用 `AddProjectDialog.shouldReusePendingAttempt`（`resolveRetryCommandId`），对网络/408/429/5xx 等未决错误保留输入并复用同一 `commandId` 重试，对 `CommandRejectedError` 与其余 4xx 生成全新 `commandId` 避免重放旧拒绝回执。
  - 重开重置：监听 `open`、`openGeneration` 与 `environmentId` 变化，递增 `sessionGen` 并清空草稿、瞬态错误/成功横幅、搜索词、重试记录与删除确认态；权威 `projectUpserted` 到达时若用户无未保存编辑或标题已与草稿裁剪结果一致则自动对齐，否则保留用户输入。
- **导出纯函数**：`projectScopeKey`、`projectSyncSignature`、`validateProjectTitle`、`isProjectModelListed`、`filterProjectList`、`resolveRetryCommandId`、`shouldUpdateActiveSelectionAfterDelete`、`isSameProfileScope`、`formatProjectTimestamp`、`copyProjectText`。

### 2. 更新 `src/ui/SettingsDialog.tsx`

- 移除内联 Projects 分区状态、处理函数、`copyTextToClipboard` 及不再使用的 `logic.ts` 导入（`decodeModelValue`、`dispatchChecked`、`encodeModelValue`、`modelLabelForSelection`、`modelSelectItems`）。
- 接入 `ProjectProfilePanel`，传入 `dialogOpenGeneration`、`onFlashSavedPill`（按当前打开状态与 `activeEnvironmentId() === envId` 二次守卫），以及 `onDirtyEscapeGuardChange` / `registerEscapeRevert` 以在编辑脏标题时通过 `closeOnEscape` 与 `onCancel` 保护 `Escape` 优先撤销草稿而不关闭对话框。
- 保留 `settings-scope-environment`、`settings-scope-project`、`settings-breadcrumb-projects`、`settings-breadcrumb-project`、`settings-saved-pill`、`settings-tab-projects` 全部既有行为与 `testID`。

### 3. 新增专属测试

- `src/ui/projectProfilePanel.test.ts`（9 项纯逻辑单测）：标题校验（空/空白/控制字符/120 与 121 长度/裁剪）、跨环境同 ID 同名作用域键与同步签名隔离、过期异步回调守卫、删除后活动选中更新守卫、列表排序与多词过滤、重试 `commandId` 幂等复用/新发分类、剪贴板不可用/拒绝/成功返回。
- `src/ui/projectProfilePanel.fixture.tsx` + `src/ui/projectProfilePanel.test.tsx`（4 项 NSH 无头交互测试，双隔离模拟环境 `env-alpha`/`env-beta`，含共享 ID `shared-proj`、同名项目 `alpha-dup`、归档项目 `alpha-arch`、未列出模型项目 `alpha-unlisted`）：
  1. 列表搜索、同名路径后缀区分、`Archived` 徽章、空标题内联告警阻止提交、`Escape` 撤销草稿且不关弹窗、`Enter` 裁剪提交与重开 WS 回显对齐。
  2. 未列出默认模型保留提示、剪贴板不可用诚实报错、剪贴板可用复制路径与 ID、重置为服务端默认与选择新默认模型（单服务商 `Pi fast`）。
  3. 慢保存失败与慢删除期间经 `settings-scope-environment` 切换至含同 ID 项目的 Beta，验证 Beta 不受锁死且 Alpha 迟到结果不串写错误/成功/`Saved` 胶囊、不劫持 Beta 选中态。
  4. 缺失 `initialProjectId` 显示不可用态并可返回全部项目；HTTP 503 失败保留草稿并复用 `commandId` 重试；明确 `rejected` 回执重试生成新 `commandId`；关闭重开清空放弃草稿与瞬态提示；删除取消不派发、HTTP 500 失败复用 `commandId` 重试成功并更新 Alpha 选中态。

## 验证命令与结果

过程中发现并修复的问题：
1. NSH 0.10.1 `KeyEvent` 无 `preventDefault`/`stopPropagation` 方法：改用 `SettingsDialog` 的 `closeOnEscape` + `onCancel` 与 `ProjectProfilePanel` 焦点/脏态守卫协同处理 `Escape` 撤销草稿。
2. 首次交互测试暴露 4 处夹具/布局问题：① 空态留白偏高导致 `shared-proj` 折行到视口下方（已紧缩留白使项目行立即可见）；② 模态 `<Dialog>` 遮罩阻挡点击背景夹具按钮（已改为通过真实 `settings-close`/`settings-scope-environment` 操作与夹具内可控延迟模拟）；③ NSH `app.type` 为追加语义（已先 `app.clear`）；④ 单服务商环境下模型标签无 ` · Pi` 后缀（断言改为 `Pi fast`）。

最终通过结果：
- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/projectProfilePanel.test.ts`：`✓ 9 tests: 9 passed, 0 failed (42ms)`
- `nsh test src/ui/projectProfilePanel.test.tsx`：`✓ 4 tests: 4 passed, 0 failed (2.0s)`
- `nsh test src/ui/ui.test.tsx`：`✓ 1 test: 1 passed, 0 failed (490ms)`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包与真实隔离 `cgear-server` + Chromium E2E；未接触线上服务或数据库。

## 未覆盖项与剩余依赖

需协调者统一处理共享契约、`schema.sql`、服务端 API 与跨组接线：
1. **项目外观字段**：`projectIcon`（Lucide/monogram/emoji）、颜色、`faviconPath` 搜索/外部选取与侧栏/标题头像同步，依赖 `ProjectShell`、`schema.sql`、`ProjectUpdate` 与文件选取 API 扩展。
2. **项目置顶与归档变更**：当前 `ProjectShell.archivedAt` 仅只读展示，缺 `pinned` 字段及服务端置顶/归档/取消归档命令。
3. **工作区路径移动与多检出分组覆盖**：`ProjectUpdate` 当前不支持修改 `workspaceRoot`，且本地缺跨机器检出分组覆盖模型。
4. **项目级默认策略继承**：如默认 runtime/workspace 模式、fallback 模型、自动 pull、合并方式等项目级覆盖与重置，需与 A10（分层设置）协调设计契约与继承链。
5. **共享文档与真实 E2E**：`docs/t3/audit/delivery-matrix.md`、`review-ui.md`、`ROADMAP.md` 与 `docs/t3/coverage.md` 由协调者统一更新；真实隔离 `cgear-server` + Chromium 持久化重开、键盘 `Select` 导航与读屏播报待集成阶段复核。
