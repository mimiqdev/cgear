# B03 项目脚本手动运行 · 2026-12-24

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/{project,t3ProjectFile}.ts`、`apps/web/src/projectScripts.ts`、`components/ProjectScriptsControl.tsx` 和 `lib/projectScriptTerminal.ts`。上游复用空闲抽屉终端，排除面板终端。当前只有面板终端，每次新建，避免把命令写进正在运行的程序。

脚本列表按环境、线程和检出目录读取，限制清单大小为 1 MiB，提示无效项。菜单列出来源和命令。运行前复查脚本身份与内容，变更后要求重新选择。发送失败显示错误，发送成功只表示已交给终端，执行结果由终端显示。

隔离验证通过。cgear-workspace 69 项，phase3_ergonomics_integration 1 项，nsh check 和 nsh test 472 项。重新构建 release 和 Web 后运行 drive.mjs --approval，Chromium 81 项通过。其中 script-revalidate 在菜单打开后更换命令，验证未新建终端。script-panel 重新选择后验证新终端退出码。

已读取生命周期、图标与预览元数据。配置编辑、自动运行、按脚本停止和 B50 预览尚未接入。

补测清单在菜单打开后变成无效 JSON，旧命令不执行。修复清单后在原菜单选择 Reload project scripts，再选择新命令，Chromium 验证退出码为 8。全工作区 Rust 测试 358 项通过，跳过 1 项真实 Codex CLI 探针。

### 2026-12-24 项目设置契约

对照 T3 Code 739704f1 的 apps/web/src/components/chat/useProjectScriptEditing.ts 和 packages/shared/src/projectScripts.ts，脚本编辑归属项目，运行目录跟随当前线程。GET scripts 的 revision 只跟踪项目设置，空字符串表示尚未设置。客户端 saveProjectScripts 向同一路径 POST expectedRevision 和完整 settings 脚本列表。成功返回新的 revision 与已保存列表，客户端重新读取合并后的清单。此步只定义契约与客户端，服务端和编辑器另验。

### 2026-12-24 项目设置服务端

GET /api/threads/{thread_id}/scripts 需要 orchestration:read。POST 同路径需要 access:write，最多 100 条，仅接受 settings 来源。项目 ID 由线程查出。每个项目在 server_settings 使用独立的 project_scripts:<project_id> 键。事务内核对 expectedRevision，冲突返回 409。清空列表仍保留新版本，删除项目时一并删除该键。合并时按去首尾空白、转小写的名称覆盖（2026-12-24 [编辑器联调修正](b03-editor.md)）当前工作树同名声明，移除覆盖后恢复仓库版本。命令在拥有读取权限的配对端可见，请勿填写密钥。保存不执行脚本。

隔离测试 phase3_ergonomics_integration 覆盖并发竞争仅一次成功、只读拒绝、非法来源和重复项、同项目共享、不同项目隔离、重新打开 SQLite、清空回退、项目删除后拒写。该测试和 a18_access_control_integration 共 5 项通过。cargo check --offline -p cgear-server 与 debug 构建通过。编辑界面另验。

### 2026-12-24 B03 / B50 手动运行后自动预览

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/web/src/components/chat/useChatTerminalActions.ts` 第 296–319 行。选择脚本前显示自动打开的地址。重新读取清单时，来源、命令、名称、地址或自动打开选项有变就要求重新选择。发送终端输入成功后按环境、线程、服务器地址和配对会话校验一次性请求。沿用在线、preview:operate 和 Direct-IP 地址限制，无法预览时保留终端并提示。该操作不等待开发服务就绪，不在生命周期事件中自动运行项目命令。

NSH 定向 22 项、类型检查、Web 打包通过。隔离 Chromium --approval 135 项通过，证据 `2026-12-23T20-51-44-794Z-2c26bb85-7a3e-4e0b-82b1-c2fe3892d9a6`。仅改预览配置时不会新建 PTY 或导航，重选后真实 PTY 创建且预览地址仅请求一次，无配对凭据。页面由独立 origin 夹具提供。
