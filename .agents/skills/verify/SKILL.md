---
name: verify
description: "Verify c-gear end to end from the user's perspective: launch an isolated cgear-server + packaged NSH Web UI, run doctor checks, drive real pairing/providers/chat/VCS/settings/goal-recovery flows, capture persistent proof artifacts, and tear down cleanly. Use whenever verifying c-gear server or UI changes before declaring done."
---

# Verify c-gear

Primary surface: **cgear-server HTTP/WS/MCP API + packaged NSH Web UI** (`target/release/cgear` serving `.nsh/out/web/c-gear`), plus the `cgear-server` CLI (`invite`, `status`, `revoke`, `peer-pair`).

## Isolation Rule (Mandatory)
The user runs a live `cgear.service` on `0.0.0.0:7319` backed by `~/.local/share/cgear/cgear.db`. **Never** drive, mutate, or kill port `7319` or `~/.local/share/cgear` during verification. Always launch an isolated verification instance with a fresh temporary `--data-dir` and an ephemeral loopback port (`127.0.0.1:<free-port>`).

## Launch
Ensure binaries and Web UI are built once:
```bash
cargo build --release --offline --bin cgear
nsh package . --target web -o .nsh/out/web
```
Start an isolated instance:
```bash
DATA_DIR="$(mktemp -d /tmp/cgear-verify-XXXXXX)"
PORT=17319 # or any free port chosen by the driver
./target/release/cgear --data-dir "$DATA_DIR" serve \
  --host 127.0.0.1 --port "$PORT" \
  --web-dir .nsh/out/web/c-gear \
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
- `target/release/cgear` binary and `.nsh/out/web/c-gear/index.html` exist.
- `GET /` returns `200`, `text/html`, and `cache-control` containing `no-cache`.
- `GET /api/environment` returns `200` with `environmentId`, `protocolVersion`, and provider descriptors (`pi`, `codex`, `antigravity`).

## Drive
Run the end-to-end isolated verification driver:
```bash
node .agents/skills/verify/scripts/drive.mjs
```
With Chromium configured, run `node .agents/skills/verify/scripts/drive.mjs --routes` to pair once, add and promote a second loopback route in Settings, reload, block the preferred address and verify fallback to the original server.

With Chromium configured, run `node .agents/skills/verify/scripts/drive.mjs --re-pair` to check a second loopback port through an isolated proxy, including rejected pairing, session replacement, draft retention, reload and an offline/online transition with WebSocket ping, pong and cursor resubscription.

The driver exercises the real user path on an isolated server:
1. Launches a fresh isolated `cgear-server` on an ephemeral port with a fresh `--data-dir` and temp git repo project.
2. Runs `doctor.mjs` against the launched instance.
3. Mints a real one-time pairing invite via `cgear-server --data-dir ... invite --json` and exchanges it via `POST /api/pairing/exchange`.
4. Checks the seeded project and command receipts for thread creation, rename and pin. Creates a branch, checks the current branch, discards a file edit and verifies its contents on disk. Reads settings and creates a web invite.
5. Uses a synthetic Pi with held prompts and disables the other provider executables. Sends an ordinary message and a goal, replays the ordinary command after restart to check its receipt and single delivery, checks that only the goal reuses its original Pi session file and verifies that the goal remains active with a server-created agent run. Checks older pages one item at a time, then archives, restores and deletes that isolated thread and replays its deletion receipt. Provider completion, thread forks, MCP configuration, scheduler changes and session management require separate checks.
6. Tears down ONLY the PID(s) it started and removes the temp `--data-dir`.

## Composer browser check

Set `CGEAR_VERIFY_BIN` to the absolute path of an isolated test build to override the default release executable. Set `CGEAR_VERIFY_WEB_DIR` to the absolute directory containing the packaged index.html to verify a separate build. The composer check simulates Chinese composition via CDP, checks Enter and draft recovery after reload, injects a single 503 on model refresh and verifies retry and draft preservation.

Run `node .agents/skills/verify/scripts/drive.mjs --composer` separately for the packaged Web UI. It uses the same isolated launch and doctor checks, pairs through Chromium, creates a thread and checks the first Mod+S stash and single-entry restore. The simulated Pi catalog includes Alpha and Beta. Check that High and Low effort choices survive switching and page reload without sending the draft. It restores two drafts in reverse order, checks that existing text survives, and uses eight temporary files to exercise arrow navigation, Tab, Enter and Escape without dispatching a message. It checks that Enter accepts /goal, ArrowDown and Tab select /compact, and Escape preserves the prefix with focus in the editor and no message sent. It then resizes in both directions and tests whether the editor and Send button can receive pointer events at their centers without sending a message. Check mixed-stash.png for a thumbnail and document count after reloading. Restoring checks authenticated HEAD metadata, the CSV and image chips, draft text and editor focus. The driver also checks a failed image upload, preview button and Ctrl+wheel zoom, reset, Escape focus restoration to the keyboard opener and retry. Inspect the three mention and six resize screenshots and `summary.json` in the printed evidence directory. Any failed check exits nonzero.

This optional mode needs Node-resolvable `playwright-core` and its Chromium. Set `PLAYWRIGHT_CORE` to an absolute module directory or `CHROMIUM_PATH` to an installed Chromium executable when using standalone installations. The default API run does not load Playwright.

For deeper multi-host PeerLink / Handoff / PTY / Checkpoint proofs, also run:
```bash
node scripts/verify-mvp.mjs
node scripts/verify-dual-host.mjs
```

## Evidence
Every run of `drive.mjs` writes persistent proof artifacts to:
```
.agents/skills/verify/.evidence/<timestamp>-<uuid>/
  ├── summary.json        # pass/fail table, latency, provider counts, feature checks
  ├── doctor.json         # read-only doctor output
  └── server.log          # captured stdout/stderr of the isolated cgear-server
