import type {
  LayerfsCapability,
  WorkspaceBackendKind,
  WorkspaceBinding,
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
