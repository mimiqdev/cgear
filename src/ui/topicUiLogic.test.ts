import { describe, expect, test } from "nsh/test";

import type { ProjectShell, TopicMemoryEntry, TopicShell } from "../contracts";
import {
  filterVisibleTopics,
  formatRuntimeCeilingLabel,
  isOptimisticLockConflict,
  resolveTopicEnforcementBadge,
  slugifyTopicInput,
  sortTopicMemoryEntries,
  visibleUserProjects,
} from "./topicUiLogic";

function makeTopic(overrides: Partial<TopicShell> = {}): TopicShell {
  return {
    id: "topic_1",
    slug: "auth-migration",
    title: "Auth Migration",
    briefMd: "Migrate auth.",
    briefRevision: 1,
    leadThreadId: "th_lead_1",
    scratchProjectId: "proj_scratch_1",
    strictEnforcement: true,
    workerRuntimeCeiling: "full-access",
    automationPaused: false,
    maxAutoTurnsPerHumanTurn: 15,
    status: "active",
    revision: 1,
    projects: [],
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
    ...overrides,
  };
}

function makeMemory(overrides: Partial<TopicMemoryEntry> = {}): TopicMemoryEntry {
  return {
    id: "tmem_1",
    topicId: "topic_1",
    slug: "entry-1",
    kind: "fact",
    content: "body",
    status: "active",
    locked: false,
    author: "user",
    revision: 1,
    createdAt: "2026-12-26T10:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
    ...overrides,
  };
}

describe("topicUiLogic", () => {
  test("slugifyTopicInput normalizes titles and falls back for non-ascii", () => {
    expect(slugifyTopicInput("  Topic + Lead Agent!  ")).toBe("topic-lead-agent");
    expect(slugifyTopicInput("中文主题")).toMatch(/^topic-[a-z0-9]+$/);
  });

  test("filterVisibleTopics separates active and archived topics", () => {
    const active = makeTopic({ id: "t1", status: "active" });
    const archived = makeTopic({ id: "t2", status: "archived", archivedAt: "2026-12-26T11:00:00Z" });
    expect(filterVisibleTopics([active, archived], false).map((t) => t.id)).toEqual(["t1"]);
    expect(filterVisibleTopics([active, archived], true).map((t) => t.id)).toEqual(["t2"]);
  });

  test("visibleUserProjects excludes topic_scratch projects", () => {
    const projects: ProjectShell[] = [
      {
        id: "p1",
        title: "cgear",
        workspaceRoot: "/repo/cgear",
        projectKind: "user",
        defaultModelSelection: null,
        archivedAt: null,
        createdAt: "2026-12-26T10:00:00Z",
        updatedAt: "2026-12-26T10:00:00Z",
      },
      {
        id: "p2",
        title: "scratch",
        workspaceRoot: "/tmp/scratch",
        projectKind: "topic_scratch",
        defaultModelSelection: null,
        archivedAt: null,
        createdAt: "2026-12-26T10:00:00Z",
        updatedAt: "2026-12-26T10:00:00Z",
      },
    ];
    expect(visibleUserProjects(projects).map((p) => p.id)).toEqual(["p1"]);
  });

  test("resolveTopicEnforcementBadge flags strict conflict on advisory and unsupported", () => {
    expect(resolveTopicEnforcementBadge("enforced", true).strictConflict).toBe(false);
    expect(resolveTopicEnforcementBadge("advisory", false).strictConflict).toBe(false);
    expect(resolveTopicEnforcementBadge("advisory", true).strictConflict).toBe(true);
    expect(resolveTopicEnforcementBadge("unsupported", false).strictConflict).toBe(true);
  });

  test("sortTopicMemoryEntries prioritizes active and locked entries first", () => {
    const sorted = sortTopicMemoryEntries([
      makeMemory({ id: "m1", slug: "sup", status: "superseded", locked: true, updatedAt: "2026-12-26T12:00:00Z" }),
      makeMemory({ id: "m2", slug: "unlocked", status: "active", locked: false, updatedAt: "2026-12-26T12:00:00Z" }),
      makeMemory({ id: "m3", slug: "locked", status: "active", locked: true, updatedAt: "2026-12-25T10:00:00Z" }),
    ]);
    expect(sorted.map((e) => e.id)).toEqual(["m3", "m2", "m1"]);
  });

  test("formatRuntimeCeilingLabel and isOptimisticLockConflict", () => {
    expect(formatRuntimeCeilingLabel("full-access")).toBe("Full access");
    expect(isOptimisticLockConflict("expectedBriefRevision mismatch: expected 2")).toBe(true);
    expect(isOptimisticLockConflict("network offline")).toBe(false);
  });
});
