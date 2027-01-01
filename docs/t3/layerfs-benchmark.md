# C-Gear Workspace Backend Benchmark (`GitWorktreeBackend` vs `LayerfsBackend`)

Repeatable ADE benchmark (B1–B6) comparing native Git worktrees against `layerfs 2.0.2` on Linux FUSE (`ext4`), driven by [`scripts/bench-workspace-backends.mjs`](../../scripts/bench-workspace-backends.mjs).

## Headline Verdict

- **Where LayerFS (`2.0.2`) wins clearly**:
  - **Disk deduplication & CoW scaling (B3)**: at `N=8` warm workspaces, total LayerFS store footprint is **9.67 MiB** (**+0.79 MiB** cumulative delta above pre-B3 baseline) vs **218.03 MiB** for 8 warm Git worktrees (**+27.25 MiB/workspace**) — **22.5× smaller total** (note: part of the base store reduction reflects chunk compression on JS text; see methodology note below).
  - **Turn-boundary checkpoint capture (B5)**: `layerfs workspace commit` is **12.0 ms** (p95 **13.2 ms**) vs **18.8 ms** (p95 **20.9 ms**) for Git hidden-ref capture on 5 edited files, with tighter tail latency.
  - **Single-agent warm test startup (B2 & B3 `N=1`)**: LayerFS matches Git worktree end-to-end on B2 (**62.9 ms**, p95 **63.3 ms**, vs Git **62.9 ms**, p95 **101.9 ms**; **60.0 vs 67.1 ms** in the separate `--json` run) and beats warm Git worktree on `N=1` fan-out (**29.4 ms** vs **39.6 ms**), because `layerfs 2.0.2` cut `workspace mount` from `47.8 ms` to `18.3 ms` while keeping ignored `node_modules/` copy at `0 ms`.
- **Where native Git worktree wins on this medium fixture**:
  - **Cold first workspace (B1)**: `14.8 ms` vs `359.8 ms` (one-time `project init` takes `262.9 ms`).
  - **Warm workspace creation without ignored cache (B1)**: `14.8 ms` vs `28.5 ms` (`branch fork` `9.8 ms` + `workspace mount` `18.3 ms`).
  - **Multi-agent fan-out wall clock (B3 `N=4`, `N=8`)**: `18.8 / 48.5 ms` (`N=4`) and `28.7 / 68.8 ms` (`N=8`) bare/warm on Git worktree vs `68.4 ms` and `115.1 ms` on LayerFS.
  - **Filesystem metadata / search pressure (B4)**: FUSE adds `+2.4 ms` (+44%) on `rg`, `+7.7 ms` (+131%) on Node recursive file walk, and `+1.7 ms` (+35%) on `git status --porcelain` median, with higher p95 tail (`17.1 ms` vs `5.5 ms` for `git status`).
  - **Rollback (B5)**: Git in-place rollback (`read-tree --reset -u` + `clean -fd`) is `8.1 ms` vs LayerFS immutable snapshot swap (`unmount` + `branch fork --at` + `remount`) at `41.4 ms`.
  - **Teardown (B6 `N=8`)**: essentially tied (`48.4 ms` Git vs `50.0 ms` LayerFS, zero leftovers and zero daemons).

## Test Environment

Measured on `2027-01-01` (UTC `2027-01-01T02:01Z`):

- **OS / Kernel**: `linux 7.0.0-42-generic x64` (kernel `7.0.0-42-generic`)
- **CPU / RAM**: AMD Ryzen 9 7945HX with Radeon Graphics (8 cores, 27.9 GiB RAM, host load `1.41, 0.75, 0.42`)
- **Filesystem**: `ext4` on `/` (non-`tmpfs` exclusive run subdirectory created under `$HOME/.cache/cgear-bench-<pid>-<ts>-<hex>`)
- **Tooling**:
  - Node `v26.15.1`
  - `git version 2.53.0`
  - `ripgrep 16.0.0 (rev 669cb4c755)`
  - `layerfs 2.0.2` (`/home/mrtoniliu/.local/bin/layerfs`, isolated `LAYERFS_ROOT` per run; `workspace unmount <workspace>` takes no `--discard` or `--force` flags in `2.0.2`)

