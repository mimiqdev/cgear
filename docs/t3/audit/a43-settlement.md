# A43 线程结算与重新打开

2026-12-24 对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/orchestrationV2.ts`、`apps/server/src/orchestration-v2/Orchestrator.ts`（6089–6171）、`apps/server/src/terminal/Manager.ts`（5082–5162）与 Web 的 `threadActionMenu.logic.ts`、`Sidebar.logic.ts`。

## 行为

- 侧栏单线程菜单可结算或重新打开。结算取消置顶，客户端清除本机稍后提醒。侧栏提供标识、筛选和计数。显式重新打开、置顶和常规人工发送可恢复活动状态。
- 现有 dispatch 处理 `threadSettle`、`threadUnsettle`。事务内写入 ThreadUpdated 和按线程级联删除的 `thread_settlements`，快照返回 settledOverride、settledAt、unsettledAt。重复结算不再次清理终端。
- 归档、交接保护、检查点修复、活动或排队运行、待答请求、未完成的本地或远端委派会阻止结算。服务端核查运行记录，防止空闲外观掩盖排队任务。
- 事务提交后锁定本次终端集合，在后台关闭标记 stopOnSettle 的脚本和确认空闲的 shell。未标记时保留忙碌、最近 500 ms 有输入、探测期间变更或状态无法确认的会话及已退出记录。忙碌判断依赖 Linux 进程信息。

## 隔离验收

NSH 全量测试通过 724 项。Rust 全工作区串行离线测试通过 493 项，真实 Claude 与 Codex 探测两项跳过。A43 涵盖重复命令、队列与远端委派、SQLite 重开和级联删除。peer_handoff_integration 覆盖真实 shell 清理和旧命令重放。打包 Web 的 Chromium `--approval` 通过 168 项，含 sidebar-settlement 和 sidebar-settled-filter。

## 边界

仅显式结算。未实现自动计时或 PR 触发、独立折叠分区、MCP 操作和跨机结算同步。提交后清理尚无持久作业，进程中断可能丢失清理。未自动执行 [B03 生命周期脚本](b03-lifecycle.md)。未部署到开发服务。

## A02 批量操作

2026-12-24 对照同一上游提交的 `apps/web/src/components/Sidebar.tsx`（1978–2007、2263–2286）。选择栏和右键菜单按状态分别显示 Settle 和 Un-settle 的数量，跳过已归档或已处于目标状态的线程。沿用 C-Gear 的逐项执行、取消和部分失败反馈。每次请求前重新核对可见性和操作条件。只在成功结算后移除相应本机提醒。服务端仍逐项核查运行、交接和委派状态。

侧栏 NSH 定向测试 41 项通过，覆盖跨环境重复 ID、混合状态计数、执行中状态改变及菜单回调。此前 Chromium 数字仅涵盖单线程。尚未实现 T3 扫动手势及联合结算共享工作树的处理，取消不撤回已发送命令。

合并脚本角色转移与批量结算后，NSH 全量 728 项通过，隔离 Web 打包成功。

2026-12-24 后续更新。已验证[工作树结算脚本](b03-settle.md)与未启动任务的重启恢复。仅项目设置可启用自动执行，导入带结算标记的仓库声明先打开编辑器确认。自动 setup 仍待补。

2026-12-24 补充。[工作树初始化与重试](b03-setup.md)已接入。隔离 Chromium 验证了失败终端、显式重试及随后结算。初始化与结算脚本在登记终端时共享交接写入保护。
