# 阶段 2：时间线缩略导航与长历史定位（A37 第 1 批）

2026-12-23 [A24.2](a24-batch1.md) 对照上游 `739704f1`。缩略导航仅对已加载的人工起始输入建点，保留原始索引，跳过同轮追加和自动回传。窗口若从轮次中段开始且没有首条输入，客户端尚不能完整还原 A46 的数据库判定。

## 2026-12-23 主线复核

上游 `739704f1` 的 MessagesTimeline.logic.ts 阈值为 2。上一版静态审计的 6 已更正。NSH 0.10.1 的 elements.md 和 Web 宿主 nsh.js 的 mouseEvent 均支持 onMouseMove、position 和 pressedButton，修正下方独立分支关于不支持移动事件的判断。主线按轨道内连续位置定位，忽略从外部按住鼠标进入的移动。尚未验证完整拖动穿透。

主线用 NSH keymap 处理查找和退出。浏览器最初未响应原生全局快捷键，关闭时也未回焦。Workspace 现向 Timeline 提供当前编辑器引用，按环境与线程共同重置导航状态。隔离 Chromium 通过单轮隐藏、第二轮显示、18 轮中的第 7 轮悬停预览、Home 和 Enter 定位首轮、查找第 18 轮、Escape 恢复编辑器焦点。截图在 `2026-12-23T12-42-55-197Z-5faae65d-0bd1-4de6-9ab4-a470ef551942/timeline-preview.png`。视口范围仍按比例估算，跨页锚点的像素精度未验收。

## 独立分支记录

- 日期：2026-12-23
- 基线：`021a7ab`（独立工作树分支 `mmq/6b666ec3`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-ui.md#L49`（A37 时间线缩略导航）
- 范围限制：仅修改 `src/ui/Timeline.tsx`，新增独立缩略导航逻辑/组件 `src/ui/timelineMinimap.ts`、`src/ui/TimelineMinimap.tsx`，专属测试 `src/ui/timelineMinimap.test.ts`、`src/ui/timelineMinimap.fixture.tsx`、`src/ui/timelineMinimap.test.tsx`，以及本审计记录 `docs/t3/audit/a37-batch1.md`。未修改 `src/runtime/*`、`src/ui/Workspace.tsx`、`.agents/skills/verify/*`、`src/contracts.ts`、schema、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、路线图或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/apps/web/src/components/chat/TimelineMinimap.tsx`：轨道高度缩放、分组刻度（mark merging）、悬停预览卡片、鱼眼宽度变化（distance 0/1/2/other）、上一轮/下一轮按钮（`atEnd` 时禁用下一轮）、焦点态可见环、`ArrowUp`/`ArrowDown`/`Home`/`End`/`Enter`/`Escape` 键盘导航、失去目标按钮禁用态时清理焦点状态。
  - `T/apps/web/src/components/chat/timelineMinimapItems.ts`：每个 `user_message` 形成一个轮次锚点，附带该轮最终非空 `assistant_message` 文本与有界（1500 字符、不截断 UTF-16 代理对）纯文本预览。
  - `T/apps/web/src/components/chat/MessagesTimeline.logic.ts`：`TIMELINE_MINIMAP_MIN_ITEMS = 2`、`TIMELINE_MINIMAP_ITEM_SPACING = 8`、`TIMELINE_MINIMAP_MIN_MARK_SPACING = 5`、`TIMELINE_MINIMAP_TARGET_OFFSET = 24`、`TIMELINE_MINIMAP_PERSISTENT_GUTTER = 48`、`resolveTimelineMinimapMarkCount` / `MarkIndex` / `CurrentIndex` / `isTimelineMinimapTurnVisible` / `resolveTimelineMinimapIndexFromPointer`。
  - `T/apps/web/src/components/chat/MessagesTimeline.tsx`：最小化轨道与滚动位置联动（含 `atEnd` 判定 `<= 1px`）、选择轮次时取消跟随底部并跳转。
- 本地基线（`021a7ab`）：
  - `src/ui/Timeline.tsx`：已有线程内搜索（`searchOpen` / `searchMatchIds` / `goToNextMatch` / `goToPreviousMatch`）、`loadEarlier` 分页、`requestedItemId` 跨页定位与工作组展开、选区引用；缺缩略导航轨道，且搜索切换匹配仅更新高亮环未滚入视口、关闭搜索未尝试恢复焦点、`loadEarlier` 手动加载更早消息未记录分页锚点。
- **日期校正（2026-12-23）**：`docs/t3/audit/review-ui.md#L49` 文字记录为“6 项以上才显示”，但对照上游 `739704f1` 源码 `MessagesTimeline.logic.ts:334` 实为 `export const TIMELINE_MINIMAP_MIN_ITEMS = 2;`。本批按 `AGENTS.md` 与上游 `739704f1` 1:1 对齐采用 `TIMELINE_MINIMAP_MIN_ITEMS = 2`（单轮线程不显示、2 轮及以上显示）。

