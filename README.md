<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/c-gear-icon-kit/brand/c-gear-logo-on-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/c-gear-icon-kit/brand/c-gear-logo.svg">
    <img src="assets/c-gear-icon-kit/brand/c-gear-logo.svg" height="56" alt="C-Gear">
  </picture>
</p>

<p align="center">
  Direct-IP Rust + <a href="https://nsh.dev">NSH 0.11.0</a> port of <a href="https://github.com/pingdotgg/t3code">T3 Code</a> — self-hosted multi-agent orchestration without cloud relays.
</p>

## Highlights

- **Direct-IP & Peer-to-Peer**: Single-use pairing invites, scoped bearer sessions, server-to-server `PeerLinks`, cross-machine `delegate_task`, and workspace `ThreadHandoff` (no T3 Connect / cloud relay).
- **Multi-Provider Support**: First-class Rust adapters for **Pi** (`pi --mode rpc`), **Codex** (`codex app-server`), **Antigravity** (`agy acp`), and optional **Claude Code** (`--claude-bin`), with dynamic model discovery, local model preferences scoped by environment, provider instance and model, reasoning/thinking effort controls, image/file attachments, custom stdio/HTTP MCP server injection, and token usage tracking.
- **Orchestration-v2 Alignment**: Serialized `Orchestrator`, single-transaction SQLite `EventSink` (`command_receipts` + `effect_outbox`), parent/child delegation with optional Git worktree isolation, inline completion wakeups that preserve the child sender at the adapter boundary, coalesced results for siblings awaiting the same queued wake, durable per-task delivery and acknowledgement status, completed result notifications grouped under the originating human turn when contiguous, manual review of unconfirmed delivery after interruption with child threads in the inspector, `/goal` auto-continuation that waits for delegated result notifications, `/compact` context carry-over, 429 retry, and restart recovery for eligible goals and delegated work.
- **Thread relationships** — Open the square menu beside the inspector in the chat header. Lineage links to the parent, direct forks and active agents. Expand Previous agents for finished work or select Subagents to open the full list in the right panel. Pending requests remain near the composer.
- **T3-Parity Workspace UI**: NSH Web + Desktop client with T3 Light/Dark theme tokens and an optional C-Gear style, collapsible `WorkGroups`, floating polymorphic composer (`Send` / `Stop` / `Steer` / `Queue`), searchable `ModelPicker` with per-environment favorites, catalog refresh and retry and docked effort panel, `BranchToolbar`, dynamic multi-surface right panel (`Changes`, `Files`, `Subagents` side-thread panes, `Terminal`, `Peers`), `CommandPalette`, and instant-apply `Settings`.
- **Workspace & Automation**: Scan project repositories, start an isolated thread from HEAD, a local branch or a remote-tracking branch, Workspace search with nested ignore rules and literal fallback for invalid regex, bounded Git patches by literal file path, Virtualized unified and split diffs, Git worktree creation and reuse, automatic Changes panel refresh (local metadata every 1.5 seconds while visible, manual diff refresh), local-only branch refresh and paginated branch selection with Unicode search, branch switching/discard, checkpoint ranges by run ordinal with per-repository diffs, working-tree review jumps, multi-repository checkpoint preflight (range comparisons and restores require scoped checkpoint commits) & confirmed rollback (cross-turn restore requires a live matching Codex session, local transcript retained), GitHub/Forgejo host detection and PR/CI watcher (set `CGEAR_FORGEJO_URL` to the full web base URL including any mount path for a self-hosted instance), jailed filesystem API, Unix PTY terminals, and a built-in 5-field cron `TaskScheduler`.

### Topic attention across hosts

Open **All** in the Topics header to see each environment’s Topics. Worker totals count unarchived direct subagents of the Lead in that environment. Ordinary forks are excluded. Select a pending count to open **Needs You** for that Topic and environment.

