# 127 项交付与验收索引

阶段 1 联合验收记录见[重启与回执](phase1-restart-batch1.md)、[双客户端审批](phase1-approval-batch1.md)和[委派投递](a24-batch1.md)。

[执行路线图](ROADMAP.md) · [范围](../../../T3_CODE_SCOPE.md) · [静态基线](baseline.md) · [RPC 索引](rpc-review.csv)

2026-12-23。上游 `739704f1`，本地审计 `6282427`，规划基线 `5ad8deb`，收尾复测见[覆盖记录](../coverage.md)。模块链接指向审计表对应行，包含细项、源码与验收步骤。主责是派工角色。依赖列表示要先具备的能力，已有能力可以复用。按表内顺序可逐项实施，独立项可并行。范围分组 P0–P4 与工程批次分别管理。

状态按基线和后续证据标记。“有基础”表示已有相关实现，仍有缺口。“待建”表示缺少目标工作流。局部测试通过不核销整个模块。暂缓项仅列重新纳入时的目标。排除项只检查范围边界。


## 1 · 19 项

| 模块与细项 | 主责 | 状态 | 前置能力 | 可验收结果或排除依据 |
|---|---|---|---|---|
| [A15 命令行](review-runtime.md#L15) | 服务 | [部分已测](a15-batch1.md) | - | 无桌面启动与命令退出状态 |
| [A16 环境寻址](review-runtime.md#L16) | 连接 | [部分已测](a16-batch1.md) | A15 | 换地址后仍识别同一环境 |
| [A18 配对授权](review-runtime.md#L18) | 服务 | [部分已测](a18-batch1.md) | A16 | 邀请过期、撤销、逐操作授权与[票据权限刷新](a18-session-scopes.md) |
| [A19 凭据存储](review-runtime.md#L19) | 连接 | [部分已测](a19-batch1.md) | A18 | 分离凭据，退出清理与密钥环降级 |
| [A42 线程状态同步](review-runtime.md#L27) | 运行 | [部分已测](a42-batch1.md) | - | 快照与增量序号去重 |
| [A17 连接恢复](review-runtime.md#L17) | 连接 | [部分已测](a17-batch1.md) | A16、A42 | 重连补漏，离线不阻塞其他环境 |
| [A20 机器互联](review-runtime.md#L20) | 服务 | [部分已测](a20-batch1.md) | A17、A18 | 成对机器绑定与双向撤销 |
| [A21 远端线程](review-runtime.md#L21) | 连接 | [部分已测](a21-batch1.md) | A20 | 中继断线后按序号续订已分层验证，审批保留执行主机，物理双机待验 |
| [A22 交接](review-runtime.md#L22) | 服务 | 回环与 Web 已测 | A21、A18 | 限制继承、显式接管、拒绝回收与[并发幂等重试](a22-handoff.md)、[弹窗隔离](a22-dialog.md)、[同目标重试](a22-dialog-retry.md)、[双回环断网、重启、丢回执及按授权自动恢复](a22-loopback-workspace.md) |
| [A43 线程生命周期](review-runtime.md#L28) | 运行 | [部分已测](a43-batch1.md) | A42 | [显式结算与终端清理](a43-settlement.md)已测，[手动脚本终端复用](b03-lifecycle.md)已通过 Linux 隔离 Chromium 验证。自动结算待补。归档、恢复和并发删除一致 |
| [A46 历史读取](review-runtime.md#L31) | 运行 | [部分已测](a46-batch1.md) | A42 | 分页保留完整轮次与定位 |
| [A48 事件存储维护](review-runtime.md#L33) | 运行 | [部分已测](a48-batch1.md) | A46 | 裁剪后旧游标重取快照 |
| [A52 服务商实例](review-runtime.md#L37) | 适配 | [部分已测](a52-batch1.md) | - | 实例配置、状态、能力隔离 |
| [A50 会话切换](review-runtime.md#L35) | 适配 | [部分已测](a50-transition-batch1.md) | A52 | 原生句柄重建与选项转换决策 |
| [A45 消息调度](review-runtime.md#L30) | 运行 | [部分已测](a45-batch1.md) | A50、A42 | 显式与跟随选择、转引导和重启队列 |
| [A24 委派回执](review-runtime.md#L24) | 运行 | [部分已测](a24-batch1.md) · [Web](a24-timeline.md) | A42、A18 | 发送者归属、[通知展示](a24-timeline.md)、[队列隔离](a24-composer.md)、父轮切换、本地五态记录、确认与排队撤回、同父轮排队合并和三类队列调度、父轮归组、交接退避与硬杀恢复已验，真实 CLI 和跨机待验 |
| [A56 文档附件](review-runtime.md#L41) | 适配 | [部分已测](a56-batch1.md)，[Claude 混合附件](b36-claude.md)已测 | A52 | 上传文件、正文提取与适配器实际可读性 |
| [A49 上下文压缩](review-runtime.md#L34) | 运行 | [部分已测](a49-batch1.md) | A46、A50 | 压缩摘要只消费一次 |
| [A51 额度恢复](review-runtime.md#L36) | 运行 | [部分已测](a51-batch1.md) | A45 | 额度恢复只启动合格队列项 |

## 2 · 22 项

| 模块与细项 | 主责 | 状态 | 前置能力 | 可验收结果或排除依据 |
|---|---|---|---|---|
| [A25 工具目录](review-runtime.md#L25) | 适配 | [部分已测](a25-batch1.md) | A52 | 工具目录按实例刷新 |
| [A26 模型目录](review-runtime.md#L26) | 适配 | [部分已测](a26-batch1.md) | A52 | 模型能力与可选参数同步 |
| [A53 Pi 原生会话](review-runtime.md#L38) | 适配 | [部分已测](a53-batch1.md) | A50 | Pi 会话原生续接与结束事件 |
| [A54 Codex 回退](review-runtime.md#L39) | 适配 | [部分已测](a54-batch1.md) | A50 | Codex 原生回退与失败一致性 |
| [A55 Codex MCP 交互](review-runtime.md#L40) | 适配 | [部分已测](a55-batch1.md) | A25 | Codex 工具请求和确认回送 |
| [A27 输入编辑](review-ui.md#L39) | 对话 | [部分已测](a27-batch1.md) | A42 | 输入法、光标与线程草稿隔离 |
| [A28 补全](review-ui.md#L40) | 对话 | [部分已测](a28-batch1.md) | A27、A25、A26 | 文件与技能补全、命令和键盘选择 |
| [A30 暂存](review-ui.md#L42) | 对话 | [Web 部分已测](a30-batch1.md) | A27、A56 | 多条暂存、混合附件与恢复焦点 |
| [A31 图片](review-ui.md#L43) | 对话 | [Web 部分已测](a31-batch1.md) | A56 | 粘贴、上传失败保留、预览与 Web 键盘回焦 |
| [A32 运行队列](review-ui.md#L44) | 对话 | [Web 部分已测](a32-batch1.md) | A45、A27 | 队列编辑撤销、重排、引导与时间线去重 |
| [A33 发送提示](review-ui.md#L45) | 对话 | [Web 部分已测](a32-batch1.md) | A32 | 发送方式与快捷键提示一致 |
| [A34 模型选项](review-ui.md#L46) | 对话 | [部分已测](a34-batch1.md) | A26、A50 | 模型选项按能力显示并持久化 |
| [A35 问答](review-ui.md#L47) | 对话 | [部分已测](a35-batch1.md) | A42 | 结构化多问题、重复回复与恢复 |
| [A36 审批](review-ui.md#L48) | 对话 | [Web 部分已测](a36-batch1.md) | A18、A42 | 审批拒绝、断线重试与单次执行 |
| [A37 时间线缩略导航](review-ui.md#L49) | 对话 | [Web 部分已测](a37-batch1.md) | A46、A24 | 人工轮次、长历史定位与滚动锚点 |
| [A38 Markdown 扩展](review-ui.md#L50) | 对话 | [Web 部分已测](a38-batch1.md) | A46 | 流式富文本与代码渲染 |
| [A39 消息引用](review-ui.md#L51) | 对话 | [Web 部分已测](a39-batch1.md) | A27、A38 | 引用片段可追溯且可撤销 |
| [A23 分叉合回](review-runtime.md#L23) | 运行 | [部分已测](a23-batch1.md) | A43 | 分叉点与指定区间合回 |
| [A41 子代理面板](review-ui.md#L53) | 对话 | [Web 部分已测](a41-batch1.md) | A24、A36 | 右上角线程关系、历史子代理折叠、子任务进度、取消、审批与回执 |
| [A44 线程标题](review-runtime.md#L29) | 运行 | [Web 部分已测](a44-batch1.md) | A43 | 自动标题与手动覆盖 |
| [A47 命令输出订阅](review-runtime.md#L32) | 运行 | [Web 部分已测](a47-batch1.md) | A42 | 命令输出续传和终态 |
| [B33 提议计划卡片](review-extensions.md#L16) | 对话 | [Web 部分已测](b33-batch1.md) | A38、A35 | 计划流式状态、复制与保存冲突 |

## 3 · 15 项

| 模块与细项 | 主责 | 状态 | 前置能力 | 可验收结果或排除依据 |
|---|---|---|---|---|
| [A09 布局](review-ui.md#L28) | 工作台 | [Web 部分已测](a09-batch1.md) | - | 冷启动与双向缩放保持审批和发送可达 |
| [A04 项目入口](review-ui.md#L23) | 工作台 | [Web 部分已测](a04-batch1.md) | A43 | 同名项目、临时项目与线程归属 |
| [A05 项目资料](review-ui.md#L24) | 工作台 | [Web 部分已测](a05-batch1.md) | A04 | 项目资料编辑持久化 |
| [A01 侧栏组织](review-ui.md#L20) | 工作台 | [Web 部分已测](a01-batch1.md) | A04 | 分组、排序与行布局 |
| [A02 多选操作](review-ui.md#L21) | 工作台 | [Web 多选](a02-batch1.md)与[右键菜单已测](a02-context-menu.md) | A01 | 多选范围与批量操作，[批量结算与重新打开](a43-settlement.md)已通过无头测试 |
| [A03 线程筛选/稍后](review-ui.md#L22) | 工作台 | [Web 部分已测](a03-batch1.md) | A01 | [已结算筛选](a43-settlement.md)、稍后提醒与到期恢复 |
| [A06 导航](review-ui.md#L25) | 工作台 | [Web 部分已测](a06-batch1.md) | A09、A01 | 历史导航恢复线程与焦点 |
| [B01 服务端全文检索](review-ui.md#L59) | 运行 | [Web 部分已测](b01-batch1.md) | A46 | 全局和线程内搜索、流式定位 |
| [A10 分层设置](review-ui.md#L29) | 工作台 | [Web 部分已测](a10-batch1.md) | A04 | 环境与项目设置继承 |
| [A11 外观](review-ui.md#L30) | 工作台 | [Web 部分已测](a11-batch1.md) | A10 | 主题预览与撤销 |
| [A12 快捷键](review-ui.md#L31) | 工作台 | [Web 部分已测](a12-batch1.md) | A10 | 快捷键冲突和输入区优先级 |
| [A07 命令面板](review-ui.md#L26) | 工作台 | [Web 部分已测](a07-batch1.md) | B01、A06、A12 | 分层命令、设置直达、焦点恢复 |
| [A08 通知](review-ui.md#L27) | 工作台 | [Web 部分已测](a08-batch1.md) | A17、A35、A36 | 多端通知去重和跳转 |
| [A13 MCP 配置](review-ui.md#L32) | 工作台 | [Web 部分已测](a13-batch1.md) | A25、A10 | MCP 配置、状态与[会话写权限](a18-session-scopes.md) |
| [A14 诊断](review-ui.md#L33) | 工作台 | [Web 部分已测](a14-batch1.md) | A17、A52 | 诊断展示与故障恢复提示 |

## 4 · 21 项

| 模块与细项 | 主责 | 状态 | 前置能力 | 可验收结果或排除依据 |
|---|---|---|---|---|
| [A60 Git 基本操作](review-workspace.md#L14) | 工作区 | [Web 部分已测](a60-batch1.md) | A04 | 逐文件字面路径和已暂存删除恢复已在临时仓库验证。本地状态、上游分歧、默认分支差距和检查点已接入 WS，断线恢复和退订已测，Linux HEAD 监视和按权限刷新上游已在临时仓库验证，已接通只读分支订阅，引用变化刷新已打开的分支菜单已通过 Chromium 验证 |
| [A62 分支选择](review-workspace.md#L16) | 工作区 | [Web 部分已测](a62-ui-batch1.md) | A60 | 本地远程筛选、分页、仓库状态、默认分支与变基或二分查找时的工作树归属已测，已测复核目标 HEAD 后打开唯一匹配线程，当前线程工作树重绑待补 |
| [A63 隔离工作树](review-workspace.md#L17) | 工作区 | [基准选择和指定新分支](a63-batch1.md) | A62 | [按 PR 头提交新建](a68-head.md)与[关联分支快进](a63-refresh.md)已测，[已有本地分支检出](a63-existing.md)已测，自选目录待补 |
| [B44 多仓库任务目录](review-extensions.md#L27) | 工作区 | [扫描](b44-folders.md)与[创建、文件读写、PTY 测试、缺引用拒绝回退及回收前检查](b44-worktree.md)通过 | A63 | 生命周期回收、增删仓库和布局命令审批 |
| [A64 检查点对比](review-workspace.md#L18) | 工作区 | [范围和多仓预检已测](a64-batch1.md)与 [Web 部分已测](a64-ui-batch1.md) | B44 | 按轮分仓比较与[执行失败逆序恢复](a64-recovery.md)已测，仍缺跨仓原子保证 |
| [A66 大型差异加载](review-workspace.md#L20) | 工作区 | [单文件](a66-batch1.md)与 [Web 部分已测](a66-ui-batch1.md) | A64 | [文件清单、分组翻页与单文件回退](a66-metadata.md) 已测，固定提交范围支持补丁指纹缓存和整文件展开，工作区三种范围展开已测，工作区 Review all 的未跟踪文件增量补齐已在隔离 Chromium 验证 |
| [A65 本地代码审阅](review-workspace.md#L19) | 工作台 | [范围批注与恢复](a65-recovery.md)、[工作区回跳已测](a65-open.md) | A66 | 提交与基点对比、[键盘扩选](a65-keyboard.md)与重定位，[本机恢复](a65-storage.md)，[已确认批注跨页增删与草稿保护](a65-sync.md)已通过 Chromium 验证 |
| [A67 源码托管驱动](review-workspace.md#L21) | 工作区 | [隔离部分已测](a67-batch1.md) | A60 | [Forgejo 状态归属](a68-artifacts.md)已测，更多平台能力与认证状态待补 |
| [A61 Git 组合操作](review-workspace.md#L15) | 工作区 | [部分已测](a61-branch-retry.md) | A60、A67 | 默认分支推送确认、分支校验、分步恢复和实时阶段及提交钩子输出已测，特性分支可从默认分支确认框创建，[逐文件选择](a61-files-ui.md)与 [PR 来源](a61-files.md)已测，真实推送至本地裸仓库，托管接口使用模拟 CLI |
| [A68 线程 PR 与 CI](review-workspace.md#L22) | 工作区 | [分支隔离与活动分页 Web 已测](a68-branch.md) | A61 | PR 活动、GitHub 讨论串与回复读取已测，CI 状态推送与独立创建前确认已测，已接入头提交变化提示与[跨仓来源及按编号预览](a68-head.md)，[GitHub 产物静态预览](a68-artifacts.md)已测 |
| [A69 文件检索](review-workspace.md#L23) | 工作区 | [后端](a69-batch1.md)与 [Web 部分已测](a69-ui-batch1.md)，[文件分组与键盘](a69-groups.md) 无头已测，[增量窗口](a69-window.md) Web 已测，[行号对齐已通过 Web 验证](a69-lines.md)，[粘性组头](a69-sticky.md) Web 已测，窄屏路径布局无头已测，[语法着色](a69-highlight.md)已接入 | A04 | [名称类型过滤](a69-entry-filter.md)、忽略规则、正则失败时的字面量搜索及匹配区间 |
| [A70 文件读取](review-workspace.md#L24) | 工作区 | [Web 部分已测](a70-batch1.md) | A69 | 可选读取、空文件区分、大文件与二进制读取边界、[多版本保存](a71-save.md)与同内容重试 |
| [A71 文件编辑与引用](review-workspace.md#L25) | 工作台 | [选区与冲突已测](a71-save.md) | A70、A27 | [冲突比较与放弃确认](a71-conflict.md)、[引用回跳](a71-links.md)、[越界保护](a71-bounds.md)、草稿、选区恢复与删除后重建已测，结构化消息引用待补 |
| [A40 文件读取结果](review-ui.md#L52) | 对话 | [摘录部分已测](a40-read.md) | A70、A38 | 文件工具结果定位到行 |
| [A75 右侧标签管理](review-workspace.md#L29) | 工作台 | [多选部分已测](a75-tabs.md) | A09 | 多选、指针成组拖动、快捷键重开与边缘滚动已测，[窄屏长按与批量重开](a75-touch.md)已模拟，物理触屏待验 |
| [A72 终端交互](review-workspace.md#L26) | 工作区 | [双 PTY](a72-panes.md)、[查找](a72-find.md)、[定位文件](a72-links.md)、[窄屏按键](a72-mobile.md)与[字号已测](a72-font.md) | A75 | 真实终端控制序列、输入、尺寸及[备用屏幕重连](a73-replay.md)与长输出尾部重放已测，完整屏幕恢复待验 |
| [A73 终端连接恢复](review-workspace.md#L27) | 工作区 | [续传已测](a73-replay.md) | A72、A17 | 续传、退出、控制序列截断与只读观察、跨客户端清屏、按需重启、[历史查询过滤及归档和删除清理](a73-history.md)已测，[备用屏幕入口裁剪](a73-replay.md)已测，跨服务重启历史待补 |
| [A74 终端多窗格拆分](review-workspace.md#L28) | 工作台 | [多窗格与焦点部分已测](a74-keyboard.md) | A73 | [分隔条拖动与重置](a74-resize.md)、拆分窗格与焦点恢复已测，终端聚焦后键盘退出待补 |
| [A29 终端上下文](review-ui.md#L41) | 对话 | [快照范围已测](a29-terminal.md) | A72、A27 | 草稿隔离已测，原生选区与结构化引用待补 |
| [B03 项目脚本](review-workspace.md#L30) | 工作区 | [手动运行与自动预览已测](b03-scripts.md) | A72、A10 | [编辑、导入、删除与冲突重试](b03-editor.md)已测，[环境变量与结算清理逻辑](b03-lifecycle.md)已用真实 PTY 验证，[显式结算](a43-settlement.md)与[角色解析与转移](b03-roles.md)已测，[结算命令与重启恢复](b03-settle.md)已测，[工作树初始化与重试](b03-setup.md)已通过隔离 Chromium，[手动脚本终端复用](b03-lifecycle.md)已通过 Linux 隔离 Chromium 验证，其他宿主待验 |
| [B50 内嵌浏览器与开发服务预览](review-extensions.md#L33) | 工作台 | [直连](b50-direct.md)与[视口旋转](b50-viewport.md)、[键盘与拖拽已测](b50-resize.md) | A75、A17 | [视口偏好恢复](b50-restore.md)、断线卸载及重连不自动重开已在 Chromium 验证，进程归属和隧道待补 |

## 5 · 2 项

| 模块与细项 | 主责 | 状态 | 前置能力 | 可验收结果或排除依据 |
|---|---|---|---|---|
| [B36 额外服务商驱动](review-extensions.md#L19) | 适配 | [Claude CLI 回环审批与续接已测](b36-claude.md)，动态目录、MCP 及模拟 Pi 回投已测，真实账号待验 | A50、A26、A36 | Claude 模型、会话、权限和审批，其他五家暂缓 |
| [B41 外部线程导入](review-extensions.md#L24) | 适配 | [交接首轮](a22-handoff.md)与[本地项目导入、补发续跑及来源回跳](b41-import.md)已测，跨机包待补 | A43、A50 | 导入映射、重复检测与会话隔离 |

## 6 · 6 项

| 模块与细项 | 主责 | 状态 | 前置能力 | 可验收结果或排除依据 |
|---|---|---|---|---|
| [A57 计划时间](review-runtime.md#L42) | 运行 | 有基础 | A10 | 时区、夏令时与计划预览 |
| [A58 计划任务执行](review-runtime.md#L43) | 运行 | 有基础 | A57、A45 | 持久化执行、错过触发与去重 |
| [A59 预备运行](review-runtime.md#L44) | 运行 | 有基础 | A58 | 预备运行生命周期与取消 |
| [B11 托管策略](review-services.md#L15) | 服务 | 待建 | A18、A10 | 策略锁定与主机上限一致 |
| [B40 跨服务商历史用量中心](review-extensions.md#L23) | 适配 | 待建 | A52 | 用量聚合、时间范围与缺失数据 |
| [B43 持久化工作流引擎](review-extensions.md#L26) | 运行 | 待建 | A58、A24、B11 | 工作流重启、审批和失败恢复 |

## 后续 · 1 项

| 模块与细项 | 主责 | 状态 | 前置能力 | 可验收结果或排除依据 |
|---|---|---|---|---|
| [B30 移动原生端](review-extensions.md#L13) | 移动 | 待建 | A17、A36 | P4 手机审批、通知和前台补漏 |

## 暂缓 · 38 项

| 模块与细项 | 主责 | 状态 | 前置能力 | 可验收结果或排除依据 |
|---|---|---|---|---|
| [B02 线程分组与标签](review-services.md#L7) | 工作台 | 待建 | A01 | 标签分组与跨视图过滤 |
| [B04 首次使用向导](review-services.md#L8) | 工作台 | 待建 | A18 | 首次使用与中断恢复 |
| [B06 Issue 集成](review-services.md#L10) | 服务 | 待建 | A67 | 外部工单关联 |
| [B10 密钥服务](review-services.md#L14) | 服务 | 待建 | A19 | 密钥存取与撤销 |
| [B09 MCP 客户端授权](review-services.md#L13) | 服务 | 待建 | B10 | MCP 客户端授权 |
| [B08 MCP Apps 服务端](review-services.md#L12) | 服务 | 待建 | A13 | MCP 应用资源与调用权限 |
| [B12 存储维护](review-services.md#L16) | 服务 | 待建 | A48 | 清理预览与保留活动数据 |
| [B13 遥测与导出](review-services.md#L17) | 服务 | 待建 | A14 | 本地指标与可选导出 |
| [B14 后台电源管理](review-services.md#L18) | 服务 | 待建 | A42 | 活动期防休眠与释放 |
| [B15 语音输入](review-services.md#L19) | 对话 | 待建 | A27 | 语音听写和取消 |
| [B16 朗读](review-services.md#L20) | 对话 | 待建 | A38 | 朗读、停止与高亮 |
| [B17 设备实验室](review-services.md#L21) | 服务 | 待建 | A18 | 设备枚举和控制权限 |
| [B18 多语言](review-services.md#L22) | 工作台 | 待建 | A10 | 语言切换与缺失翻译回退 |
| [B19 文本生成服务](review-services.md#L23) | 适配 | 待建 | A26 | 文本生成服务与失败处置 |
| [B20 主机负载分配](review-services.md#L24) | 服务 | 待建 | A20 | 负载选择与执行主机确认 |
| [B21 反馈报告](review-services.md#L25) | 工作台 | 待建 | A14 | 反馈预览和用户确认 |
| [B22 网页渲染服务](review-services.md#L26) | 服务 | 待建 | B50 | 网页渲染隔离与取消 |
| [B23 外部编辑器](review-services.md#L27) | 工作台 | 待建 | A70 | 外部编辑器定位 |
| [B24 桌面宿主](review-extensions.md#L7) | 宿主 | 待建 | A06 | 原生菜单与单实例激活 |
| [B25 本地服务托管](review-extensions.md#L8) | 宿主 | 待建 | A15 | 本地托管服务生命周期 |
| [B26 升级链路](review-extensions.md#L9) | 宿主 | 待建 | A15 | 升级检查与失败恢复 |
| [B27 系统截取](review-extensions.md#L10) | 宿主 | 待建 | A31 | 系统截取与取消 |
| [B28 SSH 与 WSL](review-extensions.md#L11) | 宿主 | 待建 | A16 | SSH 与 WSL 连接 |
| [B29 Tailscale 端点](review-extensions.md#L12) | 连接 | 待建 | A16 | 端点发现与手工直连并存 |
| [B31 系统小组件](review-extensions.md#L14) | 移动 | 待建 | B30 | 小组件同步与删除 |
| [B34 MCP 嵌入式应用](review-extensions.md#L17) | 工作台 | 待建 | B08 | 嵌入应用与权限隔离 |
| [B35 会话密钥请求](review-extensions.md#L18) | 对话 | 待建 | B10 | 密钥请求、拒绝与过期 |
| [B37 通用 ACP 注册表](review-extensions.md#L20) | 适配 | 待建 | A52 | ACP 注册表与导入 |
| [B38 服务商账号管理](review-extensions.md#L21) | 适配 | 待建 | B10 | 服务商账户绑定 |
| [B39 服务商安装与更新](review-extensions.md#L22) | 适配 | 待建 | A52 | 安装和版本管理 |
| [B42 Webhook 触发器](review-extensions.md#L25) | 服务 | 待建 | B43 | Webhook 触发与去重 |
| [B45 远程仓库管理](review-extensions.md#L28) | 工作区 | 待建 | A67 | 远程仓库管理 |
| [B46 PR 收件箱](review-extensions.md#L29) | 工作台 | 待建 | A68 | PR 收件箱 |
| [B47 远程 PR 审阅与协作](review-extensions.md#L30) | 工作台 | 待建 | A68 | 远程审阅与评论 |
| [B48 工作区文档与媒体查看器](review-extensions.md#L31) | 工作台 | 待建 | A70 | 文档与媒体查看 |
| [B49 专业文件预览](review-extensions.md#L32) | 工作台 | 待建 | B48 | 专业格式预览 |
| [B51 浏览器自动化](review-extensions.md#L34) | 工作台 | 待建 | B50 | 浏览器自动化 |
| [B52 桌面浏览器资料导入](review-extensions.md#L35) | 宿主 | 待建 | B50、B51 | 浏览器资料导入 |

## 排除 · 3 项

| 模块与细项 | 主责 | 状态 | 前置能力 | 可验收结果或排除依据 |
|---|---|---|---|---|
| [B05 访客分享](review-services.md#L9) | 协调 | 排除 | - | 官方访客分享依赖云隧道 |
| [B07 分诊](review-services.md#L11) | 协调 | 排除 | - | 上游专用 issue 分诊 |
| [B32 官方账号与中继](review-extensions.md#L15) | 协调 | 排除 | - | 官方账号与中继不接入 |
