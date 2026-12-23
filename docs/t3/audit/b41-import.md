# B41 本地项目历史导入

2026-12-24 对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/orchestration-v2/ThreadImportService.ts` 与 `packages/contracts/src/orchestratorMcp.ts`。本批实现项目内的独立 MCP 入口。跨机接管继续沿用 [A22](a22-handoff.md) 的原线程 ID 和权限围栏。

在支持 MCP 的本地项目主线程中用 `tool_search` 查找 `cgear_thread_import`。按以下形态提供参数，替换为当前项目和已开启的模型实例。省略 `continuationPrompt` 时仅导入历史，不启动模型。

```json
{
  "source": {"environmentId":"env_source","threadId":"thread_source","handoffId":"transfer_1"},
  "projectId":"project_current",
  "title":"Imported notes",
  "modelSelection":{"instanceId":"pi","model":"default"},
  "messages":[
    {"role":"user","text":"What changed?","createdAt":"2026-12-24T00:00:00Z"},
    {"role":"assistant","text":"The test suite now includes retries.","createdAt":"2026-12-24T00:00:10Z"}
  ]
}
```

- 来源三元组按换行拼接，取 SHA-256 的前 32 个十六进制字符生成 `thread:import:` ID。拒绝含控制字符的来源标识。回执包含 threadId、projectId、created 和 runId。重试相同来源时 created 为 false，不覆盖历史。已续跑时返回原 runId。删除线程会级联删除来源记录。
- `thread_imports`、历史事件、首次续跑及出箱写入同一 SQLite 事务。历史按输入顺序保存，至多 2,000 条，每条至多 200,000 字符，仍受 HTTP 请求体总量限制。拒绝其他角色、无效时间和远端运行 ID。模型只接收有界历史摘要，沿用 A22 的成功结算规则。
- 仅限当前本地项目共享检出。子代理不可调用，链接来源、隔离工作树、交接锁定或归档上下文均拒绝。默认运行模式要求审批，权限上限取主机、调用运行与父线程的交集。
- 真实回环 HTTP/MCP 和临时 SQLite 测试覆盖并发重试、纯历史读取顺序与无运行、错误角色和时间、跨项目拒绝、不同来源隔离、首次续跑和重复回执及模式收窄。工具目录和子代理隔离用例通过。
- 尚缺 scratch、bundle、分支与分组、跨机链接来源、结构化续跑附件。未做物理双机或真实模型验收。

本批集成运行 `cargo test --offline --workspace -- --test-threads=1`，411 项通过，0 项失败，真实 Codex 探针 1 项按原配置忽略。仓库结构与 T3 审计检查通过。

## 2026-12-24 补发续跑与来源回跳

对照同一上游的 `ThreadImportService.startContinuation`、`threadMoveMessageId` 与 `apps/web/src/components/chat/TimelineUserMessageRow.tsx` 的 `ThreadMovedRow`。纯历史导入后可用同一来源、模型和交互模式补发 continuationPrompt。仅允许尚无本地运行、空闲、未暂停、未归档、无待答请求或交接与恢复锁的线程启动，重新计算权限上限。无法补发时保留历史，runId 为空。首次创建与补发共用首轮构造函数，出箱和续跑 ID 在一个事务中提交。并发补发测试只创建一个运行。

线程详情的 importSource 暴露来源环境、线程和可空的续跑 ID。补发时已打开的时间线通过 itemUpserted 同步。只有匹配线程、发送者、来源、运行 ID 和专用消息 ID 的续跑才绘制分隔行。相同运行中的其他输入正常显示。已连接目录中能找到来源线程时提供 Open original thread。这里复制历史，保留源线程，故标签使用 Thread imported。

验证通过。Rust 工作区 411 项通过、真实 Codex 探针 1 项忽略，nsh check、nsh test 624 项及隔离 Web 打包通过。首次 Chromium 点击落在侧栏自动排序防误触期，改为按线程 ID 定位并等待保护窗口结束。复测 drive.mjs --handoff 的 9 项通过，证据 `2026-12-23T20-29-00-007Z-4a38fa97-ec59-4ff3-914c-3b8c80fe9076/import-divider.png`。使用单台隔离回环服务与合成 Pi，物理双机待验。
