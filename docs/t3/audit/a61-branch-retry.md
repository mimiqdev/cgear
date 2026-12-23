# A61 组合操作的分支校验与分步恢复

2026-12-24，参照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/git.ts`、`apps/server/src/git/GitManager.ts` 4966 起和 `apps/web/src/components/GitActionsControl.tsx` 1250 起。

- Changes 在提交时带上 expectedBranch，服务端开始时和提交、推送、设置上游、创建 PR 前检查分支。复合推送从 detached HEAD 提前拒绝。Git 钩子切换分支时从原引用读取提交号。
- C-Gear 的 resume 携带 step 和完整 commit。只允许对原分支当前 HEAD 继续失败的推送或 PR，不暂存或再提交。重试 PR 先查询该分支，发现同目标的开放 PR 则返回已有结果。切换线程时丢弃旧操作的回包，部分成功后刷新状态。
- 只在服务端明确返回已提交的情况下提供重试。传输结果不明时先查 Git 日志和远端。多次检查不能锁住外部 Git 进程。未接入实时钩子日志、特性分支创建和默认分支二次确认。
- `cargo test --offline -p cgear-workspace --test a61_stacked --test workspace_integration -- --test-threads=1` 23 项通过。post-commit 切分支首次暴露提交号错误，修复后通过。服务端 forge_integration、phase3_ergonomics_integration 各 1 项通过。`nsh check && nsh test` 436 项通过。隔离 Chromium 的 stacked-retry 在首次推送失败后暂存另一份修改，补本地裸仓库再重试，确认只推送原提交且新暂存保留。未连接外部托管服务。
