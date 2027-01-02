use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use cgear_contracts::permissions::RuntimeMode;
use cgear_contracts::settings::{McpServerConfig, McpTransport};

pub const PI_CGEAR_MCP_EXTENSION_FILENAME: &str = "pi-cgear-mcp-extension.mjs";
pub const CGEAR_MCP_URL_ENV: &str = "CGEAR_MCP_URL";
pub const CGEAR_MCP_BEARER_TOKEN_ENV: &str = "CGEAR_MCP_BEARER_TOKEN";
pub const CGEAR_EXTRA_MCP_SERVERS_ENV: &str = "CGEAR_EXTRA_MCP_SERVERS";
pub const CGEAR_DEVELOPER_INSTRUCTIONS_ENV: &str = "CGEAR_DEVELOPER_INSTRUCTIONS";
pub const CGEAR_RUNTIME_MODE_ENV: &str = "CGEAR_RUNTIME_MODE";
pub const CGEAR_LEAD_MODE_ENV: &str = "CGEAR_LEAD_MODE";
pub const CGEAR_LEAD_MODE_COORDINATOR_READ_ONLY: &str = "coordinator-read-only";
pub const CGEAR_PI_EXTENSION_PATH_ENV: &str = "CGEAR_PI_EXTENSION_PATH";
// Only a normal RPC session may install these values for its own extension.
pub(crate) const SESSION_ENV_KEYS: &[&str] = &[
    CGEAR_MCP_URL_ENV,
    CGEAR_MCP_BEARER_TOKEN_ENV,
    CGEAR_EXTRA_MCP_SERVERS_ENV,
    CGEAR_DEVELOPER_INSTRUCTIONS_ENV,
    CGEAR_LEAD_MODE_ENV,
    CGEAR_PI_EXTENSION_PATH_ENV,
    CGEAR_RUNTIME_MODE_ENV,
];

pub const PI_FILE_CHANGE_TOOLS: &[&str] = &["edit", "write"];

static STAGING_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PiMcpConfig {
    pub url: String,
    pub bearer_token: String,
}

impl PiMcpConfig {
    pub fn from_env_map(env: &BTreeMap<String, String>) -> Option<Self> {
        let url = env.get(CGEAR_MCP_URL_ENV)?.trim();
        let bearer_token = env.get(CGEAR_MCP_BEARER_TOKEN_ENV)?.trim();
        if url.is_empty() || bearer_token.is_empty() {
            return None;
        }
        Some(Self {
            url: url.to_owned(),
            bearer_token: bearer_token.to_owned(),
        })
    }
}

/// Returns the default runtime temp directory for the materialized Pi extension.
/// Never placed inside a project workspace.
pub fn default_extension_cache_dir() -> PathBuf {
    std::env::temp_dir().join("cgear-pi-extensions")
}

/// Atomically writes `pi-cgear-mcp-extension.mjs` into `cache_dir` and returns its path.
pub async fn materialize_mcp_extension(cache_dir: &Path) -> Result<PathBuf, std::io::Error> {
    tokio::fs::create_dir_all(cache_dir).await?;
    let dest = cache_dir.join(PI_CGEAR_MCP_EXTENSION_FILENAME);
    if let Ok(existing) = tokio::fs::read_to_string(&dest).await
        && existing == PI_CGEAR_MCP_EXTENSION_SOURCE
    {
        return Ok(dest);
    }

    // Stage in a unique sibling file and rename so concurrent Pi launches never see a partial script.
    let seq = STAGING_COUNTER.fetch_add(1, Ordering::Relaxed);
    let staging = cache_dir.join(format!(
        ".{PI_CGEAR_MCP_EXTENSION_FILENAME}.{}.{seq}.tmp",
        std::process::id()
    ));
    tokio::fs::write(&staging, PI_CGEAR_MCP_EXTENSION_SOURCE).await?;
    if let Err(err) = tokio::fs::rename(&staging, &dest).await {
        let _ = tokio::fs::remove_file(&staging).await;
        return Err(err);
    }
    Ok(dest)
}

pub fn runtime_mode_env_value(mode: RuntimeMode) -> &'static str {
    match mode {
        RuntimeMode::ApprovalRequired => "approval-required",
        RuntimeMode::AutoAcceptEdits => "auto-accept-edits",
        RuntimeMode::Auto => "auto",
        RuntimeMode::FullAccess => "full-access",
    }
}