## 改动内容

### 1. 新增纯逻辑模块 `src/ui/timelineMinimap.ts`

- 常量与类型对齐上游 `739704f1`：`TIMELINE_MINIMAP_MIN_ITEMS`（2）、`ITEM_SPACING`（8）、`MIN_MARK_SPACING`（5）、`TARGET_OFFSET`（24）、`PERSISTENT_GUTTER`（48）、`MIN_HEIGHT`（64）、`DEFAULT_MAX_HEIGHT`（360）、`VERTICAL_CHROME`（236）、`MAX_PREVIEW_CHARS`（1500）。
- `deriveTimelineMinimapItems`：按 `user_message` 派生轮次列表，空文本有附件时回退为附件名或 `N attachments`，并取该轮下一条用户消息之前的最后一条非空 `assistant_message` 作为回复摘要。
- `markdownToPreviewText` / `resolveTimelineMinimapPreview`：轻量纯函数去除常见 Markdown 标记（围栏代码标记、标题、GitHub alert 标记、图片/链接语法、行内代码/粗斜体/删除线、引用/列表前缀），先按 1500 字符安全截断（不切开代理对）再扫描，空用户文本回退 `"User message"`。
- `resolveTimelineMinimapHeight`、`resolveTimelineMinimapMarkCount`、`resolveTimelineMinimapMarkIndex`、`buildTimelineMinimapMarks`：轨道高度不足时合并相邻轮次到同一刻度条，保留每个刻度的 `itemIndices`、`itemIds`、`primaryItemIndex` 与 `count`，避免长历史丢锚点。
- `resolveTimelineMinimapIndexFromPointer`、`isTimelineMinimapTurnInView`、`resolveTimelineMinimapMarkInView`、`resolveTimelineMinimapCurrentIndex`（二分查找）、`resolveTimelineMinimapNavigationTargets`、`moveTimelineMinimapActiveIndex`、`resolveTimelineMinimapHasPersistentGutter`。
- `estimateTimelineVisibleRange`：在跨平台 NSH `Scroll` 不暴露逐行 DOM 矩形的条件下，基于 `ScrollEvent` 的 `offset.y` / `size.height` / `contentSize.height` 估算当前可见条目索引区间。

### 2. 新增独立缩略导航组件 `src/ui/TimelineMinimap.tsx`

