import { Storage } from "nsh";
import { describe, expect, test } from "nsh/test";

import {
  createReviewAnnotation,
  parseReviewPatchSections,
  resolveReviewAnnotations,
  type ReviewAnnotation,
  type ReviewAnnotationContext,
} from "./reviewDiff";
import {
  emptyReviewEnvironmentState,
  forgetReviewEnvironment,
  hydrateReviewSession,
  listReviewSessionAnnotations,
  loadReviewSessionDraft,
  MAX_REVIEW_ANNOTATIONS_PER_THREAD,
  MAX_REVIEW_COMMENT_CHARS,
  MAX_REVIEW_DRAFTS_PER_THREAD,
  MAX_REVIEW_DRAFT_TEXT_CHARS,
  MAX_REVIEW_ENVIRONMENT_JSON_CHARS,
  MAX_REVIEW_THREADS_PER_ENVIRONMENT,
  parseReviewEnvironmentState,
  pruneReviewEnvironmentState,
  removeReviewSessionAnnotations,
  removeReviewSessionDraft,
  resetReviewSessionStore,
  reviewDiffSourceKey,
  reviewSessionStorageKey,
  reviewWriteStatus,
  saveReviewSessionAnnotation,
  saveReviewSessionDraft,
  serializeReviewEnvironmentState,
  subscribeReviewSessionAnnotations,
  type PersistedReviewEnvironmentState,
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

async function resetSession(): Promise<void> {
  await Storage.clear();
  resetReviewSessionStore();
}


interface FakeReviewStorage {
  readonly data: Map<string, string>;
  listenerCount(): number;
  setItemCalls(): number;
  removeItemCalls(): number;
  resetCalls(): void;
  remoteSet(key: string, value: string): void;
  remoteRemove(key: string): void;
  emitOnly(key: string | null, value: string | null): void;
  restore(): void;
}

function installFakeReviewStorage(): FakeReviewStorage {
  const originalGetItem = Storage.getItem;
  const originalSetItem = Storage.setItem;
  const originalRemoveItem = Storage.removeItem;
  const originalClear = Storage.clear;
  const originalKeys = Storage.keys;
  const originalOn = Storage.on;
  const data = new Map<string, string>();
  const listeners = new Set<
    (change: { key?: string | null; value?: string | null }) => void
  >();
  let setItemCalls = 0;
  let removeItemCalls = 0;
  Storage.getItem = async (key) => data.get(key) ?? null;
  Storage.setItem = async (key, value) => {
    setItemCalls += 1;
    data.set(key, value);
  };
  Storage.removeItem = async (key) => {
    removeItemCalls += 1;
    data.delete(key);
  };
  Storage.clear = async () => {
    data.clear();
  };
  Storage.keys = async () => [...data.keys()];
  Storage.on = ((
    _event: "change",
    listener: (change: { key?: string | null; value?: string | null }) => void,
  ) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }) as typeof Storage.on;
  const emit = (key: string | null, value: string | null) => {
    for (const listener of [...listeners]) listener({ key, value });
  };
  return {
    data,
    listenerCount: () => listeners.size,
    setItemCalls: () => setItemCalls,
    removeItemCalls: () => removeItemCalls,
    resetCalls: () => {
      setItemCalls = 0;
      removeItemCalls = 0;
    },
    remoteSet: (key, value) => {
      data.set(key, value);
      emit(key, value);
    },
    remoteRemove: (key) => {
      data.delete(key);
      emit(key, null);
    },
    emitOnly: (key, value) => emit(key, value),
    restore: () => {
      resetReviewSessionStore();
      Storage.getItem = originalGetItem;
      Storage.setItem = originalSetItem;
      Storage.removeItem = originalRemoveItem;
      Storage.clear = originalClear;
      Storage.keys = originalKeys;
      Storage.on = originalOn;
    },
  };
}

function persistedReviewJson(
  environmentId: string,
  threadId: string,
  annotations: readonly ReviewAnnotation[],
  drafts: readonly ReviewSessionDraft[] = [],
): string {
  return serializeReviewEnvironmentState({
    version: 1,
    threads: {
      [JSON.stringify([environmentId, threadId])]: { annotations, drafts },
    },
  })!;
}

