# 移植差距与验收矩阵

2026-12-24 [B44 多仓联测](audit/b44-worktree.md) 已在普通容器和 Git 根目录验证文件 API 写入、真实 PTY 内容检查、分仓补丁、缺失引用拒绝回退及恢复后重试。原检出与未提交修改均保留。

2026-12-24 [A71 文件引用回跳](audit/a71-links.md) 支持从草稿和人工消息打开当前工作区的行范围。发送保留 Markdown 原文，历史版本与结构化批注待补。[B03 生命周期核对](audit/b03-lifecycle.md) 已区分线程结算与单轮结束。新建或重启终端时由服务端注入项目根目录，独立检出另带工作树路径。脚本编辑器按当前连接提示预览可用性。[引用越界保护](audit/a71-bounds.md)与[脚本角色解析与转移](audit/b03-roles.md)已测。[显式结算、重新打开和筛选](audit/a43-settlement.md)已通过 Chromium，真实 PTY 已验证结算清理。批量结算与重新打开通过 NSH 无头测试。[工作树结算脚本](audit/b03-settle.md)已通过隔离重启和真实 PTY 测试，[工作树初始化与重试](audit/b03-setup.md)已通过隔离 Chromium，[手动脚本终端复用](audit/b03-lifecycle.md)已通过 Linux 隔离 Chromium 验证。自动结算待补。

2026-12-24 [A69 文件名检索](audit/a69-entry-filter.md) 已支持文件、文件夹和图片后缀筛选。服务端先过滤再排序和截断。内容与忽略文件检索独立。

2026-12-24 [A73 重放起点](audit/a73-replay.md) 已用两个真实 PTY 验证长输出裁掉 DEC 1049 入口后仍能正确切回主屏。[A69 搜索着色](audit/a69-highlight.md)（1d7e2d1）按预览行切分语法和 UTF-16 命中范围，超限退回纯文本并保留匹配背景。

2026-12-24 [A68 GitHub PR 产物与 A67 Forgejo 状态](audit/a68-artifacts.md) 已按提交分页，隔离 Chromium 验证静态 HTML 预览和源码切换。Forgejo 提交状态编号不再用于作业日志和工作流重跑，保留任务概览及详情链接。真实平台待验。

2026-12-24 [A63 已有分支](audit/a63-existing.md)（59ec7f8）已接入单仓创建。选择时固定完整提交，分支移动后须刷新重选，网络结果不明时复用原命令。自选目录仍待补。

2026-12-24 [A65 跨页批注](audit/a65-sync.md)（e4f3e69）已通过隔离 Chromium 双页新增、删除和本页草稿保护验证。输入中的草稿不实时同步，删除记录只保留在内存。

2026-12-24 [A69 粘性组头](audit/a69-sticky.md) 无头验证跨组、折叠和回焦。隔离 Chromium 已验证滚动中组头固定、可点击，第 101 项打开第二个文件第 41 行。 DELAY 组头 Tab 顺序。对照 T3 Code 739704f1 的 ProjectContentSearchDialog.tsx。NSH 0.11.0 (02c8f4f) 无头环境在 Scroll 内为两组首按钮加 sticky top-0，Tab 顺序变为 r1、r2、h1、r3、h2。建议宿主按逻辑树遍历焦点，绘制重排后复测 h1、r1、r2、h2、r3。

2026-12-24 [A64 多仓回退](audit/a64-recovery.md) 逐仓核对工作区与暂存树，执行失败逆序恢复。恢复不完整会保留隐藏引用，第一父提交保存原暂存树。临时多仓故障注入和单仓 HTTP 重试已测，跨进程并发与崩溃恢复仍有缺口。

2026-12-24 A60/A62 详细 Git 状态的 `branches.refsRevision` 变化会刷新已打开的分支菜单和对比基点列表。菜单本身不发起 fetch。隔离 Chromium 已验证 Remote 筛选下跟踪引用增删。

2026-12-24 [A68 PR 头提交](audit/a68-branch.md) 从 GitHub 或 Forgejo 快照读取可选 headSha。打开中的 PR 收到新提交提示后暂停提交翻页，主动刷新才替换列表。[来源仓库](audit/a68-head.md) 已区分同仓、跨仓和未知，创建后按回执编号读回。新建隔离工作树支持按编号或链接预览 PR，创建前复查平台和取回的 Git 提交。已关联的单仓审阅分支可显式[快进工作树](audit/a63-refresh.md)。仍缺原检出切换、PR 自动复用已有分支和初始化脚本。

2026-12-24 [A72 终端查找链接](audit/a72-links.md) 通过隔离 Chromium 和真实 PTY 验证。查找结果中的工作区相对路径可打开文件并定位到行。当前以工作区根为基准，不跟随 shell 目录。 DELAY 原生终端链接。对照 T3 Code 739704f1 的 ThreadTerminalDrawer.tsx 和 terminal-ghostty/src/links.ts。在 NSH 0.11.0 终端打印 ./a72.txt:2，原文无法悬停或点击，TerminalRef 只提供文本快照。建议宿主提供逻辑行、链接命中范围和激活事件，接口可用后复测软换行、缩放、权限撤销与点击定位。

2026-12-24 [A72/A73 备用屏幕](audit/a73-replay.md) 隔离 Chromium 与真实 PTY 已验证短历史下的光标覆盖、断线重连和切回主屏。两份超过 280 KB 的输出均已验证 256 KiB 尾部只读重放。完整画面恢复、全屏程序与原生宿主仍待测。

2026-12-24 [A73 终端清理](audit/a73-history.md) 归档或删除线程会关闭该线程的终端，删除项目会清理其全部线程。取消归档后需新建终端。真实 PTY 已验证兄弟线程隔离、归档后拒建、重放旧命令、线程与项目删除。客户端撤订和缓存清理通过模拟 WS 验证。

2026-12-24 [A22 交接弹窗](audit/a22-dialog-retry.md) 在隔离 Chromium 验证 503 后手动及自动恢复。[B50 预览手柄](audit/b50-resize.md) 验证键盘与鼠标调整东侧尺寸且未重载页面。NSH 全量 643 项通过。物理双机及触屏待测。

2026-12-24 [A22 自动恢复](audit/a22-loopback-workspace.md) 服务启动时与每 30 秒检查未确认导出。仅原链路和原会话仍获授权、线程未归档时重发。临时库重开后验证四个会话中只有仍有操作权限的会话触发投递。

2026-12-24 [A22 双回环](audit/a22-loopback-workspace.md) 覆盖断网、重试遭拒、目标已写入但回执丢失、错误回执及源端写入拦截。浏览器验证范围为本地历史导入与受限接管。源服务重开临时库及源检出不可访问已在 HTTP 层复测，真实双机待验。

2026-12-24 [B03 / B50](audit/b03-scripts.md) 项目脚本手动运行后自动预览及配置过期拦截已用 Chromium 验证。

2026-12-24 [B36](audit/b36-claude.md) 已用真实 Claude Code 2.1.353 和回环模型响应验证审批与续接。Chromium 已验证 CLI 动态目录和 effort、上传 PDF 与 PNG 数据块及文本文件路径、内置 MCP 目录调用、模拟 Pi 委派回投及用户气泡隔离。真实账号、云端模型待验。[交接弹窗](audit/a22-dialog.md)的迟到响应已用隔离夹具验证。

2026-12-24 [A22 / B41 交接重试](audit/a22-handoff.md)在两个回环实例中验证并发重复导入只准备一次工作树。复用交接 ID 改投其他项目或线程返回 409。交接新增的历史条目通过 pending_import_items 关联首次投递，打开会话或开启轮次失败时保留，成功结算时清理。已用临时库重开和假适配器验证。[独立历史导入](audit/b41-import.md)支持本地项目共享检出、首次续跑和来源回跳。已验证并发补发与 Chromium 回跳，跨机工作树包待补。

