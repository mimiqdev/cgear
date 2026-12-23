# B50 预览视口偏好按环境与线程本机恢复 · 2026-12-24

- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（已用 `git -C /tmp/t3code rev-parse HEAD` 核对）
- **本地基线**：`afec6494d72b3fa97bcc82a4128fae76f762ddae`（`afec649`）
- **NSH 版本**：`nsh 0.11.0 (02c8f4f)`
- **改动范围**：仅 `src/ui/PreviewPanel.tsx`、`src/ui/previewViewport.ts`、`src/ui/previewViewport.test.ts`、`src/ui/previewPanel.test.tsx` 与本记录。复用既有 `src/ui/previewPanel.fixture.tsx`（未改）。未修改共享契约、`schema.sql`、runtime、共享文档、verify、依赖或其他模块；未引入旧版本存储键/格式垫片，只接受当前 `version: 1` 记录。
- **隔离约束**：仅在独立工作树内使用假 registry、假脚本列表与 NSH 内存/注入存储验证；未接触线上服务、真实配置或数据库，未重启、未再委派。

## 1. 上游对照

| 上游文件（`T/` = `/tmp/t3code` @ `739704f1`） | 上游行为 | 本批对齐与适配 |
| --- | --- | --- |
| `T/apps/web/src/browser/browserDefaults.ts`、`T/apps/web/src/components/settings/IntegrationsSettings.tsx`、`T/apps/web/src/clientPersistenceStorage.ts` | 固定视口默认值 `browserDefaultViewport` 作为客户端本机设置保存在 `localStorage`（`t3code:client-settings:v1`）；选择预设、切换 Fill/自定义或失焦提交有效尺寸后写入，非法/中间输入不持久化。 | C-Gear 直连预览没有远端 preview 会话可保存每线程视口，因此按本批要求把 **视口设置与比例锁** 保存到 NSH `Storage`，按环境 + 线程隔离；只保存 `version`、`viewport`、`aspectRatio`，不保存 URL、脚本、地址历史、权限或浏览器会话。 |
| `T/packages/contracts/src/preview.ts`、`T/apps/server/src/preview/Manager.ts`、`T/apps/web/src/components/preview/PreviewView.tsx` | 每个预览标签的 `viewport` 属于 `PreviewSessionSnapshot`，通过 `preview.resize` 保存在服务端会话内；`PreviewView` 在 `viewport._tag !== "fill"` 时显示设备工具栏，工具栏关闭/Fit 回到 `fill`。 | 保留当前直接布局 WebView 的 `viewport`/`aspectRatio` 信号与 Fit 行为；在面板行挂载时从本机恢复，Fit 写回 `fill` 并删除该环境/线程记录。`selectedValue` 与触发标签继续由 `previewViewportSelectedValue`/`previewViewportTriggerLabel` 从同一设置推导，旋转后仍保留 `presetId`。 |
| `T/apps/web/src/browser/BrowserDeviceToolbar.tsx`、`T/apps/web/src/browser/browserDeviceToolbarState.ts` | 自定义宽高输入保留草稿直到提交/失焦；选择预设、旋转、切换比例锁和 Fit 是显式操作；锁定时旋转反转比例。 | 仅在显式提交路径保存：`applyFixed`（预设/旋转/草稿提交/拖拽松手/手柄键盘调整）、`applyFill`、`toggleAspectRatio` 的锁定/解锁。`updateCustomDimension` 打字和 `moveResize` 拖拽中只更新本地草稿/预览信号，不写存储。 |
| `T/apps/web/src/browser/useBrowserViewportResize.ts`、`T/apps/web/src/browser/BrowserViewportResizeHandles.tsx` | 指针拖拽在松手时才提交，取消/源变更/卸载不提交；键盘调整与比例锁沿用同一尺寸校验。 | 保留现有八方向手柄、键盘、失焦/Enter 提交和焦点行为；`releaseResize` 仅在未销毁且尺寸变化时 `applyFixed` 保存；取消、断线、撤权、换线程或卸载中止控制器并丢弃拖拽，不写迟到状态。 |
| `T/apps/web/src/hooks/useLocalStorage.ts`、`T/apps/web/src/composerDraftStore.ts`、本地 `src/ui/reviewSession.ts` / `src/runtime/storage.ts` | 本地存储读写失败需吞掉错误，损坏记录回退；环境删除时通过环境清理监听删除对应本机状态。 | 新增的 NSH `Storage` 读写、`Storage.keys()`、`Storage.getItem` 异常全部安全降级；通过既有 `onEnvironmentForgotten` 监听调用环境清理，删除该环境全部线程键。 |

