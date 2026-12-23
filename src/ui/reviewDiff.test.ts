import { describe, expect, test } from "nsh/test";

import {
  createReviewAnnotation,
  formatReviewMessage,
  parseReviewPatchSections,
  resolveReviewAnnotations,
  reviewAnnotationKey,
  reviewLocationLabel,
  unquoteGitPath,
  type ReviewAnnotationContext,
  type ReviewDiffLine,
} from "./reviewDiff";

function context(overrides: Partial<ReviewAnnotationContext> = {}): ReviewAnnotationContext {
  return {
    key: "ctx-1",
    label: "Commit aaaaaaa — First commit",
    environmentId: "env-1",
    threadId: "t-1",
    scope: "commit",
    targetRef: "a".repeat(40),
    baseRef: null,
    repositoryKey: null,
    repositoryName: null,
    repositoryRelativePath: null,
    ...overrides,
  };
}

function annotate(
  line: ReviewDiffLine,
  comment = "Please check this.",
  ctx = context(),
) {
  const annotation = createReviewAnnotation({
    id: `ann-${line.annotationKey ?? "none"}`,
    context: ctx,
    line,
    comment,
  });
  if (annotation === null) throw new Error("expected annotatable line");
  return annotation;
}

const MULTI_FILE_PATCH = `diff --git a/src/alpha.ts b/src/alpha.ts
--- a/src/alpha.ts
+++ b/src/alpha.ts
@@ -1,3 +1,4 @@
 const a = 1;
-const old = true;
+const added = 2;
+++ b/not-meta
 const tail = 3;
diff --git "a/dir with space/caf\\303\\251.txt" "b/dir with space/caf\\303\\251.txt"
--- "a/dir with space/caf\\303\\251.txt"
+++ "b/dir with space/caf\\303\\251.txt"
@@ -0,0 +1,2 @@
+first
+second
diff --git a/old name.txt b/new name.txt
similarity index 50%
rename from old name.txt
rename to new name.txt
--- a/old name.txt
+++ b/new name.txt
@@ -1 +1 @@
-old line
+new line
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-gone one
-gone two
`;

