# A73 终端断线与历史恢复

2026-12-24 对照 T3 Code `739704f19f2800bba80974f4b0fb28f8ecee43d6` 的 `packages/contracts/src/terminal.ts` 260–285、352–380 和 `packages/client-runtime/src/state/terminal.ts` 116–125、235、275。

- C-Gear 每次创建 PTY 都产生独立 terminalId，以该 ID 表示 sessionGeneration。sequence 为已解码输出的 UTF-8 累计字节数。terminalAttach 的 afterSequence 必须与同一代次匹配，落在保留区间和字符边界内。快照和订阅在同一锁内取得。
- 有效游标只接收增量。过期、超前或错误代次返回 replace 快照，包括空快照。滞后广播重新订阅补漏。已退出进程回送最终退出状态。断线恢复不主动启动进程。
- 服务端和 NSH 按 256 KiB 截取历史，支持更小的 maxHistoryBytes。分次读取的未完成 UTF-8 字符等下一块，客户端忽略重复增量，缺口触发重新订阅。操作权限要求不变。
- `cargo test --offline -p cgear-workspace --lib --test workspace_integration -- --test-threads=1` 24 项通过。`cargo test --offline -p cgear-server --test peer_handoff_integration -- --test-threads=1` 2 项通过，追加真实 shell 断线、游标补漏、错误代次和已退出重连断言后 phase2_workspace 再次通过。`nsh check && nsh test` 437 项通过。
- 未覆盖控制序列跨历史截断的解析器状态、独立观察权限、进程跨服务重启持久化和多设备 UI。断线期间输出超出预算时丢弃旧前缀。
