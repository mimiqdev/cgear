#!/usr/bin/env node
/**
 * Read-only doctor for an mmq-studio server instance.
 * Usage: node .agents/skills/verify/scripts/doctor.mjs --url http://127.0.0.1:7319
 */

import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
const urlIdx = process.argv.indexOf("--url");
const baseUrl = (urlIdx !== -1 && process.argv[urlIdx + 1] ? process.argv[urlIdx + 1] : "http://127.0.0.1:7319").replace(/\/+$/, "");

const report = {
  baseUrl,
  checkedAt: new Date().toISOString(),
  ok: true,
  checks: [],
};

function check(name, ok, detail) {
  report.checks.push({ name, ok, detail });
  if (!ok) report.ok = false;
}

const binPath = path.join(repoRoot, "target/release/mmq-server");
check("release-binary", fs.existsSync(binPath), binPath);

const webIndex = path.join(repoRoot, ".nsh/out/web/mmq-studio/index.html");
check("web-ui-bundle", fs.existsSync(webIndex), webIndex);

try {
  const htmlRes = await fetch(`${baseUrl}/`);
  const cc = htmlRes.headers.get("cache-control") ?? "";
  const ct = htmlRes.headers.get("content-type") ?? "";
  check("web-index-http-200", htmlRes.status === 200, `status=${htmlRes.status} content-type=${ct}`);
  check("web-index-no-cache", cc.includes("no-cache"), `cache-control=${cc || "<missing>"}`);
} catch (err) {
  check("web-index-http-200", false, String(err));
}

try {
  const envRes = await fetch(`${baseUrl}/api/environment`);
  if (envRes.status !== 200) {
    check("api-environment", false, `status=${envRes.status}`);
  } else {
    const env = await envRes.json();
    const providers = Array.isArray(env.providers) ? env.providers : [];
    check(
      "api-environment",
      Boolean(env.environmentId) && providers.length > 0,
      `env=${env.environmentId} protocol=${env.protocolVersion} providers=${providers.map((p) => `${p.instanceId}:${p.status?.type ?? "?"}(${p.models?.length ?? 0})`).join(",")}`,
    );
  }
} catch (err) {
  check("api-environment", false, String(err));
}

console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
