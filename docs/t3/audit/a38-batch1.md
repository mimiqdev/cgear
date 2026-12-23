# 阶段 2：流式 Markdown 代码块与隔离 HTML 预览（A38 第 1 批）

2026-12-23 主线集成补验（以下保留分支记录）。第 18 轮模拟 Pi 返回 HTML 围栏，搜索中打开静态预览、切换源码，首次 Escape 保留搜索，第二次回到输入框。Mermaid 和 SVG 仍仅显示源码。 使用隔离 Chromium 和模拟 Pi，运行 `node .agents/skills/verify/scripts/drive.mjs --approval`，证据目录 `2026-12-23T12-54-04-271Z-f7087acd-5312-4f77-9194-f18b2156e733`。

- 日期：2026-12-23
- 基线：`baba9d1`（独立工作树分支 `mmq/5eae0a20`）
- 阶段：`docs/t3/audit/delivery-matrix.md` 阶段 2 · `docs/t3/audit/review-ui.md#L50`（A38 Markdown 扩展）
- 范围限制：仅修改 `src/ui/Timeline.tsx`，新增独立模块与组件 `src/ui/markdownExtensions.ts`、`src/ui/MarkdownExtensions.tsx`，专属测试 `src/ui/markdownExtensions.test.ts`、`src/ui/markdownExtensions.fixture.tsx`、`src/ui/markdownExtensions.test.tsx`，以及本审计记录 `docs/t3/audit/a38-batch1.md`。未引入外部依赖，未修改 NSH 框架源码，未修改 `ChatComposer`、`src/runtime/*`、`.agents/skills/verify/*`、`nsh.json`、`src/contracts.ts`、schema、`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、路线图或其他任务文件；未接触线上服务或数据库，未重启服务，未委派子代理。

## 上游与本地引用对照

- 上游 `/tmp/t3code` @ `739704f1`（`739704f19f2800bba80974f4b0fb28f8ecee43d6`，以下简称 `T`）：
  - `T/apps/web/src/components/chat/MarkdownCodeBlock.tsx`、`MarkdownCodeBlock.logic.ts`：代码块框架、语言标签、`meta` 标题/文件名提取（`extractFenceTitle`）、自动换行开关（`Wrap lines` / `Disable line wrap`）、复制按钮（去除末尾单个 `\n`）与瞬时已复制反馈。
  - `T/apps/web/src/components/chat/MarkdownMermaidCodeBlock.tsx`、`MermaidDiagram.tsx`：流式期间保留源码、`!isStreaming && code.trim().length > 0` 时才开放图视图、渲染失败回退源码。上游依赖外部包 `pele/lazy`、`katex`、`dompurify`；本批未新增外部依赖，因此本批保留源码与显式回退提示。
  - `T/apps/web/src/components/chat/HtmlRenderDialog.tsx`、`T/apps/web/src/components/files/BrowserDocumentFrame.tsx`：HTML 预览弹窗、标题、关闭按钮、Escape 关闭、缩放与重置控件（上游弹窗范围为 50%–200%，`review-ui.md#L50` 验收描述为 25%–200%，本批实现 25%–200%、步进 25%）、隔离渲染。
- NSH 0.10.1（`b799cb0`）只读查证：
  - `TextView`（`/tmp/nsh-docs/element_text-view.md`、`src/.nsh/types/nsh/base.d.ts`）：支持 `markdown` 增量流式解析（`options.streaming`）、`renderCodeBlock`、`renderImage`、`TextView.parseHtml`、`TextView.plainText` 及内置 `syntect`/Allsum 语法高亮与代码换行（`wrap`）。
  - `WebView`（`~/.nsh/runtime/web/browser/`、`src/.nsh/types/nsh/types.d.ts`、`nsh.json`）：本仓库 `nsh.json` 未启用 `capabilities.webview`，且 NSH Web 宿主无透明源（opaque-origin）iframe 沙箱与全平台禁脚本/禁外联/禁读文件能力；因此**禁止**使用 `<WebView>` 或 `<iframe>` 执行不可信 HTML/JS。
  - 剪贴板（`nsh.json`）：未声明 `capabilities.clipboard`；本批沿用 `Timeline.tsx` 既有 `writeTextToBrowserClipboard` 路径（通过回调 `onCopyText` 注入，测试可验证精确复制内容）。
