# Settings, Custom MCP, Scheduler & `/goal` Recovery

## Sub-features
- 6-panel T3-style `SettingsDialog` (`General`, `Providers`, `MCP Servers`, `Environments & Sessions`, `Scheduled Tasks`, `Keybindings & Diagnostics`).
- In-browser pairing invite generation (`POST /api/invites`) and authorized session revocation (`DELETE /api/sessions/:id`).
- Cross-restart `/goal` auto-resume (`ProviderRuntimeRecoveryService::resume_active_goals_on_startup`) paired with `systemd --user` (`./scripts/restart-server.sh`).

## How to get to it (user POV)
- Click `Settings` at the bottom of the Sidebar (or press `⌘/Ctrl+,`).
- Send `/goal <objective>` in any thread; if `mmq-server` restarts via `./scripts/restart-server.sh`, the active `/goal` thread automatically enqueues a continuation run on startup.

## Driving it with scripts/drive.mjs
- `scripts/drive.mjs` verifies `GET /api/settings`, `POST /api/invites`, sets an active `/goal`, stops the isolated `mmq-server` with `SIGTERM`, relaunches it against the same `--data-dir`, and confirms an `agent`/`server` continuation run is enqueued automatically.

## Gotchas
- `resume_active_goals_on_startup` must ONLY be called on startup, never during graceful shutdown.
- Never `pkill -f` with a command string that matches the invoking shell itself; use `systemctl --user restart --no-block mmq-server.service` (via `./scripts/restart-server.sh`) for the live server and exact child PIDs for verification instances.
