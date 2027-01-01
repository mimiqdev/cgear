# T3 Code 移植设计审查

2026-12-24 A71 文件引用回跳 支持从草稿和人工消息打开当前工作区的行范围。发送保留 Markdown 原文，历史版本与结构化批注待补。B03 生命周期核对 已区分线程结算与单轮结束。新建或重启终端时由服务端注入项目根目录，独立检出另带工作树路径。脚本编辑器按当前连接提示预览可用性。引用越界保护与脚本角色解析与转移已测。显式结算、重新打开和筛选已通过 Chromium，真实 PTY 已验证结算清理。批量结算与重新打开通过 NSH 无头测试。工作树结算脚本已通过隔离重启和真实 PTY 测试，工作树初始化与重试已通过隔离 Chromium，手动脚本终端复用已通过 Linux 隔离 Chromium 验证。自动结算待补。

2026-12-24 A69 文件名检索 已支持文件、文件夹和图片后缀筛选。服务端先过滤再排序和截断。内容与忽略文件检索独立。

2026-12-24 A73 重放起点 已用两个真实 PTY 验证长输出裁掉 DEC 1049 入口后仍能正确切回主屏。A69 搜索着色（1d7e2d1）按预览行切分语法和 UTF-16 命中范围，超限退回纯文本并保留匹配背景。

2026-12-24 A68 GitHub PR 产物与 A67 Forgejo 状态 已按提交分页，隔离 Chromium 验证静态 HTML 预览和源码切换。Forgejo 提交状态编号不再用于作业日志和工作流重跑，保留任务概览及详情链接。真实平台待验。

2026-12-24 A63 已有分支（59ec7f8）已接入单仓创建。选择时固定完整提交，分支移动后须刷新重选，网络结果不明时复用原命令。自选目录仍待补。

2026-12-24 A65 跨页批注（e4f3e69）已通过隔离 Chromium 双页新增、删除和本页草稿保护验证。输入中的草稿不实时同步，删除记录只保留在内存。

2026-12-24 A69 粘性组头 无头验证跨组、折叠和回焦。隔离 Chromium 已验证滚动中组头固定、可点击，第 101 项打开第二个文件第 41 行。

2026-12-24 A64 多仓回退 逐仓核对工作区与暂存树，执行失败逆序恢复。恢复不完整会保留隐藏引用，第一父提交保存原暂存树。临时多仓故障注入和单仓 HTTP 重试已测，跨进程并发与崩溃恢复仍有缺口。

2026-12-24 A60/A62 详细 Git 状态的 `branches.refsRevision` 变化会刷新已打开的分支菜单和对比基点列表。菜单本身不发起 fetch。隔离 Chromium 已验证 Remote 筛选下跟踪引用增删。

2026-12-24 A68 PR 头提交 从 GitHub 或 Forgejo 快照读取可选 headSha。打开中的 PR 收到新提交提示后暂停提交翻页，主动刷新才替换列表。来源仓库 已区分同仓、跨仓和未知，创建后按回执编号读回。新建隔离工作树支持按编号或链接预览 PR，创建前复查平台和取回的 Git 提交。已关联的单仓审阅分支可显式快进工作树。仍缺原检出切换、PR 自动复用已有分支和初始化脚本。

2026-12-24 A72 终端查找链接 通过隔离 Chromium 和真实 PTY 验证。查找结果中的工作区相对路径可打开文件并定位到行。当前以工作区根为基准，不跟随 shell 目录。

2026-12-24 A73 终端清理 归档或删除线程会关闭该线程的终端，删除项目会清理其全部线程。取消归档后需新建终端。编排器在事务中收集项目的线程 ID，仅首次提交成功后触发清理。PTY 管理器在同一把锁内串行处理创建时的归属复查与会话移除，进程退出等待在后台完成。

2026-12-24 A22 交接弹窗 在隔离 Chromium 验证 503 后手动及自动恢复。B50 预览手柄 验证键盘与鼠标调整东侧尺寸且未重载页面。NSH 全量 643 项通过。物理双机及触屏待测。

2026-12-24 A22 自动恢复 服务启动时与每 30 秒检查未确认导出。仅原链路和原会话仍获授权、线程未归档时重发。临时库重开后验证四个会话中只有仍有操作权限的会话触发投递。

2026-12-24 A22 按线程协调工作区写入和交接。阻塞写任务持有共享许可直到结束，交接需独占许可且不能有运行中的终端。首次发送前将完整导出包写入 pending_handoff_exports，与 released 状态一起提交。交接回执与线程投影在同一事务更新，确认成功、明确失败或合法回交时删除待发包。锁的范围限于同一服务实例的线程入口，无法禁止其他线程或外部程序修改同一路径。

2026-12-24 B36 Claude Code 通过 `serve --claude-bin` 显式注册 `claudeAgent`。每轮启动独立进程，使用同一原生 UUID 续接。目录探测使用 `--no-session-persistence` 和 initialize 帧获取模型与 effort。探测不发送用户消息，账号字段仅用于判断明确未登录的情况。每轮通过标准输入控制帧传递 MCP 配置，在确认所有服务接入后才发提示词。附件由核心解析路径，Claude 适配器在阻塞任务中重新检查文件并按图片优先分配单轮媒体预算。

2026-12-24 A22 / B41 交接重试在两个回环实例中验证并发重复导入只准备一次工作树。复用交接 ID 改投其他项目或线程返回 409。交接新增的历史条目通过 pending_import_items 关联首次投递，打开会话或开启轮次失败时保留，成功结算时清理。已用临时库重开和假适配器验证。独立历史导入支持本地项目共享检出、首次续跑和来源回跳。已验证并发补发与 Chromium 回跳，跨机工作树包待补。

2026-12-24 A21 远端线程的中继断线会单独续订，沿用已接收序号。主机连接和其他线程保持在线，审批与写请求不会自动重发。已验证回环服务和客户端夹具，物理双机待验。

2026-12-24 B03 项目脚本设置 的服务端存储、并发冲突和跨工作树共享已通过隔离测试。保存不会修改仓库清单或启动终端。编辑、导入、冲突重试与删除已通过隔离 Chromium 验证。生命周期自动执行仍待实现。

