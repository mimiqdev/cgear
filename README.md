<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/c-gear-icon-kit/brand/c-gear-logo-on-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/c-gear-icon-kit/brand/c-gear-logo.svg">
    <img src="assets/c-gear-icon-kit/brand/c-gear-logo.svg" height="56" alt="C-Gear">
  </picture>
</p>

<p align="center">
  Self-hosted, direct-IP multi-agent orchestration for Pi, Codex, Antigravity, and Claude Code — no cloud relays.
</p>

<p align="center">
  <a href="https://github.com/mimiqdev/cgear/releases">Releases</a> ·
  <a href="docs/desktop-release.md">Packaging</a> ·
  <a href="docs/topic-lead.md">Topics &amp; Lead Spec</a> ·
  <a href="AGENTS.md">Contributor Guide</a>
</p>

---

Built in Rust and [NSH 0.12.0](https://nsh.dev) as a direct-IP port of [T3 Code](https://github.com/pingdotgg/t3code), C-Gear runs coding agents on your own machines.

## Features

- **Topics & Lead/Worker orchestration** — Persistent Lead agent per Topic, parallel Workers with Git worktree isolation, `/goal` continuation, `/compact` carry-over, and **Needs You** approvals.
- **Multi-provider runtime** — Adapters for **Pi** (`pi --mode rpc`), **Codex** (`codex app-server`), **Antigravity** (`agy acp`), and optional **Claude Code** (`--claude-bin`), with model discovery, reasoning controls, attachments, MCP injection, and usage tracking.
- **Direct-IP & peer-to-peer** — Single-use invites, scoped sessions, `PeerLinks`, cross-machine `delegate_task`, and `ThreadHandoff` with no cloud relay.
- **Git & terminal workspace** — Worktrees (default), optional **LayerFS** (`v2.0.2+`, opt-in multi-agent execution substrate with Git-native branch export, remount, and base refresh when installed on a supported host), unified/split diffs, branches, hidden-ref checkpoints, GitHub/Forgejo PRs and CI, jailed files, and native PTY terminals.
- **Web + Mac app** — Single NSH client for browsers and macOS with Clean and C-Gear styles, command palette, shortcuts, and local notifications.
- **Automation & recovery** — 5-field cron scheduler, transactional SQLite event log, and restart recovery for eligible goals and delegated tasks.

## Quick Start

### Install the server (Linux / macOS)

```sh
curl -fsSL https://github.com/mimiqdev/cgear/releases/latest/download/install.sh | sh

# Optional on Linux: also write, enable, and start ~/.config/systemd/user/cgear.service
curl -fsSL https://github.com/mimiqdev/cgear/releases/latest/download/install.sh | sh -s -- --systemd
```

The installer verifies `SHA256SUMS`, installs `cgear` to `~/.local/bin/cgear`, and places the bundled Web UI in `~/.local/share/cgear/web` (`cgear serve` auto-detects it when the optional `--web-dir` flag is omitted).

### Download the Mac app

Grab `C-Gear-<ver>-arm64.dmg` (Apple Silicon) from [GitHub Releases](https://github.com/mimiqdev/cgear/releases) and drag **c-gear** into **Applications**. The app bundles the Apple Silicon `cgear` server sidecar for out-of-the-box local use.

### Start, pair & link peers

```sh
# Start the server (listens on 127.0.0.1:7319; auto-detects bundled web/ when installed via install.sh)
# Add projects in the UI after pairing.
cgear serve
# Optional: expose on LAN
cgear serve --host 0.0.0.0

# Mint a one-time pairing code (or pairing link when the server is running locally)
cgear invite
# Optional: generate a ready-to-paste LAN pairing link with the E2E key pinned
cgear invite --host 192.0.2.10
# Optional: emit JSON for scripts (pass --host / --port / --tls as needed)
cgear invite --host 192.0.2.10 --port 7319 --json

# Link another cgear server for cross-machine delegation and handoff
cgear peer-pair --host 192.168.1.20 --port 7319
```

Open `http://<HOST>:7319` in a browser (or launch the Mac app), choose **Pair a server → Paste Invite**, paste the pairing link (or `--json` payload), and pair with E2E encryption pinned over plain HTTP/WS. If you omit `--host` when the server is bound to `0.0.0.0`, `cgear invite` never emits `0.0.0.0` (it uses the single detected LAN IPv4 when unambiguous, or asks you to pass `--host`).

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

The examples assume Cargo's default `target/` directory. In a LayerFS agent session, C-Gear sets `CARGO_BUILD_TARGET_DIR` outside the mount so Cargo outputs stay out of snapshots. Use the resulting `release/cgear` binary there. An explicit `CARGO_TARGET_DIR` takes precedence. For a separate terminal inside a LayerFS mount, set `CARGO_TARGET_DIR` to an external directory before building.

```sh
./target/release/cgear serve
# Optional: point to a custom Web UI bundle directory
./target/release/cgear serve --web-dir .nsh/out/web/c-gear
```

Pass `--claude-bin "$(command -v claude)"` to enable Claude Code, or `--agy-gemini-dir <DIR>` (or `CGEAR_AGY_GEMINI_DIR`) to reuse an authenticated Antigravity profile. When running under `systemd --user`, rebuild and restart cleanly with `./scripts/restart-server.sh`.

### Verify

```sh
node scripts/check-repo.mjs
nsh check && nsh test
cargo test --offline --workspace -- --test-threads=1
```

For isolated end-to-end UI and server verification, see [.agents/skills/verify/SKILL.md](.agents/skills/verify/SKILL.md).

## Repository Layout

- `crates/cgear-contracts` — Shared domain IDs, permissions, orchestration types, `ProviderAdapter` trait, and wire schemas (`src/contracts.ts` mirrors these verbatim).
- `crates/cgear-core` — SQLite persistence (`schema.sql`), `EventSink`, `Orchestrator`, `EffectWorker`, `SettingsStore`, and restart recovery.
- `crates/cgear-workspace` — Git worktrees, diffs, branches, hidden-ref checkpoints, GitHub/Forgejo integration, jailed FS, and Unix PTY.
- `crates/cgear-provider-{pi,codex,antigravity,claude}` — Provider adapters for Pi, Codex, Antigravity, and optional Claude Code.
- `crates/cgear-server` — Axum HTTP/WS server (`cgear` CLI), pairing auth, `/mcp` orchestrator, cron scheduler, and static Web UI hosting.
- `src/` — NSH client runtime (`src/runtime/`) and workspace UI (`src/ui/`).
- `assets/c-gear-icon-kit/` — Brand SVGs, web/PWA favicons, and macOS/iOS app icons.

## Security & Docs

- **Direct-IP pairing** — Single-use invites (default TTL 600s). Pass `--json` to include `serverPublicKey` for encrypted sessions over plain HTTP/WS.
- **Scoped sessions & revocation** — Pair and PeerLink sessions stay separate with explicit permission ceilings; clients store credentials locally, so pair only trusted devices. Inspect or revoke access with `cgear status` (optional `--json`), `cgear doctor` (optional `--json`, `--strict`), and `cgear revoke <SESSION_ID>`.
- **Host-controlled provider paths** — Persisted ACP instances require both `--allow-provider-path-refresh` and `--max-permission full-access` to auto-load at startup, while built-in providers continue using CLI flags/defaults until an explicit full-access admin refresh (which also requires both flags).

Docs:
- [docs/desktop-release.md](docs/desktop-release.md) — Release tarballs, macOS `.dmg` signing, notarization, and auto-update.
- [docs/topic-lead.md](docs/topic-lead.md) — Topic + Lead Agent design spec.
- [T3_CODE_SCOPE.md](T3_CODE_SCOPE.md) — T3 Code port scope.
- [docs/t3/architecture.md](docs/t3/architecture.md) · [docs/t3/coverage.md](docs/t3/coverage.md) · [docs/t3/orchestration.md](docs/t3/orchestration.md) — Design notes, parity matrix, and MCP orchestration.
- [AGENTS.md](AGENTS.md) — Conventions, enforced checks, and contributor workflow.

## License

Available under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).