A peer link can report a pending request even if this client has no direct connection to the execution host. Opening it from **Needs You** shows the Worker's conversation read-only in the chat area, labelled **Runs on B · viewed through A**. Files, attachments, forks and earlier history stay on B until you connect. Select **Connect to act** to connect this device to B. An existing connection to B is reused. If the A → B link has Full access, you manage access on A and B allows it, A gets a 60-second one-time code from B, and your device then pairs with B directly. The code never carries more access than your session on A. Otherwise **Pair with code** opens the pairing dialog with B's address filled in. In the web build, asking A for that code also tells B which web origin your browser runs on, and B then answers that origin's cross-origin requests while the A → B link stays active. B never trusts any other origin and never allows browser credentials. Manual pairing from a web client served by another host is still blocked by the browser. Your device must reach B itself. When it can't, the read-only view and the request stay, and the view tells unreachable, needs a pairing code and revoked link apart, with **Try again**. Once connected, the original Worker opens on the original request unless you have moved elsewhere. Nothing is approved for you, and answers go only to B.

**Pair and Link stay separate.** Pairing a client never creates a link, and a link never creates the reverse link. Link sessions cannot mint invites, list or revoke sessions, change settings or create further links on the linked host. They can only end their own session. Agents cannot start client pairing: the route requires a person's client session with `access:write`, and no MCP tool exists for it. Turn off **Let Full-access links help clients connect** in B's **Settings → Environments & Sessions** to require a code from B. This also applies to links that already exist, without re-pairing.

If a Lead turn that was summarizing a Worker result fails, is stopped or is cancelled, **Needs You** keeps a **Summary interrupted** item for that result. Chatting about something else does not clear it. **Re-summarize** (also in the composer’s attention bar) asks the Lead to report the saved result without running the Worker again. Only the results included in a successful re-summarize are cleared. A re-summarize turn is never retried or continued automatically (usage limit, restart or goal); request it again. While queued it can only be started or removed.

### Worker presets

Save reusable Worker roles in **Settings → Worker Presets**, for example a test runner or a read-only reviewer. A preset can set the responsibility text, model and thinking level, a permission cap, plan mode, workspace isolation and blind review. Ask the Lead to use a preset by name. The Lead lists presets in `orchestrator_capabilities` and passes `presetId` to `delegate_task`. Fields the Lead sets explicitly override the preset for that delegation only. The permission cap only lowers the runtime mode, and a blind preset always stays blind. The repository still comes from the current Topic. If the preset's model is no longer available, delegation fails instead of switching models. Each Worker keeps the preset name, revision and overrides it started with, shown in the Subagents panel. Editing or deleting a preset affects only future Workers. Presets apply to new Workers on this machine. They cannot reuse a Worker thread or target a linked host yet. Managing presets requires `access:write`.

### Session permissions

The client reads session scopes on pairing and refreshes them with each WebSocket ticket. MCP configuration changes require `access:write`, independently of the runtime mode. Deploy the current server and Web package together.

### Project scripts

Review the source and command in the thread header before running a project script. C-Gear reads the current checkout’s `.cgear.json`, `.t3.json`, `t3.json` and `package.json`. Use the header menu to import, add, edit or delete project overrides. On conflict, reload and review the retained draft before saving again. Deleting an override reveals the checkout declaration. Project settings override matching script names case-insensitively across the project’s worktrees. Saving requires `access:write`. Paired clients with orchestration read access can see the commands, so keep secrets out of them. If the selected command changes, select it again after review. On Linux a manual run can reuse an idle script shell in the right panel. Typing into that shell, changing its directory or enabling Stop on settle excludes it from reuse. If you enable automatic preview, a manual run also opens the configured URL when the connection, address and preview permission allow it. The editor warns when auto-open is unavailable. Assigning setup or settlement moves that role from other settings scripts on save. Review any affected scripts in the editor. Repository files stay unchanged.

**Review saved setup commands before upgrading.** New managed worktrees run the first setup command saved in project settings under the server account. Trust the checkout as well as the command. Disable asynchronous execution to wait for success before the provider starts. If setup fails, inspect the terminal, correct the cause and use **Retry setup**. Resend any failed message separately. See startup and recovery.

**Review saved settlement commands before upgrading.** Settling a thread in a managed worktree now runs the first project settings script marked for settlement under the server account. Trust both the command and the checkout it uses. Importing a repository declaration with this flag opens the editor for review. Failed commands leave their output in Terminals. Pending jobs can resume after server restart. Reopening cancels pending jobs, and leaves a command that already started running. See execution and recovery.

