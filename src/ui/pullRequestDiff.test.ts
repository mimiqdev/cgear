import { expect, test } from "nsh/test";

import type { PullRequestDiffFile } from "../contracts";
import {
  buildCombinedPatchLineMap,
  buildCombinedPullRequestPatch,
  buildPrDiffTree,
  filterDiffFiles,
  formatDiffFileStatus,
  isTestChangedFile,
  parseUnifiedPatch,
} from "./pullRequestDiff";

test("parseUnifiedPatch parses hunk headers and tracks context, add, and del line numbers", () => {
  const patch = [
    "@@ -10,4 +12,5 @@ export function greet(name: string) {",
    " const prefix = 'hi';",
    "-return prefix;",
    "+const suffix = '!';",
    "+return prefix + name + suffix;",
    " }",
    " // end",
  ].join("\n");

  const hunks = parseUnifiedPatch(patch);
  expect(hunks).toHaveLength(1);
  expect(hunks[0]).toEqual({
    header: "@@ -10,4 +12,5 @@ export function greet(name: string) {",
    oldStart: 10,
    oldCount: 4,
    newStart: 12,
    newCount: 5,
    lines: [
      { kind: "context", oldLine: 10, newLine: 12, text: "const prefix = 'hi';" },
      { kind: "del", oldLine: 11, newLine: null, text: "return prefix;" },
      { kind: "add", oldLine: null, newLine: 13, text: "const suffix = '!';" },
      { kind: "add", oldLine: null, newLine: 14, text: "return prefix + name + suffix;" },
      { kind: "context", oldLine: 12, newLine: 15, text: "}" },
      { kind: "context", oldLine: 13, newLine: 16, text: "// end" },
    ],
  });
});

test("parseUnifiedPatch handles omitted counts, zero counts, and multiple hunks", () => {
  const patch = [
    "@@ -0,0 +1,2 @@",
    "+line 1",
    "+line 2",
    "@@ -5 +7 @@",
    "-old single",
    "+new single",
  ].join("\n");

  const hunks = parseUnifiedPatch(patch);
  expect(hunks).toHaveLength(2);
  expect(hunks[0]).toEqual({
    header: "@@ -0,0 +1,2 @@",
    oldStart: 0,
    oldCount: 0,
    newStart: 1,
    newCount: 2,
    lines: [
      { kind: "add", oldLine: null, newLine: 1, text: "line 1" },
      { kind: "add", oldLine: null, newLine: 2, text: "line 2" },
    ],
  });
  expect(hunks[1]).toEqual({
    header: "@@ -5 +7 @@",
    oldStart: 5,
    oldCount: 1,
    newStart: 7,
    newCount: 1,
    lines: [
      { kind: "del", oldLine: 5, newLine: null, text: "old single" },
      { kind: "add", oldLine: null, newLine: 7, text: "new single" },
    ],
  });
});

test("parseUnifiedPatch preserves no-newline meta lines without advancing line numbers", () => {
  const patch = [
    "@@ -1,2 +1,2 @@",
    " first",
    "-second",
    "\\ No newline at end of file",
    "+second updated",
    "\\ No newline at end of file",
  ].join("\n");

  const hunks = parseUnifiedPatch(patch);
  expect(hunks).toHaveLength(1);
  expect(hunks[0]!.lines).toEqual([
    { kind: "context", oldLine: 1, newLine: 1, text: "first" },
    { kind: "del", oldLine: 2, newLine: null, text: "second" },
    { kind: "meta", oldLine: null, newLine: null, text: "\\ No newline at end of file" },
    { kind: "add", oldLine: null, newLine: 2, text: "second updated" },
    { kind: "meta", oldLine: null, newLine: null, text: "\\ No newline at end of file" },
  ]);
});

test("parseUnifiedPatch normalizes CRLF, ignores preamble lines, and handles empty or malformed input", () => {
  expect(parseUnifiedPatch("")).toEqual([]);
  expect(parseUnifiedPatch("   \n\t\n")).toEqual([]);
  expect(parseUnifiedPatch("not a unified diff at all")).toEqual([]);
  expect(parseUnifiedPatch("@@ invalid header @@\n+should ignore")).toEqual([]);

  const withPreamble = [
    "diff --git a/a.ts b/a.ts",
    "index 111..222 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,3 +1,3 @@",
    " a",
    "",
    "-c",
    "+d",
    "",
  ].join("\r\n");

  const hunks = parseUnifiedPatch(withPreamble);
  expect(hunks).toHaveLength(1);
  expect(hunks[0]!.lines).toEqual([
    { kind: "context", oldLine: 1, newLine: 1, text: "a" },
    { kind: "context", oldLine: 2, newLine: 2, text: "" },
    { kind: "del", oldLine: 3, newLine: null, text: "c" },
    { kind: "add", oldLine: null, newLine: 3, text: "d" },
  ]);

  const truncated = [
    "@@ -1,2 +1,2 @@",
    " ok",
    "@@ bad @@",
    "+ignored",
  ].join("\n");
  expect(parseUnifiedPatch(truncated)).toEqual([
    {
      header: "@@ -1,2 +1,2 @@",
      oldStart: 1,
      oldCount: 2,
      newStart: 1,
      newCount: 2,
      lines: [{ kind: "context", oldLine: 1, newLine: 1, text: "ok" }],
    },
  ]);
});