- 本地基线（`baba9d1`）：
  - `src/ui/Timeline.tsx` 的 `AssistantMessageRow` 与 `ReasoningRow` 直接调用 `<TextView>`，仅有通用代码块 `copy` 动作；缺少代码头/文件名、换行开关、Mermaid/SVG 显式隔离回退、HTML 静态隔离预览弹窗、Markdown 链接危险 scheme 过滤及 Markdown 内嵌图片外联/本地文件拦截。

## 改动内容

### 1. 新增纯逻辑模块 `src/ui/markdownExtensions.ts`

- **代码块元信息**：`normalizeCodeLanguage`、`extractFenceTitle`（对齐上游 `MarkdownCodeBlock.logic.ts` 的 `title=`/`file=`/`filename=` 属性及文件名/dotfile token 规则）、`classifyCodeBlockKind`（`mermaid`/`mmd`、`html`/`htm`/`xhtml`、`svg`/`xml+svg`、`code`）、`codeBlockTextForCopy`（去除末尾单个 `\n`）、`resolveCodeBlockDisplayMeta`（仅在 HTML 且 `!streaming` 且非空时开放 `canPreviewHtml`）。
- **链接与样式安全校验**：
  - `extractUrlScheme` / `isSafeMarkdownLinkUrl`：剥离 ASCII 空白与控制字符后检查 scheme，拦截 `javascript:`、`vbscript:`、`data:`、`blob:`，保留 `http:`、`https:`、页内 `#anchor` 与工作区本地路径（延续既有 `onOpenFile` 行为）。
  - `isSafePreviewCssColor`：仅放行合法 hex、`rgb/rgba/hsl/hsla` 数值色及 ASCII 命名色，拒绝 `url(...)`、`expression(...)` 与分号注入。
- **不可信 HTML 静态隔离清洗**：
  - `analyzeUntrustedHtml`：静态统计原始 HTML 中的 `<script>`、`<style>`、`<iframe>`/`<object>`/`<embed>` 等框架标签、表单控件、`on*=` 内联事件、`<svg>`、资源标签、`javascript:`/`vbscript:`/`data:`/`blob:` URI、外链 `http(s)://`/`//` 以及 `file:`/本地路径。
  - `sanitizeHtmlDocument`：对 `TextView.parseHtml` 生成的 `TextViewDocument` AST 做递归穷尽清洗——**全部** `link` 降级为无目标下划线文本（禁止导航/外联/读文件/执行脚本），**全部** `image` 替换为 `[Image blocked: ...]` 文本占位，移除不安全的 `textStyle`/`highlight` 颜色，剥离 `custom` 节点原始 `attributes`/`data`，代码节点强制 `wrap: true`；清洗后无可见正文时 `defaultMode` 自动切至 `"source"`。
  - `formatHtmlIsolationSummary`、`formatBlockedImagePlaceholder`：生成透明的拦截说明文案。
- **缩放与布局纯函数**：`HTML_PREVIEW_MIN_ZOOM = 0.25`、`MAX_ZOOM = 2`、`STEP = 0.25`、`DEFAULT_ZOOM = 1`、`clampHtmlPreviewZoom`、`stepHtmlPreviewZoom`、`formatZoomPercent`、`resolveHtmlPreviewLayout`（以宽度与字号/行高同步缩放，确保无头/桌面/Web 跨平台一致）。

### 2. 新增独立组件 `src/ui/MarkdownExtensions.tsx`

