# A73 终端断线与历史恢复

2026-12-24 对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/terminal.ts` 260–285、352–380 和 `packages/client-runtime/src/state/terminal.ts` 116–125、235、275。

- C-Gear 每次创建 PTY 都产生独立 terminalId，以该 ID 表示 sessionGeneration。sequence 为已解码输出的 UTF-8 累计字节数。terminalAttach 的 afterSequence 必须与同一代次匹配，落在保留区间和字符边界内。快照和订阅在同一锁内取得。
- 有效游标只接收增量。过期、超前或错误代次返回 replace 快照，包括空快照。滞后广播重新订阅补漏。已退出进程回送最终退出状态。断线恢复不主动启动进程。
- 服务端和 NSH 按 256 KiB 截取历史，支持更小的 maxHistoryBytes。分次读取的未完成 UTF-8 字符等下一块，客户端忽略重复增量，缺口触发重新订阅。操作权限要求不变。
- `cargo test --offline -p cgear-workspace --lib --test workspace_integration -- --test-threads=1` 24 项通过。`cargo test --offline -p cgear-server --test peer_handoff_integration -- --test-threads=1` 2 项通过，追加真实 shell 断线、游标补漏、错误代次和已退出重连断言后 phase2_workspace 再次通过。`nsh check && nsh test` 437 项通过。
- 未覆盖控制序列跨历史截断的解析器状态、独立观察权限、进程跨服务重启持久化和多设备 UI。断线期间输出超出预算时丢弃旧前缀。

## 2026-12-24 控制序列截断

对照同一上游 `packages/contracts/src/terminal.ts` 的 terminalSequenceStateAfter、skipTerminalSnapshotContinuation 与 retainedTerminalHistory。Rust 在环形缓冲区淘汰及请求更小预算时跟踪 ASCII 控制序列。仅替换快照在截断处非普通文本状态时携带 `continuation`。NSH 在重放与本地裁剪中跳过被截断的序列余部，跨帧保留状态，原始字节游标继续递增。

- `cargo test --offline -p cgear-workspace --lib pty -- --test-threads=1` 3 项、`cargo test --offline -p cgear-server --test peer_handoff_integration -- --test-threads=1` 2 项及 `nsh check && nsh test` 451 项通过。覆盖 CSI、OSC、字符串控制、替换后增量及更小历史预算。
- 尚未实现 Ghostty 的非 ASCII C1 字节重解释、CSI 内嵌控制重放和完整屏幕还原。未改变终端读写权限。

## 2026-12-24 独立观察

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 packages/contracts/src/terminal.ts、apps/server/src/auth/RpcAuthorization.ts、apps/server/src/ws.ts、apps/web/src/components/ThreadTerminalDrawer.tsx。C-Gear 保留 orchestration:operate 作为现有 PTY 操作权限。独立 terminal:read 可列出终端并通过 terminalObserve 观察既有进程。两者共用代次、字节游标、截断预算和退出帧，观察不创建进程也不改变大小。单独的 orchestration:read 不再能列出终端。

- CLI `cgear invite --read-only-with-terminals` 只发放 orchestration:read 与 terminal:read。可读取整个配对环境的线程、文件及各终端输出，不限当前线程。不能与 --max-permission 同用。终端读权限不会授予写入、调整大小、附加控制、创建与关闭。
- NSH 按票据权限重选订阅帧。失去终端读权限时清空缓存，移除快照和窗格。切为观察时保留输出，禁用操作。首次隔离 Chromium 测试发现没有 access:read 的会话自动请求 peer-links，收到 403 后丢失正常会话。现仅在持有该权限时自动加载该列表。
- 临时 SQLite、真实 shell 和 WS 验证观察者读取退出与续传、线程归属及 HTTP/WS 操作拒绝。无头测试覆盖重配降权、窗格撤权和输入隔离。隔离 release + Web 的 drive.mjs --approval 共 88 项通过，第三个浏览器客户端通过 CLI 观察邀请码配对，读到独立 PTY 输出，确认无 terminalAttach、terminalInput 或 terminalResize。
- 后续仍需清屏、按需重启和完整屏幕恢复。未将操作权限按 T3 单独拆分成 terminal:operate。

本批全工作区 Rust 测试通过 358 项，忽略 1 项真实 CLI 探针，无编译警告。NSH 类型检查通过，全量 496 项通过。重配追加阻断输入和调整尺寸断言后，rePair 专项 7 项通过。

## 2026-12-24 共享历史清屏

对照 T3 Code `739704f1` 的 `apps/server/src/terminal/Manager.ts` 4988–5039 和 `apps/web/src/components/ThreadTerminalDrawer.tsx` 1233–1236。上游应用清屏按键发送 form feed。C-Gear 的 Clear 调用独立历史操作，不注入按键。

- `POST /api/threads/{thread_id}/terminals/{terminal_id}/clear` 校验 operate 和归属。终端 ID 只用作初始代次。清除时在同一把锁内保留未完控制序列状态、换代、归零并通知所有订阅者。退出后仍可观察，旧代次游标必须接收替换快照。
- NSH 二次确认后等 WS 更新。其他设备清除也撤下未插入的 A29 快照。已插入草稿、外部副本和 shell 历史不受影响。
- 工作区单元与集成 27 项、服务端 peer_handoff_integration 2 项、NSH 全量 497 项和隔离 Chromium approval 89 项通过。首次以已退出的内容区切换窗格未可靠命中，复测用标签选择并断言请求终端 ID，观察端旧引用消失、重新读取为空、退出码保留。未验证物理触屏。

## 2026-12-24 已退出终端按需重启

对照 T3 `739704f1` 的 `apps/server/src/terminal/Manager.ts` 4267–4309 和 `apps/web/src/components/chat/useChatTerminalActions.ts` 211–297。恢复连接只观察或附加。用户明确确认后才能重新启动已退出的 shell。

- 同一线程终端的 POST `restart`、POST `clear`、DELETE 均要求查询参数 `sessionGeneration`。WS 输入和尺寸帧也要求该字段。首次启动使用终端 ID 作代次，支持项目脚本创建后立即写入。前端与服务端须同步部署。
- 启动时重新解析线程工作区，沿用 shell 与尺寸，保留窗格 ID，更换代次。并发重启只有一个请求成功，原订阅者收到新快照。断线重连重查会话列表，确认缺失后撤下失效窗格并提示重新创建。
- `cargo test --offline --workspace -- --test-threads=1` 359 项通过，真实 Codex 探针 1 项忽略，零警告。首轮只读 DELETE 测试缺代次参数，更新请求后确认仍返回 403。NSH 类型检查和全量 498 项通过，包含模拟服务重启。命令面板夹具原先会被真实后台重连覆盖，已停止模拟环境的连接管理后复测。
- 隔离 release 与 Web 打包后 Chromium approval 90 项通过，包含观察端跟随原窗格重启并收到新退出码、项目脚本正常写入。曾在 release 构建完成前启动旧服务导致重启超时，最终以配套构建重验。未做真实服务重启复原，历史仍只保留在内存，缺完整屏幕还原。

## 2026-12-24 备用屏幕与断线重连

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/terminal/Manager.ts:1442–1476`。上游区分已有进程的画面续接与重开进程的冷回放。本次仅验前者。

