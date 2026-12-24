import { describe, expect, test } from "nsh/test";
import { Storage } from "nsh";
import { clearDraftsForEnvironment } from "../runtime/storage";

import {
  clampFileSelection,
  emptyFilesContextState,
  extractFileLineReferences,
  fileQuoteTargets,
  filesContextStorageKey,
  loadFilesContextState,
  MAX_FILE_DRAFT_CHARS,
  parseFileLineReference,
  parseFilesContextState,
  resolveLineRangeSelection,
  resolveReferenceLineRange,
  saveFilesContextState,
  selectionLineRange,
  serializeFilesContextState,
  upsertStoredFileView,
} from "./filesSelection";

describe("file selection ranges", () => {
  test("resolves single, multi-line, clamped, and CRLF selections", () => {
    expect(resolveLineRangeSelection("one\ntwo\nthree", 2, 2)).toEqual({
      selection: { start: 4, end: 7 },
      startLine: 2,
      endLine: 2,
    });
    expect(resolveLineRangeSelection("one\ntwo\nthree", 2, 3)).toEqual({
      selection: { start: 4, end: 13 },
      startLine: 2,
      endLine: 3,
    });
    expect(resolveLineRangeSelection("one\ntwo\nthree", 3, 2)).toEqual({
      selection: { start: 4, end: 13 },
      startLine: 2,
      endLine: 3,
    });
    expect(resolveLineRangeSelection("one\r\ntwo\r\nthree", 2, 2)).toEqual({
      selection: { start: 5, end: 8 },
      startLine: 2,
      endLine: 2,
    });
    expect(resolveLineRangeSelection("one\ntwo", 99, 99)).toEqual({
      selection: { start: 4, end: 7 },
      startLine: 2,
      endLine: 2,
    });
    expect(resolveLineRangeSelection("one\ntwo", 0, -3)).toEqual({
      selection: { start: 0, end: 3 },
      startLine: 1,
      endLine: 1,
    });
    expect(resolveLineRangeSelection("one\ntwo", Number.NaN, 1)).toBeNull();
  });

  test("maps offsets back to line ranges and clamps ranges", () => {
    expect(selectionLineRange("one\ntwo\nthree", { start: 4, end: 13 })).toEqual({
      startLine: 2,
      endLine: 3,
    });
    expect(selectionLineRange("one\ntwo\nthree", { start: 4, end: 8 })).toEqual({
      startLine: 2,
      endLine: 2,
    });
    expect(selectionLineRange("one\ntwo\nthree", { start: 0, end: 0 })).toEqual({
      startLine: 1,
      endLine: 1,
    });
    expect(clampFileSelection({ start: 9, end: 99 }, 5)).toEqual({
      start: 5,
      end: 5,
    });
    expect(clampFileSelection({ start: 4, end: 2 }, 10)).toBeNull();
    expect(clampFileSelection(null, 10)).toBeNull();
    expect(clampFileSelection({ start: 2, end: 4 }, 3)).toEqual({
      start: 2,
      end: 3,
    });
  });

  test("rejects reference ranges beyond the file with LF, trailing breaks, and CRLF", () => {
    expect(resolveReferenceLineRange("one\ntwo\nthree", 2, 3)).toEqual({
      status: "ok",
      selection: { start: 4, end: 13 },
      startLine: 2,
      endLine: 3,
      totalLines: 3,
    });
    expect(resolveReferenceLineRange("one\ntwo\nthree", 3, 2)).toEqual({
      status: "ok",
      selection: { start: 4, end: 13 },
      startLine: 2,
      endLine: 3,
      totalLines: 3,
    });
    expect(resolveReferenceLineRange("one\ntwo\nthree", 2, 4)).toEqual({
      status: "ok",
      selection: { start: 4, end: 13 },
      startLine: 2,
      endLine: 3,
      totalLines: 3,
    });
    expect(resolveReferenceLineRange("one\ntwo\nthree", 40, 50)).toEqual({
      status: "outOfRange",
      requestedStartLine: 40,
      requestedEndLine: 50,
      totalLines: 3,
    });
    expect(resolveReferenceLineRange("one\ntwo\n", 2, 3)).toEqual({
      status: "ok",
      selection: { start: 4, end: 8 },
      startLine: 2,
      endLine: 3,
      totalLines: 3,
    });
    expect(resolveReferenceLineRange("one\ntwo\n", 4, 5)).toEqual({
      status: "outOfRange",
      requestedStartLine: 4,
      requestedEndLine: 5,
      totalLines: 3,
    });
    expect(resolveReferenceLineRange("one\r\ntwo\r\nthree", 2, 3)).toEqual({
      status: "ok",
      selection: { start: 5, end: 15 },
      startLine: 2,
      endLine: 3,
      totalLines: 3,
    });
    expect(resolveReferenceLineRange("one\r\ntwo\r\nthree", 4, 5)).toEqual({
      status: "outOfRange",
      requestedStartLine: 4,
      requestedEndLine: 5,
      totalLines: 3,
    });
    expect(resolveReferenceLineRange("one\r\ntwo\r\n", 2, 3)).toEqual({
      status: "ok",
      selection: { start: 5, end: 10 },
      startLine: 2,
      endLine: 3,
      totalLines: 3,
    });
    expect(resolveReferenceLineRange("one\ntwo", Number.NaN, 1)).toBeNull();
  });
});

