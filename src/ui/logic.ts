import {
  RUNTIME_MODE_RANK,
  narrowRuntimeMode,
  type ModelSelection,
  type ProviderInstanceId,
  type ProviderModelInfo,
  type RuntimeMode,
  type RuntimeRequest,
  type RuntimeRequestKind,
  type RequestStatus,
  type ThreadShell,
  type ThreadStatus,
  type ToolCallStatus,
} from "../contracts";
import type {
  ClientRegistry,
  ConnectionState,
  EnvironmentStore,
  OrchestrationCommandInput,
  SavedEnvironment,
} from "../runtime";
import { CommandRejectedError, RpcHttpError, formatHost } from "../runtime";

export type Tone = "neutral" | "info" | "success" | "warning" | "danger" | "accent";

export interface StatusMeta {
  readonly label: string;
  readonly tone: Tone;
}

export const RUNTIME_MODES: readonly RuntimeMode[] = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];

export const PI_THINKING_LEVELS: readonly string[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function runtimeModeLabel(mode: RuntimeMode): string {
  switch (mode) {
    case "approval-required":
      return "Approval required";
    case "auto-accept-edits":
      return "Auto-accept edits";
    case "auto":
      return "Auto";
    case "full-access":
      return "Full access";
  }
}

export function runtimeModeDescription(mode: RuntimeMode): string {
  switch (mode) {
    case "approval-required":
      return "Ask before commands and file changes.";
    case "auto-accept-edits":
      return "Accept file edits automatically; ask for commands.";
    case "auto":
      return "Run autonomously; stop only when a request needs you.";
    case "full-access":
      return "Run with the widest session permissions.";
  }
}

export function runtimeModeAllowed(mode: RuntimeMode, ceiling: RuntimeMode): boolean {
  return RUNTIME_MODE_RANK[mode] <= RUNTIME_MODE_RANK[ceiling];
}

export function thinkingLabel(level: string): string {
  switch (level) {
    case "off":
      return "Off";
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "Extra high";
    case "max":
      return "Max";
    default:
      return level;
  }
}

export function connectionMeta(state: ConnectionState): StatusMeta {
  switch (state) {
    case "connected":
      return { label: "Connected", tone: "success" };
    case "connecting":
      return { label: "Connecting", tone: "info" };
    case "reconnecting":
      return { label: "Reconnecting", tone: "warning" };
    case "auth_error":
      return { label: "Auth error", tone: "danger" };
    case "disconnected":
      return { label: "Disconnected", tone: "neutral" };
  }
}

export function threadStatusMeta(status: ThreadStatus): StatusMeta {
  switch (status) {
    case "idle":
      return { label: "Idle", tone: "neutral" };
    case "running":
      return { label: "Running", tone: "info" };
    case "waiting_approval":
      return { label: "Waiting approval", tone: "warning" };
    case "error":
      return { label: "Error", tone: "danger" };
    case "interrupted":
      return { label: "Interrupted", tone: "warning" };
  }
}

export function toolStatusMeta(status: ToolCallStatus): StatusMeta {
  switch (status) {
    case "pending":
      return { label: "Pending", tone: "neutral" };
    case "inProgress":
      return { label: "In progress", tone: "info" };
    case "completed":
      return { label: "Completed", tone: "success" };
    case "failed":
      return { label: "Failed", tone: "danger" };
    case "declined":
      return { label: "Declined", tone: "warning" };
    case "cancelled":
      return { label: "Cancelled", tone: "neutral" };
  }
}

export function requestKindLabel(kind: RuntimeRequestKind): string {
  switch (kind) {
    case "command":
      return "Command approval";
    case "file-read":
      return "File read approval";
    case "file-change":
      return "File change approval";
    case "mcp-elicitation":
      return "MCP question";
    case "permission":
      return "Permission request";
    case "user-input":
      return "Question from agent";
  }
}

export function requestStatusMeta(status: RequestStatus): StatusMeta {
  switch (status) {
    case "pending":
      return { label: "Pending", tone: "warning" };
    case "approved":
      return { label: "Approved", tone: "success" };
    case "denied":
      return { label: "Denied", tone: "danger" };
    case "answered":
      return { label: "Answered", tone: "success" };
    case "cancelled":
      return { label: "Cancelled", tone: "neutral" };
  }
}

export function isQuestionRequest(request: RuntimeRequest): boolean {
  return (
    request.kind === "user-input" ||
    request.kind === "mcp-elicitation" ||
    (request.questions !== undefined && request.questions.length > 0)
  );
}

export function encodeModelValue(instanceId: ProviderInstanceId, model: string): string {
  return JSON.stringify([instanceId, model]);
}

export function decodeModelValue(
  value: string,
): { instanceId: ProviderInstanceId; model: string } | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string"
    ) {
      return { instanceId: parsed[0], model: parsed[1] };
    }
  } catch {
    // Not an encoded model value.
  }
  return null;
}