## Fixture Description

Generated deterministically by `scripts/bench-workspace-backends.mjs`:

- **Tracked source files**: **200 files** exact
  - 5 root files: `.gitignore`, `package.json`, `README.md`, `test.mjs`, `src/index.js`
  - 13 nested modules (`src/mod-00`..`src/mod-12`) × 15 `.js` files each (195 files)
  - Exactly **14** occurrences of `CGEAR_BENCH_TOKEN` (`src/index.js` + 1 file per module), verified on every B4 search iteration
- **Ignored cache (`node_modules/`)**: **500 files**, **25.38 MiB** (`26,613,387` bytes)
  - `node_modules/pkg/{package.json,index.js}` (imported by `test.mjs`)
  - 18 synthetic dependency packages (`dep-00`..`dep-17`, 498 files total, ~54 KiB deterministic JS-like text each)
- **Test script (`test.mjs`)**: imports `./node_modules/pkg/index.js` and `./src/index.js`, asserts expected computed values, and prints `PASS`. The harness explicitly verifies that `node test.mjs` **fails** before `node_modules/` exists and **passes** with it.
- **Cleanliness & rollback verification**: `git status --porcelain` is verified empty before `layerfs project init` and after Git B5 rollback; LayerFS B5 rollback verifies original bytes on all 5 edited files plus `layerfs workspace status` returning an array `changes` with length `0`.

## Reproduce

```bash
PATH="$HOME/.local/bin:$PATH" node scripts/bench-workspace-backends.mjs --runs 3
```

Optional flags: `--json` (machine-readable report including raw per-run samples), `--runs <n>` (default `3`), `--work-dir <parent-dir>` (parent directory under which an exclusive `cgear-bench-*` subdirectory is created; the parent itself is never deleted), `--keep-temp`.

If `layerfs` is unavailable on `PATH` or `~/.local/bin`, the script skips the LayerFS column cleanly with a note.

## Results (B1–B6, `layerfs 2.0.2`)

Primary run: `PATH="$HOME/.local/bin:$PATH" node scripts/bench-workspace-backends.mjs --runs 3` (alternating backend order: `git -> layerfs`, `layerfs -> git`, `git -> layerfs`; B4 collects 10 iterations per run = **30 samples per backend**). Timings show **median (p95)** across runs; disk usage uses `du -sk -x` (1 KiB allocated blocks on `ext4`, never traversing FUSE mountpoints).

| Benchmark | Metric | Git Worktree | LayerFS (`2.0.2`, FUSE) |
| --- | --- | --- | --- |
| **B1** First Tool Call | Cold (includes `project init`) | 14.8 ms (p95 14.9) (same baseline†) | 359.8 ms (p95 360.5) (`init` 262.9 ms) |
| **B1** First Tool Call | Warm (subsequent workspace) | 14.8 ms (p95 14.9) (same baseline†) | 28.5 ms (p95 30.6) (`fork` 9.8 + `mount` 18.3 ms) |
| **B2** First Green Test | Total (create + cache + `test.mjs`) | 62.9 ms (p95 101.9) (`copy` 24.1 ms) | 62.9 ms (p95 63.3) (`copy` 0 ms, `test` 34.0 ms) |
| **B3** Fan-Out (`N=1`) | Wall clock (bare / warm) | 14.5 / 39.6 ms (retries: 0) | 29.4 ms (p95 31.4) |
| **B3** Fan-Out (`N=1`) | Disk usage (`du -sk`) | bare 0.85 MiB / warm 27.25 MiB | store 8.96 MiB (delta 0.09 MiB) |
| **B3** Fan-Out (`N=4`) | Wall clock (bare / warm) | 18.8 / 48.5 ms (retries: 0) | 68.4 ms (p95 72.0) |
| **B3** Fan-Out (`N=4`) | Disk usage (`du -sk`) | bare 3.39 MiB / warm 109.02 MiB | store 9.23 MiB (delta 0.34 MiB) |
| **B3** Fan-Out (`N=8`) | Wall clock (bare / warm) | 28.7 / 68.8 ms (retries: 0) | 115.1 ms (p95 125.0) |
| **B3** Fan-Out (`N=8`) | Disk usage (`du -sk`) | bare 6.78 MiB / warm 218.03 MiB | store 9.67 MiB (delta 0.79 MiB) |
| **B4** Search & Status | `rg` `src/` (30 samples) | 5.4 ms (p95 7.0) | 7.8 ms (p95 14.0) |
| **B4** Search & Status | Node walk `src/` (30 samples) | 5.9 ms (p95 7.6) | 13.6 ms (p95 17.3) |
| **B4** Search & Status | `git status --porcelain` (30 samples) | 4.9 ms (p95 5.5) | 6.6 ms (p95 17.1) |
| **B5** Checkpoint & Rollback | Capture (5 edited files) | 18.8 ms (p95 20.9) (hidden ref) | 12.0 ms (p95 13.2) (`workspace commit`) |
| **B5** Checkpoint & Rollback | Rollback to clean baseline | 8.1 ms (p95 9.6) | 41.4 ms (p95 42.0) (`unmount` + `fork --at` + `remount`) |
| **B6** Teardown (`N=8`) | Remove all 8 workspaces | 48.4 ms (p95 51.0) (retries: 0, leftover: 0) | 50.0 ms (p95 50.0) (leftover mounts: 0, daemons: 0) |

