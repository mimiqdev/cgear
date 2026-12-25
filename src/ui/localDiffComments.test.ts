import { test } from "nsh/test";

import {
  addLocalDiffComment,
  clearLocalDiffComments,
  clearStoredLocalDiffComments,
  countLocalDiffCommentsByFile,
  extractDiffLineSnippet,
  firstPatchLineRange,
  formatLocalDiffReviewPrompt,
  groupLocalDiffCommentsByFile,
  loadLocalDiffComments,
  localDiffCommentRangeLabel,
  localDiffCommentsStorageKey,
  parseLineRangeInput,
  parseLocalDiffComments,
  removeLocalDiffComment,
  saveLocalDiffComments,
  sendReviewButtonLabel,
  serializeLocalDiffComments,
  updateLocalDiffComment,
  type LocalDiffComment,
  type LocalDiffCommentsStorageLike,
} from "./localDiffComments";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function memoryStorage(): LocalDiffCommentsStorageLike & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async getItem(key) {
      return map.get(key) ?? null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
  };
}

const SAMPLE_PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -10,4 +10,5 @@ export function run() {",
  "   const a = 1;",
  "-  const b = 2;",
  "+  const b = 3;",
  "+  const c = 4;",
  "   return a + b;",
].join("\n");

test("add, edit, delete, and clear local diff comments", () => {
  let comments: LocalDiffComment[] = [];

  // Ignores empty body or empty file path
  comments = addLocalDiffComment(comments, {
    id: "ignored-1",
    filePath: "src/app.ts",
    side: "new",
    startLine: 11,
    endLine: 11,
    lineSnippet: "+  const b = 3;",
    body: "   ",
    createdAt: "2026-12-25T08:00:00.000Z",
  });
  assert(comments.length === 0, "expected blank body to be ignored");

  // Reversed range is normalized so startLine <= endLine
  comments = addLocalDiffComment(comments, {
    id: "c1",
    filePath: "src/app.ts",
    side: "new",
    startLine: 14,
    endLine: 11,
    lineSnippet: "+  const b = 3;\n+  const c = 4;",
    body: "  Extract helper  ",
    createdAt: "2026-12-25T08:01:00.000Z",
  });
  assert(comments.length === 1, "expected 1 comment");
  assert(comments[0]!.startLine === 11 && comments[0]!.endLine === 14, "expected normalized line range");
  assert(comments[0]!.body === "Extract helper", "expected trimmed body");

  // Add second comment on another file
  comments = addLocalDiffComment(comments, {
    id: "c2",
    filePath: "src/util.ts",
    side: "old",
    startLine: 4,
    endLine: 4,
    lineSnippet: "-  return null;",
    body: "Keep fallback",
    createdAt: "2026-12-25T08:02:00.000Z",
  });
  assert(comments.length === 2, "expected 2 comments");

  // Edit body and range
  comments = updateLocalDiffComment(comments, "c1", {
    body: "Extract into a pure helper",
    startLine: 12,
    endLine: 11,
  });
  const edited = comments[0];
  assert(edited !== undefined && edited.body === "Extract into a pure helper", "expected updated body");
  assert(edited.startLine === 11 && edited.endLine === 12, "expected normalized edited range");

  // Empty edit body is ignored
  comments = updateLocalDiffComment(comments, "c1", { body: "   " });
  const unchanged = comments[0];
  assert(unchanged !== undefined && unchanged.body === "Extract into a pure helper", "expected blank edit to be ignored");

  // Delete one comment
  comments = removeLocalDiffComment(comments, "c1");
  assert(comments.length === 1 && comments[0]!.id === "c2", "expected c2 remaining");

  // Clear all
  comments = clearLocalDiffComments();
  assert(comments.length === 0, "expected cleared comments");
});

test("storage round-trip isolates comments per environment and thread", async () => {
  const storage = memoryStorage();
  const keyA = localDiffCommentsStorageKey("env:1", "thread/a");
  const keyB = localDiffCommentsStorageKey("env:1", "thread/b");
  const keyC = localDiffCommentsStorageKey("env:2", "thread/a");
  assert(keyA !== keyB && keyA !== keyC, "expected distinct encoded keys");

  const threadAComments = addLocalDiffComment([], {
    id: "a1",
    filePath: "src/a.ts",
    side: "new",
    startLine: 3,
    endLine: 3,
    lineSnippet: "+export const a = 1;",
    body: "Rename to alpha",
    createdAt: "2026-12-25T08:00:00.000Z",
  });
  const threadBComments = addLocalDiffComment([], {
    id: "b1",
    filePath: "src/b.ts",
    side: "old",
    startLine: 7,
    endLine: 9,
    lineSnippet: "-const old = true;",
    body: "Restore guard",
    createdAt: "2026-12-25T08:00:00.000Z",
  });

  await saveLocalDiffComments("env:1", "thread/a", threadAComments, storage);
  await saveLocalDiffComments("env:1", "thread/b", threadBComments, storage);

  const loadedA = await loadLocalDiffComments("env:1", "thread/a", storage);
  const loadedB = await loadLocalDiffComments("env:1", "thread/b", storage);
  const loadedC = await loadLocalDiffComments("env:2", "thread/a", storage);

  assert(loadedA.length === 1 && loadedA[0]!.id === "a1", "expected thread A comment");
  assert(loadedB.length === 1 && loadedB[0]!.id === "b1", "expected thread B comment");
  assert(loadedC.length === 0, "expected env 2 to be empty");

  // Saving empty array removes key
  await saveLocalDiffComments("env:1", "thread/a", [], storage);
  assert(!storage.map.has(keyA), "expected key removal when saving empty comments");

  // Explicit clear removes target thread without affecting sibling thread
  await clearStoredLocalDiffComments("env:1", "thread/b", storage);
  assert(!storage.map.has(keyB), "expected thread B key removed");
});