## 2. 实现摘要

### 2.1 `src/ui/previewViewport.ts`

- 新增本机偏好模块（当前格式版本 `1`）：
  - 键：`previewViewportPreferenceStorageKey(environmentId, threadId)` = `cgear.preview.viewport.["<environmentId>","<threadId>"]`，环境前缀由 `previewViewportPreferenceEnvironmentPrefix` 提供；不同环境/线程（含包含引号或点的 ID）不会碰撞。
  - 值：`{ version: 1, viewport, aspectRatio }`，只包含视口设置与锁定的宽高比，不包含 URL、脚本、地址历史或会话标识。
  - `parsePreviewViewportPreference` 严格校验：版本必须为 `1`；`fill` 归一化为无效比例锁；`freeform` 与 `preset` 尺寸必须为合法整数、在 `240..3840` 内且面积不超过 `3840 × 2160`；`presetId` 必须存在且宽高为该预设原生或旋转方向；`aspectRatio` 只能是 `null` 或有限正数。坏 JSON、错误版本、缺字段、非法尺寸/预设/比例一律返回 `null`（UI 安全回退到 `fill`）。
  - `serializePreviewViewportPreference` 对 `fill` 返回 `null`（保存时删除键），非法偏好不写入。
  - `loadPreviewViewportPreference`、`savePreviewViewportPreference`、`forgetPreviewViewportEnvironment` 使用 NSH `Storage`，所有读写/列举/删除异常均吞掉并保持内存 UI 可用。
- 防迟到写入：
  - 每个环境一条串行写队列；`load` 等待该环境队列，避免刚提交后快速重挂载读到旧值。
  - 环境遗忘会递增环境世代并排队删除该环境前缀下的所有线程键；遗忘前已排队但尚未执行的写会被世代检查跳过，已在执行的写完成后由后续删除覆盖；其他环境不受影响。
  - 通过 `onEnvironmentForgotten` 接入环境删除清理。

### 2.2 `src/ui/PreviewPanel.tsx`

- 行挂载后异步恢复当前环境/线程偏好：仅当行仍激活、`controller` 未中止且用户尚未显式操作视口时应用恢复的 `viewport` 与 `aspectRatio`；不恢复地址、历史、脚本、页面或 WebView，也不会自动打开页面。
- 保存仅在显式提交后触发：
  - 预设/Custom 选择、旋转、锁定/解锁比例、有效草稿 Enter/失焦提交、拖拽松手且尺寸变化、手柄键盘调整经 `applyFixed`/`applyFill`/`toggleAspectRatio` 写入对应环境 + 线程键。
  - 宽高打字只更新草稿；拖拽移动只更新 `drag` 预览；取消拖拽、无效输入回退、清空/关闭草稿不写存储。
  - Fit 设置回 `fill`、清除比例锁，并删除当前环境/线程的固定视口记录。
- 行清理设置 `disposed` 并 `controller.abort()`、清空拖拽；所有保存/提交/调整入口检查 `disposed` 与中止信号，切换环境/线程、断线或撤权时不会由迟到事件或异步回调写入旧/新作用域。保留 `preview:operate` 权限、连接状态门控、地址/脚本过滤、WebView 的 `src`/`allowOrigin`/`incognito`、焦点与现有手柄交互。

### 2.3 专属测试

- `src/ui/previewViewport.test.ts`（10 项 = 原 6 + 新 4）：
  1. 原有 17 个预设、尺寸/比例/草稿、八方向轨道、键盘调整、布局与断点 6 项全部通过；
  2. 新增偏好解析/序列化：键环境/线程隔离、预设旋转 round-trip、`fill` 返回 `null`，坏 JSON、错误版本、非法字段/尺寸/面积/预设/比例（含 `1e999`）安全拒绝；
  3. 新增存储隔离与遗忘：保存/读取环境×线程、`save(fill)` 删除键、经 `removeEnvironment` 触发环境清理且保留其他环境、显式遗忘函数；
  4. 新增存储异常容错：`getItem`/`setItem`/`removeItem`/`keys` 抛错时加载返回 `null`、保存/遗忘不抛出；
  5. 新增迟到写入防护：延迟 `setItem` 期间遗忘环境，队列完成后键仍被删除；遗忘前排队但未执行的写入被跳过；其他环境偏好保留。
