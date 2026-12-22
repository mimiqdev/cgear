<img src="assets/icon.svg" width="64" height="64" alt="">

# mmq-studio

A Native Shell (NSH) + Rust port of [T3 Code](https://github.com/pingdotgg/t3code) (without T3 Connect), built around a headless Rust daemon (`mmq-server`) and an NSH 0.10.1 desktop client.

## Architecture (MVP)

- `crates/mmq-contracts`: Shared domain IDs, unified `RuntimeMode` permissions, orchestration commands/events/projections, `ProviderAdapter` trait, and HTTP/WS wire types.
- `crates/mmq-core`: Serialized `Orchestrator`, single-transaction `EventSink` (SQLite events + projections + idempotent `command_receipts` + `effect_outbox`), lane-separated `EffectWorker`, `ShellStream`/`ThreadStream`, `NotificationMailbox`, and startup recovery.
- `crates/mmq-provider-pi`: First-class Pi RPC adapter (LF-delimited JSONL framing, model/thinking discovery, runtime mode gating, and runtime MCP extension injection).
- `crates/mmq-server`: Headless Axum HTTP + WebSocket server (`/api/*`, `/ws`, `/api/ws`), direct-IP single-use pairing and scoped bearer sessions, embedded `/mcp` JSON-RPC 2.0 orchestrator (`orchestrator_capabilities`, `delegate_task`, `task_status`, `task_cancel`, `t3_thread_*`), and CLI (`serve`, `invite`, `status`, `revoke`).
- `src/runtime/`: NSH client runtime (`Storage`, direct-IP HTTP + native `websocket.connect`, `ConnectionSupervisor`, reactive `ShellStream`/`ThreadStream` signal stores, multi-environment `ClientRegistry`).
- `src/ui/` & `src/App.tsx`: NSH desktop workspace (`Sidebar`, `ChatHeader`, `Timeline`, `ApprovalBar`, `ChatComposer`, `PairingDialog`).

## Quick Start

### 1. Build & Run Headless `mmq-server`

```sh
cargo build --release --bin mmq-server
./target/release/mmq-server serve --host 127.0.0.1 --port 7319 --project /abs/path/to/repo
```

Use `--host <LAN_IP>` to accept connections from other machines, and `--max-permission full-access` (or `auto-accept-edits` / `auto` / `approval-required`) to set the host permission ceiling.

In another terminal, manage paired devices:

```sh
./target/release/mmq-server invite
./target/release/mmq-server status
./target/release/mmq-server revoke <SESSION_ID>
```

### 2. Run NSH Desktop Client

```sh
nsh run . --target linux
```

Click **Pair server** (or **Use loopback** for `127.0.0.1:7319`), paste the one-time invite code, and start working with Pi threads and delegations.

## Verify

```sh
cargo test --workspace -- --test-threads=1
node scripts/verify-mvp.mjs target/release/mmq-server
nsh check && nsh test && nsh build
```

## License

Available under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).