test("parseLocalDiffComments drops malformed entries and deduplicates ids", () => {
  assert(serializeLocalDiffComments([]) === null, "expected null for empty list");
  assert(parseLocalDiffComments("not-json").length === 0, "expected empty on invalid JSON");
  const raw = JSON.stringify([
    {
      id: "ok",
      filePath: "src/ok.ts",
      side: "new",
      startLine: 8,
      endLine: 5,
      lineSnippet: "+x",
      body: " Fix this ",
      createdAt: "2026-12-25T08:00:00.000Z",
    },
    {
      id: "ok",
      filePath: "src/dup.ts",
      side: "new",
      startLine: 1,
      endLine: 1,
      lineSnippet: "",
      body: "Duplicate",
      createdAt: "2026-12-25T08:00:00.000Z",
    },
    {
      id: "bad-side",
      filePath: "src/bad.ts",
      side: "middle",
      startLine: 1,
      endLine: 1,
      lineSnippet: "",
      body: "Nope",
      createdAt: "2026-12-25T08:00:00.000Z",
    },
    {
      id: "bad-line",
      filePath: "src/bad.ts",
      side: "new",
      startLine: 0,
      endLine: 1,
      lineSnippet: "",
      body: "Nope",
      createdAt: "2026-12-25T08:00:00.000Z",
    },
  ]);
  const parsed = parseLocalDiffComments(raw);
  assert(parsed.length === 1, `expected 1 valid comment, got ${parsed.length}`);
  assert(parsed[0]!.startLine === 5 && parsed[0]!.endLine === 8, "expected normalized parsed range");
  assert(parsed[0]!.body === "Fix this", "expected trimmed parsed body");
});

test("formatLocalDiffReviewPrompt groups comments by file with ranges and safe fences", () => {
  assert(formatLocalDiffReviewPrompt([]) === "", "expected empty prompt for no comments");

  const comments: LocalDiffComment[] = [
    {
      id: "1",
      filePath: "src/z.ts",
      side: "new",
      startLine: 20,
      endLine: 24,
      lineSnippet: "+const sample = ```ts\n+foo\n+```;",
      body: "Use a single-line template literal.",
      createdAt: "2026-12-25T08:01:00.000Z",
    },
    {
      id: "2",
      filePath: "src/a.ts",
      side: "old",
      startLine: 5,
      endLine: 5,
      lineSnippet: "-if (!ready) return;",
      body: "Do not drop this early return.",
      createdAt: "2026-12-25T08:02:00.000Z",
    },
    {
      id: "3",
      filePath: "src/a.ts",
      side: "new",
      startLine: 12,
      endLine: 15,
      lineSnippet: "+const value = compute();",
      body: "Handle null return value.",
      createdAt: "2026-12-25T08:03:00.000Z",
    },
  ];

  const prompt = formatLocalDiffReviewPrompt(comments, { contextLabel: "Uncommitted" });
  assert(prompt.includes("## Review comments"), "missing heading");
  assert(prompt.includes("Context: Uncommitted"), "missing context label");
  assert(prompt.includes("3 review comments"), "missing count summary");

  const idxA = prompt.indexOf("### `src/a.ts`");
  const idxZ = prompt.indexOf("### `src/z.ts`");
  assert(idxA !== -1 && idxZ !== -1 && idxA < idxZ, "expected alphabetical file grouping");
  assert(prompt.includes("**L5** (old side):"), "missing single-line old side label");
  assert(prompt.includes("**L12-L15** (new side):"), "missing multi-line new side label");
  assert(prompt.includes("````diff"), "expected 4-backtick fence when snippet contains triple backticks");

  const counts = countLocalDiffCommentsByFile(comments);
  assert(counts.get("src/a.ts") === 2 && counts.get("src/z.ts") === 1, "unexpected per-file counts");

  const groups = groupLocalDiffCommentsByFile(comments);
  assert(groups.length === 2 && groups[0]!.comments.length === 2, "unexpected grouped structure");
  assert(localDiffCommentRangeLabel({ startLine: 5, endLine: 5 }) === "L5", "unexpected single label");
  assert(localDiffCommentRangeLabel({ startLine: 12, endLine: 15 }) === "L12-L15", "unexpected range label");
  assert(sendReviewButtonLabel(1, false) === "Send 1 review comment", "unexpected singular button label");
  assert(sendReviewButtonLabel(3, false) === "Send 3 review comments", "unexpected plural button label");
  assert(sendReviewButtonLabel(3, true) === "Sending…", "unexpected busy button label");
});

test("snippet extraction and line range parsing match unified diff coordinates", () => {
  assert(parseLineRangeInput("12", "")?.endLine === 12, "expected empty end to match start");
  assert(parseLineRangeInput("15", "12")?.startLine === 12, "expected reversed input normalized");
  assert(parseLineRangeInput("0", "2") === null, "expected zero line rejected");
  assert(parseLineRangeInput("abc", "2") === null, "expected non-numeric input rejected");

  const newFirst = firstPatchLineRange(SAMPLE_PATCH, "new");
  assert(newFirst.startLine === 10 && newFirst.endLine === 10, "expected first new line 10");

  const newSnippet = extractDiffLineSnippet(SAMPLE_PATCH, "new", 11, 12);
  assert(newSnippet === "+  const b = 3;\n+  const c = 4;", `unexpected new snippet: ${newSnippet}`);

  const oldSnippet = extractDiffLineSnippet(SAMPLE_PATCH, "old", 11, 11);
  assert(oldSnippet === "-  const b = 2;", `unexpected old snippet: ${oldSnippet}`);
});
