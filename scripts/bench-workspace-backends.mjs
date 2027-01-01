#!/usr/bin/env node
/**
 * Repeatable ADE workspace backend benchmark: GitWorktreeBackend vs LayerfsBackend.
 *
 * Benchmarks B1–B6:
 *   B1  Time-to-First-Tool-Call (cold project init + warm workspace creation + first read)
 *   B2  Time-to-First-Green-Test (fresh workspace + warm node_modules/ cache + `node test.mjs`)
 *   B3  Parallel Fan-Out (N=1, 4, 8) wall-clock time & real disk footprint (`du -sk` / `du -sb`)
 *   B4  FUSE/FS Search & `git status` pressure (10 iterations per run, median & p95)
 *   B5  Turn-Boundary Checkpoint & Rollback (5 modified files: hidden-ref vs `workspace commit`)
 *   B6  Teardown of all N=8 workspaces with zero-leftover verification
 *
 * Usage:
 *   node scripts/bench-workspace-backends.mjs [--json] [--runs 3] [--work-dir /abs/path] [--keep-temp]
 */

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const BENCH_TOKEN = "CGEAR_BENCH_TOKEN";
const FIXTURE_README_MARKER = "C-Gear ADE Benchmark Fixture";
const DEFAULT_RUNS = 3;
const B4_ITERATIONS = 10;
const FANOUT_LEVELS = [1, 4, 8];
const EXPECTED_TRACKED_FILES = 200;
const EXPECTED_TOKEN_MATCHES = 14; // src/index.js + 13 modules (1 file each)
const EXPECTED_MOD_COUNT = 13;
const FILES_PER_MOD = 15; // 13 * 15 = 195 + 5 root files = 200
const GIT_LOCK_RETRY_LIMIT = 8;

const activeLayerfsCleanups = new Set();
let abortRequested = false;
let receivedSignal = null;

function assertNotAborted() {
  if (abortRequested) {
    throw new Error(`Benchmark aborted by ${receivedSignal ?? "signal"}`);
  }
}

async function settleAllOrThrow(promises) {
  const settled = await Promise.allSettled(promises);
  const firstRejected = settled.find((s) => s.status === "rejected");
  if (firstRejected) {
    throw firstRejected.reason;
  }
  return settled.map((s) => s.value);
}

function parseArgs(argv) {
  const opts = {
    json: false,
    runs: DEFAULT_RUNS,
    workDir: null,
    keepTemp: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--keep-temp") {
      opts.keepTemp = true;
    } else if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--runs") {
      const raw = argv[++i];
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || String(parsed) !== String(raw)) {
        throw new Error(`Invalid --runs value: ${raw}`);
      }
      opts.runs = parsed;
    } else if (arg === "--work-dir") {
      const raw = argv[++i];
      if (!raw) throw new Error("Missing path after --work-dir");
      opts.workDir = path.resolve(raw);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function hrMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function round(val, digits = 2) {
  if (val === null || val === undefined || Number.isNaN(val)) return null;
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

function summarize(values) {
  const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (clean.length === 0) return null;
  const sorted = [...clean].sort((a, b) => a - b);
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  const median = n % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const p95Idx = Math.min(n - 1, Math.max(0, Math.ceil(0.95 * n) - 1));
  const mean = sorted.reduce((acc, v) => acc + v, 0) / n;
  return {
    count: n,
    median: round(median),
    p95: round(sorted[p95Idx]),
    min: round(sorted[0]),
    max: round(sorted[n - 1]),
    mean: round(mean),
  };
}

function fmtMs(stat) {
  if (!stat) return "n/a";
  return `${stat.median.toFixed(1)} ms (p95 ${stat.p95.toFixed(1)})`;
}

function fmtBytes(bytes) {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return "n/a";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function fmtMiBStat(stat) {
  if (!stat) return "n/a";
  return `${(stat.median / (1024 * 1024)).toFixed(2)} MiB`;
}

async function runCmd(cmd, args, opts = {}) {
  const started = hrMs();
  try {
    const res = await execFileAsync(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      maxBuffer: 32 * 1024 * 1024,
      timeout: opts.timeout ?? 180_000,
    });
    return {
      ok: true,
      exitCode: 0,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      durationMs: hrMs() - started,
    };
  } catch (err) {
    const res = {
      ok: false,
      exitCode: typeof err.code === "number" ? err.code : -1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? String(err.message ?? err),
      durationMs: hrMs() - started,
    };
    if (opts.allowFail) return res;
    throw new Error(
      `Command failed (${res.exitCode}): ${cmd} ${args.join(" ")}\nstderr: ${res.stderr.trim()}\nstdout: ${res.stdout.trim()}`,
    );
  }
}

async function runGitWithLockRetry(args, opts = {}) {
  let retries = 0;
  for (let attempt = 0; attempt <= GIT_LOCK_RETRY_LIMIT; attempt += 1) {
    const res = await runCmd("git", args, { ...opts, allowFail: true });
    if (res.ok) return { ...res, retries };
    const text = `${res.stderr}\n${res.stdout}`;
    const isLock =
      text.includes(".lock") ||
      text.includes("Unable to create") ||
      text.includes("Another git process seems to be running") ||
      text.includes("cannot lock ref");
    if (!isLock || attempt === GIT_LOCK_RETRY_LIMIT) {
      if (opts.allowFail) return { ...res, retries };
      throw new Error(
        `git failed after ${retries} retries (${res.exitCode}): git ${args.join(" ")}\nstderr: ${res.stderr.trim()}`,
      );
    }
    retries += 1;
    await new Promise((r) => setTimeout(r, 15 + attempt * 20 + Math.random() * 25));
  }
  throw new Error("unreachable");
}

function buildSearchPathEnv() {
  const localBin = path.join(os.homedir(), ".local", "bin");
  const cur = process.env.PATH ?? "";
  const parts = cur.split(path.delimiter).filter(Boolean);
  if (!parts.includes(localBin)) {
    parts.unshift(localBin);
  }
  return parts.join(path.delimiter);
}

async function findExecutable(name, searchPath) {
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      await fsp.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

function makeLayerfsEnv(layerfsRoot, searchPath) {
  return {
    ...process.env,
    PATH: searchPath,
    LAYERFS_ROOT: layerfsRoot,
  };
}

async function runLayerfs(bin, layerfsRoot, searchPath, args, caller, opts = {}) {
  const fullArgs = [...args, "--caller", caller, "--json"];
  const res = await runCmd(bin, fullArgs, {
    ...opts,
    env: makeLayerfsEnv(layerfsRoot, searchPath),
  });
  let parsed = null;
  if (res.stdout.trim()) {
    try {
      parsed = JSON.parse(res.stdout.trim());
    } catch {
      // leave parsed null
    }
  }
  return { ...res, json: parsed };
}

function matchesLayerfsDaemonLine(line, layerfsRootPrefix) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(\d+)\s+(\S+)(?:\s+(.*))?$/);
  if (!match) return null;
  const pid = Number.parseInt(match[1], 10);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  const executable = path.basename(match[2]);
  if (executable !== "layerfs-daemon") return null;
  const argText = match[3] ?? "";
  if (!argText.includes(layerfsRootPrefix)) return null;
  return pid;
}

async function stopLayerfsDaemonsForRoot(layerfsRoot) {
  const prefix = `${layerfsRoot}/`;
  const ps = await runCmd("ps", ["-eo", "pid=,args="], { allowFail: true });
  if (!ps.ok) {
    return {
      killed: 0,
      remaining: null,
      psError: ps.stderr.trim() || `ps exited with code ${ps.exitCode}`,
    };
  }
  const pids = [];
  for (const line of ps.stdout.split("\n")) {
    const pid = matchesLayerfsDaemonLine(line, prefix);
    if (pid !== null) pids.push(pid);
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already exited
    }
  }
  if (pids.length > 0) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const alive = pids.filter((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      });
      if (alive.length === 0) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
  const verifyPs = await runCmd("ps", ["-eo", "pid=,args="], { allowFail: true });
  if (!verifyPs.ok) {
    return {
      killed: pids.length,
      remaining: null,
      psError: verifyPs.stderr.trim() || `ps exited with code ${verifyPs.exitCode}`,
    };
  }
  let remaining = 0;
  for (const line of verifyPs.stdout.split("\n")) {
    if (matchesLayerfsDaemonLine(line, prefix) !== null) {
      remaining += 1;
    }
  }
  return { killed: pids.length, remaining, psError: null };
}