/// Serializes enabled HTTP custom MCP servers for `CGEAR_EXTRA_MCP_SERVERS`.
pub fn extra_http_mcp_servers_json(servers: &[McpServerConfig]) -> Option<String> {
    let entries: Vec<serde_json::Value> = servers
        .iter()
        .filter(|server| server.enabled)
        .filter_map(|server| match &server.transport {
            McpTransport::Http { url, headers } => {
                if url.trim().is_empty() {
                    return None;
                }
                Some(serde_json::json!({
                    "name": server.name,
                    "url": url,
                    "headers": headers,
                }))
            }
            McpTransport::Stdio { .. } => None,
        })
        .collect();
    if entries.is_empty() {
        None
    } else {
        serde_json::to_string(&entries).ok()
    }
}

fn normalized_path_key(value: &str) -> String {
    value.replace('\\', "/").trim_end_matches('/').to_owned()
}

fn has_explicit_extension(args: &[String], extension_path: &str) -> bool {
    let wanted = normalized_path_key(extension_path);
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--extension" || arg == "-e" {
            if let Some(configured) = args.get(i + 1)
                && normalized_path_key(configured) == wanted
            {
                return true;
            }
            i += 2;
            continue;
        }
        if let Some(val) = arg
            .strip_prefix("--extension=")
            .or_else(|| arg.strip_prefix("-e="))
            && normalized_path_key(val) == wanted
        {
            return true;
        }
        i += 1;
    }
    false
}

pub struct PiLaunchSpec {
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

/// Builds RPC launch arguments and isolated per-session environment for Pi.
pub fn build_pi_rpc_launch(
    extra_args: &[String],
    base_env: &BTreeMap<String, String>,
    session_path: Option<&str>,
    extension_path: Option<&Path>,
    mcp: Option<&PiMcpConfig>,
    runtime_mode: RuntimeMode,
) -> PiLaunchSpec {
    let mut args = Vec::with_capacity(extra_args.len() + 6);
    args.push("--mode".to_owned());
    args.push("rpc".to_owned());
    if let Some(session) = session_path {
        args.push("--session".to_owned());
        args.push(session.to_owned());
    }
    args.extend(extra_args.iter().cloned());

    let ext_str = extension_path.map(|p| p.to_string_lossy().into_owned());
    if let Some(ref ext) = ext_str
        && !has_explicit_extension(&args, ext)
    {
        args.push("--extension".to_owned());
        args.push(ext.clone());
    }

    let mut env = base_env.clone();
    // Discard any inherited MCP credentials so they never leak across sessions.
    for &key in SESSION_ENV_KEYS {
        env.remove(key);
    }

    if let Some(ext) = ext_str {
        env.insert(CGEAR_PI_EXTENSION_PATH_ENV.to_owned(), ext);
        env.insert(
            CGEAR_RUNTIME_MODE_ENV.to_owned(),
            runtime_mode_env_value(runtime_mode).to_owned(),
        );
        if let Some(mcp_cfg) = mcp {
            env.insert(CGEAR_MCP_URL_ENV.to_owned(), mcp_cfg.url.clone());
            let token = mcp_cfg
                .bearer_token
                .strip_prefix("Bearer ")
                .unwrap_or(&mcp_cfg.bearer_token);
            env.insert(CGEAR_MCP_BEARER_TOKEN_ENV.to_owned(), token.to_owned());
        }
    }

    PiLaunchSpec { args, env }
}

/// Standalone ES module loaded by Pi via `--extension`.
/// Connects to `CGEAR_MCP_URL` over HTTP JSON-RPC (`tools/list`, `tools/call`) with bearer auth,
/// registers workbench orchestration tools via `pi.registerTool(...)`, and enforces
/// `CGEAR_RUNTIME_MODE` inside Pi's `tool_call` hook.
pub const PI_CGEAR_MCP_EXTENSION_SOURCE: &str = r#"import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const URL_ENV = "CGEAR_MCP_URL";
const TOKEN_ENV = "CGEAR_MCP_BEARER_TOKEN";
const RUNTIME_MODE_ENV = "CGEAR_RUNTIME_MODE";
const LEAD_MODE_ENV = "CGEAR_LEAD_MODE";
const EXTENSION_PATH_ENV = "CGEAR_PI_EXTENSION_PATH";
const EXTRA_SERVERS_ENV = "CGEAR_EXTRA_MCP_SERVERS";
const DEVELOPER_INSTRUCTIONS_ENV = "CGEAR_DEVELOPER_INSTRUCTIONS";
const PROTOCOL = "2025-06-18";

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "tool_search"]);
const FILE_CHANGE_TOOLS = new Set(["edit", "write"]);
const ORCHESTRATION_TOOL_ALLOWLIST = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "tool_search",
  "tool_call",
  "pull_request_read",
  "pull_request_list",
  "read_pull_request_guide",
  "list_thread_pull_requests",
  "ci_logs",
  "issue_read",
  "issue_list",
  "cgear_worktree_list",
  "cgear_worktree_status",
  "cgear_project_list",
  "cgear_project_read",
]);

