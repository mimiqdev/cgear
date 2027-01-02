#!/usr/bin/env node
/**
 * Isolated end-to-end verification driver for c-gear.
 * Launches an isolated cgear-server on an ephemeral loopback port with a fresh temp
 * --data-dir and temp git repo, exercises real user paths, writes persistent proof
 * artifacts to .agents/skills/verify/.evidence/<run-id>/, and tears down only its own PID.
 */

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
const serverBin = process.env.CGEAR_VERIFY_BIN ?? path.join(repoRoot, "target/release/cgear");
const webDir = process.env.CGEAR_VERIFY_WEB_DIR ?? path.join(repoRoot, ".nsh/out/web/c-gear");
const doctorScript = path.join(repoRoot, ".agents/skills/verify/scripts/doctor.mjs");

if (!fs.existsSync(serverBin)) {
  console.error(`Missing release binary: ${serverBin}\nRun: cargo build --release --offline --bin cgear`);
  process.exit(1);
}
if (!fs.existsSync(path.join(webDir, "index.html"))) {
  console.error(`Missing Web UI bundle: ${webDir}\nRun: nsh package . --target web -o .nsh/out/web`);
  process.exit(1);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForReady(baseUrl, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/environment`);
      if (res.status === 200) return await res.json();
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/environment`);
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      resolve();
    }, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

const runId = new Date().toISOString().replace(/[:.]/g, "-") + "-" + crypto.randomUUID();
const evidenceDir = path.join(repoRoot, ".agents/skills/verify/.evidence", runId);
fs.mkdirSync(evidenceDir, { recursive: true });

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cgear-verify-"));
const dataDir = path.join(tmpRoot, "data");
const projectDir = path.join(tmpRoot, "sample-repo");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(projectDir, { recursive: true });

// Seed an isolated git repo for VCS/branch/discard verification.
execFileSync("git", ["init", "-b", "main"], { cwd: projectDir, stdio: "ignore" });
execFileSync("git", ["config", "user.name", "Verify Bot"], { cwd: projectDir, stdio: "ignore" });
execFileSync("git", ["config", "user.email", "verify@local"], { cwd: projectDir, stdio: "ignore" });
if (process.argv.includes("--composer")) {
  for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(projectDir, `probe${i}.txt`), "");
}
fs.writeFileSync(path.join(projectDir, "README.md"), "# Sample Verify Repo\n");
execFileSync("git", ["add", "README.md"], { cwd: projectDir, stdio: "ignore" });
execFileSync("git", ["commit", "-m", "init"], { cwd: projectDir, stdio: "ignore" });

const port = await getFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const serverLogPath = path.join(evidenceDir, "server.log");
const logStream = fs.createWriteStream(serverLogPath, { flags: "a" });

const fakeGh = path.join(tmpRoot, "fixture-gh.cjs");
fs.copyFileSync(path.join(repoRoot, ".agents/skills/verify/scripts/fixture-gh.cjs"), fakeGh);
fs.chmodSync(fakeGh, 0o700);
const fakePi = path.join(tmpRoot, "holding-pi.cjs");
const promptLog = path.join(tmpRoot, "prompts");
fs.copyFileSync(path.join(repoRoot, ".agents/skills/verify/scripts/holding-pi.cjs"), fakePi);
fs.chmodSync(fakePi, 0o700);
fs.writeFileSync(promptLog, "");

const verifyClaude = process.argv.includes("--claude");
const claude = path.join(tmpRoot, "loopback.py");
if (verifyClaude) {
  fs.copyFileSync(path.join(repoRoot, "crates/cgear-provider-claude/tests/loopback.py"), claude);
  fs.chmodSync(claude, 0o700);
}

