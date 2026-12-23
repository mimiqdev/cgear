# 阶段 2：结构化多问题键盘选择、焦点衔接、单选自动前进、草稿隔离与防重复（A35 第 1 批）

2026-12-23 主线集成已通过 NSH 问答与审批栏 12 项测试。多题键盘焦点仍需真实浏览器与 macOS 布局验证。

- 日期：2026-12-23
- 基线：`45e16a4`（独立工作树分支 `mmq/76f3718a`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-ui.md#L47`（A35 问答）
- 范围限制：仅修改 `src/ui/ApprovalBar.tsx`、`src/ui/approvalBar.fixture.tsx`、`src/ui/approvalBar.test.tsx`，并新增本记录。未修改 `src/contracts.ts`、schema、服务端 Rust 代码、跨组接口、路线图、`delivery-matrix.md` 或其他任务文件；未接触线上服务或数据库，未重启服务，未再委派。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/apps/web/src/components/chat/ComposerPendingUserInputPanel.tsx`：
    - 折叠/展开（`collapsedQuestionId`、`expanded` 状态，折叠后隐藏选项且停用数字快捷键）。
    - `1`–`9` 数字快捷键；输入框聚焦时裸数字继续输入，改用 `Alt+1..9`（macOS 另支持 `Control+1..9`），键帽提示随输入框焦点在 `1` 与 `Alt+1` / `⌥1` 间切换；排除弹窗/菜单/组合框遮挡与 `repeat`。
    - 单选自动前进（`AUTO_ADVANCE_DELAY_MS = 200`）与乐观选中态（`optimisticSingleSelect`）；切换题目、禁用、折叠或卸载时清理定时器；仅在焦点位于选项内时于前进后将焦点落至下一题选中项或首项，外部焦点不抢占。
    - 方向键移动焦点而不借用会触发自动前进的 `RadioGroup`。
    - 切题后将滚动位置重置到顶部（上游 `key={activeQuestion.id}`）。
  - `T/apps/web/src/components/chat/ComposerPendingUserInputPanel.browser.test.tsx`：焦点在页内按钮 vs 对话框的 `1` 快捷键门控、输入框内 `Alt+1` 与裸数字输入、折叠后停用快捷键、切题滚动归零。
  - `T/apps/web/src/components/chat/ComposerPendingUserInputPanel.navigation.browser.test.tsx`：离开/重载后保留答案与题号、按 `(environmentId, threadId, requestId)` 隔离草稿并仅清理已解决请求、单选自动前进保留选项焦点而不抢占外部焦点。
  - `T/apps/web/src/pendingUserInput.ts`：多题进度归一化与答案解析约定。
- 本地基线 `45e16a4`：
  - `docs/t3/audit/a36-batch1.md`（A36 审批防重复、失败重试、切线防误答、权限门控）。
  - `docs/t3/audit/a55-batch1.md`（A55 Codex MCP 表单筛选元数据、`optional` 题、`minItems`/`maxItems` 校验及显式 `Cancel`/`Decline`）。
  - `src/contracts.ts:695-709,921-942`：`UserInputOption` 仅含 `label`/`description`/`value?`；`UserInputQuestion` 仅含 `id`/`header`/`question`/`options`/`allowCustomAnswer?`/`multiSelect`；`RuntimeRequest` 无 `dismissible`、附件或语音字段。
- NSH 0.10.1（`b799cb0`）文档与无头探测核对：
  - `/tmp/nsh-docs/modules_nsh.md:3252-3271,3427-3439`：`keymap.bind(keystroke, handler, { when: "notEditing" | "always", repeat: false })` 跨桌面/Web/移动端与无头测试统一工作；应用根挂载不可传 `scope: "window"`。
  - `/tmp/nsh-docs/elements.md:565-569`：`onFocusIn`/`onFocusOut` 跟踪容器内焦点进出（实测在容器内兄弟 `<Button>` 间移动不会触发容器 `onFocusOut`）。
  - 无头探针实测发现：`app.keyboard.press("down")` 聚焦 `<Button>` 时**不会**触发父级 `<View role="group">` 的 `onKeyDown`，改用仅在 `optionsFocusWithin()` 为真时绑定的 `keymap.bind("down"|"up"|"left"|"right", ..., { when: "notEditing" })` 后，方向键可稳定驱动焦点移动与切题且离开选项区即解绑。

## 改动内容

### `src/ui/ApprovalBar.tsx`

1. **无冲突键与持久化问答草稿隔离（草稿隔离）**
   - 将 `requestTargetKey` 升级为 `JSON.stringify([environmentId, threadId, requestId])` 并新增 `parseRequestTargetKey`，消除 `\0` 分隔符冲突风险。
   - 在按 `ClientRegistry` 隔离的 `ApprovalTracker` 中新增 `questionDrafts: Map<string, QuestionDraftState>`（保存 `answers`、`step`、`collapsedQuestionId`）与不可变更新/删除辅助函数（继续递增 `revision` 驱动 NSH `computed` 更新）。
   - 切换线程/环境或临时重载快照时保留未解决请求的答案、当前题号与折叠状态；`prune` 仅清理当前环境已加载线程中已非 `pending` 且非 `inFlight` 的请求草稿与尝试状态，其他环境/线程草稿不受影响。
   - 多题体改用 `<Each of={activeQuestionList()} key={(q) => q.id}>` 按题 ID 物理重建，隔离每题的 `<Input>`、IME 状态、撤销栈与选项引用，并在切题时重置内部 `<Scroll style={{ maxHeight: 200 }}>` 到顶部（`scrollTo({ y: 0, animated: false })`）。

2. **结构化多问题键盘选择与单持有者**
   - `ApprovalTracker` 新增 `focusedCardKey`，由 `ApprovalBar` 选举唯一 `activeShortcutCardKey`（优先当前聚焦的待答问题卡，否则为列表中首张待答问题卡），仅持有者绑定数字快捷键并显示键帽提示；卡片解决后自动移交下一张待答问题卡。
   - 非自定义输入聚焦时绑定裸 `1`–`9`（`{ when: "notEditing", repeat: false }`）；自定义输入聚焦时解绑裸数字并绑定 `alt+1..9`（macOS 另绑 `ctrl+1..9`，`{ when: "always", repeat: false }`），键帽提示同步切换为 `Alt+1` / `⌥1`，裸数字继续正常输入文本框。
   - 增加 `isBlockedByOverlay()`，在 Web 存在 `[role="dialog"]` / `[aria-modal="true"]` / `[role="menu"]` / `[role="combobox"]` / `[data-slot$="popup"]` 焦点或遮罩时忽略快捷键。
   - 新增问题头部折叠/展开按钮（`testID="question-toggle-${requestId}"`）：折叠后隐藏选项与输入、显示单行摘要、清理待执行自动前进定时并停用数字快捷键，折叠状态按请求持久化。
   - 修复多选隐藏 bug：此前多选题在输入自定义文本后点击选项未清空 `custom`，导致选项在 UI 与提交中被自定义文本静默覆盖；现切换多选选项时同步清空 `custom`。

3. **上下题焦点与方向键导航**
   - 仅当 `optionsFocusWithin()` 为真且未聚焦自定义输入、未禁用、未折叠时绑定 `down`/`up`（在选项间循环移动焦点而不选中、不触发自动前进）及 `left`/`right`（在上下题间切换并聚焦目标题的选中项或首项）。
   - 将题号圆点升级为可点击/可聚焦 `<Button>`（`testID="question-dot-${requestId}-${idx}"`），支持直接跳题并聚焦目标选项。
   - `setQuestionStep(nextStep, focusTarget)` 在目标题与当前已渲染题相同时直接 `queueMicrotask` 聚焦（修复本轮自测捕获的“点击当前题圆点不触发聚焦”缺陷），跨题时通过 `pendingFocusQuestionId` 在新题挂载后聚焦。
   - 非末题自定义输入按 `Enter` 且本题已有答案时前进至下一题并聚焦；末题按 `Enter` 调用 `submitAnswers()`。
   - `RequestErrorRow` 补充 `role="alert"`。

4. **单选自动前进与防重复**
   - 单选非末题选中后立即写入草稿与 `optimisticSingleSelect`，启动 `200ms` 自动前进定时器；在 `200ms` 内切换选项、手动点击 `Previous`/`Next`/圆点、输入自定义文本、折叠、禁用或卸载时均取消旧定时器，避免连跳两题或切走后被拉回。
   - 自动前进前捕获 `hadQuestionFocus = optionsFocusWithin() || customInputFocused()`：焦点在卡片选项/输入内时前进后聚焦下一题选项（无选项时聚焦自定义输入）；焦点在外部时绝不抢占外部焦点。
   - 末题单选绝不自动提交。
   - 完整保留 A36 `inFlight`/`awaitingSync`/`stale` 锁、幂等 `commandId` 重试、投递失败恢复、权限上限门控，以及 A55 MCP 可选题标注、多选数量区间校验（出错跳回违规题并聚焦）与 `Cancel`/`Decline` 按钮。

### `src/ui/approvalBar.fixture.tsx` 与 `src/ui/approvalBar.test.tsx`

保留全部 7 项既有 A36/A55 用例，新增 5 项隔离 UI 测试：
1. `multi-question keyboard digits, Alt+digit in custom input, collapse guard, and single shortcut owner`
2. `single-select auto-advance coalesces rapid changes and ArrowUp/ArrowDown move focus without selecting`
3. `auto-advance keeps focus on options when answering in options and leaves external focus alone`
4. `multi-question drafts and step isolate across threads/envs and survive snapshot reload while resolved drops only its own`
5. `multi-question prevents duplicate submit while in-flight and preserves MCP min/max constraint navigation`

## 验证命令与结果

- 初跑：`nsh check && nsh test src/ui/approvalBar.test.tsx`
  - 修复 2 处类型错误（`UiIconButton` 无 `expanded` 改用 `<Button>`，`Button` 用 `onFocusIn`）。
  - 首次扩展运行（11 项：9 通过、2 失败）捕获 2 个问题与 1 项 NSH 差异：
    1. 测试 11 复用同一 `thread-mq` 与 `seq: 2` 导致 `EnvironmentStore` 正常丢弃旧快照 → fixture 为 `withMcpConstraint` 改用独立 `thread-mcp-mq` 与递增 `seq`。
    2. `setQuestionStep` 在目标题已挂载（点击当前题圆点）时未触发 `pendingFocusQuestionId` → 改为已渲染同题直接 `queueMicrotask` 聚焦。
    3. NSH 0.10.1 探针证实聚焦 `<Button>` 时 `app.keyboard.press("down")` 不触发父 `<View>` 的 `onKeyDown` → 改为按 `optionsFocusWithin()` 动态绑定 `keymap.bind("down"|"up"|"left"|"right", ..., { when: "notEditing" })`。
- 复跑（全部通过）：
  - `nsh check && nsh test src/ui/approvalBar.test.tsx`：
    - `✓ No type errors in src`
    - `✓ Bundled src/ui/approvalBar.fixture.tsx (289326 B in 30.0 ms)`
    - `✓ 12 tests: 12 passed, 0 failed (6.6s)`
  - `node scripts/check-repo.mjs`：
    - `✓ check-repo passed (5 structural checks, 0 violations)`
  - `nsh test src/ui/ui.test.tsx && nsh test src/ui/logic.test.ts`：
    - `ui.test.tsx`：`✓ 1 test: 1 passed, 0 failed (434ms)`
    - `logic.test.ts`：`✓ 7 tests: 7 passed, 0 failed (34ms)`
- 未运行项：未修改 Rust 代码，未运行 `cargo test`、Web 打包或线上服务/浏览器 E2E。

## 未覆盖项与契约缺口报告（仅报告，未修改契约）

以下缺口依赖共享契约/跨模块接口调整，待协调者统一处理：
1. **问题专属附件草稿与准备等待**：`src/contracts.ts` 的 `UserInputQuestion` 与 `RuntimeRequest` 无问题级附件字段，`ChatComposer` 亦未提供 `questionAttachmentTarget` / 附件准备计数与提交前等待能力（A35 文档所述“每题附带图片/文件草稿并等待准备完成”）。
2. **问题语音草稿关联**：`src/contracts.ts` 无语音草稿契约，且语音输入（B15）属暂缓项。
3. **选项 Markdown 预览（`option.preview`）**：`UserInputOption` 缺少 `preview` 字段，且当前问题卡片使用纯文本 `<Text>` 渲染题干与选项说明。
4. **无回答 Dismiss（`dismissible`）**：`RuntimeRequest` 缺少 `dismissible` 字段；当前仅 MCP 表单保留显式 `Cancel`/`Decline`，普通 `user-input` 未增加无契约支持的 Dismiss 按钮。
5. **结构化约束与默认值契约**：`UserInputQuestion` 缺少 `required`、`minItems`、`maxItems`、`initialAnswer` 等一级字段（当前仅复用 A55 在 `RuntimeRequest.input` 中下发的脱敏 `fields` 元数据）。
6. **未做真实环境验证**：
   - 未在真实 Chromium / macOS / 移动端验证 `Alt+digit` / `Control+digit`（尤其 macOS Option+数字键在 UK/德语等布局产生可打印字符时的避让）与 `isBlockedByOverlay()` 对真实 `Dialog`/`Menu` 的遮挡拦截。
   - 未验证 `ChatComposer` 聚焦输入时 `when: "notEditing"` 与 `ApprovalBar` 联调下的真实键盘行为。
   - 未验证长选项列表滚动后切题归零的真实像素/滚动偏移（无头测试仅验证 `scrollTo({ y: 0, animated: false })` 调用路径不报错）。
   - 未连接真实 `cgear-server` 或真实 Pi / Codex / Antigravity CLI。
   - 待协调者合并后统一更新 `docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/ROADMAP.md` 中 A35 状态。