- **`MarkdownCodeBlock`**：
  - T3 风格边框头部：显示 `fenceTitle`（带 `fileCode` 图标）或规范化语言名、流式 `Streaming` 徽章、`mermaid`/`svg` 的 `Source only` 徽章。
  - 操作栏：HTML 完成后显示 `Preview` 按钮（`markdown-code-preview`）；每个块提供 `Wrap lines` 开关（`markdown-code-wrap-<lang>`）与复制按钮（`markdown-code-copy-<lang>`，成功显示 1.6s 勾号反馈并在卸载时清理定时器与递增 generation 防竞态）。
  - `mermaid` 与 `svg` 显式回退提示条，保留完整可选可复制源码，绝不执行脚本或外联。
  - 正文嵌套无 `renderCodeBlock` 的 `<TextView document={...} codeBlockLanguageLabel={false} selectable />`，复用 NSH 内置语法高亮、横向滚动、换行与文本选择。
- **`TimelineMarkdown`**：
  - 统一包装 `<TextView markdown options={{ streaming, preserveLineBreaks: true }} selectable />`，接线 `renderCodeBlock` 到 `MarkdownCodeBlock`。
  - 接线 `renderImage` 将 Markdown 内嵌图片全部替换为 `[Image blocked: ...]` 隔离占位（禁止外联探测、SVG 脚本向量及 `file://` 读取）；用户消息附件 `<Image>` 预览路径不受影响。
- **`HtmlPreviewDialog`**：
  - 基于 `nsh/base` `<Dialog>`（`role="dialog"`、`closeOnEscape`、`closeOnBackdropPress`、`animation="fade"`），根 `<View>` 显式设置 `style={{ height: 560 }}` 满足 `check-repo.mjs` `dialog-flex-scroll-height` 规则。
  - 顶栏：标题、`Isolated` 徽章、`Preview` / `Source` 切换、复制源码、关闭按钮。
  - 隔离摘要横幅：展示实际拦截/剥离计数与“No scripts · No network · No host files”边界说明。
  - 预览区：渲染严格清洗后的 `TextViewDocument`（`onLinkPress={() => undefined}`）；无安全可见内容时展示空状态与 `View source` 按钮（且初次打开默认落到 `Source`）。
  - 底栏：静态隔离提示与缩放控件（`−` / `100%` 重置 / `+`，25%–200%，边界自动禁用）。

### 3. 最小改动接入 `src/ui/Timeline.tsx`

- 移除直接使用的 `TextView` 导入，改用 `TimelineMarkdown` 与 `HtmlPreviewDialog`（覆盖 `AssistantMessageRow` 与 `ReasoningRow`）。
- `handleMarkdownLink` 接入 `isSafeMarkdownLinkUrl`，保留 `http(s)://` 外链打开与工作区路径 `onOpenFile`。
- 新增 `htmlPreview` 信号并在环境/线程切换时同步重置 `previewImage` 与 `htmlPreview`。
- `onGlobalKeyDown` 在 `previewImage() !== null || htmlPreview() !== null` 时对 `Escape` 让位，避免关闭预览弹窗时误关搜索或引用条。
- 完整保留 A37 `TimelineMinimap`、线程内搜索与滚动定位、焦点恢复、选区引用、助手响应复制（`copy-assistant-*`）、引用与分叉、用户图片附件预览。

### 4. 新增专属测试

- `src/ui/markdownExtensions.test.ts`（6 项纯逻辑测试）：语言规范化与 `extractFenceTitle`、类型分类与流式 HTML 预览门控、危险 URL scheme 与控制字符混淆拦截、CSS 颜色白名单、HTML AST 递归清洗与风险计数、空安全内容默认源码模式与 25%–200% 缩放钳制。
- `src/ui/markdownExtensions.fixture.tsx` + `src/ui/markdownExtensions.test.tsx`（2 项无头 NSH UI 测试）：
  1. 独立流式 `TimelineMarkdown` + `HtmlPreviewDialog`：流式中隐藏 `Preview` 并显示 `Streaming`，完成后显现 `Preview`、Mermaid/SVG `Source only` 提示与 `[Image blocked: md-img]`；验证换行切换、HTML 与 Mermaid 源码复制、打开隔离预览弹窗（含拦截横幅与 `[Image blocked: tracking pixel]`）、被降级链接 `host file` 不可点击（`ERR_NSH_TEST_NOT_FOUND` 且 `links:` 为空）、缩放 100%→75%→25%（禁用态 `ERR_NSH_TEST_DISABLED`）→重置 100%→125%、切换 Source 复制、`Escape` 关闭、纯脚本 HTML 默认进入 Source 模式且切回 Preview 显示空安全状态。
  2. 完整 `<Timeline>` 集成：验证 `timeline-minimap`、`markdown-code-preview`、`markdown-code-mermaid-notice`、`markdown-blocked-image`、`copy-assistant-a-1` 共存，并在时间线内打开/关闭 HTML 隔离预览弹窗。

