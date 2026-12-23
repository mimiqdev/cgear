#!/usr/bin/env node
// A synthetic Pi that holds each prompt open until the isolated server exits.
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  console.log("1.2.3");
  process.exit(0);
}
const sessionIndex = process.argv.indexOf("--session");
const sessionFile = sessionIndex < 0
  ? process.env.VERIFY_PROMPTS + "-" + process.pid + ".jsonl"
  : process.argv[sessionIndex + 1];
const model = { provider: "verify", id: "default", name: "Default", contextWindow: 200000 };
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, type, message } = JSON.parse(line);
  if (type === "extension_ui_response") {
    fs.appendFileSync(process.env.VERIFY_PROMPTS, "answer:" + id + "\n");
    console.log(JSON.stringify({ type: "agent_end" }));
    return;
  }
  let data = {};
  if (type === "get_state") data = { model, sessionId: "verify-" + process.pid, sessionFile };
  if (type === "get_available_models") data = { models: [
    model,
    { ...model, id: "alpha", name: "Verify Alpha", reasoning: true },
    { ...model, id: "beta", name: "Verify Beta", reasoning: true },
  ] };
  if (type === "clear_queue") data = { steering: [], followUp: [] };
  console.log(JSON.stringify({ id, type: "response", command: type, success: true, data }));
  if (type === "prompt") {
    fs.appendFileSync(process.env.VERIFY_PROMPTS + ".sessions",
      JSON.stringify({ sessionFile, resumed: sessionIndex >= 0 }) + "\n");
    fs.appendFileSync(process.env.VERIFY_PROMPTS, message.includes("ordinary restart probe") ? "ordinary\n" : "goal\n");
    console.log(JSON.stringify({ type: "agent_start" }));
    console.log(JSON.stringify({ type: "turn_start" }));
    if (message.startsWith("B41 source ")) {
      const { environmentId, projectId, threadId } = JSON.parse(message.slice("B41 source ".length));
      const endpoint = new URL(process.env.CGEAR_MCP_URL);
      if (endpoint.hostname !== "127.0.0.1") throw new Error("Expected isolated MCP");
      const now = new Date().toISOString();
      fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: "Bearer " + process.env.CGEAR_MCP_BEARER_TOKEN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 41, method: "tools/call", params: {
          name: "cgear_thread_import",
          arguments: {
            projectId, source: { environmentId, threadId, handoffId: "browser-import" },
            title: "Imported review", modelSelection: { instanceId: "pi", model: "default" },
            messages: [
              { role: "user", text: "B41 question", createdAt: now },
              { role: "assistant", text: "B41 answer", createdAt: now },
            ],
            continuationPrompt: "B41 continuation",
          },
        }}),
      }).then(response => response.json()).then(({ result }) => {
        if (!result?.structuredContent?.created) throw new Error("Import failed");
        console.log(JSON.stringify({ type: "agent_end" }));
      });
    }
    if (message.endsWith("B41 continuation")) {
      const correct = message.split("B41 question").length === 2 && message.split("B41 answer").length === 2;
      console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: {
        type: "text_delta", contentIndex: 0, delta: correct ? "History delivered once" : "Unexpected history",
      }}));
      console.log(JSON.stringify({ type: "agent_end" }));
    }
    if (message.includes("Report delegated result") || message.includes("A24 result probe")) {
      console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: {
        type: "text_delta", contentIndex: 0, delta: message.includes("A24 result probe")
          ? "Parent received result" : "Child result evidence",
      }}));
      console.log(JSON.stringify({ type: "agent_end" }));
    }
    if (message.includes("Plan card check")) {
      console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: {
        type: "text_delta", contentIndex: 0, delta: "<proposed_plan>\n# Verification plan\n\n- Check delivery\n</proposed_plan>",
      }}));
      console.log(JSON.stringify({ type: "agent_end" }));
    }
    if (message.includes("Keep running")) {
      const toolCallId = "command-probe";
      console.log(JSON.stringify({ type: "tool_execution_start", toolCallId, toolName: "bash",
        args: { command: "echo synthetic" } }));
      console.log(JSON.stringify({ type: "tool_execution_update", toolCallId,
        partialResult: { content: [{ type: "text", text: "synthetic tail" }] } }));
    }
    if (message === "Timeline sample 18") {
      console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: {
        type: "text_delta", contentIndex: 0, delta: "```html\n<p>Preview sample</p>\n```",
      }}));
    }
    if (message.includes("Timeline sample ")) {
      console.log(JSON.stringify({ type: "agent_end" }));
    }
    if (message.includes("verify shared approval")) {
      console.log(JSON.stringify({
        type: "extension_ui_request", method: "confirm", id: "shared-check",
        title: "Approve test operation?", message: "Isolated approval check",
      }));
    }
  }
});