† Git Worktree has no `project init` phase, so both B1 rows display the same single B1 baseline.

### Repeatability Check (Separate `--json` Run)

A separate 3-run `--json` execution (`2027-01-01T02:01:42.177Z`, load `1.46, 0.77, 0.43`) reproduced the primary table closely:

- **B1**: Git `15.05 ms` vs LayerFS cold `345.62 ms` (`init` `257.71 ms`, `home`+`store` `20.70 ms`) / warm `29.55 ms` (`fork` `10.19 ms`, `mount` `18.78 ms`, `read` `0.29 ms`).
- **B2**: Git `67.09 ms` (`create` `14.59` + `copy` `25.74` + `test` `27.96 ms`) vs LayerFS `59.99 ms` (`fork` `9.86` + `mount` `18.17` + `test` `31.96 ms`).
- **B3 `N=8`**: Git bare `30.09 ms` (`6.78 MiB`) / warm `70.18 ms` (`218.03 MiB`) vs LayerFS `118.45 ms` (store `9.66 MiB`, delta `0.79 MiB`).
- **B4** (30 samples): `rg` `5.47` vs `7.32 ms`, Node walk `5.58` vs `11.78 ms`, `git status` `4.70` vs `6.37 ms` (p95 `9.41` vs `16.75 ms`).
- **B5**: Capture `18.93` vs `12.33 ms`; rollback `9.85` vs `42.79 ms`.
- **B6**: Git `49.06 ms` vs LayerFS `47.17 ms` (`leftoverMounts: 0`, `leftoverDaemons: 0`).

### Delta vs Earlier `layerfs 2.0.1` Measurement (Same Host)

Measured on the same machine and fixture before upgrading to `2.0.2` (idle load `0.27, 0.23, 0.34`):

| Metric | `layerfs 2.0.1` | `layerfs 2.0.2` | Change |
| --- | --- | --- | --- |
| **B1** Warm (`fork` + `mount`) | 59.0 ms (`mount` 47.8 ms) | 28.5 ms (`mount` 18.3 ms) | −30.5 ms (2.1× faster) |
| **B2** First Green Test | 90.6 ms | 62.9 ms | −27.7 ms (1.4× faster) |
| **B3** `N=4` wall clock | 186.5 ms | 68.4 ms | −118.1 ms (2.7× faster) |
| **B3** `N=8` wall clock | 356.7 ms | 115.1 ms | −241.6 ms (3.1× faster) |
| **B5** Rollback | 73.3 ms | 41.4 ms | −31.9 ms (1.8× faster) |
| **B6** Teardown (`N=8`) | 62.2 ms | 50.0 ms | −12.2 ms (1.2× faster) |

`B1` cold `init` (`262.2` vs `262.9 ms`), `B4` FUSE metadata timings, and `B3` store disk usage (`9.78` vs `9.67 MiB`) stayed broadly similar between `2.0.1` and `2.0.2`.

