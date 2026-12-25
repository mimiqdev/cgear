import type { McpServerConfig, McpServerProbeResult, McpTransport } from "../contracts";
import type { McpServerCreateRequest, McpServerUpdateRequest } from "../runtime/rpcClient";
import { describeError } from "./logic";

export type McpTransportKind = "stdio" | "http";

export interface McpVariableDraft {
  readonly id: number;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  /** Original saved value when redacted in the editor; empty input preserves it. */
  readonly savedValue?: string;
  /** Original key name for saved secrets so renames are traceable. */
  readonly savedAs?: string;
}

export interface McpServerDraft {
  readonly name: string;
  readonly kind: McpTransportKind;
  readonly command: string;
  /** One argument per line so arguments may contain spaces. */
  readonly args: string;
  /** Exact saved arguments kept verbatim while the text above is unchanged. */
  readonly savedArgs?: readonly string[];
  readonly url: string;
  readonly envVariables: readonly McpVariableDraft[];
  readonly headerVariables: readonly McpVariableDraft[];
}

export type McpServerDraftProblem =
  | { readonly field: "name"; readonly reason: "missing" | "invalid" | "taken" }
  | { readonly field: "command"; readonly reason: "missing" | "invalid" }
  | { readonly field: "url"; readonly reason: "missing" | "invalid" }
  | {
      readonly field: "variable";
      readonly kind: McpTransportKind;
      readonly id: number;
      readonly reason: "name" | "duplicate" | "value";
    };

export type McpServerFormMode =
  | { readonly kind: "add" }
  | { readonly kind: "edit"; readonly server: McpServerConfig };

let nextVariableId = 1;

export function newMcpVariableDraft(sensitive = true): McpVariableDraft {
  return {
    id: nextVariableId++,
    name: "",
    value: "",
    sensitive,
  };
}

export function resetMcpVariableIdCounterForTest(): void {
  nextVariableId = 1;
}

const SENSITIVE_ENV_PATTERN =
  /(?:token|secret|key|pass|pwd|auth|cred|cookie|cert|private|dsn|bearer|signature)/i;

const SENSITIVE_HEADER_NAMES: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "x-secret",
  "api-key",
]);

const SENSITIVE_QUERY_PARAM_PATTERN =
  /^(?:api[_-]?key|key|token|access[_-]?token|auth|authorization|secret|password|pwd|client[_-]?secret|signature|sig)$/i;

export function isSensitiveMcpVariableName(kind: McpTransportKind, name: string): boolean {
  const trimmed = name.trim();
  if (trimmed === "") return false;
  if (kind === "http" && SENSITIVE_HEADER_NAMES.has(trimmed.toLowerCase())) {
    return true;
  }
  return SENSITIVE_ENV_PATTERN.test(trimmed);
}

export function keepsSavedSecretValue(variable: McpVariableDraft): boolean {
  return variable.savedValue !== undefined && variable.value.length === 0;
}

function recordToVariableDrafts(
  kind: McpTransportKind,
  record: Record<string, string>,
): McpVariableDraft[] {
  return Object.entries(record).map(([name, value]) => {
    const sensitive = isSensitiveMcpVariableName(kind, name);
    if (sensitive && value.length > 0) {
      return {
        id: nextVariableId++,
        name,
        value: "",
        sensitive: true,
        savedValue: value,
        savedAs: name,
      };
    }
    return {
      id: nextVariableId++,
      name,
      value,
      sensitive,
    };
  });
}

export function createEmptyMcpDraft(kind: McpTransportKind = "stdio"): McpServerDraft {
  return {
    name: "",
    kind,
    command: "",
    args: "",
    url: "",
    envVariables: [],
    headerVariables: [],
  };
}