describe("file line references", () => {
  test("parses requested path references and quoted draft headers", () => {
    expect(parseFileLineReference("README.md:2")).toEqual({
      path: "README.md",
      startLine: 2,
      endLine: 2,
    });
    expect(parseFileLineReference("./src/app.ts:12-20")).toEqual({
      path: "src/app.ts",
      startLine: 12,
      endLine: 20,
    });
    expect(parseFileLineReference("src/app.ts:L12-L20")).toEqual({
      path: "src/app.ts",
      startLine: 12,
      endLine: 20,
    });
    expect(parseFileLineReference("src/app.ts#L3-L4")).toEqual({
      path: "src/app.ts",
      startLine: 3,
      endLine: 4,
    });
    expect(parseFileLineReference("src/app.ts#L4-L3")).toEqual({
      path: "src/app.ts",
      startLine: 3,
      endLine: 4,
    });
    expect(parseFileLineReference("file://src/app.ts:7")).toEqual({
      path: "src/app.ts",
      startLine: 7,
      endLine: 7,
    });
    expect(parseFileLineReference("src/app.ts")).toBeNull();
    expect(parseFileLineReference("src/app.ts:0")).toBeNull();
    expect(parseFileLineReference("")).toBeNull();
  });

  test("extracts unique references from composer draft quotes in order", () => {
    const draft = [
      "> `README.md:L2`",
      "```",
      "needle in docs",
      "```",
      "Note",
      "",
      "> `src/app.ts:L2-L3`",
      "> `README.md:L2`",
      "> `not a reference`",
      "> `README.md:L9-L10`",
    ].join("\n");
    expect(extractFileLineReferences(draft)).toEqual([
      { path: "README.md", startLine: 2, endLine: 2 },
      { path: "src/app.ts", startLine: 2, endLine: 3 },
      { path: "README.md", startLine: 9, endLine: 10 },
    ]);
    expect(extractFileLineReferences("plain draft")).toEqual([]);
  });
});

