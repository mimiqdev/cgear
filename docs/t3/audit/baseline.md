# 2026-12-23 全面复核基线

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`、C-Gear 代码审计基线 `6282427d1795a29375db0b50b8fec3a6155a39ad`（文档引用校正 `e1b1e5666048c35410a59babd4559fc9dfab9041`；A24 后续代码修订 `7925b640b37ac5b8d1fdfeeb0777e3a967bb4dff`）和 NSH 0.10.1（b799cb0）。旧版 [existing.md](existing.md) 计入 76 项差距，另列已核销 A65。[unstarted.md](unstarted.md) 列 50 项，包含排除项 B05、B07、B32。合计复核 A01–A75 和 B01–B52 共 127 个编号。暂缓项仍保留记录。各模块实现和验收需另行核定。

## RPC 入口复查

[原索引](rpc.csv) 的本地行号指向历史版本 `da8f4b9`，仅表示主题相关。[本轮索引](rpc-review.csv) 通过上游方法名关联原表。执行 `node scripts/check-t3-audit.mjs /tmp/t3code` 从双方 Git 对象读取固定版本，逐项核对两份 WS 常量表的 283 个方法名、声明行、服务端处理器键、主题编号、初筛表唯一性及标注的本地符号。更新基线时需重新核查处理器语义。

| 初筛 | 数量 | 判定依据 |
| --- | ---: | --- |
| 入口 | 38 | 发现对应的操作入口，待核对参数、返回、权限、错误及 NSH 调用 |
| 相邻 | 41 | 存在关联操作，末列说明范围或交互差异 |
| 未定位 | 202 | 本轮在 Rust 路由、客户端 WS 帧、编排命令及 MCP 工具目录中未定位对应入口，仍需检查客户端独立实现和其他调用路径 |
| 排除 | 2 | 初筛排除的 2 条 RPC 属 B32 官方中继客户端；模块级排除另见 B05、B07 |

本地定位从 [HTTP 和 WS 路由](../../../crates/cgear-server/src/http_ws.rs)、[命令分派](../../../crates/cgear-core/src/orchestrator.rs) 和 [MCP](../../../crates/cgear-server/src/mcp.rs) 搜索符号。一个入口可以服务多个方法。一个上游方法也可能包含许多业务命令。上述数量不能推算产品完成率。

例如上游 `orchestration.searchThreads`、`searchThread`、`searchThreadStream` 分开声明。本地 [ThreadSearchQuery](../../../crates/cgear-server/src/workspace_api.rs) 支持 q、projectId 和 limit，get_thread_search 一次返回结果。仍需分别验证跨线程搜索、单线程定位和流式回传。

## 分区复核

在相同固定基线上完成静态分区复核，未运行测试、构建检查或服务：

- [UI 轴复审](review-ui.md)：A01–A14、A27–A41、B01，按键盘焦点、视觉与交互列出差距和优先级；校正旧结论中 A04、A10、A32、B01 已过时的部分。A07 命令面板、A28 补全列为高优先级交互缺口。
- [后端语义与恢复复核](review-runtime.md)：A15–A26、A42–A59；列出已修、部分已修与仍缺项，P1 集中在 A18 配对授权、A19 凭据存储、A22 交接链接围栏、A45 队列命令语义；合并工作区第二份 runtime 对 A24/A50/A56 的新增结论（均 P1，两版证据保留，其余行以 `e1b1e56` 已核验引用为准）。A24 对照 T3 `739704f1` `Orchestrator.ts:17566` 仅原始派发轮仍活跃时抑制 `settled_only`，原轮结束后不自动延迟补发；`7925b64` 已将 C 的抑制范围改为原始 `parent_run_id`，后续父轮收到迟到结果时经邮箱投递。
- [工作区端到端复核](review-workspace.md)：A60–A75 与 B03；复核已交付的检查点/检索/文件编辑，并列出 Git 订阅、工作树选项、大差异、PR 活动、终端渲染与重连仍有缺口。
- [未开始模块复核（B02、B04–B23）](review-services.md)：逐项判定范围、现状与验收路径。B05、B07 排除；B11 属 P3 验收（路线图已从“暂不计划”改为 P3 保留）；其余多列为暂缓或 Backlog。
- [未开始模块复核（B24–B52）](review-extensions.md)：B32 排除；B36 的 Claude 驱动属 P1（其余 Cursor/Fx/OpenCode/Kiro/Muse 五家暂缓）；B50 内嵌浏览器与预览属 P2；B33 计划卡片、B40 用量、B41 导入、B43 工作流、B44 多仓任务目录属范围内待实现。路线图已按此校正。

以上复核仅确认源码位置的差距和范围判定，不改变模块完成状态；验收仍需实际运行与证据。

## 2026-12-23 合并第二份 runtime 复核与 SHA 更正

- 引用基线以 `e1b1e56` 已核验引用为准；合并工作区第二份 runtime 对 A24、A50、A56 的新增结论，两版引用与证据均保留在 [review-runtime.md](review-runtime.md)，其余 27 项不采用第二版的全表替换。
- SHA 记录：上游 `T` 固定 `739704f19f2800bba80974f4b0fb28f8ecee43d6`；代码审计基线 `C` 固定 `6282427d1795a29375db0b50b8fec3a6155a39ad`；文档引用校正 `e1b1e5666048c35410a59babd4559fc9dfab9041`；A24 代码修订 `7925b640b37ac5b8d1fdfeeb0777e3a967bb4dff`。历史阶段勾选的原 SHA 保留在 [ROADMAP.md](ROADMAP.md)，并补注后续修订 SHA。
- A24 语义校正：对照 T3 `739704f1` `apps/server/src/orchestration-v2/Orchestrator.ts:17566`，`settled_only` 仅在原始派发轮仍活跃时抑制唤醒；此时可查询结果，原轮结束后不自动延迟补发；若结果到达时父线程已进入后续轮次，仍经邮箱投递。C-Gear 在 `7925b64` 前按父线程是否有任一活动运行抑制并在投递竞态中丢弃，现改为仅按原始 `parent_run_id` 状态判断；仍缺上游持久化 `completionDelivery`/cohort/确认与处置状态机，故维持 P1。
- A50（P1）：续接身份仅用 driver + provider_instance_id，未采用驱动派生 continuationKey 与适配器 `planSelectionTransition` 分类；`RestartAndResume` 会关闭并重开会话，恢复值却可能取到轮次 ID。详见 [A45/A50 设计复核](../architecture.md)（`ec4cf59`）。
- A56（P1）在审计基线中，服务端无文档正文提取；上传附件 `file_path` 为 `None`，`hydrate_attachments` 仅回填 `data_base64`，三个 adapter 因而静默忽略非图片文档附件。[后续提交 cf6dc47](a56-delivery.md) 增加交付前检查与文档路径传递。Office 正文提取与真实 CLI 验收仍待完成。
- 范围与优先级校正：B11 为 P3；B36 的 Claude 驱动为 P1（其余五家暂缓）；B50 为 P2；B05、B07、B32 明确排除。[ROADMAP.md](ROADMAP.md) 的阶段与验收按核心可靠性优先重排，历史记录保留。

## 浏览器复现

使用已有 release 二进制与已打包 NSH Web 资源，独立临时数据目录、临时 Git 项目、随机回环端口和全新 Chromium 会话。未重建产物，截图代表当时的开发包。通过 CLI 创建一次性邀请码，在页面填写地址、端口和邀请码，点击 Pair and connect。项目出现后点击 New thread，等待编辑器出现。未发送消息。

1. **A30 首次暂存不可用，P1。** 输入 `audit unsent draft`，在输入框按 Ctrl+S。原文留在输入框，未出现暂存按钮。源码 [ChatComposer.tsx](../../../src/ui/ChatComposer.tsx) 的按钮条件依赖已有条目或已打开面板，恢复函数直接覆盖草稿。上游 `packages/shared/src/keybindings.ts` 的 composer.stash 绑定 mod+s，`apps/web/src/components/chat/useComposerStash.ts` 的 restoreStashEntry 会把暂存文本追加到非空草稿。修复后验收首次暂存、空输入单条恢复、追加、多条选择、文件与图片及切换线程。
2. **A09 缩窄后发送不可见，P1。** 保持默认面板，依次调整窗口宽度，固定高度 820。下表为 CSS 像素。上游 `apps/web/src/components/ui/sidebar.tsx` 在最大宽度 767px 时使用独立的移动侧栏状态。本地 [Workspace.tsx](../../../src/ui/Workspace.tsx) 初始展开侧栏，跨越 1000px 时仅自动收起检查器。需复测冷启动、双向缩放、手动调整栏宽、侧栏开关和待审批状态，确保发送和审批能点击、输入焦点不丢失。暂未判定为框架限制。

| 截图 | 输入框宽度 | 发送按钮左边界 | 观察 |
| --- | ---: | ---: | --- |
| [1440](evidence/6282427/1440.png) | 556 | 836 | 可见 |
| [1024](evidence/6282427/1024.png) | 140 | 504 | 右栏从约 484px 开始，按钮被遮挡 |
| [768](evidence/6282427/768.png) | 425 | 705 | 检查器收起，按钮重新可见 |
| [390](evidence/6282427/390.png) | 47 | 504 | 左栏仍占 280px，按钮超出视口 |

## 检查边界

- `node scripts/check-repo.mjs` 通过 5 项结构检查。`nsh check` 通过。`nsh test` 通过 38 项，其中 [ui.test.tsx](../../../src/ui/ui.test.tsx) 仅有一个配对交互测试。
- `node .agents/skills/verify/scripts/drive.mjs` 隔离实例通过 12 项检查。本机证据目录为 `.agents/skills/verify/.evidence/2026-12-23T09-28-39-110Z/`。覆盖配对、线程创建与修改回执、分支、磁盘文件还原、设置读取、新邀请码和重启后活动目标的续跑记录。没有验证续跑后的模型输出、跨设备审批或线程分叉。
- 以上未覆盖 Linux 原生窗口、真实多机、所有服务商及逐像素对照。当前页记录基线，后续修复需附独立复测证据。

## 2026-12-23 双向缩放复测

执行 `node .agents/skills/verify/scripts/drive.mjs --composer`，依赖见[验证说明](../../../.agents/skills/verify/SKILL.md#composer-browser-check)。全新 Chromium 会话通过真实页面配对，检查控件中心点命中与草稿保持，未点击发送。初始 1440 → 1024 时发送按钮被遮挡，768 时恢复，390 时超出视口。由 390 → 1024 放大后输入框宽 681px，发送按钮左边界 961px，命中通过。相同宽度的不同结果与检查器收起后未自动展开一致。六次缩放均保留输入文字。首次 Ctrl+S 未清空草稿，故单条恢复未执行。浏览器脚本按预期报告三项失败，独立运行默认 API 检查 12 项通过。证据分别在本机 `.agents/skills/verify/.evidence/` 下的 `2026-12-23T09-34-19-077Z` 和 `2026-12-23T09-34-11-681Z`。

## 2026-12-23 输入区收尾复测

对照 `739704f1` 的 `ChatComposer.tsx`、`useComposerStash.ts` 与 `Sidebar.tsx`。NSH 0.10.1 使用编辑区焦点下的 keymap 绑定。A09 收窄窗口时按可用空间收起检查器，小屏侧栏与桌面开关分离。A30 恢复时在已有文字后附加暂存内容。A28 文件补全支持方向键循环、Tab/Enter 选择与 Escape 关闭。

`nsh check` 和 38 项 NSH 测试通过。重新打包后运行 `node .agents/skills/verify/scripts/drive.mjs --composer`，隔离 Chromium 14 项通过（本机证据 `2026-12-23T10-19-58-211Z`）。覆盖首次暂存、单条恢复、逆序恢复两条文本、8 文件候选列表、键盘选择与关闭时零消息分派，以及 6 次窗口尺寸检查。未覆盖 Linux 原生窗口、中文输入法、混合附件暂存和审批按钮。