describe("reviewDiff parsing", () => {
  test("parses multi-file patches with real paths, sides, rename/deleted files, and quoted paths", () => {
    const lines = parseReviewPatchSections([{ patch: MULTI_FILE_PATCH }]);
    const annotatable = lines.filter((line) => line.annotatable);

    const oldLine = annotatable.find(
      (line) => line.filePath === "src/alpha.ts" && line.kind === "del",
    )!;
    expect(oldLine).toMatchObject({
      side: "old",
      lineNumber: 2,
      oldLineNumber: 2,
      newLineNumber: null,
      lineText: "const old = true;",
      repositoryKey: null,
    });
    expect(oldLine.annotationKey).toBe(
      reviewAnnotationKey({
        repositoryKey: null,
        filePath: "src/alpha.ts",
        side: "old",
        lineNumber: 2,
        lineKind: "del",
      }),
    );

    // A content line that starts like a file header stays inside the hunk.
    const plusContent = annotatable.find(
      (line) => line.filePath === "src/alpha.ts" && line.kind === "add" && line.lineNumber === 3,
    )!;
    expect(plusContent.lineText).toBe("++ b/not-meta");
    expect(plusContent.newLineNumber).toBe(3);

    const contextTail = annotatable.find(
      (line) => line.filePath === "src/alpha.ts" && line.kind === "context" && line.lineNumber === 4,
    )!;
    expect(contextTail.lineText).toBe("const tail = 3;");
    expect(contextTail.oldLineNumber).toBe(3);
    expect(contextTail.side).toBe("new");

    const unicode = annotatable.filter(
      (line) => line.filePath === "dir with space/café.txt",
    );
    expect(unicode.map((line) => [line.kind, line.lineNumber, line.lineText])).toEqual([
      ["add", 1, "first"],
      ["add", 2, "second"],
    ]);

    const renamedDelete = annotatable.find(
      (line) => line.filePath === "new name.txt" && line.kind === "del",
    )!;
    expect(renamedDelete.previousPath).toBe("old name.txt");
    const renamedAdd = annotatable.find(
      (line) => line.filePath === "new name.txt" && line.kind === "add",
    )!;
    expect(renamedAdd.previousPath).toBe("old name.txt");
    expect(renamedAdd.lineNumber).toBe(1);

    const deleted = annotatable.filter((line) => line.filePath === "gone.txt");
    expect(deleted.map((line) => [line.side, line.lineNumber, line.lineText])).toEqual([
      ["old", 1, "gone one"],
      ["old", 2, "gone two"],
    ]);

    expect(lines.some((line) => line.kind === "meta" && line.annotatable)).toBe(false);
    expect(lines.some((line) => line.kind === "hunk" && line.annotatable)).toBe(false);
  });

  test("uses the fallback path only for patches without file headers", () => {
    const fallback = parseReviewPatchSections([
      {
        patch: "@@ -0,0 +1,2 @@\n+first\n+second\n",
        fallbackPath: "src/a.ts",
      },
    ]).filter((line) => line.annotatable);
    expect(fallback.map((line) => [line.filePath, line.lineNumber, line.lineText])).toEqual([
      ["src/a.ts", 1, "first"],
      ["src/a.ts", 2, "second"],
    ]);

    const missingHeader = parseReviewPatchSections([
      { patch: "@@ -0,0 +1 @@\n+orphan\n" },
    ]);
    expect(missingHeader.some((line) => line.annotatable)).toBe(false);
    expect(missingHeader.every((line) => line.filePath === null)).toBe(true);
  });

  test("refuses lines without a safe hunk position or real path", () => {
    const lines = parseReviewPatchSections([
      {
        patch: [
          "diff --git a/src/a.ts b/src/a.ts",
          "--- a/src/a.ts",
          "+++ b/src/a.ts",
          "@@ -1,1 +1,1 @@",
          "-old",
          "+new",
          "+outside",
          "diff --git a/src/b.ts b/src/b.ts",
          "--- a/src/b.ts",
          "+++ b/src/b.ts",
          "@@ bad @@",
          "+bad hunk",
          "diff --git a/src/c.ts b/src/c.ts",
          "--- a/src/c.ts",
          "+++ b/src/c.ts",
          "@@@ -1 -1 +1 @@@",
          "++combined line",
          "+++ no hunk header",
          "",
          "[truncated]",
        ].join("\n"),
      },
      {
        patch: "@@ -1 +1 @@\n-old\n+new\n+extra",
        fallbackPath: "src/d.ts",
      },
    ]);
    const annotatable = lines.filter((line) => line.annotatable);
    expect(annotatable.map((line) => [line.filePath, line.lineNumber, line.lineText])).toEqual([
      ["src/a.ts", 1, "old"],
      ["src/a.ts", 1, "new"],
      ["src/d.ts", 1, "old"],
      ["src/d.ts", 1, "new"],
    ]);

    const outside = lines.find(
      (line) => line.filePath === "src/a.ts" && line.lineText === "outside",
    )!;
    expect(outside.annotatable).toBe(false);
    expect(outside.lineNumber).toBeNull();
    const badHunk = lines.find((line) => line.lineText === "bad hunk")!;
    expect(badHunk.annotatable).toBe(false);
    const truncated = lines.find((line) => line.text === "[truncated]")!;
    expect(truncated.kind).toBe("meta");
    expect(truncated.annotatable).toBe(false);

    const binary = parseReviewPatchSections([
      {
        patch:
          "diff --git a/img.png b/img.png\nBinary files a/img.png and b/img.png differ\n",
      },
    ]);
    expect(binary.some((line) => line.annotatable)).toBe(false);
  });

  test("unquotes C-style Git paths", () => {
    expect(unquoteGitPath('"a/caf\\303\\251.txt"')).toBe("a/café.txt");
    expect(unquoteGitPath('"a/tab\\tname.txt"')).toBe("a/tab\tname.txt");
    expect(unquoteGitPath('"a/quote\\"x.txt"')).toBe('a/quote"x.txt');
    expect(unquoteGitPath("a/plain name.txt")).toBe("a/plain name.txt");
  });
});