describe("files context storage state", () => {
  test("round-trips, prunes invalid entries, and bounds oversized drafts", () => {
    expect(parseFilesContextState(null)).toEqual(emptyFilesContextState());
    expect(parseFilesContextState("{bad json")).toEqual(emptyFilesContextState());
    expect(parseFilesContextState(JSON.stringify({ version: 2, files: {} }))).toEqual(
      emptyFilesContextState(),
    );

    let state = emptyFilesContextState();
    state = upsertStoredFileView(state, {
      path: "README.md",
      updatedAt: 10,
      selection: { start: 4, end: 9 },
      quote: { open: true, startLine: "2", endLine: "3", note: "look" },
      draft: { content: "draft", baseSha256: "sha-a" },
    });
    state = upsertStoredFileView(state, {
      path: "src/app.ts",
      updatedAt: 20,
      selection: { start: 0, end: 5 },
    });
    const parsed = parseFilesContextState(serializeFilesContextState(state));
    expect(parsed).toEqual(state);

    const oversized = upsertStoredFileView(emptyFilesContextState(), {
      path: "huge.txt",
      updatedAt: 1,
      draft: {
        content: "x".repeat(MAX_FILE_DRAFT_CHARS + 1),
        baseSha256: "sha",
      },
    });
    expect(parseFilesContextState(serializeFilesContextState(oversized)).files["huge.txt"]?.draft).toBeUndefined();

    const malformed = parseFilesContextState(
      JSON.stringify({
        version: 1,
        lastPath: "README.md",
        files: {
          "README.md": {
            updatedAt: 5,
            selection: { start: -1, end: 2 },
            quote: { open: "yes" },
            draft: { content: "ok", baseSha256: "" },
          },
        },
      }),
    );
    expect(malformed.lastPath).toBe("README.md");
    expect(malformed.files["README.md"]).toEqual({
      path: "README.md",
      updatedAt: 5,
    });
  });

  test("persists contexts separately by environment and thread", async () => {
    await Storage.clear();
    const stateA = upsertStoredFileView(emptyFilesContextState(), {
      path: "README.md",
      updatedAt: 1,
      selection: { start: 2, end: 4 },
    });
    const stateB = upsertStoredFileView(emptyFilesContextState(), {
      path: "other.ts",
      updatedAt: 2,
    });
    await saveFilesContextState("env:a", "t-1", stateA);
    await saveFilesContextState("env:a", "t-2", stateB);
    expect(await loadFilesContextState("env:a", "t-1")).toEqual(stateA);
    expect(await loadFilesContextState("env:a", "t-2")).toEqual(stateB);
    expect(filesContextStorageKey("env:a", "t-1")).not.toBe(
      filesContextStorageKey("env:a", "t-2"),
    );
    expect(await Storage.getItem(filesContextStorageKey("env:a", "t-1"))).not.toBeNull();
    await Storage.setItem(filesContextStorageKey("env:a", "t-1"), "{bad json");
    expect(await loadFilesContextState("env:a", "t-1")).toEqual(emptyFilesContextState());
    await saveFilesContextState("env", "a:t-2", stateA);
    await clearDraftsForEnvironment("env:a");
    expect(await loadFilesContextState("env:a", "t-2")).toEqual(emptyFilesContextState());
    expect(await loadFilesContextState("env", "a:t-2")).toEqual(stateA);
    await Storage.clear();
  });
});

test("file shortcuts require complete standalone relative file quotes", () => {
  const quote = (ref: string) => ["> `" + ref + "`", "```", "excerpt", "```"].join("\r\n");
  const valid = quote("src/文 件.ts:L2-L3");
  expect(fileQuoteTargets([valid, valid, quote("a.rs:L7")].join("\n"))).toEqual(["src/文 件.ts:L2-L3", "a.rs:L7"]);
  for (const ref of ["../x:L1", "src/../x:L1", "/x:L1", "https://host:L1", "C:\\file:L1", "a:L0", "a:L7-L3"]) {
    expect(fileQuoteTargets(quote(ref))).toEqual([]);
  }
  expect(fileQuoteTargets(valid.slice(0,-1))).toEqual([]);
  expect(fileQuoteTargets("~~~~md\n" + valid + "\n~~~~")).toEqual([]);
  expect(fileQuoteTargets("> `outer.md:L1`\n````\n" + valid + "\n````")).toEqual(["outer.md:L1"]);
  expect(fileQuoteTargets(Array.from({length: 60}, (_, i) => quote("f" + i + ":L1")).join("\n")).length).toBe(50);
});
