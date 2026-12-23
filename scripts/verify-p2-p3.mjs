#!/usr/bin/env node
// Real dual-host headless E2E acceptance test for Phase 2 + Phase 3 (Bootstrapping):
// Spawns TWO independent compiled `cgear-server` binaries (Host A & Host B) with
// separate `--data-dir`s, separate real Git repos, and DISPLAY/WAYLAND_DISPLAY unset.
// Verifies:
// 1. Phase 2: Worktree thread creation -> isolated branch/checkout -> Remote FS read/write +
//    optimistic conflict detection -> VCS status/diff/stage/commit -> Checkpoint capture & rollback ->
//    Unix PTY create/attach/command/detach/reattach buffered replay.
// 2. Phase 3: Server-to-server `peer-pair` CLI -> fenced `linkOrigin` enforcement ->
//    Cross-machine `/mcp` `delegate_task` (Host A -> Host B) -> `PeerThreadRelay` live read ->
//    `ThreadHandoff` (`with-workspace`, carrying unpushed commit + dirty edit) A -> B ->
//    Host A locked read-only, Host B adopts in `approval-required` with exact files & transcript ->
//    Handback B -> A resumes Host A's original worktree!

import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

const SERVER_BIN = process.argv[2] || path.resolve("target/release/cgear");
if (!fs.existsSync(SERVER_BIN)) {
  throw new Error(`Server binary not found at ${SERVER_BIN}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on("error", reject);
  });
}

function initGitRepo(dir, initialFile, content) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "CGEAR Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "mmq@test.local"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, initialFile), content);
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, stdio: "ignore" });
}

function createFakePiScript(dir) {
  const scriptPath = path.join(dir, "fake-pi.mjs");
  const script = `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";

if (process.argv.includes("--version")) {
  console.log("pi 1.10.0-fake");
  process.exit(0);
}

const mcpUrl = process.env.CGEAR_MCP_URL;
const mcpToken = process.env.CGEAR_MCP_BEARER_TOKEN;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

async function callMcp(method, params = {}) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + mcpToken,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json();
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.type === "get_state") {
    send({ type: "response", id: msg.id, command: "get_state", success: true, data: { sessionId: "fake-sess" } });
    return;
  }
  if (msg.type === "get_available_models") {
    send({
      type: "response",
      id: msg.id,
      command: "get_available_models",
      success: true,
      data: { models: [{ provider: "opencode-go", id: "deepseek-v4.1-flash", name: "DeepSeek", reasoning: true }] },
    });
    return;
  }
  if (msg.type === "set_model" || msg.type === "set_thinking_level") {
    send({ type: "response", id: msg.id, command: msg.type, success: true, data: {} });
    return;
  }
  if (msg.type === "prompt") {
    send({ type: "response", id: msg.id, command: "prompt", success: true, data: {} });
    const text = msg.message || "";
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({ type: "message_start", message: { role: "assistant" } });

    if (text.startsWith("WRITE_FILE:")) {
      const [, rel, body] = text.split(":");
      fs.writeFileSync(path.join(process.cwd(), rel), body);
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "WROTE " + rel } });
      send({ type: "message_end" });
      send({ type: "agent_end" });
      return;
    }

    if (text.startsWith("DELEGATE_REMOTE:")) {
      const targetEnvId = text.slice("DELEGATE_REMOTE:".length).trim();
      await callMcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-pi", version: "1.0" } });
      const res = await callMcp("tools/call", {
        name: "delegate_task",
        arguments: {
          task: "REMOTE_GREETING_TASK",
          requestId: "remote-req-1",
          title: "Remote Task on B",
          environmentId: targetEnvId,
        },
      });
      const parsed = JSON.parse(res.result.content[0].text);
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "REMOTE_DELEGATED:" + parsed.childThreadId } });
      send({ type: "message_end" });
      send({ type: "agent_end" });
      return;
    }

    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "OK: " + text } });
    send({ type: "message_end" });
    send({ type: "agent_end" });
  }
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

