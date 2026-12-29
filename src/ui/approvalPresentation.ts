import type { RuntimeRequest, RuntimeRequestKind } from "../contracts";
import { formatPayload } from "./logic";
import {
  extractRawToolCommand,
  extractToolCallPaths,
  extractToolSummary,
} from "./toolCallPresentation";

export interface ApprovalRequestPresentation {
  /** Concise 1-line human summary (e.g. `toolSummary`, `description`, or non-command `prompt`). */
  readonly summary: string | null;
  /** Primary monospace command or file target rendered once inside the code surface. */
  readonly commandText: string | null;
  /** Optional compact metadata line (e.g. Codex `cwd` / `network` context). */
  readonly contextNote: string | null;
  /** Optional secondary reason line, omitted when identical to summary/command. */
  readonly reason: string | null;
  /** Clean short tool identifier tag for the header, omitted for generic/raw-command names. */
  readonly toolBadge: string | null;
  /** Pretty-printed JSON arguments for the collapsed `Parameters` disclosure, or null if absent. */
  readonly detailsPayload: string | null;
  /** Number of top-level keys when `input` is an object, else 0. */
  readonly detailsKeyCount: number;
  /** True only when raw parameters are the sole payload to display (avoids an empty body). */
  readonly defaultDetailsOpen: boolean;
}

const GENERIC_TOOL_NAMES: Readonly<Record<RuntimeRequestKind, ReadonlySet<string>>> = {
  command: new Set([
    "command",
    "commandexecution",
    "command_execution",
    "run_command",
    "runcommand",
    "exec",
    "execute",
    "bash",
    "sh",
    "shell",
    "terminal",
  ]),
  "file-change": new Set(["filechange", "file_change", "edit", "write", "delete", "move"]),
  "file-read": new Set(["fileread", "file_read", "read", "search"]),
  permission: new Set(["permission", "other"]),
  "mcp-elicitation": new Set(["mcp", "elicitation"]),
  "user-input": new Set(["user_input", "userinput", "question"]),
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normalizeComparable(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function equalsNormalized(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return normalizeComparable(a) === normalizeComparable(b);
}

function extractCommandText(request: RuntimeRequest): string | null {
  const fromToolHelper = extractRawToolCommand(request.input, request.toolName);
  if (fromToolHelper !== null) return fromToolHelper;

  const record = asRecord(request.input);
  if (record !== null && Array.isArray(record.command)) {
    const parts = record.command.filter((part): part is string => typeof part === "string");
    if (parts.length > 0 && parts.length === record.command.length) {
      const joined = parts.join(" ").trim();
      if (joined !== "") return joined;
    }
  }

  return null;
}

function isCleanToolBadge(
  toolName: string,
  kind: RuntimeRequestKind,
  commandText: string | null,
  summary: string | null,
): boolean {
  const trimmed = toolName.trim();
  if (trimmed === "" || trimmed.length > 48) return false;
  if (
    trimmed.includes("\n") ||
    trimmed.includes("\r") ||
    /\s/.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    return false;
  }
  if (GENERIC_TOOL_NAMES[kind]?.has(trimmed.toLowerCase())) return false;
  if (equalsNormalized(trimmed, commandText) || equalsNormalized(trimmed, summary)) return false;
  return true;
}

function extractDetailsPayload(
  input: unknown,
): { payload: string | null; keyCount: number } {
  if (input === undefined || input === null) {
    return { payload: null, keyCount: 0 };
  }
  if (typeof input === "string") {
    const trimmed = input.trim();
    return { payload: trimmed === "" ? null : formatPayload(trimmed), keyCount: 0 };
  }
  const record = asRecord(input);
  if (record !== null) {
    const keys = Object.keys(record).filter((key) => record[key] !== undefined);
    if (keys.length === 0) return { payload: null, keyCount: 0 };
    return { payload: formatPayload(record), keyCount: keys.length };
  }
  return { payload: formatPayload(input), keyCount: 0 };
}

/**
 * Resolves a `RuntimeRequest` into non-redundant display fields for `ApprovalBar`:
 * - Extracts `toolSummary` / description into `summary`.
 * - Displays shell commands (or file targets) once in `commandText`.
 * - Preserves extra Codex prompt metadata (`cwd ...`, `network ...`) in `contextNote`.
 * - Suppresses raw-command or generic `toolName` pills in the header.
 * - Keeps full raw `input` behind a collapsed `Parameters` disclosure by default.
 */
export function resolveApprovalPresentation(
  request: RuntimeRequest,
): ApprovalRequestPresentation {
  const prompt = request.prompt?.trim() || null;
  const rawReason = request.reason?.trim() || null;
  const inputSummary = extractToolSummary(request.input);
  const extractedCommand = extractCommandText(request);

  let commandText: string | null = extractedCommand;
  let summary: string | null = inputSummary;
  let contextNote: string | null = null;

  if (request.kind === "command") {
    if (commandText === null && prompt !== null) {
      commandText = prompt;
    } else if (commandText !== null && prompt !== null) {
      if (equalsNormalized(prompt, commandText)) {
        // Exact repeat of the command; do not show twice.
      } else if (prompt.startsWith(`${commandText}\n`) || prompt.startsWith(`${commandText}\r\n`)) {
        const trailing = prompt
          .slice(commandText.length)
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line !== "");
        if (trailing.length > 0) {
          contextNote = trailing.join(" · ");
        }
      } else if (summary === null) {
        summary = prompt;
      } else if (!equalsNormalized(prompt, summary)) {
        contextNote = prompt;
      }
    }
  } else {
    if (commandText === null && (request.kind === "file-change" || request.kind === "file-read")) {
      const paths = extractToolCallPaths(request.input);
      if (paths.length > 0) {
        commandText = paths.join("\n");
      }
    }
    if (summary === null && prompt !== null && !equalsNormalized(prompt, commandText)) {
      summary = prompt;
    } else if (
      prompt !== null &&
      !equalsNormalized(prompt, summary) &&
      !equalsNormalized(prompt, commandText)
    ) {
      contextNote = prompt;
    }
  }

  if (equalsNormalized(summary, commandText)) {
    summary = null;
  }

  const reason =
    rawReason !== null &&
    !equalsNormalized(rawReason, summary) &&
    !equalsNormalized(rawReason, commandText) &&
    !equalsNormalized(rawReason, contextNote)
      ? rawReason
      : null;

  const toolBadge =
    typeof request.toolName === "string" &&
    isCleanToolBadge(request.toolName, request.kind, commandText, summary)
      ? request.toolName.trim()
      : null;

  const { payload: detailsPayload, keyCount: detailsKeyCount } = extractDetailsPayload(
    request.input,
  );
  const defaultDetailsOpen =
    summary === null &&
    commandText === null &&
    contextNote === null &&
    reason === null &&
    detailsPayload !== null;

  return {
    summary,
    commandText,
    contextNote,
    reason,
    toolBadge,
    detailsPayload,
    detailsKeyCount,
    defaultDetailsOpen,
  };
}
