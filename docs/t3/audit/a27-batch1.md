# 阶段 2：输入法防误发、同名项目/跨环境草稿与焦点隔离、重开恢复（A27 第 1 批）

**2026-12-23 主线集成校正**　草稿和输入框上下文共用 JSON 数组键，前缀按完整环境 ID 匹配。实测含冒号的两组 ID 不再串用草稿。忘记环境会删除对应的暂存、历史及选区，切换线程或环境清除待引用片段。旧草稿键不迁移。隔离 Chromium 使用 Input.imeSetComposition、Enter 和 Input.insertText 验证组合期间未发消息，提交“中”后刷新仍可恢复。--composer 18 步通过，证据 2026-12-23T12-09-15-438Z-f2d4dba6-08ca-45c0-9831-44d1ae1c143f。物理输入法候选窗口与原生 Linux 尚未验证。下文保留分支原始记录。

- 日期：2026-12-23
- 基线：`2561c88`（独立工作树分支 `mmq/4c574403`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-ui.md#L39`（A27 输入编辑）
- 范围限制：仅修改 `src/ui/ChatComposer.tsx`，新增独立辅助模块 `src/ui/composerDraftState.ts` 与专属测试 `src/ui/composerDraftState.test.ts`、`src/ui/composerIsolation.fixture.tsx`、`src/ui/composerIsolation.test.tsx`，以及本审计记录。未修改 `src/runtime/*`、`src/ui/ModelPicker.tsx`、`src/ui/ApprovalBar.tsx`、`.agents/skills/verify/*`、`src/contracts.ts`、schema、路线图或其他任务文件；未接触线上服务或数据库，未重启服务。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/apps/web/src/composer-logic.ts:53-75`：`composerSubmissionIntentForKey` 同时检查 `event.isComposing || event.keyCode === 229 || event.repeat`，避免 IME 确认回车或长按重复触发发送。
  - `T/apps/web/src/components/ComposerPromptEditorTiptap.tsx:1733-1757`：在浏览器丢弃 `isComposing` 时回退检查 `view.composing` 阻断 Escape/命令误触发；注释指出 Chromium 跨输入框共享文档撤销栈。
  - `T/apps/web/src/components/chat/composerCommandKey.ts:137-140`：输入器在线程间复用时必须按 `targetKey` 隔离历史浏览状态，避免线程 A 的回溯状态污染线程 B。
  - `T/apps/web/src/components/chat/useFocusComposerOnThreadOpen.ts`、`T/apps/web/src/lib/terminalFocus.ts`：按线程记住焦点目标并在切回时恢复，不强行抢占侧栏重命名等控件焦点。
- 本地基线 `2561c88`：
  - `docs/t3/audit/review-ui.md#L39`（A27 输入编辑）。
  - `src/runtime/storage.ts:105,129-131,720-726,789-823`：既有草稿持久化使用 NSH `Storage`（键 `cgear.drafts`），`draftKey(environmentId, threadId)` 为 `${environmentId}:${threadId}`。
  - `src/runtime/registry.ts:3010-3030`：复用既有 `getDraft` / `setDraft` / `clearDraft` 接口。
  - `src/ui/Workspace.tsx:462-466`：`ChatComposer` 在 `activeThread() !== null` 时持续挂载，切换线程和环境不会自动重建组件。
