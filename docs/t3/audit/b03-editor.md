# B03 项目脚本编辑器 · 2026-12-24

基线 `48b0430`（`feat(scripts): define revisioned project settings and client operations`）。对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的以下源码：

- `apps/web/src/components/projectScriptEditor.tsx`
- `apps/web/src/components/ProjectScriptsControl.tsx`
- `apps/web/src/projectScripts.ts`
- `apps/web/src/components/chat/useProjectScriptEditing.ts`
- `packages/shared/src/projectScripts.ts`
- `packages/contracts/src/t3ProjectFile.ts`

## 实现

- `src/ui/ChatHeader.tsx`：活动线程的脚本菜单始终可用，即使合并清单为空也能打开并新增。脚本运行项保留既有 `project-script-${id}`、`header-project-scripts`、`header-script-notice`、`project-script-retry` 与运行前重新读取并核对 id/name/command 的拦截。菜单新增 `project-script-add`、项目设置编辑项 `project-script-edit-${id}` 和仓库声明导入项 `project-script-import-${id}`（同名已有设置时显示 Overwrite）。
- `src/ui/ProjectScriptEditor.tsx`：新增项目脚本编辑器对话框和纯辅助。表单支持名称、命令、图标（6 种既有图标选项）、预览 URL、工作树创建运行、等待初始化完成（`async: false`）、结算时运行、结算时停止、自动打开预览；不包含快捷键字段，也未接入快捷键写入。保留并回写已有脚本的全部现有选项。删除使用命名确认面板，确认文案使用已保存名称。
- 保存只提交完整的 `source: "settings"` 脚本列表，并附带当前 `expectedRevision`。新增 ID 固定使用 `settings:` 前缀，后缀仅 ASCII 小写字母、数字和短横线，整体不超过 100 字符，并按合并清单与设置清单去重。名称 trim 后非空且不超过 100 字符，命令 trim 后非空且不超过 16384 字符，名称/命令/预览 URL 均拒绝 NUL。
- `registry.listProjectScripts(env, tid)` 的结果保存 `revision`、合并脚本清单与警告。导入仓库声明按名称（忽略大小写与首尾空白）覆盖同名设置脚本；已有设置保留原 ID，否则分配新的 `settings:` ID。仓库与设置声明之外的脚本不会写入保存列表。
- 每次保存（新增、编辑、删除、导入）成功后都会再次调用 `listProjectScripts` 重读合并清单。HTTP 409 或 `code: "conflict"` 保留完整草稿，显示重新加载提示和 Reload 按钮；Reload 只更新 revision/清单/警告，不清空草稿。编辑中的脚本若在刷新后消失则拒绝保存为 Script not found。
- 线程/环境/工作区根目录作用域变化时关闭编辑器并推进保存代次。保存、重读和 409 重载在请求前后都核对捕获的 env/thread/scope 与编辑请求 token；旧线程的返回不会写入新线程状态。编辑器与导入流程不调用 `createTerminal` / `sendTerminalInput`，不触发 PTY。
- 窄屏：对话框宽度和内部滚动高度按 `windowSize()` 约束，页脚操作可换行；在 390×700 视口验证对话框、字段、页脚按钮和图标弹层均在视口内。

## 验证

全部在独立工作树和隔离 headless NSH 测试中执行，未访问线上服务、真实配置或数据库，未重启任何进程。

- `nsh check`：通过。
- `nsh test src/ui/projectScriptEditor.test.ts src/ui/projectScriptEditor.test.tsx`：12 项通过。覆盖 ID 规则、字段校验、选项往返、同名覆盖、仅提交 settings 列表、成功重读、409 草稿保留/重载、导入 409 重试、删除、切线程并发保存不串写、图标选择及 390px 窄屏布局；测试网络断言未创建终端。
- `nsh test src/ui/handoffAdopt.test.tsx src/ui/previewPanel.test.tsx`：通过。
- `nsh test`：全量 NSH 测试 614 项通过。
- `node scripts/check-repo.mjs`：5 项结构检查通过。
- `git diff --check`：通过。

## 缺口

- 服务端 `/api/threads/{thread_id}/scripts` 的 POST 持久化、revision 冲突响应与合并规则不在本任务允许改动范围；本工作树服务端当前仅有 GET 脚本接口。编辑器按基线 `48b0430` 已定义的 `registry.listProjectScripts` / `registry.saveProjectScripts` 契约实现，并用隔离网络桩验证；与服务端任务合并后仍需复验真实持久化与 409。
- 按要求不加快捷键：没有快捷键录入、冲突检查或快捷键写入，`keybindingsStore` 未改。
- 既有生命周期选项（`runOnWorktreeCreate`、`async`/`waitForSetup`、`runOnSettle`、`stopOnSettle`）与 `previewUrl`/`autoOpenPreview` 可编辑并持久化，但本变更只负责设置编辑，不自动启动进程或打开预览；运行仍走既有菜单手动路径和新终端。
- 图标沿用 `src/ui/icons.tsx` 的既有图标映射（test/lint 为 check、configure 为 settings、build 为 wrench、debug 为 terminal、play 为 play）；未新增图标资产文件。
- 未运行打包 Web/Chromium 驱动或 `verify` 技能（本任务不触碰线上服务且改动范围仅 UI、辅助、测试与本记录）；窄屏验证为 390×700 headless 布局检查，未覆盖真实设备。

## 2026-12-24 主线联调

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/shared/src/projectScripts.ts`、`projectScriptEditor.tsx` 与 `useProjectScriptEditing.ts`。本地保留按名称合并仓库与设置脚本的规则。服务端和编辑器统一忽略名称大小写，拒绝重复名称。生命周期和自动打开标记仅保存元数据。

NSH 全量 615 项、服务端 phase3_ergonomics_integration 1 项通过。打包 Web 和隔离服务运行 drive.mjs --approval 共 131 项通过，证据目录 `2026-12-23T19-56-43-478Z-a477570f-c029-4e3e-9d97-ba3bc4c8bd28`。导入脚本后另一客户端更新版本，旧版保存返回 409，重读仍保留草稿，可显式重新保存。删除覆盖后仓库声明恢复，清单未改，编辑未创建终端。

2026-12-24 后续更新。已验证[工作树结算脚本](b03-settle.md)与未启动任务的重启恢复。仅项目设置可启用自动执行，导入带结算标记的仓库声明先打开编辑器确认。自动 setup 仍待补。

2026-12-24 补充。[工作树初始化与重试](b03-setup.md)已接入。隔离 Chromium 验证了失败终端、显式重试及随后结算。初始化与结算脚本在登记终端时共享交接写入保护。
