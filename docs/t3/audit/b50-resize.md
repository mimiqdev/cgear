# B50 浏览器视口八方向拖拽与键盘调整 · 2026-12-24

- 上游参考：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（已核对 `git -C /tmp/t3code rev-parse HEAD`）
- NSH 版本：`nsh 0.11.0 (02c8f4f)`
- 范围：仅修改 `src/ui/PreviewPanel.tsx`、`src/ui/previewViewport.ts`、`src/ui/previewViewport.test.ts`、`src/ui/previewPanel.test.tsx`，并新增本记录。复用既有 `src/ui/previewPanel.fixture.tsx`（未改）。未修改共享契约、`schema.sql`、runtime、共享文档、verify、依赖或其他模块。
- 验证均在独立工作树执行；未接触线上服务、真实配置或数据库，未重启，未再委派。

## 1. 上游核对

| 上游文件 | 关键行为 | 本地落点 |
| --- | --- | --- |
| `apps/web/src/browser/BrowserViewportResizeHandles.tsx` | 每条手柄是真实 `<button type="button">`，`aria-label` 为“Resize browser viewport from … Use arrow keys to resize.”；10px 宽轨道；边/角分别使用 `ew-resize` / `ns-resize` / `nesw-resize` / `nwse-resize` 光标；hover、active、focus-visible 反馈；角落手柄 `z-30`；`onPointerDown` / `onKeyDown` 带方向。 | `PreviewPanel.tsx` 的 `PREVIEW_VIEWPORT_RESIZE_HANDLE_DEFINITIONS`、`previewViewportResizeHandleStyle`、`PreviewViewportResizeHandle`、`PreviewViewportResizeHandles`。本地工具栏位于视口舞台之外，因此预留四边轨道并暴露全部 8 个方向（north/northeast/east/southeast/south/southwest/west/northwest）；手柄采用 `role="button"`、`focusable`、对应光标、握柄与激活态，标签文案沿用上游。 |
| `apps/web/src/browser/useBrowserViewportResize.ts` | 按下时捕获起点逻辑宽高；移动时按 `dragZoomFactor = zoomFactor * layout.viewportScale` 调用轨道缩放；松手才提交 `freeform`；尺寸未变不提交（保留预设）；取消/源变更/卸载清理拖拽；键盘方向键按 10/50 逻辑像素步进并保持比例锁；`fill` 模式不处理；`handleResizeKeyDown` 使用 `event.preventDefault/stopPropagation`。 | `PreviewPanel.tsx` 的 `drag` 状态、`shouldStartResize/startResize/moveResize/releaseResize/cancelResize`、`handleResizeKeyDown`。用 NSH 响应者事件（`onStartShouldSetResponder`、`onResponderGrant/Move/Release/Terminate`）替代指针捕获；grant 返回 `true` 阻止周围原生滚动，拒绝 termination 转移；`onResponderTerminate` 取消而不提交；`applyFixed` / `applyFill` / `close` / 行 `cleanup` 清理拖拽；事件与卸载后的回调检查 `controller.signal.aborted`。键盘经 NSH `focusable` + `captureKeys` 接收方向键与 `Shift+方向键`，`isComposing` 和额外修饰键被忽略，尺寸更新后焦点留在原手柄。 |
| `apps/web/src/browser/browserViewportLayout.ts` | `resizeFromEndRail` / `resizeFromStartRail` 在视口居中布局下，轨道碰到可用区域边界前按双倍指针增量增长、碰到后按 1:1 增长；`resizeFreeformViewport` 按缩放因子换算指针增量；最小/最大尺寸与最大面积钳制、比例锁 `resizeAtAspectRatio`；固定布局等比缩小且不放大；`resolveBrowserDeviceViewportArea` 为轨道留空间。 | `previewViewport.ts` 的 `PREVIEW_VIEWPORT_RESIZE_RAIL_SIZE`、`resolvePreviewViewportResizeArea`、`resizeFromEndRail`、`resizeFromStartRail`、`resizePreviewViewportFromRail`、`resizePreviewViewportByKey`；`resizePreviewFreeformViewport` 增加可选 `zoomFactor` 并在缩放坐标中除以它；`resolvePreviewViewportLayout` 为固定视口四边各预留 10px 轨道；`fill` 仍铺满且隐藏手柄。 |
| `apps/web/src/browser/HostedBrowserWebview.tsx` | 仅固定视口显示手柄；拖拽中展示 `宽 × 高` 浮层；布局和页面样式读取拖拽预览视口；调整只改变布局属性，不改变 WebView 的 `src`、键或权限属性。 | `PreviewPanel.tsx` 的 `effectiveViewport` 计算拖拽预览；`preview-viewport-host` 在固定模式加 10px 内边距，`preview-viewport-stage` 相对定位并包裹 `preview-viewport-frame` 与手柄；拖拽中显示 `preview-viewport-resize-badge`；`frames` key 仅在导航/打开时变化，调整不调用 `navigate`、不改 `src`/`allowOrigin`/`incognito`，不重建 WebView。 |
| `apps/web/src/browser/browserViewportLayout.test.ts` | 三条轨道居中边界用例。 | `previewViewport.test.ts` 新增 `resizePreviewViewportFromRail` 八方向、缩放坐标、比例锁、最小/最大尺寸与面积钳制用例，以及键盘映射用例。 |

