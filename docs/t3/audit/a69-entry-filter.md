# A69 文件名检索的类型条件

2026-12-24 对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`。

- `packages/contracts/src/project.ts` 的 ProjectSearchEntriesInput 提供可选 kind（file 或 directory）和 imageOnly。`apps/server/src/workspace/WorkspaceSearchIndex.ts` 的 searchNames 在 imageOnly 为真时优先查文件。图片扩展名对照 `packages/shared/src/projectFavicon.ts` 与 `mediaPreview.ts`，包括 icns，大小写不敏感。
- `apps/web/src/components/files/projectFilesQueryState.ts` 和 `settings/ProjectFaviconPickerDialog.tsx` 将图片条件用于图标选择。C-Gear 将同一能力放入 Files 的名称搜索下拉框。选项为 All、Files only、Folders 和 Images。切换条件保留查询并重新提交，按条件区分请求，换环境或线程重置。
- `GET /api/threads/{id}/files/entries` 复用原只读权限和忽略规则。筛选发生在排序和结果上限之前，文件模式仍进入可见子目录。图片类型按后缀判断，不读取图片内容。保留本地扫描预算、跳过符号链接和现有 500 条服务端上限，界面请求 80 项。未实现项目图标设置、全局 excludes、索引或分页。

## 隔离验证

Rust 离线串行测试 phase3_ergonomics_integration、a69_search 和 workspace_integration 合计 26 项通过。使用临时工作区验证目录匹配、文件匹配、imageOnly 优先、大小写与截断标志。nsh check 和 filesTab、filesSearch、runtime/smoke 共 70 项通过，包含 390px 宽度下同查询连续切换三种筛选。

隔离 Chromium 的 file-entry-filter 已通过。使用相同的 FilterNeedle 查询，先显示同名目录和大写后缀 ICNS 文件，切到 Images 后仅保留文件，再切到 Folders 后仅保留目录，搜索词不变。
