# 阶段 3：外观模式实时预览、撤销、焦点管理与 A10 设备作用域联动（A11 第 1 批）

## 2026-12-23 主线集成复测

主线在 Storage 写入成功后才发布 ClientRegistry.theme，侧栏跟随已保存值。smoke.test.ts 注入写入失败，验证内存和存储保持原值。Chromium 验证深色预览不落盘、Revert、Apply、Undo 后跟随模拟系统切换，深色系统下保存浅色并刷新仍有效。

基于 `e38be21` 集成 `aaa694f` 和 `daea606`。通过 `nsh check`、`nsh test` 314 项、隔离 Web 打包及 `node .agents/skills/verify/scripts/drive.mjs --approval` 42 步，证据目录为 `2026-12-23T14-07-12-974Z-a63923f3-e81d-4cb9-ae04-58ff13ff50bf`。未验证原生宿主、物理 IME 和 macOS。下文保留独立工作树记录。

## 独立分支记录

- 日期：2026-12-23
- 基线：`7ee70f2`（独立工作树分支 `mmq/30b3def9`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 3 · `docs/t3/audit/review-ui.md#L30`（A11 外观）
- 范围限制：仅新增 `src/ui/appearanceSettings.ts`、`src/ui/AppearanceSettings.tsx`、`src/ui/appearanceSettings.test.ts`、`src/ui/appearanceSettings.fixture.tsx`、`src/ui/appearanceSettings.test.tsx`、修改 `src/ui/SettingsDialog.tsx` 以及本记录 `docs/t3/audit/a11-batch1.md`。未修改 `Sidebar.tsx`、`Workspace.tsx`、`src/runtime/*`、快捷键、`src/ui/settingsSearch.ts`、`src/ui/ProjectProfilePanel.tsx`、`src/ui/ConnectionDiagnostics.tsx`、`src/contracts.ts`、`schema.sql`、`crates/*`、`delivery-matrix.md`、`review-ui.md`、`ROADMAP.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）：
  - `apps/web/src/components/settings/ThemeSettings.tsx`：`renderModeTiles`、`renderWireframe`、`system` / `light` / `dark` 模式预览瓷砖、选中环与焦点内环。
  - `apps/web/src/components/settings/ThemeWireframe.tsx`：`ThemeWireframePane` 工作台线框预览（侧栏、对话气泡、右侧浮卡、底部输入框与发送点）。
  - `apps/web/src/components/settings/AppearanceSettingsPanel.tsx`：外观分区结构与重置按钮模式。
  - `apps/web/src/hooks/useTheme.ts`：系统外观解析与运行时切换语义。
- 本地基线（`7ee70f2`）：
  - `nsh.json`：`theme.cssVars.light` 与 `theme.cssVars.dark` 定义当前应用的真实色板。
  - `src/runtime/storage.ts`：`ThemePreference = "system" | "dark" | "light"`、`loadTheme` / `saveTheme`。
  - `src/runtime/registry.ts:1555-1558`：`setTheme(theme)` 会先乐观更新 `this.theme.set(theme)`，再 `await saveTheme(theme)`。
  - `src/ui/SettingsDialog.tsx` 原先仅提供 `<Select testID="settings-theme">`，切换即持久化，无实时预览、无撤销/回退、无重设到 Auto、无瓷砖方向键焦点管理，且搜索 `theme` 回车无法将焦点落到可交互控件；在项目作用域横幅中亦未明示 Theme 保持设备本地作用域。
  - `src/ui/settingsSearch.ts` 已为 `theme` 标注 `scope: "device"`、`section: "general"`、`targetId: "theme"`。

## 改动内容

### 1. 新增纯状态与色板模块 `src/ui/appearanceSettings.ts`

- 导出 `THEME_PREFERENCE_ORDER`（`system` / `light` / `dark`）、`THEME_MODE_OPTIONS`、`themeModeLabel`、`themeTileTestId`、`resolveEffectiveAppearance`。
- 导出 `WIREFRAME_PALETTES`：直接对应 `nsh.json` 的 light/dark 色值（对 oklch 主色使用接近的 sRGB 十六进制回退，保证 Web 与原生 Linux 一致显示）。
- 实现无副作用外观草稿状态机 `AppearanceDraftState`：
  - `savedTheme`、`previewTheme`、`undoTheme`、`lastAction`、`saving`、`error`、`failedTheme`、`failedKind`。
  - `createAppearanceState`、`syncSavedTheme`、`beginThemePreview`、`revertThemePreview`、`markThemeSaving`、`completeThemeSave`、`failThemeSave`。
  - `activeAppearanceTheme`、`hasActiveThemePreview`、`canUndoTheme`、`shouldShowThemeReset`、`shouldApplyThemeResult`（防异步迟到覆盖）。
  - `shouldRevertThemeOnEscape`：严格保持 `Escape` 优先级为 **A05 脏标题撤销 > A10 清空搜索 > A11 撤销未保存预览 > 关闭弹窗**。
  - `nextThemeOption`：`ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown` 循环切换，`Home` / `End` 跳首尾。
  - `formatThemeDeviceScopeNote`、`formatThemeStatusSummary`、`formatThemeUndoFeedback`：明确区分预览态与已保存态，并在 `Auto` 模式下展示真实解析的系统明暗结果（不受预览污染）。

### 2. 新增外观组件 `src/ui/AppearanceSettings.tsx`

- 1:1 参考上游实现三张工作台线框模式瓷砖（`settings-theme-mode-group`、`settings-theme-tile-system`、`settings-theme-tile-light`、`settings-theme-tile-dark`）：
  - `Auto` 使用 50/50 垂直双拼（左浅右深 + 中线分隔），避免依赖原生端可能不支持的 CSS `clip-path`。
  - 显示 `Active` / `Saved` / `Preview` 徽章与 `focus-visible` 内环。
  - 点击瓷砖立即调用 `focusTile(mode)` 并开启实时预览（不提前写入 `Storage`）；方向键与 `Home`/`End` 在瓷砖间移动焦点并同步预览。
  - 通过 `onRegisterFocusActive` 注册活动/已保存瓷砖焦点句柄（当全部瓷砖卸载时自动传 `null`），供 `SettingsDialog` 搜索跳转聚焦及 Apply/Revert/Undo/Escape 后回焦。
- 实时预览条（`settings-theme-preview-bar`）：仅在预览未保存主题时出现，提供 `Revert`（`settings-theme-revert`）与 `Apply`（`settings-theme-apply`）。
- 持久化失败内联提示与 `Retry`（复用 `UiErrorBanner`），避免与弹窗顶层错误横幅重复。
- 非预览态状态行（`settings-theme-status-row` / `settings-theme-status-text`）：提供单步 `Undo (<mode>)`（`settings-theme-undo`）和 `Reset to Auto`（`settings-theme-reset`）。
- A10 设备作用域联动说明（`settings-theme-scope-note`）：随无环境 / All projects / 具体项目作用域动态更新文案，明确 Theme 仅保存在本设备且不被项目或环境覆盖。

### 3. 最小化接入 `src/ui/SettingsDialog.tsx`

- 保留既有 `settings-target-theme`、`settings-row-theme`、`settings-theme`（`<Select>`）、`settings-saved-pill`、`settings-scope-*` 及 `ConnectionDiagnostics` 全部接线；`Select` 同步显示当前预览/已保存值，经 `Select` 选择仍立即保存并接入 Undo 与失败回滚。
- 仅在 `activeAppearanceTheme(appearanceState()) === "system"` 时读取并缓存 `nsh` 的 `colorScheme()` 到 `resolvedSystemScheme`，避免预览 `dark` / `light` 时误将系统当前解析值标成预览值。
- 监听 `props.registry.theme()` 外部变更（如未修改的 `Sidebar` 或命令面板）时同步 `savedTheme`，但在 `appearanceState().saving` 为 `true` 时忽略乐观变更，确保 `saveTheme` 失败时能够如实回滚 `setColorScheme(previousSaved)` 并保留原 `savedTheme` 与 `Retry`。
- 弹窗关闭（`!props.open`）或组件卸载（`cleanup`）时若仍存在未应用预览，自动调用 `setColorScheme(savedTheme)` 恢复实时外观，防止预览泄露。
- 切换环境作用域或项目作用域时保留 `appearanceState` 与当前预览，并在 `SettingsScopeBanner` 的项目作用域提示末尾补齐 `"Theme stays local to this device."`。
- 在 `onCancel` 中接入 A11 预览撤销优先级；撤销后仅当当前分区为 `general` 时回焦主题瓷砖，避免跨分区抢焦。
- 通过 `registerControlRef("theme", handle)` 使 A10 搜索 `theme` 回车后将焦点直接落到活动主题瓷砖。
- 移除 `commitTheme` 失败分支里冗余的 `generalError.set(...)`，避免与 `AppearanceSettings` 内联 `Retry` 错误横幅重复显示。

### 4. 新增专属测试

- `src/ui/appearanceSettings.test.ts`（7 项单测）：模式顺序与色板、预览/撤销/应用/重置状态机、失败保留与重试元数据、外部同步冲突处理、方向键与 Home/End 循环、Escape 优先级、异步序号守卫与 A10 设备作用域文案。
- `src/ui/appearanceSettings.fixture.tsx` + `src/ui/appearanceSettings.test.tsx`（3 项 NSH 无头交互测试，隔离双环境 `env-alpha` / `env-beta`）：
  1. 保留 `settings-theme` 与三张瓷砖；点击 Dark 实时预览且 `saves:0`；Escape 撤销预览不关弹窗；Light 预览后点 `Revert`；Dark 预览后点 `Apply` 触发 `settings-saved-pill` 与 `Undo` / `Reset to Auto`；验证 Undo 与 Reset to Auto 闭环。
  2. 搜索 `theme` 聚焦瓷砖，Escape 先清搜索；点击 Auto 后 `ArrowRight` 连续预览 Light → Dark（`saves:0`）；预览期搜索验证三段 Escape（清搜索 → 撤销预览 → 关弹窗）；点击 `settings-close` 关闭弹窗自动撤销未保存预览。
  3. A10 设备作用域联动：切换 `Alpha Repo` 项目作用域与 `Beta` 环境作用域均更新作用域说明且不丢失未保存预览；模拟 `setTheme` 抛错验证仅显示 1 条含 `Retry` 的错误横幅、实时外观回滚至 `live:light`、不亮 `settings-saved-pill`、`Retry` 成功后同步至 `dark`；验证既有 `<Select testID="settings-theme">` 仍可立即应用并触发 `Undo`。

## 验证命令与结果

实现过程中发现并修复：
1. NSH 0.10.1 的 `nsh/base` `ButtonProps` 无 `onKeyDown` 且 `KeyEvent` 无 `preventDefault`：改为外包 `<View onKeyDown={...}>` 并在瓷砖 `onPress` 中显式 `focusTile(mode)`。
2. `mount` 接收组件函数而非 JSX 元素；已改为 `mount(AppearanceSettingsFixture)`。
3. 移除 `commitTheme` 失败分支重复写入 `generalError`，并在全部瓷砖卸载时才清空焦点句柄。
4. 修正测试中针对 `Select` 弹窗项的定位（`text:Light >> nth=1`）以及避免点击被打开弹窗遮挡的夹具按钮。

最终通过结果：
- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/appearanceSettings.test.ts`：`✓ 7 tests: 7 passed, 0 failed (8ms)`
- `nsh test src/ui/appearanceSettings.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (920ms)`
- `nsh test src/ui/settingsSearch.test.ts`：`✓ 8 tests: 8 passed, 0 failed (10ms)`
- `nsh test src/ui/settingsSearch.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.2s)`
- `nsh test src/ui/projectProfilePanel.test.tsx`：`✓ 4 tests: 4 passed, 0 failed (2.0s)`
- `nsh test src/ui/connectionDiagnostics.test.tsx`：`✓ 5 tests: 5 passed, 0 failed (1.2s)`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包或真实浏览器 Chromium / 在线服务联调；未接触线上服务或数据库。

