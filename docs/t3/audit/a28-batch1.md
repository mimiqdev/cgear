# 阶段 2：可执行 `/goal`、`/compact` 命令补全与光标级 `@` 文件补全（A28 第 1 批）

2026-12-23 主线集成。隔离 Chromium `--composer` 21 步通过，证据目录 `2026-12-23T12-26-05-138Z-770b8d42-e8af-4f05-9bd5-3e878632b022`。Enter 补全 /goal、向下后 Tab 补全 /compact、Escape 保留 /g，均保持焦点且未派发消息。物理输入法和服务商技能仍待验收。

- 日期：2026-12-23
- 基线：`45e16a4`（独立工作树分支 `mmq/78a94c43`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-ui.md#L40`（A28 补全）
- 范围限制：仅修改 `src/ui/ChatComposer.tsx`，新增独立辅助模块 `src/ui/composerCompletion.ts`、专属测试 `src/ui/composerCompletion.test.ts` / `src/ui/composerCompletion.fixture.tsx` / `src/ui/composerCompletion.test.tsx`，以及本审计记录。未修改 `src/runtime/*`、`.agents/skills/verify/*`、`src/contracts.ts`、schema、`docs/t3/audit/delivery-matrix.md`、路线图或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/packages/shared/src/composerTrigger.ts:74-224`：`isPathWord`（词内出现第二个 `/` 或 `\` 视为路径而非斜杠命令）、`isLineReferenceQuery`（忽略 `@file:12-20` 行引用）、全角标点后触发 `@`、`rangeStart`/`rangeEnd` 基于光标位置切分。
  - `T/apps/web/src/composer-logic.ts:252-270`：`extendReplacementRangeForTrailingSpace`，当插入文本以空格结尾且 `text[rangeEnd]` 也是空格时吞掉一个空格，避免双空格。
  - `T/apps/web/src/components/chat/composerMenuHighlight.ts:1-20`：`resolveComposerMenuActiveItemId`，搜索键不变且原项仍存在时保持高亮，否则回退首项。
  - `T/apps/web/src/components/chat/composerSlashCommandSearch.ts:1-116`：命令检索按精确/前缀/词边界/子串评分排序。
  - `T/apps/web/src/components/chat/ChatComposer.tsx:1556-1615,2660-2770`：斜杠命令按提示词起始位置与附件/上下文状态控制可见性；选择 `/command` 后插入 `/${name} ` 并吞掉尾部单个空格。
  - `T/apps/web/src/components/chat/ComposerCommandMenu.tsx`、`useComposerMenuItems.ts`：补全菜单 `aria-selected` 语义、分组/图标/描述与能力过滤。
- 本地后端真实可执行语义（`45e16a4`）：
  - `crates/cgear-core/src/orchestrator.rs:3590-3625`：`parse_goal_command`（支持 `/goal`、`edit`、`clear`、`pause`、`resume`、`<objective>`）与 `parse_compact_command`（支持 `/compact` 及可选摘要备注 `/compact <note>`）。
  - `crates/cgear-core/src/orchestrator.rs:5240-5425`：`RunSendMessage` 仅在 `attachments.is_empty()`、线程未归档且未处于交接锁定（`offered` / `transferring` / `released`）时解析 `/goal` 与 `/compact`；其中 `/goal pause`、`resume`、`clear` 与裸 `/goal` 不创建新运行。
  - `crates/cgear-core/src/orchestrator.rs:3693-3750`：`compaction_blocker_reason` 在 `running` / `waiting_approval`、`active_run_id` 非空、`pending_request_count > 0`、存在 `running` / `queued` 运行、归档或交接锁定时拒绝压缩。
  - `crates/cgear-core/src/orchestrator.rs:6186-6197`：斜杠命令不能用于 `steer`（引导活跃回合）。
- **与上游的有意差异**：C-Gear 的 `/compact` 允许携带可选摘要备注（`parse_compact_command`），因此提示词起始位置的 `/compact` 在后方已有草稿文本时仍保持可见并保留后方备注；不虚构未接通的 `/model`、`/secret`、`/side`、`/btw`、`/fork`、`/clear`、`$` 技能或 `#` PR 补全。
- 既有浏览器验证兼容性（`.agents/skills/verify/scripts/composer.mjs:167-184`）：保留 `testID="composer-mention-list"`、`accessibilityLabel="Dismiss mention suggestions"`、文件行 `role="button"` + `accessibilityLabel={item.path}` 及 `@path ` 插入格式。