2026-12-24 A72 终端字号 与 B50 预览视口 已在隔离 Chromium 验证。字号偏好仅保存在本机，预览旋转只改变页面布局尺寸。视口偏好 按环境和线程保存在本机，Fit 清除。恢复尺寸及比例锁不会自动打开地址。断线重连后未自动加载页面。移动设备 UA、DPR 和物理触屏待测。

2026-12-24 A70 可选读取 已接入计划保存。GET files/read 仅在 allowMissing=true 时将文件缺失返回为 exists=false。普通读取、越界路径和失效链接继续报错。

2026-12-24 A70/A71 文件保存 使用 ifRevisions 指定可替换版本。同内容重试保留文件，外部删除保留草稿，明确重建时用 createOnly 保护同名文件。发布时服务端和 Web 客户端需同步更新。

2026-12-24 A72 移动终端按键栏 在 390px Chromium 验证 Ctrl 只修饰一次方向键，恢复桌面后双 PTY 拆分和焦点通过。物理触屏、软键盘和 IME 待测。

2026-12-24 B44 多仓工作树 已联测。新建工作树时可勾选项目内仓库，threadCreate.worktreeRepositories 传入相对路径，workspace.repositories 保存实际布局。普通容器和 Git 项目根都已验证分仓比较与回退。多仓交接仅传对话，预览 source 为 null。线程详情可手动检查回收阻碍，按本地引用核对提交归属，结果仅代表检查当时。创建失败时按归属清理。子仓有改动时保留其父目录及父工作树，干净的兄弟仓仍可回收。线程结束后的目录回收仍待实现。

2026-12-24 A01/A02 侧栏菜单 改用 nsh/base ContextMenu。隔离 Chromium 验证项目右键打开工作树对话框、单行和选区菜单、Escape 后保留选择。物理触屏与原生宿主待验。

2026-12-24 B44 项目目录扫描 已通过隔离 HTTP 和 Chromium 验证。设置页按已登记项目读取内部仓库和工作区文件中的目录，不改变访问范围。创建和绑定见上方联合验收记录。

2026-12-24 A72 终端查找 可在活动窗格的冻结快照中查找、循环定位和手动刷新。隔离 Chromium 已验证真实 PTY 输出、窗格隔离和 Escape 关闭。

2026-12-24 A64 多仓检查点 记录仓库清单和批次。范围读取校验缺仓，回退前逐仓预检，执行期仍有部分写入风险。无清单的旧轮次不能比较或恢复。A65 审阅跳转 已用隔离 Chromium 验证当前工作区行定位，历史版本待补。

2026-12-24 A69 内容检索窗口 已验证跨文件第 101 项定位。服务端一次最多返回 500 项，每个文件最多 100 项。Files 初次渲染 100 项，靠近底部或键盘越界时扩展。粘性组头已测，已接入逐行语法着色。

2026-12-24 A65 本机审阅存储 写入时显示 Saving locally，失败时显示丢失风险。隔离浏览器通过跨页 Web Lock 阻塞写入，释放后验证两页的批注与引用都在。

2026-12-24 A73 终端历史回放 在模拟器重置时过滤完整的常见设备查询和回复，实时增量保留。隔离 Chromium 与真实 PTY 验证光标查询只回复一次。历史仍在服务进程内存中。

2026-12-24 A60 / A62 底栏分支 单独订阅检出分支和仓库状态。关闭 Changes 后停止完整状态与上游轮询，底栏仍能跟随外部切换，分支订阅本身不触发网络抓取。

2026-12-24 A60 Git 状态订阅 已在隔离 Chromium 验证外部编辑、提交、切分支与关闭退订。Changes 区分上游分歧与相对默认分支的新增提交，通过 WebSocket 接收本地状态，服务端按工作区共享轮询，检查点按线程读取。断线或无快照时回到 HTTP。逐文件操作按字面路径执行，已暂存删除恢复通过临时仓库验证。Linux 已接入 HEAD、索引和 reftable 目录事件。具备操作权限的订阅可触发上游抓取，环境设置 Git fetch interval 默认 30 秒，设为 0 关闭。只读订阅不触发抓取。

2026-12-24 A65 批注恢复 已验证 6,000 行统一与左右差异中的范围草稿重定位。本机恢复 将批注、草稿及锚点附近的代码片段按环境保存至 NSH Storage，每个环境最多 16 个线程、262,144 个 JSON 字符。忘记环境时清理，存储不可用时仅在内存保留。写入时按本页基线合并各标签页的独立改动，同一草稿以最后写入为准。仅支持 Web Locks 的宿主可跨标签页串行写入。A74 终端焦点 已验证 Prev 和 Next 在两个 PTY 间转移输入。分隔条 支持拖动、键盘微调与重置，隔离 Chromium 的双窗格尺寸通过验证。比例仅保存在本设备。

2026-12-24 A65 键盘扩选 已在 6,000 行统一和并排视图中验证取消后回焦及 Shift+↓ 扩选。Changes 对默认分支推送或包含推送的组合操作先确认，单独本地提交不受影响。

2026-12-24 A61 组合操作 通过 gitActionProgress 推送阶段。HTTP 返回最终结果，WS 向发起会话推送当前步骤、提交钩子状态和最新输出行。已验证耗时、重试和跨会话隔离。featureBranch 在暂存之前新建分支，底部工具栏跟随 Changes 的检出更新。逐文件提交通过临时仓库及 HTTP 验证，保留未选路径的暂存状态。选择未暂存文件并保留其他暂存内容通过隔离 Chromium 验证。组合操作的 PR 来源与推送分支一致，已用本地裸仓库和模拟 gh 验证。

2026-12-24 A68 状态订阅 与 A71 文件冲突比较 通过隔离 Chromium 验证。前台线程按检出目录共享 PR 查询，CI 更新保留评论分页。标题菜单可通过键盘打开，独立创建 PR 会固定来源分支并确认默认分支。重新加载磁盘版本前可比较并取消，取消后保留草稿。真实托管平台和多版本保存仍待验。