test("filterDiffFiles matches path and previousPath case-insensitively", () => {
  const files: PullRequestDiffFile[] = [
    { path: "src/ui/PullRequestPanel.tsx", status: "modified", additions: 10, deletions: 4 },
    {
      path: "src/ui/NewName.tsx",
      previousPath: "src/ui/OldLegacyName.tsx",
      status: "renamed",
      additions: 2,
      deletions: 1,
    },
    { path: "README.md", status: "modified", additions: 1, deletions: 1 },
  ];

  expect(filterDiffFiles(files, "")).toEqual(files);
  expect(filterDiffFiles(files, "   ")).toEqual(files);
  expect(filterDiffFiles(files, "pullrequest")).toEqual([files[0]]);
  expect(filterDiffFiles(files, "oldlegacy")).toEqual([files[1]]);
  expect(filterDiffFiles(files, "NEWNAME")).toEqual([files[1]]);
  expect(filterDiffFiles(files, "nonexistent")).toEqual([]);
});

test("formatDiffFileStatus returns badge, tone, and label for every status", () => {
  expect(formatDiffFileStatus("added")).toEqual({ badge: "A", tone: "success", label: "Added" });
  expect(formatDiffFileStatus("modified")).toEqual({
    badge: "M",
    tone: "info",
    label: "Modified",
  });
  expect(formatDiffFileStatus("removed")).toEqual({
    badge: "D",
    tone: "danger",
    label: "Deleted",
  });
  expect(formatDiffFileStatus("renamed")).toEqual({
    badge: "R",
    tone: "warning",
    label: "Renamed",
  });
  expect(formatDiffFileStatus("copied")).toEqual({ badge: "C", tone: "accent", label: "Copied" });
  expect(formatDiffFileStatus("changed")).toEqual({
    badge: "M",
    tone: "neutral",
    label: "Changed",
  });
});

test("buildCombinedPullRequestPatch combines multi-file hunks, renames, and omitted files into one unified patch", () => {
  expect(buildCombinedPullRequestPatch([])).toBe("");

  const combined = buildCombinedPullRequestPatch([
    {
      path: "src/app.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;",
    },
    {
      path: "src/new.ts",
      previousPath: "src/old.ts",
      status: "renamed",
      additions: 1,
      deletions: 0,
      patch:
        "diff --git a/src/old.ts b/src/new.ts\n--- a/src/old.ts\n+++ b/src/new.ts\n@@ -1,1 +1,2 @@\n export const x = 1;\n+export const y = 2;\n",
    },
    {
      path: "assets/logo.png",
      status: "added",
      additions: 0,
      deletions: 0,
      patchOmitted: true,
    },
  ]);

  expect(combined).toContain(
    "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@",
  );
  expect(combined).toContain(
    "rename from src/old.ts\nrename to src/new.ts\n--- a/src/old.ts\n+++ b/src/new.ts\n@@ -1,1 +1,2 @@",
  );
  expect(combined).toContain(
    "diff --git a/assets/logo.png b/assets/logo.png\nnew file mode 100644\nBinary files /dev/null and b/assets/logo.png differ",
  );
  expect(combined.endsWith("\n")).toBe(true);

  const repaired = buildCombinedPullRequestPatch([
    {
      path: "src/truncated.rs",
      status: "modified",
      additions: 2,
      deletions: 1,
      patch: "@@ -1,9 +1,12 @@ fn main()\n fn main() {\n-  old();\n+  new1();\n+  new2();\n }",
    },
  ]);
  expect(repaired).toContain("@@ -1,3 +1,4 @@ fn main()\n fn main() {");
});

test("buildPrDiffTree flattens single-child directory chains and sorts directories before files", () => {
  const tree = buildPrDiffTree([
    { path: "README.md", status: "modified", additions: 1, deletions: 0 },
    { path: "src/ui/PullRequestPanel.tsx", status: "modified", additions: 20, deletions: 5 },
    { path: "src/ui/PullRequestCodeTab.tsx", status: "added", additions: 80, deletions: 0 },
    { path: "crates/cgear-server/src/main.rs", status: "modified", additions: 3, deletions: 1 },
  ]);

  expect(tree.dirIds).toEqual(["dir:crates/cgear-server/src", "dir:src/ui"]);
  expect(tree.items.map((node) => `${node.kind}:${node.label}`)).toEqual([
    "dir:crates/cgear-server/src",
    "dir:src/ui",
    "file:README.md",
  ]);
  expect(tree.items[1]!.children?.map((node) => node.label)).toEqual([
    "PullRequestCodeTab.tsx",
    "PullRequestPanel.tsx",
  ]);
});

test("isTestChangedFile matches T3 test and mock path conventions", () => {
  expect(isTestChangedFile("src/ui/pullRequestDiff.test.ts")).toBe(true);
  expect(isTestChangedFile("crates/cgear-server/tests/forge_pull_requests.rs")).toBe(true);
  expect(isTestChangedFile("src/__mocks__/client.ts")).toBe(true);
  expect(isTestChangedFile("src/ui/PullRequestPanel.tsx")).toBe(false);
  expect(isTestChangedFile("src/ui/Mockup.ts")).toBe(false);
});

test("buildCombinedPatchLineMap tracks cumulative 0-based side indices across multi-file patches", () => {
  const map = buildCombinedPatchLineMap([
    {
      path: "src/a.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      patch: "@@ -10,2 +10,2 @@\n keep\n-old\n+new",
    },
    {
      path: "src/b.ts",
      status: "added",
      additions: 2,
      deletions: 0,
      patch: "@@ -0,0 +1,2 @@\n+first\n+second",
    },
  ]);

  expect(map.get("src/a.ts:left:10")).toBe(0);
  expect(map.get("src/a.ts:left:11")).toBe(1);
  expect(map.get("src/a.ts:right:10")).toBe(0);
  expect(map.get("src/a.ts:right:11")).toBe(1);
  expect(map.get("src/b.ts:right:1")).toBe(2);
  expect(map.get("src/b.ts:right:2")).toBe(3);
});
