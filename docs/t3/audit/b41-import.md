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

- 来源三元组按换行拼接，取 SHA-256 的前 32 个十六进制字符生成 `thread:import:` ID。拒绝含控制字符的来源标识。回执包含 threadId、projectId、created 和 runId。重试相同来源时只返回原回执并将 created 置为 false，不覆盖历史或追加新续跑。删除线程会级联删除来源记录。
- `thread_imports`、历史事件、首次续跑及出箱写入同一 SQLite 事务。历史按输入顺序保存，至多 2,000 条，每条至多 200,000 字符，仍受 HTTP 请求体总量限制。拒绝其他角色、无效时间和远端运行 ID。模型只接收有界历史摘要，沿用 A22 的成功结算规则。
- 仅限当前本地项目共享检出。子代理不可调用，链接来源、隔离工作树、交接锁定或归档上下文均拒绝。默认运行模式要求审批，权限上限取主机、调用运行与父线程的交集。
- 真实回环 HTTP/MCP 和临时 SQLite 测试覆盖并发重试、纯历史读取顺序与无运行、错误角色和时间、跨项目拒绝、不同来源隔离、首次续跑和重复回执及模式收窄。工具目录和子代理隔离用例通过。
- 尚缺 scratch、bundle、分支与分组、跨机链接来源、UI 来源标记、结构化续跑附件。与上游分两步派发不同，本批只在第一次创建时接受续跑，后续跟进使用 cgear_thread_send。未做物理双机或真实模型验收。

本批集成运行 `cargo test --offline --workspace -- --test-threads=1`，411 项通过，0 项失败，真实 Codex 探针 1 项按原配置忽略。仓库结构与 T3 审计检查通过。