```
## Claude Code browser check

Run `node .agents/skills/verify/scripts/drive.mjs --claude` with the browser setup above, Python 3 and a real `claude` on PATH. The wrapper uses a temporary HOME and CLI profile, a placeholder key and a loopback SSE fixture. Check the CLI-derived model list and effort levels in the provider response and confirm account fields are absent. The attachment probe uploads a synthetic PDF, a PNG and text via HTTP and checks the model request for media blocks and the readable file reference. Inspect both approval screenshots. Each write must wait for a decision. After settlement, denial leaves the file absent and approval creates it with the expected contents. Each write thread must contain one assistant reply and no pending requests. Approve the third thread’s catalog and delegation requests. Verify one completed catalog result contains the Claude driver, one synthetic Pi task returns to the resumed parent and only the original prompt appears as a user bubble. Exercise native resume separately with `cargo test --offline -p cgear-provider-claude --test adapter -- --include-ignored --test-threads=1`.

## Handoff browser check

Run `node .agents/skills/verify/scripts/drive.mjs --handoff` with the same browser setup. The synthetic Pi first imports a transcript through MCP and checks that its continuation receives both entries exactly once. Inspect `import-divider.png` and the jump to the source thread. The driver then seeds an incoming restricted thread through the isolated HTTP API, cancels takeover in the header, verifies the handoff form is blocked, then confirms takeover in the dialog. Inspect `handoff-limited.png`, `handoff-end.png` and the recorded server-side origin and runtime mode checks. The fixture pairs the isolated server with a temporary loopback peer that responds with HTTP 503 on first delivery. Inspect `handoff-unknown.png` and check that Retry confirms the original handoff ID. Run `CGEAR_VERIFY_HANDOFF_AUTO=1 node .agents/skills/verify/scripts/drive.mjs --handoff` to leave the dialog untouched and verify the next 30-second sweep instead.

**Proof standards:**
- Exercise the real HTTP/WS/CLI user path (never internal DB setters).
- Verify side effects (DB persistence across restart, real git branch/discard on disk, HTTP headers).
- Proof artifacts survive teardown in `.agents/skills/verify/.evidence/` (gitignored).

## Cleanup
- `drive.mjs` tracks its exact child PID and sends `SIGTERM` (escalating to `SIGKILL` only on that PID if needed) inside a `finally` block, then removes `/tmp/cgear-verify-*`.
- **Never** run `pkill cgear-server` or kill processes by name during verification — that would kill the user's live `cgear.service`.
- Cleanup removes temporary data dirs and processes only; `.agents/skills/verify/.evidence/` is preserved.

## Helpers & Feature Map
- [scripts/doctor.mjs](scripts/doctor.mjs) — read-only instance health & header/provider check.
- [scripts/drive.mjs](scripts/drive.mjs) — isolated end-to-end user-journey driver + evidence recorder.
- [features/README.md](features/README.md) — maintained user-facing feature map.

### PR review worktree

Run `node .agents/skills/verify/scripts/drive.mjs --script-lifecycle` with the isolated browser setup above. Verify setup fails with exit 17, Open terminal selects that session, Retry setup runs exactly once, two manual runs share an idle shell, and settling writes the marker only in the linked checkout. Use only disposable projects and settings for this test.

Run `node .agents/skills/verify/scripts/drive.mjs --pr-worktree` with the isolated browser setup above. The test creates a temporary Git repository and uses a simulated GitHub response and local upload-pack for PR #32. Verify checkout, refusal with an untracked file, and explicit fast-forward after removing that fixture file. The original checkout must remain on main. Keep the Remote filter open while adding and deleting local tracking refs and verify the list follows both changes. Move an unused branch after selection, verify checkout stops, then refresh and select it again. Compare local branch IDs and the original checkout before and after.

### Concurrent approval

The `worktree-pr-preview` check opens the project context menu, looks up #31, checks the source fork and commit, and cancels before checkout. The `pr-artifact` check expands a report for the selected commit and switches from static HTML to source. The `pr-source` check verifies the source fork label against the simulated GitHub response. The `pr-new-head` check changes only the simulated host’s head commit after loading a full commit page. Verify that pagination pauses, the original page remains readable and **Load new commits** replaces it.

The `terminal-find-source` check prints a relative path from a restarted shell, follows the Find result and verifies the editor selection at line 2.

The `task-folder-branch` check enters an invalid name, corrects it, then compares the returned workspace binding with Git’s symbolic HEAD in the selected checkout.

The isolated server uses a temporary copy of `fixture-gh.cjs` through `CGEAR_GH_BIN`. The approval driver attaches an invalid-domain remote to its temporary checkout, verifies PR comment pagination, a WebSocket CI update while the second page stays open, reviews, independent thread and reply cursors, outdated line suppression and commits, then changes branches outside the UI and checks that the dialog closes. The title menu test intercepts the PR creation POST, checks the confirmed source and base, and returns a simulated conflict. Cancel both default branch push prompts and check that no write is posted. Extend a review range with Shift+Down after cancelling a comment in each diff layout. A temporary pre-commit hook holds the commit open for two seconds to verify progress, elapsed time and push-only retry. It also verifies status updates over WebSocket without further HTTP reads, comparing a conflicted draft and cancelling reload, scrolling past the first 100 file matches, dragging selected inspector tabs as a group and resizing two live terminal panes before resetting their heights. These checks do not require a hosted repository or a GitHub account.

The approval driver checks the preview east handle with ArrowRight, Shift+ArrowLeft and a pointer drag. It reads iframe dimensions and verifies the page does not reload. The approval driver edits README.md and switches branches and commits in its temporary Git repository. It checks that Changes updates within two seconds per step and observes no status requests for 1.8 seconds after closing the inspector. The same temporary repo supplies 56 local branches across two pages and one remote-tracking ref. The driver checks the Remote filter, searches for café using CAFE and verifies Escape returns focus to the branch trigger. During the first pending approval, the driver changes README.md in both the temporary project and a nested Git repository. After settlement it checks that each change appears once and selecting the nested repository hides the root patch. It switches to turns 0–1 and checks that the filter persists, then requests 1–1 and 0–2 to confirm the empty response and HTTP 400 respectively. The workspace portion also checks modifier selection, cancelling a two-thread deletion without sending a delete command, and Shift range selection followed by pinning. Both pinned timestamps are checked against the isolated server. The driver then checks invalid snooze duration, focus after cancellation, immediate reopening, local shelf persistence after reload and manual restoration. The same run checks theme preview, revert, apply, undo, emulated system appearance, and an explicit preference after reload. It also records shortcuts, cancels with Escape, verifies conflict warnings, resets one binding and reopens the palette after reload. The driver checks Escape in the theme submenu, direct focus in the settings editor, and shared in-app alert preferences. Desktop alerts and sound remain off. The driver opens a second background request without answering it and checks that Escape closes the bell menu without interrupting the run. The MCP form check uses a synthetic command name on the isolated server, checks required-field focus and creation, then cancels and confirms removal. It does not launch an MCP process.

Run `node .agents/skills/verify/scripts/drive.mjs --approval` with the Chromium setup above. The `sidebar-settlement` and `sidebar-settled-filter` checks verify settlement across reload, filtering and reopening. The `file-quote-range` check opens a draft reference, verifies the exact two-line editor selection and restores the previous draft. The `file-entry-filter` check switches between Images and Folders without changing the query. The `file-search-syntax` check compares the actual highlighted rectangle with the matched text after an emoji. The `file-search-gutter` check loads line 100000 in the second window and measures the line number and preview columns across both groups. The `task-folder-inspection` check reads a clean checkout from Thread details, edits its temporary file and verifies that refreshing reports the changed repository and preserves the edit. The `review-write` check holds the environment review lock while submitting a comment in a second page. It releases the lock and waits for local writing to finish before closing the page. The `terminal-alternate` check enters DEC 1049, overwrites one character by moving the cursor, disconnects the primary socket and checks the same pane after reattachment. Returning to the main screen must preserve its cursor and earlier output. The `terminal-evicted-screen` check evicts the DEC 1049 entry from two real PTYs and checks screen mode on both replacement frames and the active observer excerpt. The `terminal-query-replay` check requests a cursor position from a real PTY, then remounts its pane twice and expects exactly one reply. The `branch-only` check switches the checkout with Changes closed and verifies both the branch frame and footer. The adjacent `changes-pause` check verifies that detailed status stays unsubscribed. The `panel-touch-selection` check uses a separate 390px Chromium touch context. Long-press Files, add Peers and close both without switching away from Changes. Reopen both via the plus menu. The `review-file-window` check uses an isolated branch with 33 files. Expect the metadata request followed by groups of 32 and 1 with no whole-commit patch request. The `review-contents` check modifies the checkout after loading the commit, expands unchanged lines from the original commit and collapses them again. The `review-untracked` check opens Review all, checks the tracked request and its token-based completion, then verifies the new file on the next page and an empty staging area. The `review-working` check partially stages one file, verifies each of the three workspace scopes and changes the disk version before expansion to check the stale patch warning. The `review-cache` check returns to the first group without fetching patches, changes one file’s Git attributes and expects a single file request. The `review-storage` check opens a second page in the same isolated browser context and verifies the unsent comment and relocated three-line range. For `review-pages`, save the comment in that page and quote the same range in the original page. A fresh page should show both entries. The `preview-restore` check sets a locked 415 × 528 viewport and disconnects. Verify no page opens until explicit navigation and the next page uses the saved dimensions and lock. The `git-fetch-interval` check turns automatic fetching off and restores 30 seconds on the isolated server. Check `delegated-fold.png` for the collapsed result under its original parent turn. Two independent browser sessions submit the same approval through WebSockets. The driver holds the first answer until both submit, then checks for one accepted receipt and one rejection, both cards closing, an idle thread and a single synthetic Pi answer. The same thread then grows to 18 turns. Verify rail visibility, the seventh preview in timeline-preview.png, Home and Enter revealing the first turn, and search for the final turn with Escape returning focus to the editor. With search open, the driver switches an HTML preview to source and checks that Escape closes only the preview. The driver also adds and removes a citation comment while searching, checks initial title derivation and a manual rename, then verifies queued edits and Undo by reading the same run back from the server. The isolated HTTP checks verify literal paths after aggregate patch truncation and UTF-16 search ranges with nested ignore rules. The Changes checks append 6,000 lines in the temporary repository, scroll both diff modes to the last line and check that fewer than 200 sample lines are mounted. In each mode, Shift-click from sample 5996 through 5998 and verify the quoted annotation includes the exact three-line range. Inspect thread-details.png for the Lineage popover. The driver opens the subagent list from the header, checks collapsed previous agents after cancellation and follows a fork back to its parent. Inspect subagent-main.png for the model, effort and Open parent action. The driver returns to the parent and checks that two stop clicks issue one cancellation. Inspect delegated-result.png for a completed child opened in the inspector. The driver verifies a single structured result with the original parent run and child sender, a title without internal IDs, no user bubble and expandable content. Inspect command-output.png for the synthetic Pi tail. The check verifies a single subscription and release on expand and collapse. It saves a proposed plan in the temporary workspace, cancels a second save at the conflict prompt and compares the file digest. It then checks an exact phrase against the server and the message rendered after a palette jump, dismisses both drawers at 390px, restores the desktop width and checks the active control at the end of navigation history. Ctrl+[ and Ctrl+] must each move one step. The driver creates a thread in a same-name scratch project, verifies its project ID, renames that project in Settings and reloads the page to check persistence and isolation. Inspect sidebar-mobile.png for the order menu at 390px. The driver checks the Manual selection, Esc dismissal, project reordering and the resulting order after a desktop reload. It also seeds a model override in the isolated project, creates a thread, checks keyboard focus in settings search and resets the override while preserving that thread. The diagnostics checks refresh providers, verify the paired session, intercept clipboard writes inside the browser to check redaction and cancel credential clearing before reloading. The held queue check combines two sibling results and keeps the human message editable. Inspect `delegated-cohort.png` for the subagent list. Screenshots are saved with the isolated run.