2026-12-24 A68 PR 活动 已接入评论、评审和提交的按需分页读取。已用隔离假平台和 Chromium 验证评论翻页、评审、提交与外部切分支关闭旧面板。GitHub Threads 已验证讨论与回复独立分页、去重和过期行号隐藏。Forgejo 行内讨论、写回复、产物、评论列表自动刷新和真实平台待验。

2026-12-24 A69 搜索结果排版 按当前窗口最大行号统一各文件组的行号列宽，窄栏将文件名和目录分行显示，保留完整路径的无障碍标签。粘性组头已测，已接入逐行语法着色。

2026-12-24 A69 文件内容搜索 在正则编译失败时按原文搜索，返回可选 regexFallbackError，Files 显示降级提示并保留可点击结果。路径和读取错误仍按原流程处理。

2026-12-24 A63 新建工作树 支持从 HEAD、本地分支或远程跟踪分支起步。项目级引用查询不依赖已有线程。可另填新分支名，留空自动命名。多仓使用同一新分支名，目录仍由服务端分配，PR 准备及跨检出切换待做。

2026-12-24 A66 分组审阅 已在隔离 Chromium 验证。提交和分支对比先读取文件清单，后续固定提交和合并基点，按需请求每组最多 32 个文件。未装入本组的文件仍可翻页或单独读取。提交和分支对比仅复用清单与补丁指纹一致的完整文件。选中文件可按固定版本展开未修改行，每侧上限 1 MiB，内容与补丁不符时保留原差异。工作区、已暂存和未暂存的展开分别读取 HEAD 与磁盘、HEAD 与索引、索引与磁盘。文件变化导致补丁错位时拒绝展开。工作区 Review all 的未跟踪文件增量补齐已在隔离 Chromium 验证。

2026-12-24 A62 分支归属 已验证仓库根、远程配置、默认分支和关联工作树标记，含 detached HEAD 的操作占用。分支使用 upstreamRef，切换到已占用分支时提示路径。同一环境和项目仅一个未归档线程匹配该路径时可显式打开，跳转前复核目标 HEAD。重新绑定当前线程仍依赖 A63。

2026-12-24 A73 只读观察 已验证 terminal:read、权限收窄、真实 PTY 续传及隔离 Chromium 第三客户端。清屏会切换历史代次，并撤下观察端尚未插入草稿的旧快照。已退出的终端可按需重启，旧代次操作失效。服务端重启后缺失的会话提示重新创建，完整屏幕与跨服务重启历史未恢复。

2026-12-24 A18 会话权限 随配对和连接票据返回。客户端按环境在内存中维护授权，服务端逐次验证。运行模式上限与管理权限分别判断。

2026-12-24 A24 在当前 schema.sql 增加 delegated_completion_delivery，任务删除时级联清理。启动时建表，doctor 检查表是否存在。适配器接受结果后，任务投递事件与出箱成功同事务提交。

2026-12-28 #125 在当前 schema.sql 增加 delegated_task_acceptance（`acceptance_json`、`review_target_json`），任务删除时级联清理，与 delegated_completion_delivery 并列，两者互不改写。核对证据需要 Git，因此 `CheckpointEngine` 增加 `inspect_evidence`，由 `cgear-workspace::inspect_checkpoint_evidence` 读检查点快照（嵌套仓库读各自的检查点），不读实时工作区。

2026-12-27 #127 侧栏普通会话行活动摘要不新增数据库列：`ThreadShell` 携带可选 `activeActivity`（`ThreadActivityKind` 枚举，含 `terminal`/`python`/`cargo`/`git`/`node`/`read`/`edit`/`search`/`web`/`mcp`/`thinking`/`tool`，不含原始命令、参数或路径），由 `cgear-core/src/activity.rs` 的轻量静态引号感知分类器从 `turn_items` 的活跃 `tool_call`（解包最多 3 层 `bash`/`sh`/`zsh -c/-lc` 与长复合命令，忽略准备步骤，优先首个可识别主工具链，映射 `fileChange` -> `edit`）或无活跃工具时的流式 `reasoning` 即时推导，仅针对 `status == running` 的会话在 `ProjectionStore` 水合，并随 `ShellStreamMessage::ThreadUpserted` / `Snapshot` 推送给所有客户端。`ToolCallUpdated`/`ToolCallCompleted` 仅在活动类型实际变化时额外发出 `ThreadUpdated`；非 `running` 状态在投影与 `shell_message_from_event` 中一律归一化为 `None`。

2026-12-27 #121 在当前 schema.sql 增加 delegated_result_reports（主键 task_id + child_run_id，任务删除时级联清理），记录应汇报该结果的父线程运行，仅在其成功结束后写入 reported_at。新表启动时自动创建；本变更前中断的汇总没有记录，不回填。

2026-12-23 命令输出走 subscribeCommandOutput / unsubscribeCommandOutput，按 threadId 与 itemId 隔离。commandOutput 携带 seq、kind、text、truncated、running。使用 64 KiB 尾部，截断与结束时整段替换。NSH 仅在展开时订阅。计划保存的首次文件写入使用 createOnly，目标已存在时返回冲突。确认覆盖改用 ifRevisions，仅传已预览版本。

2026-12-23 A54 回退通过 provider_turn_bindings 记录派发顺序、会话和原生回合，checkpoint_recovery 记录原生调用及文件恢复之间的进度。两张表由当前 schema.sql 创建。doctor 检查两表。共享适配器接口只在 Rust 内部使用。

2026-12-23 草稿由 JSON 数组编码环境与线程 ID。输入法组合期间保留编辑态，结束后才保存。切换上下文时重建输入控件，工作区清除待引用片段。

### 可选 LayerFS 工作区后端（#432，定位 B）

