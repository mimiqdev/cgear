# A12 快捷键 — Batch 1 交付记录

## 2026-12-23 主线集成复测

主线已将编辑器接入 SettingsDialog 与设备级设置搜索，工作台和设置共用一个映射存储。首次自动化在录制控件出现但尚未获得焦点时发键导致超时。改为检查实际焦点后，Chromium 验证 Escape 取消并回焦、两条自定义映射冲突提示、重置其中一条及刷新后 Ctrl+Shift+P 打开命令面板。

基于 `e38be21` 集成 `aaa694f` 和 `daea606`。通过 `nsh check`、`nsh test` 314 项、隔离 Web 打包及 `node .agents/skills/verify/scripts/drive.mjs --approval` 42 步，证据目录为 `2026-12-23T14-07-12-974Z-a63923f3-e81d-4cb9-ae04-58ff13ff50bf`。未验证原生宿主、物理 IME 和 macOS。下文保留独立工作树记录。

## 独立分支记录

- **基线提交**：`7ee70f2`
- **上游对照**：`/tmp/t3code@739704f1`
  - `apps/web/src/components/settings/KeybindingsSettings.tsx`
  - `apps/web/src/components/settings/KeybindingsSettings.logic.ts`
  - `packages/shared/src/keybindingMatching.ts`
