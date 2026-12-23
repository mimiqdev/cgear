# A68 分支切换后的 PR 与 CI · 2026-12-24

核对 T3 Code `739704f1` 的 `apps/web/src/components/pullRequest/usePullRequestDetail.ts`、`apps/web/src/state/pullRequests.ts` 与 `apps/server/src/pullRequest/PullRequestService.ts`。上游按环境与 PR 引用保留详情。C-Gear 的线程入口仍按当前检出分支查询。

- HTTP 与未指定分支的 MCP watch 在查询缓存前读取当前分支。显式 watch 保留目标分支。工作区失效和新请求阻止先前请求回填缓存。GitHub 返回其他来源分支时隐藏结果。
- 客户端按环境与线程元组隔离，忘记或重新配对时清理。检出成功或状态读取发现分支变化时重取。标题栏切换环境或线程时清理日志、创建、重跑与刷新状态。
- 隔离验证通过。运行 `cargo test --offline -p cgear-server --test forge_integration -- --test-threads=1`（1，临时 Git 仓库与假 gh，含 detached HEAD、分支错配、切回与 watch），`cargo test --offline -p cgear-workspace --test forge_remote -- --test-threads=1`（6），`nsh check`、`nsh test src/runtime/smoke.test.ts --filter "phase 1 git"`（1，迟到响应与遗忘清理）和 `nsh test src/ui/ui.test.tsx`（1，配对冒烟）。
- 未实测真实托管平台、浏览器切环境与多账号。外部切换依赖下次状态读取，尚无独立订阅。PR 活动、评审与产物仍待实现。

2026-12-24 全量回归补正。未读取过 PR 的线程在 checkout 后不触发额外 PR 请求。首次回归由 smoke.test.ts 的 checkout 断言检出，修正后 450 项 NSH 测试通过。