function env(name) {
  const value = process.env[name];
  return value && value.length > 0 ? value : undefined;
}

function runtimeMode() {
  const value = env(RUNTIME_MODE_ENV);
  if (
    value === "approval-required" ||
    value === "auto-accept-edits" ||
    value === "auto" ||
    value === "full-access"
  ) {
    return value;
  }
  return "approval-required";
}

function sanitizeName(value, fallback) {
  const cleaned = String(value ?? "")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function normalizeHeaders(raw) {
  const headers = {};
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.name === "string" &&
        typeof entry.value === "string"
      ) {
        headers[entry.name] = entry.value;
      }
    }
  } else if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "string") headers[key] = value;
    }
  }
  return headers;
}

function parseExtraMcpServers() {
  const raw = env(EXTRA_SERVERS_ENV);
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const servers = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || item.enabled === false) continue;
    const name = typeof item.name === "string" ? item.name : "mcp";
    let url = typeof item.url === "string" ? item.url : undefined;
    let headers = item.headers;
    if (item.transport && typeof item.transport === "object") {
      if (item.transport.type === "http" && typeof item.transport.url === "string") {
        url = item.transport.url;
      }
      if (headers === undefined) headers = item.transport.headers;
    }
    if (!url || url.length === 0) continue;
    servers.push({
      name: sanitizeName(name, "mcp"),
      label: name,
      url,
      headers: normalizeHeaders(headers),
    });
  }
  return servers;
}

function isInside(root, target) {
  const prefix = root.endsWith(NodePath.sep) ? root : root + NodePath.sep;
  return target !== root && target.startsWith(prefix);
}

function resolveEditPath(input, cwd) {
  let target = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (target.startsWith("@")) target = target.slice(1);
  if (target === "~") target = NodeOS.homedir();
  else if (target.startsWith("~/")) target = NodePath.join(NodeOS.homedir(), target.slice(2));
  if (target.startsWith("file://")) target = NodeURL.fileURLToPath(target);
  if (target.length === 0 || target.includes("\0")) return undefined;
  return NodePath.resolve(cwd, target);
}

async function isWorkspaceEdit(toolName, input, cwd) {
  if (typeof input !== "object" || input === null || typeof input.path !== "string") return false;
  if (typeof cwd !== "string" || !NodePath.isAbsolute(cwd)) return false;
  try {
    const root = await NodeFSP.realpath(process.cwd());
    if (cwd !== process.cwd() && (await NodeFSP.realpath(cwd)) !== root) return false;
    const target = resolveEditPath(input.path, cwd);
    if (!target || (!isInside(cwd, target) && !isInside(root, target))) return false;
    let candidate = target;
    for (;;) {
      const real = await NodeFSP.realpath(candidate).catch((error) => {
        if (toolName === "write" && error?.code === "ENOENT") return undefined;
        throw error;
      });
      if (real !== undefined) {
        if (candidate === target) {
          if (!isInside(root, real)) return false;
          const stat = await NodeFSP.stat(real);
          return stat.isFile() && stat.nlink === 1;
        }
        return (real === root || isInside(root, real)) && (await NodeFSP.stat(real)).isDirectory();
      }
      const parent = NodePath.dirname(candidate);
      if (parent === candidate) return false;
      candidate = parent;
    }
  } catch {
    return false;
  }
}

function toolInputSummary(input) {
  let text;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  if (text.length <= 4000) return text;
  const hash = NodeCrypto.createHash("sha256").update(text, "utf16le").digest("hex");
  return `${text.slice(0, 4000)}\n... ${text.length - 4000} more characters not shown (sha256 ${hash})`;
}

