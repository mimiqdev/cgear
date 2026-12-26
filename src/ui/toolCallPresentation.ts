import type { TurnItem } from "../contracts";

type ToolCallItem = Extract<TurnItem, { type: "tool_call" }>;

export type ToolCallCategory = "read" | "search" | "edit" | "command" | "tool";

export interface ToolCallHeaderPresentation {
  /** Compact single-line tool label (never wraps or dumps multi-line commands). */
  readonly label: string;
  /** Single-line summary beside the label (summary text, command first line, or file path). */
  readonly detail: string;
  /** Whether `detail` should render in monospace (commands, paths) vs regular sans (summaries). */
  readonly detailMono: boolean;
  /** Optional subtle line-count suffix for multi-line commands (e.g. "261 lines"). */
  readonly lineCountHint: string | null;
  /** Full raw command text when this tool call executes a shell command. */
  readonly rawCommand: string | null;
  /** Number of lines in `rawCommand`, or 0 when not a command. */
  readonly commandLineCount: number;
  /** Extra JSON-serializable input fields worth displaying after omitting the command itself. */
  readonly extraInput: Record<string, unknown> | null;
}

const PATH_KEY_NAMES = [
  "path",
  "Path",
  "filePath",
  "file_path",
  "target_file",
  "filename",
  "file",
] as const;

const COMMAND_KEY_NAMES = ["command", "CommandLine", "cmd", "script"] as const;
const SUMMARY_KEY_NAMES = ["toolSummary", "description", "summary", "title"] as const;

const COMMAND_META_SKIP_KEYS = new Set<string>([
  "command",
  "CommandLine",
  "cmd",
  "script",
  "toolSummary",
  "WaitMsBeforeAsync",
  "NotificationTimeoutSeconds",
  "IsDaemon",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normalizeSingleLine(text: string, maxLen = 140): string {
  const first = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (first === undefined) return "";
  const collapsed = first.replace(/\s+/g, " ");
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen)}…` : collapsed;
}

function countLines(text: string): number {
  const trimmed = text.replace(/\r?\n+$/, "");
  if (trimmed === "") return 0;
  return trimmed.split(/\r?\n/).length;
}

function isLikelyFilePath(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 260) return false;
  if (trimmed.includes("\n") || trimmed.includes("\r")) return false;
  if (/^https?:\/\//i.test(trimmed)) return false;
  if (trimmed.includes("/") || /\.[a-z0-9]{1,10}$/i.test(trimmed)) {
    return !/\s{2,}/.test(trimmed);
  }
  return false;
}

export function extractToolCallPaths(input: unknown): string[] {
  const record = asRecord(input);
  if (record === null) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: unknown) => {
    if (typeof candidate !== "string") return;
    const trimmed = candidate.trim();
    if (!isLikelyFilePath(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    found.push(trimmed);
  };

  for (const key of PATH_KEY_NAMES) {
    if (key in record) add(record[key]);
  }
  if (Array.isArray(record.paths)) {
    for (const entry of record.paths) add(entry);
  }
  if (Array.isArray(record.files)) {
    for (const entry of record.files) add(entry);
  }
  return found.slice(0, 4);
}

/**
 * Extracts the raw (unflattened) command text from a tool call's input, or falls
 * back to `toolName` when a provider (such as Antigravity ACP) puts the shell
 * command directly in `toolName`.
 */
export function extractRawToolCommand(input: unknown, toolName?: string): string | null {
  const record = asRecord(input);
  if (record !== null) {
    for (const key of COMMAND_KEY_NAMES) {
      const val = record[key];
      if (typeof val === "string" && val.trim() !== "") {
        return val.trim();
      }
    }
  }
  if (typeof toolName === "string" && isRawCommandToolName(toolName)) {
    return toolName.trim();
  }
  return null;
}

/**
 * Single-line command preview suitable for inline work-group status and headers.
 */
export function extractToolCommandPreview(input: unknown, toolName?: string): string | null {
  const raw = extractRawToolCommand(input, toolName);
  if (raw === null) return null;
  const line = normalizeSingleLine(raw, 120);
  return line === "" ? null : line;
}

export function extractToolSummary(input: unknown): string | null {
  const record = asRecord(input);
  if (record === null) return null;
  for (const key of SUMMARY_KEY_NAMES) {
    const val = record[key];
    if (typeof val === "string" && val.trim() !== "") {
      const line = normalizeSingleLine(val, 120);
      if (line !== "") return line;
    }
  }
  return null;
}

function isRawCommandToolName(toolName: string): boolean {
  const trimmed = toolName.trim();
  if (trimmed === "") return false;
  if (trimmed.includes("\n") || trimmed.includes("\r")) return true;
  // Standard tool identifiers (snake_case, kebab-case, dot.names, CamelCase) have no spaces.
  if (!/\s/.test(trimmed)) return false;
  // Exclude structured human titles like "File src/foo.ts" or "MCP Tool watch_pull_request".
  if (/^(File|MCP Tool)\s+/i.test(trimmed)) return false;
  // Shell commands have flags, pipes, redirections, assignments, quotes, or common command prefixes.
  return (
    /[|&;<>`$"'=]/.test(trimmed) ||
    /\s-[A-Za-z-]/.test(trimmed) ||
    /^(cd|rg|git|npm|npx|pnpm|yarn|node|python|python3|cargo|rustc|nsh|ls|cat|head|tail|sed|awk|grep|find|curl|sqlite3|gh|sh|bash|zsh|mkdir|rm|cp|mv|chmod|echo|printf|env)\b/.test(
      trimmed,
    )
  );
}