- 轨道采用固定宽度 `28px` 叠加层（无文档流占位）；小于 2 轮时完全隐藏。
- 分组刻度条：渲染 `buildTimelineMinimapMarks` 产出的刻度，按视口命中态显示 `bg-foreground/75`，按活动项距离呈现鱼眼宽度（24 / 16 / 10 / 8，分组条为 11），每条支持 `onMouseEnter` 悬停预览与 `onPress` 点击定位。
- 悬停/键盘预览卡片（`timeline-minimap-preview`）：单行截断用户消息 + 最大高度 `48px` 溢出隐藏的三行助手摘要 + `Turn X of Y`（分组时附加 `· grouped A–B`）。
- 上一条/下一轮按钮（`timeline-minimap-prev`、`timeline-minimap-next`）：`atEnd` 时禁用下一轮；`effect` 监测目标变为禁用时清理焦点态（对齐上游无 blur 事件场景）。
- 键盘导航（`timeline-minimap-rail`）：真实 `nsh/base` `<Button>` 提供 Tab 焦点与 `onFocusIn` / `onFocusOut`；聚焦期间通过 NSH 官方 `keymap.bind(..., { when: "notEditing" })` 绑定 `up`、`down`、`home`、`end`、`enter`、`space`、`escape`，并在 `effect` 返回函数中解绑，确保不与输入框或搜索栏抢键；`Escape` 仅在预览打开时关闭预览并回调 `onEscapePreview`。
- `resetKey` 变化（切换线程）时立即清空 `activeIndex`、`hoveredControl`、`focusedControl`。

### 3. 更新 `src/ui/Timeline.tsx`

- 在 `<Scroll>` 之前以绝对定位容器挂载 `<TimelineMinimap>`（`props.embedded !== true` 时启用，避免嵌入侧栏窄窗遮挡正文）。
- `handleScroll` 同步更新 `stickToBottom`、`minimapAtEnd`（`distanceFromBottom <= 1`）、`minimapContainerHeight`、`minimapSideGutter`、可见范围与 `minimapCurrentIndex`。
- `handleMinimapSelect`：取消 `stickToBottom` 与待处理分页锚点，立即同步 `minimapCurrentIndex`/`minimapAtEnd`/可见范围，展开所属折叠工作组（若有），调用 `reveal({ vertical: "start", animated: true })` 并给予 2.2s 高亮环。
- **搜索修复（回应 `review-ui.md#L49`）**：抽离 `scrollItemIntoView`；在 `goToNextMatch`、`goToPreviousMatch` 及 `searchOpen`/`activeSearchMatchId` 变化 `effect` 中将活动匹配滚入视口居中（并自动展开所属工作组）；`openSearch` 记录打开前的浏览器 `activeElement`，`closeSearch` 时安全尝试恢复焦点。
- **分页锚点保留**：手动点击 `Load earlier messages`（`untilItemId === undefined`）时记录 `pendingPaginationAnchor`（当前最早加载条目 ID 与 `prevCount`）；当同线程 items 增长且无 `requestedItemId` 时，关闭跟随底部并将锚点条目 `reveal({ vertical: "start", animated: false })`。
- **Escape 协同与切线程隔离**：`onGlobalKeyDown` 对 `event.defaultPrevented === true` 与 `minimapConsumedEscape` 让位，避免按 `Escape` 收起预览时误关搜索或引用条；切换线程时重置全部 minimap 状态、`pendingPaginationAnchor`、`savedFocusBeforeSearch`、`minimapConsumedEscape` 并清理全部定时器（含 `searchScrollTimer`、`anchorScrollTimer`、`escapePreviewTimer`）。

### 4. 新增专属测试

- `src/ui/timelineMinimap.test.ts`（7 项纯逻辑测试）：最小显示阈值、轮次派生与附件回退、Markdown 预览与代理对截断、长历史分组（80 轮→21 组且保留全部 ID）、指针位置映射、视口命中/当前轮/上下目标/键盘钳制、滚动可见区间估算。
- `src/ui/timelineMinimap.fixture.tsx` + `src/ui/timelineMinimap.test.tsx`（3 项无头 NSH UI 测试）：
  1. 完整 `<Timeline>`：单轮隐藏、90 轮（`height: 560`）显示并验证分组刻度（`mark-0` 可见、`mark-89` 不存在）、`embedded` 切换隐藏与恢复。
  2. 完整 `<Timeline>`：跨 `t-short` / `t-long` / `t-paged` 切线程隔离、点击 `timeline-load-earlier` 加载更早消息后保留 `Paged question 11` 与缩略导航。
  3. 独立 `<TimelineMinimap>`（`platform: "web"`）：真实 `Tab` 聚焦 `timeline-minimap-rail` 展示预览卡片，`Home` / `ArrowDown` / `End` / `ArrowUp` / `Enter` 定位、`Escape` 收起预览并触发 `onEscapePreview`、上一条/下一轮按钮步进、`resetKey` 切换清空预览。