## 改动内容

### 1. 新增独立辅助模块 `src/ui/composerCompletion.ts`

- **`detectComposerCompletionTrigger`**：按光标位置检测 `/` 命令（含提示词起始 `/goal ` 的子命令参数模式）与 `@` 文件引用（支持全角标点后触发，忽略 `@file:12-20`、路径词 `/src/a.ts`、句中 `/`、非折叠选区及带额外目标文本的 `/goal pa ship it`）。
- **`applyComposerCompletion` / `extendReplacementRangeForTrailingSpace`**：仅替换 `[rangeStart, adjustedEnd)`，完整保留光标前后的其余草稿文本；以空格结尾的插入文本吞掉紧邻的单个空格避免双空格。`/goal ` 与 `/compact ` 结尾带空格便于继续输入目标/备注；`/goal pause`、`/goal resume`、`/goal clear` 不加尾随空格，避免被 `parse_goal_command` 误当成目标文本。
- **`inferCursorAfterTextChange`**：当 `onChange` 先于 `onSelectionChange` 到达（或无头测试仅触发 `onChange`）时，优先按折叠光标处的单次连续增删推断新光标位置，再回退公共前后缀算法，正确处理重复字符与整段填充。
- **`getAvailableSlashCommands`**：严格对齐 `orchestrator.rs` 作用域与可用能力：
  - 仅包含真实可执行的 `/goal`、`/goal pause`、`/goal resume`、`/goal clear`、`/compact`。
  - 线程为空、已归档、交接锁定（`offered` / `transferring` / `released`）、存在附件或存在待引用片段（`ChatComposer` 会前置 `> `）时隐藏全部斜杠命令。
  - 运行中且处于 `steer` 模式时隐藏全部斜杠命令（避免误发 `runSteer`）；运行中且处于 `queue` 模式时仅展示 `/goal` 及其状态匹配子命令，隐藏 `/compact`。
  - 空闲但存在 `activeRunId`、`pendingRequestCount > 0` 或 `queued`/`running` 运行时隐藏 `/compact`，保留 `/goal`。
  - `/goal` 子命令按当前 `thread.goal?.status` 过滤：`active` 仅示 `pause`/`clear`；`paused` 仅示 `resume`/`clear`；`completed`/`cancelled` 仅示 `clear`；无目标时不示子命令。
  - 按精确/前缀/词边界/子串评分排序；未知命令返回 `[]`。
- **`resolveCompletionActiveIndex` / `computeCompletionScrollOffset` / `dismissedCompletionToken` / `completionSearchKey`**：搜索键稳定时保留高亮项、变化或移除时回退首项；上下方向键均保证活动行滚入 176px 视口；按 `${text}\0${cursor}\0${kind}:${rangeStart}` 记录关闭状态。

### 2. 更新 `src/ui/ChatComposer.tsx`

- 用 `composerCompletion.ts` 统一驱动 `@` 文件与 `/` 命令补全菜单，保留既有 `composer-mention-list` 契约与 `target` / `minimize2` / `folder` / `fileCode` 图标。
- 行项补齐 `accessibilityState={{ selected }}` 与语义 `testID`（`composer-command-goal`、`composer-command-goal-pause`、`composer-command-goal-resume`、`composer-command-goal-clear`、`composer-command-compact`），展示命令名、状态自适应描述与作用域标签。
- 接入 `composerSelection` 与 `inferCursorAfterTextChange`；接受补全时同步更新 `latestRowDraft`、`composerSelection`、持久化选区并经 `queueMicrotask` 调用 `setSelection`，仅在失焦时（如鼠标点击补全项）调用 `focus()` 恢复焦点。
- **防误发与防重开**：
  - `keymap.bind`（`up`、`down`、`tab`、`enter`、`escape`）在 `imeComposing()` 为真时整体解绑，确保方向键、Tab、Enter、Escape 交给 IME 候选窗；`submitFromKeyboard` 继续拦截组合态与打开态菜单（含文件搜索加载中）。
  - 选择非目录项（包括 `/goal `）后按结果文本与光标记录 `dismissedCompletionKey`，防止选中 `/goal` 插入 `"/goal "` 后立刻自动弹出 `/goal pause` 导致下次 Enter 误改写。
  - 修复原 `moveMention` 仅向下滚动不向上滚动的缺陷；目录项接受后保持菜单打开便于继续下钻；切换线程/环境时完整重置补全状态。
  - 未知命令（如 `/nonexistent`）不弹出虚构项，不阻塞正常发送。