function extractWorkspaceHandle(item) {
  if (typeof item === "string") return item;
  return item?.workspace ?? item?.handle ?? item?.name ?? null;
}

async function cleanupLayerfsRoot(bin, layerfsRoot, searchPath, handles) {
  const seen = new Set(handles);
  const unmountErrors = [];
  let listError = null;
  let leftoverMounts = 0;

  if (bin && fs.existsSync(layerfsRoot)) {
    const initialList = await runLayerfs(
      bin,
      layerfsRoot,
      searchPath,
      ["workspace", "list"],
      "bench:system",
      { allowFail: true },
    );
    const liveHandles = new Set();
    const initialListOk = initialList.ok && Array.isArray(initialList.json?.items);
    if (initialListOk) {
      for (const item of initialList.json.items) {
        const h = extractWorkspaceHandle(item);
        if (h) {
          liveHandles.add(h);
          seen.add(h);
        }
      }
    } else {
      listError =
        initialList.stderr.trim() ||
        `workspace list failed (exit ${initialList.exitCode})`;
    }

    for (const handle of seen) {
      const umRes = await runLayerfs(
        bin,
        layerfsRoot,
        searchPath,
        ["workspace", "unmount", handle],
        "bench:system",
        { allowFail: true },
      );
      if (!umRes.ok) {
        // Pre-registered handles that never finished mounting may legitimately be absent when
        // initialList succeeded and did not list them.
        const isNotFound =
          umRes.json?.code === "NotFound" ||
          umRes.stderr.includes("NotFound") ||
          umRes.stdout.includes("NotFound");
        if (liveHandles.has(handle) || !initialListOk || !isNotFound) {
          unmountErrors.push(
            `${handle}: ${umRes.stderr.trim() || umRes.stdout.trim() || `exit ${umRes.exitCode}`}`,
          );
        }
      }
    }

    const finalList = await runLayerfs(
      bin,
      layerfsRoot,
      searchPath,
      ["workspace", "list"],
      "bench:system",
      { allowFail: true },
    );
    if (!finalList.ok || !Array.isArray(finalList.json?.items)) {
      leftoverMounts = null;
      listError =
        finalList.stderr.trim() ||
        `workspace list verification failed (exit ${finalList.exitCode})`;
    } else {
      leftoverMounts = finalList.json.items.length;
      if (leftoverMounts > 0) {
        const remainingHandles = finalList.json.items
          .map(extractWorkspaceHandle)
          .filter(Boolean);
        if (remainingHandles.length > 0) {
          unmountErrors.push(`still mounted: ${remainingHandles.join(", ")}`);
        }
      }
    }
  }

  const daemons = await stopLayerfsDaemonsForRoot(layerfsRoot);
  const safeToDelete =
    listError === null &&
    leftoverMounts === 0 &&
    unmountErrors.length === 0;
  return {
    safeToDelete,
    leftoverMounts,
    leftoverDaemons: daemons.remaining,
    killedDaemons: daemons.killed,
    psError: daemons.psError,
    unmountErrors,
    listError,
  };
}

async function measureDisk(dirPath) {
  const [skRes, sbRes] = await Promise.all([
    runCmd("du", ["-sk", "-x", dirPath]),
    runCmd("du", ["-sb", "-x", dirPath]),
  ]);
  const diskKiB = Number.parseInt(skRes.stdout.trim().split(/\s+/)[0], 10);
  const apparentBytes = Number.parseInt(sbRes.stdout.trim().split(/\s+/)[0], 10);
  return {
    diskBytes: diskKiB * 1024,
    apparentBytes,
  };
}

async function measureDiskSum(dirs) {
  let diskBytes = 0;
  let apparentBytes = 0;
  for (const d of dirs) {
    const m = await measureDisk(d);
    diskBytes += m.diskBytes;
    apparentBytes += m.apparentBytes;
  }
  return { diskBytes, apparentBytes };
}

async function countFilesRecursive(dirPath) {
  let count = 0;
  let bytes = 0;
  async function walk(d) {
    const entries = await fsp.readdir(d, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const st = await fsp.stat(full);
        count += 1;
        bytes += st.size;
      }
    }
  }
  await walk(dirPath);
  return { count, bytes };
}

function deterministicText(seed, targetBytes) {
  // Pseudo-random deterministic JS-like text lines so compression/dedup cannot collapse payload to zero.
  let state = seed >>> 0;
  const parts = [];
  let len = 0;
  const words = [
    "export", "const", "function", "return", "compute", "module", "cache", "buffer",
    "index", "graph", "delta", "branch", "commit", "layer", "state", "entry",
    "value", "count", "bytes", "hash", "token", "scope", "node", "file",
  ];
  while (len < targetBytes) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const w0 = words[state & 15];
    const w1 = words[(state >>> 8) & 15];
    const w2 = words[(state >>> 16) % words.length];
    const hex = (state >>> 4).toString(16).padStart(7, "0");
    const line = `// ${hex} ${w0} ${w1} ${w2} = ${state % 9973};\n`;
    parts.push(line);
    len += line.length;
  }
  return parts.join("").slice(0, targetBytes);
}