- NSH 0.10.1（`b799cb0`）只读源码与文档核对：
  - `/tmp/nsh-docs/forms-and-keyboard.md:123-198,329`：`onCompositionChange` 报告 `{ composing, text }`；`Input` 的原生编辑键不由外层 `onKeyDown` 拦截。
  - `/tmp/nsh-docs/element_input.md:97,106,162,167,199-203`：`selectedRange` / `onSelectionChange`（UTF-16）、`setSelection`、`commitComposition()`。
  - `/home/mrtoniliu/.nsh/runtime/web/nsh.js:8207-8246`：Web `keydown` 仅判断 `!e.isComposing && e.keyCode !== 229`，未判断自身 `field._composing` 标记。
  - `/home/mrtoniliu/.nsh/runtime/web/nsh.js:10300-10302,10324-10346`：`setSelection` 仅在非 stale 值时更新选区且不抢焦点；无 `_pending` 值时 `commitComposition()` 通过 `blur(); focus();` 提交并依赖 `_refocusing` 抑制聚焦事件。
  - `/tmp/nsh-docs/testing-and-trace.md:450-505`：`nsh/test` 无头模式未提供模拟 IME 组合事件（`compositionstart` / `compositionend` / `onCompositionChange`）的测试步骤。

## 改动内容

### 1. 新增 `src/ui/composerDraftState.ts`

- **无冲突复合键**：`composerContextKey(environmentId, threadId)` 使用 `JSON.stringify([environmentId, threadId])`，避免 `:` 或 `\0` 分隔符冲突，确保同名项目在不同线程、不同环境（甚至相同 `projectId` 与相同 `threadId`）间严格隔离。
- **IME 组合状态守卫**：`isImeComposingKeyEvent` 联合检查 `trackedComposing`（来自 `onCompositionChange`）、`event.isComposing`、`event.keyCode === 229` 与 `event.key === "Process"`；`createImeCompositionTracker` 提供确定性的开始/更新/结束/重置状态机。
- **按 `ClientRegistry` 隔离的内存缓存**：使用 `WeakMap<object, Map<string, ComposerContextSnapshot>>` 取代原模块级全局 `composerStashMemory` / `composerHistoryMemory`，消除多实例与测试间串味。
- **选区与持久化辅助**：`clampSelectionRange`、`parseSelectionRange`、`parseComposerList`、`appendSentHistory`，以及基于 NSH `Storage` 的 `hydrateComposerSnapshot` / `persistComposerList` / `persistComposerSelection`（键前缀 `cgear.composer.{stash,history,selection}.*`）。含 `dirty` 标记，防止异步 `Storage.getItem` 返回覆盖用户更新后的本地编辑；损坏 JSON 安全回退。

### 2. 更新 `src/ui/ChatComposer.tsx`

- **IME 组合输入期间防误发与延迟持久化**：
  - 主输入框 `<Input testID="composer-input">` 接入 `onCompositionChange`，维护行级 `rowIme` 与 `imeComposing` 信号；`onSubmit`、`submitFromKeyboard`、`onKeyDown`（含外层容器）、`mention` 菜单 `keymap`、历史上下键、`mod+s` 均在组合期间拦截。
  - 组合期间仍更新受控 `draft` 信号以匹配平台 preedit 文本，但延迟调用 `props.registry.setDraft`，待 `compositionend`（`ended === true`）后以行绑定的 `rowEnvId`/`rowThreadId` 落盘，防止拼音中间态误持久化或切换线程时写入目标线程。
  - 队列消息内联编辑输入框 `<Input testID="queued-edit-input-*">` 同步接入 `queuedEditIme` 与 `isImeComposingKeyEvent`，阻止组合期间 Enter 误提交或 Escape 误取消。
- **按 `(environmentId, threadId)` 物理重建 `<Input>` 实现草稿/焦点/IME/撤销栈隔离**：
  - 用 `<Each of={activeContextRows()} key={(row) => row.key}>` 包裹主 `<Input>`。切换线程或环境时旧 `<Input>` 卸载、新 `<Input>` 挂载，彻底消除原生 IME `field._composing`/`_pending` 残留、浏览器共享撤销栈残留与旧输入框焦点泄漏。
  - 增加 `draftKey` 信号并与 `draft` 同步更新，避免切换瞬间短暂显示上一线程文本。
  - 每行闭包固化 `rowEnvId`/`rowThreadId`/`rowKey`；`onFocus`/`onBlur` 在卸载态不覆盖已离开线程的 `focused` 标记；返回曾经聚焦的线程时通过 `queueMicrotask` 恢复 `setSelection`（按草稿长度裁剪）与 `focus()`，首次进入未聚焦线程时不强抢焦点。
  - 按上下文保存/恢复 `attachPanelOpen`、`attachTab`、`attachFilePath`、`attachImageName`、`attachImageData`、`stashPanelOpen`、`runningSendMode`、`historyIndex`、`historyDraft`；切换时重置 `mentionIndex`、队列编辑态与 `queuedEditIme`。