Use **Settle thread** in the sidebar to unpin the thread and close scripts marked to stop, including busy ones, along with confirmed idle shells. Use the **Settled** filter and **Un-settle thread** to reopen it. Reopening does not restart closed terminals. For multiple threads, select them and use **Settle** or **Un-settle** in the selection bar or context menu. Each command runs separately. Cancel stops the remaining requests.

New and explicitly restarted thread terminals receive `T3CODE_PROJECT_ROOT` from the registered project. In an isolated worktree, `T3CODE_WORKTREE_PATH` points to that checkout. It is unset in shared threads. Both values are derived on the server, including for manually launched scripts.

Open **+ → Preview** in the inspector with a connected session granted `preview:operate`. New default pairings include it. Existing sessions retain their original scopes. Enter `localhost:3000` or choose a script’s `previewUrl`. The client connects directly to the paired private IP on that port. A remote service listening only on loopback needs a tunnel, which is not yet available. Open only trusted sites. Browser cookies and storage may be shared. Closing the preview leaves the service running. Select a viewport preset or enter a width and height. Rotate swaps the dimensions and Fit returns to the panel size. This simulates layout dimensions only.

Preview remembers the selected device, custom dimensions and aspect lock on this device for each thread and environment. **Fit** clears that preference. After reconnecting, enter an address to open a page again.

The right-panel **Terminal** tab uses NSH's native `Terminal` component backed by `PtyManager`, supporting interactive input, resize syncing, and terminal titles.

### Message and background result order

Your queued messages start before queued Worker results, Worker questions, scheduled tasks and other automatic messages, in the order you arranged them. A turn that is already running is not interrupted; use **Steer** to change it now. While a turn is handling your input, only results from Workers it started are added to it. Other results wait and are summarized afterwards. Approval requests still appear immediately.

### Attachment delivery and peer removal

Edit a queued message and choose Undo to restore its previous text while it remains queued. Quote an assistant response to add a comment or jump back to the original before sending. The sent text includes the quote and comment as Markdown. With automatic titles enabled, the first prompt or attachment can replace a placeholder title. Renaming the thread keeps your chosen title.

In the Web composer, a failed image upload keeps the preview and blocks sending until you retry or remove it. HTML code blocks offer a static preview. Mermaid and SVG blocks display source only. Use Open parent above a subagent’s composer to return to its parent thread.

The branch picker follows external checkouts even when **Changes** is closed. Its foreground subscription reads the local branch name and repository state without fetching from a remote.

In **New worktree thread**, choose a starting point and optionally enter a **new** branch name. Leave it blank for an automatic name. For a task spanning several repositories, choose a name available in every selected repository. Nested repositories start from their own HEAD.

To work directly on an existing local branch, deselect any nested repositories, select an unused local branch and leave the new name blank. Choose **Check out existing branch** after checking the displayed commit. **Create worktree** still creates a separate branch from that starting point. If the selected branch moves, choose **Refresh branches** and review the new commit before trying again.

To review a PR in a separate worktree, select **From pull request…** and enter its number or URL. Check the source repository and commit before creating the thread. C-Gear fetches the confirmed commit from a configured remote. If the head changes, refresh the preview and check it again. This creates a new local branch, leaves the original checkout alone and excludes nested repositories. C-Gear records the PR URL in the local Git branch configuration so that a custom review branch can still display the original PR.

For a GitHub PR with a known head commit, choose **Artifacts** to inspect reports for that revision. Expand a report for a static preview or source. Forgejo shows CI tasks and check links. A commit status alone cannot identify a workflow to rerun.

To bring a review branch up to date, open the PR in the thread header and refresh its details. If the local and remote commits differ, review the commit IDs and choose **Fast-forward worktree**. The update stops if you have local edits, untracked files, divergent commits or an active Git operation. The original project checkout stays on its current branch.

For a multi-repository worktree, open **Thread details → Check cleanup blockers**. Check again after editing files or changing branches. The report uses local Git references, so it cannot confirm what is currently on the remote. It never removes files or branches.

