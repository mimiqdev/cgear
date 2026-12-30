import {
  RUNTIME_MODE_RANK,
  narrowRuntimeMode,
  type Actor,
  type CheckpointStatus,
  type CreationSource,
  type GitChangeStatus,
  type GitStatusSnapshot,
  type LimitRecoveryState,
  type ModelSelection,
  type ProviderInstanceId,
  type ProviderModelInfo,
  type RuntimeMode,
  type RuntimeRequest,
  type RuntimeRequestKind,
  type RequestStatus,
  type ThreadHandoffMode,
  type ThreadHandoffStatus,
  type ThreadId,
  type ThreadShell,
  type ThreadStatus,
  type ToolCallStatus,
} from "../contracts";
import type { IconName } from "./icons";
import type {
  ClientRegistry,
  ConnectionState,
  EnvironmentStore,
  OrchestrationCommandInput,
  SavedEnvironment,
} from "../runtime";
import { CommandRejectedError, RpcHttpError, formatHost } from "../runtime";
export { isThreadUnreadEffective } from "../runtime";
import { isListedSidebarThread } from "./sideChat";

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
    case "ultra":
      return "Ultra";
    case "persistent":
      return "Persistent";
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
  const modelsMap = store.modelsByProvider();
  if (Object.prototype.hasOwnProperty.call(modelsMap, instanceId)) {
    return modelsMap[instanceId] ?? [];
  }
  const provider = store.providers().find((entry) => entry.instanceId === instanceId);
  return provider?.models ?? [];
}