export function classifyToolCallItem(item: Pick<ToolCallItem, "toolName" | "input">): ToolCallCategory {
  const name = item.toolName.toLowerCase();
  const record = asRecord(item.input);
  if (
    extractRawToolCommand(item.input, item.toolName) !== null ||
    /^(bash|sh|shell|exec|terminal|cmd|run_command|command|run)\b/.test(name) ||
    /shell|exec|command|terminal/.test(name)
  ) {
    return "command";
  }
  if (
    record !== null &&
    ("Edits" in record || "Replacement" in record || "Content" in record || "edits" in record)
  ) {
    return "edit";
  }
  if (/edit|write|patch|replace|create_file|delete|remove|insert|modify|update_file/.test(name)) {
    return "edit";
  }
  if (/search|grep|rg|find|glob|list_dir|list_files|browse|query|lookup/.test(name)) {
    return "search";
  }
  if (
    /^file\s+/.test(name) ||
    /read|cat|view|open_file|get_file|inspect|stat|fetch/.test(name)
  ) {
    return "read";
  }
  return "tool";
}

function buildExtraCommandInput(input: unknown): Record<string, unknown> | null {
  const record = asRecord(input);
  if (record === null) return null;
  const extra: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(record)) {
    if (COMMAND_META_SKIP_KEYS.has(key) || value === undefined || value === null) continue;
    extra[key] = value;
    count += 1;
  }
  return count > 0 ? extra : null;
}

function formatLineRangeSuffix(record: Record<string, unknown> | null): string {
  if (record === null) return "";
  const start = record.StartLine ?? record.startLine ?? record.start_line;
  const end = record.EndLine ?? record.endLine ?? record.end_line;
  if (typeof start === "number" && Number.isFinite(start)) {
    if (typeof end === "number" && Number.isFinite(end) && end >= start) {
      return `:${start}-${end}`;
    }
    return `:${start}`;
  }
  return "";
}

function formatCleanPathDetail(rawPath: string, lineSuffix: string): string {
  const trimmed = rawPath.trim();
  // Strip noisy relative parent prefixes like "../../../../../tmp/t3code/..." while keeping readable tail.
  const withoutDotDot = trimmed.replace(/^(?:\.\.\/)+/, "");
  return `${withoutDotDot}${lineSuffix}`;
}

