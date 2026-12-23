# A40 文件读取结果 · 2026-12-24

对照 T3 Code `739704f1` 的 `packages/client-runtime/src/work-log/itemDetail.ts`、`apps/web/src/components/chat/FileReadResult.tsx` 与 `useFileReadHighlighting.ts`。Pi 适配器保留 `tool_execution_end.result` 原值。

已完成的单文件读取在展开时解析，局部摘录显示行范围，完整文件省略行号。保留 Pi 续读说明，按 24 行加载 NSH TextView 代码块。超过 2,000 行或 1 MiB 字符预算、混合块、失败和无法确定行号的编号头回退原始输出。文件名按钮通过工作台向 Files 传递相对路径和可选首行。

`nsh check`、`nsh test src/ui/fileReadExcerpt.test.ts`（3）、`nsh test src/ui/markdownExtensions.test.tsx`（3，含时间线展开、追加、路径和行号回调）与 `nsh test src/ui/filesTab.test.tsx`（7）通过。未验证浏览器实际回焦与行号像素对齐。当前为手动追加，未移植可视区自动高亮调度和全部提供方封装格式。
