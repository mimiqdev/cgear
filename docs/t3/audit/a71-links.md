# A71 从对话回到文件选区

2026-12-24 对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`。在 `apps/web/src/components/files/FilePreviewPanel.tsx` 中，选区通过 `addReviewComment` 进入草稿。`apps/web/src/reviewCommentContext.ts` 和 `apps/web/src/lib/composerContextRecords.ts` 保存批注身份、路径和范围，`apps/web/src/components/chat/ChatComposer.tsx` 展示引用。

C-Gear 的 `FilesTab.formatFileQuoteSnippet` 已把路径、行号和正文放进 Markdown。草稿与人工历史消息共用 `FileQuoteLinks`，只为完整的引用头与配对代码围栏生成按钮。识别时跳过外层代码示例，不读取文件。拒绝绝对路径、上级路径、反斜杠、带冒号的路径和倒序行号。相同目标只显示一次，每条最多 50 个。用户点击后由 Workspace 打开当前线程的 Files 面板，沿用文件编辑器对本地草稿、选区和只读预览的处理。

现有文本没有版本或批注 ID。用户手动输入同样的 Markdown 也可产生按钮。跳转按当前文件行号定位，文件变更后无法保证仍是原文。历史版本、结构化批注、逐条删除及自动重定位仍待实现。

## 隔离验证

- `nsh check` 和 `nsh test src/ui/assistantCitations.test.tsx src/ui/filesSelection.test.ts src/ui/filesTab.test.tsx src/ui/composerQueue.test.tsx src/ui/timelineNotifications.test.tsx`。覆盖跨线程隐藏、恢复、精确选区替换、原文只在手动发送时提交一次，以及嵌套围栏、CRLF、重复和无效路径。
- 定向 51 项通过，增加发送正文断言后单独复跑该项通过。NSH 0.11.0 隔离 Web 打包后执行 `node .agents/skills/verify/scripts/drive.mjs --approval`，166 项通过。Chromium 的 `file-quote-range` 在临时仓库打开 b.txt，验证第 2–3 行选区起止为 10 和 29，草稿未改变。历史消息路径由无头测试覆盖。
