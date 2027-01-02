# C-Gear Architecture

Current architecture of C-Gear (`cgear`): a direct-IP Rust server paired with an NSH 0.12.0 (`nsh-shadcn` 0.1.9) Web and macOS Desktop client.

## 1. System Overview & Ownership

```mermaid
flowchart TB
  ui["NSH Client UI (Web + macOS Desktop)"] --> runtime["Client Runtime (rpcClient, environmentStore, registry)"]
  runtime --> api["HTTP / WS + E2E Tunnel (cgear-server)"]
  cli["cgear CLI"] --> api
  agent["Managed Agent"] --> mcp["/mcp Orchestrator"]
  mcp --> core["Orchestrator + EventSink + ProjectionStore (cgear-core)"]
  api --> core
  core --> db[("SQLite WAL (schema.sql)")]
  core --> streams["ShellStream / ThreadStream"]
  streams --> runtime
  core --> worker["EffectWorker"]
  worker --> providers["Provider Adapters (Pi / Codex / Antigravity / Claude / ACP)"]
  api --> ws["Workspace Layer (Git Worktree / LayerFS / VCS / PTY / Jailed FS)"]
  api --> peer["PeerLinks & ThreadHandoff"]
```

- **Server owns durable state and execution**: Projects, Topics, Threads, Runs, TurnItems, DelegatedTasks, Approvals, Checkpoints, Settings, and Provider processes all live on the execution host (`cgear-server`). Closing a client window never stops running work; disconnecting never fails over to another host.
- **Client owns view state and local drafts**: Multi-environment connections, selection/navigation history, unsent composer drafts, panel layout, and theme preferences live in `src/runtime/` and `src/ui/` (persisted via NSH `Storage` through `src/ui/nshPersistence.ts`, never raw `localStorage`).
- **Unified orchestration command path**: Domain mutations across UI actions, CLI commands, MCP orchestration tools, and authorized PeerLink calls converge on `Orchestrator::dispatch` with idempotent `CommandId` receipts and uniform permission ceiling enforcement (side-service operations such as settings/scheduler writes in `SettingsStore`, file/PTY/VCS operations, and external GitHub/Forgejo API calls run through their dedicated server handlers without `command_receipts`).

## 2. Workspace Crates & Client Modules

| Crate / Directory | Responsibility |
|---|---|
| `crates/cgear-contracts` | Shared domain IDs, permission modes, `ServerSettings`, `ProviderCapabilities`, `ProviderAdapter` trait, orchestration & wire types (`src/contracts.ts` mirrors these verbatim). |
| `crates/cgear-core` | SQLite WAL persistence ([schema.sql](../../crates/cgear-core/src/persistence/schema.sql)), `Orchestrator`, `EventSink`, `EffectWorker`, `ProjectionStore`, `SettingsStore`, activity classification, Topic prompt/delegation context assembly, and restart recovery. |
| `crates/cgear-workspace` | `WorkspaceBackendRouter`, `GitWorktreeBackend`, optional `LayerfsBackend`, VCS/diff/branch engine, hidden-ref checkpoints, GitHub/Forgejo PR/Issue/CI integration, jailed FS, and Unix PTY manager. |
| `crates/cgear-acp-rpc` | Shared strict LF-delimited JSON-RPC 2.0 stdio transport (`AcpRpcConnection`, `JsonlFramer`, process-group teardown, 16 MiB record cap). |
| `crates/cgear-provider-pi` | Pi (`pi --mode rpc`) adapter with MCP extension bridge and session-ID recovery checks. |
| `crates/cgear-provider-codex` | Codex (`codex app-server`) adapter with native approval/user-input and rollback bindings. |
| `crates/cgear-provider-antigravity` | Antigravity (`agy acp`) adapter built on `cgear-acp-rpc` with Linux CA/profile handling. |
| `crates/cgear-provider-claude` | Optional Claude Code (`claude` stream-json) adapter with stdio MCP/permission control frames. |
| `crates/cgear-provider-acp` | Generic ACP v1 + `_meta.lody` v1 extension adapter built on `cgear-acp-rpc`. |
| `crates/cgear-server` | Axum HTTP/WS server, `cgear` CLI (`serve`, `invite`, `peer-pair`, `status`, `doctor`, `revoke`, `update`), E2E transport, CORS, `/mcp`, `PeerLinks`, `PreviewBrowserManager`, cron scheduler, and static Web UI hosting. |
| `src/runtime/` | Per-environment RPC client, E2E crypto, WebSocket supervisor, reactive `environmentStore`, `ClientRegistry`, and storage adapters. |
| `src/ui/` | NSH 0.12.0 + `nsh-shadcn` 0.1.9 workbench UI (`Workspace`, `Sidebar`, `Timeline`, `ChatComposer`, `RightPanel`, `ChangesTab`, `FilesTab`, `TerminalTab`, `SettingsPage`, Topic views) using Kubai icons (`src/ui/icons.tsx`) and unified `<UiButton>` (`src/ui/primitives.tsx`). |

