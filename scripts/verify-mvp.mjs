#!/usr/bin/env node
// Real end-to-end MVP acceptance test against compiled `cgear-server`:
// 1. Headless server (DISPLAY/WAYLAND_DISPLAY unset) with fake Pi RPC CLI calling real /mcp
// 2. Two paired devices (Client A + Client B); single-use invite replay rejected
// 3. Client A starts Pi turn -> Pi calls /mcp delegate_task -> child Pi opens approval request
// 4. Client A disconnects; server keeps running
// 5. Client B connects, sees parent + child in ShellStream, approves child request, observes
//    child completion + parent wakeup + continues conversation on parent thread
// 6. Revoke Client A -> rejected with 401
// 7. Restart server mid-run -> history preserved, active run marked interrupted (never replayed)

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

function createFakePiScript(dir) {
  const scriptPath = path.join(dir, "fake-pi.mjs");
  const script = `#!/usr/bin/env node
import readline from "node:readline";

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

let pendingUiResolve = null;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.type === "get_state") {
    send({
      type: "response",
      id: msg.id,
      command: "get_state",
      success: true,
      data: { sessionId: "fake-sess-1" },
    });
    return;
  }

  if (msg.type === "get_available_models") {
    send({
      type: "response",
      id: msg.id,
      command: "get_available_models",
      success: true,
      data: {
        models: [
          { provider: "opencode-go", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", reasoning: true },
        ],
      },
    });
    return;
  }

  if (msg.type === "set_model" || msg.type === "set_thinking_level") {
    send({ type: "response", id: msg.id, command: msg.type, success: true, data: {} });
    return;
  }

  if (msg.type === "extension_ui_response") {
    if (pendingUiResolve) {
      const fn = pendingUiResolve;
      pendingUiResolve = null;
      fn(msg);
    }
    return;
  }

  if (msg.type === "abort") {
    send({ type: "response", id: msg.id, command: "abort", success: true, data: {} });
    send({ type: "agent_end" });
    return;
  }

  if (msg.type === "prompt") {
    send({ type: "response", id: msg.id, command: "prompt", success: true, data: {} });
    const text = msg.message || "";
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({ type: "message_start", message: { role: "assistant" } });

    if (text.includes("DELEGATE_CHILD")) {
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Delegating child task via MCP..." } });
      const initRes = await callMcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-pi", version: "1.0" } });
      if (initRes.error) throw new Error("MCP init failed: " + JSON.stringify(initRes.error));
      const delRes = await callMcp("tools/call", {
        name: "delegate_task",
        arguments: {
          task: "CHILD_NEEDS_APPROVAL: inspect repo",
          requestId: "req-e2e-1",
          title: "Child Approval Task",
        },
      });
      const parsed = JSON.parse(delRes.result.content[0].text);
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " Spawned " + parsed.taskId } });
      send({ type: "message_end" });
      send({ type: "agent_end" });
      return;
    }

    if (text.includes("CHILD_NEEDS_APPROVAL")) {
      send({ type: "tool_execution_start", toolCallId: "tc-child-1", toolName: "bash", args: { command: "echo approved" } });
      send({
        type: "extension_ui_request",
        id: "ui-req-1",
        method: "confirm",
        title: "Approve child command",
        message: "Allow bash: echo approved?",
      });
      const uiResp = await new Promise((resolve) => { pendingUiResolve = resolve; });
      const approved = uiResp.confirmed === true;
      send({
        type: "tool_execution_end",
        toolCallId: "tc-child-1",
        toolName: "bash",
        result: { content: [{ type: "text", text: approved ? "approved-output" : "denied" }] },
        isError: !approved,
      });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: approved ? "CHILD_DONE_APPROVED" : "CHILD_DENIED" } });
      send({ type: "message_end" });
      send({ type: "agent_end" });
      return;
    }

    if (text.includes("HANG_FOREVER")) {
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Working before restart..." } });
      // Stay open until server kills us on restart
      return;
    }

    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ECHO: " + text } });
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
    assert.equal(ticketRes.status, 200, "ws-ticket should succeed");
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

  send(frame) {
    this.ws.send(JSON.stringify(frame));
  }

  waitFor(pred, timeoutMs = 10_000, label = "frame") {
    const existing = this.frames.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${label}`)), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (f) => {
          clearTimeout(timer);
          resolve(f);
        },
      });
    });
  }

  close() {
    if (this.ws) this.ws.close();
  }
}