export function createMcpDraftFromServer(server: McpServerConfig): McpServerDraft {
  if (server.transport.type === "stdio") {
    return {
      name: server.name,
      kind: "stdio",
      command: server.transport.command,
      args: server.transport.args.join("\n"),
      savedArgs: [...server.transport.args],
      url: "",
      envVariables: recordToVariableDrafts("stdio", server.transport.env),
      headerVariables: [],
    };
  }
  return {
    name: server.name,
    kind: "http",
    command: "",
    args: "",
    url: server.transport.url,
    envVariables: [],
    headerVariables: recordToVariableDrafts("http", server.transport.headers),
  };
}

export function activeVariablesOf(draft: McpServerDraft): readonly McpVariableDraft[] {
  return draft.kind === "stdio" ? draft.envVariables : draft.headerVariables;
}

export function withActiveVariables(
  draft: McpServerDraft,
  variables: readonly McpVariableDraft[],
): McpServerDraft {
  return draft.kind === "stdio"
    ? { ...draft, envVariables: variables }
    : { ...draft, headerVariables: variables };
}

export function takenMcpServerNames(
  servers: readonly McpServerConfig[],
  excludeServerId?: string | null,
): ReadonlySet<string> {
  const taken = new Set<string>();
  for (const server of servers) {
    if (excludeServerId && server.id === excludeServerId) continue;
    const normalized = server.name.trim().toLowerCase();
    if (normalized !== "") taken.add(normalized);
  }
  return taken;
}

const VARIABLE_NAME_PATTERN = /^[^\s=:]+$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const ENVIRONMENT_REFERENCE_PATTERN = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g;
const MAX_SERVER_NAME_LENGTH = 120;

export function isWebHttpUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function isValidMcpHttpUrl(raw: string): boolean {
  const url = raw.trim();
  if (url.length === 0 || CONTROL_CHAR_PATTERN.test(url)) return false;
  if (url.search(ENVIRONMENT_REFERENCE_PATTERN) === 0) return true;
  const filled = url.replace(ENVIRONMENT_REFERENCE_PATTERN, (_, offset: number) =>
    /:\d*$/.test(url.slice(0, offset)) ? "0" : "x",
  );
  return isWebHttpUrl(filled);
}

export function validateMcpDraft(
  draft: McpServerDraft,
  takenNames: ReadonlySet<string>,
): McpServerDraftProblem[] {
  const problems: McpServerDraftProblem[] = [];

  const name = draft.name.trim();
  if (name.length === 0) {
    problems.push({ field: "name", reason: "missing" });
  } else if (name.length > MAX_SERVER_NAME_LENGTH || CONTROL_CHAR_PATTERN.test(name)) {
    problems.push({ field: "name", reason: "invalid" });
  } else if (takenNames.has(name.toLowerCase())) {
    problems.push({ field: "name", reason: "taken" });
  }

  if (draft.kind === "stdio") {
    const command = draft.command.trim();
    if (command.length === 0) {
      problems.push({ field: "command", reason: "missing" });
    } else if (CONTROL_CHAR_PATTERN.test(command)) {
      problems.push({ field: "command", reason: "invalid" });
    }
  } else {
    const url = draft.url.trim();
    if (url.length === 0) {
      problems.push({ field: "url", reason: "missing" });
    } else if (!isValidMcpHttpUrl(url)) {
      problems.push({ field: "url", reason: "invalid" });
    }
  }

  const variables = activeVariablesOf(draft);
  const seen = new Set<string>();
  for (const variable of variables) {
    const varName = variable.name.trim();
    if (
      varName.length === 0 ||
      !VARIABLE_NAME_PATTERN.test(varName) ||
      CONTROL_CHAR_PATTERN.test(varName)
    ) {
      problems.push({ field: "variable", kind: draft.kind, id: variable.id, reason: "name" });
      continue;
    }
    const dedupeKey = draft.kind === "http" ? varName.toLowerCase() : varName;
    if (seen.has(dedupeKey)) {
      problems.push({ field: "variable", kind: draft.kind, id: variable.id, reason: "duplicate" });
      continue;
    }
    seen.add(dedupeKey);
    if (variable.value.length === 0 && variable.sensitive && !keepsSavedSecretValue(variable)) {
      problems.push({ field: "variable", kind: draft.kind, id: variable.id, reason: "value" });
    }
  }

  return problems;
}

