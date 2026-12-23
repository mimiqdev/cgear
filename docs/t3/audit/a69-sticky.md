# A69 内容检索粘性组头与可折叠键盘焦点联动（UI 粘性批）

- **日期**：2026-12-24
- **上游参考**：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`（`T/`，2026-12-24 核对）
- **本地基线（改动前）**：`1629d276ef532dd708c4e3c484f7ef0128044514`（`C/`，独立工作树 `mmq/ec82e1aa`）
- **改动范围**：
  - `src/ui/FilesTab.tsx`
  - `src/ui/filesTab.fixture.tsx`
  - `src/ui/filesTab.test.tsx`
  - `docs/t3/audit/a69-sticky.md`（本记录）
- **未改动范围**：`src/ui/filesSearch.ts`（纯逻辑复用现有窗口/分组/行号辅助，无需新增行为）、`crates/`、共享契约与 `src/contracts.ts`、`src/runtime/`、`schema.sql`、依赖与锁文件、其他 UI 文件、共享覆盖表/路线图/复核文档及其他任务记录。未触碰线上服务、真实配置、数据库或重启服务，未再委派子代理；验证仅在独立工作树、内存 fixture 与无头测试宿主中执行。

## 1. 上游依据与核对结论

| 上游位置（`T/` = `/tmp/t3code` @ `739704f1`） | 关键语义 | 本地对齐 |
| --- | --- | --- |
| `T/apps/web/src/components/search/ProjectContentSearchDialog.tsx:263-281` | 每个文件组一个可滚动 section；组头使用 `sticky top-0 z-10 ... bg-popover/95 ... backdrop-blur-sm`，滚动时钉在列表视口顶部，直到该组内容结束 | `C/src/ui/FilesTab.tsx` 的 `files-search-group-<path>` 组头按钮增加 NSH 原生 `sticky top-0 z-10`、`shrink-0`、`backdrop-blur-sm` 与 95% 不透明背景；展开态 `bg-muted/95`、折叠态 `bg-popover/95`，悬停也保持 95% 不透明，避免此前 `bg-muted/40` 覆盖静态背景导致滚动行透出 |
| `T/.../ProjectContentSearchDialog.tsx:283-318` | 结果行仍位于各自组内；选中行样式、行号列宽、UTF-16 高亮与打开命中行行为保持 | `C` 保留既有 `files-search-group-*`、`files-search-group-count-*`、`files-search-result-<path>:<line>`、`files-search-preview-*`、`files-search-highlight-*`、`files-search-line-*`、动态行号列宽、100 项增量窗口与 `files-search-load-more`；组头仍可点击折叠/展开并保留完整路径无障碍标签与 `expanded` 状态 |
| `T/.../ProjectContentSearchDialog.tsx:196-215` | 方向键在完整结果索引上循环，`Enter` 打开选中命中，IME 组合期间忽略按键 | `C` 保留搜索框/结果区与 `notEditing` 绑定的方向键行为；折叠组聚焦头用 `<Button>` 原生 Enter/Space 激活，方向键跨组时自动展开目标组并聚焦命中行 |
| 折叠交互（上游无此实现，沿用本地 A69 分组语义） | 上游组头仅展示与粘性定位；本地按既有要求提供可折叠组头 | 补上折叠组头的显式键盘焦点联动：指针激活组头后焦点落到该组头，随后 Enter/Space 可继续切换；折叠命中行所在组时焦点转移到组头，展开保持组头焦点；搜索框聚焦时不抢焦点/不移动焦点的既有语义不变 |

## 2. 本批实质改动

### 2.1 `src/ui/FilesTab.tsx`

- **粘性组头**：
  - 内容结果组头 `Button` 改为 `sticky top-0 z-10 shrink-0 ... backdrop-blur-sm`，展开态背景 `bg-muted/95`、折叠态 `bg-popover/95`，悬停态 `hover:bg-accent/95`；修复旧 `bg-muted/40` 覆盖静态背景导致粘性组头下方内容透出的问题。
  - 组头增加 `focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring`，键盘聚焦时可见焦点环。
  - 组头仍位于各自文件组 `View` 内，粘性范围受组容器约束：滚过组尾时会被推出，进入下一组时下一组头钉顶（标准 CSS sticky 语义）。
- **可折叠键盘焦点联动**：
  - 新增 `groupHeaderRefs: Map<string, ViewRef>`，在组头 `ref` 回调中写入/删除，卸载 cleanup 与线程/环境上下文切换时清空。
  - `toggleSearchGroup(path, focusHeader)` 在 `focusHeader` 时同步及 `queueMicrotask` 后聚焦仍存在的组头；组头 `onPress` 传入 `true`。因此无论是鼠标/触摸点击还是键盘 Enter/Space 激活，焦点都留在组头，连续 Enter/Space 可继续折叠/展开。
  - 当某组的结果行持有键盘焦点、用户点击该组组头折叠时，组头在内容卸载前取得焦点，避免焦点掉到无主状态；折叠后继续按 Enter 可重新展开该组。
  - 保留组头聚焦时全局 `notEditing` 方向键绑定：方向键按完整扁平索引移动，跨入折叠组时自动展开目标组并聚焦命中行。
- **既有能力保持**：
  - 不改 `src/ui/filesSearch.ts`；100 项 `VISIBLE_MATCH_WINDOW`、`shouldLoadMoreContentMatches` 滚动增量加载与显式 `files-search-load-more` 保持。
  - 不改 A71 文件选区/草稿恢复、引用插入、保存冲突、外部 `requestedFilePath` 打开链路；搜索读取/保存上下文隔离与既有 testID 全部保持。

### 2.2 专属测试与 fixture

- `src/ui/filesTab.fixture.tsx`：
  - 新增内存 `"sticky"` 查询数据集：`alpha.ts`、`beta.ts`、`gamma.ts` 各 15 条命中（共 45 条），并提供对应内存文件内容，不连接真实服务/文件系统。
- `src/ui/filesTab.test.tsx`（新增 2 项，合计 26 项）：
  1. **粘性组头与滚动交互**：搜索 `sticky` 后用真实 `app.wheel` 滚动 `files-scroll`，用 `app.layout` 断言组头初始位于滚动视口下方、滚动 120 点后仍钉在视口顶部且未被裁剪、`viewStyle` 背景不透明；点击粘性组头折叠后按 Enter 仍能展开（焦点联动）；继续滚动到下一组头位置时，前一组头被组尾推出视口而下一组头钉顶。全程使用真实滚轮输入与布局读取，没有写入伪造滚动位置或伪造 `onScroll` 事件。
  2. **可折叠组头键盘焦点联动**：搜索结果点击组头折叠后焦点落到组头，Enter 展开、Space 再次折叠、Enter 再展开；从聚焦的折叠组头按方向键跨入下一组时自动展开并选中/聚焦目标命中行；折叠当前聚焦命中行所在组时焦点转移到该组头，Enter 重新展开且其他组折叠状态不变。

## 3. 验证命令与结果

全部在独立工作树执行；未启动/重启线上服务，未访问真实配置或数据库，未运行 `cargo test`（本批未改 Rust/共享契约/依赖）。

| 命令 | 结果 |
| --- | --- |
| `nsh check` | 通过：`No type errors in src` |
| `nsh test src/ui/filesSearch.test.ts src/ui/filesTab.test.tsx --offline` | 通过：**39 passed, 0 failed**（`filesSearch` 13 项 + `filesTab` 26 项，含新增粘性/焦点联动及既有 100 项窗口、滚动加载、分组、UTF-16 高亮、选区/草稿/冲突/上下文隔离回归） |
| `nsh test src/ui/filesSelection.test.ts --offline` | 通过：**6 passed, 0 failed**（A71 选区/草稿状态回归） |
| `node scripts/check-repo.mjs` | 通过：**5 structural checks, 0 violations** |
| `git diff --check` | 通过（无空白错误） |

实测口径：粘性行为以无头 NSH 真实滚轮输入后的 `app.layout` 几何位置与 `app.viewStyle` 背景校验；焦点联动以无头键盘 Enter/Space/方向键后的无障碍 `selected`/`expanded` 状态和后续激活行为校验；未在真实 Chromium/桌面宿主做像素级与读屏验证。

## 4. NSH 0.11.0 只读调查与剩余缺口

1. **NSH 0.11.0 粘性组头与 Tab 顺序限制（只读调查，已复现）**：
   - 环境：`nsh 0.11.0 (02c8f4f)`，`nsh test` 无头测试，`platform: "linux"`。
   - 复现：最小临时 fixture（未提交）在 `Scroll` 内放两组 `View`，每组首个 `Button` 带 `sticky top-0`（组头），后面放结果行 `Button` 并以 `onFocusIn` 记录顺序；从输入框按 Tab 前进，观察到焦点顺序为 `r1, r2, h1, r3, h2`（结果行先于本组粘性组头），去掉 `sticky` 后为 `h1, r1, r2, h2, r3`。同一临时 fixture 中 `app.wheel` 真实滚动后 `app.layout` 显示粘性组头钉在视口顶部，说明 `position: sticky` 的定位与滚动本身可用，限制集中在原生重排后的 Tab 焦点顺序。
   - 只读源码核对（缓存中的 `nsh-core 0.10.1` / `nsh-engine 0.10.1` / `nsh-testing 0.10.1`，本机无 0.11.0 源码检出；0.11.0 二进制复现同一现象）：`core/sticky.rs` 的 `set_sticky`/`restack` 把粘性视图按绘制顺序重排到兄弟之后（`core/order.rs` 发出重排 `Insert`），而无头 `screen.rs:reading_children` 的 `tab_stops` 直接按重排后的原生子节点顺序遍历，因此粘性组头排到了本组结果行之后。
   - 本批缓解：在应用层显式把聚焦/折叠动作与组头 `ref.focus()` 联动，并加焦点环；组头仍可通过 Tab 到达（在组内结果行之后）或通过激活聚焦。未能从应用层恢复“组头在结果行之前”的 Tab 顺序。
   - 建议框架修复：让 headless/desktop/web 的焦点遍历使用逻辑树顺序（启用 `TreeOrder` / `needs_tree_order`），或让粘性重排不改变原生焦点遍历顺序；升级 NSH 后以上述最小 fixture 复测 `h1, r1, r2, h2, r3` 顺序。按本任务范围未改 `docs/t3/coverage.md` 的 DELAY 记录，留待协调者同步。
2. **其余 A69 展示缺口保持**：语法高亮 token 彩色仍缺失；粘性组头视觉效果（背景模糊/圆角/滚动像素）仅经无头样式与布局验证，未在真实 Chromium/Linux 放映像素级核验。
3. **未做全量/端到端回归**：仅运行上述定向无头测试与结构检查，未运行 `nsh test` 全量、Web 打包、隔离 `cgear-server`/Chromium 或 `cargo test`；共享覆盖表、路线图与复核文档由协调者统一更新。

## 2026-12-24 主线 Web 补验

NSH 全量 692 项通过。打包后隔离 Chromium 的 --approval 驱动 158 项通过。首轮将初始组头坐标当作吸顶位置，漏掉了会先滚走的 30px 统计行。改为比较滚到第 18、25 条时的实际位置。首条从 y=-170 移到 -380，两次组头均为 y=117、高 28，elementFromPoint 命中组头，目标行可见。NSH 无头 Tab 顺序限制仍保留。
