# 阶段 3：逐设置搜索导航、作用域区分与项目默认模型继承/重置（A10 第 1 批）

2026-12-23 主线集成补记。参照上游 739704f1 的 apps/web/src/hooks/useHandleNewThread.ts 与 lib/seedDraftModelSelection.ts，侧栏和命令面板共用的 getPreferredModelForProject 优先取项目覆盖，再取本机上次选择，最后由调用方选取服务商默认模型。设置中同步标明来源。隔离 Chromium 验证侧栏新建线程采用覆盖、重置后旧线程保留原模型、搜索回车聚焦指令输入框和跳转诊断。下文保留独立工作树的原始记录。

- 日期：2026-12-23
- 基线：`b64690d`（`b64690d`，独立工作树分支 `mmq/0b28cb52`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · `docs/t3/audit/review-ui.md#L29`（A10 分层设置）
- 范围限制：仅新增 `src/ui/settingsSearch.ts`、`src/ui/settingsSearch.test.ts`、`src/ui/settingsSearch.fixture.tsx`、`src/ui/settingsSearch.test.tsx`、修改 `src/ui/SettingsDialog.tsx` 以及本记录 `docs/t3/audit/a10-batch1.md`。未修改诊断内容（仅外包 `TargetAnchor` 供滚动定位与高亮）、`src/ui/ProjectProfilePanel.tsx`、`src/runtime/*`、`src/ui/Sidebar.tsx`、`src/contracts.ts`、`schema.sql`、`crates/*`、`delivery-matrix.md`、`review-ui.md`、`ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）：
  - `apps/web/src/components/settings/settingsSearch.ts`：逐设置项索引（标题/分区/检索词/作用域）、规范化分词与标题排序（exact/prefix/substring/token）、`secondary` 项后置。
  - `apps/web/src/components/settings/SettingsSidebarNav.tsx`：搜索非空时替换左侧分组导航为结果列表，支持 `ArrowDown` / `ArrowUp` 循环高亮、`Enter` 跳转、`Escape` 先清搜索不关弹窗、清空按钮回焦搜索框。
  - `apps/web/src/components/settings/SettingsScopeSentence.tsx`：在内容顶部明确说明当前作用域（环境/项目）及哪些设置受其影响。
  - `apps/web/src/components/settings/SettingInheritance.tsx` 与 `settingsLayout.tsx`：项目/环境/内置默认继承链展示、`Overridden by` 覆盖项目列表与跳转、恢复继承按钮、目标行滚动定位与高亮。
- 本地基线（`b64690d`）：
  - `src/contracts.ts:1431-1442`：`ServerSettings` 为单层环境级对象（含 `defaultRuntimeMode`、`defaultWorkspaceMode`、`autoTitleEnabled`、`piBin`、`codexBin`、`agyBin`、`agyGeminiDir`、`customInstructions`、`autoCompactThresholdTokens`、`autoCompactIdleMinutes`），不含 `defaultModelSelection` 或按项目覆盖表。
  - `src/contracts.ts:746-754`：`ProjectShell.defaultModelSelection` 是当前唯一真实支持按项目覆盖与 `clearDefaultModel` 重置继承的字段。
  - `src/ui/SettingsDialog.tsx` 原先仅用 `matchesSectionQuery` 过滤左侧导航分区，无法定位到具体设置项；在非 `Projects` 页面选中项目作用域时，未提示服务器设置仍为环境级、主题为设备本地级，也无项目默认模型继承来源与重置入口。

## 改动内容

### 1. 新增专属搜索与作用域模块 `src/ui/settingsSearch.ts`

- 导出实际支持字段的逐设置索引 `SETTINGS_SEARCH_ITEMS`（共 27 项，不虚构未实现字段），标注 `section`、`targetId`、`scope`（`device` / `environment` / `project` / `project-or-environment` / `reference`）、`terms`、`serverField` 与 `requiresEnvironment` / `secondary`：
  - `general`：`theme`、`default-runtime-mode`、`default-workspace-mode`、`auto-title`、`auto-compact-threshold`、`auto-compact-idle`、`custom-instructions`、`project-default-model`。
  - `projects`：`projects-list`（锚定 `ProjectProfilePanel` 外层容器，不改动其内部实现）。
  - `providers`：`providers-registered`、`path-pi`、`path-codex`、`path-agy`、`path-agy-gemini`。
  - `mcp`：`mcp-configured`、`mcp-add`。
  - `environments`：`invite-generate`、`invite-label`、`invite-ttl`、`invite-max-mode`、`authorized-sessions`。
  - `scheduler`：`scheduled-tasks`、`scheduled-task-new`、`scheduled-task-runtime-mode`、`scheduled-task-workspace-mode`、`scheduled-task-prompt`。
  - `diagnostics`：`keybindings-reference`、`server-diagnostics`（只读外层锚点，诊断内容未改动）。
- 纯函数：`normalizeSettingsSearchQuery`、`searchSettingsItems`、`nextSearchResultIndex`、`settingsScopeBadgeLabel`、`settingsScopeBadgeTone`、`resolveProviderDefaultModelLabel`、`computeProjectModelInheritance`、`shouldApplyScopedModelResult`、`projectResetScopeKey`、`shouldClearSearchOnEscape`。
- `computeProjectModelInheritance` 如实反映真实继承链：
  - 项目作用域：展示 `Project (<title>)`（`Overridden` / `Inherits`）→ `Environment (<envName>)`（`No env-wide override`）→ `Provider default`（取自当前环境已启用就绪服务商默认模型或 `Automatic (provider default)`）。
  - 环境（`All projects`）作用域：汇总所有 `defaultModelSelection !== null` 的项目（活跃项优先、归档项标注 `Archived`），支持跳转至对应项目资料或重置继承。

### 2. 更新 `src/ui/SettingsDialog.tsx`

- **逐设置搜索与焦点定位**：
  - 搜索框（`settings-search-input`）输入非空词时，左侧栏切换为结果列表（`settings-search-results` / `settings-search-result-<id>`），展示所属分区与作用域标签；无命中时显示 `settings-search-empty`。
  - 支持 `ArrowDown` / `ArrowUp` 循环高亮并滚动结果项入视口、`Enter` 或点击跳转到目标分区、居中滚动（`reveal({ vertical: "center", animated: true })`）、高亮目标行/组（3.5 秒自动清除），并对可用交互控件直接调用 `.focus()`（如 `settings-custom-instructions`、`settings-path-{pi,codex,agy,agy-gemini}`、`settings-invite-{label,ttl}`、`settings-task-new-prompt`、`settings-inheritance-toggle-default-model`）。
  - 修复 NSH 0.10.1 `<Dialog>` `Escape` 优先级：设置 `closeOnEscape={false}` 并由 `onCancel` 统一调度——在 `Projects` 存在脏标题草稿时优先回退 A05 `projectEscapeRevert`；否则若搜索非空则先清空搜索并回焦搜索框且保持弹窗开启；再次按 `Escape` 才关闭弹窗。
- **作用域说明与项目默认模型继承/重置**：
  - 在非 `Projects`、非 `Diagnostics` 且已选中环境时显示 `settings-scope-banner`：在 `All projects` 作用域提示服务器默认值与设备本地 `Theme` 的区别；在具体项目作用域提示下方服务器设置仍作用于全环境、仅 `Default model` 支持按项目覆盖，并提供 `Project profile`（保留 A05 项目选中态跳转）与 `All projects` 快捷切换。
  - 在 `General` 新增 `Project Model Overrides` 组（`settings-project-model-inheritance`）：展示 `Overridden` / `Inherited` / `N overrides` 徽章、可键盘展开的 `Sources` 继承来源面板（`settings-inheritance-toggle-default-model`、`settings-inheritance-panel-default-model`）；项目作用域提供 `Reset to inherit` 与 `Open in Projects`；环境作用域列出覆盖项目并支持逐项 `Open` 或 `Reset`。
  - 重置命令通过 `projectUpdate`（`clearDefaultModel: true`）派发，按 `(envId, projectId)` 隔离繁忙状态，用 `shouldApplyScopedModelResult` 绑定 `(gen, envId)` 防止切环境或重开弹窗后迟到响应串写；失败时复用 `AddProjectDialog.shouldReusePendingAttempt` 保留可重试 `commandId` 并提供内联 `Retry`。
- **诊断与 A05 保护**：
  - `Diagnostics` 分区的统计卡片、诊断行与文案保持原样，仅在外层包裹 `<TargetAnchor>`。
  - `ProjectProfilePanel` 零改动，且既有 `settings-scope-environment`、`settings-scope-project`、`settings-breadcrumb-*`、`settings-saved-pill` 与 `Escape` 脏标题保护均保持不变。

### 3. 新增专属测试

- `src/ui/settingsSearch.test.ts`（8 项纯逻辑单测）：查询规范化、精确/多词排序、实际支持字段覆盖、secondary 降权、索引循环、服务商默认模型解析、项目/环境继承链与排序、跨环境回调守卫与 Escape 判定优先级。
- `src/ui/settingsSearch.fixture.tsx` + `src/ui/settingsSearch.test.tsx`（3 项 NSH 无头交互测试，隔离双环境 `env-alpha` / `env-beta`）：
  1. 空搜索态、`Escape` 先清搜索不关弹窗、`ArrowDown` + `Enter` 跳至 `Providers`、点击跳至 `General` 自定义指令、搜索 `inherit model` 聚焦 `Sources` 按钮后直接按 `Enter` 展开继承面板、搜索 `protocol version` 定位到未改动的 `ACTIVE SERVER DIAGNOSTICS`、清空按钮恢复分组导航后 `Escape` 关闭弹窗。
  2. 环境作用域展示 `settings-scope-banner` 与 2 个覆盖项（含 `Archived`）、点击 `Open` 进入 A05 `ProjectProfilePanel`；项目作用域区分 `Inherited` / `Overridden`、展开来源链、重置 503 失败后复用同一 `commandId` 重试成功、切回 `All projects` 后覆盖计数降为 `1 override`。
  3. 慢速重置期间经 `settings-scope-environment` 切换至 `Beta`，验证 `Alpha` 迟到失败不串写错误提示或 `Saved` 胶囊。

## 验证命令与结果

过程中发现并修复的问题：
1. `resolveProviderDefaultModelLabel` 初版未兜底 `ModelInfo.label` 可选类型，已回退至 `defaultModel.id`。
2. 初测暴露 NSH 0.10.1 `<Dialog>` 的动态 `closeOnEscape` 在挂载初值为 `true` 时会直接关闭弹窗：改为 `closeOnEscape={false}` 并由 `onCancel` 统一裁决 A05 脏标题撤销、清搜索与关弹窗。
3. 交互测试初跑发现 `nsh/test` 无 `app.focused` / `app.keyboard.type` 方法，且 `Diagnostic` 标题因样式 `uppercase` 渲染为 `ACTIVE SERVER DIAGNOSTICS`；已改为通过聚焦后直接 `app.keyboard.press("Enter")` 展开继承面板验证真实键盘焦点，并补充 `GET /api/environment` mock。

最终通过结果：
- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/settingsSearch.test.ts`：`✓ 8 tests: 8 passed, 0 failed (10ms)`
- `nsh test src/ui/settingsSearch.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.2s)`
- `nsh test src/ui/projectProfilePanel.test.ts`：`✓ 9 tests: 9 passed, 0 failed (43ms)`
- `nsh test src/ui/projectProfilePanel.test.tsx`：`✓ 4 tests: 4 passed, 0 failed (2.0s)`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包与真实隔离 `cgear-server` + Chromium 联调；未接触线上服务或数据库。

