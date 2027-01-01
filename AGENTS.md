# C-Gear (`cgear`) Agent Guide

Direct-IP Rust + NSH 0.12.0 port of T3 Code (`/tmp/t3code`).

## Development policy
- Work autonomously in small batches. Audit the full port, prioritize blockers to everyday use, implement, verify, integrate and continue. Escalate major product decisions or genuine blockers.
- Match in-scope T3 functionality, visuals, layout, interactions, keyboard focus and edge cases 1:1. Read the reference source first. Record the upstream commit used for each comparison. Keep Direct-IP and C-Gear-specific orchestration.
- Support only the current schema, protocol and APIs. Edit schema.sql directly. Remove obsolete implementations and compatibility tests. Never add version negotiation for old releases, legacy readers, migrations, shims or compatibility tests.
- For an NSH limitation, investigate framework source read-only. Record DELAY in docs/t3/coverage.md with the affected behavior, upstream reference, reproduction, NSH version, proposed framework fix and retest condition. Leave framework changes to the owner and continue independent work.
- Update every affected non-code document in the same batch, including README, architecture, coverage, orchestration, Topic/Lead spec, and operating instructions as applicable. Check paths, commands and claims. Distinguish implementation from verified behavior.

## Coordination and cost
- Use Pi + auto/deepseek-v4.1-flash for routine searches, edits, docs and basic audits. Prefer agy + Gemini Helium for substantial implementation and agy + Neon for ideas and optimization research.
- Choose Codex models by cost and complexity. Use economical models for focused changes and review. Reserve the strongest models for difficult architecture, debugging or integration. Check availability before dispatch and avoid duplicate repository scans and test runs.
- Give parallel workers separate scopes or worktrees. Coordinate shared contracts and schema centrally. Always land changes through a feature branch and pull request into `main`—never commit directly to `main`, merge directly into `main`, or push directly to `origin/main` unless the user explicitly asks to bypass PRs. The coordinator may create feature branches and worktrees, commit, push feature branches, open PRs, and remove completed task worktrees. Preserve unrelated work.
- The coordinator may repackage the UI, restart the development service via the script below and sync the local development DB as needed. Keep verification isolated from the live service and database.

## Layout
- `crates/cgear-contracts`: Shared wire types & traits (`src/contracts.ts` mirrors these verbatim).
- `crates/cgear-core`: SQLite persistence (`src/persistence/schema.sql`), `EventSink`, `Orchestrator`, `EffectWorker`, `SettingsStore`.
- `crates/cgear-workspace`: Git worktrees, VCS/Diff/Branches, hidden-ref checkpoints, jailed FS, Unix PTY.
- `crates/cgear-acp-rpc`: Shared JSON-RPC 2.0 stdio JSONL transport for ACP providers.
- `crates/cgear-provider-{pi,codex,antigravity,claude,acp}`: Provider adapters (`pi --mode rpc`, `codex app-server`, `agy acp`, Claude Code stream-json, and Generic ACP v1 + `_meta.lody` v1).
- `crates/cgear-server`: Axum HTTP/WS server, direct-IP pairing auth, `/mcp` orchestrator, scheduler, `--web-dir` static hosting.
- `src/runtime/`: NSH client runtime (`rpcClient`, `environmentStore`, `supervisor`, `registry`, `storage`).
- `src/ui/`: T3-style NSH UI (`icons.tsx`, `primitives.tsx`, `Workspace.tsx`, `Sidebar.tsx`, `ChatHeader.tsx`, `Timeline.tsx`, `ChatComposer.tsx`, `ModelPicker.tsx`, `SettingsDialog.tsx`).

## Commands
Choose the smallest relevant checks per change. For documentation, check the diff and affected references. For Rust, use `cargo test --offline -p <crate> <filter> -- --test-threads=1`. For NSH, check types and exercise the affected behavior. Reserve full suites for integration milestones or broad changes. Report what was actually checked.

- Structural checks: `node scripts/check-repo.mjs`
- Rust tests: `cargo test --offline --workspace -- --test-threads=1` (always `--offline`; `--test-threads=1` avoids Linux `ETXTBSY` on temp fake-CLI scripts)
- NSH check & tests: `nsh check && nsh test`
- Repackage Web UI (zero server restart needed): `nsh package . --target web -o .nsh/out/web`
- Rebuild & safely restart live server (when editing `crates/`): `./scripts/restart-server.sh` (never `pkill -f` with a pattern matching the shell command; never kill `cgear` directly from inside a `C-Gear` agent)
- Live user-perspective verification: see `.agents/skills/verify/SKILL.md`

