# A24 Composer 自动队列与人工草稿隔离第 1 批

## 2026-12-23 主线集成校正

独立提交 `b5f8c1f` 合入时补充服务端保护。对带有结构化委派通知的轮次，禁止按普通排队消息手动编辑、取消、启动、提升及变更排序位置。单事务核对重排后的完整顺序，保留自动位置的用户重排仍可用。暂停与整体恢复仍有效。前端按代理和服务端标志过滤，也排除未加载消息详情的自动轮次。三通道调度、同父轮合并及投递状态机另行验收。

- 日期：2026-12-23
- 基线：`a725329`（独立工作树分支 `mmq/647b33ba`）
- 上游对照：`/tmp/t3code` @ `739704f19f2800bba80974f4b0fb28f8ecee43d6`
  - `apps/server/src/orchestration-v2/QueuedRunOrder.ts`：`isAutomaticCompletionRun`、`queuedRunsInDeliveryOrder`（自动完成/通知运行独立于人工队列，按投递顺序固定）
  - `packages/client-runtime/src/state/threadWorkflows.ts`：`getUserQueuedThreadRuns`、`deriveThreadQueueWorkflowState`、`queuedRunMoves`（用户队列只包含可编辑的人工运行）
  - `apps/server/src/orchestration-v2/Orchestrator.ts`：`dispatchQueuedRunReorder`、`dispatchQueuedRunEdit`（拒绝重排/编辑自动投递）
  - `packages/client-runtime/src/userMessage.ts`、`apps/web/src/components/chat/composerPromptHistory.ts`（自动投递消息不作为用户历史召回）
- 审计来源：本批 P0 A24 任务、[review-runtime.md](review-runtime.md)（A45 关于自动完成运行不可编辑/重排的保护缺口）
- 本批改动范围（未改共享契约、`schema.sql`、依赖、路线图、其他任务文件、线上服务、真实配置或 DB，未重启服务，未再委派）：
  - `src/ui/composerQueue.ts`：自动队列判定、用户队列过滤、保留自动位置的全量 run id 重排辅助
  - `src/ui/ChatComposer.tsx`：只将人工队列项暴露为用户队列；自动项隔离编辑、撤销、历史、恢复与快捷键提升；保持 hold/resume
  - `src/ui/composerQueue.test.ts`、`src/ui/composerQueue.test.tsx`、`src/ui/composerQueue.fixture.tsx`：纯逻辑与混合队列隔离测试
  - `docs/t3/audit/a24-composer.md`（本记录）

## 核对结论与改动

### 1. 仅 `createdBy === "agent" && creationSource === "server"` 视为自动队列项

- `composerQueue.ts` 新增 `isAutomaticQueuedRun`，严格比较两个字段；`agent/client`、`agent/mcp`、`user/server`、`system/server` 均不视为自动项。
- `getUserQueuedEntries` 对应上游 `getUserQueuedThreadRuns`：过滤自动项，只把人工队列项交给 Composer 队列 UI。
- `ChatComposer` 保留排序后的全量 `allQueuedEntries`（含自动项）用于全量 run id 重排；`queuedEntries` 是过滤后的用户队列，用于计数、折叠、编辑、撤销、草稿恢复、快捷键提升和行渲染。

### 2. 自动项禁止作为用户可编辑、撤销、历史、恢复或快捷键提升项

- **可编辑**：自动项不出现在人工队列行；`startEditQueuedRun`、`updateEditingQueuedText`、`saveEditQueuedRun` 增加自动项守卫。
- **撤销**：队列 effect 对不在用户队列中的 undo offer 直接清理；`undoQueuedEdit` 遇到自动项只清理 offer，不发送 `runEditQueued`。
- **历史**：自动队列消息不进入 Composer `sentHistory`；测试在混合队列与重载后验证空草稿按上键不会召回自动投递文本。
- **恢复**：活动编辑或持久化 dirty edit draft 指向自动运行时不迁移到 Composer、不显示恢复提示，直接清除该草稿；人工队列草稿仍按原逻辑恢复。隐藏的自动项也不产生图片预览/取消/立即启动入口。
- **快捷键提升**：`headQueuedEntry` 来自用户队列，混合队列中自动项排在前面时 `⌘/Ctrl+Shift+Enter` 仍提升首个人工项；仅自动项时 `canPromoteHeadQueued` 为 false，不绑定提升快捷键且不发 `runPromoteQueuedToSteer`/`runStartQueued`。