While **Changes** is subscribed, the server can fetch the current branch’s upstream using the server’s Git configuration. This requires a subscriber with operation access and a writable thread. Under **Settings → General → Git fetch interval**, set the environment-wide interval in seconds (default 30, 0 disables background fetch). The first fetch can start immediately. Idle and failing repositories refresh less often. Fetch updates tracking refs and leaves your local branch, staged files and `FETCH_HEAD` alone.

In **Changes**, choose **Review all** to page through the selected scope. Working Tree and Unstaged show tracked changes first, then include untracked files without staging them. The scan accepts up to 5,000 untracked files totaling at most 256 MiB. If the scan fails, review individual files or reduce the set and refresh.

In **Changes → Commit** or **Branch vs Base**, the file picker jumps to a path. **Next** and **Prev** move between groups of up to 32 files. The server pins the comparison to the commits used to build the file list. Refresh to include newer commits. For a modified text file, select it as the first file and choose **Show full file** to see unchanged lines. **Collapse context** restores the patch. Each version must fit within 1 MiB. For local changes, **Working Tree** compares HEAD with the file on disk, **Staged** compares HEAD with the index, and **Unstaged** compares the index with the file on disk. If the contents no longer match the patch, refresh before expanding. Large files load separately and show a truncation notice above 1 MiB.

Wait for **Saving locally…** to disappear before closing a tab. A storage warning means recent review edits may be lost on reload. **Changes** saves review comments, unfinished drafts and nearby source lines on this device. Forgetting an environment clears its review data. Older entries may be evicted as storage fills. Separate comments from other tabs are merged on save. Reopen the page to see them. Editing the same draft in two tabs keeps the last saved edit. Browsers without Web Locks can lose simultaneous updates.

Changes commits staged content by default. Enable **Stage all** for all changes, or open **Files to commit** and select individual files. This last option commits the full working copy of each selected file, including unstaged edits, and preserves other staged changes. Choose **Commit on new branch** to keep the current branch unchanged. The button follows the selected commit, push and PR action. The default branch prompt also offers this choice. The branch name comes from the first line of your commit message. For a combined PR action, C-Gear pushes the branch under its own name and uses it as the PR head. Check the remote configuration if the push stops after committing. If a later step fails, the new branch stays checked out.

An open PR with a known head commit shows its short ID. For a cross-repository PR, the Fork label identifies the source repository or owner when available. When the host reports a different commit, choose **Load new commits** to refresh the list. C-Gear pauses commit pagination while the update is pending. This action leaves local files and branches untouched.

During a commit, Changes shows the active Git hook and the latest output line when available. Avoid printing secrets in hooks. In Changes, use **Retry push** or **Retry PR** after a partial commit succeeds. These actions check the original branch and commit before continuing. If the connection dropped without a result, check the Git log and remote before repeating the action.

Use `cgear invite --read-only-with-terminals` only for a trusted viewer. It grants workspace reads and terminal observation **across the entire environment**, including file contents, thread history and terminal output. It cannot start, resize, clear, write to or close terminals. A session with just `orchestration:read` cannot list or observe terminals.

**Archiving or deleting a thread stops its terminals and discards their replay history.** Deleting a project does this for all its threads. Save needed output first. After restoring an archived thread, open a new terminal.

Use **Ctrl+Shift+T** (Mac **Cmd+Shift+T**) to reopen a closed inspector tab in its original thread. Terminal tabs stay out of this shortcut. If your browser reserves it, change “Reopen closed tab” in Settings.

Open **Files** from the inspector’s **+** menu to search file names, contents or ignored paths. Files larger than 1 MiB open as read-only previews. If a file changes again before you confirm an overwrite, review the new disk version before saving.

Expand a command in the work log to follow its output. The panel retains up to 64 KiB. In Plan mode, an assistant response with a proposed plan block offers Save. Existing files require confirmation. First-time saves require a filesystem that supports hard links.

Use Add project to browse a folder, select an existing project by its environment and path, or create a scratch project. In the command palette, enclose a phrase in double quotes to find matching messages in active projects. Select a message to jump to it. The sidebar filter menu groups projects by environment or folder path. Choose Manual and use the arrow buttons to reorder projects. Web saves this preference in browser storage. On narrow screens the sidebar and inspector open over the chat. Use Ctrl+[ and Ctrl+] (Cmd on macOS) to move through visited threads. History is kept for the current app session. In Settings → Projects, check the server and folder before renaming a project or changing its default model.

