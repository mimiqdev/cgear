import { expect, test } from "nsh/test";

import {
  computeFileConflictDiff,
  formatFileConflictDiffSummary,
} from "./filesConflict";

test("reports identical draft and disk without rows", () => {
  const diff = computeFileConflictDiff("same\ncontent\n", "same\ncontent\n");
  expect(diff.changedRows).toBe(0);
  expect(diff.rows).toEqual([]);
  expect(diff.truncated).toBe(false);
  expect(diff.tooLarge).toBe(false);
  expect(formatFileConflictDiffSummary(diff)).toBe("No differences.");
});

test("pairs replaced lines and reports draft-only and disk-only lines", () => {
  const replaced = computeFileConflictDiff(
    "first\ndraft second\nthird\n",
    "first\ndisk second\nthird\n",
  );
  expect(replaced.changedRows).toBe(1);
  expect(replaced.replacedRows).toBe(1);
  expect(replaced.draftOnlyLines).toBe(0);
  expect(replaced.diskOnlyLines).toBe(0);
  expect(replaced.rows).toEqual([
    {
      kind: "same",
      draftLine: 1,
      diskLine: 1,
      draftText: "first",
      diskText: "first",
    },
    {
      kind: "changed",
      draftLine: 2,
      diskLine: 2,
      draftText: "draft second",
      diskText: "disk second",
    },
    {
      kind: "same",
      draftLine: 3,
      diskLine: 3,
      draftText: "third",
      diskText: "third",
    },
    {
      kind: "same",
      draftLine: 4,
      diskLine: 4,
      draftText: "",
      diskText: "",
    },
  ]);

  const removed = computeFileConflictDiff("a\nb\nc", "a\nc");
  expect(removed.changedRows).toBe(1);
  expect(removed.draftOnlyLines).toBe(1);
  expect(
    removed.rows.some(
      (row) =>
        row.kind === "draft-only" &&
        row.draftLine === 2 &&
        row.draftText === "b" &&
        row.diskLine === null,
    ),
  ).toBe(true);

  const added = computeFileConflictDiff("a\nc", "a\nx\nc");
  expect(added.changedRows).toBe(1);
  expect(added.diskOnlyLines).toBe(1);
  expect(
    added.rows.some(
      (row) =>
        row.kind === "disk-only" &&
        row.diskLine === 2 &&
        row.diskText === "x" &&
        row.draftLine === null,
    ),
  ).toBe(true);
  expect(formatFileConflictDiffSummary(added)).toContain("1 only on disk");
});

test("keeps nearby context and collapses distant unchanged lines into a gap", () => {
  const draft = ["one", "two", "three", "four", "five", "six", "seven", "eight"]
    .join("\n");
  const disk = ["one", "TWO", "three", "four", "five", "six", "seven", "EIGHT"]
    .join("\n");
  const diff = computeFileConflictDiff(draft, disk, {
    contextLines: 1,
    maxRows: 50,
  });
  expect(diff.changedRows).toBe(2);
  expect(
    diff.rows.some(
      (row) =>
        row.kind === "gap" &&
        row.skippedRows === 3,
    ),
  ).toBe(true);
  expect(
    diff.rows.some(
      (row) =>
        row.kind === "changed" &&
        row.draftLine === 2 &&
        row.draftText === "two" &&
        row.diskText === "TWO",
    ),
  ).toBe(true);
  expect(
    diff.rows.some(
      (row) =>
        row.kind === "changed" &&
        row.draftLine === 8 &&
        row.draftText === "eight" &&
        row.diskText === "EIGHT",
    ),
  ).toBe(true);
});

test("limits returned rows and handles oversized files honestly", () => {
  const draft = Array.from({ length: 12 }, (_, index) => `draft ${index + 1}`)
    .join("\n");
  const disk = Array.from({ length: 12 }, (_, index) => `disk ${index + 1}`)
    .join("\n");
  const limited = computeFileConflictDiff(draft, disk, {
    contextLines: 0,
    maxRows: 3,
  });
  expect(limited.changedRows).toBe(12);
  expect(limited.rows.length).toBe(3);
  expect(limited.truncated).toBe(true);
  expect(formatFileConflictDiffSummary(limited)).toContain("preview limited");

  const tooLarge = computeFileConflictDiff("one\ntwo\nthree", "one\nthree\nfour", {
    maxLines: 2,
  });
  expect(tooLarge.tooLarge).toBe(true);
  expect(tooLarge.truncated).toBe(true);
  expect(tooLarge.rows).toEqual([]);
  expect(formatFileConflictDiffSummary(tooLarge)).toContain("too large");
});

test("falls back to a simplified middle comparison when the diff table is too large", () => {
  const diff = computeFileConflictDiff(
    "keep\nold one\nold two\ntail",
    "keep\nnew one\nnew two\ntail",
    { maxCells: 1, contextLines: 0 },
  );
  expect(diff.approximate).toBe(true);
  expect(diff.changedRows).toBe(2);
  expect(diff.replacedRows).toBe(2);
  expect(formatFileConflictDiffSummary(diff)).toContain("simplified");
  expect(
    diff.rows.some(
      (row) =>
        row.kind === "changed" &&
        row.draftText === "old one" &&
        row.diskText === "new one",
    ),
  ).toBe(true);
});

test("treats a trailing newline difference as a draft-only empty line", () => {
  const diff = computeFileConflictDiff("line\n", "line");
  expect(diff.changedRows).toBe(1);
  expect(diff.draftOnlyLines).toBe(1);
  expect(
    diff.rows.some(
      (row) =>
        row.kind === "draft-only" &&
        row.draftLine === 2 &&
        row.draftText === "",
    ),
  ).toBe(true);
});
