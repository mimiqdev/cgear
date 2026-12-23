#!/usr/bin/env node
/**
 * Repository structural & anti-regression checks for c-gear.
 * Each check encodes a real past mistake from git history so agents cannot repeat it.
 *
 * Usage:
 *   node scripts/check-repo.mjs
 *   node scripts/check-repo.mjs --root /path/to/checkout
 */

import fs from "node:fs";
import path from "node:path";

const rootIdx = process.argv.indexOf("--root");
const REPO_ROOT = rootIdx !== -1 && process.argv[rootIdx + 1]
  ? path.resolve(process.argv[rootIdx + 1])
  : path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

const failures = [];

function fail(rule, file, line, detail, fix) {
  const loc = line ? `${file}:${line}` : file;
  failures.push({ rule, loc, detail, fix });
}

function walkFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "target" || entry.name === "node_modules" || entry.name === ".nsh" || entry.name === ".git") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function rel(file) {
  return path.relative(REPO_ROOT, file);
}

// 1. Forbid legacy `t3_thread_*` MCP tool names (real fix: cf85b29).
{
  const files = [
    ...walkFiles(path.join(REPO_ROOT, "crates"), [".rs"]),
    ...walkFiles(path.join(REPO_ROOT, "src"), [".ts", ".tsx"]),
  ];
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((text, idx) => {
      if (text.includes("t3_thread_")) {
        fail(
          "no-t3-thread-prefix",
          rel(file),
          idx + 1,
          "Found legacy `t3_thread_` MCP tool prefix.",
          "Use `cgear_thread_` (cgear_thread_list / cgear_thread_read / cgear_thread_send / cgear_thread_interrupt).",
        );
      }
    });
  }
}

// 2. Forbid T3 Connect / relay cloud re-introduction (core architectural boundary).
{
  const files = [
    ...walkFiles(path.join(REPO_ROOT, "crates"), [".rs"]),
    ...walkFiles(path.join(REPO_ROOT, "src"), [".ts", ".tsx"]),
  ];
  const forbidden = /\b(t3-connect|t3connect|relay\.t3\.gg)\b/i;
  for (const file of files) {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((text, idx) => {
      if (forbidden.test(text)) {
        fail(
          "no-t3-connect",
          rel(file),
          idx + 1,
          "T3 Connect / cloud relay reference found.",
          "c-gear uses direct-IP pairing and server-to-server PeerLinks only.",
        );
      }
    });
  }
}

// 3. Guard against NSH Dialog + `<Scroll class="...flex-1...">` collapsing to 0px height
//    when the Dialog body only sets `maxHeight` without a definite `height` (real fix: f71757b).
{
  const uiFiles = walkFiles(path.join(REPO_ROOT, "src/ui"), [".tsx"]);
  for (const file of uiFiles) {
    const content = fs.readFileSync(file, "utf8");
    if (!content.includes("<Dialog")) continue;
    const dialogStart = content.indexOf("<Dialog");
    const afterDialog = content.slice(dialogStart);
    const hasFlexScroll = /<Scroll\b[^>]*\bflex-1\b/.test(afterDialog);
    if (!hasFlexScroll) continue;
    const hasDefiniteHeight = /style=\{\{[^}]*\bheight\s*:/.test(afterDialog);
    if (!hasDefiniteHeight) {
      const scrollIdx = content.indexOf("<Scroll", dialogStart);
      const line = content.slice(0, scrollIdx).split("\n").length;
      fail(
        "dialog-flex-scroll-height",
        rel(file),
        line,
        "`<Scroll class=\"...flex-1...\">` inside `<Dialog>` without a definite `style={{ height: ... }}` container collapses to 0px in NSH Yoga layout.",
        "Give the Dialog's root `<View>` a definite `style={{ height: 480 }}` (or remove `flex-1` from `<Scroll>`).",
      );
    }
  }
}

// 4. Ensure static HTML Web UI responses disable caching (real fix: 63bd94c).
{
  const httpWs = path.join(REPO_ROOT, "crates/cgear-server/src/http_ws.rs");
  if (fs.existsSync(httpWs)) {
    const content = fs.readFileSync(httpWs, "utf8");
    if (!content.includes("no-cache") || !content.includes("CACHE_CONTROL")) {
      fail(
        "web-html-no-cache",
        rel(httpWs),
        null,
        "Static Web UI handler must set `Cache-Control: no-cache, ...` on HTML responses.",
        "Set `header::CACHE_CONTROL` to `no-cache, no-store, must-revalidate` for `.html` in `serve_web_asset`.",
      );
    }
    // 5. Ensure large payload routes raise Axum's 2 MiB default body limit (real fixes: b821e0c, c8ca201).
    for (const route of ["/api/rpc/dispatch", "/api/attachments", "/api/peer/handoff/receive"]) {
      const idx = content.indexOf(route);
      if (idx === -1) continue;
      const snippet = content.slice(idx, idx + 300);
      if (!snippet.includes("DefaultBodyLimit::max")) {
        const line = content.slice(0, idx).split("\n").length;
        fail(
          "large-body-limit",
          rel(httpWs),
          line,
          `Route \`${route}\` is missing \`DefaultBodyLimit::max(...)\` and will reject payloads > 2 MiB.`,
          `Attach \`.layer(axum::extract::DefaultBodyLimit::max(...))\` to \`${route}\`.`,
        );
      }
    }
  }
}

if (failures.length > 0) {
  console.error(`check-repo FAILED (${failures.length} issue${failures.length === 1 ? "" : "s"}):\n`);
  for (const f of failures) {
    console.error(`  [${f.rule}] ${f.loc}`);
    console.error(`    Problem: ${f.detail}`);
    console.error(`    Fix:     ${f.fix}\n`);
  }
  process.exit(1);
}

console.log("✓ check-repo passed (5 structural checks, 0 violations)");
