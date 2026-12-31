# C-Gear Workspace Backend Benchmark (`GitWorktreeBackend` vs `LayerfsBackend`)

Repeatable ADE benchmark (B1–B6) comparing native Git worktrees against `layerfs 2.0.1` on Linux FUSE (`ext4`), driven by [`scripts/bench-workspace-backends.mjs`](../../scripts/bench-workspace-backends.mjs).

## Headline Verdict

- **Where LayerFS wins clearly**:
  - **Disk deduplication & CoW scaling (B3)**: at `N=8` warm workspaces, total LayerFS store footprint is **9.78 MiB** (**+0.88 MiB** delta above base store, **~0.11 MiB/workspace**) vs **218.03 MiB** for 8 warm Git worktrees (**+27.25 MiB/workspace**) — **22.3× smaller total** (note: part of the base store reduction reflects chunk compression on JS text; see methodology note below).
  - **Turn-boundary checkpoint capture (B5)**: `layerfs workspace commit` is **13.6 ms** (p95 **13.8 ms**) vs **17.6 ms** (p95 **19.9 ms**) for Git hidden-ref capture on 5 edited files, with tighter tail latency.
  - **Zero cache-copy step (B2)**: ignored `node_modules/` is inherited instantaneously via CoW (`0 ms` copy step) without needing per-worktree `cp -a` or re-install.
