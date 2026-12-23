# A68 分支切换后的 PR 与 CI · 2026-12-24

核对 T3 Code `739704f1` 的 `apps/web/src/components/pullRequest/usePullRequestDetail.ts`、`apps/web/src/state/pullRequests.ts` 与 `apps/server/src/pullRequest/PullRequestService.ts`。上游按环境与 PR 引用保留详情。C-Gear 的线程入口仍按当前检出分支查询。

- HTTP 与未指定分支的 MCP watch 在查询缓存前读取当前分支。显式 watch 保留目标分支。工作区失效和新请求阻止先前请求回填缓存。GitHub 返回其他来源分支时隐藏结果。
- 客户端按环境与线程元组隔离，忘记或重新配对时清理。检出成功或状态读取发现分支变化时重取。标题栏切换环境或线程时清理日志、创建、重跑与刷新状态。
- 隔离验证通过。运行 `cargo test --offline -p cgear-server --test forge_integration -- --test-threads=1`（1，临时 Git 仓库与假 gh，含 detached HEAD、分支错配、切回与 watch），`cargo test --offline -p cgear-workspace --test forge_remote -- --test-threads=1`（6），`nsh check`、`nsh test src/runtime/smoke.test.ts --filter "phase 1 git"`（1，迟到响应与遗忘清理）和 `nsh test src/ui/ui.test.tsx`（1，配对冒烟）。
- 未实测真实托管平台、浏览器切环境与多账号。外部切换依赖下次状态读取，尚无独立订阅。PR 活动、评审与产物仍待实现。

2026-12-24 全量回归补正。未读取过 PR 的线程在 checkout 后不触发额外 PR 请求。首次回归由 smoke.test.ts 的 checkout 断言检出，修正后 450 项 NSH 测试通过。

## 2026-12-24 按需读取 PR 活动

对照 T3 Code `739704f1` 的 `packages/contracts/src/pullRequest.ts`、`apps/web/src/components/pullRequest/PullRequestDetailPanel.tsx` 与 `apps/server/src/pullRequest/PullRequestService.ts`。从标题栏打开 PR 默认显示 Checks。进入 Comments、Reviews 或 Commits 才读取相应内容，切换后撤销旧读取。刷新按钮重读当前活动。翻页按 ID 去重，失败时保留已加载内容并可重试原页。

`GET /api/threads/{thread_id}/pull-request/activity` 要求 orchestration:read。参数为 number、url、headBranch、kind、page。仓库由线程工作区远端确定，传入 URL 只用于比较。读取前校验 PR 编号、网页 URL 及来源分支，读取后复核分支与远端。身份不符返回 409。GitHub 使用 gh api，Forgejo 使用 curl。每页 30 条，满页显示加载更多，恰好满页时最后可能再读一次空页。正文按 UTF-8 边界保留至多 8192 字节，显示截断提示。

隔离验证使用临时 Git 仓库、假 gh 与 curl。forge_integration 验证 HTTP 三类活动、分支和 URL 冲突，forge_remote 覆盖 Forgejo 第二页，activity 单测验证大 ID、缺 ID 和多字节截断。NSH handoffAdopt.test.tsx 的 PR 用例使用真实 ChatHeader 和模拟 HTTP，检查按需读取、翻页失败重试、切标签与空态。尚未验证真实账户与浏览器 PR 交互。行内评审线程、回复、反应、产物、主动订阅与跨 PR 列表仍待实现。

## 2026-12-24 隔离浏览器验证

`drive.mjs --approval` 使用打包 Web、临时服务和本地 Git，令 `CGEAR_GH_BIN` 指向临时目录中的 `fixture-gh.cjs`。仿真地址为 `github.example.invalid`。页面从 Changes 的本地分支订阅进入 PR #31，打开评论并加载第 31 条，确认首条只出现一次、末页无下一页。随后读取评审和提交。在弹窗仍打开时由 Git 切回无 PR 的分支，确认标题入口、活动标签和旧提交都消失。未访问真实托管平台，未验证真实账号权限或远端主动推送。

## 2026-12-24 GitHub 行内评审讨论串

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/source-control-github/src/server/pullRequestReviews.graphql`、`gitHubPullRequestJson.ts`、`packages/contracts/src/pullRequest.ts`、`apps/server/src/pullRequest/PullRequestService.ts` 和 `apps/web/src/components/pullRequest/PullRequestDetailPanel.tsx`。

- 标题栏 PR 弹窗在 GitHub 仓库显示 Threads。只在打开后读取，通过 `GET /api/threads/{thread_id}/pull-request/discussions` 传入 number、url、headBranch、可选 after 和 reviewThreadId。需要 orchestration:read。工作区和目标仓库通过当前线程解析，URL 仅用于比对。查询前后核对分支，返回前复核远端、PR URL、来源分支和串所属 PR 的 GraphQL ID。目标变化返回 409。
- 每次读取最多 100 个讨论串，每串首批 10 条评论，更多回复按独立游标读取，每次最多 100 条。过滤平台折叠评论，保留原始路径、左右侧、解决状态和过期状态，过期不显示行号。每条正文最多显示 8192 字节。失败保留已经读取的内容，Retry 重试原游标。关闭、切页和刷新取消原请求。
- 隔离验证覆盖不同 PR 或讨论串 ID、部分 GraphQL 错误、游标缺失、UTF-8 裁剪、失败重试、跨页重复评论和失效行号。使用模拟 gh 和真实 Git 的隔离 Chromium 104 项通过，证据目录 `2026-12-23T18-42-25-125Z-aadc8ac5-3a54-4747-89b5-e60ced502188`。
- 当前是只读讨论列表。未验证真实 GitHub 或企业版 GraphQL。Forgejo 讨论串、写回复、解决与反应、差异行内嵌讨论仍有缺口。
- 本批 `nsh check` 与 NSH 全量 530 项通过，`cargo test --offline -p cgear-workspace -p cgear-server -- --test-threads=1` 137 项通过。

## 2026-12-24 PR 和 CI 实时状态

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/vcs/VcsStatusBroadcaster.ts`、`apps/server/src/pullRequest/PullRequestService.ts` 与 `apps/web/src/components/pullRequest/PullRequestDetailPanel.tsx`。