2026-12-24 [A21 远端线程](audit/a21-batch1.md)的中继断线会单独续订，沿用已接收序号。主机连接和其他线程保持在线，审批与写请求不会自动重发。已验证回环服务和客户端夹具，物理双机待验。

2026-12-24 [B03 项目脚本设置](audit/b03-scripts.md) 的服务端存储、并发冲突和跨工作树共享已通过隔离测试。保存不会修改仓库清单或启动终端。[编辑、导入、冲突重试与删除](audit/b03-editor.md)已通过隔离 Chromium 验证。生命周期自动执行仍待实现。

2026-12-24 [A72 终端字号](audit/a72-font.md) 与 [B50 预览视口](audit/b50-viewport.md) 已在隔离 Chromium 验证。字号偏好仅保存在本机，预览旋转只改变页面布局尺寸。[视口偏好](audit/b50-restore.md) 按环境和线程保存在本机，Fit 清除。恢复尺寸及比例锁不会自动打开地址。[断线重连](audit/b50-direct.md)后未自动加载页面。移动设备 UA、DPR 和物理触屏待测。

2026-12-24 [A70 可选读取](audit/a70-batch1.md) 已接入计划保存。GET files/read 仅在 allowMissing=true 时将文件缺失返回为 exists=false。普通读取、越界路径和失效链接继续报错。

2026-12-24 [A70/A71 文件保存](audit/a71-save.md) 使用 ifRevisions 指定可替换版本。同内容重试保留文件，外部删除保留草稿，明确重建时用 createOnly 保护同名文件。发布时服务端和 Web 客户端需同步更新。

2026-12-24 [A72 移动终端按键栏](audit/a72-mobile.md) 在 390px Chromium 验证 Ctrl 只修饰一次方向键，恢复桌面后双 PTY 拆分和焦点通过。物理触屏、软键盘和 IME 待测。

2026-12-24 [B44 多仓工作树](audit/b44-worktree.md) 已联测。新建工作树时可勾选项目内仓库，threadCreate.worktreeRepositories 传入相对路径，workspace.repositories 保存实际布局。普通容器和 Git 项目根都已验证分仓比较与回退。多仓交接仅传对话，预览 source 为 null。线程详情可手动检查回收阻碍，按本地引用核对提交归属，结果仅代表检查当时。创建失败时按归属清理。子仓有改动时保留其父目录及父工作树，干净的兄弟仓仍可回收。线程结束后的目录回收仍待实现。

2026-12-24 [A01/A02 侧栏菜单](audit/a02-context-menu.md) 改用 nsh/base ContextMenu。隔离 Chromium 验证项目右键打开工作树对话框、单行和选区菜单、Escape 后保留选择。物理触屏与原生宿主待验。

2026-12-24 [B44 项目目录扫描](audit/b44-folders.md) 已通过隔离 HTTP 和 Chromium 验证。设置页按已登记项目读取内部仓库和工作区文件中的目录，不改变访问范围。创建和绑定见上方联合验收记录。

2026-12-24 [A72 终端查找](audit/a72-find.md) 可在活动窗格的冻结快照中查找、循环定位和手动刷新。隔离 Chromium 已验证真实 PTY 输出、窗格隔离和 Escape 关闭。 DELAY 原生滚动和高亮。对照 T3 Code 739704f1 的 ThreadTerminalDrawer.tsx 与 terminal-ghostty/src/surface.ts，NSH 0.11.0 的 TerminalRef.text() 只能读取当前文本，新增输出不改变已捕获结果。建议开放命中范围、变更通知和 reveal 接口，再测实时更新、定位高亮、只读不写入和换代清理。

2026-12-24 [A64 多仓检查点](audit/a64-batch1.md) 记录仓库清单和批次。范围读取校验缺仓，回退前逐仓预检，执行期仍有部分写入风险。无清单的旧轮次不能比较或恢复。[A65 审阅跳转](audit/a65-open.md) 已用隔离 Chromium 验证当前工作区行定位，历史版本待补。

2026-12-24 [A69 内容检索窗口](audit/a69-window.md) 已验证跨文件第 101 项定位。服务端一次最多返回 500 项，每个文件最多 100 项。Files 初次渲染 100 项，靠近底部或键盘越界时扩展。粘性组头已测，已接入逐行语法着色。

2026-12-24 [A65 本机审阅存储](audit/a65-storage.md) 写入时显示 Saving locally，失败时显示丢失风险。隔离浏览器通过跨页 Web Lock 阻塞写入，释放后验证两页的批注与引用都在。

2026-12-24 [A73 终端历史回放](audit/a73-history.md) 在模拟器重置时过滤完整的常见设备查询和回复，实时增量保留。隔离 Chromium 与真实 PTY 验证光标查询只回复一次。历史仍在服务进程内存中。

2026-12-24 [A60 / A62 底栏分支](audit/a60-batch1.md) 单独订阅检出分支和仓库状态。关闭 Changes 后停止完整状态与上游轮询，底栏仍能跟随外部切换，分支订阅本身不触发网络抓取。

2026-12-24 [A60 Git 状态订阅](audit/a60-batch1.md) 已在隔离 Chromium 验证外部编辑、提交、切分支与关闭退订。Changes 区分上游分歧与相对默认分支的新增提交，通过 WebSocket 接收本地状态，服务端按工作区共享轮询，检查点按线程读取。断线或无快照时回到 HTTP。[逐文件操作](audit/a60-batch1.md)按字面路径执行，已暂存删除恢复通过临时仓库验证。Linux 已接入 HEAD、索引和 reftable 目录事件。具备操作权限的订阅可触发上游抓取，环境设置 Git fetch interval 默认 30 秒，设为 0 关闭。只读订阅不触发抓取。

2026-12-24 [A65 批注恢复](audit/a65-recovery.md) 已验证 6,000 行统一与左右差异中的范围草稿重定位。[本机恢复](audit/a65-storage.md) 将批注、草稿及锚点附近的代码片段按环境保存至 NSH Storage，每个环境最多 16 个线程、262,144 个 JSON 字符。忘记环境时清理，存储不可用时仅在内存保留。写入时按本页基线合并各标签页的独立改动，同一草稿以最后写入为准。仅支持 Web Locks 的宿主可跨标签页串行写入。[A74 终端焦点](audit/a74-keyboard.md) 已验证 Prev 和 Next 在两个 PTY 间转移输入。[分隔条](audit/a74-resize.md) 支持拖动、键盘微调与重置，隔离 Chromium 的双窗格尺寸通过验证。比例仅保存在本设备。

DELAY A74 · NSH 0.11.0 (02c8f4f)。对照 T3 Code 739704f1 的 ThreadTerminalDrawer.handleBeforeKey。终端输入聚焦后 Tab 发送制表符，方向键发送 CSI，无法用 Tab 退出。TerminalRef 只有 focus，没有 blur 或应用可声明的焦点退出键。建议框架提供可选退出键并在命中时阻止 PTY 收到该键。升级后验证焦点可移回工具栏，普通按键、IME 与 Ctrl+D 仍送到 shell。复现见 [A74 键盘记录](audit/a74-keyboard.md)。

2026-12-24 [A65 键盘扩选](audit/a65-keyboard.md) 已在 6,000 行统一和并排视图中验证取消后回焦及 Shift+↓ 扩选。Changes 对默认分支推送或包含推送的组合操作先确认，单独本地提交不受影响。