export function modelsForInstance(
  store: EnvironmentStore | null,
  instanceId: ProviderInstanceId,
): ProviderModelInfo[] {
  if (store === null) return [];
  const fromMap = store.modelsByProvider()[instanceId];
  if (fromMap !== undefined && fromMap.length > 0) return fromMap;
  const provider = store.providers().find((entry) => entry.instanceId === instanceId);
  return provider?.models ?? [];
}

export function findModelInfo(
  store: EnvironmentStore | null,
  instanceId: ProviderInstanceId,
  model: string,
): ProviderModelInfo | null {
  const direct = modelsForInstance(store, instanceId).find((entry) => entry.id === model);
  if (direct !== undefined) return direct;
  if (store === null) return null;
  for (const provider of store.providers()) {
    const found = (provider.models ?? []).find((entry) => entry.id === model);
    if (found !== undefined) return found;
  }
  return null;
}

export function findModelInfoForSelection(
  store: EnvironmentStore | null,
  selection: ModelSelection | null,
): ProviderModelInfo | null {
  if (selection === null) return null;
  return findModelInfo(store, selection.instanceId, selection.model);
}

export function resolvePiModelSelection(store: EnvironmentStore | null): ModelSelection {
  const providers = store?.providers() ?? [];
  const provider =
    providers.find((entry) => entry.driver === "pi" && entry.enabled) ??
    providers.find((entry) => entry.driver === "pi") ??
    providers.find((entry) => entry.enabled) ??
    providers[0];
  const instanceId = provider?.instanceId ?? "pi";
  const models =
    provider !== undefined && (provider.models?.length ?? 0) > 0
      ? (provider.models ?? [])
      : modelsForInstance(store, instanceId);
  const preferred =
    models.find((entry) => entry.isDefault === true) ??
    models.find((entry) => entry.id === "default") ??
    models[0];
  return { instanceId, model: preferred?.id ?? "default" };
}

export function modelLabelForSelection(
  store: EnvironmentStore | null,
  selection: ModelSelection | null,
): string {
  if (selection === null) return "Pi default";
  const info = findModelInfoForSelection(store, selection);
  return info?.label ?? selection.model;
}

export interface ModelSelectItem {
  value: string;
  title: string;
  disabled?: boolean;
  group?: string | null;
}