function parseSseOrJson(body, contentType) {
  if (contentType.includes("text/event-stream")) {
    for (const line of body.split("\n")) {
      const trimmed = line.startsWith("data:") ? line.slice(5).trim() : "";
      if (trimmed.length === 0) continue;
      const parsed = JSON.parse(trimmed);
      if (parsed.id !== undefined || parsed.result !== undefined || parsed.error !== undefined) {
        return parsed;
      }
    }
    throw new Error("MCP SSE response had no JSON-RPC payload.");
  }
  return JSON.parse(body);
}

function shouldRegisterTool(name) {
  return (
    ORCHESTRATION_TOOL_ALLOWLIST.has(name) ||
    name === "cgear_submit_output" ||
    name.startsWith("cgear_thread_") ||
    name.startsWith("cgear_topic_") ||
    name.startsWith("cgear_git_")
  );
}

function mcpModelContent(result) {
  if (result === null || result === undefined) return [];
  if (typeof result !== "object") return [{ type: "text", text: String(result) }];
  const content = [];
  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part?.type === "text" && typeof part.text === "string") {
        content.push({ type: "text", text: part.text });
      } else if (part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
        content.push({ type: "image", data: part.data, mimeType: part.mimeType });
      }
    }
  }
  if (content.length === 0) {
    content.push({ type: "text", text: JSON.stringify(result.structuredContent ?? result) });
  }
  return content;
}

function createMcpClient(endpoint, token, customHeaders = {}) {
  let nextId = 1;
  let sessionId;

  const headers = () => {
    const next = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": PROTOCOL,
      ...customHeaders,
    };
    if (token) {
      next.authorization = token.startsWith("Bearer ") ? token : `Bearer ${token}`;
    }
    if (sessionId) next["mcp-session-id"] = sessionId;
    return next;
  };

  const request = async (method, params, signal) => {
    const id = nextId++;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      ...(signal ? { signal } : {}),
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`MCP ${method} failed (${response.status}): ${body.slice(0, 400)}`);
    }
    if (body.length === 0) return undefined;
    const parsed = parseSseOrJson(body, response.headers.get("content-type") ?? "");
    if (parsed.error) {
      throw new Error(parsed.error.message ?? `MCP ${method} returned an error`);
    }
    return parsed.result;
  };

  const notify = async (method, params, signal) => {
    await fetch(endpoint, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      ...(signal ? { signal } : {}),
    });
  };

  return {
    async connect(signal) {
      await request(
        "initialize",
        {
          protocolVersion: PROTOCOL,
          capabilities: {},
          clientInfo: { name: "cgear-pi-mcp", version: "1.0.0" },
        },
        signal,
      );
      await notify("notifications/initialized", {}, signal).catch(() => undefined);
    },
    async listTools(signal) {
      const tools = [];
      let cursor;
      do {
        const result = await request("tools/list", cursor ? { cursor } : {}, signal);
        tools.push(...(result?.tools ?? []));
        cursor = result?.nextCursor;
      } while (cursor);
      return tools;
    },
    async callTool(name, args, signal) {
      return request("tools/call", { name, arguments: args }, signal);
    },
  };
}

