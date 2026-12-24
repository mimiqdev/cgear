import { test } from "nsh/test";

import { buildChangesDiffModel, splitPatchSectionsIntoFiles } from "./changesDiffModel";

const SAMPLE_MULTI_PATCH = [
  "diff --git a/src/ui/ChangesTab.tsx b/src/ui/ChangesTab.tsx",
  "index 1111111..2222222 100644",
  "--- a/src/ui/ChangesTab.tsx",
  "+++ b/src/ui/ChangesTab.tsx",
  "@@ -10,3 +10,4 @@ export function ChangesTab() {",
  "   const a = 1;",
  "-  const b = 2;",
  "+  const b = 3;",
  "+  const c = 4;",
  "diff --git a/src/ui/changesDiffModel.test.ts b/src/ui/changesDiffModel.test.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/ui/changesDiffModel.test.ts",
  "@@ -0,0 +1,2 @@",
  "+import { test } from 'nsh/test';",
  "+test('ok', () => {});",
  "diff --git a/assets/icon.png b/assets/icon.png",
  "new file mode 100644",
  "Binary files /dev/null and b/assets/icon.png differ",
  "",
].join("\n");

test("splitPatchSectionsIntoFiles extracts paths, statuses, binary files, and counts", () => {
  const entries = splitPatchSectionsIntoFiles([{ patch: SAMPLE_MULTI_PATCH }]);
  if (entries.length !== 3) {
    throw new Error(`expected 3 files, got ${entries.length}`);
  }
  if (entries[0]?.path !== "src/ui/ChangesTab.tsx" || entries[0].status !== "modified") {
    throw new Error(`unexpected first entry: ${JSON.stringify(entries[0])}`);
  }
  if (entries[0].additions !== 2 || entries[0].deletions !== 1 || entries[0].isTest) {
    throw new Error(`unexpected counts on first entry: ${JSON.stringify(entries[0])}`);
  }
  if (entries[1]?.path !== "src/ui/changesDiffModel.test.ts" || entries[1].status !== "added" || !entries[1].isTest) {
    throw new Error(`unexpected test entry: ${JSON.stringify(entries[1])}`);
  }
  if (entries[2]?.path !== "assets/icon.png" || !entries[2].binary || entries[2].status !== "added") {
    throw new Error(`unexpected binary entry: ${JSON.stringify(entries[2])}`);
  }
});

test("buildChangesDiffModel hides test files, filters by query, and keeps combined patch aligned", () => {
  const model = buildChangesDiffModel({
    sections: [{ patch: SAMPLE_MULTI_PATCH }],
    hideTestFiles: true,
    filterQuery: "",
  });
  if (model.testFileCount !== 1 || model.hiddenTestFileCount !== 1) {
    throw new Error(`unexpected test counts: ${model.testFileCount}/${model.hiddenTestFileCount}`);
  }
  if (model.visibleEntries.length !== 2) {
    throw new Error(`expected 2 visible entries, got ${model.visibleEntries.length}`);
  }
  if (model.combinedPatch.includes("changesDiffModel.test.ts")) {
    throw new Error("hidden test file leaked into combinedPatch");
  }
  if (!model.combinedPatch.includes("src/ui/ChangesTab.tsx") || !model.combinedPatch.includes("assets/icon.png")) {
    throw new Error("expected non-test files missing from combinedPatch");
  }
  if (model.totalAdditions !== 2 || model.totalDeletions !== 1) {
    throw new Error(`unexpected totals: +${model.totalAdditions} -${model.totalDeletions}`);
  }

  const filtered = buildChangesDiffModel({
    sections: [{ patch: SAMPLE_MULTI_PATCH }],
    hideTestFiles: false,
    filterQuery: "icon.png",
  });
  if (filtered.visibleEntries.length !== 1 || filtered.visibleEntries[0]?.path !== "assets/icon.png") {
    throw new Error(`unexpected filter result: ${JSON.stringify(filtered.visibleEntries)}`);
  }
});