- **范围对照**：[review-ui.md](review-ui.md#L31)（A12 快捷键）、[delivery-matrix.md](delivery-matrix.md) 阶段 3
- **边界约束**：未修改 `SettingsDialog.tsx`、共享契约（`src/contracts.ts` / `crates/cgear-contracts`）、`schema.sql`、路线图或其他任务文件；未接触线上服务/DB、未重启、未委派子代理。

## 本批改动

1. **`src/ui/keybindings.ts`（新增）**
   - 统一定义 7 条可自定义绑定（对应 5 个工作区命令，编辑主快捷键不会覆盖备选快捷键）：
     - `commandPalette.toggle`（默认 `mod+k`，`always`）
     - `settings.toggle`（默认 `mod+,`，`always`）
     - `sidebar.toggle`（默认 `mod+b`，`always`）
     - `navigation.back`（默认 `mod+[`，`always`）与 `navigation.back.alt`（默认 `alt+left`，`notEditing`）
     - `navigation.forward`（默认 `mod+]`，`always`）与 `navigation.forward.alt`（默认 `alt+right`，`notEditing`）
   - 保留只读受保护参考项 `PROTECTED_KEYBINDINGS`（`Esc` 与 `Enter / Shift+Enter`）。
   - 提供规范化与校验：别名归一化（`cmdorctrl`、`option`、`arrowleft/right`、`esc`、`=`、`mod++` 等）、平台感知冲突键（Linux/Windows 将 `mod` 解析为 `ctrl`，macOS 解析为 `meta`）、拒绝裸 `escape`、拒绝裸可打印/编辑键、拒绝平台保留快捷键（非 macOS `ctrl+q`/`alt+f4`/`f11`；macOS `meta+q`/`meta+h`/`meta+m`/`ctrl+meta+f`）。
   - 提供事件转换与保护：`isImeOrDeadKeyEvent` 拦截 `isComposing`、`keyCode === 229`、`Process`/`Dead`/`Unidentified` 及非 macOS `AltGraph`；`keybindingFromKeyEvent` 同时兼容 NSH `KeyEvent` 与 DOM `KeyboardEvent`，支持 US Shift 标点与 macOS Option 字符还原。
   - 提供冲突检测与优先级：`findKeybindingConflicts` 按 `when` 重叠（`always` 与 `notEditing` 重叠）与解析后按键判定冲突；`matchKeybindingEvent` / `orderedRulesForKeymap` 保证自定义绑定优先于默认绑定。
   - 提供基于 NSH `Storage` 的持久化与跨窗口同步（键名 `cgear.keybindings.v1`）：稀疏 `overrides` 存储、损坏 JSON / 非法条目警告与降级、并发 `hydrate()` 防陈旧覆盖、写入失败回滚、引用计数 `beginRecording()`、以及 `Storage.on("change")` 监听。

2. **`src/ui/KeybindingsSettings.tsx`（新增，独立可集成组件）**
   - 分组展示可编辑快捷键与只读受保护快捷键，支持搜索过滤（`testID="keybindings-search"`，输入框聚焦且非空时按 `Escape` 清空搜索）、单条录制/修改、作用域切换（`Always active` / `Outside inputs`）、单条清空（Unassign）、单条重置（Reset）与全部重置（Reset all）。
   - 录制控件采用可聚焦 `<View focusable captureKeys="all" onKeyDown={...}>`（避开 NSH 原生 `<Input>` 吞键限制）并辅以录制期 `window.keydown` 捕获与 `captureSubmitted` 单次提交锁；裸 `Escape` 取消录制并恢复焦点到对应胶囊按钮；同时通过 `keymap.bind("escape", ..., { overFocused: true })` 与 `registerEscapeCancel` 阻止父对话框在录制期间被 `Escape` 误关。
   - 显示配置解析警告（`keybindings-warning`）、校验/存储错误（`keybindings-error`）、状态反馈（`keybindings-status`）及行级冲突提示（`keybinding-conflict-<id>`）。

3. **`src/ui/Workspace.tsx`（接线）**
   - 挂载时 `hydrate()` 并订阅 `Storage` 变更；新增可选 `keybindings?: KeybindingsStore` 供隔离测试注入，默认使用共享单例 `keybindingsStore`。
   - 用统一的 `runShortcutCommand` + `handledChordsInTick` 按冲突键去重，防止 NSH `keymap.bind` 与 `window.keydown` 双重触发。
   - 通过响应式 `effect()` 按“默认在前、自定义在后”动态绑定 `keymap.bind`，在 `isRecording()` 为 `true` 时彻底解绑并在 `window.keydown` 中提前返回，避免录制期间误触工作区命令。
   - 保护 IME、重复按键（`repeat`）、`defaultPrevented`、编辑区（`when: "notEditing"`）与叠加层/对话框优先级（`sidebar.toggle` 避让对话框，导航快捷键避让对话框/移动侧栏/右栏叠加层/引用编辑器，保留 `Escape` 叠加层关闭优先于中断运行）。
   - 保留全部现有 `testID` 及 A06、A09 行为。

4. **测试（新增）**
   - `src/ui/keybindings.test.ts`：纯逻辑与存储状态机单元测试。
   - `src/ui/keybindings.fixture.tsx` & `src/ui/keybindings.test.tsx`：NSH 无头组件与 `Workspace` 集成测试（覆盖录制、Escape 取消与父级守卫、冲突警告、作用域切换、平台保留键拒绝、清空/单条重置/全量重置、损坏配置告警、默认与自定义快捷键执行、录制与 `Workspace` 并存不误触、搜索过滤与 Escape 清空）。

## 给协调者的 `SettingsDialog.tsx` 接线说明

`SettingsDialog.tsx` 本批未修改；集成时建议如下：

1. 导入 `KeybindingsSettings`（`import { KeybindingsSettings } from "./KeybindingsSettings";`）。
2. 在 `SettingsDialog` 中新增录制守卫信号与取消回调（镜像 `ProjectProfilePanel` 的 `projectEscapeGuard` / `projectEscapeRevert` 模式）：
   ```ts
   const keybindingsRecording = signal(false);
   let keybindingsEscapeCancel: (() => boolean) | null = null;
   ```
3. 在 `<Dialog onCancel={...}>` 最前加入判断：
   ```ts
   if (keybindingsRecording() && keybindingsEscapeCancel?.()) {
     return;
   }
   ```
   并在 `shouldClearSearchOnEscape(...)` 守卫中传入 `projectEscapeGuard() || keybindingsRecording()`。
4. 在 `section() === "diagnostics"`（`targetId === "keybindings-reference"` 的 `<TargetAnchor>` 内）用以下组件替换原有静态 `KEYBINDINGS` `<Each>` 表，并移除未使用的 `KEYBINDINGS` / `KeybindingEntry` 常量：
   ```tsx
   <KeybindingsSettings
     onRecordingChange={(recording) => keybindingsRecording.set(recording)}
     registerEscapeCancel={(fn) => {
       keybindingsEscapeCancel = fn;
     }}
   />
   ```
   `KeybindingsSettings` 默认共享 `keybindingsStore`，保存/重置会同步更新 `Workspace.tsx` 并持久化至 NSH `Storage`。

## 验证命令与结果

实际执行并通过：

| 命令 | 结果 |
| --- | --- |
| `nsh check` | ✓ No type errors in src |
| `node scripts/check-repo.mjs` | ✓ check-repo passed (5 structural checks, 0 violations) |
| `nsh test src/ui/keybindings.test.ts` | ✓ 6 passed, 0 failed (14ms) |
| `nsh test src/ui/keybindings.test.tsx` | ✓ 2 passed, 0 failed (697ms) |
| `nsh test src/ui/navigationHistory.test.tsx` | ✓ 2 passed, 0 failed (567ms) |
| `nsh test src/ui/workspaceLayout.test.tsx` | ✓ 3 passed, 0 failed (767ms) |

说明：本批未改动任何 Rust crate，未运行 `cargo test`；按要求仅使用隔离内存/测试存储，未接触线上服务或数据库。

## 未覆盖项与剩余依赖

- **`SettingsDialog.tsx` 实际集成与 `settingsSearch` 联动**：待协调者按上述接线说明接入（并决定是否将 `keybindings-settings` 独立为单独导航页签或保留在 `diagnostics` 内、以及是否复核 `KeybindingsSettings` 的 `filterQuery` 与设置搜索联动）。
- **完整 `when` 条件表达式编辑器与 AST 校验**：本批提供 `always` / `notEditing` 二元作用域切换；上游 T3 的布尔表达式树（`terminalFocus`、`previewOpen`、`composerEmpty`、`&&`/`||`/`!`）、未知变量提示与 `keybindings.json` 文件打开尚未覆盖。
- **更多工作区/终端/编辑快捷键接入**：当前仅覆盖 `mod+k`、`mod+,`、`mod+b` 与前进/后退导航 5 个命令（7 条规则）；其他命令（如新建线程、切换右栏/终端/差异、重开关闭标签、模型选择器、队列快捷操作等）待后续批次按需接入。
- **服务端持久化与多端同步 / 契约字段**：本批按任务要求采用本地 NSH `Storage`（`cgear.keybindings.v1`），未引入 `serverUpsertKeybinding` / `serverRemoveKeybinding` RPC 或共享契约变更。
- **真实浏览器与 IME 实机手测**：`isComposing`、`keyCode === 229`、`AltGraph`、macOS Option 字符与 `window.keydown` 路径已通过纯逻辑单测与 NSH Linux 无头测试覆盖；真实中文/日文 IME 组合输入、macOS `⌘` 宿主行为以及打包后 Web UI 浏览器实测待集成后复测。
- **NSH 录制控件焦点行为注记**：实测 NSH 0.10.1 (`b799cb0`) 下原生 `<Input>` 会吞掉部分按键不走 `onKeyDown`（搜索框 `Escape` 清空亦需额外通过 `keymap.bind("escape", ..., { overFocused: true })` 接管），故录制器采用 `<View focusable captureKeys="all" onKeyDown={...}>` + `window.keydown` 双路捕获并加单次提交锁。若后续升级 NSH，可重新评估原生 `<Input>` 键位透传行为。
