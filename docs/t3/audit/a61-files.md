# A61 逐文件提交 · 2026-12-24

参考 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 GitActionsControl.tsx 和 GitVcsDriverCore.ts（commitPathspecs、stageCommitChanges）。GitStackedActionRequest 可选 filePaths 引用 Git 状态中的仓库相对路径。显式选择提交这些文件的完整工作区版本，重命名按新路径选，服务端补旧路径。选择不能为空，不与 stageAll 或 resume 组合。省略时保留原有暂存区和全部提交入口。