export function mcpProblemMessage(problem: McpServerDraftProblem): string {
  switch (problem.field) {
    case "name":
      if (problem.reason === "taken") {
        return "An MCP server with this name already exists on this environment.";
      }
      if (problem.reason === "invalid") {
        return `Enter a name up to ${MAX_SERVER_NAME_LENGTH} characters without control characters.`;
      }
      return "Enter a server name.";
    case "command":
      return problem.reason === "invalid"
        ? "Enter a single-line command without control characters."
        : "Enter the command that starts this server.";
    case "url":
      return problem.reason === "missing"
        ? "Enter the server URL."
        : "Enter an http:// or https:// URL (or a ${NAME} reference).";
    case "variable":
      if (problem.reason === "duplicate") {
        return problem.kind === "http"
          ? "This header name is already used above."
          : "This variable name is already used above.";
      }
      if (problem.reason === "value") {
        return "Enter a value, turn off Secret, or remove this row.";
      }
      return problem.kind === "http"
        ? "Enter a header name without spaces, ':' or '='."
        : "Enter a variable name without spaces, '=' or ':'.";
  }
}

export function mcpProblemForField(
  problems: readonly McpServerDraftProblem[],
  field: "name" | "command" | "url",
): McpServerDraftProblem | null {
  return problems.find((item) => item.field === field) ?? null;
}

export function mcpProblemForVariable(
  problems: readonly McpServerDraftProblem[],
  variableId: number,
): Extract<McpServerDraftProblem, { field: "variable" }> | null {
  for (const item of problems) {
    if (item.field === "variable" && item.id === variableId) return item;
  }
  return null;
}

export function collectSensitiveValuesFromDraft(draft: McpServerDraft): string[] {
  const values: string[] = [];
  for (const variable of [...draft.envVariables, ...draft.headerVariables]) {
    if (variable.sensitive && variable.value.length > 0) {
      values.push(variable.value);
    }
    if (variable.savedValue !== undefined && variable.savedValue.length > 0) {
      values.push(variable.savedValue);
    }
  }
  return values;
}

export function collectSensitiveValuesFromServer(server: McpServerConfig | null): string[] {
  if (server === null) return [];
  const values: string[] = [];
  const kind: McpTransportKind = server.transport.type;
  const record = server.transport.type === "stdio" ? server.transport.env : server.transport.headers;
  for (const [key, val] of Object.entries(record)) {
    if (isSensitiveMcpVariableName(kind, key) && val.length > 0) {
      values.push(val);
    }
  }
  return values;
}

export function redactSensitiveText(text: string, sensitiveValues: readonly string[]): string {
  let result = text;
  const unique = Array.from(new Set(sensitiveValues.filter((val) => val.length >= 4))).sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of unique) {
    if (result.includes(secret)) {
      result = result.split(secret).join("•••");
    }
  }
  return result;
}

export function redactMcpUrlForDisplay(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const queryStart = trimmed.indexOf("?");
  if (queryStart === -1) return trimmed;
  const hashStart = trimmed.indexOf("#", queryStart);
  const base = trimmed.slice(0, queryStart);
  const query = hashStart === -1 ? trimmed.slice(queryStart + 1) : trimmed.slice(queryStart + 1, hashStart);
  const hash = hashStart === -1 ? "" : trimmed.slice(hashStart);
  if (query.length === 0) return trimmed;
  const parts = query.split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq === -1) return part;
    const key = part.slice(0, eq);
    if (SENSITIVE_QUERY_PARAM_PATTERN.test(decodeQueryKey(key))) {
      return `${key}=•••`;
    }
    return part;
  });
  return `${base}?${parts.join("&")}${hash}`;
}

