---
name: verify
description: "Verify mmq-studio end to end from the user's perspective: launch an isolated mmq-server + packaged NSH Web UI, run doctor checks, drive real pairing/providers/chat/VCS/settings/goal-recovery flows, capture persistent proof artifacts, and tear down cleanly. Use whenever verifying mmq-studio server or UI changes before declaring done."
---

# Verify mmq-studio

Primary surface: **mmq-server HTTP/WS/MCP API + packaged NSH Web UI** (`target/release/mmq-server` serving `.nsh/out/web/mmq-studio`), plus the `mmq-server` CLI (`invite`, `status`, `revoke`, `peer-pair`).

## Isolation Rule (Mandatory)
The user runs a live `mmq-server.service` on `0.0.0.0:7319` backed by `~/.local/share/mmq-server/mmq.db`. **Never** drive, mutate, or kill port `7319` or `~/.local/share/mmq-server` during verification. Always launch an isolated verification instance with a fresh temporary `--data-dir` and an ephemeral loopback port (`127.0.0.1:<free-port>`).

## Launch
Ensure binaries and Web UI are built once:
```bash
cargo build --release --offline --bin mmq-server
nsh package . --target web -o .nsh/out/web
```
Start an isolated instance:
```bash
DATA_DIR="$(mktemp -d /tmp/mmq-verify-XXXXXX)"
PORT=17319 # or any free port chosen by the driver
./target/release/mmq-server --data-dir "$DATA_DIR" serve \
  --host 127.0.0.1 --port "$PORT" \
  --web-dir .nsh/out/web/mmq-studio \
  --project "$PWD" \
  --max-permission full-access \
  >"$DATA_DIR/server.log" 2>&1 &
VERIFY_PID=$!
```
**Ready condition:** `GET http://127.0.0.1:$PORT/api/environment` returns HTTP `200` with JSON containing `environmentId` and `providers` (non-empty), AND `GET http://127.0.0.1:$PORT/` returns HTTP `200` with `cache-control: no-cache, no-store, must-revalidate`.

## Doctor
Run the read-only doctor against any running instance (defaults to the live LAN instance or a passed `--url`):
```bash
node .agents/skills/verify/scripts/doctor.mjs --url http://127.0.0.1:17319
```
Doctor verifies without mutating state:
- `target/release/mmq-server` binary and `.nsh/out/web/mmq-studio/index.html` exist.
- `GET /` returns `200`, `text/html`, and `cache-control` containing `no-cache`.
- `GET /api/environment` returns `200` with `environmentId`, `protocolVersion`, and provider descriptors (`pi`, `codex`, `antigravity`).

## Drive
Run the end-to-end isolated verification driver:
```bash
node .agents/skills/verify/scripts/drive.mjs
```
The driver exercises the real user path on an isolated server:
1. Launches a fresh isolated `mmq-server` on an ephemeral port with a fresh `--data-dir` and temp git repo project.
2. Runs `doctor.mjs` against the launched instance.
3. Mints a real one-time pairing invite via `mmq-server --data-dir ... invite --json` and exchanges it via `POST /api/pairing/exchange`.
4. Verifies `GET /api/providers`, `POST /api/rpc/dispatch` (`threadCreate`, `threadUpdate` rename + pin, `threadFork`), VCS routes (`GET /vcs/branches`, `POST /vcs/checkout`, `POST /vcs/discard`), Settings/MCP/ScheduledTasks/Sessions/Invites routes (`GET/PUT /api/settings`, `POST/GET/DELETE /api/mcp-servers`, `POST/GET/DELETE /api/scheduled-tasks`, `POST /api/invites`, `GET /api/sessions`).
5. Exercises `/goal` persistence + server restart recovery (`SIGTERM` -> relaunch same `--data-dir` -> confirm active `/goal` thread auto-resumes!).
6. Tears down ONLY the PID(s) it started and removes the temp `--data-dir`.

For deeper multi-host PeerLink / Handoff / PTY / Checkpoint proofs, also run:
```bash
node scripts/verify-mvp.mjs
node scripts/verify-p2-p3.mjs
```

## Evidence
Every run of `drive.mjs` writes persistent proof artifacts to:
```
.agents/skills/verify/.evidence/<timestamp>/
  ├── summary.json        # pass/fail table, latency, provider counts, feature checks
  ├── doctor.json         # read-only doctor output
  └── server.log          # captured stdout/stderr of the isolated mmq-server
```
**Proof standards:**
- Exercise the real HTTP/WS/CLI user path (never internal DB setters).
- Verify side effects (DB persistence across restart, real git branch/discard on disk, HTTP headers).
- Proof artifacts survive teardown in `.agents/skills/verify/.evidence/` (gitignored).

## Cleanup
- `drive.mjs` tracks its exact child PID and sends `SIGTERM` (escalating to `SIGKILL` only on that PID if needed) inside a `finally` block, then removes `/tmp/mmq-verify-*`.
- **Never** run `pkill mmq-server` or kill processes by name during verification — that would kill the user's live `mmq-server.service`.
- Cleanup removes temporary data dirs and processes only; `.agents/skills/verify/.evidence/` is preserved.

## Helpers & Feature Map
- [scripts/doctor.mjs](scripts/doctor.mjs) — read-only instance health & header/provider check.
- [scripts/drive.mjs](scripts/drive.mjs) — isolated end-to-end user-journey driver + evidence recorder.
- [features/README.md](features/README.md) — maintained user-facing feature map.
