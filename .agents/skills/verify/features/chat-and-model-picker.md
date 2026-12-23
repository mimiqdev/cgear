# Chat, Timeline, ModelPicker & Composer

Check `delegated-fold.png` for the collapsed result under its original parent turn. The approval driver holds a queue with one human follow-up, completes two sibling tasks and opens the combined result in the inspector. Check `delegated-cohort.png` for one editable human row and a single notification.

## Sub-features
- Expand a delegated result in the timeline or open its child in the inspector. Successful consecutive results from the same parent turn share a collapsed group. Queued automatic deliveries stay outside the editable composer queue.
- Thread creation (`shared` or `worktree`), inline rename, pin/unpin, archive, and fork from any completed run.
- Two-column searchable `ModelPicker` (left provider rail, right search + `Recent` + compact rows) and dynamic effort selector (`thinking` / `reasoningEffort` / `thought_level`).
- `@` file mention autocomplete, image/file attachment chips, message citations (`Quote`), and `/goal` / `/compact` commands.

## How to get to it (user POV)
- Click `+` next to a project in the Sidebar to start a thread (`full-access` by default on full-access hosts).
- Click the borderless model trigger in the bottom Composer bar to open the two-column `ModelPicker`.
- Type `@` for workspace file suggestions, or click the `paperclip` icon to attach a file or image.

## Driving it with scripts/drive.mjs
- `scripts/drive.mjs --approval` dispatches a child through HTTP and checks the parent notification, title, expansion and inspector in Chromium. See `delegated-result.png`.
- `scripts/drive.mjs` exercises `threadCreate`, `threadUpdate` (rename + pin), and `runSendMessage` with a `/goal` prompt via `POST /api/rpc/dispatch`.
- `scripts/drive.mjs --composer` checks the packaged browser composer, first stash, single and multiple draft restore, mention keyboard navigation and Send hit testing on resize. See [browser setup](../SKILL.md#composer-browser-check).
- `nsh test` verifies NSH UI pairing, model/effort helpers, and runtime stream reducers.
- `node scripts/check-repo.mjs` guards against `<Dialog>` + `<Scroll class="flex-1">` 0px collapse regressions.

## Gotchas
- Inside any NSH `<Dialog>`, a `<Scroll class="flex-1">` MUST live inside a container with a definite `style={{ height: ... }}` (not just `maxHeight`), otherwise Yoga collapses the list to 0px.