### 3. 仅自动项时不出现伪人工队列

- 无人工队列项时，队列标题、计数、行与编辑/取消/重排控件均不渲染；`composer-queued-strip` 仅因 undo/recovery/queue error 或 hold/resume 提示出现。
- 当 `queueHeld` 且仍有排队项（包括仅自动项）时保留暂停横幅与 `Resume queue` 按钮，`queueResume` 命令和 `resumeQueuedRuns` 流程未改动。

### 4. 用户队列重排保持全量 run id 契约且自动项位置固定

- `reorderQueuedRunIdsForMove` 在人工子队列内交换相邻人工项，再按原全量列表重建 `run_ids`：自动项保留在原来的全量索引，人工项填入剩余索引。
- `moveQueuedRun` 改用该辅助并传入 `allQueuedEntries`，仍向 `runReorderQueued` 发送全量 run id 列表；自动项本身不可移动。
- 例：全量 `[a1, u1, a2, u2, a3]` 将 `u1` 下移得到 `[a1, u2, a2, u1, a3]`；自动项保持在索引 0、2、4。

## 验证命令与结果

全部 NSH 测试在独立工作树内使用内存 Storage、假网络与 fixture 数据，未接触线上服务或数据库，未重启服务：

- `nsh check`：`✓ No type errors in src`
- `nsh test src/ui/composerQueue.test.ts`：`7 tests: 7 passed, 0 failed`（新增 1 项自动分类与固定槽位重排纯逻辑测试）
- `nsh test src/ui/composerQueue.test.tsx`：`7 tests: 7 passed, 0 failed`（新增 3 项：混合队列隔离、仅自动项无伪人工队列与 hold/resume、持久化自动草稿丢弃而人工草稿保留）
- 相关 Composer 回归：
  - `nsh test src/ui/composerIsolation.test.tsx`：`3 passed; 0 failed`
  - `nsh test src/ui/composerCompletion.test.ts`：`5 passed; 0 failed`
  - `nsh test src/ui/composerCompletion.test.tsx`：`3 passed; 0 failed`
  - `nsh test src/ui/composerStash.test.tsx`：`4 passed; 0 failed`
  - `nsh test src/ui/composerAttachments.test.tsx`：`3 passed; 0 failed`
  - `nsh test src/ui/composerImagePreview.test.tsx`：`2 passed; 0 failed`
- `node scripts/check-repo.mjs`：`✓ check-repo passed (5 structural checks, 0 violations)`
- 本批未修改 Rust 代码，未运行 `cargo test`。

## 剩余缺口与后续依赖

1. **服务端队列保护仍需 A45/共享契约改造**：本批仅在 Composer UI 隔离自动项；服务端 `RunEditQueued`/`RunReorderQueued`/`RunPromoteQueuedToSteer` 等直接命令仍未拒绝自动运行，也不持久化上游 `delegatedCompletion`/`notification`/`queuePosition` 标记与三车道交错排序。跨端防绕过需后续统一修改 `cgear-contracts`、`schema.sql` 与 `cgear-core`。
2. **自动项判定口径**：按本批要求仅使用 `createdBy === "agent" && creationSource === "server"`；C-Gear 目前未持久化自动投递来源细分，因此该口径会覆盖所有 agent+server 排队运行（包括重启续跑、定时/自动恢复等）。若未来需要区分“自动投递”与“用户可编辑的代理消息”，应增加上游等价的消息级标记后再收窄 UI 过滤。
3. **历史与恢复边界**：C-Gear 的 Composer 历史仅记录本客户端发送的文本，不直接从线程历史推导，因此不存在自动队列消息进入 `sentHistory` 的现有路径；若后续改为从线程消息构建可召回历史，必须复用上游 `resolveUserMessagePresentation` / `buildComposerPromptHistoryEntries` 的归因排除规则。已持久化且对应运行已不在当前快照中的旧草稿无法判定是否自动项，仍按原恢复逻辑处理。
4. **未实测项**：未执行 Web 打包、真实隔离 `cgear-server` + Chromium 浏览器集成、真实自动委派/重启续跑投递或真实服务端测试；共享文档（`delivery-matrix.md`、`review-runtime.md`、`ROADMAP.md`、`coverage.md` 等）由协调者统一更新。