- `src/ui/previewPanel.test.tsx`（11 项 = 原 8 + 新 3）：
  1-8. 既有断线/撤权/换线程不自动重开、预设/旋转/锁定/Fit、390px 窄屏、URL/脚本过滤与 `mod+l` 焦点、八方向手柄拖拽、手柄键盘调整、窄屏缩放拖拽、拖拽中断线/撤权/换线程清理全部通过；
  9. 新增跨重载按线程恢复：线程 A 自定义 1280×720 → 锁定 → 旋转（720×1280，9:16 比例），线程 B 预设 iPhone 12 Pro 并锁定；冷重开仅恢复视口偏好，地址为空且无页面/脚本自动打开；切换线程恢复各自设置；Fit 仅清除当前线程记录并回到 Responsive；落盘内容不含 URL/主机/脚本/权限文本；
  10. 新增显式提交保存：未提交输入不写；Enter 提交写入；拖拽中存储保持旧值、松手后写入新尺寸；锁定、旋转（含比例反转）逐次写入；Fit 删除记录并隐藏手柄；
  11. 新增损坏存储降级：环境/线程 A 坏 JSON 回退 fill 且不崩溃，线程 B 合法 iPhone SE 偏好仍正常恢复。
- `src/ui/previewTarget.test.ts` 原 3 项未改并继续通过。

## 3. 验证

均在独立工作树执行；未接触线上服务、真实配置或数据库，未重启，未再委派。未运行完整 `nsh test`、Web 打包、Chromium/原生宿主端到端或 Rust 测试。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/previewViewport.test.ts src/ui/previewPanel.test.tsx src/ui/previewTarget.test.ts` | 通过：**24 passed, 0 failed**（10 + 11 + 3） |
| `node scripts/check-repo.mjs` | 通过：`check-repo passed (5 structural checks, 0 violations)` |
| `git diff --check` | 通过，无空白错误 |

## 4. 已知差异与缺口

1. **与上游存储位置不同**：上游把默认视口放在客户端设置、把每标签视口放在服务端预览会话；C-Gear 本批按任务要求保存为按环境 + 线程隔离的本机偏好，因此不跨设备/服务端同步，也没有旧会话或旧格式迁移垫片。
2. **仅本机单写入者合并**：同环境写操作串行并覆盖同线程最新偏好；未监听跨标签页 `storage` 事件或做多标签基线合并，也不做防抖/`beforeunload` flush。存储键在显式提交后异步落盘，若进程在写入完成前被强制杀死，最后一次偏好可能未持久化。
3. **存储不可用仅保留当前会话**：`Storage` 被阻止、配额满或 `keys()` 失败时静默降级，不破坏现有交互，但重载无法恢复，环境遗忘也无法列举并删除不可读的键。
4. **损坏记录不主动重写**：读取到无效记录时回退 `fill` 并忽略，直到用户下一次显式提交覆盖该线程键；其他线程/环境的合法记录不受影响。
5. **验证边界**：环境隔离与真实 `removeEnvironment` 清理通过纯函数/运行时存储测试验证；UI 夹具只提供单环境与线程切换，因此环境维度未做双环境无头 UI 测试。未验证真实浏览器/原生宿主中 `Storage` 配额/隐私模式、跨进程重载、多标签并发写入、真实触屏拖拽取消或辅助技术焦点行为；既有视口模拟粒度缺口（无设备 UA/DPR/触摸模拟）保持不变。

## 2026-12-24 主线 Web 合验

隔离 Chromium 设置 415 × 528 并锁定宽高比，强制断开该页面的 WebSocket。重连后没有自动请求旧地址。显式进入新地址后尺寸与锁定状态均已恢复。测试随后选择 Fit 清除偏好。未模拟原生宿主及物理触屏。
