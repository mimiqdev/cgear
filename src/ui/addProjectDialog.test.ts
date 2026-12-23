import { expect, test } from "nsh/test";

import type { CommandReceipt, ProjectShell } from "../contracts";
import { CommandRejectedError, RpcHttpError } from "../runtime";
import {
  basenameFromPath,
  buildSameTitleProjectMap,
  findDuplicatePathProject,
  findExistingProjectEntries,
  findExistingScratchProject,
  findSameTitleProjects,
  normalizeWorkspacePath,
  scratchSlug,
  shouldReusePendingAttempt,
} from "./AddProjectDialog";

function makeProject(
  id: string,
  title: string,
  workspaceRoot: string,
  archivedAt: string | null = null,
): ProjectShell {
  return {
    id,
    title,
    workspaceRoot,
    defaultModelSelection: null,
    createdAt: "2026-12-23T00:00:00Z",
    updatedAt: "2026-12-23T00:00:00Z",
    archivedAt,
  };
}

test("basenameFromPath and normalizeWorkspacePath handle unix, windows, and roots", () => {
  expect(basenameFromPath("/home/dev/code/cgear/")).toBe("cgear");
  expect(basenameFromPath("C:\\src\\app\\\\")).toBe("app");
  expect(basenameFromPath("///")).toBe("");
  expect(normalizeWorkspacePath("  /home/dev/app/// ")).toBe("/home/dev/app");
  expect(normalizeWorkspacePath("/")).toBe("/");
  expect(normalizeWorkspacePath("C:\\")).toBe("C:\\");
  expect(normalizeWorkspacePath("C:/")).toBe("C:/");
  expect(normalizeWorkspacePath("/srv/App")).not.toBe(normalizeWorkspacePath("/srv/app"));
});

test("scratchSlug mirrors server slugging rules", () => {
  expect(scratchSlug("")).toBe("scratch");
  expect(scratchSlug("   ---   ")).toBe("scratch");
  expect(scratchSlug("Scratch")).toBe("scratch");
  expect(scratchSlug("Quick Notes!! 2026")).toBe("quick-notes-2026");
  expect(scratchSlug("a__b--c")).toBe("a-b-c");
  expect(scratchSlug("日本語")).toBe("scratch");
});

test("buildSameTitleProjectMap disambiguates duplicate titles and skips archived", () => {
  const unique = makeProject("p-unique", "Unique", "/srv/unique");
  const workApp = makeProject("p-work", "app", "/srv/work/app");
  const personalApp = makeProject("p-personal", "App", "/srv/personal/app");
  const archivedApp = makeProject("p-arch", "app", "/srv/archived/app", "2026-12-23T01:00:00Z");
  const deepA = makeProject("p-da", "web", "/a/team/frontend/web");
  const deepB = makeProject("p-db", "web", "/b/team/frontend/web");
  const clone1 = makeProject("abcdef1234", "dup", "/srv/same");
  const clone2 = makeProject("9876543210", "dup", "/srv/same");

  const hints = buildSameTitleProjectMap([
    unique,
    workApp,
    personalApp,
    archivedApp,
    deepA,
    deepB,
    clone1,
    clone2,
  ]);

  expect(hints.has("p-unique")).toBe(false);
  expect(hints.has("p-arch")).toBe(false);
  expect(hints.get("p-work")).toBe("work/app");
  expect(hints.get("p-personal")).toBe("personal/app");
  expect(hints.get("p-da")).toBe("a/team/frontend/web");
  expect(hints.get("p-db")).toBe("b/team/frontend/web");
  expect(hints.get("abcdef1234")).toBe("/srv/same (#abcdef)");
  expect(hints.get("9876543210")).toBe("/srv/same (#987654)");
});

