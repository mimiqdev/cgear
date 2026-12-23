# A13 MCP 配置 — Batch 1 交付记录

2026-12-23 集成补记（原提交 `97574fb`，上游 `739704f1`）。三个设置测试的模拟路由已修正为 /api/mcp-servers。实测必填错误回焦、新建后回读、取消删除和确认删除。仅使用合成配置，未启动 MCP 子进程。界面遮挡敏感值，服务端 env 和 headers 仍以明文返回。OAuth 与网关未覆盖。 `nsh check`、`nsh test` 357 项、隔离 Chromium `drive.mjs --approval` 52 项通过。证据目录 `2026-12-23T14-27-17-342Z-7e4d4f46-191e-4bce-bb90-7c93779b4465`。下文保留独立批次记录。

- **基线提交**：`dc4191a`（分支 `mmq/9fd72486`）
- **上游对照**：`/tmp/t3code@739704f1`
  - `apps/web/src/components/settings/McpServerDialog.tsx`
  - `apps/web/src/components/settings/ToolsSettingsPanel.tsx`
  - `packages/client-runtime/src/mcpServerForm.ts`
  - `packages/client-runtime/src/mcpServerForm.test.ts`
- **范围对照**：[review-ui.md](review-ui.md#L32)（A13 MCP 配置）、[delivery-matrix.md](delivery-matrix.md) 阶段 3
- **边界约束**：仅改动 `SettingsDialog.tsx` 的 MCP 分区、独立 MCP 表单/面板组件与对应测试；未改动 `Sidebar`、`Workspace`、`runtime`、`verify`、`src/contracts.ts`、`crates/`、`schema.sql` 或路线图；未实现认证流程、外部连接或工具调用；未接触真实配置、线上服务或数据库，未重启，未委派子代理。

## 本批改动

1. **`src/ui/mcpServerForm.ts`（新增）**
   - 依现有真实 `McpServerConfig` / `McpTransport`（`/api/mcp-servers`）契约实现纯逻辑层：
     - 独立 `stdio` / `http` 子草稿，编辑态与新增态均支持切换传输类型且不把 `stdio` 环境变量串到 `http` 请求头。
     - 按行编辑参数（`args` 一行一项，支持含空格参数）；若未改动原始参数文本，通过 `savedArgs` 原样保留原始参数数组（含空字符串或换行）。
     - 环境变量与请求头结构化行编辑（`McpVariableDraft`），逐字段校验空名、非法字符（空格/`:`/`=`/控制字符）、重复键（环境变量区分大小写，HTTP 请求头不区分大小写）与空敏感值。
     - 名称校验按现有真实 API 放宽为非空、≤120 字符、无控制字符、当前环境不重名（不区分大小写，编辑时排除自身）。
     - HTTP URL 校验支持 `http://` / `https://` 及 `${NAME}` / `${NAME:-default}` / `${env:NAME}` 引用形式。
     - **敏感值保护**：按常见敏感键名（`TOKEN`/`SECRET`/`KEY`/`PASS`/`AUTH`/`COOKIE`/`Authorization`/`X-Api-Key` 等）识别敏感变量与请求头；新建行默认开启 `Secret`（`masked={true}`）；编辑态加载既有敏感项时清空输入框并保留 `savedValue`，留空提交时原样保留原密钥，重命名留空时随键移动，仅在输入新值时替换；保存值未替换前禁用 `Secret` 关闭；列表摘要对敏感 URL 查询参数脱敏（`api_key=•••`）并在错误消息中脱敏长度 ≥4 的敏感值。
     - **权限错误识别**：识别 `RpcHttpError` 401/403 及 `forbidden` / `insufficient_scope` / `access_denied` / `permission_denied`，提示缺少 `access:read` 或 `access:write` 权限。
     - **异步代际隔离与脏状态判断**：`shouldApplyMcpAsyncResult(expectedEnvId, currentEnvId, expectedGen, currentGen)`、`isMcpDraftDirty`。

2. **`src/ui/McpSettingsPanel.tsx`（新增）**
   - 导出可复用 `McpServerForm` 与完整 `McpSettingsPanel`：
     - 字段级 `role="alert"` 内联错误提示与红色错误边框，提交校验失败时自动聚焦首个错误字段。
     - 异步保存/新增/启停/删除失败时保留草稿与表单打开状态，展示脱敏错误提示，不污染列表；支持重试。
     - 切换环境或关闭弹窗时立即递增代际并重置列表、新增/编辑草稿、删除确认与横幅反馈，丢弃旧环境的迟到异步响应，防止跨环境数据与敏感草稿泄漏。
     - **并发删除保护**：编辑中的服务器在刷新后若已不存在，渲染独立 `mcp-edit-orphaned-<id>` 容器与 `mcp-edit-removed-<id>` `role="alert"` 提示并禁用保存，避免重新创建已删除服务器。
     - **删除二次确认、取消与焦点恢复**：点击 Delete 展开行内确认行（`mcp-delete-confirm-row-<id>`）；`Escape` 优先取消删除确认并回焦 Delete 按钮，其次取消编辑表单并回焦 Edit 按钮；编辑表单打开时自动聚焦名称输入框；新增成功后清空草稿并回焦名称输入框；通过 `onGuardChange` / `registerEscapeCancel` 与父级协作，仅在 `mcp` 分区且处于编辑/删除确认态时拦截 `Escape`。
     - **权限提示**：支持可选 `canWrite` prop（只读场景禁用写入控件）；真实 API 返回 401/403 时显示 `settings-mcp-permission-notice` 并保留用户草稿。
     - 保留既有 MCP `testID`（`settings-mcp-refresh`、`mcp-configured`、`mcp-add`、`mcp-edit-<id>`、`settings-mcp-toggle-<id>`、`settings-mcp-delete-<id>`、`mcp-edit-name/command/args/url/save-<id>`、`settings-mcp-new-name/transport/command/args/url`、`settings-mcp-add`），变量/请求头行改为结构化控件 `*-var-add`、`*-var-name-<i>`、`*-var-value-<i>`、`*-var-secret-<i>`、`*-var-remove-<i>`、`*-var-error-<i>`。

3. **`src/ui/SettingsDialog.tsx`（仅 MCP 分区接线与清理）**
   - 移除迁出的内联 MCP 信号、解析器、处理函数与 JSX（净减 556 行：`+41/-597`）。
   - `loadAll(envId)` 在切换环境时立即清空 `mcpServers`，避免短暂展示旧环境条目。
   - 在 `Dialog onCancel` 中仅当 `section() === "mcp" && mcpEscapeGuard()` 时交由 `mcpEscapeCancel` 接管，保留 A10/A11/A12/A14 现有行为与 `settingsSearch` 目标锚点（`mcp-configured` / `mcp-add`）。

4. **测试（新增，全部使用合成数据与隔离 mock）**
   - `src/ui/mcpServerForm.test.ts`：6 项单元测试，覆盖脱敏加载/留空保留/重命名迁移/替换、参数精确保留与按行拆分、名称/命令/URL/`${NAME}`/重复键/空敏感值校验、传输切换隔离、URL 与错误文本脱敏、403 权限识别与异步代际守卫。
   - `src/ui/mcpSettingsPanel.fixture.tsx` & `src/ui/mcpSettingsPanel.test.tsx`：2 项 NSH 无头集成测试，直接走真实 `ClientRegistry` + `/api/mcp-servers` HTTP stub 与真实 `settings-scope-environment` 选择器，覆盖内联校验、重复名、敏感值掩码与错误回显脱敏、异步失败保留草稿与重试保秘、删除确认/编辑表单 `Escape` 优先级与不误关弹窗、慢速旧环境更新不污染新环境、403 权限提示、并发删除禁保存、以及从设置搜索直达 `mcp-add`。

## 实测中发现并修复的问题

1. **外部删除时编辑提示被 `<Each>` 卸载**：测试首次运行时，刷新后 `alpha-stdio` 从列表移除，原本嵌在列表行内的编辑表单与 `mcp-edit-removed-alpha-stdio` 随行一起卸载。已在 `McpSettingsPanel.tsx` 增补独立孤立编辑提示分支（`mcp-edit-orphaned-<id>`），保持禁用态表单与 `This MCP server no longer exists.` 可见可关闭。
2. **测试写法修正**：`mcpSettingsPanel.test.tsx` 中 `nsh/test` 网络 stub 若返回永不 resolve 的 deferred Promise 会阻塞后续事件并触发 `signal timed out`，已改为参照 `settingsSearch.fixture.tsx` 在 fixture 内用 `setTimeout(300)` 模拟慢速旧环境响应；同时将环境变量输入 testID 断言与 `Select` 选择方式对齐实际实现。

## 验证命令与结果

以下验证均在隔离临时环境下完成，未接触线上服务、真实配置或数据库：

| 命令 | 结果 |
| --- | --- |
| `nsh check` | ✓ No type errors in src |
| `nsh test src/ui/mcpServerForm.test.ts` | ✓ 6 passed, 0 failed (37ms) |
| `nsh test src/ui/mcpSettingsPanel.test.tsx` | ✓ 2 passed, 0 failed (1.2s) |
| `nsh test src/ui/settingsSearch.test.tsx` | ✓ 3 passed, 0 failed (1.2s) |
| `nsh test src/ui/appearanceSettings.test.tsx` | ✓ 3 passed, 0 failed (921ms) |
| `nsh test src/ui/keybindings.test.tsx` | ✓ 2 passed, 0 failed (732ms) |
| `nsh test src/ui/connectionDiagnostics.test.tsx` | ✓ 5 passed, 0 failed (1.2s) |
| `node scripts/check-repo.mjs` | ✓ check-repo passed (5 structural checks, 0 violations) |

说明：本批未改动任何 Rust crate，未运行 `cargo test`。

## 未覆盖项与剩余依赖（供协调者评估）

- **服务端敏感值真正脱敏与 `valueRedacted` / `storedAs` 契约**：现有 `crates/cgear-server/src/settings_api.rs` 仍按明文 `Record<string, string>` 返回 `env` 与 `headers`，本批只能在 UI 层通过键名启发式掩码与脱敏显示降低暴露面，无法阻止网络响应携带明文。需协调者在共享契约/服务端设计真正的密钥引用与响应脱敏方案（或结合暂缓项 B10）。
- **客户端会话 `scopes` 主动暴露**：现有 `src/runtime/registry.ts` 未向 UI 暴露当前环境的 `AuthScope[]`，本批 `McpSettingsPanel` 已预留 `canWrite?: boolean` 并在真实 API 返回 401/403 时进入提示态，但无法在发请求前预先置灰只读连接。
- **未纳入本批的上游 A13 能力**：按任务边界未做 OAuth 客户端注册/网关登录登出流程、外部连接、服务器图标、按代理工具/授权状态、失败项跳转与 `codexMcpToolApprovals` 管理，亦未做项目级 MCP 服务器作用域（现有契约仅支持环境级 `/api/mcp-servers`）。
- **名称格式差异**：上游 `McpServerName` 限制为小写字母/数字/`-`/`_` 且字母开头；本仓库现有真实 API 允许空格与大写（如 `"Filesystem Server"`），本批保持与真实 API 兼容，未收紧正则。
- **实机浏览器与读屏验证**：已通过 NSH Linux 无头集成测试；打包 Web UI 的真实浏览器视觉/焦点环/读屏播报（含 `aria-invalid` 在 NSH Web 端 DOM 映射）及 macOS 待集成后由协调者复测。
- **既有测试 stub 路由注记（未修改）**：扫描发现 `src/ui/settingsSearch.test.tsx`、`appearanceSettings.test.tsx`、`projectProfilePanel.test.tsx` 中 mock 路由写成 `/api/mcp/servers`，而真实 `rpcClient.ts` 请求 `/api/mcp-servers`。按范围约束本批未改动上述文件，供协调者后续顺手统一。