- **Where native Git worktree wins on this medium fixture**:
  - **Cold first workspace (B1)**: `14.5 ms` vs `353.4 ms` (one-time `project init` takes `262.2 ms`).
  - **Warm workspace creation (B1)**: `14.5 ms` vs `59.0 ms` (`branch fork` `10.6 ms` + `workspace mount` `47.8 ms`).
  - **First green test on a 25.38 MiB cache (B2)**: `65.5 ms` (includes `24.9 ms` `cp -a` on warm Linux page cache) vs `90.6 ms` (fixed `47.8 ms` FUSE mount overhead). (Hypothesis, not yet measured here: for much larger ignored caches or cold `npm install` / `cargo build` steps, LayerFS's `0 ms` CoW step would likely overtake the copy/install cost.)
  - **Concurrent fan-out wall clock (B3)**: `N=8` takes `27.6 ms` bare / `66.4 ms` warm on Git worktree vs `356.7 ms` on LayerFS (`N=1/4/8`: `61.1 → 186.5 → 356.7 ms`, scaling linearly at ~45 ms/mount).
  - **Filesystem metadata / search pressure (B4)**: FUSE adds `+1.8 ms` (+34%) on `rg`, `+6.0 ms` (+102%) on Node recursive file walk, and `+1.2 ms` (+24%) on `git status --porcelain` median, with higher p95 tail (`15.7 ms` vs `5.9 ms` for `git status`).
  - **Rollback & teardown (B5/B6)**: Git in-place rollback (`read-tree --reset -u` + `clean -fd`) is `8.9 ms` vs LayerFS immutable snapshot swap (`unmount` + `branch fork --at` + `remount`) at `73.3 ms`; `N=8` teardown is `42.6 ms` vs `62.2 ms`.

## Test Environment

Measured on `2027-01-01` (UTC `2026-12-31T17:22Z`):

- **OS / Kernel**: `linux 7.0.0-42-generic x64` (kernel `7.0.0-42-generic`)
- **CPU / RAM**: AMD Ryzen 9 7945HX with Radeon Graphics (8 cores, 25.8 GiB RAM, idle host load `0.27, 0.23, 0.34`)
- **Filesystem**: `ext4` on `/` (non-`tmpfs` exclusive run subdirectory created under `$HOME/.cache/cgear-bench-<pid>-<ts>-<hex>`)
- **Tooling**:
  - Node `v26.15.1`
  - `git version 2.53.0`
  - `ripgrep 16.0.0 (rev 669cb4c755)`
  - `layerfs 2.0.1` (`/home/mrtoniliu/.local/bin/layerfs`, isolated `LAYERFS_ROOT` per run)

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
- **Cleanliness & rollback verification**: `git status --porcelain` is verified empty before `layerfs project init` and after Git B5 rollback; LayerFS B5 rollback verifies original bytes on all 5 edited files plus `layerfs workspace status` reporting 0 uncommitted changes.

## Reproduce

```bash
PATH="$HOME/.local/bin:$PATH" node scripts/bench-workspace-backends.mjs --runs 3
```

Optional flags: `--json` (machine-readable report including raw per-run samples), `--runs <n>` (default `3`), `--work-dir <parent-dir>` (parent directory under which an exclusive `cgear-bench-*` subdirectory is created; the parent itself is never deleted), `--keep-temp`.

If `layerfs` is unavailable on `PATH` or `~/.local/bin`, the script skips the LayerFS column cleanly with a note.

## Results (B1–B6)

Primary run: `PATH="$HOME/.local/bin:$PATH" node scripts/bench-workspace-backends.mjs --runs 3` (alternating backend order: `git -> layerfs`, `layerfs -> git`, `git -> layerfs`; B4 collects 10 iterations per run = **30 samples per backend**). Timings show **median (p95)** across runs; disk usage uses `du -sk -x` (1 KiB allocated blocks on `ext4`, never traversing FUSE mountpoints).

| Benchmark | Metric | Git Worktree | LayerFS (`2.0.1`, FUSE) |
| --- | --- | --- | --- |
| **B1** First Tool Call | Cold (includes `project init`) | 14.5 ms (p95 15.1) | 353.4 ms (p95 370.8) (`init` 262.2 ms) |
| **B1** First Tool Call | Warm (subsequent workspace) | 14.5 ms (p95 15.1) | 59.0 ms (p95 64.6) (`fork` 10.6 + `mount` 47.8 ms) |
| **B2** First Green Test | Total (create + cache + `test.mjs`) | 65.5 ms (p95 80.3) (`copy` 24.9 ms) | 90.6 ms (p95 92.0) (`copy` 0 ms, `test` 32.3 ms) |
| **B3** Fan-Out (`N=1`) | Wall clock (bare / warm) | 14.6 / 40.3 ms (retries: 0) | 61.1 ms (p95 69.0) |
| **B3** Fan-Out (`N=1`) | Disk usage (`du -sk`) | bare 0.85 MiB / warm 27.25 MiB | store 9.00 MiB (delta 0.10 MiB) |
| **B3** Fan-Out (`N=4`) | Wall clock (bare / warm) | 18.1 / 49.9 ms (retries: 0) | 186.5 ms (p95 198.1) |
| **B3** Fan-Out (`N=4`) | Disk usage (`du -sk`) | bare 3.39 MiB / warm 109.02 MiB | store 9.29 MiB (delta 0.38 MiB) |
| **B3** Fan-Out (`N=8`) | Wall clock (bare / warm) | 27.6 / 66.4 ms (retries: 0) | 356.7 ms (p95 358.2) |
| **B3** Fan-Out (`N=8`) | Disk usage (`du -sk`) | bare 6.78 MiB / warm 218.03 MiB | store 9.78 MiB (delta 0.88 MiB) |
| **B4** Search & Status | `rg` `src/` (30 samples) | 5.3 ms (p95 6.8) | 7.1 ms (p95 12.2) |
| **B4** Search & Status | Node walk `src/` (30 samples) | 5.9 ms (p95 7.5) | 11.9 ms (p95 15.5) |
| **B4** Search & Status | `git status --porcelain` (30 samples) | 4.9 ms (p95 5.9) | 6.1 ms (p95 15.7) |
| **B5** Checkpoint & Rollback | Capture (5 edited files) | 17.6 ms (p95 19.9) (hidden ref) | 13.6 ms (p95 13.8) (`workspace commit`) |
| **B5** Checkpoint & Rollback | Rollback to clean baseline | 8.9 ms (p95 9.2) | 73.3 ms (p95 92.3) (`unmount` + `fork --at` + `remount`) |
| **B6** Teardown (`N=8`) | Remove all 8 workspaces | 42.6 ms (p95 43.0) (retries: 0, leftover: 0) | 62.2 ms (p95 73.2) (leftover mounts: 0, daemons: 0) |

### Repeatability Check (Separate `--json` Run)

A separate 3-run `--json` execution produced closely matching numbers (confirming low variance on the idle host):

- **B1**: Git `14.9 ms` vs LayerFS cold `356.3 ms` (`init` `258.9 ms`, `home`+`store` `21.8 ms`) / warm `59.6 ms` (`fork` `10.2 ms`, `mount` `48.3 ms`, `read` `0.37 ms`).
- **B2**: Git `67.1 ms` (`create` `15.5` + `copy` `24.6` + `test` `29.3 ms`) vs LayerFS `91.4 ms` (`fork` `10.7` + `mount` `47.9` + `test` `32.4 ms`).
- **B3 `N=8`**: Git bare `28.2 ms` (`6.78 MiB`) / warm `71.2 ms` (`218.03 MiB`) vs LayerFS `352.6 ms` (store `9.77 MiB`, delta `0.88 MiB`).
- **B4** (30 samples): `rg` `5.11` vs `6.88 ms`, Node walk `5.71` vs `11.73 ms`, `git status` `4.11` vs `5.77 ms` (p95 `6.22` vs `15.05 ms`).
- **B5**: Capture `14.16` vs `13.44 ms`; rollback `5.82` vs `73.14 ms`.
- **B6**: Git `40.9 ms` vs LayerFS `58.6 ms` (0 leftover mounts, 0 leftover dirs, 0 leftover daemons).

## Methodology & Honest Tradeoffs

1. **Why LayerFS B3 base store is `9.00 MiB` for a `25.38 MiB` `node_modules/`**:
   LayerFS compresses text objects stored in its SQLite store. In a separate sanity probe using `1.3 MiB` of incompressible random base64, the LayerFS store occupied `1.4 MiB` (~1:1). The **compression-independent deduplication metric** is the marginal delta per additional mounted workspace: **+0.10 MiB (N=1) → +0.38 MiB (N=4) → +0.88 MiB (N=8)** (~**0.11 MiB/workspace**), compared to **+27.25 MiB/workspace** for warm Git worktrees on `ext4` (where `cp -a` performs a physical copy because `ext4` does not support reflinks).
2. **B3 LayerFS delta baseline (cumulative from pre-B3 store)**:
   The baseline store size (`baseStoreDiskBytes`) is measured **once before the B3 `N=1 -> N=4 -> N=8` loop** (after B1/B2/B4/B5 workspaces and branches were torn down). `N=1` and `N=4` workspaces/branches are unmounted and removed before the next step, so each reported `delta` (`+0.10 MiB` at `N=1`, `+0.38 MiB` at `N=4`, `+0.88 MiB` at `N=8`) is **cumulative relative to that single pre-B3 baseline** and includes any metadata retained by removed branches until store compaction.
3. **Why `cp -a` beat LayerFS on B2 here**:
   On this idle 8-core host with a warm page cache, copying `25.38 MiB` (`500` files) took only `24.9 ms`, which is smaller than LayerFS's fixed `~48 ms` `workspace mount` overhead. Whether LayerFS wins end-to-end B2 on larger real-world caches (`node_modules/`, Rust `target/`, or cold installs) depends on copy/install time exceeding that fixed mount cost and was not measured by this fixture.
4. **Why LayerFS B3 fan-out scaled linearly (`61 → 187 → 357 ms`)**:
   Each `workspace mount` takes `~45–48 ms`, and running `N=4` or `N=8` calls concurrently still completed linearly at roughly `~45 ms × N`. In contrast, `git worktree add` + `cp -a` overlapped across cores with zero lock retries on this 200-file repo.
5. **FUSE metadata overhead (B4)**:
   Every `rg`, recursive `readdir`/`readFile`, and `git status --porcelain` traversal crosses the Linux FUSE boundary. On 200 tracked files, median overhead is modest (`+1.2–6.0 ms`), though p95 tail latency is noticeably wider (`15.7 ms` vs `5.9 ms` for `git status`).
6. **B5 rollback semantics differ intentionally**:
   Git rollback performs an in-place working-tree reset (`git read-tree --reset -u` + `git clean -fd -e node_modules`), which is fast (`8.9 ms`) for 5 files, followed by verifying original file bytes and clean `git status --porcelain`. LayerFS rollback tests true immutable snapshot replacement (`workspace unmount --discard --force` + `branch fork --at <baseCommit>` + `workspace mount`), which pays the `~48 ms` remount cost regardless of how many files changed, followed by verifying original file bytes and `layerfs workspace status` reporting 0 uncommitted changes.
7. **Cleanup guarantees**:
   Every run creates an exclusive `cgear-bench-<pid>-<ts>-<hex>` subdirectory (never deleting a user-supplied `--work-dir` parent), uses an isolated `LAYERFS_ROOT`, pre-registers handles before `workspace mount`, waits for in-flight concurrent batches via `Promise.allSettled`, checks `layerfs workspace list --caller bench:system --json` for zero leftover mounts before permitting recursive deletion (refusing to delete and exiting non-zero if verification fails), and stops only `layerfs-daemon` executables whose command line references that run's `LAYERFS_ROOT` (reporting `unknown` rather than `0` if `ps` fails).
8. **Known limits of this benchmark**:
   - Single-host Linux `ext4` only (no APFS/Btrfs reflink comparison, no macOS FUSE/NFS data yet).
   - Medium synthetic fixture (`200` tracked files, `25.38 MiB` ignored cache); larger monorepos and Rust `target/` builds were not measured here.
   - `git worktree` lock contention (`0` retries here) was not triggered at `N=8` on this fixture.