Ctrl-click a thread (Cmd-click on macOS) to select it together with the open thread. Shift-click to select a range of visible rows. On touchscreens, choose Select threads in the sidebar menu and use Range. Batch actions run one thread at a time. Cancel stops remaining actions and keeps completed changes. Delete requires confirmation.

Use the clock on a thread row or Snooze in the selection toolbar to hide threads until a preset or custom time. Open Snoozed to restore them early. These reminders stay on this device. A pending approval or new failure brings a thread back when the sidebar observes it. Forgetting a server clears its reminders.

Open the command palette with Ctrl+K (Cmd+K on macOS by default). Type `>` to filter actions or search for a setting to jump to its editor. Escape returns to the parent menu. Message results retain the identity of the connected server that returned them.

Notifications start off. Use Settings → General → Notifications or the sidebar bell to configure this device. In-app alerts work independently of desktop notifications and sound. Browser permissions and audio support vary by host.

Alerts for approvals, questions, secret requests, paused Topics and interrupted summaries come from the same items as **Needs You**, including requests in Workers you have not opened. Each event has one of three levels. Requests that block you, a Topic stopped by its auto-turn budget, and an interrupted summary with no re-summarize queued always alert. Completed runs and an interrupted summary whose re-summarize is already queued are quiet updates: an in-app alert, plus desktop and sound only when **Only when needed** is off. A Topic you paused yourself, Worker completions and retries never alert. Alerts show only thread and Topic titles, never request text, secret names or commands. Selecting one opens that exact request. Each device alerts once per request. Requests already pending when a device connects or reconnects are not announced again; find them in **Needs You**. Resolving a request on another device closes its alert here.

In Settings, search for “theme”. Select an Auto, Light or Dark tile to preview it. Apply saves the choice on this device. Revert discards the preview, and Undo restores the previous saved choice. The Theme dropdown saves immediately.

The **Style** row under Theme switches between **Clean**, the default neutral look, and **C-Gear**, a homage to the Pokémon Black and White handheld menu. C-Gear adds a frame with four cut corners (a top corner stays square where desktop window buttons sit), an LCD top row with the clock, Needs You count, connected servers and signal bars, and a bottom row with a thread-status pie, a running-thread meter and hexagon buttons for Settings, Pull Requests, Issues, notifications, the color theme, the command palette and servers. Those buttons replace the sidebar's bottom toolbar, which C-Gear hides. Neon hexagon clusters with callouts appear only on empty screens, dim hexagon fragments sit at the sidebar and right panel edges, and status dots become hexagons. The clusters and fragments breathe, a cluster with a nonzero count pings, the running meter ripples while threads run and the Needs You count pulses. All of this motion stops when the system asks for reduced motion. Dark mode follows the device's black screen, and light mode keeps the dark top and bottom rows. The style applies at once, is stored on this device and works with Auto, Light and Dark. It uses only c-gear's own mark and generic shapes, not the console's artwork or logo.

Search Settings for “keyboard shortcuts” to record shortcuts for the palette, settings, sidebar and history navigation. Escape cancels recording. Use Outside inputs to protect editing, and reset either conflicting shortcut to restore its default.

Use the deferred MCP tool `cgear_thread_import` to import conversation history into the current local project. Supply an optional continuation on creation or retry the same import with a prompt before the first local run. Open the original thread from the timeline divider when the source is available.

Search Settings for “Add MCP server” to edit stdio commands or HTTP endpoints on the selected server. Verify the target server before saving. Some sensitive fields are masked in the editor. The current API can return environment variables and headers in plain text.

Search Settings for “inherit model” and open Sources to inspect or reset a project override. New threads use the project override first, then the last model used for that project on this device, then the provider default. Resetting the override leaves existing threads unchanged.

Search for “protocol version” to reach connection diagnostics. Check session queries the selected server. Copy uses the NSH clipboard capability to write a report with credentials redacted. Review server addresses, session IDs and labels before sharing. Clear credential removes the local credential and requires pairing again.