2026-12-24 [A61 组合操作](audit/a61-branch-retry.md) 通过 gitActionProgress 推送阶段。HTTP 返回最终结果，WS 向发起会话推送当前步骤、提交钩子状态和最新输出行。已验证耗时、重试和跨会话隔离。featureBranch 在暂存之前新建分支，底部工具栏跟随 Changes 的检出更新。[逐文件提交](audit/a61-files.md)通过临时仓库及 HTTP 验证，保留未选路径的暂存状态。[选择未暂存文件并保留其他暂存内容](audit/a61-files-ui.md)通过隔离 Chromium 验证。组合操作的 PR 来源与推送分支一致，已用本地裸仓库和模拟 gh 验证。

2026-12-24 [A68 状态订阅](audit/a68-branch.md) 与 [A71 文件冲突比较](audit/a71-conflict.md) 通过隔离 Chromium 验证。前台线程按检出目录共享 PR 查询，CI 更新保留评论分页。标题菜单可通过键盘打开，独立创建 PR 会固定来源分支并确认默认分支。重新加载磁盘版本前可比较并取消，取消后保留草稿。真实托管平台和多版本保存仍待验。

2026-12-24 [A68 PR 活动](audit/a68-branch.md) 已接入评论、评审和提交的按需分页读取。已用隔离假平台和 Chromium 验证评论翻页、评审、提交与外部切分支关闭旧面板。GitHub Threads 已验证讨论与回复独立分页、去重和过期行号隐藏。Forgejo 行内讨论、写回复、产物、评论列表自动刷新和真实平台待验。

2026-12-24 [A69 搜索结果排版](audit/a69-lines.md) 按当前窗口最大行号统一各文件组的行号列宽，窄栏将文件名和目录分行显示，保留完整路径的无障碍标签。粘性组头已测，已接入逐行语法着色。

2026-12-24 [A69 文件内容搜索](audit/a69-batch1.md) 在正则编译失败时按原文搜索，返回可选 regexFallbackError，Files 显示降级提示并保留可点击结果。路径和读取错误仍按原流程处理。

2026-12-24 [A63 新建工作树](audit/a63-batch1.md) 支持从 HEAD、本地分支或远程跟踪分支起步。项目级引用查询不依赖已有线程。可另填新分支名，留空自动命名。多仓使用同一新分支名，目录仍由服务端分配，PR 准备及跨检出切换待做。

2026-12-24 [A66 分组审阅](audit/a66-metadata.md) 已在隔离 Chromium 验证。提交和分支对比先读取文件清单，后续固定提交和合并基点，按需请求每组最多 32 个文件。未装入本组的文件仍可翻页或单独读取。提交和分支对比仅复用清单与补丁指纹一致的完整文件。选中文件可按固定版本展开未修改行，每侧上限 1 MiB，内容与补丁不符时保留原差异。工作区、已暂存和未暂存的展开分别读取 HEAD 与磁盘、HEAD 与索引、索引与磁盘。文件变化导致补丁错位时拒绝展开。工作区 Review all 的未跟踪文件增量补齐已在隔离 Chromium 验证。

2026-12-24 [A62 分支归属](audit/a62-ui-batch1.md) 已验证仓库根、远程配置、默认分支和关联工作树标记，含 detached HEAD 的操作占用。分支使用 upstreamRef，切换到已占用分支时提示路径。同一环境和项目仅一个未归档线程匹配该路径时可显式打开，跳转前复核目标 HEAD。重新绑定当前线程仍依赖 A63。

2026-12-24 [A73 只读观察](audit/a73-replay.md) 已验证 terminal:read、权限收窄、真实 PTY 续传及隔离 Chromium 第三客户端。清屏会切换历史代次，并撤下观察端尚未插入草稿的旧快照。已退出的终端可按需重启，旧代次操作失效。服务端重启后缺失的会话提示重新创建，完整屏幕与跨服务重启历史未恢复。

2026-12-24 [A29](audit/a29-terminal.md) 使用 NSH 0.11.0 TerminalRef.text() 冻结快照，手选行号并确认追加到草稿已通过双 PTY 验证。原生选区 DELAY 仍有效。

2026-12-24 [A75](audit/a75-tabs.md) 加入跨线程重开快捷键，无头验证折叠检查器重开与历史上限。

2026-12-24 [B50](audit/b50-direct.md) 已接入独立权限、右栏直连与脚本预览地址。隔离 Web 验证切换与关闭，无头验证断线与撤权。端口归属、隧道与真实跨机待补。

2026-12-24 [A18 / A13](audit/a18-session-scopes.md) 环境会话权限随配对与 WS 票据刷新，MCP 配置区按 access:write 禁用写操作。B50 初期依赖这条权限刷新路径。

## NSH 0.11.0 复核 · 2026-12-24

在 A65 合入后执行 `nsh upgrade stable`，确认版本为 0.11.0（02c8f4f）。`nsh check` 通过，`nsh test` 479 项通过，`nsh package . --target web` 成功。以下复核以 T3 Code `739704f1` 为基准，详细复现与复测条件保留在各模块历史记录。

- A27 组合输入、A31 浏览器回焦和 Ctrl+滚轮读数已解除对应限制。候选确认与跨环境恢复有无头回归。物理 IME 和触摸板仍待实测。
- **DELAY A31 画布与图像剪贴板**。0.11.0 无头宿主创建 4×4 OffscreenCanvas，调用 fillRect 后 convertToBlob 仍报 “this platform renders no offscreen canvases”。test.d.ts 的 clipboard() 仍只返回字符串或 null。待宿主支持像素导出与图像断言后复测。
- **DELAY A19、A29**。只读核对 0.11.0 生成的 index.d.ts 第 470 行与 base.d.ts 第 5729 行。Storage 仍无系统密钥环接口，TerminalRef.text() 仍返回全屏与滚动历史，缺少选区坐标。待宿主提供对应接口后按下方 A19 与 A29 用例复测。
- **DELAY A38 动态预览**。0.11.0 的 WebViewHostProps 支持 javaScriptEnabled 和 allowNavigation，Web 宿主 nsh.js 第 10645 行的沙箱默认仍允许表单、弹窗和下载。尚无覆盖各宿主的禁外联及本地资源隔离验收，继续使用静态子集。

2026-12-24 [A65](audit/a65-ui-batch2.md) 同文件同侧范围批注、引用和重定位通过 18 项定向检查。统一与并排视图的 Shift 点击已通过隔离 Chromium 验证，跨页面恢复见后续本机存储批次。

2026-12-24 [A32](audit/a32-batch1.md) 排队输入仅在 Composer 显示，取消后隐藏，转引导只保留运行轮次中的消息。

2026-12-24 [B03](audit/b03-scripts.md) 脚本变更拦截与新终端手动运行通过隔离 Chromium 验证。生命周期自动执行与预览待补。

2026-12-24 [A72/A74](audit/a72-panes.md) 真实双 PTY 键盘与退出状态通过 Web 验证。NSH 已测四窗格与布局恢复，物理 IME 待验。

2026-12-24 [A75](audit/a75-tabs.md) 多选关闭与重开已在隔离 Web 验证，Chromium 已验证用指针把 Files 和 Peers 一起拖到 Changes 前。已验证拖动到左边缘自动滚动，并修复加宽后箭头仍占位的问题。更多标签类型及触屏拖动待验。

2026-12-24 [A75 窄栏多选](audit/a75-touch.md) 已在 390px Chromium 触摸模拟下验证长按、点选、成组关闭与重开。实际触屏拖动和读屏待验。

2026-12-24 [A73](audit/a73-replay.md) 已测试历史裁剪和重连跨帧跳过 ASCII 控制序列余部。独立观察、完整屏幕还原待补。

2026-12-24 [A71](audit/a71-save.md) 已验证文件草稿、选区恢复、引用定位与连续冲突。结构化消息引用和跨窗口并写待补。