## 3. Persistence, Command Pipeline & Streams

- **Transactional writes**: Orchestration domain commands run through `Orchestrator` → `EventSink` in a single SQLite WAL transaction (`PRAGMA foreign_keys = ON`), atomically committing domain events, materialized projections, `command_receipts`, and `effect_outbox` rows. Non-orchestration writes (such as `SettingsStore` updates or scheduled task definitions) persist directly to SQLite without `command_receipts`.
- **Ordered side effects**: `EffectWorker` drains `effect_outbox` per thread, invoking provider adapters, checkpoint capture/rollback, workspace teardown, and delegated-task wakeups. Provider events flow back through ingestion into `Orchestrator`.
- **Dual stream model**: Clients subscribe per environment to `ShellStream` (projects, topics, thread shells, `PendingAttentionItem` summaries, live `activeActivity`) and per active thread to `ThreadStream` (runs, paginated turn items, runtime requests, checkpoints, preview state). Reconnects reconcile sequence numbers and fall back to snapshot reload on gaps.
- **Restart recovery**: In-flight ordinary runs are marked interrupted (never silently replayed); eligible `/goal` loops, delegated wakeups, and persisted pending handoff exports reconcile safely using transactional receipts.

### Topic memory consolidation (#231)

`cgear-core/src/topic_dream.rs` claims a Topic through `EventSink`, captures its revision and constructs a bounded read-only snapshot. `cgear-server/src/topic_dream.rs` requests one isolated completion outside the writer transaction. The Pi adapter starts a fresh process in an empty temporary directory with tools, extensions, MCP, context files and session persistence disabled. It passes data on stdin, ignores extra launch arguments, strips inherited `CGEAR_*` variables and excludes the RPC session keys from the configured provider environment. The host resolves project remotes outside the write transaction when evaluating proposed pruning. Adapters without isolated generation reject the request.

The commit checks the claimed revision, applies memory changes as Lead-authored commands and publishes one Topic revision for the batch. Each changed entry gets a `topic_memory_history` snapshot. The same transaction records revision-specific `topic_memory_promotions`, marks exact Worker completions in `topic_dream_settlements`, and advances both the Lead run cursor and success timestamp. Late Worker completions are eligible even when their parent run precedes the cursor. The current schema is authoritative. The obsolete Topic Scratch table rebuild and its compatibility tests have been removed.

## 4. Direct-IP Auth, E2E Transport & Peer Links

