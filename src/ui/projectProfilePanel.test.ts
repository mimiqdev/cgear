import { describe, expect, test } from "nsh/test";

import type { CommandReceipt, ProjectShell } from "../contracts";
import { CommandRejectedError, RpcHttpError } from "../runtime";
import {
  PROJECT_TITLE_MAX_LENGTH,
  copyProjectText,
  filterProjectList,
  isSameProfileScope,
  projectScopeKey,
  projectSyncSignature,
  resolveRetryCommandId,
  shouldUpdateActiveSelectionAfterDelete,
  validateProjectTitle,
  type PendingProjectCommand,
} from "./ProjectProfilePanel";

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
  overrides?: Partial<ProjectShell>,
): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt: null,
    ...overrides,
  };
}

function rejectedReceipt(commandId: string, error: string): CommandReceipt {
  return {
    commandId,
    aggregateKind: "project",
    aggregateId: "proj-1",
    commandType: "projectUpdate",
    acceptedAt: "2026-12-23T00:00:00Z",
    resultSequence: 1,
    status: "rejected",
    error,
  };
}

describe("validateProjectTitle", () => {
  test("rejects empty and whitespace-only titles", () => {
    expect(validateProjectTitle("")).toEqual({
      ok: false,
      trimmed: "",
      error: "Project title cannot be empty.",
    });
    expect(validateProjectTitle("   \t  ")).toEqual({
      ok: false,
      trimmed: "",
      error: "Project title cannot be empty.",
    });
  });

  test("rejects control characters and overlong titles", () => {
    expect(validateProjectTitle("bad\ntitle").ok).toBe(false);
    expect(validateProjectTitle("bad\u0000title").ok).toBe(false);
    expect(validateProjectTitle("bad\u007ftitle").ok).toBe(false);

    const exact = "a".repeat(PROJECT_TITLE_MAX_LENGTH);
    expect(validateProjectTitle(exact)).toEqual({
      ok: true,
      trimmed: exact,
      error: null,
    });
    expect(validateProjectTitle("a".repeat(PROJECT_TITLE_MAX_LENGTH + 1)).ok).toBe(false);
  });

  test("trims surrounding whitespace on valid titles", () => {
    expect(validateProjectTitle("  My Repo  ")).toEqual({
      ok: true,
      trimmed: "My Repo",
      error: null,
    });
  });
});

describe("project scope keys and sync signatures", () => {
  test("isolates identical project metadata across environments", () => {
    const pAlpha = makeProject("shared-id", "Repo", "/work/repo");
    const pBeta = makeProject("shared-id", "Repo", "/work/repo");

    expect(projectScopeKey("env-alpha", pAlpha.id)).not.toBe(
      projectScopeKey("env-beta", pBeta.id),
    );
    expect(projectSyncSignature("env-alpha", pAlpha)).not.toBe(
      projectSyncSignature("env-beta", pBeta),
    );

    const pAlphaUpdated = makeProject("shared-id", "Repo", "/work/repo", {
      updatedAt: "2026-12-23T01:00:00Z",
    });
    expect(projectSyncSignature("env-alpha", pAlpha)).not.toBe(
      projectSyncSignature("env-alpha", pAlphaUpdated),
    );
  });

  test("guards stale async callbacks after env/project/session change", () => {
    const captured = { sessionGen: 3, envId: "env-alpha", projectId: "shared-id" };
    expect(isSameProfileScope(true, 3, "env-alpha", "shared-id", captured)).toBe(true);
    expect(isSameProfileScope(false, 3, "env-alpha", "shared-id", captured)).toBe(false);
    expect(isSameProfileScope(true, 4, "env-alpha", "shared-id", captured)).toBe(false);
    expect(isSameProfileScope(true, 3, "env-beta", "shared-id", captured)).toBe(false);
    expect(isSameProfileScope(true, 3, "env-alpha", "other-id", captured)).toBe(false);
  });

  test("updates active selection after delete only when exact env+project is active", () => {
    expect(
      shouldUpdateActiveSelectionAfterDelete("env-alpha", "p1", "env-alpha", "p1"),
    ).toBe(true);
    expect(
      shouldUpdateActiveSelectionAfterDelete("env-beta", "p1", "env-alpha", "p1"),
    ).toBe(false);
    expect(
      shouldUpdateActiveSelectionAfterDelete("env-alpha", "p2", "env-alpha", "p1"),
    ).toBe(false);
    expect(
      shouldUpdateActiveSelectionAfterDelete(null, null, "env-alpha", "p1"),
    ).toBe(false);
  });
});

