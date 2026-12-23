# Workspace Git, Branches, Discard & Files

The stacked-retry check uses a temporary local bare remote. It checks the original commit ID and keeps later staged work out of the retry.

The approval driver opens Files from the inspector plus menu, searches for PreviewTarget after Chinese text and an emoji, and checks the original byte count, preview limit and read-only editor.
The same check modifies a small file twice on disk while editing. The first overwrite must show the new conflict and keep the draft. The second confirmation saves the reviewed draft.

## Sub-features
- Git status, staged/unstaged/untracked diffs, stage/unstage, commit, and two-step per-file discard.
- Local branch listing, branch switching, and new branch creation.
- Hidden-ref turn checkpoints and safe rollback.
- Jailed remote file browser, search, and jump-to-file from Timeline path chips.

## How to get to it (user POV)
- Toggle the right Inspector panel (`panelRight` icon in `ChatHeader`).
- Use the `Changes` tab for branch switching, diffs, staging, discard, and checkpoints; use `Files` to browse/edit files.

## Driving it with scripts/drive.mjs
- `scripts/drive.mjs` creates a temporary git repo, checks out a new branch (`POST /api/threads/:id/vcs/checkout`), verifies `GET /api/threads/:id/vcs/branches`, writes a dirty edit, and verifies `POST /api/threads/:id/vcs/discard` restores the file on disk.

## Gotchas
- Discard refuses path traversal (`..`, symlinks outside repo) and refuses deleting nested `.git` repositories.
- Large RPC/handoff payloads depend on `DefaultBodyLimit::max` on `/api/rpc/dispatch` (25 MiB) and `/api/peer/handoff/receive` (80 MiB).