2026-12-24 [A40](audit/a40-read.md) 时间线已支持文件摘录、按块展开与首行跳转回调。浏览器联验待补。

2026-12-24 [A68](audit/a68-branch.md) 已验证切分支、分离 HEAD 与迟到响应。后续进展见上方 PR 活动与状态订阅记录。

2026-12-24 [A73](audit/a73-replay.md) 终端补漏验证覆盖 UTF-8 分块、错误代次、预算与已退出 shell。

2026-12-24 [A61](audit/a61-branch-retry.md) 使用隔离裸仓库验证失败推送重试不会重复提交或带入新的暂存内容。

2026-12-24 [A71](audit/a71-save.md) 连续冲突重新确认、不可预览内容禁覆盖。全量 NSH 436 项及 Rust 定向 26 项通过。

2026-12-24 [A69 搜索](audit/a69-ui-batch1.md)、[A70 大文件预览](audit/a70-batch1.md) 与 A75 菜单通过隔离 Web 验收。原桌面菜单在 Web 端没有打开，通过 NSH 基础菜单解决。

2026-12-24 [A65](audit/a65-ui-batch1.md) 提交与分支基点的单行批注可按路径和上下文重定位。NSH 38 项通过。

2026-12-24 [A24](audit/a24-batch1.md) 新增模拟适配器收件后硬杀、显式恢复与交接退避。Rust 54 项、NSH 55 项和隔离 Chromium 72 项通过。

2026-12-24 [A24.3](audit/a24-batch1.md) 本地投递五态和子代理面板标签通过 Rust 89 项、NSH 25 项定向验证。落盘重开覆盖已提交的状态，接受与写库间的进程硬杀仍待验。

2026-12-24 [A24.3](audit/a24-batch1.md) 本地结果确认、合并唤醒部分撤回与取消通过 53 项 Rust 定向回归。隔离 MCP 验证空页不确认、读取终态回复才确认。远端共享结果与撤回时重启待验。

2026-12-24 [A24.4 排队回执合并](audit/a24-batch1.md)通过 48 项 Rust、42 项 NSH 定向测试（重复运行去重）与隔离 Chromium 71 项检查。模拟 Pi 的两个子任务共用一条排队唤醒，人工消息独立可编辑。完整重启恢复仍待验。

2026-12-24 [A24 通知展示](audit/a24-timeline.md)与[队列隔离](audit/a24-composer.md) 主线联验通过。Rust 定向 41 项、NSH 47 项、隔离 Chromium 驱动 70 项。真实服务端配合模拟 Pi，覆盖单条回执归属、展开、侧栏打开及跨线程历史跳转。并发合并和跨重启投递待验。

2026-12-23 [A24.2 / A37](audit/a24-batch1.md) 结构化完成与提问来源、通知投影函数、人工导航点已定向验证，Rust 48 项及 NSH 12 项通过。主时间线折叠、并发合并及真实浏览器待验。

2026-12-23 [A24.1 与 A46](audit/a24-batch1.md) 已验证适配器边界的委派发送者与人工轮次分页，核心定向测试 33 项通过。A37 导航、通知投影和端到端联合验收待完成。

2026-12-23 阶段 4 [A66 单文件差异](audit/a66-batch1.md)与 [A69 文件检索](audit/a69-batch1.md) 已在隔离服务合验。工作区 Rust 54 项与浏览器驱动 68 项通过，覆盖整仓截断后的字面路径读取、嵌套忽略规则及 UTF-16 区间。文件搜索 UI 另验。

2026-12-23 阶段 4 [A66 大差异视口渲染](audit/a66-ui-batch1.md) 通过 NSH 395 项与隔离 Chromium 66 项检查。统一与左右视图均可滚到第 6,000 行。服务端分组、截断续读待做。

2026-12-23 [A41 线程关系](audit/a41-batch1.md) 已将时间线中的委派列表移入右上角线程详情与右栏。历史子代理默认折叠。NSH 394 项、隔离 Chromium 64 项通过。

2026-12-23 阶段 4 [A64 检查点范围](audit/a64-batch1.md)已统一服务端和 UI 的轮次编号。Rust 定向 26 项、NSH 394 项、隔离 Chromium 61 项通过。仍缺已删除仓库定位与变更来源排除。

2026-12-23 阶段 4 [A64 检查点分仓界面](audit/a64-ui-batch1.md)通过 NSH 394 项与隔离 Chromium 59 项检查。已测根仓库和嵌套仓库的同名文件与筛选。轮次边界、缺失仓库与跨仓恢复仍待验。

2026-12-23 阶段 4 [A62 分支选择](audit/a62-ui-batch1.md)通过 NSH 385 项与隔离 Chromium 57 项检查。实测 56 条本地引用跨两页、远程跟踪筛选、重音搜索与 Esc 回焦。物理输入法仍待验。

2026-12-23 阶段 4 [A63 工作树](audit/a63-batch1.md)通过 26 项隔离 Rust 测试，覆盖基准、目录复用和失败钩子留下的本地改动。尚未接入新建线程基准选择、PR 工作树或自动删除。

2026-12-23 阶段 4 [A60 Git 状态](audit/a60-batch1.md)通过 NSH 368 项与隔离 Chromium 54 项检查。临时仓库外部修改、提交与切分支均在两秒内显示。面板关闭后停轮询，服务端推送仍待实现。

2026-12-23 阶段 4 [A62 分支列表](audit/a62-batch1.md)刷新仅重读本地引用，不拉取或剪除远程跟踪分支。Unicode 检索、过滤与分页等 25 项 Rust 测试通过。远程状态订阅和浏览器交互待验。

2026-12-23 阶段 4 [A67 远端归属](audit/a67-batch1.md)已区分 GitHub、Forgejo 与不支持的主机。临时仓库和模拟 CLI 共 10 项测试通过，尚未连接真实托管服务。

2026-12-23 阶段 3 的 [A07 命令面板](audit/a07-batch1.md)、[A08 通知](audit/a08-batch1.md)、[A13 MCP 配置](audit/a13-batch1.md)已集成。NSH 357 项与隔离 Chromium 审批和工作台 52 项通过。阶段 3 共 15 项均有部分 Web 验证，仍需补测原生宿主、物理输入法与系统通知。

2026-12-23 阶段 3 [A03 本机稍后提醒](audit/a03-batch1.md)通过 NSH 324 项与隔离 Chromium 审批和工作台 45 步。已测输入校验、取消回焦、快速重开、刷新与恢复，忘记环境清理由存储测试覆盖。服务端同步和可编辑预设仍待实现。

2026-12-23 阶段 3 [A11 外观](audit/a11-batch1.md)和 [A12 快捷键](audit/a12-batch1.md)通过 NSH 314 项和隔离 Chromium 审批与工作台 42 步。已测设备主题预览与撤销、快捷键冲突、焦点及重载。主题导入和完整条件表达式仍待实现。

2026-12-23 阶段 3 [A02 侧栏多选](audit/a02-batch1.md)通过 NSH 296 项和隔离 Chromium 审批与工作台 36 步。已验证 Ctrl 多选、取消删除与 Shift 范围置顶。批量操作逐项提交，物理触屏与 macOS 待测。

2026-12-23 阶段 3 [A10 设置搜索及项目模型](audit/a10-batch1.md)与 [A14 连接诊断](audit/a14-batch1.md)部分已测。NSH 284 项、隔离 API 18 步、Chromium 审批与工作台 34 步、输入框 25 步、交接 6 步、重新配对 7 步通过。工作台证据目录为 `2026-12-23T13-55-18-783Z-77a0714c-e2c6-4e4b-8323-b1732cf1c017`。已启用 NSH 剪贴板能力供诊断复制使用，测试截留写入。项目覆盖仅限默认模型，进程和资源追踪仍待服务端支持。