## 未覆盖项与剩余依赖

需协调者统一处理共享契约、`schema.sql`、服务端、runtime 或跨组文件：
1. **更多设置项的项目级覆盖与继承**：当前仅 `ProjectShell.defaultModelSelection` 支持项目级覆盖与重置。`defaultRuntimeMode`、`defaultWorkspaceMode`、`autoTitleEnabled`、`autoCompact*`、`customInstructions` 等如要支持项目级覆盖与环境/项目文件（如 `.cgear.json`）/内置默认多层继承，需扩展 `src/contracts.ts`、`schema.sql` 与服务端设置解析器。
2. **多环境同时读取与混合态（Mixed）编辑**：当前 `ClientRegistry` 仅在激活环境时按需 `getServerSettings(envId)`，未在 `src/runtime/*` 缓存多环境配置快照，无法在本批纯 UI 范围内比较多环境设置并展示跨环境混合态。
3. **`ProjectProfilePanel` 内部逐字段搜索锚点**：由于本批禁止修改 `ProjectProfilePanel.tsx`，搜索 `Projects` 仅锚定其外层容器；后续如允许联动，可为其标题、路径、默认模型、删除区注册独立 `targetId`。
4. **共享文档与真实 E2E**：`docs/t3/audit/delivery-matrix.md`、`review-ui.md`、`ROADMAP.md` 与 `docs/t3/coverage.md` 由协调者统一更新；真实隔离 `cgear-server` + Chromium 下的滚屏定位动画、`Select`/`Switch` 键盘焦点可见性与读屏播报待集成阶段复测。