2027-01-01 对接 `origin/main` `5abe058a`（Phase 1–3B 后端 + PR #449 + Phase 4A UI/文档）。**职责边界**：Git 仍为持久交付与 PR 权威；`cgear-server` 负责线程、权限与编排；`WorkspaceBackendRouter`（`crates/cgear-workspace/src/router.rs`）默认注册 `GitWorktreeBackend`，并按 `probe_layerfs_capability`（探测要求 `>= 2.0.2`，与 PR #449 `MIN_LAYERFS_VERSION = (2, 0, 2)` 一致；卸载调用不带 `--discard`/`--force` 的 `workspace unmount`）在宿主机就绪时可选注册 `LayerfsBackend`（`crates/cgear-workspace/src/layerfs.rs`）。挂载失败或后端未注册时一律 fail-closed（返回 `workspace_mount_unavailable` / `workspace_mount_broken` / `workspace_capacity_exceeded` / `workspace_backend_unavailable`），绝不静默回退到宿主机检出。

- **递归分支与来源追踪**：项目基线（clean `main`，保留 `target/`/`node_modules/` 等忽略缓存）→ Topic/Lead 分支 → Worker/子代理分支在 `--at <parent_layerfs_commit>` 处递归 fork。每次 LayerFS CLI 调用都传入 `--caller <actor>`（`topic:<tid>:lead:<thid>` / `worker` / `thread` / `system:cgear`），仅用于审计与 `file history --traversal provenance`，绝不用于鉴权。
- **冲突与 `.git/` 红线**：`/.lww` 规则严格限定为忽略与构建产物（`%include .gitignore`、`/.git/index`），绝不覆盖源码；绝不在包含 `.git/` 的分支间执行 `layerfs branch merge`，所有代码导出与合并均走 Git 原生链路（`POST /api/threads/{id}/workspace/export-git-branch` 通过 `git fetch` 导出到宿主仓库分支）。
- **回合衔接（#490）**。上个回合提交期间，`ensure_ready` 对 `state=busy` 每 250 ms 重查一次状态，默认总预算 30 s。`ready` 后仍核对挂载路径、项目、分支和工作区身份。超时、损坏、卸载和未知状态均阻止启动。显式 Remount 遇到忙碌工作区也会拒绝操作。
- **Cargo 缓存（#490）**。LayerFS 2.0.2 的 `project init`、`workspace mount` 和 `workspace commit` 均无排除参数。`.lww` 指定冲突处理，忽略文件仍会进入快照。`EffectWorker` 在 LayerFS 工作区就绪后为 Provider 设置 `CARGO_BUILD_TARGET_DIR`，按挂载路径散列隔离。完全访问模式使用 `<data_dir>/layerfs-mounts/.cargo-targets/<hash>`，其余模式使用系统临时目录下的 `cgear-cargo-<hash>`。已有宿主机 `CARGO_BUILD_TARGET_DIR` 会被保留，显式 `CARGO_TARGET_DIR` 或 Cargo 的 `--target-dir` 优先。此设置仅影响 Provider 进程。独立终端、其他构建工具及导入前的缓存需单独管理，历史快照和已有 Store 占用不会自动清理。
- **一致性与运维状态**：单机 SQLite Store（`<data_dir>/layerfs`，`StoreKind::Sqlite`，预留 `StoreKind::Postgres`；SQLite `synchronous=NORMAL` 无掉电保证，回合边界成对提交，卸载前 drain 写入）。区分 `60s` 空闲守护进程退出（正常）、`workspace_capacity_exceeded` 与 `workspace_mount_broken`，并提供 `POST /api/threads/{id}/workspace/remount`、`POST /api/projects/{id}/layerfs/refresh-base`（非破坏性刷新基线快照，不改写活跃线程分支）以及 `GET /api/workspace/backends` / `GET /api/threads/{id}/workspace/provenance`。
- **客户端控制面（Phase 4A）**：`src/runtime/rpcClient.ts` 与 `src/runtime/registry.ts` 接入上述 HTTP 接口；`Settings → General` 内置 `LayerfsSettingsSection`（状态探测、默认后端切换、`layerfsBin`/`layerfsRoot` 配置并提示重启 `cgear` 生效、按项目 Refresh Base）；`BranchToolbar`、`ThreadDetailsPanel` 与 `Timeline` 展示 `LayerFS` 徽章、分支/父分支/短提交摘要、一键 Remount、Export Git Branch 与无宿主机回退的挂载错误恢复横幅。
- **Timeline 按回合时间旅行分叉（`layerfs_commit_id`）**：`CheckpointRecord` 向客户端透出 `layerfsCommitId`；`Orchestrator` 在 `ThreadFork`（`side_chat: false`）未显式覆盖后端时自动继承源线程的 `Layerfs` 隔离后端，若指定 `up_to_run_id` 且该回合存在 `checkpoints.layerfs_commit_id`，则精确传给 `prepare_child_from_parent_for` 的 `--at <commit>`（否则回退至父线程 `last_commit_id`/`base_layerfs_commit`），同时截断新线程历史至该回合并保持源线程不受影响。Timeline 在已绑定 LayerFS 快照的完成回合按钮上提示 `Fork from this turn (LayerFS snapshot <short>)` 并显示短提交徽章。
- **Side-Chat 可选 COW 沙箱模式（#470）**：默认 `ThreadFork { side_chat: true }`（省略 `workspace_mode` 或为 `Shared`）继续共享父线程工作区；显式传入 `workspace_mode: Worktree` 与 `workspace_backend: Layerfs` 时，为 Side-Chat 准备独立 `workspace_handle` 的 LayerFS 隔离工作区（父线程为 LayerFS 时通过 `resolve_layerfs_parent_fork` 从父提交分支，否则预热项目并从项目基线分支）。归档保留沙箱工作区以便恢复；删除 Side-Chat 时仅在没有其他线程引用且不与父线程共享 `root_path`/`workspace_handle` 时调用 `remove_worktree` 清理。`RightPanel` 在 `getWorkspaceBackends().layerfs.available` 且线程所属项目存在时提供 `New side chat (Sandbox · LayerFS)` 入口；`SideThreadPane` 通过比对父子 `workspaceHandle` 识别独立沙箱，显示 `Sandbox · LayerFS` 徽章并复用 `LayerfsWorkspaceActions` 提供一键 `Remount` / `Export Git Branch`。
- **Orchestrator v2 Phase A — `orchestratorMode` 能力门控与 `fromSnapshot` 快照接力（#478，Part of #472）**：保持单一 `Orchestrator` 内核，通过每环境显式开关 `ServerSettings.orchestrator_mode`（`OrchestratorMode::{V1, V2}`，默认 `v1`）做能力门控：`v1 + Git Worktree` / `v1 + LayerFS` 保持不变，`v2 + LayerFS` 解锁 `delegate_task.fromSnapshot`（动态 MCP schema 仅在 `v2` 暴露）与快照接力，`v2 + Git Worktree` 一律拒绝（`PUT /api/settings` 在 LayerFS 不可用或未注册时返回 `400`，运行时 fail-closed 且绝不降级到 Git worktree）。`task_status` 对 LayerFS Worker 返回 `workspaceSnapshot: { layerfsCommitId, workspaceHandle, branch }`，完成唤醒文本内联 `layerfsCommitId`。`fromSnapshot` 校验同项目与同 Topic/lineage 作用域，并按 `checkpointId` / 已记录 `layerfsCommitId` / 最新提交解析 `--at <commit>` 直接通过 `prepare_child_from_parent_for` 挂载新 Worker。`LayerfsSettingsSection` 提供按环境 `Orchestrator mode` 开关（LayerFS 不可用或 All Machines 视图下禁用 `v2`），经 `enqueueSingleEnvironmentSettingsSave` 保存且不覆盖 `providers`。

