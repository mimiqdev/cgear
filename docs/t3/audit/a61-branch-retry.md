# A61 组合操作的分支校验与分步恢复

2026-12-24，参照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/git.ts`、`apps/server/src/git/GitManager.ts` 4966 起和 `apps/web/src/components/GitActionsControl.tsx` 1250 起。

- Changes 在提交时带上 expectedBranch，服务端开始时和提交、推送、设置上游、创建 PR 前检查分支。复合推送从 detached HEAD 提前拒绝。Git 钩子切换分支时从原引用读取提交号。
- C-Gear 的 resume 携带 step 和完整 commit。只允许对原分支当前 HEAD 继续失败的推送或 PR，不暂存或再提交。重试 PR 先查询该分支，发现同目标的开放 PR 则返回已有结果。切换线程时丢弃旧操作的回包，部分成功后刷新状态。
- 只在服务端明确返回已提交的情况下提供重试。传输结果不明时先查 Git 日志和远端。多次检查不能锁住外部 Git 进程。未接入实时钩子日志、特性分支创建和默认分支二次确认。
- `cargo test --offline -p cgear-workspace --test a61_stacked --test workspace_integration -- --test-threads=1` 23 项通过。post-commit 切分支首次暴露提交号错误，修复后通过。服务端 forge_integration、phase3_ergonomics_integration 各 1 项通过。`nsh check && nsh test` 436 项通过。隔离 Chromium 的 stacked-retry 在首次推送失败后暂存另一份修改，补本地裸仓库再重试，确认只推送原提交且新暂存保留。未连接外部托管服务。

## 2026-12-24 执行阶段和耗时

参照同一上游版本的 GitManager.ts、GitWorkflowService.ts 与 GitActionsControl.tsx。每次操作或重试单独生成 actionId，先注册监听再 POST。服务器在真实执行点发出 prepare、stage、commit、push、pull_request 中实际到达的阶段。gitActionProgress 按会话投递，客户端按环境、线程和动作匹配，HTTP 完成时释放监听。进度允许丢失，不含命令参数或钩子日志，不触发重复执行。最终成功或错误以 HTTP 返回为准。

服务端和工作区 140 项 Rust 测试、NSH 定向 50 项与隔离 Chromium 108 项通过。证据 `2026-12-23T18-53-32-986Z-91e66b07-9a64-4e7d-9e7e-1b3dcf66ecbc` 中 stacked-progress 覆盖临时 pre-commit 钩子执行时的状态、耗时、另一会话不接收进度和重试仅推送。

## 2026-12-24 默认分支推送确认

核对同一上游版本 GitActionsControl.tsx 第 1262–1304 行及 GitActionsControl.logic.test.ts。Changes 以状态中的 isDefaultRef 判定，推送、设置上游重试及包含推送的组合操作确认后才发出，单独提交保持原流程。确认绑定环境、线程、分支及原组合请求。直接推送也传 expectedBranch，服务端发现已切换时返回 400。该检查无法阻止其他进程在检查之后切换分支。尚未加入一键新建特性分支。独立新建 PR 的确认见 [A68](a68-branch.md)。

隔离 Chromium `2026-12-23T18-56-42-705Z-d8e787cc-5b03-4e12-8cd0-9b4ab73cee86` 验证取消推送、Esc 关闭组合确认、零写请求及消息草稿保留。NSH 用延迟切线程覆盖弹窗存续期间的目标切换。phase3_ergonomics_integration 验证推送目标过期时拒绝。