async function buildFixtureRepo(repoDir) {
  await fsp.mkdir(repoDir, { recursive: true });
  await runCmd("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
  await runCmd("git", ["config", "user.name", "bench"], { cwd: repoDir });
  await runCmd("git", ["config", "user.email", "bench@localhost"], { cwd: repoDir });

  // 5 root tracked files
  await fsp.writeFile(path.join(repoDir, ".gitignore"), "node_modules/\ndist/\n*.log\n");
  await fsp.writeFile(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "cgear-bench-fixture", version: "1.0.0", type: "module" }, null, 2) + "\n",
  );
  await fsp.writeFile(
    path.join(repoDir, "README.md"),
    `# ${FIXTURE_README_MARKER}\n\nMedium synthetic repository for workspace backend benchmarks.\n`,
  );

  const srcDir = path.join(repoDir, "src");
  await fsp.mkdir(srcDir, { recursive: true });

  const modImports = [];
  const modCalls = [];
  for (let m = 0; m < EXPECTED_MOD_COUNT; m += 1) {
    const modName = `mod-${String(m).padStart(2, "0")}`;
    const modDir = path.join(srcDir, modName);
    await fsp.mkdir(modDir, { recursive: true });
    for (let f = 0; f < FILES_PER_MOD; f += 1) {
      const fileName = `file-${String(f).padStart(2, "0")}.js`;
      const marker = f === 0 ? `// ${BENCH_TOKEN} ${modName}\n` : "";
      const content =
        marker +
        `export function fn_${m}_${f}(x) {\n  return (x + ${m * 31 + f * 7}) % 100003;\n}\n` +
        deterministicText(m * 1000 + f + 17, 1024);
      await fsp.writeFile(path.join(modDir, fileName), content);
    }
    modImports.push(`import { fn_${m}_0 } from "./${modName}/file-00.js";`);
    modCalls.push(`fn_${m}_0(seed + ${m})`);
  }

  await fsp.writeFile(
    path.join(srcDir, "index.js"),
    `// ${BENCH_TOKEN} root\n${modImports.join("\n")}\n\nexport function runModules(seed) {\n  return [${modCalls.join(", ")}].reduce((a, b) => a + b, 0);\n}\n`,
  );

  await fsp.writeFile(
    path.join(repoDir, "test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { compute } from "./node_modules/pkg/index.js";',
      'import { runModules } from "./src/index.js";',
      "",
      "const pkgValue = compute(42);",
      "const modValue = runModules(7);",
      "assert.equal(pkgValue, 1806);",
      "assert.ok(modValue > 0);",
      'console.log(`PASS pkg=${pkgValue} mod=${modValue}`);',
      "",
    ].join("\n"),
  );

  await runCmd("git", ["add", "."], { cwd: repoDir });
  await runCmd("git", ["commit", "-q", "-m", "fixture initial commit"], { cwd: repoDir });

  // Verify test.mjs FAILS without node_modules/ (proving warm-cache inheritance is genuinely exercised).
  const coldCheck = await runCmd("node", ["test.mjs"], { cwd: repoDir, allowFail: true });
  if (coldCheck.ok) {
    throw new Error("Fixture sanity check failed: test.mjs passed without node_modules/");
  }

  // Pre-warmed ignored node_modules/: 500 files, ~25 MiB total.
  const nmDir = path.join(repoDir, "node_modules");
  const pkgDir = path.join(nmDir, "pkg");
  await fsp.mkdir(pkgDir, { recursive: true });
  await fsp.writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "pkg", version: "1.0.0", type: "module", main: "index.js" }, null, 2) + "\n",
  );
  await fsp.writeFile(
    path.join(pkgDir, "index.js"),
    "export function compute(x) {\n  return x * x + 42;\n}\n",
  );

  // Remaining 498 files across 18 packages (~52 KiB each => ~25 MiB).
  const targetRemaining = 498;
  const numDeps = 18;
  let written = 0;
  for (let d = 0; d < numDeps; d += 1) {
    const depDir = path.join(nmDir, `dep-${String(d).padStart(2, "0")}`);
    await fsp.mkdir(depDir, { recursive: true });
    const countForDep =
      Math.floor(targetRemaining / numDeps) + (d < targetRemaining % numDeps ? 1 : 0);
    for (let j = 0; j < countForDep; j += 1) {
      const name = j === 0 ? "package.json" : `chunk-${String(j).padStart(2, "0")}.js`;
      if (j === 0) {
        await fsp.writeFile(
          path.join(depDir, name),
          JSON.stringify({ name: `dep-${d}`, version: "1.0.0", main: "chunk-01.js" }, null, 2) + "\n",
        );
      } else {
        const bytes = 54_000;
        await fsp.writeFile(
          path.join(depDir, name),
          `module.exports = { id: "${d}-${j}", data: ${JSON.stringify(deterministicText(d * 100 + j + 999, bytes))} };\n`,
        );
      }
      written += 1;
    }
  }

  // Sanity assertions on fixture
  const trackedRes = await runCmd("git", ["ls-files"], { cwd: repoDir });
  const trackedFiles = trackedRes.stdout.trim().split("\n").filter(Boolean).length;
  if (trackedFiles !== EXPECTED_TRACKED_FILES) {
    throw new Error(`Expected ${EXPECTED_TRACKED_FILES} tracked files, got ${trackedFiles}`);
  }
  const statusRes = await runCmd("git", ["status", "--porcelain"], { cwd: repoDir });
  if (statusRes.stdout.trim() !== "") {
    throw new Error(`Fixture repo must be clean, got: ${statusRes.stdout.trim()}`);
  }
  const nmStats = await countFilesRecursive(nmDir);
  if (nmStats.count !== 500) {
    throw new Error(`Expected 500 ignored node_modules files, got ${nmStats.count}`);
  }
  const warmCheck = await runCmd("node", ["test.mjs"], { cwd: repoDir });
  if (!warmCheck.stdout.includes("PASS")) {
    throw new Error(`Fixture test.mjs did not print PASS: ${warmCheck.stdout}`);
  }

  const headRes = await runCmd("git", ["rev-parse", "HEAD"], { cwd: repoDir });
  return {
    trackedFiles,
    ignoredFiles: nmStats.count,
    ignoredBytes: nmStats.bytes,
    expectedTokenMatches: EXPECTED_TOKEN_MATCHES,
    headSha: headRes.stdout.trim(),
  };
}

async function nodeWalkTokenCount(srcDir) {
  let matches = 0;
  async function walk(d) {
    const entries = await fsp.readdir(d, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const text = await fsp.readFile(full, "utf8");
        let idx = text.indexOf(BENCH_TOKEN);
        while (idx !== -1) {
          matches += 1;
          idx = text.indexOf(BENCH_TOKEN, idx + BENCH_TOKEN.length);
        }
      }
    }
  }
  await walk(srcDir);
  return matches;
}

async function runB4Pressure(wsDir, rgBin) {
  const rgSamples = [];
  const walkSamples = [];
  const gitStatusSamples = [];

  for (let i = 0; i < B4_ITERATIONS; i += 1) {
    if (rgBin) {
      const rgRes = await runCmd(rgBin, ["--no-heading", BENCH_TOKEN, "src"], { cwd: wsDir });
      const lines = rgRes.stdout.trim().split("\n").filter(Boolean).length;
      if (lines !== EXPECTED_TOKEN_MATCHES) {
        throw new Error(`B4 rg expected ${EXPECTED_TOKEN_MATCHES} matches in ${wsDir}, got ${lines}`);
      }
      rgSamples.push(rgRes.durationMs);
    }

    const walkStart = hrMs();
    const walkMatches = await nodeWalkTokenCount(path.join(wsDir, "src"));
    const walkMs = hrMs() - walkStart;
    if (walkMatches !== EXPECTED_TOKEN_MATCHES) {
      throw new Error(`B4 node walk expected ${EXPECTED_TOKEN_MATCHES} matches in ${wsDir}, got ${walkMatches}`);
    }
    walkSamples.push(walkMs);

    const statusRes = await runCmd("git", ["status", "--porcelain"], { cwd: wsDir });
    if (statusRes.stdout.trim() !== "") {
      throw new Error(`B4 git status expected clean workspace ${wsDir}, got: ${statusRes.stdout.trim()}`);
    }
    gitStatusSamples.push(statusRes.durationMs);
  }

  return { rgSamples, walkSamples, gitStatusSamples };
}

async function captureGitHiddenRef(wsDir, refName, tmpIndexPath) {
  const realIndexRes = await runCmd("git", ["rev-parse", "--path-format=absolute", "--git-path", "index"], {
    cwd: wsDir,
  });
  const realIndex = realIndexRes.stdout.trim();
  const gitEnv = {
    ...process.env,
    GIT_INDEX_FILE: tmpIndexPath,
    GIT_AUTHOR_NAME: "c-gear",
    GIT_AUTHOR_EMAIL: "bench@localhost",
    GIT_COMMITTER_NAME: "c-gear",
    GIT_COMMITTER_EMAIL: "bench@localhost",
  };
  try {
    await fsp.copyFile(realIndex, tmpIndexPath);
    await runCmd("git", ["add", "-A"], { cwd: wsDir, env: gitEnv });
    const treeRes = await runCmd("git", ["write-tree"], { cwd: wsDir, env: gitEnv });
    const treeSha = treeRes.stdout.trim();
    const commitRes = await runCmd("git", ["commit-tree", treeSha, "-m", "bench checkpoint"], {
      cwd: wsDir,
      env: gitEnv,
    });
    const commitSha = commitRes.stdout.trim();
    await runCmd("git", ["update-ref", refName, commitSha], { cwd: wsDir });
    return { commitSha, treeSha };
  } finally {
    await fsp.rm(tmpIndexPath, { force: true });
    await fsp.rm(`${tmpIndexPath}.lock`, { force: true });
  }
}

async function modifyFiveFiles(wsDir, tag) {
  const originals = [];
  for (let m = 0; m < 5; m += 1) {
    const rel = path.join("src", `mod-${String(m).padStart(2, "0")}`, "file-00.js");
    const full = path.join(wsDir, rel);
    const orig = await fsp.readFile(full, "utf8");
    originals.push({ rel, orig });
    await fsp.writeFile(full, orig + `\n// edited-${tag}-mod-${m}\n`);
  }
  return originals;
}