describe("reviewDiff annotations", () => {
  const patch = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,3 @@
 line one
-old line
+new line
 line tail
`;

  test("creates annotations with real path, anchor side and context", () => {
    const lines = parseReviewPatchSections([{ patch }]);
    const newLine = lines.find((line) => line.annotatable && line.kind === "add")!;
    const annotation = annotate(newLine, "  Needs a test.  ");
    expect(annotation).toMatchObject({
      filePath: "src/a.ts",
      repositoryKey: null,
      side: "new",
      lineNumber: 2,
      lineKind: "add",
      lineText: "new line",
      comment: "Needs a test.",
      contextKey: "ctx-1",
      contextLabel: "Commit aaaaaaa — First commit",
    });
    expect(annotation.contextBefore).toEqual([
      "context\u0000line one",
      "del\u0000old line",
    ]);
    expect(annotation.contextAfter).toEqual(["context\u0000line tail"]);

    const oldLine = lines.find((line) => line.annotatable && line.kind === "del")!;
    const oldAnnotation = annotate(oldLine);
    expect(oldAnnotation.side).toBe("old");
    expect(oldAnnotation.lineNumber).toBe(2);
    expect(oldAnnotation.lineKind).toBe("del");

    const meta = lines.find((line) => line.kind === "meta")!;
    expect(
      createReviewAnnotation({
        id: "meta",
        context: context(),
        line: meta,
        comment: "ignored",
      }),
    ).toBeNull();
  });

  test("relocates unique moved lines and refuses ambiguous or missing lines", () => {
    const original = parseReviewPatchSections([{ patch }]);
    const newLine = original.find((line) => line.annotatable && line.kind === "add")!;
    const annotation = annotate(newLine);

    expect(resolveReviewAnnotations([annotation], original)[0]).toMatchObject({
      status: "exact",
      lineNumber: 2,
      anchorKey: newLine.annotationKey,
      statusLabel: null,
    });

    const movedPatch = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,4 @@
 line one
+inserted first
+new line
 line tail
`;
    const movedLines = parseReviewPatchSections([{ patch: movedPatch }]);
    const moved = resolveReviewAnnotations([annotation], movedLines)[0]!;
    expect(moved.status).toBe("moved");
    expect(moved.lineNumber).toBe(3);
    expect(moved.statusLabel).toBe("Moved to L3");
    expect(moved.anchorKey).toBe(
      movedLines.find((line) => line.annotatable && line.lineText === "new line")!
        .annotationKey,
    );

    const ambiguousPatch = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,5 @@
 different
+inserted
+new line
+new line
 line tail
`;
    const ambiguous = resolveReviewAnnotations(
      [annotation],
      parseReviewPatchSections([{ patch: ambiguousPatch }]),
    )[0]!;
    expect(ambiguous.status).toBe("unresolved");
    expect(ambiguous.line).toBeNull();
    expect(ambiguous.anchorKey).toBeNull();
    expect(ambiguous.statusLabel).toBe("Line not found in current diff");
    expect(ambiguous.lineNumber).toBe(2);

    const changedPatch = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,2 @@
 line one
+unrelated change
 line tail
`;
    const missing = resolveReviewAnnotations(
      [annotation],
      parseReviewPatchSections([{ patch: changedPatch }]),
    )[0]!;
    expect(missing.status).toBe("unresolved");
  });

  test("keeps identical relative paths in separate repositories isolated", () => {
    const rootDiff = `diff --git a/src/shared.ts b/src/shared.ts
--- a/src/shared.ts
+++ b/src/shared.ts
@@ -0,0 +1 @@
+root change
`;
    const webDiff = `diff --git a/src/shared.ts b/src/shared.ts
--- a/src/shared.ts
+++ b/src/shared.ts
@@ -0,0 +1 @@
+web change
`;
    const lines = parseReviewPatchSections([
      {
        patch: rootDiff,
        repositoryKey: "/work/root",
        repositoryName: "root",
        repositoryRelativePath: "",
      },
      {
        patch: webDiff,
        repositoryKey: "/work/web",
        repositoryName: "web",
        repositoryRelativePath: "packages/web",
      },
    ]);
    const rootLine = lines.find((line) => line.annotatable && line.repositoryKey === "/work/root")!;
    const webLine = lines.find((line) => line.annotatable && line.repositoryKey === "/work/web")!;
    expect(rootLine.filePath).toBe("src/shared.ts");
    expect(webLine.filePath).toBe("src/shared.ts");
    expect(rootLine.annotationKey).not.toBe(webLine.annotationKey);

    const rootAnnotation = annotate(
      rootLine,
      "Root note",
      context({
        label: "Checkpoint · Full thread (turns 0 → 1)",
        scope: "checkpoint",
        targetRef: null,
        repositoryKey: "/work/root",
        repositoryName: "root",
      }),
    );
    const webAnnotation = annotate(
      webLine,
      "Web note",
      context({
        label: "Checkpoint · Full thread (turns 0 → 1)",
        scope: "checkpoint",
        targetRef: null,
        repositoryKey: "/work/web",
        repositoryName: "web",
        repositoryRelativePath: "packages/web",
      }),
    );
    const resolved = resolveReviewAnnotations([rootAnnotation, webAnnotation], lines);
    expect(resolved.map((entry) => [entry.status, entry.annotation.comment])).toEqual([
      ["exact", "Root note"],
      ["exact", "Web note"],
    ]);

    // A web-only view must not resolve the root annotation against web's same path.
    const webOnly = resolveReviewAnnotations(
      [rootAnnotation, webAnnotation],
      lines.filter((line) => line.repositoryKey === "/work/web"),
    );
    expect(webOnly[0]!.status).toBe("unresolved");
    expect(webOnly[1]!.status).toBe("exact");
  });

  test("formats a review message with context, repository paths and unresolved warnings", () => {
    const lines = parseReviewPatchSections([
      {
        patch: patch,
        repositoryKey: "/work/web",
        repositoryName: "web",
        repositoryRelativePath: "packages/web",
      },
    ]);
    const newLine = lines.find((line) => line.annotatable && line.kind === "add")!;
    const exact = annotate(newLine, "Use `const` here.", context({
      label: "Branch vs Base · main",
      scope: "branch_base",
      repositoryKey: "/work/web",
      repositoryName: "web",
      repositoryRelativePath: "packages/web",
    }));
    const resolved = resolveReviewAnnotations([exact], lines);
    const unresolved = resolveReviewAnnotations(
      [
        {
          ...exact,
          id: "gone",
          lineNumber: 9,
          lineText: "missing line",
          comment: "Old note",
        },
      ],
      lines,
    );
    expect(reviewLocationLabel({
      filePath: "src/a.ts",
      lineNumber: 2,
      repositoryName: "web",
      repositoryRelativePath: "packages/web",
    })).toBe("web (packages/web) · src/a.ts:2");

    const message = formatReviewMessage([...resolved, ...unresolved]);
    expect(message).toContain("## Review annotations");
    expect(message).toContain("Context: Branch vs Base · main");
    expect(message).toContain("### `web (packages/web) · src/a.ts:2` · added · new side");
    expect(message).toContain("```\nnew line\n```");
    expect(message).toContain("Use `const` here.");
    expect(message).toContain("Line not found in current diff");
    expect(message).toContain("Old note");
    expect(message).toContain("src/a.ts:9");
    expect(formatReviewMessage([])).toBe("## Review annotations");
  });
});