## 验证命令与结果

初跑过程中发现并修复 3 处与 NSH 0.10.1 真实 API/行为相关的缺陷：
1. `Button` 焦点属性为 `onFocusIn` / `onFocusOut`（非 `onFocus` / `onBlur`）；`Text` 无 `numberOfLines`（改用 `truncate` 与 `maxHeight: 48` + `overflow-hidden`）；`KeyEvent` 无 `preventDefault`/`stopPropagation`。
2. `Button` 不接受 `onKeyDown`，改用 `effect` 内 `keymap.bind(..., { when: "notEditing" })` 并在返回清理函数中解绑，实测打通 `Home`/`End`/`ArrowUp`/`ArrowDown`/`Enter`/`Space`/`Escape`。
3. 无头测试发现 NSH 的 `Tab` 顺序会先遍历 `<Scroll>` 内子控件再到达 `absolute` 叠加层（见下方未覆盖项）。

复跑全部通过：
- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/timelineMinimap.test.ts`：`✓ 7 tests: 7 passed, 0 failed (9ms)`
- `nsh test src/ui/timelineMinimap.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (663ms)`
- `nsh test src/ui/ui.test.tsx`：`✓ 1 test: 1 passed, 0 failed (446ms)`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包或真实 Chromium 浏览器 E2E。

## 未覆盖项与剩余依赖

1. **真实 Chromium 鼠标悬停/指针拖动定位与像素级滚动锚点验证**：无头 `nsh/test` 无法发送连续 `mousemove`/拖动事件，也无法断言真实像素 `scrollTop` 在 `loadEarlier`、搜索 `goToNextMatch`/`goToPreviousMatch` 和 `closeSearch` 焦点恢复后的精确值；需协调者集成后补充 Web 浏览器实测。
2. **NSH 0.10.1 焦点遍历顺序观察**：在实测（`Timeline` + `Scroll` + `absolute` 叠加层）中，NSH 对 `<Scroll>` 后代按钮的 forward `Tab` 优先级高于同级 `absolute` 叠加层，即使 JSX 中叠加层位于 `<Scroll>` 之前。长历史线程从页面顶部正向 `Tab` 需经过消息操作按钮才到达 `TimelineMinimap`；后续如需在长线程中一键直达，可考虑由协调者统一规划全局快捷键（对齐 A12 快捷键配置，不自行虚构未登记快捷键）。
3. **跨页拖动 / 精确逐行 DOM 测量**：当前 `estimateTimelineVisibleRange` 基于 `ScrollEvent` 比例估算（跨平台安全、无 DOM 依赖），在各轮高度差异极大时高亮进度条存在误差；待 NSH 暴露逐行布局度量后可替换为精确行范围（对齐上游 `resolveTimelineMinimapVisibleRange`）。
4. **指针拖动穿透（pass-through）**：上游在按住鼠标从正文拖过轨道时开启 `pointer-events-none` 防止误触；NSH 0.10.1 `View` 暂未暴露 `onMouseMove` / `buttons` 位掩码，本批未实现拖动穿透与轨道内平滑拖动预览。
5. **共享矩阵与路线图**：`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md` 由协调者统一维护，本批未改动（同时建议协调者同步校正 `review-ui.md#L49` 中“6 项以上才显示”的过时表述为上游 `739704f1` 实际的 `2` 项）。
