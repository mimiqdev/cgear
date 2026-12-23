import { describe, expect, test } from "nsh/test";

import {
  adjacentReviewLine,
  createReviewAnnotation,
  formatReviewMessage,
  normalizeReviewSourcePath,
  parseReviewPatchSections,
  resolveReviewAnnotations,
  reviewAnnotationKey,
  reviewLocationLabel,
  reviewSourceJumpForResolved,
  reviewSourceJumpForTarget,
  reviewSourceJumpReasonMessage,
  reviewSourceSnapshotsFromResolved,
  reviewSourceSnapshotsFromTarget,
  selectReviewLineRange,
  unquoteGitPath,
  verifyReviewSourceContent,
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
    expect(deleted.every((line) => line.fileDeleted)).toBe(true);
    expect(renamedAdd.fileDeleted).toBe(false);
    expect(annotatable.find((line) => line.filePath === "src/alpha.ts")!.fileDeleted).toBe(false);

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
    expect(moved.resolvedLines.map((line) => line.annotationKey)).toEqual([
      moved.anchorKey,
    ]);
    expect(moved.resolvedLines[0]).toMatchObject({
      filePath: "src/a.ts",
      side: "new",
      lineNumber: 3,
      lineText: "new line",
    });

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
    expect(ambiguous.resolvedLines).toEqual([]);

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

describe("reviewDiff range annotations and quotes", () => {
  const rangePatch = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,7 +1,7 @@
 keep one
-old one
-old two
+new one
+new two
 keep two
-old three
-old four
+new three
+new four
 keep three
`;

  test("selects contiguous same-file same-side ranges and includes shared context on the old side", () => {
    const lines = parseReviewPatchSections([{ patch: rangePatch }]);
    const find = (text: string, kind: "add" | "del" | "context") =>
      lines.find((line) => line.kind === kind && line.lineText === text)!;

    const newRange = selectReviewLineRange(
      lines,
      find("new one", "add"),
      find("new two", "add"),
    )!;
    expect(newRange.map((line) => [line.kind, line.lineNumber, line.lineText])).toEqual([
      ["add", 2, "new one"],
      ["add", 3, "new two"],
    ]);
    const annotation = createReviewAnnotation({
      id: "range-new",
      context: context(),
      line: newRange[newRange.length - 1]!,
      selection: newRange,
      comment: "  Check both lines.  ",
    })!;
    expect(annotation).toMatchObject({
      filePath: "src/a.ts",
      side: "new",
      startLineNumber: 2,
      lineNumber: 3,
      lineKind: "add",
      lineText: "new two",
      rangeLabel: "+2 to +3",
      comment: "Check both lines.",
    });
    expect(annotation.lines.map((line) => [line.kind, line.lineNumber, line.lineText])).toEqual([
      ["add", 2, "new one"],
      ["add", 3, "new two"],
    ]);

    const oldRange = selectReviewLineRange(
      lines,
      find("old one", "del"),
      find("old four", "del"),
    )!;
    expect(oldRange.map((line) => [line.kind, line.lineNumber, line.lineText])).toEqual([
      ["del", 2, "old one"],
      ["del", 3, "old two"],
      ["context", 4, "keep two"],
      ["del", 5, "old three"],
      ["del", 6, "old four"],
    ]);
    const oldAnnotation = createReviewAnnotation({
      id: "range-old",
      context: context(),
      line: oldRange[oldRange.length - 1]!,
      selection: oldRange,
      comment: "Old side block",
    })!;
    expect(oldAnnotation).toMatchObject({
      side: "old",
      startLineNumber: 2,
      lineNumber: 6,
      rangeLabel: "2 to 6",
    });
    expect(oldAnnotation.lines[2]).toMatchObject({
      kind: "context",
      lineNumber: 4,
      oldLineNumber: 4,
      newLineNumber: 4,
    });
    const oldResolved = resolveReviewAnnotations([oldAnnotation], lines)[0]!;
    expect(oldResolved).toMatchObject({
      status: "exact",
      startLineNumber: 2,
      lineNumber: 6,
      rangeLabel: "2 to 6",
      statusLabel: null,
    });
    expect(oldResolved.anchorKeys).toHaveLength(5);

    expect(
      selectReviewLineRange(lines, find("new one", "add"), find("old one", "del")),
    ).toBeNull();

    const secondFile = parseReviewPatchSections([
      {
        patch: `${rangePatch}diff --git a/src/b.ts b/src/b.ts
--- a/src/b.ts
+++ b/src/b.ts
@@ -0,0 +1,2 @@
+b one
+b two
`,
      },
    ]);
    const bOne = secondFile.find((line) => line.lineText === "b one")!;
    expect(
      selectReviewLineRange(
        secondFile,
        secondFile.find((line) => line.lineText === "new one")!,
        bOne,
      ),
    ).toBeNull();
  });

  test("creates quote annotations only when explicitly allowed and keeps line ranges attached to their comments", () => {
    const lines = parseReviewPatchSections([{ patch: rangePatch }]);
    const newOne = lines.find((line) => line.kind === "add" && line.lineText === "new one")!;
    const newTwo = lines.find((line) => line.kind === "add" && line.lineText === "new two")!;
    const selection = selectReviewLineRange(lines, newOne, newTwo)!;
    expect(
      createReviewAnnotation({
        id: "blank",
        context: context(),
        line: newTwo,
        selection,
        comment: "   ",
      }),
    ).toBeNull();
    const quote = createReviewAnnotation({
      id: "quote",
      context: context(),
      line: newTwo,
      selection,
      comment: "   ",
      allowEmptyComment: true,
    })!;
    expect(quote.comment).toBe("");
    expect(quote.rangeLabel).toBe("+2 to +3");
    expect(formatReviewMessage(resolveReviewAnnotations([quote], lines))).toContain(
      "### `src/a.ts:2-3` · +2 to +3 · new side",
    );
  });

  test("relocates a same-side range on refresh, updating labels and highlighting all resolved lines", () => {
    const before = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@
 const a = 1;
-old value
+first added
+second added
 const tail = 3;
`;
    const originalLines = parseReviewPatchSections([{ patch: before }]);
    const first = originalLines.find((line) => line.lineText === "first added")!;
    const second = originalLines.find((line) => line.lineText === "second added")!;
    const annotation = createReviewAnnotation({
      id: "range-move",
      context: context(),
      line: second,
      selection: selectReviewLineRange(originalLines, first, second)!,
      comment: "Keep these together.",
    })!;
    expect(resolveReviewAnnotations([annotation], originalLines)[0]).toMatchObject({
      status: "exact",
      startLineNumber: 2,
      lineNumber: 3,
      rangeLabel: "+2 to +3",
      statusLabel: null,
    });

    const moved = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,5 @@
 const a = 1;
+inserted above
+first added
+second added
 const tail = 3;
`;
    const movedLines = parseReviewPatchSections([{ patch: moved }]);
    const resolved = resolveReviewAnnotations([annotation], movedLines)[0]!;
    expect(resolved).toMatchObject({
      status: "moved",
      startLineNumber: 3,
      lineNumber: 4,
      rangeLabel: "+3 to +4",
      statusLabel: "Moved to L3-L4",
    });
    expect(resolved.anchorKeys).toHaveLength(2);
    expect(resolved.lines.map((line) => line.lineNumber)).toEqual([3, 4]);
    expect(reviewLocationLabel({
      filePath: "src/a.ts",
      lineNumber: resolved.startLineNumber,
      endLineNumber: resolved.lineNumber,
    })).toBe("src/a.ts:3-4");
    const message = formatReviewMessage([resolved]);
    expect(message).toContain("### `src/a.ts:3-4` · +3 to +4 · new side");
    expect(message).toContain("```diff\n+first added\n+second added\n```");
    expect(message).toContain("Keep these together.");
    expect(message).not.toContain("Lines not found");

    const duplicate = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,8 @@
 const a = 1;
+inserted top
+first added
+second added
 sep
+first added
+second added
 const tail = 3;
`;
    const ambiguous = resolveReviewAnnotations(
      [annotation],
      parseReviewPatchSections([{ patch: duplicate }]),
    )[0]!;
    expect(ambiguous).toMatchObject({
      status: "unresolved",
      startLineNumber: 2,
      lineNumber: 3,
      statusLabel: "Lines not found in current diff",
    });
    expect(ambiguous.anchorKeys).toEqual([]);
    expect(ambiguous.line).toBeNull();

    const missing = resolveReviewAnnotations(
      [annotation],
      parseReviewPatchSections([{ patch: rangePatch }]),
    )[0]!;
    expect(missing.status).toBe("unresolved");
    expect(missing.statusLabel).toBe("Lines not found in current diff");
    expect(formatReviewMessage([missing])).toContain("Lines not found in current diff");
  });

  test("keeps same-path range relocation isolated by repository", () => {
    const patch = (label: string) => `diff --git a/src/shared.ts b/src/shared.ts
--- a/src/shared.ts
+++ b/src/shared.ts
@@ -0,0 +1,2 @@
+${label} one
+${label} two
`;
    const lines = parseReviewPatchSections([
      {
        patch: patch("root"),
        repositoryKey: "/work/root",
        repositoryName: "root",
      },
      {
        patch: patch("web"),
        repositoryKey: "/work/web",
        repositoryName: "web",
        repositoryRelativePath: "packages/web",
      },
    ]);
    const rootLines = lines.filter((line) => line.repositoryKey === "/work/root");
    const anchor = rootLines[rootLines.length - 1]!;
    const annotation = createReviewAnnotation({
      id: "root-range",
      context: context({
        scope: "checkpoint",
        repositoryKey: "/work/root",
        repositoryName: "root",
      }),
      line: anchor,
      selection: selectReviewLineRange(rootLines, rootLines[0]!, anchor)!,
      comment: "Root range",
    })!;
    expect(resolveReviewAnnotations([annotation], lines)[0]!.status).toBe("exact");
    const webOnly = resolveReviewAnnotations(
      [annotation],
      lines.filter((line) => line.repositoryKey === "/work/web"),
    )[0]!;
    expect(webOnly.status).toBe("unresolved");
  });

  test("steps keyboard focus and range endpoints only within one file, repository and side", () => {
    const keyboardPatch = `diff --git a/src/keyboard.ts b/src/keyboard.ts
--- a/src/keyboard.ts
+++ b/src/keyboard.ts
@@ -1,6 +1,5 @@
 context one
-old alpha
-old beta
+new alpha
 context two
-old gamma
+new beta
 context three
diff --git a/src/other.ts b/src/other.ts
--- a/src/other.ts
+++ b/src/other.ts
@@ -1,1 +1,2 @@
 base
+other added
`;
    const lines = parseReviewPatchSections([{ patch: keyboardPatch }]);
    const find = (text: string) =>
      lines.find((line) => line.lineText === text)!;

    const newAlpha = find("new alpha");
    expect(adjacentReviewLine(lines, newAlpha, 1)?.lineText).toBe("context two");
    expect(
      adjacentReviewLine(lines, find("context two"), 1)?.lineText,
    ).toBe("new beta");
    expect(
      adjacentReviewLine(lines, find("new beta"), 1)?.lineText,
    ).toBe("context three");
    // The next row is another file, so keyboard navigation stops instead of crossing.
    expect(adjacentReviewLine(lines, find("context three"), 1)).toBeNull();
    expect(adjacentReviewLine(lines, newAlpha, -1)?.lineText).toBe(
      "context one",
    );
    expect(adjacentReviewLine(lines, find("context one"), -1)).toBeNull();

    const oldAlpha = find("old alpha");
    expect(adjacentReviewLine(lines, oldAlpha, 1)?.lineText).toBe("old beta");
    // Shared context rows belong to the new side, so the old-side endpoint skips them.
    expect(adjacentReviewLine(lines, find("old beta"), 1)?.lineText).toBe(
      "old gamma",
    );
    expect(adjacentReviewLine(lines, find("old gamma"), 1)).toBeNull();
    // A new-side row never steps onto deleted lines on the old side.
    expect(adjacentReviewLine(lines, find("new alpha"), -1)?.lineText).toBe(
      "context one",
    );
    expect(adjacentReviewLine(lines, find("new beta"), -1)?.lineText).toBe(
      "context two",
    );

    // The old-side range still spans shared context rows between its endpoints.
    const oldRange = selectReviewLineRange(
      lines,
      oldAlpha,
      find("old gamma"),
    )!;
    expect(oldRange.map((line) => [line.kind, line.lineText])).toEqual([
      ["del", "old alpha"],
      ["del", "old beta"],
      ["context", "context two"],
      ["del", "old gamma"],
    ]);
  });

  test("keeps same-path keyboard ranges isolated across repositories", () => {
    const lines = parseReviewPatchSections([
      {
        patch:
          "diff --git a/src/shared.ts b/src/shared.ts\n--- a/src/shared.ts\n+++ b/src/shared.ts\n@@ -0,0 +1,2 @@\n+root one\n+root two\n",
        repositoryKey: "/work/root",
        repositoryName: "root",
      },
      {
        patch:
          "diff --git a/src/shared.ts b/src/shared.ts\n--- a/src/shared.ts\n+++ b/src/shared.ts\n@@ -0,0 +1,2 @@\n+web one\n+web two\n",
        repositoryKey: "/work/web",
        repositoryName: "web",
        repositoryRelativePath: "packages/web",
      },
    ]);
    const rootTwo = lines.find((line) => line.lineText === "root two")!;
    const webOne = lines.find((line) => line.lineText === "web one")!;
    expect(adjacentReviewLine(lines, rootTwo, 1)).toBeNull();
    expect(adjacentReviewLine(lines, webOne, -1)).toBeNull();
  });
});

