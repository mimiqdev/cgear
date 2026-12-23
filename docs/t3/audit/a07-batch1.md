# A07 命令面板 — Batch 1 交付记录

2026-12-23 集成补记（原提交 `0800d48`，上游 `739704f1`）。工作台已接入设置目标和自定义快捷键。实测 Esc 返回主题子菜单的上一级、直达自定义指令并聚焦，以及搜索命中后定位正文。跨环境并发仅用模拟数据验证。 `nsh check`、`nsh test` 357 项、隔离 Chromium `drive.mjs --approval` 52 项通过。证据目录 `2026-12-23T14-27-17-342Z-7e4d4f46-191e-4bce-bb90-7c93779b4465`。下文保留独立批次记录。

## 基线与范围

- **基线提交**：`682ca3b`
- **上游对照**：`/tmp/t3code@739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`）
  - `apps/web/src/components/CommandPalette.tsx`
  - `apps/web/src/components/CommandPaletteContent.tsx`
  - `apps/web/src/components/CommandPaletteResults.tsx`
  - `apps/web/src/components/CommandPaletteThreadActions.tsx`
  - `apps/web/src/components/CommandPaletteThreadItems.tsx`
  - `apps/web/src/components/CommandPaletteSettingsItems.tsx`
  - `apps/web/src/components/CommandPaletteThemeItems.tsx`
  - `apps/web/src/components/CommandPalette.logic.ts`
  - `packages/shared/src/paletteSearch.ts`
