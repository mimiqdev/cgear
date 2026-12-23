import { describe, expect, test } from "nsh/test";

import type { ThreadTurnDiff, ThreadTurnRepositoryDiff } from "../contracts";
import {
  ALL_REPOSITORIES_KEY,
  checkpointRepositoryDiffView,
  checkpointRepositoryItems,
  checkpointRepositorySections,
  checkpointRepositoryTriggerLabel,
  checkpointRepositoryTruncationMessage,
  checkpointRootFolderName,
  hasCheckpointTruncatedMarker,
  reconcileCheckpointRepositoryKey,
  repositorySectionOptionTitle,
} from "./checkpointDiffRepositories";

function repo(
  name: string,
  repositoryPath: string,
  relativePath: string,
  diff: string,
): ThreadTurnRepositoryDiff {
  return { name, repositoryPath, relativePath, diff };
}

function turnDiff(overrides: Partial<ThreadTurnDiff> = {}): ThreadTurnDiff {
  return {
    threadId: "t-1",
    fromTurnCount: 0,
    toTurnCount: 2,
    diff: "",
    truncated: false,
    ...overrides,
  };
}

const API_DIFF =
  "diff --git a/src/api.ts b/src/api.ts\n--- a/src/api.ts\n+++ b/src/api.ts\n@@ -0,0 +1 @@\n+api change\n";
const WEB_DIFF =
  "diff --git a/src/web.ts b/src/web.ts\n--- a/src/web.ts\n+++ b/src/web.ts\n@@ -0,0 +1 @@\n+web change\n";