In a conversation with at least two prompts, hover over the timeline marks to preview a turn. Focus the rail and use Home, End or the arrow keys followed by Enter to jump. Ctrl+F (Cmd+F on macOS) searches loaded messages.

Use **Choose files** in the attachment panel for documents and images up to 25 MiB each. Retry or remove failed documents before sending. Queue messages with attachments during an active turn. Steering only delivers text.

When unlinking a peer, check the remote sign-out result. If the peer did not confirm sign-out, revoke the session on that machine.

## Repository Layout

- `crates/cgear-contracts` — Shared domain IDs, `RuntimeMode` permissions, orchestration commands/events/projections, `ProviderAdapter` trait, and wire types (`src/contracts.ts` mirrors these verbatim).
- `crates/cgear-core` — SQLite persistence (`schema.sql`), `EventSink`, `Orchestrator`, `EffectWorker`, `SettingsStore`, `ShellStream`/`ThreadStream`, and startup recovery.
- `crates/cgear-workspace` — Git worktrees, VCS/Diff/Branches, hidden-ref checkpoints (`refs/cgear/checkpoints/*`), Forgejo/GitHub PR checks, comments, reviews and commits, jailed FS, and Unix PTY.
- `crates/cgear-provider-{pi,codex,antigravity,claude}` — Provider adapters for Pi, Codex, Antigravity and optional Claude Code.
- `crates/cgear-server` — Axum HTTP/WS server (`cgear` binary) with `tower-http` gzip/brotli compression and in-memory static asset caching, direct-IP pairing auth, `/mcp` JSON-RPC 2.0 orchestrator (`orchestrator_capabilities`, `delegate_task`, `task_status`, `tool_search`, `tool_call`, deferred `cgear_thread_*` & forge tools), cron scheduler, and `--web-dir` static hosting.
- `src/runtime/` — NSH client runtime (`rpcClient`, `environmentStore`, `supervisor`, `registry`, `storage`).
- `src/ui/` — NSH workspace UI (`Workspace`, `Sidebar`, `ChatHeader`, `Timeline`, `ChatComposer`, `ModelPicker`, `BranchToolbar`, `ApprovalBar`, `RightPanel`, `SubagentsTab`, `ChangesTab`, `FilesTab`, `TerminalTab`, `CommandPalette`, `SettingsDialog`).
- `assets/c-gear-icon-kit/` — Brand SVGs, web/PWA favicons, and iOS/App Store icon assets.

## Quick Start

### Install from GitHub Releases (v0.1)

- **Server (Linux `x86_64` / `aarch64`, macOS universal)**:
  ```sh
  curl -fsSL https://github.com/mimiqdev/cgear/releases/latest/download/install.sh | sh
  # Optional on Linux: also configure and enable ~/.config/systemd/user/cgear.service
  curl -fsSL https://github.com/mimiqdev/cgear/releases/latest/download/install.sh | sh -s -- --systemd
  ```
  The installer verifies `SHA256SUMS`, installs `cgear` to `~/.local/bin/cgear`, and installs the bundled Web UI to `~/.local/share/cgear/web` (`cgear serve` auto-detects it when `--web-dir` is omitted).