describe("review source jumps", () => {
  const workPatch = `diff --git a/src/work.ts b/src/work.ts
--- a/src/work.ts
+++ b/src/work.ts
@@ -1,3 +1,4 @@
 const first = 1;
-const old = 2;
+const changed = 2;
 const third = 3;
+const fourth = 4;
`;
  const workContext = context({
    key: "ctx-work",
    label: "Working Tree",
    scope: "working",
    targetRef: null,
    baseRef: null,
  });

  test("plans current-worktree new-side annotations and composer targets with normalized paths", () => {
    const lines = parseReviewPatchSections([{ patch: workPatch }]);
    const changed = lines.find((line) => line.lineText === "const changed = 2;")!;
    const annotation = annotate(changed, "Looks good", workContext);
    const resolved = resolveReviewAnnotations([annotation], lines)[0]!;
    expect(reviewSourceJumpForResolved("working", resolved)).toEqual({
      target: { path: "src/work.ts", startLine: 2, endLine: 2 },
      reason: null,
    });
    expect(
      reviewSourceJumpForTarget("working", { line: changed, lines: [changed] }),
    ).toEqual({
      target: { path: "src/work.ts", startLine: 2, endLine: 2 },
      reason: null,
    });

    const third = lines.find((line) => line.lineText === "const third = 3;")!;
    const fourth = lines.find((line) => line.lineText === "const fourth = 4;")!;
    const rangeSelection = selectReviewLineRange(lines, changed, fourth)!;
    const rangeAnnotation = createReviewAnnotation({
      id: "range-work",
      context: workContext,
      line: fourth,
      selection: rangeSelection,
      comment: "Range",
    })!;
    const rangeResolved = resolveReviewAnnotations([rangeAnnotation], lines)[0]!;
    expect(reviewSourceJumpForResolved("working", rangeResolved).target).toEqual({
      path: "src/work.ts",
      startLine: 2,
      endLine: 4,
    });
    expect(
      reviewSourceJumpForTarget("unstaged", { line: third, lines: [changed, third, fourth] }).target,
    ).toEqual({ path: "src/work.ts", startLine: 2, endLine: 4 });
    expect(
      reviewSourceJumpForTarget("staged", { line: changed, lines: [changed] }).target,
    ).toEqual({ path: "src/work.ts", startLine: 2, endLine: 2 });

    expect(normalizeReviewSourcePath("./src/work.ts")).toBe("src/work.ts");
    expect(normalizeReviewSourcePath("src//nested/./file.ts")).toBe("src/nested/file.ts");
  });

  test("refuses historical, old-side, deleted, renamed, repository and unsafe-path targets", () => {
    const lines = parseReviewPatchSections([{ patch: workPatch }]);
    const changed = lines.find((line) => line.lineText === "const changed = 2;")!;
    const oldLine = lines.find((line) => line.lineText === "const old = 2;")!;
    const annotation = annotate(changed, "Check", workContext);
    const resolved = resolveReviewAnnotations([annotation], lines)[0]!;
    for (const scope of ["commit", "branch_base", "checkpoint"] as const) {
      expect(reviewSourceJumpForResolved(scope, resolved)).toEqual({
        target: null,
        reason: "historical",
      });
    }
    expect(reviewSourceJumpForTarget("working", { line: oldLine, lines: [oldLine] })).toEqual({
      target: null,
      reason: "old-side",
    });

    const renamedLines = parseReviewPatchSections([
      {
        patch:
          "diff --git a/old.ts b/new.ts\nsimilarity index 80%\nrename from old.ts\nrename to new.ts\n--- a/old.ts\n+++ b/new.ts\n@@ -1 +1 @@\n-old\n+new\n",
      },
    ]);
    const renamedLine = renamedLines.find((line) => line.lineText === "new")!;
    expect(
      reviewSourceJumpForTarget("working", { line: renamedLine, lines: [renamedLine] }),
    ).toEqual({ target: null, reason: "renamed" });

    const deletedLines = parseReviewPatchSections([
      {
        patch:
          "diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n",
      },
    ]);
    const deletedLine = deletedLines.find((line) => line.annotatable)!;
    expect(
      reviewSourceJumpForTarget("working", { line: deletedLine, lines: [deletedLine] }),
    ).toEqual({ target: null, reason: "deleted" });

    const repoSpecific = parseReviewPatchSections([
      {
        patch: workPatch,
        repositoryKey: "/work/web",
        repositoryName: "web",
        repositoryRelativePath: "packages/web",
      },
    ]);
    const repoLine = repoSpecific.find((line) => line.lineText === "const changed = 2;")!;
    expect(
      reviewSourceJumpForTarget("working", { line: repoLine, lines: [repoLine] }),
    ).toEqual({ target: null, reason: "different-repository" });

    const unsafePaths = [
      "../secret.ts",
      "/etc/passwd",
      "C:\\repo\\a.ts",
      "a:1.ts",
      "src\\..\\escape.ts",
      "file:///tmp/a.ts",
      "a\u0000b.ts",
      ".",
    ];
    for (const path of unsafePaths) {
      expect(normalizeReviewSourcePath(path)).toBeNull();
      const unsafeLines = parseReviewPatchSections([
        { patch: "@@ -0,0 +1 @@\n+unsafe\n", fallbackPath: path },
      ]);
      const unsafeLine = unsafeLines.find((line) => line.annotatable);
      if (unsafeLine !== undefined) {
        expect(
          reviewSourceJumpForTarget("working", { line: unsafeLine, lines: [unsafeLine] }),
        ).toEqual({ target: null, reason: "unsafe-path" });
      }
    }

    const missing = resolveReviewAnnotations(
      [annotation],
      parseReviewPatchSections([
        {
          patch:
            "diff --git a/src/work.ts b/src/work.ts\n--- a/src/work.ts\n+++ b/src/work.ts\n@@ -1 +1 @@\n-other\n+other\n",
        },
      ]),
    )[0]!;
    expect(reviewSourceJumpForResolved("working", missing)).toEqual({
      target: null,
      reason: "unresolved",
    });

    const fourth = lines.find((line) => line.lineText === "const fourth = 4;")!;
    expect(
      reviewSourceJumpForTarget("working", { line: fourth, lines: [changed, fourth] }),
    ).toEqual({ target: null, reason: "invalid-line" });
    expect(reviewSourceJumpReasonMessage("historical")).toContain("not the current file");
  });

  test("verifies current file content and rejects drift for single lines and ranges", () => {
    const lines = parseReviewPatchSections([{ patch: workPatch }]);
    const changed = lines.find((line) => line.lineText === "const changed = 2;")!;
    const fourth = lines.find((line) => line.lineText === "const fourth = 4;")!;
    const selection = selectReviewLineRange(lines, changed, fourth)!;
    const annotation = createReviewAnnotation({
      id: "range",
      context: workContext,
      line: fourth,
      selection,
      comment: "Check",
    })!;
    const resolved = resolveReviewAnnotations([annotation], lines)[0]!;
    const target = reviewSourceJumpForResolved("working", resolved).target!;
    const snapshots = reviewSourceSnapshotsFromResolved(resolved);
    const content = [
      "const first = 1;",
      "const changed = 2;",
      "const third = 3;",
      "const fourth = 4;",
      "",
    ].join("\n");
    expect(verifyReviewSourceContent({ target, snapshots, file: { content } })).toBeNull();
    expect(
      verifyReviewSourceContent({
        target,
        snapshots,
        file: { content: content.replace(/\n/g, "\r\n") },
      }),
    ).toBeNull();
    expect(
      verifyReviewSourceContent({
        target,
        snapshots,
        file: { content: content.replace("const changed = 2;", "const changed = 9;") },
      }),
    ).toBe("drifted");
    expect(
      verifyReviewSourceContent({
        target,
        snapshots,
        file: { content: "inserted\n" + content },
      }),
    ).toBe("drifted");
    expect(
      verifyReviewSourceContent({
        target,
        snapshots,
        file: { content: "const first = 1;\n" },
      }),
    ).toBe("drifted");
    expect(
      verifyReviewSourceContent({ target, snapshots, file: { content, binary: true } }),
    ).toBe("drifted");
    expect(verifyReviewSourceContent({ target, snapshots, file: null })).toBe("drifted");
    expect(
      verifyReviewSourceContent({
        target: { path: "src/work.ts", startLine: 2, endLine: 2 },
        snapshots: reviewSourceSnapshotsFromTarget({ lines: [changed] }),
        file: { content, truncated: true },
      }),
    ).toBeNull();
    expect(
      verifyReviewSourceContent({
        target,
        snapshots: [],
        file: { content },
      }),
    ).toBe("invalid-line");
  });
});