- **Pairing**: `cgear invite` mints single-use pairing codes (default TTL 600s) and pairing links pinning the host's X25519 `serverPublicKey`. Sessions are scoped (`AuthScope`) and bounded by host `--max-permission`.
- **E2E tunnel**: Clients establish an X25519 + HKDF-SHA256 + AES-256-GCM encrypted tunnel (`/api/e2e` and encrypted WS frames) over plain HTTP/WS without requiring TLS or cloud relays.
- **Cross-origin Web pairing**: `POST /api/pairing/exchange` allows direct cross-origin pairing; once a session is issued (or brokered via PeerLink), its `Origin` is tracked in `trusted_web_origins` for the lifetime of that session and revoked immediately when the session expires or is revoked.
- **Host identity and routes.** Each `environmentId` owns one session, store and supervisor. `src/runtime/routes.ts` normalizes direct HTTP(S) origins. The first saved route supplies the profile's host, port and TLS settings. A profile containing only that address starts with one manual route. Discovery appends unseen origins on connection and refresh, preserving manual labels, priority and explicit removals. Server-reported loopback always refers to the server itself and is never learned. Unpinned HTTPS or loopback sessions do not learn plain HTTP alternatives.
- **Connection recovery.** The supervisor checks the environment ID, pinned key and protocol before requesting a ticket. Transport failures and identity mismatches advance through the ordered list before backoff. Session rejection and protocol mismatch retain their existing stop conditions. Registry HTTP calls use the supervisor's address. `EnvironmentStore.activeRoute` identifies only a live socket. Reordering leaves the socket open, while removing its address starts recovery. Settings exposes keyboard-accessible move buttons, and Thread details and Peer Links show the live client route. Server-to-server links keep their own address selection.
- **Endpoint discovery.** For wildcard listeners, `crates/cgear-server/src/exposure.rs` advertises usable LAN and WireGuard IPv4 addresses. It matches active shared-space IPv4 addresses against running CLI status, a `tailscale*` interface or the same interface's `fd7a:115c:a1e0::/48` IPv6 address. Unclaimed tunnel addresses in `100.64.0.0/10` use the existing LAN wire kind with the label `VPN IP`, including when another interface runs Tailscale. The client classifies these as VPN. A stopped CLI's stored netmap is ignored.
- **Upstream comparison for #508.** T3 Code `ac5b1a90c1f54f702863aa65dd91047645248774`, `packages/client-runtime/src/connection/routes.ts`, `apps/web/src/components/settings/EnvironmentRoutesList.tsx` and `apps/desktop/src/backend/tailscaleEndpointProvider.ts`. C-Gear keeps Direct-IP pairing and uses one credential per environment.
- **PeerLinks & ThreadHandoff**: Servers link directly (`cgear peer-pair`) with separate `peer-server` sessions (never holding `access:read`/`access:write`). PeerLinks enable cross-machine `delegate_task`, read-only remote thread viewing with brokered `Connect to act` pairing, and `ThreadHandoff` (persisting full export bundles in `pending_handoff_exports` with startup/periodic retry recovery).

## 5. Provider Runtime & Unified `ServerSettings.providers`

- **Capability-driven design**: Orchestration and UI branch on `ProviderCapabilities` / `ProviderModelInfo` rather than hardcoded driver identities (enforced by `scripts/check-repo.mjs` `no-driver-behavior-branch`).
- **Generic ACP v1 + `_meta.lody` v1**: `cgear-provider-acp` negotiates standard ACP v1 (`initialize`, `session/new`, `session/load`, `session/prompt`, `session/update`, `session/request_permission`, `session/cancel`) and enables `_meta.lody` extensions (`steering`, `usage`, `rateLimits`, `compaction`, `sessionActivity`, `subagentEvents`, `forkAtTurn`) strictly when `agentCapabilities._meta.lody` declares exact integer `version: 1`.
- **Unified provider settings**: `ServerSettings.providers: BTreeMap<String, ProviderSettingsEntry>` stores both built-in (`pi`, `codex`, `antigravity`, `claude`) and custom ACP instances under a single schema (`driver`, `enabled`, `displayName`, `command`, `args`, write-only redacted `env`, `defaultModel`, `options.geminiDir`).
- **Security boundary**: Persisted command/path overrides and custom ACP instances require both `--allow-provider-path-refresh` and `--max-permission full-access` to auto-load or refresh. `GET /api/settings` omits `env` secrets; `PUT /api/settings` preserves existing `env` when omitted and clears it on `{}`. `cgear doctor` validates enabled instances and redacts all `env` values.
- **Settings UI**: `Settings → Providers` renders a single expandable card list plus `+ Add Provider` (writable in single-environment scope; read-only in `All Machines`).

### Server secret providers