describe("checkpointDiffRepositories", () => {
  test("groups a combined C-Gear response into repositories without duplicating the root patch", () => {
    const diff = turnDiff({
      diff: `${API_DIFF}\n${WEB_DIFF}`,
      repositories: [
        repo("api", "/work/api", ".", API_DIFF),
        repo("web", "/work/web", "packages/web", WEB_DIFF),
      ],
    });
    const sections = checkpointRepositorySections(diff, "Project folder");
    expect(
      sections.map((section) => [
        section.key,
        section.name,
        section.repositoryPath,
        section.relativePath,
      ]),
    ).toEqual([
      ["/work/api", "api", "/work/api", ""],
      ["/work/web", "web", "/work/web", "packages/web"],
    ]);
    expect(sections.map((section) => section.diff)).toEqual([API_DIFF, WEB_DIFF]);
  });

  test("retains identical patches from separate repositories and skips empty entries", () => {
    const sameChange = turnDiff({
      diff: WEB_DIFF + WEB_DIFF,
      repositories: [
        repo("root", "/work", ".", WEB_DIFF),
        repo("empty", "/work/empty", "empty", ""),
        repo("web", "/work/web", "web", WEB_DIFF),
      ],
    });
    expect(
      checkpointRepositorySections(sameChange, "wrapper").map((section) => [
        section.key,
        section.name,
        section.repositoryPath,
        section.relativePath,
      ]),
    ).toEqual([
      ["/work", "root", "/work", ""],
      ["/work/web", "web", "/work/web", "web"],
    ]);

    expect(
      checkpointRepositorySections(
        turnDiff({
          diff: "diff --git a/a.ts b/a.ts\n+only\n",
          repositories: [],
        }),
        "wrapper",
      ).map((section) => [section.name, section.repositoryPath, section.diff]),
    ).toEqual([["wrapper", null, "diff --git a/a.ts b/a.ts\n+only\n"]]);
  });

  test("empty responses, including the synthetic empty-range repository, produce no sections", () => {
    const empty = turnDiff({
      fromTurnCount: 2,
      toTurnCount: 2,
      diff: "",
      repositories: [repo("workspace", "/work/workspace", ".", "")],
    });
    const sections = checkpointRepositorySections(empty, "workspace");
    expect(sections).toEqual([]);
    const view = checkpointRepositoryDiffView(empty, null, "workspace");
    expect(view).toMatchObject({
      sections: [],
      repositorySections: [],
      selectedKey: null,
      selectedSection: null,
      shownSections: [],
      patch: "",
      truncated: false,
      truncatedSectionNames: [],
      isEmpty: true,
      selectorVisible: false,
    });
    expect(checkpointRepositoryItems(view)).toEqual([
      { value: ALL_REPOSITORIES_KEY, title: "All repositories" },
    ]);

    const emptyUndefined = turnDiff({ diff: "" });
    expect(checkpointRepositorySections(emptyUndefined, "workspace")).toEqual([]);
    expect(
      checkpointRepositorySections(
        turnDiff({ diff: "   \n", repositories: [repo("a", "/a", ".", "\n")] }),
        "workspace",
      ),
    ).toEqual([]);
  });

  test("filters to the selected repository and falls back to all repositories for a stale key", () => {
    const diff = turnDiff({
      diff: `${API_DIFF}\n${WEB_DIFF}`,
      repositories: [
        repo("api", "/work/api", ".", API_DIFF),
        repo("web", "/work/web", "packages/web", WEB_DIFF),
      ],
    });
    const selected = checkpointRepositoryDiffView(diff, "/work/web", "workspace");
    expect(selected.selectedKey).toBe("/work/web");
    expect(selected.selectedSection?.name).toBe("web");
    expect(selected.shownSections.map((section) => section.name)).toEqual(["web"]);
    expect(selected.patch).toBe(WEB_DIFF);
    expect(selected.selectorVisible).toBe(true);
    expect(checkpointRepositoryTriggerLabel(selected)).toBe("web");
    expect(checkpointRepositoryItems(selected)).toEqual([
      { value: ALL_REPOSITORIES_KEY, title: "All repositories" },
      { value: "/work/api", title: "api" },
      { value: "/work/web", title: "web (packages/web)" },
    ]);
    expect(
      repositorySectionOptionTitle(checkpointRepositorySections(diff, "workspace")[0]!),
    ).toBe("api");

    const all = checkpointRepositoryDiffView(diff, null, "workspace");
    expect(all.selectedKey).toBeNull();
    expect(all.selectedSection).toBeNull();
    expect(all.patch).toBe(`${API_DIFF}\n${WEB_DIFF}`);
    expect(checkpointRepositoryTriggerLabel(all)).toBe("All repositories");

    const stale = checkpointRepositoryDiffView(diff, "/work/missing", "workspace");
    expect(stale.selectedKey).toBeNull();
    expect(stale.shownSections).toHaveLength(2);
    expect(stale.patch).toBe(all.patch);

    expect(reconcileCheckpointRepositoryKey(diff, "/work/web", "workspace")).toBe(
      "/work/web",
    );
    expect(reconcileCheckpointRepositoryKey(diff, "/work/missing", "workspace")).toBeNull();
    expect(reconcileCheckpointRepositoryKey(diff, null, "workspace")).toBeNull();
  });

  test("detects truncation from the response flag and the server marker", () => {
    expect(hasCheckpointTruncatedMarker("\n\n[truncated]")).toBe(true);
    expect(hasCheckpointTruncatedMarker("diff\n[truncated]")).toBe(true);
    expect(hasCheckpointTruncatedMarker("diff\n\n[truncated]\n")).toBe(true);
    expect(hasCheckpointTruncatedMarker("[truncated] at the start")).toBe(false);

    const marked = turnDiff({
      diff: `${API_DIFF}\n\n[truncated]`,
      repositories: [
        repo("api", "/work/api", ".", `${API_DIFF}\n\n[truncated]`),
        repo("web", "/work/web", "web", WEB_DIFF),
      ],
    });
    const markedView = checkpointRepositoryDiffView(marked, "/work/api", "workspace");
    expect(markedView.truncated).toBe(true);
    expect(markedView.truncatedSectionNames).toEqual(["api"]);
    expect(checkpointRepositoryTruncationMessage(markedView)).toContain("truncated");

    // The response flag can mark truncation even when no marker appears in a selected patch.
    const flagged = checkpointRepositoryDiffView(
      turnDiff({
        truncated: true,
        diff: WEB_DIFF,
        repositories: [repo("web", "/work/web", "web", WEB_DIFF)],
      }),
      "/work/web",
      "workspace",
    );
    expect(flagged.truncated).toBe(true);
    expect(checkpointRepositoryTruncationMessage(flagged)).toContain("incomplete");

    const clean = checkpointRepositoryDiffView(
      turnDiff({ diff: WEB_DIFF, repositories: [repo("web", "/work/web", "web", WEB_DIFF)] }),
      null,
      "workspace",
    );
    expect(clean.truncated).toBe(false);
    expect(checkpointRepositoryTruncationMessage(clean)).toBeNull();
  });

  test("derives the fallback folder name from the workspace root", () => {
    expect(checkpointRootFolderName("/tmp/project")).toBe("project");
    expect(checkpointRootFolderName("/tmp/project/")).toBe("project");
    expect(checkpointRootFolderName("C:\\work\\repo")).toBe("repo");
    expect(checkpointRootFolderName(null)).toBe("Project folder");
    expect(checkpointRootFolderName("/")).toBe("Project folder");
  });
});