## 验证命令与结果

初跑修复了 3 类测试/接线问题：`Timeline.tsx` 初次编辑误把 `onOpenHtmlPreview` 传入 `UserMessageRow`；测试夹具按 `src/contracts.ts` 补齐 `RunRecord`/`ThreadShell` 字段与 `pairAndConnect` API；无头测试选择器改为 `id:markdown-code-wrap-<lang>` / `id:markdown-code-copy-<lang>` 及 `app.keyboard.press("escape")`。

最终全部通过：
- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/markdownExtensions.test.ts`：`✓ 6 tests: 6 passed, 0 failed (11ms)`
- `nsh test src/ui/markdownExtensions.test.tsx`：`✓ 2 tests: 2 passed, 0 failed (355ms)`
- `nsh test src/ui/timelineMinimap.test.ts`：`✓ 7 tests: 7 passed, 0 failed (8ms)`
- `nsh test src/ui/timelineMinimap.test.tsx`：`✓ 3 tests: 3 passed, 0 failed (662ms)`
- `nsh test src/ui/ui.test.tsx`：`✓ 1 test: 1 passed, 0 failed (447ms)`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`

未运行项：未修改 Rust 代码，未运行 `cargo test`；未执行 Web 打包与真实 Chromium E2E；未执行线上服务操作。

## 未覆盖项与剩余依赖

1. **Mermaid 真实图渲染、展开与主题跟随**：上游依赖 `pele/lazy` + `katex` + `dompurify`（且 `review-ui.md#L50` 要求源码/图切换、错误处理、展开复制下载）。本批未新增外部依赖，当前安全保留可选可复制源码并展示回退提示；后续需协调者决定是否引入纯 Rust/SVG 渲染方案或外部依赖。
2. **动态/富样式 HTML 与 SVG 沙箱执行**：NSH 0.10.1 未提供跨平台透明源（opaque-origin）iframe 沙箱，且 `nsh.json` 未启用 `capabilities.webview`（亦无法在全平台保证禁外联、禁脚本、禁读宿主机文件）。当前 HTML 预览为基于 `TextView.parseHtml` + AST 清洗的**静态子集**，`<script>`、`<style>`、`<svg>`、表单、iframe、外链和图片一律拦截/移除并保留源码供查看与复制。
3. **`capabilities.clipboard` 与原生宿主复制**：`nsh.json` 尚未声明 `clipboard` 权限，当前复制回调沿用 `Timeline.tsx` 的 `navigator.clipboard.writeText`（仅 Web 宿主生效）；无头与原生桌面端如需系统剪贴板写入，需协调者统一评估在 `nsh.json` 增加能力或提供跨平台复制服务。
4. **Chromium 浏览器实测与焦点圈定/恢复验证**：本批未运行 Web 打包与 Chromium E2E；需协调者集成后复测真实浏览器中的 `Preview`/`Source` 切换、Tab 焦点圈定、关闭弹窗后焦点回收、同时打开线程搜索栏与预览弹窗时的 `Escape` 层级（注：`Timeline.tsx` 既有 `keymap.bind("escape", closeSearch, { when: "always" })` 在真实浏览器中与 `<Dialog closeOnEscape>` 的先后优先级待实测）。
5. **共享状态与文档**：`docs/t3/audit/delivery-matrix.md`、`docs/t3/audit/review-ui.md`、`docs/t3/coverage.md` 由协调者统一维护，本批未修改。
