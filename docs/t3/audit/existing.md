# 已有模块的功能差距

共 76 项仍有差距。原 75 项中 A65 已核销，B01、B03 从未开始清单移入。编号沿用初审，末尾核销记录不计入总数。

本轮按 [路线图](ROADMAP.md) 复核 Phase 1–3 涉及的 22 个编号，逐项比较合并后的实现和上游契约。其余条目沿用上游同一版本的初审并校正本地引用。

对照基线为 T3 Code（`T/` 指 /tmp/t3code，`739704f19f28`）与 C-Gear（`C/` 指本仓库，`da8f4b9eb59a`）。行号对应这两个版本。按用户行为和服务契约对照，HTTP、WS、MCP 或 NSH 有等效实现即计入已有能力。源码静态调研未验证实际运行效果，未找到入口的结论限于本次检索范围。测试、构建脚手架、文档站和营销站不计为产品模块。

[已有模块差距](existing.md) · [未开始模块](unstarted.md) · [上游 RPC 与本地入口索引](rpc.csv)

## 工作台、导航与项目

|编号与模块|已有实现|上游能力与缺项|源码依据|
|---|---|---|---|
|A01 侧栏组织|环境、项目、线程树，置顶及归档|补跨检出分组、可调行布局和拖动排序。检查同库不同路径的聚合与展开状态|[`C/src/ui/Sidebar.tsx:767`](../../../src/ui/Sidebar.tsx#L767)<br>`T/apps/web/src/sidebarProjectGrouping.ts:21`<br>`T/apps/web/src/components/Sidebar.drag.ts:74`<br>`T/apps/web/src/components/settings/SidebarRowLayoutRow.tsx:124`|
|A02 多选操作|单行 Pin、Fork、Archive 和复制 ID|补区间选择、切换选中与批量动作，处理 Shift 和焦点冲突|[`C/src/ui/sidebarBulkSelection.ts:90`](../../../src/ui/sidebarBulkSelection.ts#L90)<br>`T/apps/web/src/threadSelectionStore.ts:24`<br>`T/apps/web/src/components/Sidebar.shiftGuard.ts:39`|
|A03 线程筛选|全部、运行、置顶、归档四档|补稍后提醒、预设时长、自定义时刻和恢复展示|[`C/src/ui/Sidebar.tsx:245`](../../../src/ui/Sidebar.tsx#L245)<br>`T/apps/web/src/components/Sidebar.snooze.ts:21`<br>`T/apps/web/src/components/CustomSnoozeDialog.tsx:45`|
|A04 项目入口|目录浏览、手填路径及创建临时项目|未找到从已有线程创建项目的命令和入口。仍缺移动工作区和添加到另一台机器|[`C/crates/cgear-server/src/workspace_api.rs:894`](../../../crates/cgear-server/src/workspace_api.rs#L894)<br>[`C/crates/cgear-server/src/workspace_api.rs:932`](../../../crates/cgear-server/src/workspace_api.rs#L932)<br>[`C/src/ui/Sidebar.tsx:1322`](../../../src/ui/Sidebar.tsx#L1322)<br>`T/packages/contracts/src/rpc.ts:553`<br>`T/apps/web/src/components/AddProjectToMachineDialog.tsx:81`|
|A05 项目资料|项目保存标题、根目录和默认模型|补颜色、图标、站点图标与项目级默认行为编辑|[`C/src/contracts.ts:695`](../../../src/contracts.ts#L695)<br>`T/apps/web/src/components/settings/ProjectSettingsPanel.tsx:177`<br>`T/apps/web/src/components/settings/ProjectFaviconPickerDialog.tsx:41`|
|A06 导航|主页面、环境/项目/线程、Topic 视图及 Needs You 筛选统一为 `WorkspaceLocation`，经 `navigate()` 写入可前进后退的历史（2026-12-28，#157）；右栏可重开关闭的标签|缺草稿及线程深链、通用视图恢复与手势导航|[`C/src/runtime/navigationHistory.ts:33`](../../../src/runtime/navigationHistory.ts#L33)<br>[`C/src/runtime/registry.ts:1288`](../../../src/runtime/registry.ts#L1288)<br>[`C/src/ui/RightPanel.tsx:241`](../../../src/ui/RightPanel.tsx#L241)<br>`T/apps/web/src/navigationHistory.ts:10`<br>`T/apps/web/src/reopenClosedView.ts:24`<br>`T/apps/web/src/components/HistorySwipeNavigation.tsx:101`|
|A07 命令面板|匹配线程、消息正文和项目，提供新建、配对、切换主题等动作|补分层查找、线程动作、设置直达、端口转发项和主题选择|[`C/src/ui/CommandPalette.tsx:249`](../../../src/ui/CommandPalette.tsx#L249)<br>`T/apps/web/src/components/CommandPaletteLookups.ts:77`<br>`T/apps/web/src/components/CommandPalettePortForwardItems.tsx:36`<br>`T/apps/web/src/components/CommandPaletteThreadActions.tsx:73`|
|A08 后台通知|浏览器通知和窗口聚焦|补事件分级配置、音效解锁、未读角标和跨线程通知协调|[`C/src/ui/Sidebar.tsx:681`](../../../src/ui/Sidebar.tsx#L681)<br>`T/apps/web/src/threadNotifications.ts:9`<br>`T/apps/web/src/components/settings/NotificationSettings.tsx:16`|
|A09 布局|左右栏宽度存储及收起|补面板动画配置、线程独立窗口及其状态同步|[`C/src/ui/Workspace.tsx:194`](../../../src/ui/Workspace.tsx#L194)<br>`T/apps/web/src/panelAnimations.ts:9`<br>`T/apps/web/src/threadPopoutStore.ts:32`<br>`T/apps/web/src/components/ThreadPopoutHost.tsx:185`|

## 设置与运维

|编号与模块|已有实现|上游能力与缺项|源码依据|
|---|---|---|---|
|A10 分层设置|服务器默认权限、工作区模式、自动标题和自定义指令|补按项目及环境选择作用域、继承来源、恢复继承和按具体设置搜索|[`C/src/ui/SettingsDialog.tsx:1664`](../../../src/ui/SettingsDialog.tsx#L1664)<br>`T/apps/web/src/components/settings/SettingsScopeContext.tsx:121`<br>`T/apps/web/src/components/settings/SettingInheritance.tsx:163`<br>`T/apps/web/src/components/settings/settingsSearch.ts:104`|
|A11 外观|系统、深色、浅色三档|补主题导入、配色预览、CSS 编辑、字体族与字号、对比度处理|[`C/src/ui/SettingsDialog.tsx:1620`](../../../src/ui/SettingsDialog.tsx#L1620)<br>`T/apps/web/src/components/settings/ThemeImportDialog.tsx:166`<br>`T/apps/web/src/components/settings/ThemeCssEditor.tsx:6`<br>`T/apps/web/src/components/settings/TypographySettings.tsx:355`<br>`T/apps/web/src/appearanceContrast.ts:3`|
|A12 快捷键|设置页展示快捷键|补录制和删除映射、条件表达式、键盘布局适配、配置错误提示|[`C/src/ui/SettingsDialog.tsx:3031`](../../../src/ui/SettingsDialog.tsx#L3031)<br>`T/apps/web/src/components/settings/KeybindingsSettings.tsx:1521`<br>`T/packages/client-runtime/src/keybindingWhen.ts:36`<br>`T/packages/contracts/src/rpc.ts:661`|
|A13 MCP 配置|stdio 和 HTTP 配置支持新增、编辑、启停和删除，含环境变量及请求头|补图标、网关登录登出、按代理列工具与授权状态|[`C/src/ui/SettingsDialog.tsx:1104`](../../../src/ui/SettingsDialog.tsx#L1104)<br>`T/apps/web/src/components/settings/McpServerDialog.tsx:41`<br>`T/packages/contracts/src/rpc.ts:584`<br>`T/packages/contracts/src/rpc.ts:655`|
|A14 诊断|显示版本、地址、连接和对象计数|补进程树、信号操作、主机资源与历史曲线、追踪诊断、连接分步诊断|[`C/src/ui/SettingsDialog.tsx:3065`](../../../src/ui/SettingsDialog.tsx#L3065)<br>`T/packages/contracts/src/rpc.ts:697`<br>`T/apps/web/src/components/settings/ResourceTelemetryDiagnostics.tsx:887`<br>`T/apps/web/src/components/settings/ConnectionDiagnosisDetails.tsx:31`|
|A15 命令行|serve、invite、status、revoke 和 peer 配对|补项目与线程操作、doctor、trace、usage、服务安装和停止、升级与卸载入口|[`C/crates/cgear-server/src/main.rs:40`](../../../crates/cgear-server/src/main.rs#L40)<br>`T/apps/server/src/cli/app.ts:37`<br>`T/apps/server/src/cli/doctor.ts:81`<br>`T/apps/server/src/cli/service.ts:23`|

## 环境、授权与跨机协作

|编号与模块|已有实现|上游能力与缺项|源码依据|
|---|---|---|---|
|A16 环境寻址|按主机、端口和 TLS 构造 HTTP 与 WS 地址|同一环境保留多个地址、标注来源、选择及回退，提供重命名与路由管理界面|[`C/src/runtime/rpcClient.ts:96`](../../../src/runtime/rpcClient.ts#L96)<br>`T/packages/client-runtime/src/connection/routes.ts:38`<br>`T/apps/web/src/components/settings/EnvironmentRoutesList.tsx:53`|
|A17 连接恢复|重试、探测授权、按序号重新订阅|补协议兼容检查、旧主机升级提示、挂起与唤醒事件处理、主机冻结提示|[`C/src/runtime/supervisor.ts:321`](../../../src/runtime/supervisor.ts#L321)<br>`T/packages/client-runtime/src/connection/compatibility.ts:14`<br>`T/packages/client-runtime/src/connection/wakeups.ts:21`<br>`T/apps/web/src/components/HostFreezeToastCoordinator.ts:10`|
|A18 配对授权|一次性邀请、运行权限上限、会话列表和撤销|补逐项客户端权限、访问变化订阅、设备持有证明及操作授权界面。保留自有协议|[`C/crates/cgear-server/src/auth.rs:199`](../../../crates/cgear-server/src/auth.rs#L199)<br>[`C/src/contracts.ts:1272`](../../../src/contracts.ts#L1272)<br>`T/packages/contracts/src/clientRpcPermissions.ts:21`<br>`T/apps/server/src/auth/dpop.ts:22`<br>`T/apps/web/src/components/settings/SessionPermissions.tsx:9`|
|A19 凭据存储|保存含 token 的环境记录|补连接资料与凭据分离、桌面系统密钥存储适配及平台不可用提示|[`C/src/runtime/storage.ts:23`](../../../src/runtime/storage.ts#L23)<br>`T/packages/client-runtime/src/connection/credentialStore.ts:8`<br>`T/apps/desktop/src/linuxSecretStorage.ts:9`|
|A20 机器互联|列出、配对和移除链接|补拓扑图、多环境批量互联、经已连接机器发起配对和批准或拒绝请求|[`C/crates/cgear-server/src/http_ws.rs:1095`](../../../crates/cgear-server/src/http_ws.rs#L1095)<br>`T/apps/web/src/components/settings/EnvironmentsMap.tsx:399`<br>`T/packages/client-runtime/src/linkBatch.ts:32`<br>`T/packages/contracts/src/peerLink.ts:255`|
|A21 远端线程|服务端转发订阅，客户端按链接缓存事件|补经中间主机的独立只读路由、历史分页和按条读取大项|[`C/crates/cgear-server/src/http_ws.rs:802`](../../../crates/cgear-server/src/http_ws.rs#L802)<br>[`C/src/runtime/environmentStore.ts:374`](../../../src/runtime/environmentStore.ts#L374)<br>`T/packages/contracts/src/peerLink.ts:141`<br>`T/apps/web/src/linkedThreadSurface.ts:11`|
|A22 交接|预览、发送、取消，接收侧应用可选工作区包并 adopt|补来源权限随派生工作传递、受限来源的显式用户接管动作。区分接收端写入与用户解除限制|[`C/crates/cgear-server/src/handoff.rs:323`](../../../crates/cgear-server/src/handoff.rs#L323)<br>`T/packages/contracts/src/orchestrationV2.ts:126`<br>`T/packages/contracts/src/rpc.ts:672`|

## 编排与工具

|编号与模块|已有实现|上游能力与缺项|源码依据|
|---|---|---|---|
|A23 分叉合回|合回时将手写摘要或最近三条助手回复写入目标线程的系统备注|缺上游 sourcePoint 参数及按指定分叉点确定合回范围的处理|[`C/crates/cgear-core/src/orchestrator.rs:3428`](../../../crates/cgear-core/src/orchestrator.rs#L3428)<br>[`C/crates/cgear-core/src/orchestrator.rs:3498`](../../../crates/cgear-core/src/orchestrator.rs#L3498)<br>[`C/src/ui/ChatHeader.tsx:345`](../../../src/ui/ChatHeader.tsx#L345)<br>`T/packages/contracts/src/orchestrationV2.ts:4106`|
|A24 委派回执|创建任务时可选 OnComplete 或 Silent，记录观察和投递的父运行 ID|缺创建后修改唤醒策略、settled_only 语义和显式处置完成通知的命令|[`C/crates/cgear-server/src/mcp.rs:530`](../../../crates/cgear-server/src/mcp.rs#L530)<br>[`C/crates/cgear-server/src/mcp.rs:882`](../../../crates/cgear-server/src/mcp.rs#L882)<br>[`C/crates/cgear-core/src/orchestrator.rs:1454`](../../../crates/cgear-core/src/orchestrator.rs#L1454)<br>`T/packages/contracts/src/orchestrationV2.ts:4132`|
|A25 工具目录|含委派、线程读写、请求响应、计划和 PR 工具|按线程覆盖工具可见性、管理线程元数据与工作树工具、按能力公开工具|[`C/crates/cgear-server/src/mcp.rs:70`](../../../crates/cgear-server/src/mcp.rs#L70)<br>`T/packages/contracts/src/orchestrationV2.ts:3754`<br>`T/apps/server/src/mcp/WorktreeMcpService.ts:38`<br>`T/apps/server/src/mcp/McpToolExposure.ts:5`|
|A26 模型目录|枚举与选择已发现的模型|补自定义模型编辑、按作用域控制可用性、服务商颜色和多账号配置|[`C/src/runtime/registry.ts:795`](../../../src/runtime/registry.ts#L795)<br>`T/apps/web/src/components/settings/CustomModelEditor.tsx:41`<br>`T/apps/web/src/components/settings/ProviderModelsSection.tsx:127`<br>`T/apps/web/src/components/settings/ProviderAccentColorPicker.tsx:184`|

## 对话与时间线

|编号与模块|已有实现|上游能力与缺项|源码依据|
|---|---|---|---|
|A27 输入编辑|受控字符串草稿|缺富文本节点、代码块语言选择及块级编辑|[`C/src/ui/ComposerRichEditorRow.tsx:151`](../../../src/ui/ComposerRichEditorRow.tsx#L151)<br>`T/apps/web/src/components/ComposerPromptEditorTiptap.tsx:1179`|
|A28 补全|@ 路径检索与文本替换|缺随工作目录切换的技能、供应商斜杠命令和模型标签|[`C/src/ui/composerCompletionController.ts:146`](../../../src/ui/composerCompletionController.ts#L146)<br>`T/apps/web/src/components/chat/ChatComposer.tsx:1379`<br>`T/apps/web/src/components/chat/ComposerStashMenu.tsx:80`|
|A29 终端上下文|文件附件、文本引用|缺把终端选区作为独立上下文插入草稿并管理多个选区|[`C/src/ui/ChatComposer.tsx:910`](../../../src/ui/ChatComposer.tsx#L910)<br>`T/apps/web/src/components/chat/ChatComposer.tsx:1202`|
|A30 暂存|以字符串列表存取|缺同时暂存文件和图片、显示待处理或已丢失图片数量|[`C/src/ui/composerStashController.ts:327`](../../../src/ui/composerStashController.ts#L327)<br>`T/apps/web/src/components/chat/ComposerStashMenu.tsx:100`|
|A31 图片|可粘贴、选择、上传、放大|缺快照复制、图上标注并保存编辑结果|[`C/src/ui/composerAttachmentsController.ts:621`](../../../src/ui/composerAttachmentsController.ts#L621)<br>[`C/src/ui/Timeline.tsx:1179`](../../../src/ui/Timeline.tsx#L1179)<br>`T/apps/web/src/components/chat/ComposerAttachmentStrip.tsx:228`<br>`T/apps/web/src/components/chat/ImageAnnotationOverlay.tsx:280`|
|A32 运行队列|队列支持取消、即时引导、内联修改文本、放弃未保存编辑和上下移动|缺排队图片预览，未见保存后撤销编辑的操作|[`C/src/ui/composerQueueController.ts:261`](../../../src/ui/composerQueueController.ts#L261)<br>`T/apps/web/src/components/chat/QueuedRunsControl.tsx:116`<br>`T/apps/web/src/components/chat/QueuedRunsControl.tsx:369`|
|A33 发送提示|依据内容和忙碌状态判断可发送性|缺提示词长度专用校验提示、额度限制和模型回退横幅，以及后续提示词建议订阅|`T/packages/contracts/src/orchestrationV2.ts:4544`<br>[`C/src/ui/composerSendController.ts:256`](../../../src/ui/composerSendController.ts#L256)<br>`T/apps/web/src/components/chat/ComposerPromptLengthValidation.tsx:1`<br>`T/apps/web/src/components/chat/ComposerUsageLimits.tsx:50`|
|A34 模型选项|动态布尔及枚举选项，可展示未识别的已保存参数|仍缺 ultrathink 识别|[`C/src/ui/ModelPicker.tsx:438`](../../../src/ui/ModelPicker.tsx#L438)<br>[`C/src/ui/ModelPicker.tsx:471`](../../../src/ui/ModelPicker.tsx#L471)<br>`T/apps/web/src/components/chat/TraitsPicker.tsx:54`<br>`T/apps/web/src/components/chat/TraitsPicker.tsx:134`|
|A35 问答|多步选择与自定义文字|缺按请求及问题跟踪的附件草稿、附件准备与语音输入关联|[`C/src/ui/ApprovalBar.tsx:519`](../../../src/ui/ApprovalBar.tsx#L519)<br>`T/apps/web/src/components/chat/ChatComposer.tsx:33`|
|A36 审批|展示原因及序列化输入|缺 Git 推送钩子的专项审批详情|[`C/src/ui/ApprovalBar.tsx:609`](../../../src/ui/ApprovalBar.tsx#L609)<br>`T/apps/web/src/components/chat/PushHooksApprovalDetails.tsx:6`|
|A37 消息导航|线程内搜索、选择和引用|缺可悬停、选中并跳转的时间线缩略导航|[`C/src/ui/Timeline.tsx:367`](../../../src/ui/Timeline.tsx#L367)<br>`T/apps/web/src/components/chat/TimelineMinimap.tsx:48`|
|A38 Markdown 扩展|通用 Markdown、代码复制和链接处理|缺 Mermaid 图表专用渲染及 HTML 预览对话框|[`C/src/ui/Timeline.tsx:1582`](../../../src/ui/Timeline.tsx#L1582)<br>`T/apps/web/src/components/chat/MarkdownMermaidCodeBlock.tsx:12`<br>`T/apps/web/src/components/chat/HtmlRenderDialog.tsx:18`|
|A39 消息引用|引用所选纯文本|缺携带消息来源的引用标签、评论编辑和跳回计划原文后展开定位|[`C/src/ui/Timeline.tsx:686`](../../../src/ui/Timeline.tsx#L686)<br>`T/apps/web/src/components/chat/AssistantCitationCommentEditor.tsx:46`<br>`T/apps/web/src/components/chat/ProposedPlanCard.tsx:71`|
|A40 工具结果|可折叠路径及输入输出文本|缺文件读取结果专用视图|[`C/src/ui/Timeline.tsx:1775`](../../../src/ui/Timeline.tsx#L1775)<br>`T/apps/web/src/components/chat/FileReadResult.tsx:64`|
|A41 子代理面板|汇总委派任务、侧栏对话、停止与主视图打开|缺工作流分组与供应商原生子代理状态条，后者展示模型、推理等级及返回父线程操作|[`C/src/ui/SubagentsTab.tsx:131`](../../../src/ui/SubagentsTab.tsx#L131)<br>[`C/src/ui/SubagentsTab.tsx:367`](../../../src/ui/SubagentsTab.tsx#L367)<br>`T/apps/web/src/components/chat/ThreadSubagentsPanel.tsx:471`<br>`T/apps/web/src/components/chat/ProviderSubagentBar.tsx:20`|

## 编排、提供方与后台任务

|编号与模块|已有实现|上游能力与缺项|源码依据|
|---|---|---|---|
|A42 线程状态同步|更新标题、置顶、模型及模式|缺置顶与活跃列表各自排序、访问和标为未读命令，缺对应跨端状态同步|`T/packages/contracts/src/orchestrationV2.ts:3760`<br>[`C/crates/cgear-contracts/src/orchestration.rs:583`](../../../crates/cgear-contracts/src/orchestration.rs#L583)|
|A43 线程生命周期|归档、取消归档和删除|缺自动收尾候选判定、稍后处理、按时收尾和共享工作树占用检查的联动|`T/apps/server/src/orchestration-v2/ThreadSettlementService.ts:226`<br>[`C/crates/cgear-contracts/src/orchestration.rs:619`](../../../crates/cgear-contracts/src/orchestration.rs#L619)|
|A44 线程标题|从用户输入派生标题|缺初次生成、手动重新生成、按请求标识回写成功或失败结果的服务|`T/apps/server/src/orchestration-v2/ThreadTitleRegenerationService.ts:38`<br>[`C/crates/cgear-core/src/orchestrator.rs:2730`](../../../crates/cgear-core/src/orchestrator.rs#L2730)|
|A45 消息调度|服务端单命令将排队消息转引导，支持编辑、重排、取消|缺 queue.resume 和 queued-run.start 对应的显式恢复及按 ID 启动操作|[`C/crates/cgear-contracts/src/orchestration.rs:675`](../../../crates/cgear-contracts/src/orchestration.rs#L675)<br>[`C/crates/cgear-core/src/orchestrator.rs:4220`](../../../crates/cgear-core/src/orchestrator.rs#L4220)<br>`T/packages/contracts/src/orchestrationV2.ts:4021`|
|A46 历史读取|首屏和更早历史按条数、条目 ID 游标分页，时间线可向前加载|分页按条目切分，未按用户轮次对齐或限制字节数。缺独立读取大提示词的客户端契约|[`C/crates/cgear-core/src/projection.rs:600`](../../../crates/cgear-core/src/projection.rs#L600)<br>[`C/crates/cgear-core/src/projection.rs:850`](../../../crates/cgear-core/src/projection.rs#L850)<br>[`C/src/ui/Timeline.tsx:786`](../../../src/ui/Timeline.tsx#L786)<br>`T/apps/server/src/orchestration-v2/threadHistoryPaging.ts:28`|
|A47 命令输出订阅|按线程订阅事件，可单独订阅终端|缺按命令目标独立追加、结束和实时订阅输出的通道|`T/apps/server/src/orchestration-v2/CommandOutputHub.ts:53`<br>[`C/crates/cgear-server/src/http_ws.rs:659`](../../../crates/cgear-server/src/http_ws.rs#L659)|
|A48 事件存储维护|按序号保留最近事件并记下水位|缺按时间窗口分批回收已投影事件及命令回执、清理删除后仍被分叉引用的历史与统计可回收空间|`T/apps/server/src/orchestration-v2/ProjectionMaintenance.ts:26`<br>[`C/crates/cgear-core/src/projection.rs:211`](../../../crates/cgear-core/src/projection.rs#L211)|
|A49 上下文压缩|运行结束及调度器扫描空闲线程时按 token 阈值压缩，默认摘取最近三条消息预览|缺后台预制摘要、来源失效校验及按提示缓存到期时间计算的空闲窗口|[`C/crates/cgear-core/src/orchestrator.rs:1491`](../../../crates/cgear-core/src/orchestrator.rs#L1491)<br>[`C/crates/cgear-core/src/orchestrator.rs:2854`](../../../crates/cgear-core/src/orchestrator.rs#L2854)<br>[`C/crates/cgear-server/src/scheduler.rs:425`](../../../crates/cgear-server/src/scheduler.rs#L425)<br>`T/apps/server/src/orchestration-v2/BackgroundCompaction.ts:48`<br>`T/apps/server/src/orchestration-v2/IdleCompaction.ts:32`|
|A50 会话切换|按实例、目录、权限、模型名和适配器切换能力选择复用、重启续接或新会话移交|判定输入未覆盖独立的原生续接身份和模型选项变更，缺拒绝切换的分支|[`C/crates/cgear-core/src/effect_worker.rs:42`](../../../crates/cgear-core/src/effect_worker.rs#L42)<br>[`C/crates/cgear-core/src/effect_worker.rs:431`](../../../crates/cgear-core/src/effect_worker.rs#L431)<br>`T/apps/server/src/orchestration-v2/ProviderSessionTransitionPolicy.ts:31`|
|A51 额度恢复|识别错误、记录重试备注并限制次数|缺根据设置、事件和持久化候选重新计算唤醒时间，按偏好暂缓或自动恢复|`T/apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts:25`<br>[`C/crates/cgear-core/src/effect_worker.rs:1835`](../../../crates/cgear-core/src/effect_worker.rs#L1835)|
|A52 服务商实例|启动时注册三个实例，支持刷新描述|缺根据配置增删实例、重载凭据及选择性重建实例|`T/apps/server/src/provider/ProviderInstanceRegistryMutator.ts:10`<br>[`C/crates/cgear-server/src/main.rs:223`](../../../crates/cgear-server/src/main.rs#L223)<br>[`C/crates/cgear-core/src/effect_worker.rs:302`](../../../crates/cgear-core/src/effect_worker.rs#L302)|
|A53 Pi 原生会话|提供 RPC 运行、中断和请求响应|缺原生压缩命令映射、回滚时验证保留的会话头、分叉与并发屏障|`T/packages/provider-pi/src/server/adapter.ts:770`<br>`T/packages/provider-pi/src/server/adapter.ts:5115`<br>[`C/crates/cgear-provider-pi/src/adapter.rs:715`](../../../crates/cgear-provider-pi/src/adapter.rs#L715)|
|A54 Codex 回退|本地检查点回退和 app-server 会话控制|缺按原生轮次或已知轮次列表回退 Codex 线程的适配路径|`T/apps/server/src/provider/CodexThreadRevert.ts:53`<br>[`C/crates/cgear-core/src/orchestrator.rs:560`](../../../crates/cgear-core/src/orchestrator.rs#L560)<br>[`C/crates/cgear-provider-codex/src/adapter.rs:781`](../../../crates/cgear-provider-codex/src/adapter.rs#L781)|
|A55 Codex MCP 交互|处理服务端审批和用户输入|缺 MCP elicitation 的结构化表单描述、会话授权判断和响应转换|`T/apps/server/src/provider/CodexMcpElicitation.ts:121`<br>`T/apps/server/src/provider/CodexMcpElicitation.ts:301`<br>[`C/crates/cgear-provider-codex/src/adapter.rs:1291`](../../../crates/cgear-provider-codex/src/adapter.rs#L1291)|
|A56 文档附件|适配器组装文本、图片与文件路径说明|缺服务端先提取可读文档正文并复用提取结果的流程|`T/apps/server/src/provider/DocumentText.ts:49`<br>[`C/crates/cgear-provider-codex/src/adapter.rs:63`](../../../crates/cgear-provider-codex/src/adapter.rs#L63)<br>[`C/crates/cgear-provider-antigravity/src/adapter.rs:69`](../../../crates/cgear-provider-antigravity/src/adapter.rs#L69)|
|A57 计划时间|支持 UTC cron 和单次执行|缺以到期槽为基准的毫秒间隔、按本地墙钟与星期排程、夏令时和错过时段的专门处理|`T/apps/server/src/scheduledTasks/Schedule.ts:17`<br>[`C/crates/cgear-server/src/scheduler.rs:145`](../../../crates/cgear-server/src/scheduler.rs#L145)|
|A58 计划任务执行|设置页可编辑任务，支持复用或新建线程，新建时可指定模型、权限和工作区模式|缺发送方式、执行前判断脚本及创建来源|[`C/crates/cgear-server/src/scheduler.rs:223`](../../../crates/cgear-server/src/scheduler.rs#L223)<br>[`C/src/ui/ScheduledTasksSettingsPanel.tsx:76`](../../../src/ui/ScheduledTasksSettingsPanel.tsx#L76)<br>`T/packages/contracts/src/scheduledTask.ts:343`|
|A59 预备运行|提供发送和排队命令|缺先准备再释放的运行状态，以及进度、失败、重试命令|`T/packages/contracts/src/orchestrationV2.ts:3973`<br>[`C/crates/cgear-contracts/src/orchestration.rs:634`](../../../crates/cgear-contracts/src/orchestration.rs#L634)|

## 工作区、版本控制与面板

|编号与模块|已有实现|上游能力与缺项|源码依据|
|---|---|---|---|
|A60 Git 基本操作|状态、暂存、丢弃、提交、切分支、初始化、拉取及独立推送，可设置上游|缺 VCS 状态及分支变化的持续订阅|[`C/crates/cgear-server/src/workspace_api.rs:347`](../../../crates/cgear-server/src/workspace_api.rs#L347)<br>[`C/crates/cgear-server/src/workspace_api.rs:375`](../../../crates/cgear-server/src/workspace_api.rs#L375)<br>`T/packages/contracts/src/rpc.ts:604`<br>`T/packages/contracts/src/git.ts:303`|
|A61 Git 组合操作|提交、提交后推送、再创建 PR，返回步骤结果并分类钩子失败和远程拒绝|缺执行中推送阶段与钩子输出事件、执行前核对用户确认的分支 expectedBranch|[`C/crates/cgear-server/src/workspace_api.rs:407`](../../../crates/cgear-server/src/workspace_api.rs#L407)<br>[`C/crates/cgear-workspace/src/vcs.rs:648`](../../../crates/cgear-workspace/src/vcs.rs#L648)<br>`T/packages/contracts/src/git.ts:20`<br>`T/packages/contracts/src/git.ts:390`<br>`T/packages/contracts/src/git.ts:143`<br>`T/packages/contracts/src/git.ts:496`|
|A62 分支选择|按查询过滤本地引用，可包含远程引用，界面可重新请求|缺仅看远程、游标分页和服务端 refresh 参数，重新枚举只读本地已有引用|[`C/crates/cgear-workspace/src/vcs.rs:566`](../../../crates/cgear-workspace/src/vcs.rs#L566)<br>[`C/crates/cgear-server/src/workspace_api.rs:733`](../../../crates/cgear-server/src/workspace_api.rs#L733)<br>[`C/src/ui/BranchToolbar.tsx:198`](../../../src/ui/BranchToolbar.tsx#L198)<br>`T/packages/contracts/src/git.ts:151`|
|A63 隔离工作树|支持指定基准引用，按线程派生分支和目录|缺分别选择已有引用、新分支、基准和目标路径的入口，以及从 PR 准备线程和提示复用目录未追上 PR 最新提交|[`C/crates/cgear-workspace/src/worktree.rs:118`](../../../crates/cgear-workspace/src/worktree.rs#L118)<br>`T/packages/contracts/src/git.ts:164`<br>`T/packages/contracts/src/git.ts:337`|
|A64 检查点对比|可选择两个检查点引用，或将检查点与工作区比较|缺按线程自动确定完整范围、按轮次参数解析边界和分仓库返回补丁|[`C/crates/cgear-workspace/src/vcs.rs:1134`](../../../crates/cgear-workspace/src/vcs.rs#L1134)<br>[`C/src/ui/ChangesTab.tsx:799`](../../../src/ui/ChangesTab.tsx#L799)<br>`T/packages/contracts/src/checkpointDiff.ts:25`<br>`T/apps/web/src/components/DiffPanel.tsx:450`|
|A66 大型差异加载|服务端按文件计算补丁|缺元数据优先读取、分组读取、已跟踪结果的增量补齐和按文件指纹复用缓存|[`C/crates/cgear-workspace/src/vcs.rs:329`](../../../crates/cgear-workspace/src/vcs.rs#L329)<br>`T/packages/contracts/src/review.ts:39`|
|A67 源码托管驱动|内置 GitHub、Forgejo 两类分支 PR 查询|上游还注册 GitLab、GitCafe、TanStack Source、Cursor Origin、Bitbucket 和 Azure DevOps，具体能力随驱动而异|[`C/src/contracts.ts:296`](../../../src/contracts.ts#L296)<br>`T/apps/server/src/sourceControl/builtInDrivers.ts:49`|
|A68 线程 PR 与 CI|标题栏可创建 PR、查看检查日志和重跑失败的 CI|缺 PR 活动、产物、PR 和关联线程刷新订阅|[`C/src/ui/ChatHeader.tsx:389`](../../../src/ui/ChatHeader.tsx#L389)<br>[`C/crates/cgear-server/src/workspace_api.rs:1151`](../../../crates/cgear-server/src/workspace_api.rs#L1151)<br>`T/packages/contracts/src/rpc.ts:752`|
|A69 文件检索|文件和目录名称模糊检索，正文支持区分大小写与整词匹配|line_matches 按字面匹配，缺正则、匹配区间和忽略文件列表|[`C/crates/cgear-workspace/src/filesystem.rs:340`](../../../crates/cgear-workspace/src/filesystem.rs#L340)<br>[`C/crates/cgear-workspace/src/filesystem.rs:545`](../../../crates/cgear-workspace/src/filesystem.rs#L545)<br>`T/packages/contracts/src/project.ts:283`<br>`T/packages/contracts/src/project.ts:355`|
|A70 文件读取|限制在工作区内，整文件读取，二进制返回空正文|缺截断标记、可选文件缺失状态和只读外部文件契约。外部路径读取涉及本地沙箱边界，需单独决定范围|[`C/crates/cgear-workspace/src/filesystem.rs:183`](../../../crates/cgear-workspace/src/filesystem.rs#L183)<br>`T/packages/contracts/src/project.ts:483`|
|A71 文件编辑与引用|文本保存与冲突处理，选区或手填起止行可附备注插入草稿|缺可回到源文件的结构化批注、行定位及恢复编辑器选区|[`C/src/ui/filesEditorController.ts:1251`](../../../src/ui/filesEditorController.ts#L1251)<br>`T/apps/web/src/components/files/FilePreviewPanel.tsx:1569`<br>`T/apps/web/src/components/files/FilePreviewPanel.tsx:2271`|
|A72 终端交互|PTY 后端支持创建、写入和调整尺寸，前端通过发送和调整尺寸按钮操作|缺 Ghostty 终端画面、备用屏幕交互、可点击链接、终端粘贴菜单和主题映射|[`C/src/ui/TerminalTab.tsx:353`](../../../src/ui/TerminalTab.tsx#L353)<br>`T/apps/web/src/components/ThreadTerminalDrawer.tsx:61`<br>`T/apps/web/src/components/ThreadTerminalDrawer.tsx:473`|
|A73 终端连接恢复|按终端 ID 附加、接收输出及退出事件|缺只观察模式、历史字节预算、按会话代次和序号续传、解析器状态恢复、清屏和按需重启|[`C/src/contracts.ts:1417`](../../../src/contracts.ts#L1417)<br>`T/packages/contracts/src/terminal.ts:260`<br>`T/packages/contracts/src/terminal.ts:339`|
|A74 终端布局|可创建多个会话并选择其一|缺水平及垂直拆分、同屏多终端和拆分数量限制|[`C/src/ui/TerminalTab.tsx:117`](../../../src/ui/TerminalTab.tsx#L117)<br>`T/apps/web/src/components/ThreadTerminalDrawer.tsx:2242`|
|A75 右侧标签管理|可新增、激活和关闭面板，支持打开子线程|缺成组多选拖动、调整排列和拖动时的自动滚动联动|[`C/src/ui/RightPanel.tsx:86`](../../../src/ui/RightPanel.tsx#L86)<br>`T/apps/web/src/components/RightPanelTabs.tsx:1101`|

## 已开始的检索和项目脚本

|编号与模块|已有实现|复核结果|源码依据|
|---|---|---|---|
|B01 服务端全文检索|命令面板可跨未归档线程检索正文及当前标题，每线程返回一条命中和摘要|选择结果只切换线程，未用条目 ID 定位消息。缺旧标题候选、单线程流式检索及查询历史。正文检索会先将候选行全部收集到内存|[`C/crates/cgear-core/src/projection.rs:984`](../../../crates/cgear-core/src/projection.rs#L984)<br>[`C/src/ui/CommandPalette.tsx:211`](../../../src/ui/CommandPalette.tsx#L211)<br>[`C/crates/cgear-server/src/workspace_api.rs:1008`](../../../crates/cgear-server/src/workspace_api.rs#L1008)<br>`T/packages/contracts/src/threadSearch.ts:12`<br>`T/apps/web/src/components/ThreadSearchMatch.tsx:34`<br>`T/apps/web/src/searchQueryHistoryStore.ts:35`<br>`T/apps/server/src/orchestration-v2/ThreadSearch.ts:353`<br>`T/apps/server/src/orchestration-v2/ThreadFind.ts:289`|
|B03 项目脚本|发现 .cgear.json、.t3.json、t3.json 和 package.json 脚本，工具栏新建终端执行|缺项目动作新增、编辑、删除及脚本与终端的复用管理|[`C/crates/cgear-workspace/src/filesystem.rs:763`](../../../crates/cgear-workspace/src/filesystem.rs#L763)<br>[`C/src/ui/ChatHeader.tsx:535`](../../../src/ui/ChatHeader.tsx#L535)<br>`T/apps/web/src/projectScripts.ts:25`<br>`T/apps/web/src/components/ProjectScriptsControl.tsx:83`<br>`T/packages/contracts/src/t3ProjectFile.ts:8`|

## 已核销的原始差距

|编号与模块|已有实现|复核结果|源码依据|
|---|---|---|---|
|A65 本地代码审阅|分支提交列表、合并基点比较、单次提交比较、忽略空白、并排视图与行批注|原列差距已核销。大型补丁的加载与缓存另见 A66|[`C/crates/cgear-workspace/src/vcs.rs:926`](../../../crates/cgear-workspace/src/vcs.rs#L926)<br>[`C/crates/cgear-workspace/src/vcs.rs:1077`](../../../crates/cgear-workspace/src/vcs.rs#L1077)<br>[`C/src/ui/ChangesTab.tsx:1556`](../../../src/ui/ChangesTab.tsx#L1556)<br>`T/packages/contracts/src/review.ts:31`<br>`T/apps/web/src/components/DiffPanel.tsx:1859`|