2026-12-23 阶段 3 [A01 侧栏组织](audit/a01-batch1.md)主线集成。NSH 259 项、隔离 Chromium 审批与工作台 27 步通过。390px 下验证手动排序高亮与 aria-selected、Esc 只关闭菜单、上移项目后恢复桌面宽度并刷新保留顺序。保留 A06 前进末尾回焦。证据目录为 `2026-12-23T13-45-28-315Z-47baf2d7-e6e1-4469-947d-5c0d93382007`。真实读屏、原生窗口、仓库身份分组和行布局编辑仍待验证或实现。

2026-12-23 阶段 3 [A05 项目资料](audit/a05-batch1.md)和 [A06 历史导航](audit/a06-batch1.md)部分已测。NSH 251 项、隔离 API 18 步、Chromium 审批及工作台 24 步、输入框 25 步、交接 6 步、重配 7 步通过。工作台证据目录为 `2026-12-23T13-43-09-041Z-be141af7-51fc-4356-9477-a4edf531f38f`。已验证同名项目改名与页面重载、快捷键单步导航和前进末尾回焦。未覆盖服务端重启、历史跨会话持久化和原生手势。

2026-12-23 阶段 3 首批已集成。[A04 项目入口](audit/a04-batch1.md)、[A09 布局](audit/a09-batch1.md)、[B01 全文检索](audit/b01-batch1.md)部分已测。Rust 检索 10 项、NSH 232 项通过。临时数据库与模拟 Pi 下验证 API 18 步、Chromium 审批及工作台 21 步、输入框 25 步、交接 6 步、重配 7 步。工作台证据目录为 `2026-12-23T13-33-39-654Z-65a564bf-49e8-4789-a09e-666060135c68`。原生窗口、跨机克隆与多环境正文检索仍待验证或实现。下一批推进项目资料、侧栏组织和历史导航。

2026-12-23 阶段 2 [A23 分叉合回](audit/a23-batch1.md)、[A47 命令输出](audit/a47-batch1.md)、[B33 提议计划](audit/b33-batch1.md)主线集成。22 项均有局部证据，尚需按条目补齐。Rust 工作区通过 291 项，跳过 1 项真实 Codex 探测。NSH 通过 213 项，隔离 API 18 步、Chromium 审批与时间线 18 步、输入框 25 步、交接 6 步、重配 7 步通过。下一批推进阶段 3 布局、项目入口及全文检索。 本轮使用模拟 Pi 和 Codex。命令输出与计划保存证据目录为 `2026-12-23T13-17-01-791Z-9da5bf3c-d937-4be0-be85-f984fc71a109`。

2026-12-23 阶段 2 [A32/A33 队列编辑与发送提示](audit/a32-batch1.md)、[A39 引用与评论](audit/a39-batch1.md)、[A44 标题派生](audit/a44-batch1.md)首批集成。Rust 核心 33 项、NSH 203 项、隔离 API 18 步、Chromium 输入框 25 步、审批及时间线 16 步、交接 6 步、重配 7 步通过。使用模拟 Pi，未验证真实服务商。标题按首条实质内容或附件派生，模型生成仍待接入。发送后引用仅保留 Markdown 文本。 驱动已按 NSH 实际输入节点与新版发送按钮名称调整。

2026-12-23 阶段 2 [A31 图片上传与预览](audit/a31-batch1.md)、[A38 Markdown 静态预览](audit/a38-batch1.md)、[A41 子代理导航](audit/a41-batch1.md)部分已测。NSH 186 项通过，隔离 API 18 步、Chromium 输入框 25 步、审批及时间线 13 步、交接 6 步、重配 7 步通过。使用临时库与模拟 Pi。

**A31 Web 焦点 DELAY 已解除（2026-12-24 更正）**　移除输入框强制抢焦后，Chromium 已验证 Escape 恢复到键盘打开预览的缩略图。原生窗口待测。详见 [A31](audit/a31-batch1.md)。

**DELAY · NSH 0.10.1 b799cb0 · T3 739704f1**

**A31 Web 手势缩放 DELAY 已解除（2026-12-24）**　对照 T3 `739704f1` 的 ZoomableImage.tsx。此前只检查独立缩放回调，遗漏了 Scroll 的 onScroll.zoomScale。0.10.1 和 0.11.0 的 Chromium 均通过 Ctrl+滚轮、百分比与复位按钮联测。物理触摸板捏合待验。

- A31 无头测试调用 OffscreenCanvas.convertToBlob 报 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM，test.d.ts 的剪贴板查询不返回图片字节。建议补齐测试宿主导出和图片读取后复测标注像素与复制内容。应用层标注仍待实现。
- A38 对照 HtmlRenderDialog.tsx、BrowserDocumentFrame.tsx。将带样式和脚本的 HTML 围栏切到预览只显示清洗后的静态内容。当时 nsh.json 未启用 WebView（2026-12-24 仅 B50 启用），跨平台宿主缺少可验证的独立来源沙箱。建议框架提供隔离文档、禁用脚本和限制网络与本地资源的策略，再跨端验证样式、资源隔离及焦点。Mermaid 渲染单独待开发。

2026-12-23 阶段 2 [A30 混合附件暂存](audit/a30-batch1.md)和 [A37 时间线导航](audit/a37-batch1.md)主线联测通过。NSH 157 项，Rust 附件和 HTTP 访问控制 11 项，隔离 API 18 步、Chromium 输入框 23 步、审批及时间线 10 步、交接 6 步、重新配对 7 步。使用模拟 Pi 和临时数据库。旧文本暂存项不迁移。 输入框证据目录为 `2026-12-23T12-42-55-204Z-da4b1951-babe-4d1d-8371-37ed3a9bad81`。

2026-12-23 阶段 2 [A34 模型选项](audit/a34-batch1.md)已按环境、实例和模型保存。NSH 136 项、隔离 API 18 步与 Chromium 41 步通过，含两模型切换及重载。真实服务商、多设备同步与 ultrathink 提示词仍未验收。

2026-12-23 阶段 2 第三批集成。[A28 补全](audit/a28-batch1.md)、[A35 多题问答](audit/a35-batch1.md)、[A54 原生回退](audit/a54-batch1.md)及[确认界面](audit/a54-confirm-batch1.md)部分已测。Rust 工作区通过 262 项，按配置跳过 1 项真实 Codex 探测。NSH 通过 125 项。隔离 API 18 步、Chromium 输入框 21 步、审批 6 步、交接 6 步、重新配对 7 步通过。回退使用模拟适配器和模拟 CLI 分层验证，真实 Codex 和会话丢失后的恢复仍待验收。

2026-12-23 阶段 2 第二批集成。[A27 输入与草稿](audit/a27-batch1.md)、[A53 Pi 原生会话](audit/a53-batch1.md)、[A55 Codex MCP 表单](audit/a55-batch1.md)局部实测通过。Rust 工作区 253 项通过，真实 Codex 探测 1 项按配置跳过。NSH 108 项通过。隔离 API 18 步、Chromium 输入框 18 步、交接 6 步、并发审批 6 步、重配 7 步均通过。重配首次因关闭动画残留输入框导致定位不唯一，驱动改为等待输入框从 DOM 移除，复测 3 次通过。旧格式草稿和暂存不迁移。

**A27 无头组合输入 DELAY 已解除（2026-12-24 更正）**　T3 `739704f1` 的 ComposerPromptEditorTiptap.tsx 对候选确认 Enter 做保护。12 月 23 日关于 NSH 0.10.1 无法模拟组合的结论有误。升级前已用 `app.compose` 实测候选确认不会发送，跨环境恢复后明确发送一次；隔离 Chromium 也通过了 CDP 组合输入与重载。物理输入法与原生桌面窗口仍待验。详见 [A27](audit/a27-batch1.md)。