隔离 Web 包运行 `node .agents/skills/verify/scripts/drive.mjs --approval`。新增 `terminal-alternate` 在真实 PTY 主屏写入 `A73_main`，进入 DEC 1049 备用屏幕，在第 2 行第 3 列写入 `AB_alt` 后移动到第 5 列写入 `C`。强制关闭主客户端 WebSocket，确认新连接重新附加原终端。断线前后的 NSH 画面摘录均为 `ABCalt` 且不含主屏标记。按 Enter 结束等待并退出备用屏幕，主屏出现连续的 `A73_mainA73_back` 且不含备用屏幕标记，确认主屏恢复了原光标位置。

检查依据是模拟器文本和实际订阅帧。未比较像素、颜色和光标形状，未覆盖超过 256 KiB 的历史、进程重启、vim 或原生宿主。

## 2026-12-24 长输出只读重放

核对 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 apps/server/src/terminal/Manager.ts 1442–1468。用 --approval 向两个独立真实 PTY 各输出超过 280000 字节，末尾清屏并写入各自标记后退出。另一个只读浏览器首次观察两个窗格，收到 sequence 280503、282584 的替换帧，每帧 262144 字节，起始标记均已淘汰，末尾标记与对应终端一致。观察端摘录、清屏与重启回归通过。此用例验证同一服务进程内的有界尾部恢复。进入备用屏幕的控制序列已经淘汰时如何重建画面、服务重启后历史落盘仍待解决。

## 2026-12-24 备用屏幕入口被裁掉时的重放

对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `apps/server/src/terminal/Manager.ts` 1442–1476。上游冷启动重放会离开继承的备用屏幕。C-Gear 这里处理已有进程的重新附加，重放必须从保留窗口起点的屏幕开始。

服务端在历史淘汰、清屏和按客户端预算截取时追踪 DEC 47、1047、1049 和 RIS。terminalOutput 替换帧可携带 alternateScreen 和 privateModes，后者只保留被截断的 DEC 参数前缀，最多 64 字节。实时增量仍只传原文。客户端另在本地裁剪时推进相同状态，只有模拟器重置时才将白名单内的模式还原到重放文本前。这个控制序列不写入用户输入、历史正文、传输游标或显示偏移。

Rust PTY 测试覆盖裁剪、清屏、跨窗口参数和退出。NSH 覆盖替换帧开头的半条控制序列在增量完成、本地再次裁剪及正常增量不重复切屏。隔离 Chromium --approval 163 项通过，证据目录 `2026-12-23T23-47-02-666Z-41547b30-b325-453f-94b6-73c14d436e88`。两个真实 PTY 各自淘汰进入备用屏幕的指令，再写入备用屏幕标记、退出并写主屏标记。只读浏览器收到两个 262144 字节窗口和模式 1049，序号 280740、282821。活动窗格摘录保留主屏标记且未混入备用屏幕标记。

不重建被淘汰的主屏内容、光标位置、样式或完整 VT 状态，不保存到磁盘。超长 DEC 参数和 C1 单字节形式不在本批解析范围。