### 3. 新增专属测试

- `src/ui/composerCompletion.test.ts`（5 项纯逻辑测试）：触发检测（光标位置、路径/行引用/选区排除、`/goal` 子命令边界、全角标点）、光标插入与草稿保留/防双空格、全作用域能力矩阵（无目标/active/paused/completed、运行 queue vs steer、排队/待答/归档/交接锁定/附件/引用、未知命令）、重复字符与整段填充光标推断、高亮稳定/关闭键/双向滚动计算。
- `src/ui/composerCompletion.fixture.tsx` + `src/ui/composerCompletion.test.tsx`（3 项无头 NSH UI 测试）：
  1. 空闲/active/paused 目标线程下的 `/goal` 与 `/compact` 补全、ArrowDown/Tab/Enter/Escape 交互、`Enter` 选中 `/goal` 不自动重开、`/goal p` 补全为 `/goal pause` 无尾随空格且全程零误发。
  2. 引用、附件、排队运行、待答请求、归档线程、运行中 `steer` 切 `queue` 作用域验证。
  3. `@probe` 文件补全 ArrowUp/Tab、ArrowDown/Enter、Escape 保持零误发；鼠标点击 `/compact` 补全零误发；`/nonexistent` 不拦截 Enter 正常派发。

## 验证命令与结果

- 初跑发现并修复 2 处真实问题：
  1. `ChatComposer.tsx` 3 处 `CompletionEntry` 判别联合收窄报错，已通过局部变量收窄修复。
  2. `inferCursorAfterTextChange` 在 `("hello world", "hello @g world", { start: 5, end: 5 })` 下因公共前缀吞掉前导空格导致返回 `9` 而非 `8`；已调整为优先检查旧折叠光标处的单次连续增删。
  3. 测试 fixture 中 `ThreadLineage`/`ThreadDetail`/`pairAndConnect`/`fetchFiles` mock 形状对齐 `src/contracts.ts` 与 `src/runtime/rpcClient.ts`。
- 复跑（全部通过）：
  - `nsh check`：`✓ No type errors in src`
  - `nsh test src/ui/composerCompletion.test.ts`：`✓ 5 tests: 5 passed, 0 failed (10ms)`
  - `nsh test src/ui/composerCompletion.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.0s)`
  - `nsh test src/ui/composerDraftState.test.ts`：`✓ 8 tests: 8 passed, 0 failed (11ms)`
  - `nsh test src/ui/composerIsolation.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (967ms)`
  - `nsh test src/ui/composerAttachments.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (1.3s)`
  - `nsh test src/ui/ui.test.tsx`：`✓ 1 test: 1 passed, 0 failed (427ms)`
  - `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`
- 未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包与 Chromium E2E（`drive.mjs --composer` 留待协调者集成后跑）。

## 未覆盖项与剩余依赖

1. **真实浏览器 / 物理输入法验收**：无头 `nsh/test` 无法发送原生 IME 组合事件，也无法在 `composer-input` 上模拟光标位于文本中段的真实键入与 `document.activeElement` 断言；需协调者集成后执行 `node .agents/skills/verify/scripts/drive.mjs --composer` 并补充斜杠命令/中段光标/IME 组合期间补全不抢键的浏览器实测。
2. **供应商技能与原生斜杠命令（A28 后续批次）**：`src/contracts.ts`、`ProviderInstanceDescriptor` 及服务端接口当前未暴露随 `cwd` 刷新的技能目录（`skills`）与供应商原生斜杠命令（`slashCommands`）；需后端/契约先补齐后，UI 再接入 `$` / `/skill:` 与供应商命令补全。
3. **模型 / 线程 / 环境 / PR 引用补全**：当前无对应契约与时间线渲染 chip 支持，本批未虚构。
4. **运行中 `steer` 模式下的 `/goal` 命令**：目前 UI 在 `steer` 模式隐藏 `/goal` 以避免误发为引导消息；若希望运行中无需手动切回 `queue` 即可直接执行 `/goal pause`/`resume`/`clear`/`status`，需后续单独评估 `ChatComposer` 的发送路由策略。
5. **共享矩阵与路线图更新**：`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md` 由协调者统一维护，本批未改动。