In **Settings → Secrets**, choose one server and store a key such as `api-key`. In **Providers**, set `API_KEY=secret://keyring/api-key` and refresh the provider. Use a whole reference as the variable value. Literal values remain ordinary persisted settings.

| Source on the execution host | References | Operations |
| --- | --- | --- |
| macOS Keychain (`security`) or Linux Secret Service (`secret-tool`) | `secret://keyring/<key>` | Read, store or replace, delete |
| 1Password (`op`) | `secret://1password/<vault>/<item>/<field>` or `op://<vault>/<item>/<field>` | Read |
| Bitwarden Secrets Manager (`bws`) | `secret://bitwarden/<id>` or `bws://<id>` | Read |
| Bitwarden Password Manager (`bw`) | `bw://<item>/<field>` for username, password, notes or a named custom field | Read |

The server account needs access to the chosen CLI and vault. Keyring entries use service `cgear` under that account. Writes use stdin. macOS uses Base64 inside the `security -i` input line and rejects lines of 4096 bytes or more. Availability probes check the default keychain or Secret Service, `op whoami`, or the presence of a working Bitwarden CLI. A probe does not guarantee access to a particular item. The read-only `secret_providers` doctor check reports CLI presence without running a manager.

The normal provider override policy applies. If a built-in provider’s startup configuration is invalid, the server logs a warning and uses that provider’s host defaults. It preserves the enabled flag and leaves saved settings available for repair.

For launches with references, adapters retain a launch description in reserved `CGEAR_SECRET_LAUNCH`. For Pi, the launcher checks the explicit path or searches `PATH`, known mise shim directories and finally `mise which` before reading secrets. A short-lived `cgear` child resolves references through `SecretProviderRegistry` into zeroizing buffers and passes the values in the target process environment. Unix uses `exec` to preserve stdio and process identity. A missing secret stops that launch. Rotation takes effect at the next spawn. Only trusted provider executables should receive secrets.

The E2E tunnel exposes `GET /api/secrets/providers` with `access:read`. `POST /api/secrets/providers/{id}/probe`, `POST /api/secrets/keyring` (JSON fields `key` and `secret`) and `DELETE /api/secrets/keyring/{key}` require `access:write`. Keyring mutations return 204. There is no HTTP value lookup. For a single-field `request_secret` with `secret_ref` delivery, a responder with both `orchestration:operate` and `access:write` may submit `providerReference`. The tool receives only the usual one-use handle.

## 6. Workspace Backends: Git Worktrees & Optional LayerFS

`WorkspaceBackendRouter` (`crates/cgear-workspace/src/router.rs`) always registers `GitWorktreeBackend` (default) and optionally registers `LayerfsBackend` (`crates/cgear-workspace/src/layerfs.rs`) when `layerfs >= 2.0.2` is probed on the host.

- **Authority & fail-closed guarantees**: Git remains the source of truth for commits and PRs. LayerFS is strictly opt-in; mount/probe failures return structured errors (`workspace_mount_unavailable`, `workspace_mount_broken`, `workspace_capacity_exceeded`, `workspace_backend_unavailable`) and **never** silently fall back to the host checkout.
- **Provenance & `.git/` rules**: Branches fork recursively (`project base → Topic/Lead → Worker` via `--at <commit>`), passing `--caller <actor>` for audit provenance. `/.lww` is scoped to ignored/build artifacts only; code export always uses Git-native fetch (`POST /api/threads/{id}/workspace/export-git-branch`), never `layerfs branch merge`.
- **Turn-boundary readiness & external Cargo cache**:
  - A queued turn waits for the prior LayerFS capture and its retries to settle before provider dispatch. `ensure_ready` polls `state=busy` every 250 ms (30 s default budget) during prior-turn commits and re-verifies mount path, project, branch, and workspace identity before starting the next turn.
  - Because `layerfs 2.0.2` snapshots include ignored files, `EffectWorker` injects an external `CARGO_BUILD_TARGET_DIR` (hashed per mount path: `<data_dir>/layerfs-mounts/.cargo-targets/<hash>` in `full-access`, system temp dir otherwise) for provider processes unless already configured; an explicit `CARGO_TARGET_DIR` takes precedence.
