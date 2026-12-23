import { describe, expect, test } from "nsh/test";

import {
  createReviewAnnotation,
  parseReviewPatchSections,
  type ReviewAnnotation,
  type ReviewAnnotationContext,
} from "./reviewDiff";
import {
  forgetReviewEnvironment,
  listReviewSessionAnnotations,
  loadReviewSessionDraft,
  removeReviewSessionAnnotations,
  removeReviewSessionDraft,
  resetReviewSessionStore,
  reviewDiffSourceKey,
  saveReviewSessionAnnotation,
  saveReviewSessionDraft,
  type ReviewSessionDraft,
} from "./reviewSession";

const PATCH = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -0,0 +1,2 @@
+first line
+second line
`;

function context(
  overrides: Partial<ReviewAnnotationContext> = {},
): ReviewAnnotationContext {
  return {
    key: "ctx-a",
    label: "Commit aaaaaaa — First",
    environmentId: "env-a",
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

function annotation(
  id: string,
  comment: string,
  ctx: ReviewAnnotationContext = context(),
  repositoryKey: string | null = null,
): ReviewAnnotation {
  const lines = parseReviewPatchSections([
    {
      patch: PATCH,
      repositoryKey,
      repositoryName: repositoryKey === null ? null : "repo",
      repositoryRelativePath: repositoryKey === null ? null : "packages/repo",
    },
  ]);
  const line = lines.find((entry) => entry.annotatable && entry.lineNumber === 1)!;
  const created = createReviewAnnotation({
    id,
    context: ctx,
    line,
    comment,
    allowEmptyComment: comment === "",
  });
  if (created === null) throw new Error("expected annotatable line");
  return created;
}

function draft(
  text: string,
  overrides: Partial<ReviewSessionDraft> = {},
): ReviewSessionDraft {
  const ctx = context({
    environmentId: overrides.environmentId ?? "env-a",
    threadId: overrides.threadId ?? "t-1",
    key: overrides.contextKey ?? "ctx-a",
  });
  const anchor = annotation(`draft-${text}`, "", ctx);
  return {
    environmentId: ctx.environmentId,
    threadId: ctx.threadId,
    contextKey: ctx.key,
    repositoryScopeKey: null,
    anchor,
    text,
    ...overrides,
  };
}

describe("reviewSession store", () => {
  test("keeps confirmed annotations isolated by environment, thread, context, and repository", () => {
    resetReviewSessionStore();
    const root = annotation("root", "Root note", context(), "/work/root");
    const web = annotation("web", "Web note", context(), "/work/web");
    const otherThread = annotation(
      "thread-b",
      "Thread B note",
      context({ threadId: "t-2", key: "ctx-b" }),
    );
    const otherEnv = annotation(
      "env-b",
      "Env B note",
      context({ environmentId: "env-b", key: "ctx-env-b" }),
    );
    const otherContext = annotation(
      "ctx-commit-b",
      "Commit B note",
      context({ key: "ctx-commit-b", targetRef: "b".repeat(40) }),
    );
    for (const entry of [root, web, otherThread, otherEnv, otherContext]) {
      saveReviewSessionAnnotation(entry);
    }

    const envAThread1 = listReviewSessionAnnotations("env-a", "t-1");
    expect(envAThread1.map((entry) => entry.id).sort()).toEqual([
      "ctx-commit-b",
      "root",
      "web",
    ]);
    expect(envAThread1.find((entry) => entry.id === "root")?.repositoryKey).toBe(
      "/work/root",
    );
    expect(listReviewSessionAnnotations("env-a", "t-2").map((entry) => entry.id)).toEqual([
      "thread-b",
    ]);
    expect(listReviewSessionAnnotations("env-b", "t-1").map((entry) => entry.id)).toEqual([
      "env-b",
    ]);

    // Replacing the same id updates only that record and preserves order/count.
    saveReviewSessionAnnotation({ ...root, comment: "Updated root note" });
    expect(
      listReviewSessionAnnotations("env-a", "t-1").find((entry) => entry.id === "root")
        ?.comment,
    ).toBe("Updated root note");
    expect(listReviewSessionAnnotations("env-a", "t-1")).toHaveLength(3);

    // Removed ids never affect another thread or environment.
    removeReviewSessionAnnotations("env-a", "t-1", ["root", "ctx-commit-b"]);
    expect(listReviewSessionAnnotations("env-a", "t-1").map((entry) => entry.id)).toEqual([
      "web",
    ]);
    expect(listReviewSessionAnnotations("env-a", "t-2").map((entry) => entry.id)).toEqual([
      "thread-b",
    ]);
    expect(listReviewSessionAnnotations("env-b", "t-1").map((entry) => entry.id)).toEqual([
      "env-b",
    ]);
  });

  test("persists draft text and quoted-line anchor per environment, thread, context, and repository scope", () => {
    resetReviewSessionStore();
    const first = draft("First draft");
    const webScope = draft("Web scope draft", {
      repositoryScopeKey: "/work/web",
    });
    const otherThread = draft("Thread two draft", { threadId: "t-2" });
    const otherEnv = draft("Env two draft", { environmentId: "env-b" });
    const otherContext = draft("Commit two draft", { contextKey: "ctx-b" });
    for (const entry of [first, webScope, otherThread, otherEnv, otherContext]) {
      saveReviewSessionDraft(entry);
    }

    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      }),
    ).toMatchObject({ text: "First draft" });
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: "/work/web",
      }),
    ).toMatchObject({ text: "Web scope draft" });
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-2",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      }),
    ).toMatchObject({ text: "Thread two draft" });
    expect(
      loadReviewSessionDraft({
        environmentId: "env-b",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      }),
    ).toMatchObject({ text: "Env two draft" });
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-b",
        repositoryScopeKey: null,
      }),
    ).toMatchObject({ text: "Commit two draft" });

    // Editing updates only the matching scope and keeps its original anchor.
    const updated = { ...first, text: "First draft edited" };
    saveReviewSessionDraft(updated);
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      }),
    ).toMatchObject({
      text: "First draft edited",
      anchor: { filePath: "src/a.ts", lineNumber: 1, rangeLabel: "+1" },
    });
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: "/work/web",
      })?.text,
    ).toBe("Web scope draft");

    // Mismatched anchor/context records are rejected rather than leaking.
    saveReviewSessionDraft({
      ...first,
      contextKey: "ctx-other",
    });
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-other",
        repositoryScopeKey: null,
      }),
    ).toBeNull();

    removeReviewSessionDraft({
      environmentId: "env-a",
      threadId: "t-1",
      contextKey: "ctx-a",
      repositoryScopeKey: null,
    });
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      }),
    ).toBeNull();
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: "/work/web",
      })?.text,
    ).toBe("Web scope draft");
  });

  test("builds distinct diff source identities for every isolation dimension", () => {
    const base = {
      environmentId: "env-a",
      threadId: "t-1",
      scope: "branch_base",
      path: "src/a.ts",
      staged: false,
      targetRef: "main",
      baseRef: "release",
      checkpointMode: "refs",
      branch: "feature",
      fromTurnCount: 1,
      toTurnCount: 2,
      ignoreWhitespace: false,
    };
    const original = reviewDiffSourceKey(base);
    const variants: Array<Partial<typeof base>> = [
      { environmentId: "env-b" },
      { threadId: "t-2" },
      { scope: "commit" },
      { path: "src/b.ts" },
      { staged: true },
      { targetRef: "dev" },
      { baseRef: "main" },
      { checkpointMode: "turn_range" },
      { branch: "other" },
      { fromTurnCount: 0 },
      { toTurnCount: 3 },
      { ignoreWhitespace: true },
    ];
    const keys = new Set(
      variants.map((variant) => reviewDiffSourceKey({ ...base, ...variant })),
    );
    expect(keys.has(original)).toBe(false);
    expect(keys.size).toBe(variants.length);
    expect(reviewDiffSourceKey(base)).toBe(original);
  });
});

test("forgetting a paired environment clears its review state even with the inspector closed", () => {
  resetReviewSessionStore();
  for (const environmentId of ["env-a", "env-b"]) {
    saveReviewSessionAnnotation(annotation("same", "note", context({ environmentId })));
    saveReviewSessionDraft(draft("editing", { environmentId }));
  }
  forgetReviewEnvironment("env-a");
  expect(listReviewSessionAnnotations("env-a", "t-1")).toEqual([]);
  expect(loadReviewSessionDraft(draft("editing"))).toBe(null);
  expect(listReviewSessionAnnotations("env-b", "t-1")).toHaveLength(1);
  expect(loadReviewSessionDraft(draft("editing", { environmentId: "env-b" }))?.text).toBe("editing");
  resetReviewSessionStore();
});