## 2. 实现摘要

### 2.1 `src/ui/previewViewport.ts`

- 新增 `PREVIEW_VIEWPORT_RESIZE_RAIL_SIZE = 10` 与 `resolvePreviewViewportResizeArea`：固定视口可用区域扣除四边轨道；`resolvePreviewViewportLayout` 在该可用区域内等比缩小且不放大，`fill` 布局不变；未测量容器保持逻辑尺寸与 `scale=1`。
- `resizePreviewFreeformViewport` 支持可选 `zoomFactor`（默认 1），指针增量除以规范化的缩放因子；保留原有方向、比例锁、最小/最大尺寸、最大面积钳制。
- 移植 `resizePreviewViewportFromRail` 的居中轨道数学与缩放换算，覆盖全部 8 个方向。
- 新增 `resizePreviewViewportByKey`：方向键按 10（`Shift` 50）主机点步进并除以缩放因子，按方向决定宽/高轴，与上游键盘步进一致；非对应轴按键或非方向键返回 `null`。

### 2.2 `src/ui/PreviewPanel.tsx`

- 八个方向手柄：`role="button"`、`focusable={true}`、`captureKeys` 捕获方向键与 `Shift+方向键`、`accessibilityLabel` 使用上游文案加 “Use arrow keys to resize.”、`accessibilityHint`、对应光标与握柄/激活样式。
- 指针拖拽：按下记录起点逻辑尺寸、指针位置、可用区域与 `layout.scale`；移动时以纯函数计算并更新 `drag` 预览信号；松手仅在尺寸改变时提交 `freeform`（保留当前比例锁），未改变则保持原预设。拖拽中显示尺寸浮层，取消/失权/断线/卸载清除状态。
- 键盘调整：聚焦手柄后用方向键按方向调整对应宽/高轴，`Shift` 加速，保持当前比例锁与尺寸校验；调整前提交草稿，调整后保持手柄焦点。`fill` 模式不渲染手柄且不响应。
- 布局保持：固定模式在宿主内为四边轨道预留 10px，舞台尺寸来自布局纯函数；窄屏/旋转/比例锁/尺寸钳下来自同一布局与校验路径；`preview-viewport-frame` / `preview-page` 的 `testID` 保持不变。
- 旋转、比例锁、尺寸输入、预设/Custom/Fit、草稿提交、权限与连接状态门控、断线/换线程销毁行为保持不变。

### 2.3 测试

- `src/ui/previewViewport.test.ts`（6 项）：
  1. 上游预设目录顺序与字段；
  2. fill / 预设横竖屏 / custom / 旋转与标签；
  3. 尺寸解析、比例锁、草稿同步与钳制；
  4. 轨道 8 方向居中边界、缩放坐标、面积/最小尺寸钳制；
  5. 键盘方向键/Shift/比例锁/缩放换算；
  6. 轨道预留布局、未测量回退与工具栏断点。