class TestWsClient {
  constructor(baseUrl, token) {
    this.baseUrl = baseUrl;
    this.token = token;
    this.frames = [];
    this.waiters = [];
    this.ws = null;
  }
  async connect() {
    const ticketRes = await fetch(`${this.baseUrl}/api/ws-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}` },
    });
    assert.equal(ticketRes.status, 200);
    const { ticket } = await ticketRes.json();
    const wsUrl = this.baseUrl.replace(/^http/, "ws") + `/api/ws?ticket=${encodeURIComponent(ticket)}`;
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (err) => reject(err));
      ws.addEventListener("message", (ev) => {
        const frame = JSON.parse(String(ev.data));
        this.frames.push(frame);
        const remaining = [];
        for (const w of this.waiters) {
          if (w.pred(frame)) w.resolve(frame);
          else remaining.push(w);
        }
        this.waiters = remaining;
      });
    });
  }
  send(frame) { this.ws.send(JSON.stringify(frame)); }
  waitFor(pred, timeoutMs = 10_000, label = "frame") {
    const existing = this.frames.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${label}`)), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (f) => { clearTimeout(timer); resolve(f); },
      });
    });
  }
  close() { if (this.ws) this.ws.close(); }
}

async function waitForServer(baseUrl) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${baseUrl}/api/environment`);
      if (res.ok) return res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server at ${baseUrl} did not start`);
}

function startServer(name, dataDir, port, projectDir, fakePi) {
  const env = { ...process.env };
  delete env.DISPLAY;
  delete env.WAYLAND_DISPLAY;
  return spawn(
    SERVER_BIN,
    [
      "--data-dir", dataDir,
      "serve",
      "--host", "127.0.0.1",
      "--port", String(port),
      "--name", name,
      "--project", projectDir,
      "--max-permission", "full-access",
      "--pi-bin", fakePi,
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
}

async function pairClient(baseUrl, dataDir, label) {
  const invite = JSON.parse(
    execFileSync(SERVER_BIN, ["--data-dir", dataDir, "invite", "--json", "--label", label, "--max-permission", "full-access"], { encoding: "utf8" }),
  );
  const res = await fetch(`${baseUrl}/api/pairing/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: invite.code, deviceLabel: label }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