前台线程首次 HTTP 查询识别到支持的平台后，使用带 threadId 和 subscriptionId 的 `subscribePullRequest`、`unsubscribePullRequest` 与 `pullRequestStatus`。与本地 Git 订阅合计每连接最多 32 项，要求 orchestration:read。重连更换订阅 ID，后台、切线程和卸载释放订阅。服务端每次发送前检查工作区绑定。

同一检出目录共用一个按需查询任务，复用 15 秒缓存。连续未变化时倍增间隔至最多 300 秒，有变化后回到 15 秒。仅查询时间变化不发送。手动刷新与自动查询在同一锁内发布，固定分支的 MCP 查询不向当前检出发布。最后一个订阅释放后停止轮询，已发出的外部查询允许结束。不会创建 MCP 唤醒任务或运行 git fetch。

客户端按服务端 fetchedAt 拒绝旧结果。同分支查询报错时保留已有 PR。PR URL 或分支变化关闭旧弹窗，单纯 CI 变化不清空评论页。服务端依靠轮询，未使用托管平台 webhook。评论内容和产物不在本次订阅内。

隔离验证通过 `nsh check`、全量 NSH 546 项、服务端 lib 与 forge_integration、a47_command_output_integration 共 14 项，以及 Web 打包与 Chromium 107 项。浏览器证据 `2026-12-23T18-50-32-076Z-ceb16dc0-b033-42ed-9912-1e9b40da83f3` 中 pr-live-ci 核对实际 WS 帧、页头检查数和第二页评论。平台使用模拟 gh，未连接真实账号。

## 2026-12-24 标题菜单和独立创建 PR

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/web/src/components/chat/ChatHeader.tsx`、`apps/web/src/hooks/useThreadActionMenu.ts` 和 `apps/web/src/components/GitActionsControl.tsx`。Chromium 中原桌面 Menu.popup 未显示线程动作，现用 nsh/base Menu。保留双击重命名，按 NSH 0.11.0 Web clickCount 的 1、2、3 循环只对第二击重命名。验证了双击、Escape、方向键、再次单击打开菜单。

独立创建 PR 在提交时重读 Git 状态，明确提交 head，默认分支要求再次确认，拒绝来源与基点相同。验证时拦截 POST 模拟冲突，断言确认前零请求、确认后仅一次并包含 main 与 release。未向真实平台提交。NSH 552 项和隔离 Chromium 113 项通过，证据 `2026-12-23T19-02-33-170Z-0f08ff9c-2e9d-44da-a3df-4f4dc098dfcd`。

## 2026-12-24 PR 头提交变化

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/source-control-github/src/server/sourceControlProvider.graphql.ts`、`packages/source-control-forgejo/src/server/forgejoPullRequests.ts` 和 `apps/web/src/components/pullRequest/PullRequestDetailPanel.tsx` 第 837–850、2181–2206 行。

GitHub 读取 `headRefOid`，Forgejo 读取 `head.sha`。两个入口共用 `PullRequestInfo.headSha`。只有完整、非零的 40 或 64 位十六进制对象 ID 才写入快照，客户端展示前八位。Forgejo 只使用通过校验的值查询提交状态。缺失时不从本地 HEAD、分支名或同名跟踪分支推断。现有查看者订阅会传播仅头提交改变的快照，MCP 监视任务仍只按原有状态变化唤醒。

打开中的 open PR 若出现另一已知头提交，保留已加载的提交页，暂停提交翻页并提示 Load new commits。用户主动刷新后重读活动首页。CI 单独变化不清空评论页。平台活动接口没有固定到指定提交的分页游标，在服务端轮询观察到变化之前仍可能读到变更后的活动。没有实现拉取 PR、检出 PR 或覆盖本地分支。

复测使用 `forge_remote` 的模拟 Forgejo、`forge_integration` 的模拟 GitHub CLI 和隔离 Chromium 的 `pr-live-ci`、`pr-new-head`，不依赖真实托管平台账号。

本批 cgear-workspace 与 cgear-server 通过 204 项，NSH 通过 687 项，隔离 Chromium 通过 155 项。实测旧提交页含 30 条，收到仅 headSha 变化的推送后不再显示下一页，主动刷新后只显示新列表。
