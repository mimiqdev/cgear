import { describe, expect, test } from "nsh/test";

import type { WorkspaceBinding } from "../contracts";
import {
  buildForkThreadOptions,
  buildSideChatForkOptions,
  classifyLayerfsMountError,
  defaultExportBranchName,
  formatLayerfsBytes,
  formatLayerfsCapabilityStatus,
  formatLayerfsCompactSummary,
  formatLayerfsProjectStatusBadge,
  formatLayerfsWorkspaceSummary,
  isLayerfsExportBranchConflictError,
  isLayerfsMountError,
  isLayerfsSideChatSandbox,
  isLayerfsWorkspace,
  layerfsMountErrorBannerMeta,
  resolveForkTurnActionMeta,
  parseLayerfsIdleUnmountMinutes,
  shortLayerfsCommit,
  SIDE_CHAT_SANDBOX_BADGE_LABEL,
} from "./layerfsWorkspaceLogic";

const LAYERFS_WORKSPACE: WorkspaceBinding = {
  mode: "worktree",
  backend: "layerfs",
  rootPath: "/data/layerfs-mounts/t1",
  branch: "topic/top1",
  layerfs: {
    store: "cgear",
    storeKind: "sqlite",
    project: "cgear-repo",
    branch: "topic/top1/worker-1",
    parentBranch: "topic/top1",
    workspaceHandle: "ws-handle-1",
    caller: "topic:top1:worker:t1",
    lastCommitId: "abcdef0123456789deadbeef",
  },
};

const GIT_WORKTREE_WORKSPACE: WorkspaceBinding = {
  mode: "worktree",
  backend: "git-worktree",
  rootPath: "/tmp/wt/t2",
  branch: "feat/x",
};

