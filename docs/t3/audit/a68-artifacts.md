# A68 PR 产物与 A67 Forgejo 状态归属

2026-12-24 对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`。

- `packages/source-control-github/src/server/GitHubPullRequestApi.ts` 的 getPullRequestArtifacts 按 commit_oid 查询 PR 产物，每页 5 条，依据 Link 响应头判断下一页。与 Actions 的工作流压缩包分开。
- `apps/web/src/components/pullRequest/PullRequestArtifactsTab.tsx` 在激活时查询，按修订展示列表，单条展开。C-Gear 复用 pull-request/activity，kind 为 artifacts 时要求 headSha，复查仓库、PR URL、编号、分支、提交和返回条目。页面限制 64 MiB（含响应头），正文保留前 32,000 个 Unicode 标量。更新后等待用户刷新，按编号去重，翻页失败重试当前页。
- generic 使用 TimelineMarkdown，embedded_html 使用 TextView 静态清洗子集。链接不跳转，图片不加载，脚本不运行。可切换源码。截断、没有可见内容的 HTML 和未知类型仅显示源码。未接入上游单独取回大 HTML 的接口、外链和交互脚本。
- `packages/source-control-forgejo/src/server/forgejoPullRequestJson.ts` 的 forgejoChecks 将 status.id 用作 sequence，仅 target_url 指向详情。C-Gear 不再从状态编号推导作业或运行编号。界面提供 CI 任务列表及已有详情链接。明确指定编号的后端接口保留，未接入按状态自动定位作业。

## 隔离验证

- cargo test --offline 在 cgear-workspace 执行 --lib forge（9 项）与 --test forge_remote（6 项），在 cgear-server 执行 --test forge_integration（1 项），全部使用 -- --test-threads=1。覆盖错版拒绝、分页响应头、长多字节正文、Forgejo 状态 911 与详情运行 77 分离。使用假 gh 和 curl。
- nsh check 和 handoffAdopt、markdownExtensions 相关测试通过。隔离 Chromium --approval 共 162 项通过，pr-artifact 在临时 Git 工作区打开静态 HTML 后切回源码，证据目录 `2026-12-23T23-41-51-481Z-7e3d3d3c-2265-4476-8076-ae39f71331c7`。后续 Forgejo 按钮调整另以 NSH 无头测试验证。没有访问真实托管服务。