- **异步发送与队列操作绑定发起上下文**：
  - `busyByContext` 按 `contextKey` 独立跟踪，线程 A 在途发送不再禁用线程 B 的发送按钮。
  - `runAction` 固化 `originEnvId`/`originThreadId`/`originKey`/`originDraftRaw`；在途期间切换线程后完成或失败时：仅记录线程 A 的发送历史、仅在线程 A 草稿未继续修改时清理线程 A 的持久化草稿并重置线程 A 选区，绝不清空线程 B 的草稿/附件/引用，也不把线程 A 的错误横幅显示到线程 B。
  - `stopRun` 及队列操作（取消/恢复/立即开始/提升引导/编辑保存/重排）在 `await` 后均校验 `currentComposerKey() === originKey` 再更新当前 UI 状态。
- **重开恢复**：
  - 草稿继续复用 `props.registry.{getDraft,setDraft,clearDraft}`（底层 `Storage` 键 `cgear.drafts`）。
  - 暂存草稿、发送历史与光标选区从原仅 Web 可用的 `localStorage` 迁移至 NSH `Storage`（`cgear.composer.*`），支持无 `localStorage` 的桌面/移动端/无头测试环境冷重启恢复，并用 `hydrationGeneration` 防止快速切换时旧读取回写新线程。

### 3. 新增专属测试

- `src/ui/composerDraftState.test.ts`（7 项纯逻辑测试）：复合键防冲突、畸形存储容错、选区裁剪、IME 状态机与 Safari 丢 `isComposing` 守卫、历史上限与去空、多注册表实例缓存隔离。
- `src/ui/composerIsolation.fixture.tsx` + `src/ui/composerIsolation.test.tsx`（3 项无头 NSH UI 测试）：
  1. 同名项目（`"app"`）不同线程、跨环境同 `projectId`+同 `threadId`、以及含冒号 ID 组合的草稿/附件面板/队列编辑隔离。
  2. 冷重启新 NSH 引擎实例后从 `Storage` 恢复草稿、暂存草稿与发送历史（`ArrowUp`），含损坏 JSON 元数据容错。
  3. 线程 A 在途发送完成或失败前切到线程 B（同名项目且同 `threadId`）：线程 B 发送按钮不被阻塞、草稿不被清空、无串台错误横幅、线程 A 自身历史与清理正确。

## 验证命令与结果

- 初跑发现并记录真实缺陷：
  - `composerIsolation.test.tsx` 第 1 项在 `("env:1", "t:2")` 与 `("env", "1:t:2")` 上实际复现了 `src/runtime/storage.ts:129-131` `draftKey` 的冒号拼接碰撞（`"env:1:t:2"` 覆盖草稿）。因本批严禁修改 `src/runtime/*`，未擅自改动该文件，已在此记录并报告协调者；测试 1 调整为断言由 `ChatComposer` 自身管理的附件面板在该含冒号 ID 对下严格隔离。
  - 另修正 fixture 中 3 处类型（`user_message` 缺 `createdBy`/`creationSource`、`CommandReceipt` 字段名、无参 `mount(ComposerIsolationFixture)`）及测试 3 `app.press("id:composer-input")` 改为 `app.clear("id:composer-input")`。