export function resolveToolCallPresentation(
  item: Pick<ToolCallItem, "toolName" | "input" | "status">,
): ToolCallHeaderPresentation {
  const record = asRecord(item.input);
  const paths = extractToolCallPaths(item.input);
  const rawCommand = extractRawToolCommand(item.input, item.toolName);
  const summary = extractToolSummary(item.input);
  const category = classifyToolCallItem(item);

  // 1. Shell / command calls (including multi-line heredocs & Antigravity ACP raw command toolNames)
  if (rawCommand !== null || category === "command") {
    const lineCount = rawCommand !== null ? countLines(rawCommand) : 0;
    const lineCountHint = lineCount > 1 ? `${lineCount} lines` : null;
    const firstCmdLine = rawCommand !== null ? normalizeSingleLine(rawCommand, 140) : "";

    const detail =
      summary !== null
        ? summary
        : firstCmdLine !== ""
          ? firstCmdLine
          : item.status === "inProgress"
            ? "Running…"
            : item.status === "pending"
              ? "Queued"
              : "";

    const rawToolLabel = isRawCommandToolName(item.toolName)
      ? "Command"
      : normalizeSingleLine(item.toolName, 28) || "Command";

    return {
      label: rawToolLabel,
      detail,
      detailMono: summary === null && firstCmdLine !== "",
      lineCountHint,
      rawCommand,
      commandLineCount: lineCount,
      extraInput: rawCommand !== null ? buildExtraCommandInput(item.input) : null,
    };
  }

  // 2. Antigravity ACP "File <path>" read/edit calls
  if (/^File\s+/i.test(item.toolName.trim())) {
    const isEdit = category === "edit";
    const filePath = paths[0] ?? item.toolName.trim().replace(/^File\s+/i, "");
    const rangeSuffix = formatLineRangeSuffix(record);
    return {
      label: isEdit ? "Edit" : "Read",
      detail: formatCleanPathDetail(filePath, rangeSuffix),
      detailMono: true,
      lineCountHint: null,
      rawCommand: null,
      commandLineCount: 0,
      extraInput: null,
    };
  }

  // 3. Antigravity ACP "MCP Tool <name>" calls
  if (/^MCP Tool\s+/i.test(item.toolName.trim()) && record !== null) {
    const serverName = typeof record.ServerName === "string" ? record.ServerName.trim() : "";
    const toolName =
      typeof record.ToolName === "string" && record.ToolName.trim() !== ""
        ? record.ToolName.trim()
        : item.toolName.trim().replace(/^MCP Tool\s+/i, "");
    const nestedArgs = asRecord(record.Arguments);
    const nestedTool =
      toolName === "tool_call" && nestedArgs !== null && typeof nestedArgs.name === "string"
        ? nestedArgs.name.trim()
        : toolName;
    return {
      label: serverName !== "" ? `MCP · ${serverName}` : "MCP",
      detail: normalizeSingleLine(nestedTool, 120),
      detailMono: true,
      lineCountHint: null,
      rawCommand: null,
      commandLineCount: 0,
      extraInput: null,
    };
  }

  // 4. Generic tool calls: strictly clamp label to 1 short line so no provider payload can blow up row height.
  const cleanLabel = normalizeSingleLine(item.toolName, 36) || "Tool";
  const rangeSuffix = formatLineRangeSuffix(record);
  const detail =
    summary !== null
      ? summary
      : paths[0] !== undefined
        ? formatCleanPathDetail(paths[0], rangeSuffix)
        : item.status === "inProgress"
          ? "Running…"
          : item.status === "pending"
            ? "Queued"
            : "";

  return {
    label: cleanLabel,
    detail,
    detailMono: summary === null && paths[0] !== undefined,
    lineCountHint: null,
    rawCommand: null,
    commandLineCount: 0,
    extraInput: null,
  };
}

const OUTPUT_META_KEYS = new Set<string>([
  "output",
  "stdout",
  "stderr",
  "text",
  "content",
  "exit_code",
  "exitCode",
  "status",
  "truncated",
  "durationMs",
  "duration_ms",
]);

/**
 * Unwraps common command/tool output envelopes like `{ exit_code: 0, output: "..." }`
 * or `{ stdout: "...", stderr: "..." }` into real multi-line text instead of escaped JSON.
 * Returns `null` when the payload has structured fields that should stay formatted as JSON.
 */
export function extractReadableToolOutput(output: unknown): string | null {
  if (typeof output === "string") {
    return output.replace(/\r\n/g, "\n");
  }
  const record = asRecord(output);
  if (record === null) return null;
  const keys = Object.keys(record);
  if (keys.length === 0 || !keys.every((k) => OUTPUT_META_KEYS.has(k))) {
    return null;
  }
  const stdout = typeof record.stdout === "string" ? record.stdout.replace(/\r\n/g, "\n") : null;
  const stderr = typeof record.stderr === "string" ? record.stderr.replace(/\r\n/g, "\n") : null;
  if (stdout !== null || stderr !== null) {
    const parts: string[] = [];
    if (stdout !== null && stdout.trim() !== "") parts.push(stdout.replace(/\n+$/, ""));
    if (stderr !== null && stderr.trim() !== "") {
      parts.push(parts.length > 0 ? `[stderr]\n${stderr.replace(/\n+$/, "")}` : stderr.replace(/\n+$/, ""));
    }
    return parts.join("\n\n");
  }
  for (const key of ["output", "text", "content"] as const) {
    const val = record[key];
    if (typeof val === "string") {
      return val.replace(/\r\n/g, "\n");
    }
  }
  return null;
}