function decodeQueryKey(key: string): string {
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

export function countMcpSecrets(transport: McpTransport): number {
  const kind: McpTransportKind = transport.type;
  const record = transport.type === "stdio" ? transport.env : transport.headers;
  let count = 0;
  for (const [key, value] of Object.entries(record)) {
    if (value.length > 0 && isSensitiveMcpVariableName(kind, key)) count += 1;
  }
  return count;
}

export function formatMcpTransportSummary(transport: McpTransport): string {
  if (transport.type === "stdio") {
    const args = transport.args.length > 0 ? ` ${transport.args.join(" ")}` : "";
    return `${transport.command}${args}`;
  }
  return redactMcpUrlForDisplay(transport.url);
}

export function formatMcpTransportMeta(transport: McpTransport): string | null {
  if (transport.type === "stdio") {
    const count = Object.keys(transport.env).length;
    if (count === 0) return null;
    const secrets = countMcpSecrets(transport);
    const base = `${count} env ${count === 1 ? "var" : "vars"}`;
    return secrets > 0 ? `${base} (${secrets} secret)` : base;
  }
  const count = Object.keys(transport.headers).length;
  if (count === 0) return null;
  const secrets = countMcpSecrets(transport);
  const base = `${count} ${count === 1 ? "header" : "headers"}`;
  return secrets > 0 ? `${base} (${secrets} secret)` : base;
}

function serializeVariables(variables: readonly McpVariableDraft[]): Record<string, string> {
  const record: Record<string, string> = {};
  for (const variable of variables) {
    const name = variable.name.trim();
    const resolvedValue =
      variable.value.length > 0
        ? variable.value
        : variable.savedValue !== undefined
          ? variable.savedValue
          : "";
    record[name] = resolvedValue;
  }
  return record;
}

export function buildMcpTransportFromDraft(draft: McpServerDraft): McpTransport {
  if (draft.kind === "stdio") {
    const args =
      draft.savedArgs !== undefined && draft.args === draft.savedArgs.join("\n")
        ? [...draft.savedArgs]
        : draft.args
            .split(/\r?\n/)
            .map((line) => line)
            .filter((line) => line.trim().length > 0);
    return {
      type: "stdio",
      command: draft.command.trim(),
      args,
      env: serializeVariables(draft.envVariables),
    };
  }
  return {
    type: "http",
    url: draft.url.trim(),
    headers: serializeVariables(draft.headerVariables),
  };
}

export function buildMcpCreateRequest(draft: McpServerDraft): McpServerCreateRequest {
  return {
    name: draft.name.trim(),
    transport: buildMcpTransportFromDraft(draft),
    enabled: true,
  };
}

export function buildMcpUpdateRequest(draft: McpServerDraft): McpServerUpdateRequest {
  return {
    name: draft.name.trim(),
    transport: buildMcpTransportFromDraft(draft),
  };
}

export function isPermissionDeniedError(error: unknown): boolean {
  if (error !== null && typeof error === "object") {
    const record = error as { status?: unknown; rpcError?: { code?: unknown } | null };
    if (record.status === 401 || record.status === 403) return true;
    const code = typeof record.rpcError?.code === "string" ? record.rpcError.code.toLowerCase() : "";
    if (
      code === "forbidden" ||
      code === "unauthorized" ||
      code === "unauthenticated" ||
      code === "insufficient_scope" ||
      code === "access_denied" ||
      code === "permission_denied"
    ) {
      return true;
    }
  }
  const message = describeError(error).toLowerCase();
  return (
    message.includes("forbidden") ||
    message.includes("insufficient_scope") ||
    message.includes("access_denied") ||
    message.includes("permission denied") ||
    message.includes("requires access:write") ||
    message.includes("requires access:read")
  );
}

export function formatMcpErrorMessage(
  error: unknown,
  sensitiveValues: readonly string[],
  action: "load" | "create" | "update" | "toggle" | "delete" | "probe",
): { message: string; permissionDenied: boolean } {
  if (isPermissionDeniedError(error)) {
    const raw = redactSensitiveText(describeError(error), sensitiveValues);
    const scopeHint =
      action === "load"
        ? "This connection lacks permission (access:read) to view MCP servers on this environment."
        : action === "probe"
          ? "This connection lacks permission (access:write) to test MCP servers on this environment."
          : "This connection lacks permission (access:write) to change MCP servers on this environment.";
    return {
      message: raw.trim().length > 0 && raw !== "Forbidden" ? `${scopeHint} (${raw})` : scopeHint,
      permissionDenied: true,
    };
  }
  return {
    message: redactSensitiveText(describeError(error), sensitiveValues),
    permissionDenied: false,
  };
}

export type McpProbeUiState =
  | { readonly status: "checking" }
  | { readonly status: "done"; readonly result: McpServerProbeResult }
  | { readonly status: "failed"; readonly error: string };

export function formatMcpProbeBadgeLabel(state: McpProbeUiState | undefined): string | null {
  if (!state) return null;
  if (state.status === "checking") return "Checking…";
  if (state.status === "failed") return "Error";
  const { result } = state;
  if (result.status === "disabled") return "Disabled";
  if (result.status === "error" || !result.ok) return "Error";
  return `Connected · ${result.toolCount} ${result.toolCount === 1 ? "tool" : "tools"}`;
}

export function formatMcpProbeLatency(state: McpProbeUiState | undefined): string | null {
  if (!state || state.status !== "done") return null;
  if (state.result.status === "disabled") return null;
  return `${state.result.latencyMs}ms`;
}

export function getMcpProbeError(state: McpProbeUiState | undefined): string | null {
  if (!state) return null;
  if (state.status === "failed") return state.error;
  if (state.status === "done" && (state.result.status === "error" || !state.result.ok)) {
    return state.result.error ?? "Connection probe failed.";
  }
  return null;
}

export function clearMcpProbeStateForServer(
  map: Readonly<Record<string, McpProbeUiState>>,
  serverId: string,
): Record<string, McpProbeUiState> {
  if (!Object.hasOwn(map, serverId)) return { ...map };
  const next = { ...map };
  delete next[serverId];
  return next;
}

export function isMcpDraftDirty(draft: McpServerDraft, mode: McpServerFormMode): boolean {
  if (mode.kind === "add") {
    return (
      draft.name.length > 0 ||
      draft.command.length > 0 ||
      draft.args.length > 0 ||
      draft.url.length > 0 ||
      draft.envVariables.length > 0 ||
      draft.headerVariables.length > 0
    );
  }
  const baseline = createMcpDraftFromServer(mode.server);
  if (draft.name !== baseline.name || draft.kind !== baseline.kind) return true;
  if (draft.kind === "stdio") {
    if (draft.command !== baseline.command || draft.args !== baseline.args) return true;
    return !variablesEqual(draft.envVariables, baseline.envVariables);
  }
  if (draft.url !== baseline.url) return true;
  return !variablesEqual(draft.headerVariables, baseline.headerVariables);
}

function variablesEqual(
  left: readonly McpVariableDraft[],
  right: readonly McpVariableDraft[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.name !== b.name ||
      a.value !== b.value ||
      a.sensitive !== b.sensitive ||
      a.savedValue !== b.savedValue ||
      a.savedAs !== b.savedAs
    ) {
      return false;
    }
  }
  return true;
}

export function shouldApplyMcpAsyncResult(
  expectedEnvId: string,
  currentEnvId: string | null,
  expectedGen: number,
  currentGen: number,
): boolean {
  return currentEnvId !== null && expectedEnvId === currentEnvId && expectedGen === currentGen;
}