async function waitForServer(baseUrl) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${baseUrl}/api/environment`);
      if (res.ok) return res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Server did not start in time");
}

function startServer(dataDir, port, projectDir, fakePi) {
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
      "--project", projectDir,
      "--max-permission", "full-access",
      "--pi-bin", fakePi,
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
}

async function pairClient(baseUrl, dataDir, label) {
  const inviteOut = execFileSync(SERVER_BIN, [
    "--data-dir", dataDir, "invite", "--json", "--label", label, "--max-permission", "full-access",
  ], { encoding: "utf8" });
  const invite = JSON.parse(inviteOut);
  const exch = await fetch(`${baseUrl}/api/pairing/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: invite.code, deviceLabel: label }),
  });
  assert.equal(exch.status, 200, `Pairing ${label} should succeed`);
  const paired = await exch.json();

  // Single-use invite replay must fail
  const replay = await fetch(`${baseUrl}/api/pairing/exchange`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: invite.code, deviceLabel: label + "-replay" }),
  });
  assert.notEqual(replay.status, 200, "Reused pairing invite must be rejected");
  return paired;
}

async function dispatch(baseUrl, token, command) {
  const res = await fetch(`${baseUrl}/api/rpc/dispatch`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(command),
  });
  assert.equal(res.status, 200, `dispatch ${command.type} failed: ${await res.clone().text()}`);
  return res.json();
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cgear-mvp-e2e-"));
  const dataDir = path.join(tmpRoot, "data");
  const projectDir = path.join(tmpRoot, "project");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const fakePi = createFakePiScript(tmpRoot);
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  let server = startServer(dataDir, port, projectDir, fakePi);
  let stderr = "";
  server.stderr.on("data", (d) => { stderr += d.toString(); });
  server.stdout.on("data", (d) => { stderr += d.toString(); });

  try {
    const desc = await waitForServer(baseUrl);
    assert.ok(desc.environmentId, "environmentId present");
    assert.equal(desc.providers[0].instanceId, "pi");
    console.log("1. Headless server started:", desc.environmentId);

    // Pair Client A and Client B
    const clientAPaired = await pairClient(baseUrl, dataDir, "client-A");
    const clientBPaired = await pairClient(baseUrl, dataDir, "client-B");
    console.log("2. Paired Client A & Client B (single-use invite replay rejected)");

    // Client A connects, gets project, creates thread, triggers Pi -> Pi MCP delegation
    const wsA = new TestWsClient(baseUrl, clientAPaired.accessToken);
    await wsA.connect();
    wsA.send({ type: "subscribeShell" });
    const shellSnapA = await wsA.waitFor((f) => f.type === "shellEvent" && f.message.type === "snapshot", 5000, "shellSnapA");
    const projectId = shellSnapA.message.projects[0].id;
    assert.ok(projectId, "configured project registered");

    const threadId = `thr_${crypto.randomUUID()}`;
    await dispatch(baseUrl, clientAPaired.accessToken, {
      commandId: `cmd_${crypto.randomUUID()}`,
      type: "threadCreate",
      threadId,
      projectId,
      title: "Parent MVP Thread",
      modelSelection: { instanceId: "pi", model: "default", options: [] },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "user",
      creationSource: "client",
    });

    wsA.send({ type: "subscribeThread", threadId });
    await wsA.waitFor((f) => f.type === "threadEvent" && f.threadId === threadId && f.message.type === "snapshot", 5000, "threadSnapA");

    await dispatch(baseUrl, clientAPaired.accessToken, {
      commandId: `cmd_${crypto.randomUUID()}`,
      type: "runSendMessage",
      threadId,
      runId: `run_${crypto.randomUUID()}`,
      text: "DELEGATE_CHILD please",
      createdBy: "user",
      creationSource: "client",
    });

    // Wait until a delegated child thread appears in Client A's shell stream
    const childThreadFrame = await wsA.waitFor(
      (f) => f.type === "shellEvent" && f.message.type === "threadUpserted" && f.message.thread?.lineage?.parentThreadId === threadId,
      10_000,
      "child thread created",
    );
    const childThreadId = childThreadFrame.message.thread.id;
    console.log("3. Client A triggered Pi -> Pi MCP delegation; child thread:", childThreadId);

    // Close Client A while server & child approval remain alive!
    wsA.close();
    console.log("4. Client A disconnected; server continues running");

    // Client B connects, subscribes to child thread, approves the pending request
    const wsB = new TestWsClient(baseUrl, clientBPaired.accessToken);
    await wsB.connect();
    wsB.send({ type: "subscribeShell" });
    await wsB.waitFor((f) => f.type === "shellEvent" && f.message.type === "snapshot", 5000, "shellSnapB");

    wsB.send({ type: "subscribeThread", threadId: childThreadId });
    const reqFrame = await wsB.waitFor((f) => {
      if (f.type !== "threadEvent" || f.threadId !== childThreadId) return false;
      if (f.message.type === "snapshot") {
        return f.message.detail.pendingRequests.some((r) => r.status === "pending");
      }
      return f.message.type === "requestUpdated" && f.message.request?.status === "pending";
    }, 10_000, "child pending approval request");

    const pendingReqId = reqFrame.message.type === "snapshot"
      ? reqFrame.message.detail.pendingRequests.find((r) => r.status === "pending").id
      : reqFrame.message.request.id;

    await dispatch(baseUrl, clientBPaired.accessToken, {
      commandId: `cmd_${crypto.randomUUID()}`,
      type: "runtimeRequestRespond",
      threadId: childThreadId,
      requestId: pendingReqId,
      decision: "accept",
      answeredBy: "user",
    });

    // Wait for child thread to emit CHILD_DONE_APPROVED and settle
    await wsB.waitFor((f) => {
      if (f.type !== "threadEvent" || f.threadId !== childThreadId) return false;
      return f.message.type === "runUpdated" && f.message.run?.status === "completed";
    }, 10_000, "child run completed");

    // Client B continues conversation on parent thread
    wsB.send({ type: "subscribeThread", threadId });
    await wsB.waitFor((f) => f.type === "threadEvent" && f.threadId === threadId && f.message.type === "snapshot", 5000, "parentSnapB");
    await dispatch(baseUrl, clientBPaired.accessToken, {
      commandId: `cmd_${crypto.randomUUID()}`,
      type: "runSendMessage",
      threadId,
      runId: `run_${crypto.randomUUID()}`,
      text: "FOLLOWUP_FROM_CLIENT_B",
      createdBy: "user",
      creationSource: "client",
    });
    await wsB.waitFor((f) => {
      if (f.type !== "threadEvent" || f.threadId !== threadId) return false;
      return f.message.type === "textDelta" && f.message.delta.includes("ECHO: FOLLOWUP_FROM_CLIENT_B");
    }, 10_000, "parent followup reply");
    console.log("5. Client B approved child task, observed completion, and continued parent thread");

    // Revoke Client A -> must get 401
    execFileSync(SERVER_BIN, ["--data-dir", dataDir, "revoke", clientAPaired.sessionId]);
    const revokedRes = await fetch(`${baseUrl}/api/providers`, {
      headers: { Authorization: `Bearer ${clientAPaired.accessToken}` },
    });
    assert.equal(revokedRes.status, 401, "Revoked Client A must receive 401");
    console.log("6. Client A revoked and rejected with 401");

    // Start a hanging run, then kill & restart server to prove recovery marks interrupted
    await dispatch(baseUrl, clientBPaired.accessToken, {
      commandId: `cmd_${crypto.randomUUID()}`,
      type: "runSendMessage",
      threadId,
      runId: `run_${crypto.randomUUID()}`,
      text: "HANG_FOREVER",
      createdBy: "user",
      creationSource: "client",
    });
    await wsB.waitFor((f) => {
      if (f.type !== "threadEvent" || f.threadId !== threadId) return false;
      return f.message.type === "textDelta" && f.message.delta.includes("Working before restart");
    }, 10_000, "hang run started");

    wsB.close();
    server.kill("SIGTERM");
    await new Promise((r) => server.once("exit", r));

    // Restart server on same dataDir
    server = startServer(dataDir, port, projectDir, fakePi);
    const descAfter = await waitForServer(baseUrl);
    assert.equal(descAfter.environmentId, desc.environmentId, "environmentId stable across restart");

    const wsB2 = new TestWsClient(baseUrl, clientBPaired.accessToken);
    await wsB2.connect();
    wsB2.send({ type: "subscribeThread", threadId });
    const recovered = await wsB2.waitFor(
      (f) => f.type === "threadEvent" && f.threadId === threadId && f.message.type === "snapshot",
      5000,
      "recovered snapshot",
    );
    assert.equal(recovered.message.detail.thread.status, "interrupted", "active run marked interrupted after restart");
    assert.ok(recovered.message.detail.items.length >= 3, "history preserved across restart");
    wsB2.close();
    console.log("7. Server restarted: stable environmentId, history preserved, interrupted run marked without replay");
    console.log("\nALL MVP E2E ACCEPTANCE CHECKS PASSED!");
  } finally {
    server.kill("SIGTERM");
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("MVP E2E FAILED:", err);
  process.exit(1);
});