async function verifyOriginals(wsDir, originals) {
  for (const item of originals) {
    const cur = await fsp.readFile(path.join(wsDir, item.rel), "utf8");
    if (cur !== item.orig) {
      throw new Error(`Rollback verification mismatch on ${item.rel} in ${wsDir}`);
    }
  }
}

async function collectHostInfo(workDir, searchPath, layerfsBin, rgBin) {
  const [kernelRes, dfRes, gitVerRes, lfsVerRes, lscpuRes] = await Promise.all([
    runCmd("uname", ["-r"], { allowFail: true }),
    runCmd("df", ["-T", workDir], { allowFail: true }),
    runCmd("git", ["--version"]),
    layerfsBin ? runCmd(layerfsBin, ["--version"], { env: { ...process.env, PATH: searchPath } }) : null,
    runCmd("lscpu", [], { allowFail: true }),
  ]);

  let fsType = "unknown";
  let fsMount = "unknown";
  if (dfRes.ok) {
    const lines = dfRes.stdout.trim().split("\n");
    if (lines.length >= 2) {
      const cols = lines[1].trim().split(/\s+/);
      fsType = cols[1] ?? "unknown";
      fsMount = cols[cols.length - 1] ?? "unknown";
    }
  }

  let cpuModel = os.cpus()[0]?.model ?? "unknown";
  if (lscpuRes.ok) {
    const modelLine = lscpuRes.stdout
      .split("\n")
      .find((l) => l.toLowerCase().startsWith("model name:"));
    if (modelLine) {
      cpuModel = modelLine.split(":").slice(1).join(":").trim();
    }
  }

  return {
    os: `${os.platform()} ${os.release()} ${os.arch()}`,
    kernel: kernelRes.ok ? kernelRes.stdout.trim() : "unknown",
    cpuModel,
    cpuCores: os.cpus().length,
    memoryGiB: round(os.totalmem() / (1024 ** 3), 1),
    loadAvg: os.loadavg().map((n) => round(n, 2)),
    workDir,
    fsType,
    fsMount,
    nodeVersion: process.version,
    gitVersion: gitVerRes.stdout.trim(),
    rgVersion: rgBin ? (await runCmd(rgBin, ["--version"])).stdout.split("\n")[0].trim() : null,
    layerfsBinary: layerfsBin,
    layerfsVersion: lfsVerRes ? lfsVerRes.stdout.trim() : null,
  };
}

async function runGitSuite({ repoDir, workDir, runIdx, rgBin, fixture }) {
  const runRoot = path.join(workDir, `git-r${runIdx}`);
  await fsp.mkdir(runRoot, { recursive: true });
  const results = {};

  // B1: Time-to-First-Tool-Call
  {
    const wt = path.join(runRoot, "b1");
    const branch = `bench/b1-r${runIdx}`;
    const t0 = hrMs();
    const addRes = await runGitWithLockRetry(["worktree", "add", "-q", "-b", branch, wt, "HEAD"], {
      cwd: repoDir,
    });
    const readStart = hrMs();
    const readme = await fsp.readFile(path.join(wt, "README.md"), "utf8");
    const readMs = hrMs() - readStart;
    if (!readme.includes(FIXTURE_README_MARKER)) {
      throw new Error("git B1 README read verification failed");
    }
    const totalMs = hrMs() - t0;
    results.b1 = { totalMs, addMs: addRes.durationMs, readMs, retries: addRes.retries };
    await runGitWithLockRetry(["worktree", "remove", "--force", wt], { cwd: repoDir });
    await runGitWithLockRetry(["branch", "-D", branch], { cwd: repoDir });
  }

  // B2: Time-to-First-Green-Test (worktree + copy ignored node_modules/ + node test.mjs)
  {
    const wt = path.join(runRoot, "b2");
    const branch = `bench/b2-r${runIdx}`;
    const t0 = hrMs();
    const addRes = await runGitWithLockRetry(["worktree", "add", "-q", "-b", branch, wt, "HEAD"], {
      cwd: repoDir,
    });
    const cpRes = await runCmd("cp", ["-a", path.join(repoDir, "node_modules"), path.join(wt, "node_modules")]);
    const testRes = await runCmd("node", ["test.mjs"], { cwd: wt });
    if (!testRes.stdout.includes("PASS")) {
      throw new Error(`git B2 test.mjs did not pass: ${testRes.stdout}`);
    }
    const totalMs = hrMs() - t0;
    results.b2 = {
      totalMs,
      createMs: addRes.durationMs,
      cacheCopyMs: cpRes.durationMs,
      testMs: testRes.durationMs,
      retries: addRes.retries,
    };

    // Reuse this clean warm worktree for B4 and B5!
    results.b4 = await runB4Pressure(wt, rgBin);

    // B5: Turn-Boundary Checkpoint & Rollback (hidden ref)
    {
      const baseRef = `refs/cgear/checkpoints/bench-r${runIdx}/baseline`;
      const turnRef = `refs/cgear/checkpoints/bench-r${runIdx}/turn1`;
      const tmpIdx = path.join(runRoot, "b5.idx");
      const baseSnap = await captureGitHiddenRef(wt, baseRef, tmpIdx);
      const originals = await modifyFiveFiles(wt, `git-r${runIdx}`);

      const capStart = hrMs();
      const turnSnap = await captureGitHiddenRef(wt, turnRef, tmpIdx);
      const captureMs = hrMs() - capStart;
      if (turnSnap.treeSha === baseSnap.treeSha) {
        throw new Error("git B5 capture tree did not change after editing 5 files");
      }

      const rbStart = hrMs();
      await runCmd("git", ["read-tree", "--reset", "-u", baseSnap.commitSha], { cwd: wt });
      await runCmd("git", ["clean", "-fd", "-e", "node_modules"], { cwd: wt });
      const rollbackMs = hrMs() - rbStart;

      await verifyOriginals(wt, originals);
      const statusCheck = await runCmd("git", ["status", "--porcelain"], { cwd: wt });
      if (statusCheck.stdout.trim() !== "") {
        throw new Error(`git B5 workspace not clean after rollback: ${statusCheck.stdout}`);
      }
      results.b5 = {
        captureMs,
        rollbackMs,
        totalMs: captureMs + rollbackMs,
      };
      await runGitWithLockRetry(["update-ref", "-d", baseRef], { cwd: repoDir });
      await runGitWithLockRetry(["update-ref", "-d", turnRef], { cwd: repoDir });
    }

    await runGitWithLockRetry(["worktree", "remove", "--force", wt], { cwd: repoDir });
    await runGitWithLockRetry(["branch", "-D", branch], { cwd: repoDir });
  }

  // B3: N=1 / 4 / 8 Parallel Fan-Out & Disk Usage (keep N=8 for B6 teardown)
  results.b3 = {};
  let b6Targets = [];
  for (const n of FANOUT_LEVELS) {
    const targets = Array.from({ length: n }, (_, i) => ({
      dir: path.join(runRoot, `b3-n${n}-${i}`),
      branch: `bench/b3-r${runIdx}-n${n}-${i}`,
      marker: `fanout-git-r${runIdx}-n${n}-${i}`,
    }));

    const bareStart = hrMs();
    const addOutcomes = await settleAllOrThrow(
      targets.map(async (t) => {
        assertNotAborted();
        const res = await runGitWithLockRetry(
          ["worktree", "add", "-q", "-b", t.branch, t.dir, "HEAD"],
          { cwd: repoDir },
        );
        const markerPath = path.join(t.dir, "bench-fanout.txt");
        await fsp.writeFile(markerPath, t.marker);
        const back = await fsp.readFile(markerPath, "utf8");
        if (back !== t.marker) throw new Error(`git B3 marker mismatch in ${t.dir}`);
        return res;
      }),
    );
    const bareWallMs = hrMs() - bareStart;
    const lockRetries = addOutcomes.reduce((acc, r) => acc + r.retries, 0);
    const bareDisk = await measureDiskSum(targets.map((t) => t.dir));

    const cpStart = hrMs();
    await settleAllOrThrow(
      targets.map((t) =>
        runCmd("cp", ["-a", path.join(repoDir, "node_modules"), path.join(t.dir, "node_modules")]),
      ),
    );
    const cacheCopyWallMs = hrMs() - cpStart;
    const warmDisk = await measureDiskSum(targets.map((t) => t.dir));

    results.b3[String(n)] = {
      n,
      bareWallMs,
      warmTotalWallMs: bareWallMs + cacheCopyWallMs,
      cacheCopyWallMs,
      lockRetries,
      bareDiskBytes: bareDisk.diskBytes,
      bareApparentBytes: bareDisk.apparentBytes,
      warmDiskBytes: warmDisk.diskBytes,
      warmApparentBytes: warmDisk.apparentBytes,
    };

    if (n === 8) {
      b6Targets = targets;
    } else {
      await settleAllOrThrow(
        targets.map((t) =>
          runGitWithLockRetry(["worktree", "remove", "--force", t.dir], { cwd: repoDir }),
        ),
      );
      await settleAllOrThrow(
        targets.map((t) => runGitWithLockRetry(["branch", "-D", t.branch], { cwd: repoDir })),
      );
    }
  }

  // B6: Teardown all N=8 workspaces
  {
    const tdStart = hrMs();
    const rmOutcomes = await settleAllOrThrow(
      b6Targets.map((t) =>
        runGitWithLockRetry(["worktree", "remove", "--force", t.dir], { cwd: repoDir }),
      ),
    );
    const brOutcomes = await settleAllOrThrow(
      b6Targets.map((t) => runGitWithLockRetry(["branch", "-D", t.branch], { cwd: repoDir })),
    );
    await runCmd("git", ["worktree", "prune"], { cwd: repoDir });
    const wallMs = hrMs() - tdStart;
    const lockRetries =
      rmOutcomes.reduce((acc, r) => acc + r.retries, 0) +
      brOutcomes.reduce((acc, r) => acc + r.retries, 0);

    const wtList = await runCmd("git", ["worktree", "list", "--porcelain"], { cwd: repoDir });
    const count = wtList.stdout
      .split("\n")
      .filter((l) => l.startsWith("worktree ")).length;
    const leftoverWorktrees = Math.max(0, count - 1);
    const leftoverDirs = b6Targets.filter((t) => fs.existsSync(t.dir)).length;
    if (leftoverWorktrees !== 0 || leftoverDirs !== 0) {
      throw new Error(`git B6 leftover detected: worktrees=${leftoverWorktrees} dirs=${leftoverDirs}`);
    }
    results.b6 = { wallMs, lockRetries, leftoverWorktrees, leftoverDirs };
  }

  await fsp.rm(runRoot, { recursive: true, force: true });
  return results;
}