## Implementation notes
- **NSH-Native-First UI**: Before building or refactoring any UI, inspect `.nsh/types/nsh/` (`index.d.ts`, `base.d.ts`) and `nsh-shadcn` first. Always use NSH's native components (`Terminal`, `RichEditor`, `List`, `DataTable`, `Command`, `Combobox`, `DatePicker`/`TimeField`, `DiffView`, `Tree`, `Editor`, `TextView`, `WebView`, `Sheet`, `TitleBar`, etc.) whenever available; only hand-roll custom UI when NSH genuinely lacks the capability (and record the gap).
- **UI stack & density**: `src/ui/` matches T3 Code layout and flows while using native `nsh-shadcn` 0.1.9 components (installed in `nsh.json`/`nsh.lock`, root `<Toaster />` in `src/App.tsx`) plus `nsh/base` native workbench views (`Terminal` in `TerminalTab`, `DataTable` in `FilesTab`/`AttachmentPreviewDialog`, `DatePicker`/`TimeField` in `CustomSnoozeDialog`, `DiffView` in `ChangesTab`/`PullRequestCodeTab`, `Tree` + `Editor` in `FilesTab`, `Input` where `InputRef`/`onKeyDown`/IME is needed). Follow hybrid density: compact desktop IDE density (`h-6`/`h-7`, `text-xs`, `h-11` pane headers, 780px chat column) in the workbench, and standard shadcn/ui density (`h-9`, `text-sm`, `p-6`, `gap-4`) in standalone modal dialogs and `SettingsDialog`. Packaging the Web UI (`nsh package . --target web`) compiles the `nsh-shadcn` wasm32 runtime and requires `rustup target add wasm32-unknown-unknown` plus LLVM `clang` on `PATH`.
- **Local dev DB sync**: When adding columns to `schema.sql`, keep `~/.local/share/cgear/cgear.db` in sync if preserving active browser pairings.
- **UI icons & buttons (Kubai + `UiButton` everywhere)**: Use Kubai Icons via `src/ui/icons.tsx` (`UiIcon` / `UiIconButton` / `ICONS`) for all UI icons; only keep `svgFallback` entries for brand marks absent from Kubai (`python`, `node`). Never pass `nsh-shadcn` Lucide `icon="..."` props or import `IconName` from `nsh-shadcn` in `src/ui/`. Use `<UiButton>` from `src/ui/primitives.tsx` (primary/success/danger chamfered soft fill, borderless secondary/ghost) or `<UiIconButton>` from `src/ui/icons.tsx` for all UI buttons; never import `Button` from `nsh-shadcn` in `src/ui/` (use `Button as BaseButton` from `nsh/base` only for custom non-button rows/backdrops). Propagate button-level hover to descendant `<UiIcon>`s on interactive controls via `UiButton`, `UiIconButton`, `HoverBaseButton`, `HoverDropdownMenuTrigger`, `HoverCollapsibleTrigger`, `HoverTabsTrigger`, `HoverView`, or `IconHoverScope` (static/decorative icons stay calm).

## Enforced Rule Table
| Rule | Enforced By |
| --- | --- |
| Use `cgear_thread_*` MCP tool names (never `t3_thread_*`) | `scripts/check-repo.mjs` (`no-t3-thread-prefix`) |
| No T3 Connect / cloud relay dependencies | `scripts/check-repo.mjs` (`no-t3-connect`) |
| `<Scroll class="flex-1">` inside `<Dialog>` requires definite `style={{ height }}` | `scripts/check-repo.mjs` (`dialog-flex-scroll-height`) |
| Never put a `Button` inside `Popover` / `DropdownMenu` / `HoverCard` `trigger={...}` (use `<DropdownMenuTrigger>` or `<View role="button" focusable>`) | `scripts/check-repo.mjs` (`no-button-in-overlay-trigger`) |
| Static HTML Web UI responses send `Cache-Control: no-cache` | `scripts/check-repo.mjs` (`web-html-no-cache`) |
| `/api/rpc/dispatch` & `/api/peer/handoff/receive` raise Axum 2 MiB body limit | `scripts/check-repo.mjs` (`large-body-limit`) |
| Organize & name tests by module/feature (never dev phases, waves, batches, slices, or ticket IDs) | `scripts/check-repo.mjs` (`no-phase-named-tests`) |
| `ChangesTab`, `ChatComposer`, `Sidebar`, `FilesTab`, `SettingsDialog`, `Workspace` stay under per-file line ceilings; split a responsibility out instead of raising one (#160) | `scripts/check-repo.mjs` (`ui-component-size-ceiling`) |
| `CGEAR_THEME` in `src/ui/cgearTheme.ts` defines every `nsh.json` theme token, because `setTheme` replaces the theme whole | `scripts/check-repo.mjs` (`cgear-theme-token-parity`) |
| No `nsh-shadcn` Lucide `icon=` props or `IconName` imports in non-test `src/ui/*.tsx`; use Kubai `<UiIcon>` / `<UiIconButton>` (#265) | `scripts/check-repo.mjs` (`no-shadcn-icon-prop`) |
| No raw `Button` imports from `nsh-shadcn` in `src/ui/`; use `<UiButton>` or `<UiIconButton>` (`BaseButton` only for custom rows/backdrops) (#285) | `scripts/check-repo.mjs` (`no-raw-shadcn-button`) |
| `<Alert>` using `flex-row` must also include `flex` so it overrides default `grid-cols-[0_1fr]` (#265) | `scripts/check-repo.mjs` (`alert-flex-row-requires-flex`) |
| No raw `navigator.clipboard` or `.clipboard?.writeText` outside `src/ui/clipboard.ts`; use NSH `Clipboard.writeText` via `src/ui/clipboard.ts` (#390) | `scripts/check-repo.mjs` (`no-raw-navigator-clipboard`) |
| No raw `window.open(` or `globalThis as { open?:` outside `src/ui/externalUrl.ts`; use NSH `openUrl` via `src/ui/externalUrl.ts` (#403) | `scripts/check-repo.mjs` (`no-raw-window-open`) |
| No raw `localStorage` or `sessionStorage` in non-test `src/ui/` files; use `uiStorage` from `src/ui/nshPersistence.ts` (NSH `Storage`) (#401) | `scripts/check-repo.mjs` (`no-raw-web-storage`) |
| No driver-identity behavioral branches (`ProviderDriverKind::X`, `driver === "x"`, `instanceId === "x"`) in `crates/cgear-core/src/`, `crates/cgear-server/src/` orchestration paths, or `src/ui/`; branch on `ProviderCapabilities` instead (#451) | `scripts/check-repo.mjs` (`no-driver-behavior-branch`) |
| `src/contracts.ts` wire parity & UI type safety | `nsh check && nsh test` |
| Rust workspace correctness & zero warnings | `cargo test --offline --workspace -- --test-threads=1` |