- **范围对照**：[review-ui.md](review-ui.md#L26)（A07 命令面板）、[delivery-matrix.md](delivery-matrix.md) 阶段 3
- **边界约束**：仅改动 `src/ui/CommandPalette.tsx`、新增专属模块 `src/ui/commandPalette.ts` 与测试/夹具文件（`commandPalette.test.ts`、`commandPalette.fixture.tsx`、`commandPalette.test.tsx`）以及本记录文档。未修改 `Workspace.tsx`、`Sidebar.tsx`、`SettingsDialog.tsx`、`src/runtime/*`、`.agents/skills/verify/*`、共享契约（`src/contracts.ts` / `crates/cgear-contracts`）、`schema.sql` 或路线图。未接触线上服务或数据库，未重启服务，未委派子代理。

## 本批改动

1. **`src/ui/commandPalette.ts`（新增纯逻辑与状态模块）**
   - **分层查找与子菜单栈**：`PaletteSearchState` / `reducePaletteSearchState`（支持 `push` / `back` / `query` / `reset` 与 `parentQuery` 恢复）、`isActionsOnlyQuery`（`>` 仅过滤动作模式）、`foldSearchQuery`（NFKD 去重音、小写、折叠空白）、`scoreSearchTerms`（精确标题 > 前缀 > 词首 > 子串 > 多字段组合 > 子序列容错排序）。
   - **子菜单项扁平化与设置直达**：`buildNestedSearchSuggestions`（参照上游 `buildNestedSearchItems`，仅用组合标题匹配以免父级关键词淹没结果，且查询仅命中父级词干时保持父项优先）；`buildPaletteSettingsItems`（直接复用 `src/ui/settingsSearch.ts` 的 `SETTINGS_SEARCH_ITEMS`、`SETTINGS_SECTION_LABELS` 与 `settingsScopeBadgeLabel`，无环境时自动隐藏 `requiresEnvironment` 项）。
   - **跨环境消息搜索归属与过期响应隔离**：`resolveMessageSearchTargets`（区分 `connected` 与 `offline` 环境并去重）、`CrossEnvMessageSearchCoordinator`（单调 `generation` + 每环境独立 `AbortController`、派发时快照 `environmentId` 与 `environmentName`、局部失败/离线不清除健康环境命中、过期/已取消/信号中止结果严格丢弃）、`attributeSearchHits`（按 `${environmentId}:${threadId}` 去重并检测精确短语匹配）、`nextShownOrder` / `applyShownOrder`（用户交互或结算后锁定已显示顺序，避免慢环境到达时列表跳动）。
   - **键盘导航去重、禁用跳过与焦点/滚动控制**：`nextEnabledRowIndex` / `clampEnabledIndex`（自动跳过禁用项，全禁用返回 `-1`）；`createKeystrokeDeduper`（`WeakSet` + microtask 周期防抖，消除 `keymap.bind` / `Input.onKeyDown` / `window.keydown` 同次按键重复移动或触发）；`captureActiveElement` / `restoreFocusTarget` / `shouldRestoreFocusOnClose`（检查 `isConnected !== false`，并在打开其他弹窗时抑制焦点归还）；`revealElementIntoView`（首项 `scrollTo({ y: 0 })`，其余项 `reveal({ vertical: "nearest", animated: false })`）。
   - **线程动作可用性与 A12 快捷键标签**：`getThreadActionAvailability`（按无线程 / 断开 / 忙碌 / 运行中禁用删除 / 无分支禁用复制给出明确原因）；`resolveCommandShortcutLabel`（优先读取 A12 自定义映射，忽略未绑定项）；`copyTextToClipboard`（安全剪贴板写入）。

2. **`src/ui/CommandPalette.tsx`（重构与增强）**
   - **分层入口与子菜单**：
     - `New thread in…` 子菜单（跨环境选择项目新建线程，**保留 A05 `getPreferredModelForProject(envId, projectId) ?? resolvePiModelSelection(store)` 项目默认模型解析**）。
     - `Change theme…` 子菜单（复用 `appearanceSettings.ts` 的 `THEME_MODE_OPTIONS` 与 `WIREFRAME_PALETTES` 色块预览及 `Current` 标识）。
     - `Thread actions…` 子菜单及搜索态内联线程动作（Pin/Unpin、Archive/Unarchive、Fork 并切换至新线程、Copy thread ID、Copy branch name、Delete thread… → 二步确认子菜单 `delete-thread-confirm`）。
     - 根目录 `>` 仅动作模式、扁平化 `Suggestions` 分组、`Settings` 直达分组。
   - **跨环境检索与 B01 消息跳转**：同时检索所有已连接环境并展示离线/失败计数（如 `Messages (1 · 1 failed · 1 offline)`），每条命中保留真实归属 `environmentId` 与 `environmentName`，点击仍调用 `onSelectSearchHit(item.environmentId, item.projectId, item.threadId, item.itemId)`（**完整保留 B01 消息跳转**）。
   - **滚动与键盘焦点修复**：
     - 修复 `review-ui.md` A07 疑点：`keymap.bind("down" / "up" / "enter", ..., { when: "always", overFocused: true })`（并在 `isInSubmenu() && query() === ""` 时条件绑定 `"backspace"` 返回上一层）配合 `createKeystrokeDeduper()` 与 `window.keydown` / `Input.onKeyDown`，确保 NSH 无头 Linux 与 Web 下每次按键仅移动一行且不丢失方向键。
     - `<Dialog closeOnEscape={false} onCancel={handleEscape}>`：子菜单内按 `Escape` 先退回父层并恢复 `parentQuery`，根层按 `Escape` 关闭并恢复触发前焦点（打开设置/配对/添加项目/新建临时项目等其他弹窗时抑制焦点抢回）。
     - 选中行通过 `revealElementIntoView` 滚动入视口；禁用行被方向键跳过并在直接点击/全禁用回车时显示原因。
   - **A12 快捷键与 `testID` 保留**：默认连接共享单例 `keybindingsStore`（并支持可选 `keybindings` prop 注入），在 `Open Settings` 行与页脚显示实时自定义快捷键标签。保留全部既有 `testID`：`command-palette`、`command-palette-input`、`command-palette-close`、`command-palette-thread-*`、`command-palette-pinned-*`、`command-palette-message-*`、`command-palette-project-*`、`command-palette-action-{new-thread,add-project,new-scratch-project,pair,toggle-inspector,open-settings,cycle-theme}`。

3. **测试与夹具（新增）**
   - `src/ui/commandPalette.test.ts`：纯逻辑单元测试（折叠与多级评分、子菜单栈、扁平建议防淹没、设置直达过滤与排序、跨环境归属/局部失败隔离/过期响应丢弃、顺序锁定、禁用跳过、按键去重、线程动作可用性、A12 标签优先级、焦点恢复判定）。
   - `src/ui/commandPalette.fixture.tsx` & `src/ui/commandPalette.test.tsx`：隔离双在线+一离线环境 NSH 无头 UI 测试，覆盖单次 `down`+`enter` 精确移动一行、焦点恢复、运行中禁用删除与无分支禁用复制、`backspace` 与 `Escape` 分层返回、Pin/Unpin 与二步删除确认、A05 跨环境项目默认模型、跨环境消息归属与 B01 `itemId` 跳转、局部失败隔离、慢响应过期隔离、`>` 仅动作模式、设置直达回调、扁平主题建议及 A12 自定义快捷键徽章。

## 给协调者的可选接线接口说明

本批保持 `CommandPaletteProps` 对现有 `Workspace.tsx` 100% 向后兼容；以下新增可选 prop 可由协调者按需接入：

| 可选 Prop | 类型 | 未接线时默认行为 | 建议接线位置 |
| --- | --- | --- | --- |
| `onOpenSettingsTarget` | `(target: CommandPaletteSettingsTarget) => void` | 降级调用 `onOpenSettings?.()` | `Workspace.tsx` → `SettingsDialog`（按 `section`、`targetId`、`environmentId`、`projectId` 直达并聚焦目标控件） |
| `keybindings` | `KeybindingsStore` | 使用共享单例 `keybindingsStore` | `Workspace.tsx` 传入 `activeKeybindings` 以支持测试注入一致性 |
| `returnFocusTo` | `() => FocusableElementLike \| null` | 打开时自动捕获 `document.activeElement` | `Workspace.tsx` 在无 `document.activeElement` 的宿主环境显式指定回焦目标 |
| `searchDebounceMs` | `number` | `180` | 仅隔离测试或特殊性能调优使用 |

## 验证命令与结果

本批未修改 Rust 代码，未运行 `cargo test`；仅使用隔离内存与伪造网络/搜索响应，未接触线上服务或 DB。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | ✓ No type errors in src |
| `node scripts/check-repo.mjs` | ✓ check-repo passed (5 structural checks, 0 violations) |
| `nsh test src/ui/commandPalette.test.ts` | ✓ 12 passed, 0 failed (16ms) |
| `nsh test src/ui/commandPalette.test.tsx` | ✓ 4 passed, 0 failed (1.4s) |
| `nsh test src/ui/keybindings.test.tsx` | ✓ 2 passed, 0 failed (718ms) |
| `nsh test src/ui/navigationHistory.test.tsx` | ✓ 2 passed, 0 failed (597ms) |

## 未覆盖项与剩余依赖

- **协调者接线：`SettingsDialog` 目标直达**：当前 `SettingsDialog.tsx` 尚未接收来自 `CommandPalette` 的 `targetId`（本批通过可选 `onOpenSettingsTarget` 解耦，未接线时降级打开设置对话框）。
- **端口转发（Port forward）与自定义主题导入/编辑器**：上游 `CommandPalettePortForwardItems.tsx` 与自定义 CSS 主题编辑器尚未在 C-Gear 端存在对应后端/状态存储，待相关模块就绪后接入。
- **更多线程动作与上下文**：如 Snooze（依赖 A03）、Rename 内联编辑器、Move thread workspace / Add to another machine（依赖 A04 跨机克隆 UI）、Open parent / Popout（依赖 A09）及 linked PR 面板预加载（依赖 A68）。
- **完整 A12 快捷键徽章覆盖**：当前为 `settings.toggle` 和 `commandPalette.toggle` 展示徽章；待 A12 增加 `newThread` / `thread.pin` / `thread.archive` / `theme.select` 等命令后可一并绑定。
- **实机浏览器、长列表物理滚动与 IME**：无头测试验证了单步键控、子菜单返回、跨环境搜索与焦点回调触发；真实 Chromium/Safari 滚动条像素定位、大量条目下的 `reveal` 表现及物理中文/日文 IME 组合输入待主线集成与 Web 打包复测。
- **B01 服务端排序/游标与搜索历史**：本批在客户端完成了跨环境合并、短语置顶与顺序锁定；上游 `ThreadSearch` 的更早 settled 分页游标与持久化搜索历史仍属 B01 后续工作。