export function modelSelectItems(
  store: EnvironmentStore | null,
  selection: ModelSelection | null,
): ModelSelectItem[] {
  const items: ModelSelectItem[] = [];
  const seen = new Set<string>();
  const providers = store?.providers() ?? [];
  const showGroup = providers.length > 1;

  for (const provider of providers) {
    const models =
      (provider.models?.length ?? 0) > 0
        ? (provider.models ?? [])
        : modelsForInstance(store, provider.instanceId);
    for (const model of models) {
      const value = encodeModelValue(provider.instanceId, model.id);
      if (seen.has(value)) continue;
      seen.add(value);
      const baseTitle = model.label ?? (model.id === "default" ? "Pi default" : model.id);
      const item: ModelSelectItem = {
        value,
        title: showGroup ? `${baseTitle} · ${provider.displayName}` : baseTitle,
      };
      if (showGroup) item.group = provider.displayName;
      items.push(item);
    }
  }

  if (selection !== null) {
    const current = encodeModelValue(selection.instanceId, selection.model);
    if (!seen.has(current)) {
      items.unshift({
        value: current,
        title: selection.model === "default" ? "Pi default" : selection.model,
      });
    }
  }

  if (items.length === 0) {
    const instanceId = selection?.instanceId ?? "pi";
    const model = selection?.model ?? "default";
    items.push({
      value: encodeModelValue(instanceId, model),
      title: model === "default" ? "Pi default" : model,
    });
  }

  return items;
}

export function thinkingLevelsForModel(model: ProviderModelInfo | null): string[] | null {
  if (model === null) return null;
  const option = model.options?.find((entry) => entry.id === "thinking");
  if (option === undefined) return [];
  return option.values.filter((value): value is string => typeof value === "string");
}

export function defaultThinkingForModel(model: ProviderModelInfo | null): string | null {
  const option = model?.options?.find((entry) => entry.id === "thinking");
  return option !== undefined && typeof option.default === "string" ? option.default : null;
}

export function currentThinkingLevel(selection: ModelSelection | null): string {
  const explicit = selection?.options?.find((entry) => entry.id === "thinking");
  return explicit !== undefined && typeof explicit.value === "string" ? explicit.value : "off";
}

export function withThinkingLevel(
  selection: ModelSelection,
  level: string,
): ModelSelection {
  const options = (selection.options ?? []).filter((entry) => entry.id !== "thinking");
  options.push({ id: "thinking", value: level });
  return { ...selection, options };
}

export function effectiveRuntimeModeCeiling(
  saved: SavedEnvironment | null,
  thread: ThreadShell | null,
  threads: readonly ThreadShell[],
): RuntimeMode {
  let ceiling: RuntimeMode = saved?.maxRuntimeMode ?? "approval-required";
  const parentId = thread?.lineage.parentThreadId ?? null;
  if (parentId !== null) {
    const parent = threads.find((entry) => entry.id === parentId);
    if (parent !== undefined) {
      ceiling = narrowRuntimeMode(ceiling, parent.runtimeMode);
    }
  }
  return ceiling;
}

export function formatHostPort(saved: SavedEnvironment): string {
  const scheme = saved.useTls ? "https" : "http";
  return `${scheme}://${formatHost(saved.host)}:${saved.port}`;
}

export async function dispatchChecked(
  registry: ClientRegistry,
  environmentId: string,
  command: OrchestrationCommandInput,
): Promise<void> {
  try {
    const receipt = await registry.dispatchCommand(environmentId, command);
    if (receipt.status !== "accepted") {
      throw new Error(receipt.error ?? "The server rejected the command.");
    }
  } catch (error) {
    if (error instanceof CommandRejectedError) {
      throw new Error(error.message);
    }
    throw error;
  }
}

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message !== "" ? error.message : error.name;
  }
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function describePairingError(
  error: unknown,
  host: string,
  port: string,
  useTls: boolean,
): string {
  const trimmedHost = host.trim();
  const trimmedPort = port.trim();
  const target = `${useTls ? "https" : "http"}://${formatHost(trimmedHost)}:${trimmedPort}`;
  if (error instanceof RpcHttpError) {
    const code = (error.code ?? "").toLowerCase();
    const message = error.message;
    const text = `${code} ${message}`.toLowerCase();
    if (
      error.status === 401 ||
      error.status === 403 ||
      /invite|expired|invalid|revoked|pairing|unauthor|forbidden|consumed|used/.test(text)
    ) {
      return `Pairing was rejected: the invite code is invalid, expired, or already used, or this device was revoked. Create a fresh invite on the host and try again. (${message})`;
    }
    if (error.status === 404) {
      return `No pairing endpoint was found at ${target}. Check the host IP, port, and TLS setting. (${message})`;
    }
    if (error.status >= 500) {
      return `The server at ${target} returned an error (${error.status}). Try again shortly. (${message})`;
    }
    return `Pairing failed (${error.status}): ${message}`;
  }
  const message = describeError(error);
  if (
    /fetch|network|connect|refused|reset|timeout|timed out|unreachable|dns|socket|tls|certificate|handshake/i.test(
      message,
    )
  ) {
    return `Cannot reach mmq-server at ${target}. Check the host IP, port, and TLS setting. (${message})`;
  }
  return message !== "" ? message : "Pairing failed.";
}