2026-12-23 阶段 2 [A36 审批栏](audit/a36-batch1.md)已验证双浏览器会话并发答复，服务端仅接受一次，两端状态一致。使用回环实例及模拟 Pi，物理双机仍待阶段 5。

2026-12-23 阶段 2 首批集成。[A25 工具目录](audit/a25-batch1.md)服务端回归 49 项通过。[A26 模型目录](audit/a26-batch1.md) NSH 90 项、隔离 Chromium 输入框 17 步通过。按线程覆盖工具、自定义模型、模型隐藏与排序仍待交付。

2026-12-23 阶段 1 联合复测通过。Rust 工作区 234 项通过，1 项真实 Codex 探测按配置跳过。[双客户端审批](audit/phase1-approval-batch1.md) 9 项通过。隔离 API 17 步和 Chromium 29 步通过。模拟 Pi 记录普通消息 1 次、显式 Goal 2 次，分别核对[重启行为](audit/phase1-restart-batch1.md)。阶段 2 先推进工具、模型目录和审批界面。阶段 1 的剩余缺口仍按逐项记录跟进。

## 本轮复核

2026-12-23 阶段 1 的 19 项均已有局部实测记录。新增 [A21 远端线程](audit/a21-batch1.md)、[A49 上下文压缩](audit/a49-batch1.md) 和 [A51 额度恢复](audit/a51-batch1.md)。[双客户端审批](audit/phase1-approval-batch1.md)已验证并发单次投递，[磁盘重开](audit/phase1-restart-batch1.md)已核对回执与执行次数，[委派回执](audit/a24-batch1.md)已验证防重复投递。独立远端审批界面、后台预制摘要与跨重启额度定时器仍有缺口。

- `cargo test --offline --workspace -- --test-threads=1` 通过 209 项，无编译警告。按配置跳过 `real_codex_probe_status_and_list_models`，需要已登录的真实 CLI。A49 单独复跑 9 项未重复计数。
- NSH 类型检查、84 项测试、Web 打包成功。隔离 release 服务与 Chromium 共 45 步通过，证据为 `2026-12-23T11-28-49-840Z` 的 API（9dde6ff5）、输入框（64d518bb）、交接（6b0f4bc0）、重配（4684eb8b）。远端同环境判断顺序最后收紧，重新运行 NSH 测试和打包，远端审批未做浏览器实测。

阶段 1 联合验收（2026-12-23）。[A20](audit/a20-batch1.md) 解除链接反馈、[A45](audit/a45-batch1.md) 队列选择与转引导保护、[A56](audit/a56-batch1.md) 文档上传已集成。Rust core 与 server 共 146 项、NSH 79 项、隔离 API 与 Chromium 45 步通过。物理双机、队列动态跟随、Office 正文提取和真实 CLI 仍待验证或实现。

verify 运行编号为 `2026-12-23T11-17-08-357Z` 的 API（961ac904）、输入框（0208bb2d）、交接（c5d56b97）及 `2026-12-23T11-17-08-356Z` 的重配（62be5e2b）。

[工程路线图](audit/ROADMAP.md)与[127 项逐项交付矩阵](audit/delivery-matrix.md)记录模块责任、前置能力、状态与验收依据。

按[移植范围](../../T3_CODE_SCOPE.md)对照 T3 Code `739704f1`。下方旧表中的 mmq 路径和缺口仅反映当时的审查结果。复核时记录当前 C-Gear 路径、实现状态和实际验收证据。

[2026-12-23 复核基线](audit/baseline.md)记录 127 个模块编号、283 条 RPC 的入口初筛、分区复核和浏览器复现证据。分区复核见 [UI 轴复审](audit/review-ui.md)、[后端语义与恢复](audit/review-runtime.md)、[工作区端到端](audit/review-workspace.md)、[未开始模块 B02/B04–B23](audit/review-services.md) 与 [未开始模块 B24–B52](audit/review-extensions.md)。

2026-12-23 合并第二份 runtime 复核（只并入 A24/A50/A56 新结论，其余行以 `e1b1e56` 已核验引用为准，两版证据保留；代码修订 `7925b64`）：

- SHA：上游 `739704f19f2800bba80974f4b0fb28f8ecee43d6`；C-Gear 代码审计基线 `6282427d1795a29375db0b50b8fec3a6155a39ad`；引用校正 `e1b1e5666048c35410a59babd4559fc9dfab9041`。
- 阶段与验收按核心可靠性优先（见 [ROADMAP.md](audit/ROADMAP.md)）：P1 为已复现输入阻断 A09/A30 与核心可靠性/数据恢复 A18、A19、A22、A24、A45、A50、A56；P1 Provider 覆盖为 B36 的 Claude 驱动（其余 Cursor/Fx/OpenCode/Kiro/Muse 五家暂缓）。
- P2 保留 B50 内嵌浏览器与开发服务预览；P3 保留 B11 托管策略（非排除）；明确排除 B05（依赖 T3 Connect 隧道）、B07（绑定 T3 源码/issue 模板的支持分诊）、B32（官方账号与云中继）。
- A24 语义：对照上游 `Orchestrator.ts:17566`，`settled_only` 仅在原始派发轮仍活跃时抑制唤醒；可查询结果，原轮结束不自动延迟补发，结果在后续父轮到达时经邮箱投递。`7925b64` 已将 C 的抑制判断改为原始 `parent_run_id`，仍缺 completionDelivery/cohort 等状态机。
- A45/A50 已核对[队列选择与会话恢复的边界](architecture.md)（`ec4cf59`）。原生恢复句柄与实例兼容键分开验收。
- A56 [附件交付](audit/a56-delivery.md)（`cf6dc47`）已验证文件预检与模拟适配器请求，未验证真实 CLI 读取及 Office 提取。
- 历史矩阵与历史勾选保留；现状与验收以 [baseline.md](audit/baseline.md) 及各区复核表为准。