export default async function cgearMcpExtension(pi) {
  const readOnlyMcpTools = new Set();
  const cgearMcpTools = new Set();

  const isExtensionToolInSet = (name, allowedSet) => {
    const extensionPath = env(EXTENSION_PATH_ENV);
    if (!extensionPath || !allowedSet.has(name) || typeof pi.getAllTools !== "function") {
      return false;
    }
    return pi
      .getAllTools()
      .some(
        (tool) =>
          tool.name === name &&
          typeof tool.sourceInfo?.path === "string" &&
          NodePath.resolve(tool.sourceInfo.path) === NodePath.resolve(extensionPath),
      );
  };

  const isReadOnlyMcpTool = (name) => isExtensionToolInSet(name, readOnlyMcpTools);
  const isCgearMcpTool = (name) => isExtensionToolInSet(name, cgearMcpTools);
  const isBuiltinReadOnlyTool = (name) => {
    if (!READ_ONLY_TOOLS.has(name)) return false;
    if (typeof pi.getAllTools !== "function") return false;
    const matches = pi.getAllTools().filter((tool) => tool.name === name);
    if (matches.length === 0) return true;
    return matches.every(
      (tool) =>
        !tool.sourceInfo ||
        tool.sourceInfo.source === "builtin" ||
        (tool.sourceInfo.source === undefined && typeof tool.sourceInfo.path !== "string"),
    );
  };

  pi.on("tool_call", async (event, ctx) => {
    const { toolName, input } = event;
    if (env(LEAD_MODE_ENV) === "coordinator-read-only") {
      if (isBuiltinReadOnlyTool(toolName) || isCgearMcpTool(toolName)) return;
      return {
        block: true,
        reason: `${toolName} is blocked: Topic Lead is restricted to read-only coordination mode.`,
      };
    }

    const mode = runtimeMode();
    if (mode === "full-access" || mode === "auto") return;

    if (READ_ONLY_TOOLS.has(toolName) || isReadOnlyMcpTool(toolName)) return;

    if (
      mode === "auto-accept-edits" &&
      FILE_CHANGE_TOOLS.has(toolName) &&
      (await isWorkspaceEdit(toolName, input, ctx.cwd))
    ) {
      return;
    }

    const approved = await ctx.ui.confirm(
      `Allow ${toolName}?`,
      toolInputSummary(input),
      ctx.signal ? { signal: ctx.signal } : {},
    );
    if (!approved) {
      return { block: true, reason: `${toolName} was declined in CGEAR Studio.` };
    }
  });

  const registerServerTools = (source, catalog) => {
    for (const tool of catalog) {
      if (!tool?.name) continue;
      if (source.filter && !source.filter(tool.name)) continue;
      const registeredName = source.nameFor(tool.name);
      if (!registeredName) continue;
      if (tool.annotations?.readOnlyHint === true) {
        readOnlyMcpTools.add(registeredName);
      }
      if (source.isBuiltin === true) {
        cgearMcpTools.add(registeredName);
      }
      const schema = tool.inputSchema ?? { type: "object", properties: {} };
      pi.registerTool({
        name: registeredName,
        label: tool.name,
        description: tool.description ?? tool.name,
        parameters: {
          ...schema,
          type: schema.type ?? "object",
          properties: schema.properties ?? {},
        },
        async execute(_toolCallId, params, signal) {
          const result = await source.client.callTool(tool.name, params ?? {}, signal);
          const content = mcpModelContent(result);
          const isError = result?.isError === true;
          if (isError && !content.some((p) => p.type === "text" && p.text.length > 0)) {
            content.push({ type: "text", text: `MCP tool ${tool.name} returned an error` });
          }
          return {
            content,
            details: { server: source.server, tool: tool.name },
            ...(isError ? { isError: true } : {}),
          };
        },
      });
    }
  };

  const developerInstructions = env(DEVELOPER_INSTRUCTIONS_ENV);
  if (developerInstructions) {
    pi.on("before_agent_start", async (event) => {
      const base = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
      const systemPrompt = base.length > 0
        ? `${base}\n\n${developerInstructions}`
        : developerInstructions;
      return { systemPrompt };
    });
  }

  const sources = [];
  const endpoint = env(URL_ENV);
  const token = env(TOKEN_ENV);
  if (endpoint && token) {
    sources.push({
      client: createMcpClient(endpoint, token),
      server: "t3-code",
      isBuiltin: true,
      filter: shouldRegisterTool,
      nameFor: (toolName) => `mcp__t3-code__${toolName}`,
    });
  }
  if (env(LEAD_MODE_ENV) !== "coordinator-read-only") {
    for (const extra of parseExtraMcpServers()) {
      const serverKey = extra.name;
      sources.push({
        client: createMcpClient(extra.url, undefined, extra.headers),
        server: extra.label,
        isBuiltin: false,
        filter: null,
        nameFor: (toolName) => `mcp__${serverKey}__${sanitizeName(toolName, "tool")}`,
      });
    }
  }
  if (sources.length === 0) return;

  const ensureSourceStarted = (source) => {
    if (source.started) return source.started;
    const attempt = (async () => {
      const signal = AbortSignal.timeout(10_000);
      await source.client.connect(signal);
      const catalog = await source.client.listTools(signal);
      registerServerTools(source, catalog);
    })();
    source.started = attempt;
    attempt.catch(() => {
      if (source.started === attempt) source.started = undefined;
    });
    return attempt;
  };

  const ensureStarted = () =>
    Promise.allSettled(sources.map((source) => ensureSourceStarted(source)));

  await ensureStarted();
  pi.on("session_start", async () => {
    await ensureStarted();
  });
}
"#;