const MAX_PAYLOAD_CHARS = 16_000;

export function formatPayload(value: unknown): string {
  if (value === undefined) return "";
  if (value === null) return "null";
  if (typeof value === "string") {
    return value.length > MAX_PAYLOAD_CHARS
      ? `${value.slice(0, MAX_PAYLOAD_CHARS)}\n… (truncated)`
      : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > MAX_PAYLOAD_CHARS
    ? `${text.slice(0, MAX_PAYLOAD_CHARS)}\n… (truncated)`
    : text;
}

export function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

export interface ThreadTreeRow {
  readonly thread: ThreadShell;
  readonly depth: number;
  readonly childCount: number;
}

interface ThreadTreeNode {
  readonly thread: ThreadShell;
  readonly children: ThreadTreeNode[];
}

function compareThreads(a: ThreadShell, b: ThreadShell): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Flattens threads into parent/child delegation rows for the sidebar.
 * Child delegations are attached through `lineage.parentThreadId` and
 * indented beneath their parent.
 */
export function buildThreadTreeRows(
  threads: readonly ThreadShell[],
  query: string,
  showArchived: boolean,
): ThreadTreeRow[] {
  const visible = threads.filter((thread) => showArchived || thread.archivedAt === null);
  const nodeById = new Map<string, ThreadTreeNode>();
  for (const thread of visible) {
    nodeById.set(thread.id, { thread, children: [] });
  }
  const roots: ThreadTreeNode[] = [];
  for (const thread of visible) {
    const node = nodeById.get(thread.id);
    if (node === undefined) continue;
    const parentId = thread.lineage.parentThreadId;
    const parent = parentId !== null ? nodeById.get(parentId) : undefined;
    if (parent !== undefined) parent.children.push(node);
    else roots.push(node);
  }
  const sortNodes = (nodes: ThreadTreeNode[]): void => {
    nodes.sort((a, b) => compareThreads(a.thread, b.thread));
    for (const node of nodes) sortNodes(node.children);
  };
  sortNodes(roots);

  const normalizedQuery = query.trim().toLowerCase();
  const matches = (thread: ThreadShell): boolean => {
    if (normalizedQuery === "") return true;
    if (thread.title.toLowerCase().includes(normalizedQuery)) return true;
    if ((thread.latestMessagePreview ?? "").toLowerCase().includes(normalizedQuery)) return true;
    return false;
  };

  const included = new Map<ThreadTreeNode, boolean>();
  const computeIncluded = (node: ThreadTreeNode): boolean => {
    let childIncluded = false;
    for (const child of node.children) {
      if (computeIncluded(child)) childIncluded = true;
    }
    const value = matches(node.thread) || childIncluded;
    included.set(node, value);
    return value;
  };
  for (const root of roots) computeIncluded(root);

  const rows: ThreadTreeRow[] = [];
  const walk = (node: ThreadTreeNode, depth: number): void => {
    if (included.get(node) !== true) return;
    const children = node.children.filter((child) => included.get(child) === true);
    rows.push({ thread: node.thread, depth, childCount: children.length });
    for (const child of children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  return rows;
}

export function environmentById(
  environments: readonly SavedEnvironment[],
  environmentId: string | null,
): SavedEnvironment | null {
  if (environmentId === null) return null;
  return environments.find((entry) => entry.environmentId === environmentId) ?? null;
}