async function runLayerfsSuite({ repoDir, workDir, runIdx, rgBin, layerfsBin, searchPath }) {
  const runRoot = path.join(workDir, `lfs-r${runIdx}`);
  const lfsRoot = path.join(runRoot, "layerfs-root");
  const mountsRoot = path.join(runRoot, "mounts");
  await fsp.mkdir(lfsRoot, { recursive: true });
  await fsp.mkdir(mountsRoot, { recursive: true });

  const trackedHandles = new Set();
  const cleanupEntry = { lfsRoot, trackedHandles };
  activeLayerfsCleanups.add(cleanupEntry);

  const projectRef = "bench/fixture";
  const results = {};

  async function forkAndMount(branchName, wsName, fromBranch = "main", atCommit = null) {
    assertNotAborted();
    const mountDir = path.join(mountsRoot, wsName);
    await fsp.mkdir(mountDir, { recursive: true });
    const forkArgs = ["branch", "fork", projectRef, branchName, fromBranch];
    if (atCommit) forkArgs.push("--at", atCommit);
    const forkRes = await runLayerfs(layerfsBin, lfsRoot, searchPath, forkArgs, "bench:worker");
    const commit = forkRes.json?.commit ?? null;
    assertNotAborted();
    const expectedHandle = `host:${wsName}`;
    trackedHandles.add(expectedHandle);
    const mountRes = await runLayerfs(
      layerfsBin,
      lfsRoot,
      searchPath,
      ["workspace", "mount", projectRef, branchName, "--host", "--path", mountDir, "--name", wsName],
      "bench:worker",
    );
    const handle = mountRes.json?.workspace ?? expectedHandle;
    if (handle !== expectedHandle) {
      trackedHandles.delete(expectedHandle);
    }
    trackedHandles.add(handle);
    return {
      handle,
      branchName,
      mountDir,
      commit,
      forkMs: forkRes.durationMs,
      mountMs: mountRes.durationMs,
    };
  }

  async function unmountAndRemove(ws) {
    const umRes = await runLayerfs(
      layerfsBin,
      lfsRoot,
      searchPath,
      ["workspace", "unmount", ws.handle],
      "bench:system",
    );
    trackedHandles.delete(ws.handle);
    const rmRes = await runLayerfs(
      layerfsBin,
      lfsRoot,
      searchPath,
      ["branch", "remove", projectRef, ws.branchName],
      "bench:system",
    );
    await fsp.rm(ws.mountDir, { recursive: true, force: true });
    return { umMs: umRes.durationMs, rmMs: rmRes.durationMs };
  }

  try {
    // B1 (Cold): home init + store create + project init + fork + mount + first read
    {
      const t0 = hrMs();
      const homeRes = await runLayerfs(layerfsBin, lfsRoot, searchPath, ["home", "init"], "bench:system");
      const storeRes = await runLayerfs(
        layerfsBin,
        lfsRoot,
        searchPath,
        ["store", "create", "bench"],
        "bench:system",
      );
      const initRes = await runLayerfs(
        layerfsBin,
        lfsRoot,
        searchPath,
        ["project", "init", projectRef, repoDir],
        "bench:system",
      );
      const ws = await forkAndMount(`b1-cold-r${runIdx}`, `b1-cold-r${runIdx}`);
      const readStart = hrMs();
      const readme = await fsp.readFile(path.join(ws.mountDir, "README.md"), "utf8");
      const readMs = hrMs() - readStart;
      if (!readme.includes(FIXTURE_README_MARKER)) {
        throw new Error("layerfs B1-cold README read verification failed");
      }
      const totalMs = hrMs() - t0;
      results.b1Cold = {
        totalMs,
        homeAndStoreMs: homeRes.durationMs + storeRes.durationMs,
        projectInitMs: initRes.durationMs,
        forkMs: ws.forkMs,
        mountMs: ws.mountMs,
        readMs,
      };
      await unmountAndRemove(ws);
    }

    // B1 (Warm): fork + mount + first read on already-initialized store/project
    {
      const t0 = hrMs();
      const ws = await forkAndMount(`b1-warm-r${runIdx}`, `b1-warm-r${runIdx}`);
      const readStart = hrMs();
      const readme = await fsp.readFile(path.join(ws.mountDir, "README.md"), "utf8");
      const readMs = hrMs() - readStart;
      if (!readme.includes(FIXTURE_README_MARKER)) {
        throw new Error("layerfs B1-warm README read verification failed");
      }
      const totalMs = hrMs() - t0;
      results.b1Warm = { totalMs, forkMs: ws.forkMs, mountMs: ws.mountMs, readMs };
      await unmountAndRemove(ws);
    }

    // B2: Time-to-First-Green-Test (CoW-inherited node_modules/, zero copy!)
    {
      const t0 = hrMs();
      const ws = await forkAndMount(`b2-r${runIdx}`, `b2-r${runIdx}`);
      const testRes = await runCmd("node", ["test.mjs"], { cwd: ws.mountDir });
      if (!testRes.stdout.includes("PASS")) {
        throw new Error(`layerfs B2 test.mjs did not pass: ${testRes.stdout}`);
      }
      const totalMs = hrMs() - t0;
      results.b2 = {
        totalMs,
        createMs: ws.forkMs + ws.mountMs,
        forkMs: ws.forkMs,
        mountMs: ws.mountMs,
        cacheCopyMs: 0,
        testMs: testRes.durationMs,
      };

      // Reuse this warm mounted workspace for B4 and B5!
      results.b4 = await runB4Pressure(ws.mountDir, rgBin);

      // B5: Turn-Boundary Checkpoint & Rollback
      {
        const baseCommit = ws.commit;
        if (!baseCommit) throw new Error("layerfs B5 missing base commit from branch fork");
        const originals = await modifyFiveFiles(ws.mountDir, `lfs-r${runIdx}`);

        const capStart = hrMs();
        const commitRes = await runLayerfs(
          layerfsBin,
          lfsRoot,
          searchPath,
          ["workspace", "commit", ws.handle, "-m", "bench turn checkpoint"],
          "bench:worker",
        );
        const captureMs = hrMs() - capStart;
        const turnCommit = commitRes.json?.commit ?? null;
        if (!turnCommit || turnCommit === baseCommit) {
          throw new Error(`layerfs B5 commit did not advance from ${baseCommit} (got ${turnCommit})`);
        }

        // True immutable snapshot rollback: unmount + fork at baseCommit + remount
        const rbStart = hrMs();
        await runLayerfs(
          layerfsBin,
          lfsRoot,
          searchPath,
          ["workspace", "unmount", ws.handle],
          "bench:system",
        );
        trackedHandles.delete(ws.handle);
        const rbWs = await forkAndMount(
          `b5-rb-r${runIdx}`,
          `b5-rb-r${runIdx}`,
          ws.branchName,
          baseCommit,
        );
        const rollbackMs = hrMs() - rbStart;

        await verifyOriginals(rbWs.mountDir, originals);
        const statusRes = await runLayerfs(
          layerfsBin,
          lfsRoot,
          searchPath,
          ["workspace", "status", rbWs.handle],
          "bench:worker",
        );
        if (!Array.isArray(statusRes.json?.changes)) {
          throw new Error(
            `layerfs B5 rollback status response missing changes array: ${statusRes.stdout.trim() || "<empty>"}`,
          );
        }
        const changes = statusRes.json.changes;
        if (changes.length !== 0) {
          throw new Error(`layerfs B5 rollback expected 0 uncommitted changes, got ${changes.length}`);
        }

        results.b5 = {
          captureMs,
          rollbackMs,
          totalMs: captureMs + rollbackMs,
        };

        await unmountAndRemove(rbWs);
        await runLayerfs(
          layerfsBin,
          lfsRoot,
          searchPath,
          ["branch", "remove", projectRef, ws.branchName],
          "bench:system",
        );
        await fsp.rm(ws.mountDir, { recursive: true, force: true });
      }
    }

    // Measure baseline store size before B3 fan-out
    const baseStoreDisk = await measureDisk(lfsRoot);

    // B3: N=1 / 4 / 8 Parallel Fan-Out & Disk Usage (keep N=8 for B6 teardown)
    results.b3 = {};
    let b6Targets = [];
    for (const n of FANOUT_LEVELS) {
      const specs = Array.from({ length: n }, (_, i) => ({
        branch: `b3-r${runIdx}-n${n}-${i}`,
        wsName: `b3-r${runIdx}-n${n}-${i}`,
        marker: `fanout-lfs-r${runIdx}-n${n}-${i}`,
      }));

      const t0 = hrMs();
      const mounted = await settleAllOrThrow(
        specs.map(async (s) => {
          const ws = await forkAndMount(s.branch, s.wsName);
          const markerPath = path.join(ws.mountDir, "bench-fanout.txt");
          await fsp.writeFile(markerPath, s.marker);
          const back = await fsp.readFile(markerPath, "utf8");
          if (back !== s.marker) throw new Error(`layerfs B3 marker mismatch in ${ws.mountDir}`);
          return ws;
        }),
      );
      const wallMs = hrMs() - t0;
      const storeDisk = await measureDisk(lfsRoot);

      results.b3[String(n)] = {
        n,
        wallMs,
        baseStoreDiskBytes: baseStoreDisk.diskBytes,
        totalStoreDiskBytes: storeDisk.diskBytes,
        totalStoreApparentBytes: storeDisk.apparentBytes,
        deltaDiskBytes: Math.max(0, storeDisk.diskBytes - baseStoreDisk.diskBytes),
      };

      if (n === 8) {
        b6Targets = mounted;
      } else {
        await settleAllOrThrow(mounted.map((ws) => unmountAndRemove(ws)));
      }
    }

    // B6: Teardown all N=8 workspaces
    {
      const tdStart = hrMs();
      await settleAllOrThrow(b6Targets.map((ws) => unmountAndRemove(ws)));
      const wallMs = hrMs() - tdStart;

      const listRes = await runLayerfs(
        layerfsBin,
        lfsRoot,
        searchPath,
        ["workspace", "list"],
        "bench:system",
      );
      const leftoverMounts = Array.isArray(listRes.json?.items) ? listRes.json.items.length : -1;
      const leftoverDirs = b6Targets.filter((t) => fs.existsSync(t.mountDir)).length;
      if (leftoverMounts !== 0 || leftoverDirs !== 0) {
        throw new Error(`layerfs B6 leftover detected: mounts=${leftoverMounts} dirs=${leftoverDirs}`);
      }
      results.b6 = { wallMs, leftoverMounts, leftoverDirs };
    }
  } finally {
    const cleanup = await cleanupLayerfsRoot(layerfsBin, lfsRoot, searchPath, trackedHandles);
    activeLayerfsCleanups.delete(cleanupEntry);
    results.cleanup = cleanup;
    if (cleanup.safeToDelete) {
      await fsp.rm(runRoot, { recursive: true, force: true });
    } else {
      cleanupEntry.retainedDir = runRoot;
      cleanupEntry.cleanup = cleanup;
      unsafeLayerfsCleanups.push(cleanupEntry);
    }
  }

  return results;
}

