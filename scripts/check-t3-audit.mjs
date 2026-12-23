// Check the pinned audit's references. Matching symbols do not prove behavioral parity.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const upstream = process.argv[2] ?? "/tmp/t3code";
const audit = (file) => readFileSync(root + "docs/t3/audit/" + file, "utf8");
const snapshot = (repo, ref, file) =>
  execFileSync("git", ["-C", repo, "show", ref + ":" + file], { encoding: "utf8" });
const t3 = (file) => snapshot(upstream, "739704f19f2800bba80974f4b0fb28f8ecee43d6", file);
const local = (file) => snapshot(root, "6282427d1795a29375db0b50b8fec3a6155a39ad", file);
const modules = new Set();
for (const file of ["existing.md", "unstarted.md"]) {
  for (const [, id] of audit(file).matchAll(/^\|([AB]\d\d) /gm)) {
    assert(!modules.has(id), "duplicate " + id);
    modules.add(id);
  }
}
for (const [prefix, max] of [["A", 75], ["B", 52]]) {
  for (let n = 1; n <= max; n++) {
    const id = prefix + String(n).padStart(2, "0");
    assert(modules.has(id), "missing " + id);
  }
}
const methods = new Map();
for (const [file, group] of [["rpc.ts", "WS_METHODS"], ["orchestrationV2.ts", "ORCHESTRATION_V2_WS_METHODS"]]) {
  const path = "packages/contracts/src/" + file;
  const lines = t3(path).split("\n");
  const start = lines.indexOf("export const " + group + " = {");
  const end = lines.indexOf("} as const;", start);
  assert(start >= 0 && end > start, group);
  for (let i = start + 1; i < end; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("//")) continue;
    const match = line.match(/^(\w+): "([^"]+)",$/);
    assert(match, line);
    const [, key, name] = match;
    assert(!methods.has(name), name);
    methods.set(name, { declaration: "T/" + path + ":" + (i + 1), handler: "[" + group + "." + key + "]" });
  }
}
// Both indexes use five plain fields without embedded commas or quotes.
function index(file) {
  const entries = new Map();
  for (const line of audit(file).trim().split(/\r?\n/).slice(1)) {
    const fields = line.split(",");
    assert(fields.length === 5 && !line.includes('"'), line);
    assert(!entries.has(fields[0]) && methods.has(fields[0]), line);
    entries.set(fields[0], fields);
  }
  assert.equal(entries.size, methods.size, file);
  return entries;
}
const ws = t3("apps/server/src/ws.ts").split("\n");
const router = local("crates/cgear-server/src/http_ws.rs");
const commands = local("crates/cgear-core/src/orchestrator.rs");
const mcp = local("crates/cgear-server/src/mcp.rs");
const reviewed = index("rpc-review.csv");
const counts = new Map();
for (const [name, declaration, handler, topic] of index("rpc.csv").values()) {
  const expected = methods.get(name);
  assert.equal(declaration, expected.declaration, name);
  const line = handler.match(/^T\/apps\/server\/src\/ws\.ts:(\d+)$/);
  assert(line && ws[Number(line[1]) - 1]?.includes(expected.handler), name);
  const [, id, status, symbol, note] = reviewed.get(name);
  assert(modules.has(id) && topic.startsWith(id + " "), name);
  assert(["入口", "相邻", "未定位", "排除"].includes(status), name);
  assert.equal(status === "排除", id === "B32", name);
  assert.equal(Boolean(symbol), ["入口", "相邻"].includes(status), name);
  if (status === "相邻") assert(note, name);
  if (symbol) {
    assert(/^\w+$/.test(symbol), name);
    assert(new RegExp("\\b" + symbol + "\\b").test(router)
      || commands.includes("OrchestrationCommand::" + symbol + " {")
      || (symbol === "tool_definitions" && mcp.includes("fn tool_definitions(")), name);
  }
  counts.set(status, (counts.get(status) ?? 0) + 1);
}
console.log(modules.size, "modules,", methods.size, "RPCs", Object.fromEntries(counts));
