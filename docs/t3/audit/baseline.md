# 2026-12-23 全面复核基线

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6`、C-Gear `6282427d1795a29375db0b50b8fec3a6155a39ad` 和 NSH 0.10.1（b799cb0）。旧版 [existing.md](existing.md) 计入 76 项差距，另列已核销 A65。[unstarted.md](unstarted.md) 列 50 项，包含排除项 B32。合计复核 A01–A75 和 B01–B52 共 127 个编号。暂缓项仍保留记录。各模块实现和验收需另行核定。

## RPC 入口复查

[原索引](rpc.csv) 的本地行号指向历史版本 `da8f4b9`，仅表示主题相关。[本轮索引](rpc-review.csv) 通过上游方法名关联原表。执行 `node scripts/check-t3-audit.mjs /tmp/t3code` 从双方 Git 对象读取固定版本，逐项核对两份 WS 常量表的 283 个方法名、声明行、服务端处理器键、主题编号、初筛表唯一性及标注的本地符号。更新基线时需重新核查处理器语义。

| 初筛 | 数量 | 判定依据 |
| --- | ---: | --- |
| 入口 | 38 | 发现对应的操作入口，待核对参数、返回、权限、错误及 NSH 调用 |
| 相邻 | 41 | 存在关联操作，末列说明范围或交互差异 |
| 未定位 | 202 | 本轮在 Rust 路由、客户端 WS 帧、编排命令及 MCP 工具目录中未定位对应入口，仍需检查客户端独立实现和其他调用路径 |
| 排除 | 2 | B32 官方中继客户端 |

本地定位从 [HTTP 和 WS 路由](../../../crates/cgear-server/src/http_ws.rs)、[命令分派](../../../crates/cgear-core/src/orchestrator.rs) 和 [MCP](../../../crates/cgear-server/src/mcp.rs) 搜索符号。一个入口可以服务多个方法。一个上游方法也可能包含许多业务命令。上述数量不能推算产品完成率。

例如上游 `orchestration.searchThreads`、`searchThread`、`searchThreadStream` 分开声明。本地 [ThreadSearchQuery](../../../crates/cgear-server/src/workspace_api.rs) 支持 q、projectId 和 limit，get_thread_search 一次返回结果。仍需分别验证跨线程搜索、单线程定位和流式回传。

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
