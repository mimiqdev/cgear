# A61 逐文件提交 UI · 2026-12-24

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/web/src/components/GitActionsControl.tsx`（提交文件列表、`excludedFiles`/`selectedFiles`、`allSelected`/`noneSelected`、`runDialogAction`、默认分支确认中的 `filePaths`）与 `docs/t3/audit/a61-files.md` 的 C-Gear 契约基线。本次只改 UI 及专属辅助、测试和记录，未改共享契约、schema、runtime、Rust 服务端、依赖或其他模块。

## 改动范围

- `src/ui/ChangesTab.tsx`：Actions 区新增「Files to commit」显式选择面板；实现选择集合、空选禁用、`filePaths` 注入、`stageAll` 互斥、默认分支确认/特性分支/组合提交透传、重试剔除 `filePaths`、状态刷新与分支/线程/环境切换清理。
- `src/ui/commitFileSelection.ts`（新增）：可提交状态文件过滤、选择排序/裁剪/切换、全选和带 resume 重试请求构造等纯逻辑。
- `src/ui/commitFileSelection.test.ts`（新增）：纯逻辑测试。
- `src/ui/commitFileSelection.fixture.tsx` / `src/ui/commitFileSelection.test.tsx`（新增）：隔离 NSH 无头 UI fixture 与测试，全部使用内存 HTTP 桩，无真实服务、数据库或文件系统。
- `docs/t3/audit/a61-files-ui.md`（本记录）。

## 实现行为

- **候选文件**：只读取 `GitStatusSnapshot.entries`，按仓库相对路径展示一次；排除以 `/` 结尾的目录条目、`conflicted` 冲突条目与空路径。重命名按新路径 `entry.path` 选择，行内保留旧路径提示；同路径 staged/unstaged 合并为一个候选项。列表明确说明所选文件提交完整工作区版本（含 staged 与 unstaged 改动），并说明目录和冲突文件被排除。
- **显式选择模式**：默认关闭，原暂存区提交与 Stage all 流程完全保留。打开面板时清除 `stageAll` 并禁用该开关；面板为空时提交按钮禁用、特性分支按钮不显示，键盘回车由 `runStackedAction` 拦截并提示至少选择一个文件。关闭面板清空本次选择。
- **请求**：显式模式始终发送 `filePaths`（按 Git 状态顺序，即使全选也显式发送），同时 `stageAll: false`；面板关闭时省略 `filePaths` 并沿用原 `stageAll` 值。`commit`、`commit_push`、`commit_push_pr` 与 `featureBranch` 均可携带选择。
- **默认分支确认与重试**：默认分支确认框的 Continue 与「Check out feature branch & continue」保留原请求中的 `filePaths` 及 PR 参数。提交成功但 push/PR 失败时生成的 `resume` 请求通过 `retryStackedActionRequest` 删除 `filePaths`，并继续强制 `featureBranch: false`、`stageAll: false`、原 `expectedBranch` 与 resume 信息。
- **状态与上下文隔离**：候选文件变化只裁掉已不在状态中的已选路径，不会自动选中新出现的文件；分支变化（含状态刷新发现的外部切分支）、线程或环境切换都会关闭显式面板并清空选择，原有提交草稿等流程不受影响。

## 验证

- `nsh check`：通过，无类型错误。
- `nsh test src/ui/commitFileSelection.test.ts src/ui/commitFileSelection.test.tsx`：8 项通过（4 项纯逻辑 + 4 项 UI）。
- `nsh test src/ui/changesAutoRefresh.test.tsx src/ui/commitFileSelection.test.ts src/ui/commitFileSelection.test.tsx`：16 项通过，覆盖原有 Changes 自动刷新、默认分支确认、特性分支草稿回归。
- `node scripts/check-repo.mjs`：5 项结构检查通过。
- `git diff --check`：通过。

## 缺口与边界

- 本工作树基线只在契约中新增了 `GitStackedActionRequest.filePaths?: string[]`；`crates/cgear-workspace/src/stacked.rs` 尚未消费该字段。因此本批只验证 UI 到请求体的显式选择、过滤、清理和重试剔除，未在真实 Git 仓库做端到端部分提交验证；完整工作区版本、重命名旧路径补齐、服务端空选择/stageAll/resume 校验与目录/冲突拒绝仍依赖后续服务端实现。
- 未运行 `nsh test` 全量套件，仅运行受影响的定向测试。
- 未接触线上服务、真实配置、数据库，未重启服务，未再委派子代理。

## 2026-12-24 主线合验

服务端已在 [逐文件提交](a61-files.md) 接入 filePaths。NSH 623 项通过。隔离 Chromium --approval 133 项通过，证据 `2026-12-23T20-10-22-963Z-0ed0b610-62cc-4d7a-af70-ae0ec7f5e09b`。从默认分支确认框创建特性分支，仅提交勾选的未暂存 README.md，检查 later.txt 的暂存内容和未暂存追加分别保留，未配置远端时仍可重试推送。首轮验证中清理夹具时 Git 拒绝直接移除部分暂存文件，已改用 restore --staged 后清理临时文件。复测时自动刷新检查失败，改为等待回到 main 后的新订阅快照，再测得外部编辑 778 ms、切分支与提交 1282 ms、额外 HTTP 状态读取 0 次。
