#!/usr/bin/env node
// A synthetic Pi that holds each prompt open until the isolated server exits.
const fs = require("node:fs");
const readline = require("node:readline");
if (process.argv.includes("--version")) {
  console.log("1.2.3");
  process.exit(0);
}
const model = { provider: "verify", id: "default", name: "Default", contextWindow: 200000 };
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, type, message } = JSON.parse(line);
  let data = {};
  if (type === "get_state") data = { model, sessionId: "verify-" + process.pid };
  if (type === "get_available_models") data = { models: [model] };
  if (type === "clear_queue") data = { steering: [], followUp: [] };
  console.log(JSON.stringify({ id, type: "response", command: type, success: true, data }));
  if (type === "prompt") {
    fs.appendFileSync(process.env.VERIFY_PROMPTS, message.includes("ordinary restart probe") ? "ordinary\n" : "goal\n");
    console.log(JSON.stringify({ type: "agent_start" }));
    console.log(JSON.stringify({ type: "turn_start" }));
  }
});
