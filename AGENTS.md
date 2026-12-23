# C-Gear (`cgear`) Agent Guide

Direct-IP Rust + NSH 0.10.1 port of T3 Code (`/tmp/t3code`).

## Layout
- `crates/cgear-contracts`: Shared wire types & traits (`src/contracts.ts` mirrors these verbatim).
- `crates/cgear-core`: SQLite persistence (`src/persistence/schema.sql`), `EventSink`, `Orchestrator`, `EffectWorker`, `SettingsStore`.
- `crates/cgear-workspace`: Git worktrees, VCS/Diff/Branches, hidden-ref checkpoints, jailed FS, Unix PTY.
- `crates/cgear-provider-{pi,codex,antigravity}`: Provider adapters (`pi --mode rpc`, `codex app-server`, `agy acp`).
- `crates/cgear-server`: Axum HTTP/WS server, direct-IP pairing auth, `/mcp` orchestrator, scheduler, `--web-dir` static hosting.
- `src/runtime/`: NSH client runtime (`rpcClient`, `environmentStore`, `supervisor`, `registry`, `storage`).
- `src/ui/`: T3-style NSH UI (`icons.tsx`, `primitives.tsx`, `Workspace.tsx`, `Sidebar.tsx`, `ChatHeader.tsx`, `Timeline.tsx`, `ChatComposer.tsx`, `ModelPicker.tsx`, `SettingsDialog.tsx`).

## Commands
- Structural checks: `node scripts/check-repo.mjs`
- Rust tests: `cargo test --offline --workspace -- --test-threads=1` (always `--offline`; `--test-threads=1` avoids Linux `ETXTBSY` on temp fake-CLI scripts)
- NSH check & tests: `nsh check && nsh test`
- Repackage Web UI (zero server restart needed): `nsh package . --target web -o .nsh/out/web`
- Rebuild & safely restart live server (when editing `crates/`): `./scripts/restart-server.sh` (never `pkill -f` with a pattern matching the shell command; never kill `cgear` directly from inside a `C-Gear` agent)
- Live user-perspective verification: see `.agents/skills/verify/SKILL.md`

## Judgment Calls (Not Mechanically Enforced)
- **Zero backward compatibility**: Edit `schema.sql` directly; delete legacy code instead of adding migrations or shims.
- **UI follows T3 Code 1:1**: Before editing `src/ui/`, read the corresponding component under `/tmp/t3code/apps/web/src/components/` and use `src/ui/icons.tsx` + `src/ui/primitives.tsx` (borderless canvas, centered 780px chat column, icon-first toolbars).
- **Local dev DB sync**: When adding columns to `schema.sql`, keep `~/.local/share/cgear/cgear.db` in sync if preserving active browser pairings.

## Enforced Rule Table
| Rule | Enforced By |
| --- | --- |
| Use `cgear_thread_*` MCP tool names (never `t3_thread_*`) | `scripts/check-repo.mjs` (`no-t3-thread-prefix`) |
| No T3 Connect / cloud relay dependencies | `scripts/check-repo.mjs` (`no-t3-connect`) |
| `<Scroll class="flex-1">` inside `<Dialog>` requires definite `style={{ height }}` | `scripts/check-repo.mjs` (`dialog-flex-scroll-height`) |
| Static HTML Web UI responses send `Cache-Control: no-cache` | `scripts/check-repo.mjs` (`web-html-no-cache`) |
| `/api/rpc/dispatch` & `/api/peer/handoff/receive` raise Axum 2 MiB body limit | `scripts/check-repo.mjs` (`large-body-limit`) |
| `src/contracts.ts` wire parity & UI type safety | `nsh check && nsh test` |
| Rust workspace correctness & zero warnings | `cargo test --offline --workspace -- --test-threads=1` |
