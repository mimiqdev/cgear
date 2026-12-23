# B50 右栏直连预览视口与焦点 · 2026-12-24

- 上游参考：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（已核对 `git -C /tmp/t3code rev-parse HEAD`）
- NSH 版本：`nsh 0.11.0 (02c8f4f)`
- 范围：仅修改 `src/ui/PreviewPanel.tsx`、`src/ui/previewPanel.fixture.tsx`、`src/ui/previewPanel.test.tsx`，新增 `src/ui/previewViewport.ts`、`src/ui/previewViewport.test.ts` 与本记录。`src/ui/previewTarget.ts` 保持原样；未修改共享契约、schema、runtime、共享文档、verify、依赖或其他模块。

## 上游核对

| 上游文件 | 核对行为 | 本地落点 |
| --- | --- | --- |
| `packages/shared/src/previewViewport.ts` | 17 个 Chromium 设备预设的顺序、标签、分类、`detail` 与尺寸；`resolvePreviewViewport` 的 fill / preset / freeform 与横竖屏交换 | `previewViewport.ts` 的 `PREVIEW_VIEWPORT_PRESETS`、`resolvePreviewViewport`、`rotatePreviewViewport` |
| `packages/contracts/src/preview.ts` | 视口最小/最大尺寸 `240`/`3840` 与最大面积 `3840 × 2160`；`fill`/`freeform`/`preset` 设置 | `previewViewport.ts` 的尺寸常量、`resolvePreviewViewportDraft`、`isValidPreviewViewportSize` |
| `apps/web/src/browser/BrowserDeviceToolbar.tsx` | Responsive / 预设选择、宽高输入、锁定宽高比、旋转、关闭设备工具栏；输入值在提交前保留、Enter 提交后保持焦点、失焦提交、非法值回退；窄宽度下缩短选择器宽度与隐藏 `Dimensions` 标签 | `PreviewPanel.tsx` 的 `PreviewViewportToolbar`、`PreviewViewportDimensionInputs`、`PreviewViewportPresetSelect` 与 `previewViewport.ts` 的布局断点 |
| `apps/web/src/browser/browserViewportLayout.ts` | 固定视口按容器缩放且不放大；保持宽高比缩放与居中 | `previewViewport.ts` 的 `resolvePreviewViewportLayout`、`resizePreviewFreeformViewport` |
| `apps/web/src/browser/browserDeviceToolbarState.ts` | 仅在仍与锁定比例吻合时保留锁定比例，否则采用新视口的实际比例 | `previewViewport.ts` 的 `lockedPreviewViewportAspectRatio` |
| `apps/web/src/components/preview/PreviewView.tsx`、`PreviewChromeRow.tsx`、`apps/web/src/lib/previewFocus.ts` | 预览获得焦点时的 URL 聚焦、地址栏导航、页面获得焦点与焦点域隔离 | `PreviewPanel.tsx` 的本地 `mod+l` 地址聚焦（仅面板聚焦时绑定）、导航后 WebView 聚焦、关闭页面后地址栏焦点恢复 |

## 本批改动

### 1. `src/ui/previewViewport.ts`（新增独立辅助模块）

- 按上游顺序与数据定义全部 17 个设备预设及 `PreviewViewportSetting`（`fill` / `freeform` / `preset`）。不加入上游已废弃的旧预设 ID 或旧版本兼容分支。
- 实现与上游一致的 `resolvePreviewViewport`（预设默认竖向，支持横向/竖向交换）、`rotatePreviewViewport`（保留 `presetId`）、`lockedPreviewViewportAspectRatio`、`resizePreviewFreeformViewport`（含最小/最大尺寸与面积钳制、锁定比例时按主轴缩放）。
- 实现草稿解析 `resolvePreviewViewportDraft`：整数校验、最小/最大尺寸、面积上限、输入时锁定比例同步另一轴；非法输入不提交，失焦/Enter 时回退。
- 实现直接预览的适配布局 `resolvePreviewViewportLayout`：`fill` 铺满；固定尺寸在容器内等比缩小且不放大，容器未测量时按逻辑尺寸显示。
- 实现工具栏窄屏断点纯函数：`< 520px` 堆叠两行，`>= 640px` 显示 `Dimensions` 标签。

### 2. `src/ui/PreviewPanel.tsx`

- 保留现有地址栏、历史前进/后退、Reload、项目脚本列表、错误/加载提示、`preview-address` / `preview-go` / `preview-close` / `preview-page` 既有 verify testID，以及 `resolvePreviewTarget` 的 URL 来源限制、`preview:operate` 权限、连接状态判断、配对环境 key、断线/撤权/换线程销毁页面与取消脚本请求。
- 页面打开后显示设备工具栏：
  - 预设选择：`Responsive`、`Custom size` 与上游 Standard 分组 17 个预设（含尺寸 detail）；选择预设应用对应尺寸并在锁定比例开启时采用预设比例。
  - 宽高输入：支持自定义尺寸、锁定比例同步另一轴、Enter 提交保持焦点、失焦提交、非法值提交回退；宽高范围与上游一致。
  - 锁定比例按钮：锁定/解锁并在旋转时反转比例；在 fill 模式启用时转为当前容器尺寸的 freeform。
  - 旋转按钮：交换宽高并保留预设 ID（草稿未提交时优先按草稿尺寸旋转，且锁定比例同步反转）。
  - Fit 按钮：回到 `Responsive` 铺满模式并清除比例锁定。