function aggregateReport({ host, fixture, runs, gitRuns, lfsRuns, layerfsSkippedReason }) {
  const g = {
    b1: summarize(gitRuns.map((r) => r.b1.totalMs)),
    b1Add: summarize(gitRuns.map((r) => r.b1.addMs)),
    b1Read: summarize(gitRuns.map((r) => r.b1.readMs)),
    b2: summarize(gitRuns.map((r) => r.b2.totalMs)),
    b2Create: summarize(gitRuns.map((r) => r.b2.createMs)),
    b2CacheCopy: summarize(gitRuns.map((r) => r.b2.cacheCopyMs)),
    b2Test: summarize(gitRuns.map((r) => r.b2.testMs)),
    b3: Object.fromEntries(
      FANOUT_LEVELS.map((n) => [
        String(n),
        {
          bareWallMs: summarize(gitRuns.map((r) => r.b3[String(n)].bareWallMs)),
          warmTotalWallMs: summarize(gitRuns.map((r) => r.b3[String(n)].warmTotalWallMs)),
          cacheCopyWallMs: summarize(gitRuns.map((r) => r.b3[String(n)].cacheCopyWallMs)),
          bareDiskBytes: summarize(gitRuns.map((r) => r.b3[String(n)].bareDiskBytes)),
          warmDiskBytes: summarize(gitRuns.map((r) => r.b3[String(n)].warmDiskBytes)),
          lockRetries: gitRuns.reduce((acc, r) => acc + r.b3[String(n)].lockRetries, 0),
        },
      ]),
    ),
    b4: {
      rgMs: summarize(gitRuns.flatMap((r) => r.b4.rgSamples)),
      walkMs: summarize(gitRuns.flatMap((r) => r.b4.walkSamples)),
      gitStatusMs: summarize(gitRuns.flatMap((r) => r.b4.gitStatusSamples)),
    },
    b5: {
      captureMs: summarize(gitRuns.map((r) => r.b5.captureMs)),
      rollbackMs: summarize(gitRuns.map((r) => r.b5.rollbackMs)),
      totalMs: summarize(gitRuns.map((r) => r.b5.totalMs)),
    },
    b6: {
      wallMs: summarize(gitRuns.map((r) => r.b6.wallMs)),
      lockRetries: gitRuns.reduce((acc, r) => acc + r.b6.lockRetries, 0),
      leftoverWorktrees: gitRuns.reduce((acc, r) => acc + r.b6.leftoverWorktrees, 0),
      leftoverDirs: gitRuns.reduce((acc, r) => acc + r.b6.leftoverDirs, 0),
    },
  };

  let l = null;
  if (lfsRuns && lfsRuns.length > 0) {
    l = {
      b1Cold: summarize(lfsRuns.map((r) => r.b1Cold.totalMs)),
      b1ColdInit: summarize(lfsRuns.map((r) => r.b1Cold.projectInitMs)),
      b1ColdHomeStore: summarize(lfsRuns.map((r) => r.b1Cold.homeAndStoreMs)),
      b1Warm: summarize(lfsRuns.map((r) => r.b1Warm.totalMs)),
      b1WarmFork: summarize(lfsRuns.map((r) => r.b1Warm.forkMs)),
      b1WarmMount: summarize(lfsRuns.map((r) => r.b1Warm.mountMs)),
      b1WarmRead: summarize(lfsRuns.map((r) => r.b1Warm.readMs)),
      b2: summarize(lfsRuns.map((r) => r.b2.totalMs)),
      b2Create: summarize(lfsRuns.map((r) => r.b2.createMs)),
      b2Fork: summarize(lfsRuns.map((r) => r.b2.forkMs)),
      b2Mount: summarize(lfsRuns.map((r) => r.b2.mountMs)),
      b2Test: summarize(lfsRuns.map((r) => r.b2.testMs)),
      b3: Object.fromEntries(
        FANOUT_LEVELS.map((n) => [
          String(n),
          {
            wallMs: summarize(lfsRuns.map((r) => r.b3[String(n)].wallMs)),
            baseStoreDiskBytes: summarize(lfsRuns.map((r) => r.b3[String(n)].baseStoreDiskBytes)),
            totalStoreDiskBytes: summarize(lfsRuns.map((r) => r.b3[String(n)].totalStoreDiskBytes)),
            deltaDiskBytes: summarize(lfsRuns.map((r) => r.b3[String(n)].deltaDiskBytes)),
          },
        ]),
      ),
      b4: {
        rgMs: summarize(lfsRuns.flatMap((r) => r.b4.rgSamples)),
        walkMs: summarize(lfsRuns.flatMap((r) => r.b4.walkSamples)),
        gitStatusMs: summarize(lfsRuns.flatMap((r) => r.b4.gitStatusSamples)),
      },
      b5: {
        captureMs: summarize(lfsRuns.map((r) => r.b5.captureMs)),
        rollbackMs: summarize(lfsRuns.map((r) => r.b5.rollbackMs)),
        totalMs: summarize(lfsRuns.map((r) => r.b5.totalMs)),
      },
      b6: {
        wallMs: summarize(lfsRuns.map((r) => r.b6.wallMs)),
        leftoverMounts: lfsRuns.reduce((acc, r) => acc + r.b6.leftoverMounts, 0),
        leftoverDirs: lfsRuns.reduce((acc, r) => acc + r.b6.leftoverDirs, 0),
      },
      cleanup: {
        leftoverMounts: lfsRuns.some((r) => r.cleanup?.leftoverMounts === null)
          ? null
          : lfsRuns.reduce((acc, r) => acc + (r.cleanup?.leftoverMounts ?? 0), 0),
        leftoverDaemons: lfsRuns.some((r) => r.cleanup?.leftoverDaemons === null)
          ? null
          : lfsRuns.reduce((acc, r) => acc + (r.cleanup?.leftoverDaemons ?? 0), 0),
      },
    };
  }

  return {
    generatedAt: new Date().toISOString(),
    runs,
    b4IterationsPerRun: B4_ITERATIONS,
    host,
    fixture,
    layerfsSkippedReason: layerfsSkippedReason ?? null,
    summary: {
      gitWorktree: g,
      layerfs: l,
    },
    raw: {
      gitWorktree: gitRuns,
      layerfs: lfsRuns,
    },
  };
}

