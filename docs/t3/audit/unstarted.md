# 尚未开始的功能模块

共 52 项。按独立功能或子系统归类。第二列列出最接近的本地能力，未发现完整模块的专用实现。含一项明确排除的云服务。

对照基线为 T3 Code（`T/` 指 /tmp/t3code，`739704f19f28`）与 C-Gear（`C/` 指本仓库，`ed5ec922cae5`）。行号对应这两个版本。按用户行为和服务契约对照，HTTP、WS、MCP 或 NSH 有等效实现即计入已有能力。源码静态调研未验证实际运行效果，未找到入口的结论限于本次检索范围。测试、构建脚手架、文档站和营销站不计为产品模块。

[已有模块差距](existing.md) · [未开始模块](unstarted.md) · [上游 RPC 与本地入口索引](rpc.csv)

## 工作台与协作

|编号与模块|本地相邻能力|上游能力与缺项|源码依据|
|---|---|---|---|
|B01 服务端全文检索|命令面板匹配元数据，时间线可在已加载消息内搜索|跨线程正文检索、旧标题候选、单线程流式搜索、命中摘要与定位、查询历史|[`C/src/ui/CommandPalette.tsx:122`](../../../src/ui/CommandPalette.tsx#L122)<br>`T/packages/contracts/src/threadSearch.ts:12`<br>`T/apps/web/src/components/ThreadSearchMatch.tsx:34`<br>`T/apps/web/src/searchQueryHistoryStore.ts:35`<br>`T/apps/server/src/orchestration-v2/ThreadSearch.ts:353`<br>`T/apps/server/src/orchestration-v2/ThreadFind.ts:289`<br>[`C/crates/cgear-server/src/http_ws.rs:1004`](../../../crates/cgear-server/src/http_ws.rs#L1004)<br>[`C/crates/cgear-core/src/projection.rs:590`](../../../crates/cgear-core/src/projection.rs#L590)|
|B02 线程分组与标签|项目树、置顶及状态筛选|命名线程组、图标编辑及标签数据模型|[`C/src/ui/Sidebar.tsx:76`](../../../src/ui/Sidebar.tsx#L76)<br>`T/apps/web/src/components/ThreadGroupDialog.tsx:50`<br>`T/packages/contracts/src/threadTags.ts:7`|
|B03 项目脚本|可手工使用终端|读取项目配置、编辑项目动作、从工具栏运行脚本并管理终端|[`C/src/ui/TerminalTab.tsx:1`](../../../src/ui/TerminalTab.tsx#L1)<br>`T/apps/web/src/projectScripts.ts:25`<br>`T/apps/web/src/components/ProjectScriptsControl.tsx:83`<br>`T/packages/contracts/src/t3ProjectFile.ts:8`|
|B04 首次使用向导|空状态与手工配对|首次启动门控、代理检测配置、历史会话扫描及导入|[`C/src/ui/Workspace.tsx:492`](../../../src/ui/Workspace.tsx#L492)<br>`T/apps/web/src/components/onboarding/FirstRunGate.tsx:109`<br>`T/apps/web/src/components/onboarding/WelcomeAgentSetup.tsx:79`<br>`T/packages/contracts/src/rpc.ts:569`|
|B05 访客分享|机器配对和对端订阅面向已授权设备|生成访客分享、访问专用只读页面、投递裁剪后的流及附件|[`C/crates/cgear-server/src/http_ws.rs:927`](../../../crates/cgear-server/src/http_ws.rs#L927)<br>`T/apps/server/src/guest/GuestShareService.ts:110`<br>`T/apps/server/src/guest/guestView.ts:9`<br>`T/apps/web/src/routes/guest.tsx:5`|
|B06 Issue 集成|具备项目与 PR 关联|连接 Jira 和 Linear、绑定项目、筛选列表、详情与模板、创建修改、评论反应、关联线程|[`C/src/runtime/registry.ts:737`](../../../src/runtime/registry.ts#L737)<br>`T/packages/contracts/src/rpc.ts:794`<br>`T/packages/contracts/src/rpc.ts:786`<br>`T/apps/web/src/components/settings/IssueTrackerSettings.tsx:54`|
|B07 分诊|可手工开始普通线程|按应用版本选择对应源代码、准备诊断上下文、通过 CLI 启动专用排查会话|[`C/crates/cgear-server/src/main.rs:40`](../../../crates/cgear-server/src/main.rs#L40)<br>`T/apps/server/src/triage/TriageService.ts:33`<br>`T/apps/server/src/triage/triagePrompt.ts:5`<br>`T/apps/server/src/cli/triage.ts:63`<br>`T/apps/server/src/triage/triagePrompt.ts:297`<br>[`C/crates/cgear-server/src/main.rs:148`](../../../crates/cgear-server/src/main.rs#L148)|
|B08 MCP Apps 服务端|能配置 MCP 服务|应用资源读取、工具元信息与调用、应用登录、快照和模型上下文更新|[`C/src/ui/SettingsDialog.tsx:1696`](../../../src/ui/SettingsDialog.tsx#L1696)<br>`T/packages/contracts/src/mcpApps.ts:11`<br>`T/packages/contracts/src/rpc.ts:578`<br>`T/apps/server/src/mcpApps/McpSignIn.ts:59`<br>`T/apps/server/src/mcpApps/McpAppSnapshot.ts:48`<br>`T/apps/server/src/mcpApps/McpAppModelContext.ts:26`<br>[`C/crates/cgear-core/src/persistence/schema.sql:374`](../../../crates/cgear-core/src/persistence/schema.sql#L374)|
|B09 MCP 客户端授权|已有 /mcp HTTP 入口|第三方客户端 OAuth 授权、用户确认页面和授权状态管理|[`C/crates/cgear-server/src/http_ws.rs:1073`](../../../crates/cgear-server/src/http_ws.rs#L1073)<br>`T/apps/server/src/auth/McpOAuth.ts:78`<br>`T/apps/server/src/auth/mcpOAuthHttp.ts:82`|

## 系统服务与集成

|编号与模块|本地相邻能力|上游能力与缺项|源码依据|
|---|---|---|---|
|B10 密钥服务|手输 MCP 环境变量和请求头|密钥引用、来源检查、1Password 接入、运行时请求确认与粘贴存储|[`C/src/ui/SettingsDialog.tsx:1844`](../../../src/ui/SettingsDialog.tsx#L1844)<br>`T/apps/server/src/secrets/SecretResolver.ts:9`<br>`T/apps/server/src/secrets/SecretRequests.ts:74`<br>`T/apps/web/src/components/settings/SecretProviderDialog.tsx:26`|
|B11 托管策略|会话权限上限与服务器默认值|管理员下发设置、限制可用提供方、更新策略和受管控件提示|[`C/crates/cgear-server/src/auth.rs:176`](../../../crates/cgear-server/src/auth.rs#L176)<br>`T/apps/server/src/policy/ManagedPolicy.ts:33`<br>`T/apps/server/src/policy/managedProviders.ts:79`<br>`T/apps/web/src/components/ManagedPolicy.tsx:11`|
|B12 存储维护|SQLite 持久化及附件路由|空间分类报告、清理预览与执行、数据库占用统计和空间回收|[`C/crates/cgear-server/src/http_ws.rs:939`](../../../crates/cgear-server/src/http_ws.rs#L939)<br>`T/apps/server/src/storageCleanup.ts:185`<br>`T/packages/contracts/src/rpc.ts:666`<br>`T/apps/web/src/components/settings/StorageSettings.tsx:56`|
|B13 遥测与导出|设置页提供基本诊断|遥测档位、OTLP 端点检查、客户端错误上报、资源遥测订阅和重试|[`C/src/ui/SettingsDialog.tsx:2389`](../../../src/ui/SettingsDialog.tsx#L2389)<br>`T/apps/web/src/components/settings/TelemetryExportSettings.tsx:100`<br>`T/packages/contracts/src/rpc.ts:702`<br>`T/packages/contracts/src/rpc.ts:701`|
|B14 后台电源管理|常驻服务可脱离客户端|电源状态监视、后台活动策略、运行期间阻止睡眠与释放。缺根据活跃任务与服务商工作状态申请和释放系统防休眠的服务|[`C/crates/cgear-server/src/main.rs:161`](../../../crates/cgear-server/src/main.rs#L161)<br>`T/apps/server/src/background/KeepAwake.ts:121`<br>`T/apps/server/src/background/BackgroundPolicy.ts:24`<br>`T/apps/server/src/background/KeepAwake.ts:190`<br>[`C/crates/cgear-core/src/effect_worker.rs:908`](../../../crates/cgear-core/src/effect_worker.rs#L908)|
|B15 语音输入|键盘输入与附件|麦克风优先级及测试、听写模型下载、语言与自定义词表、转录清理。缺听写时的音量波形、语音输入控制和回答朗读控制条|[`C/src/ui/ChatComposer.tsx:1`](../../../src/ui/ChatComposer.tsx#L1)<br>`T/apps/server/src/speech/SpeechModelStore.ts:67`<br>`T/apps/server/src/speech/customWords.ts:11`<br>`T/apps/web/src/components/settings/MicrophoneOrderList.tsx:27`<br>[`C/src/ui/ChatComposer.tsx:1656`](../../../src/ui/ChatComposer.tsx#L1656)<br>[`C/src/ui/Timeline.tsx:1514`](../../../src/ui/Timeline.tsx#L1514)<br>`T/apps/web/src/components/chat/VoiceInputPill.tsx:65`<br>`T/apps/web/src/components/chat/ReadAloudBar.tsx:22`|
|B16 朗读|时间线文本渲染|本地合成、数学内容转读、语音对齐和朗读设置|[`C/src/ui/Timeline.tsx:1`](../../../src/ui/Timeline.tsx#L1)<br>`T/apps/server/src/speech/LocalSpeechSynthesis.ts:1193`<br>`T/apps/server/src/speech/MathSpeech.ts:18`<br>`T/apps/web/src/components/settings/ReadAloudSettingsSection.tsx:577`|
|B17 设备实验室|配对的是执行主机|配置本地、SSH、EAS、Simlock 设备源，枚举、启动、控制、关闭与订阅设备状态|[`C/src/ui/PairingDialog.tsx:28`](../../../src/ui/PairingDialog.tsx#L28)<br>`T/apps/server/src/device/DeviceService.ts:88`<br>`T/apps/server/src/device/DeviceActions.ts:181`<br>`T/apps/web/src/components/settings/DeviceSourcesSettings.tsx:161`|
|B18 多语言|UI 主要使用硬编码英文标签|语言探测、消息目录、翻译加载与界面语言切换|[`C/src/ui/SettingsDialog.tsx:1364`](../../../src/ui/SettingsDialog.tsx#L1364)<br>`T/apps/web/src/i18n/initializeI18n.ts:1`<br>`T/apps/web/src/i18n/I18nProvider.tsx:6`<br>`T/apps/web/src/i18n/locales.ts:5`|

## 工作台扩展

|编号与模块|本地相邻能力|上游能力与缺项|源码依据|
|---|---|---|---|
|B19 文本生成服务|线程标题可自动生成|按用途选择生成器、配置预设、列举可用模型、生成分支名和提交文案|[`C/src/ui/SettingsDialog.tsx:1479`](../../../src/ui/SettingsDialog.tsx#L1479)<br>`T/apps/server/src/textGeneration/TextGenerators.ts:31`<br>`T/apps/web/src/components/settings/TextGeneratorsSettings.tsx:78`<br>`T/apps/web/src/components/settings/SourceControlWritingSettings.tsx:71`|
|B20 主机负载分配|用户手选环境|对拥有项目和提供方的在线机器按资源新鲜度、CPU、可用内存、常在线与权重选择|[`C/src/runtime/registry.ts:509`](../../../src/runtime/registry.ts#L509)<br>`T/packages/client-runtime/src/load-balancing.ts:4`<br>`T/apps/web/src/components/settings/LoadBalancingSettings.tsx:52`|
|B21 反馈报告|基础诊断页|收集追踪与反馈预览、用户确认、存储及上报|[`C/src/ui/SettingsDialog.tsx:2389`](../../../src/ui/SettingsDialog.tsx#L2389)<br>`T/packages/contracts/src/agentFeedback.ts:5`<br>`T/apps/server/src/feedback/FeedbackService.ts:39`|
|B22 网页渲染服务|静态 Web 托管|无头浏览器渲染 HTML 与资源代理|[`C/crates/cgear-server/src/http_ws.rs:123`](../../../crates/cgear-server/src/http_ws.rs#L123)<br>`T/apps/server/src/htmlRender/HtmlRender.ts:55`<br>`T/apps/server/src/htmlRender/headlessChrome.ts:17`|
|B23 外部编辑器|内置文件编辑|选择外部编辑器、记住偏好并从工作区打开路径|[`C/src/ui/FilesTab.tsx:1`](../../../src/ui/FilesTab.tsx#L1)<br>`T/apps/web/src/editorPreferences.ts:27`<br>`T/packages/contracts/src/rpc.ts:558`|

## 原生端与部署

|编号与模块|本地相邻能力|上游能力与缺项|源码依据|
|---|---|---|---|
|B24 桌面宿主|NSH 应用入口|原生应用菜单、协议唤起、单实例激活转发、退出长按与启动恢复|[`C/nsh.json:6`](../../../nsh.json#L6)<br>`T/apps/desktop/src/window/DesktopApplicationMenu.ts:27`<br>`T/apps/desktop/src/app/DesktopAppActivationBroker.ts:32`<br>`T/apps/desktop/src/app/DesktopStartupRecovery.ts:51`|
|B25 本地服务托管|手工启动独立服务|桌面进程启动和回收后台服务、维护实例池、异常恢复及暴露地址设置|[`C/crates/cgear-server/src/main.rs:161`](../../../crates/cgear-server/src/main.rs#L161)<br>`T/apps/desktop/src/backend/DesktopBackendManager.ts:58`<br>`T/apps/desktop/src/backend/DesktopBackendRecovery.ts:186`<br>`T/apps/desktop/src/backend/DesktopServerExposure.ts:217`|
|B26 升级链路|手工构建与重启|版本通道、发布说明、更新状态机、远端服务升级进度与桌面更新提交|[`C/crates/cgear-server/src/main.rs:40`](../../../crates/cgear-server/src/main.rs#L40)<br>`T/apps/desktop/src/updates/updateMachine.ts:26`<br>`T/apps/desktop/src/updates/DesktopRemoteUpdates.ts:50`<br>`T/packages/contracts/src/rpc.ts:659`|
|B27 系统截取|可上传图片|全局快键、活动窗口及区域截取、平台权限与 Linux 桌面适配|[`C/src/ui/ChatComposer.tsx:1`](../../../src/ui/ChatComposer.tsx#L1)<br>`T/apps/desktop/src/snapShot/DesktopSnapShot.ts:139`<br>`T/apps/desktop/src/snapShot/RegionSnapShot.ts:58`<br>`T/apps/desktop/src/snapShot/LinuxSnapShot.ts:364`|
|B28 SSH 与 WSL|直连运行中的服务端|SSH 配置、提示登录、隧道及远端启动，WSL 服务定位与路径映射|[`C/src/runtime/rpcClient.ts:79`](../../../src/runtime/rpcClient.ts#L79)<br>`T/apps/desktop/src/ssh/DesktopSshEnvironment.ts:60`<br>`T/apps/desktop/src/wsl/DesktopWslBackend.ts:18`<br>`T/apps/web/src/wslPaths.ts:32`|
|B29 Tailscale 端点|用户手填主机|自动识别网络端点并提供连接候选|[`C/src/ui/PairingDialog.tsx:28`](../../../src/ui/PairingDialog.tsx#L28)<br>`T/apps/desktop/src/backend/tailscaleEndpointProvider.ts:161`|
|B30 移动原生端|共用 NSH 入口|两套移动实现所覆盖的原生导航、深链、前后台恢复、系统意图和推送注册，按能力只计一次|[`C/nsh.json:6`](../../../nsh.json#L6)<br>`T/apps/mobile/src/App.tsx:159`<br>`T/apps/mobile-nitro/src/App.tsx:164`<br>`T/apps/mobile-nitro/src/features/intents/intentsRuntime.ts:223`<br>`T/apps/mobile-nitro/src/features/notifications/pushRegistration.ts:36`|
|B31 系统小组件|工作台空状态|代理活动和订阅用量组件、可编辑主页组件、服务端订阅与编辑合并|[`C/src/ui/Workspace.tsx:492`](../../../src/ui/Workspace.tsx#L492)<br>`T/apps/mobile/src/widgets/AgentActivityWidget.tsx:23`<br>`T/apps/mobile-nitro/src/widgets/WidgetSyncCoordinator.tsx:133`<br>`T/apps/server/src/homeWidgets.ts:26`|

## 明确排除的上游能力

|编号与模块|本地相邻能力|上游能力与缺项|源码依据|
|---|---|---|---|
|B32 官方账号与中继|独立身份和直连配对|仅记录上游托管登录、云端机器关联、安装和查询 relay 客户端。项目规则排除该依赖|[`C/crates/cgear-server/src/auth.rs:249`](../../../crates/cgear-server/src/auth.rs#L249)<br>`T/apps/web/src/cloud/managedAuth.tsx:21`<br>`T/apps/web/src/cloud/linkEnvironment.ts:41`<br>`T/packages/contracts/src/rpc.ts:740`|

## 对话与时间线

|编号与模块|本地相邻能力|上游能力与缺项|源码依据|
|---|---|---|---|
|B33 提议计划卡片|时间线只有通用消息、推理、工具和请求等类型|缺结构化计划展示、折叠展开、指定工作区文件路径保存|[`C/src/ui/Timeline.tsx:37`](../../../src/ui/Timeline.tsx#L37)<br>`T/apps/web/src/components/chat/ProposedPlanCard.tsx:45`<br>`T/apps/web/src/components/chat/ProposedPlanCard.tsx:325`|
|B34 MCP 嵌入式应用|支持 MCP 问询，工具详情为文本|缺应用内嵌框架、与聊天互发消息、全屏控制和专用登录卡|[`C/src/ui/logic.ts:190`](../../../src/ui/logic.ts#L190)<br>[`C/src/ui/Timeline.tsx:1707`](../../../src/ui/Timeline.tsx#L1707)<br>`T/apps/web/src/components/chat/McpAppFrame.tsx:92`<br>`T/apps/web/src/components/chat/McpSignInCard.tsx:19`|
|B35 会话密钥请求|通用请求卡与问答|缺专门的密钥请求卡和向待处理请求填入密钥的交互|[`C/src/ui/ApprovalBar.tsx:200`](../../../src/ui/ApprovalBar.tsx#L200)<br>`T/apps/web/src/components/chat/SecretRequestCard.tsx:55`|

## 编排、提供方与后台任务

|编号与模块|本地相邻能力|上游能力与缺项|源码依据|
|---|---|---|---|
|B36 额外服务商驱动|驱动枚举仅有 Pi、Codex 和 Antigravity|上游另注册 Claude、Cursor、Fx、OpenCode、Kiro 和 Muse 六个专用驱动，均缺独立适配入口|`T/apps/server/src/provider/builtInDrivers.ts:31`<br>[`C/crates/cgear-contracts/src/provider.rs:8`](../../../crates/cgear-contracts/src/provider.rs#L8)|
|B37 通用 ACP 注册表|Antigravity 使用专用 ACP 适配器|缺按注册表发现和接入其他 ACP 代理的通用驱动及会话管理|`T/apps/server/src/provider/builtInDrivers.ts:41`<br>`T/apps/server/src/provider/AcpRegistrySessions.ts:1`<br>[`C/crates/cgear-provider-antigravity/src/adapter.rs:738`](../../../crates/cgear-provider-antigravity/src/adapter.rs#L738)|
|B38 服务商账号管理|启动本机 CLI 并探测状态|缺应用内发起授权、导入和重新连接账号、Antigravity 登录码提交及 Codex 托管运行环境|`T/apps/server/src/provider/ProviderAuthService.ts:30`<br>`T/apps/server/src/provider/AntigravityAuth.ts:90`<br>`T/apps/server/src/provider/CodexManagedRuntime.ts:37`<br>[`C/crates/cgear-server/src/main.rs:223`](../../../crates/cgear-server/src/main.rs#L223)|
|B39 服务商安装与更新|允许传入可执行文件路径|缺托管版本安装、运行与安装互斥、定期自动更新检查|`T/apps/server/src/provider/AntigravityInstallation.ts:108`<br>`T/apps/server/src/provider/ProviderInstallationGate.ts:46`<br>`T/apps/server/src/provider/ProviderAutoUpdate.ts:15`<br>[`C/crates/cgear-provider-antigravity/src/adapter.rs:117`](../../../crates/cgear-provider-antigravity/src/adapter.rs#L117)|
|B40 跨服务商历史用量中心|解析单次运行的 token 用量|缺读取不同提供商历史记录、去重聚合、价格刷新与费用汇总|`T/apps/server/src/provider/builtInDrivers.ts:53`<br>`T/apps/server/src/usage/UsageService.ts:329`<br>[`C/crates/cgear-provider-pi/src/adapter.rs:1195`](../../../crates/cgear-provider-pi/src/adapter.rs#L1195)|
|B41 外部线程导入|可从本地线程分叉或接收对端移交|缺按导入来源生成稳定标识、重复导入复用、项目与链接一致性检查和首次准备工作区|`T/apps/server/src/orchestration-v2/ThreadImportService.ts:81`<br>[`C/crates/cgear-core/src/orchestrator.rs:867`](../../../crates/cgear-core/src/orchestrator.rs#L867)<br>[`C/crates/cgear-contracts/src/orchestration.rs:566`](../../../crates/cgear-contracts/src/orchestration.rs#L566)|
|B42 Webhook 触发器|调度表只保存 cron 与单次时间|缺本机 HTTP 触发入口、签名验证、过滤去重、提示词模板与投递明细|`T/apps/server/src/scheduledTasks/webhookRoute.ts:37`<br>`T/packages/contracts/src/scheduledTask.ts:414`<br>[`C/crates/cgear-core/src/persistence/schema.sql:383`](../../../crates/cgear-core/src/persistence/schema.sql#L383)|
|B43 持久化工作流引擎|已有计划任务和子任务委派|缺按版本幂等启动、多级运行、信号暂存和去重、人工问题回答与唤醒|`T/apps/server/src/workflows/Workflows.ts:77`<br>`T/apps/server/src/workflows/WorkflowEngine.ts:1712`<br>[`C/crates/cgear-core/src/orchestrator.rs:1269`](../../../crates/cgear-core/src/orchestrator.rs#L1269)<br>[`C/crates/cgear-server/src/scheduler.rs:291`](../../../crates/cgear-server/src/scheduler.rs#L291)|

## 工作区、版本控制与面板

|编号与模块|本地相邻能力|上游能力与缺项|源码依据|
|---|---|---|---|
|B44 多仓库任务目录|当前工作树绑定单一仓库|扫描工作区目录、将其他仓库加入任务目录、选择参与工作树的仓库并审批目录布局命令|[`C/crates/cgear-workspace/src/worktree.rs:118`](../../../crates/cgear-workspace/src/worktree.rs#L118)<br>`T/packages/contracts/src/rpc.ts:561`<br>`T/apps/web/src/components/WorktreeLayoutApprovalDialogHost.tsx:1`|
|B45 远程仓库管理|现有托管逻辑从已有仓库的 remote 出发|托管账户登录和授权状态、查找仓库、克隆任务取消与重试、发布本地仓库、查询及设置星标|[`C/crates/cgear-workspace/src/forge.rs:141`](../../../crates/cgear-workspace/src/forge.rs#L141)<br>`T/packages/contracts/src/rpc.ts:796`|
|B46 PR 收件箱|只有当前分支 PR 摘要|跨 PR 列表、统计、筛选、身份路由、堆叠关系、关联线程和详情导航|[`C/crates/cgear-workspace/src/forge.rs:578`](../../../crates/cgear-workspace/src/forge.rs#L578)<br>`T/packages/contracts/src/rpc.ts:742`|
|B47 远程 PR 审阅与协作|本地差异批注以消息发往代理|生成审阅指南、标记已读文件、提交远程审阅、评论及回复、解决讨论、表情、请求审阅人和设置标签|[`C/src/ui/ChangesTab.tsx:212`](../../../src/ui/ChangesTab.tsx#L212)<br>`T/packages/contracts/src/rpc.ts:755`<br>`T/packages/contracts/src/rpc.ts:774`|
|B48 工作区文档与媒体查看器|文件页可读写纯文本，二进制仅标记类型|图片、音视频、PDF、HTML、Office、EPUB 等专用查看器及文档导航|[`C/crates/cgear-workspace/src/filesystem.rs:187`](../../../crates/cgear-workspace/src/filesystem.rs#L187)<br>`T/apps/web/src/components/files/FilePreviewPanel.tsx:1606`<br>`T/apps/web/src/components/files/OfficeViewer.tsx:46`<br>`T/apps/web/src/components/files/EpubViewer.tsx:172`|
|B49 专业文件预览|普通文本编辑区没有格式专用视图|Mermaid 源码与图切换、Notebook、二进制及大文本专用查看器|[`C/src/ui/FilesTab.tsx:643`](../../../src/ui/FilesTab.tsx#L643)<br>`T/apps/web/src/components/files/FilePreviewPanel.tsx:1681`<br>`T/apps/web/src/components/files/NotebookPreview.tsx:79`<br>`T/apps/web/src/components/files/BinaryViewer.tsx:117`<br>`T/apps/web/src/components/files/LargeTextViewer.tsx:83`|
|B50 内嵌浏览器与开发服务预览|右面板没有浏览器会话|发现本地服务、打开与调整预览、停止服务、同步状态、迷你浮窗和配置文件管理|[`C/src/ui/RightPanel.tsx:225`](../../../src/ui/RightPanel.tsx#L225)<br>`T/packages/contracts/src/rpc.ts:629`<br>`T/apps/web/src/components/preview/useDiscoveredLocalServers.ts:19`<br>`T/apps/web/src/components/preview/ThreadPreviewMiniPlayer.tsx:98`|
|B51 浏览器自动化|没有预览标签或自动化协议|区分代理与用户标签，导航、快照、点击、输入、等待、调整视口、录制及处理对话框|[`C/src/ui/RightPanel.tsx:225`](../../../src/ui/RightPanel.tsx#L225)<br>`T/packages/contracts/src/previewAutomation.ts:25`<br>`T/packages/contracts/src/previewAutomation.ts:65`|
|B52 桌面浏览器资料导入|没有对应原生预览宿主|识别来源浏览器和用户配置、导入 Cookie、呈现不可用和失败原因|[`C/src/ui/RightPanel.tsx:225`](../../../src/ui/RightPanel.tsx#L225)<br>`T/packages/contracts/src/browserImport.ts:19`<br>`T/packages/contracts/src/browserImport.ts:66`|