2026-12-23 · B 多模型与目标、B 委派。已修复父线程等待可唤醒子任务期间重复追加 Goal 提示的问题。[调度边界与测试](orchestration.md#goal-等待子任务2026-12-23)。Rust 集成测试覆盖结果回送，尚未验证真实多服务商长时间运行；后续 `7925b64` 新增跨轮迟到结果测试与 `settled_only` 原始轮次判断（[两组 Rust 集成测试共 23 项通过](orchestration.md#goal-等待子任务2026-12-23)）。

### 2026-12-23 线程生命周期、恢复与授权联合验收

[A43](audit/a43-batch1.md) `2f4354b`、[A17](audit/a17-batch1.md) `37b111b` 与 [A18](audit/a18-batch1.md) `f903871` 加主线接线。Rust 全工作区离线单线程 161 项通过，1 项真实 Codex 已登录环境测试按原标记跳过。票据时间采样收敛后另跑 A18 四项通过。NSH 类型检查、66 项测试、Web 打包和 release 编译通过。未操作线上服务或数据库。

早期并行运行存在同毫秒证据目录重名，现按时间戳和 UUID 隔离。以下四份最终报告均已检查 `summary.json`，保存在本地 `.agents/skills/verify/.evidence/`。

- api 共 16 项，`2026-12-23T10-55-04-298Z-d69365dc-4960-4eb2-b5eb-b6be7953dbfe`。
- re-pair 共 7 项，`2026-12-23T10-55-04-296Z-dc8441d9-b115-4787-baac-107a4e4b5c9a`。
- handoff 共 6 项，`2026-12-23T10-55-04-299Z-c2deb490-edf2-4f63-b364-094013314ae0`。
- composer 共 14 项，`2026-12-23T10-55-04-298Z-0d05235b-2f03-4465-aa53-4b2fd2957036`。

### 2026-12-23 阶段 1 第二批联调

- [A16](audit/a16-batch1.md) 主线 `2912dad`。Chromium 经隔离代理跨端口重配，验证拒绝、会话替换、草稿与重载。未验证物理双机和原生宿主。
- [A46](audit/a46-batch1.md) 分支 `805d87f` 加主线独立原始轮次预算与 HTTP、NSH 查询参数。Rust 离线单线程 `a46_history_paging` 10 项、`phase2_resilience` 15 项通过。长历史与超大条目由 Rust 测试覆盖，HTTP 复测在目标恢复后按一条一页读取两条旧记录，顺序及游标一致。单条补取尚未提供 HTTP 接口。
- `nsh check`、`nsh test` 56 项、Web 打包与 release 编译通过。verify 本地证据位于 `.agents/skills/verify/.evidence/`，API `2026-12-23T10-45-03-803Z`、重配 `2026-12-23T10-45-11-109Z`。分页参数拆分前还复验了交接 `2026-12-23T10-44-09-796Z` 和输入框 `2026-12-23T10-44-19-119Z`。

### 2026-12-23 阶段 1 首批联调

对照 T3 `739704f1`。集成 [A15](audit/a15-batch1.md)（`707c014`）、[A42](audit/a42-batch1.md)（`0523b0c`）和 [A52](audit/a52-batch1.md)（工作树 `6c25c13` 加启动接线与权限收紧）。隔离复测通过以下检查。

- Rust 离线单线程测试共 20 项。服务端 `cli_headless` 7 项、`a52_provider_settings_integration` 4 项、`p5_settings_integration` 1 项，核心 `a50_resume_handle` 5 项、`p5_foundation_integration` 3 项。
- `nsh check`、`nsh test` 49 项、Web 打包、release 编译通过。无桌面环境变量下运行 verify 的 `drive.mjs`，本地证据在 `.agents/skills/verify/.evidence/`。API 12 项（`2026-12-23T10-36-01-546Z`），Chromium `--handoff` 6 项（`2026-12-23T10-36-08-414Z`）、`--composer` 14 项（`2026-12-23T10-36-18-618Z`）。
- 乱序与重复帧由 NSH 测试注入。未验证物理双机、原生宿主、真实服务商、运行中更换服务商配置后的完整会话。未运行 Rust 全工作区测试，未更新线上服务。

### 2026-12-23 已启动任务收尾

| 项目 | 实施和实测 | 待验收 |
|---|---|---|
| A24、A56 | [委派回执](orchestration.md)与[附件交付](audit/a56-delivery.md)已纳入全工作区回归 | 真实多服务商、Office 提取 |
| A50 | [恢复句柄](audit/a50-resume.md) `450f239`，五项模拟场景 | 真实 CLI 恢复与选项切换策略 |
| A09、A28、A30 | [输入区](audit/baseline.md) `e358ca1`，14 项 Chromium 检查 | 原生窗口、输入法与混合附件 |
| A22 | [显式接管](audit/a22-handoff.md) `8186c5a`，受限回交、重复确认、结构化拒绝回收及 Chromium 接管通过 | 两台设备与断网恢复 |

### 2026-12-23 游标、会话与凭据联合验收

2026-12-23 集成复测通过。A48 裁剪恢复与空闲重试（`3b1fc7c`）和 A50 会话切换决策（`839c4a0`）已合入，核心测试 105 项通过。A18 关闭握手（`6452d9a`）与 A52、服务集成共 9 项通过。[A19](audit/a19-batch1.md) 按用户决定暂用明文分键保存。NSH 72 项及隔离验收 43 步通过。A45 可开始核对排队与引导，A50 适配器切换计划和 A19 原生密钥环仍未完成。

### NSH 延期项

**DELAY A19 · 原生凭据保护（2026-12-23）**。T3 `739704f1` 的 `packages/client-runtime/src/connection/credentialStore.ts` 将凭据与资料分离。运行 `nsh --version` 确认 0.10.1 (b799cb0)，查阅 `src/.nsh/types/nsh/index.d.ts:452-469` 及 `~/.nsh/runtime/web/nsh.js:2032-2056`，宿主只提供明文 Storage，Linux 无可用密钥环接口。按用户决定暂用明文，配对页提示风险。建议 NSH 提供系统密钥环读写、删除、能力查询及锁定错误，在 Linux 接入 Secret Service 或 KWallet。接口可用后在有、无及锁定密钥环环境复测配对、重载、轮换和撤销，确认受保护路径不写明文。见 [A19 记录](audit/a19-batch1.md)。

## 历史矩阵

见[责任边界和路径](architecture.md)及[固定版本索引](inventory.md)。按用户能完成的流程分组，第二列给出索引中可检索的上游定位符。A 到 D 是建议的依赖顺序。**局部**表示只在部分入口可用，**原型**表示只有组件、桥或试验路径，**缺口**表示审查时没有找到贯通路径。所有行均需实际验收。未把模拟驱动、组件测试或工具声明折算为完成率。

| 批次与功能 | T3 定位 | mmq 证据与差距 | 最小验收 |
|---|---|---|---|
| A 执行主机 | server、cli、background-service | 局部 [部署](../../deploy/README.md) 与 [App](../../App.tsx) 统一走 Rust 服务 | 无显示器独立运行，关闭桌面仍可用，由另一端继续 |
| A 环境连接 | connection、subscribeAuthAccess、peerLinks | 局部 [transport](../../crates/mmq/src/transport.rs)、[客户端](../../remoteClient.ts) 有直连配对，缺按资源授权 | 指定 IP，换地址保持身份，过期、撤销后重连失败，受限设备只能操作获授权项目 |
| A 线程同步 | ShellStream、ThreadStream | 局部 [远端界面](../../RemoteWorkspace.tsx) 每两秒刷新，未统一订阅 | 两端同步列表、详情、审批，重连补缺，重复事件去重，旧线程响应不覆盖新选择 |
| A 持久化 | EventSink、CommandReceiptStore、EffectOutbox | 局部 [schema](../../crates/mmq/src/schema.sql)、[store](../../crates/mmq/src/store.rs) 已关联运行 ID，[dispatch](../../crates/mmq/src/dispatch.rs) 记录启动和 Pi 引导投递。仍缺可恢复的通用执行队列 | 在事务提交、进程启动、结果写入处分别中断，恢复可解释且不重复执行 |
| A 项目与工作区 | projectClone、projects、TaskFolders | 局部 服务启动时注册项目目录 | 同名项目、路径迁移、空白 scratch 转项目、多仓绑定均不串历史 |
| B 线程操作 | thread-sidebar、threadGroups、searchThreads | 局部 服务端支持自动标题、重命名、过滤、归档恢复和[设备端草稿](../../serverNavigation.ts)，缺正文搜索与分叉 | 搜索正文、置顶、归档恢复、分组、稍后处理、分叉和侧聊均能回到正确上下文 |
| B 输入区 | composer、promptStashStore、attachments | 局部 [App](../../App.tsx) 有草稿与模型选项 | 引用回复、行范围、附件、粘贴、提示暂存与历史编辑可恢复，上传失败保留输入 |
| B 时间线 | ThreadStream、WireProjection、activity-log | 局部 [MessageBody](../../MessageBody.tsx) 已接入两种工作区，支持运行分组、格式和日志折叠 | 分页长历史、流式代码、工具结果、费用、错误和中断可定位，滚动位置稳定 |
| B 运行控制 | ProviderTurnControlService、ThreadMessageIntake | 局部 [runtime](../../crates/mmq/src/runtime.rs) 在 Pi 确认后写入引导消息，缺队列管理 | 区分已接收、已送达与失败，可引导、排序、撤回、停止和重试，不产生虚假已发送消息 |
| B 模型与实例 | provider-core、Drivers、Adapters | 局部 [Pi](../../crates/mmq/src/pi.rs)、[Codex](../../crates/mmq/src/codex.rs) 服务端 | 同类双实例分开认证与恢复。Pi、Codex 均能选择可用模型、思考级别、查看工具和恢复会话 |
| B 权限与问题 | permission-modes、CommandPolicy、question-attachments | 局部 [统一策略](../../crates/mmq/permissions.json) 约束启动，逐工具审批不完整 | 跨 provider 不改档，计划模式、问题、审批独立，双端同时回答只消费一次，不支持的动作明确阻止 |
| B 多模型与目标 | composer、thread-sidebar、milestones | 缺口 | 后台新建、同题多模型隔离、计划确认、目标进度与中途停止能追溯到各运行 |
| B 上下文 | ContextHandoffService、BackgroundCompaction | 局部 会话续接与跨机文本已有，缺换模型预算和回读 | 长线程换 provider 时保留当前请求和关键结果，能回读省略内容，不复制私有推理 |
| B 委派 | orchestrator、subagents、NotificationMailbox | 局部 [受管工具](../../crates/mmq/src/runtime/orchestration.rs) 已接入共享与隔离委派，详见[编排审查](orchestration.md) | Pi 与 Codex 互派、隔离工作区、审批回送、级联停止、离线结果补投 |
| C 工作树 | worktreeSetup、workspace、t3-json | 局部 [服务端工作树](../../crates/mmq/src/checkout/worktree.rs) 支持新建线程、委派、原目录恢复 | 新建与复用分支、布局与脚本确认、失败清理，多个仓库绑定正确。LayerFS 可选 |
| C 文件 | filesystem、projects.searchContents、review | 原型 [文件读写](../../workspace.ts) 待移至执行主机 | 远端浏览、全文检索、跳行、未保存缓冲和磁盘冲突均指向原主机 |
| C 终端 | terminal.attach、terminal-ghostty | 原型 [PTY](../../crates/mmq/src/bin/cgear-pty.rs)、[面板](../../PtyPanel.tsx) | 远端命令、缩放、重连、退出、Unicode、全屏程序可用，切线程不换进程目录 |
| C 变更 | vcs、review、diffs | 局部 [ChangesPanel](../../ChangesPanel.tsx) 已接入[服务端审查](../../crates/mmq/src/checkout/review.rs)，尚缺逐轮关联和行评论 | 暂存与未暂存分开展示，单文件操作只改目标，行评论能放入下一轮 |
| C 回退 | CheckpointCaptureService、CheckpointRollbackService | [部分已测](audit/a54-batch1.md) | 两轮修改后回退一轮，恢复文件与可续接上下文，遇到外部修改、待完成快照或不支持时阻止部分恢复 |
| C 协作 | pullRequests、sourceControl、issues、triage | 缺口 托管平台未接入 | 专用仓库完成推送、建 PR、检查、评审、更新、合并与跟踪，Issue 可开线程并回链。再覆盖堆叠 PR 与其他平台 |
| C 主机交接 | peer/handoff、threadHandoff | 局部 [状态机](../../handoffModel.ts)、[双服务测试](../../scripts/test-handoff.mjs) 仅文本和检出预览 | 真双机验证断线续交、取消与单一执行权。未推送提交、脏文件、空白项目分开测，目标冲突不覆盖 |
| C 代理跨机 | PeerThreadRelay、linkOrigin | 缺口 配对与 Agent 授权需区分 | 受限来源仅能管理自己的后代，断线不转本地，远端子任务可观察、可撤销 |
| D 更多驱动 | provider-acp-registry、effect-acp、provider-* | 缺口 当前仅 Pi 和 Codex | Claude、ACP、OpenCode 先跑相同契约，其他驱动按安装、登录、模型、运行、工具、恢复逐一登记 |
| D 自动化 | workflows、scheduledTasks、scheduling | 缺口 | 事件与定时触发、并发限制、等待、失败重试和停止可观测，重启不会重复触发 |
| D 工具生态 | McpGateway、mcpApps、outside-agents、skills | 缺口 | 外部工具发现与撤销、技能执行、交互页面隔离、外部客户端受限访问分别通过 |
| D 策略与凭据 | managed-policy、secrets、1Password | 缺口 | 用户批准后按范围提供，撤销生效，凭据不进历史、日志或交接包 |
| D 预览与设备 | browser、preview、device、htmlRender、snap-shot | 缺口 | 预览目标主机服务，隔离浏览器数据，截图授权，HTML、PDF、设备操作可停止 |
| D 配置与生产力 | project-settings、keybindings、appearance、voice-input、textGeneration | 局部 默认选项分散 | 区分全局、项目与本机偏好，快捷键、语音、朗读、建议、主题和语言可独立调整 |
| D 运维 | usage、diagnostics、resourceTelemetry、updating | 局部 [Linux 包](../../scripts/package-linux.sh) | 用量、资源、错误导出与通知可检查，能定位异常的主机和进程 |
| D 其他终端 | mobile、mobile-nitro、guest、homeWidgets、custom-frontends | 缺口 | 手机离线恢复、审批和通知，访客限定线程只读，组件和其他客户端复用同一授权 |
| 边界 云与分发 | cloud、relay、ssh、tailscale、marketing、docs | 替代 直连为必需，官方账号与官方服务无依赖 | 无 T3 Connect 和官方服务可完成 A 至 C，额外路由不得改变主机身份 |

## 复核优先级

1. 按 [ROADMAP.md](audit/ROADMAP.md) 的复核后阶段执行：先 P1 核心可靠性/数据恢复（A18、A19、A22、A24、A45、A50、A56）与已复现输入阻断（A09、A30），再 P1 Claude 驱动，再 P2（含 B50）、P3（含 B11）；验收前先写可复现步骤并记录实际结果，不把静态审计或已有测试声明折算为通过。
2. 核心可靠性项的验收口径：A24 依上游 `Orchestrator.ts:17566`，原始派发轮活跃时 `settled_only` 抑制唤醒且可查询结果，原轮结束不自动延迟补发，结果在后续父轮到达时经邮箱投递；A50 按驱动续接 key 与适配器分类验证 apply-next-turn/restart_session/create-with-handoff/reject；A56 确认非图片文档附件提取正文且不再因 `file_path=None` 静默丢失。
3. 先用故障测试证实回执、运行与消息的关系。已覆盖派发前后中断、引导拒绝与原请求重试。后续还要区分 Pi 确认入队和实际完成。
4. 同一条测试任务从回环、异机和 MCP 三个入口运行，对照线程归属、有效权限、输出和终态。优先选择能串起改动的操作流程。
5. 记录测试所用主机、提交、真实或模拟 provider、工作区初态与重启点。回环双进程不能代替两台物理设备，模拟工具不能代替真实代理发现和调用。

### DELAY · A29 原生终端选区 · 2026-12-24

T3 Code `739704f1` 的 `apps/web/src/lib/terminalContext.ts` 用 TerminalContextSelection 携带终端与起止行。在 NSH 0.10.1（b799cb0）的 Terminal 里选取输出的一段，再调用 TerminalRef.text() 只能取得整个屏幕和滚动历史。只读核对 `nsh-base-0.10.1/src/term/mod.rs:136,769` 及生成的 `src/.nsh/types/nsh/base.d.ts:5626–5639`。原生选择复制未暴露选区范围，重复文本无法精确逆推。建议框架提供 getSelection() 返回文本、逻辑行号及滚动历史基准。该 API 可用后用重复行、宽字符和跨滚屏选区复测引用与定位。手工指定范围可独立推进。