## 未覆盖项与剩余依赖

以下项目需协调者统一处理共享契约、`schema.sql`、`src/runtime/*`、跨组文件或后续批次：
1. **自定义主题库与 CSS/字体/对比度**：`review-ui.md#L30` 所列主题 JSON/VS Code 导入导出、明暗变体配对、自定义 CSS 编辑器、界面/提示词/代码/终端字体字号、对比度、玻璃透明度与面板动画时长尚无持久化契约与 `src/runtime/*` / `App` 级注入支持，本批严格基于现有 `system`/`dark`/`light` 持久化实现。
2. **`ClientRegistry.setTheme` 乐观写入语义**：当前 `src/runtime/registry.ts:1555-1558` 在 `await saveTheme(theme)` 完成前即执行 `this.theme.set(theme)`。本批已在 `SettingsDialog` 侧隔离 `saving` 期间的外部同步并回滚 `setColorScheme(previousSaved)`，但若希望 `Sidebar` / `ChatHeader` 在存储失败时也绝对不短暂闪变，需协调者后续在 `runtime` 改为持久化成功后再更新 signal（或提供显式回滚）。
3. **跨环境与真实 Web 实机复测**：NSH 无头测试已验证状态、焦点与作用域联动；Web 端真实浏览器下的线框双拼视觉比例、CSS 变量深浅切换对比度、系统 `prefers-color-scheme` 动态变化以及与 `Sidebar.cycleTheme` / 命令面板并存的交互待集成阶段在隔离 Chromium 验证。
4. **共享文档更新**：`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`docs/t3/audit/ROADMAP.md` 与 `docs/t3/coverage.md` 由协调者统一维护。
