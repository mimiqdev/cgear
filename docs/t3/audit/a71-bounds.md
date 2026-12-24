# A71 文件引用范围越界

2026-12-24 对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`。上游 `apps/web/src/components/files/FilePreviewPanel.tsx:693-710` 的 `resolveRevealLine` 会把行号夹到文件最后一行，`:949-956` 随后滚动并高亮该行；`:1081-1093` 在磁盘重载使批注行号超出文件时清理草稿批注。范围构建见 `apps/web/src/reviewCommentContext.ts:77-82`，手动选区转换见 `apps/web/src/components/files/FileSelectionToolbar.tsx:71-79`。

C-Gear 的 `FilesTab` 对显式文件引用（历史消息中的路径行范围、`requestedFileLine` 与 `files-draft-reference` 草稿引用）先在 `filesSelection.resolveReferenceLineRange` 检查当前内容行数。行的定义沿用文件编辑器与既有 `resolveLineRangeSelection`：按 LF 计数，CRLF 只算一次换行，行尾换行后的空行仍算一行。引用起点超过当前行数时不再夹到最后一行，而是保留文件内容与草稿、清除自动选区并显示明确提示；截断预览给出超出首个 1 MiB 的提示，普通文件给出超出文件末尾及当前行数的提示。

仅起点超出才算整段越界。起点仍在文件内、终点超过末尾的引用继续使用原有钳位，选中有交集的部分，保留既有草稿引用测试与手动引用范围钳位。普通内容检索仍直接走 `resolveLineRangeSelection` 的钳位行为。错误状态随文件重开清除，并在切换线程或环境时随文件状态一起重置；返回原线程时只恢复最后打开的文件与草稿，不恢复越界提示或自动选中行。

## 隔离验证

- `nsh check`：通过。
- `nsh test src/ui/filesSelection.test.ts --offline`：8 项通过，覆盖 LF、行尾换行、CRLF、倒序/重叠范围、整段越界与非法输入。
- `nsh test src/ui/filesTab.test.tsx --offline`：31 项通过，新增历史引用与草稿引用越界、草稿保留、有效范围清错、截断文件、CRLF 与切换线程用例，既有检索、草稿、冲突和引用测试保持通过。
- `nsh test src/ui/assistantCitations.test.tsx --offline`：3 项通过，覆盖从历史消息与草稿引用打开有效行范围。
- `node scripts/check-repo.mjs`：通过。

本批只做隔离无头验证，未修改在线服务、真实数据库、配置或 verify 脚本，也未运行隔离浏览器端到端流程。引用仍按当前磁盘/草稿文本行号定位，没有历史版本、结构化批注 ID 或自动重定位；截断文件仍只能检查已读取的首个 1 MiB 预览。