- **Mac App (direct download)**: Download `C-Gear-<ver>-universal.dmg` from [GitHub Releases](https://github.com/mimiqdev/cgear/releases) and drag **c-gear** into **Applications** (bundles the universal `cgear` server sidecar at `asset:/bin/cgear`).

See [docs/desktop-release.md](docs/desktop-release.md) for release signing, notarization, and the unified GitHub Actions workflow.

### Build from Source

### 1. Build `cgear` & Package the Web UI

```sh
cargo build --release --offline --bin cgear
nsh package . --target web -o .nsh/out/web
```

### 2. Start the Headless Server

```sh
./target/release/cgear serve \
  --host 0.0.0.0 \
  --port 7319 \
  --web-dir .nsh/out/web/c-gear \
  --project /abs/path/to/repo \
  --max-permission full-access
```

To enable Claude Code, add `--claude-bin "$(command -v claude)"` to `cgear serve` on a host with a configured Claude CLI. The picker reads model aliases and supported effort levels from the CLI initialization response. If it reports a signed-out first-party profile, run `claude auth login` on the host. Listing a model does not verify quota or access to that model. Use approval-required mode for interactive writes. This driver queues follow-ups and resumes the native session. It includes verified file paths for stored attachments and sends supported images and countable PDFs inline within a per-turn budget. Other documents require host file access. It loads the built-in C-Gear MCP endpoint and enabled custom HTTP or stdio servers over the CLI control channel. If setup fails, the prompt is withheld. Check server names and connectivity before retrying.

Pass `--agy-gemini-dir <DIR>` (or `CGEAR_AGY_GEMINI_DIR`) to reuse an authenticated Antigravity profile.

### 3. Pair a Browser or Peer Machine

**Use a trusted device.** The NSH client currently saves pairing credentials in plain text in browser `localStorage` or Linux `storage.json`. Anyone who can read that storage can use the credentials. Each environment has a separate credential entry so the client can reconnect after reload. Forgetting an environment removes its local entry. Revoke the session on the server to disable access. Devices that previously stored tokens inside environment profiles need a fresh invite and one new pairing after this update.

```sh
# Mint a one-time pairing code for a browser or desktop client
./target/release/cgear invite --max-permission full-access

# Mint a JSON payload with both code and serverPublicKey for end-to-end
# encrypted direct-IP pairing over plain HTTP/WS (paste into the pairing code field)
./target/release/cgear invite --max-permission full-access --json

# Inspect or revoke active sessions
./target/release/cgear status --json
./target/release/cgear doctor --json --strict
./target/release/cgear revoke <SESSION_ID>

# Pair with another cgear server for cross-machine delegation & handoff
./target/release/cgear peer-pair --host 192.168.1.20 --port 7319
```

Close running terminals before starting a thread handoff. If delivery is uncertain, the host retries on startup and every 30 seconds while the original session and peer link remain authorized and the thread is unarchived. You can also retry with the same destination server, project and mode. The source thread stays read-only. The local database stores the exported conversation and optional workspace bundle until confirmation or definitive refusal. A retry reuses the saved export and original handoff ID and preserves edits on an already adopted target. See handoff recovery.

Invite lifetimes (`invite --ttl-secs` and HTTP `ttlSecs`) range from 1 second to 30 days and default to 600 seconds. HTTP invites inherit the issuer’s scope and permission limits. Revoking a device through HTTP also closes its live WebSockets. CLI revocation is detected through database checks.

Headless `status` and `doctor` inspect an existing database read-only. Exit codes are 0 for success, 1 for failure (including warnings with `doctor --strict`), and 2 for invalid arguments.

Provider executable paths are host-controlled by default. To let trusted full-access administrators apply saved paths, start a full-access host with `serve --allow-provider-path-refresh` and explicitly refresh the provider after reviewing its path. This permits running programs on the host. Startup flags and `CGEAR_AGY_GEMINI_DIR` take precedence. Startup alone never applies saved paths. A failed refresh keeps the previous adapter.

Open `http://<HOST>:7319` in any browser (or run the native NSH client with `nsh run . --target linux`), enter the host, port, and one-time pairing code, and start working.

### 4. Zero-Downtime Rebuild & Restart (`systemd --user`)

Before deploying the new composer, save any unsent drafts you need. Draft keys now encode the environment and thread as a JSON array. Previous draft keys and text-only stash entries are not migrated. Restore and copy any old stashes before updating. Ctrl+S (Cmd+S on macOS) now stashes text and ready attachments together. A quoted snippet reopens as editable Markdown.

After restart, interrupted ordinary messages are not automatically resent. An unclaimed prompt stays in the held queue for explicit resume. Active goals and delegated tasks have separate recovery rules.

When running under `cgear.service`, rebuild and cleanly restart with:

```sh
./scripts/restart-server.sh
```

## Verification

Run focused checks for routine edits following [AGENTS.md](AGENTS.md). Use the full commands below at integration milestones. For end-to-end verification, follow the [isolated verification guide](.agents/skills/verify/SKILL.md) to launch a temporary instance before running the driver.

```sh
node scripts/check-repo.mjs
cargo test --offline --workspace -- --test-threads=1
nsh check && nsh test
node .agents/skills/verify/scripts/drive.mjs
```

## License

Available under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE).