function renderMarkdown(report) {
  const { host, fixture, summary, layerfsSkippedReason } = report;
  const g = summary.gitWorktree;
  const l = summary.layerfs;
  const lines = [];

  lines.push("# C-Gear Workspace Backend Benchmark (B1–B6)");
  lines.push("");
  lines.push(`- **OS / Kernel**: ${host.os} (kernel \`${host.kernel}\`)`);
  lines.push(`- **CPU / RAM**: ${host.cpuModel} (${host.cpuCores} cores, ${host.memoryGiB} GiB RAM, load ${host.loadAvg.join(", ")})`);
  lines.push(`- **Filesystem**: \`${host.fsType}\` on \`${host.fsMount}\` (\`${host.workDir}\`)`);
  lines.push(`- **Tooling**: Node ${host.nodeVersion}, ${host.gitVersion}${host.rgVersion ? `, ${host.rgVersion}` : ""}${host.layerfsVersion ? `, \`${host.layerfsVersion}\`` : ""}`);
  lines.push(`- **Fixture**: ${fixture.trackedFiles} tracked files, ${fixture.ignoredFiles} ignored \`node_modules/\` files (${fmtBytes(fixture.ignoredBytes)})`);
  lines.push(`- **Runs**: ${report.runs} (alternating backend order; B4 = ${report.b4IterationsPerRun * report.runs} total samples per backend)`);
  if (layerfsSkippedReason) {
    lines.push(`- **LayerFS**: skipped (${layerfsSkippedReason})`);
  }
  lines.push("");
  lines.push("| Benchmark | Metric | Git Worktree | LayerFS (FUSE) |");
  lines.push("| --- | --- | --- | --- |");
  lines.push(`| **B1** First Tool Call | Cold (includes \`project init\`) | ${fmtMs(g.b1)} (same baseline†) | ${l ? `${fmtMs(l.b1Cold)} (init ${l.b1ColdInit.median.toFixed(1)} ms)` : "skipped"} |`);
  lines.push(`| **B1** First Tool Call | Warm (subsequent workspace) | ${fmtMs(g.b1)} (same baseline†) | ${l ? `${fmtMs(l.b1Warm)} (fork ${l.b1WarmFork.median.toFixed(1)} + mount ${l.b1WarmMount.median.toFixed(1)})` : "skipped"} |`);
  lines.push(`| **B2** First Green Test | Total (create + cache + \`test.mjs\`) | ${fmtMs(g.b2)} (copy ${g.b2CacheCopy.median.toFixed(1)} ms) | ${l ? `${fmtMs(l.b2)} (copy 0 ms, test ${l.b2Test.median.toFixed(1)} ms)` : "skipped"} |`);
  for (const n of FANOUT_LEVELS) {
    const k = String(n);
    lines.push(`| **B3** Fan-Out (N=${n}) | Wall clock (bare / warm) | ${g.b3[k].bareWallMs.median.toFixed(1)} / ${g.b3[k].warmTotalWallMs.median.toFixed(1)} ms (retries: ${g.b3[k].lockRetries}) | ${l ? `${fmtMs(l.b3[k].wallMs)}` : "skipped"} |`);
    lines.push(`| **B3** Fan-Out (N=${n}) | Disk usage (\`du -sk\`) | bare ${fmtMiBStat(g.b3[k].bareDiskBytes)} / warm ${fmtMiBStat(g.b3[k].warmDiskBytes)} | ${l ? `store ${fmtMiBStat(l.b3[k].totalStoreDiskBytes)} (delta ${fmtMiBStat(l.b3[k].deltaDiskBytes)})` : "skipped"} |`);
  }
  if (g.b4.rgMs) {
    lines.push(`| **B4** Search & Status | \`rg\` (${report.b4IterationsPerRun * report.runs} runs) | ${fmtMs(g.b4.rgMs)} | ${l ? fmtMs(l.b4.rgMs) : "skipped"} |`);
  }
  lines.push(`| **B4** Search & Status | Node walk (${report.b4IterationsPerRun * report.runs} runs) | ${fmtMs(g.b4.walkMs)} | ${l ? fmtMs(l.b4.walkMs) : "skipped"} |`);
  lines.push(`| **B4** Search & Status | \`git status --porcelain\` | ${fmtMs(g.b4.gitStatusMs)} | ${l ? fmtMs(l.b4.gitStatusMs) : "skipped"} |`);
  lines.push(`| **B5** Checkpoint & Rollback | Capture (5 edited files) | ${fmtMs(g.b5.captureMs)} (hidden ref) | ${l ? `${fmtMs(l.b5.captureMs)} (\`workspace commit\`)` : "skipped"} |`);
  lines.push(`| **B5** Checkpoint & Rollback | Rollback to clean baseline | ${fmtMs(g.b5.rollbackMs)} | ${l ? `${fmtMs(l.b5.rollbackMs)} (unmount + fork --at + remount)` : "skipped"} |`);
  lines.push(`| **B6** Teardown (N=8) | Remove all 8 workspaces | ${fmtMs(g.b6.wallMs)} (retries: ${g.b6.lockRetries}, leftover: ${g.b6.leftoverWorktrees}) | ${l ? `${fmtMs(l.b6.wallMs)} (leftover mounts: ${l.b6.leftoverMounts}, daemons: ${l.cleanup.leftoverDaemons === null ? "unknown" : l.cleanup.leftoverDaemons})` : "skipped"} |`);
  lines.push("");
  lines.push("† Git Worktree has no `project init` phase, so both B1 rows display the same single B1 baseline.");
  lines.push("");

  return lines.join("\n");
}

const unsafeLayerfsCleanups = [];

function printHelp() {
  console.log(`Usage: node scripts/bench-workspace-backends.mjs [options]

Options:
  --json             Print machine-readable JSON instead of Markdown
  --runs <n>         Number of measured runs per backend (default: ${DEFAULT_RUNS})
  --work-dir <path>  Parent directory where an exclusive cgear-bench-* run subdir is created
                     (default parent: $HOME/.cache)
  --keep-temp        Keep the owned cgear-bench-* run subdirectory after unmounting workspaces
  -h, --help         Show this help text`);
}

function formatUnsafeCleanupReport(entries) {
  const details = entries.map((entry) => {
    const c = entry.cleanup ?? {};
    const parts = [
      `root=${entry.lfsRoot}`,
      `leftoverMounts=${c.leftoverMounts === null ? "unknown" : c.leftoverMounts}`,
    ];
    if (c.listError) parts.push(`listError=${c.listError}`);
    if (Array.isArray(c.unmountErrors) && c.unmountErrors.length > 0) {
      parts.push(`unmountErrors=[${c.unmountErrors.join("; ")}]`);
    }
    return `  - ${parts.join(" ")}`;
  });
  return (
    `Refusing to delete temporary run directory because LayerFS cleanup could not be verified:\n` +
    `${details.join("\n")}\n` +
    `Inspect and unmount manually with LAYERFS_ROOT=<root> layerfs workspace list --caller bench:system --json`
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const searchPath = buildSearchPathEnv();
  const layerfsBin = await findExecutable("layerfs", searchPath);
  const rgBin = await findExecutable("rg", searchPath);
  const baseDir =
    opts.workDir ??
    (os.homedir() ? path.join(os.homedir(), ".cache") : os.tmpdir());
  await fsp.mkdir(baseDir, { recursive: true });
  const runSubdirName = `cgear-bench-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const workDir = path.join(baseDir, runSubdirName);
  fs.mkdirSync(workDir, { recursive: false });

  const onSignal = (sig) => {
    if (abortRequested) {
      process.stderr.write(`\nReceived second ${sig}; exiting immediately (mounts may need manual cleanup under ${workDir}).\n`);
      process.exit(130);
    }
    abortRequested = true;
    receivedSignal = sig;
    process.stderr.write(`\nReceived ${sig}; waiting for in-flight operations to settle before cleanup...\n`);
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  const repoDir = path.join(workDir, "fixture-repo");
  const gitRuns = [];
  const lfsRuns = layerfsBin ? [] : null;
  let layerfsSkippedReason = layerfsBin ? null : "layerfs binary not found on PATH or ~/.local/bin";
  let runError = null;

  try {
    const host = await collectHostInfo(workDir, searchPath, layerfsBin, rgBin);
    const log = (msg) => {
      if (!opts.json) process.stderr.write(`[bench] ${msg}\n`);
    };

    log(`Work dir: ${workDir} (${host.fsType})`);
    log(`Building synthetic fixture repo...`);
    const fixture = await buildFixtureRepo(repoDir);
    log(
      `Fixture ready: ${fixture.trackedFiles} tracked files, ${fixture.ignoredFiles} ignored files (${fmtBytes(fixture.ignoredBytes)})`,
    );

    if (layerfsBin && !opts.json) {
      log(`Detected ${host.layerfsVersion} at ${layerfsBin}`);
    } else if (!layerfsBin) {
      log(`Skipping LayerFS: ${layerfsSkippedReason}`);
    }

    for (let r = 0; r < opts.runs; r += 1) {
      assertNotAborted();
      const gitFirst = r % 2 === 0;
      log(`Run ${r + 1}/${opts.runs} (order: ${gitFirst ? "git -> layerfs" : "layerfs -> git"})`);
      const tasks = gitFirst ? ["git", "layerfs"] : ["layerfs", "git"];
      for (const which of tasks) {
        assertNotAborted();
        if (which === "git") {
          gitRuns.push(await runGitSuite({ repoDir, workDir, runIdx: r, rgBin, fixture }));
        } else if (layerfsBin) {
          lfsRuns.push(
            await runLayerfsSuite({ repoDir, workDir, runIdx: r, rgBin, layerfsBin, searchPath }),
          );
        }
      }
    }

    const report = aggregateReport({
      host,
      fixture,
      runs: opts.runs,
      gitRuns,
      lfsRuns,
      layerfsSkippedReason,
    });

    if (opts.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write(renderMarkdown(report));
    }
  } catch (err) {
    runError = err;
  } finally {
    for (const entry of [...activeLayerfsCleanups]) {
      const cleanup = await cleanupLayerfsRoot(
        layerfsBin,
        entry.lfsRoot,
        searchPath,
        entry.trackedHandles,
      );
      activeLayerfsCleanups.delete(entry);
      if (!cleanup.safeToDelete) {
        entry.cleanup = cleanup;
        unsafeLayerfsCleanups.push(entry);
      }
    }

    if (unsafeLayerfsCleanups.length > 0) {
      process.stderr.write(`[bench] ERROR: ${formatUnsafeCleanupReport(unsafeLayerfsCleanups)}\n`);
      process.stderr.write(`[bench] Retained run dir: ${workDir}\n`);
      if (!runError) {
        process.exitCode = 1;
      }
    } else if (!opts.keepTemp) {
      await fsp.rm(workDir, { recursive: true, force: true });
    } else if (!opts.json) {
      process.stderr.write(`[bench] Kept temp dir: ${workDir}\n`);
    }
  }

  if (runError) {
    if (abortRequested) {
      process.stderr.write(`[bench] Aborted cleanly by ${receivedSignal}.\n`);
      process.exitCode = 130;
      return;
    }
    throw runError;
  }
}

main().catch((err) => {
  process.stderr.write(`[bench] ERROR: ${err.stack ?? err}\n`);
  process.exit(1);
});