- WebView 视口：固定视口把 WebView 设为逻辑宽高并按面板可用区域居中缩放（`transform: scale(...)`，左上角原点，外层裁剪）；不修改 `src`、`allowOrigin`、`incognito`，视口切换不重建页面或重新导航。
- 焦点与窄屏：
  - 面板聚焦时本地绑定 `mod+l` 聚焦地址栏（未修改共享键位配置），页面获得焦点也会维持面板焦点域。
  - 导航后尝试聚焦 WebView；关闭页面后恢复地址栏焦点；工具栏控件保持原生 Button/Select/Input 键盘行为。
  - 根据面板实测宽度切换单行/两行布局，宽度较窄时选择器占据剩余宽度、旋转/Fit 在首行、宽高与锁定在次行，390px 下控件不被裁剪。
- 保留关闭页面后仍有地址输入能力；切换线程、断线、撤权仍立即销毁页面、地址历史与视口行状态。

### 3. 测试与夹具

- `src/ui/previewViewport.test.ts`（4 项纯逻辑测试）：
  1. 17 个预设 ID 顺序与代表性预设字段、detail；
  2. fill / 预设 / 横竖屏 / custom / 旋转 / 选中值与触发标签；
  3. 输入解析、宽度/面积边界、锁定比例、草稿同步与尺寸钳制；
  4. 容器适配缩放（含不放大与未测量回退）与窄屏工具栏断点。
- `src/ui/previewPanel.fixture.tsx`：保留隔离夹具按钮与假 registry，补充非法主机的脚本 previewUrl 与占用控制端口的脚本 previewUrl 以验证脚本过滤，并加入无副作用焦点锚点按钮。
- `src/ui/previewPanel.test.tsx`（4 项无头 UI 测试）：
  1. 原有换线程/断线/撤权销毁且不自动重开回归；
  2. 预设选择、旋转、Fit、自定义尺寸、Enter 保持焦点与失焦提交、锁定比例旋转、非法输入回退及 WebView 适配布局；
  3. 390px 窄屏下工具栏两行排布、所有控件位于视口内且不被裁剪、预设与旋转后的视口适配，以及跨 520px 断点双向调整时工具栏回流；
  4. URL 限制与脚本过滤、`mod+l` 仅面板聚焦时生效、关闭页面后焦点回到地址栏。
- `src/ui/previewTarget.test.ts` 继续覆盖 loopback 映射、路径/查询/片段保留、非私网/凭据/控制端口/非法主机拒绝。

## 验证

均在独立工作树内执行，未接触线上服务、真实配置或数据库，未重启服务，未修改 verify，未再委派。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/previewViewport.test.ts src/ui/previewTarget.test.ts src/ui/previewPanel.test.tsx` | 通过：**10 passed, 0 failed**（4 + 2 + 4） |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `git diff --check` | 无空白错误 |

## 已知差异与缺口

1. **视口模拟粒度**：上游 `preview.resize` 调整远程浏览器 guest 的真实视口；C-Gear 直连预览直接布局 NSH `WebView`（Web 宿主为 iframe），固定模式把 WebView 设为逻辑 CSS 尺寸后对宿主视觉缩放。页面媒体查询通常看到逻辑宽高，但未模拟设备像素比、移动 UA、触摸能力、设备字体缩放，也未改变 WebView 的 `viewport` meta 行为；真实开发页、混合内容、原生 iOS/Android WebView 与横竖屏触控尚未实测。
2. **未实现拖拽视口边缘缩放**：上游 `BrowserViewportResizeHandles` 的 8 方向指针拖拽与 `useBrowserViewportResize` 未搬入，当前通过预设、宽高输入、锁定比例与旋转完成尺寸切换；也不保存每会话/每标签的视口偏好（仅在当前面板行内保留，线程切换、断线或撤权重置）。
3. **设备工具栏入口映射**：上游在 fill 模式隐藏设备工具栏，通过 `PreviewMoreMenu` 的 Show device toolbar 打开；本批把 `Responsive` 直接映射为 fill 并在页面打开时始终显示工具栏，额外提供 `Custom size` 项作为 freeform 入口。未实现更多菜单中的缩放、查找、截图、录制、清理缓存/资料或独立预览窗口。
4. **焦点边界**：共享 `keybindings.ts` 不在本批范围，因此 `mod+l` 是面板聚焦时的本地绑定，不会出现在设置页快捷键列表；`mod+r`、`mod+f`、缩放快捷键与命令面板动作未接入。导航后的 WebView 聚焦与真实浏览器/原生宿主里的 `document.activeElement` 落点无法由 NSH 无头测试验证；关闭右栏标签或切换线程后的面板级回焦继续依赖现有 Workspace/RightPanel 路径。
5. **验证边界**：只运行类型检查、定向无头测试、结构检查与空白检查；未运行完整 `nsh test`、Web 打包、Chromium `--approval`、真实服务或原生设备验证。真实 iframe 中 CSS 缩放后的指针命中、滚轮/触摸输入、嵌套滚动条与截屏外观仍需在主线集成阶段用隔离服务/Chromium 复验。

### 2026-12-24 主线集成验证

NSH 0.11.0 全量 602 项通过，Web 打包和隔离 Chromium drive.mjs --approval 127 项通过。直接读取 iframe 内的 innerWidth 与 innerHeight，确认自定义 320×480 旋转至 480×320，Fit 后仍只有两次用户发起的地址导航。
