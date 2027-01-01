import type {
  LayerfsCapability,
  LayerfsCompactResult,
  LayerfsProjectStatus,
  OrchestratorMode,
  RunId,
  ThreadShell,
  WorkspaceBackendKind,
  WorkspaceBinding,
  WorkspaceMode,
} from "../contracts";

export const LAYERFS_MOUNT_ERROR_CODES = [
  "workspace_mount_unavailable",
  "workspace_mount_broken",
  "workspace_capacity_exceeded",
] as const;

export type LayerfsMountErrorCode = (typeof LAYERFS_MOUNT_ERROR_CODES)[number];

export interface LayerfsWorkspaceSummary {
  readonly branch: string | null;
  readonly parentBranch: string | null;
  readonly shortCommit: string | null;
  readonly lastCommitId: string | null;
  readonly store: string | null;
  readonly storeKind: string | null;
  readonly caller: string | null;
  readonly workspaceHandle: string | null;
  readonly summaryLabel: string;
}

export interface LayerfsCapabilityStatus {
  readonly available: boolean;
  readonly label: string;
  readonly detail: string | null;
  readonly tone: "success" | "warning" | "neutral";
}

export const WORKSPACE_BACKEND_OPTIONS: readonly {
  readonly value: WorkspaceBackendKind;
  readonly title: string;
}[] = [
  { value: "git-worktree", title: "Git Worktree (default)" },
  { value: "layerfs", title: "LayerFS" },
];

export const ORCHESTRATOR_MODE_OPTIONS: readonly {
  readonly value: OrchestratorMode;
  readonly title: string;
}[] = [
  { value: "v1", title: "v1 (classic)" },
  { value: "v2", title: "v2 (LayerFS)" },
];

export function isLayerfsWorkspace(
  workspace: WorkspaceBinding | null | undefined,
): workspace is WorkspaceBinding & { backend: "layerfs" } {
  return workspace?.backend === "layerfs";
}

function extractErrorTextAndCode(input: unknown): { text: string; code: string | null } {
  if (typeof input === "string") {
    return { text: input.toLowerCase(), code: null };
  }
  if (input && typeof input === "object") {
    const record = input as { code?: unknown; message?: unknown; rpcError?: { code?: unknown } | null };
    const code =
      typeof record.code === "string"
        ? record.code.toLowerCase()
        : record.rpcError && typeof record.rpcError.code === "string"
          ? record.rpcError.code.toLowerCase()
          : null;
    const message = typeof record.message === "string" ? record.message.toLowerCase() : "";
    return { text: message, code };
  }
  return { text: "", code: null };
}

export function classifyLayerfsMountError(input: unknown): LayerfsMountErrorCode | null {
  const { text, code } = extractErrorTextAndCode(input);
  if (code !== null) {
    for (const candidate of LAYERFS_MOUNT_ERROR_CODES) {
      if (code === candidate) return candidate;
    }
  }
  if (
    text.includes("workspace_mount_broken") ||
    text.includes("workspace mount broken")
  ) {
    return "workspace_mount_broken";
  }
  if (
    text.includes("workspace_capacity_exceeded") ||
    text.includes("workspace capacity exceeded")
  ) {
    return "workspace_capacity_exceeded";
  }
  if (
    text.includes("workspace_mount_unavailable") ||
    text.includes("workspace mount unavailable")
  ) {
    return "workspace_mount_unavailable";
  }
  return null;
}

export function isLayerfsMountError(input: unknown): boolean {
  return classifyLayerfsMountError(input) !== null;
}

export function isLayerfsExportBranchConflictError(input: unknown): boolean {
  const { text, code } = extractErrorTextAndCode(input);
  if (code === "branch_already_exists" || code === "branch_checked_out") {
    return true;
  }
  return (
    text.includes("branch_already_exists") ||
    text.includes("branch_checked_out") ||
    text.includes("already exists") ||
    text.includes("currently checked out")
  );
}

export function layerfsMountErrorBannerMeta(code: LayerfsMountErrorCode): {
  readonly title: string;
  readonly guidance: string;
  readonly canRemount: boolean;
} {
  switch (code) {
    case "workspace_mount_broken":
      return {
        title: "LayerFS mount broken",
        guidance:
          "The isolated mount is disconnected or stale. Remount to restore access (C-Gear never falls back to the host checkout).",
        canRemount: true,
      };
    case "workspace_capacity_exceeded":
      return {
        title: "LayerFS capacity exceeded",
        guidance:
          "The LayerFS store reported insufficient space or capacity. Free space or remove unused branches before retrying.",
        canRemount: false,
      };
    case "workspace_mount_unavailable":
      return {
        title: "LayerFS mount unavailable",
        guidance:
          "The isolated mount is not currently active. Remount to reattach this thread's LayerFS branch (C-Gear never falls back to the host checkout).",
        canRemount: true,
      };
  }
}

