# Settings, Custom MCP, Scheduler & `/goal` Recovery

## Sub-features
- 6-panel T3-style `SettingsDialog` (`General`, `Providers`, `MCP Servers`, `Environments & Sessions`, `Scheduled Tasks`, `Keybindings & Diagnostics`).
- In-browser pairing invite generation (`POST /api/invites`) and authorized session revocation (`DELETE /api/sessions/:id`).
- Cross-restart `/goal` auto-resume (`ProviderRuntimeRecoveryService::recover_on_startup`) paired with `systemd --user` (`./scripts/restart-server.sh`).

## How to get to it (user POV)
- Click `Settings` at the bottom of the Sidebar (or press `⌘/Ctrl+,`).
- Send `/goal <objective>` in any thread; if `cgear-server` restarts via `./scripts/restart-server.sh`, eligible interrupted threads receive a new continuation run on startup.

## Driving it with scripts/drive.mjs
- `scripts/drive.mjs` verifies `GET /api/settings`, `POST /api/invites`, sets an active `/goal`, stops the isolated `cgear-server` with `SIGTERM`, relaunches it against the same `--data-dir`, and confirms an `agent`/`server` continuation run is enqueued automatically.

## Goal and delegation

Run `cargo test --offline -p cgear-core --test restart_continuation_integration goal_ -- --test-threads=1` to check parent settlement with outstanding delegations. While a child can wake the idle parent, the goal stays active without generating another reminder. Silent tasks do not suppress reminders. The API driver alone does not cover this interaction.

## Gotchas
- Graceful shutdown records interruption state. Only startup enqueues continuations. Check the 300-second interruption age, three consecutive resend limit and active goal iteration limit in `effect_worker.rs` when a thread stays interrupted.
- Never `pkill -f` with a command string that matches the invoking shell itself; use `systemctl --user restart --no-block cgear.service` (via `./scripts/restart-server.sh`) for the live server and exact child PIDs for verification instances.