### 通用 ACP + `_meta.lody` 扩展适配器（#453）

2027-01-01 新增 `crates/cgear-provider-acp`（实现 `ProviderAdapter`，驱动标识 `ProviderDriverKind::Acp` / `"acp"`），用于以统一适配器承接多 Harness 生态的标准 ACP v1 agent。**现有四个原生适配器（`Pi`、`Codex`、`Antigravity`、`ClaudeAgent`）继续作为一等实现保留，行为不变且不强制迁移。**

- **共享 JSON-RPC stdio 传输（`crates/cgear-acp-rpc`，#465）**：`cgear-provider-acp` 与 `cgear-provider-antigravity` 共用 `crates/cgear-acp-rpc`（`AcpRpcConnection`、`AcpRpcError`、`AcpRpcSpawnOptions`、`AcpIncomingEvent`、`JsonlFramer`、`MAX_ACP_RECORD_BYTES`），统一提供严格 LF-delimited JSONL 帧解析、进程组回收、直接 `rx.await`（避免 EOF 竞态）与超长记录（>16 MiB）立即失败传输；Antigravity 特有的进程启动与 Linux CA 证书探测留在 `crates/cgear-provider-antigravity/src/spawn.rs`。

- **标准 ACP v1 基线与严格能力协商**：`initialize` 握手后按 `agentCapabilities` 生成 `ProviderCapabilities` 并标记 `source: "negotiated"`。未携带 `_meta.lody` 的标准 ACP agent 可正常完成 `session/new` / `session/load`、`session/prompt`、`session/update`（文本、思考、工具调用、计划、`usage_update` 且保留 #241 `context_tokens` 独立口径）、`session/request_permission` 与 `session/cancel`。
- **`_meta.lody` v1 扩展（严格精确整数 `version === 1`）**：仅当 `agentCapabilities._meta.lody` 逐项声明精确整数 `version: 1` 时才点亮对应能力位（`steering`、`usage`、`rateLimits`、`compaction`、`sessionActivity`、`subagentEvents`、`forkAtTurn`）；缺失、非整数或未知版本一律按不支持处理。已声明的扩展事件分别映射至 `SessionActivityChanged`（进程退出/关闭时重置为 `Idle` 与 `0` 后台任务）、`UsageUpdated`（含 `modelUsage`/`delta`/`scopeId`）、`RateLimitsUpdated`（缓存供 `query_rate_limits()` 返回）、`SubagentEvent`、`_meta.lody.activity` 完成态 `ContextCompacted`、`steering`（支持 `_lody/session/steer` 与 `_meta.lody.steer` 两种 `transport`，未声明时返回 `Unsupported` 回退排队）及 `session/fork` 原生 `native_fork_at_turn`。
- **多实例配置与工作区边界**：通过统一映射 `ServerSettings.providers: BTreeMap<String, ProviderSettingsEntry>`（按 `instanceId` 键控，内置 `pi`/`codex`/`antigravity`/`claude` 与自定义 ACP 实例共用统一结构，支持 `driver`、`enabled`、`displayName`、`command`、`args`、只写脱敏 `env`、`defaultModel` 与 `options.geminiDir`）、`ProviderLaunchSpec` 与可选 CLI `--acp-agent` 注册多个独立实例，统一走 `ConfiguredProviderRebuilder` 刷新/重建路径；持久化覆盖参数与自定义 ACP agent 的启动加载及管理员显式刷新均要求同时启用 `--allow-provider-path-refresh` 且宿主权限上限为 `full-access`。`cwd` 始终使用会话传入的工作区路径，可选 `_meta.lody.worktreeProject.originProjectPath` 仅作为元数据传递，不改变 #432 的后端归属与 fail-closed 规则。
- **统一可展开 Provider 卡片 Settings UI 与 `cgear doctor` 诊断（#468）**：Settings → Providers（`src/ui/settings/ProvidersSection.tsx`、`src/ui/settings/ProviderCard.tsx`、`src/ui/settings/providerSettingsHelpers.ts`）将内置与自定义 ACP provider 收口为单一可展开卡片列表及 `+ Add Provider` 入口（仅单机作用域可写，"All Machines" 下展示提示并禁用）。每个卡片支持启停开关（含内置 provider）、命令/参数覆盖、只写 `env` 密钥语义（默认 `Keep existing` 省略 `env` 以保留服务端密钥，显式选择 `Replace` 或 `Clear` 发送对象/`{}`）、默认模型、仅 Antigravity 展示的 `Gemini dir` 以及自定义实例删除，经 `enqueueSingleEnvironmentSettingsSave` 串行保存。`cgear doctor`（`crates/cgear-server/src/cli/doctor.rs`）从 `ServerSettings.providers` 读取并跳过已禁用实例的缺失告警，同时严格脱敏全部 `env` 键值。

2026-12-23 模型目录按环境和实例隔离。全量刷新和单实例更新按请求顺序合并，重连复用同一路径。空模型列表清除对应缓存，输入框不借用其他实例的同名模型参数。

