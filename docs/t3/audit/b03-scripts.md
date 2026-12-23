# B03 项目脚本手动运行 · 2026-12-24

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/{project,t3ProjectFile}.ts`、`apps/web/src/projectScripts.ts`、`components/ProjectScriptsControl.tsx` 和 `lib/projectScriptTerminal.ts`。上游复用空闲抽屉终端，排除面板终端。当前只有面板终端，每次新建，避免把命令写进正在运行的程序。

脚本列表按环境、线程和检出目录读取，限制清单大小为 1 MiB，提示无效项。菜单列出来源和命令。运行前复查脚本身份与内容，变更后要求重新选择。发送失败显示错误，发送成功只表示已交给终端，执行结果由终端显示。

隔离验证通过。cgear-workspace 69 项，phase3_ergonomics_integration 1 项，nsh check 和 nsh test 472 项。重新构建 release 和 Web 后运行 drive.mjs --approval，Chromium 81 项通过。其中 script-revalidate 在菜单打开后更换命令，验证未新建终端。script-panel 重新选择后验证新终端退出码。

已读取生命周期、图标与预览元数据。配置编辑、自动运行、按脚本停止和 B50 预览尚未接入。

补测清单在菜单打开后变成无效 JSON，旧命令不执行。修复清单后在原菜单选择 Reload project scripts，再选择新命令，Chromium 验证退出码为 8。全工作区 Rust 测试 358 项通过，跳过 1 项真实 Codex CLI 探针。

### 2026-12-24 项目设置契约

对照 T3 Code 739704f1 的 apps/web/src/components/chat/useProjectScriptEditing.ts 和 packages/shared/src/projectScripts.ts，脚本编辑归属项目，运行目录跟随当前线程。GET scripts 的 revision 只跟踪项目设置，空字符串表示尚未设置。客户端 saveProjectScripts 向同一路径 POST expectedRevision 和完整 settings 脚本列表。成功返回新的 revision 与已保存列表，客户端重新读取合并后的清单。此步只定义契约与客户端，服务端和编辑器另验。