export function shortLayerfsCommit(commit: string | null | undefined): string | null {
  const trimmed = commit?.trim();
  if (!trimmed) return null;
  return trimmed.length > 8 ? trimmed.slice(0, 8) : trimmed;
}

export function formatLayerfsWorkspaceSummary(
  workspace: WorkspaceBinding | null | undefined,
): LayerfsWorkspaceSummary | null {
  if (!isLayerfsWorkspace(workspace)) return null;
  const meta = workspace.layerfs;
  const branch = meta?.branch?.trim() || workspace.branch?.trim() || null;
  const parentBranch = meta?.parentBranch?.trim() || null;
  const lastCommitId = meta?.lastCommitId?.trim() || null;
  const shortCommit = shortLayerfsCommit(lastCommitId);
  const store = meta?.store?.trim() || null;
  const storeKind = meta?.storeKind?.trim() || null;
  const caller = meta?.caller?.trim() || null;
  const workspaceHandle = meta?.workspaceHandle?.trim() || null;

  const parts = ["LayerFS"];
  if (branch !== null) parts.push(branch);
  if (parentBranch !== null) parts.push(`from ${parentBranch}`);
  if (shortCommit !== null) parts.push(`@${shortCommit}`);

  return {
    branch,
    parentBranch,
    shortCommit,
    lastCommitId,
    store,
    storeKind,
    caller,
    workspaceHandle,
    summaryLabel: parts.join(" · "),
  };
}

export function formatLayerfsCapabilityStatus(
  capability: LayerfsCapability | null | undefined,
  loading = false,
  probeError: string | null = null,
): LayerfsCapabilityStatus {
  if (loading && !capability) {
    return {
      available: false,
      label: "Checking…",
      detail: null,
      tone: "neutral",
    };
  }
  if (probeError !== null && probeError.trim() !== "") {
    return {
      available: false,
      label: "Unavailable",
      detail: probeError.trim(),
      tone: "warning",
    };
  }
  if (!capability) {
    return {
      available: false,
      label: "Unavailable",
      detail: "Backend capabilities have not been loaded yet.",
      tone: "neutral",
    };
  }
  if (capability.available) {
    const version = capability.version?.trim();
    const route = capability.mountRoute?.trim();
    const details: string[] = [];
    if (version) details.push(version.startsWith("v") ? version : `v${version}`);
    if (route) details.push(route);
    return {
      available: true,
      label: details.length > 0 ? `Available (${details.join(", ")})` : "Available",
      detail: capability.binaryPath?.trim() || null,
      tone: "success",
    };
  }
  const reason = capability.reason?.trim() || "LayerFS host prerequisites are not met.";
  return {
    available: false,
    label: `Unavailable — ${reason}`,
    detail: capability.binaryPath?.trim() || null,
    tone: "warning",
  };
}

export function defaultExportBranchName(workspace: WorkspaceBinding | null | undefined): string {
  const branch = workspace?.branch?.trim();
  if (branch) return branch;
  const metaBranch = workspace?.layerfs?.branch?.trim();
  if (metaBranch) return metaBranch;
  return "";
}

export interface LayerfsProjectStatusBadge {
  readonly label: string;
  readonly tone: "success" | "warning" | "neutral" | "danger" | "info";
  readonly detail: string | null;
}

export function formatLayerfsProjectStatusBadge(
  status: LayerfsProjectStatus | null | undefined,
  loading = false,
): LayerfsProjectStatusBadge {
  if (loading && !status) {
    return { label: "Checking…", tone: "neutral", detail: null };
  }
  if (!status || status.state === "idle") {
    return {
      label: "Not initialized",
      tone: "neutral",
      detail: status?.error?.trim() || null,
    };
  }
  switch (status.state) {
    case "initializing":
      return {
        label: "Initializing…",
        tone: "info",
        detail: "Initializing LayerFS base snapshot in the background.",
      };
    case "ready": {
      const shortSha = shortLayerfsCommit(status.commit);
      return {
        label: shortSha ? `Ready (${shortSha})` : "Ready",
        tone: "success",
        detail: status.commit?.trim() || null,
      };
    }
    case "failed":
      return {
        label: "Failed",
        tone: "danger",
        detail: status.error?.trim() || "LayerFS base initialization failed.",
      };
  }
}