test("duplicate path, same-title, and scratch reuse helpers respect archive and normalization", () => {
  const projects = [
    makeProject("p1", "app", "/srv/work/app"),
    makeProject("p2", "app", "/srv/archived/app", "2026-12-23T01:00:00Z"),
    makeProject("p3", "Scratch", "/data/cgear/scratch/scratch"),
    makeProject("p4", "Notes", "/data/cgear/scratch/quick-notes"),
    makeProject("p5", "Not Scratch", "/home/dev/quick-notes"),
  ];

  expect(findDuplicatePathProject(projects, "/srv/work/app///")?.id).toBe("p1");
  expect(findDuplicatePathProject(projects, "/srv/archived/app")).toBeNull();
  expect(findDuplicatePathProject(projects, "/srv/work/App")).toBeNull();

  expect(findSameTitleProjects(projects, " APP ").map((p) => p.id)).toEqual(["p1"]);
  expect(findSameTitleProjects(projects, "app", "p1")).toEqual([]);

  expect(findExistingScratchProject(projects, "")?.id).toBe("p3");
  expect(findExistingScratchProject(projects, "Quick Notes")?.id).toBe("p4");
  expect(findExistingScratchProject(projects, "Other")).toBeNull();
});

test("findExistingProjectEntries aggregates across environments and orders active env first", () => {
  const entries = [
    {
      environmentId: "env-a",
      saved: { displayName: "Alpha", host: "127.0.0.1", port: 7371, useTls: false },
      store: {
        connectionState: () => "connected" as const,
        projects: () => [
          makeProject("a1", "app", "/srv/work/app"),
          makeProject("a2", "app", "/srv/personal/app"),
          makeProject("a3", "Old", "/srv/old", "2026-12-23T01:00:00Z"),
        ],
      },
    },
    {
      environmentId: "env-b",
      saved: { displayName: "Beta", host: "127.0.0.1", port: 7372, useTls: false },
      store: {
        connectionState: () => "disconnected" as const,
        projects: () => [
          makeProject("b1", "app", "/beta/app"),
          makeProject("b2", "docs", "/beta/docs"),
        ],
      },
    },
  ];

  const all = findExistingProjectEntries(entries, "", "env-b");
  expect(all.map((e) => `${e.environmentId}:${e.project.id}`)).toEqual([
    "env-b:b1",
    "env-b:b2",
    "env-a:a2",
    "env-a:a1",
  ]);
  expect(all.find((e) => e.project.id === "a1")?.sameTitleCount).toBe(3);
  expect(all.find((e) => e.project.id === "a1")?.pathHint).toBe("work/app");
  expect(all.find((e) => e.project.id === "b1")?.sameTitleCount).toBe(3);
  expect(all.find((e) => e.project.id === "b1")?.pathHint).toBeNull();

  const byEnv = findExistingProjectEntries(entries, "beta", "env-a");
  expect(byEnv.map((e) => e.project.id)).toEqual(["b1", "b2"]);

  const byPath = findExistingProjectEntries(entries, "personal", "env-a");
  expect(byPath.map((e) => e.project.id)).toEqual(["a2"]);
});

test("shouldReusePendingAttempt distinguishes ambiguous transport failures from explicit rejections", () => {
  const rejectedReceipt: CommandReceipt = {
    commandId: "cmd-1",
    aggregateKind: "project",
    aggregateId: "proj-1",
    commandType: "projectCreate",
    acceptedAt: "2026-12-23T00:00:00Z",
    resultSequence: 1,
    status: "rejected",
    error: "invalid path",
  };
  expect(shouldReusePendingAttempt(new CommandRejectedError(null, rejectedReceipt))).toBe(false);
  expect(
    shouldReusePendingAttempt(
      new RpcHttpError(400, "bad", { code: "bad_request", message: "bad", retryable: false }),
    ),
  ).toBe(false);
  expect(
    shouldReusePendingAttempt(
      new RpcHttpError(403, "no", { code: "forbidden", message: "no", retryable: false }),
    ),
  ).toBe(false);
  expect(
    shouldReusePendingAttempt(
      new RpcHttpError(408, "slow", { code: "timeout", message: "slow", retryable: true }),
    ),
  ).toBe(true);
  expect(
    shouldReusePendingAttempt(
      new RpcHttpError(429, "busy", { code: "rate_limit", message: "busy", retryable: true }),
    ),
  ).toBe(true);
  expect(
    shouldReusePendingAttempt(
      new RpcHttpError(503, "down", { code: "unavailable", message: "down", retryable: true }),
    ),
  ).toBe(true);
  expect(shouldReusePendingAttempt(new TypeError("Failed to fetch"))).toBe(true);
});