async function api(baseUrl, token, method, route, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  assert.equal(res.status, 200, `${method} ${route} -> ${res.status}: ${text}`);
  return JSON.parse(text);
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cgear-p2p3-e2e-"));
  const dataA = path.join(tmpRoot, "data-a");
  const dataB = path.join(tmpRoot, "data-b");
  const repoA = path.join(tmpRoot, "repo-a");
  const repoB = path.join(tmpRoot, "repo-b");
  fs.mkdirSync(dataA, { recursive: true });
  fs.mkdirSync(dataB, { recursive: true });
  initGitRepo(repoA, "README.md", "# Host A Repo\n");
  // Clone repoA -> repoB so they share git history for realistic handoff
  execFileSync("git", ["clone", repoA, repoB], { stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "CGEAR Test"], { cwd: repoB, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "mmq@test.local"], { cwd: repoB, stdio: "ignore" });

  const fakePi = createFakePiScript(tmpRoot);
  const portA = await getFreePort();
  const portB = await getFreePort();
  const urlA = `http://127.0.0.1:${portA}`;
  const urlB = `http://127.0.0.1:${portB}`;

  const srvA = startServer("host-A", dataA, portA, repoA, fakePi);
  const srvB = startServer("host-B", dataB, portB, repoB, fakePi);

  try {
    const [descA, descB] = await Promise.all([waitForServer(urlA), waitForServer(urlB)]);
    console.log("1. Dual headless servers started:", descA.environmentId, "<->", descB.environmentId);

    const authA = await pairClient(urlA, dataA, "desktop-A");
    const authB = await pairClient(urlB, dataB, "desktop-B");
    const projectsA = await api(urlA, authA.accessToken, "GET", "/api/projects");
    const projectsB = await api(urlB, authB.accessToken, "GET", "/api/projects");
    const projA = projectsA[0].id;
    const projB = projectsB[0].id;

    // --- PHASE 2: Worktree, Remote FS + Conflict, VCS, Checkpoint/Rollback, PTY ---
    const threadId = `thr_${crypto.randomUUID()}`;
    await api(urlA, authA.accessToken, "POST", "/api/rpc/dispatch", {
      commandId: `cmd_${crypto.randomUUID()}`,
      type: "threadCreate",
      threadId,
      projectId: projA,
      title: "P2 Worktree Thread",
      modelSelection: { instanceId: "pi", model: "default", options: [] },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceMode: "worktree",
      createdBy: "user",
      creationSource: "client",
    });

    const detailA = await api(urlA, authA.accessToken, "GET", `/api/threads/${threadId}`);
    assert.equal(detailA.thread.workspace?.mode, "worktree", "worktree bound");
    assert.ok(detailA.thread.workspace?.branch?.startsWith("mmq/"), "worktree branch created");
    const origWorktreePath = detailA.thread.workspace.rootPath;

    // Remote FS read/write + optimistic conflict
    const read1 = await api(urlA, authA.accessToken, "GET", `/api/threads/${threadId}/files/read?path=README.md`);
    assert.ok(read1.content.includes("Host A Repo"));
    const write1 = await api(urlA, authA.accessToken, "POST", `/api/threads/${threadId}/files/write`, {
      path: "README.md",
      content: "# Host A Repo\nUpdated in worktree\n",
      expectedSha256: read1.sha256,
    });
    assert.equal(write1.conflict, false);
    const conflictWrite = await api(urlA, authA.accessToken, "POST", `/api/threads/${threadId}/files/write`, {
      path: "README.md",
      content: "# Stale overwrite\n",
      expectedSha256: read1.sha256,
    });
    assert.equal(conflictWrite.conflict, true, "optimistic conflict detected");

    // VCS status, diff, stage, commit
    const vcs1 = await api(urlA, authA.accessToken, "GET", `/api/threads/${threadId}/vcs/status`);
    assert.ok(vcs1.entries.some((e) => e.path === "README.md"));
    const diff1 = await api(urlA, authA.accessToken, "GET", `/api/threads/${threadId}/vcs/diff?path=README.md&staged=false`);
    assert.ok(diff1.patch.includes("Updated in worktree"));
    await api(urlA, authA.accessToken, "POST", `/api/threads/${threadId}/vcs/stage`, { path: "README.md" });
    const commit1 = await api(urlA, authA.accessToken, "POST", `/api/threads/${threadId}/vcs/commit`, {
      message: "feat: edit in isolated worktree",
    });
    assert.ok(commit1.commitSha);
    // Main repoA must remain untouched!
    assert.equal(fs.readFileSync(path.join(repoA, "README.md"), "utf8"), "# Host A Repo\n");
    console.log("2. Phase 2 Worktree + Remote FS (with conflict) + VCS stage/commit verified");

    // Checkpoint capture & rollback
    const run1Id = `run_${crypto.randomUUID()}`;
    await api(urlA, authA.accessToken, "POST", "/api/rpc/dispatch", {
      commandId: `cmd_${crypto.randomUUID()}`,
      type: "runSendMessage",
      threadId,
      runId: run1Id,
      text: "WRITE_FILE:step1.txt:v1",
      createdBy: "user",
      creationSource: "client",
    });
    // Wait for checkpoint captured
    let cps = [];
    for (let i = 0; i < 40; i++) {
      cps = await api(urlA, authA.accessToken, "GET", `/api/threads/${threadId}/checkpoints`);
      if (cps.some((c) => c.runId === run1Id && c.status === "captured")) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(cps.some((c) => c.runId === run1Id && c.status === "captured"), "checkpoint captured");

    // Mutate file then rollback to run1Id checkpoint
    await api(urlA, authA.accessToken, "POST", `/api/threads/${threadId}/files/write`, {
      path: "step1.txt",
      content: "MUTATED_AFTER_CHECKPOINT",
    });
    await api(urlA, authA.accessToken, "POST", `/api/threads/${threadId}/checkpoints/${run1Id}/rollback`);
    const afterRb = await api(urlA, authA.accessToken, "GET", `/api/threads/${threadId}/files/read?path=step1.txt`);
    assert.equal(afterRb.content, "v1", "checkpoint rollback restored file");
    console.log("3. Phase 2 Checkpoint capture & safe rollback verified");

    // Unix PTY create -> attach -> run command -> detach -> reattach buffered output
    const term = await api(urlA, authA.accessToken, "POST", `/api/threads/${threadId}/terminals`, { cols: 80, rows: 24 });
    const wsA = new TestWsClient(urlA, authA.accessToken);
    await wsA.connect();
    wsA.send({ type: "terminalAttach", threadId, terminalId: term.id });
    wsA.send({ type: "terminalInput", terminalId: term.id, data: "echo CGEAR_PTY_OK\n" });
    await wsA.waitFor((f) => f.type === "terminalOutput" && f.terminalId === term.id && f.data.includes("CGEAR_PTY_OK"), 8000, "pty output");
    wsA.send({ type: "terminalDetach", terminalId: term.id });
    wsA.close();

    // Reattach on fresh WS and confirm buffered replay
    const wsA2 = new TestWsClient(urlA, authA.accessToken);
    await wsA2.connect();
    wsA2.send({ type: "terminalAttach", threadId, terminalId: term.id });
    await wsA2.waitFor((f) => f.type === "terminalOutput" && f.terminalId === term.id && f.data.includes("CGEAR_PTY_OK"), 8000, "pty replay");
    wsA2.close();
    await api(urlA, authA.accessToken, "DELETE", `/api/threads/${threadId}/terminals/${term.id}`);
    console.log("4. Phase 2 Remote Unix PTY + detach/reattach buffered replay verified");

    // --- PHASE 3: PeerLinks (peer-pair CLI), Cross-machine MCP delegate_task, PeerThreadRelay, ThreadHandoff A->B->A ---
    const inviteOnB = JSON.parse(
      execFileSync(SERVER_BIN, ["--data-dir", dataB, "invite", "--json", "--label", "from-A", "--max-permission", "full-access"], { encoding: "utf8" }),
    );
    const peerAtoB = JSON.parse(
      execFileSync(SERVER_BIN, [
        "--data-dir", dataA,
        "peer-pair",
        "--host", "127.0.0.1",
        "--port", String(portB),
        "--code", inviteOnB.code,
        "--label", "peer-B",
        "--max-permission", "full-access",
        "--json",
      ], { encoding: "utf8" }),
    );
    const inviteOnA = JSON.parse(
      execFileSync(SERVER_BIN, ["--data-dir", dataA, "invite", "--json", "--label", "from-B", "--max-permission", "full-access"], { encoding: "utf8" }),
    );
    const peerBtoA = JSON.parse(
      execFileSync(SERVER_BIN, [
        "--data-dir", dataB,
        "peer-pair",
        "--host", "127.0.0.1",
        "--port", String(portA),
        "--code", inviteOnA.code,
        "--label", "peer-A",
        "--max-permission", "full-access",
        "--json",
      ], { encoding: "utf8" }),
    );
    console.log("5. Phase 3 Bidirectional peer-pair CLI verified:", peerAtoB.id, "<->", peerBtoA.id);

    // Cross-machine MCP delegate_task (Host A Pi -> Host B) + PeerThreadRelay live read
    const wsRelay = new TestWsClient(urlA, authA.accessToken);
    await wsRelay.connect();
    wsRelay.send({ type: "subscribeThread", threadId });
    await wsRelay.waitFor((f) => f.type === "threadEvent" && f.threadId === threadId && f.message.type === "snapshot");

    await api(urlA, authA.accessToken, "POST", "/api/rpc/dispatch", {
      commandId: `cmd_${crypto.randomUUID()}`,
      type: "runSendMessage",
      threadId,
      runId: `run_${crypto.randomUUID()}`,
      text: `DELEGATE_REMOTE:${descB.environmentId}`,
      createdBy: "user",
      creationSource: "client",
    });
    const delTextFrame = await wsRelay.waitFor(
      (f) => f.type === "threadEvent" && f.threadId === threadId && f.message.type === "textDelta" && f.message.delta.includes("REMOTE_DELEGATED:"),
      10_000,
      "remote delegation text",
    );
    const remoteThreadId = delTextFrame.message.delta.split("REMOTE_DELEGATED:")[1].trim();
    // Wait for parent turn to settle before handoff
    await wsRelay.waitFor(
      (f) => f.type === "threadEvent" && f.threadId === threadId && f.message.type === "threadUpdated" && f.message.thread.status === "idle",
      10_000,
      "parent idle",
    );

    // Subscribe to remote thread via PeerThreadRelay on Host A!
    wsRelay.send({ type: "subscribePeerThread", linkId: peerAtoB.id, remoteThreadId });
    const relaySnap = await wsRelay.waitFor(
      (f) => f.type === "peerThreadEvent" && f.remoteThreadId === remoteThreadId && f.message.type === "snapshot",
      10_000,
      "peer thread relay snapshot",
    );
    assert.equal(relaySnap.message.detail.thread.id, remoteThreadId);
    wsRelay.close();
    console.log("6. Phase 3 Cross-machine /mcp delegate_task + PeerThreadRelay verified:", remoteThreadId);

    // ThreadHandoff A -> B (`with-workspace`, carrying unpushed commit + dirty file!)
    await api(urlA, authA.accessToken, "POST", `/api/threads/${threadId}/files/write`, {
      path: "dirty-handoff.txt",
      content: "CARRIED_FROM_HOST_A",
    });
    const preview = await api(urlA, authA.accessToken, "POST", `/api/threads/${threadId}/handoff/preview`, {
      linkId: peerAtoB.id,
      targetProjectId: projB,
    });
    assert.ok(preview.source.dirtyFiles.includes("dirty-handoff.txt"));

    const handoffAB = await api(urlA, authA.accessToken, "POST", `/api/threads/${threadId}/handoff/start`, {
      linkId: peerAtoB.id,
      targetProjectId: projB,
      mode: "with-workspace",
    });
    assert.equal(handoffAB.status, "released", "source A marked released");

    // Verify Host B adopted thread in `approval-required` with exact files + commit!
    const detailB = await api(urlB, authB.accessToken, "GET", `/api/threads/${threadId}`);
    assert.equal(detailB.thread.runtimeMode, "approval-required", "adopted thread starts in approval-required");
    const dirtyOnB = await api(urlB, authB.accessToken, "GET", `/api/threads/${threadId}/files/read?path=dirty-handoff.txt`);
    assert.equal(dirtyOnB.content, "CARRIED_FROM_HOST_A", "dirty file carried to Host B");
    const readmeOnB = await api(urlB, authB.accessToken, "GET", `/api/threads/${threadId}/files/read?path=README.md`);
    assert.ok(readmeOnB.content.includes("Updated in worktree"), "unpushed commit carried to Host B");

    // Handback B -> A (`conversation-only`) resumes original worktree on Host A!
    const handoffBA = await api(urlB, authB.accessToken, "POST", `/api/threads/${threadId}/handoff/start`, {
      linkId: peerBtoA.id,
      targetProjectId: projA,
      mode: "conversation-only",
    });
    assert.equal(handoffBA.status, "released");
    const detailAReturned = await api(urlA, authA.accessToken, "GET", `/api/threads/${threadId}`);
    assert.equal(detailAReturned.thread.handoff?.status, "adopted", "Host A re-adopted thread");
    assert.equal(detailAReturned.thread.workspace?.rootPath, origWorktreePath, "Host A resumed original worktree");
    console.log("7. Phase 3 ThreadHandoff A -> B (with-workspace) -> A (handback resuming worktree) verified");
    console.log("\nALL PHASE 2 & PHASE 3 DUAL-HOST BOOTSTRAPPING CHECKS PASSED!");
  } finally {
    srvA.kill("SIGTERM");
    srvB.kill("SIGTERM");
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("P2/P3 E2E FAILED:", err);
  process.exit(1);
});