## Methodology & Honest Tradeoffs

1. **Why LayerFS B3 base store is `8.96 MiB` for a `25.38 MiB` `node_modules/`**:
   LayerFS compresses text objects stored in its SQLite store. In a separate sanity probe on `2.0.1` using `1.3 MiB` of incompressible random base64, the LayerFS store occupied `1.4 MiB` (~1:1). The **compression-independent deduplication metric** is the marginal delta per additional mounted workspace: **+0.09 MiB (`N=1`) → +0.34 MiB (`N=4`) → +0.79 MiB (`N=8`)**, compared to **+27.25 MiB/workspace** for warm Git worktrees on `ext4` (where `cp -a` performs a physical copy because `ext4` does not support reflinks).
2. **B3 LayerFS delta baseline (cumulative from pre-B3 store)**:
   The baseline store size (`baseStoreDiskBytes`) is measured **once before the B3 `N=1 -> N=4 -> N=8` loop** (after B1/B2/B4/B5 workspaces and branches were torn down). `N=1` and `N=4` workspaces/branches are unmounted and removed before the next step, so each reported `delta` is **cumulative relative to that single pre-B3 baseline** and includes any metadata retained by removed branches until store compaction.
3. **B2 break-even on a `25.38 MiB` cache**:
   In `layerfs 2.0.2`, `workspace mount` dropped to `~18.3 ms`, which is smaller than `cp -a`'s `24.1 ms` warm-page-cache copy on this fixture. Combined with `branch fork` (`~9.8 ms`) and `node test.mjs` (`~34.0 ms` vs `28.0 ms` in the JSON run on native ext4), end-to-end B2 is now effectively tied with Git worktree (`62.9 ms` in the Markdown run; `60.0` vs `67.1 ms` in the `--json` run). Larger ignored caches (`node_modules/`, Rust `target/`, or cold installs) were not measured by this fixture.
4. **FUSE metadata overhead (B4)**:
   Every `rg`, recursive `readdir`/`readFile`, and `git status --porcelain` traversal crosses the Linux FUSE boundary. On 200 tracked files, median overhead is `+1.7–7.7 ms`, with a wider p95 tail (`17.1 ms` vs `5.5 ms` for `git status`).
5. **B5 rollback semantics differ intentionally**:
   Git rollback performs an in-place working-tree reset (`git read-tree --reset -u` + `git clean -fd -e node_modules`), which is fast (`8.1 ms`) for 5 files, followed by verifying original file bytes and clean `git status --porcelain`. LayerFS rollback tests true immutable snapshot replacement (`workspace unmount` + `branch fork --at <baseCommit>` + `workspace mount`), which pays the remount cost regardless of how many files changed, followed by verifying original file bytes and `layerfs workspace status` returning an array `changes` with length `0`.
6. **Cleanup guarantees**:
   Every run creates an exclusive `cgear-bench-<pid>-<ts>-<hex>` subdirectory (never deleting a user-supplied `--work-dir` parent), uses an isolated `LAYERFS_ROOT`, pre-registers handles before `workspace mount`, waits for in-flight concurrent batches via `Promise.allSettled`, checks `layerfs workspace list --caller bench:system --json` for zero leftover mounts before permitting recursive deletion (refusing to delete and exiting non-zero if verification fails), and stops only `layerfs-daemon` executables whose command line references that run's `LAYERFS_ROOT` (reporting `unknown` rather than `0` if `ps` fails).
7. **Known limits of this benchmark**:
   - Single-host Linux `ext4` only (no APFS/Btrfs reflink comparison, no macOS FUSE/NFS data yet).
   - Medium synthetic fixture (`200` tracked files, `25.38 MiB` ignored cache); larger monorepos and Rust `target/` builds were not measured here.
   - `git worktree` lock contention (`0` retries here) was not triggered at `N=8` on this fixture.
   - The `2.0.1` vs `2.0.2` comparison reflects separate runs with different background load averages (`0.27` vs `1.41`), though the `mount` latency drop (`47.8 → 18.3 ms`) far exceeds run-to-run noise.