export function findModelInfo(
  store: EnvironmentStore | null,
  instanceId: ProviderInstanceId,
  model: string,
): ProviderModelInfo | null {
  return modelsForInstance(store, instanceId).find((entry) => entry.id === model) ?? null;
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
  const models = modelsForInstance(store, instanceId);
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
    const models = modelsForInstance(store, provider.instanceId);
    for (const model of models) {
      const value = encodeModelValue(provider.instanceId, model.id);
      if (seen.has(value)) continue;
      seen.add(value);
      const baseTitle =
        model.label ??
        (model.id === "default" || model.id === "antigravity-default"
          ? `${provider.displayName} default`
          : model.id);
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
        title:
          selection.model === "default" || selection.model === "antigravity-default"
            ? `${selection.instanceId} default`
            : selection.model,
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

const EFFORT_OPTION_IDS = ["thinking", "reasoningEffort", "thought_level"] as const;

export interface EffortOptionDescriptor {
  id: string;
  label: string;
  values: string[];
  defaultValue: string | null;
}

export function primaryEffortOption(
  model: ProviderModelInfo | null,
  instanceId?: ProviderInstanceId,
): EffortOptionDescriptor | null {
  if (model !== null) {
    const opt =
      model.options?.find((entry) =>
        (EFFORT_OPTION_IDS as readonly string[]).includes(entry.id),
      ) ??
      model.options?.find((entry) => entry.values.some((v) => typeof v === "string"));
    if (opt === undefined) return null;
    const values = opt.values.filter((v): v is string => typeof v === "string");
    if (values.length === 0) return null;
    return {
      id: opt.id,
      label: opt.id === "reasoningEffort" ? "Effort" : "Thinking",
      values,
      defaultValue: typeof opt.default === "string" ? opt.default : (values[0] ?? null),
    };
  }
  if (instanceId === undefined || instanceId === "pi") {
    return {
      id: "thinking",
      label: "Thinking",
      values: [...PI_THINKING_LEVELS],
      defaultValue: "off",
    };
  }
  return null;
}

export function currentEffortValue(
  model: ProviderModelInfo | null,
  selection: ModelSelection | null,
): { optionId: string; label: string; value: string; values: string[] } | null {
  const descriptor = primaryEffortOption(model, selection?.instanceId);
  if (descriptor === null) return null;
  const explicit = selection?.options?.find((entry) => entry.id === descriptor.id);
  const value =
    explicit !== undefined && typeof explicit.value === "string"
      ? explicit.value
      : (descriptor.defaultValue ?? descriptor.values[0] ?? "off");
  return {
    optionId: descriptor.id,
    label: descriptor.label,
    value,
    values: descriptor.values,
  };
}

export function withModelOption(
  selection: ModelSelection,
  optionId: string,
  value: string,
): ModelSelection {
  const options = (selection.options ?? []).filter(
    (entry) =>
      entry.id !== optionId && !(EFFORT_OPTION_IDS as readonly string[]).includes(entry.id),
  );
  options.push({ id: optionId, value });
  return { ...selection, options };
}

export function thinkingLevelsForModel(model: ProviderModelInfo | null): string[] | null {
  if (model === null) return null;
  const option = primaryEffortOption(model);
  if (option === null) return [];
  return option.values;
}

export function defaultThinkingForModel(model: ProviderModelInfo | null): string | null {
  return primaryEffortOption(model)?.defaultValue ?? null;
}

export function currentThinkingLevel(selection: ModelSelection | null): string {
  const explicit = selection?.options?.find((entry) =>
    (EFFORT_OPTION_IDS as readonly string[]).includes(entry.id),
  );
  return explicit !== undefined && typeof explicit.value === "string" ? explicit.value : "off";
}

export function withThinkingLevel(
  selection: ModelSelection,
  level: string,
): ModelSelection {
  return withModelOption(selection, "thinking", level);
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

export function formatHostPort(
  saved: Pick<SavedEnvironment, "host" | "port" | "useTls">,
): string {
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

export interface ParsedPairingPayload {
  code?: string;
  host?: string;
  port?: number;
  useTls?: boolean;
  serverPublicKey?: string;
}

/** Parses pasted JSON pairing payloads (such as `cgear invite --json`). */
export function parsePairingPayload(raw: string): ParsedPairingPayload | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const result: ParsedPairingPayload = {};
  if (typeof record.code === "string" && record.code.trim() !== "") {
    result.code = record.code.trim();
  }
  if (typeof record.serverPublicKey === "string" && record.serverPublicKey.trim() !== "") {
    result.serverPublicKey = record.serverPublicKey.trim();
  }
  if (typeof record.host === "string" && record.host.trim() !== "") {
    result.host = record.host.trim();
  }
  if (
    typeof record.port === "number" &&
    Number.isInteger(record.port) &&
    record.port >= 1 &&
    record.port <= 65535
  ) {
    result.port = record.port;
  }
  if (typeof record.useTls === "boolean") {
    result.useTls = record.useTls;
  }
  return Object.keys(result).length > 0 ? result : null;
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
    return `Cannot reach cgear-server at ${target}. Check the host IP, port, and TLS setting. (${message})`;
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

export function parseSortableTimestamp(iso: string | null | undefined): number | null {
  if (typeof iso !== "string" || iso === "") return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function compareDescTimestamps(aMs: number | null, bMs: number | null): number {
  const a = aMs ?? 0;
  const b = bMs ?? 0;
  if (a === b) return 0;
  return b - a;
}

/**
 * Mirrors upstream T3 `activeThreadAnchorTimestampMs` (`/tmp/t3code@ac5b1a90`,
 * `packages/client-runtime/src/state/threadSort.ts`): anchors active threads on
 * `max(createdAt, unsettledAt)` so streaming `updatedAt` ticks never reorder
 * rows while work is in progress.
 */
export function activeThreadAnchorTimestampMs(
  thread: Pick<ThreadShell, "createdAt" | "unsettledAt">,
): number {
  return Math.max(
    parseSortableTimestamp(thread.createdAt) ?? 0,
    parseSortableTimestamp(thread.unsettledAt) ?? 0,
  );
}

function compareThreads(a: ThreadShell, b: ThreadShell): number {
  const anchorCmp = compareDescTimestamps(
    activeThreadAnchorTimestampMs(a),
    activeThreadAnchorTimestampMs(b),
  );
  if (anchorCmp !== 0) return anchorCmp;
  const createdCmp = compareDescTimestamps(
    parseSortableTimestamp(a.createdAt),
    parseSortableTimestamp(b.createdAt),
  );
  if (createdCmp !== 0) return createdCmp;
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
  const visible = threads.filter(
    (thread) => isListedSidebarThread(thread) && (showArchived || thread.archivedAt === null),
  );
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

// --- Phase 2 & Phase 3 UI helpers ------------------------------------------

export const MAX_HANDOFF_BUNDLE_BYTES = 50 * 1024 * 1024;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return `${bytes} B`;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unitIndex = -1;
  do {
    value /= 1024;
    unitIndex += 1;
  } while (value >= 1024 && unitIndex < units.length - 1);
  const rounded = Number(value.toFixed(1));
  return `${rounded} ${units[unitIndex]}`;
}

export function shortCommit(sha: string | null | undefined): string {
  if (sha === undefined || sha === null || sha === "") return "—";
  return sha.slice(0, 8);
}

export function vcsChangeStatusLabel(status: GitChangeStatus): string {
  switch (status) {
    case "added":
      return "Added";
    case "modified":
      return "Modified";
    case "deleted":
      return "Deleted";
    case "renamed":
      return "Renamed";
    case "untracked":
      return "Untracked";
    case "conflicted":
      return "Conflicted";
  }
}

export function vcsChangeStatusTone(status: GitChangeStatus): Tone {
  switch (status) {
    case "added":
    case "untracked":
      return "success";
    case "modified":
    case "renamed":
      return "info";
    case "deleted":
    case "conflicted":
      return "danger";
  }
}

export interface VcsEntryRow {
  readonly key: string;
  readonly path: string;
  readonly status: GitChangeStatus;
  readonly staged: boolean;
  readonly oldPath?: string;
}

/** Splits a VCS status snapshot into staged/unstaged rows (a file may appear in both). */
export function vcsEntryRows(
  snapshot: GitStatusSnapshot | null,
): VcsEntryRow[] {
  if (snapshot === null) return [];
  const rows: VcsEntryRow[] = [];
  for (const entry of snapshot.entries) {
    if (entry.unstaged) {
      const row: VcsEntryRow = {
        key: `unstaged:${entry.path}`,
        path: entry.path,
        status: entry.status,
        staged: false,
      };
      if (entry.oldPath !== undefined) rows.push({ ...row, oldPath: entry.oldPath });
      else rows.push(row);
    }
    if (entry.staged) {
      const row: VcsEntryRow = {
        key: `staged:${entry.path}`,
        path: entry.path,
        status: entry.status,
        staged: true,
      };
      if (entry.oldPath !== undefined) rows.push({ ...row, oldPath: entry.oldPath });
      else rows.push(row);
    }
  }
  return rows;
}

export interface DiffDisplayLine {
  readonly text: string;
  readonly kind: "add" | "del" | "hunk" | "meta" | "context";
}

const DIFF_META_PREFIXES = [
  "diff --git ",
  "index ",
  "new file mode ",
  "deleted file mode ",
  "old mode ",
  "new mode ",
  "similarity index ",
  "dissimilarity index ",
  "rename from ",
  "rename to ",
  "copy from ",
  "copy to ",
  "Binary files ",
  "GIT binary patch",
  "\\ No newline at end of file",
];

export function classifyDiffLines(patch: string): DiffDisplayLine[] {
  if (patch === "") return [];
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const result: DiffDisplayLine[] = [];
  for (const text of lines) {
    let kind: DiffDisplayLine["kind"] = "context";
    if (text.startsWith("+++") || text.startsWith("---")) {
      kind = "meta";
    } else if (DIFF_META_PREFIXES.some((prefix) => text.startsWith(prefix))) {
      kind = "meta";
    } else if (text.startsWith("@@")) {
      kind = "hunk";
    } else if (text.startsWith("+")) {
      kind = "add";
    } else if (text.startsWith("-")) {
      kind = "del";
    }
    result.push({ text, kind });
  }
  return result;
}

export function checkpointStatusMeta(status: CheckpointStatus): StatusMeta {
  switch (status) {
    case "captured":
      return { label: "Captured", tone: "success" };
    case "pending":
      return { label: "Pending", tone: "warning" };
    case "failed":
      return { label: "Failed", tone: "danger" };
  }
}

export function handoffStatusMeta(status: ThreadHandoffStatus): StatusMeta {
  switch (status) {
    case "offered":
      return { label: "Offered", tone: "warning" };
    case "transferring":
      return { label: "Transferring", tone: "info" };
    case "released":
      return { label: "Released", tone: "warning" };
    case "adopted":
      return { label: "Adopted", tone: "success" };
    case "cancelled":
      return { label: "Cancelled", tone: "neutral" };
    case "failed":
      return { label: "Failed", tone: "danger" };
  }
}

export function handoffModeLabel(mode: ThreadHandoffMode): string {
  return mode === "conversation-only" ? "Conversation only" : "With workspace";
}

export function stripAnsi(text: string): string {
  // Covers CSI sequences (colors, cursor movement) and OSC title sequences.
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

export function canForkAsSideChat(
  thread: Pick<ThreadShell, "sideChat" | "lineage">,
): boolean {
  if (thread.sideChat === true) return false;
  if (thread.lineage.relationshipToParent === "subagent") return false;
  return true;
}

export interface QueuedRunModelDisplay {
  readonly followsThread: boolean;
  readonly label: string;
}

export function resolveQueuedRunModelDisplay(
  run: { readonly followsThreadSelection?: boolean; readonly modelSelection: ModelSelection },
  store: EnvironmentStore | null,
): QueuedRunModelDisplay {
  if (run.followsThreadSelection !== false) {
    return { followsThread: true, label: "Follows thread" };
  }
  return {
    followsThread: false,
    label: modelLabelForSelection(store, run.modelSelection),
  };
}

export interface LimitRecoveryNotice {
  readonly title: string;
  readonly reason: string;
  readonly resumeLabel: string;
  readonly countdownLabel: string;
  readonly retryBadge: string | null;
  readonly readyToResume: boolean;
}

function formatCountdownDuration(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  if (totalSeconds === 0) return "now";
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  return `${seconds}s`;
}

export function formatLimitRecoveryNotice(
  recovery: LimitRecoveryState,
  nowMs: number = Date.now(),
): LimitRecoveryNotice {
  const resumeAtMs = Date.parse(recovery.resumeAt);
  const validResume = Number.isFinite(resumeAtMs);
  const remainingMs = validResume ? resumeAtMs - nowMs : 0;
  const readyToResume = validResume && remainingMs <= 0;

  let resumeLabel = recovery.resumeAt;
  if (validResume) {
    const resumeDate = new Date(resumeAtMs);
    const sameDay = new Date(nowMs).toDateString() === resumeDate.toDateString();
    try {
      resumeLabel = sameDay
        ? resumeDate.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
        : resumeDate.toLocaleString([], {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          });
    } catch {
      resumeLabel = recovery.resumeAt;
    }
  }

  return {
    title: "Usage limit reached",
    reason:
      recovery.reason.trim() !== ""
        ? recovery.reason.trim()
        : "Waiting for provider usage limit reset before retrying.",
    resumeLabel: readyToResume
      ? "Waiting to retry"
      : validResume
        ? `Resumes at ${resumeLabel}`
        : "Resume time unavailable",
    countdownLabel: readyToResume
      ? "now"
      : validResume
        ? `in ${formatCountdownDuration(remainingMs)}`
        : "",
    retryBadge:
      recovery.retryCount > 0
        ? `Retry #${recovery.retryCount}`
        : null,
    readyToResume,
  };
}

export type NonUserTimelineMessageKind =
  | "restart"
  | "pr_watch"
  | "scheduled_task"
  | "goal"
  | "agent_message"
  | "system";

export interface NonUserTimelineMessageMeta {
  readonly kind: NonUserTimelineMessageKind;
  readonly badge: string | null;
  readonly icon: IconName | null;
  readonly title: string;
}

function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
}

export function classifyNonUserTimelineMessage(item: {
  readonly createdBy: Actor;
  readonly creationSource: CreationSource | "scheduler";
  readonly senderThreadId?: ThreadId;
  readonly text: string;
}): NonUserTimelineMessageMeta | null {
  if (item.createdBy === "user") return null;
  const text = item.text;
  const trimmedStart = text.trimStart();
  if (
    text.includes("cgear-server restarted") ||
    trimmedStart.startsWith("Continue where you left off.")
  ) {
    return {
      kind: "restart",
      badge: "CG",
      icon: null,
      title: "C-Gear restarted and resumed this turn",
    };
  }
  if (
    trimmedStart.startsWith("Update on pull request") ||
    text.includes("which C-Gear is watching") ||
    text.includes("which T3 Code is watching")
  ) {
    return {
      kind: "pr_watch",
      badge: null,
      icon: "gitPullRequest",
      title: firstNonEmptyLine(text) ?? "Pull request update",
    };
  }
  if (
    item.creationSource === "scheduler" ||
    trimmedStart.startsWith("[Triggered by schedule") ||
    trimmedStart.startsWith("Scheduled task")
  ) {
    return {
      kind: "scheduled_task",
      badge: null,
      icon: "clock",
      title: firstNonEmptyLine(text) ?? "Scheduled task",
    };
  }
  if (text.includes("Goal objective:") || text.includes("Continue working toward")) {
    return {
      kind: "goal",
      badge: "CG",
      icon: null,
      title: "C-Gear continued goal iteration",
    };
  }
  if (
    (item.senderThreadId !== undefined && item.senderThreadId.trim() !== "") ||
    item.creationSource === "mcp"
  ) {
    return {
      kind: "agent_message",
      badge: null,
      icon: "messageSquare",
      title: firstNonEmptyLine(text) ?? "Message from another agent",
    };
  }
  return {
    kind: "system",
    badge: "CG",
    icon: null,
    title: firstNonEmptyLine(text) ?? "Sent by C-Gear",
  };
}