describe("layerfsWorkspaceLogic", () => {
  test("idle unmount accepts zero and whole u32 minutes", () => {
    expect(parseLayerfsIdleUnmountMinutes("0")).toBe(0);
    expect(parseLayerfsIdleUnmountMinutes(" 45 ")).toBe(45);
    expect(parseLayerfsIdleUnmountMinutes("4294967295")).toBe(4294967295);
    for (const value of ["", "-1", "3.5", "1e3", "4294967296"]) {
      expect(parseLayerfsIdleUnmountMinutes(value)).toBe(null);
    }
  });

  test("detects LayerFS workspaces accurately", () => {
    expect(isLayerfsWorkspace(LAYERFS_WORKSPACE)).toBe(true);
    expect(isLayerfsWorkspace(GIT_WORKTREE_WORKSPACE)).toBe(false);
    expect(isLayerfsWorkspace(null)).toBe(false);
    expect(isLayerfsWorkspace(undefined)).toBe(false);
  });

  test("classifies LayerFS mount errors from codes, display messages, and error objects", () => {
    expect(isLayerfsMountError("workspace_mount_unavailable: mount missing")).toBe(true);
    expect(classifyLayerfsMountError("workspace_mount_unavailable: mount missing")).toBe(
      "workspace_mount_unavailable",
    );
    expect(isLayerfsMountError("workspace mount unavailable at /mnt/x")).toBe(true);

    expect(isLayerfsMountError("workspace_mount_broken: ENOTCONN")).toBe(true);
    expect(classifyLayerfsMountError("workspace mount broken at /mnt/x: transport disconnected")).toBe(
      "workspace_mount_broken",
    );

    expect(isLayerfsMountError("workspace_capacity_exceeded: store full")).toBe(true);
    expect(classifyLayerfsMountError("workspace capacity exceeded: disk full")).toBe(
      "workspace_capacity_exceeded",
    );

    expect(
      classifyLayerfsMountError({
        code: "workspace_mount_broken",
        message: "Disconnected",
      }),
    ).toBe("workspace_mount_broken");
    expect(
      classifyLayerfsMountError({
        rpcError: { code: "workspace_capacity_exceeded" },
        message: "Out of space",
      }),
    ).toBe("workspace_capacity_exceeded");

    expect(isLayerfsMountError("git push failed: non-fast-forward")).toBe(false);
    expect(classifyLayerfsMountError(null)).toBeNull();
    expect(classifyLayerfsMountError("")).toBeNull();
  });

  test("provides non-fallback recovery banner guidance", () => {
    const unavailable = layerfsMountErrorBannerMeta("workspace_mount_unavailable");
    expect(unavailable.canRemount).toBe(true);
    expect(unavailable.guidance.toLowerCase()).toContain("never falls back");

    const broken = layerfsMountErrorBannerMeta("workspace_mount_broken");
    expect(broken.canRemount).toBe(true);
    expect(broken.guidance.toLowerCase()).toContain("never falls back");

    const capacity = layerfsMountErrorBannerMeta("workspace_capacity_exceeded");
    expect(capacity.canRemount).toBe(false);
  });

  test("shortens LayerFS commits and formats workspace summaries", () => {
    expect(shortLayerfsCommit("abcdef0123456789")).toBe("abcdef01");
    expect(shortLayerfsCommit("abc123")).toBe("abc123");
    expect(shortLayerfsCommit("   ")).toBeNull();
    expect(shortLayerfsCommit(null)).toBeNull();

    const summary = formatLayerfsWorkspaceSummary(LAYERFS_WORKSPACE);
    expect(summary).not.toBeNull();
    expect(summary?.branch).toBe("topic/top1/worker-1");
    expect(summary?.parentBranch).toBe("topic/top1");
    expect(summary?.shortCommit).toBe("abcdef01");
    expect(summary?.store).toBe("cgear");
    expect(summary?.storeKind).toBe("sqlite");
    expect(summary?.summaryLabel).toBe(
      "LayerFS · topic/top1/worker-1 · from topic/top1 · @abcdef01",
    );

    expect(formatLayerfsWorkspaceSummary(GIT_WORKTREE_WORKSPACE)).toBeNull();
  });

  test("formats capability status for loading, available, unavailable, and probe error states", () => {
    expect(formatLayerfsCapabilityStatus(null, true)).toEqual({
      available: false,
      label: "Checking…",
      detail: null,
      tone: "neutral",
    });

    expect(
      formatLayerfsCapabilityStatus({
        available: true,
        version: "2.0.2",
        mountRoute: "fuse-user",
        binaryPath: "/usr/local/bin/layerfs",
      }),
    ).toEqual({
      available: true,
      label: "Available (v2.0.2, fuse-user)",
      detail: "/usr/local/bin/layerfs",
      tone: "success",
    });

    expect(
      formatLayerfsCapabilityStatus({
        available: false,
        reason: "layerfs binary not found on PATH",
      }),
    ).toEqual({
      available: false,
      label: "Unavailable — layerfs binary not found on PATH",
      detail: null,
      tone: "warning",
    });

    expect(formatLayerfsCapabilityStatus(null, false, "network timeout")).toEqual({
      available: false,
      label: "Unavailable",
      detail: "network timeout",
      tone: "warning",
    });
  });

  test("derives default export branch name from binding", () => {
    expect(defaultExportBranchName(LAYERFS_WORKSPACE)).toBe("topic/top1");
    expect(
      defaultExportBranchName({
        ...LAYERFS_WORKSPACE,
        branch: undefined,
      }),
    ).toBe("topic/top1/worker-1");
    expect(
      defaultExportBranchName({
        mode: "worktree",
        backend: "layerfs",
        rootPath: "/data/layerfs-mounts/t3",
      }),
    ).toBe("");
  });

  test("detects LayerFS export branch conflicts accurately", () => {
    expect(isLayerfsExportBranchConflictError({ code: "branch_already_exists", message: "exists" })).toBe(true);
    expect(isLayerfsExportBranchConflictError({ code: "branch_checked_out", message: "checked out" })).toBe(true);
    expect(isLayerfsExportBranchConflictError("Branch 'feat/x' already exists in the host repository.")).toBe(true);
    expect(isLayerfsExportBranchConflictError("Branch 'feat/x' is currently checked out.")).toBe(true);
    expect(isLayerfsExportBranchConflictError("network timeout")).toBe(false);
    expect(isLayerfsExportBranchConflictError(null)).toBe(false);
  });

  test("formats project base status badges", () => {
    expect(formatLayerfsProjectStatusBadge(null, true)).toEqual({
      label: "Checking…",
      tone: "neutral",
      detail: null,
    });
    expect(formatLayerfsProjectStatusBadge(null)).toEqual({
      label: "Not initialized",
      tone: "neutral",
      detail: null,
    });
    expect(
      formatLayerfsProjectStatusBadge({ projectId: "p1" as never, state: "initializing" }),
    ).toEqual({
      label: "Initializing…",
      tone: "info",
      detail: "Initializing LayerFS base snapshot in the background.",
    });
    expect(
      formatLayerfsProjectStatusBadge({
        projectId: "p1" as never,
        state: "ready",
        commit: "1234567890abcdef",
      }),
    ).toEqual({
      label: "Ready (12345678)",
      tone: "success",
      detail: "1234567890abcdef",
    });
    expect(
      formatLayerfsProjectStatusBadge({
        projectId: "p1" as never,
        state: "failed",
        error: "dirty tree",
      }),
    ).toEqual({
      label: "Failed",
      tone: "danger",
      detail: "dirty tree",
    });
  });

  test("formats byte sizes and store compaction summaries", () => {
    expect(formatLayerfsBytes(0)).toBe("0 B");
    expect(formatLayerfsBytes(512)).toBe("512 B");
    expect(formatLayerfsBytes(2048)).toBe("2.0 KiB");
    expect(formatLayerfsBytes(5 * 1024 * 1024)).toBe("5.0 MiB");

    expect(
      formatLayerfsCompactSummary({
        store: "cgear",
        outcome: "compacted",
        freedBytes: 2 * 1024 * 1024,
        storeBytesBefore: 10 * 1024 * 1024,
        storeBytesAfter: 8 * 1024 * 1024,
      }),
    ).toBe("Compacted cgear: freed 2.0 MiB (10.0 MiB → 8.0 MiB).");

    expect(
      formatLayerfsCompactSummary({
        store: "cgear",
        outcome: "unchanged",
        freedBytes: 0,
      }),
    ).toBe("Store cgear is already compact.");
  });

  test("resolves Timeline fork-at-turn metadata and request options", () => {
    const gitWorkspace: WorkspaceBinding = {
      mode: "worktree",
      backend: "git-worktree",
      rootPath: "/tmp/wt-1",
    };

    expect(resolveForkTurnActionMeta(LAYERFS_WORKSPACE, "lfs-commit-123456")).toEqual({
      label: "Fork from this turn (LayerFS snapshot lfs-comm)",
      tooltip: "Fork from this turn (LayerFS snapshot lfs-comm)",
      toastSuccess: "Forked thread from LayerFS snapshot lfs-comm",
      layerfsCommitId: "lfs-commit-123456",
      shortCommit: "lfs-comm",
      hasLayerfsSnapshot: true,
    });

    expect(resolveForkTurnActionMeta(LAYERFS_WORKSPACE, "   ")).toEqual({
      label: "Fork from here",
      tooltip: "Fork from here",
      toastSuccess: "Forked thread created",
      layerfsCommitId: null,
      shortCommit: null,
      hasLayerfsSnapshot: false,
    });

    expect(resolveForkTurnActionMeta(gitWorkspace, "lfs-commit-123456")).toEqual({
      label: "Fork from here",
      tooltip: "Fork from here",
      toastSuccess: "Forked thread created",
      layerfsCommitId: null,
      shortCommit: null,
      hasLayerfsSnapshot: false,
    });

    expect(buildForkThreadOptions(LAYERFS_WORKSPACE, "run-1")).toEqual({
      upToRunId: "run-1",
      workspaceMode: "worktree",
      workspaceBackend: "layerfs",
    });
    expect(buildForkThreadOptions(gitWorkspace, "run-1")).toEqual({
      upToRunId: "run-1",
    });
    expect(buildForkThreadOptions(undefined, "run-2")).toEqual({
      upToRunId: "run-2",
    });
  });

  test("builds Side-Chat sandbox fork options and detects isolated LayerFS sandboxes", () => {
    expect(SIDE_CHAT_SANDBOX_BADGE_LABEL).toBe("Sandbox · LayerFS");
    expect(buildSideChatForkOptions("shared")).toEqual({ sideChat: true });
    expect(buildSideChatForkOptions("sandbox")).toEqual({
      sideChat: true,
      workspaceMode: "worktree",
      workspaceBackend: "layerfs",
    });

    const parentLayerfs = { workspace: LAYERFS_WORKSPACE };
    const sharedSideChat = { sideChat: true, workspace: LAYERFS_WORKSPACE };
    const isolatedSideChat = {
      sideChat: true,
      workspace: {
        ...LAYERFS_WORKSPACE,
        layerfs: {
          ...LAYERFS_WORKSPACE.layerfs!,
          workspaceHandle: "ws-handle-sidechat-1",
          parentBranch: LAYERFS_WORKSPACE.layerfs!.branch,
        },
      },
    };
    const regularLayerfs = { sideChat: false, workspace: LAYERFS_WORKSPACE };
    const gitSideChat = { sideChat: true, workspace: GIT_WORKTREE_WORKSPACE };

    // Shared side-chat inheriting parent's handle is NOT a sandbox.
    expect(isLayerfsSideChatSandbox(sharedSideChat, parentLayerfs)).toBe(false);
    // Distinct handle from LayerFS parent IS a sandbox.
    expect(isLayerfsSideChatSandbox(isolatedSideChat, parentLayerfs)).toBe(true);
    // LayerFS side-chat from non-LayerFS parent IS a sandbox.
    expect(isLayerfsSideChatSandbox(isolatedSideChat, { workspace: GIT_WORKTREE_WORKSPACE })).toBe(true);
    // Missing parent shell must NOT be treated as evidence of isolation.
    expect(isLayerfsSideChatSandbox(isolatedSideChat, null)).toBe(false);
    expect(isLayerfsSideChatSandbox(isolatedSideChat, undefined)).toBe(false);
    // Non-side-chat or git-worktree side-chat is NOT a sandbox.
    expect(isLayerfsSideChatSandbox(regularLayerfs, parentLayerfs)).toBe(false);
    expect(isLayerfsSideChatSandbox(gitSideChat, parentLayerfs)).toBe(false);
    expect(isLayerfsSideChatSandbox(null, parentLayerfs)).toBe(false);
  });
});