describe("filterProjectList", () => {
  test("sorts active projects before archived and filters by title/path/id", () => {
    const projects = [
      makeProject("p-arch", "Alpha Legacy", "/srv/legacy", {
        archivedAt: "2026-12-20T00:00:00Z",
      }),
      makeProject("p-2", "Repo", "/alt/repo"),
      makeProject("p-1", "Repo", "/work/repo"),
      makeProject("p-3", "Backend", "/srv/api"),
    ];

    expect(filterProjectList(projects, "").map((p) => p.id)).toEqual([
      "p-3",
      "p-2",
      "p-1",
      "p-arch",
    ]);
    expect(filterProjectList(projects, "alt repo").map((p) => p.id)).toEqual(["p-2"]);
    expect(filterProjectList(projects, "p-arch").map((p) => p.id)).toEqual(["p-arch"]);
    expect(filterProjectList(projects, "nonexistent")).toEqual([]);
  });
});

describe("resolveRetryCommandId", () => {
  const prev: PendingProjectCommand = {
    kind: "title",
    envId: "env-alpha",
    projectId: "proj-1",
    commandId: "cmd-prev-123",
    title: "Renamed",
  };

  test("reuses commandId for ambiguous failures and mints fresh ID for rejections", () => {
    expect(resolveRetryCommandId(prev, true, new Error("network dropped"))).toBe(
      "cmd-prev-123",
    );
    expect(resolveRetryCommandId(prev, true, new RpcHttpError(503, "unavailable"))).toBe(
      "cmd-prev-123",
    );
    expect(resolveRetryCommandId(prev, true, new RpcHttpError(408, "timeout"))).toBe(
      "cmd-prev-123",
    );
    expect(resolveRetryCommandId(prev, true, new RpcHttpError(429, "rate limited"))).toBe(
      "cmd-prev-123",
    );

    const freshAfterReject = resolveRetryCommandId(
      prev,
      true,
      new CommandRejectedError(null, rejectedReceipt("cmd-prev-123", "fenced")),
    );
    expect(freshAfterReject).not.toBe("cmd-prev-123");

    const freshAfter400 = resolveRetryCommandId(
      prev,
      true,
      new RpcHttpError(400, "bad request"),
    );
    expect(freshAfter400).not.toBe("cmd-prev-123");

    const freshAfterMismatch = resolveRetryCommandId(
      prev,
      false,
      new RpcHttpError(503, "unavailable"),
    );
    expect(freshAfterMismatch).not.toBe("cmd-prev-123");
  });
});

describe("copyProjectText", () => {
  test("reports error honestly when clipboard API is unavailable or rejects", async () => {
    const g = globalThis as { navigator?: { clipboard?: { writeText?: (v: string) => unknown } } };
    const original = g.navigator;
    try {
      g.navigator = undefined;
      const missing = await copyProjectText("/work/repo");
      expect(missing.ok).toBe(false);

      g.navigator = {
        clipboard: {
          writeText: () => Promise.reject(new Error("permission denied")),
        },
      };
      const denied = await copyProjectText("/work/repo");
      expect(denied).toEqual({ ok: false, error: "permission denied" });

      let copied = "";
      g.navigator = {
        clipboard: {
          writeText: async (value: string) => {
            copied = value;
          },
        },
      };
      const ok = await copyProjectText("/work/repo");
      expect(ok).toEqual({ ok: true });
      expect(copied).toBe("/work/repo");
    } finally {
      g.navigator = original;
    }
  });
});