describe("reviewSession store", () => {
  test("keeps confirmed annotations isolated by environment, thread, context, and repository", async () => {
    await resetSession();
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
      await saveReviewSessionAnnotation(entry);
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
    await saveReviewSessionAnnotation({ ...root, comment: "Updated root note" });
    expect(
      listReviewSessionAnnotations("env-a", "t-1").find((entry) => entry.id === "root")
        ?.comment,
    ).toBe("Updated root note");
    expect(listReviewSessionAnnotations("env-a", "t-1")).toHaveLength(3);

    // Removed ids never affect another thread or environment.
    await removeReviewSessionAnnotations("env-a", "t-1", ["root", "ctx-commit-b"]);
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

  test("persists draft text and quoted-line anchor per environment, thread, context, and repository scope", async () => {
    await resetSession();
    const first = draft("First draft");
    const webScope = draft("Web scope draft", {
      repositoryScopeKey: "/work/web",
    });
    const otherThread = draft("Thread two draft", { threadId: "t-2" });
    const otherEnv = draft("Env two draft", { environmentId: "env-b" });
    const otherContext = draft("Commit two draft", { contextKey: "ctx-b" });
    for (const entry of [first, webScope, otherThread, otherEnv, otherContext]) {
      await saveReviewSessionDraft(entry);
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
    await saveReviewSessionDraft(updated);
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
    await saveReviewSessionDraft({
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

    await removeReviewSessionDraft({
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

  test("reloads persisted annotations and drafts from isolated per-environment storage", async () => {
    await resetSession();
    const rootNote = annotation(
      "root-note",
      "Root note",
      context(),
      "/work/root",
    );
    const threadTwoNote = annotation(
      "thread-two-note",
      "Thread two note",
      context({ threadId: "t-2", key: "ctx-thread-two" }),
    );
    const envBNote = annotation(
      "env-b-note",
      "Env B note",
      context({ environmentId: "env-b", key: "ctx-env-b" }),
    );
    const draftA = draft("Env A draft");
    const draftWebScope = draft("Web scope draft", {
      repositoryScopeKey: "/work/web",
    });
    const draftB = draft("Env B draft", { environmentId: "env-b" });
    await saveReviewSessionAnnotation(rootNote);
    await saveReviewSessionAnnotation(threadTwoNote);
    await saveReviewSessionAnnotation(envBNote);
    await saveReviewSessionDraft(draftA);
    await saveReviewSessionDraft(draftWebScope);
    await saveReviewSessionDraft(draftB);
    expect(await Storage.getItem(reviewSessionStorageKey("env-a"))).not.toBeNull();
    expect(await Storage.getItem(reviewSessionStorageKey("env-b"))).not.toBeNull();

    // Fresh in-memory instance: env-a hydrates only its own records.
    resetReviewSessionStore();
    await hydrateReviewSession("env-a");
    expect(
      listReviewSessionAnnotations("env-a", "t-1").map((entry) => entry.id),
    ).toEqual(["root-note"]);
    expect(
      listReviewSessionAnnotations("env-a", "t-1")[0]?.repositoryKey,
    ).toBe("/work/root");
    expect(
      listReviewSessionAnnotations("env-a", "t-2").map((entry) => entry.id),
    ).toEqual(["thread-two-note"]);
    expect(listReviewSessionAnnotations("env-b", "t-1")).toEqual([]);
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      })?.text,
    ).toBe("Env A draft");
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: "/work/web",
      })?.text,
    ).toBe("Web scope draft");
    expect(
      loadReviewSessionDraft({
        environmentId: "env-b",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      }),
    ).toBeNull();

    // Returned records are defensive copies.
    const listed = listReviewSessionAnnotations("env-a", "t-1");
    Object.assign(listed[0]!, { comment: "mutated outside" });
    expect(listReviewSessionAnnotations("env-a", "t-1")[0]?.comment).toBe("Root note");

    await hydrateReviewSession("env-b");
    expect(
      listReviewSessionAnnotations("env-b", "t-1").map((entry) => entry.id),
    ).toEqual(["env-b-note"]);
    expect(
      loadReviewSessionDraft({
        environmentId: "env-b",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      })?.text,
    ).toBe("Env B draft");

    // Deletions are durable across another reload and stay scoped.
    await removeReviewSessionAnnotations("env-a", "t-1", ["root-note"]);
    await removeReviewSessionDraft({
      environmentId: "env-a",
      threadId: "t-1",
      contextKey: "ctx-a",
      repositoryScopeKey: null,
    });
    resetReviewSessionStore();
    await hydrateReviewSession("env-a");
    expect(listReviewSessionAnnotations("env-a", "t-1")).toEqual([]);
    expect(
      listReviewSessionAnnotations("env-a", "t-2").map((entry) => entry.id),
    ).toEqual(["thread-two-note"]);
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
    expect(listReviewSessionAnnotations("env-b", "t-1")).toEqual([]);
    await hydrateReviewSession("env-b");
    expect(
      listReviewSessionAnnotations("env-b", "t-1").map((entry) => entry.id),
    ).toEqual(["env-b-note"]);
    expect(
      loadReviewSessionDraft({
        environmentId: "env-b",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      })?.text,
    ).toBe("Env B draft");
  });

  test("rejects corrupt records, stale identities, and invalid sizes without crashing", async () => {
    await resetSession();
    const valid = annotation("valid", "Valid note");
    const validDraft = draft("Valid draft");
    const threadA = JSON.stringify(["env-a", "t-1"]);
    const raw = JSON.stringify({
      version: 1,
      threads: {
        [JSON.stringify(["env-b", "t-1"])]: {
          annotations: [valid],
          drafts: [],
        },
        [JSON.stringify(["env-a", "t-2"])]: {
          annotations: [
            {
              ...valid,
              id: "wrong-context-env",
              contextKey: valid.contextKey,
              context: { ...valid.context, environmentId: "env-b" },
            },
          ],
          drafts: [],
        },
        [threadA]: {
          annotations: [
            valid,
            { id: "broken" },
            {
              ...valid,
              id: "mismatched-anchor",
              lineNumber: 99,
            },
            {
              ...valid,
              id: "wrong-scope",
              context: { ...valid.context, scope: "unknown" },
            },
          ],
          drafts: [
            validDraft,
            { ...validDraft, contextKey: "ctx-other" },
            {
              ...validDraft,
              text: "x".repeat(MAX_REVIEW_DRAFT_TEXT_CHARS + 1),
            },
          ],
        },
        [JSON.stringify(["env-a", "t-3"])]: {
          annotations: "not-an-array",
          drafts: [],
        },
      },
    });
    const parsed = parseReviewEnvironmentState("env-a", raw);
    expect(Object.keys(parsed.threads)).toEqual([threadA]);
    expect(
      parsed.threads[threadA]?.annotations.map((entry) => entry.id),
    ).toEqual(["valid"]);
    expect(parsed.threads[threadA]?.drafts.map((entry) => entry.text)).toEqual([
      "Valid draft",
    ]);

    expect(parseReviewEnvironmentState("env-a", "{bad json")).toEqual(
      emptyReviewEnvironmentState(),
    );
    expect(
      parseReviewEnvironmentState(
        "env-a",
        JSON.stringify({
          version: 2,
          threads: { [threadA]: { annotations: [valid], drafts: [] } },
        }),
      ),
    ).toEqual(emptyReviewEnvironmentState());
    expect(
      parseReviewEnvironmentState(
        "env-a",
        JSON.stringify({ version: 1, threads: "nope" }),
      ),
    ).toEqual(emptyReviewEnvironmentState());

    await Storage.setItem(reviewSessionStorageKey("env-a"), "{bad json");
    resetReviewSessionStore();
    await hydrateReviewSession("env-a");
    expect(listReviewSessionAnnotations("env-a", "t-1")).toEqual([]);
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      }),
    ).toBeNull();

    // Storage unavailability never throws or loses in-memory behavior.
    const originalGetItem = Storage.getItem;
    const originalSetItem = Storage.setItem;
    const originalRemoveItem = Storage.removeItem;
    Storage.getItem = async () => {
      throw new Error("storage blocked");
    };
    Storage.setItem = async () => {
      throw new Error("quota exceeded");
    };
    Storage.removeItem = async () => {
      throw new Error("storage blocked");
    };
    try {
      resetReviewSessionStore();
      await hydrateReviewSession("env-a");
      const write = saveReviewSessionAnnotation({
        ...valid,
        id: "offline-note",
        comment: "Kept in memory",
      });
      expect(reviewWriteStatus("env-a")).toBe("saving");
      expect(reviewWriteStatus("env-b")).toBe("idle");
      await write;
      expect(reviewWriteStatus("env-a")).toBe("failed");
      expect(
        listReviewSessionAnnotations("env-a", "t-1").map((entry) => entry.id),
      ).toEqual(["offline-note"]);
      await removeReviewSessionAnnotations("env-a", "t-1", ["offline-note"]);
      expect(listReviewSessionAnnotations("env-a", "t-1")).toEqual([]);
      await forgetReviewEnvironment("env-a");
    } finally {
      Storage.getItem = originalGetItem;
      Storage.setItem = originalSetItem;
      Storage.removeItem = originalRemoveItem;
    }
    await Storage.clear();
  });

  test("bounds annotation count, draft count, record size, thread count, and total capacity", async () => {
    await resetSession();
    for (let index = 0; index < MAX_REVIEW_ANNOTATIONS_PER_THREAD + 4; index += 1) {
      await saveReviewSessionAnnotation(
        annotation(`note-${index}`, `Comment ${index}`),
      );
    }
    resetReviewSessionStore();
    await hydrateReviewSession("env-a");
    const annotations = listReviewSessionAnnotations("env-a", "t-1");
    expect(annotations).toHaveLength(MAX_REVIEW_ANNOTATIONS_PER_THREAD);
    expect(annotations[0]?.id).toBe("note-4");
    expect(annotations[annotations.length - 1]?.id).toBe(
      `note-${MAX_REVIEW_ANNOTATIONS_PER_THREAD + 3}`,
    );

    for (let index = 0; index < MAX_REVIEW_DRAFTS_PER_THREAD + 3; index += 1) {
      await saveReviewSessionDraft(
        draft(`Draft ${index}`, { contextKey: `ctx-${index}` }),
      );
    }
    resetReviewSessionStore();
    await hydrateReviewSession("env-a");
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-0",
        repositoryScopeKey: null,
      }),
    ).toBeNull();
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: `ctx-${MAX_REVIEW_DRAFTS_PER_THREAD + 2}`,
        repositoryScopeKey: null,
      })?.text,
    ).toBe(`Draft ${MAX_REVIEW_DRAFTS_PER_THREAD + 2}`);
    const persisted = parseReviewEnvironmentState(
      "env-a",
      await Storage.getItem(reviewSessionStorageKey("env-a")),
    );
    const threadState = persisted.threads[JSON.stringify(["env-a", "t-1"])]!;
    expect(threadState.drafts.length).toBeLessThanOrEqual(
      MAX_REVIEW_DRAFTS_PER_THREAD,
    );

    // Oversized records are refused rather than persisted unbounded.
    const before = listReviewSessionAnnotations("env-a", "t-1").length;
    await saveReviewSessionAnnotation(
      annotation(
        "oversized-note",
        "x".repeat(MAX_REVIEW_COMMENT_CHARS + 1),
      ),
    );
    expect(listReviewSessionAnnotations("env-a", "t-1")).toHaveLength(before);
    expect(
      listReviewSessionAnnotations("env-a", "t-1").some(
        (entry) => entry.id === "oversized-note",
      ),
    ).toBe(false);
    await saveReviewSessionDraft({
      ...draft("small", { contextKey: "ctx-oversized" }),
      text: "x".repeat(MAX_REVIEW_DRAFT_TEXT_CHARS + 1),
    });
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-oversized",
        repositoryScopeKey: null,
      }),
    ).toBeNull();

    // Pure pruning bounds threads and total serialized size.
    const baseAnnotation = annotation("seed", "");
    const threads: Record<string, { annotations: ReviewAnnotation[]; drafts: never[] }> =
      {};
    for (let index = 0; index < MAX_REVIEW_THREADS_PER_ENVIRONMENT + 5; index += 1) {
      const threadId = `t-${index}`;
      threads[JSON.stringify(["env-a", threadId])] = {
        annotations: [
          {
            ...baseAnnotation,
            id: `big-${index}`,
            comment: "x".repeat(MAX_REVIEW_COMMENT_CHARS),
            context: {
              ...baseAnnotation.context,
              threadId,
            },
          },
        ],
        drafts: [],
      };
    }
    const pruned: PersistedReviewEnvironmentState = pruneReviewEnvironmentState({
      version: 1,
      threads,
    });
    expect(Object.keys(pruned.threads).length).toBeLessThanOrEqual(
      MAX_REVIEW_THREADS_PER_ENVIRONMENT,
    );
    expect(JSON.stringify(pruned).length).toBeLessThanOrEqual(
      MAX_REVIEW_ENVIRONMENT_JSON_CHARS,
    );
  });

  test("expired persisted annotations relocalize safely or stay unresolved on reload", async () => {
    await resetSession();
    const originalLines = parseReviewPatchSections([{ patch: PATCH }]);
    const line = originalLines.find(
      (entry) => entry.annotatable && entry.lineNumber === 1,
    )!;
    const created = createReviewAnnotation({
      id: "persisted-note",
      context: context(),
      line,
      comment: "Follow the quoted line",
    })!;
    await saveReviewSessionAnnotation(created);
    resetReviewSessionStore();
    await hydrateReviewSession("env-a");
    const restored = listReviewSessionAnnotations("env-a", "t-1")[0]!;

    const movedPatch = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -0,0 +1,3 @@
+inserted first
+first line
+second line
`;
    const movedLines = parseReviewPatchSections([{ patch: movedPatch }]);
    const moved = resolveReviewAnnotations([restored], movedLines)[0]!;
    expect(moved.status).toBe("moved");
    expect(moved.lineNumber).toBe(2);
    expect(moved.statusLabel).toBe("Moved to L2");

    const missingLines = parseReviewPatchSections([
      {
        patch: `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -0,0 +1,2 @@
+inserted first
+unrelated
`,
      },
    ]);
    const missing = resolveReviewAnnotations([restored], missingLines)[0]!;
    expect(missing.status).toBe("unresolved");
    expect(missing.line).toBeNull();
    expect(missing.statusLabel).toBe("Line not found in current diff");

    // A persisted annotation is never accepted for a different thread identity.
    expect(
      parseReviewEnvironmentState(
        "env-b",
        await Storage.getItem(reviewSessionStorageKey("env-a")),
      ).threads,
    ).toEqual({});
  });
});

test("forgetting a paired environment clears its review state in memory and storage", async () => {
  await resetSession();
  for (const environmentId of ["env-a", "env-b"]) {
    await saveReviewSessionAnnotation(
      annotation("same", "note", context({ environmentId })),
    );
    await saveReviewSessionDraft(draft("editing", { environmentId }));
  }
  expect(await Storage.getItem(reviewSessionStorageKey("env-a"))).not.toBeNull();
  expect(await Storage.getItem(reviewSessionStorageKey("env-b"))).not.toBeNull();
  await forgetReviewEnvironment("env-a");
  expect(listReviewSessionAnnotations("env-a", "t-1")).toEqual([]);
  expect(loadReviewSessionDraft(draft("editing"))).toBe(null);
  expect(await Storage.getItem(reviewSessionStorageKey("env-a"))).toBeNull();
  expect(listReviewSessionAnnotations("env-b", "t-1")).toHaveLength(1);
  expect(
    loadReviewSessionDraft(draft("editing", { environmentId: "env-b" }))?.text,
  ).toBe("editing");
  expect(await Storage.getItem(reviewSessionStorageKey("env-b"))).not.toBeNull();

  resetReviewSessionStore();
  await hydrateReviewSession("env-a");
  expect(listReviewSessionAnnotations("env-a", "t-1")).toEqual([]);
  await hydrateReviewSession("env-b");
  expect(listReviewSessionAnnotations("env-b", "t-1")).toHaveLength(1);
  resetReviewSessionStore();
  await Storage.clear();
});

test("stale pages preserve other drafts and do not resurrect deleted comments", async () => {
  await resetSession();
  const key = reviewSessionStorageKey("env-a");
  const thread = JSON.stringify(["env-a", "t-1"]);
  await saveReviewSessionAnnotation(annotation("old", "remove me"));
  await saveReviewSessionDraft(draft("base"));
  // A second page deletes the old note and writes to the same thread.
  await Storage.setItem(key, JSON.stringify({
    ...emptyReviewEnvironmentState(),
    threads: { [thread]: {
      annotations: [annotation("foreign", "new")],
      drafts: [draft("changed elsewhere")],
    } },
  }));
  await saveReviewSessionAnnotation(annotation("mine", "local"));
  await saveReviewSessionDraft(draft("other scope", { contextKey: "ctx-b" }));
  await removeReviewSessionAnnotations("env-a", "t-1", ["mine"]);
  resetReviewSessionStore();
  await hydrateReviewSession("env-a");
  expect(listReviewSessionAnnotations("env-a", "t-1").map(a => a.id)).toEqual(["foreign"]);
  expect(loadReviewSessionDraft(draft(""))?.text).toBe("changed elsewhere");
  expect(loadReviewSessionDraft(draft("", { contextKey: "ctx-b" }))?.text).toBe("other scope");
  await resetSession();
});

test("an explicit local edit wins for its draft and forgetting clears unseen entries", async () => {
  await resetSession();
  const key = reviewSessionStorageKey("env-a");
  await saveReviewSessionDraft(draft("base"));
  await Storage.setItem(key, JSON.stringify({
    ...emptyReviewEnvironmentState(),
    threads: { [JSON.stringify(["env-a", "t-1"])]: {
      annotations: [annotation("foreign", "new")],
      drafts: [draft("foreign")],
    } },
  }));
  await saveReviewSessionDraft(draft("last edit"));
  const thread = Object.values(parseReviewEnvironmentState("env-a", await Storage.getItem(key)).threads)[0]!;
  expect(thread.drafts.map(d => d.text)).toEqual(["last edit"]);
  expect(thread.annotations.map(a => a.id)).toEqual(["foreign"]);
  await forgetReviewEnvironment("env-a");
  expect(await Storage.getItem(key)).toBeNull();
  await resetSession();
});

test("merges remote annotation events and propagates deletions without writing back", async () => {
  await resetSession();
  const fake = installFakeReviewStorage();
  try {
    await hydrateReviewSession("env-a");
    const local = annotation("local", "Local note");
    await saveReviewSessionAnnotation(local);
    const otherThread = annotation(
      "other-thread",
      "Other thread note",
      context({ threadId: "t-2", key: "ctx-thread-two" }),
    );
    await saveReviewSessionAnnotation(otherThread);
    const remote = annotation("remote", "Remote note");
    const key = reviewSessionStorageKey("env-a");
    const notified: number[] = [];
    const unsubscribeLive = subscribeReviewSessionAnnotations("env-a", () => {
      notified.push(1);
    });
    expect(fake.listenerCount()).toBe(1);

    const threadOne = JSON.stringify(["env-a", "t-1"]);
    const threadTwo = JSON.stringify(["env-a", "t-2"]);
    const remoteState = (annotations: readonly ReviewAnnotation[]) =>
      serializeReviewEnvironmentState({
        version: 1,
        threads: {
          [threadOne]: { annotations, drafts: [] },
          [threadTwo]: { annotations: [otherThread], drafts: [] },
        },
      })!;
    fake.resetCalls();
    fake.remoteSet(key, remoteState([local, remote]));
    expect(
      listReviewSessionAnnotations("env-a", "t-1").map((entry) => entry.id),
    ).toEqual(["local", "remote"]);
    expect(fake.setItemCalls()).toBe(0);
    expect(fake.removeItemCalls()).toBe(0);
    expect(reviewWriteStatus("env-a")).toBe("idle");
    expect(notified).toHaveLength(1);
    expect(
      listReviewSessionAnnotations("env-a", "t-2").map((entry) => entry.id),
    ).toEqual(["other-thread"]);

    fake.resetCalls();
    fake.remoteSet(key, remoteState([local]));
    expect(
      listReviewSessionAnnotations("env-a", "t-1").map((entry) => entry.id),
    ).toEqual(["local"]);
    expect(fake.setItemCalls()).toBe(0);
    expect(notified).toHaveLength(2);

    await hydrateReviewSession("env-b");
    await saveReviewSessionAnnotation(
      annotation("env-b-note", "B", context({ environmentId: "env-b" })),
    );
    fake.resetCalls();
    fake.remoteRemove(key);
    expect(listReviewSessionAnnotations("env-a", "t-1")).toEqual([]);
    expect(
      listReviewSessionAnnotations("env-b", "t-1").map((entry) => entry.id),
    ).toEqual(["env-b-note"]);
    expect(fake.setItemCalls()).toBe(0);
    unsubscribeLive();
  } finally {
    fake.restore();
  }
});

test("preserves uncommitted edits and blocks late events from resurrecting deleted annotations", async () => {
  await resetSession();
  const fake = installFakeReviewStorage();
  try {
    await hydrateReviewSession("env-a");
    const key = reviewSessionStorageKey("env-a");
    const threadKey = JSON.stringify(["env-a", "t-1"]);
    await saveReviewSessionDraft(draft("typing"));
    const pending = annotation("pending", "Pending local");
    const pendingSave = saveReviewSessionAnnotation(pending);
    const remote = annotation("remote", "Remote note");
    const remoteRaw = persistedReviewJson("env-a", "t-1", [remote], [
      draft("remote typing"),
    ]);
    fake.remoteSet(key, remoteRaw);
    expect(
      listReviewSessionAnnotations("env-a", "t-1")
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(["pending", "remote"]);
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      })?.text,
    ).toBe("typing");
    await pendingSave;
    const persisted = parseReviewEnvironmentState(
      "env-a",
      fake.data.get(key) ?? null,
    );
    expect(
      persisted.threads[threadKey]?.annotations
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(["pending", "remote"]);
    expect(
      loadReviewSessionDraft({
        environmentId: "env-a",
        threadId: "t-1",
        contextKey: "ctx-a",
        repositoryScopeKey: null,
      })?.text,
    ).toBe("typing");
    expect(
      persisted.threads[threadKey]?.drafts.find(
        (entry) =>
          entry.contextKey === "ctx-a" && entry.repositoryScopeKey === null,
      )?.text,
    ).toBe("typing");

    await removeReviewSessionAnnotations("env-a", "t-1", ["remote", "pending"]);
    fake.resetCalls();
    fake.emitOnly(key, remoteRaw);
    expect(listReviewSessionAnnotations("env-a", "t-1")).toEqual([]);
    expect(fake.setItemCalls()).toBe(0);
    expect(fake.removeItemCalls()).toBe(0);

    const after = annotation("after", "After delete");
    await saveReviewSessionAnnotation(after);
    expect(
      listReviewSessionAnnotations("env-a", "t-1").map((entry) => entry.id),
    ).toEqual(["after"]);
    const reloaded = parseReviewEnvironmentState(
      "env-a",
      fake.data.get(key) ?? null,
    );
    expect(
      reloaded.threads[threadKey]?.annotations.map((entry) => entry.id),
    ).toEqual(["after"]);
  } finally {
    fake.restore();
  }
});

test("late remote events cannot resurrect annotations deleted by another page", async () => {
  await resetSession();
  const fake = installFakeReviewStorage();
  try {
    await hydrateReviewSession("env-a");
    const first = annotation("first", "First");
    const second = annotation("second", "Second");
    await saveReviewSessionAnnotation(first);
    await saveReviewSessionAnnotation(second);
    const key = reviewSessionStorageKey("env-a");
    const threadKey = JSON.stringify(["env-a", "t-1"]);
    const oldRaw = fake.data.get(key)!;
    fake.remoteSet(key, persistedReviewJson("env-a", "t-1", [second]));
    expect(
      listReviewSessionAnnotations("env-a", "t-1").map((entry) => entry.id),
    ).toEqual(["second"]);

    fake.resetCalls();
    fake.emitOnly(key, oldRaw);
    expect(
      listReviewSessionAnnotations("env-a", "t-1").map((entry) => entry.id),
    ).toEqual(["second"]);
    expect(fake.setItemCalls()).toBe(0);
    expect(fake.removeItemCalls()).toBe(0);

    await saveReviewSessionAnnotation(annotation("third", "Third"));
    const reloaded = parseReviewEnvironmentState(
      "env-a",
      fake.data.get(key) ?? null,
    );
    expect(
      reloaded.threads[threadKey]?.annotations.map((entry) => entry.id),
    ).toEqual(["second", "third"]);
  } finally {
    fake.restore();
  }
});
