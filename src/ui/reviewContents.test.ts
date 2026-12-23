import { expect, test } from "nsh/test";
import { expandReviewPatch } from "./reviewContents";
import { parseReviewPatchSections } from "./reviewDiff";

const header = "diff --git a/file b/file\n--- a/file\n+++ b/file\n";
const patch = header + "@@ -2 +2 @@\n-old\n+new\n@@ -4,0 +5 @@\n+extra\n";
const contents = { oldContents: "top\nold\na\nb\ntail\n", newContents: "top\nnew\na\nb\nextra\ntail\n" };

test("expands leading, interior and trailing context without changing adjacent files", () => {
  const next = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n";
  const expanded = expandReviewPatch(patch + next, contents, false);
  expect(expanded).toBe(header + "@@ -1,5 +1,6 @@\n top\n-old\n+new\n a\n b\n+extra\n tail\n" + next);
  const lines = parseReviewPatchSections([{ patch: expanded }]);
  expect(lines.some(line => line.annotatable && line.lineNumber === 6 && line.filePath === "file")).toBe(true);
});

test("refuses mismatched hunks, gaps, malformed counts and partial bodies", () => {
  for (const text of ["new", "top", "tail"]) {
    expect(() => expandReviewPatch(patch, { ...contents,
      newContents: contents.newContents.replace(text, "changed"),
    }, false)).toThrow();
  }
  expect(() => expandReviewPatch(patch.replace("-2 ", "-2,2 "), contents, false)).toThrow();
  expect(() => expandReviewPatch(patch.slice(0, -7), contents, false)).toThrow();
});

test("respects whitespace mode, CRLF and no-newline markers", () => {
  const input = { oldContents: "a b\r\nold", newContents: "ab\nnew" };
  const body = header + "@@ -2 +2 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n";
  expect(() => expandReviewPatch(body, input, false)).toThrow();
  expect(expandReviewPatch(body, input, true)).toBe(body.replace("@@ -2 +2 @@", "@@ -1,2 +1,2 @@\n ab"));
});

import { reviewWorkspacePaths } from "./reviewDiff";

test("workspace expansion resolves literal paths, quoted renames and refuses absent sides", () => {
  const body = "@@ -1 +1 @@\n-a\n+b\n";
  expect(reviewWorkspacePaths("--- a/file name\t\n+++ b/file name\t\n" + body))
    .toEqual({ oldPath: "file name", newPath: "file name" });
  expect(reviewWorkspacePaths('--- "a/a\\tb"\n+++ "b/new\\tpath"\n' + body))
    .toEqual({ oldPath: "a\tb", newPath: "new\tpath" });
  expect(reviewWorkspacePaths("--- /dev/null\n+++ b/file\n" + body)).toBeNull();
  expect(reviewWorkspacePaths("--- a/file\n+++ /dev/null\n" + body)).toBeNull();
  expect(reviewWorkspacePaths(patch + patch)).toBeNull();
});
