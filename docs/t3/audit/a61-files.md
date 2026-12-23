# A61 逐文件提交 · 2026-12-24

参考 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 GitActionsControl.tsx 和 GitVcsDriverCore.ts（commitPathspecs、stageCommitChanges）。GitStackedActionRequest 可选 filePaths 引用 Git 状态中的仓库相对路径。显式选择提交这些文件的完整工作区版本，重命名按新路径选，服务端补旧路径。选择不能为空，不与 stageAll 或 resume 组合。省略时保留原有暂存区和全部提交入口。

## 服务端验证

切分支前和取得 Git 索引锁后均核对选择。使用仓库根目录起算的字面路径。拒绝工作区外的条目、目录、冲突、重复或不在状态清单中的路径。重命名源被重新创建时禁止隐式提交新内容。复制原索引到本次操作私有文件，用 add --intent-to-add 登记新文件后执行 commit --only。钩子失败丢弃私有索引，成功后用同目录原子重命名发布索引。未选文件的暂存内容与工作区版本保持分离。

工作区 111 项通过，其中 a61_stacked 16 项。服务端 phase3_ergonomics_integration 1 项通过，用无关暂存文件、字面星号路径和相似文件检查 HTTP 请求实际产生的提交树及剩余索引。

限制包括路径参数总量 96 KiB，未跟踪目录须先展开或单独暂存。对照依据是路径和状态，提交读取执行时的工作文件。Git 更新引用与发布索引之间仍有异常退出窗口，遇到结果不明先检查 HEAD、索引和工作树。组合操作必须配套部署前后端。