- `src/ui/previewPanel.test.tsx`（8 项，新增 4 项）：
  1. 既有换线程/断线/撤权销毁且不自动重开；
  2. 既有预设、旋转、锁定尺寸、非法输入回退与适配布局；
  3. 既有 390px 窄屏工具栏回流；
  4. 既有 URL 限制、脚本过滤、`mod+l` 焦点域与关闭回焦；
  5. 新增：固定模式渲染 8 个手柄（角色、文案、边缘位置、在宿主内不裁剪），逐个方向拖拽到与纯函数一致的尺寸且地址/页面保留；Fit 后隐藏手柄；预设拖拽实时显示尺寸浮层并在松手后转为 Custom，未重新打开页面；比例锁拖拽与最小宽度钳制；
  6. 新增：聚焦手柄后方向键/Shift 调整、方向轴约束、额外修饰键与 Enter 不改变尺寸、焦点保持、比例锁下键盘调整；
  7. 新增：390px 窄屏 + iPhone SE 适配缩放下 8 个手柄均在面板/宿主内不裁剪，拖拽坐标按 `layout.scale` 换算，旋转及跨 960px 断点后手柄仍可达；
  8. 新增：拖拽中触发断线立即销毁页面、手柄与浮层，松手不提交；重连后恢复 fill 且不显示手柄/页面；打开固定视口后撤权立即销毁；重新授权不自动重开；再次打开固定视口后换线程销毁。
- `src/ui/previewTarget.test.ts` 原有 2 项继续通过（未修改）。

## 3. 验证

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/previewViewport.test.ts src/ui/previewPanel.test.tsx src/ui/previewTarget.test.ts` | 通过：**16 passed, 0 failed**（6 + 8 + 2） |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `git diff --check` | 通过，无空白错误 |

未运行完整 `nsh test`、Web 打包、真实 Chromium/原生宿主端到端或 Rust 测试。

## 4. 已知差异与缺口

1. **视口模拟与缩放 UI**：本地仍为直接布局 NSH `WebView` 的预览，不是上游远程 guest 视口；拖拽和键盘只改变本地面板布局尺寸。虽然纯函数与拖拽路径支持 `zoomFactor`/布局缩放坐标，本面板未新增浏览器缩放控件或设备 DPR/UA/触摸模拟；调整结果只保存在当前面板行，不持久化到会话/标签，断线、撤权或换线程后回到 fill。
2. **手柄方向与上游布局差异**：上游设备工具栏占据视口顶部，`BrowserViewportResizeHandles` 只渲染西/东/南/西南/东南 5 个手柄；本地工具栏在舞台外，为使八个方向都可拖拽而预留四边轨道并渲染全部 8 个手柄（含北边与两个上角）。握柄图形、激活底色与尺寸浮层按上游布局意图自绘，未做像素截图比对。
3. **键盘焦点验证边界**：无头验证从尺寸输入聚焦后 Tab 进入手柄，覆盖方向键、`Shift`、比例锁、额外修饰键与 `Enter`；未在真实浏览器/桌面实机验证从 Select 弹层返回后的完整 Tab 顺序、VoiceOver/TalkBack 等辅助技术朗读与按键动作，也未验证真实触屏的 `pointercancel` / 多指取消路径（实现已接 `onResponderTerminate` 与失权/卸载清理，测试覆盖拖拽中断线销毁）。
4. **不重建页面的验证边界**：无头环境 `WebView.onLoad` 未在测试中结算，`Loading…` 初始文本会保留，不能以其消失作为未导航证据；测试改为断言拖拽/键盘/旋转期间地址不变、页面节点仍在且尺寸正确，结合代码路径确认调整不调用 `navigate`、不修改 `frames` 键、`src`、`allowOrigin` 或 `incognito`。真实 iframe/WebView 在交互中的重排、指针命中与合成器表现仍需隔离 Chromium 或原生宿主验证。

## 2026-12-24 主线联验

隔离服务与 Chromium 执行 `drive.mjs --approval` 通过 136 步。读取实际 iframe 内部尺寸，旋转后 480×320，东侧手柄 ArrowRight 后 490×320，Shift+ArrowLeft 后 440×320，向左拖动 30px 后 380×320。两次显式导航总计两次页面请求，调整、旋转与 Fit 未触发重载，断线后销毁且重连未自动加载。其余手柄由 NSH 测试覆盖。原生和物理触摸待测。