2026-12-22 · [上游 64c0efd6](https://github.com/pingdotgg/t3code/tree/64c0efd6cbbda6866586c0c70b358f1208014f77) · [模块及接口索引](inventory.md) · [功能差距和验收](coverage.md) · [Agent 编排与 MCP](orchestration.md)

2026-12-23 [恢复与投递](orchestration.md)按普通运行、显式 Goal 和委派分别处理。恢复原生会话还要求目标适配器声明支持重启续接。

**执行归属。** NSH 入口 只挂载服务端工作台。回环和异机共用 cgear-server，Agent 工具与用户操作共用 Rust 线程命令、权限和回执。

本次以源码目录与声明全量清点、关键路径抽读、用户指南交叉核对。7 个应用、35 个包目录、46 个服务端一级目录、283 个 Rpc.make 和 104 个 Tool.make 是静态基线。没有把每个声明算成独立功能，也没有运行上游的全部客户端。下文区分上游行为、当前实现与建议。以下 S 代表 apps/server/src，O 代表 S/orchestration-v2，C 代表 packages/client-runtime/src。文件均可沿索引定位。

## 一、谁拥有状态

```mermaid
flowchart TB
  desktop[Electron 主进程和系统能力] --- web[Web 与桌面渲染层]
  web --> runtime[client-runtime 每环境连接与读模型]
  mobile[移动端共享逻辑及平台适配] --> runtime
  runtime --> api[目标环境 HTTP 和 WS RPC]
  cli[CLI] --> server[服务端业务服务]
  api --> server
  agent[受管 Agent] --> mcp[MCP 会话和工具授权]
  mcp --> server
  server --> engine[线程命令决策]
  engine --> tx[事务写事件 投影 回执 待执行操作]
  tx --> stream[工作台摘要与线程详情]
  stream --> runtime
  tx --> worker[按顺序执行副作用]
  worker --> provider[Provider 实例与会话]
  provider --> ingest[适配器事件归一化]
  ingest --> engine
  server --> host[工作区 Git PTY 文件和预览]
  server --> peer[其他环境的受限调用]
```

这是责任图。文件浏览、终端字节流等有各自的服务和流，不能把每个按键都写进线程事件。参见[架构](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/internals/01_architecture.md)、[连接运行时](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/internals/09_connection-runtime.md)、[客户端一致性](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/internals/18_client-parity.md)。

| 层 | 上游边界 | 移植决定 |
|---|---|---|
| 分发 | apps/server 提供 CLI、服务与网络入口。desktop 管窗口、IPC、系统集成和本机服务生命周期。web 管工作台。mobile 与 mobile-nitro 是不同移动实现。docs、marketing 支撑分发 | Rust 可单独启动，NSH 只管理自己启动的本机实例。关闭窗口不会关闭远端。移动端保留同一业务契约。上游要求多端同步交付，mmq 的 Linux 优先是本项目的阶段安排 |
| 客户端 | contracts 定义传输结构，shared 放通用逻辑，client-runtime 管连接、鉴权、操作、状态合并。桌面和移动外观可不同 | 先抽出 TS 环境客户端和状态合并器。Rust 定义当前传输结构。布局、焦点、未发送草稿归客户端，项目策略和运行记录归主机 |
| 运行时 | S/provider/Drivers 探测安装、账户、模型，O/Adapters 和 provider-* 处理运行。effect-acp、effect-codex-app-server 处理协议。Codex、Claude、Antigravity 有应用内部实现 | 实例 ID 区分同类型的多个配置。Pi 与 Codex 在同一能力和生命周期测试中验收，随后 Claude、ACP、OpenCode 等。不能从 packages 列表推断全部驱动 |
| 外部系统 | source-control-* 对接多种代码托管服务，issue-tracker-* 对接 Jira、Linear，secret-provider-* 对接凭据系统。ssh、tailscale 解决可达性 | 本地 Git、托管平台、Issue 各有独立接口。优先直连 IP，其他路由可替换，身份随环境保持 |
| 平台与工程 | terminal-ghostty、audio-cpp、native 承担终端、音频、截屏和监控。infra 下有 relay、state-key、task-cache。另有 evals、scripts、packaging、oxlint-plugin-t3code、skills | 保留平台能力与验收用例，构建链按 Rust 和 NSH 重建。libghostty 先验证终端解析与渲染边界。官方云端、商业站点与构建缓存无需复刻 |

## 二、服务端全部一级目录按职责归组

| 责任 | S 下目录 | 还要看的入口 |
|---|---|---|
| 启动、运行环境与路由 | cli, background, process, environment, auth, policy, guest, peer, cloud, relay, desktopUpdate | server.ts、ws.ts、HTTP 路由。访问授权与进程所有权独立 |
| 执行、状态与自动化 | orchestration-v2, persistence, provider, checkpointing, scheduling, scheduledTasks, workflows, milestones, textGeneration | O/Orchestrator、EventSink、EffectWorker。定时触发与任务执行分离 |
| 工作目录与评审 | project, workspace, git, vcs, sourceControl, pullRequest, review, issue, triage | 工作区绑定、Git 操作、平台 API 和评审上下文分层 |
| 工具与交互 | mcp, mcpApps, secrets, assets, htmlRender, preview, device, speech, terminal | attachmentStore、工具会话、预览代理和 PTY 生命周期 |
| 运行质量 | diagnostics, feedback, observability, resourceTelemetry, telemetry, usage, utils, testUtils | 区分用量、主机资源、产品分析和测试支撑 |

## 三、沿一次操作追到结束

1. **打开环境。** 地址只决定路线，环境 ID 决定身份。C/connection 管重试与凭据，环境分别订阅 O/ShellStream 的列表摘要和 O/ThreadStream 的当前详情。切换线程只切换订阅。连上 socket 后还要核对序号，缺口超出回放窗口则重取快照。离线环境不能拖住其他环境。[远端模型](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/internals/05_remote.md)
2. **发送。** 输入区收集项目、工作区、模型实例、模式、附件和草稿。经 contracts/rpc 的 orchestration.dispatchCommand 到 S/ws.ts 和 O/Orchestrator。O/ThreadMessageIntake、CommandPolicy 负责输入和条件检查。客户端按请求 ID 对账后清理对应草稿。附件先上传再引用，重试不能重复消耗附件。
3. **提交与运行。** [EventSink](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/server/src/orchestration-v2/EventSink.ts) 一次事务写入事件、读模型、命令回执及待执行操作，提交后发布。[EffectWorker](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/server/src/orchestration-v2/EffectWorker.ts) 按执行顺序消费，ProviderTurnStartService、ProviderSessionManager 调用适配器。ProviderEventIngestor 将流式文本、动作、问题和结束信号送回业务层。回执只证明命令被处理。事件回放有界，当前状态需要持久投影。不同类别的副作用分开执行，同一线程内仍要保持顺序。
4. **运行中交互。** ProviderTurnControlService 区分引导、停止和后续排队。问题需要用户回答，审批需要针对具体动作授权，二者都要关联原运行。切换设备后同一决定只能生效一次。权限以线程为单位，主机策略、父任务和连接限制共同收窄。上游[默认 Full access](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/user/permission-modes.md)，mmq 当前默认 Supervised，建议保留并明确显示。批准启动一次 CLI 尚不能证明命令和改文件都受控。
5. **收尾与回退。** Provider 结束后，RunFinalizationService、CheckpointCaptureService、ThreadSettlementService 还要处理检查点、关联评审和未结束的工作。逐轮差异依赖隐藏 Git 引用。恢复先做安全预检，协调 provider 历史与文件回退。上游此时允许界面显示运行已完成，并单独显示检查点待处理，命令端继续阻止依赖检查点的回退或后续操作。进程丢失时保留记录，未知结果不自动重跑。
6. **开发与评审。** 从项目选择仓库、分支、已有或新工作树，workspace/TaskFolders 处理多仓和布局。VCS 状态订阅带动变更列表，review 与 pullRequest 关联行评论、检查和跟进。输入区引用的行必须指向原仓库及版本。终端从同一工作区创建，独立 attach 与恢复，窗口和 PTY 生命周期分开。[多仓](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/user/multi-repo-projects.md) · [源码管理](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/user/source-control.md) · [终端](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/user/terminal.md)
7. **代理编排。** 受管 Agent 调用工具进入带身份的 MCP 会话，复用线程服务。委派会产生可观察的子线程，审批可回到父线程。父回复、子工作结束、结果送达是三个不同事件。具体工具、会话与测试见[编排审查](orchestration.md)。
8. **换设备、换模型与迁移文件。** 同一环境换客户端只需重新订阅。跨环境代理操作经 PeerLinks，PeerThreadRelay 复用只读线程流。换模型或无法续接时，[ContextHandoffService](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/server/src/orchestration-v2/ContextHandoffService.ts) 按预算带入历史，保留新请求，遗漏消息可以回读。移动工作树另有 threads.moveWorkspace。跨主机 threadHandoff 还有 options/start/adopt/cancel 和独立导入过程，需单独验收。
9. **跨机搬迁代码。** [HandoffGit](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/server/src/peer/handoff/HandoffGit.ts) 能将未推送提交和工作目录快照打包，限制为 50 MiB，检查基线、分支占用与分叉，失败清理新建检出。另有 HandoffScratch 和 HandoffImport。当前 mmq 交接 只搬会话文本并核对两端检出。目标机可能看见讨论却没有讨论中的修改。建议明确分成「仅交接对话」与「携带工作区」，后者需预览遗漏项、校验再接管，不能静默降级。

10. **Agent 请求交接与用户接管。** [ThreadHandoff](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/server/src/peer/handoff/ThreadHandoff.ts)中，Agent 可提议目标，用户选择机器并确认。运行中接受时等待本轮结束，中途再发消息会取消等待。目标端 adopt 用于当地用户接管受来源限制的线程。mmq 目前直接阻止运行中交接，应保留该限制直到能可靠处理延迟和取消。
11. **自动化。** [工作流](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/docs/user/workflows.md)把定义版本、运行实例、触发、信号、提问、共享存储和并发配额分开。应测试重复触发只启动一次，信号先到也能唤醒后续等待，子任务仍活动时父工作流不提前结算。这部分独立于未来的 Pi Durable Bot。

## 四、NSH 界面应该复用哪些逻辑

上游的 [Nitro 移植试验](https://github.com/pingdotgg/t3code/blob/64c0efd6cbbda6866586c0c70b358f1208014f77/apps/mobile-nitro/README.md)已经给出了跨渲染框架的参考。它复用 client-runtime，把平台、连接和云接入留给宿主。mmq 可沿用这个模块边界，同时让 NSH 客户端使用自己的 Rust 服务协议。

| 用户操作 | apps/web/src 中的实现线索 | NSH 的状态边界与失败测试 |
|---|---|---|
| 新开、恢复、切换 | routes 下的 draft、environmentId + threadId、viaEnvironmentId + linkedEnvironmentId + linkedThreadId 三类路由，Sidebar、ThreadRouteView | 草稿与服务端线程使用不同标识。以环境和线程组成选择键，转发路由额外保存入口。两个环境故意使用相同 threadId 验证缓存隔离 |
| 写消息、回答、看输出 | ChatView、chat/ChatCanvas、ChatComposer、ComposerAttachmentStrip、ChildThreadApprovals、CommandOutputPanel | 输入区、时间线、审批卡独立订阅。后台子线程提问时保留当前草稿和滚动位置。切换窗口后答案仍指向原问题 |
| 查代码与运行 | RightPanelTabs、DiffPanel、PersistentThreadTerminals、chat/ChatTerminalDrawers | 面板可收起，文件缓冲、检出绑定与终端进程各有生命周期。文件外部变化时保留两版，确认后再覆盖 |
| 找回工作 | CommandPaletteThreadActions、ThreadPopoutHost、ThreadNotificationCoordinator、settings 路由 | 命令面板、快捷键和菜单共用动作。通知准确跳转到环境和运行，两个窗口不得重复显示或重复审批 |

建议拆分顺序为环境连接与缓存、线程选择与草稿、时间线与审批、工具面板、系统窗口。先用同一份服务端快照验证本地和异机界面，再接入执行主机上的工具服务。只在一个入口通过的组件留在原型状态。

## 五、执行顺序与审查门槛

- **A 统一写入路径。** 为环境、项目、工作区、线程、运行、条目、操作建立稳定 ID。Rust 事务记录待执行操作，恢复区分未启动、已确认与结果未知。先让同一 NSH 页面通过回环与远端发送并订阅。两端同时审批、断线及提交后崩溃均只产生一次可确认执行。
- **B 打通首条工作流。** Pi、Codex 分别完成发送、工具审批、引导或排队、停止、恢复。同期接入 MCP 最小委派，父子任务可从第二台设备观察和处理。工作区绑定与检查点基础随首条流程落地，避免事后猜测消息或文件归属。
- **C 并行完成开发与多机。** 一条线完成多仓、文件、PTY、diff、Git、PR、检查点恢复。另一条线完成设备撤销、执行权交接、工作区搬迁与冲突恢复。两条线共用工作区标识和变更快照。验收为 A 机派发隔离任务，B 机审批、看 diff、接手未推送工作并继续，原检出保持不变。
- **D 扩展与平台。** 完成其余 provider、工作流、自动化、预览与工具生态，补齐移动、系统集成和发布。C 前就应保留窄屏、键盘和重连测试。Pi Durable 留给未来 Bot，Pi Roam 待评估。LayerFS 作为可选工作区实现，先用同一套 Git Worktree 用例验证。

派工时明确业务入口和状态所有者，依据改动范围做针对性验证。后续升级上游时先更新脚本版本、重生成索引、比较契约与指南，再决定行为变化。

## 复核方法

在仓库根目录运行以下命令，将 T3 指向上面固定版本的干净源码目录。脚本只读上游，不执行上游代码。检查覆盖索引逐字一致、服务端一级目录归组唯一以及源码与仓库内相对文件路径。它无法判断工具是否在当前会话可用，也不能验证真实多机行为。

```sh
node scripts/inventory-t3.mjs "$T3" --check
```

## 会话恢复与排队选择（2026-12-23 设计复核）

对照 T3 Code `739704f1`，本地基线 `7925b64`。以下为 A50 与 A45 的集成约束和验收条件，尚未整体验收。

### A50 会话身份

- **兼容性**。上游 `apps/server/src/provider/Drivers/CodexDriver.ts` 的 continuation key 描述哪些实例可共享上下文。C-Gear 的 [会话判定](../../crates/cgear-core/src/effect_worker.rs)目前按 driver 和实例 ID 隔离。共享 home 的跨实例恢复须先由适配器提供兼容性元数据。
- **恢复句柄**。[会话投影](../../crates/cgear-core/src/projection.rs)记录适配器打开会话时返回的 `provider_sessions.native_thread_id`。重建时检查最近会话的兼容性，禁止跨越中间一次不兼容切换回取旧句柄。Pi 使用 session 文件或 ID，Codex 使用线程 ID，Antigravity 使用 ACP 会话 ID。单轮事件的 `native_turn_id` 只能标识该轮。
- **验收**。从正常发消息开始，让模拟适配器返回不同的会话和轮次 ID。清空运行时会话后再次发送，检查适配器实际收到的恢复参数。覆盖同实例重开、切换实例、已停止会话及模型选项变化。另测真实 CLI 恢复与句柄失效的行为。

### A45 排队与转引导

活动轮引导只接受文本。若队列项有附件，服务端在取消之前拒绝转引导并保留原队列项。更新 `queue_history_and_compaction`（原 `phase2_resilience`），验证显式移除附件后才可转引导。客户端也阻止带附件直接引导并提示改用队列。`runs.follows_thread_selection`、`RunRecord.followsThreadSelection` 和 `RunEditQueued.modelSelection` 已接入共享契约、SQLite 投影与客户端分派；NSH 队列编辑器的模型选择 UI 仍待补齐。

上游 `apps/server/src/orchestration-v2/Orchestrator.ts` 的 `queuedRunModelSelection`、`followsThreadSelection` 和 `dispatchSteerIntoRun` 决定交付时用哪个模型。[本地命令处理](../../crates/cgear-core/src/orchestrator.rs)的正常出队走 StartTurn，转引导走 SteerTurn。当前引导效果只传文本与目标标识，[客户端编辑命令](../../src/runtime/registry.ts)支持文本、附件和可选 `modelSelection`。

| 操作 | 后续实现与验收条件 |
|---|---|
| 入队后切换线程模型 | 消息显式指定的选择保持固定，未指定的普通排队消息在启动时读取线程选择。重启后保持同样行为 |
| 编辑排队消息 | 单改文字保留选择方式，显式改模型后固定该项。编辑时不修改正在运行的会话 |
| 转引导 | 先解析排队项的有效选择，再走与正常启动一致的切换决策。不能应用时保留队列并返回原因，避免静默使用旧模型 |
| 并发结算 | 目标轮已结束时重新确认交付路径，验证消息和附件只交付一次，命令重试不重复执行 |

共享契约需同步核对 Rust 命令与事件、SQLite 投影、[TypeScript 镜像](../../src/contracts.ts)、客户端分派和 NSH 队列编辑器。测试须从命令入口走到模拟适配器，分别记录实际 provider、模型、选项和交付次数。


## 远端订阅与运行恢复（2026-12-23）

- 远端线程按中继环境、链接和线程 ID 隔离。服务端封装远端错误，客户端只向直连执行主机提交审批。详见 A21。
- 压缩后等待实际交付成功的 StartTurn 消费摘要。会话打开期间取消会保留摘要，下一次交付仍可使用。详见 A49。
- 额度恢复定时器由当前进程持有。唤醒后按失败运行生成确定性命令 ID，在同一个 SQLite 事务中检查资格并派发，避免已取消的消息再次启动。详见 A51。

2026-12-24 A75 窄栏多选 已在 390px Chromium 触摸模拟下验证长按、点选、成组关闭与重开。实际触屏拖动和读屏待验。