function spawnServer() {
  const child = spawn(
    serverBin,
    [
      "--data-dir",
      dataDir,
      "serve",
      "--pi-bin", fakePi,
      ...(verifyClaude ? ["--claude-bin", claude] : []),
      "--agy-bin", "/bin/false",
      "--codex-bin", "/bin/false",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--web-dir",
      webDir,
      "--project",
      projectDir,
      "--max-permission",
      "full-access",
    ],
    { cwd: repoRoot, env: { ...process.env, CGEAR_GH_BIN: fakeGh, VERIFY_PROMPTS: promptLog }, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.pipe(logStream, { end: false });
  child.stderr.pipe(logStream, { end: false });
  return child;
}

const summary = {
  runId,
  baseUrl,
  evidenceDir,
  passed: true,
  steps: [],
};

function record(name, ok, detail) {
  summary.steps.push({ name, ok, detail });
  if (!ok) summary.passed = false;
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
}

let server = null;
try {
  // 1. Launch isolated server
  server = spawnServer();
  const env = await waitForReady(baseUrl);
  record("launch-isolated-server", Boolean(env.environmentId), `env=${env.environmentId} port=${port}`);

  // 2. Doctor check
  const doctorOut = execFileSync(process.execPath, [doctorScript, "--url", baseUrl], { encoding: "utf8" });
  fs.writeFileSync(path.join(evidenceDir, "doctor.json"), doctorOut);
  const doctorJson = JSON.parse(doctorOut);
  record("doctor-check", doctorJson.ok === true, `${doctorJson.checks.length} checks passed`);

  // 3. Pair via CLI invite + HTTP exchange
  const mintInvite = () => JSON.parse(execFileSync(
    serverBin,
    ["--data-dir", dataDir, "invite", "--label", "verify-driver", "--max-permission", "full-access", "--json"],
    { encoding: "utf8" },
  ));
  const invite = mintInvite();
  if (verifyClaude) {
    const { checkComposer } = await import("./composer.mjs");
    await checkComposer({ baseUrl, code: invite.code, evidenceDir, record, claudeProject: projectDir });
  } else if (process.argv.includes("--pr-worktree") || process.argv.includes("--script-lifecycle")) {
    const { checkApproval } = await import("./approval.mjs");
    await checkApproval({ projectDir, baseUrl, codes: [invite.code], evidenceDir, record });
  } else if (process.argv.includes("--approval")) {
    const { checkApproval } = await import("./approval.mjs");
    const observer = JSON.parse(execFileSync(serverBin,
      ["--data-dir", dataDir, "invite", "--read-only-with-terminals", "--json"], { encoding: "utf8" }));
    await checkApproval({ projectDir, baseUrl, observerCode: observer.code, codes: [invite.code, mintInvite().code], evidenceDir, record });
    const responses = fs.readFileSync(promptLog, "utf8").split("\n").filter(line => line.startsWith("answer:"));
    record("approval-provider-once", responses.length === 1 && responses[0] === "answer:shared-check",
      "provider responses=" + responses.length);
  } else if (process.argv.includes("--routes")) {
    const { checkRoutes } = await import("./re-pair.mjs");
    await checkRoutes({ baseUrl, code: invite.code, record });
  } else if (process.argv.includes("--re-pair")) {
    const { checkRePair } = await import("./re-pair.mjs");
    await checkRePair({ baseUrl, code: invite.code, mintCode: () => mintInvite().code, record });
  } else if (process.argv.includes("--composer") || process.argv.includes("--handoff")) {
    const { checkComposer } = await import("./composer.mjs");
    await checkComposer({ baseUrl, code: invite.code, evidenceDir, record,
      handoff: process.argv.includes("--handoff") });
  } else {
    await checkApi(invite);
  }
} catch (error) {
  summary.passed = false;
  console.error(error);
} finally {
  await stopChild(server);
  logStream.end();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.writeFileSync(path.join(evidenceDir, "summary.json"), JSON.stringify(summary, null, 2));
}

console.log(`\nEvidence saved to: ${evidenceDir}`);
process.exitCode = summary.passed ? 0 : 1;

async function checkApi(invite) {
  const pairRes = await fetch(`${baseUrl}/api/pairing/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: invite.code, deviceLabel: "verify-driver" }),
  });
  const pairBody = await pairRes.json();
  const token = pairBody.accessToken;
  record("direct-ip-pairing", pairRes.status === 200 && Boolean(token), `session=${pairBody.sessionId}`);

  const authHeaders = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };

  // 4. Projects + Thread create / rename / pin
  const projectsRes = await fetch(`${baseUrl}/api/projects`, { headers: authHeaders });
  const projects = await projectsRes.json();
  const project = projects[0];
  record("seeded-project", projects.length === 1 && Boolean(project?.id), `project=${project?.id}`);

  const threadId = `thr_${crypto.randomUUID()}`;
  const dispatchCommand = async command => {
    const response = await fetch(baseUrl + "/api/rpc/dispatch", {
      method: "POST", headers: authHeaders, body: JSON.stringify(command),
    });
    if (!response.ok) throw new Error("Dispatch failed: " + response.status);
    return response.json();
  };
  const createThread = threadId => dispatchCommand({
    type: "threadCreate",
    commandId: crypto.randomUUID(),
    projectId: project.id,
    threadId,
    title: "Verify Thread",
    modelSelection: { instanceId: "pi", model: "default", options: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "client",
  });
  const createReceipt = await createThread(threadId);
  record("thread-create", createReceipt.status === "accepted", `thread=${threadId}`);

  const pinRes = await fetch(`${baseUrl}/api/rpc/dispatch`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      type: "threadUpdate",
      commandId: crypto.randomUUID(),
      threadId,
      title: "Verify Thread Renamed",
      pinned: true,
    }),
  });
  const pinReceipt = await pinRes.json();
  record("thread-rename-and-pin", pinReceipt.status === "accepted", "renamed + pinned");

  // 5. VCS branch create/switch + file discard on real temp git repo
  const checkoutRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(threadId)}/vcs/checkout`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ branch: "verify/test-branch", create: true }),
  });
  const branchesRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(threadId)}/vcs/branches`, {
    headers: authHeaders,
  });
  const branches = await branchesRes.json();
  record(
    "vcs-branch-create",
    checkoutRes.status === 200 && branches.current === "verify/test-branch",
    `current=${branches.current}`,
  );

  fs.writeFileSync(path.join(projectDir, "README.md"), "# Dirty edit\n");
  const discardRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(threadId)}/vcs/discard`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ path: "README.md" }),
  });
  const restoredText = fs.readFileSync(path.join(projectDir, "README.md"), "utf8");
  record("vcs-discard-file", discardRes.status === 200 && restoredText === "# Sample Verify Repo\n", "README.md restored");

  // 6. Settings read and Web Invite API
  const settingsRes = await fetch(`${baseUrl}/api/settings`, { headers: authHeaders });
  const settings = await settingsRes.json();
  record("settings-api", settingsRes.status === 200 && typeof settings.autoTitleEnabled === "boolean", `autoTitle=${settings.autoTitleEnabled}`);

  const webInviteRes = await fetch(`${baseUrl}/api/invites`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ label: "settings-ui-test", ttlSecs: 120, maxRuntimeMode: "full-access" }),
  });
  const webInvite = await webInviteRes.json();
  record("settings-web-invite", webInviteRes.status === 200 && Boolean(webInvite.code), `code=${webInvite.code?.slice(0, 9)}…`);

  const ordinaryId = "thr_" + crypto.randomUUID();
  const ordinary = {
    type: "runSendMessage", commandId: crypto.randomUUID(), threadId: ordinaryId,
    runId: crypto.randomUUID(), text: "ordinary restart probe", createdBy: "user",
    creationSource: "client", queueIfRunning: false,
  };
  await createThread(ordinaryId);
  const receipt = await dispatchCommand(ordinary);
  const prompts = () => fs.readFileSync(promptLog, "utf8").trim().split("\n").filter(Boolean);
  async function waitForPrompts(count) {
    for (let i = 0; i < 100; i++) {
      if (prompts().length >= count) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error("Expected " + count + " synthetic provider calls, got " + prompts().length);
  }
  await waitForPrompts(1);

  // 7. /goal cross-restart continuation check (must have an active in-flight run when restarted)
  const goalRes = await fetch(`${baseUrl}/api/rpc/dispatch`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      type: "runSendMessage",
      commandId: crypto.randomUUID(),
      threadId,
      runId: crypto.randomUUID(),
      text: "/goal Verify restart auto-resume",
      createdBy: "user",
      creationSource: "client",
      queueIfRunning: false,
    }),
  });
  const goalReceipt = await goalRes.json();
  record("goal-set", goalReceipt.status === "accepted", "active /goal run started");

  await waitForPrompts(2);
  await stopChild(server);
  server = spawnServer();
  await waitForReady(baseUrl);

  const replay = await dispatchCommand(ordinary);
  await waitForPrompts(3);
  const after = await (await fetch(baseUrl + "/api/threads/" + ordinaryId, { headers: authHeaders })).json();
  record("ordinary-restart-receipt", receipt.status === "accepted"
    && JSON.stringify(receipt) === JSON.stringify(replay)
    && after.runs.length === 1 && after.runs[0].id === ordinary.runId
    && after.runs[0].status === "interrupted" && !after.thread.activeRunId
    && prompts().join(",") === "ordinary,goal,goal", "provider calls=" + prompts().join(","));

  const [first, goal, resumed] = fs.readFileSync(promptLog + ".sessions", "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  record("pi-session-resume", !first.resumed && !goal.resumed && resumed.resumed
    && first.sessionFile !== goal.sessionFile && goal.sessionFile === resumed.sessionFile,
    "only the goal reopened its original Pi session");

  const threadAfterRes = await fetch(`${baseUrl}/api/threads/${encodeURIComponent(threadId)}`, {
    headers: authHeaders,
  });
  const threadAfter = await threadAfterRes.json();
  const resumedRun = (threadAfter.runs ?? []).find(
    (r) => r.createdBy === "agent" && r.creationSource === "server",
  );
  record(
    "goal-restart-auto-resume",
    Boolean(resumedRun) && threadAfter.thread?.goal?.status === "active",
    `runs=${threadAfter.runs?.length ?? 0} resumedRun=${resumedRun?.id ?? "none"}`,
  );

  // Pin the upper boundary to an existing ID so new events cannot shift the page.
  const ids = threadAfter.items.map(item => item.id);
  const itemsUrl = baseUrl + "/api/threads/" + encodeURIComponent(threadId) + "/items";
  const seen = new Set();
  for (let i = ids.length - 1; i > 0; i--) {
    const query = new URLSearchParams({ limit: "1", maxRawTurns: "1", beforeItemId: ids[i] });
    const response = await fetch(itemsUrl + "?" + query, { headers: authHeaders });
    const page = await response.json();
    if (!response.ok || page.items?.length !== 1 || page.items[0].id !== ids[i - 1]
      || page.earliestLoadedItemId !== ids[i - 1] || page.hasEarlierItems !== (i > 1)) {
      throw new Error("Unexpected history page at position " + i);
    }
    seen.add(page.earliestLoadedItemId);
  }
  record("history-after-restart", seen.size > 0 && seen.size === ids.length - 1,
    seen.size + " distinct earlier items in order");

  // Exercise the resumed thread through the same command endpoint as the UI.
  const detailUrl = baseUrl + "/api/threads/" + encodeURIComponent(threadId);
  const dispatch = async (type, commandId = crypto.randomUUID()) => {
    const response = await fetch(baseUrl + "/api/rpc/dispatch", {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ type, commandId, threadId }),
    });
    return (await response.json()).status;
  };
  const archived = await dispatch("threadArchive");
  const archivedDetail = await (await fetch(detailUrl, { headers: authHeaders })).json();
  record("thread-archive", archived === "accepted" && Boolean(archivedDetail.thread?.archivedAt)
    && await dispatch("threadArchive") === "rejected", "repeat archive refused");
  const restored = await dispatch("threadUnarchive");
  const restoredDetail = await (await fetch(detailUrl, { headers: authHeaders })).json();
  record("thread-restore", restored === "accepted" && restoredDetail.thread?.id === threadId
    && !restoredDetail.thread.archivedAt && !restoredDetail.thread.activeRunId, "no stale active run");
  const deletion = crypto.randomUUID();
  record("thread-delete", await dispatch("threadDelete", deletion) === "accepted"
    && await dispatch("threadDelete", deletion) === "accepted"
    && (await fetch(detailUrl, { headers: authHeaders })).status === 404, "receipt replay and removal");
}