export function formatLayerfsBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return unitIdx === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${units[unitIdx]}`;
}

export function formatLayerfsCompactSummary(result: LayerfsCompactResult): string {
  const before = result.storeBytesBefore;
  const after = result.storeBytesAfter;
  const sizeSuffix =
    typeof before === "number" && typeof after === "number"
      ? ` (${formatLayerfsBytes(before)} → ${formatLayerfsBytes(after)})`
      : "";
  if (result.freedBytes > 0) {
    return `Compacted ${result.store}: freed ${formatLayerfsBytes(result.freedBytes)}${sizeSuffix}.`;
  }
  if (result.outcome === "unchanged") {
    return `Store ${result.store} is already compact${sizeSuffix}.`;
  }
  return `Compacted ${result.store}: 0 B freed${sizeSuffix}.`;
}

export interface ForkTurnActionMeta {
  readonly label: string;
  readonly tooltip: string;
  readonly toastSuccess: string;
  readonly layerfsCommitId: string | null;
  readonly shortCommit: string | null;
  readonly hasLayerfsSnapshot: boolean;
}

export function resolveForkTurnActionMeta(
  workspace: WorkspaceBinding | null | undefined,
  layerfsCommitId: string | null | undefined,
): ForkTurnActionMeta {
  const normalizedCommit =
    typeof layerfsCommitId === "string" && layerfsCommitId.trim() !== ""
      ? layerfsCommitId.trim()
      : null;
  const isLayerfs = isLayerfsWorkspace(workspace);
  const shortCommit = isLayerfs ? shortLayerfsCommit(normalizedCommit) : null;
  if (isLayerfs && shortCommit !== null) {
    const label = `Fork from this turn (LayerFS snapshot ${shortCommit})`;
    return {
      label,
      tooltip: label,
      toastSuccess: `Forked thread from LayerFS snapshot ${shortCommit}`,
      layerfsCommitId: normalizedCommit,
      shortCommit,
      hasLayerfsSnapshot: true,
    };
  }
  return {
    label: "Fork from here",
    tooltip: "Fork from here",
    toastSuccess: "Forked thread created",
    layerfsCommitId: null,
    shortCommit: null,
    hasLayerfsSnapshot: false,
  };
}

export function buildForkThreadOptions(
  workspace: WorkspaceBinding | null | undefined,
  runId: RunId,
): { upToRunId: RunId; workspaceMode?: WorkspaceMode; workspaceBackend?: WorkspaceBackendKind } {
  if (isLayerfsWorkspace(workspace)) {
    return {
      upToRunId: runId,
      workspaceMode: "worktree",
      workspaceBackend: "layerfs",
    };
  }
  return { upToRunId: runId };
}

export const SIDE_CHAT_SANDBOX_BADGE_LABEL = "Sandbox · LayerFS";

export function buildSideChatForkOptions(mode: "shared" | "sandbox"): {
  sideChat: true;
  workspaceMode?: WorkspaceMode;
  workspaceBackend?: WorkspaceBackendKind;
} {
  if (mode === "sandbox") {
    return {
      sideChat: true,
      workspaceMode: "worktree",
      workspaceBackend: "layerfs",
    };
  }
  return { sideChat: true };
}

/**
 * Returns true when `thread` is a Side-Chat running in its own isolated LayerFS
 * COW Sandbox rather than sharing its parent thread's workspace.
 */
export function isLayerfsSideChatSandbox(
  thread: Pick<ThreadShell, "sideChat" | "workspace"> | null | undefined,
  parentThread: Pick<ThreadShell, "workspace"> | null | undefined,
): boolean {
  if (
    thread?.sideChat !== true ||
    !isLayerfsWorkspace(thread.workspace) ||
    !parentThread
  ) {
    return false;
  }
  if (thread.workspace.mode !== "worktree") return false;
  const childHandle = thread.workspace.layerfs?.workspaceHandle?.trim();
  if (!childHandle) return false;
  const parentHandle = isLayerfsWorkspace(parentThread.workspace)
    ? parentThread.workspace.layerfs?.workspaceHandle?.trim()
    : undefined;
  if (parentHandle && parentHandle === childHandle) return false;
  return true;
}

export function parseLayerfsIdleUnmountMinutes(input: string): number | null {
  const value = input.trim();
  if (!/^\d+$/.test(value)) return null;
  const minutes = Number(value);
  return minutes <= 0xffff_ffff ? minutes : null;
}
