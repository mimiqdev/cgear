<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/c-gear-icon-kit/brand/c-gear-logo-on-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/c-gear-icon-kit/brand/c-gear-logo.svg">
    <img src="assets/c-gear-icon-kit/brand/c-gear-logo.svg" height="56" alt="C-Gear">
  </picture>
</p>

<p align="center">
  Self-hosted, direct-IP multi-agent orchestration for Pi, Codex, Antigravity, Claude Code, and ACP agents — no cloud relays.
</p>

<p align="center">
  <a href="https://github.com/mimiqdev/cgear/releases">Releases</a> ·
  <a href="docs/desktop-release.md">Packaging</a> ·
  <a href="docs/t3/architecture.md">Architecture</a> ·
  <a href="docs/topic-lead.md">Topics &amp; Lead</a> ·
  <a href="AGENTS.md">Contributor Guide</a>
</p>

---

Built in Rust and [NSH 0.12.0](https://nsh.dev) (`nsh-shadcn` 0.1.9) as a direct-IP port of [T3 Code](https://github.com/pingdotgg/t3code), C-Gear runs coding agents on your own machines.

## Features

- **Topics & Lead/Worker orchestration** — Persistent Lead agent per Topic, parallel Workers with isolated workspaces, versioned Topic Brief & Memory with [Auto-Dreaming](docs/topic-lead.md#auto-dreaming-231) via Pi, `/goal` continuation, `/compact` carry-over, **Needs You** approvals, and **Orchestrator v2** (`orchestratorMode: "v2"` with LayerFS snapshot handoff and single-winner Arena comparisons in Topic Overview).
- **Multi-provider runtime** — First-class adapters for **Pi** (`pi --mode rpc`), **Codex** (`codex app-server`), **Antigravity** (`agy acp`), **Claude Code** (`claude`), and **Generic ACP v1** (`cgear-provider-acp` with `_meta.lody` v1 extensions), all configured through unified `ServerSettings.providers` cards with capability-driven controls, attachments, MCP injection, and usage tracking.
- **Direct-IP & peer-to-peer** — Single-use invites, X25519 + AES-256-GCM E2E encryption over plain HTTP/WS, scoped sessions, `PeerLinks`, cross-machine `delegate_task`, and `ThreadHandoff` with no cloud relay.
- **Git & LayerFS workspaces** — Git worktrees (default) and optional **LayerFS** (`v2.0.2+`, CoW snapshots, full-workspace rollback and Timeline forks at turn boundaries, Side-Chat COW sandboxes, Git-native branch export, and external Cargo build cache via `CARGO_BUILD_TARGET_DIR`), plus unified/split diffs, hidden-ref checkpoints, GitHub/Forgejo PRs and CI, jailed files, and native PTY terminals.
- **Web + Mac app** — Single NSH client for browsers and Apple Silicon macOS with Clean and C-Gear themes, command palette, keyboard shortcuts, and local notifications.
- **Attachment previews** — Press `F` or use the header button to maximize and restore the preview. Drag the lower-right corner on desktop to resize it. The size carries across attachments until you close the preview.
- **Automation & recovery** — 5-field cron scheduler, transactional SQLite WAL event log, and restart recovery for eligible goals and delegated tasks.

## Quick Start

### Install the server (Linux / macOS)

```sh
curl -fsSL https://github.com/mimiqdev/cgear/releases/latest/download/install.sh | sh

# Optional on Linux: also write, enable, and start ~/.config/systemd/user/cgear.service
curl -fsSL https://github.com/mimiqdev/cgear/releases/latest/download/install.sh | sh -s -- --systemd
```

The installer verifies `SHA256SUMS`, installs `cgear` to `~/.local/bin/cgear`, and places the bundled Web UI in `~/.local/share/cgear/web` (`cgear serve` auto-detects it when the optional `--web-dir` flag is omitted).

### Download the Mac app

Download `C-Gear-<ver>-arm64.dmg` (Apple Silicon) from [GitHub Releases](https://github.com/mimiqdev/cgear/releases) and drag **c-gear** into **Applications**. The app bundles the Apple Silicon `cgear` server sidecar for out-of-the-box local use.

### Start, pair & link peers

```sh
# Start the server (listens on 127.0.0.1:7319; add projects in the UI after pairing)
cgear serve
# Optional: expose on LAN
cgear serve --host 0.0.0.0

# Mint a one-time pairing code (or pairing link when the server is running locally)
cgear invite
# Optional: generate a ready-to-paste LAN pairing link with the E2E key pinned
cgear invite --host 192.0.2.10
# Optional: emit JSON for scripts (pass --host / --port / --tls as needed)
cgear invite --host 192.0.2.10 --port 7319 --json

# Optional: link another cgear server for cross-machine delegation and handoff
cgear peer-pair --host 192.168.1.20 --port 7319
```

Open `http://<HOST>:7319` in a browser (or launch the Mac app), choose **Pair a server → Paste Invite**, and paste the pairing link (or optional `--json` payload). When `--host` is omitted on a server bound to `0.0.0.0`, `cgear invite` never emits `0.0.0.0` (it selects the single detected LAN IPv4 when unambiguous, or asks you to pass `--host`).

A paired host keeps one identity across networks. In **Access & Sessions** or the saved servers list, use **Add route** to enter an HTTP or HTTPS origin for the same host. The client also learns eligible addresses advertised by the server. Move routes up or down to set the next connection order. **In use** marks the current connection. Removing that route triggers reconnection, and at least one route must remain. An address you remove stays excluded from discovery until you add it again.

To link two connected servers in **Peer Links**, choose **Target server** and check **Target address**. With several addresses, **Auto (try all advertised)** prefers Tailscale, then LAN. Pick a specific address to use only that interface. If the target advertises only loopback, enable **All interfaces (0.0.0.0)** in its **Local Server** settings and refresh Peer Links, or use **Manual entry** with a reachable address and pairing code.

### Self-update

```sh
# Update to the latest release
cgear update
# Optional: check GitHub Releases without modifying files
cgear update --check
# Optional: download, verify, replace binary, and restart cgear.service
cgear update --restart
```

## Build from Source & Development

### Build & package

```sh
cargo build --release --bin cgear
nsh package . --target web -o .nsh/out/web
```

Packaging the Web UI requires `rustup target add wasm32-unknown-unknown` and LLVM `clang` on `PATH`.

### Run locally

LayerFS releases idle mounts after 45 minutes by default. In a single machine’s LayerFS settings, set **Idle unmount (minutes)** to `0` to disable the timer. Settling or archiving still releases an idle mount. A follow-up turn remounts the preserved branch. Deleting its owner also removes the branch and external Cargo caches once unreferenced.

The examples assume Cargo's default `target/` directory. Inside a LayerFS agent session, C-Gear automatically sets `CARGO_BUILD_TARGET_DIR` outside the mount so Cargo outputs stay out of snapshots; an explicit `CARGO_TARGET_DIR` takes precedence. For a separate terminal inside a LayerFS mount, set `CARGO_TARGET_DIR` to an external directory before building.

```sh
./target/release/cgear serve
# Optional: point to a custom Web UI bundle directory
./target/release/cgear serve --web-dir .nsh/out/web/c-gear
```

Optional CLI flags for provider overrides include `--claude-bin "$(command -v claude)"`, `--agy-gemini-dir <DIR>` (or `CGEAR_AGY_GEMINI_DIR`), and `--acp-agent <SPEC>`. Built-in and custom ACP providers can also be managed per environment in **Settings → Providers** (`ServerSettings.providers`). When running under `systemd --user`, rebuild and restart cleanly with `./scripts/restart-server.sh`.

### Verify

```sh
node scripts/check-repo.mjs
nsh check && nsh test
cargo test --offline --workspace -- --test-threads=1
```

For isolated end-to-end UI and server verification, see [.agents/skills/verify/SKILL.md](.agents/skills/verify/SKILL.md).

## Repository Layout

- `crates/cgear-contracts` — Shared domain IDs, permissions, settings, orchestration types, `ProviderAdapter` trait, and wire schemas (`src/contracts.ts` mirrors these verbatim).
- `crates/cgear-core` — SQLite WAL persistence (`src/persistence/schema.sql`), `EventSink`, `Orchestrator`, `EffectWorker`, `ProjectionStore`, `SettingsStore`, and restart recovery.
- `crates/cgear-workspace` — `WorkspaceBackendRouter`, Git worktrees, optional LayerFS backend, VCS/diffs/branches, hidden-ref checkpoints, GitHub/Forgejo integration, jailed FS, and Unix PTY.
- `crates/cgear-acp-rpc` — Shared JSON-RPC 2.0 stdio JSONL transport for ACP providers.
- `crates/cgear-provider-{pi,codex,antigravity,claude,acp}` — Provider adapters for Pi, Codex, Antigravity, Claude Code, and Generic ACP v1 (`_meta.lody` v1).
- `crates/cgear-server` — Axum HTTP/WS server (`cgear` CLI), direct-IP pairing & E2E tunnel, `/mcp` orchestrator, peer links, cron scheduler, and static Web UI hosting.
- `src/` — NSH client runtime (`src/runtime/`) and workspace UI (`src/ui/`).
- `assets/c-gear-icon-kit/` — Brand SVGs, web/PWA favicons, and macOS/iOS app icons.

## Security & Documentation

- **Direct-IP pairing & E2E** — Single-use invites (default TTL 600s) with X25519 + AES-256-GCM tunnel support over plain HTTP/WS.
- **Scoped sessions & revocation** — Pair and PeerLink sessions stay separate with explicit permission ceilings; inspect or revoke access with `cgear status`, `cgear doctor`, and `cgear revoke <SESSION_ID>` (optional `--json` / `--strict` flags available).
- **Host-controlled provider paths** — Loading persisted provider path overrides or custom ACP agents (at startup or via admin refresh) requires both `--allow-provider-path-refresh` and `--max-permission full-access`.

Documentation:
- [docs/t3/architecture.md](docs/t3/architecture.md) — Current system architecture, workspace crates, LayerFS, ACP, and performance architecture.
- [docs/t3/orchestration.md](docs/t3/orchestration.md) — Agent orchestration, MCP tools, Orchestrator v2 Phase A, and Peer Links.
- [docs/topic-lead.md](docs/topic-lead.md) — Topic + Lead Agent specification.
- [docs/t3/coverage.md](docs/t3/coverage.md) — Active NSH `DELAY` items and current roadmap gaps.
- [docs/t3/layerfs-benchmark.md](docs/t3/layerfs-benchmark.md) — Repeatable Git Worktree vs LayerFS (`2.0.2`) benchmark results.
- [docs/desktop-release.md](docs/desktop-release.md) — Release tarballs, macOS `.dmg` signing, notarization, and auto-update.
- [AGENTS.md](AGENTS.md) — Contributor conventions, commands, and enforced structural checks.

## License

Available under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).