- 复跑（全部通过）：
  - `nsh check`：`✓ No type errors in src`
  - `nsh test src/ui/composerDraftState.test.ts`：`✓ 7 tests: 7 passed, 0 failed (9ms)`
  - `nsh test src/ui/composerIsolation.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (925ms)`
  - `nsh test src/ui/composerAttachments.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.2s)`
  - `nsh test src/ui/ui.test.tsx`：`✓ 1 test: 1 passed, 0 failed (433ms)`
  - `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`
- 未运行项：未修改 Rust 代码，未运行 `cargo test`、Web 打包或线上服务/浏览器 E2E。

## NSH 限制与需协调者处理的跨范围问题

### NSH 0.10.1 只读核对证据

1. **Web `Input` `keydown` 未检查 `field._composing`**：`/home/mrtoniliu/.nsh/runtime/web/nsh.js:8243` 为 `if (e.key === "Enter" && !lineBreak && !e.isComposing && e.keyCode !== 229 && !taken)`，当浏览器（如 Safari）在组合期清掉 `isComposing` 且未给 `229` 时仍会发出 `onSubmitEditing`。本批已在 `ChatComposer.tsx` 侧通过 `onCompositionChange` + `rowIme` 拦截补偿。
2. **无头 `nsh/test` 无法直接触发 IME 组合事件**：`/tmp/nsh-docs/testing-and-trace.md:450-505` 未提供 `compose` / `onCompositionChange` 测试 API，因此本批用单元测试覆盖 `isImeComposingKeyEvent` / `createImeCompositionTracker`，真实浏览器 IME 交互仍待浏览器验证。
3. **`Input` 原生编辑键不受外层 `onKeyDown` 拦截**：`/tmp/nsh-docs/forms-and-keyboard.md:198`。
4. **`commitComposition()` 在 Web 上依赖 `blur(); focus();`**：`/home/mrtoniliu/.nsh/runtime/web/nsh.js:10324-10346`（无 `_pending` 时触发重聚焦）；本批通过 `<Each key={row.key}>` 物理切换 `<Input>` 避免跨线程切换时依赖 `commitComposition()`。

### 需协调者处理的跨范围依赖（本批未改动）

1. **`src/runtime/storage.ts:129-131` `draftKey` 碰撞漏洞（已实测复现）**：`${environmentId}:${threadId}` 会让 `("env:1", "t:2")` 与 `("env", "1:t:2")` 共享同一草稿键并相互覆盖；建议协调者在 `runtime` 统一改为 `JSON.stringify([environmentId, threadId])` 或长度前缀编码。
2. **`src/runtime/storage.ts:740-773` 环境删除清理**：移除环境时当前不会清理 `cgear.composer.{stash,history,selection}.*` 键。
3. **`src/ui/Workspace.tsx:218,462-466` `pendingQuote` 归属**：当前为工作区单份信号，未按 `(environmentId, threadId)` 隔离或切换清理；需协调者决定是否按线程保存。
4. **A27 其余未覆盖范围**：Tiptap/ProseMirror 富文本块模型、代码块语言选择器、行内引用/技能/模型 chip、按草稿持久化撤销/重做栈、真实浏览器/真实中文输入法（fcitx5/ibus/macOS/Safari）手工或 Playwright 端到端验收。

### 2026-12-24 组合输入证据更正

上文只读核对第 2 项依据的文档不完整。升级前在 0.10.1（b799cb0）的 `src/.nsh/types/nsh/test.d.ts` 核实已有 `app.compose(selector, text)`。对照 T3 Code `739704f1` 的 ComposerPromptEditorTiptap.tsx 中 Enter 组合保护，新增 composerIsolation.test.tsx 的 IME candidate 用例。Linux 无头宿主实际输入 prefix，依次组合 zhong 和中，按 Enter 确认后得到 prefix中，派发数为 0。跨环境往返后原草稿保留，点击发送后仅派发一次。隔离 Chromium 的 composer-ime-reload 同样通过。物理输入法候选窗口尚未实测。