- **LayerFS sandbox lifecycle (#480)** is specific to C-Gear. The upstream storage cleanup reference is `t3code@ac5b1a90` (`apps/server/src/storageCleanup.ts`).
  - **Hot** mounts stay available during work and the rework window. The server checks on startup, after settlement or archive, and every minute. Each environment sets `layerfsIdleUnmountMinutes` (default 45, zero disables timer expiry).
  - **Warm** begins on settlement, archive, or idle expiry once all users of the mount are idle. Queued and active runs, terminals, pending captures, and setup or settlement scripts block unmount. C-Gear commits before unmounting and preserves the branch, snapshots and external caches. The next turn or **Remount** restores the mount and refreshes its identity for shared chats. A configured `runOnSettle` script temporarily remounts a Warm workspace, validates it, and wakes cleanup on exit without starting another rework window.
  - **Cold** cleanup on deletion, Arena elimination or explicit reap removes the owned, unreferenced branch and both per-mount Cargo cache directories. A handoff retains the original mount owner. `cgear doctor` reports the timer in `settings_config`, and the server logs mount, branch and cache cleanup.
- **Time-travel & sandbox workflows**:
  - Timeline forks and rollback to a specific turn require its `layerfsCommitId`. On an isolated mount, rollback closes the thread’s terminals, forks that snapshot at the same path (including ignored files), and records the resulting commit with the new binding. Git worktrees keep their Git restore checks.
  - **Side-Chat COW Sandbox**: Side-Chats default to sharing the parent workspace, or can opt into an isolated LayerFS sandbox (`workspace_mode: Worktree`, `workspace_backend: Layerfs`) cleaned up on delete when unreferenced.
  - **Orchestrator v2 (`#478`)**: Enabling `ServerSettings.orchestrator_mode = "v2"` (requires LayerFS; rejected otherwise) unlocks `delegate_task.fromSnapshot` for snapshot-to-snapshot worker handoff.
  - **Arena (#482)** is C-Gear-specific (reference inspected at `t3code@ac5b1a90`). The orchestrator prepares isolated mounts at one immutable commit, then writes `candidate_groups`, ordered `candidate_group_entries` and standard delegated task events and effects in one transaction. Under the mount lock, the capture effect stores the snapshot receipt and available diff counts independently of v2 or verification permission. The server serializes the final v2 and grant checks with shell launch under the database writer lock, then releases that lock while the check runs. Promotion serializes the winner and loser decisions in SQLite before Cold cleanup. Active, shared, handed-off and repurposed mounts stay protected.
- **Benchmarks**: See [docs/t3/layerfs-benchmark.md](layerfs-benchmark.md).

## 7. Performance Architecture (`#337`–`#340`)

- **Core SQLite & Projections (`#337`)**: Read queries route through a dedicated `ReadPool` (WAL concurrent readers); snapshot hydration eliminates N+1 queries; event pruning runs in batches; projection and broadcast hot paths minimize cloning/allocations.
- **Server Transport & Streaming (`#338`, `#489`)**: Shared peer-attention and WebSocket fan-out; gzip compression on inner E2E HTTP responses; batched provider streaming deltas (`provider_stream.rs`); reduced lock scopes; coalesced WS and VCS/PR polling.
- **Workspace VCS, Checkpoints & PTY (`#339`, `#481`)**: Cross-platform VCS and filesystem caches with single-flight coalescing; `fast_refs` checkpoint lookup and stat-cached checkpoint capture; batched diff checks; PTY output chunk coalescing.
- **UI & Client Runtime (`#340`, `#423`, `#438`, `#439`, `#483`)**: Per-thread detail signal isolation in `environmentStore`; O(1) notification sweep; pre-indexed sidebar attention and Schwartzian sort; debounced draft persistence and batched `ChatComposer` typing signals; incremental terminal buffer sync; accelerated pure-TS E2E crypto fallback; virtualized timeline rows with per-thread reading-position preservation.
